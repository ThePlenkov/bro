---
template: brotocol/spec@2
id: BRO-62
title: Plugin facade architecture
status: draft
area: facade-arch
owns:
  - specs/facade-arch/
beads: []
aliases:
  - bro-vision-revision3
---

## Problem

bro's power must live in machinery, not in a growing core vocabulary. The
architecture that carries this is a single CLI where facades are plugins,
implementations fill capability slots, and a marketplace makes the system
extendable by people other than its author — including the author's own
corporate persona extending the public core with private plugins. This spec
is the normative root for that architecture. It records the invariants every
child spec must honor; child specs own the mechanisms.

Source: consolidated vision revision 3 (interview 2026-12-29/30, three rounds
of adversarial fusion audit, verdict "ready for spec-writing, zero blockers").

## Invariants

1. **Four layers, one registration mechanism.** bootstrap-core (exactly one,
   not config-governed), facade-plugins, implementation-plugins, host-adapters
   — all unbounded. Everything registers through slots; there is no
   dependency DAG. Implementations declare `implements: <slot>@^N`, never
   depend on facades or each other.
2. **Resolution happens at setup time, never at runtime.** `bro setup`
   resolves plugins + config into `bro.lock`; runtime reads the lockfile
   only. No runtime resolution, negotiation, or dynamic rebinding. Hackable
   means the power of the plugin API, not hot-reload.
3. **Plugins declare facts, config legislates.** A plugin can never lock
   itself in or others out. Mode, exclusivity, ordering, activation — law
   lives in operator config (`bro.config.ts`, TypeScript-native), validated
   against facade-declared `supportedModes` at setup time.
4. **Trust is enforced at setup, verified at runtime.** Six tiers
   (core/verified/org/local/untrusted/distilled). Untrusted never fills
   agent-hooks or core-hooks. Distilled artifacts are quarantined until
   human review. Runtime verifies artifact hashes against the lockfile and
   refuses mismatches.
5. **The seed line.** bootstrap-core = whatever is needed to recover from a
   broken plugin set: manifest validator, resolver+lockfile, hash-verified
   fetch, config reader, hook bus, marketplace client, safe mode that boots
   with zero plugins. CI must boot core with zero plugins green.
6. **Config trust is explicit.** project-level `bro.config.ts` in a
   git-tracked repo is untrusted by default; trust-on-first-use content-hash
   approval. Non-interactive workers never execute untrusted project config.
   Safe mode never evaluates any config.
7. **Fail loud, with provenance.** Multi-slot fan-out never degrades
   silently: which implementations answered, timed out, returned empty —
   always tagged. Blocking messages bypass every attention mechanism.
8. **Cost honesty.** No "cheaper" or "smarter" claims in docs until a 3-arm
   repeated-run arena produces numbers. "Designed to" until measured.
9. **The arena is the existential instrument.** Arena is itself a facade —
   the acid test of this model. Pinned/frozen runner, repetitions + variance,
   three arms (bare / core-only / plugin-under-test), orchestrator-bro never
   part of the measurement.
10. **Agents never touch trackers directly.** Work surfaces (tasks, projects,
    memory, coordination) are facades. bd is one backend, not a requirement;
    replacement backends must be implementable for every facade contract.

## Children

| spec | owns |
| --- | --- |
| BRO-63 slot-contract-resolution | slot shapes, setup algorithm, lockfile, runtime integrity |
| BRO-64 ts-config-trust | defineConfig, layering, TOFU lifecycle, safe mode |
| BRO-65 marketplace-namespaces | registry-as-git, multi-source, @broject namespace, aliases |
| BRO-66 trust-tiers | tier model, enforcement, distilled quarantine |
| BRO-67 hooks-event-slots | phases, ordering, reentrancy, event catalog |
| BRO-68 decision-models | roles, static priority v1, shadow log, promotion gate |
| BRO-69 skills-lifecycle | dormant slots, distillation, lazy index |
| BRO-70 arena-facade | arena.agent slot, pinned runner, statistics (extends BRO-20) |
| BRO-71 work-facades | task/project/coordinate/workflow/memory/audit facade contracts |
| BRO-72 tracker-mirror | observe-phase push-only sync to GitHub sub-issues/Projects |
| BRO-73 server-api-mcp | server endpoints + MCP tools as lockfile projections; CLI-first; network of bro |
| BRO-74 review | review hosts, threads, gates, reactions, landing evidence, review-debt ledger |
| BRO-75 session | session ledger, agent registry, modes, spawn/supervision, resume/recovery |
| BRO-76 workspace | worktrees, branches, stack topology, retention, output attribution |
| BRO-77 comms | mailbox admission, session messages, local bus, outbound sinks |
| BRO-78 learning | retrospects, lessons, drill frames, intake queues, promotion gate |
| BRO-79 provider | provider catalog, invocation ledger, route health, raw connector queries |
| BRO-80 mesh | federation transport, peer identity, versioned mesh/1+mesh/2 envelopes |

## Explicit bets (working assumptions, triggers to revisit)

- TOFU `bro trust` friction is acceptable; fallback: declarative-only project config.
- No OS sandbox for untrusted command/query plugins in v1.
- Static priority table captures ≥80% of arbiter value at 0 tokens.
- Per-slot config replacement beats array-merge across layers.

## Non-goals for v1

- OS-level sandboxing of untrusted plugins.
- Runtime plugin resolution of any kind.
- Pluggable merge strategies (contract fields only).
- Bidirectional tracker sync (push-only mirror).
