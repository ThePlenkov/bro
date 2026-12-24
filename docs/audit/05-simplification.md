# 05 — Simplification audit

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`; checkout `/tmp/bro-audit`. This document uses the verified inventory/architecture in `01-inventory.md` and `02-architecture.md`, with source spot-checks cited below.

## Epistemic status

- **Verified As-Is** — source read at the cited file/line.
- **Owner-stated intent** — specs/README/skills, including the CLI grouping spec.
- **Target proposal** — this audit's recommendation; not implemented unless explicitly stated.
- **Experimental** — router/matrix/mesh/model-routing machinery.

No capability should be removed merely to reduce command count. The recommendations below either collapse **duplicate invocation surfaces**, hide implementation details while keeping them dispatchable, or converge internal mechanisms behind the same user-facing capability.

## 1. Judgment

**Verified As-Is:** bro already has the beginning of a sane command architecture. The grouped tree exists in code: ten groups (`review`, `flow`, `fleet`, `work`, `self`, `comms`, `plan`, `mesh`, `spec`, `pipeline`) are declared at `packages/cli/src/plugins.ts:1440-1451`, and group membership is derived from live plugins at `:1453-1466`. Flat spellings still dispatch because root plugins are mounted beside group commands (`packages/cli/src/index.ts:36-58`).

The simplification problem is therefore **not** “there are 74 commands”. Under the owner product frame, bro is the agent's companion rather than a mandatory supervisor; the CLI should expose a small number of dependable companion capabilities and keep experimental/supervisory machinery honestly labelled. It is:

1. some commands expose the wrong abstraction or implementation detail;
2. a few surfaces overlap enough to be confusing;
3. several words collide across layers (`plugin`, `formula`, `rig`, `session`);
4. supervision/liveness machinery has overlapping owner/observer/wake/re-entry verbs;
5. 51 skills make simple CLI mechanics look like 51 separate conceptual domains.

**Owner-stated intent** in the CLI spec is important and should not be overridden casually: grouped spelling is canonical, while flat spellings are compatibility aliases; retirement is per-name through `flatDeprecated`, never bulk (`specs/BRO-4-cli.spec.md:85-111`). The same spec also calls flat spellings “permanent aliases” at `:95-99`, so the safest reading is: teach grouped spelling, do not mass-deprecate flat spelling.

## 2. Highest-confidence redundancies and collisions

### 2.1 Overlapping duplicate affordance: client adapter management exists in both `plugins` and `clients` — Verified As-Is

`bro plugins` currently has two meanings in one implementation: print the BroPlugin registry and materialize client adapter files (`packages/cli/src/commands/plugins.ts:1-20`). Its `list`, `install`, and `uninstall` subcommands call the same adapter rows/mutations (`plugins.ts:1512-1565`).

`bro clients` was explicitly introduced as “the agents that use bro”, moving the client half out of `bro plugins` (`packages/cli/src/commands/clients.ts:1-17`). It implements overlapping list/install/uninstall adapter mutations (`clients.ts:354-424`), while also adding manifest-client read-only rows and refusing mutation for clients that are not adapter-managed (`clients.ts:278-330`). This is a duplicated user affordance, not a byte-for-byte duplicate implementation.

**Target proposal:** make `bro clients` the only canonical client-adapter surface. Keep `bro plugins` for BroPlugin registry/extension inspection. Deprecate `bro plugins list|install|uninstall` with exact advice; do not remove behavior until at least one release cycle.

### 2.2 Broken deprecation target: `daemon up --rig` does not exist — Verified As-Is

`bro fleet rig watch` and `bro fleet rig install` already warn users to use `bro fleet daemon up --rig` (`packages/cli/src/commands/rig.ts:512-514`, `:572-576`). But daemon usage accepts only `up|status|down|run`, `--every`, and `--loop` (`packages/cli/src/commands/daemon.ts:91-99`), and the run path branches only on `--loop` before invoking loop or drive (`daemon.ts:1043-1047`). No `--rig` implementation was found in `daemon.ts` or elsewhere in `packages/cli/src`. Worse, the dispatcher does not reject unknown flags: `runDaemonCommand` only tests `argv.includes('--loop')` and then calls `daemonUp(..., { loop: isLoop })` (`daemon.ts:960-979`), so `up --rig` is on static reading an ignored flag that starts the default drive daemon rather than a rig freshness leg.

This is worse than no deprecation: users are directed to a spelling that does not implement rig freshness and may silently start the wrong daemon.

**Target proposal:** before any further supervision simplification, either implement the daemon rig leg or revert/change the warning to a real supported spelling. The owner spec already marks this migration as unresolved follow-up work (`specs/BRO-17-core.spec.md:41338`, `:41350-41356`), so treat it as unfinished target work, not current architecture.

### 2.3 Supervision overlap is real but already partially converged — Verified As-Is

The implementation now warns on raw `bro drive --every` toward `bro fleet daemon up` (`packages/cli/src/commands/drive.ts:1150-1155`) and raw `bro loop --every` toward `bro fleet daemon up --loop` (`packages/cli/src/commands/loop.ts:1011-1016`). `daemon run` is literally the in-process drive/loop supervisor (`daemon.ts:1043-1047`). The remaining rig pulse stack is parallel machinery and its deprecation currently points at the missing `--rig` flag.

**Target proposal:** finish the existing convergence rather than inventing another one:

- **daemon** owns long-running cadences;
- **pulse** wakes a session;
- **rig next** computes re-entry verdicts;
- **watch**, **act wait**, and dep-plane **wait** are bounded observers;
- **resume/rearm** are executors used by recovery, not independent owners.

This mapping is owner-stated target in `specs/BRO-17-core.spec.md:41328-41345`; drive/loop warnings are verified implementation, rig migration is incomplete.

### 2.4 Implementation details exposed as normal user commands — Verified As-Is

Three visible commands are primarily internal/owner-dogfood mechanics:

- `bro test` is explicitly a scoped dev-side test convenience over this repo's `*.test.ts` inventory, “never a CI gate” (`packages/cli/src/commands/test.ts:1-8`). It is grouped under `flow`, which is misleading.
- `bro stamp` records last-writer attribution for shared mutable outputs such as `dist/`/`node_modules/`; it is advisory build machinery (`packages/cli/src/commands/buildstamp.ts:1-27`).
- `bro watchdog` is not itself the watchdog loop. It prints launch facts for a model-driven read-only operational runbook hard-coded around systemd unit `bro-loop`, `/tmp`, loop/daemon records, and specific PR branch patterns (`packages/cli/src/commands/watchdog.ts:1-27`; `skills/watchdog/SKILL.md`).

**Target proposal:** hide all three from normal help (`hidden: true`) while keeping them dispatchable. Consider moving watchdog into an external/dogfood plugin because it is deployment-specific. Do not delete the capability: automation may already call it.

### 2.5 `telemetry` is really `perf`, and observability vocabulary is fragmented — Verified As-Is

The public `telemetry` command is declared `aliasOf: 'hooks perf'` and invokes `runHooksCommand(['perf', ...argv])` (`packages/cli/src/plugins.ts:1113-1127`). Beside it are `trace` and `otel`, each with related but different responsibilities.

**Target proposal:** introduce `bro fleet perf` as the canonical spelling; keep `telemetry` as an alias. Do not merge `perf`, `trace`, and `otel` blindly: perf is local latency rollup, trace is provenance/export, otel is hook telemetry configuration. A later `bro observe` group may be cleaner, but the immediate win is simply stopping the inaccurate name `telemetry` for a perf report.

### 2.6 `notify` and `msg` overlap in targeted delivery — Verified As-Is

`bro notify --to` already supports addressed peer messages through the events/mailbox facade (`packages/cli/src/commands/notify.ts:1-28`). `bro msg` resolves a session through the ledger and uses host inbox files where possible; otherwise it falls back to the same mailbox vocabulary “exactly like `bro notify --to`” (`packages/cli/src/commands/msg.ts:1-19`).

**Target proposal:** keep both capabilities but draw the boundary:

- `bro comms msg <target>` — canonical targeted session message;
- `bro comms notify` — broadcast or low-level event/mailbox write;
- warn on `notify --to` in favor of `msg` after verifying compatibility in generated clients/skills.

Do not remove `notify`: it is the no-broker/no-config primitive documented in source.

### 2.7 `provider` vs `providers` is a singular/plural trap — Verified As-Is

`provider` is a Claude-facing Messages-API listener/wiring helper (`packages/cli/src/plugins.ts:876-882`); `providers` is the provider registry/catalog command (`plugins.ts:1214-1220`). They are different planes separated only by a terminal `s`.

**Target proposal:** minimum: move `providers` out of the incorrect `self` group into `fleet` or a future model-plane group and rewrite summaries in use-case language. Better target, higher churn: consolidate long-running service surfaces under `bro serve` (`facade`, `provider`, `mcp`, perhaps bus), while preserving old spellings as aliases. Treat that consolidation as a later design because process ownership and discovery semantics differ.

### 2.8 Formula naming collision — Verified As-Is

There are at least three formula families, not the two visible in the checked-in `formulas/` inventory: pipeline TOML (`packages/pipeline/src/formula.ts:1-8`), Beads workflow formulas (`packages/convoy/src/types.ts:1-5`), and router markdown formulas (`packages/router-routes/src/formula.ts:1-24`). This is a naming collision, not merely documentation drift.

**Target proposal:** qualify every occurrence. Do not rename pipeline formulas lightly: they are implemented baseline substrate and the owner-designated working baseline, though this audit did not execute them end-to-end. If any rename happens, the experimental routing formula is the better candidate because it is mode-gated/experimental and has fewer baseline users.

## 3. Overlap triage — what is redundant, what is merely layered

| Overlap/collision                                                         | Verified evidence                                                                                                                                                                                                                                | Audit verdict                                                                                                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro query <plan>` vs `bro run <plan>` vs grouped `bro plan query <plan>` | The query plugin's own summary advertises both `bro query <plan.toml>` and `kind = "query"` via `bro run` (`packages/cli/src/plugins.ts:1302-1319`); `run` is the generic kind dispatcher (`plugins.ts:1393-1398`).                              | Layered invocation, not harmful duplication. Keep `bro plan run` as generic executor and `bro plan query` as domain convenience; flat `bro query` remains compatibility. Do not create more per-kind aliases. |
| `delegate --detach` vs `agents run`                                       | `--detach` is explicitly “the same spawn 'bro agents run' resolves” (`packages/cli/src/commands/delegate.ts:146-150`) and calls `spawnStepAgent` with an adhoc step (`delegate.ts:208-243`).                                                     | Same mechanism, different use case. Keep `delegate --detach` as the agent-to-agent work activation surface; keep `agents run` as operator/backend supervision. Document the boundary rather than merging.     |
| `act merge` vs `merge` vs `ship`                                          | `bro merge` is the idempotent full cycle (`packages/cli/src/commands/merge.ts:1-9`); ship composes that cycle with evidence (`packages/cli/src/commands/ship.ts:1-9`); `act merge` is the primitive in `act-land.ts`.                            | Not redundant. Confusing naming, but capabilities are layered. Keep all three; improve help text instead of collapsing.                                                                                       |
| `convoy run` vs `loop` vs pipeline runner                                 | Convoy schedules bd-owned molecules (`packages/convoy/src/types.ts:1-5`); loop is an autonomous backlog runner (`packages/cli/src/commands/loop.ts:1-13`); pipeline is write-ahead stage-DAG execution (`packages/pipeline/src/formula.ts:1-8`). | Real workflow overlap but distinct state ownership and semantics. Do not remove user-facing engines. Target internal sharing of recovery/admission/policy primitives only after a dedicated design.           |
| top-level `wait` vs `bro mesh wait`                                       | Source deliberately keeps `wait` top-level because grouping it would steal `bro mesh wait` from the mesh host's thread subcommand (`packages/cli/src/plugins.ts:1368-1375`).                                                                     | Clear naming collision. Near term: qualify as **dep-plane wait** vs **mesh-thread wait** everywhere. Target candidate: rename dep-plane command to `depwait` or equivalent, preserving `wait` as alias.       |
| `flow next` vs `fleet rig next`                                           | Owner spec explicitly keeps both: `rig next` is the re-entry verdict and `flow next` remains backlog claiming (`specs/BRO-17-core.spec.md:41336-41337`).                                                                                         | Contextual but confusing. Grouped spelling reduces ambiguity. Do not rename now; if a future breaking rename is accepted, `rig verdict` describes the responsibility better.                                  |
| `fleet` detailed board vs `fleet status` compact board                    | `fleet` reads molecules×steps×agents×worktrees×PRs (`packages/cli/src/commands/fleet.ts:1-23`); `status` reads a compact cross-plane board for thin clients (`packages/cli/src/commands/status.ts:1-18`).                                        | Overlapping data, different consumer/shape. Not a simplification target now. A future read-plane consolidation should be driven by client contracts, not command-count aesthetics.                            |
| `cleanup`, `work prune`, `sweep`                                          | cleanup deletes branches whose PR merged plus temp dirs (`packages/cli/src/commands/cleanup.ts:1-7`); work prune handles git worktree administration; sweep disposes closed bead lifecycle state (`packages/cli/src/commands/sweep.ts:1-15`).    | Different destructive domains. Keep separate; make destructive scope explicit in help.                                                                                                                        |

