// What a hosted product needs from Smartware over HTTP. It keeps its own database, mirrors each memory into
// Smartware under its own id, and asks for recall as the person who is asking, with exactly the groups that person
// may read. Every request and every response field used here is a promise: see docs/COMPATIBILITY.md.
// A change that fails this file would break a hosted product. Fix the change, not the test.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { call, newTenant, signer, startServer } from "./harness.mjs";

const HOST = "host-service";
const host = (tenant) => ({ sub: HOST, tenant, groups: [HOST] });
const person = (tenant, id, ...groups) => ({ sub: id, tenant, groups });

const record = (id, content, over = {}) => ({
  id, kind: "fact", content, scope: "shared", readers: ["group:shared", `group:${HOST}`], writers: [`principal:${HOST}`],
  origin: "imported", load: "on_scope", sources: [{ uri: `host://memory/${id}` }],
  meta: { "x-host": { kind: "fact", scope: "workspace", source_type: "manual" } }, ...over,
});
const upsert = (server, tenant, memory, version) => call(server, host(tenant), "POST", "/remember",
  { memories: [memory], mode: "upsert", wait: "indexed", ...(version === undefined ? {} : { if_version: version }) });
const save = async (server, tenant, memory, version) => {
  const result = await upsert(server, tenant, memory, version);
  assert.equal(result.status, 200, JSON.stringify(result.body));
};
const get = (server, tenant, id) => call(server, host(tenant), "GET", `/memories/${encodeURIComponent(id)}`);
const purge = (server, tenant, ids) => call(server, host(tenant), "POST", "/forget", { ids, mode: "purge", reason: "removed in the host app" });
const recall = async (server, who, query, budget = { tokens: 600, items: 8 }) => {
  const result = await call(server, who, "POST", "/recall", { query, budget });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(Array.isArray(result.body.items));
  for (const item of result.body.items) assert.ok(item.memory_ids.length && item.memory_ids.every((id) => typeof id === "string"));
  return { ids: result.body.items.flatMap((item) => item.memory_ids), pack: result.body };
};
const errorCode = (result) => result.body?.error?.code;

test("hosted: a signed 60-second token is the only way in, and it opens only its own tenant", async (context) => {
  const server = await startServer(context);
  const tenant = newTenant();
  const who = host(tenant);
  const list = (options, target = who) => call(server, target, "GET", "/memories?limit=500", undefined, options);
  assert.equal((await list()).status, 200);

  const now = Math.floor(Date.now() / 1000);
  const good = server.keys.token(who);
  const [head, body] = good.split(".");
  const none = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const hs = Buffer.from(JSON.stringify({ alg: "HS256", kid: "host-key-1" })).toString("base64url");
  const refused = {
    "expired": server.keys.token(who, { iat: now - 600, nbf: now - 600, exp: now - 300 }),
    "not valid yet": server.keys.token(who, { nbf: now + 600, exp: now + 660 }),
    "wrong audience": server.keys.token(who, { aud: "another-service" }),
    "wrong issuer": server.keys.token(who, { iss: "another-app" }),
    "another signing key": signer().token(who),
    "unsigned": `${none}.${body}.`,
    "signed with the public key as a secret": `${hs}.${body}.${createHmac("sha256", JSON.stringify(server.keys.jwks)).update(`${hs}.${body}`).digest("base64url")}`,
    "altered claims": `${head}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), tenant: "someone-else" })).toString("base64url")}.${good.split(".")[2]}`,
    "not a token": "nonsense",
  };
  for (const [name, token] of Object.entries(refused)) assert.equal((await list({ token })).status, 401, name);
  const other = newTenant();
  assert.equal((await list({ token: good }, host(other))).status, 403, "a token for one tenant used on another");
});

test("hosted: create, read back, update with a version, and recover from a version conflict", async (context) => {
  const server = await startServer(context);
  const tenant = newTenant();
  assert.equal((await get(server, tenant, "m1")).status, 404);
  const first = record("m1", "The studio closes at six on Fridays");
  await save(server, tenant, first);

  // The host compares these fields to decide that nothing changed, so they must come back exactly as sent.
  const stored = (await get(server, tenant, "m1")).body;
  assert.equal(stored.status, "active");
  assert.equal(stored.version, 1);
  for (const field of ["id", "content", "kind", "scope", "load"]) assert.equal(stored[field], first[field], field);
  assert.deepEqual([...stored.readers].sort(), [...first.readers].sort());
  assert.deepEqual(stored.meta["x-host"], first.meta["x-host"]);

  // An update names the version it replaces. Without one, or with an old one, nothing changes.
  const changed = record("m1", "The studio closes at five on Fridays");
  assert.equal((await upsert(server, tenant, changed)).status, 400);
  await save(server, tenant, changed, 1);
  const conflict = await upsert(server, tenant, record("m1", "Stale write"), 1);
  assert.equal(conflict.status, 409);
  assert.equal(errorCode(conflict), "version_conflict");
  assert.equal(conflict.body.error.details.current, 2, "the conflict must say which version is current");
  assert.equal((await get(server, tenant, "m1")).body.content, changed.content);
  await save(server, tenant, record("m1", "The studio closes at four on Fridays"), conflict.body.error.details.current);
  assert.equal((await get(server, tenant, "m1")).body.version, 3);
});

