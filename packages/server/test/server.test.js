// End-to-end tests for smartware serve: HTTP binding, auth (hashed keys, OIDC JWTs), MCP over Streamable HTTP and stdio,
// limits. Run: bun test packages/server/test/
import { request, forms, accepted, version } from "./mcp.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { rmSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { HashingEncoder, Service, SqliteStore, chooseRanker } from "@technodotventures/smartware-core";
import { Authenticator, Gateway, JwtVerifier, KeyStore, Log, parseFlags } from "../dist/index.js";

const dir = mkdtempSync(join(tmpdir(), "smartware-srv-"));
const keysPath = join(dir, "keys.json");
let gw, base, svc, tokA, tokB, tokEve, tokStar, jwk, privKey;
const ISS = "https://idp.example.com";

function jwt(claims, { kid = "k1", alg = "RS256", key = privKey } = {}) {
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const s = sign("sha256", Buffer.from(h + "." + p), key).toString("base64url");
  return `${h}.${p}.${s}`;
}

before(async () => {
  const ks = new KeyStore(keysPath);
  tokA = ks.add({ id: "alice", tenant: "acme", groups: ["sales"] });
  tokB = ks.add({ id: "bob", tenant: "acme", groups: ["eng"] });
  tokEve = ks.add({ id: "eve", tenant: "other", groups: ["sales"] });

  tokStar = ks.add({ id: "ops", tenant: "acme", groups: ["*"] });
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  privKey = privateKey;
  jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
  writeFileSync(join(dir, "jwks.json"), JSON.stringify({ keys: [jwk] }));
  const enc = new HashingEncoder();
  const { params } = chooseRanker("auto", enc.name);
  svc = new Service(enc, { params, store: new SqliteStore(join(dir, "smartware.db")) });
  const jwtv = new JwtVerifier({ issuer: ISS, audience: "http://127.0.0.1/mcp", jwks: join(dir, "jwks.json"), tenantClaim: "org" });
  gw = new Gateway(svc, new Authenticator(new KeyStore(keysPath), jwtv), {
    host: "127.0.0.1", port: 0, allowedOrigins: ["https://app.example.com"], maxBody: 200_000,
    mcp: { toolsets: ["safe"], defaultReaders: "self" },
  }, new Log("silent"));
  await gw.listen();
  base = gw.url;
});

after(async () => { await gw.close(); await svc.close(); rmSync(dir, { recursive: true, force: true }); });

const call = async (method, path, token, body, headers = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json, headers: r.headers };
};

test("rate limits apply per principal and tell slow clients when a token will be available", async () => {
  const limited = new Gateway(svc, gw.auth, { ...gw.opt, rate: { rps: 0.01, burst: 1 } }, new Log("silent"));
  await limited.listen();
  try {
    const who = token => fetch(limited.url + "/v1/whoami", { headers: { authorization: `Bearer ${token}` } });
    const alice = await who(tokA);
    assert.equal((await alice.json()).id, "alice");
    const denied = await who(tokA);
    assert.equal(denied.status, 429);
    assert.equal((await denied.json()).error.code, "rate_limited");
    const delay = Number(denied.headers.get("retry-after"));
    assert.ok(delay > 90 && delay <= 100, `unexpected retry delay of ${delay}s`);
    const bob = await who(tokB);
    assert.equal((await bob.json()).id, "bob");
  } finally {
    await limited.close();
  }
});

test("keys file stores only hashes", async () => {
  const raw = JSON.parse((await import("node:fs")).readFileSync(keysPath, "utf8"));
  assert.ok(raw.keys.every((k) => /^sha256:[0-9a-f]{64}$/.test(k.hash)));
  assert.ok(!JSON.stringify(raw).includes(tokA));
});

test("key updates preserve restrictions and reject stale writers and invalid files", () => {
  const path = join(dir, "restricted.json");
  const writer = new KeyStore(path);
  const token = writer.add({ id: "alice", scopes: [] });
  assert.deepEqual(writer.resolve(token).writeScopes, []);
  assert.throws(() => writer.add({ id: "alice", groups: "admin" }), /invalid/);
  const stale = new KeyStore(path);
  assert.equal(stale.resolve(token).id, "alice");
  writer.revoke("alice");
  assert.throws(() => stale.add({ id: "bob" }), /keys changed/);
  assert.equal(stale.resolve(token), null);
  writeFileSync(path, JSON.stringify({ invalid: { id: "alice" } }));
  assert.throws(() => new KeyStore(path), /hashed credentials/);
});

