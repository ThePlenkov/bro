# Fleet decision plane — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the shipped spawn decider into the one fleet decision plane: every child-capacity path asks `bro router spawn-decide` (or its in-process twin), against one static roster, one stacked day/week/month budget, one journal, with walls as filter facts and a bounded re-decision on a wall.

**Architecture:** Policy stays in `packages/brouter` (pure: filters, combine rules, journal rows); config shapes stay in `packages/core` (no vendor names); wiring stays in `packages/cli` (config, registry, walls, call sites). One new CLI seam, `siteSpawnVerdict`, is the only function a spawn path calls; `delegate --detach`, convoy, loop and `bro agents run|up` on the herdr connector all go through it. The OpenCode adapter gets one RPC method that shells to the CLI surface. The capability matrix needs no task: its home is settled by shipped code — provider-entry `capabilities` already parses for all three kinds and the spawn wiring already feeds it to the filter; this plan only makes sure new candidate sources (aliases, Task 7) carry it.

**Tech Stack:** TypeScript (Node ≥ 26.4, ESM, `.ts` imports), `node:test` + `node:assert/strict` run through `tsx --test`, Nx per-package targets, `yaml` for formula frontmatter, the existing router-store journal.

**Spec:** `docs/jev-decision-plane-design.md` (sections 1–10 under "Design"). Predecessor: `docs/brouter-spawn-router.md`, `docs/brouter-spawn-router-plan.md`.

## Global Constraints

- Vendor-neutral, OSS-safe: no company names, internal URLs, endpoints or internal model names in code, tests, docs or config examples. Operator specifics are placeholders (`provider-a`, `provider-b`, `decider-a`, `model-1`, `https://decider.example.invalid`). Three gates enforce this, and none of them stands in for another:
  - **core-vendor probe** (the design's gate for `packages/core`): the `core-vendor` guard probe (`packages/cli/src/guard-probes.ts:166`), armed by the `core-vendor-boundary` guard in `bro.config.json` with that guard's term list. Run it with `npm run build && node packages/cli/dist/index.js guard test core-vendor-boundary --event stop`; every clause line is printed, and the `probe:core-vendor` line must read `miss` (no vendor term in `packages/core/src`). A `FIRE` names the offending `file:line`.
  - **docs and config-example neutrality test** (Task 14): asserts that the shipped formula lanes and the operator-guide config example use only placeholder names, carry no multi-segment routed model id, and name no URL host outside `.invalid`.
  - `npm run check:provider-neutral` stays green. Scope note: that script greps only `packages/**/*.ts` for one hard-coded vendor literal; it checks no docs, no config examples and no other names, so it is a regression check, not the neutrality gate.
- Test isolation: the journal store is global (`${XDG_STATE_HOME:-~/.local/state}/brouter/router.db`, `packages/router-store/src/path.ts`). Every test file this plan creates or extends that can reach the journal, the registry or the user config points both XDG roots at a scratch dir before its first test, as `spawn-journal.test.ts:25` does: `const scratch = scratchDir('<file>-'); process.env['XDG_STATE_HOME'] = join(scratch, 'state'); process.env['XDG_CONFIG_HOME'] = join(scratch, 'config');` (brouter has `scratchDir` in `test-fixtures.ts`; cli files use `mkdtempSync(join(tmpdir(), '<file>-'))`). Each task below names the files this applies to.
- Design reconciliation (§2 vs Verify): design §2 says "a candidate naming an unconfigured provider stays a config error", while the design's Verify line says "fail-open edges: no spawn refusal anywhere", and the shipped formula's lanes are placeholders an operator may not have configured. This plan keeps the shipped behaviour and pins it: an unconfigured provider name, or an alias with zero routes, is an **unavailable candidate** (filtered, journaled, warned on stderr), never a thrown config error. A _malformed_ formula (bad shape, `provider` and `alias` together) stays the shipped config error. Task 7 pins both with tests.
- Arithmetic is code: dates, period windows, spend sums and cap comparisons never reach the model as questions; the model sees facts.
- Fail-open: no decider, a throw, a timeout, emptied lanes, an unknown spend source → the shipped `fallback` / pass-through, journaled. The only refusals are enforce-mode: a `voided` verdict, `capacity: current`, a pinned decision id that is not in the journal.
- Shadow never acts: it decides, journals and renders a card marked `shadow`; nothing is filtered from a live spawn.
- Operator precedence everywhere: `--provider`, `--model`, `--profile`, `--class` and convoy class labels are never overridden; a declared `fleet.routing` chain is the operator's choice (the decider fills only the model inside the chain head's provider).
- The spawn path never pays a live catalog probe: a `cli` entry's `models` shell template is never executed; the 3000 ms `SPAWN_TIMEOUT_MS` deadline stands.
- Repo conventions (`AGENTS.md`, `CONTRIBUTING.md`): cognitive complexity ≤ 15 per function; computed-key writes via `Object.defineProperty` / reads via `Object.hasOwn` + `Reflect.get`; fail loudly on malformed config; never hand-edit generated files (`plugins/opencode/bro/*`, `packages/cli/schemas/bro.config.schema.json`, the embedded spawn formula) — run their generator and freshness check.
- Setup once per worktree: `npm ci`. Single-file test runs use the package's own runner, e.g. `(cd packages/brouter && npx tsx --test src/spawn-budget.test.ts)`; package suites use `npx nx run brouter:test`, `npx nx run core:test`, `npx nx run cli:test`.
- One commit per task on the feature branch, conventional message; never push from a task.

## Review Focus

1. **Two deciders armed on one spawn** — `fleet.matrix` at `enforce` and a spawn site at `enforce` on the same spawn. Expected: the spawn decider demotes itself to shadow for that spawn and journals why; exactly one mechanism binds. (Test in Task 9.)
2. **A week that crosses a month boundary** — 2026-12-28 → 2027-01-04. Expected: weekly spend counts January rows, monthly does not (priced-only case: a $4 row on 2027-01-02 gives `weekly: 4` for the week of 2026-12-28 and December's `monthly` excludes it); an unpriced row dated in January does not mark December's monthly spend unknown. (Tests in Task 1.)
3. **A gateway spend read that is half-shaped** — `spent` without any cap, a negative or non-finite number. Expected: that period is dropped (or the source is `unknown`), never read as a zero cap that rejects every candidate. (Test in Task 2.)
4. **A pinned decision id the journal cannot find, and a journal that cannot write.** Expected: when the ask's own journal write does not land (`recorded: false`, e.g. an unwritable store), the ask's JSON carries **no** `decisionId`, so the client spawns unpinned and bro decides in-path (fail-open, no refusal). A pin that still misses (wrong repo context, a typo) refuses under enforce with a message naming the id; shadow warns and spawns unbound. (Tests in Task 10.)
5. **A wall storm** — the same step dies walled on every respawn. Expected: the re-decide cap holds across respawns because `redecides` lives on the registry entry and `commitSpawn` carries it forward on a walled respawn that has no new re-decided pick (it resets only after a non-walled exit); once the cap is spent the shipped `onWall` walk takes over unchanged. Three sequential walled respawns ask the decider exactly once. (Tests in Task 12.)

---

## File Structure

| File                                                                                           | Responsibility                                                                                                                    | Task          |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `packages/brouter/src/spawn-budget.ts`                                                         | period windows (day/week/month), ledger spend per window                                                                          | 1             |
| `packages/brouter/src/spawn-spend.ts` (new)                                                    | per-provider spend snapshots, fleet pool, stacked-cap filter                                                                      | 2, 3          |
| `packages/brouter/src/spawn-decide.ts`                                                         | consumes fleet budget, walls, failure state, chain restriction, alias guard, kind note                                            | 3, 5, 6, 7    |
| `packages/brouter/src/spawn-formula.ts`                                                        | `filters.walls`, lane `alias` entries                                                                                             | 5, 7          |
| `packages/brouter/src/spawn-journal.ts`                                                        | payload v3 (site, parent link, attempt, notes), read surface                                                                      | 8             |
| `packages/brouter/src/index.ts`                                                                | re-exports for every new brouter name                                                                                             | 2, 3, 6, 8    |
| `packages/core/src/brouter.ts`                                                                 | `brouter.spawn.sites`, `.budget.periods`, `.redecide`, `spawnModeFor`                                                             | 4             |
| `packages/core/src/providers.ts`                                                               | `providers.<name>.spend`                                                                                                          | 4             |
| `packages/core/src/config.ts`                                                                  | JSON-schema fragments for the new keys                                                                                            | 4             |
| `packages/core/src/agents.ts`                                                                  | registry provenance: `spawnDecision`, `redecides`; `RedecidedPick`, `nextRedecides` (core owns the type `SpawnSpec` carries)      | 10, 12        |
| `packages/cli/src/commands/spawn-decide-cmd.ts`                                                | wiring: fleet budget, walls, roster resolution, per-site mode, chain binding, `--journal`                                         | 3, 5, 7, 8, 9 |
| `packages/cli/src/commands/spawn-site.ts` (new)                                                | `siteSpawnVerdict` — the one call every spawn path makes                                                                          | 9, 10, 12     |
| `packages/cli/src/commands/spawn-redecide.ts` (new)                                            | failure state off a registry entry, cap check                                                                                     | 12            |
| `packages/cli/src/commands/delegate.ts`, `delegate-cli.ts`, `convoy-run.ts`                    | call `siteSpawnVerdict`                                                                                                           | 9, 10         |
| `packages/cli/src/commands/agents.ts`, `agent-connectors/types.ts`, `agent-connectors/core.ts` | `--spawn-decision`, herdr site, `RedecidedPick` re-export, provenance re-stamp in `commitSpawn`, redecided pick in the chain walk | 10, 12        |
| `packages/cli/src/commands/loop-spawn-verdict.ts` (new), `loop-routing.ts`                     | loop site                                                                                                                         | 11            |
| `packages/agent-plugins/opencode/src/rpc.ts`, `opencode.ts`                                    | `spawnDecide` RPC method                                                                                                          | 13            |
| `skills/herdr-orchestrate/SKILL.md`                                                            | ask-then-pin instructions (UX, not the gate)                                                                                      | 13            |
| `docs/brouter-spawn.formula.md`, `docs/brouter-spawn-router.md`                                | fleet formula (placeholder lanes), operator docs                                                                                  | 14            |
| `packages/brouter/src/spawn-formula.test.ts`                                                   | walls declared; docs and config-example neutrality test                                                                           | 14            |
| `packages/cli/src/commands/router-spawn.test.ts`                                               | scripted replay + fail-open edges + config smoke                                                                                  | 15            |

Tests sit beside their sources as `*.test.ts` (existing files are extended; new sources get a new sibling test file).

---

### Task 1: Period windows and ledger spend per window

**Files:**

- Modify: `packages/brouter/src/spawn-budget.ts`
- Test: `packages/brouter/src/spawn-budget.test.ts`

**Interfaces:**

- Consumes: existing `monthlyPeriod`, `scanLedger`, `ledgerProblem` internals.
- Produces:
  - `export type BudgetPeriodKind = 'daily' | 'weekly' | 'monthly'`
  - `export const BUDGET_PERIODS: readonly BudgetPeriodKind[]` = `['daily', 'weekly', 'monthly']` (this order is the order every period list is emitted in)
  - `export function dailyPeriod(now: number): BudgetPeriod` — UTC calendar day
  - `export function weeklyPeriod(now: number): BudgetPeriod` — ISO week, Monday 00:00 UTC inclusive to next Monday exclusive
  - `export function periodWindow(kind: BudgetPeriodKind, now: number): BudgetPeriod`
  - `export function ledgerWindowSpend(path: string, kinds: readonly BudgetPeriodKind[], now: number, provider?: string): Partial<Record<BudgetPeriodKind, number>> | BudgetUnknown`

- [ ] **Step 1: Write the failing tests**

```ts
describe('period windows', () => {
  const now = Date.parse('2026-12-28T15:00:00Z'); // a Monday
  test('daily is the UTC calendar day', () => {
    assert.deepEqual(dailyPeriod(now), {
      start: Date.parse('2026-12-28T00:00:00Z'),
      end: Date.parse('2026-12-29T00:00:00Z'),
    });
  });
  test('weekly is the ISO week and may cross a month boundary', () => {
    assert.deepEqual(weeklyPeriod(Date.parse('2027-01-03T23:00:00Z')), {
      start: Date.parse('2026-12-28T00:00:00Z'),
      end: Date.parse('2027-01-04T00:00:00Z'),
    });
  });
  test('periodWindow monthly equals monthlyPeriod', () => {
    assert.deepEqual(periodWindow('monthly', now), monthlyPeriod(now));
  });
});

describe('ledgerWindowSpend', () => {
  test('sums each window, optionally per provider', () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2026-12-25T09:00:00Z', provider: 'provider-a', costUsd: 3 },
      { ts: '2026-12-02T09:00:00Z', provider: 'provider-b', costUsd: 5 },
    ]);
    const now = Date.parse('2026-12-28T15:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now), {
      daily: 2,
      weekly: 2,
      monthly: 10,
    });
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now, 'provider-a'), {
      daily: 2,
      weekly: 2,
      monthly: 5,
    });
  });
  test('a January row counts toward the crossing week, not December', () => {
    const path = writeLedger([
      { ts: '2027-01-02T09:00:00Z', provider: 'provider-a', costUsd: 4 },
      { ts: '2027-01-02T10:00:00Z', provider: 'provider-a' }, // unpriced, outside December
    ]);
    const now = Date.parse('2026-12-31T12:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, ['monthly'], now), { monthly: 0 });
    const weekly = ledgerWindowSpend(path, ['weekly'], Date.parse('2027-01-03T12:00:00Z'));
    assert.equal('state' in weekly ? weekly.state : 'ok', 'unknown'); // unpriced row inside the week
  });
  test('priced-only crossing week: weekly counts the January row, December monthly does not', () => {
    const path = writeLedger([{ ts: '2027-01-02T09:00:00Z', provider: 'provider-a', costUsd: 4 }]);
    // the week of 2026-12-28 (Mon) .. 2027-01-04 (Mon, exclusive), asked from a December day
    const now = Date.parse('2026-12-30T12:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, ['weekly', 'monthly'], now), {
      weekly: 4,
      monthly: 0,
    });
  });
});
```

`writeLedger(rows)` is a test helper writing JSONL into the file's existing scratch dir. This file reads only explicit ledger paths, never the journal, so it needs no XDG pin.

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-budget.test.ts)`
Expected: FAIL — `dailyPeriod` / `ledgerWindowSpend` is not exported.

- [ ] **Step 3: Implement in `spawn-budget.ts`**

Widen `BudgetPeriodKind`; add the three window functions; `ledgerWindowSpend` scans the ledger once over the union of the requested windows (min start, max end), applies `ledgerProblem` per requested window (so an unpriced row only shadows the window it falls in), then sums `periodSpend` per window. `periodOf` keeps returning the monthly window (the shipped snapshot is unchanged).

- [ ] **Step 4: Run to verify pass**

Run: `(cd packages/brouter && npx tsx --test src/spawn-budget.test.ts)`
Expected: PASS, including every pre-existing test.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src/spawn-budget.ts packages/brouter/src/spawn-budget.test.ts
git commit -m "feat(brouter): daily and weekly budget windows beside monthly"
```

