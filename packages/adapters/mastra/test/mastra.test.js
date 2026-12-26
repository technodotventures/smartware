import { z } from "zod";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { SmartwareClient } from "@technodotventures/smartware-client";
import { mastraTools, memoryProcessors } from "../dist/index.js";
import { startServer } from "../../../client/test/server.js";

let srv, alice, bob;
const quiet = () => {};
before(async () => {
  srv = await startServer();
  alice = new SmartwareClient({ url: srv.url, token: srv.tokens.alice, onDegraded: quiet });
  bob = new SmartwareClient({ url: srv.url, token: srv.tokens.bob, onDegraded: quiet });
});
after(async () => { await srv.close(); });

test("mastraTools validates direct inputs through Zod 4 or JSON Schema", async () => {
  const tools = mastraTools(alice, (cfg) => cfg, { z });
  assert.deepEqual(Object.keys(tools), ["memoryRecall", "memoryRemember", "memoryForget", "memoryProfile"]);
  const rs = tools.memoryRemember.inputSchema;
  assert.ok(rs.safeParse({ content: "x" }).success);
  assert.ok(!rs.safeParse({ content: "x", actor: "bob" }).success);
  assert.ok(!rs.safeParse({ content: "x", kind: "other" }).success);
  assert.ok(!tools.memoryRecall.inputSchema.safeParse({ query: "x", budget_tokens: 50.1 }).success);
  const w = await tools.memoryRemember.execute({ content: "Coffee's design review is every Tuesday" }, { userId: "bob" });
  assert.deepEqual((await alice.advanced.get(w.ids[0])).readers, ["principal:alice"], "a host user id never becomes the principal");
  const r = await tools.memoryRecall.execute({ query: "design review day" }, { runtimeContext: {} });
  assert.match(r.context, /Tuesday/);

  const plain = mastraTools(alice, (c) => c);
  assert.equal(plain.memoryRecall.inputSchema.type, "object");
  await assert.rejects(plain.memoryRecall.execute({ query: "x", tenant: "other" }), (e) => e.code === "unsupported_parameter");
});

test("processors: recall into a system message before, record the turn after", async () => {
  await alice.remember("The Studio OS deploy window is Thursday 10pm Sydney time");
  const { input, output } = memoryProcessors(alice, { resourceScope: "users" });
  assert.equal(input.id, "memory-recall");
  assert.equal(output.id, "memory-record");
  const user = { id: "m1", role: "user", threadId: "t-mastra", resourceId: "u_77", createdAt: new Date(),
    content: { format: 2, parts: [{ type: "text", text: "When is the deploy window?" }] } };
  // the resource scope narrows recall: nothing was written under users/u_77 yet
  const first = await input.processInput({ messages: [user], abort: () => { throw new Error("abort"); } });
  assert.equal(first.length, 1);
  const unscoped = memoryProcessors(alice, { thread: "t-mastra-2" });
  const msgs = await unscoped.input.processInput({ messages: [{ role: "system", content: "sys" }, user] });
  assert.equal(msgs.length, 3);
  assert.equal(msgs[1].role, "system");
  assert.match(msgs[1].content.content, /Thursday 10pm/);
  assert.equal(msgs[2], user);

  const reply = { id: "m2", role: "assistant", threadId: "t-mastra", resourceId: "u_77", content: { format: 2, parts: [{ type: "text", text: "Thursday at 10pm." }] } };
  const outMsgs = await output.processOutputResult({ messages: [reply] });
  assert.deepEqual(outMsgs, [reply]);
  const units = await alice.advanced.thread("t-mastra");
  assert.deepEqual(units.memories.map((m) => [m.actor, m.content]), [["user", "When is the deploy window?"], ["assistant", "Thursday at 10pm."]]);
  const rec = await alice.advanced.get(units.memories[0].id);
  assert.equal(rec.scope, "users/u_77");
  assert.deepEqual(rec.readers, ["principal:alice"]);
  assert.equal(rec.written_by, "alice");
  // bob's agent does not see alice's recorded turns
  const bobMsgs = await memoryProcessors(bob).input.processInput({ messages: [user] });
  assert.equal(bobMsgs.length, 1);
});
