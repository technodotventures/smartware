// Shared set-up for the consumer checks: the shipped command line, started the way a hosted product starts it,
// and a small HTTP client that signs its own short-lived tokens. Synthetic data only.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const BIN = join(import.meta.dirname, "..", "..", "packages", "server", "bin", "smartware.js");
const ISSUER = "host-app", AUDIENCE = "host-app-memory", KID = "host-key-1";

/** A host application's signing key. The server only ever sees the public half. */
export function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: KID, use: "sig", alg: "ES256" }] };
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  /** A 60-second ES256 token for one person and exactly the groups this request may read. */
  const token = ({ sub, tenant, groups }, claims = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const head = part({ alg: "ES256", typ: "JWT", kid: KID });
    const body = part({ iss: ISSUER, aud: AUDIENCE, sub, tenant, groups, iat: now, nbf: now - 5, exp: now + 60, ...claims });
    const signature = sign("sha256", Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
    return `${head}.${body}.${signature.toString("base64url")}`;
  };
  return { jwks, token };
}

/** Start `smartware serve --http` on a free port with OIDC sign-in, and stop it after the test. */
export async function startServer(context, { extra = [], keys = signer() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "smartware-consumer-"));
  const jwks = join(dir, "jwks.json");
  writeFileSync(jwks, JSON.stringify(keys.jwks));
  const store = join(dir, "smartware.db");
  let child;
  const start = async () => {
    child = spawn(process.execPath, [BIN, "serve", "--http", "0", "--host", "127.0.0.1", "--store", store,
      "--oidc-issuer", ISSUER, "--oidc-audience", AUDIENCE, "--jwks", jwks, ...extra], { stdio: ["ignore", "ignore", "pipe"] });
    const lines = createInterface({ input: child.stderr });
    const log = [];
    return await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`server did not start:\n${log.join("\n")}`)), 20_000);
      child.once("exit", (code) => { clearTimeout(timer); fail(new Error(`server exited with ${code}:\n${log.join("\n")}`)); });
      lines.on("line", (line) => {
        log.push(line);
        let entry;
        try { entry = JSON.parse(line); } catch { return; }
        if (entry.msg === "smartware http ready") { clearTimeout(timer); ok(entry.url); }
      });
    });
  };
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.removeAllListeners("exit");
    const gone = new Promise((ok) => child.once("exit", ok));
    child.kill("SIGTERM");
    await gone;
  };
  context.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const server = { url: await start(), keys, restart: async () => { await stop(); server.url = await start(); } };
  return server;
}

/** One request as `who`. Like a production client: a 2-second limit, and a non-JSON answer reads as null. */
export async function call(server, who, method, path, body, { token, headers = {} } = {}) {
  const response = await fetch(`${server.url}/v1/${encodeURIComponent(who.tenant)}${path}`, {
    method,
    headers: { authorization: `Bearer ${token ?? server.keys.token(who)}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(2_000),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* the status still says what happened */ }
  return { status: response.status, body: json, headers: response.headers };
}

export const newTenant = (label = "ws") => `host:${label}:${randomBytes(4).toString("hex")}`;