---

### Task 2: Per-provider spend snapshots

**Files:**

- Create: `packages/brouter/src/spawn-spend.ts`
- Modify: `packages/brouter/src/index.ts`
- Test: `packages/brouter/src/spawn-spend.test.ts`

**Interfaces:**

- Consumes: `BudgetPeriodKind`, `BUDGET_PERIODS`, `periodWindow`, `ledgerWindowSpend`, `BudgetPeriod` (Task 1).
- Produces:
  - `export interface PeriodCaps { daily?: number; weekly?: number; monthly?: number }`
  - `export interface ProviderSpendSource { source: 'gateway' | 'ledger'; env?: string; path?: string; caps?: PeriodCaps }`
  - `export interface PeriodSpend { period: BudgetPeriodKind; window: BudgetPeriod; spentUsd: number; capUsd: number }`
  - `export type SpendSnapshot = { state: 'ok'; source: 'gateway' | 'ledger'; periods: PeriodSpend[] } | { state: 'unknown'; reason: string }`
  - `export function providerSpendSnapshot(provider: string, src: ProviderSpendSource, now: number): SpendSnapshot`

Rules the tests pin: a `ledger` source reads only rows whose `provider` equals the entry name and emits only periods `caps` declares (no caps → `unknown`, reason `providers.<name>.spend declares no caps`). A `gateway` source reads the env var `src.env` as JSON shaped `{ "<period>": { "spent": n, "cap"?: n } }`, or the legacy `{ "spent": n, "cap": n }` meaning monthly; a period's cap is `caps[period]` when declared, else the JSON `cap`; a period with no cap from either side, or a non-finite/negative number, is dropped; no periods left → `unknown`.

- [ ] **Step 1: Write the failing tests**

New file `spawn-spend.test.ts` opens with the Global Constraints scratch pin (`scratchDir('brouter-spawn-spend-')`, both XDG roots) before its first test; Task 3 adds a `decideSpawn` case to this package, so the pin is in place from the start.

```ts
const now = Date.parse('2026-12-28T15:00:00Z');
test('ledger source: own rows, declared periods only, in BUDGET_PERIODS order', () => {
  const path = writeLedger([
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
    { ts: '2026-12-02T09:00:00Z', provider: 'provider-a', costUsd: 3 },
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-b', costUsd: 50 },
  ]);
  const snap = providerSpendSnapshot(
    'provider-a',
    { source: 'ledger', path, caps: { monthly: 20, daily: 2 } },
    now
  );
  assert.equal(snap.state, 'ok');
  assert.deepEqual(snap.state === 'ok' && snap.periods.map(p => [p.period, p.spentUsd, p.capUsd]), [
    ['daily', 2, 2],
    ['monthly', 5, 20],
  ]);
});
test('gateway source: config caps win, JSON caps fill, capless periods drop', () => {
  process.env['TEST_SPEND_A'] = JSON.stringify({
    daily: { spent: 1 },
    weekly: { spent: 4, cap: 10 },
    monthly: { spent: 7 },
  });
  const snap = providerSpendSnapshot(
    'provider-a',
    { source: 'gateway', env: 'TEST_SPEND_A', caps: { daily: 3 } },
    now
  );
  assert.deepEqual(snap.state === 'ok' && snap.periods.map(p => [p.period, p.spentUsd, p.capUsd]), [
    ['daily', 1, 3],
    ['weekly', 4, 10],
  ]);
});
test('gateway source: legacy {spent,cap} is monthly', () => {
  process.env['TEST_SPEND_A'] = '{"spent":1,"cap":2}';
  const snap = providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now);
  assert.deepEqual(snap.state === 'ok' && snap.periods.map(p => p.period), ['monthly']);
});
test('half-shaped or missing reads are unknown, never a zero cap', () => {
  process.env['TEST_SPEND_A'] = '{"daily":{"spent":-1,"cap":5},"weekly":{"spent":3}}';
  assert.equal(
    providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now).state,
    'unknown'
  );
  delete process.env['TEST_SPEND_A'];
  assert.deepEqual(
    providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now),
    {
      state: 'unknown',
      reason: 'TEST_SPEND_A is not set',
    }
  );
  assert.deepEqual(providerSpendSnapshot('provider-a', { source: 'gateway' }, now), {
    state: 'unknown',
    reason: 'providers.provider-a.spend gateway source names no env',
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-spend.test.ts)`
Expected: FAIL — cannot find module `./spawn-spend.ts`.

- [ ] **Step 3: Implement `providerSpendSnapshot` in `spawn-spend.ts`; export the new names from `index.ts`**

One small decoder per source kind, dispatched from a `{ gateway, ledger }` record (data-driven, keeps each function under the complexity bar). Reuse the finite/non-negative guard pattern from `spawn-budget.ts`.

- [ ] **Step 4: Run to verify pass**

Run: `(cd packages/brouter && npx tsx --test src/spawn-spend.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src/spawn-spend.ts packages/brouter/src/spawn-spend.test.ts packages/brouter/src/index.ts
git commit -m "feat(brouter): per-provider spend snapshots with stacked periods"
```

---

### Task 3: Fleet pool, stacked-cap filter, decider consumption

**Files:**

- Modify: `packages/brouter/src/spawn-spend.ts`, `packages/brouter/src/spawn-decide.ts`, `packages/brouter/src/index.ts`
- Test: `packages/brouter/src/spawn-spend.test.ts`, `packages/brouter/src/spawn-decide.test.ts`

**Interfaces:**

- Consumes: Task 2 names; existing `budgetFilter`, `BudgetSnapshot`, `BudgetSource`.
- Produces:
  - `export interface FleetBudgetInput { global: BudgetSnapshot; globalSource?: BudgetSource; globalCaps?: PeriodCaps; providers: Record<string, SpendSnapshot> }`
  - `export interface FleetBudget { global: BudgetSnapshot; pool: SpendSnapshot; providers: Record<string, SpendSnapshot> }`
  - `export function fleetBudget(input: FleetBudgetInput, now: number): FleetBudget`
  - `export function stackedBudgetFilter(budget: FleetBudget, provider: string): { pass: boolean; reason?: string }`
  - `SpawnDecideInput.fleetBudget?: FleetBudget` — when present, `budgetPass` calls `stackedBudgetFilter` instead of `budgetFilter`.

Pool rule: a `ledger` `globalSource` → `ledgerWindowSpend` over the periods `globalCaps` declares (the legacy `capUsd` counts as `monthly`); a `gateway` `globalSource` → the monthly figure of `global` only; no `globalSource` → per declared period, the sum of every `ok` provider snapshot that reports that period ("the pool sums what is declared"); nothing declared → `unknown`. Filter order: the provider's own snapshot (any exhausted period rejects), then the pool (any exhausted period rejects), then the shipped `budgetFilter(global, provider)`. Reason copy, exact: `over budget — <provider> <period> $<spent> of $<cap> (<source>)` and `over budget — fleet <period> $<spent> of $<cap> (<source>)`, amounts `toFixed(2)`. An `unknown` provider snapshot passes with reason `<provider> spend unknown — <reason>`.

- [ ] **Step 1: Write the failing tests**

```ts
const ok = (periods: Array<[BudgetPeriodKind, number, number]>): SpendSnapshot => ({
  state: 'ok',
  source: 'ledger',
  periods: periods.map(([period, spentUsd, capUsd]) => ({
    period,
    window: periodWindow(period, now),
    spentUsd,
    capUsd,
  })),
});
test('a provider over its own daily cap is removed while the pool has room', () => {
  const b = fleetBudget(
    {
      global: { state: 'unknown', reason: 'x' },
      globalCaps: { weekly: 100 },
      providers: { 'provider-a': ok([['daily', 2, 2]]), 'provider-b': ok([['daily', 1, 5]]) },
    },
    now
  );
  assert.deepEqual(stackedBudgetFilter(b, 'provider-a'), {
    pass: false,
    reason: 'over budget — provider-a daily $2.00 of $2.00 (ledger)',
  });
  assert.equal(stackedBudgetFilter(b, 'provider-b').pass, true);
});
test('an exhausted pool period removes every provider', () => {
  const b = fleetBudget(
    {
      global: { state: 'unknown', reason: 'x' },
      globalCaps: { weekly: 3 },
      providers: { 'provider-a': ok([['weekly', 2, 10]]), 'provider-b': ok([['weekly', 1, 10]]) },
    },
    now
  );
  assert.match(
    stackedBudgetFilter(b, 'provider-b').reason ?? '',
    /^over budget — fleet weekly \$3\.00 of \$3\.00/
  );
});
test('an unknown provider source passes, journaled', () => {
  const b = fleetBudget(
    {
      global: { state: 'unknown', reason: 'x' },
      providers: { 'provider-a': { state: 'unknown', reason: 'TEST_SPEND_A is not set' } },
    },
    now
  );
  assert.deepEqual(stackedBudgetFilter(b, 'provider-a'), {
    pass: true,
    reason: 'provider-a spend unknown — TEST_SPEND_A is not set',
  });
});
```

