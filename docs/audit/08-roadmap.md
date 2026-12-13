# 08 — Roadmap

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`; checkout `/tmp/bro-audit`. This roadmap synthesizes `00-executive-summary.md` through `07-product-story.md`. It is deliberately critical and epistemically separated:

- **Verified As-Is** — behavior read in source at the audit commit.
- **Owner-stated intent** — README/spec/mission framing, not measured behavior.
- **Target proposal** — recommended work below.
- **Experimental** — unproven or mode-gated ideas; not baseline commitments.

The roadmap is not a rebuild plan. It prioritizes a **small set of simplifications that preserve dogfooding value**: keep the deterministic receipts (`act`, `debt`, hooks, `goal`, `ship` fast path), stop misleading users, make optional power honestly optional, and measure before expanding intelligence or orchestration.

## 0. Decision criteria

A change belongs on the committed roadmap only if it passes most of these tests:

1. **Companion test:** useful in one ordinary agent session with no fleet, daemon, model gateway, or cloud control plane. This is the owner mission frame, not yet the packaging reality.
2. **Deterministic-control test:** prefer conventional code and durable state over repeated model judgment. This matches the owner-stated preference and the verified deterministic act/stop/pipeline machinery (`02-architecture.md:21-31`).
3. **Evidence test:** claims about cost, reliability, learning, or routing must come from independent measurement. The current arena emits nulls and paired execution is unimplemented (`06-arena.md:22-29`).
4. **Dogfood test:** do not remove capabilities the owner uses merely because they are unattractive; hide, label, or converge them while preserving behavior.
5. **Reuse test:** use Beads, git, review hosts, Herdr/Gas City/CAO/Detent-style execution planes, Harbor, and host-native hooks where they already own the problem (`03-ecosystem.md:248-272`).
6. **Reversibility test:** prefer aliases, warnings, hidden flags, and additive contracts over breaking removals.

## 1. Immediate priorities — the small committed set

These five items are the recommended near-term critical path. Larger architectural migrations should wait behind them unless already in flight.

| Priority | Item | Why now — audit evidence | Effort | Risk | Reversibility |
| ---: | --- | --- | --- | --- | --- |
| P0 | **Fix the broken `daemon --rig` deprecation target or retract the warning.** Add strict unknown-flag validation either way. | Verified contradiction: rig warnings tell users to run `bro fleet daemon up --rig`, but daemon usage/parser has no implemented `--rig` branch and the flag can be silently ignored while starting the default drive daemon (`05-simplification.md:38-44`; `packages/cli/src/commands/rig.ts:512-514`, `572-576`; `packages/cli/src/commands/daemon.ts:91-99`, `960-979`). | Medium | Medium — process ownership semantics can regress | High if implemented additively; warning-only correction is trivially reversible |
| P0 | **Correct the product story and publish a five-minute wedge quickstart.** Core path: doctor/setup → optional mode/goal → act status/threads → act merge → debt collect/next → optional ship proof. | README “bro is the brain” is owner marketing, while verified behavior supports deterministic lifecycle bookkeeping (`07-product-story.md:17-40`). The current broad presentation conflicts with the owner's wedge sentence and ecosystem evidence (`03-ecosystem.md:13-29`). | Low-Medium | Low — mostly documentation; risk is under-documenting advanced features | High |
| P0 | **Remove overlapping duplicate user affordances without removing capability:** make `bro clients` canonical for client adapters; warn from `bro plugins list/install/uninstall`; hide `test`, `stamp`, `watchdog` from normal help. | Overlapping adapter-management affordances verified in `packages/cli/src/commands/plugins.ts:1512-1565` and `packages/cli/src/commands/clients.ts:354-424`; `clients` additionally carries manifest rows/policy, so the migration is surface consolidation, not deletion of a byte-for-byte copy (`05-simplification.md:30-36`). Internal/dogfood commands are misclassified as normal flow surfaces (`05-simplification.md:60-68`). | Low | Low | High — aliases/warnings/hidden flags preserve dispatch |
| P1 | **Publish and test the portable `act`/`debt` contract.** Stable JSON schemas for PR state, gate verdicts, unresolved threads, debt rows; golden fixtures; conformance tests for GitHub first, then other connectors. | The narrow `act + debt` combination is the strongest defensible wedge (`03-ecosystem.md:275-300`); the act evaluator and debt harvest semantics are verified in `packages/act/src/exit-gate.ts:82-180` and `packages/debt/src/collect.ts:91-121`. | Medium | Medium — schema freezes can expose inconsistencies | High if additive/versioned |
| P1 | **Run the independent measurement pilot before expanding routing/learning/orchestration.** Use Harbor-format tasks, hidden verifiers, bare vs bro arms, pinned bro, ATIF/artifact collection, and an independent analyzer. | The central reliability/cost hypothesis is unmeasured; current arena outcome is shell-exit based and key metrics are null (`packages/cli/src/benchmark/arena.ts:94-123`; `06-arena.md:22-58`). Harbor already supplies isolated execution and artifacts (<https://github.com/harbor-framework/harbor>). | Medium; `06-arena.md` sizes a focused MVP at about five working days | Medium — adapter feasibility and noisy small samples | High — measurement infrastructure does not change product behavior |

Everything else is important but should be sequenced behind these items or explicitly labelled exploratory.

---

## 2. Documentation-only improvements

These do not require architectural migration and should happen first because they reduce confusion without risking dogfooding workflows.

| ID | Target proposal | Rationale and evidence | Effort | Risk | Reversibility |
| --- | --- | --- | --- | --- | --- |
| D1 | **Rewrite positioning language** from “brain/system” to “bookkeeping sidekick / deterministic lifecycle receipts.” Recommended owner-facing formulation is in `07-product-story.md:19-27`. | “Skills are instructions — bro is the brain” (`README.md:8`) is owner intent, not verified behavior. The implementation does verify deterministic state/gates but not intelligence, savings, or reliability lift (`02-architecture.md:602-632`). | Low | Low | High |
| D2 | **Publish maturity labels everywhere:** core = act/debt/hooks/mode/goal/archive/ship fast path; optional power = loop/fleet/daemon/convoy/delegation; experimental = mesh/model routing/ACP interception. | Verified repository contains both companion seams and supervisory runtimes (`02-architecture.md:26`; `07-product-story.md:56-65`). Honest labels prevent the optional machinery from becoming the perceived price of admission. | Low | Low | High |
| D3 | **Create the five-minute quickstart and task-oriented docs tree** outlined in `07-product-story.md:178-353`. | Current implementation breadth obscures the first useful outcome. The wedge can be verified manually before adopting fleet/loop. | Medium | Low | High |
| D4 | **Document exact enforcement boundaries:** host hooks depend on host behavior; direct `git`/`gh` can bypass bro; goals are advisory; stop blocks are once-per-aspect; merge-slot coordination is fail-open; bro is not a sandbox. | Enforcement matrix verified in `02-architecture.md:318-335`; overstatement would create false security expectations. | Low | Low | High |
| D5 | **Publish a command/backend matrix:** which commands need `bd`, `gh`/`glab`, provider config, Node version, network, host hooks, or optional services. Include degradation behavior. | Onboarding is operationally heavy: Node `>=26.4` in the source manifest, typical flows need `gh`/`bd`, and the monolithic CLI bundles fleet/router/pipeline/MCP/OTel/provider machinery even when the user only wants the wedge (`03-ecosystem.md:227-244`; `packages/cli/package.json:35-37`, `93-134`; publish-time bundling/stripping in `scripts/pack-cli.ts:1-10`). | Low-Medium | Low | High |
| D6 | **Fix stale or contradictory documentation:** hook resolver has no npx/network fallback despite older README text (`hooks/run.sh:1-3`, `1185-1195`, `1238-1249`; `01-inventory.md:29-31`); resolve npm version docs vs package `0.3.4` using evidence (`07-product-story.md:191-200`); correct Herdr “bro never knows herdr exists” versus first-class connector conflict (`02-architecture.md:30`). | Documentation contradictions erode trust in the deterministic contract. | Low | Low | High |
| D7 | **Reorder site/story around the wedge and pin captures.** Show act → threads → merge → debt → goal → ship; move mesh/router/orchestration to advanced; fix the merge scene so it actually shows `bro act merge` or stops implying it. | Site gallery currently gives equal visual weight to mesh/router/orchestration; the merge scene proves a merge commit exists, not that bro performed the merge (`07-product-story.md:550-581`). | Medium | Low | High |

## 3. Terminology and CLI migration

Migration should be conservative. The owner CLI spec treats grouped spelling as canonical but flat spellings as compatibility aliases; do not mass-deprecate flat commands (`05-simplification.md:24-27`, `259-261`).

| ID | Target proposal | Rationale and evidence | Effort | Risk | Reversibility |
| --- | --- | --- | --- | --- | --- |
| C1 | **Finish supervision ownership semantics:** daemon owns long-running cadence; pulse wakes sessions; `rig next` computes re-entry; watch/act wait/dep wait observe; resume/rearm execute recovery. | Partial convergence exists in drive/loop warnings, but rig migration is unfinished and currently misleading (`05-simplification.md:46-58`). | High | Medium-High — long-running ownership migration can strand watchers | Medium — needs state migration/read-only compatibility import |
| C2 | **Canonicalize `bro clients`; deprecate duplicate `bro plugins` adapter mutations.** | Overlapping adapter-management surface; internal `BroPlugin` registry and host-client adapter packaging are different concepts (`04-conceptual-model.md:153-168`). `clients` is not a byte-for-byte copy because it also carries manifest rows/policy (`05-simplification.md:30-36`). | Low | Low | High — execute-with-warning before removal |
| C3 | **Hide internal/dogfood commands** `test`, `stamp`, `watchdog`; consider externalizing the deployment-specific watchdog. | These are dev/advisory/deployment-specific mechanics, not normal user workflow (`05-simplification.md:60-68`). | Low | Low | High — hidden commands remain dispatchable |
| C4 | **Use grouped spellings in reference docs, flat wedge spellings in quickstart, and no bulk deprecation.** Maintain the mapping table in `05-simplification.md:163-230`. | Both spellings dispatch today; misleadingly calling either deprecated would create documentation debt. | Low | Low | High |
| C5 | **Qualify colliding vocabulary everywhere:** pipeline formula vs Beads formula vs routing formula; plugin vs client adapter; host session vs ACP session vs session document; act/stop/stage/human gate; dep-plane wait vs mesh-thread wait. | Collision register verified in `04-conceptual-model.md:155-169`; three formula families are real code concepts, not just prose drift. | Low-Medium | Low | High |
| C6 | **Add `bro fleet perf` as canonical for hook latency rollup; keep `telemetry` as alias.** Move or document `providers` under a coherent fleet/model plane rather than `self`. | `telemetry` is currently an alias-like surface into `hooks perf`; `providers` is grouped under `self` even though it is not self-correction (`05-simplification.md:70-92`, `156-161`). | Low-Medium | Low | High |
| C7 | **Draw the `msg` vs `notify --to` boundary.** `msg` for targeted session delivery; `notify` for broadcast/low-level mailbox/event writes. Warn only after generated clients/skills compatibility is checked. | Source explicitly says unresolved targeted delivery falls back to the same mailbox vocabulary as `notify --to` (`05-simplification.md:76-86`). | Low-Medium | Low | High |

## 4. Architectural work

Architectural work should simplify the dependable core without ripping out mechanisms that currently provide dogfooding value. The recommended posture is **narrow kernel + optional extras**, not deletion of every advanced feature.

| ID | Target proposal | Rationale and evidence | Effort | Risk | Reversibility |
| --- | --- | --- | --- | --- | --- |
| A1 | **Define and package a narrow kernel:** `act`, `debt`, hooks, `mode`, `goal`, `archive`, `ship` fast path, minimal `next`/facade contracts. Make fleet/serve UI/loop/convoy/router/mesh/ACP/full ship pipeline optional extras with explicit maturity. | Ecosystem audit T1 (`03-ecosystem.md:319-331`); current CLI makes a user who wants only the review gate pay the conceptual/package cost of the whole system (`03-ecosystem.md:240-244`). | High | High — package splitting can break imports, plugin loading, and dogfood automation | Medium — can begin as build packaging/lazy loading before source moves |
| A2 | **Turn `act`/`debt` into a versioned cross-transport contract.** Same evaluator exposed through CLI JSON, hooks, optional MCP/Action wrappers; schema-first compatibility tests. | T3 in `03-ecosystem.md:337-346`; transport matters less than the stable state/verdict contract. | Medium | Medium | High if additive/versioned |
| A3 | **Collapse duplicated task/workflow semantics onto upstream Beads where equivalent.** Keep `TaskStore` facade, spawning policy, act/debt integration, and evidence; avoid maintaining parallel formulas/molecules/gates/memory semantics. | Beads now owns dependency graphs, atomic claims, memory, sync, formulas, molecules, and gates; bro currently wraps but also layers overlapping convoy/loop semantics (`03-ecosystem.md:139-145`, `259-268`). | High | High — Beads is evolving and migration may lose bro-specific policy | Medium-Low for semantic migration; low-risk first step is conformance tests against real `bd` |
| A4 | **Delegate fleet visibility/process control to existing execution planes.** Treat Herdr/Gas City/CAO/Detent/Pane-style systems as first-class backends; keep bro as normalized workflow state and policy facade. Do not grow a competing terminal multiplexer/dashboard. | Fleet/control-plane category is crowded (`03-ecosystem.md:135-145`); bro already has Herdr/Gas City connectors (`packages/cli/src/agent-connectors.ts`; `03-ecosystem.md:348-352`). | High | High — backend behavior and liveness semantics differ | Medium — connectors are reversible, but removing native runtime would not be |
| A5 | **Share recovery/admission primitives internally across loop/convoy/pipeline only after a dedicated design.** Do not force one user-visible execution model. | Loop, convoy, and pipeline have different state ownership and semantics, so surface collapsing would be wrong (`05-simplification.md:100-112`); internal duplication of recovery/admission policy is a real long-term cost. | Very High | High | Low-Medium — internal refactor risk |
| A6 | **Narrow `serve` to a stable loopback API/read model.** Do not invest in bro-specific rich fleet UI; export state to external visibility planes. | Loopback security design is sound (`packages/cli/src/commands/serve.ts:1-24`), but UI/visibility competition is crowded and moving faster (`03-ecosystem.md:203-208`, `263-265`). | Medium-High | Medium | High if API remains; UI removal is less reversible |
| A7 | **Consolidate long-running service surfaces only after process ownership design.** Possible future grouping of facade serve/provider/MCP/bus, preserving aliases. | `provider` vs `providers` and multiple service surfaces create confusion, but process lifecycles/discovery differ (`05-simplification.md:88-92`, `301-303`). | High | Medium | Medium |

### Explicit architectural disagreement

The owner spec reportedly assigns BRO broker/orchestrator ownership of claims, spawn policy, retry, reconciliation, and admission around Gas City (`specs/BRO-17-core.spec.md:27324-27347`, discussed in `03-ecosystem.md:348-352`). This audit disagrees with making that scheduler/control-plane role a growth area unless measurements show bro's composition is materially cheaper or more reliable than existing execution planes. The recommended integrator position is a **Target proposal**, not a claim about owner intent.

## 5. Reliability improvements

These are correctness/evidence improvements rather than new user-facing capability.

| ID | Target proposal | Rationale and evidence | Effort | Risk | Reversibility |
| --- | --- | --- | --- | --- | --- |
| R1 | **Add recursive-delegation containment:** depth budget, ancestor-cycle detection, and clear provenance chain limits for `delegate --detach`; expose config and refuse loudly at spawn admission. | Verified gap: nested delegation is possible and provenance exists, but no dedicated depth/cycle guard was found; global caps are indirect (`02-architecture.md:228-230`). | Medium | Medium — accidental false positives can block legitimate chains | High — additive guard with config escape hatch |
| R2 | **Contract-test every deprecation and warning target.** Machine-readable CLI contracts should assert that advised commands exist, flags parse, and selected semantics match documentation; unknown flags must not be silently ignored in migration-critical commands. | `--rig` demonstrates a worse-than-no-deprecation failure mode (`05-simplification.md:38-44`). | Low-Medium | Low | High |
| R3 | **Host-hook conformance fixture matrix.** For each supported host, test payload shape, block semantics, timeout behavior, fail-open path, and context size/latency budget. Document differences rather than promising uniform enforcement. | Static source proves what bro emits, not how each host enforces it (`02-architecture.md:638-641`; `07-product-story.md:723-730`). | Medium-High | Medium — host drift makes tests brittle | High |
| R4 | **Narrow-install and degraded-backend smoke tests.** Verify the wedge path when only `gh` exists, when `bd` is absent, when no provider is configured, and when optional extras are not installed. | Current packaging mismatch means wedge positioning is aspirational (`03-ecosystem.md:240-244`). | Medium | Medium | High |
| R5 | **Independent benchmark acceptance gates before claims.** Oracle pass, empty fail, sabotage fail, no future git objects/PR oracle leakage, missing telemetry remains null, deliberate bro crash does not break analysis. | Acceptance criteria defined in `06-arena.md:240-253`; current arena has future-history leakage and oracle-reference hazards (`06-arena.md:45-58`). | Medium | Medium | High |
| R6 | **Measure review-debt quality and export canonical follow-ups.** Track debt closed per merged PR, recurrence, false-positive rate, and human intervention; export canonical debt into Beads/GitHub issues while preserving evidence links. | Debt is potentially differentiated, but the ledger is machine-local and must not become another silo (`03-ecosystem.md:50`, `259-262`; `packages/debt/src/store.ts:28-33`). | Medium | Medium | High if additive |
| R7 | **Tighten external plugin trust/config diagnostics.** Inventory-level evidence says config-loaded external plugins join the same registry, but trust/supply-chain validation was not deeply audited (`02-architecture.md:638-645`). | External plugins are executable code in the CLI trust boundary. | Medium-High | Medium | High if warnings/provenance are additive |

## 6. Experiments — explicitly not commitments

These should remain isolated, measured, and reversible. Success criteria must be defined before expansion.

| ID | Experimental idea | Evidence basis and success criterion | Effort | Risk | Reversibility |
| --- | --- | --- | --- | --- | --- |
| E1 | **Outcome-joined routing.** Join route decisions to merge outcome, act rounds, cost, threads, debt recurrence, and human intervention. Compare against static table, cheapest feasible lane, random choice, and no routing. | Owner frame says formulas are baseline and model-driven routing is experiment. Router spec admits no outcome memory/measurement (`03-ecosystem.md:56`, `354-368`; `specs/BRO-17-core.spec.md:2624-2641`). Success = statistically credible cost/reliability win; otherwise delete/stay shadow. | High | High — model calls can cost more than they save | High while shadow-mode; low once enforce-mode adoption occurs |
| E2 | **ACP policy sidecar standard.** Generalize the verified ACP interception seam into a protocol any control plane can implement. | Potentially differentiated but dependent on ACP adoption/remote maturity (`03-ecosystem.md:54`, `295-299`). Success = two independent ACP agents/clients interoperate without bro-specific patches. | Medium-High | Medium | High |
| E3 | **Reflection transfer evaluation.** Test whether wtf/learn/drill artifacts reduce recurrence on held-out near-neighbor tasks, against bare and plain-notes controls. | Stored lessons are not effectiveness (`03-ecosystem.md:221-225`; `06-arena.md:216-226`). Success = objective recurrence reduction at acceptable cost. | Medium-High | Medium | High |
| E4 | **Evidence attestations.** Explore signed provenance/attestation for ship proof bundles using existing supply-chain standards. | Speculative demand; no ecosystem evidence in audit proves need (`03-ecosystem.md:386-393`). Success = external consumer can verify provenance without custom bro code. | Medium | Medium | High |
| E5 | **Shared destructive-command guard corpus.** Reuse/compare rules across bro/gstack/ECC-style guards and report true/false positives rather than rule count. | Generic guards are commoditized; differentiation should be correctness/latency (`03-ecosystem.md:192-195`, `386-393`). Requires license review. | Medium | Low-Medium | High |
| E6 | **EOS-style collision locks / negative memory.** Evaluate whether file-scope reservations add measurable value over Beads dependencies and git worktree isolation. | Interesting conceptual overlap but unproven (`03-ecosystem.md:131`, `386-393`). Success = reduced duplicate/abandoned work in paired trials. | Medium | Medium | High |

## 7. What bro should **not** become

These anti-goals are grounded in the mission frame and audit evidence. They should be written into product/docs review criteria.

1. **Not a mandatory central intelligence.** The mission frame is companion, not boss. A user should get value from `act`/`debt`/hooks in one ordinary session without daemon, fleet, mesh, router, or a cloud control plane. Supervisor-shaped runtimes may remain optional power tools, but they must not become the required product.
2. **Not a rebuild-of-everything.** Do not rebuild Beads task/DAG storage, git worktrees, review hosts, CI engines, terminal multiplexers, dashboard control planes, benchmark frameworks, model gateways, tracing backends, or host-native hook/plugin systems. Facades should integrate; plugins should implement; upstream owners should own their domains (`02-architecture.md:584-598`).
3. **Not a prompt-only “brain” or skill-count competition.** Skills are policy/instructions, not enforcement (`02-architecture.md:164-175`). Fifty-one skills are a maintenance/token surface, not proof of intelligence (`01-inventory.md:200-257`; `05-simplification.md:267-285`).
4. **Not a model-routing product before measurement.** Static lanes, budgets, and admission control are legitimate deterministic mechanisms. Judge-per-task/model-driven routing remains experimental until it beats simpler baselines on measured cost/reliability.
5. **Not a generic pipeline or CI platform.** Pipeline formulas are implemented baseline substrate and the write-ahead runner is strong internal machinery, but Dagger/gh-aw/GitHub Actions already own broader delivery execution (`03-ecosystem.md:147-153`). “Working” in the owner doctrine remains unproven end-to-end by this audit. Bro should compose evidence, not become a general CI system.
6. **Not a fleet dashboard or terminal multiplexer.** Herdr, OpenCode server, Multica, amux, Pane, Ovis, Shipyard, Gas Town, CAO, and Detent crowd that category (`03-ecosystem.md:135-145`). Bro should emit normalized state and consume liveness.
7. **Not a sandbox or security boundary.** Hook blocks and merge refusals work only where bro mediates the operation or the host honors the contract; direct `git`/`gh`/provider CLI use bypasses it (`02-architecture.md:335`).
8. **Not another opaque state silo.** Beads/review hosts/git are systems of record. Machine-local artifacts such as `.agents/review-debt/` are evidence ledgers and should be exportable, inspectable, and honest about ownership.
9. **Not premium-model equivalence or guaranteed reliability.** No audited evidence supports lower cost, higher success, recurrence reduction, or inexpensive-model equivalence. Product copy must not imply them.
10. **Not a monolithic mandatory feature iceberg.** The owner's wedge says no fleet/gateway is required, but the current CLI source/package architecture carries 36 internal package dependencies and publishes a broad bundled feature set (`packages/cli/package.json:93-134`; `scripts/pack-cli.ts:1-10`). Architecture should catch up to that claim rather than expanding it. The internal dependency count is a monorepo complexity measure, not proof that users install 36 separate npm packages.

## 8. Recommended sequencing and decision gates

### Phase 0 — correctness and truth in labeling

Complete P0 items: daemon `--rig` correctness, product-story rewrite, duplicate/hidden command cleanup, stale documentation fixes. Exit criteria:

- every deprecation target is implemented or removed;
- quickstart uses only verified commands and states exact exit/artifact meaning;
- advanced/experimental features are visibly labelled;
- no page claims cost/reliability/learning benefits.

### Phase 1 — wedge contract and measurement harness

Complete the portable act/debt schema work and the Harbor pilot skeleton. Exit criteria:

- schema-versioned `act`/`debt` JSON passes golden fixtures;
- at least one host hook conformance suite exists;
- oracle pass / empty fail / sabotage fail controls pass;
- one small paired pilot produces a report with missing data represented as missing.

Do not use the first small pilot as proof of superiority. Use it to validate the measurement pipeline and identify harness bugs.

### Phase 2 — narrow packaging and containment

If Phase 0/1 confirm the wedge is useful, start packaging separation and recursive-delegation containment. Exit criteria:

- wedge install smoke test passes without optional fleet/router/mesh packages or with them lazily absent;
- documented degraded behavior is correct;
- recursive delegation has explicit depth/cycle policy;
- dogfooding workflows using loop/daemon still run through compatibility aliases or opt-in extras.

### Phase 3 — reuse and convergence, informed by evidence

Only then evaluate larger migrations: collapse workflow semantics onto Beads, delegate fleet process control, narrow serve UI, share recovery primitives. Exit criteria are comparative, not aesthetic:

- no loss of act/debt/ship dogfooding capability;
- fewer bro-owned semantics without loss of deterministic recovery;
- external backend integration passes conformance tests;
- measured operational cost or maintenance burden improves.

### Standing decision gates

- **Do not expand router enforce mode** until outcome-joined measurements beat static/cheap baselines.
- **Do not remove loop/convoy/fleet outright** while owner dogfooding depends on them; optionalize and converge instead.
- **Do not mass-deprecate flat spellings**; owner policy and compatibility evidence point the other way.
- **Do not rewrite brose/brotocol/session stores** without demonstrated equivalence; simplification audit found insufficient evidence for immediate rewrite (`05-simplification.md:316-320`).
- **Do not merge transport planes merely because names overlap** (`notify`/`msg`/`bus`/`sinks`); clarify boundaries first.

## 9. Success measures

Roadmap success should be observable without marketing language:

1. A new user can reach a truthful `act`/`debt` outcome in five minutes without learning fleet/router/mesh/pipeline vocabulary.
2. `bro doctor` accurately reports which wedge commands are available under the current backends.
3. Every documented deprecation target executes and has a regression test.
4. The wedge install has a measurably smaller mandatory install/runtime surface than the current monolithic CLI (bytes, external dependencies, loaded modules, and required services), not merely fewer source-manifest dependency entries.
5. Paired trials report success, cost, tokens, wall time, act rounds, interventions, and missing-data counts; unknown remains null.
6. Recursive delegation cannot create unbounded cycles without explicit operator configuration.
7. Core docs never describe owner intent or experiments as verified behavior.

## 10. Open gaps this roadmap does not close

- No end-to-end runtime validation of the CLI was performed in the audit checkout.
- Host-by-host hook behavior remains unverified beyond static wiring.
- Mesh/federation and external-plugin security were not deeply audited.
- Real usage telemetry is absent; command deprecation priority is inferred from architecture, not measured usage.
- The exact owner appetite for narrowing fleet/orchestration is unknown; this roadmap explicitly favors the integrator/companion interpretation.
