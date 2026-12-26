// Smartware service layer (spec §4): the verbs with request validation, principal binding, concurrency control,
// governance (§6) and lifecycle (§7). A port of smartware/api.py; the conformance suite and the doctor test both.
//
// Transports call Service methods with a principal resolved from credentials, never from request bodies.
// Every response carries request_id and degraded[]. Client-supplied ids are unique per tenant (M02): they are
// stored as `<id>~<tenant>` and every response shows the client's own id.
import { createHash, randomBytes } from "node:crypto";
import { aliasesOf, Engine, newJournal } from "./engine.js";
import type { Encoder } from "./encoders.js";
import { EXTRACTION_KINDS, extractFrom, type ExtractionKind } from "./extract.js";
import type { ChatModel } from "./llm.js";
import { claimKey, contentHash, dedupKey, type ContextPack, KINDS, makeMemory, memoryFromJson, memoryToJson, ORIGINS, Principal,
  pyCmp, recallRequest, type Claim, type Memory, type RecallRequest, type Source } from "./model.js";
import type { Params } from "./params.js";
import { FEATURES } from "./params.js";
import { pyDumps } from "./pyjson.js";
import { scanSecrets } from "./secrets.js";
import { emptyDelta, SqliteStore, type Store, type StoreDelta } from "./store.js";
import { countTokens, sentences, stem, STOPWORDS, stripTrailingSlashes, terms, words } from "./text.js";
import { epochSeconds, isoformat, MIN_TIME, nowMicros, parseTime, type Micros } from "./time.js";

export const SPEC_VERSION = "0.1";
export const ENGINE_VERSION = "2.0.0";
export const ROLES = ["user", "assistant", "system", "tool", "human", "connector"];
export const LOADS = ["always", "on_scope", "on_query"];
export const WAITS = ["accepted", "stored", "indexed"];
export const DEFAULT_RECALL_BUDGET = 2000;
export const MAX_ITEMS = 200, MAX_BUDGET = 32000;
const ENGINE_ID = /^mem_[0-9a-f]{24}$/;

export class SmartwareError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, any> = {}) {
    super(message);
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

type Json = Record<string, any>;

/** Client meta may nest this deep (it is stored, exported and serialised recursively). */
export const META_MAX_DEPTH = 32;

/** Depth of a JSON value, stopping as soon as it passes the limit (so a hostile value costs little). */
function jsonDepth(v: unknown, d: number): number {
  if (d > META_MAX_DEPTH || v === null || typeof v !== "object") return d;
  let m = d + 1;
  for (const x of Array.isArray(v) ? v : Object.values(v as Json)) {
    m = Math.max(m, jsonDepth(x, d + 1));
    if (m > META_MAX_DEPTH) break;
  }
  return m;
}

/** The id an imported engine id takes when it collides with another tenant's: derived from the tenant and the old
 * id, so importing the same bundle twice maps it the same way (and de-duplicates instead of copying). */
function remapId(tenant: string, old: string): string {
  return "mem_" + createHash("sha256").update(`${tenant}\0${old}`).digest("hex").slice(0, 24);
}

// Match the index's stable thread order. Equal keys retain insertion order across stores.
function compareThread(a: Memory, b: Memory): number {
  return a.seq - b.seq || (a.observed_at ?? MIN_TIME) - (b.observed_at ?? MIN_TIME);
}

function resourceUri(tenant: string, kind: string, id: string): string {
  return `smartware://${encodeURIComponent(tenant)}/${kind}/${encodeURIComponent(id)}`;
}

function hasNul(v: unknown, depth = 0): boolean {
  if (typeof v === "string") return v.includes("\0");
  if (depth > 64 || v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => hasNul(x, depth + 1));
  return Object.entries(v as Json).some(([k, x]) => hasNul(k, depth + 1) || hasNul(x, depth + 1));
}

const NESTED = new Set(["memory", "claim", "source"]);

function sortedKeys(o: Json): Json {
  const out: Json = {};
  for (const k of Object.keys(o).sort(pyCmp)) out[k] = o[k];
  return out;
}

function checkKeys(body: unknown, allowed: Set<string>, where: string): asserts body is Json {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new SmartwareError("invalid_parameter", `${where}: expected an object`);
  }
  if (!NESTED.has(where) && hasNul(body)) {
    // NUL is never meaningful in memory text or ids, and stores and keys cannot carry it safely
    throw new SmartwareError("invalid_parameter", `${where}: strings may not contain the NUL character`);
  }
  const extra = Object.keys(body).filter((k) => !allowed.has(k)).sort(pyCmp);
  if (extra.length) {
    throw new SmartwareError("unsupported_parameter", `${where}: unsupported parameter(s) ${pyList(extra)}`, { parameters: extra });
  }
}

const pyList = (xs: string[]) => "[" + xs.map((x) => `'${x}'`).join(", ") + "]";

function enumv<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  if (!(allowed as readonly unknown[]).includes(v)) {
    throw new SmartwareError("unsupported_parameter", `${name} ${pyRepr(v)} not in ${pyList([...allowed])}`);
  }
  return v as T;
}

const pyRepr = (v: unknown) => (typeof v === "string" ? `'${v}'` : v === undefined || v === null ? "None" : String(v));

/** ISO 8601 / RFC 3339 timestamps only; numbers are rejected rather than guessed at (M18). */
function ts(v: unknown): Micros | null {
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

function strs(v: unknown, name: string, nullable = false): string[] | null {
  if ((v === null || v === undefined) && nullable) return null;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    throw new SmartwareError("invalid_parameter", `${name} must be a list of strings`);
  }
  return [...v];
}

function checkWriteOptions(body: Json, flags: string[], text: string) {
  for (const name of flags) {
    if (body[name] !== undefined && typeof body[name] !== "boolean") throw new SmartwareError("invalid_parameter", `${name} must be a boolean`);
  }
  if (body[text] !== undefined && typeof body[text] !== "string") throw new SmartwareError("invalid_parameter", `${text} must be a string`);
}

function int(v: unknown, name: string, lo?: number, hi?: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new SmartwareError("invalid_parameter", `${name} must be an integer`);
  }
  if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) {
    throw new SmartwareError("invalid_parameter", `${name} must be within [${lo ?? "None"}, ${hi ?? "None"}]`);
  }
  return v;
}

function num(v: unknown, name: string, lo?: number, hi?: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new SmartwareError("invalid_parameter", `${name} must be a number`);
  if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) {
    throw new SmartwareError("invalid_parameter", `${name} must be within [${lo ?? "None"}, ${hi ?? "None"}]`);
  }
  return v;
}

export const REMEMBER_KEYS = new Set(["memories", "mode", "idempotency_key", "if_version", "wait", "allow_reingest"]);
export const MEM_KEYS = new Set(["id", "kind", "content", "claim", "scope", "readers", "writers", "actor", "role", "origin",
  "thread", "seq", "event_time", "valid_from", "valid_to", "expires_at", "sources", "derived_from", "labels", "load",
  "confidence", "support", "meta", "supersedes"]);
export const RECALL_KEYS = new Set(["query", "queries", "as_of", "known_at", "scope", "kinds", "budget", "granularity",
  "include", "time", "mode", "min_coverage", "cursor"]);
export const FORGET_KEYS = new Set(["ids", "mode", "cascade", "dry_run", "reason", "allow_reingest"]);
const LINK_TYPES = ["about", "mentions", "part_of", "follows", "causes", "supports", "contradicts", "supersedes",
  "derived_from", "relates"];

export function isAdmin(pr: Principal): boolean {
  return pr.groups.has("*") || pr.groups.has("admin");
}

const rid = () => "req_" + randomBytes(8).toString("hex");
const env = (out: Json): Json => {
  if (!("degraded" in out)) out.degraded = [];
  out.request_id = rid();
  return out;
};

export interface ServiceOptions {
  params?: Params;
  tokenizer?: string;
  store?: Store | null;
  /** With a shared store: release a tenant's lease and unload it after this long without requests (default 10 min). */
  idleTenantMs?: number;
  /** With a shared store: hand this process's leases back on close (default true), so another node can take over at once. */
  releaseLeasesOnClose?: boolean;
  /** Label content that looks like a credential as secret (default true). */
  secretScan?: boolean;
  encoderName?: string;
  rankerName?: string;
  notes?: string[];
  /** Persist remote-encoder vectors in the store so restarts do not re-embed. */
  cacheVectors?: boolean;
  /** The Model port (spec §4.6): enables model-backed reflect (extraction of facts, preferences and rules). */
  model?: ChatModel;
}

interface ChangeEntry extends Json { cursor: number; _iid: string; tenant: string }

