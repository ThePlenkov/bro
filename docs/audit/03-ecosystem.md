# 03 — Ecosystem audit: bro in the December 2026 agent toolchain

- **bro commit audited:** `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`
- **Source checkout:** `/tmp/bro-audit` (read-only; no commits or pushes made)
- **Ecosystem snapshot:** 2026-12-12 UTC
- **Method:** static source reading for bro; primary documentation, READMEs, and GitHub repository metadata for external systems. External features below are **documented**, not independently executed. GitHub stars are an attention proxy only, not evidence of correctness. DeepWiki was rate-limited (`HTTP 429`), so primary docs and repository sources were used instead.
- **Epistemic key:**
  - **[As-Is]** verified in bro source at the audit commit by reading implementation entry points. This is still static verification; no end-to-end runs were performed.
  - **[Intent]** owner-stated positioning, design, or aspiration in README/specs. Not proof of runtime behavior.
  - **[Target]** this audit's proposal.
  - **[Experiment]** plausible but unproven idea; requires measurement before adoption.

## Executive verdict

The agent ecosystem caught up to large parts of bro's surface in 2026. Skills, lifecycle hooks, subagents, plugin distribution, worktree isolation, background sessions, cloud handoff, model routing, task boards, and fleet dashboards are now native features of Claude Code, Codex, OpenCode, Cursor/Grok Build, Devin, Copilot, or dedicated control planes. Bro cannot credibly claim those layers as differentiators.

The durable wedge is narrower and more boring — and stronger for it: **portable deterministic lifecycle closure around real repository state**. The core worth defending is:

1. a machine-readable PR/review gate (`act`),
2. a review-debt ledger that survives the merge (`debt`),
3. proof/evidence artifacts tied to the exact landed commit (`ship`),
4. thin hooks that put deterministic state in front of whatever agent is running,
5. facades over existing task/review/agent backends rather than replacement backends.

That aligns with the owner's own stated wedge in `README.md:12-14`: start with `task → agent → PR → gate → debt`, make the review gate and debt ledger portable, and treat fleet/convoy/loop as optional. The rest of the repository does not yet live within that discipline. At the audit commit the CLI source manifest declares 36 internal `@broject/*` dependencies (`packages/cli/package.json:93-134`) and the checkout contains about 1,394 TypeScript files, 533 test files, 21 MB under `packages/`, 1.1 MB under `skills/`, and 3.1 MB under `specs/` (measured in this audit with `find`/`du`). This count is monorepo complexity, not the published npm dependency count: the publish path strips workspace `@broject/*` dependencies because tsdown bundles them into `dist` (`scripts/pack-cli.ts:1-10`; `.github/workflows/publish.yml:162-174`). The mismatch is therefore the monolithic feature/code/concept surface and bundle payload, not a proven 36-package end-user install. That is still not the shape of a lightweight companion.

**Bottom line:** keep and harden `act`, `debt`, narrow evidence capture, connector/facade contracts, and fail-open hook mechanics. Reuse Beads for task/molecule/gate state. Integrate with Herdr/Gas City/CAO/Detent/Pane-style execution and visibility planes instead of expanding bro's own fleet runtime. Treat the ACP interception edge as a promising experiment. Stop investing in model-driven routing until bro has outcome measurements; the owner's own router spec says the needed measurements do not exist (`specs/BRO-17-core.spec.md:2631-2638`).

---

## 0.1 Epistemic separation summary

- **[As-Is] verified in source:** capability facades and the Beads connector (`packages/core/src/connectors.ts`); the PR status/gate/thread commands (`packages/cli/src/commands/act.ts`); debt collection (`packages/cli/src/commands/debt.ts`); the ship fast path and intent pipeline entry points (`packages/cli/src/commands/ship.ts`, `packages/cli/src/commands/ship-intent.ts`); the loopback serve plane (`packages/cli/src/commands/serve.ts`); hook mechanics and the fail-open shell wrapper (`packages/cli/src/commands/hooks.ts`, `hooks/run.sh`); the ACP proxy seam (`packages/cli/src/commands/acp.ts`); molecule loading/claim delegation to `bd` (`packages/convoy/src/molecule.ts`); the fail-closed archive verdict (`packages/cli/src/commands/archive.ts`).
- **[Intent] owner-stated, not independently proven here:** “skills are instructions — bro is the brain” (`README.md:8`); the wedge positioning (`README.md:12-14`); dogfooding as evidence of effectiveness (`README.md:72-74`); router ambitions and the claimed uniqueness of outcome signals (`specs/BRO-17-core.spec.md:2226-2229`).
- **[Target] audit proposals:** section 7's narrow kernel, upstream-Beads collapse, portable `act` contract, delegated fleet visibility, measured routing, host-native hooks, and aggressive onboarding reduction.
- **[Experiment] unproven ideas:** section 8's ACP policy sidecar, outcome-joined routing, evidence attestations, shared guard corpus, and collision-lock evaluation.

External-system statements are labeled “documented” because they come from official docs/READMEs. They are not [As-Is] verification; this audit did not run those systems.

---

## 1. Verified bro capability inventory and immediate ecosystem verdict

This table is the basis for the later build/reuse/integrate/remove assessment.

