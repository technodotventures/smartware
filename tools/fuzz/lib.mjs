// Storage fixtures shared by the persistence fuzzer and its operation generator.
import { Service, SqliteStore, PgStore, Principal, HashingEncoder, chooseRanker } from "../../packages/core/dist/index.js";
import { randomBytes } from "node:crypto";

// SMARTWARE_FUZZ_PG=postgres://... runs the same checks against the Postgres store (one fresh schema per run)
const PG = process.env.SMARTWARE_FUZZ_PG;
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export { Principal };
const enc = new HashingEncoder();
const params = chooseRanker("auto", enc.name).params;

let scratch;
export function tmpdb(tag) {
  if (PG) return `pg:fuzz_${tag.replace(/[^a-z0-9_]/gi, "").toLowerCase()}_${randomBytes(4).toString("hex")}`;
  if (!scratch) {
    scratch = mkdtempSync(join(tmpdir(), "smartware-fuzz-"));
    process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
  }
  return join(scratch, tag + ".sqlite");
}

function storeFor(path) {
  if (!path) return null;
  if (path.startsWith("pg:")) {
    const u = new URL(PG);
    u.searchParams.set("schema", path.slice(3));
    return new PgStore(u.toString(), { leaseMs: 60_000, nodeId: "fuzz-node", exactNodeId: true }); // live and reopened act as one node
  }
  return new SqliteStore(path);
}

export function open(path, opts = {}) {
  return new Service(enc, { params, store: storeFor(path), secretScan: false, ...opts });
}

export const star = (tenant) => new Principal("root", ["*"], tenant);

const TABLES = ["meta", "memories", "claims", "dedup", "idem", "blocked", "edges", "tombstones", "changes", "audit", "jobs", "feedback", "counters"];

/** Every table of a store, as sorted JSON lines (for "store unchanged" checks). */
export async function dumpStore(svc) {
  const out = {};
  if (svc.store.kind === "postgres") {
    for (const t of TABLES) out[t] = (await svc.store.pool.query(`SELECT * FROM ${svc.store.t(t)}`)).rows.map((r) => JSON.stringify(r)).sort();
    return out;
  }
  const db = svc.store.db;
  for (const t of TABLES) out[t] = db.prepare(`SELECT * FROM ${t === "meta" ? "smartware_meta" : t}`).all().map((r) => JSON.stringify(r)).sort();
  return out;
}
