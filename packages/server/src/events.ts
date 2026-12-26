// A small SELECT dialect, compiled from allowlisted fields and bound values. No caller
// SQL is ever prepared on the store, even when the backing store happens to be SQLite.
import { DatabaseSync } from "node:sqlite";
import { isoformat, parseTime, type Principal, type Service, SmartwareError } from "@technodotventures/smartware-core";

const fields = ["id", "thread", "seq", "actor", "role", "scope", "event_time", "observed_at", "content"];
const invalid = (message: string): never => { throw new SmartwareError("invalid_parameter", message); };

function compile(sql: string, params: (string | number)[]) {
  if (sql.length > 2048 || sql.includes("\0") || params.length > 12) invalid("SQL too long or too many parameters");
  const tokens = sql.match(/<>|!=|<=|>=|[a-z_]+|\d+|[^\s]/gi)?.map(t => t.toLowerCase()) ?? [];
  let i = 0;
  const take = (s: string) => {
    if (tokens[i] !== s) return false;
    i++;
    return true;
  };
  const need = (s: string) => { if (!take(s)) invalid(`expected ${s}`); };
  const field = () => {
    const col = tokens[i++];
    if (!fields.includes(col)) invalid("unknown event column");
    return col;
  };
  need("select");
  const cols: string[] = [];
  const count = take("count");
  if (count) {
    need("("); need("*"); need(")");
  } else if (take("*")) cols.push(...fields);
  else {
    do {
      const name = field();
      if (cols.includes(name)) invalid("duplicate event column");
      cols.push(name);
    } while (take(","));
  }
  need("from"); need("events");
  const predicates: string[] = [];
  const bindings: (string | number)[] = [];
  let match = false;
  if (take("where")) {
    do {
      const col = take("events") ? "events" : field();
      const op = tokens[i++];
      if (op === "match") {
        if (match || (col !== "content" && col !== "events")) invalid("use one content MATCH ? expression");
        match = true;
      } else if (col === "events" || !["=", "!=", "<>", "<", "<=", ">", ">="].includes(op)) {
        invalid("expected a comparison with a bound value");
      }
      need("?");
      const v = params[predicates.length];
      // FTS5 has no column affinity. Bind like types and compare timestamps in canonical UTC.
      if (col === "seq") {
        if (!Number.isSafeInteger(v)) invalid("seq expects an integer");
        bindings.push(v);
      } else if (typeof v !== "string" || v.length > 512 || v.includes("\0") || (op === "match" && !v.trim())) {
        invalid("expected a short text parameter");
      } else if (col === "observed_at" || col === "event_time") {
        try { bindings.push(isoformat(parseTime(v))); } catch { invalid("expected an ISO 8601 timestamp"); }
      } else bindings.push(v);
      predicates.push(`${col} ${op} ?`);
    } while (take("and"));
  }
  if (params.length !== predicates.length) invalid("parameter count mismatch");
  let order = match ? "rank ASC, rowid DESC" : "rowid DESC";
  if (!count && take("order")) {
    need("by");
    const sort = match && take("rank") ? "rank" : field();
    const dir = take("desc") ? "DESC" : "ASC";
    if (dir === "ASC") take("asc");
    // Sort by the stored text even when the projection aliases a shortened preview as content.
    order = `events.${sort} ${dir}, rowid DESC`;
  }
  let limit = 20;
  if (!count && take("limit")) {
    limit = Number(tokens[i++]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) invalid("LIMIT must be 1 to 50");
  }
  take(";");
  if (i !== tokens.length) invalid("unexpected SQL; use one SELECT from events and ? parameters");
  const projections = cols.map(c => c === "content" ? "substr(content,1,1500) AS content" : c);
  const where = predicates.length ? " WHERE " + predicates.join(" AND ") : "";
  const query = count ? "SELECT count(*) AS count FROM events" + where :
    `SELECT ${projections.join(", ")} FROM events${where} ORDER BY ${order} LIMIT ${limit + 1}`;
  return { query, limit, bindings };
}

export async function searchEvents(svc: Service, pr: Principal,
  { sql, params = [], scope, thread }: { sql: string; params?: (string | number)[]; scope?: string; thread?: string }) {
  const { query, limit, bindings } = compile(sql, params);
  const events = await svc.eventLogSnapshot(pr, scope, thread);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE events USING fts5(" +
      fields.map(f => f === "content" ? f : f + " UNINDEXED").join(",") + ")");
    const insert = db.prepare("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?)");
    db.exec("BEGIN");
    for (const e of events) insert.run(e.id, e.thread, e.seq, e.actor, e.role, e.scope, e.event_time, e.observed_at, e.content);
    db.exec("COMMIT; PRAGMA query_only=ON");
    try {
      const rows = db.prepare(query).all(...bindings);
      return { rows: rows.slice(0, limit), has_more: rows.length > limit, content_preview_chars: 1500 };
    } catch {
      return invalid("invalid event search; check the FTS5 MATCH expression");
    }
  } finally {
    db.close();
  }
}
