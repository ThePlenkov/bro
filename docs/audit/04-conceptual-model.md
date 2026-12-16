# 04 — Conceptual model

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`; checkout `/tmp/bro-audit`. Inputs were `docs/audit/01-inventory.md` and `docs/audit/02-architecture.md`, re-checked against source before citation.

## Epistemic status

- **Verified As-Is** means the cited source at this commit was read. Line references are to files in the checkout.
- **Owner-stated intent** means README/spec/skill text or the mission frame. It is not treated as runtime proof.
- **Target proposal** is this audit's recommendation.
- **Experimental** means router/matrix/mesh/model-routing machinery or explicitly shadow/mode-gated behavior.

No end-to-end runtime was executed because `node_modules` is absent. Static evidence is strong for contracts and control flow, weak for host-specific runtime behavior.

## 1. Judgment

**Verified As-Is:** bro does not have one coherent user-facing concept system today. It has a solid internal extension model (`BroPlugin`/`Connector`/facades), a strong task-and-gate lifecycle, and several independently evolved vocabularies layered on top: Beads (`bead`, `formula`, `molecule`), pipeline (`formula`, `stage`, `run`), fleet (`agent`, `session`, `rig`), review (`reviewer`, `thread`, `finding`, `gate`), and experimental routing (`decision model`, another `formula`). The implementation is more coherent than the language.

The smallest coherent **target** vocabulary is seven concepts, but only as a documentation/modeling target, not as a faithful description of current user-facing behavior:

1. **Task** — the unit of work; `bead` is the Beads-backend name.
2. **Workflow** — a declared multi-step path; concrete runtime forms are Beads molecules and pipeline runs.
3. **Agent** — a managed worker execution; distinct from a host conversation.
4. **Session** — a host conversation/turn context; distinct from an agent worker.
5. **Gate** — a decision point producing a verdict; evidence and findings are inputs/outputs, not synonyms.
6. **Run** — one durable execution of a workflow/loop/ship/pipeline.
7. **Extension** — the plugin/connector/facade/hook/skill surface through which capabilities integrate.

This reduction is **not** evidence-supported as current behavior because the CLI and docs publicly expose many more primary nouns (`convoy`, `rig`, `fleet`, `ship`, `goal`, `archive`, `judge`, `formula`, `molecule`). Some are real features that should remain; others are implementation or backend names leaking upward. The honest conclusion is therefore: **seven core concepts are a viable target model, but today's public surface requires qualified secondary terms.**

### Owner product frame versus verified model

**Owner-stated intent:** “every agent needs a bro” means bro is a companion to agents, not a mandatory central intelligence. Agents should coordinate peers and delegate recursively. Deterministic code is preferred over repeated model calls; facades define capability contracts and plugins supply implementations; formulas are the working baseline; model-driven routing is experiment.

**Verified alignment:** companion seams exist (host hooks, ACP proxy, CLI, session context); typed facades/connectors exist; deterministic gates exist; pipeline formulas are executable baseline machinery.

**Verified tension/gap:** bro also ships supervisory runtimes (`loop`, `convoy run`, daemon/watch/serve, pipeline runner). That does not automatically violate the companion frame, but it means “companion-only” is not a verified architectural description. Recursive delegation carries provenance (`delegatedBy` is taken from `BRO_AGENT_ID` at `packages/cli/src/commands/delegate.ts:272-277` and passed into the registry spawn at `:208-243`) yet no dedicated depth/cycle guard was found in the spawn/delegation path; see `02-architecture.md` §6. The inexpensive-model reliability/cost hypothesis remains unmeasured in the audited source.

## 2. Glossary — one meaning and responsibility per concept

“Public status” means visible in the non-hidden CLI/skills at this commit; it does not mean the concept is enforced.

| Concept | Meaning and responsibility — verified As-Is unless marked | Status | Synonyms / collisions in the wild |
| --- | --- | --- | --- |
| **command** | A CLI invocation surface backed by a plugin `run(argv)` function. A plugin declares `name`, `summary`, `run`, optional `argvPrefix`, group, alias, deprecation, hidden flag, contract, config, docs, connectors, and plan runner (`packages/core/src/plugin.ts:36-96`). Grouped dispatch is a real tree: root plugins plus one command per group (`packages/cli/src/index.ts:36-58`). | Public mechanism; hidden commands exist. | “subcommand”, “verb”, “surface”. A command is not necessarily a capability boundary: aliases and group hosts are commands too. |
| **skill** | A Markdown instruction/policy package referenced by `BroPlugin.skill` and materialized into agent clients. It is not executable and does not enforce state transitions; execution is the plugin's `run` function (`plugin.ts:45-46`; architecture verification in `02-architecture.md` §4). | Public integration artifact. | “slash command”, “playbook”. Many are thin wrappers over CLI commands; a skill citation is advisory. |
| **hook** | A host lifecycle event seam. Host bindings call `hooks/run.sh`; it is fail-open, prefers local dist/PATH, and has no network fallback (`hooks/run.sh:1-7`, `:1185-1195`, `:1238-1249`). Internal dispatch handles session-start, compaction, prompt-submit, pre/post-tool, stop, permission (`packages/cli/src/commands/hooks.ts:3176-3243`). `ConnectorHooks` are connector probes, not independent host hooks (`packages/core/src/connectors.ts:170-200`). | Mostly hidden infrastructure. | “hook”, “connector probe”, “guard”. Stop/pre-tool hooks can emit hard blocks only within the host hook contract. |
| **plugin** | The registry unit of a bro capability: command + optional skill/config/docs/connectors/plan schema (`plugin.ts:36-96`). External config-loaded modules can join the same registry; bad modules warn and are skipped (`packages/cli/src/plugins.ts:1994-2032`). | Public developer contract. | Collision: `bro plugins install` also installs **agent-client adapter files**; `bro clients` duplicates that surface (`packages/cli/src/commands/plugins.ts:1511-1558`; `clients.ts:1-17`, `:358-421`). “plugin” therefore means both bro extension and host-client extension today. |
| **facade** | A capability interface supplied by a connector. Presence advertises capability; absence is honest and never faked (`packages/core/src/connectors.ts:1-5`). Current keys include `tasks`, `reviews`, `mergeQueue`, `specs`, `judge`, `events`, `queries`, `stacks`, `ledger`, `claims` (`connectors.ts:86-117`). Commands ask for a facade, not a vendor connector (`connectors.ts:7-22`). | Internal/public extension contract. | “connector”, “provider”, “plane”. A facade is the contract; a connector is the external-system implementation. |
| **formula** | **Collision — no single current meaning.** (a) Pipeline formula: TOML `kind="pipeline"`, a stage DAG read by the write-ahead runner, never poured into prompts (`packages/pipeline/src/formula.ts:1-8`, `:134-145`). (b) Beads formula: external bd workflow template poured into a molecule; bd owns storage and bro schedules (`packages/convoy/src/types.ts:1-5`; example `formulas/debt-pipeline.formula.toml`). (c) Router formula: Markdown/frontmatter contract whose prose the decision model reads (`packages/router-routes/src/formula.ts:1-24`, `:73-96`). | Public files/config; routing form is experimental. | “workflow”, “plan”, “template”. Bare “formula” is ambiguous and should always be qualified. |
| **loop** | `bro loop`: the autonomous backlog runner — claim bead → fresh worktree → spawn agent → drive act gate/merge/fix rounds → close → repeat (`packages/cli/src/commands/loop.ts:1-13`). One incumbent per repo is serialized by `loop.lock`. | Public command/runtime. | Generic English “loop”, supervisor, daemon, watch. Do not use bare “loop” for any recurring process; name the owner. |
| **molecule** | A Beads runtime DAG: root issue of type `molecule`, child steps wired by `blocks` edges. bd owns storage; bro owns scheduling (`packages/convoy/src/types.ts:1-5`). `nextStep` recomputes state only from persisted rows (`packages/convoy/src/molecule.ts:122-141`). | Public through convoy, but backend-specific jargon. | “workflow instance”, “DAG”, “mol”. Not a pipeline run. |
| **convoy** | Bro's scheduler/executor/view over Beads molecules. It classifies human/gate steps, readiness, blocked/stuck steps, and claims through the task store (`packages/convoy/src/molecule.ts:40-96`, `:167-174`). `bro convoy run` is sequential by design (architecture §7.1). | Public. | Sometimes described as if it were the molecule itself. Correctly: molecule is state; convoy is bro's control plane over it. |
| **rig** | **Collision.** User-facing `bro rig` is checkout freshness/sync/watch/install machinery (`packages/cli/src/commands/rig.ts:387-416`). Internally `@broject/rig` is the lifecycle/verdict policy engine; `rigNext` is a read-only re-entry verdict engine (`packages/rig/src/next.ts:1-5`, `:429`). The same command family now mixes freshness and `rig next`. | Public command; internal package name. | “installation”, “checkout”, “machine”, “lifecycle engine”. Bare “rig” is not self-explanatory. |
| **agent** | A managed worker/backend entity in the fleet registry. An `AgentConnector` can spawn/list/status/stop and declares capabilities (`packages/core/src/agents.ts:770-825`). `delegate --detach` uses the same registry spawn path as `agents run` (architecture §6). | Public. | “worker”, “fixer”, “runner”, “session”. Not identical to a host session; one agent may own or attach to a session. |
| **fleet** | The managed agent plane: registry rows, admission, provider walls/caps, worktrees, occupancy, lifecycle. The CLI group `fleet` is broader than the concept and also contains serve/MCP/ACP/rig/session/mode surfaces (`packages/cli/src/plugins.ts` group metadata at `:1440-1451`). | Public. | “agents”, “workers”, “fleet view”. CLI group membership is not a precise conceptual boundary. |
| **goal** | A session-scoped completion condition stored under `<git-common>/bro/hooks/goal/`; stop-hook verdicts are advisory context and never `decision:block` (`packages/cli/src/commands/goal.ts:1-27`). | Public. | “objective”, “completion condition”. Not a hard gate. |
| **reviewer** | A human or AI reviewer on the external review host. Reviewers produce threads, checks, approvals, and vetoes consumed by bro's gate; reviewer infrastructure failure is not itself a finding (`packages/act/src/exit-gate.ts:124-130`). | External role surfaced publicly. | “AI reviewer”, “bot”, “approver”. Not bro's internal judge or evaluator. |
| **evaluator** | A deterministic pure function that maps an observation to a report/verdict. Examples: `evaluateEvidence` (`packages/pipeline/src/stages/evidence.ts:212-225`) and the router outcome success evaluator `labelOutcome` (`packages/router-store/src/outcomes.ts:565-580`). | Mostly internal role. | “scorer”, “classifier”. Not a model by definition; evaluators can be pure code. |
| **judge** | The `JudgeFacade`: typed questions (`choice`/`score`/`noul`) over caller-supplied state, with answers/confidence. V1 is explicitly shadow-only for act: verdicts annotate/journal and never act; the exit gate remains deterministic (`packages/core/src/judge.ts:1-10`, `:31-90`). | Public command exists; enforcement mostly experimental/shadow. | “LLM judge”, “decision maker”. Not the same as deterministic evaluator or reviewer. |
| **decision model** | The configured judge/provider+mode that picks routes in the experimental router. It picks a route, never a lane; no judge means the static table order stands (`packages/brouter/src/route-decide.ts:1-24`, `:115-134`). Typed judgment is required in enforce mode (`packages/brouter/src/decision-model.ts:1-17`, `:68-100`). | Experimental. | “router”, “judge”, “model router”. It is one consumer of judgment, not a synonym for JudgeFacade. |
| **gate** | A decision point that yields a verdict. There are several concrete gates: act exit gate (`ExitGate`, `packages/act/src/types.ts:104-124`), stop gate contributions (`GateContribution`, `connectors.ts:121-133`), pipeline `gate_on` (`pipeline/src/formula.ts:95-112`), and human gates in molecules. They must be qualified. | Public concept with multiple concrete implementations. | “check”, “verdict”, “blocker”, “approval”. A gate is not necessarily hard enforcement. |
| **evidence** | Machine-checkable proof attached to a run/commit/decision. Ship evidence proves required checks green on the landed commit; unknown is never green. Only `proven` is successful proof; the process also exits 0 for an explicit `--dry-run`, which writes nothing and is not evidence (`packages/cli/src/commands/ship.ts:87-97`, `:417-423`, `:715-728`). `EvidenceReport`/`evaluateEvidence` define the stage contract (`packages/pipeline/src/stages/evidence.ts:95-120`, `:212-225`). | Public in ship/pipeline; also internal conformance evidence. | “proof”, “bundle”, “report”, “artifact”. Evidence is not merely any log output. |
| **finding** | A discrete issue requiring disposition. There is no single universal Finding type. The read-plane `Finding` is specifically a harvested review-debt row (`packages/core/src/planes.ts:232-247`); spec conformance has `ConformanceFinding` (`packages/spec/src/conformance.ts:26-34`); pipeline review has finding kinds (`packages/pipeline/src/stages/review.ts:70-90`). | Public as debt/review vocabulary; type model fragmented. | “thread”, “defect”, “annotation”, “blocker”, “debt”. Current collision/gap. |
| **ship** | A workflow/command that lands work with proof. `bro ship <PR>` composes the act-gated merge cycle with post-merge evidence and a proof bundle; free text/bead targets enter the full pipeline formula (`packages/cli/src/commands/ship.ts:1-15`, `:71-97`). | Public. | “merge”, “land”, “deploy”. Ship is not synonymous with merge: merge is one stage/input. |
| **bead** | A Beads task/issue row. In bro's generic contract the broader concept is `TaskRow`/`TaskStore` (`packages/core/src/tasks.ts:247-270`, `:418-460`); Beads is the default backend. Claims can be exclusive or best-effort and this capability is explicitly declared (`tasks.ts:394-459`). | Public because Beads is baseline, but backend-specific. | “task”, “issue”, “work item”, “step”. Target user vocabulary should prefer Task unless backend details matter. |
| **session** | A host conversation identity `(host, sid)` with lifecycle/mode in the ledger (`packages/core/src/ledger.ts:13-52`). Separate meanings exist for ACP provider sessions and archived AHP chat documents (`packages/session-store/src/index.ts:24-49`, `:77-105`). | Public/observable. | “conversation”, “client session”, “ACP session”, “agent session”. Must be qualified. |
| **archive** | Git-linked retention/export of session journals plus sidecars. Archive eligibility fuses dirty/unpushed/PR/active state and fails closed because prune is destructive (`packages/cli/src/commands/archive.ts:1-13`, `:49-69`). | Public. | “export”, “retention”, “prune”. Not a generic backup or deletion command. |

## 3. Relationship model — Verified As-Is

```mermaid
flowchart LR
  subgraph Work["Work definition"]
    Task["Task / bead<br/>TaskStore"]
    BeadsFormula["Beads formula<br/>bd-owned template"]
    PipelineFormula["Pipeline formula<br/>kind=pipeline TOML"]
    RouterFormula["Router formula<br/>experimental md contract"]
  end

  subgraph Runtime["Runtime forms"]
    Molecule["Molecule<br/>bd DAG state"]
    Convoy["Convoy<br/>bro scheduler over molecules"]
    PipelineRun["Pipeline run<br/>write-ahead journal"]
    Loop["bro loop<br/>backlog supervisor"]
    Ship["ship run<br/>merge + proof"]
  end

  subgraph Actors["Actors and context"]
    Agent["Agent / worker<br/>fleet registry"]
    Session["Session<br/>host+sid ledger"]
    Fleet["Fleet plane<br/>admission, walls, occupancy"]
    Reviewer["Reviewer<br/>external human/AI"]
  end

  subgraph Control["Control and evidence"]
    PR["PR / MR<br/>external review host"]
    Gate["Qualified gates<br/>act/stop/stage/human"]
    Judge["JudgeFacade<br/>typed model judgment"]
    Evaluator["deterministic evaluator"]
    Finding["finding / thread / debt row"]
    Evidence["evidence report / proof bundle"]
  end

  BeadsFormula -- poured by bd --> Molecule
  Molecule -- read/scheduled by --> Convoy
  PipelineFormula -- interpreted by --> PipelineRun
  RouterFormula -. experimental input .-> Judge
  Task -- claimed by --> Loop
  Task -- step rows in --> Molecule
  Task -- work item in --> PipelineRun
  Loop --> Fleet
  Fleet -- admits/spawns --> Agent
  Convoy --> Fleet
  PipelineRun --> Fleet
  Agent -. may own or attach .-> Session
  Agent -- opens/updates --> PR
  PR --> Gate
  Reviewer --> Finding
  Finding --> Gate
  Evaluator -- deterministic verdict input --> Gate
  Judge -- typed stage verdicts --> PipelineRun
  Ship -- intent/target enters --> PipelineRun
  Gate -- act-gated landing input --> Ship
  Ship -- writes/reads --> Evidence