| bro capability             | verified implementation / owner claim                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | nearest ecosystem overlap                                                                                                                                                                                                                          | preliminary verdict                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Beads-backed task tracking | **[As-Is]** `packages/core/src/connectors.ts:1-22` defines connectors as optional capability facades; `FacadeMap` includes `tasks`, `reviews`, `judge`, `events`, etc. at `packages/core/src/connectors.ts:86-117`; the Beads connector implementation starts at `packages/core/src/connectors.ts:451-475`. `bro next` delegates queue state to `bd`, filters/scopes project prefixes, and atomically claims (`packages/cli/src/commands/next.ts:1-24`, `packages/cli/src/commands/next.ts:71-85`).                                                                      | Beads now owns dependency graphs, atomic claims, memory, sync, formulas, molecules, and gates natively.                                                                                                                                            | **Reuse.** Bro should be a thin scheduler/work-order renderer over `bd`, not a second task system.                                                                 |
| `act` review-gate loop     | **[As-Is]** `packages/cli/src/commands/act.ts:1-13` defines status/annotations/merge/threads as mechanics; `cmdStatus` fetches PR state, evaluates the exit gate, and fails nonzero when not green (`packages/cli/src/commands/act.ts:72-112`). Unresolved threads are exposed as TSV (`packages/cli/src/commands/act.ts:119-133`). Judge integration is currently shadow-only and fail-open (`packages/cli/src/commands/act.ts:167-213`).                                                                                                                               | Codex/Copilot review, gh-aw safe outputs, gstack review panels, Detent gates, Beads `gh:pr`/`gh:run` gates. None scanned exactly combines unresolved-thread state + merge gating + post-merge debt across hosts, but parts are converging.         | **Build the gate engine; integrate review producers.** This is bro's strongest defensible core.                                                                    |
| Review-debt ledger         | **[As-Is]** `packages/cli/src/commands/debt.ts:1-8` exposes collect/status/next/update/triage/watch; collection includes `review-threads` and refreshes the ledger (`packages/cli/src/commands/debt.ts:71-83`).                                                                                                                                                                                                                                                                                                                                                          | Beads can store follow-up issues, but I found no documented upstream feature that specifically harvests unresolved review threads from merged PRs into a ledger. gstack and gh-aw automate review/CI but are not the same ledger.                  | **Build.** Potentially differentiated. Must be measured and exported into Beads/GitHub rather than becoming another silo.                                          |
| `ship` pipeline/formula    | **[As-Is]** `bro ship <PR>` composes merge and post-merge evidence; proof is written to `<git-common>/bro/ship/<run>/evidence.json`, and unknown is never green (`packages/cli/src/commands/ship.ts:1-9`). The intent path mints one pipeline run under `formulas/ship.pipeline.toml` (`packages/cli/src/commands/ship-intent.ts:1-7`). The formula itself defines interview/spec/incept/triage/develop/evidence/capture (`formulas/ship.pipeline.toml:1-8`, `formulas/ship.pipeline.toml:11-47`).                                                                       | Beads formulas/molecules/gates now model multi-step workflows; Dagger models programmable verifiable pipelines; gh-aw models agentic repository automation.                                                                                        | **Split.** Build evidence/proof semantics; reuse Beads for workflow state and consider Dagger/gh-aw for execution/verification.                                    |
| Fleet/serve planes         | **[As-Is]** `bro serve` is a loopback-only HTTP/JSON facade host with bearer token in mode-0600 `serve.json`; it exposes fleet UI, snapshot, agents board, queue, plane catalog, spawn endpoints, provider plane, and native ACP transport (`packages/cli/src/commands/serve.ts:1-24`, `packages/cli/src/commands/serve.ts:27-111`). Agent connectors already exist for native/tmux/Docker/Copilot/Devin/Gas City/Herdr (`packages/cli/src/agent-connectors.ts:1-14`).                                                                                                   | Herdr, CAO, Detent, Gas Town, Pane, Ovis, Shipyard, Multica, amux, Emdash, agentbox, iCode Workbench. This is a crowded control-plane market.                                                                                                      | **Integrate; remove duplicated runtime/UI ambition.** Keep a read model/facade if needed; do not compete as a terminal multiplexer or fleet dashboard.             |
| Hooks + guards             | **[As-Is]** `bro hooks` reads lifecycle event JSON on stdin and prints hook control JSON; it supports session rehydration, prompt probes, pre-tool guard verdicts, post-tool nudges, stop-gate contributions, permission auto-approval, with fail-open connector probes (`packages/cli/src/commands/hooks.ts:1-54`). `hooks/run.sh` has an explicit fail-open shell boundary and watchdog (`hooks/run.sh:1-17`, `28`, `69-76`). Guard contracts are exported from `packages/guard/src/index.ts`.                                                                         | Claude, Codex, OpenCode, Cursor, and Devin all have native hook/plugin systems now. gstack has a destructive-command guard; ECC has hooks/rules/memory/AgentShield.                                                                                | **Build the deterministic policy engine, integrate it as native hooks.** Do not maintain a parallel hook framework or duplicate generic destructive-command rules. |
| ACP proxy edge             | **[As-Is]** `bro acp proxy -- <agent cmd>` forwards ACP traffic while arming the same session/prompt/tool/stop/permission seam used by `bro hooks`; it does so in-process and keyed on the session cwd (`packages/cli/src/commands/acp.ts:1-24`).                                                                                                                                                                                                                                                                                                                        | ACP itself standardizes editor↔agent communication, but its docs still say full remote-agent support is a work in progress. I found only small/generic ACP protocol bridges in GitHub search, not a documented cross-agent policy-injection proxy. | **Experiment / selective build.** This may be genuinely differentiated, but adoption and remote-protocol maturity are uncertain. Do not make it core onboarding.   |
| Loop/convoy molecules      | **[As-Is]** `bro loop` claims the top ready bead, creates a sibling worktree, spawns a configured provider, drives the act gate, retries review threads up to `loop.fixRounds`, closes the bead, and repeats (`packages/cli/src/commands/loop.ts:1-9`, `packages/cli/src/commands/loop.ts:20-37`). `bro convoy` loads molecule DAGs through `bd mol show`, classifies human/gate steps, resolves step state, and uses `bd`'s atomic claim (`packages/convoy/src/molecule.ts:16-24`, `packages/convoy/src/molecule.ts:52-56`, `packages/convoy/src/molecule.ts:167-174`). | Beads now natively defines formulas, molecules, parallel ready execution, human/timer/GitHub/CI gates, and `bd ready --mol`; Gas Town has convoys/molecules/refinery/scheduler; Detent and CAO orchestrate workers.                                | **Reuse upstream; remove most duplication.** Keep only thin orchestration if it provides a missing deterministic owner-approved loop.                              |
| Router                     | **[As-Is]** `bro router` wraps `@broject/brouter` and mounts router plugins/client adapters; `spawn-decide` reads local config/journal (`packages/cli/src/commands/router.ts:1-21`). **[Intent]** the spec explicitly says the router currently pays a judge per task, has no outcome memory, no measurement, and duplicates a routing plane (`specs/BRO-17-core.spec.md:2624-2641`).                                                                                                                                                                                    | Devin Adaptive/Fusion, gh-aw router/economy, CAO's launch-decision model, LLM gateways such as Bifrost/LiteLLM/Portkey.                                                                                                                            | **Remove or quarantine as experiment.** Keep deterministic lane tables; do not expand model routing until outcomes are measured.                                   |
| Archive/session management | **[As-Is]** `bro archive` bases retention on git/worktree/upstream/PR/session-liveness state and every verification leg fails closed because the downstream assertion is deletion (`packages/cli/src/commands/archive.ts:1-15`, `packages/cli/src/commands/archive.ts:60-75`).                                                                                                                                                                                                                                                                                           | Claude/Codex/Devin/Copilot have session resume/handoff/cloud persistence; Herdr has detailed restore/handoff semantics.                                                                                                                            | **Build narrow retention verification; integrate runtime session state.** Do not build general session management.                                                 |
| Reflection/learning        | **[Intent]** README lists `drill`, `wtf`/`retrospect`, and `learn` as self-reflection commands (`README.md:76-80`). I did not audit those implementations deeply in this section.                                                                                                                                                                                                                                                                                                                                                                                        | Beads `bd remember`, CAO memory/self-learning, ECC memory/instincts, coding.sh failure-to-evals, agent-native memory.                                                                                                                              | **Integrate/reuse.** A reflection store is not differentiated unless its trigger quality is measured.                                                              |
| Benchmark/evaluation       | **[As-Is]** the arena harness currently clones a pinned checkout and writes a ledger, but most important metrics are nullable and are emitted as `null`; cost/token/tool/act-round measurements are placeholders (`packages/cli/src/benchmark/arena.ts:94-123`). The benchmark README says bare `run` refuses to fabricate measurements because paired execution “lands with the external arena harness” (`dogfood/benchmark/README.md:18-36`).                                                                                                                          | Harbor, Terminal-Bench, NVIDIA SkillEvaluator, coding.sh, Promptfoo, DeepEval, Inspect AI.                                                                                                                                                         | **Reuse external evaluators immediately.** The central bro hypothesis is currently unmeasured.                                                                     |

**Implementation-quality caveat:** the overlap critique is not a claim that bro's orchestration is naïve. The architecture evidence shows write-ahead pipeline journaling, cautious recheck rather than blind retry, spawn rollback, provider walls, and convoy infrastructure circuit breakers (`packages/pipeline/src/runner.ts:1376-1461`; `packages/cli/src/agent-connectors/core.ts:3273-3367`; `packages/rig/src/policies/convoy.ts:146-190`, `348-410`). The problem is strategic duplication and unproven differentiation, not absence of engineering rigor.

---

## 2. Ecosystem state in December 2026

### 2.1 Attention/activity snapshot

The following repositories were found through the assigned list plus GitHub search for active agent control planes, worktree orchestration, and cross-harness skill systems. Stars are included only to show ecosystem attention; they do not validate implementation quality. Metadata was collected through the GitHub API on 2026-12-12 UTC.