In `spawn-decide.test.ts`, add one placeholder fixture that Tasks 3, 5, 6 and 7 all reuse (the file's existing fixtures stay untouched):

```ts
const FLEET = parseSpawnFormulaText(
  `---
kind: spawn-formula
questions:
  isolate_worthwhile: { type: bool }
  capacity: { type: choice, options: [current, subagent, worker] }
  profile: { type: choice, options: [sweep, feature] }
  agent_kind: { type: choice }
  lane: { type: choice, options: [base, smart] }
lanes:
  base:
    - { provider: provider-a, model: model-1, costWeight: 1 }
    - { provider: provider-b, model: model-2, costWeight: 1.5 }
  smart:
    - { provider: provider-c, model: model-3, costWeight: 9 }
---
Bounded work stays close.
`,
  'fleet.md'
);
const FLEET_INPUT: SpawnDecideInput = {
  taskDigest: 't',
  needs: [],
  candidates: [],
  budget: { state: 'unknown', reason: 'none' },
  formula: FLEET,
};
// The file's existing `answer(...)` and `fakeJudge(table)` helpers (spawn-decide.test.ts:40-80);
// `fakeJudge` returns `{ judge, calls }`. Each test builds its own pair so `calls` never leaks.
const FLEET_ANSWERS = {
  isolate_worthwhile: answer({ type: 'noul', noul: 0.81 }),
  capacity: answer({ choice: 'worker', probabilities: { worker: 0.9 } }),
  profile: answer({ choice: 'feature', probabilities: { feature: 0.75 } }),
  agent_kind: answer({
    choice: 'provider-a/model-1',
    probabilities: { 'provider-a/model-1': 0.9 },
  }),
  lane: answer({ choice: 'base', probabilities: { base: 0.9 } }),
};
const fleetJudge = (patch: Partial<typeof FLEET_ANSWERS> = {}) =>
  fakeJudge({ ...FLEET_ANSWERS, ...patch });

test('decideSpawn filters on the fleet budget when one is supplied', async () => {
  const fleet = fleetBudget(
    {
      global: { state: 'unknown', reason: 'x' },
      providers: { 'provider-a': ok([['daily', 9, 9]]) },
    },
    now
  );
  const { judge } = fleetJudge();
  const d = await decideSpawn({ ...FLEET_INPUT, fleetBudget: fleet, decider: judge });
  assert.ok(
    d.filtered?.some(
      f => f.name === 'provider-a/model-1' && f.reason.startsWith('over budget — provider-a daily')
    )
  );
  assert.equal(d.kind, 'provider-b');
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-spend.test.ts src/spawn-decide.test.ts)`
Expected: FAIL — `fleetBudget` not exported; `fleetBudget` input field ignored.

- [ ] **Step 3: Implement `fleetBudget`, `stackedBudgetFilter`; thread `fleetBudget` through `budgetPass`**

`budgetPass` picks the verdict function once: `input.fleetBudget === undefined ? s => budgetFilter(budget, s) : s => stackedBudgetFilter(input.fleetBudget, s)`. `spawnFacts.sourceFacts` gains `pool` and `providers` summaries (period, spent, cap, source) so cache keys change when spend changes.

- [ ] **Step 4: Run to verify pass**

Run: `npx nx run brouter:test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src
git commit -m "feat(brouter): stacked fleet budget filter — per provider and pooled"
```

---

### Task 4: Config surface — spend, periods, sites, re-decide cap

**Files:**

- Modify: `packages/core/src/brouter.ts`, `packages/core/src/providers.ts`, `packages/core/src/config.ts`, `packages/core/src/index.ts`
- Generated: `packages/cli/schemas/bro.config.schema.json` (via generator)
- Test: `packages/core/src/brouter.test.ts`, `packages/core/src/providers.test.ts`, `packages/core/src/config-schema.test.ts`

**Interfaces:**

- Produces (core, exported from `index.ts`):
  - `export const SPAWN_SITES = ['delegate', 'convoy', 'loop', 'herdr'] as const; export type SpawnSite = (typeof SPAWN_SITES)[number]`
  - `export interface SpawnPeriodCaps { daily?: number; weekly?: number; monthly?: number }`
  - `BrouterSpawnConfig.sites?: Partial<Record<SpawnSite, 'off' | 'shadow' | 'enforce'>>`
  - `BrouterSpawnConfig.budget.periods?: SpawnPeriodCaps` (legacy `capUsd` keeps meaning "monthly global cap")
  - `BrouterSpawnConfig.redecide?: { max: number }` — integer 0..3; `export const SPAWN_REDECIDE_DEFAULT = 1`
  - `export function spawnModeFor(cfg: BrouterSpawnConfig, site: SpawnSite): BrouterSpawnConfig['mode']` — `cfg.sites?.[site] ?? cfg.mode` (own-key read)
  - `export interface ProviderSpendConfig { source: 'gateway' | 'ledger'; env?: string; path?: string; caps?: SpawnPeriodCaps }` and `spend?: ProviderSpendConfig` on all three `ProviderEntry` kinds

Validation (loud, matching the `rateGate` discipline): a present-but-malformed `spend` drops the provider entry with `bro.config: providers.<name>.spend …` on stderr (gateway needs a valid env-var name — reuse `isEnvName`; ledger needs a non-empty `path`; caps finite ≥ 0). A malformed `sites` value drops that one site with a warning; an out-of-range `redecide.max` drops the field with a warning.

- [ ] **Step 1: Write the failing tests**

```ts
test('per-site mode overrides the global mode', () => {
  const cfg = parseBrouter({
    spawn: { mode: 'shadow', sites: { herdr: 'enforce', loop: 'bogus' } },
  })!.spawn!;
  assert.equal(spawnModeFor(cfg, 'herdr'), 'enforce');
  assert.equal(spawnModeFor(cfg, 'loop'), 'shadow'); // bogus dropped
  assert.equal(spawnModeFor(cfg, 'delegate'), 'shadow');
});
test('budget periods and the re-decide cap parse', () => {
  const s = parseBrouter({
    spawn: {
      mode: 'off',
      budget: { source: 'ledger', path: 'l.jsonl', periods: { daily: 5, weekly: 20 } },
      redecide: { max: 2 },
    },
  })!.spawn!;
  assert.deepEqual(s.budget?.periods, { daily: 5, weekly: 20 });
  assert.deepEqual(s.redecide, { max: 2 });
  assert.equal(
    parseBrouter({ spawn: { mode: 'off', redecide: { max: 9 } } })!.spawn!.redecide,
    undefined
  );
});
```

In `providers.test.ts`:

```ts
test('spend parses on a spawnable entry', () => {
  const e = parseProviderEntry('provider-a', {
    type: 'cli',
    command: 'x',
    spend: { source: 'ledger', path: 'l.jsonl', caps: { daily: 2 } },
  });
  assert.deepEqual(e?.spend, { source: 'ledger', path: 'l.jsonl', caps: { daily: 2 } });
});
test('malformed spend drops the entry loudly', () => {
  assert.equal(
    parseProviderEntry('provider-a', {
      type: 'cli',
      command: 'x',
      spend: { source: 'gateway', env: 'not a var' },
    }),
    null
  );
});
```

In `config-schema.test.ts` (inside the existing `describe('validateSchemaValue')`, beside 'spawn budget requires its source…'; the file already pins `XDG_CONFIG_HOME` to a tmp dir and touches no journal; add `providersSection` to its `./config.ts` import):

```ts
test('spawn sites, budget periods, re-decide cap and provider spend are schema-valid', () => {
  const brouter = brouterSection.jsonSchema!;
  assert.deepEqual(
    validateSchemaValue(
      {
        spawn: {
          sites: { herdr: 'enforce', loop: 'shadow' },
          redecide: { max: 2 },
          budget: {
            source: 'ledger',
            path: 'l.jsonl',
            periods: { daily: 5, weekly: 20, monthly: 80 },
          },
        },
      },
      brouter,
      'brouter'
    ),
    []
  );
  const providers = providersSection.jsonSchema!;
  assert.deepEqual(
    validateSchemaValue(
      {
        'provider-a': {
          type: 'cli',
          command: 'x',
          spend: { source: 'gateway', env: 'PROVIDER_A_SPEND_JSON', caps: { daily: 2 } },
        },
      },
      providers,
      'providers'
    ),
    []
  );
});
test('the new keys reject bad values by path', () => {
  const brouter = brouterSection.jsonSchema!;
  const problems = validateSchemaValue(
    {
      spawn: {
        sites: { herdr: 'bogus', nowhere: 'shadow' },
        redecide: { max: 9 },
        budget: { source: 'ledger', periods: { hourly: 1 } },
      },
    },
    brouter,
    'brouter'
  );
  const paths = problems.map(p => p.path);
  assert.ok(paths.includes('brouter.spawn.sites.herdr'), JSON.stringify(problems));
  assert.ok(
    paths.some(p => p.startsWith('brouter.spawn.sites')) && /nowhere/.test(JSON.stringify(problems))
  );
  assert.ok(paths.includes('brouter.spawn.redecide.max'), JSON.stringify(problems));
  assert.ok(/hourly/.test(JSON.stringify(problems)));
  const spend = validateSchemaValue(
    { 'provider-a': { type: 'cli', command: 'x', spend: { source: 'nowhere' } } },
    providersSection.jsonSchema!,
    'providers'
  );
  assert.ok(
    spend.some(p => p.path.startsWith('providers.provider-a.spend')),
    JSON.stringify(spend)
  );
});
```

(The `sites` object is closed over `SPAWN_SITES`; `redecide.max` is `{ type: 'integer', minimum: 0, maximum: 3 }`; `periods` is closed over `daily|weekly|monthly`; `spend.source` is an enum of `gateway|ledger` — the shapes these assertions read.)

(`parseBrouter` is the existing parser the `brouter.test.ts` `describe('parseBrouter')` block already calls — match its import.)

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/core && npx tsx --test src/brouter.test.ts src/providers.test.ts src/config-schema.test.ts)`
Expected: FAIL — `spawnModeFor` not exported; `spend` absent.

- [ ] **Step 3: Implement the parsers and schema fragments**

`spawnConfig` gains three small helpers (`spawnSites`, `spawnPeriods`, `spawnRedecide`); `parseProviderEntry` gains `spendOf(name, raw.spend)` beside `capabilitiesOf` and attaches like `withCapabilities`. Schema fragments go beside `brouterSection.jsonSchema` and the providers section schema in `config.ts`.

- [ ] **Step 4: Run to verify pass, then regenerate the shipped schema**

Run: `npx nx run core:test && npm run build && node scripts/gen-config-schema.ts && npm run check:config-schema`
Expected: tests PASS; `check:config-schema` exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src packages/cli/schemas/bro.config.schema.json
git commit -m "feat(core): spawn sites, budget periods, provider spend sources, re-decide cap"
```

---

### Task 5: Walls as filter facts

**Files:**

- Modify: `packages/brouter/src/spawn-formula.ts`, `packages/brouter/src/spawn-decide.ts`, `packages/cli/src/commands/spawn-decide-cmd.ts`
- Test: `packages/brouter/src/spawn-formula.test.ts`, `packages/brouter/src/spawn-decide.test.ts`, `packages/cli/src/commands/spawn-decide-cmd.test.ts`

**Interfaces:**

- Consumes: `ProviderWall`, `wallText`, `deriveProviderWalls`, `readAgentRegistry` from `@broject/core`.
- Produces:
  - `SpawnFilters.walls: boolean` — formula key `filters.walls`, default `true`; the unknown-filter message lists `(budget, capability, walls)`.
  - `SpawnDecideInput.walls?: readonly ProviderWall[]` — a candidate whose provider holds an active wall (`until` absent, or `Date.parse(until) > (input.now ?? Date.now())`) is removed before the budget pass; reason = `wallText(wall)`.
  - `SpawnAskInput.walls?: readonly ProviderWall[]` — absent → `deriveProviderWalls(readAgentRegistry(dir), now, providers)`.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-formula.test.ts
test('filters.walls defaults on and can be turned off', () => {
  assert.equal(FORMULA.filters.walls, true);
  assert.equal(parseSpawnFormulaText(withFilters('{ walls: false }'), 't').filters.walls, false);
});

