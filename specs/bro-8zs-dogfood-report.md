# bro-8zs — herdr connector fixes + dogfood evidence

> **Non-spec artifact** (fix-note + evidence), per the spec contract: the
> owning product spec for connectors is `specs/BRO-18-agents.spec.md`, and
> this bead declares it via a `spec:` link. This file records the defect,
> the fix and the live dogfood run.

## The defect chain (three root causes + one race)

1. **Adhoc phantom spawns refused.** `bro agents run --connector herdr` /
   `bro fleet delegate --detach --connector herdr` mint a phantom
   `adhoc-<hex>` step (spec bro-fqen0: no bead, no claim — the registry
   row is the only record), then died with `cannot resolve adhoc-<hex>`:
   the connector ran `stepParent` unconditionally, and a minted adhoc
   step has no bd row.

2. **Workspace anchor broke on the sibling worktree layout.** The
   connector anchored the herdr workspace at `dirname(ctx.dir)` — valid
   only when the worktree is a CHILD of the main checkout. bro's linked
   worktrees are siblings (`<repo>--<slug>` beside `<repo>`), so herdr
   received a plain directory and refused (`not_git_worktree`).

3. **Fabricated commit verdict (legacy double-write).** The connector ran
   `prepareSpawn` — which owns the claim and the registry row under the
   modern contract — and then `commitSpawn` with a hand-built run whose
   `claimed: existing !== undefined` re-read the registry AFTER
   prepareSpawn had already written the row. Always true for a fresh
   spawn → a spurious `rebind --assignee` on every spawn (conflict on
   phantoms, wrong assignee on real steps).

4. **Trust dialog raced the prompt delivery.** The workspace was opened
   untrusted and the agent started without `--trust`; the fresh
   workspace's trust dialog swallowed the delivered brief, leaving an
   idle worker that never saw its instructions.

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
  attempt actually started — a molStep-derived stop against a
  not-yet-started attempt could hit an earlier broken run's live agent
  under the same name.
- A failed spawn's registry row is marked `stopped: true` alongside
  `spawnError` — the fleet neither counts it against the cap nor
  refuses a respawn over it (partial mitigation of bro-wzo).
- The failure path releases the lease ALWAYS (the registry-entry check
  moved inside the guarded block — no slot leaks until TTL).

## Dogfood (live run, cursor agent · GLM 5.3 Flash Max · herdr workspaces)

The chain proven end-to-end: session agent → `bro agents run --connector
herdr` → worker #1 (workspace w58 / worktree wt1) → worker #1 spawned
agent #2 through the same connector → agent #2 wrote the marker →
worker #1 waited (`herdr agent wait`), verified the marker, and
reported. Registry rows carried `backend: herdr · provider: cursor ·
model: glm-5p3-flash` with worktree and log paths. The nested spawn went
through `agents run`, so its row carries NO `delegatedBy` — that stamp
rides `bro fleet delegate --detach`; use it when the chain must be
auditable in the registry.

### Worker report (verbatim)

# bro-8zs dogfood — worker 1 report (herdr connector)

worker1 done.

## Phase 1 — done

- `worker1-marker.txt` created in this worktree (wt1), containing `herdr-worker-1-ok`.
- This report created with the scripted line.

## Phase 2 — nested spawn: BLOCKED three times (attempts 1–3; all worker-side), attempt 4 succeeded

Exact command run (as scripted), attempt 1 at ~18:36:

```text
node /mnt/wsl/workspace/ubuntu/bro--herdr-adhoc-spawn/packages/cli/dist/index.js agents run --connector herdr --worktree /home/pplenkov/scratch/bro-herdr-dogfood-wt2 --beads-dir /home/pplenkov/scratch/bro-herdr-dogfood/.beads --json create file /home/pplenkov/scratch/bro-herdr-dogfood/nested-marker.txt containing ok then stop, do not spawn agents, do not commit.
```

**Attempt 1 — refused at fleet admission** (exit 1, ~2s):

```text
error: fleet cap reached — 3/3 agent slots occupied (fleet.maxConcurrent in bro.config) — spawn of adhoc-f8180992 refused
```

Root cause (bead `bro-herdr-dogfood-6p4`): the registry held 2 phantom `running` entries from earlier failed spawns (both with recorded `spawnError` "herdr worktree open failed — not_git_worktree", no live agent, dead lease PIDs). Fail-closed liveness counts them against the cap; `agents prune` reaped nothing (`{"pruned":[],"skippedDegraded":[]}`) and `agents down <phantom>` refused ("survived the stop signal — still running (pid unknown) — not safe to respawn" — the herdr stop call matches no agent and is read as still-alive). No state was hand-edited.

