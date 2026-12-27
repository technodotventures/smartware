# oss-memory: learn from other memory projects, safely

Reads what changed in the open-source projects in `watch.json` and prints experiments for this loop, one Signal per line.

```bash
python3 .loopy/adapters/oss-memory/pull.py --since 2026-12-20                         # look, write nothing
python3 .loopy/adapters/oss-memory/pull.py --since 2026-12-20 --out .loopy/signals/   # hand them to the listen stage
```

- **What it reads:** release tags, commit subjects and the licence file, over anonymous git. It never checks out, opens or
  runs another project's code. It uses no model and no key.
- **How a change becomes an idea:** its subject is matched against `themes.json`. Each theme is an experiment *we* wrote, with
  the evaluator that judges it. Outside text picks a theme and can never add to it.
- **Untrusted text:** subjects are stripped, capped at 120 characters and quoted as data. One that reads like an order is dropped
  and counted. That filter is a second line of defence, not the main one.
- **Licences:** the licence is read each time and compared with `watch.json`. If it is copyleft, unknown or has changed, the
  signal links to the change but doesn't quote it.
- **Origin:** every signal lists project, commit, date, licence, link and when it was read, in `provenance` and in its body.
- **Failures:** if any project can't be read, it exits 1 and says which.

`votes` is the number of projects that touched the same theme. Matching on subjects is crude: expect some misses and some
poor matches, which triage scores down. The gates decide whether an idea was any good.

Projects marked `"enabled": false` have never been read. A person turns them on. Nothing runs this on a schedule yet:
the hosted listen stage only has GitHub issue tools, so a person runs it, or adds it to that workflow.

`dry-run-2026-12-27.jsonl` is the real output for the week to 27 December 2026, and `.report.json` is what was read.
