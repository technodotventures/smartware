// Release gate (run in CI and before any publish). Fails on:
//   - npm lifecycle scripts in any package (preinstall, install, postinstall, prepare, prepublish, prepublishOnly,
//     preuninstall, uninstall, postuninstall): the July 2026 compromise ran through exactly this path
//   - dependencies outside the allowlist (only @technodotventures/smartware-* at runtime; TypeScript, Oxlint, Zod and Node types for development)
//   - published files outside each package's "files" allowlist, or anything that looks like state or secrets
//   - payload signatures from the 2026 incident (atob(, eval("global., global.<x>='<digits>-, the createRequire
//     prepend followed by an over-long line) and any over-long line in source
//   - credentials in tracked files
// Pass --out <directory> to retain the verified tarballs, CycloneDX SBOM, SHA256SUMS and INTEGRITY.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dirname, "..");
const output = process.argv[2] === "--out" ? resolve(process.argv[3]) : null;
const fails = [];
const fail = (m) => fails.push(m);
const LIFECYCLE = ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack",
  "preuninstall", "uninstall", "postuninstall", "publish", "postpublish", "preprepare", "postprepare"];
const DEV_ALLOW = new Set(["typescript", "@types/node", "oxlint", "zod"]);

const pkgDirs = ["packages/core", "packages/server", "packages/client", "packages/connectors",
  ...readdirSync(join(ROOT, "packages/adapters")).filter((d) => existsSync(join(ROOT, "packages/adapters", d, "package.json"))).map((d) => `packages/adapters/${d}`)];

// ---- packages
const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
for (const k of Object.keys(root.scripts ?? {})) if (LIFECYCLE.includes(k)) fail(`root package.json: lifecycle script "${k}"`);
const expectedDirs = new Set(pkgDirs);
for (const pattern of root.workspaces) {
  for (const path of new Bun.Glob(pattern + "/package.json").scanSync({ cwd: ROOT })) {
    const dir = path.slice(0, -"/package.json".length);
    if (!expectedDirs.delete(dir)) fail(`${dir}: unexpected or duplicate workspace`);
  }
}
for (const dir of expectedDirs) fail(`${dir}: expected workspace is missing`);
for (const d of Object.keys({ ...root.dependencies, ...root.optionalDependencies, ...root.peerDependencies })) fail(`root package.json: runtime dependency ${d}`);
for (const d of Object.keys(root.devDependencies ?? {})) if (!DEV_ALLOW.has(d)) fail(`root package.json: dev dependency ${d} not in the allowlist`);
const components = [];
const workspaces = new Map(pkgDirs.map((dir) => {
  const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
  return [pkg.name, pkg.version];
}));
if (workspaces.size !== pkgDirs.length) fail("duplicate workspace names");
for (const dir of pkgDirs) {
  const p = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
  for (const k of Object.keys(p.scripts ?? {})) if (LIFECYCLE.includes(k)) fail(`${dir}: lifecycle script "${k}"`);
  const deps = { ...p.dependencies, ...p.optionalDependencies };
  for (const [d, version] of Object.entries(deps)) {
    if (workspaces.get(d) !== version || d === p.name) fail(`${dir}: expected an exact local workspace version for ${d}`);
  }
  for (const d of Object.keys(p.peerDependencies ?? {})) {
    if (dir !== "packages/adapters/langgraph" || d !== "@langchain/langgraph-checkpoint") fail(`${dir}: unexpected peer ${d}`);
  }
  for (const d of Object.keys(p.devDependencies ?? {})) if (!DEV_ALLOW.has(d)) fail(`${dir}: dev dependency ${d} not in the allowlist`);
  if (!Array.isArray(p.files)) fail(`${dir}: no "files" allowlist`);
  if (p.license !== "Apache-2.0") fail(`${dir}: licence is ${p.license}`);
  if (p.repository?.url !== "git+https://github.com/technodotventures/smartware.git" || p.repository?.directory !== dir) fail(`${dir}: repository must point at technodotventures/smartware with directory "${dir}" (npm provenance checks it)`);
  const expected = new Set(["package.json", "README.md", "LICENSE"]);
  for (const item of p.files ?? []) {
    if (item === "dist") {
      for (const file of readdirSync(join(ROOT, dir, "src"), { recursive: true })) {
        if (!file.endsWith(".ts")) continue;
        for (const ext of [".js", ".d.ts"]) expected.add("dist/" + file.slice(0, -3) + ext);
      }
    } else if (item === "rankers" && dir === "packages/core") {
      expected.add("rankers/smartware-linear-1.json");
      expected.add("rankers/smartware-rrf-1.json");
    } else if (item === "bin" && dir === "packages/server") expected.add("bin/smartware.js");
    else if (item === "policy" && dir === "packages/server") expected.add("policy/memory-policy.md");
    else if (item === "README.md" || item === "conformance.json") expected.add(item);
    else fail(`${dir}: unrecognized files entry ${item}`);
  }
  for (const entry of [p.main, p.types, ...Object.values(p.bin ?? {})]) {
    if (!expected.has(entry)) fail(`${dir}: missing entry point ${entry}`);
  }
  components.push({ name: p.name, version: p.version, dir, expected, deps: Object.keys(deps) });
}

