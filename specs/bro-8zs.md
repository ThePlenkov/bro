# bro-8zs — herdr connector: adhoc phantom spawns fail

## Problem

`bro agents run --connector herdr` and `bro fleet delegate --detach
--connector herdr` mint a phantom `adhoc-<hex>` step (spec bro-fqen0: no
bead, no claim — the registry row is the only record) and then fail:

```text
error: cannot resolve adhoc-4acdcb92
```

Evidence: scratch repo `~/scratch/bro-herdr-dogfood`, 2026-12-09, both
entry points fail identically before any herdr call lands.

## Root cause

`packages/cli/src/agent-connectors/herdr.ts:spawn()` resolves
`stepParent(spec.beadsDir, spec.molStep)` unconditionally and throws when
it is undefined. A minted adhoc step has no bd row, so the parent never
resolves — even though the adhoc namespace is a first-class contract
(`isPhantomAdhoc`, agent-connectors/core.ts) and the connector's commit
phase already carries phantom logic.

The `mol` binding is a pure existence guard: nothing downstream consumes
it (prepareSpawn / openHerdrAgent / commitHerdrAgent all read `spec`).

## Root cause 2 — the workspace anchor

Even past the guard, `openHerdrAgent` anchored the herdr workspace at
`dirname(ctx.dir)` — valid only when the worktree is a CHILD of the main
checkout. bro's linked worktrees are SIBLINGS (`<repo>--<slug>` beside
`<repo>`), so `--cwd` landed on a plain directory and herdr refused with
`not_git_worktree`. The anchor now resolves through
`git rev-parse --git-common-dir` (the main repo root) and works for
spawns from the main checkout and from any linked worktree.

## Root cause 3 — the fabricated commit verdict

The connector ran the legacy double-write: prepareSpawn (which claims
and writes the registry row under the modern contract — gascity/docker
pass `claimAs` and patch backend fields only) followed by commitSpawn
with a hand-built run whose `claimed: existing !== undefined` re-read
the registry AFTER prepareSpawn had already written the row — always
true for a fresh spawn, so every spawn attempted a `rebind --assignee`
against a store row that a phantom adhoc never has (conflict), and a
real step got the bd actor instead of the step id. The commit phase is
gone: prepareSpawn owns claim + registry row (`claimAs: spec.molStep`),
the connector starts herdr and, on failure, releases the lease and
patches `spawnError` — the same failure shape as the gascity connector.

## Change

Mirror the adhoc contract in the herdr connector:

- resolve the step via `probeStep` (silent-miss semantics as everywhere);
- skip the parent-resolution guard exactly when
  `isPhantomAdhoc(spec, step)` is true;
- real steps keep failing loud on unresolvable parents, and
  `claimRequired` spawns (`run --for`) never take the phantom shortcut —
  a probe miss still fails on the missing id.

## Test (dogfood)

Scratch repo (`~/scratch/bro-herdr-dogfood`), local dev dist:

1. single spawn — `bro agents run --connector herdr` → registry row with
   `backend: herdr`, herdr workspace/pane live, cursor-agent completes a
   marker task, fleet budget counts the agent;
2. nested — the spawned worker itself spawns agent #2 through the same
   path (delegatedBy provenance auditable in the registry);
3. teardown — agents stopped, registry terminal, no leftover panes.
