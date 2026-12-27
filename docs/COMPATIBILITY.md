# Compatibility rules

Products call Smartware over HTTP, or run it inside their own process. These rules let the engine keep
improving without breaking either. `tests/consumers/` checks them, and the loop can't keep a change that fails.

## What is covered

- **HTTP:** routes, request fields, response fields, status codes and error codes under `/v1`.
- **In-process:** the behaviours in `tests/consumers/local.test.js`, through the packages' public exports.
- **Data:** SQLite stores, Postgres stores and bundles written by any 2.x release.

Not covered: scores, the order of results, the wording of messages, log lines, and anything marked experimental.
Better ranking is the point of the project, so test for "the right note is in the results", not for an exact order.

## Allowed in any release

- A new route, a new optional request field, or a new response field. Clients must ignore fields they don't know.
- Better recall, with every consumer check still passing.
- A new error code, but only for a request that already failed.

One trap: the server **rejects** request fields it doesn't know. A client that needs a new field must upgrade
the server first, or read `/v1/<tenant>/capabilities` before sending it.

## Needs a new major version

- Removing or renaming a route, field, status code or error code, or changing its meaning.
- Making an optional field required, or narrowing what a field accepts.
- Changing who can read or write a record under the same settings.
- Changing a default in a way that returns less, or refuses more.
- A store that the previous minor release can't open.

An incompatible HTTP change is served at `/v2`. `/v1` stays up beside it for the whole deprecation period.

## Deprecation

1. Announce it in the release notes and in this file, with the replacement and the earliest removal date.
2. Keep the old behaviour working for at least **two minor releases and 90 days**, whichever is longer.
3. Send a `Deprecation` header on the old route or field during that time. *(Not built yet. Nothing is deprecated today.)*
4. Remove it only in a major version, once the known consumers have moved.

The two numbers in step 2 are a proposal. TODO(human): confirm them.

## Promises consumers already rely on

| Area | Rule |
| --- | --- |
| Update | An upsert of an existing id needs `if_version`. A stale one gets 409 `version_conflict`, with the current version in `error.details.current`. |
| Purge | After a purge returns, the record is gone from get, list and recall, and stays gone after a restart. Purging it again is 404. On SQLite its text is also gone from the store's files, unless `degraded` lists `erasure`. [What a purge clears](OPERATIONS.md#what-a-purge-clears). |
| Restore | An upsert under the purged id, without `if_version`, brings a record back, and it can then be edited as before. Any other write of the same text is 403 `forbidden` unless it sets `allow_reingest`. |
| Save | With `wait: "indexed"`, a saved record can be recalled as soon as the call returns. |
| Access | A caller never gets a record they can't read, and it never changes what they do get. |
| Sign-in | Expired, unsigned, wrong-issuer and wrong-audience tokens get 401. Another tenant is 403. |
| Limits | Over the rate limit is 429 with `retry-after`. Wait that long and try again: a 429 is not a failed write. |
| Coverage | Between 0 and 1, and higher means better evidence. `capabilities` names the method. Choose `min_coverage` by measuring, and measure again when the method changes. Questions not written in a-z score 0 today, so don't set a threshold for them. |

**Changed since 2.0.0:** with the default ranker, `coverage` is now the rarity-weighted share of the question's words
found in one record. Before, unrelated questions scored about as high as real ones, so `min_coverage` could not work.
Results and their order are the same unless a caller sends `min_coverage`.

## Releasing and rolling back

1. Publish a new major version under the npm tag `next`, not `latest`, so nothing upgrades by surprise.
   *(The release workflow stages without a tag, which means `latest`. Fix that before the 2.0 release.)*
2. Consumers pin an exact version, and run their own tests against the new one before moving.
3. Back up the store before upgrading: `smartware backup --store <store> --out <file>`.
4. To roll back, stop the server, start the previous version and check `/readyz`. If the store won't open, restore the backup.
   Writes made after the backup are lost, so keep the time between upgrading and deciding short.
5. If a published version is bad, move the npm tag back and publish a fixed version. Don't unpublish.

Each store carries a format name (`smartware-store-1` for SQLite, `smartware-pg-1` for Postgres), and an engine refuses to open one
it doesn't know. Changing that name counts as a major version.

**Changed since 2.0.0:** a purge now leaves a marker that stops the same text from coming back. The marks for retracted and purged
text are now keyed instead of plain hashes. An earlier 2.0 build still opens the store, but it can't read the keyed marks, so after
a rollback it no longer blocks that text. When a purged id is used again by someone else, each owner's block, change feed and derived
records stay separate.
