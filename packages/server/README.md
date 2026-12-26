# smartware

`smartware`: one binary for Smartware memory.

- `smartware serve`: MCP over stdio (principal from the environment), or `--http <port>` for the HTTP binding at
  `/v1/<tenant>/...`, MCP Streamable HTTP at `/mcp` (OAuth 2.1 resource server, MCP 2026-07-28, per-request authentication and streamed resource subscriptions).
- `smartware doctor`: conformance by MUST id against any endpoint, and removal-equivalence checks for your real principals.
- `smartware eval`: recall and QA on your data with your reader.
- `smartware keys`, `smartware backup`.

Run `bun packages/server/bin/smartware.js doctor --self` after `bun run build` in a checkout.
See [Operations](https://github.com/technodotventures/smartware/blob/main/docs/OPERATIONS.md) for deployment.