## 4. Proposed canonical CLI tree — Target proposal

This tree intentionally stays close to the existing group architecture to minimize migration. Flat spellings remain compatibility aliases unless a per-name deprecation decision is made. `test`, `watchdog`, and `stamp` become hidden dev/internal commands rather than canonical user workflow.

```text
bro setup | doctor | check | plugins | clients | router | wait

bro review
  act | merge | debt | watch | drive | react | cleanup

bro flow
  next | loop | convoy | stack

bro pipeline
  <host: run|accept|answer|delegate|wake> | ship

bro work
  <host: enter|leave|list|prune> | drill | queue | goal | sync | sweep | exec

bro fleet
  <host: board/walls/leases/hosts> | status | agents | sessions | claim |
  delegate | mode | daemon | resume | pulse | serve | acp | rig |
  provider | providers | mcp | perf | trace | otel

bro comms
  msg | notify | bus | sinks

bro self
  retrospect | learn | skills | judge | guard | dogfood | benchmark

bro plan
  <host: list|validate|describe> | query | run

bro mesh
  <host: peers|pull|inbox|wait|lifecycle> | request

bro spec
  <host: status|show|list|check|drift|lint|key|new|migrate|tree|init>

hidden/internal, still dispatchable:
  hooks | docs | acp-worker | herdr | contract | test | stamp | watchdog
```

