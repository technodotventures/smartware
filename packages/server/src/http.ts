// HTTP gateway: the Smartware HTTP binding (spec §8.2), MCP over Streamable HTTP (spec §8.1) as an OAuth 2.1 resource
// server, health and metrics. Every request authenticates first; the principal comes from the token only.
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes } from "node:crypto";
import { SmartwareError, type Principal, type Service } from "@technodotventures/smartware-core";
import { AuthError, type PrincipalSource } from "./auth.js";
import { McpServer, TOOLS, VERSION_META_KEY, type McpOptions, type Subscription } from "./mcp.js";
import { Log } from "./log.js";

type Json = Record<string, any>;

/** Endpoints can appear in logs, reports and resource metadata. */
export function httpBase(raw: string): string {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error("expected an HTTP(S) base URL without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export interface HttpOptions {
  host: string;
  port: number;
  publicUrl?: string; // e.g. https://memory.example.com (for OAuth metadata); default http://host:port
  authorizationServers?: string[];
  maxBody?: number; // bytes, default 1 MiB (import: 64 MiB)
  rate?: { rps: number; burst: number }; // per principal
  authFailRate?: { rps: number; burst: number }; // per client address, for failed authentication (default 1/s, burst 20)
  allowedOrigins?: string[]; // for browser callers and MCP DNS-rebinding protection
  mcp: McpOptions;
  metricsToken?: string;
}

const ERR_STATUS: Record<string, number> = { unauthorized: 401, forbidden: 403, not_found: 404, version_conflict: 409,
  rate_limited: 429, payload_too_large: 413, unavailable: 503 };

/** Headers that belong to one connection and are never passed on by the forwarding proxy. */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade", "host", "content-length"]);

/** A bounded label for metrics and logs: ids and other caller-chosen path segments become placeholders, so a caller
 * cannot grow the metrics table or put arbitrary text in log labels. */
export function routeTemplate(method: string, parts: string[]): string {
  const p0 = parts[0];
  if (p0 === "v1") {
    if (parts.length === 2 && parts[1] === "whoami") return `${method} /v1/whoami`;
    const verb = parts[2];
    if (verb === undefined) return `${method} /v1`;
    const known = ["capabilities", "whoami", "recall", "remember", "forget", "feedback", "reflect", "profile", "link", "import",
      "memories", "history", "threads", "changes", "audit", "jobs", "export", "edges"];
    if (parts.length > 5 || !known.includes(verb)) return `${method} /v1/:tenant/other`;
    const rest = parts.slice(3).map((x, i) => (i === 0 ? ":id" : ["neighbours", "edges", "history", "approve"].includes(x) ? x : ":x"));
    return `${method} /v1/:tenant/${[verb, ...rest].join("/")}`;
  }
  if (p0 === "mcp" && parts.length === 1) return `${method} /mcp`;
  if (p0 === ".well-known") return `${method} /.well-known`;
  if (["healthz", "readyz", "metrics"].includes(p0 ?? "") && parts.length === 1) return `${method} /${p0}`;
  return `${method} other`;
}

class Bucket {
  tokens: number;
  at = performance.now();
  constructor(readonly rps: number, readonly burst: number) { this.tokens = burst; }
  /** Consume a token and return zero, or the seconds until a token is available. */
  takeOrRetryAfter(): number {
    const now = performance.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rps);
    this.at = now;
    if (this.tokens < 1) return Math.ceil((1 - this.tokens) / this.rps);
    this.tokens -= 1;
    return 0;
  }
}