// spawn-decide.test.ts
const wall = (until?: string): ProviderWall => ({
  provider: 'provider-a',
  cause: until === undefined ? 'quota' : 'rate_limited',
  ...(until === undefined ? {} : { until }),
});
test('an active wall removes the provider before the model is asked', async () => {
  const { judge } = fleetJudge();
  const d = await decideSpawn({
    ...FLEET_INPUT,
    now: Date.parse('2026-12-28T15:00:00Z'),
    walls: [wall('2026-12-28T16:00:00Z')],
    decider: judge,
  });
  assert.ok(
    d.filtered?.some(
      f =>
        f.name === 'provider-a/model-1' &&
        f.reason === 'provider-a walled — rate_limited til 2026-12-28T16:00:00Z'
    )
  );
});
test('a lifted wall keeps the candidate', async () => {
  const { judge } = fleetJudge();
  const d = await decideSpawn({
    ...FLEET_INPUT,
    now: Date.parse('2026-12-28T17:00:00Z'),
    walls: [wall('2026-12-28T16:00:00Z')],
    decider: judge,
  });
  assert.ok(!(d.filtered ?? []).some(f => f.name.startsWith('provider-a')));
});
test('every candidate walled → fallback with the decider never called', async () => {
  const walls = ['provider-a', 'provider-b', 'provider-c'].map(provider => ({
    provider,
    cause: 'quota' as const,
  }));
  const { judge, calls } = fleetJudge();
  const d = await decideSpawn({ ...FLEET_INPUT, walls, decider: judge });
  assert.equal(d.status, 'fallback');
  assert.equal(calls.length, 0);
});
```

(`FLEET_INPUT` and `fleetJudge` are Task 3's fixtures; `fleetJudge()` wraps the file's `fakeJudge` and returns `{ judge, calls }`.)

```ts
// spawn-decide-cmd.test.ts — the explicit walls array forwards to the decider state.
// The wiring input is the CLI ask shape (`dir`/`config`/`providers`/`decider`/`journal`),
// not the pure-decider FLEET_INPUT; the formula comes from the configured file (the file's
// existing `formulaFile`/`writeFormula` helper), never an inline field.
test('runSpawnDecision forwards an explicit walls array', async () => {
  const providers = {
    'provider-a': { type: 'cli', command: 'run {model}', model: 'model-1' },
    'provider-b': { type: 'cli', command: 'run {model}', model: 'model-1' },
  } as Record<string, ProviderEntry>;
  const config = {
    brouter: {
      spawn: {
        mode: 'shadow',
        formula: formulaFile('base: [{ provider: provider-a }, { provider: provider-b }]'),
      },
    },
  };
  await runSpawnDecision({
    dir,
    taskDigest: 't',
    config,
    providers,
    now: Date.parse('2026-12-28T15:00:00Z'),
    walls: [wall('2026-12-28T16:00:00Z')],
    decider: scripted,
    journal: false,
  });
  // state.lanes is the lane map Record<lane, candidates[]> — a walled provider
  // is absent from every lane's candidate list
  const lanes = scripted.lastLanes()['base'] as Array<{ provider: string }>;
  assert.ok(
    lanes.some(c => c.provider === 'provider-b') && !lanes.some(c => c.provider === 'provider-a'),
    'walled provider is not offered'
  );
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts src/spawn-decide.test.ts)`
Expected: FAIL — `filters.walls` undefined; walled candidate kept.

- [ ] **Step 3: Implement `wallPass` in `applyFilters` (first leg, gated on `formula.filters.walls`); extend `filtersOf`; default the walls in `runSpawnDecision`**

- [ ] **Step 4: Run to verify pass**

Run: `npx nx run brouter:test && (cd packages/cli && npx tsx --test src/commands/spawn-decide-cmd.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src packages/cli/src/commands/spawn-decide-cmd.ts packages/cli/src/commands/spawn-decide-cmd.test.ts
git commit -m "feat(brouter): provider walls are hard-filter facts"
```

---

### Task 6: Failure state and chain restriction in the decider

**Files:**

- Modify: `packages/brouter/src/spawn-decide.ts`, `packages/brouter/src/index.ts`
- Test: `packages/brouter/src/spawn-decide.test.ts`

**Interfaces:**

- Produces:
  - `export interface SpawnFailure { cause: 'rate_limited' | 'quota'; provider: string; model?: string; resetAt?: string; tried: readonly string[]; attempt: number; parentDecisionId?: string }` — `tried` holds candidate names (`provider/model` or bare provider); `attempt` = re-decides already spent for this step.
  - `SpawnDecideInput.failure?: SpawnFailure` — sent to the model as `state.failure = { cause, provider, model, resetAt, tried, attempt }`; candidates named in `tried` are filtered with reason `already tried — <cause>`.
  - `SpawnDecideInput.restrictTo?: readonly string[]` — provider names; any other candidate is filtered with reason `outside the routed chain`.
  - `SpawnDecision.parentDecisionId?: string`, `SpawnDecision.attempt?: number` — echoed from `failure` (`attempt = failure.attempt + 1`).

- [ ] **Step 1: Write the failing tests**

```ts
test('the failure rides the model state and its candidate is filtered', async () => {
  const failure: SpawnFailure = {
    cause: 'rate_limited',
    provider: 'provider-a',
    model: 'model-1',
    resetAt: '2026-12-28T16:00:00Z',
    tried: ['provider-a/model-1'],
    attempt: 0,
    parentDecisionId: 'd-parent',
  };
  const { judge, calls } = fleetJudge();
  const d = await decideSpawn({ ...FLEET_INPUT, failure, decider: judge });
  const state = calls[0]!.state as { failure: Record<string, unknown> };
  assert.equal(state.failure['cause'], 'rate_limited');
  assert.equal(state.failure['resetAt'], '2026-12-28T16:00:00Z');
  assert.ok(
    d.filtered?.some(
      f => f.name === 'provider-a/model-1' && f.reason === 'already tried — rate_limited'
    )
  );
  assert.equal(d.parentDecisionId, 'd-parent');
  assert.equal(d.attempt, 1);
});
test('restrictTo keeps only the routed chain', async () => {
  const { judge } = fleetJudge();
  const d = await decideSpawn({ ...FLEET_INPUT, restrictTo: ['provider-b'], decider: judge });
  assert.ok(
    d.filtered?.some(
      f => f.name === 'provider-a/model-1' && f.reason === 'outside the routed chain'
    )
  );
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-decide.test.ts)`
Expected: FAIL — `state.failure` undefined.

- [ ] **Step 3: Implement — one `attemptPass` leg in `applyFilters` (tried + restrictTo), `failure` in `spawnFacts.state`, echo in `combine` and `fallback`**

- [ ] **Step 4: Run to verify pass**

Run: `npx nx run brouter:test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src
git commit -m "feat(brouter): spawn decider reads failure context and chain bounds"
```

---

### Task 7: Static fleet roster — aliases, api metadata, unclassified kinds

**Files:**

- Modify: `packages/brouter/src/spawn-formula.ts`, `packages/brouter/src/spawn-decide.ts`, `packages/cli/src/commands/spawn-decide-cmd.ts`
- Test: `packages/brouter/src/spawn-formula.test.ts`, `packages/brouter/src/spawn-decide.test.ts`, `packages/cli/src/commands/spawn-decide-cmd.test.ts`

**Interfaces:**

- Consumes: `resolveModelRoute`, `brouterStaticCatalog`, `BrouterConfig`, `BrouterConfigError`, `ProviderSurfaceError` from `@broject/core`.
- Produces:
  - `SpawnLaneCandidate.alias?: string` — formula entry `{ alias: "<brouter.models id>", costWeight? }`; `alias` and `provider` are exclusive (problem text `provider and alias are exclusive`); alias entries parse with `provider: ''`.
  - Decider guard: an entry still carrying `alias` at `decideSpawn` time is filtered `brouter.models alias <id> is unresolved`.
  - `resolveCandidates(formula, providers, brouter?: BrouterConfig)` (internal, now takes the brouter section) — expands each alias through `resolveModelRoute(providers, brouter, brouterStaticCatalog(providers), alias)` into concrete candidates with the alias's `costWeight`, in route order, keeping only routes whose provider is configured; zero routes left → unavailable `brouter.models alias <id> resolves to no configured provider`; a thrown `BrouterConfigError` → unavailable with its message. An unresolved alias candidate is named `alias:<id>` in `unavailableCandidates` / `filtered`.
  - Unconfigured provider name (the Global Constraints reconciliation of design §2): a lane entry naming a provider absent from `providers` stays the shipped unavailable candidate, reason = the `UnknownProviderError` text `providers.<name> is not configured — name a configured provider entry`. It is never thrown, under shadow or enforce. To stay loud, `runSpawnDecision` writes one stderr line per unconfigured-provider or zero-route-alias candidate: `bro: spawn formula lane <lane>: <reason> — candidate dropped`.
  - An `api` entry as a lane candidate → unavailable with reason `providers.<name> is an api entry — decision metadata only, never an offered kind`.
  - `SpawnDecision.notes?: string[]` — a trusted `agent_kind` naming no candidate in the chosen lane appends `agent_kind <kind> is not in lane <lane> — the lane's cheapest candidate stands`.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-formula.test.ts
test('a lane entry may name a brouter.models alias', () => {
  const f = parseSpawnFormulaText(withLanes('base: [{ alias: fast, costWeight: 2 }]'), 't');
  assert.deepEqual(f.lanes['base'], [{ provider: '', alias: 'fast', costWeight: 2 }]);
  assert.throws(
    () => parseSpawnFormulaText(withLanes('base: [{ alias: fast, provider: x }]'), 't'),
    /provider and alias are exclusive/
  );
});

// spawn-decide-cmd.test.ts
test('aliases resolve through the static index; api entries are metadata only', async () => {
  const providers = {
    'provider-a': { type: 'cli', command: 'run {model}' },
    'decider-a': {
      type: 'api',
      baseUrl: 'https://decider.example.invalid',
      models: { 'decider-model': API_WIRES[0] },
    },
  } as Record<string, ProviderEntry>;
  const config = {
    brouter: {
      models: { fast: [{ provider: 'provider-a', model: 'model-1' }] },
      spawn: {
        mode: 'shadow',
        formula: formulaFile('base: [{ alias: fast }, { provider: decider-a }]'),
      },
    },
  };
  const run = await runSpawnDecision({
    dir,
    taskDigest: 't',
    config,
    providers,
    decider: scripted,
    journal: false,
  });
  assert.ok(
    scripted.lastLanes()['base'].some(c => c.provider === 'provider-a' && c.model === 'model-1')
  );
  assert.ok(
    run.decision.filtered?.some(
      f => f.name === 'decider-a' && /decision metadata only/.test(f.reason)
    )
  );
});
test('an unconfigured provider or a zero-route alias is an unavailable candidate, never a refusal', async t => {
  const warned: string[] = [];
  t.mock.method(console, 'error', (line: string) => warned.push(line));
  const providers = {
    'provider-a': { type: 'cli', command: 'run {model}', model: 'model-1' },
  } as Record<string, ProviderEntry>;
  const config = {
    brouter: {
      models: { ghost: [{ provider: 'provider-z', model: 'model-9' }] },
      spawn: {
        mode: 'enforce',
        formula: formulaFile(
          'base: [{ provider: provider-a }, { provider: provider-y }, { alias: ghost }]'
        ),
      },
    },
  };
  const run = await runSpawnDecision({
    dir,
    taskDigest: 't',
    config,
    providers,
    decider: scripted,
    journal: false,
  });
  const reasons = Object.fromEntries((run.decision.filtered ?? []).map(f => [f.name, f.reason]));
  assert.equal(
    reasons['provider-y'],
    'providers.provider-y is not configured — name a configured provider entry'
  );
  assert.equal(
    reasons['alias:ghost'],
    'brouter.models alias ghost resolves to no configured provider'
  );
  assert.equal(run.decision.status, 'decided');
  assert.equal(run.decision.kind, 'provider-a');
  assert.ok(
    warned.includes(
      'bro: spawn formula lane base: providers.provider-y is not configured — name a configured provider entry — candidate dropped'
    )
  );
  assert.ok(
    warned.includes(
      'bro: spawn formula lane base: brouter.models alias ghost resolves to no configured provider — candidate dropped'
    )
  );
});

// spawn-decide.test.ts
test('a trusted kind outside the chosen lane falls to the lane head, noted', async () => {
  const { judge } = fleetJudge({
    lane: answer({ choice: 'base', probabilities: { base: 0.9 } }),
    agent_kind: answer({
      choice: 'provider-c/model-3',
      probabilities: { 'provider-c/model-3': 0.9 },
    }),
  });
  const d = await decideSpawn({ ...FLEET_INPUT, decider: judge });
  assert.deepEqual(d.notes, [
    "agent_kind provider-c/model-3 is not in lane base — the lane's cheapest candidate stands",
  ]);
  assert.equal(d.kind, 'provider-a');
});
```

(`withLanes`, `formulaFile`, `scripted.lastLanes` are small helpers each test file adds beside its existing fixtures; `FLEET_INPUT` and `fleetJudge` are Task 3's. `spawn-decide-cmd.test.ts` already pins both XDG roots at its top (line 18), so these cases need no extra setup.) `formulaFile`/`withLanes` never write the lane shorthand verbatim: the shipped parser (`parseSpawnFormulaText`, spawn-formula.ts:112) requires the full md envelope, so the helpers wrap the shorthand in the `---` frontmatter block — `kind: spawn-formula`, the five typed questions (`isolate_worthwhile`/`capacity`/`profile`/`agent_kind`/`lane`, mirroring `delegate.test.ts` `writeFormula`), the `lanes:` key holding the shorthand yaml, `filters` — plus a one-line prose body, exactly the shape `writeFormula` (delegate.test.ts:736) writes today. `runSpawnDecision` gains its required `site` field in Task 9, which adds it to this call too.

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts src/spawn-decide.test.ts) && (cd packages/cli && npx tsx --test src/commands/spawn-decide-cmd.test.ts)`
Expected: FAIL — `alias` is an unknown key.

- [ ] **Step 3: Implement the parser branch, the alias guard, the note, and alias/api handling in `resolveCandidate`**

`resolveCandidate` dispatches on `candidate.alias === undefined`; every expanded alias route goes through the same concrete path (surface check, `candidateModel`, `capabilities` copied into the matrix), so the capability filter sees aliased candidates exactly like named ones; the api reason is produced by catching `ProviderSurfaceError` where `getProvider(...).type === 'api'`. `runSpawnDecision` reads `brouter` off the loaded config and passes it to `resolveCandidates`, then emits the stderr lines for the unconfigured-provider and zero-route-alias rejections (and only those — an `api` entry or a surface miss is a configured choice, journaled but not warned).

- [ ] **Step 4: Run to verify pass**

Run: `npx nx run brouter:test && (cd packages/cli && npx tsx --test src/commands/spawn-decide-cmd.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src packages/cli/src/commands/spawn-decide-cmd.ts packages/cli/src/commands/spawn-decide-cmd.test.ts
git commit -m "feat(brouter): static fleet roster — aliases, api metadata, kind notes"
```

---

### Task 8: Journal v3 and the read surface

**Files:**

- Modify: `packages/brouter/src/spawn-journal.ts`, `packages/brouter/src/index.ts`, `packages/cli/src/commands/spawn-decide-cmd.ts`, `packages/cli/src/commands/router.ts`
- Test: `packages/brouter/src/spawn-journal.test.ts`, `packages/cli/src/commands/router-spawn.test.ts`

**Interfaces:**

- Consumes: `openStore`, `routerStorePath`, `migrateStore`, `listDecisions`, `DecisionRow` from `@broject/router-store`; `decisionContextId` (brouter `context.ts`); `card`, `sessionLine`.
- Produces:
  - `SpawnJournalPayload.version: 3`; new optional fields `site?: SpawnSite`, `parentDecisionId?: string`, `attempt?: number`, `notes?: string[]`. Readers accept versions 2 and 3.
  - `JournalSpawnInput` gains `site?: SpawnSite`, `parentDecisionId?: string`, `attempt?: number`, `notes?: string[]` — copied into the payload. No `decisionId` input: the pinned path (Task 10) writes no row, so nothing would consume one.
  - `export interface SpawnJournalView { decisionId: string; createdAt: number; payload: SpawnJournalPayload }`
  - `export async function listSpawnRows(opts: { dir: string; last?: number }): Promise<SpawnJournalView[]>` — current repo context, spawn rows only (`isSpawnRow`), oldest-first, the newest `last` (default 20).
  - `export async function readSpawnRow(dir: string, decisionId: string): Promise<SpawnJournalView | undefined>`
  - `export function decisionFromPayload(p: SpawnJournalPayload): SpawnDecision`
  - CLI: `bro router spawn-decide --journal [--last N] [--json]` (N integer 1..500, else exit 2 with usage); prints one card per row, `shadow` marker from `payload.mode`. The ask's `--json` output gains `line` (the session line) and `card` (the card text) — Task 13 consumes both.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-journal.test.ts
test('a v3 row round-trips with its site and parent link', async () => {
  const { decisionId } = await journalSpawnDecision({
    dir,
    taskDigest: 'task one',
    decision: DECISION,
    mode: 'shadow',
    site: 'herdr',
    parentDecisionId: 'd-parent',
    attempt: 1,
  });
  const row = await readSpawnRow(dir, decisionId);
  assert.equal(row?.payload.version, 3);
  assert.equal(row?.payload.site, 'herdr');
  assert.equal(row?.payload.parentDecisionId, 'd-parent');
  assert.equal(row?.payload.attempt, 1);
  assert.equal(decisionFromPayload(row!.payload).kind, DECISION.kind);
});
test('listSpawnRows returns only spawn rows, newest last, bounded', async () => {
  for (const t of ['a', 'b', 'c'])
    await journalSpawnDecision({ dir, taskDigest: t, decision: DECISION, mode: 'shadow' });
  const rows = await listSpawnRows({ dir, last: 2 });
  assert.equal(rows.length, 2);
  assert.ok(rows[0]!.createdAt <= rows[1]!.createdAt);
});

// router-spawn.test.ts
test('--journal renders one card per seeded row; a bad --last exits 2', async t => {
  const dir = scratchRepo(t); // see below: tmp dir, both XDG roots pinned, chdir, restored in t.after
  const seeded = {
    status: 'fallback',
    reason: 'seeded',
    probabilities: {},
    filtersFired: [],
    ms: 1,
  } as SpawnDecision;
  for (const task of ['seed one', 'seed two'])
    await journalSpawnDecision({
      dir,
      taskDigest: task,
      decision: seeded,
      mode: 'shadow',
      site: 'delegate',
    });
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  await runRouterCommand(['spawn-decide', '--journal', '--last', '5']);
  const out = lines.join('\n');
  assert.equal((out.match(/brouter spawn — fallback/g) ?? []).length, 2);
  assert.equal((out.match(/\(shadow\)/g) ?? []).length, 2);
  t.mock.method(process, 'exit', (code: number) => {
    throw new Error(`exit ${code}`);
  });
  await assert.rejects(runRouterCommand(['spawn-decide', '--journal', '--last', '0']), /exit 2/);
});
```

(`DECISION` is `spawn-journal.test.ts`'s existing fixture, and that file already pins both XDG roots at line 25. In `router-spawn.test.ts`, extract the existing test's inline setup — `mkdtempSync`, both XDG roots, `chdir`, the `t.after` restore — into a `scratchRepo(t)` helper that returns the dir, and use it in the existing test and in every test this plan adds to the file. The `brouter spawn — <status>` header and the `(shadow)` marker are the strings the existing test already asserts on the card. `journalSpawnDecision` comes from `@broject/brouter`.)

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-journal.test.ts) && (cd packages/cli && npx tsx --test src/commands/router-spawn.test.ts)`
Expected: FAIL — `readSpawnRow` not exported; `--journal` treated as a missing `--task`.

- [ ] **Step 3: Implement the payload bump, the readers, `spawnJournalArgs(argv): { last: number; json: boolean }` beside `spawnDecideArgs`, and the `--journal` branch in `runSpawnDecide`; add `line`/`card` to the ask's JSON**

- [ ] **Step 4: Run to verify pass, then the command-docs gate**

Run: `npx nx run brouter:test && (cd packages/cli && npx tsx --test src/commands/router-spawn.test.ts) && npm run check:command-docs`
Expected: PASS. If `check:command-docs` reports drift, run `node scripts/gen-command-docs.ts`, add its output to this commit, and re-run the check.

- [ ] **Step 5: Commit**

```bash
git add packages/brouter/src packages/cli/src/commands docs
git commit -m "feat(brouter): spawn journal v3 and the --journal read surface"
```

---

### Task 9: `siteSpawnVerdict` — per-site mode, chain precedence, one binder

**Files:**

- Create: `packages/cli/src/commands/spawn-site.ts`
- Modify: `packages/cli/src/commands/spawn-decide-cmd.ts`, `packages/cli/src/commands/delegate.ts`, `packages/cli/src/commands/convoy-run.ts`
- Test: `packages/cli/src/commands/spawn-site.test.ts`, `packages/cli/src/commands/spawn-decide-cmd.test.ts`, `packages/cli/src/commands/delegate.test.ts`, `packages/cli/src/commands/convoy-run.test.ts`

**Interfaces:**

- Consumes: `spawnModeFor`, `SpawnSite`, `OnWall` (core); Task 3 `fleetBudget`/`providerSpendSnapshot`; Task 8 journal input.
- Produces:
  - `SpawnAskInput.site: SpawnSite` (required); `SpawnAskInput.failure?`, `restrictTo?`, `decisionId?`, `walls?` pass through to `decideSpawn` / the journal.
  - `SpawnAskInput.timeoutMs?: number` and `SiteSpawnInput.timeoutMs?: number` — forwarded to `decideSpawn`'s existing deadline seam. Task 15's never-settling-judge case passes `timeoutMs: 20`; no other behaviour change.
  - `export function effectiveSpawnMode(config: unknown, site: SpawnSite): { mode: SpawnMode; demoted?: string }` — `spawnModeFor`, then: `enforce` while `fleet.matrix` is armed at `enforce` (provider set, models non-empty) → `{ mode: 'shadow', demoted: 'fleet.matrix enforce binds this spawn — the spawn decider stays shadow' }`.
  - `SpawnRun.demoted?: string`; `SpawnRun.site: SpawnSite`.
  - `finishRun` (`spawn-decide-cmd.ts:300`) forwards the ask's `site`, plus `decision.parentDecisionId` and `decision.attempt` (Task 6; set when the ask carries a failure, which Task 12 supplies) and `decision.notes` (Task 7), into its `journalSpawnDecision` call, so the v3 payload's `site` / `parentDecisionId` / `attempt` / `notes` are set on every journaled ask. Task 15's replay asserts `payload.site`; this task's `spawn-site.test.ts` pins it first (below).
  - `export function spawnFleetBudget(cfg: BrouterSpawnConfig, providers: Record<string, ProviderEntry>, now: number): FleetBudget` — replaces the bare `spawnBudgetOf` input to `decideSpawn` (the bare snapshot stays as `fleet.global`).
  - `export interface SiteRoute { provider: string; model?: string; chain?: readonly string[]; onWall?: OnWall }`
  - `spawnBinding(decision, mode, explicit = {}, route?: SiteRoute): SpawnBinding` — with `route`: never binds `provider`; binds `model` only when `decision.kind === route.provider`, `route.model === undefined` and `explicit.model === undefined`. `explicit.class` alone no longer blocks (the route carries the class's chain); `model`/`profile` pins still block.
  - `export interface SiteSpawnInput { dir: string; site: SpawnSite; taskDigest: string; needs?: readonly string[]; config: unknown; providers?: Record<string, ProviderEntry>; explicit?: ExplicitSpawnPick; route?: SiteRoute; molStep?: string; pinnedDecisionId?: string; walls?: readonly ProviderWall[]; decider?: JudgeFacade; now?: number; render?: (run: SpawnRun) => void }`
  - `export interface SiteSpawnPick { mode: SpawnMode; binding: SpawnBinding; decisionId?: string; run?: SpawnRun }` (Task 12 adds `redecided`)
  - `export async function siteSpawnVerdict(input: SiteSpawnInput): Promise<SiteSpawnPick>` — `off` → `{ mode: 'off', binding: { spawn: true } }` with no decide; otherwise `runSpawnDecision` → `render` → `spawnBinding(run.decision, run.mode, explicit, route)`. It returns the binding and never throws for a `!binding.spawn` verdict — each caller keeps its shipped refusal (`delegate`: `SpawnError(…, 'config')`; convoy: `SpawnError(…, 'refused')`).

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-decide-cmd.test.ts
const decided = {
  status: 'decided',
  capacity: 'worker',
  kind: 'provider-a',
  model: 'model-1',
  probabilities: {},
  filtersFired: [],
  ms: 1,
} as SpawnDecision;
test('a declared chain binds only the model inside its head provider', () => {
  assert.deepEqual(spawnBinding(decided, 'enforce', {}, { provider: 'provider-a' }), {
    spawn: true,
    model: 'model-1',
  });
  assert.deepEqual(spawnBinding(decided, 'enforce', {}, { provider: 'provider-b' }), {
    spawn: true,
  });
  assert.deepEqual(
    spawnBinding(decided, 'enforce', {}, { provider: 'provider-a', model: 'pinned' }),
    { spawn: true }
  );
  assert.deepEqual(spawnBinding(decided, 'shadow', {}, undefined), { spawn: true });
});
test('fleet.matrix enforce demotes the spawn decider to shadow', () => {
  // ARMED_MATRIX: the smallest fleet.matrix block the fleet parser accepts at mode 'enforce'
  // (provider set, one models row) — copy its shape from the existing fleet.matrix tests
  const config = { brouter: { spawn: { mode: 'enforce' } }, fleet: { matrix: ARMED_MATRIX } };
  assert.deepEqual(effectiveSpawnMode(config, 'delegate'), {
    mode: 'shadow',
    demoted: 'fleet.matrix enforce binds this spawn — the spawn decider stays shadow',
  });
});

// spawn-site.test.ts — new file; opens with the Global Constraints scratch pin
// (`mkdtempSync(join(tmpdir(), 'bro-spawn-site-'))`, both XDG roots) before its first test,
// and every test uses a fresh repo dir under that scratch root
test('off never decides', async () => {
  const p = await siteSpawnVerdict({
    dir,
    site: 'loop',
    taskDigest: 't',
    config: { brouter: { spawn: { mode: 'off' } } },
    decider: counting,
  });
  assert.deepEqual(p, { mode: 'off', binding: { spawn: true } });
  assert.equal(counting.calls, 0);
});
test('per-site enforce binds while the global mode is shadow', async () => {
  const config = {
    ...CONFIG,
    brouter: { spawn: { mode: 'shadow', sites: { delegate: 'enforce' } } },
  };
  const p = await siteSpawnVerdict({
    dir,
    site: 'delegate',
    taskDigest: 't',
    config,
    providers: PROVIDERS,
    decider: scripted,
  });
  assert.equal(p.mode, 'enforce');
  assert.equal(p.binding.provider, 'provider-a');
});
test('the site reaches the journal row', async () => {
  const p = await siteSpawnVerdict({
    dir,
    site: 'convoy',
    taskDigest: 't',
    config: SHADOW,
    providers: PROVIDERS,
    decider: scripted,
  });
  assert.equal((await readSpawnRow(dir, p.decisionId!))?.payload.site, 'convoy');
});

// delegate.test.ts (beside 'enforce preserves both fields of an explicit class route')
test('enforce fills the model of a chain head that pins none', async () => {
  // config = spawnConfig('enforce') + fleet.routing.pinned.chain = [{ provider: LANE_PROVIDER }]
  // where LANE_PROVIDER/LANE_MODEL are the provider and model the file's writeFormula lane
  // and scriptedDecider already use.
  const result = await delegate(
    fx.main,
    loadAgentEnv(fx.main),
    { mode: 'detach', class: 'pinned', prompt: LONG_RUN, beadsDir: fx.beads },
    { config: spawnConfig('enforce'), spawnDecider: scriptedDecider(LANE_MODEL), quiet: true }
  );
  assert.equal(result.agent.provider, LANE_PROVIDER);
  assert.equal(result.agent.model, LANE_MODEL);
});
```

(`CONFIG`, `PROVIDERS`, `scripted`, `counting`, `ENFORCE`, `SHADOW` are new fixtures in `spawn-site.test.ts`: a one-lane formula on `provider-a/model-1`, a scripted judge answering it, a judge that counts calls, and the two mode configs. The delegate test reuses that file's `fixture`, `spawnConfig`, `writeFormula`, `scriptedDecider`; bind `LANE_PROVIDER`/`LANE_MODEL` to its existing literals rather than restating them.) The shipped delegate and convoy tests must stay green unchanged. Isolation: `delegate.test.ts` and `convoy-run.test.ts` pin neither XDG root today, and after this task every delegate/convoy spawn under shadow or enforce journals a row — add the Global Constraints scratch pin at the top of both files (before the first test; it changes no existing assertion).

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-site.test.ts src/commands/spawn-decide-cmd.test.ts src/commands/delegate.test.ts)`
Expected: FAIL — `siteSpawnVerdict` / `effectiveSpawnMode` missing; the chain-head model test sees `undefined`.

- [ ] **Step 3: Implement `spawn-site.ts`; add `site` to every `runSpawnDecision` caller; replace `delegate.ts` `spawnVerdict` and `convoy-run.ts` `spawnConvoyWorker`'s decision leg with `siteSpawnVerdict`**

Delegate passes `site: 'delegate'`, `route` from `routedLane(env, req)` (`{ provider: head.provider, model: head.model, chain: resolved.chain.map(e => e.provider), onWall: resolved.onWall }`), and renders to stdout. Convoy passes `site: 'convoy'`, `route` from `routeStepClass(env.fleet, env.providers ?? {}, beads, molId, ask.class)`, renders to stderr, and keeps its shipped try/catch (shadow degrades, enforce rethrows).

- [ ] **Step 4: Run to verify pass**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-site.test.ts src/commands/spawn-decide-cmd.test.ts src/commands/delegate.test.ts src/commands/convoy-run.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/commands
git commit -m "feat(cli): one site binder for spawn verdicts — per-site mode, chains as precedence"
```

---

### Task 10: Herdr site and the pinned decision

**Files:**

- Modify: `packages/cli/src/commands/spawn-site.ts`, `packages/cli/src/commands/spawn-decide-cmd.ts`, `packages/cli/src/commands/agents.ts`, `packages/cli/src/commands/delegate-cli.ts`, `packages/cli/src/commands/delegate.ts`, `packages/cli/src/agent-connectors/types.ts`, `packages/cli/src/agent-connectors/core.ts`, `packages/core/src/agents.ts`
- Test: `packages/cli/src/commands/spawn-site.test.ts`, `packages/cli/src/commands/agents.test.ts`, `packages/cli/src/commands/router-spawn.test.ts`

**Interfaces:**

- Consumes: `readSpawnRow`, `decisionFromPayload` (Task 8); `siteSpawnVerdict` (Task 9).
- Produces:
  - Flag `--spawn-decision <id>` on `bro agents run`, `bro agents up <step>`, and `bro fleet delegate --detach` (detach-only, added to `DETACH_ONLY`).
  - `StepSpawnRequest.spawnDecision?: string`, `SpawnSpec.spawnDecision?: string`, `AgentRegistryEntry.spawnDecision?: string` (core) — written in `commitSpawn` (`agent-connectors/core.ts:3560-3590`) as `spawnDecision: spec.spawnDecision`, beside `routeIndex: spec.routeIndex`, following the same re-stamp convention as every other provenance field: every spawn and respawn re-stamps it from the spec, so a respawn with no decision clears a stale id instead of keeping the previous run's. Task 12's `spawnFailureOf` therefore always reads the id of the run that actually died walled.
  - Journal-write failure is fail-open: `finishRun` sets `SpawnRun.decisionId` only when `row.recorded` is true (today it returns `row.decisionId` regardless, `spawn-decide-cmd.ts:313`); the ask's `--json` output omits `decisionId` when the row did not land, and the card renders the id as `unrecorded`. A client that follows the skill text then spawns **unpinned**, and the herdr site decides in-path — no refusal. `siteSpawnVerdict` likewise returns no `decisionId` for an unrecorded row.
  - `siteSpawnVerdict` with `pinnedDecisionId`: reads the row; found → binding computed from `decisionFromPayload(row.payload)` under the site's current mode, **no** `decideSpawn` call, **no** new row, `decisionId` = the pinned id; not found → enforce throws `SpawnError('spawn decision <id> is not in the journal — ask bro router spawn-decide first', 'refused')`, shadow warns on stderr and returns `{ spawn: true }`.
  - Every test in this task uses a fresh repo dir, so `listSpawnRows({ dir })` counts only that test's rows (rows are scoped by the dir's context id).
  - `cmdRun`/`cmdUp` throw the shipped `SpawnError(…, 'config')` for a `!binding.spawn` verdict, and call `siteSpawnVerdict` with `site: 'herdr'` only when the resolved connector name is `herdr`; other connectors are untouched. An unpinned herdr spawn under enforce decides in bro (one row), so the gate holds whatever the client does.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-site.test.ts
test('a pinned id binds from its row without re-deciding', async () => {
  const first = await siteSpawnVerdict({
    dir,
    site: 'herdr',
    taskDigest: 't',
    config: ENFORCE,
    providers: PROVIDERS,
    decider: scripted,
  });
  const again = await siteSpawnVerdict({
    dir,
    site: 'herdr',
    taskDigest: 't',
    config: ENFORCE,
    providers: PROVIDERS,
    decider: counting,
    pinnedDecisionId: first.decisionId,
  });
  assert.equal(counting.calls, 0);
  assert.equal(again.decisionId, first.decisionId);
  assert.deepEqual(again.binding, first.binding);
  assert.equal((await listSpawnRows({ dir })).length, 1);
});
test('a missing pinned id refuses under enforce and warns under shadow', async () => {
  await assert.rejects(
    siteSpawnVerdict({
      dir,
      site: 'herdr',
      taskDigest: 't',
      config: ENFORCE,
      pinnedDecisionId: 'no-such-id',
    }),
    /spawn decision no-such-id is not in the journal/
  );
  const p = await siteSpawnVerdict({
    dir,
    site: 'herdr',
    taskDigest: 't',
    config: SHADOW,
    pinnedDecisionId: 'no-such-id',
  });
  assert.deepEqual(p.binding, { spawn: true });
});
test('an unwritable journal never becomes a refusal', async () => {
  // point the store at a path under a regular file, so the router-store mkdir fails
  const blocked = join(dir, 'blocker');
  writeFileSync(blocked, '');
  const prev = process.env['XDG_STATE_HOME'];
  process.env['XDG_STATE_HOME'] = join(blocked, 'state');
  try {
    const run = await runSpawnDecision({
      dir,
      site: 'herdr',
      taskDigest: 't',
      config: ENFORCE,
      providers: PROVIDERS,
      decider: scripted,
    });
    assert.equal(run.journaled, false);
    assert.equal(run.decisionId, undefined);
    const p = await siteSpawnVerdict({
      dir,
      site: 'herdr',
      taskDigest: 't',
      config: ENFORCE,
      providers: PROVIDERS,
      decider: scripted,
    });
    assert.equal(p.decisionId, undefined);
    assert.equal(p.binding.spawn, true);
    assert.equal(p.binding.provider, 'provider-a'); // decided in-path, unpinned
  } finally {
    process.env['XDG_STATE_HOME'] = prev;
  }
});

// router-spawn.test.ts
test('the ask --json omits decisionId when the row did not land', async t => {
  const dir = scratchRepo(t);
  writeFileSync(join(dir, 'blocker'), '');
  process.env['XDG_STATE_HOME'] = join(dir, 'blocker', 'state'); // scratchRepo's t.after restores it
  writeFileSync(
    join(dir, 'bro.config.json'),
    JSON.stringify({ brouter: { spawn: { mode: 'enforce' } } })
  );
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  await runRouterCommand(['spawn-decide', '--task', 'Verify a route', '--json']);
  const out = JSON.parse(lines.join('\n')) as Record<string, unknown>;
  assert.equal(Object.hasOwn(out, 'decisionId'), false);
  assert.equal(typeof out['line'], 'string');
});

// agents.test.ts — with the file's existing spawn fixture (already XDG-pinned)
test('--spawn-decision is stamped on the registry entry and re-stamped on respawn', async () => {
  const before = Object.keys(readAgentRegistry(dir));
  await agents(['run', '--spawn-decision', 'd-1', 'say hi']); // the fixture's in-process run path
  const molStep = Object.keys(readAgentRegistry(dir)).find(k => !before.includes(k))!;
  assert.equal(readAgentRegistry(dir)[molStep]?.spawnDecision, 'd-1');
  await agents(['up', molStep]); // respawn, no --spawn-decision
  assert.equal(readAgentRegistry(dir)[molStep]?.spawnDecision, undefined);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-site.test.ts src/commands/agents.test.ts src/commands/router-spawn.test.ts)`
Expected: FAIL — pinned id ignored (a second row lands); `--spawn-decision` is an unknown positional; an unrecorded ask still reports a `decisionId`.

- [ ] **Step 3: Implement the pinned branch, the flags, the provenance fields (re-stamped in `commitSpawn`), the recorded-only `decisionId` in `finishRun` and the ask's JSON, and the herdr gate in `cmdRun`/`cmdUp`**

- [ ] **Step 4: Run to verify pass**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-site.test.ts src/commands/agents.test.ts src/commands/delegate.test.ts src/commands/router-spawn.test.ts) && npx nx run core:test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src packages/core/src/agents.ts
git commit -m "feat(cli): herdr spawn site and pinned spawn decisions — one decision, one row"
```

---

### Task 11: Loop site

**Files:**

- Create: `packages/cli/src/commands/loop-spawn-verdict.ts`
- Modify: `packages/cli/src/commands/loop-routing.ts`
- Test: `packages/cli/src/commands/loop-spawn-verdict.test.ts`

**Interfaces:**

- Consumes: `siteSpawnVerdict`, `SiteRoute`, `boundedSpawnTask`; `resolveLoopLane`, `ResolvedClass`, `ReadyBead`.
- Produces:
  - `export interface LoopSpawnDeps { verdict: typeof siteSpawnVerdict }`
  - `export async function loopSpawnLane(ctx: Ctx, bead: ReadyBead, lane: LoopLane, route: ResolvedClass | undefined, deps?: LoopSpawnDeps): Promise<LoopLane>` — asks with `site: 'loop'`, `taskDigest: boundedSpawnTask(bead.title + '\n' + (bead.description ?? ''))`, `explicit: loopExplicitPick(ctx.sel)`, `route` mapped like Task 9, `molStep: bead.id`; a binding with `provider`/`model` re-resolves `resolveLoopLane(ctx.env, { ...ctx.sel, ...binding fields }, ctx.cfg, route)`; no binding fields → `lane` unchanged; a refusal is never read as a field-less binding — `binding.spawn === false` is checked FIRST, and `loopSpawnLane` throws `SpawnError(binding.reason ?? 'spawn refused by the decision plane', 'refused')` so the loop's existing refusal handling owns it upstream. Since Task 9's `siteSpawnVerdict` never throws for a `!binding.spawn` verdict, this check is the only path that keeps an enforce `voided`/`current` verdict from launching a loop worker.
  - `export function loopExplicitPick(sel: LoopLaneSel): ExplicitSpawnPick` — copies `provider`, `model`, `profile`, `class` (`ExplicitSpawnPick` is exported from `spawn-decide-cmd.ts` for this). `LoopLaneSel.agent` (`loop-args.ts:16`) has no `ExplicitSpawnPick` field, so passing `ctx.sel` straight through would let an enforce binding override `--agent`. Rule: an operator `--agent` (or `loop.agent` template) is a pin — when `ctx.sel.agent !== undefined`, the verdict is still asked (journaled, card rendered) and a refusal still propagates, exactly like a `--provider` pin, but its `provider`/`model` fields are never applied and `lane` returns unchanged.
  - `resolveBeadLane` calls `loopSpawnLane` on its final lane except when `opts.router === false` (dry-run never spends a judge call).

- [ ] **Step 1: Write the failing tests**

New file `loop-spawn-verdict.test.ts` opens with the Global Constraints scratch pin (`mkdtempSync(join(tmpdir(), 'bro-loop-spawn-verdict-'))`, both XDG roots) before its first test.

```ts
test('an enforce binding re-resolves the lane with the bound provider', async () => {
  const deps = {
    verdict: async () => ({
      mode: 'enforce' as const,
      binding: { spawn: true, provider: 'provider-a', model: 'model-1' },
    }),
  };
  const out = await loopSpawnLane(CTX, BEAD, STATIC_LANE, undefined, deps);
  assert.equal(out.provider, 'provider-a');
});
test('a shadow or field-less binding leaves the lane untouched', async () => {
  const deps = { verdict: async () => ({ mode: 'shadow' as const, binding: { spawn: true } }) };
  assert.equal(await loopSpawnLane(CTX, BEAD, STATIC_LANE, undefined, deps), STATIC_LANE);
});
test('the bead text, bounded, is the task digest', async () => {
  let seen = '';
  await loopSpawnLane(CTX, { ...BEAD, title: 'T', description: 'D' }, STATIC_LANE, undefined, {
    verdict: async i => {
      seen = i.taskDigest;
      return { mode: 'off', binding: { spawn: true } };
    },
  });
  assert.equal(seen, 'T\nD');
});
test('an operator --agent is a pin: an enforce binding never overrides it', async () => {
  const deps = {
    verdict: async () => ({
      mode: 'enforce' as const,
      binding: { spawn: true, provider: 'provider-a', model: 'model-1' },
    }),
  };
  const pinned = { ...CTX, sel: { ...CTX.sel, agent: 'provider-b-cli {promptFile}' } };
  assert.equal(await loopSpawnLane(pinned, BEAD, STATIC_LANE, undefined, deps), STATIC_LANE);
});
test('an operator --agent still propagates a refusal', async () => {
  // siteSpawnVerdict RETURNS a refusal binding, it never throws one — the mock
  // must return `{ spawn: false }` or this test passes against a mechanism that
  // does not exist
  const deps = {
    verdict: async () => ({
      mode: 'enforce' as const,
      binding: { spawn: false, reason: 'spawn voided — do it in the current session' },
    }),
  };
  const pinned = { ...CTX, sel: { ...CTX.sel, agent: 'provider-b-cli {promptFile}' } };
  await assert.rejects(loopSpawnLane(pinned, BEAD, STATIC_LANE, undefined, deps), /spawn voided/);
});
test('loopExplicitPick carries the four pick fields and never the agent template', () => {
  assert.deepEqual(
    loopExplicitPick({
      agent: 'x {promptFile}',
      provider: 'provider-b',
      model: 'model-2',
      profile: 'p',
      class: 'c',
      autoApprove: true,
    }),
    { provider: 'provider-b', model: 'model-2', profile: 'p', class: 'c' }
  );
});
```

(`CTX`, `BEAD`, `STATIC_LANE` are minimal fixtures: a `Ctx` with two `cli` providers and no routing, a `ReadyBead`, a `LoopLane` on `provider-b`.)

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/cli && npx tsx --test src/commands/loop-spawn-verdict.test.ts)`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `loopSpawnLane` and the `resolveBeadLane` call**

- [ ] **Step 4: Run to verify pass, plus the loop e2e suites that cover routing**

Run: `(cd packages/cli && npx tsx --test src/commands/loop-spawn-verdict.test.ts src/commands/loop-routes.test.ts src/commands/loop-fleet-routing.e2e.test.ts src/commands/loop-provider-lane.e2e.test.ts)`
Expected: PASS (with `brouter.spawn` absent the loop is byte-for-byte the shipped path).

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/commands/loop-spawn-verdict.ts packages/cli/src/commands/loop-spawn-verdict.test.ts packages/cli/src/commands/loop-routing.ts
git commit -m "feat(cli): loop spawns ask the decision plane"
```

---

### Task 12: Re-decision with failure context

**Files:**

- Create: `packages/cli/src/commands/spawn-redecide.ts`
- Modify: `packages/cli/src/commands/spawn-site.ts`, `packages/cli/src/commands/agents.ts`, `packages/cli/src/agent-connectors/types.ts`, `packages/cli/src/agent-connectors/core.ts`, `packages/core/src/agents.ts`, `packages/core/src/index.ts`
- Test: `packages/cli/src/commands/spawn-redecide.test.ts`, `packages/cli/src/commands/spawn-site.test.ts`, `packages/cli/src/agent-connectors.test.ts`, `packages/core/src/agents.test.ts`

**Interfaces:**

- Consumes: `SpawnFailure` (Task 6), `AgentRegistryEntry`, `SPAWN_REDECIDE_DEFAULT` (Task 4), `walkChain` / `applySpawnRoute`.
- Produces:
  - `export interface RedecidedPick { provider: string; model?: string; decisionId: string; attempt: number }` — declared in **`packages/core/src/agents.ts`** beside `SpawnSpec` (`agents.ts:609`) and exported from `packages/core/src/index.ts`, because `SpawnSpec.redecided?: RedecidedPick` lives in core and core never imports from cli. `packages/cli/src/agent-connectors/types.ts` adds `RedecidedPick` to its existing `export type { … } from '@broject/core'` re-export list; cli code imports it from there as it does `SpawnSpec`.
  - `SpawnSpec.redecided?: RedecidedPick`; `StepSpawnRequest.redecided?: RedecidedPick`; `SiteSpawnPick.redecided?: RedecidedPick`.
  - `AgentRegistryEntry.redecides?: number` (core) — re-decides already spent on this step.
  - `export function nextRedecides(spec: Pick<SpawnSpec, 'redecided'>, existing: AgentRegistryEntry | undefined): number | undefined` (core, `agents.ts`, pure) — the stamp rule `commitSpawn` uses: `spec.redecided !== undefined` → `spec.redecided.attempt`; else the existing entry died walled (`existing.cause` is `rate_limited` | `quota`) → `existing.redecides` carried forward unchanged; else (no entry, or a non-walled exit: clean exit, crash, operator stop) → `undefined` (reset). `commitSpawn` (`agent-connectors/core.ts:3560-3590`) writes `redecides: nextRedecides(spec, existing)` in the same provenance block as `routeIndex`; it must be computed from `existing` before that block clears `cause`/`resetAt`. Without the carry, a cap-spent spawn that walks the chain would stamp `undefined`, the count would reset to 0, and a wall storm would alternate re-decide and walk forever.
  - `export function spawnFailureOf(entry: AgentRegistryEntry | undefined): SpawnFailure | undefined` — only `cause` `rate_limited` | `quota` with a `provider` (design §10 also names "a capability miss discovered at runtime"; no shipped classifier stamps such a cause on a registry entry, so it is out of this slice — `SpawnFailure.cause` and `nextRedecides`' walled set widen together when one exists); `tried` = `[provider/model]` (bare provider when no model); `attempt` = `entry.redecides ?? 0`; `parentDecisionId` = `entry.spawnDecision`.
  - `export function redecideAllowed(failure: SpawnFailure, cfg: BrouterSpawnConfig, route?: SiteRoute): boolean` — `failure.attempt < (cfg.redecide?.max ?? SPAWN_REDECIDE_DEFAULT)` and `route?.onWall !== 'park'` (an operator `park` is honored; the re-decide only replaces a `fallthrough` walk or an unrouted spawn).
  - `siteSpawnVerdict`, when `molStep` is set and `redecideAllowed`: decides with `failure` and, if `route.chain` is set, `restrictTo: route.chain`; under enforce a decided verdict returns `redecided = { provider: kind, model, decisionId, attempt: failure.attempt + 1 }`. Cap spent or decider off → no decide, `{ spawn: true }`, the shipped walk.
  - `applySpawnRoute`: when `spec.redecided` names an un-walled candidate of `route.candidates`, that index is taken; otherwise `walkChain` runs exactly as shipped.

- [ ] **Step 1: Write the failing tests**

New file `spawn-redecide.test.ts` opens with the Global Constraints scratch pin (`mkdtempSync(join(tmpdir(), 'bro-spawn-redecide-'))`, both XDG roots). `spawn-site.test.ts` is pinned since Task 9; `agent-connectors.test.ts` cases below run inside the file's `withStateHome`/`withLedgerFixture` helpers (`agent-connectors.test.ts:5041-5060`), which pin `XDG_STATE_HOME` per test.

```ts
// packages/core/src/agents.test.ts
test('nextRedecides: a new pick stamps, a walled respawn carries, a clean exit resets', () => {
  const pick = { provider: 'provider-c', decisionId: 'd-2', attempt: 1 };
  const walled = {
    agentId: 'x',
    backend: 'native',
    cause: 'rate_limited',
    redecides: 1,
  } as AgentRegistryEntry;
  assert.equal(nextRedecides({ redecided: pick }, undefined), 1);
  assert.equal(nextRedecides({}, walled), 1);
  assert.equal(nextRedecides({}, { ...walled, cause: 'quota' }), 1);
  assert.equal(nextRedecides({}, { ...walled, cause: 'crash' }), undefined);
  assert.equal(nextRedecides({}, { ...walled, cause: undefined }), undefined);
  assert.equal(nextRedecides({}, undefined), undefined);
});

// spawn-redecide.test.ts — real AgentRegistryEntry fields (packages/core/src/agents.ts:842)
const entry = {
  agentId: 'herdr-a1',
  backend: 'herdr',
  spawnedAt: '2026-12-28T15:00:00Z',
  cause: 'rate_limited',
  provider: 'provider-a',
  model: 'model-1',
  resetAt: '2026-12-28T16:00:00Z',
  spawnDecision: 'd-parent',
} as AgentRegistryEntry;
test('a walled death becomes failure state', () => {
  assert.deepEqual(spawnFailureOf(entry), {
    cause: 'rate_limited',
    provider: 'provider-a',
    model: 'model-1',
    resetAt: '2026-12-28T16:00:00Z',
    tried: ['provider-a/model-1'],
    attempt: 0,
    parentDecisionId: 'd-parent',
  });
  assert.equal(spawnFailureOf({ ...entry, cause: 'crash' }), undefined);
  assert.equal(spawnFailureOf({ ...entry, provider: undefined }), undefined);
});
test('the cap and an operator park both stop the re-decide', () => {
  const f = spawnFailureOf(entry)!;
  assert.equal(redecideAllowed(f, { mode: 'enforce' }), true);
  assert.equal(redecideAllowed({ ...f, attempt: 1 }, { mode: 'enforce' }), false);
  assert.equal(redecideAllowed(f, { mode: 'enforce', redecide: { max: 0 } }), false);
  assert.equal(
    redecideAllowed(f, { mode: 'enforce' }, { provider: 'provider-a', onWall: 'park' }),
    false
  );
});

// spawn-site.test.ts
test('a walled respawn re-decides once, linked to its parent row', async () => {
  seedRegistry(dir, 's', entry);
  const p = await siteSpawnVerdict({
    dir,
    site: 'convoy',
    taskDigest: 't',
    config: ENFORCE,
    providers: PROVIDERS,
    decider: scripted,
    molStep: 's',
  });
  const row = await readSpawnRow(dir, p.decisionId!);
  assert.equal(row?.payload.parentDecisionId, 'd-parent');
  assert.equal(row?.payload.attempt, 1);
  assert.equal(p.redecided?.attempt, 1);
});
test('a spent cap never asks the decider', async () => {
  seedRegistry(dir, 's', { ...entry, redecides: 1 });
  const p = await siteSpawnVerdict({
    dir,
    site: 'convoy',
    taskDigest: 't',
    config: ENFORCE,
    providers: PROVIDERS,
    decider: counting,
    molStep: 's',
  });
  assert.equal(counting.calls, 0);
  assert.deepEqual(p.binding, { spawn: true });
});

// agent-connectors.test.ts — inside describe('fleet chain walk spawn integration'),
// reusing its fx, conn, death, future, SPEC, cleanup and withStateHome helpers
const ABC = ['provider-a', 'provider-b', 'provider-c'];
const ABCD = [...ABC, 'provider-d'];
const routeOf = (
  names: readonly string[],
  onWall: 'park' | 'fallthrough'
): NonNullable<SpawnSpec['route']> => ({
  class: 'free',
  onWall,
  candidates: names.map(provider => ({
    provider,
    account: provider,
    model: `model-${provider}`,
    worker: { kind: 'template', command: 'node {promptFile}' },
  })),
});
const pick = (provider: string): RedecidedPick => ({
  provider,
  model: `model-${provider}`,
  decisionId: 'd-2',
  attempt: 1,
});

test('applySpawnRoute takes an un-walled redecided pick', async () => {
  const f = fx([{ id: 'fx-1', status: 'open' }]);
  await withStateHome(f.root, async () => {
    try {
      patchAgentRegistry(f.main, 'fx-1', death('provider-a'));
      await conn(f).spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route: routeOf(ABC, 'fallthrough'),
        redecided: pick('provider-c'),
      });
      const e = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(e.provider, 'provider-c');
      assert.equal(e.model, 'model-provider-c');
      assert.equal(e.routeIndex, 2);
      assert.equal(e.redecides, 1);
    } finally {
      cleanup(f);
    }
  });
});
test('a walled redecided pick falls back to the shipped walk', async () => {
  const f = fx([{ id: 'fx-1', status: 'open' }]);
  await withStateHome(f.root, async () => {
    try {
      patchAgentRegistry(f.main, 'fx-1', death('provider-a'));
      await conn(f).spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route: routeOf(ABC, 'fallthrough'),
        redecided: pick('provider-a'),
      });
      const e = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(e.provider, 'provider-b');
      assert.equal(e.routeIndex, 1);
    } finally {
      cleanup(f);
    }
  });
});
test('with no redecided pick, park is byte-identical to the shipped refusal', async () => {
  const f = fx([{ id: 'fx-1', status: 'open' }]);
  await withStateHome(f.root, async () => {
    try {
      patchAgentRegistry(f.main, 'fx-1', death('provider-a'));
      await assert.rejects(
        conn(f).spawn({ ...SPEC(f.main, f.beadsDir, 'fx-1', 'true'), route: routeOf(ABC, 'park') }),
        (err: unknown) =>
          err instanceof SpawnError &&
          /fx-1 class "free" parked — onWall park/.test(err.message) &&
          /provider-a walled — rate_limited til/.test(err.message) &&
          /held by fx-1/.test(err.message)
      );
    } finally {
      cleanup(f);
    }
  });
});
test('a wall storm: three walled respawns ask the decider exactly once', async () => {
  const f = fx([{ id: 'fx-1', status: 'open' }]);
  await withStateHome(f.root, async () => {
    try {
      // five candidates: round 1 re-decides to provider-c (index 2); the shipped walk only moves
      // FORWARD, so rounds 2 and 3 walk to provider-d then provider-e — the chain needs the fifth
      // candidate or round 3 exhausts before the count assertion
      const ABCDE = [...ABCD, 'provider-e'];
      const config = { brouter: { spawn: { mode: 'enforce', formula: FLEET_FORMULA_PATH } } };
      const providers = Object.fromEntries(
        ABCDE.map(p => [p, { type: 'cli', command: 'node {promptFile}', model: `model-${p}` }])
      ) as Record<string, ProviderEntry>;
      const counting = countingJudge('provider-c/model-provider-c'); // answers worker/base/provider-c, counts decide() calls
      const route = { provider: 'provider-a', chain: ABCDE, onWall: 'fallthrough' as const };
      for (const round of [1, 2, 3]) {
        // the previous run dies walled; patchAgentRegistry is a shallow merge, so `redecides` survives the patch
        patchAgentRegistry(
          f.main,
          'fx-1',
          death(round === 1 ? 'provider-a' : readAgentRegistry(f.main)['fx-1']!.provider!)
        );
        const verdict = await siteSpawnVerdict({
          dir: f.main,
          site: 'convoy',
          taskDigest: 't',
          config,
          providers,
          route,
          molStep: 'fx-1',
          decider: counting.judge,
        });
        await conn(f).spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
          route: routeOf(ABCDE, 'fallthrough'),
          ...(verdict.redecided === undefined ? {} : { redecided: verdict.redecided }),
        });
        assert.equal(readAgentRegistry(f.main)['fx-1']!.redecides, 1, `round ${round}`);
      }
      assert.equal(counting.calls, 1);
    } finally {
      cleanup(f);
    }
  });
});
```

(`seedRegistry` writes one entry through the file's registry helper; reuse whatever the existing spawn tests use. `FLEET_FORMULA_PATH` and `countingJudge` are small helpers this file gains: the first writes a one-lane `base` formula (the Task 3 `FLEET` questions) whose lane lists `provider-a` … `provider-d` (models `model-provider-a` … `model-provider-d`) into the fixture repo and returns its path; the second wraps a fixed answer table in a judge that increments `calls` on every `decide()`. The park case's message assertions are the literals the shipped test `'onWall park refuses the step and points to agents down'` (`agent-connectors.test.ts:5285-5300`) pins, with the walled provider renamed from `A` to the fixture's `provider-a` — proving the decider-off path is the shipped walk. The storm case fails before the `nextRedecides` carry: round 2 stamps `undefined`, round 3 re-decides, and `counting.calls` is 2.)

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/core && npx tsx --test src/agents.test.ts) ; (cd packages/cli && npx tsx --test src/commands/spawn-redecide.test.ts src/commands/spawn-site.test.ts src/agent-connectors.test.ts)`
Expected: FAIL — `nextRedecides` not exported; module not found; `redecided` ignored by `applySpawnRoute`.

