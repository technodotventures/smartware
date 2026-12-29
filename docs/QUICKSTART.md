# Quick start

These steps run Smartware from a checkout. [Install and build it](../README.md#quick-start) first, and run every command from the repository root.

In the examples, `smartware` means `bun packages/server/bin/smartware.js`.

## Start a local server

The server speaks HTTP and Streamable HTTP. Create a key for Alice, then start it in the background. The key file stores only a hash, so keep this terminal open.

```bash
demo_token="$(bun packages/server/bin/smartware.js keys add --keys keys.json --id alice --tenant acme --groups sales)"
bun packages/server/bin/smartware.js serve --http 8787 --keys keys.json --store demo.db &
server_pid=$!
```

## Call it from TypeScript

Save this as `example.ts` in the repository root.

```ts
import { SmartwareClient } from "./packages/client/dist/index.js";

const memory = new SmartwareClient({ url: "http://127.0.0.1:8787", token: process.env.SMARTWARE_TOKEN });
await memory.remember("Alice prefers oat-milk flat whites", { kind: "preference" });   // private to the writer by default
const pack = await memory.recall("What coffee does Alice like?", { budgetTokens: 1500 });
for (const item of pack.items) console.log(item.text);
```

Run it in the same terminal:

```bash
SMARTWARE_TOKEN="$demo_token" bun example.ts
```

It prints the memory with its date and author:

```text
[29 Dec 2026] alice: Alice prefers oat-milk flat whites
```

Then stop the server:

```bash
unset demo_token
kill "$server_pid"
wait "$server_pid"
```

## Move your data in and out

Export a tenant to a portable bundle:

```bash
bun packages/server/bin/smartware.js export --store demo.db --tenant acme --out acme.smartware
```

Import memory from another tool. Smartware reads the file as data and never runs it.

```bash
smartware import-from mcp-memory|mem0|letta <file> --store demo.db --tenant acme --as alice
```

## Install a published version

Each release lists an `INTEGRITY` value, SHA-256 checksums for its files and a CycloneDX SBOM. Compare the value with npm before you install:

```bash
bun pm view smartware@<version> dist.integrity
bun add --global --ignore-scripts smartware@<version>
```

## Next

- [Run it in production](OPERATIONS.md): sign-in, storage, backups and Postgres
- [Measure recall on your own data](EVAL.md)
- [Check framework and runtime versions](COMPATIBILITY.md)
