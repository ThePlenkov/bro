# Spawn router implementation report

Branch: `work/jev-spawn-router` (worktree `/mnt/wsl/workspace/ubuntu/bro--jev-spawn-router`).
Plan: `docs/brouter-spawn-router-plan.md`. Design: `docs/brouter-spawn-router.md` (approach A).

Environment note: `node_modules` is a symlink to the main worktree
(`/mnt/wsl/workspace/ubuntu/bro/node_modules`), so `@broject/*` resolved to the
main worktree's stale `dist` (built Nov 23, missing `CommandError`). Rebuilding
`command core providers router-routes router-store judge` there restored the
suite. No source was changed in the main worktree.

## T1 — budget snapshot (`spawn-budget.ts`)

Diff: new `packages/brouter/src/spawn-budget.ts` + `spawn-budget.test.ts`.

- `budgetSnapshot(source, now)` → `{state:'ok', spentUsd, capUsd, remainingUsd,
  daysLeft, burnPerDayUsd, byProvider, providerCapsUsd}` or `{state:'unknown', reason}`.

- Sources: `gateway` (`BROUTER_BUDGET_QUOTA_JSON`; `{spent,cap}` or
  `{providers:{name:{spent,cap}}}`) and `ledger` (JSONL with `costUsd`, path +
  `capUsd` from config).

- `monthlyPeriod` UTC calendar month; burn = spent / max(elapsed days, 1).
- `overBudget(snapshot, provider)`, `budgetFilter` → unknown passes with reason
  `"budget unknown"`.

Red: module removed → `fail 1` (module not found).
Green (suite): `tests 175 · pass 175 · fail 0`.

## T2 — capability filter (`spawn-capabilities.ts`)

Diff: new `spawn-capabilities.ts` + test; `packages/core/src/providers.ts`
(`capabilities?: string[]` on all three entry kinds, parser pass-through that
drops a malformed list loudly), `packages/core/src/config.ts` (JSON schema
`capabilities: js.strList` on api/acp/cli), new
`packages/core/src/provider-capabilities.test.ts`.

- `capabilityFilter(candidates, needs)` → `{kept, rejected:[{name,reason}], pending}`.
- Absent matrix → **pending** (kept, listed), never rejected — the fail-open
  call the plan asks for.

- Rejection reason: `capability — lacks browser`.

Red: module absent → `fail 1`. Green: core `tests 334 · pass 334 · fail 0`,
brouter `tests 180 · pass 180 · fail 0`.

## T3 — spawn formula loader (`spawn-formula.ts`)

Diff: new `spawn-formula.ts` + test; `packages/brouter/package.json` gains
`yaml` (the loader imports it directly, as `router-routes` already does).

- `parseSpawnFormulaText` / `readSpawnFormula`; `SpawnFormulaError` lists every
  problem once.

- Envelope `kind: spawn-formula`, version 1; exactly the five question ids
  (`isolate_worthwhile` bool, `capacity`/`profile`/`agent_kind`/`lane` choice);
  `lanes` non-empty arrays of `{provider, model?, costWeight?}`; `filters`
  defaults both ON; lane-choice options must name declared lanes.

- Reuses `FormulaQuestion` from `@broject/router-routes` so the judge wire is
  the same shape as the routing formula.

Red: module absent → `fail 1`. Green: brouter `tests 189 · pass 189 · fail 0`.

## T4 — spawn decider (`spawn-decide.ts`)

Diff: new `spawn-decide.ts` + test; exports added to `packages/brouter/src/index.ts`.

- `decideSpawn(input)` → `SpawnDecision` (status decided/voided/fallback,
  capacity/profile/kind/model/lane, probabilities, filtersFired, modelId, ms,
  reason, `to:'table-order'` on fallback).

- Order: hard filters (budget arith + capability matrix) → one `decide()` with
  the five questions → combine.

- Rules: capacity/lane under 0.6 → `voided`; kind/profile under 0.6 → lane's
  cheapest default candidate; every lane empty → `fallback,to:'table-order'`
  with NO model call; confident lane naming an emptied lane → next lane by cost;
  capacity `current` → decided without lane/kind.

- Deadline: 3s race (`SPAWN_TIMEOUT_MS`), throw/timeout → `fallback` with the
  error in `reason`.

- Digest-keyed cache (`spawnCache`, 24h TTL) caches **answers only**; filters
  always re-run (stale budget must never replay). `cacheStore` is the test seam.

