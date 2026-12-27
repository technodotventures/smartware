// A purge has to remove the text from the store's files, not only from answers. These search the raw bytes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HashingEncoder, parsePgUrl, PgConnection, PgStore, Principal, Service, SqliteStore } from "@technodotventures/smartware-core";
import { testDirectory } from "../../../tools/test-directory.mjs";

const BIN = join(import.meta.dirname, "../bin/smartware.js");
const A = new Principal("alice", ["team"], "acme");
const open = (dir) => new Service(new HashingEncoder(), { secretScan: false, store: new SqliteStore(join(dir, "m.db")) });
const word = (tag) => `${tag}${randomBytes(8).toString("hex")}`;
const found = (dir, words) => readdirSync(dir).flatMap((file) => {
  const bytes = readFileSync(join(dir, file));
  return words.filter((w) => bytes.includes(w)).map((w) => `${file}: ${w}`);
});
/** Records from a few bytes to several pages long, so that some spill into overflow pages. */
const text = (w, i) => `${w} ${randomBytes([20, 150, 600, 3000, 9000][i % 5]).toString("hex")} ${w}`;

test("a purge clears the text, older versions, derived records and feedback from every file of the store", async (context) => {
  const dir = testDirectory(context, "erase-");
  let s = open(dir);
  const gone = [], kept = [];
  for (let i = 0; i < 200; i++) {
    const w = word("KEEP"); kept.push(w);
    await s.remember({ memories: [{ id: `k${i}`, content: text(w, i) }] }, A);
  }
  for (let i = 0; i < 60; i++) {
    const [first, second, claim, derived, draft, note] = ["first", "second", "claim", "derived", "draft", "note"].map(word);
    gone.push(first, second, claim, derived, draft, note);
    const base = { id: `g${i}`, kind: "fact" };
    await s.remember({ memories: [{ ...base, content: text(first, i) }] }, A);
    await s.remember({ mode: "upsert", if_version: 1, memories: [{ ...base, content: text(second, i + 1), claim: { subject: "s" + i, predicate: "p", object: claim } }] }, A);
    await s.remember({ memories: [{ id: `d${i}`, kind: "summary", content: text(derived, i + 2), derived_from: [`g${i}`] }] }, A);
    await s.feedback({ target: `g${i}`, signal: "helpful", draft, note }, A);
  }
  assert.ok(found(dir, gone).length >= gone.length, "the test must be able to see text that is there");
  const result = await s.forget({ ids: Array.from({ length: 60 }, (_, i) => `g${i}`), mode: "purge" }, A);
  assert.equal(result.affected.length, 120);
  assert.deepEqual(result.degraded, []);
  assert.deepEqual(found(dir, gone), [], "while the store is open");
  await s.close();
  assert.deepEqual(found(dir, gone), [], "after it closes");
  s = open(dir);
  await s.remember({ memories: [{ id: "later", content: "one more write" }] }, A);
  assert.deepEqual(found(dir, gone), [], "after it opens again");
  assert.equal((await s.get(["k7"], A)).memories.length, 1);
  await s.close();
  assert.equal(new Set(found(dir, kept)).size, kept.length, "nothing else was lost");
});

test("the marker a purge leaves holds no text and no plain hash of it", async (context) => {
  const dir = testDirectory(context, "erase-");
  const s = open(dir);
  await s.remember({ memories: [{ id: "x", content: "4417", thread: "th", actor: "ann" }] }, A);
  await s.forget({ ids: ["x"], mode: "purge" }, A);
  await s.close();
  const db = new DatabaseSync(join(dir, "m.db"));
  context.after(() => db.close());
  const rows = ["blocked", "tombstones", "dedup", "claims", "memories", "vectors", "changes", "audit"].map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all()]);
  assert.deepEqual(rows.filter(([t]) => ["dedup", "claims", "memories", "vectors"].includes(t)).map(([, r]) => r.length), [0, 0, 0, 0]);
  const { createHash } = await import("node:crypto");
  const stored = JSON.stringify(rows);
  for (const guess of ["4417", "acme|th|ann|4417", JSON.stringify(["th", "ann", "4417"]), '["th", "ann", "4417"]']) {
    assert.ok(!stored.includes(createHash("sha256").update(guess).digest("hex").slice(0, 32)), guess);
  }
  assert.ok(!stored.includes("4417"));
});

test("a store written before deletes were cleared is rewritten once, on its first purge", async (context) => {
  const dir = testDirectory(context, "erase-");
  const w = word("OLD"), hash = "0123456789abcdef0123456789abcdef";
  let s = open(dir);
  await s.remember({ memories: [{ id: "x", content: "here" }, { id: "y", content: "also here" }] }, A);
  await s.close();
  const db = new DatabaseSync(join(dir, "m.db"));
  db.exec("PRAGMA secure_delete=OFF; DELETE FROM smartware_meta WHERE key='erases'");
  db.prepare("INSERT INTO jobs VALUES ('j', 'acme', ?)").run(w);
  db.exec("DELETE FROM jobs");
  db.prepare("INSERT INTO blocked VALUES ('acme', ?, 0, 'y')").run(hash);
  db.close();
  assert.equal(found(dir, [w]).length, 1, "an old store keeps deleted text");
  s = open(dir);
  await s.forget({ ids: ["x"], mode: "purge" }, A);
  assert.deepEqual(found(dir, [w, hash]), []);
  await s.close();
});

