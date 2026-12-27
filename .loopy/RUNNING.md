# Running this loop

This loop improves Smartware's evidence recall. It runs on GitHub Agentic Workflows; see `loopy.yml`.

| When | What runs |
| --- | --- |
| Monday morning, Sydney time | `loopy-listen`: triages new issues and `.loopy/signals/` into signals |
| By hand, or after listen | `loopy-propose`: turns the best signals into up to 2 proposals |
| Once per picked proposal | `loopy-prove`: one draft PR on a `loopy/` branch, labelled `loopy:experiment` |
| On every experiment PR | `loopy-decide`: plain code re-scores base and candidate and labels the PR `keep`, `revert` or `needs-human` |
| Sunday night, Sydney time | `loopy-report`: the sealed test-split score, the cycle report and lessons, as a PR |

## Score it yourself

Needs Python 3.12+ with `requirements-dev.txt`, and Bun 1.5+.

```bash
bash .loopy/setup.sh                     # benchmark data (pinned), TypeScript build, encoder
python3 .loopy/evaluators/recall.py      # primary: mean recall@1000 on LoCoMo-dev and LME-dev, x100
python3 .loopy/evaluators/parity.py      # the TypeScript engine must return exactly what the Python one does
python3 .loopy/evaluators/sealed.py      # the test split; report time only, and it is logged
```

A change is kept only if dev recall@1000 rises by at least 0.1, neither benchmark and no budget
falls by more than its tolerance, latency stays within 5 ms, parity holds and the repo's CI
passes. `consumers` is required too: it uses Smartware the way real products do (`bun test tests/consumers`),
so a change that would break one is reverted however much recall it gains. A gain above 2 points, or any change to a ranker's data,
waits for a person.

[GATE-PROOF.md](GATE-PROOF.md) shows the gate keeping a good change and refusing broken ones.

## Learn from other projects

```bash
python3 .loopy/adapters/oss-memory/pull.py --since <last run> --out .loopy/signals/
```

This lists what changed in open-source memory projects as experiments we can measure. Run it before listen, by hand for now.
It treats what it reads as data and never reads their code: see its [README](adapters/oss-memory/README.md).

## Run a cycle by hand with any coding agent

Point the agent at `.loopy/stages/` in order: listen, propose, prove. For each experiment branch:

```bash
git worktree add ../base main && git worktree add ../head loopy/<proposal>
(cd ../base && bash .loopy/setup.sh) && (cd ../head && bash ../base/.loopy/setup.sh --encoder-from ../base)
python3 .loopy/tools/evaluate.py --manifest loopy.yml --base ../base --head ../head \
  --id exp-<cycle>-<n> --cycle <cycle> --proposal <proposal> > exp.json
python3 .loopy/tools/decide.py --manifest loopy.yml --experiment exp.json --out .loopy/ledger.jsonl
```

Then follow `.loopy/stages/report.md`. Never skip decide, and never decide yourself.
