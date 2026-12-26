// A deterministic, local review. Never synthesize a fact or rewrite an observed event/document.
// Every pass and undo runs under Service's write lock so changes, audit and links commit together.
import { Engine } from "./engine.js";
import type { Memory, Principal } from "./model.js";
import type { Service } from "./service.js";
import { STOPWORDS, stripTrailingSlashes } from "./text.js";
import { DAY, isoformat, nowMicros } from "./time.js";
import { checkKeys, SmartwareError } from "./validation.js";

export interface ReviewOptions { scope?: string; dryRun?: boolean }
export interface ReviewLink { from: string; to: string }
export interface ReviewResult {
  dry_run: boolean;
  scanned: number;
  merged: Array<{ id: string; into: string }>;
  trimmed: Array<{ id: string; lines: number }>;
  linked: ReviewLink[];
}
export interface ReviewHistory {
  history: Array<{ id: string; lines: number; expires_at: string; into?: string }>;
  links: ReviewLink[];
}

interface RemovedLine { index: number; text: string }
interface Undo { expires: number; version: number; removed: RemovedLine[]; into?: string; edited?: boolean }

function scopeOf(options: ReviewOptions): string {
  if (options.scope !== undefined && typeof options.scope !== "string") {
    throw new SmartwareError("invalid_parameter", "scope must be a string");
  }
  return stripTrailingSlashes(options.scope ?? "");
}

const noteKinds = new Set(["fact", "preference", "profile", "summary", "observation", "procedure", "x-note"]);

function authorized(s: Service, pr: Principal, m: Memory, scope: string): boolean {
  return m.tenant === pr.tenant && noteKinds.has(m.kind) && m.origin !== "observed" &&
    (!scope || m.scope === scope || m.scope.startsWith(scope + "/")) &&
    s.canRead(m, pr) && s.canWrite(m, pr);
}

function allowed(s: Service, pr: Principal, m: Memory, scope: string, now: number): boolean {
  return authorized(s, pr, m, scope) && (m.expires_at === null || m.expires_at > now) && Engine.validAt(m, now);
}

const audience = (a: ReadonlySet<string> | null) => a === null ? null : [...a].sort();

// A scope filter may include subprojects. Each exact project, author and audience still gets its own pass.
function domain(m: Memory): string {
  return JSON.stringify([m.scope, m.meta.project, m.meta.project_id, m.meta.project_hash, m.meta._creator,
    audience(m.readers), audience(m.writers), [...m.labels].sort()]);
}

function duplicateKey(m: Memory, content: string): string {
  const metadata = Object.keys(m.meta).filter((k) => k !== "entities" && k !== "time_refs" && !k.startsWith("_"))
    .sort().map((k) => [k, m.meta[k]]);
  return JSON.stringify([m.kind, m.actor, m.role, m.thread, m.seq, m.origin, m.load, m.event_time, m.expires_at,
    m.valid_from === m.observed_at ? null : m.valid_from, m.valid_to, m.support, m.confidence, m.derived_from,
    m.sources, metadata, content]);
}

/** Carry an outstanding trim through edits to the same note. Never copy it to a different audience or lineage. */
export function preserveReview(old: Memory, next: Memory) {
  const undo: Undo | undefined = old.meta._review;
  if (!undo || undo.into || old.status !== "active" || undo.version !== old.version || undo.expires <= nowMicros() ||
      old.kind !== next.kind || old.origin !== next.origin || next.claim || old.thread !== next.thread ||
      domain(old) !== domain(next) || JSON.stringify(old.derived_from) !== JSON.stringify(next.derived_from)) return;
  next.meta._review = { ...undo, version: next.version, edited: undo.edited || old.content !== next.content,
    expires: Math.min(undo.expires, next.expires_at ?? Infinity) };
}

// Remove only immediately repeated lines or blocks in plain notes. The same value appearing under
// two different headings or field labels can carry independent meaning. Preserve whitespace and CRLF.
function compact(m: Memory): { content: string; removed: RemovedLine[] } {
  const removed: RemovedLine[] = [];
  if (m.kind === "procedure" || !m.content.includes("\n") || m.content.includes("```") || m.content.includes("~~~")) {
    return { content: m.content, removed };
  }
  const seen = new Map<string, number>(), kept: string[] = [];
  const rows = m.content.split("\n");
  for (let i = 0; i < rows.length;) {
    const line = rows[i]!;
    if (!line.trim() || /^\s*#/.test(line)) {
      seen.clear();
      kept.push(line);
      i++;
      continue;
    }
    const start = seen.get(line);
    const size = start === undefined ? 0 : i - start;
    // Compare a bounded block to keep review linear even on very large repetitive notes.
    if (size && size <= 64 && i + size <= rows.length && rows.slice(start, i).every((text, j) => text === rows[i + j])) {
      for (let j = 0; j < size; j++, i++) {
        seen.set(rows[i]!, i);
        removed.push({ index: i, text: rows[i]! });
      }
    } else {
      seen.set(line, i++);
      kept.push(line);
    }
  }
  return { content: kept.join("\n"), removed };
}