/** One async lock: verbs run one at a time, so engine state is never observed half-written. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const r = this.tail.then(fn);
    this.tail = r.then(() => undefined, () => undefined);
    return r;
  }
}

export class Service {
  readonly engine: Engine;
  readonly tokenizer: string;
  readonly store: Store | null;
  readonly secretScan: boolean;
  encoderName: string;
  rankerName: string;
  notes: string[];
  keys = new Map<string, string[]>();
  jobs = new Map<string, Json>();
  private extractions = new Map<string, Promise<void>>();
  /** Per tenant: whether any entity record has aliases, as of a mutation count (recall skips alias lookup if not). */
  private aliasGate = new Map<string, [string, boolean]>();
  feedbackLog: Json[] = [];
  edgesMap = new Map<string, Json>();
  tombstones = new Map<string, Json>();
  blocked = new Map<string, string[]>();
  changeFeed = new Map<string, ChangeEntry[]>();
  changeCount = new Map<string, number>();
  private loaded = new Set<string>();
  private indexRepairs = new Map<string, { claims: Set<string>; hashes: Set<string> }>();
  private lock = new Mutex();
  // per-verb persistence journal (service side; the engine keeps its own)
  private jIdem = new Set<string>();
  private jJobs = new Set<string>();
  private jEdges = new Set<string>();
  private jTomb = new Set<string>();
  private jBlocked = new Set<string>();
  private jChanges: ChangeEntry[] = [];
  private jFeedback: Json[] = [];
  private jEdgeDel = new Set<string>();
  private initP: Promise<void> | null = null;
  /** Lease epochs of the tenants this process holds (shared stores only). */
  private held = new Map<string, { epoch: number; until: number }>();
  private lastUsed = new Map<string, number>();
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private tickP: Promise<void> | null = null;
  private closing = false;
  private readonly idleTenantMs: number;
  private readonly releaseOnClose: boolean;

  /** The Model port, when model-backed reflect is enabled. */
  readonly model: ChatModel | null;

  constructor(readonly enc: Encoder, opts: ServiceOptions = {}) {
    this.engine = new Engine(enc, opts.params);
    this.tokenizer = opts.tokenizer ?? "smartware-approx-1";
    this.store = opts.store ?? null;
    this.secretScan = opts.secretScan ?? true;
    this.encoderName = opts.encoderName ?? enc.name;
    this.rankerName = opts.rankerName ?? `smartware-${this.engine.p.ranker}-1`;
    this.notes = opts.notes ?? [];
    this.idleTenantMs = opts.idleTenantMs ?? 10 * 60_000;
    this.releaseOnClose = opts.releaseLeasesOnClose ?? true;
    this.model = opts.model ?? null;
    if (this.store && opts.cacheVectors !== false && "persist" in enc) {
      const st = this.store;
      enc.persist = { get: (e, h) => st.getVector(e, h), put: (e, h, v) => st.putVector(e, h, v) };
    }
    if (this.store instanceof SqliteStore) this.applyMeta(this.store.metaSync(), (d) => (this.store as SqliteStore).flushSync(d));
  }

  /** Read the store's global metadata once (the snapshot secret and counters); creates the secret on a new store. */
  ready(): Promise<void> {
    if (!this.store) return Promise.resolve();
    if (!this.initP) {
      this.initP = (async () => {
        if (!(this.store instanceof SqliteStore)) {
          const pending: StoreDelta[] = [];
          this.applyMeta(await this.store!.meta(), (d) => pending.push(d));
          for (const d of pending) await this.store!.flush(d);
        }
        if (this.store!.leases) this.startLeaseTimer();
      })();
      this.initP.catch(() => { this.initP = null; });
    }
    return this.initP;
  }

  private applyMeta(meta: Record<string, string>, write: (d: StoreDelta) => void) {
    if (meta.secret) this.engine.secret = Buffer.from(meta.secret, "hex");
    else write({ ...emptyDelta(), meta: { secret: this.engine.secret.toString("hex") } });
    if (meta.encoder !== this.encoderName) {
      // indexes are built in memory from the records, so a new encoder needs no migration: each tenant is indexed
      // with it when first loaded (in the background at start, unless preloading is off)
      if (meta.encoder) this.notes.push(`encoder changed from ${meta.encoder} to ${this.encoderName}: each tenant is re-indexed with it when first loaded`);
      write({ ...emptyDelta(), meta: { encoder: this.encoderName } });
    }
    this.engine.epoch = Number(meta.epoch ?? 0);
    this.engine.wseq = Math.max(this.engine.wseq, Number(meta.wseq ?? 0));
    this.engine.mutations = Number(meta.mutations ?? 0);
    this.engine.ordSeq = Math.max(this.engine.ordSeq, Number(meta.max_ord ?? 0));
  }

  // ------------------------------------------------------------ tenant leases (shared stores)
  /** Which process serves a tenant: this one (taking the lease if it is free), or another node at `url`. */
  async route(t: string): Promise<{ mine: true } | { mine: false; owner: string; url: string | null }> {
    try {
      await this.ready();
      const L = this.store?.leases;
      if (!L || this.holds(t)) return { mine: true };
      return await this.lock.run(() => this.acquire(t));
    } catch (e) {
      if (!(e instanceof SmartwareError) && (e as any)?.unavailable) throw new SmartwareError("unavailable", "the store could not be reached; retry");
      throw e;
    }
  }

  /** Held, and not past the point where it may have expired without this process noticing. */
  private holds(t: string): boolean {
    const h = this.held.get(t);
    return h !== undefined && Date.now() < h.until;
  }

  private safeUntil(): number {
    const L = this.store!.leases!;
    return Date.now() + Math.max(0, L.ttlMs - L.renewEveryMs); // a renewal is at most one interval late
  }

  private async acquire(t: string): Promise<{ mine: true } | { mine: false; owner: string; url: string | null }> {
    const L = this.store!.leases!;
    if (this.closing) throw new SmartwareError("unavailable", "this node is shutting down; retry");
    if (this.holds(t)) return { mine: true };
    const before = this.held.get(t);
    const got = await L.acquire(t);
    if ("owner" in got) {
      this.held.delete(t);
      if (this.loaded.has(t)) this.unloadTenant(t);
      return { mine: false, owner: got.owner, url: got.url };
    }
    // a lease that changed hands since this process last held it: what is loaded may be stale
    if (this.loaded.has(t) && before?.epoch !== got.lease.epoch) this.unloadTenant(t);
    this.held.set(t, { epoch: got.lease.epoch, until: this.safeUntil() });
    return { mine: true };
  }

  private startLeaseTimer() {
    if (this.leaseTimer) return;
    const L = this.store!.leases!;
    const tick = async () => {
      if (this.closing) return;
      // 1. idle tenants: let go of them and free their memory (under the lock: no verb is using them)
      const now = Date.now();
      const idle = [...this.held.keys()].filter((t) => now - (this.lastUsed.get(t) ?? 0) > this.idleTenantMs);
      if (idle.length) {
        await this.lock.run(async () => {
          const still = idle.filter((t) => this.held.has(t) && Date.now() - (this.lastUsed.get(t) ?? 0) > this.idleTenantMs);
          for (const t of still) { this.held.delete(t); this.lastUsed.delete(t); if (this.loaded.has(t)) this.unloadTenant(t); }
          if (still.length) await L.release(still);
        });
      }
      // 2. renew the rest outside the lock, so a long verb cannot let its own lease run out
      const asked = [...this.held.keys()];
      if (!asked.length || this.closing) return;
      const until = this.safeUntil();
      const lost = new Set(await L.renew(asked));
      const gone: string[] = [];
      for (const t of asked) {
        const h = this.held.get(t);
        if (!h) continue;
        if (lost.has(t)) { this.held.delete(t); gone.push(t); }
        else h.until = until;
      }
      if (gone.length) await this.lock.run(() => { for (const t of gone) if (!this.held.has(t) && this.loaded.has(t)) this.unloadTenant(t); });
    };
    this.leaseTimer = setInterval(() => {
      if (this.tickP) return; // one tick at a time
      this.tickP = tick().catch(() => undefined).finally(() => { this.tickP = null; }); // a failed renewal is retried next tick; writes stay fenced
    }, L.renewEveryMs);
    this.leaseTimer.unref?.();
  }

  // ------------------------------------------------------------ tenancy and persistence
  /** Load a tenant from the store on first use. */
  async ensureTenant(t: string): Promise<void> {
    await this.ready();
    if (this.store?.leases) {
      this.lastUsed.set(t, Date.now());
      const r = await this.acquire(t);
      if (!r.mine) throw new SmartwareError("unavailable", "this tenant is served by another node; retry there", { node: r.owner, url: r.url });
    }
    if (this.loaded.has(t)) return;
    if (!this.store) { this.loaded.add(t); return; }
    try {
      await this.loadTenantRows(t);
      this.loaded.add(t); // only once every row is in, so a failed load is retried rather than half-used
    } catch (e) {
      this.unloadTenant(t);
      throw e;
    }
  }

  private async loadTenantRows(t: string) {
    const rows = await this.store!.loadTenant(t);
    const E = this.engine;
    for (const r of rows.memories) {
      const m = memoryFromJson(JSON.parse(r.record));
      E.mem.set(r.iid, m);
      let o = E.order.get(t);
      if (!o) E.order.set(t, (o = []));
      o.push(r.iid);
      E.ord.set(r.iid, r.ord);
      if (m.expires_at !== null) E.hasExpiry = true;
    }
    // Records are authoritative. Repair stale secondary keys on this tenant's next fenced write.
    const repairs = { claims: new Set<string>(), hashes: new Set<string>() };
    for (const c of rows.claims) {
      const claim = E.mem.get(c.iid)?.claim;
      const stored = t + "\0" + c.key;
      if (!claim) { repairs.claims.add(stored); continue; }
      const k = t + "\0" + claimKey(claim);
      if (k !== stored) repairs.claims.add(stored).add(k);
      let a = E.claims.get(k);
      if (!a) E.claims.set(k, (a = []));
      a.push(c.iid);
    }
    for (const d of rows.dedup) {
      const m = E.mem.get(d.iid);
      if (!m || m.status === "retracted") { repairs.hashes.add(d.hkey); continue; }
      const [type, , writer] = JSON.parse(d.hkey);
      const key = type === "content" ? dedupKey(m, writer) : d.hkey;
      if (key !== d.hkey) repairs.hashes.add(d.hkey).add(key);
      E.loadHash(key, d.iid);
    }
    if (repairs.claims.size || repairs.hashes.size) this.indexRepairs.set(t, repairs);
    for (const x of rows.idem) this.keys.set(`${t}\0${x.principal}\0${x.key}`, JSON.parse(x.ids));
    for (const b of rows.blocked) {
      const k = `${t}\0${b.chash}`;
      let a = this.blocked.get(k);
      if (!a) this.blocked.set(k, (a = []));
      a.push(b.iid);
    }
    for (const e of rows.edges) this.edgesMap.set(e.id, JSON.parse(e.body));
    for (const x of rows.tombstones) this.tombstones.set(x.iid, JSON.parse(x.body));
    for (const j of rows.jobs) this.jobs.set(j.id, JSON.parse(j.body));
    if (rows.counters) {
      E.tmut.set(t, rows.counters.tmut);
      E.tcount.set(t, rows.counters.tcount);
    }
    // a shared store reports the tenant's highest order and write sequence, so numbering continues past what
    // another node wrote
    if (rows.maxOrd !== undefined) E.ordSeq = Math.max(E.ordSeq, rows.maxOrd);
    if (rows.maxWseq !== undefined) E.wseq = Math.max(E.wseq, rows.maxWseq);
    this.changeCount.set(t, rows.changeCount);
    E.invalidate(t);
  }

  /** Embed texts ahead of a verb. A remote embedding service that fails is reported as `unavailable` (HTTP 503,
   * retryable), not as an internal error. */
  private async warm(texts: string[]) {
    if (!this.enc.warm || !texts.length) return;
    try {
      await this.enc.warm(texts);
    } catch (e) {
      if (e instanceof SmartwareError) throw e;
      throw new SmartwareError("unavailable", "the embedding service is unavailable; retry later", { cause: String((e as Error)?.message ?? e) });
    }
  }

  private clearJournal() {
    this.engine.journal = newJournal();
    this.jIdem.clear(); this.jJobs.clear(); this.jEdges.clear(); this.jTomb.clear(); this.jBlocked.clear(); this.jEdgeDel.clear();
    this.jChanges = []; this.jFeedback = [];
  }

  /** Write everything the last verb changed, in one transaction. */
  private async flush(tenant: string) {
    const E = this.engine, J = E.journal;
    if (!this.store) {
      this.clearJournal();
      return;
    }
    const d = emptyDelta();
    d.meta = { epoch: String(E.epoch), wseq: String(E.wseq), mutations: String(E.mutations) };
    d.edgesDel = [...this.jEdgeDel];
    // A purge removes embeddings from previous encoders too, in the same transaction as the record.
    d.vectorsDel = [...J.forgottenTexts].map((text) => createHash("sha256").update(text).digest("hex"));
    if (this.store.leases) { // fence: the write commits only while this process still holds every tenant it touches
      const ts = new Set<string>([tenant, ...J.tenants]);
      for (const i of J.mem) { const m = E.mem.get(i); if (m) ts.add(m.tenant); }
      d.fence = [...ts].map((t) => {
        const h = this.held.get(t);
        if (!h) throw new SmartwareError("unavailable", "this node no longer holds the tenant; retry", { tenant: t });
        return { tenant: t, epoch: h.epoch };
      });
      d.wseqFloor = E.wseq;
    }
    for (const i of J.mem) {
      const m = E.mem.get(i);
      if (!m) continue;
      d.memories.push({ iid: i, tenant: m.tenant, ord: E.ord.get(i) ?? 0, record: pyDumps(memoryToJson(m), { sortKeys: true, floatKeys: FLOATS }) });
    }
    d.deleted = [...J.deleted];
    const repairs = this.indexRepairs.get(tenant);
    if (repairs) {
      for (const k of repairs.claims) J.claims.add(k);
      for (const h of repairs.hashes) {
        const id = E.hash.get(h);
        if (id === undefined) J.dedupDel.add(h);
        else J.dedupAdd.set(h, id);
      }
    }
    for (const k of J.claims) {
      const [tenant, key] = k.split("\0") as [string, string];
      d.claims.push({ tenant, key, iids: [...(E.claims.get(k) ?? [])] });
    }
    for (const [h, iid] of J.dedupAdd) d.dedupAdd.push({ hkey: h, tenant: E.mem.get(iid)?.tenant ?? JSON.parse(h)[1], iid });
    d.dedupDel = [...J.dedupDel];
    for (const k of this.jIdem) {
      const [tenant, principal, key] = k.split("\0") as [string, string, string];
      d.idem.push({ tenant, principal, key, ids: pyDumps(this.keys.get(k)) });
    }
    for (const k of this.jBlocked) {
      const [tenant, chash] = k.split("\0") as [string, string];
      d.blocked.push({ tenant, chash, iids: [...(this.blocked.get(k) ?? [])] });
    }
    for (const id of this.jEdges) { const e = this.edgesMap.get(id)!; d.edges.push({ id, tenant: e.tenant, body: pyDumps(e, { sortKeys: true }) }); }
    for (const i of this.jTomb) { const x = this.tombstones.get(i)!; d.tombstones.push({ iid: i, tenant: x.tenant, body: pyDumps(x, { sortKeys: true }) }); }
    for (const c of this.jChanges) d.changes.push({ tenant: c.tenant, cursor: c.cursor, body: pyDumps(c, { sortKeys: true }) });
    E.audit.forEach((a, n) => d.audit.push({ tenant: E.auditTenant[n] ?? "", body: pyDumps(a, { sortKeys: true }) }));
    for (const id of this.jJobs) { const j = this.jobs.get(id)!; d.jobs.push({ id, tenant: j.tenant, body: pyDumps(j, { sortKeys: true }) }); }
    for (const f of this.jFeedback) d.feedback.push({ tenant: f._tenant ?? "", body: pyDumps(stripUnderscore(f), { sortKeys: true }) });
    for (const t of J.tenants) d.counters.push({ tenant: t, tmut: E.tmut.get(t) ?? 0, tcount: E.tcount.get(t) ?? 0 });
    try {
      await this.store.flush(d);
      this.indexRepairs.delete(tenant);
    } catch (e) {
      if ((e as any)?.leaseLost) { // another node took the tenant over: let go of it here; the caller retries there
        for (const f of d.fence ?? []) { this.held.delete(f.tenant); if (this.loaded.has(f.tenant)) this.unloadTenant(f.tenant); }
        throw new SmartwareError("unavailable", "this tenant moved to another node; retry", { tenant });
      }
      if ((e as any)?.unavailable) throw new SmartwareError("unavailable", "the store could not be reached; retry");
      throw e;
    }
    E.audit = [];
    E.auditTenant = [];
    this.clearJournal();
    for (const t of this.changeFeed.keys()) this.changeFeed.set(t, []);
  }

  /** Run a verb under the lock, loading the caller's tenant and persisting what changed (or nothing, on error). */
  private async verb<T>(pr: Principal, write: boolean, fn: () => T | Promise<T>, extra: string[] = []): Promise<T> {
    // a credential with an empty write-scope list may write nowhere: every changing verb is refused, not only
    // remember (which checks the scope of each record)
    if (write && pr.writeScopes !== null && pr.writeScopes.length === 0) {
      throw new SmartwareError("forbidden", "this credential is read-only");
    }
    return this.lock.run(async () => {
      try {
        await this.ready();
        await this.ensureTenant(pr.tenant);
        await this.warm(this.engine.pendingTexts(pr.tenant)); // records must be embedded to be indexed
        if (extra.length) {
          try {
            await this.warm(extra);
          } catch (e) {
            // the query alone could not be embedded: recall still answers from the lexical channels and reports
            // degraded: ["dense_unavailable"] (spec §5.8) rather than failing
            if (write) throw e;
          }
        }
        const auditStart = this.engine.audit.length;
        try {
          const out = await fn();
          if (write) await this.flush(pr.tenant);
          return out;
        } catch (e) {
          if (write) await this.rollbackJournal(pr.tenant, auditStart).catch(() => undefined);
          throw e;
        }
      } catch (e) {
        if (!(e instanceof SmartwareError) && (e as any)?.unavailable) throw new SmartwareError("unavailable", "the store could not be reached; retry");
        throw e;
      } finally {
        this.enc.trim?.();
      }
    });
  }

  /** On an error mid-verb, put memory back to what was committed: drop this verb's audit entries and, with a store,
   * reload the tenants the verb touched (and only those). Validation runs before any mutation, so this path is for
   * internal errors such as a store or encoder failure part way through. */
  private async rollbackJournal(tenant: string, auditStart: number) {
    const E = this.engine, J = E.journal;
    const dirty = J.mem.size + J.deleted.size + J.claims.size + J.dedupAdd.size + J.dedupDel.size + J.tenants.size +
      this.jIdem.size + this.jJobs.size + this.jEdges.size + this.jTomb.size + this.jBlocked.size +
      this.jChanges.length + this.jFeedback.length + this.jEdgeDel.size > 0;
    const touched = new Set<string>([tenant, ...J.tenants]);
    for (const i of J.mem) { const m = E.mem.get(i); if (m) touched.add(m.tenant); }
    this.clearJournal();
    E.audit.length = Math.min(E.audit.length, auditStart);
    E.auditTenant.length = Math.min(E.auditTenant.length, auditStart);
    if (dirty && this.store) {
      for (const t of touched) this.unloadTenant(t);
      const meta = await this.store.meta();
      E.epoch = Number(meta.epoch ?? 0);
      E.wseq = Number(meta.wseq ?? 0);
      E.mutations = Number(meta.mutations ?? 0);
      for (const t of touched) this.changeFeed.set(t, []);
    }
  }

  private unloadTenant(t: string) {
    const E = this.engine;
    const ids = E.order.get(t) ?? [];
    E.dropTenant(t, ids);
    for (const i of ids) { E.mem.delete(i); E.ord.delete(i); }
    E.order.delete(t);
    for (const k of E.claims.keys()) if (k.startsWith(t + "\0")) E.claims.delete(k);
    for (const [h, i] of E.hash) if (!E.mem.has(i)) E.hash.delete(h);
    for (const k of this.keys.keys()) if (k.startsWith(t + "\0")) this.keys.delete(k);
    for (const k of this.blocked.keys()) if (k.startsWith(t + "\0")) this.blocked.delete(k);
    for (const [k, e] of this.edgesMap) if (e.tenant === t) this.edgesMap.delete(k);
    for (const [k, x] of this.tombstones) if (x.tenant === t) this.tombstones.delete(k);
    for (const [k, j] of this.jobs) if (j.tenant === t) this.jobs.delete(k);
    E.tmut.delete(t);
    E.tcount.delete(t);
    this.changeCount.delete(t);
    this.indexRepairs.delete(t);
    this.loaded.delete(t);
    E.invalidate(t);
  }

  // ------------------------------------------------------------ ids
  private in_(tenant: string, cid: unknown): string {
    if (typeof cid !== "string") throw new SmartwareError("invalid_parameter", "ids are strings");
    const q = `${cid}~${tenant}`;
    return this.engine.mem.has(q) ? q : cid;
  }

  out(tenant: string, iid: string): string;
  out(tenant: string, iid: string | null): string | null;
  out(tenant: string, iid: string | null): string | null {
    if (typeof iid === "string" && iid.endsWith("~" + tenant)) return iid.slice(0, -tenant.length - 1);
    return iid;
  }

  private outl(t: string, ids: string[]): string[] {
    return ids.map((i) => this.out(t, i));
  }

  private readableId(i: string, pr: Principal): boolean {
    const m = this.engine.mem.get(i);
    return m !== undefined && this.canRead(m, pr);
  }

  // ------------------------------------------------------------ helpers
  private log(op: string, memId: string, pr: Principal, kw: Json = {}) {
    const m = this.engine.mem.get(memId);
    const tenant = m ? m.tenant : pr.tenant;
    const n = (this.changeCount.get(tenant) ?? 0) + 1;
    this.changeCount.set(tenant, n);
    const c: ChangeEntry = { cursor: n, at: isoformat(nowMicros()), op, id: this.out(tenant, memId), _iid: memId,
      tenant, by: pr.id, version: m ? m.version : null, status: m ? m.status : null, ...kw };
    if (this.store) this.jChanges.push(c);
    else {
      let feed = this.changeFeed.get(tenant);
      if (!feed) this.changeFeed.set(tenant, (feed = []));
      feed.push(c);
    }
  }

  canRead(m: Memory, pr: Principal, labels: readonly string[] = []): boolean {
    return this.engine.readable(m, pr, labels);
  }

  canWrite(m: Memory, pr: Principal): boolean {
    return this.engine.canWrite(m, pr);
  }

  /** Ids admissible for pr under the same rules as recall (§5.1, §5.2). */
  view(pr: Principal, asOf?: Micros | null, labels: string[] = []): Set<string> {
    return new Set(this.engine.admissible(recallRequest({ query: "", principal: pr, tenant: pr.tenant,
      as_of: asOf ?? nowMicros(), filters: { labels } })));
  }

  /** Wire form of a record, with client-facing ids. Links to records the caller cannot read are dropped. */
  record(m: Memory, pr: Principal, internal = false): Json {
    const t = m.tenant;
    const d = memoryToJson(m);
    d.id = this.out(t, m.id);
    const keep = internal ? () => true : (i: string) => this.readableId(i, pr);
    d.supersedes = m.supersedes.filter(keep).map((i) => this.out(t, i));
    d.superseded_by = m.superseded_by && keep(m.superseded_by) ? this.out(t, m.superseded_by) : null;
    d.derived_from = m.derived_from.filter((i) => internal || keep(i)).map((i) => this.out(t, i));
    if (internal) {
      const meta = { ...d.meta };
      if ("_supersedable_by" in meta) meta._supersedable_by = (meta._supersedable_by as string[]).map((i) => this.out(t, i));
      d.meta = meta;
    } else {
      d.written_by = m.meta._creator ?? null;
      d.meta = stripUnderscore(d.meta);
    }
    return d;
  }

  // ------------------------------------------------------------ capabilities
  async capabilities(_pr: Principal): Promise<Json> {
    const p = this.engine.p;
    const learned = p.ranker === "linear" || p.ranker === "gbdt";
    const inactive = new Set([...p.drop_features, "rr_qexp", ...(p.w_sub <= 0 ? ["rr_sub"] : [])]);
    return env({
      spec: SPEC_VERSION, engine: `smartware-ts/${ENGINE_VERSION}`,
      conformance: { claimed: ["L1", "L2", "L3", "L4"], suite: "smartware doctor (spec/MUSTS.md)" },
      kinds: [...KINDS], origins: [...ORIGINS], roles: ROLES,
      tokens: ["principal:<id>", "public", "group:<g>", "channel:<c>", "role:<r>", "label:<l>", "team:<t>", "org:<o>"],
      channels: ["lexical:bm25(k1=1.2,b=0.75, admissible-set statistics)", "lexical:window(unit+admissible neighbours)",
        "lexical:segment-maxpool", "dense:unit", "dense:window", "dense:segment-maxpool", "thread(admissible units)",
        "entity", "temporal", "prf:rm3"],
      fusion: `weighted-rrf(k=${p.rrf_k})`, encoder: this.encoderName, notes: [...this.notes],
      ranker: {
        name: this.rankerName,
        features: learned ? FEATURES.filter((x) => !inactive.has(x)) : ["coverage", "actor", "role", "order", "current", "prefer"],
        post_ranker_multipliers: ["prefer", ...(learned ? [] : ["order"])],
        fitted_on: "public dev splits (LoCoMo-10 conv 0-2; LME-R dev split)",
      },
      score_scale: learned ? "probability-like 0..1 from the learned ranker" : "fused RRF normalised to top=1, times feature multipliers",
      coverage_method: learned ? "top item's ranker probability" : "top score / feature ceiling",
      recall_parameters: [...RECALL_KEYS].filter((k) => !["queries", "cursor", "time"].includes(k)).sort(pyCmp),
      rejected_parameters: ["queries", "cursor", "time"],
      granularity: ["unit", "span", "thread", "auto"], tokenizer: this.tokenizer,
      granularity_auto: "units; a short reply carries the prompt it answers" + (p.expand_next ? "; questions carry their reply" : ""),
      kinds_quota: "a map restricts recall to the listed kinds and caps each; a list only restricts",
      modes: { fast: "no pseudo-relevance feedback, rrf ranker", balanced: "full pipeline",
        deep: "same as balanced in this engine (no model-based reranking)" },
      dedup: { idempotency_key: "per (tenant, writer, key), unbounded window",
        content: "per (tenant, writer, readers, labels, thread, actor, content, seq when set), unbounded window" },
      secret_scan: this.secretScan ? "content that looks like a credential is labelled secret on remember" : "off",
      defaults: { "budget.tokens": DEFAULT_RECALL_BUDGET, "budget.items": 50, "budget.standing": "budget.tokens // 4" },
      reflect: this.model ? { kinds: ["summary", ...EXTRACTION_KINDS], model: this.model.name } : { kinds: ["summary"] },
      standing_context: "load: on_scope memories, admissible-first, ranked against the query, packed first within budget.standing (§5.12)",
      limits: { max_items: MAX_ITEMS, max_budget_tokens: MAX_BUDGET },
    });
  }

  // ------------------------------------------------------------ remember
  private parseTimeField(raw: Json, meta: Json): Micros | null {
    const et = raw.event_time;
    if (et !== null && typeof et === "object" && !Array.isArray(et)) {
      checkKeys(et, new Set(["start", "end", "granularity"]), "event_time");
      meta.event_end = et.end ?? null;
      meta.event_granularity = et.granularity ?? null;
      return ts(et.start);
    }
    return ts(et);
  }

  private buildMemory(raw: unknown, pr: Principal, mode: string): Memory {
    checkKeys(raw, MEM_KEYS, "memory");
    const t = pr.tenant;
    if (typeof raw.content !== "string" || !raw.content) throw new SmartwareError("invalid_parameter", "content must be a non-empty string");
    const kind = raw.kind ?? "event";
    if (!(KINDS as readonly string[]).includes(kind) && !String(kind).startsWith("x-")) {
      throw new SmartwareError("unsupported_parameter", `kind ${pyRepr(kind)}`);
    }
    const origin = enumv(raw.origin ?? (kind === "event" || kind === "document" ? "observed" : "human"), ORIGINS, "origin");
    if (raw.role !== undefined && raw.role !== null) enumv(raw.role, ROLES, "role");
    const load = enumv(raw.load ?? "on_query", LOADS, "load");
    for (const fld of ["scope", "thread", "actor"]) {
      if (fld in raw && typeof raw[fld] !== "string") throw new SmartwareError("invalid_parameter", `${fld} must be a string`);
    }
    if ("meta" in raw && (raw.meta === null || typeof raw.meta !== "object" || Array.isArray(raw.meta))) {
      throw new SmartwareError("invalid_parameter", "meta must be an object");
    }
    if (raw.meta !== undefined && jsonDepth(raw.meta, 0) > META_MAX_DEPTH) {
      throw new SmartwareError("invalid_parameter", `meta nests deeper than ${META_MAX_DEPTH} levels`);
    }
    if (Object.keys(raw.meta ?? {}).some((k) => k.startsWith("_") || DERIVED_META.has(k))) {
      throw new SmartwareError("invalid_parameter", `meta keys starting with '_', and the engine-derived keys ${pyList([...DERIVED_META].sort())}, are reserved for the engine`);
    }
    if (kind === "entity" && raw.meta?.aliases !== undefined) checkAliases(raw.meta.aliases);
    const readers = strs(raw.readers, "readers", true);
    const writers = strs(raw.writers, "writers", true);
    let labels = strs(raw.labels ?? [], "labels")!;
    const derived = strs(raw.derived_from ?? [], "derived_from")!.map((s) => this.in_(t, s));
    if ((origin === "extracted" || origin === "inferred") && !derived.length) {
      throw new SmartwareError("invalid_parameter", "extracted/inferred memories require derived_from");
    }
    for (const s of derived) {
      const src = this.engine.mem.get(s);
      if (!src || !this.canRead(src, pr, ["secret"])) throw new SmartwareError("forbidden", `cannot derive from ${this.out(t, s)}`);
    }
    let claim: Claim | null = null;
    if (raw.claim !== undefined && raw.claim !== null) {
      const c = raw.claim;
      checkKeys(c, new Set(["subject", "predicate", "object", "cardinality"]), "claim");
      if (!["subject", "predicate", "object"].every((k) => typeof c[k] === "string" && c[k])) {
        throw new SmartwareError("invalid_parameter", "claim needs string subject, predicate and object");
      }
      enumv(c.cardinality ?? "one", ["one", "many"], "claim.cardinality");
      claim = { subject: c.subject, predicate: c.predicate, object: c.object, cardinality: c.cardinality ?? "one" };
    }
    let sources: Source[] = [];
    for (const s of (raw.sources ?? []) as unknown[]) {
      checkKeys(s, new Set(["uri", "span", "hash", "observed_at"]), "source");
      if (typeof s.uri !== "string") throw new SmartwareError("invalid_parameter", "source.uri is required");
      sources.push({ uri: String(s.uri), span: s.span !== undefined ? String(s.span) : "", hash: s.hash !== undefined ? String(s.hash) : "",
        observed_at: s.observed_at !== undefined ? String(s.observed_at) : "" });
    }
    const meta: Json = { ...raw.meta };
    const eventTime = this.parseTimeField(raw, meta);
    if (origin !== "observed" && !sources.length) {
      sources = derived.length ? derived.map((s) => src(resourceUri(t, "mem", this.out(t, s)))) : [src(resourceUri(t, "principal", pr.id))];
    }
    if (this.secretScan) {
      const hits = scanSecrets(raw.content);
      if (hits.length && !labels.includes("secret")) {
        labels = [...labels, "secret"];
        meta._secret_scan = hits;
      }
    }
    if (!pr.mayWriteScope(raw.scope ?? "")) {
      throw new SmartwareError("forbidden", `this credential may only write under ${JSON.stringify(pr.writeScopes)}`);
    }
    const m = makeMemory({
      content: raw.content, kind, tenant: t, scope: raw.scope ?? "",
      readers: readers !== null ? new Set(readers) : null, writers: writers !== null ? new Set(writers) : null,
      actor: raw.actor ?? pr.id, role: raw.role ?? "", origin, thread: raw.thread ?? "",
      seq: int(raw.seq ?? 0, "seq"), observed_at: nowMicros(), event_time: eventTime,
      valid_from: ts(raw.valid_from), valid_to: ts(raw.valid_to), expires_at: ts(raw.expires_at),
      claim, sources, derived_from: derived, labels, load,
      confidence: num(raw.confidence ?? 1.0, "confidence", 0, 1), support: int(raw.support ?? 1, "support", 0), meta,
    });
    if (raw.id !== undefined && raw.id !== null) {
      const cid = raw.id;
      if (typeof cid !== "string" || !cid || cid.includes("~")) {
        throw new SmartwareError("invalid_parameter", "client ids are non-empty strings without '~'");
      }
      if (ENGINE_ID.test(cid)) { // an engine id may only name an existing record of this tenant (upsert)
        const ex = this.engine.mem.get(cid);
        if (!ex || ex.tenant !== t) throw new SmartwareError("invalid_parameter", "ids of the form mem_<24 hex> are engine-assigned");
        m.id = cid;
      } else {
        m.id = `${cid}~${t}`;
      }
    }
    m.meta._creator = pr.id;
    if (m.actor !== pr.id) m.meta._actor_asserted = true; // `actor` is client-asserted; `written_by` is authenticated
    if (mode === "propose") m.status = "draft";
    return m;
  }

  async remember(body: unknown, pr: Principal): Promise<Json> {
    checkKeys(body, REMEMBER_KEYS, "remember");
    checkWriteOptions(body, ["allow_reingest"], "idempotency_key");
    const mode = enumv(body.mode === undefined ? "append" : body.mode, ["append", "upsert", "supersede", "propose"], "mode");
    if (body.if_version != null) int(body.if_version, "if_version", 1);
    enumv(body.wait === undefined ? "indexed" : body.wait, WAITS, "wait");
    if (!Array.isArray(body.memories)) throw new SmartwareError("invalid_parameter", "memories must be a list");
    return this.verb(pr, true, async () => {
      const replay = this.replayed(body, pr); // a retry returns the original ids before anything is re-validated (M17)
      if (replay) return env(replay);
      const raws = body.memories as Json[];
      const mems = raws.map((raw) => this.buildMemory(raw, pr, mode)); // validate all first
      await this.warm(mems.flatMap((m) => this.engine.textsFor(m)));
      return env(this.rememberSync(body, pr, mode, mems));
    });
  }

  private replayed(body: Json, pr: Principal): Json | null {
    const key = body.idempotency_key;
    const kk = `${pr.tenant}\0${pr.id}\0${key}`;
    return key !== undefined && this.keys.has(kk) ? { ids: this.outl(pr.tenant, this.keys.get(kk)!), replayed: true, stage: "indexed" } : null;
  }

  private rememberSync(body: Json, pr: Principal, mode: string, prebuilt?: Memory[]): Json {
    const t = pr.tenant;
    const key = body.idempotency_key;
    const kk = `${t}\0${pr.id}\0${key}`;
    const replay = this.replayed(body, pr);
    if (replay) return replay;
    const raws = body.memories as Json[];
    const mems = prebuilt ?? raws.map((raw) => this.buildMemory(raw, pr, mode)); // validate all first
    const E = this.engine;
    // every check runs before any change, so a batch is all-or-nothing (in every mode, and in the oracle)
    const seen = new Set<string>();
    for (const m of mems) {
      if (seen.has(m.id)) throw new SmartwareError("invalid_parameter", `${this.out(t, m.id)} appears twice in one batch`);
      seen.add(m.id);
    }
    const replacements = new Set<string>();
    const plan = raws.map((raw, idx) => {
      const m = mems[idx]!;
      if (!body.allow_reingest) {
        // blocked only if the writer could read the retracted record: never reveals others' content
        for (const bid of this.blocked.get(`${t}\0${contentHash(m)}`) ?? []) {
          const bm = E.mem.get(bid);
          if (bm && bm.thread === m.thread && bm.actor === m.actor && (this.canRead(bm, pr, ["secret"]) || bm.meta._creator === pr.id)) {
            throw new SmartwareError("forbidden", "content was retracted; re-ingest blocked");
          }
        }
      }
      const existing = E.mem.get(m.id);
      if (!existing && body.if_version != null) throw new SmartwareError("version_conflict", "record does not exist", { current: 0 });
      if (existing) {
        if (mode !== "upsert") throw new SmartwareError("version_conflict", `${this.out(t, m.id)} exists; use mode=upsert with if_version`);
        if (!this.canWrite(existing, pr)) throw new SmartwareError("forbidden", `no write access to ${this.out(t, m.id)}`);
        if (body.if_version === undefined || body.if_version === null) {
          throw new SmartwareError("invalid_parameter", "upsert of an existing record requires if_version");
        }
        if (existing.status === "retracted" && !body.allow_reingest) {
          throw new SmartwareError("forbidden", "record was retracted; upsert would restore it (set allow_reingest)");
        }
        if (body.if_version !== existing.version) {
          throw new SmartwareError("version_conflict", "version mismatch", { current: existing.version });
        }
      }
      const sup: string[] = [];
      if (mode === "supersede" || (mode === "propose" && raw.supersedes?.length)) {
        // a proposal may name what it would replace; nothing changes until it is approved (§4.1)
        if (m.kind === "event" || m.kind === "document") throw new SmartwareError("invalid_parameter", "evidence (event/document) is never superseded");
        for (const old of new Set(strs(raw.supersedes ?? [], "supersedes")!)) {
          const oi = this.in_(t, old);
          const om = E.mem.get(oi);
          if (!om || !this.canRead(om, pr, ["secret"]) || !this.canWrite(om, pr)) throw new SmartwareError("forbidden", `cannot supersede ${old}`);
          if (om.kind === "event" || om.kind === "document") throw new SmartwareError("invalid_parameter", "evidence (event/document) is never superseded");
          if (mode === "supersede" && replacements.has(oi)) throw new SmartwareError("invalid_parameter", "multiple replacements for one record");
          replacements.add(oi);
          sup.push(oi);
        }
      }
      return { raw, m, existing, sup };
    });
    const out: string[] = [];
    for (const { raw, m, existing, sup } of plan) {
      let stale: string[] = [];
      if (existing) {
        m.version = existing.version + 1;
        m.observed_at = existing.observed_at;
        m.meta._creator = existing.meta._creator ?? pr.id;
        for (const k of ["_supersedable_by", "_wseq"]) if (k in existing.meta) m.meta[k] = existing.meta[k];
        E.dropHashes(m.id);
        stale = E.unchain(new Set([m.id])); // the new version may state another claim, or none
        E.mem.delete(m.id);
        E.removeOrder(m.id, existing.tenant);
        E.tcount.set(existing.tenant, (E.tcount.get(existing.tenant) ?? 0) - 1);
      }
      if (mode === "propose") m.supersedes = sup;
      // A content replay returns an existing id. Only a newly stored record can replace anything.
      const replace = mode === "supersede" && sup.length > 0;
      const ids = E.remember(m, pr, replace, raw.id == null);
      if (replace && ids[0] === m.id) this.applyReplacements(m, sup, pr);
      if (existing && (ids.length !== 1 || ids[0] !== m.id)) throw new Error("upsert must store the record under its own id");
      if (existing) {
        for (const k of stale) E.resolveChain(k);
        E.reclose(t, [m.id]);
      }
      out.push(...ids);
      this.log("remember", ids[0]!, pr);
    }
    if (key !== undefined) {
      this.keys.set(kk, out);
      this.jIdem.add(kk);
    }
    return { ids: this.outl(t, out), replayed: false, stage: "indexed" };
  }

  // ------------------------------------------------------------ recall
  async recall(body: unknown, pr: Principal): Promise<Json> {
    checkKeys(body, RECALL_KEYS, "recall");
    if (typeof body.query !== "string" || !body.query.trim()) {
      throw new SmartwareError("invalid_parameter", "query must be a non-empty string (an empty query never means 'everything')");
    }
    const rejected = ["queries", "cursor", "time"].filter((k) => k in body);
    if (rejected.length) throw new SmartwareError("unsupported_parameter", `not supported by this engine: ${pyList(rejected)}`, { parameters: rejected });
    const budget = body.budget ?? { tokens: DEFAULT_RECALL_BUDGET };
    checkKeys(budget, new Set(["tokens", "items", "standing"]), "budget");
    const inc = body.include ?? {};
    checkKeys(inc, new Set(["history", "drafts", "neighbours", "explain", "labels"]), "include");
    let scope = body.scope ?? {};
    if (typeof scope === "string") scope = { within: scope };
    checkKeys(scope, new Set(["within", "prefer"]), "scope");
    if (typeof (scope.within ?? "") !== "string") throw new SmartwareError("invalid_parameter", "scope.within must be a string");
    const prefer = strs(scope.prefer ?? [], "scope.prefer")!;
    const mode = enumv(body.mode ?? "balanced", ["fast", "balanced", "deep"], "mode");
    const gran = enumv(body.granularity ?? "auto", ["unit", "span", "thread", "auto"], "granularity");
    let kinds: string[] | null = null;
    let quotas: Record<string, number> = {};
    if (body.kinds !== null && typeof body.kinds === "object" && !Array.isArray(body.kinds)) {
      quotas = Object.fromEntries(Object.entries(body.kinds).map(([k, v]) => [k, int(v, `kinds.${k}`, 0)]));
      kinds = Object.keys(body.kinds);
    } else if (body.kinds !== undefined && body.kinds !== null) {
      kinds = strs(body.kinds, "kinds");
    }
    for (const k of kinds ?? []) {
      if (!(KINDS as readonly string[]).includes(k) && !k.startsWith("x-")) throw new SmartwareError("unsupported_parameter", `kind ${pyRepr(k)}`);
    }
    const tokens = int(budget.tokens ?? DEFAULT_RECALL_BUDGET, "budget.tokens", undefined, MAX_BUDGET);
    if (tokens < 50) throw new SmartwareError("budget_too_small", "budget.tokens must be >= 50");
    const itemsMax = int(budget.items ?? 50, "budget.items", 1, MAX_ITEMS);
    const standing = int(budget.standing ?? Math.floor(tokens / 4), "budget.standing", 0, tokens);
    const nbh = inc.neighbours ?? 0;
    if (!(nbh === 0 || nbh === null || nbh === "auto") && (typeof nbh !== "number" || !Number.isInteger(nbh) || nbh < 0 || nbh > 10)) {
      throw new SmartwareError("invalid_parameter", "include.neighbours must be an integer 0..10 or 'auto'");
    }
    let minCov: number | null = null;
    if (body.min_coverage !== undefined && body.min_coverage !== null) minCov = num(body.min_coverage, "min_coverage", 0, 1);
    const labels = strs(inc.labels ?? [], "include.labels")!;
    const asOf = ts(body.as_of), knownAt = ts(body.known_at);
    return this.verb(pr, false, async () => {
      const req = recallRequest({
        query: body.query, principal: pr, tenant: pr.tenant, as_of: asOf ?? nowMicros(), known_at: knownAt,
        scope: scope.within ?? "", kinds, budget_tokens: tokens, max_items: itemsMax, include_history: Boolean(inc.history),
        filters: { labels, drafts: Boolean(inc.drafts), granularity: gran, neighbours: typeof nbh === "number" ? nbh : 0, quotas, prefer },
      });
      const E = this.engine;
      const p = E.p;
      const t = pr.tenant;
      const items: Json[] = [];
      let used = 0;
      const taken = new Set<string>();
      const emit = (pack: ContextPack, isStanding: boolean) => {
        const viewSup = new Map(E.viewSup); // the claim view of the recall that produced this pack
        for (const it of pack.items) {
          if (used + it.tokens > tokens || items.length >= itemsMax) continue;
          if (it.memory_ids.some((i) => taken.has(i))) continue; // already in the pack as standing context
          used += it.tokens;
          for (const i of it.memory_ids) taken.add(i);
          const m0 = E.mem.get(it.memory_ids[0]!);
          const sup: string[] = [];
          for (const i of it.memory_ids) {
            const mi = E.mem.get(i);
            const nxt = mi && Engine.inChain(mi) ? viewSup.get(i) : mi?.superseded_by ?? null;
            if (nxt && this.readableId(nxt, pr)) sup.push(this.out(t, nxt));
          }
          items.push({
            ref: resourceUri(t, "mem", this.out(t, it.memory_ids[0]!)), memory_ids: this.outl(t, it.memory_ids),
            kind: m0 ? m0.kind : "event", scope: m0 ? m0.scope : "", text: it.text, tokens: it.tokens, score: it.score,
            why: (inc.explain ?? true) ? it.why : {}, validity: it.valid,
            citations: it.citations.map((c) => this.out(t, c)), superseded: sup, ...(isStanding ? { standing: true } : {}),
          });
        }
      };
      // entities the query names by one of their names (§3.4): search for every name they are known by
      const named = this.namedEntities(req, pr);
      const extra = [...new Set(named.flat().filter((x) => !this.phraseIn(x, req.query)))];
      if (extra.length) {
        req.query = `${req.query} ${extra.join(" ")}`;
        try { await this.warm([req.query]); } catch { /* lexical channels still answer; dense reports degraded */ }
      }
      if (mode === "fast") E.p = { ...p, w_prf: 0, ranker: "rrf" }; // declared: no second pass, no learned ranker
      let pack: ContextPack;
      try {
        // standing context first (§5.12): admissible load: on_scope memories, ranked against the query, in their own
        // share of the budget, whether or not the query names them
        if (standing > 0) {
          emit(E.recall({ ...req, budget_tokens: standing, filters: { ...req.filters, load: ["on_scope"], granularity: "unit" } }), true);
        }
        pack = E.recall({ ...req, budget_tokens: Math.max(1, tokens - used) }); // 0 would mean "no cap" to the engine
        emit(pack, false);
      } finally {
        E.p = p;
      }
      const cov = pack.coverage;
      const abstain = minCov !== null && cov < minCov;
      const outItems = abstain ? [] : items;
      const degraded = pack.notes.filter((n) => n.startsWith("degraded:")).map((n) => n.split(":").slice(1).join(":"));
      const uncovered = uncoveredWords(String(body.query), outItems.map((i) => i.text as string), named);
      return env({ items: outItems, tokens: abstain ? 0 : used, budget: { tokens }, coverage: cov, uncovered, abstain_hint: abstain,
        snapshot: pack.snapshot, degraded, notes: pack.notes.filter((n) => !n.startsWith("degraded:")), tokenizer: this.tokenizer });
    }, [body.query]);
  }

  /** Admissible entity records (§3.4) that the query names by their name or an alias, as lists of every name each
   * one is known by. Found with the request's own admissibility (access, as_of, known_at, scope), so a name the
   * asker cannot read never changes their recall. */
  private namedEntities(req: RecallRequest, pr: Principal): string[][] {
    const E = this.engine, t = pr.tenant;
    const key = `${E.tmut.get(t) ?? 0}|${E.tcount.get(t) ?? 0}`;
    let has = this.aliasGate.get(t);
    if (!has || has[0] !== key) {
      has = [key, (E.order.get(t) ?? []).some((i) => { const m = E.mem.get(i); return m !== undefined && aliasesOf(m).length > 0; })];
      this.aliasGate.set(t, has);
    }
    if (!has[1]) return [];
    const sub = E.recall({ ...req, kinds: ["entity"], budget_tokens: 2000, max_items: 20,
      filters: { ...req.filters, granularity: "unit", neighbours: 0, quotas: {} } });
    const out: string[][] = [];
    for (const it of sub.items) {
      const m = E.mem.get(it.memory_ids[0]!);
      if (!m || m.kind !== "entity") continue;
      const names = [m.content.trim(), ...aliasesOf(m).map((x) => x.trim())].filter(Boolean);
      if (names.some((x) => this.phraseIn(x, req.query))) out.push([...new Set(names)]);
      if (out.length >= 8) break;
    }
    return out;
  }

  /** Whether every word of `name` appears, in order and adjacent, among the words of `text`. */
  private phraseIn(name: string, text: string): boolean {
    const n = words(name), w = words(text);
    if (!n.length) return false;
    for (let i = 0; i + n.length <= w.length; i++) if (n.every((x, j) => w[i + j] === x)) return true;
    return false;
  }

  // ------------------------------------------------------------ profile (load: always)
  async profile(body: unknown, pr: Principal): Promise<Json> {
    checkKeys(body, new Set(["subject", "budget", "as_of"]), "profile");
    const b = body.budget;
    if (b === null || typeof b !== "object" || !b.tokens) {
      throw new SmartwareError("invalid_parameter", "profile requires budget.tokens (no unbounded ambient context)");
    }
    checkKeys(b, new Set(["tokens"]), "budget");
    const tokens = int(b.tokens, "budget.tokens", 1, MAX_BUDGET);
    const asOf = ts(body.as_of) ?? nowMicros();
    const subj = body.subject;
    if (subj !== undefined && subj !== null && typeof subj !== "string") throw new SmartwareError("invalid_parameter", "subject must be a string");
    return this.verb(pr, false, () => {
      const view = this.view(pr, asOf);
      const prio: Record<string, number> = { procedure: 0, preference: 1, profile: 2, fact: 3 };
      let cands = [...view].map((i) => this.engine.mem.get(i)!).filter((m) => m.load === "always");
      cands = cands.filter((m) => !(subj && m.claim && m.claim.subject.toLowerCase() !== subj.toLowerCase() && m.actor !== subj));
      const key = (m: Memory) => [prio[m.kind] ?? 9, -epochSeconds(m.valid_from ?? m.observed_at ?? 0)] as const;
      cands.sort((a, c) => key(a)[0] - key(c)[0] || key(a)[1] - key(c)[1]);
      const lines: Json[] = [];
      let used = 0;
      for (const m of cands) {
        const n = countTokens(m.content) + 2;
        if (used + n > tokens) continue;
        used += n;
        lines.push({ id: this.out(m.tenant, m.id), kind: m.kind, text: m.content });
      }
      return env({ items: lines, tokens: used, budget: { tokens } });
    });
  }

  // ------------------------------------------------------------ get / neighbours / thread / history
  async get(ids: unknown, pr: Principal, labels: string[] = []): Promise<Json> {
    const list = strs(ids, "ids")!;
    return this.verb(pr, false, () => {
      const out: Json[] = [], missing: string[] = [];
      for (const cid of list) {
        const m = this.engine.mem.get(this.in_(pr.tenant, cid));
        if (!m || !this.canRead(m, pr, labels)) { missing.push(cid); continue; } // forbidden and absent look the same
        out.push(this.record(m, pr));
      }
      return env({ memories: out, not_found: missing });
    });
  }

  async neighbours(memId: unknown, before: unknown, after: unknown, pr: Principal): Promise<Json> {
    const b = int(before, "before", 0, 50), a = int(after, "after", 0, 50);
    return this.verb(pr, false, () => {
      const iid = this.in_(pr.tenant, memId);
      const view = this.view(pr);
      const m = this.engine.mem.get(iid);
      if (!m || !view.has(iid)) throw new SmartwareError("not_found", String(memId));
      const same = !m.thread ? [m] : this.threadSorted(view, m.thread, m.tenant);
      const idx = same.findIndex((x) => x.id === iid);
      const sel = same.slice(Math.max(0, idx - b), idx + a + 1);
      return env({ memories: sel.map((x) => ({ id: this.out(x.tenant, x.id), actor: x.actor, content: x.content, seq: x.seq })) });
    });
  }

  private threadSorted(view: Set<string>, thread: string, tenant: string): Memory[] {
    return [...view].map((i) => this.engine.mem.get(i)!).filter((x) => x.thread === thread && x.tenant === tenant)
      .sort(compareThread);
  }

  /** Admissible units of one thread in order (spec §8.2 /threads/{thread}/neighbours). */
  async thread(thread: unknown, pr: Principal): Promise<Json> {
    if (typeof thread !== "string" || !thread) throw new SmartwareError("invalid_parameter", "thread is a non-empty string");
    return this.verb(pr, false, () => {
      const ms = this.threadSorted(this.view(pr), thread, pr.tenant);
      return env({ memories: ms.map((x) => ({ id: this.out(x.tenant, x.id), actor: x.actor, content: x.content, seq: x.seq })) });
    });
  }

  async history(subject: unknown, predicate: unknown, pr: Principal): Promise<Json> {
    if (typeof subject !== "string" || typeof predicate !== "string") {
      throw new SmartwareError("invalid_parameter", "subject and predicate are strings");
    }
    return this.verb(pr, false, () => {
      const t = pr.tenant;
      const chain = this.engine.history(subject, predicate, t).filter((m) => this.canRead(m, pr));
      return env({ versions: chain.map((m) => ({
        id: this.out(t, m.id), object: m.claim!.object, status: m.status, version: m.version,
        valid_from: m.valid_from !== null ? isoformat(m.valid_from) : null, valid_to: m.valid_to !== null ? isoformat(m.valid_to) : null,
        superseded_by: m.superseded_by && this.readableId(m.superseded_by, pr) ? this.out(t, m.superseded_by) : null,
      })) });
    });
  }

  // ------------------------------------------------------------ link
  async link(body: unknown, pr: Principal): Promise<Json> {
    checkKeys(body, new Set(["type", "from", "to", "valid_from", "valid_to", "sources"]), "link");
    if (!String(body.type ?? "").startsWith("x-")) enumv(body.type, LINK_TYPES, "type");
    return this.verb(pr, true, () => {
      const e: Json = { ...body };
      for (const end of ["from", "to"]) {
        const iid = this.in_(pr.tenant, body[end]);
        const m = this.engine.mem.get(iid);
        if (!m || !this.canRead(m, pr)) throw new SmartwareError("not_found", String(body[end]));
        e[end] = iid;
      }
      const eid = "edge_" + randomBytes(8).toString("hex");
      this.edgesMap.set(eid, { ...e, id: eid, tenant: pr.tenant, _by: pr.id });
      this.jEdges.add(eid);
      return env({ id: eid });
    });
  }

  /** Extension (x-unlink): remove an edge. Allowed for its creator, a writer of either endpoint, or an admin. */
  async unlink(edgeId: unknown, pr: Principal): Promise<Json> {
    return this.verb(pr, true, () => {
      const e = this.edgesMap.get(String(edgeId));
      if (!e || !this.edgeVisible(e, pr)) throw new SmartwareError("not_found", String(edgeId));
      const a = this.engine.mem.get(e.from)!, b = this.engine.mem.get(e.to)!;
      if (!(isAdmin(pr) || e._by === pr.id || this.canWrite(a, pr) || this.canWrite(b, pr))) {
        throw new SmartwareError("forbidden", "no write access to this edge");
      }
      this.edgesMap.delete(String(edgeId));
      this.jEdges.delete(String(edgeId));
      this.jEdgeDel.add(String(edgeId));
      this.log("unlink", e.from, pr, { edge: String(edgeId) });
      return env({ id: String(edgeId), removed: true });
    });
  }

  /** Extension (x-list): admissible records, newest first, filtered by kind/thread/scope, with a cursor. Same
   * admissibility as recall, so it never shows what recall would hide. */
  async list(q: Json, pr: Principal): Promise<Json> {
    checkKeys(q, new Set(["kinds", "thread", "scope", "limit", "cursor", "as_of", "include_history"]), "list");
    const kinds = q.kinds ? strs(q.kinds, "kinds") : null;
    const limit = int(q.limit ?? 100, "limit", 1, 1000);
    const cursor = int(q.cursor ?? 0, "cursor", 0);
    const asOf = ts(q.as_of);
    if (q.thread !== undefined && typeof q.thread !== "string") throw new SmartwareError("invalid_parameter", "thread must be a string");
    if (q.scope !== undefined && typeof q.scope !== "string") throw new SmartwareError("invalid_parameter", "scope must be a string");
    if (q.include_history !== undefined && typeof q.include_history !== "boolean") {
      throw new SmartwareError("invalid_parameter", "include_history must be a boolean");
    }
    if (kinds) for (const k of kinds) if (!k.startsWith("x-")) enumv(k, KINDS, "kinds");
    return this.verb(pr, false, () => {
      const req = recallRequest({ query: "", principal: pr, tenant: pr.tenant, as_of: asOf ?? nowMicros(),
        scope: typeof q.scope === "string" ? q.scope : "", kinds, include_history: Boolean(q.include_history) });
      let ids = this.engine.admissible(req);
      if (typeof q.thread === "string") ids = ids.filter((i) => this.engine.mem.get(i)!.thread === q.thread);
      ids.reverse(); // newest first
      const page = ids.slice(cursor, cursor + limit);
      return env({ memories: page.map((i) => this.record(this.engine.mem.get(i)!, pr)),
        cursor: cursor + page.length < ids.length ? cursor + page.length : null });
    });
  }

  private edgeVisible(e: Json, pr: Principal, labels: string[] = []): boolean {
    const a = this.engine.mem.get(e.from), b = this.engine.mem.get(e.to);
    return Boolean(e.tenant === pr.tenant && a && b && this.canRead(a, pr, labels) && this.canRead(b, pr, labels));
  }

  async edges(memId: unknown, pr: Principal): Promise<Json[]> {
    return this.verb(pr, false, () => {
      const iid = this.in_(pr.tenant, memId);
      const t = pr.tenant;
      // ordered by (from, to, type), not insertion order: an import inserts in its own order
      const key = (e: Json) => [String(e.from), String(e.to), String(e.type)];
      return [...this.edgesMap.values()].filter((e) => (e.from === iid || e.to === iid) && this.edgeVisible(e, pr))
        .map((e) => ({ ...stripUnderscore(e), from: this.out(t, e.from), to: this.out(t, e.to) }))
        .sort((a, b) => { const x = key(a), y = key(b); return pyCmp(x[0]!, y[0]!) || pyCmp(x[1]!, y[1]!) || pyCmp(x[2]!, y[2]!); });
    });
  }

  // ------------------------------------------------------------ forget
  async forget(body: unknown, pr: Principal, opts: { ifVersion?: number } = {}): Promise<Json> {
    checkKeys(body, FORGET_KEYS, "forget");
    checkWriteOptions(body, ["cascade", "dry_run", "allow_reingest"], "reason");
    const mode = enumv(body.mode === undefined ? "retract" : body.mode, ["retract", "redact", "purge"], "mode");
    const cascade = body.cascade ?? true;
    const list = strs(body.ids, "ids")!;
    return this.verb(pr, !body.dry_run, () => {
      const t = pr.tenant;
      const E = this.engine;
      const ids: string[] = [];
      for (const cid of list) {
        const i = this.in_(t, cid);
        const m = E.mem.get(i);
        if (!m || !this.canRead(m, pr, ["secret"])) throw new SmartwareError("not_found", cid);
        if (!this.canWrite(m, pr)) throw new SmartwareError("forbidden", `no write access to ${cid}`);
        if (opts.ifVersion !== undefined && m.version !== opts.ifVersion) {
          throw new SmartwareError("version_conflict", "version mismatch", { current: m.version }); // checked under the lock
        }
        ids.push(i);
      }
      const affected = E.cascadeSet(ids, cascade);
      // the caller sees only what it may read; cascaded records it cannot read are still forgotten (M28)
      const visible = affected.filter((i) => this.readableId(i, pr) || ids.includes(i)).map((i) => this.out(t, i)).sort(pyCmp);
      if (body.dry_run) return env({ dry_run: true, affected: visible });
      if (!body.allow_reingest) {
        for (const i of affected) {
          const m = E.mem.get(i);
          if (!m) continue;
          const k = `${m.tenant}\0${contentHash(m)}`;
          let a = this.blocked.get(k);
          if (!a) this.blocked.set(k, (a = []));
          a.push(i);
          this.jBlocked.add(k);
        }
      }
      E.applyForget(affected, mode, pr, body.reason ?? "");
      for (const i of affected) {
        if (mode === "purge") {
          this.tombstones.set(i, { id: this.out(t, i), _iid: i, tenant: t, at: isoformat(nowMicros()) });
          this.jTomb.add(i);
        }
        this.log(`forget:${mode}`, i, pr, { reason: String(body.reason ?? "") });
      }
      if (mode === "purge") { // a purged record takes its edges with it (a re-used id must not inherit them)
        const gone = new Set(affected);
        for (const [eid, e] of this.edgesMap) {
          if (gone.has(e.from) || gone.has(e.to)) { this.edgesMap.delete(eid); this.jEdges.delete(eid); this.jEdgeDel.add(eid); }
        }
      }
      return env({ dry_run: false, affected: visible });
    });
  }

  // ------------------------------------------------------------ feedback / approval
  async feedback(body: unknown, pr: Principal): Promise<Json> {
    checkKeys(body, new Set(["target", "signal", "draft", "final", "note"]), "feedback");
    enumv(body.signal, ["used", "helpful", "wrong", "outdated", "draft_final"], "signal");
    return this.verb(pr, true, () => {
      const t = pr.tenant;
      const m = this.engine.mem.get(this.in_(t, body.target));
      if (!m || !this.canRead(m, pr)) throw new SmartwareError("not_found", String(body.target));
      const fb = { ...body, target: m.id, actor: pr.id, at: isoformat(nowMicros()), _tenant: t };
      if (this.store) this.jFeedback.push(fb); // the store keeps it; holding it in memory too would grow without bound
      else this.feedbackLog.push(fb);
      const out: Json = { recorded: true };
      if (body.signal === "draft_final" && body.draft && body.final) {
        const rule = ruleFromDiff(String(body.draft), String(body.final));
        if (rule) {
          const r = this.rememberSync({ memories: [{ kind: "procedure", content: rule, origin: "inferred",
            derived_from: [this.out(t, m.id)], load: "on_scope", scope: m.scope }], mode: "propose" }, pr, "propose");
          out.rule_candidate = r.ids[0];
        }
      }
      return env(out);
    });
  }

  private applyReplacements(m: Memory, targets: string[], pr: Principal) {
    m.supersedes = targets;
    for (const id of targets) {
      const old = this.engine.mem.get(id)!;
      old.status = "superseded";
      old.superseded_by = m.id;
      old.valid_to = m.valid_from ?? m.event_time ?? nowMicros();
      old.meta._explicit_superseded = true;
      old.version++;
      this.engine.dirty(id);
      this.log("supersede", id, pr);
    }
    if (m.claim && m.kind !== "event" && m.kind !== "document") this.engine.supersede(m, pr);
  }

  async approve(memId: unknown, pr: Principal): Promise<Json> {
    return this.verb(pr, true, () => {
      const E = this.engine;
      const iid = this.in_(pr.tenant, memId);
      const m = E.mem.get(iid);
      if (!m || m.status !== "draft" || !this.canRead(m, pr, ["secret"])) throw new SmartwareError("not_found", String(memId));
      if (!(this.canWrite(m, pr) || pr.groups.has("approver"))) throw new SmartwareError("forbidden", "approval requires write access or the approver role");
      m.status = "active";
      m.version++;
      E.dirty(iid);
      const current = m.supersedes.filter((id) => {
        const old = E.mem.get(id);
        return old && old.status === "active" && this.canRead(old, pr, ["secret"]) &&
          (this.canWrite(old, pr) || pr.groups.has("approver"));
      });
      this.applyReplacements(m, current, pr);
      E.touch(m.tenant);
      this.log("approve", iid, pr);
      return env({ id: memId, status: "active", version: m.version });
    });
  }

  // ------------------------------------------------------------ reflect (deterministic consolidation)
  async reflect(body: unknown, pr: Principal): Promise<Json> {
    checkKeys(body, new Set(["scope", "threads", "kinds", "ids"]), "reflect");
    const want = body.threads ? new Set(strs(body.threads, "threads")!) : null;
    const kinds = strs(body.kinds ?? ["summary"], "kinds")!;
    const model = this.model;
    const extract = kinds.filter((k) => (EXTRACTION_KINDS as readonly string[]).includes(k)) as ExtractionKind[];
    if (kinds.length === 0 || kinds.some((k) => k !== "summary" && !(model && extract.includes(k as ExtractionKind)))) {
      throw new SmartwareError("unsupported_parameter", model ? "reflect kinds: summary, or any of fact, preference, procedure"
        : "this engine's reflect produces summaries only", { parameters: ["kinds"] });
    }
    if (extract.length) {
      if (kinds.includes("summary")) throw new SmartwareError("invalid_parameter", "summaries and extraction run as separate jobs");
      return this.extractJob(body, pr, extract, model!);
    }
    if ("ids" in body) throw new SmartwareError("invalid_parameter", "ids selects the messages to extract from (extraction kinds only)");
    if (body.scope !== undefined && typeof body.scope !== "string") throw new SmartwareError("invalid_parameter", "scope must be a string");
    const sc = stripTrailingSlashes(String(body.scope ?? ""));
    return this.verb(pr, true, () => {
      const job = "job_" + randomBytes(6).toString("hex");
      const made: string[] = [];
      const threads = new Map<string, Memory[]>();
      for (const m of this.engine.mem.values()) {
        if ((m.kind === "event" || m.kind === "document") && m.status === "active" && this.canRead(m, pr)) {
          if (want && !want.has(m.thread)) continue;
          if (sc && !(m.scope === sc || m.scope.startsWith(sc + "/"))) continue;
          let a = threads.get(m.thread);
          if (!a) threads.set(m.thread, (a = []));
          a.push(m);
        }
      }
      const sysp = new Principal("system", ["*"], pr.tenant);
      for (const th of [...threads.keys()].sort(pyCmp)) {
        const ms = threads.get(th)!.sort(compareThread);
        const key = "reflect:" + createHash("sha1").update(th + "|" + ms.map((m) => m.id).join(",")).digest("hex").slice(0, 16);
        if (this.keys.has(`${pr.tenant}\0system\0${key}`)) continue;
        let acl: Set<string> | null = null;
        for (const m of ms) {
          const rd = m.readers;
          if (rd !== null) acl = acl === null ? new Set<string>(rd) : new Set<string>([...acl].filter((x: string) => rd.has(x)));
        }
        const prev = [...this.engine.mem.values()].filter((x) => x.kind === "summary" && x.thread === th && x.status === "active" &&
          x.tenant === pr.tenant && sameReaders(x.readers, acl)).map((x) => x.id);
        const last = ms[ms.length - 1]!;
        const r = this.rememberSync({ memories: [{ kind: "summary", content: extractiveSummary(ms), origin: "extracted",
          derived_from: ms.map((m) => m.id), thread: th, supersedes: prev, sources: [{ uri: resourceUri(pr.tenant, "thread", th) }],
          event_time: isoformat((last.event_time ?? last.observed_at)!) }], mode: prev.length ? "supersede" : "append",
          idempotency_key: key }, sysp, prev.length ? "supersede" : "append");
        made.push(...r.ids);
      }
      this.jobs.set(job, { status: "completed", created: [...made], tenant: pr.tenant, owner: pr.id });
      this.jJobs.add(job);
      return env({ job, status: "completed", created: made });
    });
  }

  /** Model-backed reflect: extract from the messages in ids, in order, in the background. The job reports what it
   * created and replaced and the model usage, so a host can account for its cost. */
  private async extractJob(body: Json, pr: Principal, kinds: ExtractionKind[], model: ChatModel): Promise<Json> {
    const ids = strs(body.ids, "ids") ?? [];
    if (!ids.length || ids.length > 200) throw new SmartwareError("invalid_parameter", "extraction needs ids: 1 to 200 message ids");
    if (body.threads !== undefined || body.scope !== undefined) {
      throw new SmartwareError("invalid_parameter", "extraction takes ids, not threads or scope");
    }
    const job = "job_" + randomBytes(6).toString("hex");
    const rec: Json = { status: "running", owner: pr.id, kinds, sources: ids.length, created: [], replaced: [], proposed: [], skipped: 0, model: model.name,
      usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cost_usd: 0, calls: 0, unpriced_calls: 0 }, tenant: pr.tenant };
    await this.verb(pr, true, () => { this.jobs.set(job, rec); this.jJobs.add(job); });
    const work = (async () => {
      try {
        for (const id of ids) {
          const r = await extractFrom(this, pr, id, model, kinds);
          rec.created.push(...r.created);
          rec.replaced.push(...r.replaced);
          rec.proposed.push(...r.proposed);
          if (r.skipped) rec.skipped++;
          for (const u of r.usage) {
            rec.usage.calls++;
            rec.usage.input_tokens += u.input_tokens;
            rec.usage.cached_input_tokens += u.cached_input_tokens;
            rec.usage.output_tokens += u.output_tokens;
            if (u.cost_usd === null) rec.usage.unpriced_calls++;
            else rec.usage.cost_usd += u.cost_usd;
          }
        }
        rec.status = "completed";
      } catch (e) {
        rec.status = "failed";
        rec.error = String(e instanceof Error ? e.message : e);
      }
      try {
        // An idle lease release or rollback may have reloaded the persisted running record.
        await this.verb(pr, true, () => { this.jobs.set(job, rec); this.jJobs.add(job); });
      } catch {
        // A remaining running record is reported as interrupted once this worker exits.
      } finally {
        this.extractions.delete(job);
      }
    })();
    this.extractions.set(job, work);
    return env({ job, status: "running", created: [] });
  }

  async job(jobId: unknown, pr: Principal): Promise<Json> {
    return this.verb(pr, false, () => {
      const id = String(jobId);
      const j = this.jobs.get(id);
      if (!j || j.tenant !== pr.tenant || j.owner !== pr.id) throw new SmartwareError("not_found", id);
      const result = structuredClone(j);
      delete result.owner;
      if (result.status === "running" && !this.extractions.has(id)) {
        result.status = "failed";
        result.error = "extraction interrupted before completion";
      }
      for (const key of ["created", "replaced", "proposed"]) {
        if (result[key]) result[key] = result[key].filter((cid: string) => this.readableId(this.in_(pr.tenant, cid), pr));
      }
      return env(result);
    });
  }

  // ------------------------------------------------------------ changes / audit
  async changes(cursor: unknown, pr: Principal, limit: unknown = 500): Promise<Json> {
    const c = int(cursor, "cursor", 0), l = int(limit, "limit", 1, 100_000);
    return this.verb(pr, false, async () => {
      const t = pr.tenant;
      const total = this.changeCount.get(t) ?? 0;
      const rows: Json[] = this.store ? await this.store.changes(t, c, l)
        : (this.changeFeed.get(t) ?? []).slice(c, c + l);
      const auditor = pr.groups.has("auditor");
      const out: Json[] = [];
      for (const row of rows) {
        const m = this.engine.mem.get(row._iid);
        if (!auditor && (!m || !this.canRead(m, pr))) continue;
        out.push(stripUnderscore(row));
      }
      return env({ changes: out, cursor: Math.min(total, c + l) });
    });
  }

  async auditLog(pr: Principal): Promise<Json> {
    if (!pr.groups.has("auditor")) throw new SmartwareError("forbidden", "audit requires the auditor role");
    return this.verb(pr, false, async () => {
      const t = pr.tenant;
      if (this.store) return env({ entries: (await this.store.audit(t)).map((a) => ({ ...a, id: this.out(t, a.id) })) });
      const ids = new Set<string>();
      for (const [i, m] of this.engine.mem) if (m.tenant === t) ids.add(i);
      for (const x of this.tombstones.values()) if (x.tenant === t) ids.add(x._iid);
      return env({ entries: this.engine.audit.filter((a) => ids.has(a.id)).map((a) => ({ ...a, id: this.out(t, a.id) })) });
    });
  }

  // ------------------------------------------------------------ export / import (§8.3)
  async export(pr: Principal): Promise<Json> {
    return this.verb(pr, false, () => {
      const t = pr.tenant;
      // Ranking uses insertion order for ties. Preserve that order through an export/import cycle.
      const internal = isAdmin(pr);
      const lines: string[] = [];
      for (const id of this.engine.order.get(t) ?? []) {
        const m = this.engine.mem.get(id)!;
        if (this.canRead(m, pr, ["secret"])) lines.push(pyDumps(this.record(m, pr, internal), { sortKeys: true, floatKeys: FLOATS }));
      }
      const edges = [...this.edgesMap.values()].sort((x, y) => pyCmp(x.id, y.id)).filter((e) => this.edgeVisible(e, pr, ["secret"]))
        .map((e) => pyDumps({ ...stripUnderscore(e), from: this.out(t, e.from), to: this.out(t, e.to) }, { sortKeys: true }));
      const manifest = { spec: SPEC_VERSION, tenant: t, count: lines.length,
        sha256: createHash("sha256").update(lines.join("\n")).digest("hex"),
        tombstones: [...this.tombstones.values()].filter((x) => internal && x.tenant === t).sort((x, y) => pyCmp(x.id, y.id))
          .map((x) => sortedKeys(stripUnderscore(x))) };
      return env({ manifest, "memories.jsonl": lines.join("\n"), "edges.jsonl": edges.join("\n") });
    });
  }

  /** Lossless import (M62), tenant administrators only (M71). Every record and edge must belong to the importing
   * tenant; closure, labels, de-duplication and claim chains are re-applied; engine ids that collide with another
   * tenant's are remapped (id_map). */
  async import(bundle: unknown, pr: Principal): Promise<Json> {
    if (!isAdmin(pr)) throw new SmartwareError("forbidden", "import requires the tenant admin role");
    const t = pr.tenant;
    if (bundle === null || typeof bundle !== "object" || typeof (bundle as Json)["memories.jsonl"] !== "string") {
      throw new SmartwareError("invalid_parameter", "bundle needs memories.jsonl");
    }
    const b = bundle as Json;
    const man = b.manifest === undefined ? {} : b.manifest;
    if (!man || typeof man !== "object" || Array.isArray(man)) throw new SmartwareError("invalid_parameter", "manifest must be an object");
    if (man.tenant !== undefined && man.tenant !== t) throw new SmartwareError("forbidden", "bundle tenant mismatch");
    let rows: Json[];
    try {
      rows = String(b["memories.jsonl"]).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    } catch (e) {
      throw new SmartwareError("invalid_parameter", `bad bundle line: ${(e as Error).message}`);
    }
    if (man.count !== undefined && man.count !== rows.length) throw new SmartwareError("invalid_parameter", "bundle count mismatch");
    if (man.sha256 !== undefined && man.sha256 !== createHash("sha256").update(b["memories.jsonl"]).digest("hex")) {
      throw new SmartwareError("invalid_parameter", "bundle hash mismatch");
    }
    const ids = new Set<string>();
    for (const d of rows) {
      if (!d || typeof d.id !== "string" || !d.id || d.id.includes("~") || ids.has(d.id) || hasNul(d) ||
          typeof d.content !== "string" || (d.meta !== undefined && (!d.meta || typeof d.meta !== "object" || Array.isArray(d.meta))) ||
          (d.superseded_by != null && typeof d.superseded_by !== "string")) {
        throw new SmartwareError("invalid_parameter", "invalid or duplicate memories.jsonl record");
      }
      if ((d.tenant ?? t) !== t) throw new SmartwareError("forbidden", "bundle tenant mismatch");
      ids.add(d.id);
      for (const key of ["supersedes", "derived_from", "labels"]) if (key in d) strs(d[key], key);
      for (const key of ["readers", "writers"]) if (key in d) strs(d[key], key, true);
      if (d.meta?._supersedable_by !== undefined) strs(d.meta._supersedable_by, "_supersedable_by");
      if (d.meta?._wseq !== undefined) int(d.meta._wseq, "_wseq", 0, Number.MAX_SAFE_INTEGER - 1);
    }
    let edgeRows: Json[];
    try {
      edgeRows = String(b["edges.jsonl"] ?? "").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    } catch (e) {
      throw new SmartwareError("invalid_parameter", `bad edges.jsonl: ${(e as Error).message}`);
    }
    for (const e of edgeRows) {
      if (e === null || typeof e !== "object" || Array.isArray(e) || typeof e.from !== "string" || typeof e.to !== "string" ||
        (e.id !== undefined && typeof e.id !== "string")) {
        throw new SmartwareError("invalid_parameter", "every edges.jsonl line is an edge with string from and to");
      }
      if ((e.tenant ?? t) !== t) throw new SmartwareError("forbidden", "edge tenant mismatch");
    }
    const tombRows = man.tombstones ?? [];
    if (!Array.isArray(tombRows) || tombRows.some((x: any) => !x || typeof x.id !== "string")) {
      throw new SmartwareError("invalid_parameter", "manifest.tombstones is a list of objects with a string id");
    }
    return this.verb(pr, true, async () => {
      const E = this.engine;
      // a bundle can name engine ids of tenants not loaded yet; check collisions against the store too
      const foreign = new Set<string>();
      if (this.store) {
        const refs = new Set<string>();
        for (const d of rows) {
          for (const x of [d.id, d.superseded_by, ...(d.supersedes ?? []), ...(d.derived_from ?? []), ...(d.meta?._supersedable_by ?? [])]) {
            if (typeof x === "string" && ENGINE_ID.test(x) && !E.mem.has(x)) refs.add(x);
          }
        }
        for (const e of edgeRows) for (const x of [e.from, e.to]) if (ENGINE_ID.test(x) && !E.mem.has(x)) refs.add(x);
        for (const x of tombRows as Json[]) if (ENGINE_ID.test(x.id) && !E.mem.has(x.id)) refs.add(x.id);
        for (const x of refs) if (await this.store.otherTenant("memories", x, t)) foreign.add(x);
      }
      const idMap = new Map<string, string>();
      const conv = (x: string): string => {
        const hit = idMap.get(x);
        if (hit) return hit;
        if (ENGINE_ID.test(x)) {
          const o = E.mem.get(x);
          if (o === undefined && !foreign.has(x)) return x;
          if (o !== undefined && o.tenant === t) return x;
          const n = remapId(t, x);
          idMap.set(x, n);
          return n;
        }
        return `${x}~${t}`;
      };
      let n = 0;
      const keys = new Set<string>();
      const mems: Memory[] = [];
      for (const d0 of rows) {
        const d = { ...d0 };
        delete d.written_by;
        d.id = conv(d.id);
        d.supersedes = (d.supersedes ?? []).map(conv);
        d.superseded_by = d.superseded_by ? conv(d.superseded_by) : null;
        d.derived_from = (d.derived_from ?? []).map(conv);
        const meta = { ...d.meta };
        if ("_supersedable_by" in meta) meta._supersedable_by = meta._supersedable_by.map(conv);
        d.meta = meta;
        try {
          mems.push(memoryFromJson(d));
        } catch (e) {
          throw new SmartwareError("invalid_parameter", `bad record: ${(e as Error).message}`);
        }
      }
      // check edges before changing anything: each endpoint is in the bundle or already in this tenant
      const incoming = new Set(mems.map((m) => m.id));
      for (const m of mems) if (m.tenant !== t) throw new SmartwareError("forbidden", "bundle tenant mismatch");
      for (const e0 of edgeRows) {
        for (const end of [conv(e0.from), conv(e0.to)]) {
          const o = E.mem.get(end);
          if (!incoming.has(end) && !(o && o.tenant === t)) throw new SmartwareError("invalid_parameter", "edge endpoints must exist in this tenant");
        }
      }
      for (const m of mems) {
        if (E.mem.has(m.id)) continue;
        E.wseq = Math.max(E.wseq, (m.meta._wseq as number | undefined) ?? 0);
        const got = E.remember(m, new Principal((m.meta._creator as string) ?? "system", [], t), true, ENGINE_ID.test(m.id));
        if (got.length && got[0] === m.id) {
          n++;
          if (m.claim) keys.add(t + "\0" + claimKey(m.claim));
        }
      }
      E.reclose(t, [...incoming]);
      for (const k of keys) E.resolveChain(k);
      for (const e0 of edgeRows) {
        const e: Json = { ...e0, from: conv(e0.from), to: conv(e0.to) };
        const a = E.mem.get(e.from), bb = E.mem.get(e.to);
        if (!(a && bb && a.tenant === t && bb.tenant === t)) throw new SmartwareError("invalid_parameter", "edge endpoints must exist in this tenant");
        let eid = e.id || "edge_" + randomBytes(8).toString("hex");
        if ((this.edgesMap.has(eid) && this.edgesMap.get(eid)!.tenant !== t) || (await this.storeOtherTenant("edges", eid, t))) {
          eid = "edge_" + randomBytes(8).toString("hex");
        }
        this.edgesMap.set(eid, { ...e, id: eid, tenant: t });
        this.jEdges.add(eid);
      }
      for (const x of tombRows as Json[]) {
        let iid = conv(x.id);
        if ((this.tombstones.has(iid) && this.tombstones.get(iid)!.tenant !== t) || (await this.storeOtherTenant("tombstones", iid, t))) {
          if (!idMap.has(x.id)) idMap.set(x.id, remapId(t, x.id));
          iid = idMap.get(x.id)!;
        }
        this.tombstones.set(iid, { ...x, _iid: iid, tenant: t });
        this.jTomb.add(iid);
      }
      E.touch(t);
      return env({ imported: n, id_map: Object.fromEntries([...idMap].map(([k, v]) => [k, this.out(t, v)])) });
    });
  }

  /** Whether a row with this key exists in the store under another tenant (tenants not loaded yet count too). */
  private async storeOtherTenant(table: "memories" | "edges" | "tombstones", key: string, t: string): Promise<boolean> {
    return this.store ? this.store.otherTenant(table, key, t) : false;
  }

  /** Load every tenant in the store and build its index in the background, most recently written first, without
   * holding the lock while building (requests keep being served). Returns the number of tenants warmed. */
  async preload(onTenant?: (t: string, ms: number) => void): Promise<number> {
    if (!this.store) return 0;
    await this.ready();
    const tenants = await this.store.tenantsByRecency();
    let n = 0;
    for (const tenant of tenants) {
      if (this.closing) break;
      const t0 = performance.now();
      if (this.store.leases) {
        const r = await this.route(tenant); // with a shared store, warm only the tenants this node can take
        if (!r.mine) continue;
      }
      try {
        await this.lock.run(() => this.ensureTenant(tenant));
      } catch {
        continue; // a tenant that cannot load (or is taken meanwhile) is left for its first request to report
      }
      if (this.enc.warm) {
        // A concurrent purge must not race a remote cache fill and restore an erased vector.
        await this.lock.run(async () => {
          try {
            await this.warm(this.engine.pendingTexts(tenant));
            if (await this.engine.warmPartition(tenant)) n++;
          } finally { this.enc.trim?.(); }
        });
      } else if (await this.engine.warmPartition(tenant)) n++;
      onTenant?.(tenant, Math.round(performance.now() - t0));
    }
    return n;
  }

  /** A full snapshot of the service state into a new store file (backups, and moving an in-memory service to disk).
   * With a store attached, SQLite's online backup copies the file consistently. */
  async saveTo(path: string): Promise<void> {
    return this.lock.run(async () => {
      if (this.store) {
        if (!this.store.backupTo) throw new SmartwareError("unsupported_parameter", `a ${this.store.kind} store is backed up with its own tools`);
        await this.store.backupTo(path);
        return;
      }
      const E = this.engine;
      const out = new SqliteStore(path);
      const d = emptyDelta();
      d.meta = { secret: E.secret.toString("hex"), epoch: String(E.epoch), wseq: String(E.wseq), mutations: String(E.mutations) };
      for (const [i, m] of E.mem) d.memories.push({ iid: i, tenant: m.tenant, ord: E.ord.get(i) ?? 0, record: pyDumps(memoryToJson(m), { sortKeys: true, floatKeys: FLOATS }) });
      for (const [k, iids] of E.claims) { const [tenant, key] = k.split("\0") as [string, string]; d.claims.push({ tenant, key, iids: [...iids] }); }
      for (const [h, iid] of E.hash) d.dedupAdd.push({ hkey: h, tenant: E.mem.get(iid)?.tenant ?? JSON.parse(h)[1], iid });
      for (const [k, ids] of this.keys) { const [tenant, principal, key] = k.split("\0") as [string, string, string]; d.idem.push({ tenant, principal, key, ids: pyDumps(ids) }); }
      for (const [k, iids] of this.blocked) { const [tenant, chash] = k.split("\0") as [string, string]; d.blocked.push({ tenant, chash, iids: [...iids] }); }
      for (const [id, e] of this.edgesMap) d.edges.push({ id, tenant: e.tenant, body: pyDumps(e, { sortKeys: true }) });
      for (const [i, x] of this.tombstones) d.tombstones.push({ iid: i, tenant: x.tenant, body: pyDumps(x, { sortKeys: true }) });
      for (const feed of this.changeFeed.values()) for (const c of feed) d.changes.push({ tenant: c.tenant, cursor: c.cursor, body: pyDumps(c, { sortKeys: true }) });
      E.audit.forEach((a, n) => d.audit.push({ tenant: E.auditTenant[n] ?? "", body: pyDumps(a, { sortKeys: true }) }));
      for (const [id, j] of this.jobs) d.jobs.push({ id, tenant: j.tenant, body: pyDumps(j, { sortKeys: true }) });
      for (const f of this.feedbackLog) d.feedback.push({ tenant: f._tenant ?? "", body: pyDumps(stripUnderscore(f), { sortKeys: true }) });
      const ts = new Set([...E.tmut.keys(), ...E.tcount.keys()]);
      for (const t of ts) d.counters.push({ tenant: t, tmut: E.tmut.get(t) ?? 0, tcount: E.tcount.get(t) ?? 0 });
      out.flushSync(d);
      out.close();
    });
  }

  /** Stop lease renewal, release this process's tenants and close the store. */
  async close(): Promise<void> {
    await Promise.all(this.extractions.values());
    this.closing = true;
    if (this.leaseTimer) { clearInterval(this.leaseTimer); this.leaseTimer = null; }
    const L = this.store?.leases;
    if (L) {
      await this.tickP; // a renewal in flight finishes first, so it cannot revive what is released below
      await this.lock.run(async () => { // and no verb is mid-write when the leases go
        const ts = [...this.held.keys()];
        this.held.clear();
        if (ts.length && this.releaseOnClose) await L.release(ts).catch(() => undefined);
      });
    }
    await this.store?.close();
  }
}

