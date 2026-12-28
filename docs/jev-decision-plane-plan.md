# Fleet decision plane — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the shipped spawn decider into the one fleet decision plane: every child-capacity path asks `bro router spawn-decide` (or its in-process twin), against one static roster, one stacked day/week/month budget, one journal, with walls as filter facts and a bounded re-decision on a wall.

**Architecture:** Policy stays in `packages/brouter` (pure: filters, combine rules, journal rows); config shapes stay in `packages/core` (no vendor names); wiring stays in `packages/cli` (config, registry, walls, call sites). One new CLI seam, `siteSpawnVerdict`, is the only function a spawn path calls; `delegate --detach`, convoy, loop and `bro agents run|up` on the herdr connector all go through it. The OpenCode adapter gets one RPC method that shells to the CLI surface. The capability matrix needs no task: its home is settled by shipped code — provider-entry `capabilities` already parses for all three kinds and the spawn wiring already feeds it to the filter; this plan only makes sure new candidate sources (aliases, Task 7) carry it.

**Tech Stack:** TypeScript (Node ≥ 26.4, ESM, `.ts` imports), `node:test` + `node:assert/strict` run through `tsx --test`, Nx per-package targets, `yaml` for formula frontmatter, the existing router-store journal.

**Spec:** `docs/jev-decision-plane-design.md` (sections 1–10 under "Design"). Predecessor: `docs/brouter-spawn-router.md`, `docs/brouter-spawn-router-plan.md`.

## Global Constraints

- Vendor-neutral, OSS-safe: no company names, internal URLs, endpoints or internal model names in code, tests, docs or config examples. Operator specifics are placeholders (`provider-a`, `provider-b`, `decider-a`, `https://decider.example.invalid`). `npm run check:provider-neutral` stays green.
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
2. **A week that crosses a month boundary** — 2026-12-28 → 2027-01-04. Expected: weekly spend counts January rows, monthly does not; an unpriced row dated in January does not mark December's monthly spend unknown. (Test in Task 1.)
3. **A gateway spend read that is half-shaped** — `spent` without any cap, a negative or non-finite number. Expected: that period is dropped (or the source is `unknown`), never read as a zero cap that rejects every candidate. (Test in Task 2.)
4. **A pinned decision id the journal cannot find** — wrong repo context or an unwritable store. Expected: enforce refuses with a message naming the id; shadow warns and spawns unbound. (Test in Task 10.)
5. **A wall storm** — the same step dies walled on every respawn. Expected: the re-decide cap holds across respawns because the count lives on the registry entry, then the shipped `onWall` walk takes over unchanged. (Test in Task 12.)

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `packages/brouter/src/spawn-budget.ts` | period windows (day/week/month), ledger spend per window | 1 |
| `packages/brouter/src/spawn-spend.ts` (new) | per-provider spend snapshots, fleet pool, stacked-cap filter | 2, 3 |
| `packages/brouter/src/spawn-decide.ts` | consumes fleet budget, walls, failure state, chain restriction, alias guard, kind note | 3, 5, 6, 7 |
| `packages/brouter/src/spawn-formula.ts` | `filters.walls`, lane `alias` entries | 5, 7 |
| `packages/brouter/src/spawn-journal.ts` | payload v3 (site, parent link, attempt, notes), read surface | 8 |
| `packages/brouter/src/index.ts` | re-exports for every new brouter name | 2, 3, 6, 8 |
| `packages/core/src/brouter.ts` | `brouter.spawn.sites`, `.budget.periods`, `.redecide`, `spawnModeFor` | 4 |
| `packages/core/src/providers.ts` | `providers.<name>.spend` | 4 |
| `packages/core/src/config.ts` | JSON-schema fragments for the new keys | 4 |
| `packages/core/src/agents.ts` | registry provenance: `spawnDecision`, `redecides` | 10, 12 |
| `packages/cli/src/commands/spawn-decide-cmd.ts` | wiring: fleet budget, walls, roster resolution, per-site mode, chain binding, `--journal` | 3, 5, 7, 8, 9 |
| `packages/cli/src/commands/spawn-site.ts` (new) | `siteSpawnVerdict` — the one call every spawn path makes | 9, 10, 12 |
| `packages/cli/src/commands/spawn-redecide.ts` (new) | failure state off a registry entry, cap check | 12 |
| `packages/cli/src/commands/delegate.ts`, `delegate-cli.ts`, `convoy-run.ts` | call `siteSpawnVerdict` | 9, 10 |
| `packages/cli/src/commands/agents.ts`, `agent-connectors/types.ts`, `agent-connectors/core.ts` | `--spawn-decision`, herdr site, redecided pick in the chain walk | 10, 12 |
| `packages/cli/src/commands/loop-spawn-verdict.ts` (new), `loop-routing.ts` | loop site | 11 |
| `packages/agent-plugins/opencode/src/rpc.ts`, `opencode.ts` | `spawnDecide` RPC method | 13 |
| `skills/herdr-orchestrate/SKILL.md` | ask-then-pin instructions (UX, not the gate) | 13 |
| `docs/brouter-spawn.formula.md`, `docs/brouter-spawn-router.md` | fleet formula, operator docs | 14 |
| `packages/cli/src/commands/router-spawn.test.ts` | scripted replay + fail-open edges + config smoke | 15 |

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
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now), { daily: 2, weekly: 2, monthly: 10 });
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now, 'provider-a'), { daily: 2, weekly: 2, monthly: 5 });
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
});
```

`writeLedger(rows)` is a test helper writing JSONL into the file's existing scratch dir.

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

```ts
const now = Date.parse('2026-12-28T15:00:00Z');
test('ledger source: own rows, declared periods only, in BUDGET_PERIODS order', () => {
  const path = writeLedger([
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
    { ts: '2026-12-02T09:00:00Z', provider: 'provider-a', costUsd: 3 },
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-b', costUsd: 50 },
  ]);
  const snap = providerSpendSnapshot('provider-a', { source: 'ledger', path, caps: { monthly: 20, daily: 2 } }, now);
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
  const snap = providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A', caps: { daily: 3 } }, now);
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
  assert.equal(providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now).state, 'unknown');
  delete process.env['TEST_SPEND_A'];
  assert.deepEqual(providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now), {
    state: 'unknown',
    reason: 'TEST_SPEND_A is not set',
  });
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
  periods: periods.map(([period, spentUsd, capUsd]) => ({ period, window: periodWindow(period, now), spentUsd, capUsd })),
});
test('a provider over its own daily cap is removed while the pool has room', () => {
  const b = fleetBudget({ global: { state: 'unknown', reason: 'x' }, globalCaps: { weekly: 100 },
    providers: { 'provider-a': ok([['daily', 2, 2]]), 'provider-b': ok([['daily', 1, 5]]) } }, now);
  assert.deepEqual(stackedBudgetFilter(b, 'provider-a'), {
    pass: false, reason: 'over budget — provider-a daily $2.00 of $2.00 (ledger)' });
  assert.equal(stackedBudgetFilter(b, 'provider-b').pass, true);
});
test('an exhausted pool period removes every provider', () => {
  const b = fleetBudget({ global: { state: 'unknown', reason: 'x' }, globalCaps: { weekly: 3 },
    providers: { 'provider-a': ok([['weekly', 2, 10]]), 'provider-b': ok([['weekly', 1, 10]]) } }, now);
  assert.match(stackedBudgetFilter(b, 'provider-b').reason ?? '', /^over budget — fleet weekly \$3\.00 of \$3\.00/);
});
test('an unknown provider source passes, journaled', () => {
  const b = fleetBudget({ global: { state: 'unknown', reason: 'x' },
    providers: { 'provider-a': { state: 'unknown', reason: 'TEST_SPEND_A is not set' } } }, now);
  assert.deepEqual(stackedBudgetFilter(b, 'provider-a'), {
    pass: true, reason: 'provider-a spend unknown — TEST_SPEND_A is not set' });
});
```

In `spawn-decide.test.ts`, add one placeholder fixture that Tasks 3, 5, 6 and 7 all reuse (the file's existing fixtures stay untouched):

```ts
const FLEET = parseSpawnFormulaText(`---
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
`, 'fleet.md');
const FLEET_INPUT: SpawnDecideInput = { taskDigest: 't', needs: [], candidates: [],
  budget: { state: 'unknown', reason: 'none' }, formula: FLEET };
