---
# Loopy stage 6: Report.
on:
  schedule:
    - cron: "0 12 * * 0"         # Sunday 23:00 Sydney, the night before each weekly cycle starts
  workflow_dispatch:
permissions:
  contents: read
  issues: read
  pull-requests: read
engine:
  id: claude
  model: claude-haiku-5-5
timeout-minutes: 15
network:
  allowed: [defaults]
steps:                          # prepare the checkout for the evaluators before the agent starts
  - uses: actions/setup-python@v5
    with:
      python-version: "3.12"
  - uses: actions/setup-node@v4
    with:
      node-version: "22"
  - run: "pip install --only-binary=:all: -r requirements-dev.txt"
  - run: bash .loopy/setup.sh
tools:
  edit:
  bash: ["python3 .loopy/evaluators/sealed.py:*", "python3 .loopy/evaluators/recall.py:*"]
  github:
    toolsets: [issues, pull_requests]
imports:
  - shared/loopy-rules.md
safe-outputs:
  create-pull-request:
    title-prefix: "[loopy report] "
    labels: ["loopy:report"]
---

Follow `.loopy/stages/report.md`.

Run the sealed evaluator once with `python3 .loopy/evaluators/sealed.py`, and the dev score with `python3 .loopy/evaluators/recall.py`, both on the default branch. If the sealed score fell while the dev score rose since the last report, set `overfit_flag` and say so first. Count the lines in `results/TEST_RUNS.log` and say how many times the test split has now been read.

Put the report, lessons, feed changes and the new `results/TEST_RUNS.log` lines in one pull request, with the plain-language summary as its description.
