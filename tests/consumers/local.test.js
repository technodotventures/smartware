// What a local desktop app needs when it runs Smartware inside its own process: one private data folder, no server,
// no account, no network, several apps and agents reading through grants the owner controls.
//
// Each need is a behaviour, not an API name, because such apps run the older in-process design today.
//   meets     2.0 does this now. It is a required check: a change that loses it fails.
//   gap       2.0 does not do this yet, with the reason. The check still runs. While it fails it is reported, not
//             hidden; when it starts to pass, the run says so and a person moves it to `meets`.
// docs/MIGRATING-FROM-0.8.md explains each gap and the order to close them in.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chooseRanker, HashingEncoder, Principal, Service, SqliteStore } from "../../packages/core/dist/index.js";
import { exportBundle, importBundle, readBundleFiles, writeBundleFiles } from "../../packages/server/dist/bundle.js";

const TENANT = "home";
const OWNER = new Principal("owner", ["space:personal", "space:work", "admin"], TENANT);
const agent = (name, ...spaces) => new Principal(name, spaces.map((space) => `space:${space}`), TENANT);
/** A saved note in one of the owner's spaces: whoever holds the space may read it, only the owner may change it. */
const note = (content, space = "personal", over = {}) => ({ kind: "event", content, scope: space,
  readers: [`group:space:${space}`], writers: ["principal:owner"], ...over });

class Home {
  constructor() { this.dir = mkdtempSync(join(tmpdir(), "smartware-home-")); this.file = join(this.dir, "memory.db"); this.open(); }
  open(file = this.file) {
    const encoder = new HashingEncoder();
    const { name, params } = chooseRanker("auto", encoder.name);
    this.svc = new Service(encoder, { params, rankerName: name, store: new SqliteStore(file) });
  }
  async reopen() { await this.svc.close(); this.open(); }
  async save(memory, who = OWNER, options = {}) { return (await this.svc.remember({ memories: [memory], ...options }, who)).ids[0]; }
  async ask(query, who = OWNER, options = {}) {
    const pack = await this.svc.recall({ query, ...options }, who);
    return { pack, ids: pack.items.flatMap((item) => item.memory_ids) };
  }
  async close() { await this.svc.close(); rmSync(this.dir, { recursive: true, force: true }); }
}
const refuses = (promise, code) => assert.rejects(promise, (error) => error.code === code);

