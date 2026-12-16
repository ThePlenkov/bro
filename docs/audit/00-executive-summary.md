# 00 — Executive summary

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`; checkout `/tmp/bro-audit`. This summary synthesizes `01-inventory.md` through `07-product-story.md`. **Verified As-Is** means source was read at that commit; **Owner-stated intent** is positioning rather than proof; **Target** is recommendation; **Experimental** is unproven/mode-gated machinery. No end-to-end CLI run was performed because the checkout lacks `node_modules`; this is predominantly a static source audit.

## What bro is

**Verified As-Is:** bro is a local, plugin/facade-based control plane for agentic repository work. The `bro` executable is a thin command host over a registry (`packages/cli/src/index.ts:52-108`; `packages/core/src/plugin.ts:36-96`), not merely a prompt library. It combines:

- host lifecycle hooks (`hooks.json`, `hooks/run.sh`, `packages/cli/src/commands/hooks.ts`) that rehydrate state, inject context, and selectively emit pre-tool or stop-gate blocks;
- deterministic review mechanics in `bro act` and `@broject/act`: normalized PR state, unresolved threads, checks, reviewers, mergeability, and a merge path that re-evaluates the gate before landing (`packages/cli/src/commands/act.ts`; `packages/act/src/exit-gate.ts:82-180`; `packages/cli/src/commands/act-land.ts:299-316`);
- a post-merge review-debt ledger in `bro debt`/`@broject/debt`, where unresolved merged-PR threads become open debt rows (`packages/debt/src/collect.ts:91-121`);
- Beads-backed task/workflow state, worktree isolation, fleet admission, optional loop/convoy/pipeline execution, proof bundles in `bro ship`, retrospective/learning commands, and experimental router/mesh/ACP machinery.

The core lifecycle is: select/claim a task (normally a Beads issue), isolate work, optionally spawn an agent, produce a PR, evaluate a machine-readable gate, merge only when green, preserve unresolved review findings after merge, and optionally record evidence about the landed commit. Durable state is deliberately outside chat: Beads/Dolt, git worktrees, `<git-common>/bro/*` control-plane state, machine-local ledgers, and external review hosts.

## Core concepts

Useful target vocabulary from `04-conceptual-model.md`: **Task** (bead in the Beads backend), **Workflow** (Beads molecule or pipeline run), **Agent** (managed worker), **Session** (host conversation context), **Gate** (a qualified verdict point), **Run** (one durable execution), and **Extension** (plugin/connector/facade/hook/skill). Facades are capability contracts; connectors supply implementations. Skills are policy text and are not enforcement by themselves.

## What is actually enforced

Bro's strongest enforcement is narrow and deterministic: connector pre-tool vetoes, one-shot armed stop-gate blocks, act merge refusal on a red gate, fail-closed pipeline journal recovery, and fleet spawn admission (`02-architecture.md:21-31`). Stop gates intentionally use “gates, not loops”: the first armed block can hard-block once per aspect, later repetitions demote to hints. Goals are advisory context, never hard blocks. These are workflow controls inside bro-mediated paths, not a security sandbox; direct `git`/`gh` use can bypass bro.

## Owner intent versus behavior

**Owner-stated intent:** “Every agent needs a bro” — bro is the agent's companion, not a mandatory central intelligence. Agents coordinate peers and delegate recursively; deterministic code is preferred over repeated model calls; formulas are the working baseline; model-driven routing is an experiment. The reliability/cost benefit of external process control on inexpensive models is a hypothesis, not a measurement.

**Verified alignment:** companion seams, typed facades, deterministic gates, durable formulas, and peer-shaped delegation exist. **Verified tension:** bro also ships supervisor-shaped runtimes (`loop`, `convoy run`, daemon/watch/serve, pipeline). They can be optional power tools, but “companion-only” is not an accurate description of the whole repository. Recursive delegation records provenance yet has no dedicated depth/cycle guard (`02-architecture.md:228-230`).

## Differentiation

No scanned ecosystem tool exactly combines portable open-PR gate state, unresolved-thread semantics, post-merge review debt, Beads-backed local state, cross-host fail-open hooks, and pluggable backends (`03-ecosystem.md:275-300`). The ingredients are commoditizing individually, and gstack in particular already gates on checks, review-bot state, unresolved threads, merge state, and base movement (`09-critique.md` §4.3) — the defensible wedge is narrower than portable gating alone: the persistent post-merge review-debt ledger plus the deterministic cross-backend lifecycle contract. The ACP policy seam is interesting but experimental. Fleet dashboards, terminal multiplexing, generic hooks/skills, cloud delegation, model routing, and broad orchestration are crowded ecosystem categories and should not be presented as bro's moat.

## Unnecessary complexity and correctness debt

At the audit commit there are 74 registry entries, 48 package manifests, 51 skill directories, and a CLI source manifest declaring 36 internal packages (`01-inventory.md:19-25`; `03-ecosystem.md:25`). Those internal packages are bundled/stripped at publish time, so the count is monorepo complexity rather than the end-user npm dependency count; the user-facing problem is the broad bundled feature/concept surface. This does not match the lightweight companion positioning. Concrete friction includes three meanings of “formula,” `plugin` meaning both bro extension and client adapter, overlapping client-management surfaces in `bro plugins` and `bro clients`, overlapping daemon/pulse/rig supervision vocabulary, and a broken deprecation target: warnings point users to `bro fleet daemon up --rig`, but `--rig` is not implemented and is silently ignored by the daemon parser (`05-simplification.md:38-44`). The benchmark/arena path is not yet evidence: important metrics are emitted as `null`, and paired execution is explicitly unimplemented (`06-arena.md:22-29`).

## Recommended next steps

1. **Correct the story and the broken signposts first.** Position bro as deterministic lifecycle bookkeeping, fix stale hook/docs claims, and either implement or retract the `daemon --rig` migration advice.
2. **Package a narrow wedge.** Make `act`, `debt`, hooks, `goal`, `archive`, and the `ship` fast path the dependable core; label loop/fleet/serve/convoy/mesh/router as optional or experimental.
3. **Stabilize the portable contract.** Publish schemas and conformance tests for PR state, gate verdicts, unresolved threads, and debt rows; keep evaluator logic deterministic.
4. **Measure before expanding intelligence.** Use Harbor plus independent verifiers/telemetry to compare bare agent versus bro on cost, success, time, interventions, act rounds, and post-merge findings (`06-arena.md`).
5. **Close small reliability gaps.** Add recursive-delegation depth/cycle controls, strict flag validation for deprecation targets, host-hook conformance fixtures, and narrow-install smoke tests.
6. **Keep routing and reflection experimental.** Do not claim savings, learning, or model equivalence until paired measurements show them.

Bottom line: bro's valuable core is boring in a good way — deterministic state and receipts for “done.” Its next phase should reduce breadth, prove the wedge, and resist turning the companion into a mandatory control plane.
