// Authentication: the principal always comes from credentials, never from a request body (M56).
//   - API keys: a keys file holds only SHA-256 hashes of tokens (a leaked file does not leak keys).
//   - OIDC / OAuth 2.1 access tokens (JWT): verified against the issuer's JWKS; claims map to a principal.
// MCP over Streamable HTTP acts as an OAuth resource server (RFC 9728 protected-resource metadata).
import { constants, createHash, createPublicKey, randomBytes, verify as cverify, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, renameSync, statSync, rmSync } from "node:fs";
import { Principal } from "@technodotventures/smartware-core";

export class AuthError extends Error {
  constructor(message: string, readonly status = 401, readonly wwwError = "invalid_token") {
    super(message);
  }
}

/** scopes: the scope prefixes the key may write under (absent: anywhere); readOnly: it may write nowhere. */
export interface PrincipalSpec { id: string; groups?: string[]; tenant?: string; scopes?: string[]; readOnly?: boolean }

// ------------------------------------------------------------ API keys
export interface KeyEntry extends PrincipalSpec { hash: string; label?: string; created?: string }

export function hashToken(token: string): string {
  return "sha256:" + createHash("sha256").update(token).digest("hex");
}

export function newToken(): string {
  return "smartware_" + randomBytes(24).toString("base64url");
}

function identifier(v: unknown): v is string {
  return typeof v === "string" && Boolean(v.trim()) && !/\p{Cc}/u.test(v);
}

function validateSpec(spec: PrincipalSpec) {
  if (!identifier(spec.id) || (spec.tenant !== undefined && !identifier(spec.tenant))) throw new Error("invalid principal or tenant");
  for (const entries of [spec.groups, spec.scopes]) {
    if (entries !== undefined && (!Array.isArray(entries) || !entries.every(identifier))) throw new Error("invalid groups or write scopes");
  }
  if (spec.readOnly !== undefined && typeof spec.readOnly !== "boolean") throw new Error("readOnly must be a boolean");
  if (spec.readOnly && spec.scopes?.length) throw new Error("read-only keys cannot grant scopes");
}

function stamp(path: string) {
  const st = statSync(path);
  return `${st.ino}:${st.mtimeMs}:${st.size}`;
}

export class KeyStore {
  private byHash = new Map<string, KeyEntry>();
  private stamp = "";
  private checkedAt = 0;

  constructor(readonly path: string | null) {
    if (path && existsSync(path)) this.load(path);
  }

