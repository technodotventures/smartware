<p align="center">
  <a href="https://smartware.software"><img src="https://raw.githubusercontent.com/technodotventures/.github/main/profile/cards/smartware.png" width="560" alt="Smartware: memory for AI agents"></a>
</p>

<h1 align="center">Smartware</h1>

<p align="center"><b>Memory for AI agents that stays current, respects permissions and fits the context window.</b></p>

<p align="center">
  <a href="https://smartware.software">Website</a> ·
  <a href="docs/QUICKSTART.md">Quick start</a> ·
  <a href="spec/Smartware-0.1.md">Spec</a> ·
  <a href="docs/OPERATIONS.md">Run it in production</a> ·
  <a href="results/RESULTS.md">Benchmarks</a>
</p>

<p align="center">
  <a href="https://smartware.software"><img src="docs/badges/remembers-dark.svg" alt="Remembers with Smartware" height="28"></a>
  <a href="https://loopy.systems"><img src="https://raw.githubusercontent.com/technodotventures/loopy/main/brand/badges/improving-dark.svg" alt="Autonomously improving with Loopy" height="28"></a>
</p>

Smartware is an open protocol and a working kit: a memory engine and server, typed clients, adapters for popular agent frameworks, and tools that check it all on your own data.

- **Hidden records stay hidden.** Recall returns exactly what it would if the records you can't read didn't exist, including scores and order.
- **It knows about time.** Ask what was true on a date, or what you knew back then. Newer facts replace older ones explicitly.
- **Every answer has a source.** Each item says why it was picked. A summary of records you can't read is also a record you can't read.
- **It fits your budget.** Ask for 1,500 tokens and get the best context that fits.

<a name="start-here-the-adoption-ladder"></a>

## Quick start

You need [Bun](https://bun.sh) 1.5 or later.

```bash
git clone https://github.com/technodotventures/smartware.git && cd smartware
bun install --frozen-lockfile --ignore-scripts
bun run build
bun packages/server/bin/smartware.js doctor --self
```

`doctor` starts a server, checks it against the spec and should end with `level reached: L4`.

To give an MCP client memory, add this to its configuration with your own paths. The client must support [MCP 2026-07-28](spec/Smartware-0.1.md#81-mcp-binding).

```json
{
  "mcpServers": {
    "memory": {
      "command": "bun",
      "args": ["/path/to/smartware/packages/server/bin/smartware.js", "serve", "--store", "/Users/you/.smartware/smartware.db"],
      "env": { "SMARTWARE_PRINCIPAL": "you", "SMARTWARE_TENANT": "personal" }
    }
  }
}
```

Next, [call it from TypeScript](docs/QUICKSTART.md#call-it-from-typescript) or [import memory from another tool](docs/QUICKSTART.md#move-your-data-in-and-out).

> [!NOTE]
> Version 2 isn't on npm yet. The `smartware` package there is 0.8, the [original implementation](https://github.com/technodotventures/smartware-legacy). See [how to move from 0.8](docs/MIGRATING-FROM-0.8.md).

## Adopt it in steps

| Step | Takes about | What you do |
| --- | --- | --- |
| 1. Plug in | 5 minutes | Add the server to your MCP client and paste in the [memory policy](packages/server/policy/memory-policy.md) |
| 2. Wire in | 1 hour | Use a [TypeScript](packages/client) or [Python](clients/python) client, or an [adapter](packages/adapters), and map your sign-in to principals |
| 3. Govern | 1 day | Turn on [connectors](packages/connectors), so permissions in Slack or a Markdown vault carry over to memory |
| 4. Adapt | 1 week | Add reflection jobs, feedback, budgets for each profile and scheduled exports |

## What's inside

| Part | What it is |
| --- | --- |
| [Spec](spec/Smartware-0.1.md) and [schemas](schema) | The protocol. Every requirement has a [stable ID](spec/MUSTS.md) |
| [Engine](packages/core) and [server](packages/server) | TypeScript on Bun or Node with built-in SQLite, and no third-party runtime dependencies |
| [Clients](packages/client) and [adapters](packages/adapters) | TypeScript and Python clients. Adapters for LangGraph, the Vercel AI SDK, Mastra and Letta |
| [Connectors](packages/connectors) | Slack, Markdown vaults and an SDK for your own |
| [Reference engine](smartware) | The Python version that the main engine is tested against |
| [Benchmark](bench) | Smartware Bench, with [baselines](baselines) that re-create the recall of 15 memory systems |

## How it measures up

- **LoCoMo:** ahead of the best of the 15 baselines on all 7 headline metrics.
- **LongMemEval-S:** better on 5 metrics, level on 7 and worse on none.
- **Blind question answering:** level with or ahead of all 16 systems, with two different readers.

The baselines re-create each project's recall without an LLM. They aren't the products themselves, so read the [method](results/METHODOLOGY.md) before you quote a number. See the [full results](results/RESULTS.md), [performance](results/PERFORMANCE.md) and [comparison with the reference engine](results/PRODUCT_PARITY.md).

## Contribute

Start with the [contributing guide](CONTRIBUTING.md). Report vulnerabilities [privately](SECURITY.md).

[Apache-2.0](LICENSE). Built by [Techno Ventures](https://techno.ventures).
