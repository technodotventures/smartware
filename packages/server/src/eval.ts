// smartware eval: re-measure recall on your own data, with your own reader, on your own machine.
//
//   smartware eval --data set.swbench.jsonl [--systems smartware,bm25,dense] [--encoder ...] [--ranker auto]
//            [--reader openai:<model>@<base-url> | anthropic:<model>] [--reader-key-env SMARTWARE_EVAL_KEY]
//            [--judge same|openai:...|anthropic:...] [--qa-budget 2000] [--limit N] [--out results/]
//
// Input (smartware-bench-1, one haystack per line): {"memories": [{id, content, actor, role, thread, seq, observed_at, meta}],
// "questions": [{id, question, as_of, answer, evidence: [memory ids], category}]}. tools/eval/export_bench.py writes
// the published Smartware Bench sets in this format.
//
// Every run reports BM25 over raw units and dense retrieval as baselines, and (with a reader) the gold-evidence
// ceiling, so a weak reader shows up as a low ceiling rather than a bad memory system. Every number comes with a 95%
// paired bootstrap interval. Remote encoders, readers and judges receive data when configured.
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { BM25, chatModelFrom, chooseRanker, Engine, loadEncoder, memoryFromJson, parseTime, recallRequest, strftime, terms,
  type Encoder } from "@technodotventures/smartware-core";

type Json = Record<string, any>;
export interface Item { ids: string[]; text: string }
export interface Question { id: string; question: string; as_of: string | null; answer: string; evidence: string[]; evidence_threads?: string[]; category?: string }
export interface Haystack { format?: string; id: string; memories: Json[]; questions: Question[] }
const metrics = ["recall@500", "recall@1000", "recall@2000", "e_recall@1000", "ans@500", "ans@1000", "ans@2000", "sess_all@5", "mrr", "qa"];
const BUDGETS = [500, 1000, 2000, 4000];

// ------------------------------------------------------------ metrics (bench/metrics.py, primary track)
const chars4 = (t: string) => Math.max(1, Math.floor(([...t].length + 3) / 4));

export function pack(items: Item[], budget: number): { covered: Set<string>; used: number; kept: Item[] } {
  const covered = new Set<string>();
  const kept: Item[] = [];
  let used = 0;
  for (const it of items) {
    const c = chars4(it.text);
    if (used + c > budget) continue; // greedy fill, skipping what does not fit
    used += c;
    it.ids.forEach((x) => covered.add(x));
    kept.push(it);
  }
  if (!kept.length && items.length && budget > 0) {
    const first = items[0]!;
    const ids = first.ids.slice(0, 1);
    ids.forEach((id) => covered.add(id));
    kept.push({ ids, text: Array.from(first.text).slice(0, budget * 4).join("") });
    used = budget;
  }
  return { covered, used, kept };
}

export function scoreQuery(items: Item[], gold: Set<string>, answer: string, unitText: Map<string, string>, unitThread: Map<string, string>,
  goldThreads?: string[]): Json {
  const out: Json = {};
  const ans = new Set(answer ? terms(answer) : []);
  const answ = new Set([...ans].filter((w) => !/^[0-9]+$/.test(w)));
  for (const b of BUDGETS) {
    const { covered, used, kept } = pack(items, b);
    if (ans.size) {
      const ctx = new Set<string>();
      for (const it of kept) for (const t of terms(it.text)) ctx.add(t);
      out[`ans@${b}`] = [...ans].filter((w) => ctx.has(w)).length / ans.size;
      if (answ.size) out[`answ@${b}`] = [...answ].filter((w) => ctx.has(w)).length / answ.size;
    }
    if (gold.size) {
      const hit = [...gold].filter((g) => covered.has(g)).length;
      out[`recall@${b}`] = hit / gold.size;
      out[`full@${b}`] = hit === gold.size ? 1 : 0;
      let eh = 0;
      for (const g of gold) {
        if (!covered.has(g)) continue;
        const need = new Set(terms(unitText.get(g) ?? ""));
        const have = new Set<string>();
        for (const it of kept) if (it.ids.includes(g)) for (const t of terms(it.text)) have.add(t);
        if (!need.size ? kept.some((it) => it.ids.includes(g)) : [...need].filter((t) => have.has(t)).length >= 0.5 * need.size) eh++;
      }
      out[`e_recall@${b}`] = eh / gold.size;
    }
    out[`tokens@${b}`] = used;
  }
  const goldSess = new Set(goldThreads ?? ([...gold].map((g) => unitThread.get(g)).filter(Boolean) as string[]));
  const ranked: string[] = [];
  for (const it of items) for (const id of it.ids) { const s = unitThread.get(id); if (s && !ranked.includes(s)) ranked.push(s); }
  for (const k of [5, 10]) {
    const top = new Set(ranked.slice(0, k));
    out[`sess_any@${k}`] = [...goldSess].some((s) => top.has(s)) ? 1 : 0;
    out[`sess_all@${k}`] = [...goldSess].every((s) => top.has(s)) ? 1 : 0;
  }
  const first = items.findIndex((it) => it.ids.some((x) => gold.has(x)));
  out.mrr = first < 0 ? 0 : 1 / (first + 1);
  return out;
}

