import { pyCmp, type Claim, type Source } from "./model.js";
import { parseTime, type Micros } from "./time.js";

export class SmartwareError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, any> = {}) {
    super(message);
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

export type Json = Record<string, any>;

/** Client meta may nest this deep (it is stored, exported and serialised recursively). */
export const META_MAX_DEPTH = 32;

/** Depth of a JSON value, stopping as soon as it passes the limit (so a hostile value costs little). */
export function jsonDepth(v: unknown, d: number): number {
  if (d > META_MAX_DEPTH || v === null || typeof v !== "object") return d;
  let m = d + 1;
  for (const x of Array.isArray(v) ? v : Object.values(v as Json)) {
    m = Math.max(m, jsonDepth(x, d + 1));
    if (m > META_MAX_DEPTH) break;
  }
  return m;
}

export function hasInvalidValue(v: unknown, depth = 0): boolean {
  if (typeof v === "string") return v.includes("\0") || !v.isWellFormed();
  if (typeof v === "number") return !Number.isFinite(v);
  if (depth > 64 || v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => hasInvalidValue(x, depth + 1));
  return Object.entries(v as Json).some(([k, x]) => hasInvalidValue(k, depth + 1) || hasInvalidValue(x, depth + 1));
}

const NESTED = new Set(["memory", "claim", "source"]);

export function checkKeys(body: unknown, allowed: Set<string>, where: string): asserts body is Json {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new SmartwareError("invalid_parameter", `${where}: expected an object`);
  }
  if (!NESTED.has(where) && hasInvalidValue(body)) {
    throw new SmartwareError("invalid_parameter", `${where}: expected finite numbers and valid Unicode without NUL`);
  }
  const extra = Object.keys(body).filter((k) => !allowed.has(k)).sort(pyCmp);
  if (extra.length) {
    throw new SmartwareError("unsupported_parameter", `${where}: unsupported parameter(s) ${pyList(extra)}`, { parameters: extra });
  }
}

export const pyList = (xs: string[]) => "[" + xs.map((x) => `'${x}'`).join(", ") + "]";

export function enumValue<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  if (typeof v !== "string") throw new SmartwareError("invalid_parameter", `${name} must be a string`);
  if (!(allowed as readonly unknown[]).includes(v)) {
    throw new SmartwareError("unsupported_parameter", `${name} ${pyRepr(v)} not in ${pyList([...allowed])}`);
  }
  return v as T;
}

export const pyRepr = (v: unknown) => (typeof v === "string" ? `'${v}'` : v === undefined || v === null ? "None" : String(v));

/** ISO 8601 / RFC 3339 timestamps only; numbers are rejected rather than guessed at (M18). */
export function timestamp(v: unknown): Micros | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") {
    throw new SmartwareError("invalid_parameter", `bad timestamp ${pyRepr(v)}: use ISO 8601, e.g. 2026-05-12T09:30:00Z`);
  }
  try {
    return parseTime(v);
  } catch {
    throw new SmartwareError("invalid_parameter", `bad timestamp ${pyRepr(v)}`);
  }
}

export function strings(v: unknown, name: string): string[];
export function strings(v: unknown, name: string, nullable: true): string[] | null;
export function strings(v: unknown, name: string, nullable = false): string[] | null {
  if ((v === null || v === undefined) && nullable) return null;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    throw new SmartwareError("invalid_parameter", `${name} must be a list of strings`);
  }
  return [...v];
}

export function checkOptions(body: Json, flags: string[], texts: string[] = []) {
  for (const name of flags) {
    if (body[name] !== undefined && typeof body[name] !== "boolean") throw new SmartwareError("invalid_parameter", `${name} must be a boolean`);
  }
  for (const name of texts) {
    if (body[name] !== undefined && typeof body[name] !== "string") throw new SmartwareError("invalid_parameter", `${name} must be a string`);
  }
}

export function integer(v: unknown, name: string, lo?: number, hi?: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new SmartwareError("invalid_parameter", `${name} must be an integer`);
  }
  if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) {
    throw new SmartwareError("invalid_parameter", `${name} must be within [${lo ?? "None"}, ${hi ?? "None"}]`);
  }
  return v;
}

export function numberInRange(v: unknown, name: string, lo?: number, hi?: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new SmartwareError("invalid_parameter", `${name} must be a number`);
  if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) {
    throw new SmartwareError("invalid_parameter", `${name} must be within [${lo ?? "None"}, ${hi ?? "None"}]`);
  }
  return v;
}

const MAX_ALIASES = 32;

/** An entity's meta.aliases (spec §3.4): a list of up to 32 non-empty strings of at most 200 characters. */
export function checkAliases(a: unknown): void {
  if (!Array.isArray(a) || a.length > MAX_ALIASES || !a.every((x) => typeof x === "string" && x.length <= 400 && x.trim() && Array.from(x).length <= 200)) {
    throw new SmartwareError("invalid_parameter", `meta.aliases on an entity is a list of up to ${MAX_ALIASES} non-empty strings of at most 200 characters`);
  }
}

const CLAIM_KEYS = new Set(["subject", "predicate", "object", "cardinality"]);
const SOURCE_KEYS = new Set(["uri", "span", "hash", "observed_at"]);

export function parseClaim(value: unknown): Claim | null {
  if (value == null) return null;
  checkKeys(value, CLAIM_KEYS, "claim");
  const { subject, predicate, object, cardinality = "one" } = value;
  if (![subject, predicate, object].every((v) => typeof v === "string" && v)) {
    throw new SmartwareError("invalid_parameter", "claim needs string subject, predicate and object");
  }
  return { subject, predicate, object, cardinality: enumValue(cardinality, ["one", "many"], "claim.cardinality") };
}

export function parseSources(value: unknown = []): Source[] {
  if (!Array.isArray(value)) throw new SmartwareError("invalid_parameter", "sources must be a list");
  return value.map((source) => {
    checkKeys(source, SOURCE_KEYS, "source");
    if (typeof source.uri !== "string" || !Object.values(source).every((v) => typeof v === "string")) {
      throw new SmartwareError("invalid_parameter", "source needs a uri and string fields");
    }
    const { uri, span = "", hash = "", observed_at = "" } = source;
    return { uri, span, hash, observed_at };
  });
}

const LINK_TYPES = ["about", "mentions", "part_of", "follows", "causes", "supports", "contradicts", "supersedes",
  "derived_from", "relates"];

export function validateEdge(edge: Json) {
  if (typeof edge.type !== "string") throw new SmartwareError("invalid_parameter", "edges need a string type");
  if (!edge.type.startsWith("x-")) enumValue(edge.type, LINK_TYPES, "type");
  timestamp(edge.valid_from);
  timestamp(edge.valid_to);
  parseSources(edge.sources);
}