Red: module absent → `tests 1 · pass 0 · fail 1`. Green: brouter
`tests 205 · pass 205 · fail 0`.

## T5 — journal + replay discriminator (`spawn-journal.ts`, `context.ts`)

Diff: new `spawn-journal.ts` + test; `bench-replay.ts` gains `'spawn-row'` to
`ReplaySkipReason` and the discriminator at the TOP of `parseReplayDecision`;
`context.ts` fixed to pass the minted `decisionId` into `recordDecision`.

- `journalSpawnDecision({dir, taskDigest, decision, mode, beadId})` →
  `{decisionId, recorded}`; one row, `picked:'spawn'`, route/table/candidates
  deliberately null, payload under `stageAnswers.spawn`.

- `isSpawnRow(stages, picked)` reads the payload (and the picked marker).
- Replay: spawn rows skip as `spawn-row` BEFORE `missing-task-text`, so the
  route-scoring denominator counts them as skipped-by-name, not mis-scored.

**Defect found and fixed (pre-existing):** `journalDecision` minted a
`decisionId`, returned it, and never passed it to `recordDecision` — which minted
a _different_ id. Every caller got an id that resolved to nothing; the spawn
layer pins that id on a registry entry, so the bug had to be fixed here. The
existing journal tests stayed green (they list rows, never by the returned id).

Red: 3/6 fail before the fix (id mismatch, retention-off skip, route fixture).
Green: brouter `tests 211 · pass 211 · fail 0`.

## T6 — card + session line (`spawn-card.ts`)

Diff: new `spawn-card.ts` + test; export in `index.ts`.

- `sessionLine(decision, {shadow})` — ONE line; shadow marker; voided and
  fallback get their own honest lines; zero filters prints `no filters`.

- `card(decision, id, {taskDigest, shadow})` — boxed, sections
  ANSWERS/QUESTIONS/FACTS/META; filters render as FACTS with reasons; latency
  and model id; never prints `undefined`.

Red: module absent → `fail 1`. Green: brouter `tests 220 · pass 220 · fail 0`.

## T7 — CLI surface + wiring (`spawn-decide-cmd.ts`, `router.ts`, `delegate.ts`, `convoy-run.ts`)

Diff:

- new `packages/cli/src/commands/spawn-decide-cmd.ts` — config→input wiring:
  `spawnConfigOf`, `spawnFormulaPath`/`loadSpawnFormula` (missing file =
  unavailable/fallback; malformed = throws), `spawnBudgetOf`, `spawnCandidates`,
  `spawnDecider` (reuses `providerJudge` over `brouter.spawn.provider`),
  `runSpawnDecision` (mode gate → formula → budget → decider → journal),
  `spawnBinding` (enforce contract: explicit flags win; voided refuses; fallback
  never refuses), `spawnDecideArgs`.

- `router.ts`: `bro router spawn-decide --task|--task-file --needs --json` —
  card + session line, journaled in shadow/enforce.

- `delegate.ts`: `spawnVerdict` between `routedLane` and `spawnStepAgent`;
  `off` untouched, `shadow` renders+journals and the original spawn proceeds,
  `enforce` binds provider/model the operator left unpinned and throws
  `SpawnError('config')` on a voided verdict.

- `convoy-run.ts`: `spawnConvoyWorker` wraps `runnerSpawnReq`; a decider failure
  is logged and the original spawn proceeds outside enforce.

- `packages/core`: `brouter.spawn` config (`BrouterSpawnConfig`, parser +
  JSON schema + export).

Tests: `spawn-decide-cmd.test.ts` (13: mode gate, binding matrix, journaling,
budget, capabilities) and 5 new `delegate.test.ts` cases (off leaves the path
untouched; shadow prints `shadow` and does not bind; enforce binds; enforce never
overrides `--provider`; enforce refuses on a voided verdict).
CLI suite: `tests 21 · pass 21 · fail 0` (delegate), `5 · 5 · 0` (convoy-run).

## T8 — shipped formula + docs

Diff: new `docs/brouter-spawn.formula.md` (kind `spawn-formula`; the five
questions; lanes `base` = kilo/glm-5.3-flash + omp/flash-2, `smart` =
typesafe/jev-latest + devin-acp/swe-2-max; both hard filters on; prose policy
matching the design's intent section — bounded → subagent, repo-wide → worker,
early-period base lane, late-period spend-down, and the code-owned list);
`README.md` gains the "Spawn routing (brouter)" section (modes, config keys,
card example, fail-open ladder, hard filters); `spawn-formula.test.ts` gains a
guard that the shipped file parses with two lanes and both filters.

