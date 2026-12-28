# bro askers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ask-able advisor services become config-registered "askers" with roles; `bro ask` fans one prompt out in parallel and merges one attributed JSON answer, recorded as events.

**Architecture:** New `@broject/ask` package (plan parser + transport dispatch + merge runner + minimal MCP client) mirroring `@broject/query`'s shape; one new plugin (`ask`, plan kind `ask`) in `packages/cli/src/plugins.ts`; one new plane (`askers`) whose descriptor auto-generates the MCP tools `bro_askers_ask`/`bro_askers_list`; events ride `facade('events')`.

**Tech Stack:** TypeScript (ESM, `.ts` source), node:test via `tsx --test`, JSON-RPC over stdio/HTTP (hand-rolled, SDK-free — the repo's MCP SDK use is server-side only).

**Spec:** `docs/superpowers/specs/2026-12-28-askers-design.md` (approved 2026-12-28; config example re-nested to `ask.askers.*` — one section per plugin).

## Global Constraints

- Source is `.ts`, ESM, `node:` imports; tests run with `tsx --test "src/**/*.test.ts"` per package (see `packages/query/package.json`).
- New package name `@broject/ask`; plan kind `ask` (`PLAN_VERSION = 1`); plugin name `ask`; plane name `askers`; config section `ask`.
- `cli` transport spawns an **argv array, never a shell string** — no `sh -c`, no string concatenation of the prompt; secrets never in argv.
- Transport dispatch follows the providers binding discipline: an unknown transport throws **naming asker + transport**, never silently falls through.
- Merge: null-proto maps (a step id `__proto__` stays an ordinary key), declaration-order output, per-step error attribution, `ok: false` on any step failure with partial results still printed.
- Answers are capped at `maxAnswerChars` (default 65536) with a `…[truncated N chars]` marker — truncation is never an attributed error.
- Event payloads carry an answer **digest** (length, sha256, first 256 chars) unless `ask.events.fullAnswers` is true.
- Functions stay simple (cognitive complexity ≤15); transport adapters are data-driven dispatch (a registry map), not if/else chains.
- Track the work in beads: first step of Task 1 creates + claims the bead; close it when the last task's gate passes.
- OSS-clean commits: conventional messages (`feat:`, `test:`), no internal URLs/Jira keys.

## Review Focus

Failure modes the spec implies but a happy path never exercises:

1. **Prompt reaching a shell** — a prompt containing `; rm -rf /` must arrive verbatim as stdin bytes or one argv element. Pinned by `transports.test.ts` in Task 3.
2. **Unbounded answer blowing context** — a 200 000-char stdout must come back capped at `maxAnswerChars` with a truncation marker. Pinned by `transports.test.ts` in Task 3.
3. **Silent asker skip** — a failing asker must still occupy its key with `{ asker, error }` naming it and force `ok: false`. Pinned by `run.test.ts` in Task 3.
4. **Event sink leak** — with `fullAnswers` false, an `ask.step` payload must carry the digest, not the full answer. Pinned by `ask-events.test.ts` in Task 6.
5. **`__proto__` step id** — the merged result must keep it an ordinary key. Pinned by `run.test.ts` in Task 3.

---

### Task 1: `ask` config section (core)

**Files:**

- Modify: `packages/core/src/config.ts` (add `askSection` after `querySection` at ~1857–1884; `DEFAULT_CONFIG` entry at ~2468 next to `query: { concurrency: 4, env: {} }`; sections map entry at ~2175 next to `query: querySection as ConfigSection<unknown>`)
- Modify: `packages/core/src/index.ts` (export `askSection` next to `querySection` at ~108)
- Modify: `packages/core/src/config.test.ts`
- Test: `packages/core/src/config.test.ts` (new describe block)

**Interfaces:**

- Consumes: `ConfigSection<T>` pattern from `querySection` (raw → typed with defaults + `.jsonSchema` via `js.*` helpers).
- Produces: `askSection: ConfigSection<AskSection>` where `AskSection = { concurrency: number; events: { fullAnswers: boolean }; askers: Record<string, AskerEntry> }` and `AskerEntry = { role: string; transport: string; command?: string[]; promptIn?: 'argv' | 'stdin'; url?: string; tool?: string; timeoutSec: number; maxAnswerChars: number }`. Later tasks read `cfg.ask.*`.

- [ ] **Step 0: Create + claim the bead**

Run: `bd create "askers: fleet advisors with roles (plan kind ask, askers plane, bro ask)" -t feature -p 2 && bd ready` — claim the new id with `bd update <id> --claim`.

- [ ] **Step 1: Write the failing tests** in `packages/core/src/config.test.ts`

```ts
describe('ask section', () => {
  test('defaults apply when the section is absent', () => {
    const cfg = askSection(undefined);
    assert.deepEqual(cfg, { concurrency: 4, events: { fullAnswers: false }, askers: {} });
  });
  test('asker entry parses with defaults; unknown keys dropped', () => {
    const cfg = askSection({
      askers: { g: { role: 'search', transport: 'cli', command: ['glean'], junk: 1 } },
    });
    assert.deepEqual(cfg.askers.g, {
      role: 'search',
      transport: 'cli',
      command: ['glean'],
      promptIn: 'stdin',
      timeoutSec: 60,
      maxAnswerChars: 65536,
    });
  });
  test('role must be a non-empty token; transport survives verbatim', () => {
    assert.throws(() => askSection({ askers: { g: { role: '', transport: 'cli' } } }), /role/);
    assert.equal(
      askSection({ askers: { g: { role: 'r', transport: 'carrier-pigeon' } } }).askers.g.transport,
      'carrier-pigeon'
    );
  });
  test('timeoutSec and maxAnswerChars must be positive integers when present', () => {
    assert.throws(
      () => askSection({ askers: { g: { role: 'r', transport: 'cli', timeoutSec: 0 } } }),
      /timeoutSec/
    );
    assert.throws(
      () => askSection({ askers: { g: { role: 'r', transport: 'cli', maxAnswerChars: -1 } } }),
      /maxAnswerChars/
    );
  });
  test('events.fullAnswers coerces to boolean default false', () => {
    assert.equal(askSection({ events: { fullAnswers: true } }).events.fullAnswers, true);
    assert.equal(askSection({ events: {} }).events.fullAnswers, false);
  });
});
```

- [ ] **Step 2: Run to verify failure** — `npx nx run core:test` (or `cd packages/core && npx tsx --test src/config.test.ts`); expected: FAIL, `askSection is not defined`.

- [ ] **Step 3: Implement `askSection`** mirroring `querySection` (config.ts:1857): parse raw → typed, defaults `timeoutSec: 60`, `maxAnswerChars: 65536`, `promptIn: 'stdin'`, `concurrency: 4`; keep `transport` verbatim (the `meshPeerEntry` precedent at config.ts:1889 — dispatch judges it, not the parser); validate role/timeout/maxAnswerChars with the error messages the tests pin. Set `askSection.jsonSchema = js.obj({ concurrency: js.int(1), events: js.obj({ fullAnswers: { type: 'boolean' } }), askers: js.map({ type: 'object' }) })`. Add `DEFAULT_CONFIG.ask` and the sections-map entry.

- [ ] **Step 4: Run to verify pass** — same command; expected: PASS (whole core suite green).

- [ ] **Step 5: Commit** — `git add packages/core/src/config.ts packages/core/src/index.ts packages/core/src/config.test.ts && git commit -m "feat(core): ask config section (askers registry, concurrency, events policy)"`

### Task 2: `ask` plan parser (`@broject/ask`)

**Files:**

- Create: `packages/ask/package.json` (name `@broject/ask`, mirror `packages/query/package.json` including `"test": "tsx --test \"src/**/*.test.ts\""`), `packages/ask/src/index.ts`
- Create: `packages/ask/src/plan.ts`, `packages/ask/src/plan.test.ts`

**Interfaces:**

- Consumes: `checkPlanVersion`, `PLAN_ENVELOPE_KEYS` from `@broject/core` (as `query/plan.ts:8–9` does).
- Produces: `PLAN_KIND = 'ask'`, `PLAN_VERSION = 1`, `interface AskStep { id: string; asker: string; prompt: string }`, `interface AskPlan { concurrency?: number; steps: AskStep[] }`, `parseAskPlan(doc: unknown, source?: string): AskPlan`.

- [ ] **Step 1: Write the failing tests** in `packages/ask/src/plan.test.ts`

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAskPlan } from './plan.ts';

