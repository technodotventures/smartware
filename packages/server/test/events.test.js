import assert from "node:assert/strict";
import { test } from "node:test";
import { HashingEncoder, Principal, Service } from "@technodotventures/smartware-core";
import { McpServer, parseFlags } from "../dist/index.js";
import { request } from "./mcp.js";

const alice = new Principal("alice", [], "acme"), bob = new Principal("bob", [], "acme");
function setup(t) {
  const svc = new Service(new HashingEncoder(), { appendOnlyEvents: true });
  t.after(() => svc.close());
  const search = async (pr, sql, params = [], extra = {}) => {
    const server = new McpServer(svc, pr, { toolsets: ["safe"], defaultReaders: "self" });
    const response = await server.handle(request(1, "tools/call", { name: "smartware_events", arguments: { sql, params, ...extra } }));
    return response.result.structuredContent;
  };
  return { svc, search };
}

test("FTS5 retrieves only admissible evidence and supports a bound follow-up after each change", async t => {
  const { svc, search } = setup(t);
  const memory = { kind: "event", thread: "launch", scope: "work", readers: ["principal:alice"] };
  const { ids } = await svc.remember({ memories: [
    { ...memory, seq: 1, content: "São Paulo flight" },
    { ...memory, seq: 2, content: "Depart Friday" },
    { ...memory, seq: 3, content: "São Paulo secret", labels: ["secret"] },
    { ...memory, seq: 4, kind: "fact", content: "São Paulo facts" },
    { ...memory, seq: 5, content: "São Paulo expired", expires_at: "2020-01-01T00:00:00Z" },
  ] }, alice);
  const sql = "SELECT id,thread,seq FROM events WHERE content MATCH ? ORDER BY rank LIMIT 1";
  const args = ['"sao paulo"'];
  const found = await search(alice, sql, args);
  assert.equal(found.has_more, false);
  assert.equal(found.rows[0].id, ids[0]);
  for (const principal of [bob, new Principal("alice", [], "another")]) {
    assert.equal((await search(principal, "SELECT count(*) FROM events")).rows[0].count, 0);
  }
  assert.deepEqual((await search(alice, sql, args, { scope: "personal" })).rows, []);
  const { thread, seq } = found.rows[0];
  const next = await search(alice, "SELECT * FROM events WHERE thread = ? AND seq > ? ORDER BY seq", [thread, seq]);
  assert.deepEqual(next.rows.map(r => r.content), ["Depart Friday"]);
  assert.equal((await search(alice, "SELECT count(*) FROM events WHERE events MATCH ?", args)).rows[0].count, 1);
  assert.deepEqual((await search(alice, "SELECT * FROM events", [], { thread: "other" })).rows, []);
  await svc.forget({ ids: [ids[0]], mode: "purge" }, alice);
  assert.deepEqual((await search(alice, sql, args)).rows, []);
});

test("event SQL rejects unbound values, excessive queries, extra statements and non-event reads", async t => {
  const { search } = setup(t);
  for (const [sql, params] of [
    ["SELECT id FROM events; SELECT * FROM events"], ["SELECT * FROM memories"], ["DELETE FROM events"],
    ["SELECT * FROM events LIMIT 51"], ["SELECT rowid FROM events"], ["SELECT id FROM events WHERE content MATCH ?", ['"']],
    ["select id from events where id = ?"], ["SELECT * FROM events WHERE id = 'guess'"],
    ["SELECT * FROM events WHERE thread = ?", ["x".repeat(513)]], ["SELECT * FROM events", [1]],
    ["SELECT * FROM events WHERE actor MATCH ?", ["test"]], ["select id, id from events"],
  ]) assert.equal((await search(alice, sql, params)).error?.code, "invalid_parameter", sql);
  assert.deepEqual((await search(alice, "SELECT id FROM events WHERE actor = ?", ["O'Brien"])).rows, []);
});