// `judge`: the file's existing scripted-judge helper, answering capacity=worker, lane=base,
// agent_kind=provider-a/model-1 at 0.9 — extend its table if it cannot name these ids.

test('decideSpawn filters on the fleet budget when one is supplied', async () => {
  const fleet = fleetBudget({ global: { state: 'unknown', reason: 'x' },
    providers: { 'provider-a': ok([['daily', 9, 9]]) } }, now);
  const d = await decideSpawn({ ...FLEET_INPUT, fleetBudget: fleet, decider: judge });
  assert.ok(d.filtered?.some(f => f.name === 'provider-a/model-1' && f.reason.startsWith('over budget — provider-a daily')));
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
  const cfg = parseBrouter({ spawn: { mode: 'shadow', sites: { herdr: 'enforce', loop: 'bogus' } } })!.spawn!;
  assert.equal(spawnModeFor(cfg, 'herdr'), 'enforce');
  assert.equal(spawnModeFor(cfg, 'loop'), 'shadow'); // bogus dropped
  assert.equal(spawnModeFor(cfg, 'delegate'), 'shadow');
});
test('budget periods and the re-decide cap parse', () => {
  const s = parseBrouter({ spawn: { mode: 'off', budget: { source: 'ledger', path: 'l.jsonl', periods: { daily: 5, weekly: 20 } }, redecide: { max: 2 } } })!.spawn!;
  assert.deepEqual(s.budget?.periods, { daily: 5, weekly: 20 });
  assert.deepEqual(s.redecide, { max: 2 });
  assert.equal(parseBrouter({ spawn: { mode: 'off', redecide: { max: 9 } } })!.spawn!.redecide, undefined);
});
```

In `providers.test.ts`:

```ts
test('spend parses on a spawnable entry', () => {
  const e = parseProviderEntry('provider-a', { type: 'cli', command: 'x', spend: { source: 'ledger', path: 'l.jsonl', caps: { daily: 2 } } });
  assert.deepEqual(e?.spend, { source: 'ledger', path: 'l.jsonl', caps: { daily: 2 } });
});
test('malformed spend drops the entry loudly', () => {
  assert.equal(parseProviderEntry('provider-a', { type: 'cli', command: 'x', spend: { source: 'gateway', env: 'not a var' } }), null);
});
```

In `config-schema.test.ts`: the `brouter` schema lists `sites`, `redecide` and `budget.periods`; the providers entry schema lists `spend`.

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
const wall = (until?: string): ProviderWall => ({ provider: 'provider-a', cause: until === undefined ? 'quota' : 'rate_limited', ...(until === undefined ? {} : { until }) });
test('an active wall removes the provider before the model is asked', async () => {
  const d = await decideSpawn({ ...FLEET_INPUT, now: Date.parse('2026-12-28T15:00:00Z'), walls: [wall('2026-12-28T16:00:00Z')], decider: judge });
  assert.ok(d.filtered?.some(f => f.name === 'provider-a/model-1' && f.reason === 'provider-a walled — rate_limited til 2026-12-28T16:00:00Z'));
});
test('a lifted wall keeps the candidate', async () => {
  const d = await decideSpawn({ ...FLEET_INPUT, now: Date.parse('2026-12-28T17:00:00Z'), walls: [wall('2026-12-28T16:00:00Z')], decider: judge });
  assert.ok(!(d.filtered ?? []).some(f => f.name.startsWith('provider-a')));
});
test('every candidate walled → fallback with the decider never called', async () => {
  const walls = ['provider-a', 'provider-b', 'provider-c'].map(provider => ({ provider, cause: 'quota' as const }));
  const d = await decideSpawn({ ...FLEET_INPUT, walls, decider: judge });
  assert.equal(d.status, 'fallback');
  assert.equal(judge.calls.length, 0);
});
```

