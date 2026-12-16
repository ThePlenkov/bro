---
template: brotocol/spec@2
id: BRO-13
title: Review gate and debt
status: active
area: review-gate
owns: []
beads: []
aliases:
  - bro-55t
  - bro-97lk
  - bro-b16er
  - bro-cye
  - bro-eqgx
---

## Problem

## Design

## Verify
<!-- markdownlint-disable -->



<!-- bro:migrated-content -->

<!-- Migrated source: specs/review-gate/bro-55t.md; preserved verbatim. -->

# bro-55t — debt trends: burn-down over time

## Problem

`bro debt status` answers "how much is open now" and `bro debt stats`
answers "whose findings get fixed". Neither answers "are we winning" —
the ledger holds the data (append-only harvest snapshots + `fixed_at`
stamps) but nothing reconstructs the series.

## Design

New subcommand in the same family as `stats`:

```text
bro debt trend [--by author|source|area] [--bucket week|day]
               [--since DATE] [--json]
```

- `packages/debt/src/trend.ts` — pure `buildTrend(records, bounds, opts)`,
  same group keys and fallback conventions as `groupStats`.
- Per-thread open interval reconstructed as `[firstSeen, closedAt)`:
  - `firstSeen` = earliest `harvested_at` across the append-only harvest
    snapshots containing the thread (the merged row carries the *latest*
    harvest time — wrong edge for "debt incurred"). New store export
    `readThreadBounds` returns first/last observation per `thread_id`.
  - `closedAt` = `fixed_at` when stamped; for a decided row without a
    stamp (pre-existing `duplicate` overlays), the last harvest
    observation — it was still open when last seen; else `null` → open
    through `now`. `open`/`claimed`/unknown statuses are undecided, same
    convention as `stats` fixRate.
- `applyDebtVerdicts` stamps `fixed_at` on `duplicate` too — a duplicate
  leaves the open pool like done/wontfix; unstamped it would ride the
  open line forever.
- `upsertRecords` clears `fix_pr`/`fixed_at` when the effective status
  isn't terminal — a reharvested duplicate reopens and must not carry a
  stale close stamp (the non-reopen branch only ever yields open/claimed).
- Buckets: UTC day or ISO week (Mon-start), labeled by bucket-start date
  `YYYY-MM-DD`. Default range: earliest `firstSeen` → current bucket;
  `--since` drops earlier buckets.
- Row per (bucket × group), dense (zero-filled): `bucket`, `key`
  (`all` when ungrouped), `opened`, `closed`, `open` — open counted at
  `min(bucketEnd, now)` so the current bucket is a live count.
- Output is TSV + `--json`, same contract as `stats`. No charting —
  the site dashboard (bro-xk0) consumes `--json`.

## Out of scope / approximations

- Overlay history is single-value — a done→reopen→done cycle collapses
  to the latest stamps. Documented, not event-sourced.
- Unparseable timestamps: a missing open edge is treated as "open since
  before the first bucket" (conservative — debt stays visible); a missing
  close edge as "still open".

## Plan

- [ ] `trend.ts` — `buildTrend` + bucket math; `groupKey` shared w/ stats
- [ ] `store.ts` — `readThreadBounds`; `fixed_at` on duplicate verdicts;
      clear `fix_pr`/`fixed_at` on non-terminal merge
- [ ] `index.ts` exports; cli `debt trend` + usage line
- [ ] `trend.test.ts` + `store.test.ts`/`stats.test.ts` additions
- [ ] docs: site `commands/debt.md`, `skills/debt/SKILL.md` (+ regen)


<!-- Migrated source: specs/review-gate/bro-97lk.md; preserved verbatim. -->

# bro-97lk — act wait: pending-watch marker for session-bound waits

## Problem

`bro act wait` (especially `--merge`) polls the PR gate inside a
session-bound process: when the agent's turn ends, the poll dies with it.
Retro sv-gt31 (sverka): the agent promised "will report when PR merges"
while `bro act wait --merge` ran in an exec-background shell tied to the
session; the shell died with the turn, the gate ran unwatched, and the
user found the PR still open. Nothing in the repo could see that a watch
had been promised and lost.

## Design

