# smartware

`smartware`: one binary for Smartware memory.

- `smartware serve`: MCP over stdio (principal from the environment), or `--http <port>` for the HTTP binding at
  `/v1/<tenant>/...`, MCP Streamable HTTP at `/mcp` (OAuth 2.1 resource server, MCP 2026-07-28, per-request authentication and streamed resource subscriptions).
- `smartware doctor`: conformance by MUST id against any endpoint, and removal-equivalence checks for your real principals.
- `smartware eval`: recall and QA on your data with your reader.
- `smartware review`: preview, apply or undo local note maintenance.
- `smartware keys`, `smartware backup`.

Run `bun packages/server/bin/smartware.js doctor --self` after `bun run build` in a checkout.
See [Operations](https://github.com/technodotventures/smartware/blob/main/docs/OPERATIONS.md) for deployment.

## Search event history

Call the read-only MCP tool `smartware_events` with a single SELECT and positional parameters.
For example, find a phrase, then follow the thread using a sequence number from the result.

```json
{"sql":"SELECT id, thread, seq, content FROM events WHERE content MATCH ? ORDER BY rank LIMIT 5","params":["\"project launch\""],"scope":"work"}
```

```json
{"sql":"SELECT seq, content FROM events WHERE seq > ? ORDER BY seq LIMIT 5","params":[23],"scope":"work","thread":"launch"}
```

Each call builds an in-memory FTS5 index of the caller's currently readable events. Narrow the
snapshot with `scope` or `thread` if it exceeds 20,000 events or 16 MiB. The tool accepts column
lists, `*` or `count(*)`, comparisons joined by `AND`, one optional `MATCH` and a single sort key.
Results default to 20 rows and are capped at 50. Use `smartware_get` with the returned IDs for
content beyond the 1,500-character preview.

Start `smartware serve --append-only-events` to retain repeated events and reject in-place
event edits. Use a unique `idempotency_key` per write and reuse it on retry. Corrections can be
appended as new events. Explicit forget and expiry still take effect.

## Review notes

Run these commands with the same store as the server while the server is stopped. Preview is
the default. Replace `note-id` with an ID from history.

```sh
smartware review --store memory.db --tenant acme --as alice --scope work
smartware review --store memory.db --tenant acme --as alice --scope work --apply
smartware review --store memory.db --tenant acme --as alice --scope work --history
smartware review --store memory.db --tenant acme --as alice --scope work --restore note-id
```

Review merges exact duplicate notes, trims repeated lines in plain text and links related notes.
It keeps authors, projects, scopes and audiences separate and leaves observed events and documents
intact. Removed lines can be restored for up to 30 days, subject to record expiry, permissions
and edits. Explicit forget takes precedence over recovery.

For a daily pass in the server process, add `--review-minutes 1440 --review-tenant acme
--review-as alice --review-scope work` to `smartware serve`. Scheduling is off by default.