test("key writers respect a pending update and revoke within one tenant", () => {
  const path = join(dir, "shared.json");
  const store = new KeyStore(path);
  const alice = store.add({ id: "alice" });
  const other = store.add({ id: "alice", tenant: "other" });
  assert.throws(() => store.revoke("alice"), /multiple tenants/);
  assert.equal(store.revoke("alice", undefined, "default"), 1);
  assert.equal(store.resolve(alice), null);
  assert.equal(store.resolve(other).tenant, "other");
  writeFileSync(path + ".pending", "in progress");
  assert.throws(() => store.revoke("alice"), { code: "EEXIST" });
  assert.equal(readFileSync(path + ".pending", "utf8"), "in progress");
  assert.equal(new KeyStore(path).resolve(other).tenant, "other");
});

test("CLI keeps equals signs and rejects ambiguous security flags", () => {
  assert.equal(parseFlags(["serve", "--store=postgres://db/test?sslmode=verify-full"]).f.store, "postgres://db/test?sslmode=verify-full");
  assert.throws(() => parseFlags(["serve", "--dev=false"]));
  assert.throws(() => parseFlags(["backup", "--pool", "0"]));
  assert.throws(() => parseFlags(["serve", "--memory", "--store", "test.db"]));
  assert.throws(() => parseFlags(["serve", "--extract-body", "{}"]));
  assert.throws(() => parseFlags(["serve", "--http", "0", "--membership-tenant", "a"]));
  assert.throws(() => parseFlags(["keys", "add", "--write-scopes", "private"]));
  assert.throws(() => parseFlags(["serve", "--keys", "keys.json"]));
  assert.throws(() => parseFlags(["eval", "--reader-key", "secret"]));
  assert.equal(parseFlags(["import-from", "letta", "input.af", "--include-reasoning"]).f["include-reasoning"], true);
  assert.throws(() => parseFlags(["keys", "add", "--read-only", "--read-only"]));
  assert.throws(() => parseFlags(["keys", "add", "--write-scope"]));
});

test("bearer parsing accepts horizontal spacing but refuses missing and split credentials", async () => {
  const auth = new Authenticator(new KeyStore(keysPath), null);
  assert.equal((await auth.resolve("bEaReR \t" + tokA, false)).id, "alice");
  await assert.rejects(auth.resolve("Bearer   ", false), /expected a bearer token/);
  await assert.rejects(auth.resolve("Bearer " + tokA + " extra", false), /expected a bearer token/);
});