| system                           |   stars | last push observed | one-line documented position                                                             |
| -------------------------------- | ------: | ------------------ | ---------------------------------------------------------------------------------------- |
| `affaan-m/ECC`                   | 321,823 | 2026-12-10         | plan→test→implement→review→verify→remember→improve harness with many agents/skills/hooks |
| `obra/superpowers`               | 336,870 | 2026-12-12         | composable software-development methodology and skills for many coding agents            |
| `garrytan/gstack`                | 143,771 | 2026-12-12         | review/guard/evidence system that publicly evaluates itself and deletes losing skills    |
| `colbymchenry/codegraph`         |  80,117 | 2026-12-12         | local semantic code graph/context layer for many agents                                  |
| `multica-ai/multica`             |  60,248 | 2026-12-12         | shared team workspace/board for coding agents on user-controlled runtimes                |
| `anomalyco/opencode`             | 232,661 | 2026-12-12         | open-source coding agent with agents/plugins/server/policies                             |
| `anthropics/claude-code`         | 159,086 | 2026-12-12         | terminal coding agent with skills/hooks/subagents/background sessions                    |
| `openai/codex`                   | 138,093 | 2026-12-12         | terminal/cloud coding agent with skills/hooks/subagents                                  |
| `gastownhall/gastown`            |  19,085 | 2026-11-14         | multi-agent workspace/orchestration over Beads with convoys/molecules/refinery           |
| `dagger/dagger`                  |  16,692 | 2026-12-12         | programmable local-first containerized software delivery engine                          |
| `gastownhall/beads`              |  29,606 | 2026-12-12         | Dolt-backed distributed graph issue/memory system for agents                             |
| `promptfoo/promptfoo`            |  28,298 | 2026-12-12         | LLM app evaluation/red-teaming CLI and CI library                                        |
| `confident-ai/deepeval`          |  20,212 | 2026-12-12         | pytest-like LLM/agent evaluation framework                                               |
| `herdrdev/herdr`                 |  55,289 | 2026-12-05         | Rust terminal/runtime/control plane for coding agents                                    |
| `wshobson/agents`                |  43,515 | 2026-12-12         | cross-harness plugins/agents/skills/commands generated from Markdown                     |
| `harbor-framework/harbor`        |   7,985 | 2026-12-12         | framework for evaluating arbitrary agents in benchmark environments                      |
| `Louis-CFM/coucou`               |   7,667 | 2026-12-12         | ambient approval/monitoring companion for coding agents                                  |
| `langwatch/langwatch`            |   5,075 | 2026-12-12         | coding-agent observability, cost/PR, evals, routing, budgets, governance                 |
| `NVIDIA/SkillEvaluator`          |   4,951 | 2026-12-11         | multi-tier skill/plugin validation and live agent-lift evaluation                        |
| `awslabs/cli-agent-orchestrator` |   1,954 | 2026-12-12         | supervisor/worker orchestrator over provider CLI terminal sessions                       |
| `jackulau/coding.sh`             |     371 | 2026-12-12         | local-first agent observability, cost capture, failure-to-evals, paired experiments      |
| `generalaction/emdash`           |   6,372 | 2026-12-11         | open-source desktop app for parallel agents in isolated worktrees                        |
| `github/gh-aw`                   |   5,827 | 2026-12-12         | compile Markdown agentic workflows into constrained GitHub Actions                       |
| `ovis-sh/ovis`                   |   2,399 | 2026-12-12         | remote/mobile visibility and control for running agents                                  |
| `mixpeek/amux`                   |     590 | 2026-12-12         | shared task board and agent control plane with local/cloud/mobile surfaces               |
| `savannahfeder/agentbox`         |     491 | 2026-12-08         | desktop GUI for dozens of Claude/Codex agents in worktrees                               |
| `greenfield-inc/Pane`            |     729 | 2026-12-12         | workspace/agent app with cross-machine control and interop commands                      |
| `icodehq/icode-workbench`        |     256 | 2026-12-12         | cross-platform fleet/workbench with terminals, worktrees, review in place                |
| `cosscom/shipyard`               |     335 | 2026-11-02         | daemon for worktrees/terminals/agents/dev-servers/automations                            |
| `novaspivack/eos`                |     174 | 2026-12-12         | Git-native memory/locks/receipts/control-plane layer across agent tools                  |
| `digitaldrywood/detent`          |      20 | 2026-12-12         | issue-board→agent→gate→serialized-landing workflow on owned machines                     |

The important discovery is not any one project. It is the **category density**: multiple independent teams are building the same broad combination bro is building — shared state, cross-agent boards, worktree isolation, approval visibility, lifecycle hooks, deterministic guards, workflow gates, evidence packets, and usage/cost recovery. Bro's breadth is therefore not scarce. Accuracy, reliability, and measured cost reduction would be scarce.

### 2.2 Agent hosts/harnesses

Legend: “documented” means present in official docs/READMEs as of 2026-12-12; it does not mean independently tested here.

| system                          | skills + hooks                                                                                                                                                                    | delegation + visibility                                                                                                                                                                                                                                                                                       | state + workflow enforcement                                                                           | cost + reflection                                                                                                                                                                     | portability + onboarding                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Claude Code**                 | Agent Skills use progressive disclosure; hooks can be shell commands, HTTP endpoints, MCP calls, LLM prompts, or subagents across many lifecycle events.                          | Subagents have independent context/prompt/tools/model permissions; `claude agents` gives one screen for background sessions; experimental teams add shared task lists and teammate messaging.                                                                                                                 | Hooks can block/approve tool calls and stop events; teams add shared task state.                       | `/usage` exposes local token/cost estimates; subagents consume the same plan; teams are explicitly high-token-cost.                                                                   | Strong CLI/Desktop ecosystem; best inside Anthropic/Claude ecosystem.                            |
| **OpenAI Codex**                | Uses the open Agent Skills standard; plugins distribute skills/connectors; hooks are trusted scripts/MCP tools across lifecycle events.                                           | Custom subagents run in parallel; `/subagents` inspects threads; cloud tasks continue while the local computer sleeps and can open PRs.                                                                                                                                                                       | Approvals/sandboxing, hooks, cloud environments, GitHub code review.                                   | Docs warn subagents increase token use; cloud is convenient but vendor-bound.                                                                                                         | CLI, cloud, IDE/mobile surfaces, npm/install script/Homebrew.                                    |
| **OpenCode**                    | Markdown/JSONC agents, commands, plugins, and a policy system.                                                                                                                    | Background child subagents report to parents; server API exposes sessions, agents, skills, worktrees, PTYs, usage; desktop/web/TUI surfaces.                                                                                                                                                                  | Policies are binary allow/deny, only tighten, and cover providers/tools/plugins/skills/server pairing. | Can use existing providers/subscriptions; server exposes usage.                                                                                                                       | Open-source, cross-platform, broad model/provider support; strong CLI portability.               |
| **Cursor / Grok Build**         | Plugins bundle rules, skills, agents, commands, MCP servers, and hooks; the current docs index has dedicated Plugins, Skills, Hooks, plugin-manifest, and third-party-hook pages. | The docs overview says the terminal agent can plan/build with two subagents; the index lists multi-agent and background-agent pages, and the Agents Window/editor expose plan/build/review flows. Direct text fetches of those pages returned the SPA shell, so detailed semantics remain a verification gap. | Rules/hooks/plugin permissions, IDE-native review flow.                                                | Commercial model/usage cost; routing details less transparent from cited docs.                                                                                                        | Strong IDE onboarding; terminal CLI exists as `grok`, including headless/CI and ACP positioning. |
| **Devin CLI/cloud**             | `.devin/` config supports hooks, skills, agents, MCP; imports instructions/config from many other agent formats.                                                                  | Foreground/background subagents; `/handoff` packages conversation/git state into a cloud VM; reverse handoff supported.                                                                                                                                                                                       | Hooks and project config enforce workflow; cloud VM supplies execution state.                          | Adaptive routes simple tasks to cheaper models and complex tasks to capable ones; fixed self-serve token prices documented; subagent model selection and independent cost documented. | CLI + cloud + API; strong cross-agent handoff, but commercial service dependency.                |
| **GitHub Copilot coding agent** | Uses repository instructions/MCP/connectors; exact skills/hooks parity varies by surface.                                                                                         | Cloud sessions can move across web, mobile, IDE, app, and CLI with context preserved; native issue/PR/review visibility.                                                                                                                                                                                      | GitHub-native issues, PRs, Actions/cloud sandboxes, automations, memory.                               | GitHub subscription/credit model; environment choice affects speed/cost.                                                                                                              | Lowest-friction path for GitHub-centric teams; weak portability outside GitHub.                  |

