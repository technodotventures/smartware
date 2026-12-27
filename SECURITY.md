# Security

## Reporting
To arrange a private report, email [Techno Ventures](mailto:tech@techno.ventures) with the subject
`Smartware security contact`. Ask for a secure reporting channel before sharing technical details.
Keep credentials, sensitive data and vulnerability details out of public issues.

## What the kit guarantees, and how it is tested
- **Identity comes from credentials only.** No verb, tool or adapter accepts a principal, tenant or reader set from a request body as identity. Tested by `smartware doctor` (M56) on every build.
- **Admissibility before ranking.** A record you cannot read never changes what you recall, including scores and order (M67). Tested by the doctor against both engines, and checked on your own data with `smartware doctor --principals`.
- **Fail-closed writes.** The MCP `safe` toolset and the clients default every write to the writer's own audience; widening is an explicit share.
- **Data is never code.** Stores are SQLite with JSON text; encoder files are data-only `.swenc` with a checksum; bundles and connector payloads are parsed as JSON. Both engines reject pickle files.
- **Secrets in content.** Text that looks like a credential is labelled `secret` on write and is not recalled without an explicit request and the `label:secret` token. This is a safety net, not a guarantee: do not paste credentials into chats.

## Supply chain
- No npm lifecycle scripts in any package, no third-party runtime dependencies, SQLite from the Bun or Node runtime (nothing compiles on install). `tools/release-check.mjs` enforces this, scans for the 2026 payload signatures and over-long lines, and writes an SBOM and checksums when given `--out <directory>`. CI runs it on every push; `tools/hooks/pre-push` runs it before every push.
- Releases are staged only from tags through npm trusted publishing with provenance, behind a reviewed `release` environment, and each staged version stays private until a maintainer approves it with a security key. There are no long-lived npm tokens.
- Compare `bun pm view smartware@<version> dist.integrity` with the release’s `INTEGRITY` entry before installing a published version with `bun add --exact --ignore-scripts smartware@<version>`.

## Repository settings checklist (one-off, by an owner)
- Secret scanning and push protection on at creation.
- Branch protection on `main` with `enforce_admins: true`; required check: `ci`.
- npm org: 2FA required for all members; no granular tokens that bypass 2FA; second maintainers added by decision, not team default.
