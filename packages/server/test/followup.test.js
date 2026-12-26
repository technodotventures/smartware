// An agent on the default (safe) MCP toolset can follow up on a recall: ids are in the text it reads, and get and
// neighbours take them, under the same read rules as recall.
import { request } from "./mcp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { HashingEncoder, Principal, Service } from "@technodotventures/smartware-core";
import { McpServer } from "../dist/index.js";

const A = new Principal("alice", [], "acme"), B = new Principal("bob", [], "acme"), OTHER = new Principal("alice", [], "globex");
const server = (svc, pr) => new McpServer(svc, pr, { toolsets: ["safe"], defaultReaders: "self" });
const call = async (svc, pr, name, args) =>
  (await server(svc, pr).handle(request(1, "tools/call", { name, arguments: args }))).result;

async function seeded() {
  const svc = new Service(new HashingEncoder());
  const mine = ["principal:alice"];
  const { ids } = await svc.remember({ memories: [
    { content: "Shall we move the Lisbon offsite?", actor: "alice", thread: "t", seq: 1, readers: mine },
    { content: "The venue only has the 21st free.", actor: "carol", thread: "t", seq: 2, readers: mine },
    { content: "Fine, book it.", actor: "alice", thread: "t", seq: 3, readers: mine }] }, A);
  return { svc, ids };
}

test("recall text carries ids that neighbours and get accept", async () => {
  const { svc, ids } = await seeded();
  const r = await call(svc, A, "smartware_recall", { query: "Lisbon offsite" });
  const shown = [...r.content[0].text.matchAll(/\[id: ([^\]]+)\]/g)].flatMap((m) => m[1].split(", "));
  assert.deepEqual(shown, r.structuredContent.items.flatMap((i) => i.memory_ids));
  assert.ok(shown.includes(ids[0]));
  const n = await call(svc, A, "smartware_neighbours", { id: ids[0], after: 2 });
  assert.deepEqual(n.structuredContent.memories.map((m) => m.id), ids);
  const g = await call(svc, A, "smartware_get", { ids: [ids[1]] });
  assert.equal(g.structuredContent.memories[0].content, "The venue only has the 21st free.");
});

test("get and neighbours show nothing the caller could not recall, and forbidden looks like absent", async () => {
  const { svc, ids } = await seeded();
  for (const pr of [B, OTHER]) {
    const g = await call(svc, pr, "smartware_get", { ids: [ids[1], "nope"] });
    assert.deepEqual(g.structuredContent.memories, []);
    assert.deepEqual(g.structuredContent.not_found, [ids[1], "nope"]);
    const n = await call(svc, pr, "smartware_neighbours", { id: ids[0] });
    assert.equal(n.isError, true);
    assert.equal(n.structuredContent.error.code, "not_found");
  }
  // a readable memory in a thread does not open the unreadable ones beside it
  const open = (await svc.remember({ memories: [{ content: "Offsite is confirmed.", actor: "alice", thread: "t", seq: 4, readers: null }] }, A)).ids[0];
  const n = await call(svc, B, "smartware_neighbours", { id: open, before: 10, after: 10 });
  assert.deepEqual(n.structuredContent.memories.map((m) => m.id), [open]);
});