test('accepts a valid plan', () => {
  const plan = parseAskPlan({
    kind: 'ask',
    version: 1,
    steps: [{ id: 'a', asker: 'glean', prompt: 'q?' }],
  });
  assert.equal(plan.steps[0]!.asker, 'glean');
});
test('unknown top-level key rejected; unknown step key rejected', () => {
  assert.throws(() => parseAskPlan({ kind: 'ask', version: 1, nope: 1, steps: [] }), /nope/);
  assert.throws(
    () =>
      parseAskPlan({
        kind: 'ask',
        version: 1,
        steps: [{ id: 'a', asker: 'g', prompt: 'p', env: {} }],
      }),
    /env/
  );
});
test('prompt required non-empty; asker required; ids are unique output keys', () => {
  assert.throws(
    () => parseAskPlan({ kind: 'ask', version: 1, steps: [{ id: 'a', asker: 'g', prompt: '' }] }),
    /prompt/
  );
  assert.throws(
    () =>
      parseAskPlan({
        kind: 'ask',
        version: 1,
        steps: [
          { id: 'a', asker: 'g', prompt: 'p' },
          { id: 'a', asker: 'g', prompt: 'q' },
        ],
      }),
    /duplicate/
  );
});
test('wrong kind / bad version rejected with the kind named', () => {
  assert.throws(() => parseAskPlan({ kind: 'query', version: 1, steps: [] }), /kind/);
  assert.throws(() => parseAskPlan({ kind: 'ask', version: 9, steps: [] }), /version/);
});
```

- [ ] **Step 2: Run to verify failure** — `cd packages/ask && npx tsx --test src/plan.test.ts`; expected: FAIL (module not found).

- [ ] **Step 3: Implement `parseAskPlan`** — copy the shape of `packages/query/src/plan.ts` minus GraphQL: TOP_KEYS = envelope keys + `concurrency` + `steps`; STEP_KEYS = `id, asker, prompt`; no env on steps, no read-only gate (a prompt is data). Validate like `parseQueryPlan` (one error listing every problem).

- [ ] **Step 4: Run to verify pass** — expected: PASS.

- [ ] **Step 5: Commit** — `git add packages/ask && git commit -m "feat(ask): ask plan parser (kind ask v1)"`

### Task 3: transport dispatch + merge runner + cli transport

**Files:**

- Create: `packages/ask/src/transports.ts` (registry + dispatch), `packages/ask/src/transports/cli.ts`
- Create: `packages/ask/src/run.ts`
- Test: `packages/ask/src/run.test.ts`, `packages/ask/src/transports.test.ts`

**Interfaces:**

- Consumes: `AskPlan`/`AskStep` (Task 2), `loadConfig` from `@broject/core` (`cfg.ask` from Task 1).
- Produces: `type AskerTransport = (asker: ResolvedAsker, prompt: string) => Promise<string>`; `ResolvedAsker = { name: string; entry: AskerEntry }`; `dispatchTransport(transport: string, asker: ResolvedAsker, prompt: string): Promise<string>` (throws `UnknownTransportError` naming asker + transport); `selectAskers(cfg: AskSection, sel: { agents?: string[]; role?: string }): ResolvedAsker[]` (intersection; throws `Error` naming configured askers + roles when the result is empty); `applyAskPlan(plan: AskPlan, dir?: string): Promise<number>` (prints merged JSON to stdout, returns exit code).

- [ ] **Step 1: Write the failing runner tests** in `packages/ask/src/run.test.ts`

```ts
test('merge is declaration-ordered, per-step errors attributed, ok=false on any failure', async () => {
  // inject two fake transports via the registry (export a registerTransport for tests)
  const plan = parseAskPlan({
    kind: 'ask',
    version: 1,
    steps: [
      { id: 'slow-ok', asker: 'good', prompt: 'p' },
      { id: 'bad', asker: 'broken', prompt: 'p' },
      { id: '__proto__', asker: 'good', prompt: 'p' },
    ],
  });
  const code = await applyAskPlan(plan, dir, { transports: fakeRegistry });
  assert.equal(code, 1);
  // parse the printed JSON: keys appear in declaration order; asks.bad = { asker: 'broken', error: /named/ }; asks['__proto__'] is an own key with an answer
});
```

- [ ] **Step 2: Write the failing transport tests** in `packages/ask/src/transports.test.ts`

```ts
test('unknown transport throws naming asker and transport', async () => {
  await assert.rejects(
    () => dispatchTransport('carrier-pigeon', asker('g'), 'p'),
    /g.*carrier-pigeon/
  );
});
test('prompt goes to stdin verbatim — shell metachars are data', async () => {
  const out = await dispatchTransport('cli', cliAsker(['cat'], 'stdin'), '; rm -rf / $(x) `y`');
  assert.equal(out, '; rm -rf / $(x) `y`');
});
test('argv substitution is element-level, one argv entry per {prompt}', async () => {
  const out = await dispatchTransport('cli', cliAsker(['echo', '{prompt}'], 'argv'), 'a b');
  assert.equal(out, 'a b');
});
test('oversized answer truncates with a marker, never errors', async () => {
  // command emits 100 chars; maxAnswerChars 10 → answer length ≤ 10 + marker, marker names the truncated count
});
test('selectAskers intersects role and agents; empty selection names the config', () => {
  assert.throws(
    () => selectAskers(cfgWithAskers, { role: 'ask' }),
    /no askers.*role "ask".*configured/i
  );
});
```

- [ ] **Step 3: Run to verify failure** — expected: FAIL (modules not found).

- [ ] **Step 4: Implement** — `transports.ts`: `const registry = new Map<string, AskerTransport>()` + `registerTransport(name, fn)` (test seam); `cli.ts` adapter: `spawn(command[0], argv, { shell: false, stdio })` — `promptIn: 'argv'` maps each argv element, replacing `=== '{prompt}'` with the prompt (element-level only, never joined into a string); `promptIn: 'stdin'` writes the prompt to stdin; kill on timeout (`timeoutSec`, error names the asker); truncate at `maxAnswerChars` with `…[truncated N chars]`. `run.ts`: mirror `packages/query/src/run.ts` exactly (shared iterator over `plan.steps.values()`, `Promise.all` over `min(cap, steps.length)` workers, null-proto result maps, declaration-order echo, per-step `{ asker, answer? , error? }`, exit 1 on any failure) — cap = `plan.concurrency ?? cfg.ask.concurrency`; injectable transport registry parameter for tests.

- [ ] **Step 5: Run to verify pass** — `cd packages/ask && npx tsx --test "src/**/*.test.ts"`; expected: PASS.

- [ ] **Step 6: Commit** — `git add packages/ask && git commit -m "feat(ask): transport dispatch, cli transport, merged fan-out runner"`

### Task 4: MCP client transport (stdio + HTTP)

**Files:**

- Create: `packages/ask/src/mcp-client.ts`, `packages/ask/src/transports/mcp.ts`
- Create: `packages/ask/src/fixtures/echo-mcp-server.mjs` (test-only minimal JSON-RPC-over-stdio server)
- Test: `packages/ask/src/mcp-client.test.ts`

**Interfaces:**

- Consumes: `ResolvedAsker` (Task 3; uses `entry.command`/`entry.url`, `entry.tool`).
- Produces: `callMcpTool(binding: { kind: 'stdio'; command: string[] } | { kind: 'http'; url: string }, tool: string, args: Record<string, unknown>, timeoutSec: number): Promise<string>` — text content blocks joined with `'\n'`; throws naming server + tool when the response has no text content. The `mcp` transport adapter wires `entry` → binding and passes `{ prompt }` as tool args.

- [ ] **Step 1: Write the failing tests** in `packages/ask/src/mcp-client.test.ts` — stdio: spawn the fixture server, `initialize` handshake, `tools/call echo` returns its args text; http: `node:http` server created in the test that answers JSON-RPC; both assert the joined-text contract and the no-text error (`/no text content.*echo/`).

- [ ] **Step 2: Run to verify failure** — expected: FAIL.

- [ ] **Step 3: Implement** — hand-rolled JSON-RPC 2.0: stdio binding = newline-delimited JSON over the spawned process's stdio with an id-counter and one pending-request map; http binding = POST per request, `initialize` then `tools/call`. Extract text via `result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')`. Apply the Task 3 truncation cap in the adapter.