// ------------------------------------------------------------ statistics
function rng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Mean and 95% bootstrap interval; with `base`, the interval of the paired difference. */
export function bootstrap(xs: number[], base?: number[], n = 2000, seed = 7): { mean: number; lo: number; hi: number } {
  const d = base ? xs.map((x, i) => x - base[i]!) : xs;
  const m = d.reduce((a, b) => a + b, 0) / Math.max(1, d.length);
  const r = rng(seed), means: number[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < d.length; j++) s += d[Math.floor(r() * d.length)]!;
    means.push(s / Math.max(1, d.length));
  }
  means.sort((a, b) => a - b);
  return { mean: m, lo: means[Math.floor(0.025 * n)] ?? m, hi: means[Math.floor(0.975 * n)] ?? m };
}

// ------------------------------------------------------------ systems
interface System { name: string; build(h: Haystack): void | Promise<void>; retrieve(q: Question, k: number): Item[] }

function smartwareSystem(enc: Encoder, ranker: string): System {
  const { params } = chooseRanker(ranker, enc.name);
  let eng: Engine;
  return {
    name: "smartware",
    async build(h) {
      eng = new Engine(enc, params);
      const memories = h.memories.map((d) => memoryFromJson({ kind: "event", ...d, meta: { ...d.meta, _idempotency_key: d.id } }));
      await enc.warm?.([...memories.flatMap((m) => eng.textsFor(m)), ...h.questions.map((q) => q.question)]);
      eng.remember(memories);
    },
    retrieve(q, k) {
      const pack = eng.recall(recallRequest({ query: q.question, as_of: q.as_of ? parseTime(q.as_of) : null, budget_tokens: null, max_items: k }));
      return pack.items.map((i) => ({ ids: i.memory_ids, text: i.text }));
    },
  };
}

function fmtUnit(d: Json): string {
  const t = d.observed_at ? strftime(parseTime(d.observed_at), "%Y-%m-%d") : "";
  return `[${t}] ${d.actor ?? ""}: ${d.content}`;
}

function bm25System(): System {
  let idx: BM25, units: Json[], texts: string[], mask: Uint8Array;
  return {
    name: "bm25",
    build(h) { units = h.memories; texts = units.map(fmtUnit); idx = new BM25(); texts.forEach((t) => idx.add(t)); mask = new Uint8Array(texts.length).fill(1); },
    retrieve(q, k) {
      const s = idx.score(q.question, mask);
      return [...s.keys()].sort((a, b) => s[b]! - s[a]! || a - b).slice(0, k).map((i) => ({ ids: [units[i]!.id], text: texts[i]! }));
    },
  };
}

function denseSystem(enc: Encoder): System {
  let units: Json[], texts: string[], E: Float32Array[];
  return {
    name: "dense",
    async build(h) {
      units = h.memories;
      texts = units.map(fmtUnit);
      const inputs = units.map((d) => `${d.actor ?? ""}: ${d.content}`);
      await enc.warm?.([...inputs, ...h.questions.map((q) => q.question)]);
      E = inputs.map((text) => enc.embed(text));
    },
    retrieve(q, k) {
      const qv = enc.embed(q.question);
      const s = E.map((e) => { let x = 0; for (let j = 0; j < e.length; j++) x += e[j]! * qv[j]!; return x; });
      return [...s.keys()].sort((a, b) => s[b]! - s[a]! || a - b).slice(0, k).map((i) => ({ ids: [units[i]!.id], text: texts[i]! }));
    },
  };
}

