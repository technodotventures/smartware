import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { testDirectory } from "../../../tools/test-directory.mjs";
import { DAY, HashingEncoder, Principal, Service, SqliteStore, nowMicros } from "../dist/index.js";
import { listReview, restoreReview, reviewMemories } from "../dist/review.js";

const writer = new Principal("alice", [], "tenant");
const admin = new Principal("root", ["*"], "tenant");
const note = (id, content, extra = {}) => ({ id, content, kind: "fact", scope: "project", ...extra });
const read = async (s, id) => (await s.get([id], writer)).memories[0];
const text = "Launch Aurora on Tuesday";
const related = "Aurora launch checklist needs approval";
const repeated = "Launch Aurora on Tuesday\r\nBook hall\r\nLaunch Aurora on Tuesday\r\nBook hall\r\n";

test("review previews and atomically merges notes, removes repeated lines and links related notes", async () => {
  const s = new Service(new HashingEncoder());
  await s.remember({ memories: [note("first", text), note("second", text), note("check", related),
    note("steps", repeated), note("other", "Do the shopping")] }, writer);
  const before = await s.export(admin);
  const preview = await reviewMemories(s, writer, { dryRun: true });
  assert.equal((await s.export(admin))["memories.jsonl"], before["memories.jsonl"]);
  assert.deepEqual(await listReview(s, writer), { history: [], links: [] });
  const result = await reviewMemories(s, writer);
  assert.deepEqual(result, { ...preview, dry_run: false });
  assert.deepEqual(result.merged, [{ id: "second", into: "first" }]);
  assert.deepEqual(result.trimmed, [{ id: "steps", lines: 2 }]);
  assert.ok(result.linked.some((link) => link.from === "first" && link.to === "check"));
  assert.ok(result.linked.every((link) => ![link.from, link.to].includes("other")));
  assert.equal((await read(s, "first")).content, text);
  assert.equal((await read(s, "second")).status, "retracted");
  assert.equal((await read(s, "steps")).content, "Launch Aurora on Tuesday\r\nBook hall\r\n");
  assert.ok((await s.edges("first", writer)).some((edge) => edge.type === "relates" && edge.to === "check"));
  const again = await reviewMemories(s, writer);
  assert.deepEqual([again.trimmed, again.merged, again.linked], [[], [], []]);
  const undo = await listReview(s, writer);
  assert.equal(undo.history.length, 2);
  assert.ok(!JSON.stringify(await s.export(admin)).includes("_review"));
  assert.ok(!JSON.stringify(await s.get(["steps", "second"], writer)).includes("_review"));
  const audit = await s.auditLog(new Principal("audit", ["auditor"], writer.tenant));
  assert.ok(audit.entries.some((x) => x.op === "review:merge"));
  await restoreReview(s, writer, { id: "steps" });
  assert.equal((await read(s, "steps")).content, repeated);
  await restoreReview(s, writer, { id: "second" });
  assert.equal((await read(s, "second")).content, text);
  assert.equal((await read(s, "second")).version, 3);
  await assert.rejects(restoreReview(s, writer, { id: "second" }), { code: "not_found" });
  await reviewMemories(s, writer);
  assert.equal((await read(s, "second")).status, "active");
  assert.equal((await read(s, "steps")).content, repeated);
});

test("review separates tenants, projects, authors and ACLs and leaves evidence and rules intact", async () => {
  const s = new Service(new HashingEncoder());
  const other = new Principal("bob", [], writer.tenant), outside = writer.withTenant("other");
  await s.remember({ memories: [note("keep", text), note("child", text, { scope: "project/sub" }),
    note("meta", text, { meta: { project_id: "other" } }), note("secret", text, { labels: ["secret"] }),
    note("excluded", text, { readers: ["principal:bob"] }), note("private", text, { readers: ["principal:alice"] }),
    note("scope", text, { scope: "project-copy" }), note("scope2", text, { scope: "project-copy" }),
    note("event", repeated, { kind: "event" }), note("doc", repeated, { kind: "document" }),
    note("raw", repeated, { origin: "observed" }), note("procedure", repeated, { kind: "procedure" }),
    note("expired", repeated, { expires_at: "2001-01-01" }),
    note("code", "Example\n```\nrun\nrun\n```")] }, writer);
  await s.remember({ memories: [note("other", text)] }, other);
  await s.remember({ memories: [note("keep", text), note("copy", text)] }, outside);
  const preview = await reviewMemories(s, admin, { scope: "project/" });
  assert.deepEqual(preview.merged, []);
  assert.deepEqual(preview.trimmed, []);
  assert.equal((await read(s, "scope2")).status, "active");
  await assert.rejects(reviewMemories(s, new Principal(writer.id, [], writer.tenant, [])), { code: "forbidden" });
  const scoped = new Principal(writer.id, [], writer.tenant, ["project"]);
  assert.deepEqual((await reviewMemories(s, scoped)).merged, []);
  assert.equal((await s.get(["copy"], outside)).memories[0].status, "active");
  await reviewMemories(s, outside);
  assert.equal((await listReview(s, writer)).history.length, 0);
  await assert.rejects(restoreReview(s, writer, { id: "copy" }), { code: "not_found" });
});

