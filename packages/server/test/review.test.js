import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { HashingEncoder, Principal, Service, SqliteStore, listReview } from "@technodotventures/smartware-core";
import { testDirectory } from "../../../tools/test-directory.mjs";
import { main } from "../dist/cli.js";
import { startReview } from "../dist/review.js";

const principal = new Principal("sam", [], "example");
const seed = async service => service.remember({ memories: [
  { kind: "fact", id: "note", scope: "blue", content: "Friday\nFriday" },
  { kind: "fact", id: "other", scope: "green", content: "Saturday\nSaturday" },
] }, principal);

test("local CLI previews, applies, lists and restores a scoped note across restarts", async t => {
  const path = join(testDirectory(t), "memory.db");
  const db = new Service(new HashingEncoder(), { store: new SqliteStore(path), encoderName: "existing-encoder" });
  try { await seed(db); } finally { await db.close(); }
  const cmd = (...args) => JSON.parse(execFileSync("bun", [join(import.meta.dirname, "../bin/smartware.js"), "review",
    "--tenant", "example", "--as", "sam", "--store", path, ...args], {
    encoding: "utf8", stdio: "pipe", env: { ...process.env, SMARTWARE_ENCODER: "sif:missing-test-model.swenc" },
  }));
  assert.equal(cmd().dry_run, true);
  assert.equal(cmd("--history").history.length, 0);
  assert.deepEqual(cmd("--apply", "--scope", "blue").trimmed, [{ id: "note", lines: 1 }]);
  assert.deepEqual(cmd("--history").history.map(x => x.id), ["note"]);
  assert.throws(() => cmd("--scope", "green", "--restore", "note"), /no restorable review/);
  assert.equal(cmd("--scope", "blue", "--restore", "note").restored, 1);
  const store = new SqliteStore(path);
  assert.equal(store.metaSync().encoder, "existing-encoder");
  const reopened = new Service(new HashingEncoder(), { store, encoderName: "existing-encoder" });
  try {
    assert.deepEqual((await reopened.get(["note", "other"], principal)).memories.map(m => m.content),
      ["Friday\nFriday", "Saturday\nSaturday"]);
  } finally { await reopened.close(); }
});

test("background review needs an explicit identity, runs within scope and stops cleanly", async t => {
  await assert.rejects(main(["serve", "--memory", "--review-minutes", "2"]), /--review-tenant/);
  await assert.rejects(main(["serve", "--memory", "--review-tenant", "tenant", "--review-as", "me", "--review-minutes", "0"]), /--review-minutes/);
  await assert.rejects(main(["review", "--tenant", "test", "--as", "sam", "--apply", "--history"]), /choose one/);
  const db = new Service(new HashingEncoder());
  t.after(() => db.close());
  await seed(db);
  let ran;
  const pass = new Promise(resolve => { ran = resolve; });
  const stop = startReview(db, principal, "blue", 5, { info: () => ran(true), warn: () => ran(false) });
  const deadline = setTimeout(() => ran(false), 2000);
  try { assert.equal(await pass, true); } finally { clearTimeout(deadline); await stop(); }
  assert.deepEqual((await listReview(db, principal)).history.map(x => x.id), ["note"]);
});