Notes:

- `bro fleet providers` is a proposed group correction from current `bro self providers`; the registry currently puts `providers` in `self` (`packages/cli/src/plugins.ts:1214-1220`) even though it is not self-correction.
- `bro fleet perf` is a proposed rename/alias target for current `bro fleet telemetry`.
- `bro wait` remains top-level for now because grouping it under `mesh` would collide with the mesh host's own thread-wait subcommand; the source says this explicitly (`packages/cli/src/plugins.ts:1368-1375`).
- `bro status` remains a compatibility spelling. Canonical documentation should use `bro fleet status` unless a future spec intentionally promotes the cross-plane board to top level.

## 5. Old-to-new command mapping

Grouped compatibility mapping for current flat spellings. Ellipses mean “same arguments”.

| Current spelling                         | Canonical spelling                          | Notes                                                             |
| ---------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------- |
| `bro act …`                              | `bro review act …`                          | no behavior change                                                |
| `bro merge …`                            | `bro review merge …`                        | full merge cycle; distinct from `review act merge` primitive      |
| `bro debt …`                             | `bro review debt …`                         | no behavior change                                                |
| `bro watch …`                            | `bro review watch …`                        | bounded observer                                                  |
| `bro drive …`                            | `bro review drive …`                        | pass/install policy; cadence belongs to daemon                    |
| `bro react …`                            | `bro review react …`                        | no behavior change                                                |
| `bro cleanup …`                          | `bro review cleanup …`                      | no behavior change                                                |
| `bro next …`                             | `bro flow next …`                           | backlog claim/scheduler                                           |
| `bro loop …`                             | `bro flow loop …`                           | autonomous backlog runner                                         |
| `bro convoy …`                           | `bro flow convoy …`                         | Beads molecule control plane                                      |
| `bro stack …`                            | `bro flow stack …`                          | no behavior change                                                |
| `bro ship …`                             | `bro pipeline ship …`                       | proof composition                                                 |
| `bro pipeline …`                         | `bro pipeline …`                            | group host already canonical                                      |
| `bro work …`                             | `bro work …`                                | group host already canonical                                      |
| `bro drill …`                            | `bro work drill …`                          | no behavior change                                                |
| `bro queue …`                            | `bro work queue …`                          | no behavior change                                                |
| `bro goal …`                             | `bro work goal …`                           | no behavior change                                                |
| `bro sync …`                             | `bro work sync …`                           | artifact/task-store sync                                          |
| `bro sweep …`                            | `bro work sweep …`                          | bead lifecycle disposal                                           |
| `bro exec …`                             | `bro work exec …`                           | command completion reporting                                      |
| `bro fleet …`                            | `bro fleet …`                               | group host already canonical                                      |
| `bro status …`                           | `bro fleet status …`                        | flat remains high-frequency compatibility spelling                |
| `bro agents …`                           | `bro fleet agents …`                        | no behavior change                                                |
| `bro sessions …`                         | `bro fleet sessions …`                      | no behavior change                                                |
| `bro claim …`                            | `bro fleet claim …`                         | no behavior change                                                |
| `bro delegate …`                         | `bro fleet delegate …`                      | no behavior change                                                |
| `bro mode …`                             | `bro fleet mode …`                          | no behavior change                                                |
| `bro daemon …`                           | `bro fleet daemon …`                        | cadence owner                                                     |
| `bro resume …`                           | `bro fleet resume …`                        | recovery runbook                                                  |
| `bro pulse …`                            | `bro fleet pulse …`                         | session wake                                                      |
| `bro serve …`                            | `bro fleet serve …`                         | current canonical grouping; possible future service consolidation |
| `bro acp …`                              | `bro fleet acp …`                           | current canonical grouping                                        |
| `bro rig …`                              | `bro fleet rig …`                           | but fix `--rig` deprecation target first                          |
| `bro provider …`                         | `bro fleet provider …`                      | keep now; rename/consolidate only as later target                 |
| `bro providers …`                        | `bro fleet providers …`                     | proposed group correction from `self`                             |
| `bro mcp …`                              | `bro fleet mcp …`                           | current canonical grouping                                        |
| `bro telemetry …`                        | `bro fleet perf …`                          | proposed rename; `telemetry` stays alias                          |
| `bro trace …`                            | `bro fleet trace …`                         | no behavior change                                                |
| `bro otel …`                             | `bro fleet otel …`                          | no behavior change                                                |
| `bro notify …`                           | `bro comms notify …`                        | broadcast/low-level mailbox write                                 |
| `bro msg …`                              | `bro comms msg …`                           | targeted session message                                          |
| `bro bus …`                              | `bro comms bus …`                           | optional broker surface                                           |
| `bro sinks …`                            | `bro comms sinks …`                         | no behavior change                                                |
| `bro retrospect …`                       | `bro self retrospect …`                     | no behavior change                                                |
| `bro learn …`                            | `bro self learn …`                          | no behavior change                                                |
| `bro skills …`                           | `bro self skills …`                         | no behavior change                                                |
| `bro judge …`                            | `bro self judge …`                          | no behavior change                                                |
| `bro guard …`                            | `bro self guard …`                          | no behavior change                                                |
| `bro dogfood …`                          | `bro self dogfood …`                        | no behavior change                                                |
| `bro benchmark …`                        | `bro self benchmark …`                      | experimental measurement surface                                  |
| `bro query …`                            | `bro plan query …`                          | domain convenience surface                                        |
| `bro run …`                              | `bro plan run …`                            | generic plan executor                                             |
| `bro plan …`                             | `bro plan …`                                | group host already canonical                                      |
| `bro request …`                          | `bro mesh request …`                        | no behavior change                                                |
| `bro mesh …`                             | `bro mesh …`                                | group host already canonical                                      |
| `bro spec …`                             | `bro spec …`                                | group host already canonical                                      |
| `bro wtf …`                              | `bro self retrospect capture …`             | alias already exists; keep as convenience                         |
| `bro unwind …`                           | `bro work drill up …`                       | alias already exists; keep as convenience                         |
| `bro plugins list\|install\|uninstall …` | `bro clients list\|install\|uninstall …`    | duplicate surface deprecation                                     |
| `bro test …`                             | hidden dev command, unchanged spelling      | hide from normal help; no capability removal                      |
| `bro stamp …`                            | hidden internal command, unchanged spelling | hide from normal help; no capability removal                      |
| `bro watchdog …`                         | hidden/dogfood command, unchanged spelling  | hide or externalize; no capability removal                        |