test("unauthenticated requests get 401 with resource metadata", async () => {
  const r = await call("POST", "/v1/acme/recall", null, { query: "x" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
  const md = await call("GET", "/.well-known/oauth-protected-resource");
  assert.equal(md.status, 200);
  assert.match(md.body.resource, /\/mcp$/);
});

test("HTTP rejects unknown, ambiguous and imprecise query parameters", async () => {
  for (const [path, code] of [
    ["whoami?principal=admin", "unsupported_parameter"],
    ["acme/memories?scopes=wrong", "unsupported_parameter"],
    ["acme/memories?thread=a&thread=b", "invalid_parameter"],
    ["acme/changes?cursor=", "invalid_parameter"],
    ["acme/changes?cursor=9007199254740992", "invalid_parameter"],
    ["acme/changes?cursor=0&cursor=1", "invalid_parameter"],
    ["acme/changes?before=1", "unsupported_parameter"],
  ]) {
    const r = await call("GET", "/v1/" + path, tokA);
    assert.equal(r.status, 400, path);
    assert.equal(r.body.error.code, code, path);
  }
});

test("approval needs an exact path and a version guard cannot be malformed or overridden", async () => {
  const path = "/v1/acme/memories/guarded";
  const memories = [{ id: "guarded", content: "draft proposal" }];
  assert.equal((await call("POST", "/v1/acme/remember", tokA, { memories, mode: "propose" })).status, 200);
  assert.equal((await call("POST", path + "/approve/extra", tokA)).status, 404);
  assert.equal((await call("POST", path + "/approve", tokA, { dry_run: true })).status, 400);
  assert.equal((await call("POST", path + "/approve", tokA, {}, { "if-match": '"7"' })).status, 400);
  assert.equal((await call("POST", path + "/approve", tokA)).status, 200);
  assert.equal((await call("DELETE", path + "?dry_run=true", tokA)).status, 400);
  assert.equal((await call("DELETE", path + "?mode=retract&mode=purge", tokA)).status, 400);
  assert.equal((await call("POST", "/v1/acme/remember", tokA, null, { "if-match": '"2"' })).status, 400);
  const write = { memories, mode: "upsert", if_version: 2 };
  for (const bad of ['W/"2"', '""2""', '2', '"02"', '"1"', '"9007199254740993"', '"2", "3"']) {
    const headers = { "if-match": bad };
    assert.equal((await call("POST", "/v1/acme/remember", tokA, write, headers)).status, 400, bad);
    assert.equal((await call("DELETE", path, tokA, undefined, headers)).status, bad === '"1"' ? 409 : 400, bad);
  }
  assert.equal((await call("GET", path, tokA)).body.version, 2);
  assert.equal((await call("DELETE", path, tokA, undefined, { "if-match": '"2"' })).status, 200);
});

test("remember, recall, get with ETag, If-Match conflicts, list, delete", async () => {
  const w = await call("POST", "/v1/acme/remember", tokA, { memories: [{ id: "pref-1", content: "Alice prefers oat milk flat whites", kind: "preference", readers: ["group:sales"] }] });
  assert.equal(w.status, 200);
  assert.deepEqual(w.body.ids, ["pref-1"]);
  const r = await call("POST", "/v1/acme/recall", tokA, { query: "what coffee does alice like" });
  assert.equal(r.status, 200);
  assert.ok(r.body.items[0].text.includes("oat milk"));
  const g = await call("GET", "/v1/acme/memories/pref-1", tokA);
  assert.equal(g.headers.get("etag"), '"1"');
  const c = await call("POST", "/v1/acme/remember", tokA, { memories: [{ id: "pref-1", content: "Alice prefers long blacks", kind: "preference", readers: ["group:sales"] }], mode: "upsert" }, { "if-match": '"7"' });
  assert.equal(c.status, 409);
  assert.equal(c.body.error.code, "version_conflict");
  const ok = await call("POST", "/v1/acme/remember", tokA, { memories: [{ id: "pref-1", content: "Alice prefers long blacks", kind: "preference", readers: ["group:sales"] }], mode: "upsert" }, { "if-match": '"1"' });
  assert.equal(ok.status, 200);
  const l = await call("GET", "/v1/acme/memories?kind=preference", tokA);
  assert.equal(l.body.memories.length, 1);
  assert.equal(l.body.memories[0].content, "Alice prefers long blacks");
  const lb = await call("GET", "/v1/acme/memories?kind=preference", tokB); // bob is not in sales
  assert.equal(lb.body.memories.length, 0);
  const d = await call("DELETE", "/v1/acme/memories/pref-1", tokA);
  assert.equal(d.status, 200);
  const after = await call("GET", "/v1/acme/memories/pref-1", tokA);
  assert.equal(after.body.status, "retracted"); // get shows the record and its status; recall no longer returns it
  assert.ok(!(await call("POST", "/v1/acme/recall", tokA, { query: "long blacks" })).body.items.some((i) => i.text.includes("long blacks")));
});

test("tenants are isolated by the token, never the path", async () => {
  const r = await call("POST", "/v1/acme/recall", tokEve, { query: "coffee" });
  assert.equal(r.status, 403);
  const own = await call("POST", "/v1/other/recall", tokEve, { query: "coffee" });
  assert.equal(own.status, 200);
  assert.equal(own.body.items.length, 0);
});

test("unknown parameters are rejected, never ignored", async () => {
  const r = await call("POST", "/v1/acme/recall", tokA, { query: "x", principal: "root" });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, "unsupported_parameter");
});

test("body limit and malformed JSON", async () => {
  const big = await call("POST", "/v1/acme/remember", tokA, { memories: [{ content: "x".repeat(300_000) }] });
  assert.equal(big.status, 413);
  const bad = await call("POST", "/v1/acme/recall", tokA, "{not json");
  assert.equal(bad.status, 400);
});

test("browser origins outside the allowlist are refused", async () => {
  const r = await call("POST", "/v1/acme/recall", tokA, { query: "x" }, { origin: "https://evil.example" });
  assert.equal(r.status, 403);
  const ok = await call("POST", "/v1/acme/recall", tokA, { query: "x" }, { origin: "https://app.example.com" });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.example.com");
});

test("OIDC JWT: valid token maps claims to a principal; wildcard groups are ignored", async () => {
  const now = Math.floor(Date.now() / 1000);
  const t = jwt({ iss: ISS, aud: "http://127.0.0.1/mcp", sub: "carol", groups: ["sales", "*"], org: "acme", exp: now + 300 });
  const w = await call("POST", "/v1/acme/remember", t, { memories: [{ content: "Carol owns the Q3 renewal", readers: ["group:sales"] }] });
  assert.equal(w.status, 200);
  const g = await call("GET", "/v1/acme/memories?kind=event", t);
  assert.ok(g.body.memories.some((m) => m.written_by === "carol"));
  const exp = jwt({ iss: ISS, aud: "http://127.0.0.1/mcp", sub: "carol", org: "acme", exp: now - 3600 });
  assert.equal((await call("POST", "/v1/acme/recall", exp, { query: "x" })).status, 401);
  const aud = jwt({ iss: ISS, aud: "https://other/mcp", sub: "carol", org: "acme", exp: now + 300 });
  assert.equal((await call("POST", "/v1/acme/recall", aud, { query: "x" })).status, 401);
  for (const extra of [{ org: {} }, { smartware_write_scopes: "all" }, { smartware_write_scopes: [""] }, { nbf: "later" }]) {
    const malformed = jwt({ iss: ISS, aud: "http://127.0.0.1/mcp", sub: "carol", org: "acme", exp: now + 300, ...extra });
    assert.equal((await call("GET", "/v1/whoami", malformed)).status, 401);
  }
  const forged = t.slice(0, -4) + (t.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.equal((await call("POST", "/v1/acme/recall", forged, { query: "x" })).status, 401);
  const none = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "." + t.split(".")[1] + ".";
  assert.equal((await call("POST", "/v1/acme/recall", none, { query: "x" })).status, 401);
  // "*" from the IdP must not grant cross-reader access
  const rr = await call("POST", "/v1/acme/remember", tokB, { memories: [{ content: "Bob's private salary note", readers: ["principal:bob"] }] });
  assert.equal(rr.status, 200);
  const look = await call("POST", "/v1/acme/recall", t, { query: "salary note" });
  assert.ok(!look.body.items.some((i) => i.text.includes("salary")));
});

function headers(method, params) {
  const name = params.name ?? params.uri;
  return { "mcp-method": method, "mcp-protocol-version": version, accept: "application/json, text/event-stream",
    ...(name && { "mcp-name": name }) };
}

const rpcFor = (token) => async (id, method, params = {}, capabilities) =>
  (await call("POST", "/mcp", token, request(id, method, params, capabilities), headers(method, params))).body;

test("MCP rejects mismatched request metadata and unsupported versions", async () => {
  const msg = request(1, "tools/list");
  const h = headers(msg.method, {});
  const post = (data, override = {}) => call("POST", "/mcp", tokA, data, { ...h, ...override });
  assert.equal((await post(msg, { "mcp-method": "tools/call" })).body.error.code, -32020);
  msg.params._meta["io.modelcontextprotocol/protocolVersion"] = "unknown";
  const bad = await post(msg, { "mcp-protocol-version": "unknown" });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.error.data.supported, [version]);
  assert.equal((await post(request(2, "unknown"), { "mcp-method": "unknown" })).status, 404);
  assert.equal((await call("GET", "/mcp", tokA)).status, 405);
  const args = { name: "smartware_remember", arguments: { content: "do not write" } };
  assert.equal((await post(request(3, "tools/call", args), headers("tools/call", { name: "smartware_recall" }))).body.error.code, -32020);
});

test("MCP over Streamable HTTP authenticates each request", async () => {
  const rpc = rpcFor(tokA);
  const discover = await rpc(1, "server/discover");
  assert.deepEqual(discover.result.supportedVersions, [version]);
  assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "smartware");
  assert.equal(discover.result.cacheScope, "private");
  const tools = await rpc(2, "tools/list", {});
  const names = tools.result.tools.map((t) => t.name);
  assert.ok(names.includes("smartware_recall"));
  assert.ok(!JSON.stringify(tools.result.tools.find((t) => t.name === "smartware_remember").inputSchema).includes("readers"));
  const w = await rpc(3, "tools/call", { name: "smartware_remember", arguments: { content: "The Lisbon offsite is on 14 November", kind: "event" } });
  assert.equal(w.result.isError, false);
  const r = await rpc(4, "tools/call", { name: "smartware_recall", arguments: { query: "when is the offsite?" } });
  assert.match(r.result.content[0].text, /Lisbon/);
  // safe toolset writes default to the writer only: bob cannot see alice's MCP write
  const rb = await call("POST", "/v1/acme/recall", tokB, { query: "when is the offsite?" });
  assert.ok(!rb.body.items.some((i) => i.text.includes("Lisbon")));
  const uri = `smartware://acme/mem/${w.result.structuredContent.ids[0]}`;
  assert.match((await rpc(5, "resources/read", { uri })).result.contents[0].text, /Lisbon/);
  assert.ok((await rpcFor(tokB)(6, "resources/read", { uri })).error);
  const params = { name: "smartware_remember", arguments: { kind: "procedure", content: "Always include citations." } };
  const ask = await rpc(7, "tools/call", params, forms);
  const retry = { ...params, requestState: ask.result.requestState, inputResponses: accepted };
  assert.equal((await rpcFor(tokB)(8, "tools/call", retry, forms)).result.isError, true);
  assert.equal((await rpc(9, "tools/call", retry, forms)).result.isError, false);
});

