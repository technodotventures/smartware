---
# Loopy stage 1: Listen + triage.
on:
  schedule:
    - cron: "17 21 * * 0"        # weekly, Monday 08:17 Sydney, at the start of each cycle. New issues wait for the next run
  workflow_dispatch:
permissions:
  contents: read
  issues: read
engine:
  id: claude
  model: claude-haiku-5-5
timeout-minutes: 15
network:
  allowed: [defaults]
tools:
  github:
    toolsets: [issues]
imports:
  - shared/loopy-rules.md
safe-outputs:
  add-labels:
    allowed: ["loopy:signal", "loopy:needs-human", "loopy:source/requests"]
  add-comment:
    max: 20
  create-issue:
    title-prefix: "[signal] "
    labels: ["loopy:signal"]
    max: 10
---

Follow `.loopy/stages/listen.md`.

Triggered by: ${{ github.event_name }}. If this run came from an issue, triage only issue #${{ github.event.issue.number }}, and only if it carries the `loopy:request` label. Respect `budget.per_user` in `loopy.yml` for its author.
