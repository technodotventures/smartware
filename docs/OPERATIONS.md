# Running smartware in production

## Shape
One process, one SQLite file, any number of tenants (or several processes on Postgres, below). Each tenant's index lives in memory once used (built in the
background at start), and writes go to the file incrementally in one transaction per call. Put TLS in front with
any reverse proxy (Caddy, nginx, a cloud load balancer) and keep `smartware` on 127.0.0.1 or a private network.

```bash
smartware serve --http 8787 --host 127.0.0.1 --store /var/lib/smartware/smartware.db \
  --keys /etc/smartware/keys.json \
  --oidc-issuer https://idp.example.com --oidc-audience https://memory.example.com/mcp --public-url https://memory.example.com \
  --encoder sif:/var/lib/smartware/sif-ppmi-256.swenc --tools safe --rate 50:100
```

## Postgres, and several nodes
For a hosted service, point `--store` at Postgres with SCRAM-SHA-256 authentication (tested on PostgreSQL 19). The tables (prefix `smartware_`, schema
`public` or `?schema=<name>`) are created on first start. Put the password in `PGPASSWORD`, not the URL, and use
`sslmode=verify-full` (with `sslrootcert=<ca.pem>` for a private CA) outside a private network.

```bash
PGPASSWORD=... smartware serve --http 8787 --host 0.0.0.0 --keys /etc/smartware/keys.json \
  --store "postgres://smartware@db.internal:5432/smartware?sslmode=verify-full&sslrootcert=/etc/smartware/db-ca.pem" \
  --node-url http://10.0.1.17:8787       # the address other smartware nodes reach this one on
```

Any number of nodes can share the database. Each tenant is served by one node at a time: the node that first gets a
request for it takes the tenant's lease (30 s, renewed every 10 s; `--lease-s`), loads it and keeps it in memory;
another node that gets a request for that tenant forwards it there (`--node-url`) and passes the answer back. Every
write commits only if the writing node still holds the lease (checked in the same transaction), so a node that
stalls past its lease cannot overwrite the node that took over; it answers 503 with `retry-after` and lets go. A
node releases tenants it has not served for 10 minutes (`--idle-tenant-s`), and all of them on shutdown, so
tenants spread across nodes as traffic comes in. Without `--node-url`, other nodes answer 503 for tenants this node
holds: route by tenant at the load balancer instead (any stable hash of the tenant). MCP authenticates every request. After failover, reopen any
`subscriptions/listen` streams. A pending confirmation is bound to its node and expires after five minutes.
If the node changes, restart the operation and ask for confirmation again. Keys files and
OIDC settings must be the same on every node: a forwarded request is authenticated again by the node that serves it.
Give each node its own `--node-url` (each process also gets a random suffix on its node id, so two processes never
share a lease); a node restarted at the same URL takes its old tenants back at once instead of waiting for the leases
to run out. Keep node URLs on a private network: forwarding goes only to the URL a node registered, with the
request's path and query.

Backups: `smartware backup --store postgres://... --out smartware-2026-10-11.db` takes a consistent snapshot into a SQLite file
that any `smartware` (or the Python oracle) can open; for large stores use your Postgres backups (`pg_dump`, PITR) as
well. Restoring one tenant elsewhere: `smartware export` / `smartware import` (below).

## HTTP requests
Supply a base URL without embedded credentials, a query string or a fragment. The HTTP binding rejects unknown
and repeated query parameters. When guarding a write with `If-Match`, send a single quoted version such as
`"3"`. If the request also includes `if_version`, the two versions must agree.

## Authentication
- **API keys** (`smartware keys add`): the file stores only SHA-256 hashes, is written with mode 0600, and is re-read when
  it changes (no restart to add or revoke). Replace plaintext key files with new credentials before starting. Give each agent, connector and service its own key. Connector keys take
  `--write-scope <prefix>` to restrict writes to that scope and its descendants. This also limits feedback,
  approvals and both ends of a link. Tenant-wide imports require an unrestricted admin credential.
  Use `smartware keys revoke --keys <file> --id <principal> --tenant <tenant>` to revoke keys in one tenant.
  If multiple tenants match, the command requires `--tenant`. Key and connector file writes reserve a sibling
  `.pending` file until publication. After a crash, verify the writer has stopped before removing its leftover
  `.pending` file and retrying the command.
