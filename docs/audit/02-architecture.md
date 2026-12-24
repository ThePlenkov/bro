# 02 — Architecture audit

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4` (`/tmp/bro-audit`).  
Companion inventory: `docs/audit/01-inventory.md` and `docs/audit/01-inventory.json`.

This document is **independent and evidence-first**. Claims are labelled:

- **Verified As-Is** — read directly from source at the audited commit; file and line citations are given.
- **Owner-stated intent** — README/spec/skill/product framing, not proof of runtime behavior.
- **Target proposal** — a direction or architecture ambition, not necessarily implemented.
- **Experimental** — explicitly mode-gated, shadow, matrix, router, mesh, or otherwise non-baseline machinery.

No runtime integration test was executed: the checkout has no `node_modules`. This is a static source audit with selective read-only inspection.

---

## 1. Architecture judgment

### Verified As-Is

1. **Bro is a thin command host over a plugin registry, not a monolithic CLI.** The executable root mounts `PLUGINS` and generated group commands; unknown nouns fall through to document-verb dispatch (`packages/cli/src/index.ts:52-105`). The generic command bootstrap resolves plugins before nested commands, then fallback, then `unknown command` (`packages/command/src/command.ts:331-359`). Every capability is nominally a `BroPlugin` carrying command, skill, config schema, optional plan schema/runner, connectors, docs, contract, and metadata (`packages/core/src/plugin.ts:36-96`).
2. **The strongest enforcement is not the prompt skills; it is a small set of code gates.** Hard mechanisms found in code are: connector `preTool` vetoes (`packages/cli/src/commands/hooks.ts:2939-2967`), armed one-shot stop-gate blocks (`hooks.ts:1355-1435`, `2843-2919`), act merge refusal on a re-evaluated red gate (`packages/cli/src/commands/act-land.ts:299-316`), pipeline fail-closed journal/recheck semantics (`packages/pipeline/src/runner.ts:1376-1461`), and spawn admission refusals (`packages/cli/src/agent-connectors/core.ts:2913-3053`). Skills are documentation and are only cited as reminders once per session (`hooks.ts:2545-2568`).
3. **The stop gate is real but deliberately bounded: “gates, not loops.”** A command observed by post-tool hooks arms aspects in `<git-common>/bro/hooks/<session>.<aspect>` (`hooks.ts:587-620`, `2545-2568`). Stop blocks only armed aspects. The first block writes a per-aspect `stop-gate-block.<aspect>` marker; later blocks demote to hints (`hooks.ts:1355-1435`, `2843-2868`). `stop_hook_active` exits early (`hooks.ts:2773-2779`). Goal evaluation is explicitly context-only and never a block (`packages/cli/src/commands/goal.ts:25-27`, `223-227`).
4. **Worktree isolation is filesystem/process isolation, not state isolation.** `bro work enter` creates sibling linked worktrees `<repo>--<slug>` and relies on git refusing duplicate branch checkout (`packages/cli/src/commands/work.ts:1-29`, `732-795`). Beads, hooks markers, agent registry, pipeline journals, lifecycle events, watches, and ship/pipeline evidence deliberately live under the shared git common dir, so all worktrees share control-plane state (`work.ts:25-29`; `packages/core/src/agents.ts:987-999`; `packages/core/src/lifecycle.ts:99-104`).
5. **Agent delegation is recursive-capable but not recursively bounded by a dedicated depth/cycle guard.** `--detach` is a normal registry spawn and stamps `delegatedBy` from the caller's `BRO_AGENT_ID` (`packages/cli/src/commands/delegate.ts:146-150`, `208-243`, `272-277`). The spawn path enforces fleet/session/provider/budget admissions and derived walls (`agent-connectors/core.ts:2913-3370`), but no explicit delegation depth or ancestor-cycle check was found. That is a control gap, not a feature claim.
6. **The system contains both companion surfaces and supervisory runtimes.** Owner framing says bro is an agent companion. In code there are indeed host hooks, CLI commands, facades, and ACP proxy seams; there are also centralizing supervisors (`bro loop`, convoy runner, daemon/watch/serve, pipeline runner). The existence of those supervisors is verified behavior; whether they violate or merely implement the product frame is owner intent, not something this audit can settle philosophically.
7. **Provider walls are derived state, not independent truth.** Spawn preparation harvests unclassified exit causes before deriving walls from the shared agent registry (`agent-connectors/core.ts:2985-3008`). Rate-limited deaths can carry escalating reset holds computed from registry history (`packages/core/src/agents.ts:908-966`); quota walls hold until operator clearing (`agents.ts:968-985`).
8. **The durable recovery architecture is substantially stronger than ordinary shell scripts.** Pipeline execution is write-ahead journaled; verdict-less spawn-like intents are never blindly re-fired without a recheck hook (`packages/pipeline/src/runner.ts:1376-1395`, `1456-1461`). Spawns roll back reservations, budget charges, claims, and registry rows compare-and-set on prelaunch failure (`agent-connectors/core.ts:3273-3367`, `3463-3525`). Routed outcome reports are intent-before-delivery in `<git-common>/bro/outcomes/outbox.jsonl` (`packages/cli/src/commands/outcome-report.ts:1-20`, `65-69`).
9. **Review debt is a post-merge evidence plane, not the act gate.** Open unresolved threads block an open PR through `evaluateExitGate` (`packages/act/src/exit-gate.ts:82-180`). After merge, unresolved threads are harvested into `.agents/review-debt/` as open `DebtRecord`s; threads already resolved in the host become `kind:'note'` audit rows rather than consumer debt (`packages/debt/src/collect.ts:91-121`). The debt ledger is machine-local and locally excluded from git when inside a worktree (`packages/debt/src/store.ts:28-33`, `45-115`).
10. **Herdr boundary is internally inconsistent.** The herdr plugin manifest says “bro never knows herdr exists” (`plugins/herdr/herdr-plugin.toml:1-7`), but bro ships a first-class herdr `AgentConnector` (`packages/cli/src/agent-connectors/herdr.ts:40-70`, `146-170`) and an env-gated report-back connector (`packages/cli/src/commands/herdr-connector.ts:1-18`, `126-135`). At minimum the “never knows” sentence is stale or over-broad.

---

## 2. Component architecture — Verified As-Is

```mermaid
flowchart LR
  subgraph Host["Host surfaces"]
    CLI["bro CLI<br/>packages/cli/src/index.ts"]
    Hooks["host hooks<br/>hooks.json + hooks/run.sh"]
    ACP["bro acp / acp proxy<br/>commands/acp.ts"]
    Serve["bro serve HTTP<br/>commands/serve.ts"]
    Web["site/<br/>presentation only"]
  end

  subgraph Core["Contracts and dispatch"]
    Cmd["@broject/command<br/>command tree dispatch"]
    Reg["PLUGINS registry<br/>cli/plugins.ts"]
    Plugin["BroPlugin contract<br/>core/plugin.ts"]
    Conn["Connector + facade contracts<br/>core/connectors.ts"]
    TaskStore["TaskStore contract<br/>core/tasks.ts"]
    AgentConn["AgentConnector contract<br/>core/agents.ts"]
  end

  subgraph Control["Bro control planes"]
    Next["next scheduler<br/>commands/next.ts"]
    Work["worktree lifecycle<br/>commands/work.ts"]
    Agents["fleet spawn/admission<br/>agent-connectors/core.ts"]
    Convoy["convoy scheduling<br/>@broject/convoy + rig policy"]
    Loop["loop supervisor<br/>commands/loop.ts"]
    Rig["rigNext verdict engine<br/>@broject/rig/next.ts"]
    Pipe["pipeline runner<br/>@broject/pipeline"]
    Bind["production engine bindings<br/>cli/pipeline-engines.ts"]
    Act["act review gate<br/>@broject/act"]
    Ship["ship proof harness<br/>commands/ship.ts"]
    Debt["review-debt ledger<br/>@broject/debt"]
    Retro["wtf/retro beads<br/>@broject/retro"]
    Mesh["mesh federation<br/>@broject/mesh"]
  end

  subgraph State["Durable/shared state"]
    Beads["bd/Dolt .beads<br/>tasks, claims, formulas, molecules"]
    Git["git worktrees/branches"]
    Common["git-common-dir/bro<br/>hooks, agents, pipeline, events,<br/>watches, outcomes, ship, serve.json"]
    DebtFS[".agents/review-debt<br/>machine-local JSONL"]
    Router["router-store / brouter<br/>routing decisions + outcomes"]
  end

  subgraph External["External systems"]
    GH["review hosts<br/>gh/glab APIs"]
    Providers["agent/model providers<br/>ACP/CLI/API"]
    Herdr["herdr workspaces/panes"]
    MQ["optional merge queue"]
    OTel["OTLP collector"]
    MeshT["NATS/GitHub/Wasteland/local peers"]
  end

  Reg -. supplies plugin list .-> CLI
  CLI --> Cmd
  Cmd --> Plugin
  Plugin --> Conn
  Conn -. facade key tasks .-> TaskStore
  Conn -. agent connector contract .-> AgentConn
  Hooks --> CLI
  ACP --> Conn
  Serve --> Agents
  Serve --> Common
  CLI --> Next
  CLI --> Work
  CLI --> Agents
  CLI --> Convoy
  CLI --> Loop
  CLI --> Pipe
  CLI --> Act
  CLI --> Ship
  CLI --> Debt
  CLI --> Retro
  CLI --> Mesh
  Next --> TaskStore
  TaskStore -. beads backend .-> Beads
  Work --> Git
  Agents --> Common
  Agents --> Providers
  Agents --> Beads
  Convoy --> Beads
  Convoy --> Agents
  Loop --> Next
  Loop --> Work
  Loop --> Agents
  Loop --> Act
  Rig --> Beads
  Rig --> Common
  Pipe --> Common
  Bind -. injects production seams .-> Pipe
  Bind --> Agents
  Bind --> Act
  Act --> GH
  Act --> MQ
  Act --> Beads
  Ship --> Pipe
  Ship --> GH
  Debt --> GH
  Debt --> DebtFS
  Retro --> Beads
  Mesh --> Beads
  Mesh --> MeshT
  CLI -. best-effort spans .-> OTel
  Agents --> Herdr
