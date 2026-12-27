// Offline imports use the same validation, secret scanning and access controls as ordinary writes.
// Content-based idempotency keys make repeating an import safe.
import { createHash } from "node:crypto";
import { SmartwareError, type Principal, type Service } from "@technodotventures/smartware-core";
type Json = Record<string, any>;
const IMPORT_FORMATS = ["mcp-memory", "mem0", "letta"] as const;

interface ImportOptions {
  /** Readers for every record: a token list, or null for everyone in the tenant. Default: the importing principal. */
  readers?: string[] | null;
  batchSize?: number;
  /** letta: keep assistant reasoning alongside replies. */
  includeReasoning?: boolean;
}

const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 24);
const enc = (s: unknown) => encodeURIComponent(String(s)).replace(/~/g, "%7E");

async function writeBatches(svc: Service, pr: Principal, mems: Json[], keyPrefix: string, batch: number): Promise<{ ids: string[]; deduplicated: number }> {
  if (!Number.isSafeInteger(batch) || batch <= 0) throw new SmartwareError("invalid_parameter", "batchSize must be positive");
  const ids: string[] = [];
  let deduplicated = 0;
  for (let i = 0; i < mems.length; i += batch) {
    const chunk = mems.slice(i, i + batch);
    const r = await svc.remember({ memories: chunk, idempotency_key: `${keyPrefix}:${i / batch}:${digest(chunk)}` }, pr);
    ids.push(...r.ids);
    deduplicated += r.replayed ? r.ids.length : 0;
  }
  return { ids, deduplicated };
}

function parseJson(text: string, what: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new SmartwareError("invalid_parameter", `${what} is not valid JSON`);
  }
}