**Implication:** “bro works across many agents” remains useful, but “bro gives agents skills/hooks/subagents/visibility” is no longer differentiated. Those are host-native commodities. Bro's value must be the **cross-host deterministic contract** that survives vendor changes.

### 2.3 Skill/methodology systems

| system                                   | what is documented                                                                                                                                                                                                                                                       | relevance to bro                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Superpowers** (`obra/superpowers`)     | A methodology built from composable skills: clarify intent, write spec, get chunked signoff, implementation plan, TDD/YAGNI/DRY, subagent-driven development. It advertises installation across Claude Code, Codex, Cursor, Devin, Gemini, Copilot, OpenCode and others. | Strong overlap with bro's skills/policy carrier. But it is still mostly prompt/methodology distribution, not bro's deterministic gate/ledger mechanics.                      |
| **ECC** (`affaan-m/ECC`)                 | Large harness claiming 72 agents, 328 skills, command shims, hooks, rules, memory, continuous learning, AgentShield, and capability-limited adapters across harnesses.                                                                                                   | Direct breadth competitor. Bro cannot win a count of skills/hooks. Bro can win only by being smaller, verifiable, and measurable.                                            |
| **gstack** (`garrytan/gstack`)           | Review panel, destructive-command guard, QA, ship flow, evidence-bearing PRs. Notably publishes measured planted-bug and destructive-command evaluations, including cost multipliers and negative caveats, and claims to delete skills that lose.                        | Most important methodological competitor because it publishes measurements. Bro currently does not publish equivalent paired cost/reliability evidence.                      |
| **wshobson/agents** and skill registries | Plugins/agents/skills/commands written once in Markdown and adapted across Claude/Codex/Cursor/OpenCode/Antigravity/Copilot/Pi, with validation/evals.                                                                                                                   | Confirms that cross-harness generation is commoditized. Bro should consume standards rather than own a bespoke skill-format translation layer.                               |
| **CodeGraph** (`colbymchenry/codegraph`) | Local semantic code intelligence/context layer for many agents, positioned as reducing tokens/tool calls.                                                                                                                                                                | Not a lifecycle manager, but relevant to cost. If context retrieval reduces token cost more reliably than control-plane prompting, bro should integrate rather than compete. |
| **EOS** (`novaspivack/eos`)              | Git-native memory, board state, file-scope locks, deterministic reflexes, verification receipts, negative memory, and cross-tool coordination claims.                                                                                                                    | Conceptually close to bro's “state belongs outside chat” thesis. Small/young and unverified here, but enough to invalidate broad uniqueness claims.                          |

The gstack numbers deserve explicit attention because they are the kind of evidence bro lacks: its README reports `/gstack-ship` catching 78.9% of planted bugs versus 42.2% for one plain read on Claude Opus 5.5 at roughly 2.4x cost; a destructive-command guard catching 98.1% of destructive commands in a replay with a 0.39% harmless-command prompt/block rate; and `/review` improving blocking-bug detection by 22.6 points at 8.9x cost. The same README discloses serious caveats, including home-field bias and unreliable completion in a later pilot. That is still stronger epistemically than an unmeasured control-plane claim.

### 2.4 State, orchestration, and visibility planes

| system                                                                 | documented capabilities                                                                                                                                                                                                                                                                                                                                                                            | collision with bro                                                                                                                                                 |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Beads** (`gastownhall/beads`)                                        | Dolt-backed distributed graph issue tracker; `bd ready`, atomic `bd update --claim`, memory (`bd remember`), compaction, messaging, sync through Dolt remotes, embedded/server storage, experimental HTTP backend. Current docs define formulas in TOML/JSON, molecules as executable epics, parallel ready children, `bd ready --mol`, and gates for human/timer/GitHub run/GitHub PR/bead waits. | Very high. Bro correctly chose Beads as state substrate, but now must not reimplement formulas/molecules/gates/memory around it.                                   |
| **Gas Town** (`gastownhall/gastown`)                                   | Multi-agent orchestration over Beads: Mayor/rigs/crew/polecats, hooks, convoys, formulas/molecules, refinery merge queue, escalation, scheduler, witness/deacon/dogs watchdogs, mailboxes/identities/handoffs. Claims 20–30-agent scale.                                                                                                                                                           | Direct overlap with convoy/loop/fleet/refinery. It is more opinionated and heavier, but proves the category exists.                                                |
| **Herdr** (`herdrdev/herdr`)                                           | Rust binary/runtime owning terminals; detach without stopping work; machine linking; working/blocked/idle pane state; CLI and socket API; plugins; session restore/handoff; reusable agent skill.                                                                                                                                                                                                  | Bro already has a Herdr connector. Herdr should own terminal/process visibility; bro should own workflow state fed into it.                                        |
| **AWS CAO** (`awslabs/cli-agent-orchestrator`)                         | Local `cao-server`, provider CLIs in isolated terminal sessions, supervisor tools for coordinating workers, web UI, flows/workflows, memory/self-learning, tool restrictions, remote/ephemeral agents, and a small decision model behind loopback `/v1/systemone`.                                                                                                                                 | Direct overlap with fleet/serve/router. CAO is heavier but further along as a general control plane.                                                               |
| **Detent** (`digitaldrywood/detent`)                                   | Board issues handed to agents on controlled machines; repo-committed `detent.yaml` machine contract and `WORKFLOW.md` agent contract; isolated worktrees; gates/human review; serialized landing; retries/budgets.                                                                                                                                                                                 | Almost exactly the owner wedge `task → agent → PR → gate → debt`, minus the specific review-debt ledger. This is a direct conceptual competitor despite low stars. |
| **Multica** (`multica-ai/multica`)                                     | Shared team board connecting multiple agent CLIs, agents on user-controlled runtimes, issue assignment, recurring checks, diff review, self-hosting.                                                                                                                                                                                                                                               | Competes with bro serve/fleet for team visibility and assignment.                                                                                                  |
| **amux / Pane / Ovis / Shipyard / Emdash / agentbox / iCode / Coucou** | Various combinations of parallel agents in worktrees, dashboards, real terminals, mobile approval/control, machine linking, task boards, usage-limit recovery, review inbox, and remote visibility.                                                                                                                                                                                                | The visibility/control-plane niche is crowded and moving faster than a CLI-first project can match. Bro should emit state, not build another dashboard.            |

### 2.5 CI/workflow automation engines

| system                                 | documented capabilities                                                                                                                                                                                                                                                                                                                   | relevance                                                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub Agentic Workflows (`gh aw`)** | Markdown + YAML frontmatter compiled into standard GitHub Actions; Copilot/Claude/Codex/Gemini/Pi engines; read-only sandboxed agent jobs by default; validated `safe-outputs` jobs for writes; trigger/cost controls; model routing (`router`, `economy`); hard per-run AI credit caps; OpenTelemetry spans with model/token attributes. | Strong overlap for repository automation and cost governance. Bro should integrate as an execution/CI target rather than recreate CI-hosted automation.     |
| **Dagger**                             | Programmable software delivery engine, local-first, content-addressed incremental execution, containers, SDKs in multiple languages, full OpenTelemetry trace.                                                                                                                                                                            | Strong overlap for `ship` verification/evidence pipelines. Bro should not build a general pipeline runner; it can emit/consume evidence around Dagger runs. |
| **ACP**                                | Standardizes editor↔agent communication over JSON-RPC stdio locally; HTTP/WebSocket remote scenarios are documented as work in progress.                                                                                                                                                                                                  | Bro's ACP proxy edge is aligned with a real standard, but remote maturity is not guaranteed.                                                                |

### 2.6 Evaluation and observability frameworks