```

Important boundary: `site/` is a static documentation/catalog frontend. It is presentation, not enforcement. The enforcement and state transitions above are in CLI/core/rig/loop/pipeline/act code.

---

## 3. Durable state ownership — Verified As-Is

| State plane                                                                         | Owner of truth                                                 | Bro writes/reads                                                                            | Durability and trust notes                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.beads` / Dolt database                                                            | **Beads (`bd`)**, behind `TaskStore`                           | Claims, task creation/close, molecule DAG state, provenance, formulas, merge-slot primitive | `bd` is invoked through a timeout-supervised wrapper; PATH lookup is the contract (`packages/core/src/bd.ts:1-19`, `123-169`). Shared across linked worktrees through git common-dir discovery (`commands/work.ts:25-29`). |
| Git branches/worktrees                                                              | **git**                                                        | `bro work enter/leave/prune`, loop worktree lifecycle, stack edges                          | Filesystem isolation per worktree; state planes remain shared. Fresh branches have inherited upstream tracking cleared best-effort (`commands/work.ts:775-795`, `844-882`).                                                |
| `<git-common>/bro/hooks/<session>.*`                                                | **bro hook machinery**                                         | Arming markers, stop-gate one-shot markers, skill hint markers, perf/trace state            | Arming is pure per-aspect file creation to avoid torn JSON (`hooks.ts:587-620`). Marker TTL is seven days (`hooks.ts:596`).                                                                                                |
| `<git-common>/bro/hooks/goal/<session>.json`                                        | **bro goal state**                                             | Session-scoped goal lifecycle and verdict bookkeeping                                       | Goal verdicts are advisory context only (`commands/goal.ts:13-27`, `223-359`).                                                                                                                                             |
| `<git-common>/bro/agents.json` and `<git-common>/bro/agents/`                       | **bro fleet registry**, backend connectors supply observations | Spawn rows, provenance, route/matrix/delegation fields, prompt/log/exit artifacts           | Registry is shared across linked worktrees (`core/agents.ts:987-999`). Entries tolerate connector-private fields (`core/agents.ts:840-906`).                                                                               |
| `<git-common>/bro/pipeline/<run>.journal.jsonl`                                     | **pipeline journal**                                           | Write-ahead intents, verdicts, seeds, formula hash, customer identity, occupancy            | Journal is the resume point; engines own side effects. Verdict-less intents go through recheck where required (`pipeline/src/runner.ts` header and `1376-1461`; `pipeline/src/journal.ts`).                                |
| `<git-common>/bro/events.jsonl`                                                     | **bro lifecycle journal**                                      | Append-only lifecycle transitions: claim, worktree, spawn, exit, gate, merge, close, etc.   | Writers emit after transitions land; append order is sequence; file lock serializes; fail-open and self-capped (`core/src/lifecycle.ts:1-19`, `99-104`, `152-180`).                                                        |
| `<git-common>/bro/act-state/`, `act-checks.jsonl`, `act-resolves.jsonl`, `watches/` | **bro act plane**                                              | PR-state cache, check history, resolve ledger, watch markers                                | Watch markers prove live/detached waiters and feed stop-gate/session-start context (`packages/act/src/pending-watch.ts:1-10`, `90-104`).                                                                                   |
| Task-store `slot('merge')`                                                          | **task backend**, usually bd                                   | Merge critical-section coordination                                                         | Explicitly fail-open; unavailable slot never gates merge (`packages/act/src/merge-slot.ts:1-14`, `80-103`). It is coordination, not security enforcement.                                                                  |
| `<git-common>/bro/outcomes/outbox.jsonl`                                            | **bro outcome reporter**                                       | Router outcome intents and delivered markers                                                | Intent is durable before delivery; deterministic event IDs make retries idempotent (`commands/outcome-report.ts:1-20`, `65-69`, `123-140`).                                                                                |
| `.agents/review-debt/`                                                              | **bro debt ledger**, machine-local                             | Harvest snapshots, ledger overlays, summaries                                               | Machine-local by design; when inside a worktree it is appended to `.git/info/exclude` if not already ignored (`packages/debt/src/store.ts:1-4`, `28-33`, `45-115`).                                                        |
| `<git-common>/bro/ship/<run>/`                                                      | **bro ship/pipeline evidence plane**                           | PR fast-path run records, proof bundles, full pipeline ship status                          | PR fast path writes evidence bundle only after landed-commit proof evaluation (`commands/ship.ts:1-14`, `320-330`).                                                                                                        |
| `<git-common>/bro/serve.json`                                                       | **local serve instance**                                       | Discovery URL, pid, token                                                                   | Token file mode 0600 is the same-UID local auth boundary (`commands/serve.ts:7-24`, `118-122`).                                                                                                                            |
| Router decision store / brouter                                                     | **router-store/brouter experiment**                            | Spawn decisions, model matrix verdicts, outcome reports                                     | Experimental routing/measurement plane. Formulas remain the working baseline; this is not proven control-plane truth.                                                                                                      |