- **OIDC / OAuth 2.1**: the server is an OAuth resource server. Tokens must be signed (RS256, PS256, ES256 or EdDSA)
  by the issuer's JWKS, name this server as audience, and be in date. Claims map to a principal: `sub` (id), `groups`,
  `tenant` (configurable with `--principal-claim`, `--groups-claim`, `--tenant-claim`), and optional
  `smartware_write_scopes`. A group named `*` in a token is ignored: superuser access comes only from an API key.
  `--require-scopes` enforces `smartware:read` / `smartware:write`. MCP clients discover the issuer from
  `/.well-known/oauth-protected-resource`.
- **Groups from connectors**: `--membership <file>` adds `channel:<id>` groups from the Slack connector's membership
  file, so a user who leaves a channel loses access to its messages on the next sync.
- `--dev` (no authentication) is refused on anything but localhost.

## Limits and safety
- Rate limit per principal (`--rate rps:burst`, default 50:100), 1 MiB request bodies (64 MiB for import), 120 s
  request timeout, origin allowlist (`--allowed-origin`) for browsers and against DNS rebinding of MCP.
- Unknown fields are rejected, never ignored. Errors are `{error: {code, message, details}}`.
- Logs are JSON lines on stderr with request id, route, status, latency, tenant and principal id: never bodies,
  memory content or tokens.
- `/healthz`, `/readyz`; Prometheus metrics at `/metrics` when `SMARTWARE_METRICS_TOKEN` is set (send it as a bearer).

## Encoders and rankers
- `hashing` (default): no model, no network, deterministic. Weak on meaning; pairs with the `smartware-rrf-1` ranker.
- `sif:<file.swenc>`: the benchmarked encoder; `--ranker auto` then uses the learned `smartware-linear-1` it was fitted
  with. Check the training data's licence before shipping this file in a product (it was fitted on benchmark text).
- `openai:<model>:<dim>[:<url>]`: any OpenAI-compatible embeddings API; key from `SMARTWARE_EMBED_KEY`. Vectors are cached
  in the store by endpoint, model and dimension. Switching any of these, or upgrading from a cache without
  this identity, can trigger paid re-embedding on the first index rebuild. Plan the cost before enabling the encoder. The learned ranker was not fitted for it, so `auto` picks `smartware-rrf-1`;
  measure with `smartware eval` before switching.
- Changing the encoder of an existing store rebuilds each tenant's index on next use.

## Backups and moving data
Use the same `--store` for serving, backup and export. With no flag the CLI uses `SMARTWARE_STORE` or
`~/.smartware/smartware.db`. Backup and export reject a missing SQLite file.

- `smartware backup --store smartware.db --out smartware-2026-10-11.db`: SQLite online backup, consistent while serving.
- Bundles move one tenant between engines losslessly (M62): `smartware export --store smartware.db --tenant acme --out acme.smartware
  [--render]` writes a zip (or a directory, without the `.smartware` suffix) with `manifest.json` (counts, sha256 of every
  file, capabilities), `memories.jsonl`, `edges.jsonl`, `audit.jsonl` and, with `--render`, a Markdown view per thread
  and entity. Use a new destination for each export. The CLI refuses existing files and directories.
  `smartware import acme.smartware --store other.db --tenant acme` checks file hashes, byte sizes and record counts
  before writing. These checks detect damage. Only import bundles from a trusted source because the manifest is unsigned.
  Tenant admins can also use `GET /v1/<tenant>/export` and `POST /v1/<tenant>/import`.
- From other projects: `smartware import-from mcp-memory memory.json|mem0 export.json|letta agent.af --tenant acme --as
  alice [--readers tenant]`. Records belong to `--as` and are readable by them only unless `--readers` widens it;
  running it again writes nothing new, and anything forgotten since stays forgotten.
- The Python oracle reads and writes the same store file (one writer at a time).

## What a purge clears

`forget` with `mode: "purge"` removes the record, its older versions, records derived from it, its index entries and cached
embeddings, and feedback about it. `redact` clears the same text but keeps the empty record.