| framework                              | documented capability                                                                                                                                                                                                                  | recommended use for bro                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Harbor** (`harbor-framework/harbor`) | From Terminal-Bench creators; evaluates arbitrary agents such as Claude Code/OpenHands/Codex CLI in buildable benchmark environments; runs many trials in parallel through execution providers; official harness for Terminal-Bench 2. | Use for paired bare-vs-bro trials rather than finishing a custom arena runner.                                                                              |
| **NVIDIA SkillEvaluator**              | Validates Agent Skills/plugins with 500+ static rules, quality/security/overlap/compatibility checks, synthetic data, live agent evaluation measuring skill lift, CI templates.                                                        | Validate bro's skills and measure whether each skill actually improves outcomes.                                                                            |
| **coding.sh** (`jackulau/coding.sh`)   | Local-first recorder for prompts, model calls, tool calls, file changes, cost; SQLite index; local viewer/MCP; converts failures into evals.                                                                                           | Best fit for dogfooding observability and the central cost/reliability hypothesis.                                                                          |
| **Promptfoo**                          | CLI/library for evaluating/red-teaming LLM apps with CI/CD integration.                                                                                                                                                                | Evaluate judge/router prompts and regression-test formula prompts.                                                                                          |
| **DeepEval**                           | Pytest-like LLM evaluation, including end-to-end app and agent-trajectory evaluation.                                                                                                                                                  | Optional test-suite integration for model-facing components.                                                                                                |
| **Inspect AI**                         | UK AISI evaluation framework with prompt/tool/multi-turn/model-graded evals and many prebuilt evaluations.                                                                                                                             | Use when bro needs standardized research-grade tasks rather than product telemetry.                                                                         |
| **LangWatch**                          | Open-source AI production platform tracing coding agents, cost per pull request/team, evaluations, routing, budgets, and governance; integrates Claude Code, Codex, Copilot, OpenCode, Cursor, MCP, and OpenTelemetry.                 | Strong candidate for centralized cost/outcome telemetry; evaluate alongside coding.sh. Also further evidence that request routing/budgets are commoditized. |
| **any-agent**                          | Multi-framework agent API/evaluation; repository says it is soft-deprecated.                                                                                                                                                           | Do not adopt as core; useful evidence that abstraction-only agent frameworks age poorly.                                                                    |

**Critical comparison:** gstack already publishes measured lift and cost multipliers for review/guard features. Bro's own arena currently writes `null` for tokens, tool calls, act rounds, context peak, cost, and several outcome metrics (`packages/cli/src/benchmark/arena.ts:110-118`). The benchmark corpus is disciplined — pinned revisions and pre-set targets (`dogfood/benchmark/README.md:6-14`) — but the paired execution path is explicitly incomplete (`dogfood/benchmark/README.md:33-36`). Therefore the owner's hypothesis that external process control improves reliability/cost is **not yet supported by bro's own instrumentation**.

### 2.7 Fit with the owner's “companion, not supervisor” intent

**[Intent]** The product frame is “every agent needs a bro”: bro is supposed to be the agent's companion, with agents coordinating peers and delegating recursively, not a mandatory central intelligence. That distinction matters when interpreting overlap:

- **Beads is philosophically compatible** because it is shared local/team state, not a supervisor. Reuse is high-confidence.
- **Herdr/Pane/OpenCode server-style planes are execution/visibility substrates.** Integrating with them does not necessarily violate companion semantics if bro remains optional policy/state injection.
- **Gas Town, CAO, Detent, Multica, and amux are more supervisor/control-plane shaped.** They overlap technically, but adopting their central coordination model wholesale would conflict with the owner's companion frame. The correct comparison is not “can bro replace them?” but “can bro let ordinary agents close lifecycle state without needing them?”
- **The strongest companion-native surface is hooks plus portable CLI state.** That is another reason `act`/`debt` outrank fleet/serve as the wedge.

**[Target]** Preserve optional orchestration for users who want it, but do not let the architecture require a supervisor. The companion contract should remain useful in a single-agent terminal with no fleet, no cloud control plane, and no model gateway — precisely the owner's stated wedge, though not yet the package reality.

---

## 3. Comparison by requested dimension

### Skills

- **Commoditized.** Claude Code, Codex, OpenCode, Cursor/Grok Build, Devin, Superpowers, ECC, and registries all support reusable Markdown skills or close equivalents. The open Agent Skills standard has reduced the portability value of a proprietary skill format.
- **Bro's defensible position:** skills should carry policy only; mechanics belong in deterministic CLI code. That doctrine is visible in bro's hook/CLI design. But the existence of many skills is not itself differentiation.
- **Target:** consume/produce standard Agent Skills, validate them with SkillEvaluator, and delete skills that do not show lift.

### Hooks

- **Commoditized at the host layer.** Claude and Codex have extensive lifecycle hook events; OpenCode has plugins/policies; Cursor/Devin support hooks through plugin/config systems.
- **Not commoditized:** a host-neutral deterministic hook decision engine that computes the same repository state regardless of client. Bro's `bro hooks`/`hooks/run.sh` fail-open boundary is architecturally sound.
- **Overlap warning:** generic destructive-command guards already exist in gstack/ECC. Bro should reuse/rule-share where licenses and semantics permit, not compete on pattern count.

### Delegation

- **Within-vendor delegation is commoditized.** Claude subagents/teams, Codex subagents/cloud, OpenCode child sessions, Devin subagents, Copilot cloud sessions.
- **Cross-vendor recursive delegation remains fragmented.** Herdr, CAO, Gas Town, Detent, Pane, Multica, amux, and bro all attack it differently. No clear winner.
- **Bro advantage:** existing connector registry already includes Herdr and Gas City, so bro is positioned as an integrator rather than a runtime replacement.
- **Bro risk:** expanding native/tmux/docker spawning duplicates exactly what those control planes already do better.

### Visibility

- **Weak bro position.** `bro serve` exposes a fleet web UI and APIs, but dedicated tools have richer native/mobile/desktop visibility, machine pairing, terminals, approval cards, and session restore.
- **Target:** keep the loopback API only as a stable state/facade surface. Do not invest in bro-specific fleet UI beyond minimal diagnostics. Emit state to Herdr/OpenCode/Multica-style planes.

### State

- **Beads is the strongest open primitive scanned.** It owns durable issues, dependency graph, claims, memory, formulas, molecules, gates, and sync. It is also imperfect: its own docs list multi-rig/proxied-server limitations.
- **Bro should not fork the semantics.** The correct use is facades + validation + projections. Any bro-specific state that can be represented as bead metadata/labels should move there or be justified as evidence artifacts.
- **GitHub/Copilot state is the proprietary alternative.** Teams already living in GitHub may choose Copilot/gh-aw instead of a local Dolt-backed system.

### Workflow enforcement

- **Deterministic enforcement is still scarce.** Beads gates block workflow progression but do not themselves evaluate PR review threads/SAST/mergeability. Detent gates land serialized changes. gh-aw enforces safe outputs in Actions. Dagger verifies pipelines. gstack enforces review/guard flows within its harness.
- **Bro's `act` fills a narrow gap:** machine-readable open-PR state and merge gating with unresolved review threads. This is the most defensible workflow enforcement capability.
- **But convergence is real:** Beads `gh:pr`/`gh:run` gates, Codex/Copilot review, gh-aw safe outputs, and Detent lane gates can be composed into similar outcomes. Bro must prove it is simpler or more reliable, not merely different.

### Reflection

- **Memory is commoditized; evaluated reflection is not.** Beads memory, CAO self-learning, ECC continuous learning/instincts, Copilot memory, coding.sh failure-to-evals, and agent-native memory all exist.
- **Bro's `learn`/`drill`/`wtf` commands are owner-positioned but not enough.** The scarce capability is knowing which lessons prevent recurrence and what they cost. That requires evaluation, not another store.
- **Target:** export reflection outcomes into Beads/memory and measure recurrence reduction with coding.sh/Harbor-style evals.

### CLI portability