  private load(path: string) {
    const current = stamp(path);
    if (current === this.stamp) return;
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(raw?.keys)) throw new Error(`${path}: expected a keys array of hashed credentials`);
    const next = new Map<string, KeyEntry>();
    for (const entry of raw.keys as KeyEntry[]) {
      if (typeof entry?.hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(entry.hash)) throw new Error(`${path}: invalid key hash`);
      if (next.has(entry.hash)) throw new Error(`${path}: duplicate key hash`);
      validateSpec(entry);
      next.set(entry.hash, entry);
    }
    this.byHash = next;
    this.stamp = current;
  }

  get size(): number {
    return this.byHash.size;
  }

  resolve(token: string): Principal | null {
    if (this.path && Date.now() - this.checkedAt >= 2000) {
      this.checkedAt = Date.now();
      try { this.load(this.path); }
      catch {
        // A removed or malformed file must not keep revoked credentials live.
        this.byHash.clear();
        this.stamp = "";
      }
    }
    const v = this.byHash.get(hashToken(token));
    return v ? new Principal(v.id, v.groups ?? [], v.tenant ?? "default", v.readOnly ? [] : v.scopes ?? null) : null;
  }

  /** Add a key; returns the new token (shown once, never stored). */
  add(spec: PrincipalSpec & { label?: string }): string {
    validateSpec(spec);
    const token = newToken();
    const e: KeyEntry = { hash: hashToken(token), id: spec.id, groups: [...(spec.groups ?? [])], tenant: spec.tenant ?? "default",
      ...(spec.scopes ? { scopes: [...spec.scopes] } : {}), ...(spec.readOnly ? { readOnly: true } : {}), label: spec.label, created: new Date().toISOString() };
    this.save([...this.list(), e]);
    return token;
  }

  revoke(id: string, label?: string): number {
    const next = this.list().filter((entry) => entry.id !== id || (label !== undefined && entry.label !== label));
    const removed = this.size - next.length;
    if (removed) this.save(next);
    return removed;
  }

  list(): KeyEntry[] {
    return structuredClone([...this.byHash.values()]);
  }

  private save(keys: KeyEntry[]) {
    const path = this.path;
    if (!path) throw new Error("no keys file path");
    const tmp = `${path}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ keys }, null, 1) + "\n", { mode: 0o600, flag: "wx" });
      if ((existsSync(path) ? stamp(path) : "") !== this.stamp) throw new Error("keys changed, retry with the current file");
      renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
    this.load(path);
  }
}

// ------------------------------------------------------------ JWT (OIDC / OAuth access tokens)
export interface OidcConfig {
  issuer: string;
  audience: string | string[];
  jwks?: string; // URL or file path; default <issuer>/.well-known/jwks.json via discovery
  principalClaim?: string; // default "sub"
  groupsClaim?: string; // default "groups"
  tenantClaim?: string; // default "tenant"; falls back to defaultTenant
  writeScopesClaim?: string; // default "smartware_write_scopes": scope prefixes the token may write under
  defaultTenant?: string;
  algorithms?: string[];
  leewaySeconds?: number;
  requiredScopes?: { read?: string; write?: string };
}

interface Jwk { kid?: string; kty: string; alg?: string; use?: string; [k: string]: unknown }

const b64 = (s: string) => Buffer.from(s, "base64url");

export class JwtVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private pending: Promise<void> | null = null;
  readonly algs: Set<string>;

  constructor(readonly cfg: OidcConfig) {
    this.algs = new Set(cfg.algorithms ?? ["RS256", "PS256", "ES256", "EdDSA"]);
  }

  private async jwksUrl(): Promise<string> {
    if (this.cfg.jwks) return this.cfg.jwks;
    const res = await fetch(this.cfg.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration", { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
    const metadata = await res.json() as { issuer: string; jwks_uri: string };
    if (metadata.issuer !== this.cfg.issuer || new URL(metadata.jwks_uri).protocol !== "https:") throw new Error("invalid OIDC discovery metadata");
    return metadata.jwks_uri;
  }

  private async refresh(force = false) {
    if (!force && Date.now() - this.fetchedAt < 10 * 60_000 && this.keys.size) return;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const src = await this.jwksUrl();
      let body;
      if (/^https?:/.test(src)) {
        const response = await fetch(src, { signal: AbortSignal.timeout(10_000), redirect: "error" });
        if (!response.ok) throw new Error(`JWKS returned ${response.status}`);
        body = await response.json();
      } else body = JSON.parse(readFileSync(src, "utf8"));
      const next = new Map<string, KeyObject>();
      for (const jwk of ((body as { keys: Jwk[] }).keys ?? [])) {
        if (jwk.use && jwk.use !== "sig") continue;
        try {
          next.set(jwk.kid ?? `_${next.size}`, createPublicKey({ key: jwk as any, format: "jwk" }));
        } catch { /* skip keys node cannot use */ }
      }
      this.keys = next;
      this.fetchedAt = Date.now();
    })().finally(() => { this.pending = null; });
    return this.pending;
  }

  async verify(token: string): Promise<{ principal: Principal; scopes: Set<string>; claims: Record<string, any> }> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new AuthError("malformed token");
    let header: any, claims: any;
    try {
      header = JSON.parse(b64(parts[0]!).toString("utf8"));
      claims = JSON.parse(b64(parts[1]!).toString("utf8"));
    } catch {
      throw new AuthError("malformed token");
    }
    if (!header || !claims || typeof claims !== "object" || Array.isArray(claims) || typeof header.alg !== "string" ||
        (header.kid !== undefined && typeof header.kid !== "string") || header.crit !== undefined) throw new AuthError("malformed token");
    if (!this.algs.has(header.alg)) throw new AuthError(`algorithm ${header.alg} not allowed`);
    await this.refresh();
    let key = header.kid ? this.keys.get(header.kid) : this.keys.values().next().value;
    if (!key && header.kid) {
      await this.refresh(true); // key rotation
      key = this.keys.get(header.kid);
    }
    if (!key) throw new AuthError("unknown signing key");
    const data = Buffer.from(parts[0] + "." + parts[1]);
    const sig = b64(parts[2]!);
    const alg = header.alg as string;
    let ok = false;
    if ((alg === "RS256" || alg === "PS256") && key.asymmetricKeyType !== "rsa" ||
        alg === "ES256" && key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        alg === "EdDSA" && !["ed25519", "ed448"].includes(key.asymmetricKeyType ?? "")) throw new AuthError("wrong signing key type");
    if (alg === "RS256") ok = cverify("sha256", data, key, sig);
    else if (alg === "PS256") ok = cverify("sha256", data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig);
    else if (alg === "ES256") ok = cverify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig);
    else if (alg === "EdDSA") ok = cverify(null, data, key, sig);
    if (!ok) throw new AuthError("bad signature");
    const now = Math.floor(Date.now() / 1000), leeway = this.cfg.leewaySeconds ?? 60;
    if (claims.iss !== this.cfg.issuer) throw new AuthError("wrong issuer");
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const want = Array.isArray(this.cfg.audience) ? this.cfg.audience : [this.cfg.audience];
    if (!auds.some((a: string) => want.includes(a))) throw new AuthError("token not issued for this resource");
    if (!Number.isFinite(claims.exp) || claims.exp + leeway <= now) throw new AuthError("token expired");
    if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf - leeway > now)) throw new AuthError("token not yet valid");
    const id = claims[this.cfg.principalClaim ?? "sub"];
    if (typeof id !== "string" || !id) throw new AuthError("token has no principal claim");
    const g = claims[this.cfg.groupsClaim ?? "groups"];
    const groups = (Array.isArray(g) ? g : typeof g === "string" ? g.split(/[\s,]+/) : []).filter((x: unknown) => typeof x === "string" && x && x !== "*");
    const tenant = claims[this.cfg.tenantClaim ?? "tenant"] ?? this.cfg.defaultTenant ?? "default";
    const scopes = new Set<string>(typeof claims.scope === "string" ? claims.scope.split(" ") : Array.isArray(claims.scp) ? claims.scp : []);
    const ws = claims[this.cfg.writeScopesClaim ?? "smartware_write_scopes"];
    if (ws !== undefined && (!Array.isArray(ws) || !ws.every(identifier))) throw new AuthError("token has invalid write scopes");
    if (!identifier(id) || !identifier(tenant)) throw new AuthError("token has an invalid principal or tenant");
    return { principal: new Principal(id, groups.filter(identifier), tenant, ws ?? null), scopes, claims };
  }
}

/** Resolves a bearer token to a principal: API key first, then JWT when OIDC is configured. */
export class Authenticator {
  constructor(readonly keys: KeyStore, readonly jwt: JwtVerifier | null, readonly devPrincipal: Principal | null = null) {}

  async resolve(authorization: string | undefined, write: boolean): Promise<Principal> {
    if (!authorization) {
      if (this.devPrincipal) return this.devPrincipal;
      throw new AuthError("missing bearer token");
    }
    const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (!m) throw new AuthError("expected a bearer token");
    const token = m[1]!.trim();
    const p = this.keys.resolve(token);
    if (p) return p;
    if (this.jwt && token.split(".").length === 3) {
      const { principal, scopes } = await this.jwt.verify(token);
      const need = write ? this.jwt.cfg.requiredScopes?.write : this.jwt.cfg.requiredScopes?.read;
      if (need && !scopes.has(need)) throw new AuthError(`token lacks scope ${need}`, 403, "insufficient_scope");
      return principal;
    }
    throw new AuthError("unknown token");
  }
}

/** Anything that turns an Authorization header into a principal (the Authenticator, or a wrapper adding groups). */
export interface PrincipalSource { resolve(authorization: string | undefined, write: boolean): Promise<Principal> }
