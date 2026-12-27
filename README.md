# Smartware

**A memory protocol for agents and apps.**

Memory that stays current, respects permissions and fits the context window.
Website: [smartware.software](https://smartware.software)

<a href="https://smartware.software"><img src="docs/badges/remembers-dark.svg" alt="Remembers with Smartware" height="28"></a>
<a href="https://loopy.systems"><img src="https://raw.githubusercontent.com/technodotventures/loopy/main/brand/badges/improving-dark.svg" alt="Autonomously improving with Loopy" height="28"></a>

Memory and context for AI agents and SaaS platforms, shipped as a kit: a protocol, a production engine, one server
binary, typed clients, adapters for the memory APIs projects already call, connectors that carry source permissions
into memory, and the tools to prove all of it on your own data.

What makes it different, in one line each:
- **Admissibility before ranking.** Recall over a store returns exactly what it would over the same store with every
  record you cannot read removed: scores, order and text (M67). Hidden records cannot leak through statistics.
- **Time is first class.** Every record has when it was learned, when it happened and when it was valid; `as_of` and
  `known_at` answer "what was true then" and "what did we know then". Newer facts supersede older ones explicitly.
- **Provenance closes access.** A summary of records you cannot read is a record you cannot read.
- **Budgeted, cited context packs**, ranked by a declared, versioned ranker, with `why` for every item.
- **Proof travels with it.** `smartware doctor` checks any endpoint against the spec by MUST id; `smartware eval` re-measures
  recall on your data with your reader.

## Start here (the adoption ladder)

| Rung | Time | What you do | Level |
|---|---|---|---|
| 1. Plug in | 5 minutes | Add `smartware serve` to your MCP client; paste the [memory policy](packages/server/policy/memory-policy.md) | L1 |
| 2. Wire in | 1 hour | Use [@technodotventures/smartware-client](packages/client) or [smartware_client](clients/python), or an [adapter](packages/adapters); map your auth to principals | L2 |
| 3. Govern | 1 day | Turn on [connectors](packages/connectors) so source permissions flow into readers; multi-tenant; audit; `smartware doctor --principals` | L3 |
| 4. Adapt | 1 week | Reflect jobs, feedback, profile budgets, scheduled bundle exports | L4 |

**Run from a checkout** with Bun 1.5 or later. Use the CLI from the repository root.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run build
bun packages/server/bin/smartware.js doctor --self
```

For the commands below, `smartware` means `bun packages/server/bin/smartware.js` or the CLI from a verified release.
For a published version, compare `bun pm view smartware@<version> dist.integrity` with the release's `INTEGRITY`
entry before installing with `bun add --global --ignore-scripts smartware@<version>`. Each release includes
SHA-256 checksums for the packed files and a CycloneDX SBOM.

**Local MCP** requires a client supporting [2026-07-28](spec/Smartware-0.1.md#81-mcp-binding).
Set the absolute path to your checkout in the client configuration.

```json
{ "mcpServers": { "memory": { "command": "bun", "args": ["/path/to/smartware/packages/server/bin/smartware.js", "serve", "--store", "/Users/you/.smartware/smartware.db"],
  "env": { "SMARTWARE_PRINCIPAL": "you", "SMARTWARE_TENANT": "personal" } } } }
```

**Run a local server** for HTTP and Streamable HTTP. In the repository root, create a key for Alice and start
the server in the background. The key file stores only a hash. Keep this terminal open for the example.

```bash
demo_token="$(bun packages/server/bin/smartware.js keys add --keys keys.json --id alice --tenant acme --groups sales)"
bun packages/server/bin/smartware.js serve --http 8787 --keys keys.json --store demo.db &
server_pid=$!
```

**Try the client** by saving this as `example.ts` in the repository root. In an app with the client installed,
import from `@technodotventures/smartware-client` instead.

```ts
import { SmartwareClient } from "./packages/client/dist/index.js";

const memory = new SmartwareClient({ url: "http://127.0.0.1:8787", token: process.env.SMARTWARE_TOKEN });
await memory.remember("Alice prefers oat-milk flat whites", { kind: "preference" });   // private to the writer by default
const pack = await memory.recall("What coffee does Alice like?", { budgetTokens: 1500 });
for (const item of pack.items) console.log(item.text);
```

Once the server is ready, run the example in the same terminal. Then stop the server and export the same store.

```bash
SMARTWARE_TOKEN="$demo_token" bun example.ts
unset demo_token
kill "$server_pid"
wait "$server_pid"
bun packages/server/bin/smartware.js export --store demo.db --tenant acme --out acme.smartware
```

Adapters include LangGraph stores, Vercel AI SDK middleware, Mastra tools and processors, and a Letta importer.
Use `smartware import-from mcp-memory|mem0|letta <file> --store demo.db --tenant acme --as alice` to read another
project's file as data. See [operations](docs/OPERATIONS.md) for production authentication, stores and backups.

## The kit

| Part | Where | What it is |
|---|---|---|
| Spec | [spec/Smartware-0.1.md](spec/Smartware-0.1.md), [spec/MUSTS.md](spec/MUSTS.md) | The protocol; every MUST has a stable id |
| Schema pack | [schema/](schema) | JSON Schemas, OpenAPI 3.1 and MCP tool schemas, generated from one source and drift-tested |
| Engine | [packages/core](packages/core) | TypeScript engine on Bun or Node with built-in SQLite. Zero runtime dependencies |
| Server | [packages/server](packages/server) | `smartware`: serve, doctor, eval, keys, backup, export, import, import-from |
| Clients | [packages/client](packages/client), [clients/python](clients/python) | Typed clients; identity is never an argument |
| Adapters | [packages/adapters](packages/adapters) | tools, mastra, langgraph, ai-sdk; Python: LangGraph, Letta |
| Connectors | [packages/connectors](packages/connectors) | SDK, Markdown vault, Slack, ACL replay test kit |
| Policy pack | [policy/](policy) | Memory instructions for agents, also served as the MCP prompt `memory_policy` |
| Oracle | [smartware/](smartware) | The Python reference engine: the specification the product engine is tested against |
| Benchmark | [bench/](bench), [baselines/](baselines), [results/](results) | Smartware Bench and LLM-free re-implementations of 15 memory systems |

## Verification and published measurements

The linked benchmark reports describe the versions and evaluation settings used for those runs.

- **Parity with the oracle**: 100% identical packs on LoCoMo test (1,152 questions, three ranker configurations) and on
  LongMemEval-S; the oracle's own conformance suite passes against the product engine; one store file is shared by
  both engines with byte-identical exports. [results/PRODUCT_PARITY.md](results/PRODUCT_PARITY.md)
- **Benchmarks**: the product engine reproduces the published results within 0.5 points. On LoCoMo test it is ahead of
  the best of the 15 systems on all 7 headline metrics; on LongMemEval-S (day-precision times) 5 better, 7 level,
  0 worse; in a pre-registered blind QA it was level with or ahead of all 16 systems with two different readers.
  Baselines are LLM-free re-implementations of each project's recall path, not the products themselves; read
  [results/METHODOLOGY.md](results/METHODOLOGY.md) before quoting numbers. [results/RESULTS.md](results/RESULTS.md)
- **Conformance**: `smartware doctor --self` reaches L4 (29 wire-level checks). It is engine-agnostic (the Python oracle also
  reaches L4) and catches deliberate violations (global statistics, ignored parameters).
- **Performance**: [results/PERFORMANCE.md](results/PERFORMANCE.md).
- **Security and supply chain**: [SECURITY.md](SECURITY.md). No lifecycle scripts, no third-party runtime dependencies,
  release gate in CI and as a pre-push hook, tag-only staged publishing with provenance, approved by a maintainer with 2FA.

## Develop

```bash
bun install --frozen-lockfile --ignore-scripts  # Bun 1.5+
python3 -m pip install -r requirements-dev.txt  # Python 3.12+ in a virtual environment
bun run typecheck             # check and build all workspaces
bun run lint                  # Oxlint, warnings fail the build
bun run lint:py               # Ruff
bun test                      # engine, server, clients, adapters and connectors on Bun
bun run test:node             # the same suite on Node 22.13 or later
bun run test:py               # oracle suite, oracle suite against the TS engine, Python client
bun run check:schemas         # verify the wire schemas
bun run check:release         # the release gate
git config core.hooksPath tools/hooks
```

Licensed under Apache-2.0. See LICENSE and NOTICE.

The website lives in [`docs/`](docs/) (`index.html`, served by GitHub Pages); the guides beside it are plain Markdown.
Built by [Techno Ventures](https://techno.ventures).