- **Bro is architecturally portable but operationally heavy.** It is a TypeScript CLI requiring Node `>=26.4`, authenticated `gh`, and normally `bd` (`README.md:94-98`). By contrast several competitors ship one binary, install scripts, desktop apps, or language-native packages.
- **Cross-client plugins are no longer enough.** Standard Agent Skills/plugins are spreading. Maintaining many adapters can become a liability when client release cadence is high; the owner router spec itself warns that client adapters inside the router are a different product with client-release failure modes (`specs/BRO-17-core.spec.md:2639-2641`).
- **Target:** a small core install with optional extras/lazy connectors. Publish a static binary or bundle if possible.

### Cost

- **Deterministic control-plane code is bro's main cost hypothesis.** `act`, `debt`, `loop`, connector probes, and scheduling are conventional code paths; excluding the spawned coding agent itself and optional judge/router calls, they do not inherently require inference. That is philosophically aligned with the mission brief.
- **But bro has not measured the claim.** Nullable benchmark fields are not evidence.
- **Competitors are ahead on measurement.** gstack publishes costs and lift. gh-aw exposes AI-credit caps and OpenTelemetry model/token spans. Devin documents token pricing and Adaptive routing. coding.sh records actual cost locally.
- **Target:** measure control-plane overhead and savings per task. Any judge/router model call must pay for itself in reduced downstream tokens or human interventions.

### Onboarding

- **Bro wedge onboarding is currently too broad.** The README correctly says no fleet/gateway is required (`README.md:12-14`), but the CLI source/package architecture spans the fleet/router/pipeline/MCP/OTel/provider ecosystem and the published CLI is a broad bundled artifact rather than a wedge-only binary (`packages/cli/package.json:93-134`; `scripts/pack-cli.ts:1-10`). A user who only wants the review gate pays the conceptual and package-payload cost of the whole system, even though internal workspace packages are not separate npm runtime dependencies.
- **Competitors optimize first-run.** Superpowers is plugin/skill installation; Beads is `bd init`; Herdr is one Rust binary; gh-aw is a GitHub CLI extension; Detent is repo config plus runner; Copilot/Codex cloud need little local setup.
- **Target:** `bro act`/`bro debt` should install and run as a narrow product. Everything else should be opt-in.

---

## 4. Build vs reuse vs integrate vs remove

Decision meanings:

- **Build:** keep as bro-owned core because it is differentiated or central to the wedge.
- **Reuse:** call upstream primitives directly; write only thin glue.
- **Integrate:** consume/produce another system's interface or events; do not duplicate its runtime.
- **Remove:** retire, stop expanding, or quarantine behind an experiment flag.

