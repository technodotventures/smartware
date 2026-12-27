#!/usr/bin/env node
// "Just saved": can a person find a note the moment it is saved, asking the way people ask, and does an unrelated
// question come back empty? Every question runs straight after its own save, on top of 150 other notes, with the
// item and token limits a chat product uses.
//
//   node tests/consumers/just-saved.mjs [set.json ...] [--min-coverage 0.3] [--misses]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseRanker, loadEncoder, Principal, Service, SqliteStore } from "../../packages/core/dist/index.js";

export const SETS = ["dev", "holdout"].map((name) => join(import.meta.dirname, "just-saved", `${name}.json`));
const me = new Principal("me", ["space"], "home");
const budget = { tokens: 600, items: 8 };

export async function measure(set, { minCoverage, encoder = "hashing" } = {}) {
  const enc = loadEncoder(encoder);
  const svc = new Service(enc, { params: chooseRanker("auto", enc.name).params, store: new SqliteStore(":memory:") });
  const save = async (content) => (await svc.remember({ memories: [{ kind: "fact", content, readers: ["group:space"] }], wait: "indexed" }, me)).ids[0];
  const ask = async (query) => {
    const pack = await svc.recall({ query, budget, ...(minCoverage === undefined ? {} : { min_coverage: minCoverage }) }, me);
    return { ids: pack.items.flatMap((item) => item.memory_ids), coverage: pack.coverage };
  };
  try {
    for (const content of set.background) await save(content);
    const saved = [];
    for (const { id, note, ask: question } of set.saved) {
      const memory = await save(note);
      const { ids, coverage } = await ask(question);
      saved.push({ id, question, note, coverage, rank: ids.indexOf(memory) + 1, empty: ids.length === 0 });
    }
    const unrelated = [];
    for (const question of set.unrelated) {
      const { ids, coverage } = await ask(question);
      unrelated.push({ question, coverage, returned: ids.length });
    }
    return { saved, unrelated, found: saved.filter((x) => x.rank).length, first: saved.filter((x) => x.rank === 1).length,
      quiet: unrelated.filter((x) => !x.returned).length };
  } finally { await svc.close(); }
}

export const readSet = (path) => JSON.parse(readFileSync(path, "utf8"));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
  const threshold = option("--min-coverage"), encoder = option("--encoder");
  const verbose = args.includes("--misses");
  const paths = args.filter((arg) => !arg.startsWith("--"));
  for (const path of paths.length ? paths : SETS) {
    const minCoverage = threshold === undefined ? undefined : Number(threshold);
    const r = await measure(readSet(path), { minCoverage, encoder });
    console.log(`${path.split("/").pop()} min_coverage=${minCoverage ?? "unset"}: found ${r.found}/${r.saved.length}, ` +
      `first ${r.first}/${r.saved.length}, unrelated left empty ${r.quiet}/${r.unrelated.length}`);
    if (!verbose) continue;
    for (const x of r.saved) if (x.rank !== 1) console.log(`  ${x.rank ? `rank ${x.rank}` : "missed"} (${x.coverage}) ${x.question} | ${x.note}`);
    for (const x of r.unrelated) if (x.returned) console.log(`  answered (${x.coverage}) ${x.question}`);
  }
}