## 6. Deprecation and migration plan — Target proposal

### Phase 0 — correctness first

1. Implement `bro fleet daemon up --rig` / `daemon run --rig` with strict flag validation, or change the existing rig warnings back to truthful advice. Evidence: missing implementation above; the flag is currently ignored.
2. Add regression coverage that every deprecation target is implemented and selects the documented semantic owner — parsing alone is insufficient here because unknown flags are ignored. Machine-readable contracts should catch this class of bug.

### Phase 1 — no behavior removal

1. Mark `test`, `watchdog`, and `stamp` hidden. They remain dispatchable.
2. Update help/examples/skills/site to use grouped spellings. The grouped tree already exists; this is documentation alignment.
3. Add `bro fleet perf` and make `telemetry` an alias. Do not break existing telemetry invocations.

### Phase 2 — duplicate-surface warnings

1. `bro plugins list|install|uninstall` prints a warning toward the exact `bro clients` spelling. Keep executing for at least one release cycle.
2. `bro comms notify --to` warns toward `bro comms msg` only after client compatibility is verified. Broadcast notify remains canonical and unwarned.
3. `bro self providers` remains silently valid if grouped compatibility matters; docs move to `bro fleet providers`.
4. In examples, distinguish **dep-plane wait** (`bro wait external:<rig>:<id>`) from **mesh-thread wait** (`bro mesh wait <thread>`).