---

## 4. Command and skill invocation path — Verified As-Is

1. `bro` enters `runCommand(cli, process.argv.slice(2), { mounted: true })` (`packages/cli/src/index.ts:108`).
2. Before dispatch, the root command registers sink delivery, opens a `bro.cmd` telemetry span for non-meta commands, and loads external plugins except for hook dispatch (`index.ts:60-103`).
3. The generic resolver checks a plugin of the same name first, then nested group command, then fallback (`packages/command/src/command.ts:244-260`, `331-359`). Group membership is resolved lazily so external plugins can join groups after tree construction (`index.ts:36-49`).
4. A plugin's `argvPrefix` is applied; aliases are therefore ordinary plugins that rewrite into another command, e.g. `wtf` → `retrospect capture` through the contract documented in `BroPlugin.argvPrefix` (`core/src/plugin.ts:41-44`).
5. `bro run <plan.toml>` resolves a TOML plan by `kind`, validates it using the owning plugin's `planSchema`, and executes `runPlan` (`cli/src/plugins.ts:1468-1487`).
6. Skills are **not executable dispatch units**. A plugin may declare `skill`, and generated adapters install skill documentation, but command execution is the plugin `run` function. Post-tool command classification can emit a once-per-session reminder to read the governing skill (`commands/hooks.ts:523-538`, `2545-2568`).

Critical reading: skills shape agent behavior only through prompt/context. They do not enforce inputs, budgets, state transitions, or merges by themselves.

---

## 5. Task initiation path — Verified As-Is

`bro next` is the flat backlog scheduler. The exact ownership split is stated in source: bd owns the queue; bro owns picking, atomic claiming, and work-order emission (`packages/cli/src/commands/next.ts:1-25`).

Flow:

1. Resolve the serving task backend through config; beads is default, github can be pinned (`next.ts:45-50`).
2. Read the ready queue.
3. Scope rows to this checkout's `issue_prefix`; foreign-prefix beads are counted/reported but never claimed (`next.ts:20-24`, `71-96`, `207-229`).
4. Classify rows. Human gates, epics, and molecule steps are not auto-claimed; they surface as gates/skipped state (`next.ts:14-18`, `207-229`).
5. Apply plan filters/order/limit. Default ordering is priority, then dependency leverage, then age (`next.ts:190-205`).
6. Claim candidates through `claimRemote`. A successful claim emits a lifecycle `claim` event after the transition (`next.ts:278-304`).
7. Claim races are distinguished from infrastructure failures. A genuine race advances to the next candidate; a bd outage must surface rather than masquerade as idle (`next.ts:231-276`).
8. `applyNextPlan` prints/returns `task`, `gated`, or `idle` plus gates, epics, molecule-step count, filtered count, and foreign count (`next.ts:517-546`).
9. Bare `bro next` uses `limit:1`, `gates:'forbid'`, `order:'priority'`, and claims unless `--list` (`next.ts:567-600`).

Task initiation therefore does **not** create implementation truth. It publishes a claim and a work order. The implementation lifecycle continues in worktree/spawn/review machinery.

---

## 6. Agent delegation and spawn admission — Verified As-Is

### Delegation modes

`bro fleet delegate` has two distinct modes (`packages/cli/src/commands/delegate.ts:1-13`):

- `--wait` (default): a synchronous short ask — one pooled ACP turn or one chat-completions turn; no registry entry.
- `--detach`: real work through the same registry spawn path as `bro agents run`; returns an `agentId`.

The CLI exposes these semantics verbatim (`commands/delegate-cli.ts:17-32`). `--detach` mints an adhoc step, composes a work prompt, runs optional spawn decisioning, then calls `spawnStepAgent` (`delegate.ts:208-243`). Caller identity is provenance, not a client-controlled field: `delegatedBy` defaults from `BRO_AGENT_ID` and the plane boundary rejects caller-supplied provenance (`delegate.ts:56-59`, `272-277`; `planes/agents.ts` grep evidence).

### Spawn pipeline

`spawnStepAgent` performs input validation, connector/profile resolution, prompt resolution, class routing, matrix decisioning, provider/model precedence, telemetry span creation, and only then invokes `conn.spawn` (`commands/agents.ts:947-1182`). Precedence is explicit flags > profile > matrix pick > class route head > static lane (`agents.ts:1060-1089`).

`prepareSpawn` is the admission/write-boundary core (`agent-connectors/core.ts:2913-3370`):