// ------------------------------------------------------------ reader and judge (optional)
export const READER = `You answer one question from a MEMORY CONTEXT that a retrieval system returned from the user's past conversations.
Use ONLY that context: no outside knowledge. Dates: use the dates shown for when things were said; resolve "today", "yesterday", "last week" against the date of the conversation they appear in; for "how long" or "how many days between" questions compute from those dates and the question date.
If the context does not contain enough information, answer exactly: I don't know
Keep answers short: a phrase or one sentence. Reply with the answer only.`;

export const JUDGE = `Grade a candidate answer against a gold answer. CORRECT if the candidate contains the correct answer, is equivalent to it, or contains all the intermediate steps needed to reach it. Partial answers, contradictions, "I don't know", refusals and vague answers are WRONG.
temporal questions: do not penalise off-by-one errors in a number of days, weeks or months. knowledge-update questions: CORRECT if the updated answer is the one given, even if earlier information is mentioned. preference questions: the gold is a rubric; CORRECT if the candidate uses the user's information as the rubric describes.
Reply with exactly one word: CORRECT or WRONG.`;

export interface Model { name: string; complete(system: string, user: string, maxTokens: number): Promise<string> }

export function modelFrom(spec: string, keyEnv: string): Model {
  const key = process.env[keyEnv];
  if (spec.startsWith("anthropic:")) {
    const model = spec.slice(10);
    if (!model.trim()) throw new Error("expected an Anthropic model name");
    if (!key) throw new Error(`set ${keyEnv} for the reader`);
    return { name: spec, async complete(system, user, maxTokens) {
      const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000), headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }) });
      if (!r.ok) throw new Error(`model API error ${r.status}`);
      const b = await r.json() as Json;
      const text = b.content?.filter((part: Json) => part.type === "text").map((part: Json) => part.text).join("").trim();
      if (!text) throw new Error("model API returned no text");
      return text;
    } };
  }
  if (spec.startsWith("openai:")) {
    const model = chatModelFrom(spec, key);
    return { name: spec, async complete(system, user, maxTokens) {
      const result = await model.complete([{ role: "system", content: system }, { role: "user", content: user }], { maxTokens });
      return result.text.trim();
    } };
  }
  throw new Error(`unknown reader ${spec}: use openai:<model>[@<base-url>] or anthropic:<model>`);
}