test("if something else is reading the store, the purge says so and finishes the job later", async (context) => {
  const dir = testDirectory(context, "erase-");
  const w = word("BUSY"), s = open(dir);
  await s.remember({ memories: [{ id: "x", content: w }] }, A);
  const reader = new DatabaseSync(join(dir, "m.db"));
  reader.exec("BEGIN");
  reader.prepare("SELECT COUNT(*) FROM memories").get();
  const result = await s.forget({ ids: ["x"], mode: "purge" }, A);
  assert.deepEqual(result.degraded, ["erasure"]);
  assert.equal((await s.get(["x"], A)).memories.length, 0);
  reader.exec("COMMIT");
  reader.close();
  await s.remember({ memories: [{ id: "next", content: "the next write" }] }, A);
  assert.deepEqual(found(dir, [w]), []);
  await s.close();
});

test("a crash between the delete and the clean-up is finished on the next open", async (context) => {
  const dir = testDirectory(context, "erase-"), crashed = testDirectory(context, "erase-");
  const w = word("CRASH"), s = open(dir);
  await s.remember({ memories: [{ id: "x", content: w }] }, A);
  s.store.erase = async () => { for (const f of readdirSync(dir)) copyFileSync(join(dir, f), join(crashed, f)); return true; };
  await s.forget({ ids: ["x"], mode: "purge" }, A);
  await s.close();
  assert.ok(found(crashed, [w]).length, "the crash must leave text behind for this to prove anything");
  const again = open(crashed);
  assert.deepEqual(found(crashed, [w]), []);
  await again.close();
});

test("smartware scrub rewrites a store", (context) => {
  const dir = testDirectory(context, "erase-");
  const db = new SqliteStore(join(dir, "m.db"));
  db.close();
  assert.match(execFileSync(process.execPath, [BIN, "scrub", "--store", join(dir, "m.db")], { encoding: "utf8" }), /^rewrote /);
  assert.throws(() => execFileSync(process.execPath, [BIN, "scrub", "--store", join(dir, "missing.db")], { stdio: "pipe" }), /does not exist/);
});

const note = (who, content, id) => ({ memories: [{ ...(id ? { id } : {}), content, actor: "app",
  readers: [`principal:${who.id}`], writers: [`principal:${who.id}`] }] });
const BOB = new Principal("bob", [], "acme");
const forbidden = { code: "forbidden" };

/** Alice and Bob use the same id in turn. After every step the store is closed and opened again. */
async function reusedId(openAgain) {
  const step = async (run) => { const s = openAgain(); try { return await run(s); } finally { await s.close(); } };
  await step((s) => s.remember(note(A, "alice text", "x"), A));
  await step((s) => s.forget({ ids: ["x"], mode: "redact" }, A));
  await step((s) => s.forget({ ids: ["x"], mode: "purge", reason: "private" }, A));
  await step((s) => s.remember(note(BOB, "bob text", "x"), BOB));
  assert.deepEqual(await step(async (s) => (await s.changes(0, BOB)).changes.map((c) => c.by)), ["bob"]);
  await step((s) => s.forget({ ids: ["x"], mode: "purge" }, BOB));
  await assert.rejects(step((s) => s.remember(note(A, "alice text"), A)), forbidden);
  await assert.rejects(step((s) => s.remember(note(BOB, "bob text"), BOB)), forbidden);
  await step((s) => s.remember(note(BOB, "alice text"), BOB));
  await step((s) => s.remember({ ...note(BOB, "bob text"), allow_reingest: true }, BOB));
  await assert.rejects(step((s) => s.remember(note(A, "alice text"), A)), forbidden);
}

test("a purged id used by someone else keeps each owner's block apart, across restarts", async (context) => {
  const dir = testDirectory(context, "erase-");
  await reusedId(() => open(dir));
});