1. Validate committed mutable config before registry/claim writes (`2979-2983`).
2. Read registry and existing entry; live conflicts and foreign claims fail before capacity checks (`2983-3000`).
3. Harvest unharvested exit causes before deriving walls (`3001-3008`).
4. Refuse batch spawns behind provider walls; interactive lane is not blocked (`2985-2994`, `3035-3049`).
5. Apply external-agent exclusion before fleet admission/reservations (`3050-3053`).
6. Reserve cross-repo work lease, provider/session slots, cross-kind slots, and budget segments.
7. Charge the rate/budget gate **last**, after every admission that can still refuse (`3273-3290`).
8. Enter/prepare the worktree and commit prompt/log/exit artifacts plus registry row (`3292-3312`, `3463-3525`).
9. On prelaunch failure, release session/provider reservations, refund budget/rate charges, release the work lease, and compare-and-set rollback of claim/registry write facts (`3327-3367`).

`commitSpawn` mints/uses per-attempt `runId` artifacts so a respawn never aliases an old wrapper's late exit writes (`agent-connectors/core.ts:3501-3508`).

### Recursive delegation control

Verified: nested delegation is possible because any worker carrying `BRO_AGENT_ID` can invoke `bro fleet delegate --detach`; the resulting registry row carries `delegatedBy`. Constraints are global spawn admission (fleet cap, provider walls/caps, session quotas, lane budgets), not a delegation-specific depth limit or ancestor-cycle check. I found no `maxDelegationDepth`, recursion budget, or chain detector in the delegation/spawn path. Treat recursive containment as **unproven/gap**.

---

## 7. Formula and loop execution — Verified As-Is

There are two different “formula” worlds.

### 7.1 Beads workflow formulas / molecules

Beads formulas are external bd workflow definitions. bd owns formula parsing, pouring, molecule rows, dependencies, and close reasons. Bro's convoy layer reads `bd mol show <id> --json` and derives scheduling state (`packages/convoy/src/molecule.ts:16-25`, `61-96`).

Convoy classification:

- `human` and bd-native `gate` issue types hold the convoy for a human (`molecule.ts:42-56`).
- `blocks` edges control readiness; parent-child edges are structural, not scheduling constraints (`molecule.ts:61-96`).
- Permanently closed dependency loops are detected as stuck (`molecule.ts:98-120`).
- `nextStep` recomputes state from persisted rows only (`molecule.ts:122-141`).
- `bro convoy claim` delegates to the task store's atomic claim (`molecule.ts:167-174`).

`bro convoy run` is sequential by design. It spawns one convoy-runner agent per molecule, polls terminal state, and classifies walls/crashes (`commands/convoy-run.ts:1-24`, `323-399`). Defaults: attempts 4, poll 15s, retry delay 60s (`convoy-run.ts:75-84`). The policy classifies:

- human gate → `gated`, never worked past (`rig/src/policies/convoy.ts:314-323`)
- rate-limited wall with reset → timed wait, no attempt burned (`convoy.ts:166-190`, `529-541`)
- quota/no-reset wall → `parked` (`convoy.ts:325-329`, `529-541`)
- operator stop → `stopped`, never respawned (`convoy.ts:542-544`)
- live worker → `occupied` (`convoy.ts:413-425`)
- crashes → retry until `--attempts`, then `failed` (`convoy.ts:529-556`)
- three consecutive spawn-level infrastructure failures trip a queue circuit breaker and park untouched molecules (`convoy.ts:146-152`, `381-410`, `348-378`).

### 7.2 `@broject/pipeline` stage formulas

Pipeline formulas are data contracts for the bro pipeline runner, not prompt scripts. They declare `kind="pipeline"`, `[limits] in_flight`, stages, engines, `gate_on`, and transitions (`packages/pipeline/src/formula.ts`). The checked-in examples are serial by default (`in_flight=1`).

Runner semantics:

- Write-ahead journal: intent is written before admission/engine side effects; verdict rows complete the same sequence (`pipeline/src/runner.ts:1254-1275`).
- Defaults: `maxAttempts=3`, `maxSteps=32`, `fixRounds=3`, `admitIntents=['spawn']` (`pipeline/src/runner.ts:74-88`).
- `in_flight` bounds admission of not-yet-moving runs; stage `concurrency` bounds occupancy after gate evaluation (`runner.ts:1299-1355`).
- Effective machine concurrency is `min(formula.limits.in_flight, maxInFlight)` when a machine cap exists (`runner.ts` comments/options `310-319`).
- A verdict loop inside one wake is bounded by `maxSteps`; exceeding it parks as cycle exhaustion (`runner.ts:1357-1374`).
- A verdict-less spawn-like intent with no recheck hook is fail-closed and never blind-refired (`runner.ts:1376-1395`).
- A recheck hook can attest side-effect landing; `pending` parks without a new row so the intent remains the resume anchor (`runner.ts:1456-1461`).

The pipeline library is provider-agnostic. Production bindings live in `packages/cli/src/pipeline-engines.ts`, which injects task store, judge, fleet spawn, review host, emit transport, and customer channels (`pipeline-engines.ts:1-23`). Missing production seams are supposed to refuse loudly rather than fake verdicts (`pipeline-engines.ts:15-22`; `ship-engines.ts:1-8`, `61-67`).

### 7.3 `bro loop`

`bro loop` is an autonomous backlog runner, not merely a prompt convention: claim → fresh sibling worktree → spawn configured agent → drive act gate/merge/fix rounds → close → repeat (`commands/loop.ts:1-13`). One incumbent per repo is serialized by `bro/loop.lock`; a second loop stands by rather than running concurrently (`loop.ts:9-13`).

Defaults in `@broject/loop` include `everySec=300`, `stallMin=45`, `crashExitMs=10_000`, `mergeTimeoutMin=45`, `fixRounds=3`, `maxOpen=1`, `maxOpenTotal=10`, `batch=1` (`packages/loop/src/types.ts:111-134`). A worker dying inside `crashExitMs` is treated as environment failure and parked loudly rather than reopened into a respawn burn (`commands/loop.ts:31-43`).

Gate scheduling is deterministic: terminal state first, then thread fixes while rounds remain, BEHIND update, rebase on conflicts while rounds remain, then wait/park depending on pending/deadline (`packages/loop/src/schedule.ts:148-166`).

### 7.4 `rigNext`

`rigNext` is a read-only lifecycle re-entry verdict engine: it never waits and never writes; any signal/timer re-enters the same probe (`packages/rig/src/next.ts:1-5`). It computes focus, agent wait, gate, claim, dependency, and work verdicts from durable state. Separately, the `bro rig` CLI owns checkout freshness/sync surfaces; same command family, different responsibility (`commands/rig.ts`).

---

## 8. Session-stop hooks and goal enforcement — Verified As-Is