- [ ] **Step 4: Run to verify pass** — expected: PASS.

- [ ] **Step 5: Commit** — `git add packages/ask && git commit -m "feat(ask): minimal MCP client transport (stdio + http bindings)"`

### Task 5: `bro ask` command + `askers` plane + plugin wiring

**Files:**

- Create: `packages/cli/src/commands/ask.ts` (`runAskCommand`, `askFanout`), `packages/cli/src/planes/askers.ts`
- Modify: `packages/cli/src/planes/index.ts` (add `registerPlane('askers', askersPlane)` next to line 16)
- Modify: `packages/cli/src/plugins.ts` (imports at ~54 + `definePlugin` mirroring the `query` plugin at 1284–1300: `name: 'ask'`, `group: 'plan'`, `configKey: 'ask'`, `configSchema: askSection`, `planSchema: (doc, source) => parseAskPlan(doc, source)`, `planVersion: ASK_PLAN_VERSION`, `runPlan` → `applyAskPlan` with the same `CommandError`/`passthroughExitCode` shape)
- Modify: `packages/cli/package.json` (dependency `@broject/ask`, mirroring how `@broject/query` is declared)
- Test: `packages/cli/src/commands/ask.test.ts`, `packages/cli/src/planes/askers.test.ts`

**Interfaces:**

