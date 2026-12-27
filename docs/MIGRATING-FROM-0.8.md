# Moving an app from 0.8 to 2.0

2.0 is a new engine, not an upgrade of 0.8. The API, the data folder and the ideas behind them all changed, and **there is
no importer yet**. An app that runs 0.8 inside its own process should stay on it until the steps below are done.

`tests/consumers/local.test.js` lists 27 things a local app needs. 2.0 does 18 today. The other 9 are marked as gaps, run on
every build, and are reported until they pass.

## What replaces what

| 0.8 | 2.0 |
| --- | --- |
| `SmartwareCore` from `smartware` | `Service` from `@technodotventures/smartware-core`, with a store and an encoder. That package is not on npm yet. |
| `observe`, `ingest` | `remember` with kind `event` or `document` |
| `query`, `recall`, `context` | `recall`, with a token budget |
| Claims: subject, predicate, object | `fact` or `preference` records with a `claim` |
| `correct`, `revise` | `remember` with `mode: supersede`, or `upsert` with `if_version` |
| `forget` | `forget`, either `retract` or `purge` |
| Scopes and grants | `scope` on the record, plus `readers`, `writers` and the caller's groups |
| `sensitive: true` | the `secret` label. Only this label hides a record. Others, such as `health`, are just tags. |
| Compile and dream | `reflect`, which needs a model to extract facts |
| `exportScope`, `restoreScope` | bundles: `export` and `import`, for a whole tenant |

Imports from inside 0.8 (its evidence log, claim store, operations log or rendered pages) have no 2.0 equivalent. Move
those calls to 0.8's public API first, or drop them.

## Gaps

| Need | Today | Suggested fix |
| --- | --- | --- |
| Import a 0.8 store | Nothing reads it | Build it here, as `import-from smartware-0.8` |
| Extract facts without a model | `reflect` only writes summaries | Decide whether the app or the engine owns this |
| Return nothing when nothing matches | Works only if the caller sends `min_coverage` | The app sends it; 0.3 is a fair start for English. Notes not written in a-z always score 0, so a threshold hides them |
| Erase text from disk | `purge` removes the record, but its text stays in the write-ahead log and in freed parts of the file | Turn on `secure_delete`, then checkpoint and truncate the log after a purge |
| Keep purged content from coming back | `retract` blocks the same content; `purge` leaves no marker, so a retry can save it again | Keep a marker without the text, and still allow a deliberate restore |
| Find notes not written in a-z | Cyrillic, Arabic, Hindi, Chinese and Japanese match nothing, and accented words are split | Change the shared tokeniser. The loop can't: that file is frozen, because the benchmark uses it |
| Undo a forget | Save it again with `allow_reingest`, which starts a new history | Add it here, or let the app keep an undo window |
| Find a record by its source | No filter for it | The app derives the record id from the source |
| List every open conflict | Read one record at a time | Add a list call here |

0.8 also keeps compiled wiki pages, endorsements and session checkpoints. 2.0 has none of these. An app that shows them needs
its own version, or a decision to drop them.

## Moving the data

A 0.8 data folder holds `evidence/` (the original record, as JSON lines), `operations/`, `wiki/`, `config.json` and
`smartware.db`. An importer should:

1. Work on a **copy** and never write to the original folder.
2. Read evidence in order. Each item becomes an `event` or `document` with its original time, source and scope.
3. Bring claims over as `fact` or `preference` records with their validity dates, linked to their evidence by `derived_from`.
   Keep superseded ones as history.
4. Apply forgets, redactions and erasures **last**, then prove that none of that text is anywhere in the new store.
   Better still, never write it: 2.0 doesn't yet clear purged text from disk.
5. Turn each scope and grant into `readers` and `writers`. If one can't be mapped, make the record readable by the owner only.
6. Give every record an id made from its old id, so a second run writes nothing new.
7. Write a report: how many were read, written, skipped and why.

Compiled pages and indexes are not moved. They are rebuilt, or dropped.

## Recommended order

1. Publish 2.0 under the npm tag `next`, including the in-process package.
2. In the app, put every 0.8 call behind one small interface. This is useful even if the move stops here.
3. Check that the app's runtime has `node:sqlite`, which 2.0 needs. Desktop shells can lag behind Node. *(Not checked.)*
4. Close the gaps the app can't work around: erasing from disk, other writing systems, the importer, then fact extraction.
5. Build the importer and test it on copies of real folders, with forgotten items first.
6. Run both engines side by side. 0.8 answers, 2.0 is only compared. Use the just-saved questions and the app's own.
7. Switch new installs, then existing ones. Keep the 0.8 folder untouched until the owner is happy, so going back is
   just pointing the app at it. Anything saved after the switch has to be carried back by hand.