### Host event path

`hooks.json` binds host events to `hooks/run.sh` wrappers: `SessionStart`, `PostCompaction`, `UserPromptSubmit`, `PostToolUse` for exec, `Stop`, and `PermissionRequest`. `hooks/run.sh` is fail-open and uses a watchdog; it resolves local built `dist` first, then a `bro` binary on PATH. Contrary to README's older claim, the current script does **not** use an npx/network fallback (`hooks/run.sh:1185-1195`, `1238-1249`).

The shell wrapper exiting 0 does not mean “no enforcement”: enforcement is carried in the hook JSON consumed by the host. But the actual effect of `decision:block` depends on the host honoring that hook contract.

### Arming and stop blocking

- Post-tool classification arms aspects in per-session files. The stated policy is that ambient repo state must not become a session obligation (`commands/hooks.ts:587-594`).
- Mutating commands can also trigger once-per-session skill-governance reminders (`hooks.ts:2545-2568`).
- `GATE_PRIORITY` is `['drill','work','act','task']` (`hooks.ts:2736`).
- Stop contributions are grouped by aspect. Unarmed aspects emit only passive hints; armed aspects with no blockers emit armed/passive hints; first armed blocker wins in priority order (`hooks.ts:2831-2868`).
- The first block spends the aspect's one-shot marker. Later would-be blocks demote to hints (`hooks.ts:1355-1435`, `2862-2866`).
- If any block remains, the hook emits `{decision:'block', reason}` (`hooks.ts:2901-2905`).
- Otherwise hints are emitted only when changed, because any Stop context can wake the host as a new turn (`hooks.ts:2906-2918`).

Concrete connector examples:

- `work`: dirty linked worktree blocks; clean but still inside a linked tree is an armed hint (`commands/work.ts:2688-2731`).
- `act`: red PR gate blocks; green gate without live watcher blocks with instruction to arm detached `bro act wait <pr> --merge --cleanup --detach` (`packages/act/src/connector.ts:230-275`).
- `drill`: open frame blocks when armed and is passive when opened outside this session (`packages/drill/src/connector.ts:87-120`).

### ACP proxy enforcement

The ACP proxy implements the same seam in-process. A turn-end response is held while `stopGate` evaluates. On block it is discarded, exactly one proxy-originated `session/prompt` carries the gate message, and that gate turn answers the original client request. The gate turn is never itself gated — the same “gates, not loops” rule (`packages/providers/src/acp-proxy-types.ts:124-134`; `acp-proxy-runtime.ts:1405-1420`, `1547-1605`). A seam throw is fail-open (`acp-proxy-types.ts:124-130`).

### Advisory versus hard enforcement matrix

| Mechanism                                         | Verdict                   | Exact mechanism                                                                                                  |
| ------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Session-start/post-compaction/prompt-submit lines | Advisory context          | Connector hook lines become context; no decision block.                                                          |
| Skill citation after mutation                     | Advisory                  | `armPostTool` returns text reminder once per session (`hooks.ts:2559-2566`).                                     |
| Goal reminder/judge verdict                       | Advisory                  | Source explicitly says never `decision:block` (`commands/goal.ts:25-27`, `223-227`).                             |
| Stop guards                                       | Advisory                  | Stop guards are additional context only, never decision block (`hooks.ts:2913-2915`).                            |
| Passive gate state                                | Advisory                  | Unarmed aspects produce passive hints (`hooks.ts:2852-2855`).                                                    |
| Armed stop gate                                   | Hard within hook contract | Emits `decision:block`; ACP proxy discards held response and re-prompts once.                                    |
| PreTool connector/deadloop/waste verdict          | Hard within hook contract | First block vetoes the tool call (`hooks.ts:2939-2967`).                                                         |
| Permission policy                                 | Hard within hook contract | Deny blocks; exact bro/bd self-tool commands auto-allow; otherwise ask (`hooks.ts:2352-2402`).                   |
| Act merge                                         | Hard inside bro           | `cmdMerge` re-evaluates uncached and refuses blocked merge before host merge (`act-land.ts:275-287`, `299-316`). |
| Pipeline gates/intents                            | Hard inside runner        | Indeterminate gates park fail-closed; spawn-like unresolved intents never blind-refire.                          |
| Spawn admission                                   | Hard inside bro fleet     | `SpawnError` kinds conflict/cap/input/config/refused/unavailable (`core/agents.ts:793-832`).                     |
| Merge slot                                        | Advisory/coordination     | Explicitly fail-open; unavailable backend never gates merge (`act/src/merge-slot.ts:1-14`).                      |

Security caveat: these are workflow controls inside bro-mediated paths. They are not a sandbox and cannot prevent a user/agent from bypassing bro and invoking `git`, `gh`, or provider CLIs directly.

---

## 9. Review/findings flow — Verified As-Is

1. `bro act status`/wait fetch PR state through the configured `ReviewFacade`. `cmdWait` drains the router outcome outbox best-effort before waiting (`commands/act-wait.ts:73-110`).
2. The wait loop polls until the gate settles green, blocked/actionable, externally settled, or timeout. Green must hold for `act.reviewSettleMinutes` because some AI reviewers post comments without check-run visibility (`act-wait.ts:240-250`).
3. `evaluateExitGate` blocks on unresolved threads, pending/failing CI, missing required checks, pending AI reviewers, SAST findings/unknown annotation state, reopened threads, conflicts/unknown mergeability, BEHIND, draft, CHANGES_REQUESTED, and optionally missing trusted human approval (`packages/act/src/exit-gate.ts:82-180`).
4. A failed AI-reviewer check is classified as infrastructure and does **not** itself block; the reviewer findings arrive as threads, which do block. Pending reviewers still block because they may post findings (`exit-gate.ts:126-130`).
5. `bro act merge` re-evaluates the gate uncached. If not green it refuses; if green it lands through `landPr` (`commands/act-land.ts:275-287`, `299-316`).
6. `landPr` either enqueues to an external merge queue or directly merges through the host facade. Queue `enqueued` defers local cleanup because the external queue owns landing; queue `merged` and direct merge proceed to cleanup/finalize (`act-land.ts:102-154`). Direct merge pins expected head SHA so the merge matches the evaluated head (`act-land.ts:155` and surrounding flow).
7. The merge slot is released before local cleanup/finalize so pure git plumbing does not extend the critical section (`act-land.ts:318-329`).
8. After merge, `bro review debt collect` scans merged PR review threads. `cmdCollect` enforces review auth, parses sources, collects review threads/debt sources, and refreshes the ledger unless dry/list-only (`commands/debt.ts:43-84`).
9. Debt classification skips outdated, comment-less, author-filtered, and config-excluded threads. Host-resolved threads become `kind:'note'` audit rows; unresolved threads become open debt records carrying thread URL, priority, needs, source PR metadata, path/line/author/body/fingerprint/area/harvest provenance (`packages/debt/src/collect.ts:48-121`).
10. Debt `watch` is an infinite loop that catches per-tick failures so network/auth blips do not kill the watcher; startup auth is fail-fast (`commands/debt.ts:92-119`).

