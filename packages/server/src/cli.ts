// smartware: one binary for the kit.
//   smartware serve                MCP over stdio (default), for local MCP 2026-07-28 clients
//   smartware serve --http 8787    HTTP binding + MCP Streamable HTTP (OAuth resource server) on one port
//   smartware keys add|list|revoke
//   smartware backup --store <db> --out <file>
//   smartware doctor <url> ...     conformance and integration checks against any endpoint
//   smartware eval ...             re-measure recall on your own data with your own reader
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { chatModelFrom, chooseRanker, listReview, loadEncoder, PgStore, Principal, restoreReview, reviewMemories,
  Service, SqliteStore, type Store } from "@technodotventures/smartware-core";
import { Authenticator, JwtVerifier, KeyStore } from "./auth.js";
import { Gateway, httpBase } from "./http.js";
import { McpServer, type McpOptions, type Subscription, stdioPrincipal } from "./mcp.js";
import { Log } from "./log.js";
import { startReview } from "./review.js";

export const VERSION = "2.0.0";

type Flags = Record<string, string | boolean | string[]>;

export function parseFlags(argv: string[]): { pos: string[]; f: Flags } {
  const pos: string[] = [];
  const f: Flags = Object.create(null);
  const switches = new Set(["dev", "read-only", "no-secret-scan", "no-preload", "preload", "version", "help", "memory",
    "render", "no-audit", "self", "setup", "require-scopes", "include-reasoning", "append-only-events", "apply", "history"]);
  const repeatable = new Set(["groups", "tools", "write-scope", "allowed-origin", "oidc-audience", "token", "only"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const split = a.indexOf("=");
    const k = a.slice(2, split < 0 ? undefined : split);
    if (!k) throw new Error("empty flag");
    const prev = f[k];
    if (prev !== undefined && !repeatable.has(k)) throw new Error(`duplicate flag --${k}`);
    if (switches.has(k)) {
      if (split >= 0) throw new Error(`--${k} does not take a value`);
      f[k] = true;
      continue;
    }
    const next = argv[i + 1];
    const val = split >= 0 ? a.slice(split + 1) : next && !next.startsWith("--") ? argv[++i] : undefined;
    if (!val) throw new Error(`--${k} needs a value`);
    f[k] = prev === undefined ? val : [...(Array.isArray(prev) ? prev : [String(prev)]), val];
  }
  const store = "store node-id node-url lease-s pool";
  const engine = `${store} encoder ranker no-secret-scan`;
  const flags: Record<string, string> = {
    review: `${store} tenant as scope apply history restore`,
    serve: `${engine} memory idle-tenant-s tools default-readers rules extract-model extract-key-env extract-body append-only-events` +
      " review-minutes review-tenant review-as review-scope" +
      (f.http === undefined ? "" : " http host keys oidc-issuer oidc-audience jwks public-url principal-claim groups-claim tenant-claim" +
        " default-tenant require-scopes dev rate membership membership-connector membership-tenant allowed-origin metrics-token-env preload no-preload"),
    keys: pos[1] === "add" ? "keys id tenant groups write-scope read-only label" : pos[1] === "revoke" ? "keys id label tenant" : "keys",
    backup: `${store} out`,
    scrub: store,
    export: `${engine} tenant out render no-audit`,
    import: `${engine} tenant`,
    "import-from": `${engine} tenant as readers include-reasoning`,
    doctor: f.setup ? "setup keys tenant" : f.self ? "self memory only json" : f.principals ? "principals encoder admin as-of" : "tenant token only json",
    eval: "data limit encoder ranker systems k reader reader-key-env judge judge-key-env qa-budget concurrency out",
  };
  const cmd = pos[0] ?? "";
  const allowed = new Set(["help", "version", "log-level", ...(Object.hasOwn(flags, cmd) ? flags[cmd]!.split(" ") : [])]);
  for (const key of Object.keys(f)) if (!allowed.has(key)) throw new Error(`unsupported option --${key} for ${cmd || "smartware"}`);
  for (const key of ["lease-s", "idle-tenant-s", "pool"]) {
    if (f[key] !== undefined && (!Number.isSafeInteger(Number(f[key])) || Number(f[key]) < 1)) {
      throw new Error(`--${key} must be a positive integer`);
    }
  }
  if (cmd === "serve") {
    if (f.memory && f.store) throw new Error("--memory and --store exclude each other");
    if (f.preload && f["no-preload"]) throw new Error("--preload and --no-preload exclude each other");
    if (!f["extract-model"] && (f["extract-key-env"] || f["extract-body"])) throw new Error("extraction options require --extract-model");
    if (!f.membership && (f["membership-tenant"] || f["membership-connector"])) throw new Error("membership options require --membership");
  }
  const arity = cmd === "import-from" ? 3 : cmd === "keys" || cmd === "import" || (cmd === "doctor" && !f.setup && !f.self) ? 2 : 1;
  if (pos.length > arity) throw new Error(`unexpected positional argument to ${cmd}`);
  return { pos, f };
}

const s = (f: Flags, k: string, d?: string): string | undefined => (typeof f[k] === "string" ? (f[k] as string) : d);
const rulesFlag = (f: Flags): "draft" | "user-stated" => {
  const v = s(f, "rules", "draft");
  if (v !== "draft" && v !== "user-stated") throw new Error("--rules must be draft or user-stated");
  return v;
};
function list(f: Flags, key: string): string[] {
  const value = f[key];
  if (value === undefined) return [];
  const entries = (Array.isArray(value) ? value : [String(value)]).flatMap(v => v.split(",").map(part => part.trim()));
  if (entries.includes("")) throw new Error(`--${key} contains an empty entry`);
  return entries;
}

function defaultStore(): string {
  return process.env.SMARTWARE_STORE ?? join(homedir(), ".smartware", "smartware.db");
}

// Opening a missing SQLite file would silently create an empty snapshot source.
function requireSnapshotSource(f: Flags) {
  const spec = s(f, "store", defaultStore())!;
  if (!/^postgres(ql)?:\/\//.test(spec) && !existsSync(resolve(spec))) throw new Error(`${resolve(spec)} does not exist`);
}

function buildService(f: Flags, log: Log): Service {
  const encSpec = s(f, "encoder", process.env.SMARTWARE_ENCODER ?? "hashing");
  const enc = loadEncoder(encSpec);
  const { name, params, notes } = chooseRanker(s(f, "ranker", process.env.SMARTWARE_RANKER ?? "auto"), enc.name);
  for (const n of notes) log.warn(n);
  // the Model port for extraction: the key comes from an environment variable, never a flag (flags show in ps)
  const spec = s(f, "extract-model");
  const keyEnv = s(f, "extract-key-env", "SMARTWARE_MODEL_KEY")!;
  const extra = s(f, "extract-body");
  let extraBody: Record<string, unknown> | undefined;
  if (extra) {
    try { extraBody = JSON.parse(extra); } catch { throw new Error("--extract-body must be a JSON object"); }
    if (!extraBody || typeof extraBody !== "object" || Array.isArray(extraBody)) throw new Error("--extract-body must be a JSON object");
  }
  const model = spec ? chatModelFrom(spec, process.env[keyEnv], extraBody) : undefined;
  return new Service(enc, { params, store: openStore(f), rankerName: name, notes, secretScan: f["no-secret-scan"] !== true,
    appendOnlyEvents: f["append-only-events"] === true,
    idleTenantMs: f["idle-tenant-s"] !== undefined ? Number(f["idle-tenant-s"]) * 1000 : undefined, ...(model ? { model } : {}) });
}

/** --store is a SQLite file path (default ~/.smartware/smartware.db) or a postgres:// URL (several nodes may share it). The
 * password is best given as PGPASSWORD rather than in the URL, so it does not show in process listings. */
export function openStore(f: Flags): Store | null {
  if (f["memory"] === true) return null;
  const spec = s(f, "store", defaultStore())!;
  if (/^postgres(ql)?:\/\//.test(spec)) {
    return new PgStore(spec, { nodeId: s(f, "node-id", process.env.SMARTWARE_NODE_ID), nodeUrl: s(f, "node-url", process.env.SMARTWARE_NODE_URL) ?? null,
      leaseMs: f["lease-s"] !== undefined ? Number(f["lease-s"]) * 1000 : undefined, poolSize: f["pool"] !== undefined ? Number(f["pool"]) : undefined });
  }
  return new SqliteStore(resolve(spec));
}

function mcpOptions(f: Flags): McpOptions {
  const toolsets = list(f, "tools");
  if (toolsets.some((set) => set !== "safe" && set !== "full")) throw new Error("--tools must be safe or full");
  const readers = s(f, "default-readers", "self");
  return { toolsets: toolsets.length ? toolsets : ["safe"], rules: rulesFlag(f),
    defaultReaders: readers === "self" || readers === "tenant" ? readers : list(f, "default-readers") };
}

async function serveStdio(svc: Service, f: Flags, log: Log, stopReview: () => Promise<void>) {
  const pr = stdioPrincipal(process.env);
  const out = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
  const server = new McpServer(svc, pr, mcpOptions(f));
  const subscriptions = new Map<string | number, Subscription>();
  log.info("smartware mcp stdio ready", { tenant: pr.tenant, principal: pr.id, store: svc.store?.location ?? "(memory)" });
  try {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      if (msg?.jsonrpc === "2.0" && msg.method === "notifications/cancelled" && msg.id === undefined) {
        subscriptions.delete(msg.params?.requestId);
        continue;
      }
      const response = await server.handle(msg, (sub) => {
        subscriptions.set(sub.id, sub);
        out(sub.acknowledged);
      });
      if (response) out(response);
      for (const sub of subscriptions.values()) for (const update of await sub.poll()) out(update);
    }
    for (const sub of subscriptions.values()) out(sub.complete);
  } finally {
    await stopReview();
    await svc.close();
  }
}

async function serveHttp(svc: Service, f: Flags, log: Log, stopReview: () => Promise<void>) {
  const keys = new KeyStore(s(f, "keys", process.env.SMARTWARE_KEYS) ?? null);
  const issuer = s(f, "oidc-issuer", process.env.SMARTWARE_OIDC_ISSUER);
  const port = Number(f.http);
  if (!/^\d+$/.test(String(f.http)) || !Number.isInteger(port) || port > 65535) throw new Error("invalid HTTP port");
  const host = s(f, "host", "127.0.0.1")!;
  const configuredUrl = s(f, "public-url", process.env.SMARTWARE_PUBLIC_URL);
  const publicUrl = configuredUrl ? httpBase(configuredUrl) : undefined;
  const audience = list(f, "oidc-audience");
  const localHost = host.includes(":") ? `[${host}]` : host;
  const jwt = issuer ? new JwtVerifier({ issuer, audience: audience.length ? audience : [`${publicUrl ?? `http://${localHost}:${port}`}/mcp`],
    jwks: s(f, "jwks"), principalClaim: s(f, "principal-claim"), groupsClaim: s(f, "groups-claim"), tenantClaim: s(f, "tenant-claim"),
    defaultTenant: s(f, "default-tenant"), requiredScopes: f["require-scopes"] ? { read: "smartware:read", write: "smartware:write" } : undefined }) : null;
  let dev: Principal | null = null;
  if (f["dev"]) {
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") throw new Error("--dev (no authentication) is only allowed on localhost");
    dev = stdioPrincipal(process.env);
    log.warn("dev mode: requests without a token act as the local principal", { principal: dev.id, tenant: dev.tenant });
  }
  if (!keys.size && !jwt && !dev) throw new Error("no way to authenticate: pass --keys <file>, --oidc-issuer <url>, or --dev on localhost");
  const rate = s(f, "rate", "50:100")!.split(":").map(Number);
  if (rate.length !== 2 || !rate.every(Number.isFinite) || rate[0]! <= 0 || rate[1]! < 1) throw new Error("--rate must be positive rps:burst");
  let auth: import("./auth.js").PrincipalSource = new Authenticator(keys, jwt, dev);
  const membership = s(f, "membership");
  if (membership) {
    // optional: groups from a connector's membership file (e.g. Slack channel:<id> per channel). Only namespaced
    // groups the file may grant are added; never "*" or admin.
    let mod: any;
    try { mod = await import("@technodotventures/smartware-connectors" as string); } catch { throw new Error("--membership needs the @technodotventures/smartware-connectors package installed"); }
    auth = mod.withMembership(auth, mod.slackPrincipalResolver({ membershipPath: resolve(membership), connector: s(f, "membership-connector", "slack"),
      tenant: s(f, "membership-tenant") }));
    log.info("membership groups enabled", { file: resolve(membership) });
  }
  const gw = new Gateway(svc, auth, {
    host, port, publicUrl, authorizationServers: issuer ? [issuer] : [], rate: { rps: rate[0]!, burst: rate[1]! },
    allowedOrigins: list(f, "allowed-origin"), metricsToken: process.env[s(f, "metrics-token-env", "SMARTWARE_METRICS_TOKEN")!],
    mcp: mcpOptions(f),
  }, log);
  await gw.listen();
  const shared = svc.store?.leases;
  if (shared && !shared.url) {
    log.warn("shared store without --node-url: other nodes answer 503 for tenants this node holds; set --node-url to the URL other nodes can reach this one on, or route requests by tenant");
  }
  // with a shared store, tenants are taken on first use, so they spread across nodes instead of all landing on the first
  if (f["no-preload"] !== true && (!shared || f["preload"] === true)) {
    // warm every tenant's index in the background so the first recall after a restart is fast
    void svc.preload((t, ms) => log.info("tenant warmed", { tenant: t, ms })).catch((e) => log.warn("preload failed", { err: String(e) }));
  }
  log.info("smartware http ready", { url: gw.url, mcp: `${gw.url}/mcp`, store: svc.store?.location ?? "(memory)", auth: [keys.size ? "keys" : "", jwt ? "oidc" : "", dev ? "dev" : ""].filter(Boolean) });
  const stop = async () => {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    log.info("shutting down");
    await gw.close();
    await stopReview();
    await svc.close();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

const HELP = `smartware ${VERSION}: the Smartware memory kit

  smartware serve [--store <db>] [--encoder hashing|sif:<file.swenc>|openai:<model>:<dim>] [--ranker auto|smartware-linear-1|smartware-rrf-1]
            [--tools safe|full,...] [--default-readers self|tenant|<tokens>] [--rules draft|user-stated] [--append-only-events]
            [--review-minutes <n> --review-tenant <tenant> --review-as <principal> [--review-scope <path>]]
            [--extract-model openai:<model>@<base-url> [--extract-key-env SMARTWARE_MODEL_KEY] [--extract-body '<json>']]
      MCP over stdio. Principal from SMARTWARE_PRINCIPAL / SMARTWARE_GROUPS / SMARTWARE_TENANT.

  smartware serve --http <port> [--host 127.0.0.1] [--keys <keys.json>] [--oidc-issuer <url> --oidc-audience <aud> --jwks <url|file>]
            [--public-url <url>] [--allowed-origin <origin>] [--rate rps:burst] [--dev]
            [--membership <connector-membership.json> [--membership-connector slack] [--membership-tenant <t>]]
            [--no-preload] [--log-level debug|info|warn|error]   (metrics at /metrics with SMARTWARE_METRICS_TOKEN)
      --store is a SQLite file or a postgres:// URL (password in PGPASSWORD; sslmode=verify-full recommended). Several
      nodes may share one Postgres store: each tenant is served by one node at a time, which holds its lease, and other
      nodes forward to it. Multi-node flags: --node-url <url other nodes reach this one on> [--node-id <id>]
      [--lease-s 30] [--idle-tenant-s 600] [--pool 4] [--preload]
      Smartware HTTP binding at /v1/<tenant>/... and MCP Streamable HTTP at /mcp, on one port.

  smartware review --tenant <tenant> --as <principal> [--store <db>] [--scope <path>] [--apply | --history | --restore <id>]
      Preview by default. Apply to merge duplicates, trim repeated lines and link related notes. Undo lasts up to 30 days.
  smartware keys add --keys <keys.json> --id <principal> --tenant <tenant> [--groups a,b] [--write-scope <prefix> | --read-only] [--label <name>]
  smartware keys list --keys <keys.json>
  smartware keys revoke --keys <keys.json> --id <principal> [--tenant <tenant>] [--label <name>]
  smartware backup [--store <db>|postgres://...] --out <file.db>      a consistent SQLite copy (also from Postgres)
  smartware scrub [--store <db>|postgres://...]              rewrite the store without anything deleted (needed on Postgres
      after a purge; locks each table while it runs)
  smartware export [--store <db>] --tenant <t> --out <bundle.smartware|dir> [--render] [--no-audit]
      A lossless bundle (spec 8.3): manifest.json with hashes, memories.jsonl, edges.jsonl, audit.jsonl, render/ Markdown.
  smartware import <bundle.smartware|dir> [--store <db>] --tenant <t>
      Restores a bundle into a tenant (as its administrator); hashes are checked first; colliding ids are remapped.
  smartware import-from mcp-memory|mem0|letta <file> [--store <db>] --tenant <t> --as <principal> [--readers self|tenant|<tokens>] [--include-reasoning]
      Reads another project's memory file as data and writes it as Smartware records owned by --as (readable by them only,
      unless --readers says otherwise). Running it twice writes nothing new.
  smartware doctor --setup [--keys <file>] [--tenant <scratch-tenant>]
  smartware doctor --self                                   run every conformance check against a scratch in-process server
  smartware doctor <url> --tenant <t> --token alice=ENV_A --token bob=ENV_B --token admin=ENV_C --token auditor=ENV_D
             [--token other=ENV_E@<other-tenant>] [--only L1,L2,...|<check ids>] [--json report.json]
  smartware doctor <url> --principals <principals.json> --admin <ENV> [--as-of <iso>] [--encoder <spec>]
  smartware eval --data <set.swbench.jsonl> [--systems smartware,bm25,dense] [--encoder ...] [--reader openai:<model>@<url>|anthropic:<model>]
           [--reader-key-env SMARTWARE_EVAL_KEY] [--judge ...] [--qa-budget 2000] [--concurrency 8] [--limit N] [--out <dir>]     (docs/EVAL.md)
`;

export async function main(argv: string[]) {
  const { pos, f } = parseFlags(argv);
  const cmd = pos[0];
  const level = s(f, "log-level", process.env.SMARTWARE_LOG ?? "info");
  if (level !== "debug" && level !== "info" && level !== "warn" && level !== "error" && level !== "silent") throw new Error("invalid log level");
  const log = new Log(level);
  if (cmd === "version" || f.version) { process.stdout.write(VERSION + "\n"); return; }
  if (!cmd || cmd === "help" || f.help) { process.stdout.write(HELP); return; }
  if (cmd === "review") {
    const tenant = s(f, "tenant"), id = s(f, "as"), scope = s(f, "scope");
    if (!tenant || !id) throw new Error("review needs --tenant and --as");
    if ([f.apply, f.history, f.restore].filter(Boolean).length > 1) {
      throw new Error("choose one of --apply, --history or --restore <id>");
    }
    // Review reads and edits records directly. It never needs the configured embedding provider,
    // and opening a store for a preview must not reset the encoder used by the serving process.
    const store = openStore(f);
    let svc: Service | undefined;
    try {
      svc = new Service(loadEncoder("hashing"), { store, encoderName: (await store?.meta())?.encoder });
      const pr = new Principal(id, [], tenant);
      const result = f.restore ? await restoreReview(svc, pr, { id: s(f, "restore")!, scope })
        : f.history ? await listReview(svc, pr, { scope })
        : await reviewMemories(svc, pr, { scope, dryRun: !f.apply });
      process.stdout.write(JSON.stringify(result) + "\n");
    } finally {
      if (svc) await svc.close();
      else await store?.close();
    }
    return;
  }
  if (cmd === "serve") {
    const minutes = Number(f["review-minutes"]);
    const tenant = s(f, "review-tenant"), id = s(f, "review-as");
    if (Object.keys(f).some(k => k.startsWith("review-")) &&
        (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 35_791 || !tenant || !id)) {
      throw new Error("background review needs --review-minutes (1–35791), --review-tenant and --review-as");
    }
    const svc = buildService(f, log);
    let stopReview = async () => {};
    try {
      await svc.ready();
      for (const n of svc.notes) if (n.startsWith("encoder changed")) log.warn(n);
      if (tenant && id) stopReview = startReview(svc, new Principal(id, [], tenant), s(f, "review-scope"), minutes * 60_000, log);
      if (f.http !== undefined) await serveHttp(svc, f, log, stopReview);
      else await serveStdio(svc, f, log, stopReview);
    } catch (e) {
      await stopReview();
      await svc.close();
      throw e;
    }
    return;
  }
  if (cmd === "keys") {
    const path = s(f, "keys", process.env.SMARTWARE_KEYS);
    if (!path) throw new Error("--keys <file> is required");
    const ks = new KeyStore(path);
    const sub = pos[1];
    if (sub === "add") {
      const id = s(f, "id");
      if (!id) throw new Error("--id is required");
      if (f["read-only"] === true && list(f, "write-scope").length) throw new Error("--read-only and --write-scope exclude each other");
      const token = ks.add({ id, tenant: s(f, "tenant", "default"), groups: list(f, "groups"), scopes: f["write-scope"] === undefined ? undefined : list(f, "write-scope"), readOnly: f["read-only"] === true, label: s(f, "label") });
      process.stdout.write(`${token}\n`);
      process.stderr.write("This token is shown once. Only its hash is stored. Keep it in a secret manager, not in code.\n");
    } else if (sub === "list") {
      for (const k of ks.list()) process.stdout.write(`${k.id}\t${k.tenant}\t${(k.groups ?? []).join(",")}\t${k.label ?? ""}\t${k.created ?? ""}\n`);
    } else if (sub === "revoke") {
      const id = s(f, "id");
      if (!id) throw new Error("--id is required");
      process.stdout.write(`revoked ${ks.revoke(id, s(f, "label"), s(f, "tenant"))}\n`);
    } else throw new Error("keys: add | list | revoke");
    return;
  }
  if (cmd === "backup") {
    const out = s(f, "out");
    if (!out) throw new Error("--out is required");
    requireSnapshotSource(f);
    if (existsSync(resolve(out))) throw new Error(`${resolve(out)} exists; choose a new file`);
    const store = openStore(f)!;
    try {
      await store.backupTo!(resolve(out));
    } finally { await store.close(); }
    process.stdout.write(`backed up ${store.location} to ${resolve(out)} (a SQLite file any smartware can open)\n`);
    return;
  }
  if (cmd === "scrub") {
    requireSnapshotSource(f);
    const store = openStore(f)!;
    let done: boolean;
    try { done = await store.scrub(); } finally { await store.close(); }
    if (!done) throw new Error("some deleted content may still be there, because something else has the store open or a transaction running; run this again when that ends");
    process.stdout.write(`rewrote ${store.location} without its deleted content\n`);
    return;
  }
  if (cmd === "export") {
    const tenant = s(f, "tenant"), out = s(f, "out");
    if (!tenant || !out) throw new Error("--tenant and --out are required");
    requireSnapshotSource(f);
    const svc = buildService(f, log);
    try {
      const { exportBundle, writeBundleFiles } = await import("./bundle.js");
      const files = await exportBundle(svc, tenant, { render: f.render === true, audit: f["no-audit"] !== true });
      const path = writeBundleFiles(out, files);
      const { memories, edges, tombstones } = JSON.parse(files.get("manifest.json")!.toString("utf8")).counts;
      const count = (n: number, unit: string, plural = unit + "s") => `${n} ${n === 1 ? unit : plural}`;
      const summary = [count(memories, "memory", "memories"), count(edges, "edge"), count(tombstones, "tombstone")];
      process.stdout.write(`exported ${summary.join(", ")} for tenant ${tenant} to ${path}\n`);
    } finally { await svc.close(); }
    return;
  }
  if (cmd === "import") {
    const tenant = s(f, "tenant"), src = pos[1];
    if (!tenant || !src) throw new Error("usage: smartware import <bundle> --tenant <t>");
    const svc = buildService(f, log);
    try {
      const { importBundle, readBundleFiles } = await import("./bundle.js");
      const out = await importBundle(svc, tenant, readBundleFiles(src));
      process.stdout.write(JSON.stringify(out) + "\n");
    } finally { await svc.close(); }
    return;
  }
  if (cmd === "import-from") {
    const format = pos[1], src = pos[2], tenant = s(f, "tenant"), as = s(f, "as");
    if (!format || !src || !tenant || !as) throw new Error("usage: smartware import-from mcp-memory|mem0|letta <file> --tenant <t> --as <principal>");
    const { readFileSync, statSync } = await import("node:fs");
    const file = statSync(src);
    if (!file.isFile()) throw new Error("import-from needs a regular file");
    if (file.size > 512 << 20) throw new Error("file is over 512 MiB");
    const rd = s(f, "readers", "self");
    const readers = rd === "self" ? undefined : rd === "tenant" ? null : list(f, "readers");
    const svc = buildService(f, log);
    try {
      const { importFrom } = await import("./importers.js");
      const out = await importFrom(format, svc, new Principal(as, [], tenant), new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(src)), { readers, includeReasoning: f["include-reasoning"] === true });
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    } finally { await svc.close(); }
    return;
  }
  if (cmd === "doctor") { const { doctor } = await import("./doctor.js"); process.exitCode = await doctor(pos.slice(1), f); return; }
  if (cmd === "eval") { const { evalCmd } = await import("./eval.js"); process.exitCode = await evalCmd(f); return; }
  throw new Error(`unknown command ${cmd}; try smartware help`);
}