- Consumes: `applyAskPlan`-grade fan-out (Task 3), `askSection` (Task 1), `facade`/`loadConfig` from `@broject/core`, `PlaneDescriptor` contract (`packages/cli/src/planes/agents.ts` is the model).
- Produces: `askFanout(dir: string, opts: { prompt: string; agents?: string[]; role?: string }): Promise<{ ok: boolean; asks: Record<string, { asker: string; answer?: string; error?: string }> }>` — the single core both the CLI command and the plane verb call. Plane descriptor: `name: 'askers'`, `reads: ['registry']` (askers + roles), `verbs: ['ask']`, `mcpVerbs: ['ask']`, `restVerbs: ['ask']`, `verbArgs.ask` = `{ prompt: string, agents?: string[], role?: string, timeoutSec?: number }` with `anyOf: [{ required: ['prompt'] }]`, `cli: { ask: 'ask' }`.

- [ ] **Step 1: Write the failing command tests** in `packages/cli/src/commands/ask.test.ts` — temp dir with a `bro.config.json` carrying two `ask` askers (cli transports over `['echo', '{prompt}']` and `['cat']`): role selection returns both keys; `--agents g1 --role g2-role` intersection returns one; no selector → throws naming both askers and their roles (Review Focus of the spec); `--plan file` mode parses via `parseAskPlan` and merges.