This creates a two-plane model:

- **pre-merge act gate** — active remediation/merge control;
- **post-merge debt ledger** — durable evidence/work backlog for unresolved findings.

---

## 10. PR ship flow — Verified As-Is

There are two ship shapes.

### PR fast path

`bro ship <PR>` composes:

1. pinned act-gated `bro merge` cycle;
2. evidence evaluation proving required checks green on the landed commit;
3. proof bundle written to `<git-common>/bro/ship/<run>/evidence.json`.

The source invariant is: unknown is never green; missing checks, unreachable host, or exhausted wait read `unverifiable`. Only `proven` is proof success, but the command also exits 0 for explicit `--dry-run`, which writes nothing (`commands/ship.ts:87-97`, `417-423`, `715-728`). Stage handlers are currently `merge` and `evidence`; a stage throw parks the run record before propagating (`ship.ts:327-364`).

### Intent/full ship pipeline

For free text, bead id, or `KEY-N`, ship enters `formulas/ship.pipeline.toml` stages: interview → spec → incept → triage → develop/fanout → evidence → capture (`commands/ship.ts:71-90`). `runShipIntent` creates or uses an epic item, writes a formula sidecar, records delegation, then calls `runPipeline` with run id, formula hash, customer, seed context, production engines, and `admit: () => true` (`commands/ship-intent.ts:252-286`).

The ship-only engine slots are `interview`, `spec-author`, `incept`, `triage`, and `fanout`; they bind library stages to production seams and use `ShipSeamError` for unavailable production surfaces (`ship-engines.ts:1-8`, `61-77`).

Critical note: `admit: () => true` means ship intentionally authorizes spawn-like pipeline intents at the pipeline seam; the actual spawn still passes fleet admission inside `spawnStepAgent`/`prepareSpawn`. It is not an unrestricted spawn bypass.

---

## 11. Retrospective `wtf` flow — Verified As-Is

`bro retrospect` / `bro wtf` uses beads as memory; no sidecar files (`packages/retro/src/retro.ts:1-8`).

1. `capture` stores the user's complaint verbatim in the bead description, with timestamp/cwd/git snapshot; only the title is normalized (`retro.ts:56-80`). CLI refuses an empty complaint (`commands/retrospect.ts:64-78`).
2. `record` validates a TOML retro plan. `recordRetro` creates a closed retro bead carrying the analysis memo and open prevention beads labelled `prevention` and `sink:<sink>` (`retro.ts:109-164`).
3. Evidence refs are recorded through bd provenance (`retro.ts:165-180`).
4. The retro closes before the triggering wtf. If anything after creation fails, compensation deletes created beads best-effort so a retry cannot duplicate them (`retro.ts:139-197`).
5. `status` exits 1 while any wtf is unanswered (`commands/retrospect.ts:130-148`). This is command-exit enforcement, not a stop-hook hard block by itself.
6. Capture/record publish events through the events facade fire-and-forget; event delivery must never turn persistence into command failure (`retrospect.ts:45-62`).

---

## 12. Cross-cutting controls

### Retry and cycle limits — Verified As-Is

| Surface                  | Limit/recovery                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Stop gate                | One hard block per aspect per session; later demoted to hints. Goal reminders exempt because they are context only. |
| ACP stop gate            | Exactly one gate re-prompt; gate turn is never re-gated.                                                            |
| Pipeline stage attempts  | `maxAttempts` default 3 per stage entry.                                                                            |
| Pipeline wake cycles     | `maxSteps` default 32 stage entries per wake; beyond parks as cycle exhaustion.                                     |
| Pipeline scoped fixes    | `fixRounds` default 3.                                                                                              |
| Convoy molecule attempts | CLI default 4; crashes/refusals burn attempts, wall waits do not.                                                   |
| Convoy status probes     | 10 consecutive status failures classify worker as lost.                                                             |
| Convoy infra spawns      | 3 consecutive spawn-level failures trip queue circuit breaker.                                                      |
| Loop review fixes        | `loop.fixRounds` default 3.                                                                                         |
| Loop fast crash          | death inside `crashExitMs` default 10s parks instead of reopening.                                                  |
| Act green settle         | green must hold `act.reviewSettleMinutes` before merge/settle.                                                      |

### Concurrency — Verified As-Is

- Linked worktrees isolate working files; git prevents duplicate branch checkout.
- One loop supervisor per repo through `bro/loop.lock`.
- Fleet admission counts live registry entries under the registry lock before writes.
- Session/provider slots are reserved before spawn and released/refunded on refusal.
- Merge operations coordinate through task-store `slot('merge')`, but this is fail-open coordination rather than hard enforcement.
- Pipeline `in_flight` and per-stage `concurrency` are computed from journaled occupancy across sibling journals in the pipeline dir (`pipeline/src/runner.ts:1299-1355`).
- Convoy queue is deliberately sequential; it does not fan out molecules (`rig/src/policies/convoy.ts:348-378`).

### Budgets and provider walls — Verified As-Is

- Rate/budget charge happens after all other spawn admissions that can refuse; prelaunch failures refund charges (`agent-connectors/core.ts:3273-3290`, `3335-3349`).
- Provider walls derive from registry exit causes and block batch spawns, while interactive lane remains usable (`agent-connectors/core.ts:2985-2994`).
- Instant rate-limited deaths escalate backoff exponentially up to a cap; slower deaths clear the streak (`core/agents.ts:908-966`).
- Quota walls hold until operator clearing; `bro agents down` clears the wall (`core/agents.ts:968-985`).

### Failure recovery — Verified As-Is

- Hooks are fail-open so missing `bd`, gh, network, probes, or collector failures do not stall sessions. This improves availability but weakens guaranteed enforcement in degraded environments.
- Pipeline uses write-ahead journal + recheck rather than blind retries.
- Spawn uses compare-and-set rollback and per-attempt run artifacts.
- Outcome reporting uses intent-before-delivery outbox with idempotent event IDs.
- `act wait` startup reconciles undelivered outcomes best-effort.
- Ship stage exceptions park the run record before propagating.
- Debt watch catches per-tick collection failures.
- Convoy distinguishes work failure, capacity, operator stop, dependency cycle, and infrastructure outage.

