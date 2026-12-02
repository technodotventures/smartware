---
# Loopy stage 2: Propose.
on:
  workflow_dispatch:
permissions:
  contents: read
  issues: read
  pull-requests: read
engine:
  id: claude
  model: claude-sonnet-5-5
timeout-minutes: 15
network:
  allowed: [defaults]
tools:
  github:
    toolsets: [issues, pull_requests]
imports:
  - shared/loopy-rules.md
safe-outputs:
  create-issue:
    title-prefix: "[proposal] "
    labels: ["loopy:proposal"]
    max: 5
  add-comment:
    max: 10
---

Follow `.loopy/stages/propose.md`.

Write every proposal as an issue with `create-issue`, never as a file: files you write here are thrown away when the run ends, and Prove takes a proposal issue number. Title it with the proposal id and a short summary, start the body with `status: picked` or `status: open`, and put the full proposal record (`schema/records/proposal.schema.json`) in a fenced `json` block below the plain-language summary.

When you have picked proposals, list their issue numbers in your final comment so the maintainers (or a dispatch step) can start one Prove run per proposal.
