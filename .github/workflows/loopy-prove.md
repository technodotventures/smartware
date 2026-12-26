---
# Loopy stage 3: Prove. timeout-minutes = budget.per_experiment.minutes in loopy.yml.
on:
  workflow_dispatch:
    inputs:
      proposal:
        description: "Proposal issue number"
        required: true
permissions:
  contents: read
  issues: read
engine:
  id: claude
  model: claude-sonnet-5-5
concurrency:
  job-discriminator: ${{ github.event.inputs.proposal }}
timeout-minutes: 25
network:
  allowed: [defaults, python, node]   # package registries only
steps:                          # prepare the checkout for the evaluators before the agent starts
  - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0
    with:
      python-version: "3.12"
  - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
    with: { bun-version-file: "package.json" }
  - run: "pip install --only-binary=:all: -r requirements-dev.txt"
  - run: bash .loopy/setup.sh
tools:
  edit:
  # python3 is open so the agent can script edits and run fitting scripts (e.g. refitting a ranker).
  # The safety net is not this list: the job has no write token, the network is firewalled, and
  # Decide re-scores every change in its own job and rejects any edit to a frozen path.
  bash: ["python3:*", "bun run build:*", "bun test:*", "bun run test:py:*",
         "bun packages/server/bin/smartware.js doctor:*", "bun tools/gen-schemas.mjs --check:*",
         "grep:*", "sed -n:*", "cat:*", "git diff:*", "git status:*", "git log:*"]
imports:
  - shared/loopy-rules.md
safe-outputs:
  create-pull-request:
    title-prefix: "[loopy] "
    labels: ["loopy:experiment"]
    draft: true
  add-comment:
    max: 3
---

Follow `.loopy/stages/prove.md` for proposal #${{ github.event.inputs.proposal }}.

Name the branch `loopy/prop-${{ github.event.inputs.proposal }}`. Only edit paths under `targets.editable` in `loopy.yml`.

Smartware has two engines: the Python reference engine in `smartware/`, which the benchmark scores, and the TypeScript product engine in `packages/core/src/`, which users run. Make every change in both, then `bun run build`. `python3 .loopy/evaluators/parity.py` must pass: the TypeScript engine has to return exactly what the Python one does. Measure with `python3 .loopy/evaluators/recall.py` (dev split only; stderr shows every benchmark and budget). Never read, run or tune against the test split. Run `bun test` and `bun run test:py` before you open the PR: a recall gain that breaks admissibility (M67) or any other conformance test is reverted. The decide workflow re-runs every evaluator itself and labels the PR.

If an edit is too large for the Edit tool (for example a very long line), make it with a short one-off `python3 -c` script instead, and never commit the script.