test("hosted: every kind and pin setting the host maps to is accepted and kept", async (context) => {
  const server = await startServer(context);
  const tenant = newTenant();
  for (const kind of ["fact", "preference", "procedure", "entity"]) {
    for (const load of ["always", "on_scope"]) {
      const memory = record(`${kind}-${load}`, `Sample ${kind} that is loaded ${load}`, { kind, load });
      await save(server, tenant, memory);
      const stored = (await get(server, tenant, memory.id)).body;
      assert.deepEqual([stored.kind, stored.load], [kind, load]);
    }
  }
});

test("hosted: a purge removes a memory everywhere at once, survives a restart, and allows a later restore", async (context) => {
  const server = await startServer(context);
  const tenant = newTenant();
  const reader = person(tenant, "u7", "shared");
  await save(server, tenant, record("m1", "The alarm code for the Porto studio changed in March"));
  await save(server, tenant, record("m2", "The Porto studio has a blue door"));
  const question = "alarm code for the Porto studio";
  assert.ok((await recall(server, reader, question)).ids.includes("m1"));

  assert.equal((await purge(server, tenant, ["m1"])).status, 200);
  const isGone = async (when) => {
    assert.equal((await get(server, tenant, "m1")).status, 404, when);
    const listed = await call(server, host(tenant), "GET", "/memories?limit=500");
    assert.deepEqual(listed.body.memories.map((memory) => memory.id), ["m2"], when);
    const { ids, pack } = await recall(server, reader, question);
    assert.ok(!ids.includes("m1") && !JSON.stringify(pack.items).includes("alarm"), when);
  };
  await isGone("straight after the purge");
  assert.equal((await purge(server, tenant, ["m1"])).status, 404, "a repeated purge is a harmless not-found");
  await server.restart();
  await isGone("after a restart");

  await save(server, tenant, record("m1", "The alarm code for the Porto studio changed in March"));
  assert.ok((await recall(server, reader, question)).ids.includes("m1"), "a memory restored in the host app comes back");
  // Pinning a restored memory sends the same text again as an update.
  await save(server, tenant, record("m1", "The alarm code for the Porto studio changed in March", { load: "always" }), 1);
  assert.equal((await purge(server, tenant, ["m1"])).status, 200);
  assert.equal((await upsert(server, tenant, record("m1", "The alarm code for the Porto studio changed in March"), 2)).status, 409,
    "a late update of a purged memory must not bring it back");
});

test("hosted: list pages through a tenant and a whole tenant can be erased", async (context) => {
  const server = await startServer(context, { extra: ["--rate", "10000:10000"] });
  const tenant = newTenant(), other = newTenant();
  const total = 620;
  for (let start = 0; start < total; start += 100) {
    const memories = Array.from({ length: Math.min(100, total - start) }, (_, i) => record(`m${start + i}`, `Workspace note number ${start + i}`));
    assert.equal((await call(server, host(tenant), "POST", "/remember", { memories, mode: "upsert", wait: "indexed" })).status, 200);
  }
  await save(server, other, record("m1", "Another workspace's note"));

  const sizes = [];
  for (;;) {
    const page = await call(server, host(tenant), "GET", "/memories?limit=500");
    assert.equal(page.status, 200);
    const ids = page.body.memories.map((memory) => memory.id);
    if (!ids.length) break;
    sizes.push(ids.length);
    assert.ok(sizes.length < 5, "a purge that leaves records listed would loop for ever");
    assert.equal((await purge(server, tenant, ids)).status, 200);
  }
  assert.deepEqual(sizes, [500, total - 500]);
  assert.equal((await get(server, other, "m1")).status, 200, "erasing one tenant must not touch another");
});

test("hosted: recall keeps to its budget, item limit and response shape", async (context) => {
  const server = await startServer(context);
  const tenant = newTenant();
  const memories = Array.from({ length: 60 }, (_, i) => record(`m${i}`, `Supplier ${i} delivers paper to the studio on weekday ${i % 5} before noon`));
  assert.equal((await call(server, host(tenant), "POST", "/remember", { memories, mode: "upsert", wait: "indexed" })).status, 200);
  const { ids, pack } = await recall(server, person(tenant, "u7", "shared"), "which supplier delivers paper to the studio");
  assert.ok(pack.items.length > 0 && pack.items.length <= 8);
  assert.ok(pack.tokens <= 600);
  assert.equal(new Set(ids).size, ids.length, "a memory appears once");
  assert.equal(typeof pack.coverage, "number");
  for (const item of pack.items) assert.equal(typeof item.text, "string");
});

