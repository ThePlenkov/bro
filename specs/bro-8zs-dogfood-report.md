# bro-8zs dogfood — worker 1 report (herdr connector)

> Verbatim worker report from the live dogfood (cursor agent, GLM 5.3 Flash
> Max, herdr workspace w58 / worktree wt1), operator notes appended at the end.

worker1 done.

## Phase 1 — done

- `worker1-marker.txt` created in this worktree (wt1), containing `herdr-worker-1-ok`.
- This report created with the scripted line.

## Phase 2 — nested spawn: BLOCKED twice (never executed to completion)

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

Fleet admission passed (4/8). `herdr worktree open --trust-repository` SUCCEEDED, creating herdr workspace `w5A` for `bro-herdr-dogfood-wt2` (trusted, `--no-focus`). Then bro's connector ran `herdr agent start <name> --kind cursor --pane <pane> --trust` and installed herdr 0.9.5 rejected the flag — `agent start` supports only `--kind/--pane/--timeout`. The `--trust` arg is hardcoded in `agent-connectors/herdr.ts` `startAgentArgs()` for cursor kind (no config knob). Filed as bead `bro-herdr-dogfood-3to`.

## Residue from attempt 2 (reported, not cleaned)

- Registry: third phantom `adhoc-693fae9e` (agent `herdr-5e68a927`, worktree wt2, `spawnError: "herdr agent start failed — unknown option: --trust"`) — fleet now 4/8, still 3 phantoms + this session.
- Herdr: orphaned workspace `w5A` (`bro-herdr-dogfood-wt2`) with an idle root shell pane. Not closed — workspace teardown belongs to the operator; one command: `herdr workspace close w5A` (or leave it; a fixed re-spawn opens fresh).

**Attempt 3 — operator-ordered retry (~18:44, "fleet cap is raised now")** — identical result (exit 1, ~3.8s):

```text
error: herdr agent start failed — unknown option: --trust
```

Fleet admission passed (5/8 at write time), `worktree open` reused orphan workspace `w5A` (idempotent — no new workspace), `agent start --kind cursor ... --trust` rejected by herdr 0.9.5 again. Leaked phantom #4: `adhoc-5cdcd3a1` (agent `herdr-0df2d36a`, worktree wt2, spawnError recorded). Expected before running: bro dist unchanged (built 18:34, before the bug was first hit) and herdr still 0.9.5 — the `--trust` incompatibility (`bro-herdr-dogfood-3to`) is the real blocker, not the fleet cap.

Every further retry of the exact command leaks one more phantom entry (workspace count stays stable — `worktree open` reuses `w5A`), so retries were stopped after this confirmation.

## Verdict (worker, at the time of the blocked attempts)

- Steps 3–5 not executable: no herdr agent was ever started in wt2 (`herdr agent list` shows no agent with cwd ending in `bro-herdr-dogfood-wt2`), `/home/pplenkov/scratch/bro-herdr-dogfood/nested-marker.txt` does not exist, and no agentId was produced by step 2 — so no "nested spawn ok" line can be honestly appended.
- Nothing committed, nothing pushed.
- Dogfood value: reproduced `6p4` end-to-end and discovered `3to` (`--trust` vs herdr 0.9.5) — the current dev build cannot complete ANY cursor-kind herdr adhoc spawn.

## Final outcome (operator, after the separator fix)

Attempt 3's failure was a race: the worker ran between two rebuilds and got the
interim dist whose `--trust` rode BEFORE the `--` separator (herdr parsed it as
its own option). After the rebuild landed the fix (`"--", "--trust"` verified in
`dist/connectors-*.js`), attempt 4 completed the whole chain:

```text
nested spawn ok — agentId herdr-aa1033da (step adhoc-de246800, herdr agent adhoc-de246800-c8ad53dc in wt2 pane w5A:p1, settled idle; /home/pplenkov/scratch/bro-herdr-dogfood/nested-marker.txt verified with contents ok; no agents spawned by nested agent, nothing committed)
```

Chain proven end-to-end: session agent → `bro agents run --connector herdr` →
worker #1 (cursor / glm-5p3-flash, herdr workspace w58) → worker #1 spawned
agent #2 through the same connector → agent #2 wrote the marker → worker #1
waited (`herdr agent wait`), verified the marker, and reported. Note: the
nested spawn went through `agents run`, so the registry row carries no
`delegatedBy` — that stamp rides `bro fleet delegate --detach`.