test("recall emits a readable MCP URI for a client id with reserved characters", async () => {
  const id = "part/%2F?# café";
  await call("POST", "/v1/acme/remember", tokA, { memories: [{ id, content: "Heliotrope shipment", kind: "event" }] });
  const pack = await call("POST", "/v1/acme/recall", tokA, { query: "Heliotrope shipment" });
  const { ref } = pack.body.items.find(i => i.memory_ids.includes(id));
  assert.equal(ref, `smartware://acme/mem/${encodeURIComponent(id)}`);
  const read = await rpcFor(tokA)(1, "resources/read", { uri: ref });
  assert.equal(JSON.parse(read.result.contents[0].text).id, id);
});

test("MCP subscription acknowledges first and follows HTTP writes", async () => {
  const uri = "smartware://acme/thread/meetings%2Fteam";
  const method = "subscriptions/listen";
  const params = { notifications: { resourceSubscriptions: [uri] } };
  const stream = await fetch(base + "/mcp", { method: "POST", body: JSON.stringify(request("watch", method, params)),
    headers: { ...headers(method, params), "content-type": "application/json", authorization: `Bearer ${tokA}` },
    signal: AbortSignal.timeout(4500) });
  assert.match(stream.headers.get("content-type"), /text\/event-stream/);
  const reader = stream.body.getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data: ")[1]);
  try {
    const ack = await next();
    assert.equal(ack.method, "notifications/subscriptions/acknowledged");
    assert.deepEqual(ack.params.notifications, params.notifications);
    const write = await call("POST", "/v1/acme/remember", tokA, { memories: [{ content: "New agenda", thread: "meetings/team" }] });
    assert.equal(write.status, 200);
    const update = await next();
    assert.equal(update.method, "notifications/resources/updated");
    assert.equal(update.params._meta["io.modelcontextprotocol/subscriptionId"], "watch");
    assert.equal(update.params.uri, uri);
  } finally { await reader.cancel(); }
});