(`FLEET_INPUT` and `judge` are Task 3's fixtures.) In `spawn-decide-cmd.test.ts`: `runSpawnDecision` with an explicit `walls` array forwards it (the scripted decider's `state.lanes` omits the walled provider).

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
  const failure: SpawnFailure = { cause: 'rate_limited', provider: 'provider-a', model: 'model-1',
    resetAt: '2026-12-28T16:00:00Z', tried: ['provider-a/model-1'], attempt: 0, parentDecisionId: 'd-parent' };
  const d = await decideSpawn({ ...FLEET_INPUT, failure, decider: judge });
  const state = judge.calls[0]!.state as { failure: Record<string, unknown> };
  assert.equal(state.failure['cause'], 'rate_limited');
  assert.equal(state.failure['resetAt'], '2026-12-28T16:00:00Z');
  assert.ok(d.filtered?.some(f => f.name === 'provider-a/model-1' && f.reason === 'already tried — rate_limited'));
  assert.equal(d.parentDecisionId, 'd-parent');
  assert.equal(d.attempt, 1);
});
test('restrictTo keeps only the routed chain', async () => {
  const d = await decideSpawn({ ...FLEET_INPUT, restrictTo: ['provider-b'], decider: judge });
  assert.ok(d.filtered?.some(f => f.name === 'provider-a/model-1' && f.reason === 'outside the routed chain'));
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
  - `resolveCandidates(formula, providers, brouter?: BrouterConfig)` (internal, now takes the brouter section) — expands each alias through `resolveModelRoute(providers, brouter, brouterStaticCatalog(providers), alias)` into concrete candidates with the alias's `costWeight`, in route order; zero routes → unavailable `brouter.models alias <id> resolves to no configured provider`; a thrown `BrouterConfigError` → unavailable with its message.
  - An `api` entry as a lane candidate → unavailable with reason `providers.<name> is an api entry — decision metadata only, never an offered kind`.
  - `SpawnDecision.notes?: string[]` — a trusted `agent_kind` naming no candidate in the chosen lane appends `agent_kind <kind> is not in lane <lane> — the lane's cheapest candidate stands`.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-formula.test.ts
test('a lane entry may name a brouter.models alias', () => {
  const f = parseSpawnFormulaText(withLanes('base: [{ alias: fast, costWeight: 2 }]'), 't');
  assert.deepEqual(f.lanes['base'], [{ provider: '', alias: 'fast', costWeight: 2 }]);
  assert.throws(() => parseSpawnFormulaText(withLanes('base: [{ alias: fast, provider: x }]'), 't'), /provider and alias are exclusive/);
});

// spawn-decide-cmd.test.ts
test('aliases resolve through the static index; api entries are metadata only', async () => {
  const providers = {
    'provider-a': { type: 'cli', command: 'run {model}' },
    'decider-a': { type: 'api', baseUrl: 'https://decider.example.invalid', models: { 'decider-model': API_WIRES[0] } },
  } as Record<string, ProviderEntry>;
  const config = { brouter: { models: { fast: [{ provider: 'provider-a', model: 'model-1' }] },
    spawn: { mode: 'shadow', formula: formulaFile('base: [{ alias: fast }, { provider: decider-a }]') } } };
  const run = await runSpawnDecision({ dir, taskDigest: 't', config, providers, decider: scripted, journal: false });
  assert.ok(scripted.lastLanes()['base'].some(c => c.provider === 'provider-a' && c.model === 'model-1'));
  assert.ok(run.decision.filtered?.some(f => f.name === 'decider-a' && /decision metadata only/.test(f.reason)));
});

// spawn-decide.test.ts
test('a trusted kind outside the chosen lane falls to the lane head, noted', async () => {
  const d = await decideSpawn({ ...FLEET_INPUT, decider: scriptedWith({ lane: 'base', agent_kind: 'provider-c/model-3' }) });
  assert.deepEqual(d.notes, ["agent_kind provider-c/model-3 is not in lane base — the lane's cheapest candidate stands"]);
  assert.equal(d.kind, 'provider-a');
});
```

(`withLanes`, `formulaFile`, `scripted.lastLanes`, `scriptedWith` are small helpers each test file adds beside its existing fixtures; `FLEET_INPUT` is Task 3's.) `runSpawnDecision` gains its required `site` field in Task 9, which adds it to this call too.

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts src/spawn-decide.test.ts) && (cd packages/cli && npx tsx --test src/commands/spawn-decide-cmd.test.ts)`
Expected: FAIL — `alias` is an unknown key.

- [ ] **Step 3: Implement the parser branch, the alias guard, the note, and alias/api handling in `resolveCandidate`**

`resolveCandidate` dispatches on `candidate.alias === undefined`; every expanded alias route goes through the same concrete path (surface check, `candidateModel`, `capabilities` copied into the matrix), so the capability filter sees aliased candidates exactly like named ones; the api reason is produced by catching `ProviderSurfaceError` where `getProvider(...).type === 'api'`. `runSpawnDecision` reads `brouter` off the loaded config and passes it to `resolveCandidates`.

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
  - `JournalSpawnInput` gains `site?: SpawnSite`, `decisionId?: string` (pinned id passed through to `journalDecision`).
  - `export interface SpawnJournalView { decisionId: string; createdAt: number; payload: SpawnJournalPayload }`
  - `export async function listSpawnRows(opts: { dir: string; last?: number }): Promise<SpawnJournalView[]>` — current repo context, spawn rows only (`isSpawnRow`), oldest-first, the newest `last` (default 20).
  - `export async function readSpawnRow(dir: string, decisionId: string): Promise<SpawnJournalView | undefined>`
  - `export function decisionFromPayload(p: SpawnJournalPayload): SpawnDecision`
  - CLI: `bro router spawn-decide --journal [--last N] [--json]` (N integer 1..500, else exit 2 with usage); prints one card per row, `shadow` marker from `payload.mode`. The ask's `--json` output gains `line` (the session line) and `card` (the card text) — Task 13 consumes both.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-journal.test.ts
test('a v3 row round-trips with its site and parent link', async () => {
  const { decisionId } = await journalSpawnDecision({ dir, taskDigest: 'task one', decision: DECIDED,
    mode: 'shadow', site: 'herdr' });
  const row = await readSpawnRow(dir, decisionId);
  assert.equal(row?.payload.version, 3);
  assert.equal(row?.payload.site, 'herdr');
  assert.equal(decisionFromPayload(row!.payload).kind, DECIDED.kind);
});
test('listSpawnRows returns only spawn rows, newest last, bounded', async () => {
  for (const t of ['a', 'b', 'c']) await journalSpawnDecision({ dir, taskDigest: t, decision: DECIDED, mode: 'shadow' });
  const rows = await listSpawnRows({ dir, last: 2 });
  assert.equal(rows.length, 2);
  assert.ok(rows[0]!.createdAt <= rows[1]!.createdAt);
});

// router-spawn.test.ts
test('--journal renders a card per row; a bad --last exits 2', async () => {
  const out = await runRouter(['spawn-decide', '--journal', '--last', '2']);
  assert.equal((out.stdout.match(/shadow/g) ?? []).length >= 2, true);
  assert.equal((await runRouter(['spawn-decide', '--journal', '--last', '0'])).code, 2);
});
```

(`DECIDED`, `runRouter` are the files' existing fixtures; if `router-spawn.test.ts` has no runner helper, follow its current invocation pattern.)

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
  - `export function effectiveSpawnMode(config: unknown, site: SpawnSite): { mode: SpawnMode; demoted?: string }` — `spawnModeFor`, then: `enforce` while `fleet.matrix` is armed at `enforce` (provider set, models non-empty) → `{ mode: 'shadow', demoted: 'fleet.matrix enforce binds this spawn — the spawn decider stays shadow' }`.
  - `SpawnRun.demoted?: string`; `SpawnRun.site: SpawnSite`.
  - `export function spawnFleetBudget(cfg: BrouterSpawnConfig, providers: Record<string, ProviderEntry>, now: number): FleetBudget` — replaces the bare `spawnBudgetOf` input to `decideSpawn` (the bare snapshot stays as `fleet.global`).
  - `export interface SiteRoute { provider: string; model?: string; chain?: readonly string[]; onWall?: OnWall }`
  - `spawnBinding(decision, mode, explicit = {}, route?: SiteRoute): SpawnBinding` — with `route`: never binds `provider`; binds `model` only when `decision.kind === route.provider`, `route.model === undefined` and `explicit.model === undefined`. `explicit.class` alone no longer blocks (the route carries the class's chain); `model`/`profile` pins still block.
  - `export interface SiteSpawnInput { dir: string; site: SpawnSite; taskDigest: string; needs?: readonly string[]; config: unknown; providers?: Record<string, ProviderEntry>; explicit?: ExplicitSpawnPick; route?: SiteRoute; molStep?: string; pinnedDecisionId?: string; walls?: readonly ProviderWall[]; decider?: JudgeFacade; now?: number; render?: (run: SpawnRun) => void }`
  - `export interface SiteSpawnPick { mode: SpawnMode; binding: SpawnBinding; decisionId?: string; run?: SpawnRun }` (Task 12 adds `redecided`)
  - `export async function siteSpawnVerdict(input: SiteSpawnInput): Promise<SiteSpawnPick>` — `off` → `{ mode: 'off', binding: { spawn: true } }` with no decide; otherwise `runSpawnDecision` → `render` → `spawnBinding(run.decision, run.mode, explicit, route)`. It returns the binding and never throws for a `!binding.spawn` verdict — each caller keeps its shipped refusal (`delegate`: `SpawnError(…, 'config')`; convoy: `SpawnError(…, 'refused')`).

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-decide-cmd.test.ts
const decided = { status: 'decided', capacity: 'worker', kind: 'provider-a', model: 'model-1', probabilities: {}, filtersFired: [], ms: 1 } as SpawnDecision;
test('a declared chain binds only the model inside its head provider', () => {
  assert.deepEqual(spawnBinding(decided, 'enforce', {}, { provider: 'provider-a' }), { spawn: true, model: 'model-1' });
  assert.deepEqual(spawnBinding(decided, 'enforce', {}, { provider: 'provider-b' }), { spawn: true });
  assert.deepEqual(spawnBinding(decided, 'enforce', {}, { provider: 'provider-a', model: 'pinned' }), { spawn: true });
  assert.deepEqual(spawnBinding(decided, 'shadow', {}, undefined), { spawn: true });
});
test('fleet.matrix enforce demotes the spawn decider to shadow', () => {
  // ARMED_MATRIX: the smallest fleet.matrix block the fleet parser accepts at mode 'enforce'
  // (provider set, one models row) — copy its shape from the existing fleet.matrix tests
  const config = { brouter: { spawn: { mode: 'enforce' } }, fleet: { matrix: ARMED_MATRIX } };
  assert.deepEqual(effectiveSpawnMode(config, 'delegate'), {
    mode: 'shadow', demoted: 'fleet.matrix enforce binds this spawn — the spawn decider stays shadow' });
});

// spawn-site.test.ts
test('off never decides', async () => {
  const p = await siteSpawnVerdict({ dir, site: 'loop', taskDigest: 't', config: { brouter: { spawn: { mode: 'off' } } }, decider: counting });
  assert.deepEqual(p, { mode: 'off', binding: { spawn: true } });
  assert.equal(counting.calls, 0);
});
test('per-site enforce binds while the global mode is shadow', async () => {
  const config = { ...CONFIG, brouter: { spawn: { mode: 'shadow', sites: { delegate: 'enforce' } } } };
  const p = await siteSpawnVerdict({ dir, site: 'delegate', taskDigest: 't', config, providers: PROVIDERS, decider: scripted });
  assert.equal(p.mode, 'enforce');
  assert.equal(p.binding.provider, 'provider-a');
});

// delegate.test.ts (beside 'enforce preserves both fields of an explicit class route')
test('enforce fills the model of a chain head that pins none', async () => {
  // config = spawnConfig('enforce') + fleet.routing.pinned.chain = [{ provider: LANE_PROVIDER }]
  // where LANE_PROVIDER/LANE_MODEL are the provider and model the file's writeFormula lane
  // and scriptedDecider already use; run delegate --detach --class pinned
  assert.equal(result.agent.provider, LANE_PROVIDER);
  assert.equal(result.agent.model, LANE_MODEL);
});
```

(`CONFIG`, `PROVIDERS`, `scripted`, `counting`, `ENFORCE`, `SHADOW` are new fixtures in `spawn-site.test.ts`: a one-lane formula on `provider-a/model-1`, a scripted judge answering it, a judge that counts calls, and the two mode configs. The delegate test reuses that file's `fixture`, `spawnConfig`, `writeFormula`, `scriptedDecider`; bind `LANE_PROVIDER`/`LANE_MODEL` to its existing literals rather than restating them.) The shipped delegate and convoy tests must stay green unchanged.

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
- Modify: `packages/cli/src/commands/spawn-site.ts`, `packages/cli/src/commands/agents.ts`, `packages/cli/src/commands/delegate-cli.ts`, `packages/cli/src/commands/delegate.ts`, `packages/cli/src/agent-connectors/types.ts`, `packages/cli/src/agent-connectors/core.ts`, `packages/core/src/agents.ts`
- Test: `packages/cli/src/commands/spawn-site.test.ts`, `packages/cli/src/commands/agents.test.ts`

**Interfaces:**
- Consumes: `readSpawnRow`, `decisionFromPayload` (Task 8); `siteSpawnVerdict` (Task 9).
- Produces:
  - Flag `--spawn-decision <id>` on `bro agents run`, `bro agents up <step>`, and `bro fleet delegate --detach` (detach-only, added to `DETACH_ONLY`).
  - `StepSpawnRequest.spawnDecision?: string`, `SpawnSpec.spawnDecision?: string`, `AgentRegistryEntry.spawnDecision?: string` (core) — stamped at `commitSpawn` beside `routeIndex`; cleared on respawn only by a new stamp.
  - `siteSpawnVerdict` with `pinnedDecisionId`: reads the row; found → binding computed from `decisionFromPayload(row.payload)` under the site's current mode, **no** `decideSpawn` call, **no** new row, `decisionId` = the pinned id; not found → enforce throws `SpawnError('spawn decision <id> is not in the journal — ask bro router spawn-decide first', 'refused')`, shadow warns on stderr and returns `{ spawn: true }`.
  - Every test in this task uses a fresh repo dir, so `listSpawnRows({ dir })` counts only that test's rows (rows are scoped by the dir's context id).
  - `cmdRun`/`cmdUp` throw the shipped `SpawnError(…, 'config')` for a `!binding.spawn` verdict, and call `siteSpawnVerdict` with `site: 'herdr'` only when the resolved connector name is `herdr`; other connectors are untouched. An unpinned herdr spawn under enforce decides in bro (one row), so the gate holds whatever the client does.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-site.test.ts
test('a pinned id binds from its row without re-deciding', async () => {
  const first = await siteSpawnVerdict({ dir, site: 'herdr', taskDigest: 't', config: ENFORCE, providers: PROVIDERS, decider: scripted });
  const again = await siteSpawnVerdict({ dir, site: 'herdr', taskDigest: 't', config: ENFORCE, providers: PROVIDERS,
    decider: counting, pinnedDecisionId: first.decisionId });
  assert.equal(counting.calls, 0);
  assert.equal(again.decisionId, first.decisionId);
  assert.deepEqual(again.binding, first.binding);
  assert.equal((await listSpawnRows({ dir })).length, 1);
});
test('a missing pinned id refuses under enforce and warns under shadow', async () => {
  await assert.rejects(siteSpawnVerdict({ dir, site: 'herdr', taskDigest: 't', config: ENFORCE, pinnedDecisionId: 'no-such-id' }),
    /spawn decision no-such-id is not in the journal/);
  const p = await siteSpawnVerdict({ dir, site: 'herdr', taskDigest: 't', config: SHADOW, pinnedDecisionId: 'no-such-id' });
  assert.deepEqual(p.binding, { spawn: true });
});

// agents.test.ts — with the file's existing spawn fixture
test('--spawn-decision is stamped on the registry entry', async () => {
  // run `agents run --spawn-decision d-1 <prompt>` through the fixture's command runner
  assert.equal(readAgentRegistry(dir)[molStep]?.spawnDecision, 'd-1');
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-site.test.ts src/commands/agents.test.ts)`
Expected: FAIL — pinned id ignored (a second row lands); `--spawn-decision` is an unknown positional.

- [ ] **Step 3: Implement the pinned branch, the flags, the provenance fields and the herdr gate in `cmdRun`/`cmdUp`**

- [ ] **Step 4: Run to verify pass**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-site.test.ts src/commands/agents.test.ts src/commands/delegate.test.ts) && npx nx run core:test`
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
  - `export async function loopSpawnLane(ctx: Ctx, bead: ReadyBead, lane: LoopLane, route: ResolvedClass | undefined, deps?: LoopSpawnDeps): Promise<LoopLane>` — asks with `site: 'loop'`, `taskDigest: boundedSpawnTask(bead.title + '\n' + (bead.description ?? ''))`, `explicit: ctx.sel`, `route` mapped like Task 9, `molStep: bead.id`; a binding with `provider`/`model` re-resolves `resolveLoopLane(ctx.env, { ...ctx.sel, ...binding fields }, ctx.cfg, route)`; no binding fields → `lane` unchanged; a refusal propagates (the loop's existing refusal handling owns it).
  - `resolveBeadLane` calls `loopSpawnLane` on its final lane except when `opts.router === false` (dry-run never spends a judge call).

- [ ] **Step 1: Write the failing tests**

```ts
test('an enforce binding re-resolves the lane with the bound provider', async () => {
  const deps = { verdict: async () => ({ mode: 'enforce' as const, binding: { spawn: true, provider: 'provider-a', model: 'model-1' } }) };
  const out = await loopSpawnLane(CTX, BEAD, STATIC_LANE, undefined, deps);
  assert.equal(out.provider, 'provider-a');
});
test('a shadow or field-less binding leaves the lane untouched', async () => {
  const deps = { verdict: async () => ({ mode: 'shadow' as const, binding: { spawn: true } }) };
  assert.equal(await loopSpawnLane(CTX, BEAD, STATIC_LANE, undefined, deps), STATIC_LANE);
});
test('the bead text, bounded, is the task digest', async () => {
  let seen = '';
  await loopSpawnLane(CTX, { ...BEAD, title: 'T', description: 'D' }, STATIC_LANE, undefined,
    { verdict: async i => { seen = i.taskDigest; return { mode: 'off', binding: { spawn: true } }; } });
  assert.equal(seen, 'T\nD');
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
- Modify: `packages/cli/src/commands/spawn-site.ts`, `packages/cli/src/commands/agents.ts`, `packages/cli/src/agent-connectors/types.ts`, `packages/cli/src/agent-connectors/core.ts`, `packages/core/src/agents.ts`
- Test: `packages/cli/src/commands/spawn-redecide.test.ts`, `packages/cli/src/commands/spawn-site.test.ts`, `packages/cli/src/agent-connectors.test.ts`

**Interfaces:**
- Consumes: `SpawnFailure` (Task 6), `AgentRegistryEntry`, `SPAWN_REDECIDE_DEFAULT` (Task 4), `walkChain` / `applySpawnRoute`.
- Produces:
  - `AgentRegistryEntry.redecides?: number` (core) — stamped at `commitSpawn` from `SpawnSpec.redecided?.attempt`.
  - `export interface RedecidedPick { provider: string; model?: string; decisionId: string; attempt: number }` in `agent-connectors/types.ts`; `SpawnSpec.redecided?: RedecidedPick`; `StepSpawnRequest.redecided?: RedecidedPick`; `SiteSpawnPick.redecided?: RedecidedPick`.
  - `export function spawnFailureOf(entry: AgentRegistryEntry | undefined): SpawnFailure | undefined` — only `cause` `rate_limited` | `quota` with a `provider`; `tried` = `[provider/model]` (bare provider when no model); `attempt` = `entry.redecides ?? 0`; `parentDecisionId` = `entry.spawnDecision`.
  - `export function redecideAllowed(failure: SpawnFailure, cfg: BrouterSpawnConfig, route?: SiteRoute): boolean` — `failure.attempt < (cfg.redecide?.max ?? SPAWN_REDECIDE_DEFAULT)` and `route?.onWall !== 'park'` (an operator `park` is honored; the re-decide only replaces a `fallthrough` walk or an unrouted spawn).
  - `siteSpawnVerdict`, when `molStep` is set and `redecideAllowed`: decides with `failure` and, if `route.chain` is set, `restrictTo: route.chain`; under enforce a decided verdict returns `redecided = { provider: kind, model, decisionId, attempt: failure.attempt + 1 }`. Cap spent or decider off → no decide, `{ spawn: true }`, the shipped walk.
  - `applySpawnRoute`: when `spec.redecided` names an un-walled candidate of `route.candidates`, that index is taken; otherwise `walkChain` runs exactly as shipped.

- [ ] **Step 1: Write the failing tests**

```ts
// spawn-redecide.test.ts
const entry = { id: 'a', molStep: 's', backend: 'native', state: 'dead', cause: 'rate_limited', provider: 'provider-a',
  model: 'model-1', resetAt: '2026-12-28T16:00:00Z', spawnDecision: 'd-parent' } as AgentRegistryEntry;
test('a walled death becomes failure state', () => {
  assert.deepEqual(spawnFailureOf(entry), { cause: 'rate_limited', provider: 'provider-a', model: 'model-1',
    resetAt: '2026-12-28T16:00:00Z', tried: ['provider-a/model-1'], attempt: 0, parentDecisionId: 'd-parent' });
  assert.equal(spawnFailureOf({ ...entry, cause: 'crash' }), undefined);
  assert.equal(spawnFailureOf({ ...entry, provider: undefined }), undefined);
});
test('the cap and an operator park both stop the re-decide', () => {
  const f = spawnFailureOf(entry)!;
  assert.equal(redecideAllowed(f, { mode: 'enforce' }), true);
  assert.equal(redecideAllowed({ ...f, attempt: 1 }, { mode: 'enforce' }), false);
  assert.equal(redecideAllowed(f, { mode: 'enforce', redecide: { max: 0 } }), false);
  assert.equal(redecideAllowed(f, { mode: 'enforce' }, { provider: 'provider-a', onWall: 'park' }), false);
});

// spawn-site.test.ts
test('a walled respawn re-decides once, linked to its parent row', async () => {
  seedRegistry(dir, 's', entry);
  const p = await siteSpawnVerdict({ dir, site: 'convoy', taskDigest: 't', config: ENFORCE, providers: PROVIDERS, decider: scripted, molStep: 's' });
  const row = await readSpawnRow(dir, p.decisionId!);
  assert.equal(row?.payload.parentDecisionId, 'd-parent');
  assert.equal(row?.payload.attempt, 1);
  assert.equal(p.redecided?.attempt, 1);
});
test('a spent cap never asks the decider', async () => {
  seedRegistry(dir, 's', { ...entry, redecides: 1 });
  const p = await siteSpawnVerdict({ dir, site: 'convoy', taskDigest: 't', config: ENFORCE, providers: PROVIDERS, decider: counting, molStep: 's' });
  assert.equal(counting.calls, 0);
  assert.deepEqual(p.binding, { spawn: true });
});

// agent-connectors.test.ts
test('applySpawnRoute takes an un-walled redecided pick, else walks as shipped', () => {
  // route.candidates = [provider-a, provider-b, provider-c], wall on provider-a, onWall fallthrough
  // redecided { provider: 'provider-c' } → spec.provider 'provider-c', spec.routeIndex 2
  // redecided { provider: 'provider-a' } (walled) → spec.provider 'provider-b' (shipped walk)
});
test('with no redecided pick, park and fallthrough are byte-identical to the shipped walk', () => {
  // park: wall on the head → assert.throws(..., { message }) where `message` is the literal the
  //   existing park test in this file already pins for the same fixture
  // fallthrough: wall on the head → assert.deepEqual of spec.{provider, model, routeIndex} to the
  //   values the existing fallthrough test pins
});
```

(`seedRegistry` writes one entry through the file's registry helper; reuse whatever the existing spawn tests use. The two `agent-connectors.test.ts` cases extend the file's existing `applySpawnRoute` fixtures — copy their route/wall setup; the second case's expected message is the literal the existing park test already pins, which proves the decider-off path is byte-identical.)

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/cli && npx tsx --test src/commands/spawn-redecide.test.ts src/commands/spawn-site.test.ts src/agent-connectors.test.ts)`
Expected: FAIL — module not found; `redecided` ignored by `applySpawnRoute`.

- [ ] **Step 3: Implement `spawn-redecide.ts`, the re-decide branch in `siteSpawnVerdict`, `redecided` plumbing (`delegate`/`convoy`/`agents` pass `pick.redecided` into `StepSpawnRequest`), and the `applySpawnRoute` index pick**

- [ ] **Step 4: Run to verify pass**

Run: `npx nx run cli:test && npx nx run core:test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src packages/core/src/agents.ts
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
  - Server impl: `core.exec(['router', 'spawn-decide', '--task', task, ...(needs?.length ? ['--needs', needs.join(',')] : []), '--json'])`; non-zero exit or unparseable JSON → the declared `unavailable` error with the stderr/parse reason.
  - Skill text (UX, not the gate): before each herdr spawn, run `bro router spawn-decide --task "<digest>" --json`, append its `line` to your visible output, and pass `--spawn-decision <decisionId>` to the `bro agents run` spawn; a `voided`/`current` verdict means do it yourself, no spawn.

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
  assert.deepEqual(execArgs, ['router', 'spawn-decide', '--task', 'do the thing', '--needs', 'net', '--json']);
  assert.deepEqual(out, { mode: 'shadow', status: 'decided', decisionId: 'd-1', line: 'L', card: 'C' });
});
```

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
- Produces: the shipped formula declares `filters: { budget: true, capability: true, walls: true }`; its lanes list this repository's own configured spawnable (`cli`/`acp`) entries with cost weights (names taken from the repo's `bro.config.json`, never an `api` entry); the frontmatter comments describe stacked periods and the `alias` form; the prose keeps its three rules and gains one paragraph: a walled respawn is re-decided once with the failure in view, inside the operator's chain. `docs/brouter-spawn-router.md` gains a "Fleet decision plane" section: sites and `brouter.spawn.sites`, the stacked budget (`budget.periods`, `providers.<name>.spend`), walls as facts, chains as precedence, the pinned id (`--spawn-decision`), `--journal`, the re-decide cap, and a config example using only placeholders:

```jsonc
{
  "providers": {
    "decider-a": { "type": "api", "baseUrl": "https://decider.example.invalid",
                   "models": { "decider-model": null }, "apiKeyCommand": "secret-tool lookup service decider-a" },
    "provider-a": { "type": "cli", "command": "provider-a run {model}", "model": "model-1",
                    "spend": { "source": "ledger", "path": "~/.local/state/bro/spend.jsonl", "caps": { "daily": 5, "weekly": 25 } } },
    "provider-b": { "type": "acp", "command": "provider-b --acp",
                    "spend": { "source": "gateway", "env": "PROVIDER_B_SPEND_JSON" } }
  },
  "brouter": { "spawn": { "mode": "shadow", "provider": "decider-a",
    "sites": { "herdr": "enforce" }, "redecide": { "max": 1 },
    "budget": { "source": "ledger", "path": "~/.local/state/bro/spend.jsonl", "periods": { "weekly": 60, "monthly": 200 } } } }
}
```

- [ ] **Step 1: Write the failing test**

```ts
test('the shipped formula declares the walls filter explicitly', () => {
  // `shipped` is the docs path this file already builds (~line 181)
  assert.match(readFileSync(shipped, 'utf8'), /^\s+walls: true$/m);
  assert.equal(readSpawnFormula(shipped).filters.walls, true);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts)`
Expected: FAIL — the regex finds no `walls: true` line (the default is on, so only the raw-text assertion proves the doc declares it).

- [ ] **Step 3: Edit both docs**

- [ ] **Step 4: Run to verify pass and the embed/doc gates**

Run: `(cd packages/brouter && npx tsx --test src/spawn-formula.test.ts) && npm run build && npm run check:embedded && npm run check:docs && npm run check:provider-neutral`
Expected: all exit 0.

- [ ] **Step 5: Commit**

```bash
git add docs/brouter-spawn.formula.md docs/brouter-spawn-router.md
git commit -m "docs: fleet spawn formula and decision-plane operator guide"
```

---

### Task 15: Verify — scripted replay, fail-open edges, operator config smoke

**Files:**
- Test: `packages/cli/src/commands/router-spawn.test.ts`

**Interfaces:**
- Consumes: `runSpawnDecision`, `siteSpawnVerdict`, `listSpawnRows`, `card`, `spawnDecider`, `API_WIRES`.
- Produces: no new code — tests only.

- [ ] **Step 1: Write the tests**

```ts
test('replay: five shadow asks journal five self-describing rows, each renders a shadow card', async () => {
  for (const task of ['t1', 't2', 't3', 't4', 't5'])
    await runSpawnDecision({ dir, site: 'delegate', taskDigest: task, config: SHADOW, providers: PROVIDERS, decider: scripted });
  const rows = await listSpawnRows({ dir, last: 5 });
  assert.equal(rows.length, 5);
  for (const r of rows) {
    assert.equal(r.payload.kind, 'spawn');
    assert.equal(r.payload.mode, 'shadow');
    assert.equal(r.payload.site, 'delegate');
    assert.match(card(decisionFromPayload(r.payload), r.decisionId, { shadow: true }), /shadow/);
  }
});
for (const [name, input] of [
  ['no decider', { decider: undefined }],
  ['timeout', { decider: never }],
  ['emptied lanes', { walls: ALL_WALLED }],
] as const) {
  test(`fail-open: ${name} falls back and never refuses`, async () => {
    const p = await siteSpawnVerdict({ dir, site: 'delegate', taskDigest: 't', config: ENFORCE, providers: PROVIDERS, ...input });
    assert.equal(p.run?.decision.status, 'fallback');
    assert.equal(p.binding.spawn, true);
  });
}
test('operator smoke: a pure-config api decider entry resolves with no network', () => {
  const providers = { 'decider-a': { type: 'api', baseUrl: 'https://decider.example.invalid',
    models: { 'decider-model': API_WIRES[0] }, model: 'decider-model', apiKeyCommand: 'printf test-key' } } as Record<string, ProviderEntry>;
  const d = spawnDecider(dir, { mode: 'shadow', provider: 'decider-a' }, providers, { fetch: refuseFetch });
  assert.ok(d.judge !== undefined, d.unavailable);
});
```

(`never` is a judge whose `decide` returns a promise that never settles; the timeout case needs a short deadline, so this task adds `timeoutMs?: number` to `SpawnAskInput` and `SiteSpawnInput`, forwarded to `decideSpawn`'s existing `timeoutMs` seam, and the case passes `timeoutMs: 20`. `refuseFetch` throws if called. `ALL_WALLED` walls every provider in `PROVIDERS`.)

- [ ] **Step 2: Run them**

Run: `(cd packages/cli && npx tsx --test src/commands/router-spawn.test.ts)`
Expected: PASS. A failure here is a defect in the owning task — fix it there, not in this test.

- [ ] **Step 3: Run the full gate**

Run: `npm test && npm run check:provider-neutral && npm run check:plugins && npm run check:config-schema && npm run check:embedded && npm run check:sast`
Expected: all exit 0.

- [ ] **Step 4: Commit**

```bash
git add packages/cli/src/commands/router-spawn.test.ts packages/cli/src/commands/spawn-decide-cmd.ts packages/cli/src/commands/spawn-site.ts
git commit -m "test(cli): decision-plane replay, fail-open edges and config smoke"
```

## Completion gate

- Every task's tests pass; `npm test` green; the generator checks (`check:plugins`, `check:config-schema`, `check:embedded`, `check:command-docs`) clean.
- `npm run check:provider-neutral` green — no vendor name in `packages/core`.
- Before any push (not part of this plan): `npm run check:sast`, then `npm run check:codescene` over the commit range, per `AGENTS.md`.
- Promotion of any site from shadow to enforce happens only after a `bro router spawn-decide --journal` review of its rows — an operator step, not code.