- [ ] **Step 3: Implement `RedecidedPick` and `nextRedecides` in core (plus the cli re-export), `spawn-redecide.ts`, the re-decide branch in `siteSpawnVerdict`, the `redecides: nextRedecides(spec, existing)` stamp in `commitSpawn`, `redecided` plumbing (`delegate`/`convoy`/`agents` pass `pick.redecided` into `StepSpawnRequest`), and the `applySpawnRoute` index pick**

- [ ] **Step 4: Run to verify pass**

Run: `npx nx run cli:test && npx nx run core:test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src packages/core/src/agents.ts packages/core/src/agents.test.ts packages/core/src/index.ts
git commit -m "feat(cli): bounded contextual re-decide on a walled respawn"
```

---

### Task 13: OpenCode phase 1 — RPC ask and the orchestrator instructions

**Files:**

- Modify: `packages/agent-plugins/opencode/src/rpc.ts`, `packages/agent-plugins/opencode/src/opencode.ts`, `skills/herdr-orchestrate/SKILL.md`
- Generated: `plugins/opencode/bro/*` (via `npm run gen:plugins`)
- Test: `packages/agent-plugins/opencode/src/opencode.rpc.test.ts`

**Interfaces:**

- Consumes: the ask's `--json` output (`mode`, `status`, `decisionId`, `line`, `card` — Task 8).
- Produces:
  - RPC method `spawnDecide`: input `{ task: string (required, non-empty), needs?: string[] }`, `additionalProperties: false`; output `{ status: string; mode: string; decisionId?: string; line: string; card: string }`; declared error `unavailable: { reason: string }`.
  - The ask surface gains `--site <name>` (parsed in `spawnDecideArgs`, forwarded as `SpawnAskInput.site`): when present the ask resolves the mode through `spawnModeFor` for that site; when absent the ask resolves the global mode only, so a per-site `enforce` never leaks into a site-less ask. The RPC and the skill always pass `--site herdr`, so the ask and the pinned spawn are priced under the same site's mode.
  - Server impl: `core.exec(['router', 'spawn-decide', '--task', task, ...(needs?.length ? ['--needs', needs.join(',')] : []), '--site', 'herdr', '--json'])`; non-zero exit or unparseable JSON → the declared `unavailable` error with the stderr/parse reason.
  - Skill text (UX, not the gate): before each herdr spawn, run `bro router spawn-decide --task "<digest>" --site herdr --json`, append its `line` to your visible output, and pass `--spawn-decision <decisionId>` to the `bro agents run` spawn; under `enforce` a `voided`/`current` verdict means do it yourself, no spawn — in `shadow` the verdict is advisory only (shadow never acts): render the line and spawn as originally planned.