### Phase 3 — finish supervision convergence

1. Complete the daemon rig leg or choose the owner spec's alternative (`rig next` verdict) explicitly.
2. Migrate `rig-pulse.*` marker state once; keep a read-only compatibility import for one release.
3. Keep `drive install`/`loop install` as policy aliases only if they arm the same daemon-owned want markers. Do not create a third owner.
4. Document observers vs owners vs wake vs re-entry in CLI help, not just specs.

### Phase 4 — measured flat-spelling retirement, if ever

Do not mass-deprecate flat spellings. The plugin contract explicitly says `flatDeprecated` is a per-name decision, never bulk (`packages/core/src/plugin.ts:82-87`). Use command telemetry to identify low-use flat names and deprecate one at a time. Given the owner spec also calls flat spellings permanent compatibility aliases, removal may never be appropriate for high-use commands.

## 7. Abstraction evaluation

Ratings are qualitative audit judgments from static evidence. “Cost” includes model/token cost, runtime cost, and maintenance/cognitive cost.

| Abstraction                     | Reliability value                                            | Cost                                   | Integration value                                       | Cognitive load       | Audit verdict                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `BroPlugin` registry            | High: one typed registration contract                        | Low runtime, medium implementation     | High: external plugins/config/docs/plans share one seam | Medium               | Keep. Do not conflate with client adapters.                                                                                           |
| Facades/connectors              | High: honest capability absence and vendor isolation         | Low runtime, medium type complexity    | High: GitHub/GitLab/tasks/judge/events share contracts  | Medium               | Keep. This is one of the strongest architecture pieces.                                                                               |
| Skills                          | Low as enforcement; medium as behavioral guidance            | High prompt/token surface at 51 skills | High for host adoption                                  | High                 | Consolidate. Keep policy-heavy workflow skills; generate/reference simple command docs instead of one thin skill per command.         |
| Host hooks                      | High when host honors contract; degraded/fail-open otherwise | Low token cost, bounded runtime        | Very high: companion seam across clients                | Medium               | Keep. Do not pretend hooks are sandbox enforcement.                                                                                   |
| Beads formulas/molecules/convoy | Medium-high: durable bd DAG state, simple scheduler          | Low implementation cost; bd dependency | High for Beads users                                    | High jargon          | Keep. Hide backend jargon in product docs; do not replace bd storage.                                                                 |
| Pipeline formulas/runner        | High: write-ahead journal/recheck/fail-closed recovery       | High implementation complexity         | High for durable workflows                              | High                 | Keep as the strongest internal execution substrate.                                                                                   |
| `bro loop`                      | Medium-high for autonomous backlog closure                   | Potentially high model/provider cost   | High for hands-off work                                 | Medium-high          | Keep, but converge shared supervision/recovery machinery rather than growing bespoke loops.                                           |
| Daemon/pulse/rig re-entry       | Potentially high if converged                                | Medium process-management cost         | High for unattended reliability                         | Currently high       | Finish convergence. Current partial overlap is a simplification liability.                                                            |
| Act gate                        | High deterministic reliability                               | Network/API cost                       | Very high for PR workflow                               | Medium               | Keep. Do not replace with judge.                                                                                                      |
| Judge/decision model            | Unproven reliability benefit; shadow design is safe          | High model cost if used broadly        | Medium-high experimentally                              | High                 | Keep experimental/mode-gated. Formulas/static table remain baseline.                                                                  |
| Router/brouter                  | Unmeasured reliability/cost benefit                          | High implementation + model cost       | Medium experimental                                     | High                 | Do not expand into core onboarding. Measure first.                                                                                    |
| Mesh federation                 | Unproven at this audit depth                                 | High transport/protocol complexity     | Potentially high cross-rig                              | High                 | Keep experimental/advanced; not core companion vocabulary.                                                                            |
| Mailbox (`notify`/`msg`)        | Medium-high, simple local delivery                           | Low                                    | High for peer agents                                    | Medium               | Keep. Clarify targeted vs broadcast boundary.                                                                                         |
| Custom local bus                | Medium                                                       | Medium custom broker maintenance       | Medium because NATS/mailbox already exist               | Medium-high          | Do not remove yet; evaluate whether NATS or mailbox can serve new use cases before expanding it.                                      |
| Session archive/session-store   | High retention value                                         | Medium storage/projection complexity   | Medium-high                                             | Medium               | Keep. Fail-closed prune is appropriate.                                                                                               |
| brose/brotocol spec engine      | Not assessed deeply here                                     | High custom infrastructure             | Medium                                                  | Medium-high internal | Do not expand casually. Consider established template/schema tools only when contracts are stable; no evidence for immediate rewrite. |