The bead offers a ladder — detached spawn (nohup/systemd-run/tmux), a
watcher-daemon, or at minimum a persisted "watch was pending on PR X"
marker. This spec takes the minimum rung deliberately: a marker cannot
keep the poll alive, but it turns a silent broken promise into a flagged
one at the next session start, which is where an agent can actually act
on it (`bro act status`, respawn the wait, or report). A detached spawn
would still need the same marker to be observable across sessions, so
this is the substrate either way.

- **Marker store** — `<git-common-dir>/bro/watches/`, one JSON file per
  running wait. The common dir (not the worktree's `.git`) so a watch
  started in one linked worktree is visible to sessions in every other.
- **`watchBegin(dir, w)`** — `waitForGate` drops a marker for the wait's
  lifetime: `{pr, link, pid, pidStart, merge, startedAt, timeoutMin}`.
  Filename is `pr-pid-random.json` — two concurrent waits on one PR each
  own their marker, so neither publish nor retire clobbers the other's.
  Write goes to `.tmp` then `renameSync` — a crash mid-write never
  leaves a partial marker. Before publishing, dead-pid markers for the
  same PR are retired (the new watch supersedes their stale promise);
  dead markers for other PRs stay so session start can still flag them.
- **`watchEnd(path)`** — removes the marker on settle, timeout, or
  throw. A watch that completes normally leaves no residue.
- **`listWatches(dir)`** — liveness per marker: `kill(pid, 0)` plus the
  watcher's `/proc/<pid>/stat` starttime (`pidStart`) so a reused pid
  doesn't read as a live watch. Unverifiable identity stays fail-open
  (alive). Malformed JSON, TTL-expired markers, `.retired` residue, and
  `.tmp` files old enough to be crash residue are pruned on the way
  through; a fresh `.tmp` is a publication in flight and is left alone.
  TTL is `max(24h, timeoutMin)` — the marker must outlive its own poll.
- **`watchRetire(file)`** — `renameSync` to `.retired` is the atomic
  claim: exactly one of two racing session starts wins, so a stale
  promise reports exactly once.
- **Connector surface** — the act connector's `sessionStart` lists
  watches *before* the awaited gate probe: watch lines are local fs
  only, so a slow network probe that blows the hook budget can't strand
  the stale-promise report. Dead pid →
  `stale act watch on <link>( — was set to merge on green) — the
  watching session died; check bro act status --pr N`, retired on
  report. Live pid → passive `act watch active on <link> (pid N)` —
  parallel work, not a broken promise.
- **Fail-open throughout** — no git dir, unwritable watches dir,
  unreadable marker, absent `/proc`: the wait still runs, the hook just
  has nothing to report. Marker plumbing must never break a poll.

## Out of scope / approximations

- The watch still dies with the session — the marker flags the broken
  promise, it does not resurrect the poll. A detached supervisor
  (`bro drive`-style daemon or nohup spawn) remains a valid later rung
  and would reuse this marker store for observability.
- pid→process identity relies on `/proc`; on platforms without it the
  liveness check is pid-only (fail-open, documented above).

## Plan

- [x] `act/pending-watch.ts`: `PendingWatch`, `watchBegin`, `watchEnd`,
      `watchRetire`, `listWatches`; unique marker paths, tmp+rename
      publish, `/proc` starttime identity, timeout-aware TTL
- [x] `act/wait.ts`: `waitForGate` accepts a `watch` option — begin on
      entry, end on every exit path
- [x] `act/connector.ts`: `sessionStart` reports stale watches first,
      live watches as passive context; atomic retire on report
- [x] `cli/act.ts`: `cmdWait` passes the marker payload (pr, link,
      merge flag, timeoutMin)
- [x] `pending-watch.test.ts`: publish/retire, prune paths (malformed,
      tmp residue, TTL), same-PR dead pid, pid-reuse identity, racing
      retire
- [x] `npm test` + typecheck, PR


<!-- Migrated source: specs/review-gate/bro-b16er.md; preserved verbatim. -->

---
scope:
  - packages/cli/src/commands/act.ts
  - packages/act/src/connector.ts
  - packages/cli/src/commands/act-wait.e2e.test.ts
  - skills/act/SKILL.md
  - site/content/docs/commands/act.md
---

# bro-b16er — act wait: self-detach option

## Problem

`bro act wait --merge --cleanup` still polls inside whatever process
armed it. In an exec-background shell that is the session itself: on
idle teardown or a turn end the shell dies, the wait dies, and the
recorded promise outlives the poller (night-stall retro bro-kmyvp —
the watch markers flag it stale only at the next session start).
`bro act rearm` already knows the resurrection shape — detached +
unref'd respawn, confirmed by the child's own marker — but nothing
lets the *arming* session pick that shape up front; the skill tells
agents to hand-roll `setsid`/`systemd-run`/tmux instead.

## Design

`bro act wait <PR> [wait flags] --detach` — self-detaching wait. The
parent resolves the target and flags, spawns the same `act wait`
argv (sans `--detach`) with `detached: true` + `unref()` — the
`respawnWatcher` spawn shape, shared — then confirms the child armed
by waiting for its live watch marker to appear, prints the pid and
exits. The wait, its `--merge`/`--cleanup`, and its marker are then
owned by a process no session teardown can reach.

- **Flag surface** — the child replays the whole wait contract:
  `--interval`, `--timeout`, `--merge`, `--cleanup`, `--bead`, the
  merge strategies (`--squash`/`--rebase`/`--admin`). `--cleanup`
  without `--merge` is rejected in the parent — a detached child
  erroring after the settle would report into a log nobody watches.
- **The record** — the child's own marker under
  `<git-common>/bro/watches/` is the durable record (pid + mode +
  workdir + bead): `act status` sees it, `act rearm` resurrects it,
  session-start flags it dead. No second registry.
- **The log** — the child's stdout/stderr appends to
  `<git-common>/bro/act-wait-<pr>.log` (capped like
  `post-merge.log`) so a detached wait's poll lines and settle
  verdict stay inspectable; `stdio: 'ignore'` is the fallback when
  the log can't be opened. `act rearm` respawns ride the same file —
  detached is detached, however it got there.
- **Confirmation** — same rule as rearm's: a resolved pid means the
  child's live marker was seen; a child that exited before arming
  reports failure (exit 1, log path named); a child still alive at
  the 10s deadline reports `marker pending` — honest, since its
  marker may land late and the pid is real either way. A child that
  exits 0 during arming is neither: an already-set gate finishes the
  wait (and its `--merge`) inside the spawn, so the parent reports
  `settled` instead of claiming a dead pid is watching — the marker
  window on an instant settle is a race the parent can lose.
- **Parent does less, not more** — `resolvePr` + flag validation
  stay up front so a typo'd PR or bad flag fails where the user
  reads stderr; auth still gates inside the child (the marker
  deadline catches a child that dies on it).

## Out of scope

- No dedup against an already-live watch on the same PR — a second
  `act wait` has never refused that; coverage markers reconcile it.
- Session-surviving merge supervision beyond the wait itself
  (`bro drive --every`) stays the fleet-wide answer.

## Plan

- [x] `cli/commands/act.ts`: `--detach` on `wait`; shared
      detached-spawn + marker-confirm helper; `respawnWatcher`
      delegates to it and gains the log; per-PR log under
      `<git-common>/bro/`
- [x] `act/connector.ts`: stop-gate nudge names `--detach` instead
      of hand-rolled setsid
- [x] `skills/act/SKILL.md`, `site/content/docs/commands/act.md`:
      `--detach` in the wait row and the watcher-survival policy
- [x] `act-wait.e2e.test.ts`: detach arms a confirmed live marker,
      detached `--merge` lands the PR after the parent exits,
      `--cleanup` without `--merge` refuses, `--json` shape
- [ ] `npm test` + typecheck, PR


<!-- Migrated source: specs/review-gate/bro-cye.md; preserved verbatim. -->

# bro-cye — debt collect: unbounded serial scan stalls on repos with many merged PRs

## Problem

`bro debt collect` with no filters defaults to `--last 50` merged PRs and
then scans each target **serially**: every PR costs 5-7 `gh` round-trips
(`pr view` meta, GraphQL `reviewThreads`, `pr view` labels, `pr edit`
×1-3, `pr view` updatedAt), each ~1-2s of `spawnSync`. On a repo with
~50-100 unprocessed merged PRs the run takes ~10min, emits only a per-PR
line with no progress/ETA, and reads as hung — users kill it mid-scan,
leaving a half-labeled queue. `debt watch` shares the same scan loop, so
the stall recurs every interval.

## Design

The root cause is per-PR serial round-trips, not the window size. Fix the
call shape, keep the semantics:

- **`ghAsync`/`ghJsonAsync`** in `@broject/core` — spawn-based async
  variants of the `gh` helpers so connector code can actually overlap
  host calls (the existing `Promise` facade signature on `reviewThreads`
  is async in name only while `gh()` blocks the loop).
- **`scanMergedPrs(targets, {concurrency, onProgress})`** — new OPTIONAL
  `ReviewFacade` fast-path: one bulk probe carrying meta + threads +
  labels + `updatedAt` per PR. GitHub implements it as chunked aliased
  GraphQL (`p0: pullRequest(number: N) {…}`, ~15 PRs per `gh api graphql`
  call, chunks at bounded concurrency). A PR with >100 threads falls back
  to the paginated `reviewThreads`. Missing map keys are probe failures —
  the caller falls back to the serial per-PR path, so partial scans still
  harvest.
- **`labelPrs(ops)`** — optional bulk label write: `gh pr edit
  --add-label/--remove-label` per PR under the same concurrency cap, then
  one chunked `updatedAt` re-query so callers get post-write cursors
  without a serial `pr view` per PR. Missing keys = failed writes (the PR
  stays unlabeled → rescan next run, self-healing).
- **CLI collect flow** becomes probe → commit: the bulk probe fills a
  scan map; the per-PR loop writes harvest rows + decides labels from
  probe-fresh labels (the probe replaces the old pre-write `labels()`
  re-fetch — same freshness, bounded by chunk latency); label writes +
  `markProcessedAt` cursors run after the loop, batched when the facade
  offers `labelPrs`. `debt:skipped` still wins — never written over, still
  earns a cursor. `--dry-run`, `--list-only`, `--thread-author` keep
  current behavior.
- **Progress** — the scan phase prints `probed i/N (~Xs left)` per chunk;
  the commit phase numbers its existing per-PR line `[i/N]`. The scan no
  longer looks hung even when the host is slow.

Fallback contract: connectors without the optional methods (and any PR
the bulk probe misses) run the exact serial path as today — correctness
never depends on the fast path.

## Plan

- [x] `core/gh.ts`: `ghAsync`, `ghJsonAsync` (spawn + Promise, same error shape)
- [x] `core/review.ts`: `MergedPrScan`, `ScanOpts`, optional `scanMergedPrs` + `labelPrs` on `ReviewFacade`; export from index
- [x] `debt/collect.ts`: extract pure `collectThreads` (meta+threads → records) out of `collectPr`; export
- [x] `github/reviews.ts`: `pooled` concurrency helper, `scanMergedPrs` (chunked alias query + per-PR threads fallback), `labelPrs` (parallel `pr edit` + chunked `updatedAt`), `reviewThreads` on `ghAsync`
- [x] `cli/debt.ts`: restructure `collectReviewThreads` — bulk probe, per-PR commit with `[i/N]` progress, batched label writes + cursors, serial fallback per PR
- [x] Tests: extend fake-gh harness for `scanMergedPrs`/`labelPrs`; `collectThreads` unit test
- [x] `npm test` + typecheck, PR


<!-- Migrated source: specs/review-gate/bro-eqgx.md; preserved verbatim. -->

# bro-eqgx — bro check: sverka as check executor, findings + stats back

## Problem

bro has no check facade. Repos that adopt sverka (terraform/stack-health)
run `sverka run` directly: bro can't surface per-step stats or findings,
can't gate on them, and the findings→beads direction has no ingestion
point. This bead lands the facade — execution + passthrough. Dedup of
findings into the debt ledger is a follow-up (deliberately out of scope —
it needs ledger schema work of its own).

## Design

New plugin `check` (CLI subcommand + skill + `check` config section —
plugin-shaped growth per AGENTS.md). `bro run` is taken (plan-file
executor, `kind`-routed); `check` collides with no doc verb/noun.

**sverka is the executor.** `bro check` spawns
`sverka run --format json` — the canonical machine contract — and parses
its envelope:

```json
{"command":"run","data":{"planId":"…","status":"success",
 "steps":[{"stepId","status","durationMs","exitCode","stdout","stderr","error"}…],
 "findings":N,"verdict":"…","summary":{…}},"durationMs":…}
```

`findings`/`verdict`/`summary` appear only under `--evaluate` (sverka
collects `*.sarif` from `.sverka/artifacts` and runs the policy gate).

**Binary resolution** (first hit wins):

1. `check.bin` in bro.config (path or command name — escape hatch)
2. `<root>/node_modules` walking up from the run root — the repo's own
   pinned install wins (stack-health case); the package entry
   (`sverka/dist/bin.mjs`, spawned via `process.execPath`) is
   preferred over `.bin` shims so Windows `.cmd` launchers never reach
   `spawn`
3. `sverka` on `PATH`
4. the `sverka` bundled with `@broject/bro` (new runtime dep —
   `bro check` works in any repo, not just ones that installed sverka)

Nothing resolving → exit 1 with an install hint. This is the same
shell-out posture bro takes with `gh`/`bd`/`git`; the bundled dep is the
fallback, not the contract.

**Config section** `"check"` (all optional):

```json
"check": {
  "bin": "sverka",            // override resolution entirely
  "config": "sverka.config.ts",
  "entry": "default",
  "executor": "host",          // host|docker → sverka --executor
  "evaluate": false            // pass --evaluate (SARIF collect + policy gate)
}
```

**Flags override config**: `--root <dir>` (default cwd), `--config`,
`--entry`, `--executor`, `--evaluate`, `--format text|json` (`--json`
alias — both spellings seen in bro), `-q/--quiet` and `-v/--verbose`
pass through to sverka.

**Output**

- text (default): one line per step — `✓ scan/gql 1.7s`,
  `✗ scan/rest-terraform exit 1 (error)` — then a totals line
  (`9 steps · 8 ok · 1 failed — 14.8s`), plus `findings: N · verdict: …`
  when evaluation ran. Failed steps also print a short stderr tail.
- `--format json`: the sverka `data` payload rewrapped as
  `{"command":"check","data":{…},"durationMs":…}` — passthrough, bro owns
  the envelope name only.

**Exit code** mirrors the executor: sverka's own code (0 clean; nonzero
on step failure or a failing policy verdict — sverka owns verdict→exit
mapping). Usage errors exit 2; unspawnable sverka or unparseable JSON
exits 1.