test("markers in the first format still block, and change to the new one when they are used", async (context) => {
  const dir = testDirectory(context, "erase-");
  let s = open(dir);
  await s.remember(note(A, "alice text", "x"), A);
  await s.forget({ ids: ["x"], mode: "purge" }, A);
  await s.close();
  const edit = (change) => {
    const db = new DatabaseSync(join(dir, "m.db"));
    const body = JSON.parse(db.prepare("SELECT body FROM tombstones").get().body);
    if (change) db.prepare("UPDATE tombstones SET body = ?").run(JSON.stringify(change(body)));
    db.close();
    return body;
  };
  edit(({ _marks: [m], ...x }) => ({ ...x, _creator: m.creator, _readers: m.readers, _labels: m.labels, _marks: [m.mark], _until: undefined }));
  s = open(dir);
  await assert.rejects(s.remember(note(A, "alice text"), A), forbidden);
  await s.remember(note(BOB, "alice text"), BOB);
  await s.remember(note(BOB, "bob text", "x"), BOB);
  assert.deepEqual((await s.changes(0, BOB)).changes.filter((c) => c.op === "forget:purge"), []);
  await s.forget({ ids: ["x"], mode: "purge" }, BOB);
  await s.close();
  assert.deepEqual(edit()._marks.map((m) => m.creator), ["alice", "bob"]);
  s = open(dir);
  await assert.rejects(s.remember(note(A, "alice text"), A), forbidden);
  await s.close();
});

test("an imported bundle cannot set or replace a marker", async (context) => {
  const s = open(testDirectory(context, "erase-")), root = new Principal("root", ["*"], "acme");
  await s.remember(note(A, "alice text", "x"), A);
  await s.forget({ ids: ["x"], mode: "purge" }, A);
  const bundle = await s.export(root);
  bundle.manifest.tombstones[0]._marks = [];
  await s.import(bundle, root);
  await assert.rejects(s.remember(note(A, "alice text"), A), forbidden);
  await s.close();
});

const PG = process.env.SMARTWARE_TEST_PG;
test("a purged id used by someone else keeps each owner's block apart on Postgres", { skip: PG ? false : "set SMARTWARE_TEST_PG to run the Postgres tests" }, async () => {
  const url = new URL(PG);
  url.searchParams.set("schema", "t_" + randomBytes(5).toString("hex"));
  await reusedId(() => new Service(new HashingEncoder(), { secretScan: false, store: new PgStore(url.toString(), { poolSize: 2 }) }));
});

test("on Postgres a purge says the files are not clear yet, and scrub clears the tables", { skip: PG ? false : "set SMARTWARE_TEST_PG to run the Postgres tests" }, async (context) => {
  const schema = "t_" + randomBytes(5).toString("hex");
  const url = new URL(PG);
  url.searchParams.set("schema", schema);
  const s = new Service(new HashingEncoder(), { secretScan: false, store: new PgStore(url.toString(), { poolSize: 2 }) });
  context.after(() => s.close());
  const gone = [];
  for (let i = 0; i < 200; i++) {
    const w = word(i % 2 ? "KEEP" : "GONE");
    if (i % 2 === 0) gone.push(w);
    await s.remember({ memories: [{ id: `r${i}`, content: text(w, Math.floor(i / 2)) }] }, A);
    await s.feedback({ target: `r${i}`, signal: "helpful", note: w }, A);
  }
  // Reads the table files through the server (a superuser may), including the ones that hold long values.
  const onDisk = async () => {
    const c = await PgConnection.connect(parsePgUrl(PG));
    try {
      await c.query("CHECKPOINT");
      const { rows } = await c.query(`SELECT encode(pg_read_binary_file(pg_relation_filepath(c.oid)), 'escape') AS bytes FROM pg_class c
        WHERE c.relkind IN ('r', 'i', 't') AND pg_relation_size(c.oid) > 0 AND (c.relnamespace = $1::regnamespace OR c.oid IN
          (SELECT reltoastrelid FROM pg_class WHERE relnamespace = $1::regnamespace))`, [schema]);
      return gone.filter((w) => rows.some((r) => r.bytes.includes(w))).length;
    } finally { await c.close(); }
  };
  assert.equal(await onDisk(), gone.length, "the test must be able to see text that is there");
  const result = await s.forget({ ids: gone.map((_, i) => `r${i * 2}`), mode: "purge" }, A);
  assert.deepEqual(result.degraded, ["erasure"]);
  assert.ok(await onDisk() > 0, "if Postgres starts to clear deleted rows itself, the purge can stop reporting this");
  assert.equal(await s.store.scrub(), true);
  assert.equal(await onDisk(), 0);

  // A transaction that began before the purge holds the deleted rows, even through a rewrite. Scrub has to say so.
  const old = await PgConnection.connect(parsePgUrl(PG));
  context.after(() => old.close());
  const late = word("LATE");
  gone.push(late);
  await s.remember({ memories: [{ id: "late", content: late }] }, A);
  await old.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  await old.query("SELECT COUNT(*) FROM pg_class");
  await s.forget({ ids: ["late"], mode: "purge" }, A);
  assert.equal(await s.store.scrub(), false);
  assert.equal(await onDisk(), 1);
  await old.query("COMMIT");
  assert.equal(await s.store.scrub(), true);
  assert.equal(await onDisk(), 0);
  assert.equal((await s.get(["r1"], A)).memories.length, 1);
});