function pairKey(a: string, b: string): string {
  return JSON.stringify(a < b ? [a, b] : [b, a]);
}

// Bound posting lists so a common project name cannot turn the pass into an all-pairs comparison.
function related(notes: Memory[], existing: Set<string>, link: (a: Memory, b: Memory) => void) {
  const postings = new Map<string, Memory[]>();
  const lengths = new Map<Memory, number>();
  for (const m of notes) {
    const words = new Set((m.content.slice(0, 4096).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => word.length >= 3 && !STOPWORDS.has(word)).slice(0, 64));
    const matches = new Map<Memory, number>();
    lengths.set(m, words.size);
    for (const word of words) {
      let prior = postings.get(word);
      if (!prior) postings.set(word, (prior = []));
      for (const other of prior) matches.set(other, (matches.get(other) ?? 0) + 1);
      prior.push(m);
      if (prior.length > 32) prior.shift();
    }
    const closest = [...matches].filter(([other, count]) => count >= 2 &&
      count * 2 >= Math.min(words.size, lengths.get(other)!) && other.content !== m.content)
      .sort((a, b) => b[1] - a[1]).slice(0, 3);
    for (const [other] of closest) {
      const key = pairKey(other.id, m.id);
      if (!existing.has(key)) { existing.add(key); link(other, m); }
    }
  }
}

export function currentReviewLink(s: Service, e: Record<string, any>, now: number): boolean {
  const a = s.engine.mem.get(e.from), b = s.engine.mem.get(e.to);
  return !!(a && b && a.version === e._review[0] && b.version === e._review[1] && a.scope === b.scope &&
    [a, b].every((m) => m.status === "active" && Engine.validAt(m, now) && (m.expires_at === null || m.expires_at > now)));
}

export async function reviewMemories(s: Service, pr: Principal, options: ReviewOptions = {}): Promise<ReviewResult> {
  checkKeys(options, new Set(["scope", "dryRun"]), "review");
  const scope = scopeOf(options), dry = options.dryRun ?? false;
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
    throw new SmartwareError("invalid_parameter", "dryRun must be a boolean");
  }
  return s.reviewTransaction(pr, !dry, (record, unlink) => {
    const result: ReviewResult = { dry_run: dry, scanned: 0, merged: [], trimmed: [], linked: [] };
    const now = nowMicros(), E = s.engine, out = (m: Memory) => s.out(pr.tenant, m.id);
    const groups = new Map<string, Memory[]>();
    const referenced = new Set<string>();
    for (const id of E.order.get(pr.tenant) ?? []) {
      const m = E.mem.get(id)!;
      for (const parent of m.derived_from) referenced.add(parent);
      for (const parent of m.supersedes) referenced.add(parent);
      if (m.meta._review?.into && m.meta._review.expires > now) referenced.add(m.meta._review.into);
      if (!dry && m.meta._review && authorized(s, pr, m, scope) &&
          (m.meta._review.expires <= now || (m.expires_at !== null && m.expires_at <= now))) {
        delete m.meta._review;
        E.dirty(id);
      }
      if (m.status !== "active" || !allowed(s, pr, m, scope, now)) continue;
      const group = domain(m);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(m);
      result.scanned++;
    }
    const existing = new Set<string>();
    for (const e of s.edgesMap.values()) {
      if (e.tenant !== pr.tenant) continue;
      if (e._review && !currentReviewLink(s, e, now)) {
        if (!dry && [e.from, e.to].every((id) => {
          const m = E.mem.get(id);
          return m && authorized(s, pr, m, scope);
        })) unlink(e.id);
        continue;
      }
      if (!e._review) { referenced.add(e.from); referenced.add(e.to); }
      if (e.type === "relates") existing.add(pairKey(e.from, e.to));
    }
    for (const group of groups.values()) {
      const unique = new Map<string, Memory>(), retained: Memory[] = [];
      for (const m of group) {
        // Leave claim chains, prior undo entries, evidence for other records and explicit restores intact.
        if (m.claim || m.superseded_by || m.supersedes.length || m.meta._review_keep) {
          retained.push(m);
          continue;
        }
        const fixed = m.meta._review?.expires > now || referenced.has(m.id);
        const { content, removed } = fixed ? { content: m.content, removed: [] } : compact(m);
        const key = duplicateKey(m, content);
        const into = unique.get(key);
        const merge = into && !fixed;
        if (!into) unique.set(key, m);
        if (!merge) retained.push(m);
        if (!merge && !removed.length) continue;
        const lines = merge ? m.content.split("\n").map((text, index) => ({ index, text })) : removed;
        if (merge) result.merged.push({ id: out(m), into: out(into) });
        else result.trimmed.push({ id: out(m), lines: lines.length });
        if (dry) {
          if (!merge) retained[retained.length - 1] = { ...m, content };
          continue;
        }
        E.reviewContent(m, merge ? "[merged]" : content, merge ? into : undefined);
        m.meta._review = { removed: lines, version: m.version, expires: Math.min(now + 30 * DAY, m.expires_at ?? Infinity),
          ...(merge ? { into: into.id } : {}) } satisfies Undo;
        record(merge ? "review:merge" : "review:trim", m);
      }
      related(retained, existing, (a, b) => {
        result.linked.push({ from: out(a), to: out(b) });
        if (!dry) record("review:link", a, b);
      });
    }
    return result;
  });
}