- [ ] **Step 1: Write the failing tests**

```ts
test('the contract adds spawnDecide', () => {
  assert.deepEqual(Object.keys(Bro.methods).sort(), ['board', 'notify', 'prompt', 'spawnDecide']);
  assert.ok('unavailable' in (Bro.methods.spawnDecide.errors ?? {}));
});
test('spawnDecide shells to the CLI surface and returns line + card', async () => {
  // the existing 'rpc registration' fixture, with core.exec scripted to return
  // { code: 0, out: JSON.stringify({ mode: 'shadow', status: 'decided', decisionId: 'd-1', line: 'L', card: 'C' }) }
  const out = await impl.spawnDecide({ task: 'do the thing', needs: ['net'] });
  assert.deepEqual(execArgs, [
    'router',
    'spawn-decide',
    '--task',
    'do the thing',
    '--needs',
    'net',
    '--site',
    'herdr',
    '--json',
  ]);
  assert.deepEqual(out, {
    mode: 'shadow',
    status: 'decided',
    decisionId: 'd-1',
    line: 'L',
    card: 'C',
  });
});
```

(These cases script `core.exec`; no journal, registry or user config is reached, so the file needs no XDG pin.)

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/agent-plugins/opencode && npx tsx --test src/opencode.rpc.test.ts)`
Expected: FAIL — method list lacks `spawnDecide`.

- [ ] **Step 3: Implement the contract entry and the server method; edit the skill text; regenerate the bundle**

Run after the edit: `npm run gen:plugins`

- [ ] **Step 4: Run to verify pass and freshness**

Run: `(cd packages/agent-plugins/opencode && npx tsx --test src/opencode.rpc.test.ts src/opencode.test.ts) && npm run check:plugins`
Expected: PASS; `check:plugins` exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/agent-plugins/opencode/src skills/herdr-orchestrate/SKILL.md plugins
git commit -m "feat(opencode): spawnDecide RPC — the orchestrator asks bro before each herdr spawn"
```