class Metrics {
  counts = new Map<string, number>();
  latency = new Map<string, number[]>(); // per route: histogram buckets
  static BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, Infinity];
  observe(route: string, status: number, ms: number) {
    const k = `${route}|${status}`;
    this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    let h = this.latency.get(route);
    if (!h) this.latency.set(route, (h = Metrics.BUCKETS.map(() => 0)));
    Metrics.BUCKETS.forEach((b, i) => { if (ms <= b) h![i]!++; });
  }
  render(): string {
    const out = ["# TYPE smartware_requests_total counter"];
    for (const [k, v] of this.counts) { const [r, s] = k.split("|"); out.push(`smartware_requests_total{route="${r}",status="${s}"} ${v}`); }
    out.push("# TYPE smartware_request_ms histogram");
    for (const [r, h] of this.latency) {
      Metrics.BUCKETS.forEach((b, i) => out.push(`smartware_request_ms_bucket{route="${r}",le="${b === Infinity ? "+Inf" : b}"} ${h[i]}`));
    }
    return out.join("\n") + "\n";
  }
}

function mcpName(req: IncomingMessage): string | undefined {
  const name = req.headers["mcp-name"];
  if (typeof name !== "string") return;
  if (!name.startsWith("=?base64?")) return /^[\x20-\x7e]+$/.test(name) ? name : undefined;
  if (!name.endsWith("?=")) return;
  const base64 = name.slice("=?base64?".length, -2);
  const decoded = Buffer.from(base64, "base64").toString("utf8");
  if (Buffer.from(decoded).toString("base64") === base64) return decoded;
}

function ifMatch(req: IncomingMessage): number | undefined {
  const value = req.headers["if-match"];
  if (value === undefined) return;
  const version = Number(/^"([1-9][0-9]*)"$/.exec(value)?.[1]);
  if (!Number.isSafeInteger(version)) throw new SmartwareError("invalid_parameter", "If-Match must be a single strong version ETag");
  return version;
}

// Query strings are part of the verb contract too. Never drop a filter or
// choose between duplicate values (especially a destructive DELETE mode).
function queryParams(url: URL, method: string | undefined, parts: string[]): Record<string, string> {
  const params: Record<string, string> = Object.create(null);
  if (!url.search) return params;
  const verb = parts[2];
  let allowed: string[] = [];
  if (method === "GET" && parts.length === 3) {
    if (verb === "memories") allowed = ["kind", "thread", "scope", "limit", "cursor"];
    if (verb === "history") allowed = ["subject", "predicate"];
    if (verb === "changes") allowed = ["cursor", "limit"];
  } else if (method === "GET" && verb === "memories" && parts.length === 5 && parts[4] === "neighbours") {
    allowed = ["before", "after"];
  } else if (method === "DELETE" && verb === "memories" && parts.length === 4) {
    allowed = ["mode"];
  }
  for (const [name, value] of url.searchParams) {
    if (!allowed.includes(name)) throw new SmartwareError("unsupported_parameter", "unknown query parameter");
    if (name in params) throw new SmartwareError("invalid_parameter", `duplicate query parameter ${name}`);
    params[name] = value;
  }
  return params;
}

function isWrite(req: IncomingMessage, parts: string[]): boolean {
  if (req.method !== "POST") return req.method === "DELETE" || req.method === "PUT";
  if (parts[0] === "mcp") {
    // The gateway verifies both headers against the body before dispatch.
    return req.headers["mcp-method"] === "tools/call" &&
      !TOOLS.some((tool) => tool.name === mcpName(req) && tool.annotations.readOnlyHint);
  }
  return !["recall", "profile"].includes(parts[2] ?? "");
}

export class Gateway {
  readonly server: Server;
  private buckets = new Map<string, Bucket>();
  private nextSweep = 0;
  private failBuckets = new Map<string, Bucket>();
  private streams = new Set<() => void>();
  private approvals = new Map<string, { expires: number; digest: string }>();
  readonly metrics = new Metrics();
  private inflight = 0;
  private closing = false;

  constructor(readonly svc: Service, readonly auth: PrincipalSource, readonly opt: HttpOptions, readonly log: Log) {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.headersTimeout = 30_000;
    this.server.requestTimeout = 120_000;
  }