// ------------------------------------------------------------ runner
/** A LongMemEval-M export can span gigabytes. Keep just one corpus in memory. */
export async function* readSet(path: string, limit?: number): AsyncGenerator<Haystack> {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("limit must be a positive integer");
  let nq = 0, lineNumber = 0;
  const input = createReadStream(path);
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      lineNumber++;
      if (!line.trim()) continue;
      let h: Haystack;
      try { h = JSON.parse(line); }
      catch { throw new Error(`line ${lineNumber}: invalid benchmark JSON`); }
      if (!Array.isArray(h?.questions)) throw new Error(`line ${lineNumber}: expected a questions array`);
      if (limit !== undefined) h.questions = h.questions.slice(0, limit - nq);
      nq += h.questions.length;
      yield h;
      if (nq === limit) break;
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

const validId = (id: unknown) => typeof id === "string" && id.trim() && !id.includes("\0");

function validateSet(h: Haystack, seen: Set<string>) {
  if (!validId(h?.id) || !Array.isArray(h.memories) || !Array.isArray(h.questions)) {
    throw new Error("expected a haystack id, memories and questions");
  }
  if (h.format !== undefined && h.format !== "smartware-bench-1") throw new Error("unsupported benchmark format");
  const ids = new Set<string>();
  for (const m of h.memories) {
    if (!validId(m?.id) || ids.has(m.id) || typeof m.content !== "string") {
      throw new Error("each memory needs a unique id and text content");
    }
    ids.add(m.id);
  }
  for (const q of h.questions) {
    if (!validId(q?.id) || typeof q.question !== "string" || !q.question.trim() || typeof q.answer !== "string" ||
        !Array.isArray(q.evidence) || !q.evidence.every(id => ids.has(id)) ||
        (q.evidence_threads != null && (!Array.isArray(q.evidence_threads) || !q.evidence_threads.every(validId)))) {
      throw new Error("expected a question id, question, answer, and valid evidence references");
    }
    const key = h.id + "\0" + q.id;
    if (seen.has(key)) throw new Error("duplicate haystack and question id");
    seen.add(key);
  }
}

export interface EvalOptions { systems: string[]; encoder: string; ranker: string; k: number; reader?: Model; judge?: Model; qaBudget: number; concurrency: number }

export async function runEval(sets: Iterable<Haystack> | AsyncIterable<Haystack>, o: EvalOptions): Promise<{ rows: Json[]; summary: Json }> {
  for (const [name, value] of Object.entries({ k: o.k, qaBudget: o.qaBudget, concurrency: o.concurrency })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  }
  if (!o.systems.length || new Set(o.systems).size !== o.systems.length) throw new Error("expected distinct retrieval systems");
  if (o.judge && !o.reader) throw new Error("a judge needs a reader");
  const seen = new Set<string>();
  const enc = loadEncoder(o.encoder);
  const systems: System[] = o.systems.map((s) => s === "smartware" ? smartwareSystem(enc, o.ranker) : s === "bm25" ? bm25System() : s === "dense" ? denseSystem(enc) : (() => { throw new Error(`unknown system ${s}`); })());
  const rows: Json[] = [];
  for await (const h of sets) {
    validateSet(h, seen);
    if (!h.questions.length) continue;
    const unitText = new Map(h.memories.map((d) => [d.id, String(d.content)]));
    const unitThread = new Map(h.memories.map((d) => [d.id, String(d.thread ?? "")]));
    const unitFmt = o.reader ? new Map(h.memories.map((d) => [d.id, fmtUnit(d)])) : null;
    for (const s of systems) {
      await s.build(h);
      for (const q of h.questions) {
        const items = s.retrieve(q, o.k);
        const m = scoreQuery(items, new Set(q.evidence), q.answer, unitText, unitThread, q.evidence_threads);
        const row: Json = { system: s.name, haystack: h.id, qid: q.id, category: q.category ?? "", ...m };
        if (o.reader) {
          row._q = q;
          row._ctx = pack(items, o.qaBudget).kept.map((i) => i.text).join("\n\n");
        }
        rows.push(row);
      }
    }
    enc.trim?.();
    if (unitFmt) for (const q of h.questions) rows.push({ system: "ceiling", haystack: h.id, qid: q.id, category: q.category ?? "", _q: q,
      _ctx: q.evidence.map((e) => unitFmt.get(e) ?? "").join("\n\n") });
  }
  if (!rows.length) throw new Error("no evaluation questions");
  if (o.reader) {
    const judge = o.judge ?? o.reader;
    const reader = o.reader;
    let next = 0, stopped = false;
    async function work() {
      while (!stopped && next < rows.length) {
        const r = rows[next++]!;
        try {
          await grade(r);
        } catch (e) {
          stopped = true;
          throw e;
        }
      }
    }
    async function grade(r: Json) {
      const q = r._q as Question;
      r.answer = await reader!.complete(READER, `Question: ${q.question}\nAsked on: ${q.as_of ?? "unknown"}\n\nMEMORY CONTEXT:\n${r._ctx || "(empty)"}`, 200);
      if (stopped) return;
      const v = await judge.complete(JUDGE, `Question: ${q.question}\nQuestion type: ${q.category ?? ""}\nGold answer: ${q.answer}\nCandidate answer: ${r.answer}`, 5);
      const verdict = v.trim().toUpperCase();
      if (verdict !== "CORRECT" && verdict !== "WRONG") throw new Error("judge returned an invalid verdict");
      r.qa = verdict === "CORRECT" ? 1 : 0;
      delete r._q;
      delete r._ctx;
    }
    await Promise.all(Array.from({ length: Math.min(o.concurrency, rows.length) }, work));
  }
  // summary: per system, every metric with a 95% interval; differences paired against the first system
  const bySys = new Map<string, Json[]>();
  for (const r of rows) { let a = bySys.get(r.system); if (!a) bySys.set(r.system, (a = [])); a.push(r); }
  const summary: Json = { questions: (bySys.get(o.systems[0]!) ?? []).length, systems: {}, reader: o.reader?.name ?? null, judge: (o.judge ?? o.reader)?.name ?? null,
    encoder: enc.name, ranker: chooseRanker(o.ranker, enc.name).name, budgets: BUDGETS, qa_budget: o.qaBudget };
  const ref = bySys.get(o.systems[0]!) ?? [];
  const key = (r: Json) => `${r.haystack}\0${r.qid}`;
  const refBy = new Map(ref.map((r) => [key(r), r]));
  for (const [name, rs] of bySys) {
    const s: Json = {};
    for (const m of metrics) {
      const xs = rs.filter((r) => typeof r[m] === "number");
      if (!xs.length) continue;
      s[m] = bootstrap(xs.map((r) => r[m]));
      if (name !== o.systems[0]) {
        const pairs = xs.filter((r) => refBy.has(key(r)) && typeof refBy.get(key(r))![m] === "number");
        if (pairs.length) s[`${m}_vs_${o.systems[0]}`] = bootstrap(pairs.map((r) => r[m]), pairs.map((r) => refBy.get(key(r))![m]));
      }
    }
    summary.systems[name] = s;
  }
  return { rows, summary };
}

function table(summary: Json): string {
  const pct = (x: Json | undefined) => (x ? `${(100 * x.mean).toFixed(1)} [${(100 * x.lo).toFixed(1)}, ${(100 * x.hi).toFixed(1)}]` : "");
  const head = ["system", ...metrics.filter((m) => Object.values(summary.systems).some((s: any) => s[m]))];
  const lines = [head.join(" | "), head.map(() => "---").join(" | ")];
  for (const [name, s] of Object.entries(summary.systems) as Array<[string, Json]>) lines.push([name, ...head.slice(1).map((m) => pct(s[m]))].join(" | "));
  return lines.join("\n");
}

export async function evalCmd(f: Record<string, any>): Promise<number> {
  const data = typeof f.data === "string" ? f.data : null;
  if (!data) { process.stderr.write("smartware eval --data <set.swbench.jsonl> (see tools/eval/export_bench.py)\n"); return 2; }
  const sets = readSet(data, f.limit ? Number(f.limit) : undefined);
  const keyEnv = typeof f["reader-key-env"] === "string" ? f["reader-key-env"] : "SMARTWARE_EVAL_KEY";
  const reader = typeof f.reader === "string" ? modelFrom(f.reader, keyEnv) : undefined;
  if (f.judge && !reader) throw new Error("a judge needs a reader");
  const judge = typeof f.judge === "string" && f.judge !== "same" ? modelFrom(f.judge, typeof f["judge-key-env"] === "string" ? f["judge-key-env"] : keyEnv) : undefined;
  const t0 = Date.now();
  const { rows, summary } = await runEval(sets, {
    systems: (typeof f.systems === "string" ? f.systems : "smartware,bm25,dense").split(",").map(s => s.trim()), encoder: typeof f.encoder === "string" ? f.encoder : "hashing",
    ranker: typeof f.ranker === "string" ? f.ranker : "auto", k: Number(f.k ?? 50), reader, judge, qaBudget: Number(f["qa-budget"] ?? 2000),
    concurrency: Number(f.concurrency ?? 8),
  });
  summary.seconds = (Date.now() - t0) / 1000;
  summary.data = data;
  process.stdout.write(table(summary) + "\n");
  if (typeof f.out === "string") {
    mkdirSync(f.out, { recursive: true });
    writeFileSync(join(f.out, "summary.json"), JSON.stringify(summary, null, 1));
    writeFileSync(join(f.out, "per_question.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    process.stdout.write(`wrote ${join(f.out, "summary.json")} and per_question.jsonl\n`);
  }
  return 0;
}