const meets = {
  "runs in the app's own process with no network, model or account": async (home) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => { throw new Error("the engine used the network"); };
    try {
      const id = await home.save(note("The spare key is under the blue pot"));
      assert.ok((await home.ask("where is the spare key")).ids.includes(id));
    } finally { globalThis.fetch = realFetch; }
  },
  "keeps everything in one private file that survives a restart": async (home) => {
    const id = await home.save(note("Rent is due on the third"));
    assert.equal(statSync(home.file).mode & 0o077, 0, "other accounts on the computer can read the file");
    await home.reopen();
    assert.ok((await home.ask("when is rent due")).ids.includes(id));
  },
  "a saved note can be found as soon as the save returns": async (home) => {
    for (let i = 0; i < 40; i++) await home.save(note(`Shopping list ${i}: bread, milk and item ${i}`));
    const id = await home.save(note("Ruben is picking up the hire car at noon"));
    assert.equal((await home.ask("who is picking up the hire car")).ids[0], id);
  },
  "saving the same source item twice keeps one copy": async (home) => {
    const again = () => home.save(note("Standup moved to ten"), OWNER, { idempotency_key: "calendar:event-9" });
    const id = await again();
    assert.equal(await again(), id);
    await home.reopen();
    assert.equal(await again(), id, "also after a restart");
    assert.equal((await home.svc.list({}, OWNER)).memories.length, 1);
  },
  "an imported item keeps the time it happened": async (home) => {
    const id = await home.save(note("Signed the lease", "personal", { event_time: "2024-02-01T09:00:00Z" }));
    const stored = (await home.svc.get([id], OWNER)).memories[0];
    assert.match(stored.event_time, /^2024-02-01T09:00/);
    assert.ok((await home.ask("what did I sign in February 2024")).ids.includes(id));
  },
  "an agent sees only the spaces it was granted, and 'everything' means only those": async (home) => {
    const personal = await home.save(note("Heron party is a surprise for Ada", "personal"));
    const work = await home.save(note("Heron launch slipped to June", "work"));
    const bot = agent("bot", "work");
    assert.deepEqual((await home.ask("Heron", bot)).ids, [work]);
    assert.deepEqual((await home.svc.list({}, bot)).memories.map((memory) => memory.id), [work]);
    assert.equal((await home.svc.get([personal], bot)).memories.length, 0);
    assert.deepEqual((await home.ask("Heron")).ids.sort(), [personal, work].sort());
  },
  "taking a grant away works on the next question": async (home) => {
    await home.save(note("Heron launch slipped to June", "work"));
    assert.equal((await home.ask("Heron", agent("bot", "work"))).ids.length, 1);
    assert.equal((await home.ask("Heron", agent("bot"))).ids.length, 0);
  },
  "an agent can read a note without being able to change or forget it": async (home) => {
    const id = await home.save(note("Heron launch slipped to June", "work"));
    const bot = agent("bot", "work");
    await refuses(home.svc.forget({ ids: [id] }, bot), "forbidden");
    await refuses(home.save({ ...note("Heron is cancelled", "work"), id }, bot, { mode: "upsert", if_version: 1 }), "forbidden");
  },
  // Only the `secret` label hides a record. `health`, `pii` and `legal` travel with it as tags, so an app with one
  // "sensitive" switch has to map it to `secret`.
  "a note marked sensitive stays out of ordinary answers": async (home) => {
    const id = await home.save(note("Biopsy result was benign", "personal", { labels: ["secret", "health"] }));
    assert.ok(!(await home.ask("biopsy result")).ids.includes(id));
    const trusted = new Principal("owner", ["space:personal", "label:secret"], TENANT);
    assert.ok((await home.ask("biopsy result", trusted, { include: { labels: ["secret"] } })).ids.includes(id));
  },
  "a correction replaces the old fact and keeps its history": async (home) => {
    const claim = (object) => ({ subject: "Ada", predicate: "lives in", object });
    const old = await home.save(note("Ada lives in Leeds", "personal", { kind: "fact", claim: claim("Leeds"), valid_from: "2024-01-01T00:00:00Z" }));
    const now = await home.save(note("Ada lives in Porto", "personal", { kind: "fact", claim: claim("Porto"), valid_from: "2026-01-01T00:00:00Z", supersedes: [old] }), OWNER, { mode: "supersede" });
    const today = (await home.ask("where does Ada live")).ids;
    assert.ok(today.includes(now) && !today.includes(old));
    const then = (await home.ask("where does Ada live", OWNER, { as_of: "2025-01-01T00:00:00Z" })).ids;
    assert.ok(then.includes(old) && !then.includes(now));
    const history = await home.svc.history("Ada", "lives in", OWNER);
    assert.equal(history.versions?.length ?? history.memories?.length, 2);
  },
  "'what did we know then' leaves out what was learned later": async (home) => {
    await home.save(note("The contractor quoted four thousand"));
    assert.deepEqual((await home.ask("contractor quote", OWNER, { known_at: "2020-01-01T00:00:00Z" })).ids, []);
  },
  "every answer leads back to its evidence": async (home) => {
    const evidence = await home.save(note("Call notes: Ada wants the Porto office", "work", { sources: [{ uri: "notes://call/14" }] }));
    const fact = await home.save(note("Ada wants the Porto office", "work", { kind: "fact", origin: "extracted", derived_from: [evidence] }));
    assert.deepEqual((await home.svc.get([fact], OWNER)).memories[0].derived_from, [evidence]);
    const item = (await home.ask("Porto office", OWNER, { kinds: ["event"] })).pack.items[0];
    assert.deepEqual(item.citations, ["notes://call/14"]);
  },
  "forgetting a note also forgets what was only learned from it, and says so first": async (home) => {
    const evidence = await home.save(note("Ada said the wedding is in May"));
    const fact = await home.save(note("The wedding is in May", "personal", { kind: "fact", origin: "extracted", derived_from: [evidence] }));
    const preview = await home.svc.forget({ ids: [evidence], dry_run: true }, OWNER);
    assert.deepEqual([...preview.affected].sort(), [evidence, fact].sort());
    assert.equal((await home.ask("when is the wedding")).ids.length, 2, "a preview changes nothing");
    await home.svc.forget({ ids: [evidence] }, OWNER);
    assert.deepEqual((await home.ask("when is the wedding")).ids, []);
    await home.reopen();
    assert.deepEqual((await home.ask("when is the wedding")).ids, []);
  },
  "a forgotten item does not come back when a source syncs again": async (home) => {
    const id = await home.save(note("Newsletter: ten tips"), OWNER, { idempotency_key: "mail:77" });
    await home.svc.forget({ ids: [id] }, OWNER);
    await home.save(note("Newsletter: ten tips"), OWNER, { idempotency_key: "mail:77" });
    assert.deepEqual((await home.ask("newsletter tips")).ids, []);
  },
  "disagreeing facts can be linked and shown side by side": async (home) => {
    const a = await home.save(note("The deposit is 500", "personal", { kind: "fact" }));
    const b = await home.save(note("The deposit is 700", "personal", { kind: "fact" }));
    await home.svc.link({ type: "contradicts", from: b, to: a }, OWNER);
    assert.deepEqual((await home.svc.edges(a, OWNER)).map((edge) => [edge.type, edge.from, edge.to]), [["contradicts", b, a]]);
  },
  "the owner approves what a program proposes": async (home) => {
    const id = await home.save(note("Always book aisle seats", "personal", { kind: "procedure" }), OWNER, { mode: "propose" });
    assert.deepEqual((await home.ask("book seats")).ids, []);
    await home.svc.approve(id, OWNER);
    assert.deepEqual((await home.ask("book seats")).ids, [id]);
  },
  "an activity feed lists each change in order without gaps": async (home) => {
    const id = await home.save(note("First"));
    await home.save(note("Second"));
    await home.svc.forget({ ids: [id] }, OWNER);
    const { changes } = await home.svc.changes(0, OWNER);
    assert.deepEqual(changes.map((change) => change.cursor), changes.map((_, i) => changes[0].cursor + i));
    assert.ok(changes.length >= 3);
  },
  "a full copy restores on another computer with the same records": async (home) => {
    await home.save(note("The boiler was serviced in October"));
    await home.save(note("Heron launch slipped to June", "work"));
    const copy = join(home.dir, "copy.smartware");
    writeBundleFiles(copy, await exportBundle(home.svc, TENANT));
    const before = (await home.svc.export(OWNER))["memories.jsonl"];
    await home.svc.close();
    home.open(join(home.dir, "second.db"));
    await importBundle(home.svc, TENANT, readBundleFiles(copy));
    assert.equal((await home.svc.export(OWNER))["memories.jsonl"], before);
  },
  "purged text is gone from the files on disk, while the app runs and after it closes": async (home) => {
    const id = await home.save(note("The safe word is zanzibarquux"));
    await home.svc.forget({ ids: [id], mode: "purge" }, OWNER);
    const clean = () => { for (const file of readdirSync(home.dir)) assert.ok(!readFileSync(join(home.dir, file)).includes("zanzibarquux"), file); };
    clean();
    await home.reopen();
    clean();
  },
  "a retry or sync cannot bring back what the owner purged, but the owner can": async (home) => {
    const memory = note("Ada's old address is 4 Elm Row");
    await home.svc.forget({ ids: [await home.save(memory)], mode: "purge" }, OWNER);
    await refuses(home.save(memory), "forbidden");
    await home.reopen();
    await refuses(home.save(memory), "forbidden");
    const id = await home.save(memory, OWNER, { allow_reingest: true });
    assert.ok((await home.ask("Ada's old address")).ids.includes(id));
  },
};

