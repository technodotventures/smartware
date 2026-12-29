# Contributing to Smartware

Bug reports, fixes and new connectors are welcome. For anything that changes the [protocol](spec/Smartware-0.1.md), open an issue first.

## Set up

You need Bun 1.5 or later, Node 22.13 or later, and Python 3.12 or later in a virtual environment.

```bash
bun install --frozen-lockfile --ignore-scripts
python3 -m pip install -r requirements-dev.txt
git config core.hooksPath tools/hooks
```

## Check your change

```bash
bun run typecheck       # check and build all workspaces
bun run lint            # Oxlint, warnings fail the build
bun run lint:py         # Ruff
bun test                # engine, server, clients, adapters and connectors on Bun
bun run test:node       # the same suite on Node
bun run test:py         # the reference engine, the TypeScript engine against its suite, and the Python client
bun run check:schemas   # verify the wire schemas
bun run check:release   # the release gate
```

CI runs these on every push. If your change could affect recall, say how you measured it.

## Where things live

- The website is `docs/index.html`, served by GitHub Pages. The guides beside it are plain Markdown.
- [`smartware/`](smartware) is the Python reference engine. The TypeScript engine in [`packages/core`](packages/core) must match it.

Don't include real memory, customer data or credentials in tests or issues. Report vulnerabilities [privately](SECURITY.md).

Your contribution is licensed under [Apache-2.0](LICENSE).