// ---- payload signatures and over-long lines in source (tracked files)
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter((f) => f && existsSync(join(ROOT, f)));
const SRC = /\.(m?js|cjs|ts|py|sh)$/;
const SIGS = [[/atob\(/, "atob("], [/eval\(\s*["']global\./, 'eval("global.'], [/global\.[a-zA-Z_$]+\s*=\s*['"]\d+-/, "global.<x>='<digits>-"],
  [/global\[['"][^'"]+['"]\]\s*=\s*['"]\d+-\d+/, "global['x']='<id>'"], [/_\$_[0-9a-f]{3,}/, "_$_ marker"], [/eth_getLogs|cloudflare-eth/, "EtherHiding C2 lookup"]];
const ALLOW_SIG = new Set(["tools/release-check.mjs", "tools/hooks/pre-push"]);
for (const f of tracked) {
  if (!SRC.test(f) || ALLOW_SIG.has(f)) continue;
  const text = readFileSync(join(ROOT, f), "utf8");
  const lines = text.split("\n");
  lines.forEach((l, i) => { if (l.length > 1000) fail(`${f}:${i + 1}: line of ${l.length} characters (payloads hide in long lines)`); });
  for (const [rx, name] of SIGS) if (rx.test(text)) fail(`${f}: payload signature ${name}`);
  if (/createRequire\(import\.meta\.url\)/.test(lines.slice(0, 3).join("\n")) && lines.some((l) => l.length > 500)) fail(`${f}: createRequire prepend with a long line`);
  if (/\s{200,}\S/.test(text)) fail(`${f}: a run of 200+ whitespace characters before code (hidden payload pattern)`);
}

// ---- credentials in tracked files
const SECRET = [[/\bsmartware_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/, "Smartware token"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "GitHub token"], [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/, "private key"], [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "AWS key"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/, "GitHub token"], [/\bsk-ant-[A-Za-z0-9_-]{30,}\b/, "Anthropic key"],
  [/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/, "OpenAI key"], [/\bxox[abprs]-[0-9A-Za-z-]{20,}\b/, "Slack token"], [/\bnpm_[A-Za-z0-9]{36}\b/, "npm token"]];
const SECRET_ALLOW = /(^|\/)test(s)?\/|secrets\.ts$|release-check\.mjs$|test_.*\.py$/;
for (const f of tracked) {
  if (SECRET_ALLOW.test(f) || /\.(png|jpg|gz|db|swenc|pkl)$/.test(f)) continue;
  let text;
  try { text = readFileSync(join(ROOT, f), "utf8"); } catch { continue; }
  for (const [rx, name] of SECRET) if (rx.test(text)) fail(`${f}: looks like a ${name}`);
}

function check() {
  if (fails.length) throw new Error("release check FAILED:\n  " + fails.join("\n  "));
}
check();

// Bun normalizes package.json in the archive. Hash exactly what a consumer will receive.
const scratch = mkdtempSync(join(tmpdir(), "smartware-release-"));
try {
  for (const c of components) {
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--destination", scratch], { cwd: join(ROOT, c.dir) });
    c.file = c.name.replace(/^@/, "").replace("/", "-") + `-${c.version}.tgz`;
    c.bytes = readFileSync(join(scratch, c.file));
    c.integrity = "sha512-" + createHash("sha512").update(c.bytes).digest("base64");
    c.files = [];
    const files = await new Bun.Archive(c.bytes).files();
    for (const [path, blob] of files) {
      const f = path.slice("package/".length);
      if (!path.startsWith("package/") || !c.expected.delete(f)) fail(`${c.dir}: unexpected packaged file ${path}`);
      const data = await blob.bytes();
      if (SRC.test(f)) {
        const text = new TextDecoder().decode(data);
        for (const [rx, name] of SIGS) if (rx.test(text)) fail(`${path}: payload signature ${name}`);
      }
      c.files.push({ f, sha: createHash("sha256").update(data).digest("hex") });
    }
    for (const missing of c.expected) fail(`${c.dir}: not packed: ${missing} (run bun run typecheck first)`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
check();

if (output) {
  const tarballs = join(output, "tarballs");
  mkdirSync(tarballs, { recursive: true });
  if (readdirSync(tarballs).length) throw new Error(`expected an empty tarball directory: ${tarballs}`);
  for (const c of components) writeFileSync(join(tarballs, c.file), c.bytes, { flag: "wx" });
  const sbom = { bomFormat: "CycloneDX", specVersion: "1.6", version: 1,
    metadata: { component: { type: "application", name: root.name, version: root.version } },
    components: components.map((c) => ({ type: "library", "bom-ref": c.name, name: c.name, version: c.version,
      purl: `pkg:npm/${c.name.split("/").map(encodeURIComponent).join("/")}@${c.version}`, licenses: [{ license: { id: "Apache-2.0" } }],
      hashes: [{ alg: "SHA-256", content: createHash("sha256").update(c.bytes).digest("hex") }] })),
    dependencies: components.map((c) => ({ ref: c.name, dependsOn: c.deps })) };
  writeFileSync(join(output, "sbom.cdx.json"), JSON.stringify(sbom, null, 1) + "\n");
  writeFileSync(join(output, "INTEGRITY"), components.map((c) => `${c.integrity}  ${c.file}`).join("\n") + "\n");
  writeFileSync(join(output, "SHA256SUMS"), components.flatMap((c) => c.files.map((x) =>
    `${x.sha}  ${c.dir}/${x.f}`)).join("\n") + "\n");
}
console.log(`release check passed: ${components.length} packages, ${components.flatMap((c) => c.files).length} packaged files`);