// ------------------------------------------------------------ MCP memory server
export async function importMcpMemory(svc: Service, pr: Principal, text: string, opts: ImportOptions = {}): Promise<Json> {
  const entities: Json[] = [], relations: Json[] = [];
  const trimmed = text.trim();
  const add = (x: any, line?: number) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) throw new SmartwareError("invalid_parameter", `memory.json${line ? ` line ${line}` : ""}: expected an object`);
    if (x.type === "entity" || (x.type === undefined && "entityType" in x)) {
      if (typeof x.name !== "string" || !x.name) throw new SmartwareError("invalid_parameter", "an entity needs a name");
      const observations = x.observations ?? [];
      if (!Array.isArray(observations) || !observations.every((o) => typeof o === "string")) {
        throw new SmartwareError("invalid_parameter", "entity observations must be an array of strings");
      }
      entities.push({ name: x.name, entityType: String(x.entityType ?? ""), observations: observations.filter(o => o.trim()) });
    } else if (x.type === "relation" || (x.type === undefined && "relationType" in x)) {
      if (typeof x.from !== "string" || typeof x.to !== "string" || typeof x.relationType !== "string") throw new SmartwareError("invalid_parameter", "a relation needs from, to and relationType");
      relations.push({ from: x.from, to: x.to, relationType: x.relationType });
    } else throw new SmartwareError("invalid_parameter", "expected an entity or relation");
  };
  // A pretty-printed object can also contain lines beginning with "{". Try the
  // complete document first, then JSON Lines with line-specific diagnostics.
  let doc: unknown;
  try { doc = JSON.parse(trimmed); } catch { /* JSON Lines */ }
  if (doc === undefined) {
    trimmed.split("\n").forEach((line, i) => {
      if (line.trim()) add(parseJson(line, `memory.json line ${i + 1}`), i + 1);
    });
  } else if (doc && typeof doc === "object" && ("entities" in doc || "relations" in doc)) {
    const { entities = [], relations = [] } = doc as Json;
    if (!Array.isArray(entities) || !Array.isArray(relations)) {
      throw new SmartwareError("invalid_parameter", "expected arrays of entities and relations");
    }
    for (const e of entities) add({ ...e, type: "entity" });
    for (const r of relations) add({ ...r, type: "relation" });
  } else add(doc, 1);
  const readers = opts.readers === undefined ? [`principal:${pr.id}`] : opts.readers;
  const entityId = (name: string) => `entity:${enc(name)}`;
  let createdEntities = 0, createdRelations = 0, addedObservations = 0;
  const skipped: Json[] = [];
  for (const e of entities) {
    const id = entityId(e.name), thread = `entity:${e.name}`;
    if (!(await svc.get([id], pr)).memories.length) {
      try {
        await svc.remember({ memories: [
          { id, kind: "entity", content: `${e.name} (${e.entityType})`, readers, thread,
            meta: { name: e.name, entityType: e.entityType, via: "mcp-memory" } },
          ...[...new Set<string>(e.observations)].map((content) => ({ kind: "observation", content, readers, thread, meta: { entity: e.name } })),
        ] }, pr);
        createdEntities++;
        continue;
      } catch (err) {
        if (!(err instanceof SmartwareError && err.code === "forbidden")) throw err;
        skipped.push({ entity: e.name, reason: "previously forgotten, or holds something that was" }); // add the rest one by one
      }
    }
    if (!e.observations.length) continue;
    const have = new Set<string>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: Json = await svc.list({ kinds: ["observation"], thread: `entity:${e.name}`, limit: 1000, cursor }, pr);
      for (const m of page.memories as Json[]) have.add(m.content);
      cursor = page.cursor;
    }
    for (const o of new Set<string>(e.observations)) {
      if (have.has(o)) continue;
      try {
        await svc.remember({ memories: [{ kind: "observation", content: o, readers, thread, meta: { entity: e.name } }] }, pr);
        addedObservations++;
      } catch (err) {
        if (err instanceof SmartwareError && err.code === "forbidden") skipped.push({ entity: e.name, observation: o, reason: "previously forgotten" });
        else throw err;
      }
    }
  }
  for (const rel of relations) {
    try {
      const from = entityId(rel.from), to = entityId(rel.to), type = "x-" + rel.relationType;
      if ((await svc.edges(from, pr)).some((edge) => edge.type === type && edge.from === from && edge.to === to)) continue;
      await svc.link({ from, to, type }, pr);
      createdRelations++;
    } catch (e) {
      if (e instanceof SmartwareError && e.code === "not_found") skipped.push({ relation: rel, reason: "endpoint entity not found" });
      else throw e;
    }
  }
  return { format: "mcp-memory", entities: entities.length, created_entities: createdEntities, added_observations: addedObservations,
    relations: relations.length, created_relations: createdRelations, skipped };
}

// ------------------------------------------------------------ mem0
export async function importMem0(svc: Service, pr: Principal, text: string, opts: ImportOptions = {}): Promise<Json> {
  const o = parseJson(text, "mem0 export");
  const rows: any[] = Array.isArray(o) ? o : Array.isArray(o?.results) ? o.results : Array.isArray(o?.memories) ? o.memories : null;
  if (!rows) throw new SmartwareError("invalid_parameter", "a mem0 export is a list of memories, or an object with results[] or memories[]");
  const readers = opts.readers === undefined ? [`principal:${pr.id}`] : opts.readers;
  const mems: Json[] = [];
  const skipped: Json[] = [];
  for (const [n, r] of rows.entries()) {
    const content = r?.memory ?? r?.text ?? r?.data?.memory;
    if (typeof content !== "string" || !content.trim()) { skipped.push({ index: n, reason: "no memory text" }); continue; }
    const ids = { user: r.user_id ?? undefined, agent: r.agent_id ?? undefined, run: r.run_id ?? undefined };
    if (ids.user === undefined && ids.agent === undefined && ids.run === undefined) { skipped.push({ index: n, reason: "no user_id, agent_id or run_id" }); continue; }
    const scope = ["mem0", ...Object.entries(ids).flatMap(([k, v]) => v === undefined ? [] : [k, enc(v)])].join("/");
    const m: Json = { kind: "fact", origin: "imported", content, scope, readers, actor: String(ids.user ?? ids.agent ?? "mem0"),
      sources: [{ uri: `mem0://memories/${enc(r.id ?? n)}` }],
      meta: { via: "mem0", ...(r.metadata && typeof r.metadata === "object" ? { mem0: r.metadata } : {}), ...(r.hash ? { mem0_hash: String(r.hash) } : {}),
        ...(r.id ? { mem0_id: String(r.id) } : {}) } };
    if (typeof r.created_at === "string" && r.created_at) m.event_time = r.created_at;
    if (Array.isArray(r.categories) && r.categories.every((c: unknown) => typeof c === "string")) m.meta.mem0_categories = r.categories;
    mems.push(m);
  }
  const w = await writeBatches(svc, pr, mems, "mem0", opts.batchSize ?? 100);
  return { format: "mem0", memories: rows.length, written: w.ids.length, deduplicated: w.deduplicated, skipped };
}