- [ ] **Step 2: Write the failing plane tests** in `packages/cli/src/planes/askers.test.ts` — descriptor shape (`name === 'askers'`, `mcpVerbs` contains `'ask'`, verb args schema requires prompt); `exec('ask', { prompt })` fans out via `askFanout`; `exec('bogus', ...)` → `verbsNotWired` behavior; `list` returns rows `{ id: askerName, role, transport }`.

- [ ] **Step 3: Run to verify failure** — `cd packages/cli && npx tsx --test src/commands/ask.test.ts src/planes/askers.test.ts`; expected: FAIL.

- [ ] **Step 4: Implement** — `commands/ask.ts`: argv parse (mirror `cli-args.ts` conventions), selection via `selectAskers`, fan-out via Task 3's runner (shared `askFanout`), print merged JSON; `planes/askers.ts`: descriptor calling `askFanout` inside `exec`, `PlaneVerbError` on bad args, `execOrPlaneError` mapping identical to `agents.ts:140–155`; wire plugin + plane registration + package.json dep.

- [ ] **Step 5: Run to verify pass** — expected: PASS, including `npx tsx --test src/commands/plan-schema.test.ts` (known kinds list grows: `assert.deepEqual(kinds, ['act', 'ask', 'convoy', ...])` at plan-schema.test.ts:309).