| Where the text was | SQLite | Postgres |
| --- | --- | --- |
| Tables and indexes | Overwritten with zeros in the same call | Hidden at once, still in the table files until `smartware scrub` |
| Write-ahead log | Emptied in the same call | **Not covered.** Ages out as the server recycles its log |
| Free space in the file | Overwritten. A store from before this feature is rewritten once, on its first purge | Cleared by `smartware scrub` |

If text may still be on disk, the answer has `"degraded": ["erasure"]`. The purge itself has worked.

- **SQLite:** another program was reading the file. The engine tries again after each write and when it next opens the store.
- **Postgres:** always. Run `smartware scrub --store postgres://...` at a quiet time. It rewrites the tables one at a time and
  locks each while it does, so requests wait. It exits with an error if an open transaction still holds deleted rows.

**No purge can reach these.** Delete or expire them yourself:

- backups, exported bundles, file system snapshots, and Postgres replicas and archived logs
- old blocks kept inside an SSD, and swap. Use full-disk encryption
- records that only say the same thing. A record that was superseded is a separate record: purge it too
- the `reason` sent with a forget, which stays in the audit log. Don't quote the text there

**The marker.** A purge leaves the record's id, its creator, who could read it, and a keyed hash of its text. A retry, a sync or a copy
from someone who could read or wrote the record is refused with 403. To put it back on purpose, upsert it under its own id, or set
`allow_reingest`. To purge without leaving the hash, set `allow_reingest` on the `forget`.

- An id can be used again by someone else. Each block keeps its own creator and readers, so the first owner's text stays blocked
  and the new owner is told nothing about it. The new owner also doesn't see the old record's entries in the change feed, and
  deleting the new record leaves alone what was derived from the old one.
- Markers written before this was fixed kept one set of access details per id. They still work, but if two people had already
  purged the same id, the first one's details are gone and can't be recovered.
- `redact` keeps the same keyed hash on the empty record, so a later purge still blocks the text.
- The key is in the store. Someone with only the hash can't test guesses, but someone with the whole store file can.
- An upsert under the same id counts as a restore. So a first save that was delayed until after the purge brings the record back.
  Send `if_version` on updates: a late one is then refused.
- Importing a bundle also counts as a restore. An old bundle brings back what was purged since, so purge it again.

## Sizing
See [results/PERFORMANCE.md](../results/PERFORMANCE.md). Up to about 10,000 units per tenant, recall stays under about
100 ms on two cores. Split very large tenants by scope.

## Releasing

[COMPATIBILITY.md](COMPATIBILITY.md) says what a release may change, how to deprecate something and how to roll back.

Releases go out from a `v*` tag through `.github/workflows/release.yml`, with two human gates: a reviewer approves
the `release` environment on GitHub, then a maintainer approves each staged version on npmjs.com with a security key.
CI can only stage (npm "staged publishing"); it cannot make a version public by itself, and there is no npm token
anywhere.

Do these on the same day, because a new npm trusted publisher expires if it is not used within 2 days:

1. Make sure `main` is green, including the committed `bun.lock`.
2. New package names only (the first release of each `@technodotventures/smartware-*` name): the name has to exist
   before a trusted publisher can be attached. From a clean checkout, logged in with your own npm account, run
   `bunx --ignore-scripts npm@12.2.3 stage publish <tarball> --tag next --access public --ignore-scripts` once per new package. This claims the name with a public
   `0.0.0-stage` placeholder. Then reject that locally built staged version (`bunx --ignore-scripts npm@12.2.3 stage list`, then reject it on
   npmjs.com under Staged Packages) so the real one comes from CI with provenance.
3. For each package on npmjs.com, Settings > Trusted publishing: organisation `technodotventures`, repository
   `smartware`, workflow `release.yml`, environment `release`. Leave "Allow npm publish" and "Allow npm dist-tag"
   unticked.
4. Push the tag (`git tag v2.0.0 && git push origin v2.0.0`) and approve the `release` environment in GitHub Actions.
5. On npmjs.com, open each package's Staged Packages tab, check the version, `next` tag and provenance, and approve it with your
   key (or `bunx --ignore-scripts npm@12.2.3 stage approve <stage-id>`).
6. Compare `bun pm view smartware@2.0.0 dist.integrity` with `INTEGRITY` in the workflow artefact.