// ------------------------------------------------------------ Letta agent file
const SKIP_USER_TYPES = new Set(["heartbeat", "login", "system_alert"]);

function lettaText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((p) => p && typeof p === "object" && (p.type ?? "text") === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
  return "";
}

function lettaMessage(m: Json, reasoning: boolean): [string | null, string, string] {
  const role = m.role;
  let text = lettaText(m.content ?? m.text);
  if (role === "system") return [null, "system", "system_messages"];
  if (role === "tool") return [null, "tool", "tool_messages"];
  if (role === "user") {
    let wrapped: any = null;
    try { wrapped = JSON.parse(text); } catch { /* plain text */ }
    if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped) && "type" in wrapped) {
      if (SKIP_USER_TYPES.has(wrapped.type)) return [null, "user", "heartbeats"];
      if (typeof wrapped.message === "string") text = wrapped.message;
    }
    return [text.trim() ? text : null, "user", "empty_messages"];
  }
  if (role === "assistant") {
    const replies: string[] = [];
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    for (const tc of calls) {
      const fn = tc?.function;
      if (fn?.name !== "send_message") continue;
      let args = fn.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { continue; }
      }
      if (typeof args?.message === "string") replies.push(args.message);
    }
    if (!calls.length) replies.push(text);
    else if (reasoning && text.trim() && !replies.includes(text)) replies.unshift(`(thinking) ${text}`);
    const body = replies.join("\n");
    return [body.trim() ? body : null, "assistant", "tool_calls_without_reply"];
  }
  return [null, String(role), "other_roles"];
}