## 8. Ranked simplification backlog

Effort/risk/reversibility are implementation judgments, not measurements.

| Rank | Proposal                                                                      | Evidence strength                                                | Benefit                               | Effort     | Risk   | Reversibility | Why                                                                                                                                                                |
| ---: | ----------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------- | ---------- | ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
|    1 | Fix broken `daemon up --rig` deprecation target or revert warning             | Very high — direct source contradiction                          | High correctness/trust                | Medium     | Medium | High          | Users currently receive advice for a flag that is not implemented and can silently start the wrong daemon.                                                         |
|    2 | Make `bro clients` canonical; deprecate `plugins list/install/uninstall`      | Very high — overlapping adapter-management affordances           | High cognitive/API clarity            | Low        | Low    | High          | Duplicate user affordance, already acknowledged in `clients.ts` comments; `clients` also carries manifest rows/policy, so migration must preserve those additions. |
|    3 | Hide `test`, `watchdog`, `stamp` from normal help                             | High — source calls them dev/advisory/operational mechanics      | Medium-high onboarding clarity        | Low        | Low    | High          | Hidden commands remain dispatchable; no capability loss.                                                                                                           |
|    4 | Finish daemon/pulse/rig supervision convergence                               | High — overlap verified, owner spec exists                       | High reliability/cognitive            | High       | Medium | Medium        | Process ownership migration is delicate but already partially implemented.                                                                                         |
|    5 | Add `fleet perf`; alias old `telemetry`                                       | High — registry proves alias to `hooks perf`                     | Medium naming clarity                 | Low-medium | Low    | High          | Small, reversible vocabulary correction.                                                                                                                           |
|    6 | Qualify formula vocabulary everywhere                                         | High — three formula families exist                              | Medium conceptual clarity             | Low        | Low    | High          | Documentation-first, no runtime change.                                                                                                                            |
|    7 | Move `providers` from `self` to `fleet` or model plane                        | Medium-high — group mismatch visible in registry                 | Medium grouping coherence             | Low        | Low    | High          | Registry metadata/docs migration; old spelling can continue.                                                                                                       |
|    8 | Draw `msg` vs `notify --to` boundary                                          | High — source explicitly says fallback is same as notify         | Medium cognitive clarity              | Low-medium | Low    | High          | Warning-only initially.                                                                                                                                            |
|    9 | Qualify/rename dep-plane `wait` versus mesh-thread wait                       | High — source names collision directly                           | Medium conceptual clarity             | Low-medium | Low    | High          | Start with qualified documentation; rename only after usage data.                                                                                                  |
|   10 | Consolidate thin skills / generate simple command references                  | Medium — 51 skills verified; many self-describe as thin wrappers | Medium-high token/cognitive reduction | Medium     | Medium | High          | Needs host-compatibility testing; do not remove policy-heavy skills.                                                                                               |
|   11 | Consolidate service surfaces (`serve`, `provider`, `mcp`, maybe bus)          | Medium — names/registry overlap verified                         | Medium operational clarity            | High       | Medium | Medium        | Process lifecycles/discovery differ; design before migration.                                                                                                      |
|   12 | Use pipeline-style durable recovery ideas inside loop/convoy where applicable | High architectural value, but implementation-specific            | High reliability potential            | Very high  | High   | Low-medium    | Do as internal evolution, not CLI removal. Requires design and tests.                                                                                              |
|   13 | Re-evaluate custom bus against NATS/mailbox before expansion                  | Medium                                                           | Medium maintenance reduction          | High       | Medium | Medium        | Do not remove existing users; compare operationally first.                                                                                                         |

