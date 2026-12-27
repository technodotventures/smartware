# Does the gate work? Four changes, run through it for real

Run on 27 December 2026 with `.loopy/tools/evaluate.py` and `decide.py`, unmodified, against this branch. Each change was made
in both engines in a scratch checkout. None of them is in this repo.

| Change | Dev recall@1000 | `repo-ci` | `consumers` | Verdict |
| --- | --- | --- | --- | --- |
| **Good:** weigh words borrowed from the first results less (`prf_mix` 0.5 to 0.3) | 84.134 to 84.365 | pass | pass | **keep** |
| **Broken 1:** the same gain, but a version conflict no longer says which version is current | 84.134 to 84.365 | fail | fail | **revert** |
| **Broken 2:** the same gain, but coverage goes back to scoring unrelated questions like real ones | 84.134 to 84.365 | fail | fail | **revert** |
| **Harmless:** a packing change that does nothing measurable | 84.134 to 84.134 | pass | pass | **revert**, no gain |

Both broken changes scored better than today's engine and matched exactly across the two engines. The checks that existed before the consumer
gate caught Broken 1 (one server test and one Python client test). They passed Broken 2 completely, so only the new checks stop it.

What each broken change failed on:

- Broken 1: `the conflict must say which version is current`
- Broken 2: `at 0.3: found 20, quiet 0` and `at 0.3: found 23, quiet 0`. Unrelated questions stopped coming back empty.

**A limit worth knowing.** The good change was the best of eight small tweaks tried on the dev split, and it won by 0.23. Trying enough tweaks
will produce a gain above 0.1 by luck, so a `keep` means "nothing broke, and dev went up", not "proven better". The sealed split is meant
to settle that, and it needs a fresh reserve first (see `loopy.yml`).

To repeat it, follow "Run a cycle by hand" in [RUNNING.md](RUNNING.md) with a branch that makes one of these changes.