test("review keeps distinct field values and never uses an unperformed trim as a merge target", async () => {
  const s = new Service(new HashingEncoder());
  const owners = "Alice:\nMonday\nBob:\nMonday";
  await s.remember({ memories: [note("owners", owners), note("cited", "Hello\nHello"),
    note("other", "Hello"), note("ref", "referring note")] }, writer);
  await s.link({ from: "cited", to: "ref", type: "relates" }, writer);
  const result = await reviewMemories(s, writer);
  assert.deepEqual(result.trimmed, []);
  assert.deepEqual(result.merged, []);
  assert.equal((await read(s, "owners")).content, owners);
  assert.equal((await read(s, "cited")).content, "Hello\nHello");
  assert.equal((await read(s, "other")).status, "active");
});

test("a trim followed by a merge keeps the canonical content key across restarts", async (t) => {
  const path = join(testDirectory(t), "content.db");
  const open = () => new Service(new HashingEncoder(), { store: new SqliteStore(path) });
  const s = open();
  try {
    await s.remember({ memories: [note("first", "Hello\nHello"), note("second", "Hello")] }, writer);
    const result = await reviewMemories(s, writer);
    assert.deepEqual(result.merged, [{ id: "second", into: "first" }]);
    assert.equal((await read(s, "first")).content, "Hello");
  } finally { await s.close(); }
  const reopened = open();
  try {
    const replay = await reopened.remember({ memories: [note(undefined, "Hello")] }, writer);
    assert.deepEqual(replay.ids, ["first"]);
    assert.equal((await reopened.export(admin)).manifest.count, 2);
  } finally { await reopened.close(); }
});

test("dry run and apply agree after the prior undo window expired", async () => {
  const s = new Service(new HashingEncoder());
  await s.remember({ memories: [note("pending", "First\nFirst")] }, writer);
  await reviewMemories(s, writer);
  await s.remember({ memories: [note("pending", "New\nNew")], mode: "upsert", if_version: 2 }, writer);
  const m = s.engine.mem.get("pending~tenant");
  m.meta._review.expires = nowMicros() - DAY;
  const preview = await reviewMemories(s, writer, { dryRun: true });
  assert.ok(m.meta._review);
  assert.deepEqual(preview.trimmed, [{ id: "pending", lines: 1 }]);
  assert.deepEqual(await reviewMemories(s, writer), { ...preview, dry_run: false });
});

test("undo survives SQLite reopen and edits to the retained note, then expires at 30 days", async (t) => {
  const path = join(testDirectory(t), "store.db");
  const open = () => new Service(new HashingEncoder(), { store: new SqliteStore(path) });
  const source = open();
  const start = nowMicros();
  try {
    await source.remember({ memories: [note("keep", text), note("copy", text), note("steps", repeated), note("related", related)] }, writer);
    await Promise.all([reviewMemories(source, writer), reviewMemories(source, writer)]);
    const undo = source.engine.mem.get("copy~tenant").meta._review;
    assert.ok(undo.expires >= start + 30 * DAY && undo.expires <= nowMicros() + 30 * DAY);
  } finally { await source.close(); }
  const s = open();
  try {
    const history = await listReview(s, writer);
    assert.equal(history.history.length, 2);
    assert.ok(history.links.some(({ from, to }) => from === "keep" && to === "related"));
    await s.remember({ memories: [note("keep", "Unrelated updated text")], mode: "upsert", if_version: 1 }, writer);
    assert.equal((await s.edges("keep", writer)).length, 0);
    await restoreReview(s, writer, { id: "copy" });
    assert.equal((await read(s, "copy")).content, text);
    assert.equal((await read(s, "keep")).content, "Unrelated updated text");
    const row = s.engine.mem.get("steps~tenant");
    row.meta._review.expires = nowMicros();
    assert.deepEqual((await listReview(s, writer)).history, []);
    await assert.rejects(restoreReview(s, writer, { id: "steps" }), { code: "not_found" });
    await reviewMemories(s, writer);
    assert.equal(row.meta._review, undefined);
  } finally { await s.close(); }
});

test("explicit forget erases undo, including when the retained id is later reused", async () => {
  for (const mode of ["retract", "redact", "purge"]) {
    const s = new Service(new HashingEncoder());
    await s.remember({ memories: [note("keep", text), note("copy", text), note("steps", repeated)] }, writer);
    await reviewMemories(s, writer);
    await s.forget({ ids: ["keep", "steps"], mode }, writer);
    if (mode === "purge") await s.remember({ memories: [note("keep", text)], allow_reingest: true }, writer);
    assert.equal(s.engine.mem.get("copy~tenant").meta._review, undefined);
    assert.equal(s.engine.mem.get("steps~tenant")?.meta._review, undefined);
    for (const id of ["copy", "steps"]) await assert.rejects(restoreReview(s, writer, { id }), { code: "not_found" });
  }
});

