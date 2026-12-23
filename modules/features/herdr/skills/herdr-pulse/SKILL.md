---
name: herdr-pulse
description: >-
  Notify the user in Herdr's "How it's going" panel from coordinator or
  long-running agent sessions using `herdr-pulse`. Use when coordinating
  delegates/sub-agents, reaching milestones, finishing work, or surfacing
  decisions/blockers with 1-click reply options.
---

# herdr-pulse — Coordinator Status & Notification Feed

`herdr-pulse` lets coordinator agents push concise, structured status updates
directly to Herdr's **"How it's going"** panel (`Alt+H`), including progress
bars, active delegate counts, toast alerts, and 1-click decision options that
send the user's answer straight back to your terminal via `hc send`.

## When to post

Post an update whenever:
1. **Starting a coordinated body of work** (`--status flowing`, `--progress 0/N`, `--delegates N`)
2. **Hitting a milestone or landing a PR/subtask** (`--status shipping`, updated `--progress`)
3. **Needing a decision or hitting a blocker** (`--status blocked`, `--ask "..."`, `--option "..."`)
4. **Wrapping up** (`--status done`, final summary of what landed)

Keep `--summary` crisp (1–2 sentences) and `--next` concrete.

## Commands

```sh
# Milestone / progress update
herdr-pulse post \
  --domain "sepro · epico 3D" \
  --status shipping \
  --progress 3/5 \
  --delegates 2 \
  --summary "P&ID parser merged; delegates finishing 3D viewer and e2e tests" \
  --next "Wait for PR #2266 CI then merge"

# Blocker / decision with 1-click reply buttons in Herdr
herdr-pulse post \
  --domain "my-game" \
  --status blocked \
  --summary "Need call on default mesh export format before wiring exporter" \
  --ask "Default export format?" \
  --option "GLTF (Recommended)" \
  --option "USDZ"

# Completion (triggers toast with --notify)
herdr-pulse post \
  --domain "sepro · epico 3D" \
  --status done \
  --progress 5/5 \
  --notify \
  --summary "All 5 tasks landed and CI is green on #2266"

# Inspect or clean up
herdr-pulse list
herdr-pulse clear "$HC_TERMINAL_ID"
```

`$HC_TERMINAL_ID` and `cwd` are captured automatically, so clicking a card in
Herdr focuses your terminal and clicking an option button runs
`hc send "$HC_TERMINAL_ID" "<chosen option>"`.