export async function importLetta(svc: Service, pr: Principal, text: string, opts: ImportOptions = {}): Promise<Json> {
  const data = parseJson(text, "agent file");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SmartwareError("invalid_parameter", "an agent file is a JSON object");
  let fmt: string;
  let agents: Array<[Json, Json[]]>;
  const batch = opts.batchSize ?? 100;
  if (Array.isArray(data.agents)) {
    const blocks = new Map<string, Json>();
    for (const b of data.blocks ?? []) if (b && typeof b === "object") blocks.set(b.id, b);
    agents = data.agents.filter((a: any) => a && typeof a === "object").map((a: Json) => [a, [
      ...(a.block_ids ?? []).filter((i: string) => blocks.has(i)).map((i: string) => blocks.get(i)!),
      ...(a.core_memory ?? []).filter((b: any) => b && typeof b === "object")]]);
    fmt = "multi";
  } else if ("core_memory" in data || "messages" in data) {
    agents = [[data, (data.core_memory ?? []).filter((b: any) => b && typeof b === "object")]];
    fmt = "agent";
  } else throw new SmartwareError("invalid_parameter", "not a Letta agent file: expected core_memory/messages or agents/blocks");
  const readers = opts.readers === undefined ? [`principal:${pr.id}`] : opts.readers;
  const summaries: Json[] = [];
  for (const [agent, blocks] of agents) {
    const name = String(agent.name ?? agent.id ?? "letta-agent");
    const agentKey = enc(agent.id ?? name);
    const scope = `letta/${enc(name)}`;
    const skipped: Record<string, number> = {};
    const skip = (r: string) => { skipped[r] = (skipped[r] ?? 0) + 1; };
    const profiles: Json[] = [];
    for (const b of blocks) {
      const value = b.value, label = b.label || "block";
      if (typeof value !== "string" || !value.trim()) { skip("empty_blocks"); continue; }
      const meta: Json = { block_label: label, letta_agent: name };
      if (b.limit !== undefined && b.limit !== null) meta.block_limit = b.limit;
      if (b.description) meta.block_description = b.description;
      profiles.push({ kind: "profile", load: "always", origin: "imported", content: value, scope, thread: `${name}/core-memory`, readers,
        sources: [{ uri: `letta-af://${enc(name)}/blocks/${enc(label)}` }], meta });
    }
    const events: Json[] = [];
    (Array.isArray(agent.messages) ? agent.messages : []).forEach((m: any, n: number) => {
      if (!m || typeof m !== "object") return;
      const [t, role, reason] = lettaMessage(m, Boolean(opts.includeReasoning));
      if (t === null) { skip(reason); return; }
      const ev: Json = { kind: "event", origin: "imported", content: t, role, actor: role === "assistant" ? name : (m.name || "user"),
        thread: name, seq: n, scope, readers, sources: [{ uri: `letta-af://${enc(name)}/messages/${enc(m.id || n)}` }], meta: { letta_agent: name } };
      if (m.id) ev.meta.letta_message_id = m.id;
      if (m.created_at) ev.event_time = m.created_at;
      events.push(ev);
    });
    const docs: Json[] = [];
    const passages: any[] = [...(agent.passages ?? []), ...(agent.archival_memory ?? [])];
    if (agent !== data && typeof agent.id === "string" && agent.id.trim()) {
      passages.push(...(data.passages ?? []).filter((x: Json) => x?.agent_id === agent.id));
    }
    passages.forEach((p, n) => {
      const t = p && typeof p === "object" ? p.text : typeof p === "string" ? p : null;
      if (typeof t !== "string" || !t.trim()) { skip("empty_passages"); return; }
      const d: Json = { kind: "document", origin: "imported", content: t, scope, thread: `${name}/archival`, readers,
        sources: [{ uri: `letta-af://${enc(name)}/passages/${enc((p && typeof p === "object" ? p.id : null) ?? n)}` }], meta: { letta_agent: name } };
      if (p && typeof p === "object" && p.created_at) d.event_time = p.created_at;
      docs.push(d);
    });
    const a = await writeBatches(svc, pr, profiles, `letta:${agentKey}:blocks`, batch);
    const b = await writeBatches(svc, pr, events, `letta:${agentKey}:messages`, batch);
    const c = await writeBatches(svc, pr, docs, `letta:${agentKey}:passages`, batch);
    summaries.push({ agent: name, thread: name, scope, profile_ids: a.ids, event_ids: b.ids, document_ids: c.ids,
      deduplicated: a.deduplicated + b.deduplicated + c.deduplicated, skipped,
      not_imported: ["tools", "tool_rules", "llm_config", "embedding_config", "system"].filter((k) => agent[k]) });
  }
  const md = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
  return { format: "letta", layout: fmt, version: data.version ?? md.revision_id ?? null, level: "L2", agents: summaries };
}

export async function importFrom(format: string, svc: Service, pr: Principal, text: string, opts: ImportOptions = {}): Promise<Json> {
  if (format === "mcp-memory") return importMcpMemory(svc, pr, text, opts);
  if (format === "mem0") return importMem0(svc, pr, text, opts);
  if (format === "letta") return importLetta(svc, pr, text, opts);
  throw new SmartwareError("invalid_parameter", `format must be one of ${IMPORT_FORMATS.join(", ")}`);
}