test("append-only mode retains repeated events, respects retries and rejects in-place changes atomically", async t => {
  const { svc, search } = setup(t);
  assert.equal(parseFlags(["serve", "--append-only-events"]).f["append-only-events"], true);
  const event = { content: "x".repeat(1550) };
  const { ids: [id] } = await svc.remember({ memories: [event] }, alice);
  const body = { memories: [event], idempotency_key: "event2" };
  const second = await svc.remember(body, alice);
  assert.notEqual(second.ids[0], id);
  assert.deepEqual((await svc.remember(body, alice)).ids, second.ids);
  await svc.remember({ memories: [event] }, alice);
  await assert.rejects(svc.remember({ mode: "upsert", if_version: 1, memories: [{ id, kind: "fact", content: "edit" }] }, alice), { code: "forbidden" });
  assert.equal((await search(alice, "SELECT count(*) FROM events")).rows[0].count, 3);
  const page = await search(alice, "SELECT content FROM events LIMIT 2");
  assert.equal(page.has_more, true);
  assert.equal(page.rows[0].content.length, 1500);
  assert.equal((await svc.get([id], alice)).memories[0].content, event.content);
});

test("event identity stays separate from matching facts and full content determines sort order", async t => {
  const { svc, search } = setup(t);
  const prefix = "x".repeat(1500);
  const event = { content: prefix + "a" };
  const fact = { ...event, kind: "fact" };
  const { ids } = await svc.remember({ memories: [event, fact, fact, event, { content: prefix + "b" }] }, alice);
  assert.equal(ids[1], ids[2]);
  assert.equal(new Set(ids).size, 4);
  const rows = (await search(alice, "SELECT id,content FROM events ORDER BY content ASC")).rows;
  assert.deepEqual(rows.map(r => r.id), [ids[3], ids[0], ids[4]]);
  assert.ok(rows.every(r => r.content === prefix));
});

test("event time bounds normalize offsets and sequence filters require numbers", async t => {
  const { svc, search } = setup(t);
  await svc.remember({ memories: [
    { content: "first", seq: 1, event_time: "2025-01-01T00:00:00Z" },
    { content: "second", seq: 2, event_time: "2025-01-01T00:00:00.123456Z" },
  ] }, alice);
  const query = "SELECT seq FROM events WHERE event_time >= ? AND event_time < ? ORDER BY seq ASC";
  const result = await search(alice, query, ["2025-01-01T01:00:00+01:00", "2025-01-01T00:00:00.123456Z"]);
  assert.deepEqual(result.rows.map(r => r.seq), [1]);
  for (const [field, value] of [["seq", "1"], ["event_time", "today"], ["actor", 42]]) {
    assert.equal((await search(alice, "SELECT * FROM events WHERE " + field + " > ?", [value])).error.code, "invalid_parameter");
  }
  const server = new McpServer(svc, alice, { toolsets: ["safe"], defaultReaders: "self" });
  const write = () => server.call("smartware_remember", { content: "same request", idempotency_key: "" });
  assert.deepEqual((await write()).structuredContent.ids, (await write()).structuredContent.ids);
});

test("search never embeds or returns revoked evidence even on an unindexed tenant", async t => {
  const { svc, search } = setup(t);
  const { ids: [source] } = await svc.remember({ memories: [{ kind: "document", content: "original", readers: null }] }, alice);
  await svc.remember({ memories: [{ content: "from source", derived_from: [source], readers: null }] }, alice);
  assert.equal((await search(bob, "SELECT * FROM events")).rows.length, 1);
  await svc.remember({ mode: "upsert", if_version: 1, memories: [{ id: source, kind: "document", content: "private", readers: ["principal:alice"] }] }, alice);
  svc.enc.warm = async () => { throw new Error("unexpected encoder call"); };
  svc.enc.embed = () => { throw new Error("unexpected index build"); };
  assert.equal((await search(bob, "SELECT * FROM events")).rows.length, 0);
  assert.equal((await search(alice, "SELECT * FROM events")).rows.length, 1);
});