test("hosted: recall sees exactly the groups in the token", async (context) => {
  const server = await startServer(context);
  const tenant = newTenant();
  const scoped = (id, content, scope, group) => record(id, content, { scope, readers: [`group:${group}`, `group:${HOST}`] });
  const all = {
    shared: scoped("m1", "Project Heron launches in the spring", "shared", "shared"),
    "personal-u7": scoped("m2", "Project Heron makes me nervous", "user/u7", "personal-u7"),
    "personal-u8": scoped("m3", "Project Heron is where I want to move", "user/u8", "personal-u8"),
    "agent-a4": scoped("m4", "Project Heron updates go out on Mondays", "agent/a4", "agent-a4"),
  };
  for (const memory of Object.values(all)) await save(server, tenant, memory);
  const seenBy = async (...groups) => (await recall(server, person(tenant, "u7", ...groups), "Project Heron")).ids.sort();
  assert.deepEqual(await seenBy("shared"), ["m1"]);
  assert.deepEqual(await seenBy("personal-u7"), ["m2"]);
  assert.deepEqual(await seenBy("personal-u7", "shared"), ["m1", "m2"]);
  assert.deepEqual(await seenBy("personal-u7", "shared", "agent-a4"), ["m1", "m2", "m4"]);
  assert.deepEqual(await seenBy("agent-a9"), []);
  assert.deepEqual(await seenBy("*"), [], "a wildcard group in a token grants nothing");

  // Moving a memory to a narrower audience takes effect on the next question.
  await save(server, tenant, scoped("m1", all.shared.content, "user/u8", "personal-u8"), 1);
  assert.deepEqual(await seenBy("personal-u7", "shared"), ["m2"]);
  // A reader is not a writer.
  const asPerson = await call(server, person(tenant, "u7", "personal-u7"), "POST", "/forget", { ids: ["m2"], mode: "purge" });
  assert.equal(asPerson.status, 403);
  assert.equal((await get(server, tenant, "m2")).status, 200);
});

test("hosted: hidden memories do not change what a person's recall returns", async (context) => {
  const server = await startServer(context);
  const [plain, crowded] = [newTenant(), newTenant()];
  const visible = ["The Heron budget is agreed", "Heron meets on Tuesdays", "Ask Ines about Heron contracts"];
  for (const tenant of [plain, crowded]) for (const [i, content] of visible.entries()) await save(server, tenant, record(`m${i}`, content));
  for (let i = 0; i < 20; i++) {
    await save(server, crowded, record(`x${i}`, `Heron budget contracts secret number ${i}`, { scope: "user/u8", readers: ["group:personal-u8", `group:${HOST}`] }));
  }
  const ask = async (tenant) => {
    const { pack } = await recall(server, person(tenant, "u7", "shared"), "Heron budget contracts");
    return { coverage: pack.coverage, items: pack.items.map((item) => [item.memory_ids, item.score]) };
  };
  assert.deepEqual(await ask(crowded), await ask(plain));
});

test("hosted: a bulk load that waits when told to finishes, and re-running it changes nothing", async (context) => {
  const server = await startServer(context, { extra: ["--rate", "200:40"] });
  const tenant = newTenant();
  let limited = 0;
  const patient = async (...request) => {
    for (;;) {
      const result = await call(server, host(tenant), ...request);
      if (result.status !== 429) return result;
      limited++;
      assert.equal(errorCode(result), "rate_limited");
      const wait = Number(result.headers.get("retry-after"));
      assert.ok(wait > 0 && wait <= 5, "a limited caller is told how long to wait");
      await new Promise((ok) => setTimeout(ok, wait * 1000));
    }
  };
  const load = async () => {
    let next = 0, written = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < 60) {
        const memory = record(`m${next}`, `Imported note ${next++}`);
        const stored = await patient("GET", `/memories/${memory.id}`);
        if (stored.status === 200 && stored.body.content === memory.content) continue;
        assert.equal((await patient("POST", "/remember", { memories: [memory], mode: "upsert", wait: "indexed" })).status, 200);
        written++;
      }
    }));
    return written;
  };
  assert.equal(await load(), 60);
  assert.ok(limited > 0, "this load should have met the rate limit");
  assert.equal(await load(), 0);
});

test("hosted: recall answers inside a chat turn's 300 ms budget with 1,000 memories", async (context) => {
  const server = await startServer(context, { extra: ["--rate", "10000:10000"] });
  const tenant = newTenant();
  for (let start = 0; start < 1000; start += 100) {
    const memories = Array.from({ length: 100 }, (_, i) => record(`m${start + i}`,
      `Client ${start + i} prefers a ${["morning", "lunch", "late"][i % 3]} call and pays invoice ${start * 7 + i} by card`));
    assert.equal((await call(server, host(tenant), "POST", "/remember", { memories, mode: "upsert", wait: "indexed" })).status, 200);
  }
  const reader = person(tenant, "u7", "shared");
  const times = [];
  for (let i = 0; i < 25; i++) {
    const started = performance.now();
    await recall(server, reader, `When does client ${i * 31} prefer a call?`);
    times.push(performance.now() - started);
  }
  const median = times.sort((a, b) => a - b)[12];
  context.diagnostic(`median ${median.toFixed(1)} ms, slowest ${times.at(-1).toFixed(1)} ms`);
  assert.ok(median < 300, `median ${median.toFixed(0)} ms`);
});
