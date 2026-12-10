---
template: brotocol/spec@2
id: AGT-8
title: omp — extension surface, mode bridges, native stop block, /bro + bro_status
status: draft
area: agents
parent: AGT-1
owns:
  - plugins/omp/
  - packages/agent-plugins/omp/
aliases:
  - omp
beads: []
---

# AGT-8 — omp: extension surface, mode bridges, native stop block, /bro + bro_status

## Problem

omp is pi's sibling on the same adapter-core but the only host with
**native stop blocking** (`session_stop → decision:block` +
`stop_hook_active` round-trip) and **named modes** (Plan, Goal, Vibe,
Prewalk, Advisor) bro bridges rather than reimplements. The spec pins
the extension contract, `modes.ts` as the correlation contract, and
the one host where stop refusal is `'block'` — real enforcement.

## Design

### Surface: `extension`, async, generated `bro.ts`

`plugins/omp/bro/` materialized by bundle-adapter from
`packages/agent-plugins/omp/src/omp.ts` (+ `modes.ts`, `pre/`,
`permission.ts`). Same raw-`.ts`-via-jiti loading as pi; `bro clients
install omp` or `omp plugin install`. **Single-scope contract
(bro-b7mae):** omp loads project and global copies of the same
extension without dedupe — same rule as AGT-7: a bare install
collapses to the scope already holding bro (global default);
explicit scope flags honored; convergence removes the losing scope's bro copy.

### Event mapping (HOOK_MATRIX `omp` row)

| bro event | omp native | effects |
| --------- | ---------- | ------- |
| session-start | `session_start` | context, notify |
| pre-compact | `session_before_compact` | context |
| post-compaction | `session_compact` | context |
| prompt-submit | `before_agent_start` | context |
| pre-tool | `tool_call` (separate binding) | block only — `force-push` guard |
| post-tool | `tool_result` | context, observe — `synthesized` |
| permission | `permission` hook | approve — `permission.ts` |
| stop | `session_stop` | **block** — native refusal + `stop_hook_active` |
| post-compaction | `session_compact` | context |

`nativeOnly`: `turn_end`, `session_shutdown`, `agent_settled`,
`plan_review_requested`, `goal_updated`, `before_subagent_spawn`.

### What the plugin adds — the inventory

| asset | mechanism |
| ----- | --------- |
| `/bro` | shared driver: bare → board refresh; args → `bro <args>` transcript |
| `bro_status` tool | `bro status --json` read tool |
| board widget | `setWidget`/`setStatus` — same paint path as pi |
| UX | hidden `inject()` context, `notify` toasts, mode-bridge injections |
| mode bridges | `modes.ts` injects claims/specs/judge/debt into Plan, Goal, Vibe, Prewalk, Advisor modes — omp keeps the mode UX, bro supplies the durable state |
| `WATCHDOG.md` | Advisor-mode watchdog doc materialized beside the plugin |
| permission | `permission.ts` — scoped approve |

### Stop gate — the only native block

`session_stop` returns `decision:block` + reason; `stop_hook_active`
round-trips so the once-per-aspect rule survives. omp is the
reference `StopRefusal: 'block'` host — where pi/opencode reprompt,
omp halts the settle.

### Native correlation — modes are bridges, not reimplementations

omp owns mode UX; `modes.ts` maps each mode to the bro state it
needs (Plan→claims+specs, Goal→goal beads, Advisor→judge+debt,
Prewalk→drill frames). No second "plan mode" — bro feeds the native
one.

## Requirements

- **R1** — `session_stop → decision:block` stays native; never
  downgrade to reprompt.
- **R2** — `stop_hook_active` round-trip preserved — no double-block.
- **R3** — Mode bridges inject state only; omp mode semantics
  unchanged.
- **R4** — `tool_call` stays block-only (`force-push` guard) —
  same unwired-input-override rule as pi.
- **R5** — `plugins/omp/bro/` stays generated; `check:plugins`.
- **R6** — `/bro` + `bro_status` semantics match AGT-1's shared
  driver contract exactly.

## Verify

- `host-matrix.test.ts` omp row; adapter tests; `check:plugins`.
- Live: native stop block on armed claim, mode-bridge injections
  visible in each mode, `/bro` passthrough, widget paint.

- **Scenario map** (AGT-1 §Test scenarios): applicable — S1
  session-start ctx, S2 pre-tool guard, S3 stop gate (only host
  with native `decision:block` — the scenario asserts the block
  surfaces natively, not via reprompt), S4 `/bro` dispatch
  (verified e2e — RPC `prompt` → `success:true`, `bro <args>`
  argv in FakeBro journal, `bro-command.e2e.test.ts`),
  S4f command family (`bro:goal`/`bro:loop` namespaced — omp owns
  both natively; rest bare), S7 fail-open, S9 skills, S10 native
  correlation (mode bridges:
  Plan/Goal/Vibe/Prewalk/Advisor). Pending — S5/S6/S8 driver
  verification.

## Changelog

- 2026-11-12 — v1 draft.
- 2026-11-12 — v2 rewrite: full asset inventory, mode-bridge
  correlation contract, native stop-block mechanics.
- 2026-11-12 — v3: Verify gains the AGT-1 scenario map; S3 asserts native decision:block surfacing.
- 2026-11-14 — v4: S4 `/bro` dispatch verified e2e — RPC `prompt`
  leg of `bro-command.e2e.test.ts` asserts `success:true`, identical
  `bro <args>` argv, session-start hook in the journal.
- 2026-11-14 — v5: S4f command family verified e2e — omp owns
  `/goal` + `/loop` natively, so those aliases register as
  `bro:goal`/`bro:loop` and still reach identical argv; `/drill`
  keeps its bare name (`bro-command.e2e.test.ts`).
- 2026-11-14 — v6: install contract gains the single-scope rule
  (bro-b7mae) — same `ClientSpec.singleScope` collapse as AGT-7;
  omp shares pi's loose-extension loading shape so the collision
  class is identical.
