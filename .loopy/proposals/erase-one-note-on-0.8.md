# Decision: let the owner erase one note on 0.8

Status: **needs the Operator's approval.** Nothing in 0.8 has been changed. This was tried in a separate copy of 0.8.1 only.
The trial code and its checks are in [this patch](erase-one-note-on-0.8.trial.patch). It is not for use.

**Recommendation: approve a separate, owner-only `erase` for 0.8 and release it as 0.9.0. Leave `forget` as it is. Move to 2.0
later, as its own project.**

## What "forget" does today

`forget` hides a note. It does not remove it. We saved one note, forgot it, restarted, and searched every file. The words were
still in the evidence log, the claims file, the wiki's git history and two databases.

Erasing a whole scope removes more, but the words were still in the evidence log and in both databases.

This matches the spec, which says erasing evidence is "a separate, deliberate operation" that hasn't been built. But an app
can't honestly tell someone their note is gone for good.

## The two routes

| | A. Add `erase` to 0.8 | B. Move the app to 2.0 |
| --- | --- | --- |
| The promise | "Evidence is never changed" becomes "never changed, except when the owner erases a note, and that always leaves a mark" | 0.8's promise stays. The app leaves it for 2.0's, where `purge` already erases text |
| Size | About 285 lines in the trial, plus tests, the record schema and the docs | A new importer, 6 other gaps and every 0.8 call in the app |
| People's existing data | Stays where it is | Must be converted. Nothing reads a 0.8 folder yet |
| Main risk | A mistake destroys evidence for good | A mistake loses or exposes notes during the move, and launch waits for all of it |

## Route A: what the trial showed

The note's text, author, source and exact time are removed. Its id, type, scope, date, place in the chain and old hash stay. A later,
hashed record says it was erased. The checker accepts a blank record only if it has exactly this shape and that later record names it.

**Passed:** all 43 checks, and all 752 existing 0.8 tests.

- The words were gone from evidence, claims, search, pages, git history, queue, logs and databases. This held after a restart,
  a full index rebuild, and an export and restore.
- A crash at any of six points was finished on the next open.
- Saves made at the same time, including by another process, were not lost.
- Blanking a record without permission, editing one, or removing the mark was still caught.
- Claims and corrections made from the note go too. If another note supports the same fact, the fact is rebuilt from that note.
- Only the owner can erase, and never under a legal hold.

**Limits to accept or fix:**

- **Short text can be guessed.** A note's id is a plain hash of its contents. From the id alone we recovered a four-digit code in
  about 30 ms. The id can't be changed without rewriting later records. Fix for new notes: always save with a random key,
  which is erased too. The same guess then failed. Notes already saved without one stay open to guessing by someone who has the files.
- **Copies elsewhere are not reached:** backups, old exports, synced folders and disk snapshots. The trial lists old exports in the
  data folder so they can be deleted. Restoring an old copy brings the note back.
- **Other notes are not searched.** If the same words were typed in another note, or in the reason for a forget, they stay.
- **If another program has the database open,** erasing reports "not finished" and completes on the next open.
- **It blocks other work briefly:** about 1 second with 5,000 notes. Larger stores were not measured.
- **Older versions** open an erased folder, but their checker will report the blank record as a break.
- **Not tested:** real power loss, Windows, vector search, and real user folders.

**Also found, in published 0.8.0:** saving several notes at once with an `operation_id` breaks the chain. 60 saves all got the
same place in it. No notes were lost, and saving one at a time is fine. A [one-line fix with a test](save-at-once-on-0.8.fix.patch) is ready
for review. It is separate and doesn't depend on erase. It covers saves within one process, not two processes sharing a folder. Stores that already have
the break will still fail the check, though erasing works on them.

## Route B: what is missing

2.0 does 20 of the 27 things a local app needs. The other 7:

| Missing | What it takes | Size |
| --- | --- | --- |
| Import a 0.8 store | A new importer, tested on copies of real folders, with forgotten items first | Large |
| Extract facts without a model | Bring 0.8's rules across, or leave it to the app | Medium to large |
| Find notes not written in a-z | Change the shared word splitter and set a new benchmark baseline ([proposal](words-in-other-languages.md)) | Medium |
| Undo a forget | A restore call that keeps the history, or an undo window in the app | Small to medium |
| List every open conflict | One new list call in both engines | Small |
| Find a record by its source | The app makes the id from the source, or a new filter | Small |
| Return nothing when nothing matches | The app sends a threshold, tuned on its own questions | Small |

2.0 also has no compiled pages, endorsements or session checkpoints, and its in-process package is not on npm. Sizes are
judgements from reading the code, not measurements.

**Existing 0.8 data:** it stays in its folder, unread by 2.0, until the importer exists. The importer must work on a copy, keep dates
and permissions, and never carry over forgotten text. The old folder still holds that text, so it must be deleted in the end. Until
then, "gone for good" isn't true on this route either.

## Why A

It is much smaller, needs no data move, and fills a place the spec already reserved. Route B doesn't avoid the problem: the old
folders would still need erasing.

## The sentence to approve

> The owner MAY permanently erase one observation with a separate ERASE operation: its content, everything derived from it and its
> identifying metadata are removed, while its id, type, scope, date, chain position and original hash remain, and a later hashed
> erasure record MUST name it; verification MUST accept a blanked observation only in that exact form, and ERASE MUST be refused while
> a legal hold applies.

It would go in spec §5, after "Observations are never modified or deleted in steady state; FORGET never touches L0." These would
change to match: the notes in §5 and §11 that call erasure deferred, the "append-only, never in-place" rule in §5, "L0 erasure path" in the §16
not-included list, ADR-0001 §2.5, the record schema and the README's append-only line. It also needs its own ADR.

## If the answer is yes

1. Build it properly in the 0.8 repository, with the checks above as permanent tests.
2. Review the save-at-once fix, and add the random key to new saves.
3. Have someone else review it, then try it on copies of real folders.
4. Release as 0.9.0. In apps, say "forget" for hiding and "erase for good" only for this.

If the answer is no, apps on 0.8 should say "hidden", not "deleted".