### Observability — Verified As-Is

- Lifecycle transitions append to `<git-common>/bro/events.jsonl` after they land, fail-open and self-capped (`core/lifecycle.ts:1-19`, `152-180`).
- Command dispatch opens a `bro.cmd` OTel span and journals command completion even though many plugins terminate through `process.exit` (`cli/index.ts:65-87`).
- `bro trace export` maps `<git-common>/bro/hooks/trace/*.jsonl` lines into OTLP/HTTP JSON spans. Without endpoint it is off; dead collector can lose spans but never stall a session (`commands/trace.ts:1-10`, `148-174`).
- Hook telemetry facade is synchronous/fail-open and disabled by default (`packages/otel/src/facade.ts:1-10`).
- Pipeline journals are themselves audit state, carrying customer identity, formula hash, seed context, occupancy, attempts, and verdicts.
- `bro serve` exposes read planes for fleet, agents, queue, planes, mailbox, ticks, event streams, and credentialed log/terminal/agent-event access (`commands/serve.ts:26-117`).

---

## 13. Sequence diagrams — Verified As-Is

### 13.1 Claim → worktree → agent → PR → merge

```mermaid
sequenceDiagram
  autonumber
  actor Agent
  participant CLI as bro CLI
  participant Next as commands/next.ts
  participant BD as bd/TaskStore
  participant Work as commands/work.ts
  participant Spawn as fleet spawn admission
  participant Prov as provider/agent backend
  participant Act as act/ReviewFacade
  participant PRHost as PR host/merge queue
  participant HookHost as agent host hook surface
  participant State as git-common bro state

  Agent->>CLI: bro next
  CLI->>Next: dispatch plugin run
  Next->>BD: ready queue + issue_prefix scope
  BD-->>Next: ready rows
  Next->>Next: classify filters/gates/order
  Next->>BD: claimRemote(candidate)
  BD-->>Next: claim accepted or race/error
  Next->>State: emitLifecycle claim (after accepted)
  Next-->>Agent: work order / task state
  Agent->>CLI: bro work enter slug
  CLI->>Work: dispatch
  Work->>Work: create sibling linked worktree
  Work->>BD: claim/associate work item as applicable
  Agent->>CLI: bro agents run / fleet delegate --detach
  CLI->>Spawn: spawnStepAgent
  Spawn->>Spawn: config, conflict, wall, external, fleet/session/provider admission
  Spawn->>State: commit registry + prompt/log/exit artifacts
  Spawn->>Prov: launch worker with prompt/env pins
  Prov-->>Agent: worker runs asynchronously
  Agent->>HookHost: exec git/gh push or bro-mediated PR action
  HookHost->>CLI: hooks/run.sh post-tool
  CLI->>State: arm act aspect marker
  Agent->>CLI: bro act wait --merge or act merge
  CLI->>Act: fetch PR state and evaluateExitGate
  alt gate blocked
    Act-->>Agent: blockers / refused merge
  else gate green
    Act->>PRHost: direct merge or merge-queue enqueue
    PRHost-->>Act: merged/enqueued
    Act->>State: lifecycle merge + outcome/report + cleanup
  end
```

This diagram intentionally does not show bd as enforcing merge readiness: bd owns task/claim/slot primitives; act owns gate evaluation; host owns PR/check/thread facts.

### 13.2 Post-tool arming and stop gate

```mermaid
sequenceDiagram
  autonumber
  participant Host as agent host
  participant Run as hooks/run.sh
  participant Hooks as commands/hooks.ts
  participant Conn as connector stopGate hooks
  participant FS as git-common bro hooks
  participant Goal as commands/goal.ts

  Host->>Run: PostToolUse exec command
  Run->>Hooks: post-tool payload
  Hooks->>Hooks: classifyArmCommands / classifySkillMutation
  Hooks->>FS: create <session>.<aspect> markers
  Hooks-->>Host: advisory skill/world-state lines
  Host->>Run: Stop
  Run->>Hooks: stop payload + session id
  Hooks->>FS: readArmed(session)
  par independent probes
    Hooks->>Conn: collect stopGate contributions
    Conn-->>Hooks: GateContribution rows
    Hooks->>Goal: goalStopLines(trace/context)
    Goal-->>Hooks: advisory goal lines
  end
  Hooks->>Hooks: sort by GATE_PRIORITY and evaluate armed aspects
  alt first armed block and aspect one-shot available
    Hooks->>FS: write stop-gate-block.<aspect>
    Hooks-->>Host: {decision:"block", reason}
  else no armed block or block already spent
    Hooks-->>Host: additionalContext hints only when changed
  end
```

### 13.3 Pipeline write-ahead recovery

```mermaid
sequenceDiagram
  autonumber
  participant Caller as ship/pipeline caller
  participant Runner as @broject/pipeline runner
  participant Journal as pipeline journal
  participant Engine as bound production engine
  participant World as external side effect

  Caller->>Runner: runPipeline(formula,item,opts)
  Runner->>Journal: open/append run journal
  loop stage entries bounded by maxSteps
    Runner->>Runner: admission + gate + occupancy checks
    Runner->>Journal: append INTENT before side effect
    Runner->>Runner: consult admit seam for spawn-like intents
    Runner->>Engine: invoke(call)
    Engine->>World: perform side effect
    Engine-->>Runner: verdict / pending / alert / throw
    alt verdict
      Runner->>Journal: append VERDICT same seq
      Runner->>Runner: apply transition
    else pending
      Runner-->>Caller: park; intent remains resume anchor
    else alert/outage
      Runner->>Journal: park alert where durable
      Runner-->>Caller: parked
    end
  end
  Caller->>Runner: later wake/resume
  Runner->>Journal: inspect verdict-less tail intent
  alt recheck hook exists
    Runner->>Engine: recheck(call)
    Engine-->>Runner: landed verdict / didn't land / pending
  else spawn-like no hook
    Runner-->>Caller: fail closed; never blind re-fire
  end
```

---

## 14. Dependency boundaries

### Beads / Herdr / other systems — Verified As-Is with explicit boundary notes