| capability                           | decision                                             | concrete recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Beads-backed task tracking           | **Reuse + integrate**                                | Use upstream `bd ready`, `bd update --claim`, `bd remember`, formulas/molecules/gates, and sync as the source of truth. Keep bro's `TaskStore` facade as a portability boundary. Remove any parallel memory/task semantics. Add conformance tests against a real `bd` binary because Beads is evolving quickly.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `act` review-gate loop               | **Build + integrate**                                | Build the deterministic evaluator, state schema, CLI exit contract, and review-thread ledger integration. Do **not** build another AI reviewer. Integrate findings from GitHub/Copilot/Codex review, SAST/check runs, gstack-style review panels, and human threads. Publish `bro act` as CLI plus GitHub Action/MCP tool if useful.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Review-debt ledger                   | **Build**                                            | This is the clearest gap found in the scan. Keep it. Store canonical debt in Beads/GitHub issues where possible, but preserve the ledger's evidence links and post-merge semantics. Measure: debt closed per merged PR, recurrence, human time saved, false-positive rate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ship` pipeline formula              | **Split: build evidence, reuse workflow/pipeline**   | Keep proof-bundle semantics and “unknown is never green.” Reuse Beads formulas/molecules for step state. Evaluate Dagger for verification execution and gh-aw for Actions-native automation. Do not grow a general-purpose pipeline engine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Fleet plane                          | **Integrate + remove duplication**                   | Bro already registers Herdr/Gas City/Docker/Copilot/Devin/native/tmux connectors (`packages/cli/src/agent-connectors.ts`). Stop expanding bro as a terminal/process runtime. Delegate terminals/worktrees/liveness to Herdr/Gas City/CAO/Detent/Pane. Keep a minimal local fallback for smoke tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Serve plane / dashboard              | **Integrate + narrow**                               | Preserve loopback-only security design, but reduce the product surface to stable API/read model. Do not compete with Herdr, OpenCode server, Multica, amux, Pane, Ovis, Shipyard, or Coucou on UI. Export events/snapshots to those systems.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Hooks + guards                       | **Build engine + integrate hosts**                   | Keep the deterministic hook engine and fail-open watchdog boundary. Ship it as a command invoked by native Claude/Codex/OpenCode/Cursor/Devin hooks rather than as a competing plugin framework. Reuse mature destructive-command signatures where possible. Publish conformance fixtures per host.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ACP proxy edge                       | **Experiment**                                       | Continue as an experimental edge because in-process policy injection into arbitrary ACP agents is potentially differentiated. Validate against real ACP clients/agents, track protocol stability, and upstream useful interception semantics if possible. Do not make it mandatory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Loop/convoy molecules                | **Reuse + remove most custom semantics**             | Beads now owns formulas/molecules/gates and Gas Town owns the fuller convoy metaphor. Collapse bro convoy to thin execution policy over native `bd mol`/`bd ready --mol`/`bd gate check`. If Detent/Gas Town already satisfies multi-agent orchestration for a user, integrate rather than run a second scheduler. **Tension:** the owner spec explicitly assigns claims/spawn/retry/gate ownership to BRO while calling Gas City the execution complement (`specs/BRO-17-core.spec.md:27324-27347`) and says “no second scheduler” (`specs/BRO-17-core.spec.md:27393-27415`). This audit disagrees with making that BRO scheduler a growth area; it is defensible only as a small optional local runner tied to `act`/`debt`, not as a fleet product. |
| Router                               | **Remove expansion; experiment only**                | Keep deterministic route tables, lane health, budgets, and admission control. Do not expand judge-per-task routing until outcome data exists. For request-level model routing, integrate Bifrost/LiteLLM/OpenRouter/Devin Adaptive rather than competing. For task-level routing, first wire actual outcomes and compare against static routing, random choice, cheapest-agent, and a small local model. The spec itself admits outcomes and measurement are absent (`specs/BRO-17-core.spec.md:2631-2638`).                                                                                                                                                                                                                                           |
| Archive/session management           | **Build narrow retention proof; integrate sessions** | Keep fail-closed deletion verdicts tied to git/worktree/upstream/PR/session-liveness evidence. Delegate general session persistence/restore/handoff to native agents, Copilot/Devin cloud, or Herdr. Do not build a generic session manager.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Reflection (`drill`, `wtf`, `learn`) | **Integrate + measure**                              | Store durable lessons in Beads/memory or host-native memory. Use coding.sh to turn real failures into evals. Keep drill only if randomized or replayed evaluation shows reduced recurrence. Do not count stored lessons as effectiveness.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Benchmark/evaluation                 | **Reuse**                                            | Use Harbor for isolated repeatable trials, coding.sh for real dogfood telemetry, SkillEvaluator for skill lift, Promptfoo/DeepEval for judge/router prompts. Bro should emit ledgers/traces, not own the whole evaluation harness.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

---

## 5. Genuinely differentiated combinations — narrow, not unique-in-all-the-world

I did **not** find one scanned alternative that exactly combines all of the following in one local-first, host-neutral system:

1. machine-readable open-PR review state including unresolved threads,
2. deterministic merge gating,
3. post-merge review-debt harvesting and follow-up tracking,
4. Beads-backed atomic local task state,
5. fail-open cross-host lifecycle hooks,
6. pluggable review/task/agent backends.

That **combination** is differentiated. None of the individual ingredients is unique:

- PR/review automation: Codex, Copilot, gh-aw, gstack.
- Workflow gates: Beads, Detent, gh-aw.
- Durable task/memory state: Beads, Copilot memory, CAO, ECC.
- Hooks: every major host.
- Fleet orchestration: Gas Town, Herdr, CAO, Detent, many desktop/mobile control planes.
- Evidence/receipts: gstack, EOS, Dagger/OpenTelemetry, gh-aw.

Two narrower candidates deserve continued work:

1. **`act + debt` as a portable contract.** This is closest to the owner wedge and hardest to replace with one upstream tool today.
2. **ACP policy seam.** A cascading ACP proxy that applies the same deterministic context/guard/stop logic across arbitrary ACP agents is genuinely interesting. It is not yet proven because ACP remote support is still documented as work in progress and client adoption is outside bro's control.

A third, weaker candidate is **fail-closed archive verdicts**. Native session restore solves user convenience, not safe deletion of git-linked work. Bro's archive implementation is small and defensible if kept narrow.

---

## 6. Unsupported or overbroad uniqueness claims

These claims should be removed or rewritten.

1. **“Skills are instructions — bro is the brain” (`README.md:8`).** Marketing voice, not evidence. Every major host now has instructions plus hooks/subagents/state/routing. Bro's differentiator is deterministic lifecycle mechanics, not being a brain.
2. **“Not a plugin — a system” (`README.md:66-74`).** Superpowers, ECC, gstack, Gas Town, CAO, Detent, EOS, and gh-aw are also systems. The statement does not distinguish bro.
3. **“No fleet, no model-gateway required” as an onboarding claim (`README.md:12-14`).** Directionally correct, but the distributed CLI currently carries the fleet/router/pipeline/provider/OTel/MCP feature surface in one broad bundle even for the wedge path. The installation shape does not yet match the positioning; this is a bundled-feature/package-payload mismatch, not proof of 36 separate npm runtime dependencies.
4. **Router outcome signal uniqueness.** `specs/BRO-17-core.spec.md:2226-2229` says bro knows merge/rounds/threads/cost and calls this “bro's unique position — no request-level router has it.” The comparison class is cherry-picked. Bro is not a request-level router; task-level orchestration systems, coding observability tools, gh-aw telemetry, CAO decision/self-learning infrastructure, and evaluators can collect adjacent or stronger outcome signals. The narrow claim might survive as “request-level LLM gateways generally lack repository outcome joins,” but that does not justify a task router by itself.
5. **Dogfooding implies effectiveness.** README says bro runs bro's own repo (`README.md:72-74`). That is useful operational evidence but not a controlled measurement of reliability or cost. The benchmark harness itself still emits null metrics.
6. **Cross-harness portability as a moat.** Portability is valuable, but open Agent Skills, plugin standards, ACP, and multi-harness skill generators are rapidly commoditizing the transport layer. The moat must be state correctness and measured outcomes.

---

## 7. Target proposals

### T1 — Define the supported kernel

**[Target]** Make the first-class product surface:

```text
bro next       # optional work-order selection over bd
bro act        # PR state, threads, gate, merge policy
bro debt       # post-merge review debt ledger
bro hooks      # thin host lifecycle bridge into deterministic state
bro archive    # fail-closed retention verdicts
```

Everything else — `fleet`, `serve` UI, `convoy`, `loop`, `router`, `acp`, full `ship` intent pipeline — should be optional extras with explicit maturity labels. This is a packaging/architecture proposal, not a claim that the current CLI already works this way.

### T2 — Collapse convoy/molecule logic onto upstream Beads

**[Target]** Keep the parts already delegated to native `bd` formulas/molecules/gates, and reuse upstream Beads **state primitives** — task rows, dependency DAG state, atomic claims, formula/molecule storage, memory, sync — instead of maintaining parallel storage semantics. Do **not** expect upstream Beads to absorb orchestration policy: its project charter explicitly assigns routing, assignment, retry, scheduling, and workflow semantics to the orchestration layer above it (`09-critique.md` §4.1, with the corrected upstream citation). Bro keeps spawning policy, gate evaluation enrichment, act/debt integration, and evidence artifacts as a small, explicit, optional orchestration layer. This reduces maintenance and makes bro complementary to Gas Town rather than a smaller copy, without asking upstream to violate its charter.

### T3 — Turn `act` into the portable contract

**[Target]** Publish a stable JSON schema for PR state, gate verdicts, unresolved threads, and debt entries. Provide the same evaluator through:

- CLI (`bro act status --json`),
- host hooks,
- optional MCP tool,
- optional GitHub Action/check-run wrapper.

The output contract matters more than the transport. If users can compose the contract into Claude, Codex, OpenCode, gh-aw, or Detent, bro survives host churn.

### T4 — Delegate fleet visibility and process control

**[Target]** Make Herdr/Gas City/CAO/Detent first-class execution planes. Bro should emit normalized workflow state and consume liveness; it should not recreate terminal multiplexing, machine pairing, mobile approval, or rich dashboards. Keep the existing Herdr/Gas City connectors as proof of the intended direction (`packages/cli/src/agent-connectors/herdr.ts`, `packages/cli/src/agent-connectors/gascity.ts`).

**Explicit disagreement with owner intent:** the Gas City ownership spec makes BRO the broker/orchestrator that owns claims, spawn policy, retry, reconciliation decisions, and admission gates (`specs/BRO-17-core.spec.md:27324-27347`). If the owner deliberately wants bro to compete in the control-plane category, that is a valid strategic choice — but it is not supported by the ecosystem evidence here. This audit recommends the smaller integrator position unless paired measurements show bro's orchestration is materially more reliable or cheaper than Detent/Gas Town/CAO/Herdr composition.

### T5 — Measure before routing or “learning”

**[Target]** Implement paired evaluation using external systems:

1. Keep the existing pinned corpus discipline in `dogfood/benchmark/README.md`.
2. Use Harbor or equivalent isolated runners for repeated bare/bro/native trials.
3. Use coding.sh-style local telemetry for real dogfooding sessions.
4. Record cost, tokens, wall time, human interventions, act rounds, duplicate work, abandoned work, and post-merge unresolved findings.
5. Compare bro against bare agent, host-native hooks/skills, Superpowers/gstack-style methodology, and at least one orchestration control plane.

Only after that should outcome-aware routing be considered.

### T6 — Keep model routing deterministic until evidence exists

**[Target]** Static lane rules, budgets, capabilities, health, and admission control are enough for v1. Model-driven route selection should stay shadow-mode. If it cannot beat the static table or cheapest feasible lane on measured cost/reliability, delete it. This is consistent with gstack's public “delete what loses” discipline and with bro's own measurement gap.

### T7 — Make hooks host-native and boring

**[Target]** Keep one deterministic decision engine; generate minimal host-specific hook wiring. Upstream reusable hook/schema pieces where possible. Do not differentiate on hook count. Differentiate on correctness, fail-open behavior, latency budget, and whether the injected state is actually acted upon.

### T8 — Reduce onboarding aggressively

**[Target]** The wedge path should not require users to understand nx, the monorepo package graph, fleet planes, router modes, ACP, pipeline formulas, or the full spec corpus. Practical steps:

- split optional extras into lazy modules or separately installable packages,
- publish a single binary if feasible,
- make `bd`/`gh` degradation explicit per command,
- provide a five-minute `act`+`debt` quickstart independent of loop/fleet/router,
- document a matrix of which backends are required for which command.

---

## 8. Experimental ideas worth testing — not roadmap commitments

1. **[Experiment] ACP policy sidecar standard.** Generalize bro's ACP interception seam into a documented sidecar/policy protocol that any control plane could implement. Success metric: two independent ACP agents/clients interoperate without bro-specific patches.
2. **[Experiment] Outcome-joined routing.** Join router decisions to merge outcome, act rounds, cost, review threads, and debt recurrence. Compare model routing against static rules and no routing. Do not ship enforce mode until it wins.
3. **[Experiment] Evidence attestations.** Extend `ship` evidence bundles toward signed provenance/attestation. Reuse supply-chain standards rather than inventing a receipt format. This is exploratory; no ecosystem source in this audit proves demand.
4. **[Experiment] Shared destructive-command guard corpus.** Coordinate or reuse rules across bro/gstack/ECC-style guards. Success metric: true-positive/false-positive rates on replayed command logs, not rule count.
5. **[Experiment] EOS-style collision locks.** Evaluate whether file-scope reservations/negative memory add measurable value over Beads dependencies and ordinary git/worktree isolation. Do not copy the feature because the README sounds aligned.

---

## 9. Gaps and limitations of this audit

1. **No end-to-end bro execution.** I read implementation entry points and tests were not run. “As-Is” here means source-verified structure, not observed behavior in live agents.
2. **External systems not executed.** Their feature descriptions come from official docs/READMEs. README claims may be aspirational or marketing, especially for young high-star repositories.
3. **DeepWiki unavailable.** `https://deepwiki.com/gastownhall/beads` returned HTTP 429. Primary docs were used instead.
4. **Cursor/Grok details incomplete.** The documentation index and overview confirm plugins/skills/hooks and list multi-agent/background-agent pages, but direct text fetches of feature pages returned the same SPA shell rather than page-specific details. Multi-agent/background-agent semantics need verification in a browser or against versioned documentation source.
5. **No license compatibility review.** Reuse of guard rules, skill content, or connectors requires license review before copying.
6. **No cost measurement.** Prices/rates are volatile and vendor-specific; this report compares cost architecture and measurement maturity rather than attempting a complete price table.
7. **Not exhaustive.** Factory, Kiro, Antigravity internals, Gemini CLI, Aider, Cline/Roo, Sourcegraph Amp, Jules, Conductor/Capy/Rex-style commercial orchestration products, and many small control planes were not deeply audited. The category-density conclusion is nevertheless robust because multiple independently documented alternatives already overlap each bro capability.
8. **No security audit.** Loopback tokens, plugin trust models, hook trust, safe-output validation, sandboxing, and secret handling deserve a dedicated security section.

