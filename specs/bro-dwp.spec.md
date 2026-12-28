---
id: bro-dwp
title: 'agents steer — one-call mid-run steering for fleet workers'
status: draft
template: brotocol/spec@2
---

# bro-dwp — agents steer — one-call mid-run steering for fleet workers

## Problem

Steering a live worker today has two shapes, and both fail the "stop
it NOW" case:

- `bro msg` delivers hook-paced: the inbox file drains on the target
  session's NEXT hook, and a queued composer follow-up in the target
  TUI is consumed only when the current turn ENDS. An agent that must
  stop another agent mid-turn (runaway worker, wrong direction) cannot
  do that with msg.
- Raw herdr correction is three calls with state-dependent ordering
  (`agent get` → `agent send-keys esc` when working → `agent prompt`),
  easy to get wrong: a prompt into a working agent just queues behind
  the current turn; a prompt into a `blocked` agent is rejected.

## Design

- `AgentCapabilities` gains `steer?: boolean`; `AgentConnector` gains
  optional `steer(id, text, opts?: { interrupt?: boolean })` returning
  `{ state, interrupted }`. Capability-declared like attach/respawn —
  backends without a live input channel (native's detached process)
  never declare it, and the CLI reports the gap instead of pretending.
- herdr connector: `steer` reads the live agent state, sends
  `agent send-keys esc` + waits for the settle when the agent is
  working and `--interrupt` was requested, then submits
  `agent prompt --wait --until working`. What is proven: the prompt's
  acceptance. The interrupt's settle wait is best-effort — a timeout
  is re-verified with one fresh state read and reported as
  un-interrupted when the agent never left `working`, never claimed.
  A `blocked` agent surfaces herdr's own rejection (it needs an
  answer, not a queued prompt). The state read is loud: a transport
  failure propagates instead of silently skipping the interrupt.
- CLI: `bro agents steer <id|step> <text> [--interrupt] [--connector <n>]`
  beside `down`/`log` — one call, the same `findAgent` resolution,
  honest not-found and capability-gap verdicts.
- Skills: `agents` carries the steering ladder (between-turns prompt /
  interrupt-now steer / stop down / context msg); `msg` points urgent
  mid-turn steering at `bro agents steer`.

## Verify

herdr steer unit tests over a fake herdr bin (`HERDR_BIN_PATH`): idle →
straight prompt; working + `--interrupt` → esc, settle-wait, prompt;
working without `--interrupt` → prompt only (queued semantics made
explicit); blocked → surfaced rejection. CLI tests: usage on missing
text, capability-gap error for a backend without steer, the delivery
line through a fake steering connector, and `--`-terminated payload
never parsing as the `--interrupt` option. Targeted test files green;
the diff-scoped SAST sweep (`scripts/check-sast.ts` over the branch
diff) is green — note the whole-file eslint debt in
packages/core/src/agents.ts (bro-opz) is pre-existing on main and
outside this diff, so the sweep's scope is the branch's own files.