test("MCP stdio discovery, tools and confirmed forget", async () => {
  const p = spawn(process.execPath, [join(import.meta.dirname, "../bin/smartware.js"), "serve", "--memory"],
    { env: { ...process.env, SMARTWARE_PRINCIPAL: "zed", SMARTWARE_TENANT: "t1" }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let buf = "";
  const waiters = [];
  p.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { const l = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); lines.push(l); waiters.splice(0).forEach((w) => w()); }
  });
  const send = (m) => p.stdin.write(JSON.stringify(m) + "\n");
  const wait = async (pred) => { for (;;) { const hit = lines.find(pred); if (hit) return hit; await new Promise((r) => waiters.push(r)); } };
  send(request(1, "server/discover"));
  await wait((l) => l.id === 1);
  send(request(2, "tools/call", { name: "smartware_remember", arguments: { content: "door code is in the vault" } }));
  const id = (await wait((l) => l.id === 2)).result.structuredContent.ids[0];
  const params = { name: "smartware_forget", arguments: { ids: [id] } };
  send(request(3, "tools/call", params, forms));
  const ask = (await wait((l) => l.id === 3)).result;
  assert.equal(ask.inputRequests.confirm.method, "elicitation/create");
  send(request(4, "tools/call", { ...params, requestState: ask.requestState, inputResponses: accepted }, forms));
  p.stdin.end();
  const done = await wait((l) => l.id === 4);
  assert.deepEqual(done.result.structuredContent.affected, [id]);
  p.kill();
});