(A TUI card widget is out of this slice: the RPC returns the card text so a later TUI change renders it without a contract change.)

---

### Task 14: Fleet formula and operator docs

**Files:**

- Modify: `docs/brouter-spawn.formula.md`, `docs/brouter-spawn-router.md`
- Generated: the embedded `SPAWN_FORMULA` (via `npm run build`)
- Test: `packages/brouter/src/spawn-formula.test.ts`

**Interfaces:**

- Consumes: every config key from Task 4; `filters.walls` and `alias` from Tasks 5/7.
- Produces:
  - The shipped formula declares `filters: { budget: true, capability: true, walls: true }`.
  - Its lanes use **placeholders only** — `provider-a`/`model-1`, `provider-b`/`model-2` on `base`, `provider-c`/`model-3` on `smart`, plus one `{ alias: fast }` entry to show the alias form — never names copied from this repository's `bro.config.json` (that file holds operator-internal model ids) and never an `api` entry. This also removes the pre-existing internal, gateway-routed model id the shipped `lanes.smart` carries today (the multi-segment `model:` value on its first entry) and the other repository-specific provider names in both lanes. The comment above `lanes` changes from "These IDs match this repository's providers" to "Placeholders — replace them with your own configured `cli`/`acp` entries, or point `brouter.spawn.formula` at a local copy"; an unconfigured placeholder is an unavailable candidate (Task 7), so an untouched install falls back and never refuses.
  - The frontmatter comments describe stacked periods and the `alias` form; the prose keeps its three rules and gains one paragraph: a walled respawn is re-decided once with the failure in view, inside the operator's chain.
  - `docs/brouter-spawn-router.md` gains a "Fleet decision plane" section: sites and `brouter.spawn.sites`, the stacked budget (`budget.periods`, `providers.<name>.spend`), walls as facts, chains as precedence, the pinned id (`--spawn-decision`), `--journal`, the re-decide cap, unconfigured candidates as unavailable (the §2 reconciliation), and a config example in a `json`-tagged fence (plain JSON, no comments, so the test parses it with `JSON.parse`) using only placeholders:

```json
{
  "providers": {
    "decider-a": {
      "type": "api",
      "baseUrl": "https://decider.example.invalid",
      "models": { "decider-model": null },
      "apiKeyCommand": "secret-tool lookup service decider-a"
    },
    "provider-a": {
      "type": "cli",
      "command": "provider-a run {model}",
      "model": "model-1",
      "spend": {
        "source": "ledger",
        "path": "~/.local/state/bro/spend.jsonl",
        "caps": { "daily": 5, "weekly": 25 }
      }
    },
    "provider-b": {
      "type": "acp",
      "command": "provider-b --acp",
      "spend": { "source": "gateway", "env": "PROVIDER_B_SPEND_JSON" }
    }
  },
  "brouter": {
    "spawn": {
      "mode": "shadow",
      "provider": "decider-a",
      "sites": { "herdr": "enforce" },
      "redecide": { "max": 1 },
      "budget": {
        "source": "ledger",
        "path": "~/.local/state/bro/spend.jsonl",
        "periods": { "weekly": 60, "monthly": 200 }
      }
    }
  }
}
```

Operator note (not a code step): design §8's "lanes list the fleet's real candidates" is met by the operator's formula, not the shipped one — this repository's own live lanes move to a gitignored local formula that `bro.config.local.json` names under `brouter.spawn.formula`; the shipped copy stays placeholder-only (Global Constraints: no internal model names in docs).

- [ ] **Step 1: Write the failing tests**

```ts
// `shipped` is the docs path this file already builds (~line 181); `routerDoc` is its sibling
const routerDoc = join(dirname(shipped), 'brouter-spawn-router.md');
const PLACEHOLDER_PROVIDER = /^(provider|decider)-[a-z]$/;
const PLACEHOLDER_MODEL = /^(model-\d+|decider-model)$/;

test('the shipped formula declares the walls filter explicitly', () => {
  assert.match(readFileSync(shipped, 'utf8'), /^\s+walls: true$/m);
  assert.equal(readSpawnFormula(shipped).filters.walls, true);
});

test('shipped formula lanes are placeholders — no operator or internal names', () => {
  const text = readFileSync(shipped, 'utf8');
  // no gateway-routed, multi-segment model id (the shape of the internal id this task removes)
  assert.doesNotMatch(text, /^\s*-?\s*model:\s*\S*\/\S*\/\S*\s*$/m);
  for (const [lane, entries] of Object.entries(readSpawnFormula(shipped).lanes)) {
    for (const c of entries) {
      if (c.alias !== undefined) continue;
      assert.match(c.provider, PLACEHOLDER_PROVIDER, `lanes.${lane} provider ${c.provider}`);
      if (c.model !== undefined)
        assert.match(c.model, PLACEHOLDER_MODEL, `lanes.${lane} model ${c.model}`);
    }
  }
});

test('the operator guide config example is placeholder-only and names no real host', () => {
  const text = readFileSync(routerDoc, 'utf8');
  const section = text.slice(text.indexOf('## Fleet decision plane'));
  const block = /`{3}json\n([\s\S]*?)\n`{3}/.exec(section)?.[1];
  assert.ok(block !== undefined, 'the Fleet decision plane section carries a json example');
  const example = JSON.parse(block) as {
    providers: Record<string, { model?: string; models?: Record<string, unknown> }>;
  };
  for (const [name, entry] of Object.entries(example.providers)) {
    assert.match(name, PLACEHOLDER_PROVIDER, `providers.${name}`);
    for (const m of [entry.model, ...Object.keys(entry.models ?? {})].filter(m => m !== undefined))
      assert.match(m!, PLACEHOLDER_MODEL, `providers.${name} model ${m}`);
  }
  for (const doc of [readFileSync(shipped, 'utf8'), text]) {
    for (const [, host] of doc.matchAll(/https?:\/\/([^/\s"'`)]+)/g))
      assert.match(host!, /\.invalid$/, `URL host ${host} is not a reserved placeholder`);
  }
});
```

This is the docs and config-example half of the Global Constraints neutrality gates: an allowlist (placeholder shapes, `.invalid` hosts), so the test itself names no vendor. The Task 15 gate runs it with the core-vendor probe.

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts)`
Expected: FAIL — the regex finds no `walls: true` line (the default is on, so only the raw-text assertion proves the doc declares it); the lanes carry non-placeholder providers and the routed internal id; the router doc has no "Fleet decision plane" section.

- [ ] **Step 3: Edit both docs**

- [ ] **Step 4: Run to verify pass and the embed/doc gates**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts) && npm run build && npm run check:embedded && npm run check:docs && npm run check:provider-neutral && (cd packages/cli && npx tsx --test src/commands/spawn-decide-cmd.test.ts)`
Expected: all exit 0. The last run keeps `'the shipped embedded formula answers when the repo ships no copy'` green: the placeholder lanes are unconfigured in that fixture, so the outcome is still the candidate fallback with `run.unavailable` undefined.

- [ ] **Step 5: Commit**

```bash
git add docs/brouter-spawn.formula.md docs/brouter-spawn-router.md packages/brouter/src/spawn-formula.test.ts
git commit -m "docs: placeholder fleet spawn formula and decision-plane operator guide"
```

---

### Task 15: Verify — scripted replay, fail-open edges, operator config smoke

**Files:**

- Test: `packages/cli/src/commands/router-spawn.test.ts`

**Interfaces:**

- Consumes: `runSpawnDecision`, `siteSpawnVerdict`, `listSpawnRows`, `card`, `spawnDecider`, `API_WIRES`.
- Produces: no new code — tests only.

- [ ] **Step 1: Write the tests**

Every test added here starts with `const dir = scratchRepo(t);` (the Task 8 helper: tmp dir, both XDG roots pinned, `chdir`, restored in `t.after`), so no case reaches the real journal at `~/.local/state/brouter/router.db`, and each test's rows are scoped to its own dir.

```ts
test('replay: five shadow asks journal five self-describing rows, each renders a shadow card', async t => {
  const dir = scratchRepo(t);
  for (const task of ['t1', 't2', 't3', 't4', 't5'])
    await runSpawnDecision({
      dir,
      site: 'delegate',
      taskDigest: task,
      config: SHADOW,
      providers: PROVIDERS,
      decider: scripted,
    });
  const rows = await listSpawnRows({ dir, last: 5 });
  assert.equal(rows.length, 5);
  for (const r of rows) {
    assert.equal(r.payload.kind, 'spawn');
    assert.equal(r.payload.mode, 'shadow');
    assert.equal(r.payload.site, 'delegate'); // forwarded by finishRun (Task 9)
    assert.match(card(decisionFromPayload(r.payload), r.decisionId, { shadow: true }), /shadow/);
  }
});
for (const [name, input] of [
  ['no decider', { decider: undefined }],
  ['timeout', { decider: never }],
  ['emptied lanes', { walls: ALL_WALLED }],
  ['unconfigured lane providers', { providers: {} }], // §2 deviation end-to-end: lanes name providers no config defines
] as const) {
  test(`fail-open: ${name} falls back and never refuses`, async t => {
    const dir = scratchRepo(t);
    const p = await siteSpawnVerdict({
      dir,
      site: 'delegate',
      taskDigest: 't',
      config: ENFORCE,
      providers: PROVIDERS,
      ...input,
    });
    assert.equal(p.run?.decision.status, 'fallback');
    assert.equal(p.binding.spawn, true);
  });
}
test('operator smoke: a pure-config api decider entry resolves with no network', t => {
  const dir = scratchRepo(t);
  const providers = {
    'decider-a': {
      type: 'api',
      baseUrl: 'https://decider.example.invalid',
      models: { 'decider-model': API_WIRES[0] },
      model: 'decider-model',
      apiKeyCommand: 'printf test-key',
    },
  } as Record<string, ProviderEntry>;
  const d = spawnDecider(dir, { mode: 'shadow', provider: 'decider-a' }, providers, {
    fetch: refuseFetch,
  });
  assert.ok(d.judge !== undefined, d.unavailable);
});
```

(`never` is a judge whose `decide` returns a promise that never settles; the timeout case passes the `timeoutMs: 20` seam **Task 9 added** to `SpawnAskInput` and `SiteSpawnInput` — this task adds no code. `refuseFetch` throws if called. `ALL_WALLED` walls every provider in `PROVIDERS`.)

- [ ] **Step 2: Run them**

Run: `(cd packages/cli && npx tsx --test src/commands/router-spawn.test.ts)`
Expected: PASS. A failure here is a defect in the owning task — fix it there, not in this test.

- [ ] **Step 3: Run the full gate**

Run: `npm test && npm run check:provider-neutral && npm run check:plugins && npm run check:config-schema && npm run check:embedded && npm run check:command-docs && npm run check:sast`
Expected: all exit 0.

Then the two neutrality gates `check:provider-neutral` does not cover (Global Constraints):

Run: `npm run build && node packages/cli/dist/index.js guard test core-vendor-boundary --event stop | tee "$TMPDIR/core-vendor.txt"; grep -P '^\s+probe:core-vendor\tmiss$' "$TMPDIR/core-vendor.txt"`
Expected: the anchored `grep` prints the `probe:core-vendor` line whose verdict is exactly `miss` (no vendor term in `packages/core/src`) and exits 0; the guard verdict line is `SKIP`. The `$` anchor matters: a clause line of `miss` **with a detail** (e.g. `miss\targs.terms (string[]) required`, a filesystem failure) means the probe could not verify — it must NOT pass this step. A `FIRE` names the offending `file:line` — fix it in the owning task.

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts)`
Expected: PASS — the docs and config-example neutrality tests from Task 14 still hold over the final docs.

- [ ] **Step 4: Commit**

```bash
git add packages/cli/src/commands/router-spawn.test.ts packages/cli/src/commands/spawn-decide-cmd.ts packages/cli/src/commands/spawn-site.ts
git commit -m "test(cli): decision-plane replay, fail-open edges and config smoke"
```

## Completion gate

- Every task's tests pass; `npm test` green; the generator checks (`check:plugins`, `check:config-schema`, `check:embedded`, `check:command-docs`) clean.
- Vendor neutrality, all three gates from Global Constraints: the `core-vendor` guard probe reports `miss` for `packages/core/src` (`guard test core-vendor-boundary`), the Task 14 docs and config-example neutrality tests pass, and `npm run check:provider-neutral` is green (a single-literal regression check over `packages/**/*.ts`, not the neutrality gate on its own).
- No test reaches the real journal: every new or extended test file pins `XDG_STATE_HOME`/`XDG_CONFIG_HOME` to a scratch dir as Global Constraints requires.
- Before any push (not part of this plan): `npm run check:sast`, then `npm run check:codescene` over the commit range, per `AGENTS.md`.
- Promotion of any site from shadow to enforce happens only after a `bro router spawn-decide --journal` review of its rows — an operator step, not code.