```

**Read carefully:** this is a conceptual compression, not a claim that every edge is direct in code. The verified implementation edges are documented in `02-architecture.md`; for example, pipeline library behavior is bound to production seams through `packages/cli/src/pipeline-engines.ts`, while convoy reads bd state directly.

## 4. Lifecycle — Verified As-Is baseline

1. **Task selection:** `bro next` reads the serving task backend, classifies rows, skips human gates/epics/molecule steps, and claims a candidate. It emits a work order; it does not create implementation truth (`packages/cli/src/commands/next.ts:1-18`, architecture §5).
2. **Isolation and execution:** work normally enters a sibling git worktree. An agent is spawned through fleet admission; spawn writes provenance/registry artifacts and rolls back reservations on prelaunch failure (`packages/cli/src/agent-connectors/core.ts:2913-3370`, `:3463-3525`).
3. **Review:** the external reviewer/check system produces threads, checks, approvals, and vetoes. `evaluateExitGate` converts normalized PR state into blockers (`packages/act/src/exit-gate.ts:82-180`).
4. **Landing:** `bro act merge` is the primitive gated merge; `bro merge` is the larger idempotent merge cycle (ready → gate → land → settle → retro/bead) (`packages/cli/src/commands/merge.ts:1-9`, `:58-78`). These are layers, not duplicates.
5. **Proof:** `bro ship <PR>` composes the merge cycle with post-merge evidence. Missing/unreachable/unsettled proof is `unverifiable`; only `proven` is proof success, while explicit `--dry-run` also exits 0 without producing evidence (`packages/cli/src/commands/ship.ts:87-97`, `:417-423`, `:715-728`).
6. **Post-merge memory:** unresolved review findings become review-debt rows; host-resolved rows become audit notes rather than open debt (`packages/debt/src/collect.ts:91-121`). `retrospect` records self-correction over beads (`packages/cli/src/commands/retrospect.ts:1-9`); `learn` stores lessons in `bd kv` (`packages/cli/src/commands/learn.ts:1-13`).
7. **Retention:** sessions can be archived only when git/session/review evidence supports it; prune requires a completed archive because deletion is downstream (`packages/cli/src/commands/archive.ts:1-13`, `:49-69`).

## 5. Extension contracts — Verified As-Is

| Contract | Responsibility | Evidence |
| --- | --- | --- |
| `BroPlugin` | Capability registration: command, skill, config schema, docs, connectors, plan schema/runner, group, alias/deprecation/hidden metadata, CLI contract. | `packages/core/src/plugin.ts:36-96` |
| CLI group | Namespace `bro <group> <member>`; group membership resolves lazily so external plugins can join. A same-named plugin is the group host. | `packages/cli/src/index.ts:36-58`; `plugin.ts:66-72`; `packages/cli/src/plugins.ts:1440-1466` |
| External plugin module | Config `plugins` imports modules relative to repo; valid entries register; broken modules warn and are skipped rather than taking down the CLI. | `packages/cli/src/plugins.ts:1994-2032` |
| `Connector` | Represents an external system and optionally supplies facades plus lifecycle probes. Capability absence is explicit. | `packages/core/src/connectors.ts:1-22`, `:170-238` |
| Facade | Domain semantic interface (`tasks`, `reviews`, `judge`, …) hiding vendor APIs. Connectors implement; commands consume. | `connectors.ts:86-117` |
| `AgentConnector` | Worker backend contract: spawn/list/status/stop plus supervisor/capability declarations. | `packages/core/src/agents.ts:770-825` |
| `TaskStore` | Backend-neutral task contract; claim strength is explicit (`exclusive`/`best-effort`, actor/viewer, store/service authority). | `packages/core/src/tasks.ts:394-459` |
| Hook probes | Connector lifecycle contributions: sessionStart, parallelWork, promptSubmit, postTool, stopGate, preTool, taskFinish. | `connectors.ts:170-200` |
| Plan schema/runner | A plugin can own a TOML plan `kind`; `bro run` validates through `planSchema` and executes `runPlan`. | `plugin.ts:58-65`; `packages/cli/src/plugins.ts:1468-1487` |

Critical reading: the extension architecture is real and typed, but the word **plugin** is overloaded at the user surface. `bro plugins` both displays this internal registry and mutates agent-client adapter files; `bro clients` now duplicates that mutation/read surface. That is a CLI collision, not a failure of the internal contract.

## 6. Collision register and reconciliation

| Collision | Evidence | Reconciliation — Target proposal |
| --- | --- | --- |
| **formula** has at least three meanings | pipeline TOML (`packages/pipeline/src/formula.ts:1-8`), Beads formula/molecule (`packages/convoy/src/types.ts:1-5`), router markdown formula (`packages/router-routes/src/formula.ts:1-24`) | Never use bare “formula” in user-facing text. Say **pipeline formula**, **Beads formula**, or **routing formula**. Long-term, consider renaming the experimental routing contract rather than the working pipeline baseline. |
| **plugin** means bro extension and host-client adapter | registry contract (`plugin.ts:36-96`); adapter installer (`commands/plugins.ts:1-34`); `bro clients` duplicate (`clients.ts:1-17`) | Reserve **plugin** for BroPlugin extensions. Use **client adapter** for host/agent plugin files. Make `bro clients` the only client-adapter mutation surface. |
| **rig** means checkout freshness and lifecycle verdict engine | `commands/rig.ts:387-416` vs `packages/rig/src/next.ts:1-5` | Publicly treat rig as the local bro installation/control-plane instance. Treat `@broject/rig` as an internal package; document `rig next` as a re-entry verdict, not backlog scheduling. Long-term a less loaded public name may be warranted, but this is high-churn. |
| **session** means ledger session, ACP session, and archived chat document | `ledger.ts:13-52`; `session-store/src/index.ts:24-49` | Say **host session** for `(host,sid)`, **ACP session** for provider protocol state, **session document/journal** for stored/archive form. |
| **agent** vs **session** | AgentConnector spawns workers; ledger records host sessions separately | Agent = execution worker. Session = conversational context. They may correlate but neither implies the other. |
| **gate** has several enforcement strengths | act gate, stop gate, stage gate, human gate | Always qualify: **act gate**, **stop gate**, **stage gate**, **human gate**. Do not claim “the gate” without naming enforcement semantics. |
| **finding** is fragmented | debt read-plane `Finding` (`packages/core/src/planes.ts:232-247`), conformance findings, review finding kinds | Treat finding as a role, not a universal type. Target: one conceptual definition with domain-specific payload types. |
| **merge** has primitive and cycle meanings | `act merge` primitive (`commands/act-land.ts:225`); full cycle (`commands/merge.ts:1-9`) | Keep both but document layering: `act merge` is the primitive; `bro review merge` is the idempotent cycle; `ship` is proof composition. |
| **loop/daemon/watch/pulse/rig/resume** overlap as liveness vocabulary | owner spec `specs/BRO-17-core.spec.md:41328-41345`; implementations in `daemon.ts`, `drive.ts`, `loop.ts`, `rig.ts` | Canonical model: daemon owns cadence, pulse wakes a session, rig next computes re-entry, watch/act wait/wait are observers. This is owner-stated target partly implemented, not fully verified behavior. |
| **reviewer/judge/evaluator/decision model** are conflated | reviewer host evidence (`act/src/exit-gate.ts:124-130`); judge contract (`core/src/judge.ts:1-10`); evaluators (`packages/pipeline/src/stages/evidence.ts:212-225`); decision model (`brouter/src/decision-model.ts:1-17`) | Reviewer is external actor; evaluator is deterministic function; judge is typed judgment service; decision model is the router's configured judge consumer. |

## 7. Quality model

The implementation's repeated quality rules, verified in source:

| Quality dimension | Concrete rule | Evidence |
| --- | --- | --- |
| Capability honesty | Absence of a facade means absence of capability, never a fake implementation. | `connectors.ts:1-5` |
| Deterministic control first | Act exit gate stays deterministic; judge v1 is shadow-only. | `core/src/judge.ts:8-9` |
| Unknown is not success | Ship: missing checks, unreachable host, exhausted wait are `unverifiable`; only `proven` is proof success. Explicit `--dry-run` exits 0 but produces no evidence. | `commands/ship.ts:87-97`, `:417-423`, `:715-728` |
| Write-ahead recovery | Pipeline intents are journaled before side effects; verdict-less spawn-like intents are never blindly re-fired. | `packages/pipeline/src/runner.ts:1376-1395`, `:1456-1461` |
| Bounded repetition | Stop gate is one hard block per aspect; pipeline/convoy/loop have attempt/round/cycle caps. | architecture §8 and §12 |
| Explicit claim strength | Task backends declare exclusive vs best-effort claim semantics. | `core/src/tasks.ts:394-459` |
| Fail-open where enforcement is advisory/availability-sensitive | Hooks must not stall sessions; telemetry/events are best-effort. | `hooks/run.sh:1-7`; architecture §12 |
| Fail-closed where later destruction/proof depends on truth | Archive legs fail closed because prune/delete is downstream; pipeline recheck missing hook parks. | `commands/archive.ts:1-13`; `pipeline/src/runner.ts:1376-1395` |
| Cost control | Admission applies provider walls/caps/budgets before spawn and refunds on prelaunch failure. | `agent-connectors/core.ts:2913-3370` |
| Provenance | Registry entries carry provider/model/delegation; ship bundles and pipeline journals carry run/formula/customer context. | `core/src/agents.ts:793-906`; `commands/ship.ts`; `pipeline` journal |

The owner-stated inexpensive-model reliability/cost hypothesis is **not measured** by this evidence. These quality mechanisms make the hypothesis testable; they do not prove it.

## 8. Target conceptual vocabulary

**Target proposal, not current fact:**

- Use **Task** in product/docs. Mention bead only as “Beads task” when backend behavior matters.
- Use **Workflow** as the abstraction. Say pipeline formula/run or Beads formula/molecule only when selecting the concrete engine.
- Use **Agent** and **Session** as separate, precisely qualified terms.
- Use **Gate** only with a qualifier and an enforcement label: hard-in-bro, hard-through-host-contract, advisory, or human.
- Use **Run** for one execution instance; give each run a durable identity/journal where possible.
- Use **Evidence** for proof artifacts and **Finding** for dispositional issues; do not interchange them.
- Use **Extension** as the umbrella in developer docs, then precise contract names: plugin, connector, facade, hook, skill.

Terms that should remain feature names rather than core abstractions: `ship`, `convoy`, `fleet`, `goal`, `archive`. Terms that should be qualified implementation names rather than core user vocabulary: `bead`, `molecule`, `rig`, `brotocol/brose`, `watch`, `pulse`.

## 9. Gaps

1. There is no enforced single glossary in code; the same nouns drift across specs, skills, CLI summaries, and package names.
2. `finding` has no universal normalized contract despite appearing in several planes.
3. Public documentation does not consistently distinguish reviewer/judge/evaluator/decision model.
4. The seven-concept vocabulary is a target compression. It should not be represented as current behavior.
5. Runtime host-hook semantics remain host-dependent; static source proves what bro emits, not how every client enforces it.