**COLLECTION_FAILED retry**: `--evaluate` on a config whose steps produce
no SARIF artifacts makes sverka emit `{"error":"COLLECTION_FAILED"}` and
lose the step stats. bro detects that payload, warns, and retries once
without `--evaluate` so the run report still lands (the flag/config then
wants fixing — the warn says so).

**Not in this PR**: findings→beads mapping + ledger dedup (needs the
debt-source seam), a `check` plan schema (flags suffice today), `bro
check` auto-wiring into `act`/the stop gate.

## Plan

- [x] spec (this file)
- [x] `packages/cli`: add `sverka` runtime dep (was `@sverka/cli`; the
      old name is deprecated and pinned a vulnerable MCP sdk — bro-u2dp5);
      `src/commands/check.ts`
      — binary resolution, spawn, JSON parse, text/json render, exit codes
      (config section split into `check-config.ts` — leaf module, avoids
      a plugins.ts↔check.ts init-time cycle)
- [x] `check` config section + plugin registration in `plugins.ts`
- [x] `check.test.ts` — scripted `sverka` shim (node, like testrepo's fake
      bd): resolution order, flag pass-through, success/failure exit codes,
      COLLECTION_FAILED retry, bad JSON, renderText
- [x] `skills/check/` SKILL.md + agents/openai.yaml; plugin copies regen'd
      by `npm run build` (gen-plugins)
- [x] dogfood: `bro check` against terraform/stack-health (repo-local
      sverka, 10 steps ok) and a tmp-dir smoke config (bundled fallback,
      failing step → exit 1, --evaluate COLLECTION_FAILED retry)
- [ ] PR; act gate; merge


<!-- Migrated source: specs/review-gate/spec.md; preserved verbatim. -->

---
parent: project
---

# review-gate — PR review loop + review debt

## Scope

`bro act` is the exit gate as code: threads, checks, SAST annotations,
AI-reviewer verdicts; resolve/reply/merge/wait mutations. `bro debt`
harvests unresolved review threads on merged PRs plus configured alert,
PR, and CI sources into the ledger and beads.

## Owns

```text
packages/act/     exit-gate, state, connector, plan
packages/debt/    collectors (review-threads, dependabot, code-scanning,
                  secret-scanning, stale-prs, failed-ci, sonarcloud),
                  ledger, store
skills/act/ skills/debt/
```
