# bro-1854 — record PR ownership at resolution time

## Problem

The bro-1623 coverage sweep learns which PRs a session owns from
`own:#<pr>` lines in the session's act-arm marker. Those lines are
currently produced only by matching numbers in the command text. Two
ownership paths carry no number in that text:

1. `bro act wait` (and the other ownership verbs) may resolve the PR
   implicitly from the current branch. The command line says only
   `bro act wait`; the number exists only inside the command.
2. A bare `git push` never names the PR. Once the session switches back
   to a neutral branch, neither the current-branch probe nor the sweep
   can see the pushed PR.

The sweep therefore misses exactly the PRs the session most often
pushed or watched, and the stop gate can allow an uncovered open PR to
be dropped.

## Decision

Ownership is recorded where the target becomes known, with the command
text scan retained as a fallback.

### Resolution journal for `bro act`

Every ownership verb (`wait`, `resolve`, `reply`, `merge`, `defer`,
`handoff`) journals its resolved target at resolution time. The journal
is local state under the repository common git dir:

```text
<git-common-dir>/bro/act-resolutions/<timestamp>-<pid>-<seq>.json
```

One entry is one resolution:

```json
{
  "v": 1,
  "at": 1730000000000,
  "pid": 1234,
  "cwd": "/repo/worktree",
  "verb": "wait",
  "repo": "owner/repo",
  "pr": 1854,
  "source": "branch"
}
```

Writes are best-effort, atomic (temporary file plus rename), and
fail-open: an unwritable or corrupt journal never changes the act
command's exit behavior. Repeated resolutions of the same PR inside one
CLI process journal once. Detached watcher children suppress journaling;
their arming parent's resolution is the session-visible ownership act.

### Hook correlation, not host calls

Hooks remain host-free. The post-tool hook for the same shell tool call
correlates journal entries with the command that just ran:

- the pre-tool and permission hooks opportunistically record an
  execution-context row keyed by session, cwd, and exact command text;
- the post-tool hook reads that row and accepts entries whose resolution
  time lies inside the tool-call execution window;
- when a host does not fire either pre-event (Devin is one), the hook
  degrades to matching ownership verbs plus cwd locality, newest first;
- entries are consumed by atomic rename, so two post-tool hooks cannot
  both consume the same entry;
- entries are verb-matched (`wait` entries only for `act wait`, and so
  on), and unconsumed entries expire.

Exact attribution is impossible in the general case because hosts do
not expose their hook session id or tool-call id to child processes and
parallel sessions may run identical commands. This design chooses the
strongest available local evidence in order: exact session/command
execution window, atomic consumption, verb match, cwd locality, then
recency. Cross-attribution of identical simultaneous implicit commands
in the same cwd remains a documented edge; both commands are ownership
commands in the same repository, so the failure cost is an extra sweep
probe rather than a hidden uncovered PR.

### Bare `git push`

A push cannot name the PR, but the act-state cache already carries
`headRef`, `state`, and the PR number from the session's own act probes.
For a current-branch push, the post-tool hook resolves:

```text
current branch  +  cached OPEN act state whose headRef is that branch
                  ↓
own:#<pr>
```

This is local-only and therefore hook-safe. The mapping is treated as
branch-association evidence, not freshness evidence, and is bounded by
the act-state store's retention window. The first implementation is
intentionally conservative: it covers bare/current-branch pushes
(`git push`, `git push <remote>`, and refspecs whose source is `HEAD`
or the checked-out branch). A refspec that pushes some other branch is
not attributed to the session by this mechanism. If no usable cache row
exists, ownership cannot be established without a host call; the hook
records nothing rather than violating the host-free invariant.

### Text scan remains fallback

The existing command-text scan is not removed. Explicit forms such as
`bro act wait 1854` and `gh pr merge 1854` keep writing `own:#1854`
directly. Journal-derived lines are deduplicated by the marker writer.

## Verification

- e2e: an implicit `bro act wait` journals the branch-resolved PR and
  the post-tool hook writes `own:#<pr>` into the session marker.
- e2e: after switching back to a neutral branch, the stop sweep still
  sees that owned PR and applies the coverage check.
- regression: explicit `bro act wait <pr>` behavior is unchanged.
- regression: a corrupt or unwritable journal never throws and never
  blocks the act command or hook.
- unit/e2e: a current-branch `git push` with a cached open PR records
  ownership; no cache row records nothing.
