# bro-8zs — herdr connector: adhoc phantom spawns fail

Fix-note for the herdr agent-connector's spawn path. Owning product spec:
`specs/BRO-18-agents.spec.md`. Live evidence: `specs/bro-8zs-dogfood-report.md`.

## Problem

`bro agents run --connector herdr` and `bro fleet delegate --detach
--connector herdr` mint a phantom `adhoc-<hex>` step (spec bro-fqen0: no
bead, no claim — the registry row is the only record) and then failed:

```text
error: cannot resolve adhoc-4acdcb92
```

Evidence: scratch repo `~/scratch/bro-herdr-dogfood`, 2026-12-09, both
entry points fail identically before any herdr call lands.

## Root causes (four)

1. **Adhoc guard** — the connector resolved `stepParent` unconditionally
   and threw on a minted adhoc step's missing bd row, although the adhoc
   namespace is a first-class contract (`isPhantomAdhoc`) and the commit
   phase already carried phantom logic.
2. **Workspace anchor** — `dirname(ctx.dir)` assumed the worktree is a
   CHILD of the main checkout; bro's linked worktrees are SIBLINGS
   (`<repo>--<slug>` beside `<repo>`), so herdr got a plain directory and
   refused (`not_git_worktree`).
3. **Fabricated commit verdict** — the legacy double-write: prepareSpawn
   (which owns claim + registry row) followed by commitSpawn with a
   hand-built run whose `claimed: existing !== undefined` re-read the
   registry after prepareSpawn had written the row — always true for a
   fresh spawn → a spurious `rebind --assignee` on every spawn.
4. **Trust/prompt race** — the untrusted workspace's trust dialog
   swallowed the delivered prompt; the agent sat idle, never briefed.

## The fix (final shape after review rounds)

- Adhoc contract honored: `isPhantomAdhoc` skips parent resolution; real
  steps still fail loud; `claimRequired` (`run --for`) never shortcuts.
- The workspace anchor delegates to core's `mainWorktreeRoot` (handles
  standard checkouts, sibling worktrees and `--separate-git-dir`
  back-pointers; fail-loud wrapper for non-repos).
- The legacy `commitSpawn` phase is gone: `prepareSpawn` owns claim +
  registry row (`claimAs: spec.molStep`).
- `--trust-repository` on worktree open; cursor workers start with
  `--trust` appended after the `--` separator (herdr rejects unknown
  options before `--` — found live by the dogfood worker itself).
- `openHerdrAgent` returns the started agent's name (null until
  `agent start` succeeded); the failure path stops ONLY an agent this
  attempt actually started.
- A failed spawn's registry row is marked `stopped: true` alongside
  `spawnError` — the fleet neither counts it against the cap nor
  refuses a respawn over it (partial mitigation of bro-wzo).
- The failure path releases the lease ALWAYS (the registry-entry check
  moved inside the guarded block — no slot leaks until TTL).

## Test

Unit tests `packages/cli/src/agent-connectors-herdr.test.ts` (4/4): the
adhoc phantom proceeds; a real step without a parent fails loud;
`claimRequired` adhoc probe miss never shortcuts; a real molecule step
spawns, claims and registers — with the cursor start argv asserting the
exact `['--', '--trust']` tail order and the bd/herdr call flows asserted
through shim logs. Live dogfood: `specs/bro-8zs-dogfood-report.md`.