test("smartware doctor --self reaches L4", async () => {
  const { selfTest, doctor } = await import("../dist/doctor.js");
  await assert.rejects(doctor(["http://example.test/?token=private"], {}), /base URL/);
  await assert.rejects(doctor([base + "?"], {}), /base URL/);
  await assert.rejects(doctor([base], { token: "other=ENV" }), /requires @tenant/);
  await assert.rejects(doctor([base], { token: "alice=A=B" }), /expected --token/);
  const r = await selfTest({ memory: true });
  assert.deepEqual(r.checks.filter((c) => c.status !== "pass").map((c) => c.id), []);
  assert.equal(r.level, "L4");
  const subset = await selfTest({ memory: true, only: "capabilities" });
  assert.deepEqual(subset.checks.map(c => c.id), ["capabilities"]);
  assert.equal(subset.level, null);
  await assert.rejects(selfTest({ memory: true, only: "missing" }), /unknown doctor check/);
});

test("smartware doctor --principals: removal equivalence on real principals", async () => {
  await call("POST", "/v1/acme/remember", tokA, { memories: [
    { content: "Q4 pipeline review: Acme deal at risk over pricing", readers: ["group:sales"], thread: "int-1", seq: 1 },
    { content: "Engineering capacity is tight for the Acme integration", readers: ["group:eng"], thread: "int-1", seq: 2 },
    { content: "All-hands: everyone should read the Acme account plan", readers: null, thread: "int-2", seq: 1 }] });
  const pfile = join(dir, "principals.json");
  writeFileSync(pfile, JSON.stringify({ tenant: "acme", queries: ["what is happening with Acme?", "pricing risk", "integration capacity"],
    principals: [{ name: "alice", token_env: "T_ALICE", id: "alice", groups: ["sales"] }, { name: "bob", token_env: "T_BOB", id: "bob", groups: ["eng"] }] }));
  process.env.T_ALICE = tokA; process.env.T_BOB = tokB; process.env.T_ADMIN = tokStar;
  const { doctor } = await import("../dist/doctor.js");
  const lines = [];
  const orig = process.stdout.write;
  process.stdout.write = function (s) { if (String(s).includes("PASS") || String(s).includes("FAIL") || String(s).includes("equivalence")) { lines.push(String(s)); return true; } return orig.apply(this, arguments); };
  const options = { principals: pfile, admin: "T_ADMIN", "as-of": "2030-01-01T00:00:00Z" };
  const stderr = process.stderr.write;
  try {
    assert.equal(await doctor([base], options), 0, lines.join(""));
    assert.equal(lines.filter((l) => l.includes("PASS")).length, 6);
    // Bob sees engineering records missing from the sales principal's replay.
    process.env.T_ALICE = tokB;
    process.stderr.write = function (s) { lines.push(String(s)); return true; };
    assert.equal(await doctor([base], options), 2);
    assert.match(lines.at(-1), /does not cover every record readable by alice/);
  } finally {
    process.stdout.write = orig;
    process.stderr.write = stderr;
    delete process.env.T_ALICE;
    delete process.env.T_BOB;
    delete process.env.T_ADMIN;
  }
});

test("tenant-free whoami and server-enforced write scopes for connector keys", async () => {
  const w = await call("GET", "/v1/whoami", tokA);
  assert.equal(w.body.tenant, "acme");
  const ks = new KeyStore(keysPath);
  const tokConn = ks.add({ id: "conn-slack", tenant: "acme", groups: [], scopes: ["connectors/slack"] });
  const ok = await call("POST", "/v1/acme/remember", tokConn, { memories: [{ content: "from slack", scope: "connectors/slack/C1" }] });
  assert.equal(ok.status, 200);
  const bad = await call("POST", "/v1/acme/remember", tokConn, { memories: [{ content: "elsewhere", scope: "hr/salaries" }] });
  assert.equal(bad.status, 403);
  const tricky = await call("POST", "/v1/acme/remember", tokConn, { memories: [{ content: "prefix trick", scope: "connectors/slack-evil" }] });
  assert.equal(tricky.status, 403);
  assert.equal(ks.revoke("conn-slack"), 1);
  assert.equal((await call("GET", "/v1/whoami", tokConn)).status, 401);
});

test("the shipped memory policy is served as an MCP prompt", async () => {
  const { readFileSync } = await import("node:fs");
  const pack = readFileSync(new URL("../policy/memory-policy.md", import.meta.url), "utf8");
  const rpc = rpcFor(tokA);
  const list = await rpc(2, "prompts/list", {});
  assert.equal(list.result.prompts[0].name, "memory_policy");
  const got = await rpc(3, "prompts/get", { name: "memory_policy" });
  assert.equal(got.result.messages[0].content.text, pack);
});