| Dependency                                 | Ends where                                                                                                                                                                                            | Bro begins                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **bd / Beads**                             | Owns durable task rows, actor identity, claims, formulas, molecule DAG, dependency edges, close reasons, provenance, merge-slot primitive. Bro does not implement Dolt storage or bd claim atomicity. | Bro chooses/schedules (`next`), classifies molecule steps, orchestrates convoy/loop, writes work orders, derives lifecycle verdicts, projects debt/retro/spec records through the task facade.                                        |
| **git**                                    | Owns branches, worktrees, merge mechanics, common-git-dir layout.                                                                                                                                     | Bro creates sibling worktrees, clears dangerous inherited upstream config, uses common dir as shared state anchor, and builds lifecycle/policy around git state.                                                                      |
| **gh/glab/review host**                    | Owns PRs, checks, threads, reviewers, mergeability, approvals, host merge/queue APIs.                                                                                                                 | Bro normalizes through `ReviewFacade`, computes gate blockers, drives fix/defer/merge workflow, harvests merged-PR threads into debt.                                                                                                 |
| **agent providers/ACP/CLI backends**       | Own model execution, provider account/quota/rate behavior, ACP protocol peer behavior, actual worker process/session.                                                                                 | Bro composes prompts, resolves lanes/providers/models, applies admission/walls/budgets, records registry provenance, supervises lifecycle, proxies hook policy for ACP.                                                               |
| **Herdr**                                  | Owns workspaces, panes, agent process startup and socket/control plane.                                                                                                                               | Bro can spawn through a herdr AgentConnector and can report task completion back into panes when env/config gates enable it. The external plugin manifest claims pull-only ignorance, which conflicts with the first-class connector. |
| **External merge queue**                   | Once enqueue succeeds, owns actual landing timing/merge.                                                                                                                                              | Bro evaluates gate, enqueues, records lifecycle, and defers cleanup. It must not treat enqueued as merged.                                                                                                                            |
| **judge/provider routing stack**           | Judge connector/provider answers decisions; router-store/brouter records experiments/outcomes.                                                                                                        | Bro asks deterministic questions at defined seams, journals verdicts, enforces only when mode says enforce. Shadow/matrix routing is experimental.                                                                                    |
| **NATS/GitHub/Wasteland/local transports** | Own message/issue/board transport and remote persistence.                                                                                                                                             | `@broject/mesh` maps beads/envelopes/claims/results onto those transports and wires inter-rig dependencies.                                                                                                                           |
| **OTLP collector**                         | Owns trace ingestion/storage.                                                                                                                                                                         | Bro emits best-effort telemetry; collector absence must not alter control flow.                                                                                                                                                       |

---

## 15. Owner intent versus verified implementation

### Owner-stated intent

- README positions bro as “the brain”/agent sidekick and describes deterministic lifecycle closure `task → agent → PR → gate → debt` with optional progressive orchestration.
- Product frame supplied for this audit: bro is the agent's companion, not a mandatory central intelligence; agents coordinate peers and delegate recursively; inexpensive-model dogfooding and external process-control benefits are hypotheses not yet measured.
- Facades define capability contracts; plugins/connectors provide implementations.
- Formulas are the working baseline; model-driven routing is experiment.

### Verified implementation alignment

- Companion surfaces exist and are substantial: host hooks, ACP proxy seam, CLI skills/context, read-only verdict engines.
- Facade/plugin inversion is real in code: `BroPlugin`, `Connector`, `TaskStore`, `AgentConnector`, `ReviewFacade`, merge queue, judge/events/query/stack/ledger/claims facades.
- Deterministic code gates exist and are not merely prompts.
- Formulas/pipelines are implemented as durable executable data flows.

### Verified tensions / not proven by owner intent

- There _are_ supervisory/control-plane runtimes: loop, convoy, daemon/watch/serve, pipeline. Whether they are “optional companion automation” or de facto central control depends on deployment, not just architecture.
- No measurement in the audited code proves the inexpensive-model reliability/cost hypothesis.
- The recursive delegation story has provenance but lacks a dedicated recursion bound/cycle guard.
- README hook-resolution text claiming an npx fallback is stale relative to `hooks/run.sh`.
- Herdr ownership statements conflict between plugin TOML and bro implementation.

### Epistemic classification of the major machinery

| Category                                    | Machinery                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Source-verified baseline machinery**      | Plugin/CLI dispatch; host hooks; task claiming; sibling worktrees; convoy molecules; loop supervision; act gate/merge; review-debt harvest; retro beads; pipeline formulas and journals; fleet spawn admission. “Source-verified” here means the implementation and tests were read; this audit did not execute an end-to-end runtime workflow. |
| **Experimental / mode-gated**               | Fleet router, matrix, spawn-decider shadow/enforce routing; routed outcome measurements; mesh federation transports; some plane-catalog/serve surfaces. These may affect behavior only when configured/armed; they are not evidence that model-driven routing is the baseline.                                                                  |
| **Target proposal / unmeasured hypothesis** | “External process control improves reliability/cost on inexpensive models”; recursive peer delegation as a safe general coordination pattern; bro remaining purely a companion while operating autonomous loops. The code contains mechanisms relevant to these hypotheses, not measurements proving them.                                      |

---

## 16. Explicit gaps and uncertainties

1. **Recursive delegation containment:** no dedicated depth/cycle guard found. Global spawn caps/walls are indirect controls only.
2. **Runtime behavior not verified:** no dependency install or end-to-end command execution was performed because `node_modules` is absent. Static evidence is strong, but live host-hook behavior depends on the host's hook implementation.
3. **Hook enforcement is host-dependent:** bro emits hook JSON; Claude/Codex/opencode/Devin adapters may interpret/block differently. ACP proxy behavior is directly verified because it is in-repo.
4. **External plugins:** config-loaded external plugins join the same registry, but their trust/supply-chain validation was not deeply audited here.
5. **Mesh/federation:** inventoried and bounded at a high level, but not every transport lifecycle and adversarial case was traced in this section.
6. **Sync/archive/session stores:** inventory-level coverage exists; not all were architecture-traced because they are outside the requested primary lifecycle paths.
7. **Some source comments/spec references may be stale.** Example: `packages/cli/src/commands/mesh.ts:1-7` says request/lifecycle/wait land in later milestones while its own usage text already implements `request`, `claim`, `done`, `accept`, `reject`, and `wait` (`commands/mesh.ts:54-86`). Treat comments as weaker evidence than executable code.
8. **Facade capability coverage is uneven.** Contracts declare capability surfaces; actual production connectors may be absent, degraded, or experimental. Absence must be checked per deployment config, not inferred from the interface.

---

## 17. Concise architectural model

Bro's actual architecture is best described as:

> a plugin/facade-based local control plane for agentic work, anchored in shared git-common-dir state and external bd/task storage, combining advisory context injection with selective hard gates, deterministic lifecycle policies, durable write-ahead recovery, and optional supervisory loops.

It is **not** just a prompt library. It is also **not** a secure sandbox or a fully centralized mandatory supervisor. Its real enforcement exists only where bro mediates the operation or the host honors the hook/ACP contract.