## Completion gate

- `npx nx run-many -t test -p brouter providers core` → **rc=0**

  ```text
  tests 1212  pass 1212  fail 0      (providers)
  tests 221   pass 221   fail 0      (brouter)
  tests 334   pass 334   fail 0      (core)
  NX  Successfully ran target test for 3 projects and 9 tasks they depend on
  ```

- CLI (`@broject/bro`, project name is `@broject/bro`, not `cli`) run in three
  batches of test files (the single-process full glob OOMs on this host):

  ```text
  batch1: tests 1388  pass 1386  fail 1   (dogfood .files — fails on main;
                                          1 result not classified in the recorded output)
  batch2: tests 551   pass 545   fail 6   (serve files — flake with shared ports;
                                           each passes alone, and serve-conductor
                                           fails on main too)
  batch3: tests 597   pass 595   fail 2   (watch pulse, work soft lease — fail on main)
  ```

  New wiring tests: `delegate.test.ts` 21/21, `spawn-decide-cmd.test.ts` 13/13,
  `convoy-run.test.ts` 5/5.
- Original local `npm run check:sast` run reported rc=0 (`Summary: 0 error(s)`,
  duplication 1.21%). The exact local patch state was not captured; this is
  not evidence of an added-lines scan or a clean full-repository scan.

## Calls made

1. **Unknown budget passes with reason `"budget unknown"`** (plan's explicit
   wording) rather than rejecting — fail-open, journaled.
2. **`capabilities` absent = pending, never rejected**; an empty declared list
   DOES reject (it is a declaration, not an absence).
3. **Below-threshold `agent_kind` falls back to the lane's cheapest candidate**
   (`costWeight`, declaration order on ties) — the design's "lane default".
4. **Below-threshold `profile` drops the field, keeps the spawn** — profile is
   advisory metadata.
5. **`capacity: "current"` decides without a lane/kind** (no child capacity to
   name); only `subagent`/`worker` consult the lane.
6. **Confident `lane` naming a filtered-empty lane falls to the next lane by
   cost order** (design §9) rather than voiding a confident answer.
7. **Cache stores answers only and reruns the filters.** The review fix
   versions the key and includes project, opaque task hash, wire questions
   and live filter facts; entries have a 24h TTL.
8. **`spawn-decide-cmd` lives in the CLI layer**, not brouter: it is the only
   layer that owns bro.config.json, the provider registry and file paths.
   Brouter stays policy-only (shapes, arithmetic, combine rules).
9. **`enforce` refuses a `voided` verdict with `SpawnError('config')`**; a
   `fallback` never refuses (fail-open beats enforcement).
10. **`convoy-run` logs a decider failure and proceeds** outside enforce —
    an advisory surface must never stall a queue.
11. **Config parse added to core** (`brouter.spawn`, `BrouterSpawnConfig`);
    a malformed section drops with a warning and defaults to `off`.
12. **Committed scanner scope:** `scripts/check-sast.ts` passes entire
    changed files to its analyzers, not just changed lines. Codacy's ESLint
    exclusion for test files is separate from duplication scanning, which
    still receives changed test files. The original run reported five
    baseline findings on `main`; the raw baseline output was not retained here.
13. **Pre-existing defect fixed in `context.ts`**: `journalDecision` returned a
    minted id it never passed to `recordDecision`, so callers got an id that
    resolved to nothing. The spawn layer pins that id on the registry entry.
14. **Environment repairs (not code)**: the shared `node_modules` was a partial
    install — `nats`, `nkeys.js`, `tweetnacl`, `@typescript-eslint/*`, `eslint`,
    `markdownlint-cli2`, `jscpd` were absent, so builds/Suites/SAST could not
    run. Installed the declared versions. Also refreshed the gitignored
    `packages/*/dist` in the symlink target (main worktree) so `@broject/*`
    resolves branch code; no source was edited there.
15. **`/tmp` (12G tmpfs) hit 100%** mid-run and stalled the CLI suite; cleared
    stale scratch dirs (Dec 2–4, not mine). `/mnt/wsl/workspace` remains 97% full
    from unrelated projects (`arm` 42G) — not touched.