test("review runs locally even on an unindexed store configured with a remote encoder", async () => {
  const enc = new HashingEncoder(), s = new Service(enc);
  await s.remember({ memories: [note("steps", repeated)] }, writer);
  let calls = 0;
  enc.warm = async () => { calls++; throw new Error("remote"); };
  await reviewMemories(s, writer);
  await listReview(s, writer);
  await restoreReview(s, writer, { id: "steps" });
  assert.equal(calls, 0);
});

test("pending trim follows a same-audience edit but cannot transfer to a new audience", async () => {
  const s = new Service(new HashingEncoder());
  await s.remember({ memories: [
    note("edit", "One\nOne\nTwo"),
    note("new-readers", "Private\nPrivate", { readers: ["principal:alice"] }),
  ] }, writer);
  await reviewMemories(s, writer);
  await s.remember({ mode: "upsert", if_version: 2, memories: [
    note("edit", "Updated note"),
    note("new-readers", "Shared note"),
  ] }, writer);
  assert.deepEqual((await listReview(s, writer)).history.map((h) => h.id), ["edit"]);
  await restoreReview(s, writer, { id: "edit" });
  assert.equal((await read(s, "edit")).content, "Updated note\nOne");
  await assert.rejects(restoreReview(s, writer, { id: "new-readers" }), { code: "not_found" });
});

test("review uses service id resolution, respects shorter retention and rejects foreign undo metadata", async () => {
  const s = new Service(new HashingEncoder());
  const pr = writer.withTenant("project~division");
  const deadline = new Date(Date.now() + 3_600_000).toISOString();
  const [id] = (await s.remember({ memories: [note("sp ace/a", repeated, { expires_at: deadline })] }, pr)).ids;
  const generated = (await s.remember({ memories: [{ kind: "fact", content: "generated\ngenerated" }] }, pr)).ids[0];
  await reviewMemories(s, pr);
  const { history } = await listReview(s, pr);
  assert.equal(Date.parse(history.find((r) => r.id === id).expires_at), Date.parse(deadline));
  for (const key of [id, generated]) assert.equal((await restoreReview(s, pr, { id: key })).id, key);
  const fake = { ...note("forged", "public"), meta: { _review: { version: 1, expires: nowMicros() + DAY,
    removed: [{ index: 0, text: "injected" }] }, _creator: writer.id } };
  await s.import({ "memories.jsonl": JSON.stringify(fake) }, admin);
  await assert.rejects(restoreReview(s, writer, { id: "forged" }), { code: "not_found" });
  assert.equal((await read(s, "forged")).content, "public");
});

test("a failed review transaction can be retried after a store outage", async (t) => {
  const store = new SqliteStore(join(testDirectory(t), "outage.db"));
  const s = new Service(new HashingEncoder(), { store });
  try {
    await s.remember({ memories: [note("keep", text), note("copy", text), note("related", related)] }, writer);
    const before = await s.export(admin);
    const flush = store.flush.bind(store);
    store.flush = async () => { throw Object.assign(new Error("offline"), { unavailable: true }); };
    await assert.rejects(reviewMemories(s, writer), { code: "unavailable" });
    store.flush = flush;
    const after = await s.export(admin);
    assert.equal(after["memories.jsonl"], before["memories.jsonl"]);
    assert.equal(after["edges.jsonl"], before["edges.jsonl"]);
    assert.deepEqual(await listReview(s, writer), { history: [], links: [] });
    await reviewMemories(s, writer);
    assert.equal((await listReview(s, writer)).history.length, 1);
  } finally { await s.close(); }
});

test("an expired archive is inaccessible after downtime and reclaimed on the next ordinary write", async (t) => {
  const path = join(testDirectory(t), "retention.db");
  const initial = new SqliteStore(path);
  const s = new Service(new HashingEncoder(), { store: initial });
  try {
    await s.remember({ memories: [note("expired", repeated)] }, writer);
    await reviewMemories(s, writer);
    const row = initial.loadTenantSync(writer.tenant).memories[0];
    const body = JSON.parse(row.record);
    body.meta._review.expires = nowMicros() - DAY;
    initial.db.prepare("UPDATE memories SET record = ? WHERE iid = ?").run(JSON.stringify(body), row.iid);
  } finally { await s.close(); }
  const reopened = new SqliteStore(path);
  const current = new Service(new HashingEncoder(), { store: reopened });
  try {
    await assert.rejects(restoreReview(current, writer, { id: "expired" }), { code: "not_found" });
    assert.deepEqual((await listReview(current, writer)).history, []);
    await current.remember({ memories: [note("new", "new note")] }, writer);
    assert.ok(reopened.loadTenantSync(writer.tenant).memories.every((row) => !JSON.parse(row.record).meta._review));
  } finally { await current.close(); }
});