const gaps = {
  "a question nothing answers returns nothing, without the app setting a threshold": {
    why: "recall fills the budget with the nearest records unless the caller sends min_coverage; see just-saved.test.js",
    run: async (home) => {
      await home.save(note("Rent is due on the third"));
      assert.deepEqual((await home.ask("how tall is the Eiffel Tower")).ids, []);
    },
  },
  "facts are extracted from notes without a language model": {
    why: "extraction needs a model; without one, reflect writes summaries only",
    run: async (home) => {
      await home.save(note("Ada's birthday is 4 June"));
      await home.svc.reflect({ kinds: ["fact"] }, OWNER);
      assert.ok((await home.svc.list({ kinds: ["fact"] }, OWNER)).memories.length);
    },
  },
  "a saved item can be looked up by where it came from": {
    why: "records carry their source, but no read filters by it; the app can derive the record id from the source instead",
    run: async (home) => {
      const id = await home.save(note("Invoice 9", "work", { sources: [{ uri: "mail://message/9" }] }));
      assert.deepEqual((await home.svc.list({ source: "mail://message/9" }, OWNER)).memories.map((memory) => memory.id), [id]);
    },
  },
  "the owner can undo a forget": {
    why: "there is no revive; the app must save the content again with allow_reingest, which starts a new version history",
    run: async (home) => {
      const id = await home.save(note("Ada's locker is 12"));
      await home.svc.forget({ ids: [id] }, OWNER);
      await home.svc.revive({ id }, OWNER);
      assert.ok((await home.ask("Ada's locker")).ids.includes(id));
    },
  },
  "all open disagreements can be listed in one call": {
    why: "contradicts links are read one record at a time",
    run: async (home) => {
      const a = await home.save(note("The deposit is 500", "personal", { kind: "fact" }));
      const b = await home.save(note("The deposit is 700", "personal", { kind: "fact" }));
      await home.svc.link({ type: "contradicts", from: b, to: a }, OWNER);
      assert.equal((await home.svc.conflicts({}, OWNER)).conflicts.length, 1);
    },
  },
  "notes in any writing system can be found": {
    why: "words are only read from a-z and 0-9, so Cyrillic, Arabic, Hindi, Chinese and Japanese notes match nothing",
    run: async (home) => {
      const pairs = [["Встреча с Анной в четверг", "Когда встреча с Анной"], ["موعد الطبيب يوم الثلاثاء", "متى موعد الطبيب"],
        ["歯医者の予約は火曜日です", "歯医者の予約はいつ"], ["牙医预约在星期二下午", "牙医预约是什么时候"], ["डॉक्टर की नियुक्ति मंगलवार को है", "डॉक्टर की नियुक्ति कब है"]];
      const ids = [];
      for (const [content] of pairs) ids.push(await home.save(note(content)));
      // Enough other notes that a match has to be a real one, not whatever was left to return.
      for (let i = 0; i < 40; i++) await home.save(note(`Shopping list ${i}: bread, milk and item ${i}`));
      for (const [i, [, question]] of pairs.entries()) assert.equal((await home.ask(question)).ids[0], ids[i], question);
    },
  },
  "a store written by the 0.8 design can be imported": {
    why: "there is no importer for 0.8 data",
    run: async () => {
      const importers = await import("../../packages/server/dist/importers.js");
      assert.ok(Object.keys(importers).some((name) => /smartware_?0?8|legacy/i.test(name)));
    },
  },
};

for (const [need, run] of Object.entries(meets)) {
  test(`local app: ${need}`, async () => {
    const home = new Home();
    try { await run(home); } finally { await home.close(); }
  });
}

test("local app: known gaps are reported as they really are", async (context) => {
  const closed = [];
  for (const [need, { why, run }] of Object.entries(gaps)) {
    const home = new Home();
    try {
      await run(home);
      closed.push(need);
    } catch {
      context.diagnostic(`gap: ${need} (${why})`);
    } finally { await home.close(); }
  }
  for (const need of closed) context.diagnostic(`now works, move to meets: ${need}`);
  context.diagnostic(`local app needs met: ${Object.keys(meets).length + closed.length} of ${Object.keys(meets).length + Object.keys(gaps).length}`);
});
