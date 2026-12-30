# bro — agent's sidekick

`bro` carries review-debt, open-PR review, drill-frame, and lesson-store
mechanics so prompts do not have to. In a repo with `bro.config.json` or
`.beads/`, run `bro review act status` and `bro review act threads` before
declaring done; use `bro review debt collect`/`next`, close drill frames with
`--result`, and probe lessons before re-investigating.
Hooks rehydrate state and stop once for touched dirty work, open claims,
unresolved threads, or drill frames; ambient state is context, not a block.

## Restructuring mode — facade architecture

This branch carries the facade-architecture restructuring
(`specs/facade-arch/`, root spec BRO-62). While it is active, every change
is reviewed against the new-system rules, not only the current behavior:

- **Setup-time resolution only.** Code that resolves plugins, slots, or
  config bindings at runtime violates the architecture, even when it works.
  Resolution output belongs in `bro.lock`; runtime reads and verifies.
- **Plugins declare facts, config legislates.** A plugin must never decide
  exclusivity, ordering policy, or activation for itself or others.
- **Trust before execution.** New plugin/config/agent-hook surfaces must
  state their trust tier and enforcement point. Untrusted never fills
  agent-hooks or core-hooks; distilled output is quarantined until review.
- **Agents never touch trackers directly.** Task/project/memory/coordinate
  work goes through facades, not raw bd/gh/tracker calls in shared logic.
- **Cost honesty.** No "cheaper"/"smarter" claims without 3-arm repeated
  arena numbers; say "designed to" until measured.
- **Fail loud with provenance.** Fan-out must tag which implementations
  answered, timed out, or returned empty. Silent degradation is a defect.

Where current code violates these rules, that is legacy under migration —
record it as a bead; do not replicate the pattern in new code.

## Consumer conventions

- Keep changes small; use independently green PR layers for large work.
- Give every static-analysis finding a structural seam; justify only
  pattern-wide config exclusions.
- Before pushing, run the local scanner gate: `npm run check:sast` on the
  working tree, then commit and run `npm run check:codescene` against the
  commit range; fix every finding before pushing.
- Safe-regex, bounded-input, and scanner-optima rules live in `CONTRIBUTING.md`.
- Write green on first pass: prefer data-driven dispatch and simple functions
  (cognitive complexity ≤15); redesign flagged code, do not game metrics.
- Never hand-edit generated code; run its generator and freshness check.
- Verify with the exact CI command, then inspect the review gate and threads.
- Resolve conflicts by hunk, audit against the target tip, and preserve
  concurrent work.
- Parse JSONC with its parser and edits; manifests and locks are strict JSON.
- Fail loudly on project errors; do not turn outages into empty success.
- Keep global, committed project, and gitignored local config layers separate.
- Render user-facing PR references as links, never bare `#N`.
- Never put secrets in argv or echoed args; one executor owns each work unit.

Developing bro, detailed operations, and implementation notes: see
`CONTRIBUTING.md`.