A `bro.config.local.json` then appeared in the main repo (18:40, not written by this worker) raising `fleet.maxConcurrent` to 8 and setting `spawn.externalBlock: false`.

**Attempt 2 — same exact command, ~18:44 — died one layer deeper** (exit 1, ~2.5s):

```text
error: herdr agent start failed — unknown option: --trust
```

Fleet admission passed (4/8). `herdr worktree open --trust-repository` SUCCEEDED, creating herdr workspace `w5A` for `bro-herdr-dogfood-wt2` (trusted, `--no-focus`). Then bro's connector ran `herdr agent start <name> --kind cursor --pane <pane> --trust` and installed herdr 0.9.5 rejected the flag — `agent start` supports only `--kind/--pane/--timeout`. The `--trust` arg was hardcoded in `agent-connectors/herdr.ts` `startAgentArgs()` for cursor kind (no config knob). Filed as bead `bro-herdr-dogfood-3to`.

## Residue from attempts 2–3 (reported, not cleaned by the worker)

- Registry: further phantoms `adhoc-693fae9e` (agent `herdr-5e68a927`) and `adhoc-5cdcd3a1` (agent `herdr-0df2d36a`), both with `spawnError` recorded — fleet slots stayed occupied until the operator raised the cap.
- Herdr: orphaned workspace `w5A` (`bro-herdr-dogfood-wt2`) with an idle root shell pane. Note: `worktree open` is idempotent per path — a fixed retry REUSES `w5A` rather than opening a fresh workspace (proven by attempt 3's log), so recovery must close it explicitly (`herdr workspace close w5A`); a stale pane survives until then.

**Attempt 3 — operator-ordered retry (~18:44)** — identical result (exit 1, ~3.8s): the `--trust` flag was passed WITHOUT the `--` separator, herdr 0.9.5 rejected it again, and phantom #4 leaked (`adhoc-5cdcd3a1`). The worker's own pre-flight expectation ("bro dist unchanged, built 18:34") was correct — it ran in the window between two rebuilds.

Every further retry of the exact command leaks one more phantom entry (workspace count stays stable — `worktree open` reuses `w5A`), so retries were stopped after this confirmation.

## Verdict (worker, at the time of the blocked attempts)

- Steps 3–5 not executable: no herdr agent was ever started in wt2 (`herdr agent list` shows no agent with cwd ending in `bro-herdr-dogfood-wt2`), `/home/pplenkov/scratch/bro-herdr-dogfood/nested-marker.txt` does not exist, and no agentId was produced by step 2 — so no "nested spawn ok" line could be honestly appended.
- Nothing committed, nothing pushed.
- Dogfood value: reproduced the adhoc defect end-to-end and discovered the separator defect — the dev build could not complete ANY cursor-kind herdr adhoc spawn until the `--` separator fix landed.

## Final outcome (operator, after the separator fix)

Attempt 3's failure was a race: the worker ran between two rebuilds and got the
interim dist whose `--trust` rode BEFORE the `--` separator (herdr parsed it as
its own option). After the rebuild landed the fix (`"--", "--trust"` verified in
`dist/connectors-*.js`), attempt 4 completed the whole chain:

```text
nested spawn ok — agentId herdr-aa1033da (step adhoc-de246800, herdr agent adhoc-de246800-c8ad53dc in wt2 pane w5A:p1, settled idle; /home/pplenkov/scratch/bro-herdr-dogfood/nested-marker.txt verified with contents ok; no agents spawned by nested agent, nothing committed)
```

Teardown note: the operator closed the workspaces (w57/w58/w5A) after the run;
the herdr-side stop of the two live agents was refused by `agents down`
("not safe to respawn" — the pane died first), which is recorded under
bro-wzo rather than hand-forced.

## Verification summary

- Unit tests `packages/cli/src/agent-connectors-herdr.test.ts` (4/4): adhoc
  phantom proceeds; real step without parent fails loud; `claimRequired`
  adhoc probe miss never shortcuts; real molecule step spawns, claims and
  registers; the cursor start argv asserts the exact `['--', '--trust']`
  tail order.
- `npm run check:sast` — 0 issues.
- Follow-up found by the dogfood (separate issue): registry hygiene —
  `spawnError`'d phantom rows occupy fleet-cap slots, `agents prune` reaps
  nothing for them, `agents down` refuses when the pane died first
  (bro-wzo). The `stopped: true` failure patch in this PR removes the
  herdr-spawn contribution to that class going forward.
