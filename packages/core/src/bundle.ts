import { createHash } from "node:crypto";
import type { Engine } from "./engine.js";
import { KINDS, LOADS, ORIGINS, STATUSES, memoryFromJson, type Memory, type Principal } from "./model.js";
import { checkAliases, checkOptions, enumValue, hasInvalidValue, integer, jsonDepth, META_MAX_DEPTH, numberInRange, parseClaim, parseSources,
  SmartwareError, strings, timestamp, validateEdge, type Json } from "./validation.js";

export const ENGINE_ID = /^mem_[0-9a-f]{24}$/;

function parseLines(text: unknown, name: string): Json[] {
  if (typeof text !== "string") throw new SmartwareError("invalid_parameter", `${name} must be a string`);
  try {
    return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch {
    throw new SmartwareError("invalid_parameter", `bad JSON in ${name}`);
  }
}

/** Validate the entire export before the service starts its write transaction. */
export function parseBundle(bundle: unknown, t: string) {
  if (bundle === null || typeof bundle !== "object" || typeof (bundle as Json)["memories.jsonl"] !== "string") {
    throw new SmartwareError("invalid_parameter", "bundle needs memories.jsonl");
  }
  const b = bundle as Json;
  const man = b.manifest === undefined ? {} : b.manifest;
  if (!man || typeof man !== "object" || Array.isArray(man)) throw new SmartwareError("invalid_parameter", "manifest must be an object");
  if (man.tenant !== undefined && man.tenant !== t) throw new SmartwareError("forbidden", "bundle tenant mismatch");
  const rows = parseLines(b["memories.jsonl"], "memories.jsonl");
  if (man.count !== undefined && man.count !== rows.length) throw new SmartwareError("invalid_parameter", "bundle count mismatch");
  if (man.sha256 !== undefined && man.sha256 !== createHash("sha256").update(b["memories.jsonl"]).digest("hex")) {
    throw new SmartwareError("invalid_parameter", "bundle hash mismatch");
  }
  const ids = new Set<string>();
  for (const d of rows) {
    if (!d || typeof d.id !== "string" || !d.id || d.id.includes("~") || ids.has(d.id) || hasInvalidValue(d) ||
        typeof d.content !== "string" || (d.meta !== undefined && (!d.meta || typeof d.meta !== "object" || Array.isArray(d.meta))) ||
        (d.superseded_by != null && typeof d.superseded_by !== "string")) {
      throw new SmartwareError("invalid_parameter", "invalid or duplicate memories.jsonl record");
    }
    if (d.tenant !== undefined && d.tenant !== t) throw new SmartwareError("forbidden", "bundle tenant mismatch");
    d.tenant = t;
    ids.add(d.id);
    if (jsonDepth(d.meta, 0) > META_MAX_DEPTH) throw new SmartwareError("invalid_parameter", "meta too deep");
    parseClaim(d.claim);
    parseSources(d.sources);
    checkOptions(d, [], ["kind", "scope", "thread", "actor", "role"]);
    if (d.kind !== undefined && !d.kind.startsWith("x-")) enumValue(d.kind, KINDS, "kind");
    if (d.origin !== undefined) enumValue(d.origin, ORIGINS, "origin");
    if (d.load !== undefined) enumValue(d.load, LOADS, "load");
    if (d.status !== undefined) enumValue(d.status, STATUSES, "status");
    for (const key of ["observed_at", "event_time", "valid_from", "valid_to", "expires_at"]) timestamp(d[key]);
    const meta = d.meta ?? {};
    checkOptions(meta, ["_explicit_superseded"], ["_creator", "_idempotency_key"]);
    if (d.kind === "entity" && meta.aliases !== undefined) checkAliases(meta.aliases);
    if (meta.entities !== undefined) strings(meta.entities, "meta.entities");
    if (meta.time_refs !== undefined && (!Array.isArray(meta.time_refs) || !meta.time_refs.every((pair: unknown) =>
      Array.isArray(pair) && pair.length === 2 && pair.every((x) => typeof x === "string")))) {
      throw new SmartwareError("invalid_parameter", "meta.time_refs must be a list of string pairs");
    }
    timestamp(meta._valid_to);
    if ("version" in d) integer(d.version, "version", 1);
    if ("seq" in d) integer(d.seq, "seq");
    if ("support" in d) integer(d.support, "support", 0);
    if ("confidence" in d) numberInRange(d.confidence, "confidence", 0, 1);
    for (const key of ["supersedes", "derived_from", "labels"]) if (key in d) strings(d[key], key);
    for (const key of ["readers", "writers"]) if (key in d) strings(d[key], key, true);
    if (meta._supersedable_by !== undefined) strings(meta._supersedable_by, "_supersedable_by");
    if (meta._wseq !== undefined) integer(meta._wseq, "_wseq", 0, Number.MAX_SAFE_INTEGER - 1);
  }
  const edgeRows = parseLines("edges.jsonl" in b ? b["edges.jsonl"] : "", "edges.jsonl");
  ids.clear();
  for (const e of edgeRows) {
    if (e === null || typeof e !== "object" || Array.isArray(e) || typeof e.from !== "string" || typeof e.to !== "string" ||
        !e.from || !e.to || hasInvalidValue(e) || (e.id !== undefined && (typeof e.id !== "string" || !e.id || ids.has(e.id)))) {
      throw new SmartwareError("invalid_parameter", "every edges.jsonl line is an edge with string from and to");
    }
    validateEdge(e);
    if (e.id !== undefined) ids.add(e.id);
    if (e.tenant !== undefined && e.tenant !== t) throw new SmartwareError("forbidden", "edge tenant mismatch");
  }
  const tombRows: Json[] = "tombstones" in man ? man.tombstones : [];
  if (!Array.isArray(tombRows)) {
    throw new SmartwareError("invalid_parameter", "manifest.tombstones is a list of objects with a string id");
  }
  ids.clear();
  for (const tomb of tombRows) {
    if (!tomb || typeof tomb.id !== "string" || !tomb.id || tomb.id.includes("~") || ids.has(tomb.id) || hasInvalidValue(tomb)) {
      throw new SmartwareError("invalid_parameter", "invalid or duplicate tombstone");
    }
    if (tomb.tenant !== undefined && tomb.tenant !== t) throw new SmartwareError("forbidden", "tombstone tenant mismatch");
    ids.add(tomb.id);
  }
  return { rows, edgeRows, tombRows };
}

/** Resolve every reference in the same namespace as the record, including claim history. */
export function bundleMemory(row: Json, resolve: (id: string) => string): Memory {
  const { written_by: _writer, ...record } = row;
  const meta = { ...record.meta };
  try {
    if (meta._supersedable_by) meta._supersedable_by = meta._supersedable_by.map(resolve);
    return memoryFromJson({
      ...record, meta, id: resolve(row.id),
      supersedes: (row.supersedes ?? []).map(resolve),
      superseded_by: row.superseded_by ? resolve(row.superseded_by) : null,
      derived_from: (row.derived_from ?? []).map(resolve),
    });
  } catch (e) {
    throw new SmartwareError("invalid_parameter", `bad record: ${(e as Error).message}`);
  }
}

/** M67 compares against a fresh index in export order. Equal text with distinct IDs must stay distinct. */
export function replayVisible(engine: Engine, principal: Principal, jsonl: string): Memory[] {
  const resolve = (id: string) => ENGINE_ID.test(id) ? id : `${id}~${principal.tenant}`;
  const visible = parseLines(jsonl, "memories.jsonl").map((row) => bundleMemory(row, resolve))
    .filter((record) => engine.readable(record, principal, ["secret"]));
  engine.remember(visible, principal, true, false);
  return visible;
}