function restorable(s: Service, pr: Principal, m: Memory, scope: string, now: number): Undo | undefined {
  const undo: Undo | undefined = m.meta._review;
  if (!undo || undo.version !== m.version || !(undo.expires > now) || !allowed(s, pr, m, scope, now) ||
      !Array.isArray(undo.removed) || !undo.removed.length || m.status !== (undo.into ? "retracted" : "active")) return;
  if (undo.into) {
    const into = s.engine.mem.get(undo.into);
    if (!into || into.status !== "active" || !allowed(s, pr, into, scope, now) || domain(into) !== domain(m)) return;
  }
  return undo;
}

export async function listReview(s: Service, pr: Principal, options: Pick<ReviewOptions, "scope"> = {}): Promise<ReviewHistory> {
  checkKeys(options, new Set(["scope"]), "review history");
  const scope = scopeOf(options);
  return s.reviewTransaction(pr, false, () => {
    const now = nowMicros(), out = (id: string) => s.out(pr.tenant, id);
    const result: ReviewHistory = { history: [], links: [] };
    for (const id of s.engine.order.get(pr.tenant) ?? []) {
      const undo = restorable(s, pr, s.engine.mem.get(id)!, scope, now);
      if (undo) result.history.push({ id: out(id), lines: undo.removed.length, expires_at: isoformat(undo.expires) + "Z",
        ...(undo.into ? { into: out(undo.into) } : {}) });
    }
    for (const e of s.edgesMap.values()) {
      if (e.tenant !== pr.tenant || !e._review || !currentReviewLink(s, e, now)) continue;
      if ([e.from, e.to].every((id) => allowed(s, pr, s.engine.mem.get(id)!, scope, now))) {
        result.links.push({ from: out(e.from), to: out(e.to) });
      }
    }
    return result;
  });
}

export async function restoreReview(s: Service, pr: Principal, options: { id: string; scope?: string }) {
  checkKeys(options, new Set(["id", "scope"]), "restore review");
  const { id } = options;
  const scope = scopeOf(options);
  if (typeof id !== "string" || !id || id.includes("~")) throw new SmartwareError("invalid_parameter", "invalid note id");
  return s.reviewTransaction(pr, true, (record, _unlink, lookup) => {
    const m = lookup(id);
    const undo = m && restorable(s, pr, m, scope, nowMicros());
    if (!m || !undo) throw new SmartwareError("not_found", "no restorable review for this note");
    const kept = undo.into ? [] : m.content.split("\n"), restored: string[] = [];
    // When the writer has edited the note, append the recovered lines instead of overwriting the newer text.
    let i = 0;
    for (const line of undo.removed) {
      if (!Number.isSafeInteger(line.index) || (!undo.edited && (line.index < restored.length || line.index > kept.length - i + restored.length)) ||
          typeof line.text !== "string") throw new SmartwareError("invalid_parameter", "invalid review history");
      while (i < kept.length && (undo.edited || restored.length < line.index)) restored.push(kept[i++]!);
      restored.push(line.text);
    }
    const content = restored.concat(kept.slice(i)).join("\n");
    s.engine.reviewContent(m, content);
    delete m.meta._review;
    m.meta._review_keep = true; // a subsequent scheduled pass must respect an explicit undo
    record("review:restore", m);
    return { id, version: m.version, restored: undo.removed.length };
  });
}
