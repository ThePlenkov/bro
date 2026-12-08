# brouter spawn router — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Design: `docs/brouter-spawn-router.md` (approach A). v1 scope: worker-spawning paths only
(`delegate --detach`, `convoy-run`); modes `off` (default) / `shadow` / `enforce`.

**Conventions (repo AGENTS.md)**: green-first; cognitive complexity ≤15; JSONC via parser;
fail loudly; per-package tests via nx (`npx nx run brouter:test`, `npx nx run providers:test`,
`npx nx run core:test`); commit per task on the feature branch; no push.

## File structure

| File                                                            | Responsibility                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `packages/brouter/src/spawn-budget.ts`                          | budget snapshot + period burn arithmetic; unknown-degradation                  |
| `packages/brouter/src/spawn-capabilities.ts`                    | capability matrix parse + task `needs` matching + filter reasons               |
| `packages/brouter/src/spawn-formula.ts`                         | spawn formula file loader (frontmatter contract) + lane/candidate config       |
| `packages/brouter/src/spawn-decide.ts`                          | question assembly, systemone lane call, confidence combining, fail-open ladder |
| `packages/brouter/src/spawn-card.ts`                            | session line + full card rendering (text)                                      |
| `packages/brouter/src/spawn-journal.ts`                         | spawn row build + replay discriminator                                         |
| `packages/cli/src/commands/router.ts` and `spawn-decide-cmd.ts` | `bro router spawn-decide` surface (`off` default)                              |
| `packages/cli/src/commands/delegate.ts` and `convoy-run.ts`     | consult decider behind `brouter.spawn.mode`                                    |
| `docs/brouter-spawn.formula.md`                                 | the shipped example formula                                                    |
| test files beside each source (`*.test.ts`)                     | Node test runner                                                               |

## Task 1 — budget snapshot (spawn-budget.ts)

- [x] Test first: monthly period, known spend → `burnPerDay`, `overBudget(provider)`; missing source → `{ state: "unknown" }` and filter passes with reason `"budget unknown"`.
- [x] Interface: `budgetSnapshot(source, now) → { state: "ok", spentUsd, capUsd, remainingUsd, daysLeft, burnPerDayUsd } | { state: "unknown", reason }`. Sources: `gateway` (env `BROUTER_BUDGET_QUOTA_JSON`: `{"spent":1,"cap":2}` shape) and `ledger` (JSONL file with `costUsd` fields, path from config).
- [x] Implement; run `npx nx run brouter:test`; commit `feat(brouter): spawn budget snapshot`.

## Task 2 — capability filter (spawn-capabilities.ts)

- [x] Test first: provider entry `capabilities: ["slack","atlassian"]`; task `needs: ["slack"]` → passes with no reason; `needs: ["browser"]` → rejected with reason; unknown need on unknown provider → pending (not rejected).
- [x] Interface: `capabilityFilter(candidates, needs) → { kept, rejected: [{name, reason}], pending }`. `capabilities` is a new optional field on provider entries in config; the loader passes it through.
- [x] Implement + wire field into the providers config schema; run providers + brouter tests; commit `feat(brouter): capability filter for spawn candidates`.

## Task 3 — spawn formula loader (spawn-formula.ts)

- [x] Test first: loads `docs/brouter-spawn.formula.md`-style file: frontmatter `questions` (ids/types), `lanes` (`base`/`smart` → arrays of `{provider, model, costWeight}`), `filters` (budget/capability declarations); rejects malformed frontmatter loudly.
- [x] Reuse the existing formula frontmatter conventions where they overlap; new keys are additive.
- [x] Implement; commit `feat(brouter): spawn formula loader`.

## Task 4 — spawn decider (spawn-decide.ts)

- [x] Test first with a fake systemone client: one request, five questions (`isolate_worthwhile` noul; `capacity` choice; `profile` choice; `agent_kind` choice; `lane` choice) → answers mapped; below-threshold `capacity`/`lane` → decision `{status:"voided", reason}`; below-threshold `kind`/`profile` → lane default; filters run BEFORE the model call; all-lanes-empty → `{status:"fallback", to:"table-order"}`.
- [x] Interface: `decideSpawn(input: { taskDigest, needs, budget, candidates, formula, decider }) → SpawnDecision` where `SpawnDecision = { status: "decided"|"voided"|"fallback", capacity?, profile?, kind?, model?, lane?, probabilities, filtersFired, modelId, ms }`. Uses `systemoneCall` from `@broject/providers` with the configured lane entry; timeout 3s; digest-keyed cache via `decision-cache`.
- [x] Implement; run brouter tests; commit `feat(brouter): spawn decider on the systemone wire`.

## Task 5 — journal + replay discriminator (spawn-journal.ts, context.ts)

- [x] Test first: `journalSpawnDecision` writes one self-describing row (`kind: "spawn"` payload with questions/probabilities/filters/final); `parseReplayDecision` returns `{ skip: true, reason: "spawn-row" }` for it and route scoring skips without corrupting the denominator; exactly one row per spawn (the spawn path never calls `decideRoute`).
- [x] Implement; run brouter tests; commit `feat(brouter): spawn decision journal`.

## Task 6 — card + session line (spawn-card.ts)

- [x] Test first: `sessionLine(decision)` → single line: `▸ brouter: <capacity> · <kind>/<model> (<lane>) — decided by Jev · <filters summary> · <ms>`; shadow adds the `shadow` marker; `card(decision, id)` → the boxed multi-line card: task digest, per-question top answer + probability, filters as FACTS with reasons, latency, model id; `voided`/`fallback` statuses render their own honest line.
- [x] Implement; commit `feat(brouter): spawn decision card`.

## Task 7 — CLI surface + wiring

- [x] `bro router spawn-decide (--task "<digest>" or --task-file f) [--needs a,b]` runs a new ask (`off` default) and prints the card; shadow and enforce write a journal row.
- [x] Wire `delegate --detach` and `convoy-run`: `off` leaves the spawn untouched; `shadow` prints and journals without binding; `enforce` binds both worker paths while preserving operator pins.
- [x] Test first at the command layer with a fake decider (off/shadow/enforce × flag-override); run cli + brouter tests; commit `feat(cli): spawn decision surface and wiring`.

## Task 8 — shipped formula + docs

- [x] `docs/brouter-spawn.formula.md`: example with `base` and `smart` lanes from the repository's provider registry, budget and capability filters, and prose policy.
- [x] README section (brouter): modes, config keys, card example, fail-open ladder.
- [x] Original implementation evidence: targeted brouter, providers, core and CLI wiring tests passed; the broader CLI batches did not all pass. See the [implementation report](../.evidence/spawn-router/impl-report.md) for counts and baseline comparisons.

## Completion gate

Use the [implementation report](../.evidence/spawn-router/impl-report.md) for
the recorded test and scanner scope. A reported local scanner result is not
a full-repository or full-CLI green gate.
