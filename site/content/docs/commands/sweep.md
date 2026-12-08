---

title: bro sweep
description: Bead lifecycle sweep — close stale open beads, harvest closed beads, then archive and prune.
---

Closed beads accumulate forever, and `bd prune` alone would burn lessons
nobody harvested. `bro sweep` gates the burn on a harvest marker: a
closed bead is **harvested** when it carries the `sweep:distilled` state
label. The marker is the gate's only input — no heuristics, no second
channel.

| Command                                              | What it does                                                                                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro sweep status`                                   | Read-only — harvested vs unharvested counts, age vs `sweep.olderThanDays`, the would-burn set                                                                              |
| `bro sweep open [--dry-run]`                         | Close stale open beads — landed-work orphans and dead-file debt rows — so they enter the harvest pipeline                                                                  |
| `bro sweep distill [--dry-run]`                      | Materialize harvest work — learn-cited beads auto-mark `sweep=distilled`; the rest pour as an agent molecule (`bro flow convoy run` / `bro fleet agents up` executes them) |
| `bro sweep run [--dry-run] [--force] [--no-flatten]` | The gated pipeline: gate → archive → sync-verify → `bd prune --older-than` → `bd flatten`                                                                                  |

## The open-bead staleness leg

`bro sweep open` composes `bd orphans --json` for landed-work detection —
bro does not re-scan commit history — and verifies the ids back against the
store before writing. `bd orphans --fix` is confirmation-interactive and has
no claim/prefix filter, so the write is bro's verified bulk close instead.
Dead-file detection applies only to debt beads with structured
`metadata.path`: the check is `existsSync` on that repo-relative path, never
regex extraction from prose.

Only beads in the current store's `issue_prefix` that are still
`status=open` and unassigned are write candidates. Claimed beads,
foreign-prefix beads, and non-open beads are filtered and rechecked before
each close — but the recheck and the write are not atomic, so a concurrent
claim or status change can still race the write. Reads and writes are bulk
`bd` operations; each close is a multi-id call (large queues split into
argv-bounded chunks) carrying positionally mapped reasons. `--dry-run`
prints the pre-write scan set without writing — the write-time re-probe
can still drop or amend candidates whose evidence went stale since the scan.

## The gate

`run` refuses while unharvested closed beads are older than
`sweep.olderThanDays` (default 30). A closed bead with no `closed_at`
also blocks — a row that can't be dated can't be proven safe.
`--force` is the explicit override; the refusal is the feature, so use
it only when the burn is intended.

The archive must land inside the synced set (`.agents/` or the
configured debt dir — see [`sweep.dir`](/docs/configuration#sweep)) so
`bro work sync` carries it to the data ref before prune runs.