const FLOATS = new Set(["confidence"]);
/** Computed by the engine from content; never taken from a client (an upsert recomputes them). */
const DERIVED_META = new Set(["entities", "time_refs"]);

function src(uri: string): Source {
  return { uri, span: "", hash: "", observed_at: "" };
}

function stripUnderscore(o: Json): Json {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")));
}

function sameReaders(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------------------------------------------------------------- deterministic helpers
export function extractiveSummary(ms: Memory[], k = 5): string {
  const sents: Array<[number, string]> = [];
  for (const m of ms) {
    for (const s of sentences(m.content)) {
      if (s.split(/\s+/).filter(Boolean).length >= 5) sents.push([m.seq, m.actor ? `${m.actor}: ${s}` : s]);
    }
  }
  if (!sents.length) return [...ms.map((m) => m.content).join(" ")].slice(0, 400).join("");
  const df = new Map<string, number>(), cent = new Map<string, number>();
  for (const [, s] of sents) {
    for (const t of new Set(terms(s))) df.set(t, (df.get(t) ?? 0) + 1);
    for (const t of terms(s)) cent.set(t, (cent.get(t) ?? 0) + 1);
  }
  const scored = sents.map(([, s], i) => {
    const tset = new Set(terms(s));
    let sc = 0;
    for (const t of tset) sc += cent.get(t)! / (1 + df.get(t)!);
    return [sc / (1 + Math.sqrt(tset.size)), i] as [number, number];
  });
  scored.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const keep = scored.slice(0, k).map((x) => x[1]).sort((a, b) => a - b);
  return keep.map((i) => sents[i]![1]).join(" ");
}

export const MAX_ALIASES = 32;

/** Content words of the query that no returned item contains (§5.7), in query order. A word that names an entity
 * (§3.4) counts as covered when an item contains every word of any name that entity is known by. */
export function uncoveredWords(query: string, texts: string[], named: string[][]): string[] {
  const have = new Set<string>();
  for (const t of texts) for (const x of terms(t)) have.add(x);
  const coveredName = (n: string) => { const ts = terms(n); return ts.length > 0 && ts.every((x) => have.has(x)); };
  const resolved = new Set<string>();
  for (const names of named) if (names.some(coveredName)) for (const n of names) for (const w of words(n)) resolved.add(w);
  const out: string[] = [], seen = new Set<string>();
  for (const w of words(query)) {
    if (STOPWORDS.has(w)) continue;
    const st = stem(w);
    if (seen.has(st)) continue;
    seen.add(st);
    if (!have.has(st) && !resolved.has(w)) out.push(w);
  }
  return out;
}

/** An entity's meta.aliases (spec §3.4): a list of up to 32 non-empty strings of at most 200 characters. */
function checkAliases(a: unknown): void {
  if (!Array.isArray(a) || a.length > MAX_ALIASES || !a.every((x) => typeof x === "string" && x.trim() && x.length <= 200)) {
    throw new SmartwareError("invalid_parameter", `meta.aliases on an entity is a list of up to ${MAX_ALIASES} non-empty strings of at most 200 characters`);
  }
}

export function ruleFromDiff(draft: string, final: string): string | null {
  const wordsOf = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  const d = wordsOf(draft), f = wordsOf(final);
  const removed = [...d].filter((w) => !f.has(w)).sort(pyCmp).slice(0, 8);
  const added = [...f].filter((w) => !d.has(w)).sort(pyCmp).slice(0, 8);
  if (!removed.length && !added.length) return null;
  const parts: string[] = [];
  if (removed.length) parts.push("avoid: " + removed.join(", "));
  if (added.length) parts.push("prefer: " + added.join(", "));
  const ratio = [...final].length / Math.max(1, [...draft].length);
  if (ratio < 0.8) parts.push(`keep it about ${Math.trunc(ratio * 100)}% of the draft length`);
  return "When drafting similar content, " + parts.join("; ") + ".";
}