- [ ] **Step 6: Commit** — `git add -A packages/cli && git commit -m "feat(cli): bro ask command, askers plane (bro_askers_ask/list), ask plan plugin"`

### Task 6: events recording (digest policy)

**Files:**

- Create: `packages/cli/src/commands/ask-events.ts` (`publishAskEvents`, `answerDigest`)
- Modify: `packages/cli/src/commands/ask.ts` (call `publishAskEvents` after fan-out inside `askFanout`)
- Test: `packages/cli/src/commands/ask-events.test.ts`

**Interfaces:**

- Consumes: `facade('events', { dir })` → `{ publish(e: EventInput) }` (pattern at `packages/cli/src/pipeline-emit.ts:151–165`); `cfg.ask.events.fullAnswers` (Task 1).
- Produces: `publishAskEvents(dir: string, run: { selection: string[]; planSource?: string }, results: Record<string, { asker: string; answer?: string; error?: string }>): Promise<void>`; `answerDigest(answer: string, full: boolean)` → full answer or `{ length, sha256, prefix }` (prefix = first 256 chars).

- [ ] **Step 1: Write the failing tests** — inject a capturing events facade (mirror `pipeline-emit.test.ts:68–70`): one `ask.fanout` event (`kind: 'ask.fanout'`, `key` = run id, `source` = `process.env.BRO_AGENT_ID ?? 'cli'`, payload = selection + plan source) and one `ask.step` per result; **Review Focus pin**: with `fullAnswers` false the `ask.step` payload contains `length/sha256/prefix` and NOT the full answer string; with it true, the full answer appears.

- [ ] **Step 2: Run to verify failure** — expected: FAIL.

- [ ] **Step 3: Implement** — thin publisher; failures to publish never fail the ask (hook-path fail-open, per the events facade contract at `packages/core/src/events.ts:14–19`).

- [ ] **Step 4: Run to verify pass** — full cli suite green.

- [ ] **Step 5: Commit** — `git add packages/cli && git commit -m "feat(cli): record ask fan-out events with digest-by-default payloads"`

### Task 7: gate, scanner, handoff

**Files:** none new — verification only.

- [ ] **Step 1: Full test pass** — `npx nx run-many -t test -p ask core cli` (or the root `npm test` scoped run); expected: green.
- [ ] **Step 2: Local scanner gate** — `npm run check:sast`; fix every finding (structural fix, never a metric game).
- [ ] **Step 3: Commit + codescene gate** — commit any fixes (`git commit -m "fix(ask): scanner findings"`), then `npm run check:codescene` against the commit range; fix every finding.
- [ ] **Step 4: Report for handoff** — changed files, validation output, bead status; propose (do not run without approval) `git push upstream HEAD:refs/heads/work/bro-askers` and the PR. Close the bead with `bd close <id>` only after the user-approved push lands.

---

## Self-Review

- **Spec coverage:** registry (T1), plan kind (T2), cli+mcp transports, dispatch, merge (T3, T4), CLI + plane + MCP verbs (T5), events (T6), read-only/no-act cap = transport set itself (no act adapter exists to call), role routing + loud empty selection (T3/T5 tests), declaration order + null-proto + per-step errors (T3), truncation + digest (T3/T6). PR layer 5 (orchestrator adoption) is explicitly out of scope per spec non-goals.
- **Step scan:** each step names one artifact; no step writes a body the tests don't determine; the runner "mirror query/run.ts" reference replaces a transcript.
- **Type consistency:** `AskerEntry`/`AskSection` (T1) = what T3/T5 consume; `parseAskPlan`/`applyAskPlan` names consistent T2→T5; `askFanout` defined T5, consumed by the T5 plane and T6 publisher.
- **Review Focus:** all five pinned to owning tasks (T3 ×3, T6 ×1, T3 selectAskers + T5 empty-selection text).
- **Proportion:** plan is shorter than the spec plus the machinery it mirrors; bodies only where an algorithm is undetermined (argv substitution, digest shape).