## 9. Reuse external specialized tools rather than rebuilding

**Already good — keep:**

- **Beads/bd** owns task rows, formulas, molecule DAGs, claims, and Dolt replication. Bro should remain a scheduler/control-plane wrapper, not reimplement bd (`packages/convoy/src/types.ts:1-5`; architecture §14).
- **git** owns worktrees/branches; bro's sibling-worktree layer is a thin policy layer.
- **gh/glab/review hosts** own PR/check/thread truth; bro normalizes them behind `ReviewFacade`.
- **sverka** owns repo checks; `bro check` is a thin invocation surface.
- **OTLP collectors** own trace backends; bro should export rather than build a tracing backend.

**Candidates for more reuse:**

- **NATS** already exists as a mesh transport. Before expanding the custom local bus, compare operational cost and reliability against NATS. Do not remove the local bus while it serves zero-config local use cases.
- **OS process supervisors** (systemd/launchd/Windows services) are not a clear win here. Source explicitly avoids OS timers for session-owned cadences (`packages/cli/src/commands/rig.ts:579-596`), and bro is cross-host/cross-OS. A portable userspace daemon is therefore defensible despite hand-rolled lock/pid complexity.
- **Markdown/template/schema libraries** might replace parts of brose/brotocol eventually, but this audit did not verify enough behavior equivalence to recommend a rewrite.