  listen(): Promise<void> {
    return new Promise((ok, fail) => {
      this.server.once("error", fail);
      this.server.listen(this.opt.port, this.opt.host, () => {
        this.server.off("error", fail);
        ok();
      });
    });
  }

  get url(): string {
    const a = this.server.address();
    const port = typeof a === "object" && a ? a.port : this.opt.port;
    const host = this.opt.host === "0.0.0.0" ? "127.0.0.1" : this.opt.host;
    return this.opt.publicUrl ?? `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const end of this.streams) end();
    await new Promise<void>((ok) => this.server.close(() => ok()));
    const t0 = Date.now();
    while (this.inflight > 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
      "content-length": Buffer.byteLength(data), "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
    res.end(data);
  }

  private cors(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    const allowed = this.opt.allowedOrigins ?? [];
    if (!allowed.includes(origin) && !allowed.includes("*")) return false; // also blocks DNS rebinding against MCP
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-headers", "authorization, content-type, if-match, mcp-method, mcp-name, mcp-protocol-version");
    res.setHeader("access-control-expose-headers", "etag");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    return true;
  }

  private body(req: IncomingMessage, limit: number): Promise<Json> {
    return new Promise((ok, fail) => {
      const chunks: Buffer[] = [];
      let n = 0;
      req.on("data", (c: Buffer) => {
        n += c.length;
        if (n > limit) { req.pause(); req.removeAllListeners("data"); fail(new SmartwareError("payload_too_large", `body over ${limit} bytes`)); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        if (!n) return ok({});
        try { ok(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))); } catch { fail(new SmartwareError("invalid_parameter", "body is not valid JSON")); }
      });
      req.on("error", fail);
    });
  }

  private resourceMetadataUrl() {
    return `${this.url}/.well-known/oauth-protected-resource`;
  }

  private authFail(res: ServerResponse, e: AuthError) {
    this.send(res, e.status, { error: { code: e.status === 403 ? "forbidden" : "unauthorized", message: e.message, details: {} } },
      { "www-authenticate": `Bearer resource_metadata="${this.resourceMetadataUrl()}", error="${e.wwwError}"` });
  }

  private rateDelay(pr: Principal): number {
    const r = this.opt.rate;
    if (!r) return 0;
    const k = `${pr.tenant}\0${pr.id}`;
    let b = this.buckets.get(k);
    if (!b) {
      // Discard only fully replenished buckets so active principals keep their limits.
      if (this.buckets.size >= 10_000 && performance.now() >= this.nextSweep) {
        const now = performance.now();
        this.nextSweep = now + 60_000;
        for (const [id, bucket] of this.buckets) {
          if (now - bucket.at >= 1000 * bucket.burst / bucket.rps) this.buckets.delete(id);
        }
      }
      this.buckets.set(k, (b = new Bucket(r.rps, r.burst)));
    }
    return b.takeOrRetryAfter();
  }

  /** Failed authentication is limited per client address, so a caller without a key cannot hammer token checks. */
  private authFailBucket(req: IncomingMessage): Bucket {
    const r = this.opt.authFailRate ?? { rps: 1, burst: 20 };
    const ip = req.socket.remoteAddress ?? "?";
    let b = this.failBuckets.get(ip);
    if (!b) {
      if (this.failBuckets.size >= 50_000) { // bounded: drop the oldest tenth, not everything
        let n = 5_000;
        for (const k of this.failBuckets.keys()) { this.failBuckets.delete(k); if (--n === 0) break; }
      }
      this.failBuckets.set(ip, (b = new Bucket(r.rps, r.burst)));
    }
    return b;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const t0 = performance.now();
    const rid = "req_" + randomBytes(8).toString("hex");
    let url: URL;
    let parts: string[];
    const target = req.url ?? "/";
    if (!target.startsWith("/") || target.startsWith("//")) { // origin-form only: never an absolute URL or //authority
      this.send(res, 400, { error: { code: "invalid_parameter", message: "request target must be a path", details: {} } });
      this.metrics.observe(`${req.method} other`, 400, performance.now() - t0);
      return;
    }
    try {
      url = new URL(target, "http://x");
      parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      this.send(res, 400, { error: { code: "invalid_parameter", message: "malformed request path", details: {} } });
      this.metrics.observe(`${req.method} other`, 400, performance.now() - t0);
      return;
    }
    const route = routeTemplate(String(req.method), parts);
    let status = 500;
    let pr: Principal | null = null;
    this.inflight++;
    res.setHeader("x-request-id", rid);
    try {
      if (this.closing) { status = 503; return this.send(res, 503, { error: { code: "unavailable", message: "shutting down", details: {} } }); }
      if (!this.cors(req, res)) { status = 403; return this.send(res, 403, { error: { code: "forbidden", message: "origin not allowed", details: {} } }); }
      if (req.method === "OPTIONS") { status = 204; res.writeHead(204); return res.end(); }
      if (url.pathname === "/healthz") { status = 200; return this.send(res, 200, { ok: true }); }
      if (url.pathname === "/readyz") { status = 200; return this.send(res, 200, { ok: true, store: Boolean(this.svc.store) }); }
      if (url.pathname === "/metrics") {
        if (!this.opt.metricsToken || req.headers.authorization !== `Bearer ${this.opt.metricsToken}`) { status = 404; return this.send(res, 404, "not found"); }
        status = 200;
        return this.send(res, 200, this.metrics.render());
      }
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        status = 200;
        return this.send(res, 200, { resource: `${this.url}/mcp`, authorization_servers: this.opt.authorizationServers ?? [],
          bearer_methods_supported: ["header"], scopes_supported: ["smartware:read", "smartware:write"], resource_name: "Smartware memory" });
      }
      const write = isWrite(req, parts);
      const authz = req.headers.authorization;
      try {
        pr = await this.auth.resolve(authz, write);
      } catch (e) {
        if (e instanceof AuthError) {
          // failures are limited per address; a valid token is never refused because others behind the same
          // address failed
          const delay = this.authFailBucket(req).takeOrRetryAfter();
          if (delay) {
            status = 429;
            return this.send(res, 429, { error: { code: "rate_limited", message: "too many failed authentications", details: {} } }, { "retry-after": String(Math.max(5, delay)) });
          }
          status = e.status;
          return this.authFail(res, e);
        }
        throw e;
      }
      const delay = this.rateDelay(pr);
      if (delay) {
        status = 429;
        return this.send(res, 429, { error: { code: "rate_limited", message: "slow down", details: {} } }, { "retry-after": String(delay) });
      }
      // several nodes on one shared store: each tenant is served by the node holding its lease
      if (this.svc.store?.leases && (parts[0] === "mcp" || (parts[0] === "v1" && parts.length >= 3))) {
        const r = await this.svc.route(pr.tenant);
        if (!r.mine) { status = await this.forward(req, res, r.url, rid); return; }
      }
      if (parts[0] === "mcp" && parts.length === 1) { status = await this.mcp(req, res, pr); return; }
      if (parts[0] === "v1") { const r = await this.v1(req, res, url, parts, pr); status = r; return; }
      status = 404;
      this.send(res, 404, { error: { code: "not_found", message: url.pathname, details: {} } });
    } catch (e) {
      if (e instanceof SmartwareError) {
        status = ERR_STATUS[e.code] ?? 400;
        if (e.code === "payload_too_large") { // answer, then drop the connection instead of reading the rest
          res.setHeader("connection", "close");
          res.on("finish", () => req.socket.destroy());
        }
        this.send(res, status, e.toJSON());
      } else {
        status = 500;
        this.log.error("unhandled", { rid, err: String((e as Error)?.stack ?? e) });
        if (!res.headersSent) this.send(res, 500, { error: { code: "internal", message: "internal error", details: { request_id: rid } } });
      }
    } finally {
      this.inflight--;
      const ms = performance.now() - t0;
      this.metrics.observe(route, status, ms);
      this.log.info("request", { rid, method: req.method, route, status, ms: Math.round(ms), tenant: pr?.tenant, principal: pr?.id });
    }
  }

  /** Pass a request on to the node that serves its tenant, streaming both ways (MCP event streams included). The
   * other node authenticates the request itself; the forwarding header only stops a second hop. */
  private forward(req: IncomingMessage, res: ServerResponse, url: string | null, rid: string): Promise<number> {
    const busy = (why: string) => {
      this.send(res, 503, { error: { code: "unavailable", message: why, details: {} } }, { "retry-after": "1" });
      return Promise.resolve(503);
    };
    if (req.headers["x-smartware-forwarded"]) return busy("tenant is moving between nodes; retry");
    if (!url) return busy("tenant is served by another node; retry (or route by tenant)");
    let target: URL;
    try {
      // the node's own origin, with only this request's path and query: nothing the caller sends can change the host
      target = new URL(url);
      if (target.protocol !== "http:" && target.protocol !== "https:") return busy("bad node URL");
      const here = new URL(req.url ?? "/", "http://x");
      target.pathname = here.pathname;
      target.search = here.search;
      target.hash = "";
      target.username = ""; target.password = "";
    } catch { return busy("bad node URL"); }
    const node = this.svc.store!.leases!.node;
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k)) continue;
      headers[k] = v;
    }
    Object.assign(headers, { host: target.host, "x-smartware-forwarded": node, "x-request-id": rid,
      "x-forwarded-for": [req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ") });
    return new Promise<number>((ok) => {
      const up = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method: req.method, headers }, (ur) => {
        const h: Record<string, any> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !HOP_BY_HOP.has(k)) h[k] = v;
        res.writeHead(ur.statusCode ?? 502, h);
        ur.pipe(res);
        ur.on("end", () => ok(ur.statusCode ?? 502));
        ur.on("error", () => { res.destroy(); ok(502); });
      });
      up.on("error", () => {
        if (!res.headersSent) this.send(res, 503, { error: { code: "unavailable", message: "the node serving this tenant did not answer; retry", details: {} } }, { "retry-after": "1" });
        else res.destroy();
        ok(503);
      });
      res.on("close", () => { if (!res.writableEnded) up.destroy(); }); // the caller went away
      req.pipe(up);
    });
  }

  // ------------------------------------------------------------ Smartware HTTP binding
  private async v1(req: IncomingMessage, res: ServerResponse, url: URL, parts: string[], pr: Principal): Promise<number> {
    const q = queryParams(url, req.method, parts);
    const conditional = (req.method === "POST" && parts.length === 3 && parts[2] === "remember") ||
      (req.method === "DELETE" && parts.length === 4 && parts[2] === "memories");
    if (req.headers["if-match"] !== undefined && !conditional) {
      throw new SmartwareError("unsupported_parameter", "If-Match is only supported for remember and memory deletion");
    }
    if (req.method === "GET" && parts.length === 2 && parts[1] === "whoami") { // tenant-free: lets a client discover its tenant
      this.send(res, 200, { id: pr.id, tenant: pr.tenant, groups: [...pr.groups].sort(), tokens: [...pr.tokens()].sort(),
        write_scopes: pr.writeScopes });
      return 200;
    }
    if (parts.length < 3) throw new SmartwareError("not_found", url.pathname);
    if (parts[1] !== pr.tenant) throw new SmartwareError("forbidden", "tenant mismatch");
    const s = this.svc, verb = parts[2]!, m = req.method;
    const ok = (body: Json, headers: Record<string, string> = {}) => { this.send(res, 200, body, headers); return 200; };
    const intQ = (k: string, d: number) => {
      if (q[k] === undefined) return d;
      if (!/^-?\d+$/.test(q[k]!) || !Number.isSafeInteger(Number(q[k]))) throw new SmartwareError("invalid_parameter", `${k} must be an integer`);
      return Number(q[k]);
    };
    if (m === "GET" && verb === "capabilities" && parts.length === 3) return ok(await s.capabilities(pr));
    if (m === "GET" && verb === "whoami" && parts.length === 3) { // extension x-whoami: who the token resolves to
      return ok({ id: pr.id, tenant: pr.tenant, groups: [...pr.groups].sort(), tokens: [...pr.tokens()].sort(), write_scopes: pr.writeScopes });
    }
    if (m === "POST" && parts.length === 3 && ["recall", "remember", "forget", "feedback", "reflect", "profile", "link", "import"].includes(verb)) {
      const body = await this.body(req, verb === "import" ? 64 << 20 : this.opt.maxBody ?? 1 << 20);
      if (body === null || typeof body !== "object" || Array.isArray(body)) throw new SmartwareError("invalid_parameter", "body must be an object");
      const version = verb === "remember" ? ifMatch(req) : undefined;
      if (version !== undefined) {
        if (body.if_version != null && body.if_version !== version) throw new SmartwareError("invalid_parameter", "If-Match disagrees with if_version");
        body.if_version = version;
      }
      const out = verb === "import" ? await s.import(body, pr) : await (s as any)[verb](body, pr);
      return ok(out);
    }
    if (verb === "memories") {
      if (m === "GET" && parts.length === 3) {
        return ok(await s.list({ ...(q.kind !== undefined ? { kinds: q.kind.split(",") } : {}), ...(q.thread !== undefined ? { thread: q.thread } : {}),
          ...(q.scope !== undefined ? { scope: q.scope } : {}), limit: intQ("limit", 100), cursor: intQ("cursor", 0) }, pr));
      }
      const id = parts[3];
      if (id === undefined) throw new SmartwareError("not_found", url.pathname);
      if (m === "GET" && parts.length === 4) {
        const r = await s.get([id], pr);
        if (!r.memories.length) throw new SmartwareError("not_found", id);
        return ok(r.memories[0], { etag: `"${r.memories[0].version}"` });
      }
      if (m === "GET" && parts.length === 5 && parts[4] === "neighbours") return ok(await s.neighbours(id, intQ("before", 2), intQ("after", 2), pr));
      if (m === "GET" && parts.length === 5 && parts[4] === "edges") return ok({ edges: await s.edges(id, pr) });
      if (m === "GET" && parts.length === 5 && parts[4] === "history") {
        const r = await s.get([id], pr);
        if (!r.memories.length || !r.memories[0].claim) throw new SmartwareError("not_found", id);
        return ok(await s.history(r.memories[0].claim.subject, r.memories[0].claim.predicate, pr));
      }
      if (m === "POST" && parts.length === 5 && parts[4] === "approve") {
        const body = await this.body(req, this.opt.maxBody ?? 1 << 20);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new SmartwareError("invalid_parameter", "body must be an object");
        if (Object.keys(body).length) throw new SmartwareError("unsupported_parameter", "approve accepts no fields");
        return ok(await s.approve(id, pr));
      }
      if (m === "DELETE" && parts.length === 4) { // REST-style forget: retract, with If-Match guarding the version
        const ifVersion = ifMatch(req);
        // the version check and the forget run under one lock, so nothing can change the record in between
        return ok(await s.forget({ ids: [id], mode: q.mode ?? "retract" }, pr, ifVersion === undefined ? {} : { ifVersion }));
      }
    }
    if (m === "GET" && verb === "history" && parts.length === 3) {
      if (typeof q.subject !== "string" || typeof q.predicate !== "string") throw new SmartwareError("invalid_parameter", "subject and predicate are required");
      return ok(await s.history(q.subject, q.predicate, pr));
    }
    if (m === "GET" && verb === "threads" && parts.length === 5 && parts[4] === "neighbours") return ok(await s.thread(parts[3], pr));
    if (m === "GET" && verb === "changes" && parts.length === 3) return ok(await s.changes(intQ("cursor", 0), pr, intQ("limit", 500)));
    if (m === "GET" && verb === "audit" && parts.length === 3) return ok(await s.auditLog(pr));
    if (m === "GET" && verb === "jobs" && parts.length === 4) return ok(await s.job(parts[3], pr));
    if (m === "GET" && verb === "export" && parts.length === 3) return ok(await s.export(pr));
    if (m === "DELETE" && verb === "edges" && parts.length === 4) return ok(await s.unlink(parts[3], pr));
    throw new SmartwareError("not_found", url.pathname);
  }

  // ------------------------------------------------------------ MCP Streamable HTTP
  private async mcp(req: IncomingMessage, res: ServerResponse, pr: Principal): Promise<number> {
    if (req.method !== "POST") { this.send(res, 405, "method not allowed", { allow: "POST" }); return 405; }
    const accept = req.headers.accept?.toLowerCase().split(",").map((v) => v.split(";")[0]!.trim());
    if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
      this.send(res, 406, "accept application/json and text/event-stream");
      return 406;
    }
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      this.send(res, 415, "expected application/json");
      return 415;
    }
    const bad = (code: number, message: string, id: unknown = null) => {
      this.send(res, 400, { jsonrpc: "2.0", id, error: { code, message } });
      return 400;
    };
    let msg: Json;
    try { msg = await this.body(req, this.opt.maxBody ?? 1 << 20); }
    catch (e) {
      if (e instanceof SmartwareError && e.code === "invalid_parameter") return bad(-32700, "Parse error");
      throw e;
    }
    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return bad(-32600, "Invalid request");
    const version = req.headers["mcp-protocol-version"];
    const field = msg.method === "resources/read" ? "uri" : ["prompts/get", "tools/call"].includes(msg.method) ? "name" : null;
    if (!version || version !== msg.params?._meta?.[VERSION_META_KEY] || req.headers["mcp-method"] !== msg.method ||
        (field && (typeof msg.params[field] !== "string" || mcpName(req) !== msg.params[field]))) {
      return bad(-32020, "Missing or mismatched MCP headers", msg.id);
    }
    const server = new McpServer(this.svc, pr, this.opt.mcp, this.approvals);
    const out = await server.handle(msg, (sub) => this.stream(req, res, pr, sub));
    if (res.headersSent) return 200;
    if (out === null) { res.writeHead(202); res.end(); return 202; }
    const status = out.error?.code === -32601 ? 404 : out.error?.code === -32603 ? 500 : out.error ? 400 : 200;
    this.send(res, status, out);
    return status;
  }

  private stream(req: IncomingMessage, res: ServerResponse, pr: Principal, sub: Subscription) {
    if (res.destroyed || this.closing) { res.end(); return; }
    const write = (data: Json) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const end = () => {
      this.streams.delete(end);
      clearInterval(timer);
      if (!res.destroyed && !res.writableEnded) { write(sub.complete); res.end(); }
    };
    let polling = false;
    let last = Date.now();
    const timer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const current = await this.auth.resolve(req.headers.authorization, false);
        if (current.tenant !== pr.tenant || current.id !== pr.id || !current.groups.isSupersetOf(pr.groups)) return end();
        for (const update of await sub.poll()) {
          if (res.destroyed || res.writableEnded || !write(update)) return end();
          last = Date.now();
        }
        if (Date.now() - last >= 25_000) {
          if (!res.write(": keepalive\n\n")) return end();
          last = Date.now();
        }
      } catch { end(); }
      finally { polling = false; }
    }, 1000);
    res.once("close", end);
    this.streams.add(end);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    write(sub.acknowledged);
  }
}