---

## 10. Dated primary sources

Sources below were accessed 2026-12-12 UTC unless otherwise noted. Repository metadata is from the GitHub API snapshot described above.

### Agent hosts and standards

- Agent Skills open format/progressive disclosure: <https://agentskills.io/what-are-skills>
- Claude Code skills: <https://code.claude.com/docs/en/skills>
- Claude Code hooks: <https://code.claude.com/docs/en/hooks>
- Claude Code subagents: <https://code.claude.com/docs/en/subagents>
- Claude Code agent view: <https://code.claude.com/docs/en/agent-view>
- Claude Code agent teams: <https://code.claude.com/docs/en/agent-teams>
- Claude Code cross-session messaging: <https://code.claude.com/docs/en/cross-session-messaging>
- Claude Code costs/usage: <https://code.claude.com/docs/en/costs>
- OpenAI Codex CLI: <https://developers.openai.com/codex/cli/>
- OpenAI Codex skills: <https://developers.openai.com/codex/skills>
- OpenAI Codex subagents: <https://developers.openai.com/codex/subagents>
- OpenAI Codex cloud: <https://developers.openai.com/codex/cloud/>
- OpenAI Codex hooks: <https://developers.openai.com/codex/hooks>
- OpenCode agents: <https://opencode.ai/docs/agents>
- OpenCode plugins: <https://opencode.ai/docs/plugins/>
- OpenCode commands: <https://opencode.ai/docs/commands/>
- OpenCode server/API: <https://opencode.ai/docs/server/>
- OpenCode policies: <https://opencode.ai/docs/policies/>
- Cursor/Grok Build documentation index: <https://docs.cursor.com/llms.txt>
- Cursor/Grok Build terminal/overview: <https://docs.cursor.com/build/overview>
- Cursor/Grok Build plugins: <https://docs.cursor.com/build/agents-window/plugins>
- Cursor/Grok Build skills: <https://docs.cursor.com/build/agents-window/skills>
- Cursor/Grok Build hooks: <https://docs.cursor.com/build/agents-window/hooks>
- Devin CLI extensibility: <https://docs.devin.ai/cli/extensibility>
- Devin CLI subagents: <https://docs.devin.ai/cli/subagents>
- Devin Adaptive: <https://docs.devin.ai/cli/adaptive>
- Devin handoff: <https://docs.devin.ai/cli/handoff>
- GitHub Copilot coding agent / cloud sessions: <https://docs.github.com/en/copilot/concepts/agents/coding-agent>
- Agent Client Protocol introduction: <https://agentclientprotocol.com/>

### Methodologies, state, and control planes

- Superpowers: <https://github.com/obra/superpowers>
- ECC: <https://github.com/affaan-m/ECC>
- gstack: <https://github.com/garrytan/gstack>
- Beads README: <https://github.com/gastownhall/beads>
- Beads formulas: <https://beads.gascity.com/workflows/formulas.md>
- Beads molecules: <https://beads.gascity.com/workflows/molecules.md>
- Beads gates: <https://beads.gascity.com/workflows/gates.md>
- Gas Town: <https://github.com/gastownhall/gastown>
- Herdr: <https://github.com/herdrdev/herdr>, agent skill <https://herdr.dev/docs/agent-skill/>, socket API <https://herdr.dev/docs/socket-api/>, session state <https://herdr.dev/docs/session-state/>, plugins <https://herdr.dev/docs/plugins/>
- AWS CLI Agent Orchestrator: <https://github.com/awslabs/cli-agent-orchestrator>
- Detent: <https://github.com/digitaldrywood/detent>
- Pane: <https://github.com/greenfield-inc/Pane>
- Ovis: <https://github.com/ovis-sh/ovis>
- Shipyard: <https://github.com/cosscom/shipyard>
- Multica: <https://github.com/multica-ai/multica>
- amux: <https://github.com/mixpeek/amux>
- Emdash: <https://github.com/generalaction/emdash>
- agentbox: <https://github.com/savannahfeder/agentbox>
- iCode Workbench: <https://github.com/icodehq/icode-workbench>
- EOS: <https://github.com/novaspivack/eos>
- CodeGraph: <https://github.com/colbymchenry/codegraph>
- Coucou: <https://github.com/Louis-CFM/coucou>

### CI, delivery, routing, evaluation

- GitHub Agentic Workflows repository: <https://github.com/github/gh-aw>
- GitHub Agentic Workflows docs: <https://github.github.com/gh-aw/>
- gh-aw token optimization/cost-audit workflow: <https://raw.githubusercontent.com/github/gh-aw/main/optimize.md>
- gh-aw router-model ADR (accepted, dated 2026-11-18): <https://github.com/github/gh-aw/blob/main/docs/adr/79076-allow-top-level-shortlist-for-router-models.md>
- gh-aw `max-ai-credits` budget ADR (draft, dated 2026-06-10): <https://github.com/github/gh-aw/blob/main/docs/adr/38456-detection-specific-max-ai-credits-budget.md>
- gh-aw OpenTelemetry observability spec: <https://github.com/github/gh-aw/blob/main/specs/otel-observability-spec.md>
- Dagger: <https://github.com/dagger/dagger>
- Bifrost LLM/agent gateway: <https://github.com/maximhq/bifrost>
- Harbor: <https://github.com/harbor-framework/harbor>
- NVIDIA SkillEvaluator: <https://github.com/NVIDIA/SkillEvaluator>
- coding.sh: <https://github.com/jackulau/coding.sh>
- LangWatch: <https://github.com/langwatch/langwatch>
- Promptfoo: <https://github.com/promptfoo/promptfoo>
- DeepEval: <https://github.com/confident-ai/deepeval>
- Inspect AI: <https://github.com/UKGovernmentBEIS/inspect_ai>
- any-agent: <https://github.com/mozilla-ai/any-agent>