## 10. Explicit non-removals

The following look overlapping but should **not** be collapsed merely for command count:

- `bro review act merge`, `bro review merge`, and `bro pipeline ship` are layered: primitive gated merge → idempotent merge cycle → proof composition (`packages/cli/src/commands/merge.ts:1-9`; `ship.ts:1-9`).
- `bro flow next`, `bro flow loop`, `bro flow convoy`, and pipeline runs are different execution models over different state ownership. Internal convergence may be valuable, but user-visible capability differences are real.
- `bro comms notify`, `bro comms msg`, `bro comms bus`, and `sinks` are related but not identical transport/delivery planes.
- Flat spellings should not be mass-deprecated because the owner CLI spec explicitly frames them as compatibility aliases (`specs/BRO-4-cli.spec.md:95-109`).
- `watch`, `act wait`, and dep-plane `wait` are observers with different scopes; the supervision simplification should preserve those read/bounded-observation capabilities.

## 11. Gaps and uncertainties

1. No runtime help output was executed because dependencies are absent; the canonical tree is statically derived from registry metadata.
2. It is not known from source which commands are actually high-use in real installations. Use command telemetry before deprecating flat spellings.
3. The exact final design for daemon-owned rig freshness is unresolved in source and owner spec.
4. Skill consolidation needs host-by-host compatibility testing; some clients may discover workflows only through skill files.
5. Pipeline-as-shared-substrate for loop/convoy is an architectural hypothesis, not a proven simplification. It may reduce duplication or may obscure domain-specific policies.
6. Mesh/bus/NATS operational comparison is not measured here.
