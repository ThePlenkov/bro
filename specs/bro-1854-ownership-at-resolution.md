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
  execution-context row keyed by session, hook cwd, host tool-call id,
  and exact command text;
- the execution row also records the working directories in which the
  bounded shell parser can prove the visible ownership verbs run. This
  keeps overlapping `cd ../worktree && bro act …` calls from claiming
  each other's sibling-worktree entries merely because they share hook
  cwd, verb, and command shape;
- the post-tool hook reads that row and accepts entries whose resolution
  time lies inside the tool-call execution window and whose cwd matches
  one parsed execution cwd after canonicalizing symlinked paths that
  still exist. A command whose comment/multiline shape the small lexer
  cannot prove is unparsable rather than an empty execution-cwd list.
Wildcard `cd` operands, plain relative operands vulnerable to `CDPATH`,
assignment-prefixed `cd`, and `env -C`/`--chdir` execution are likewise
unknown rather than falsely exact directories. An unparsable command
keeps the weaker
  time+command evidence rather than blocking the hook;
- when a host does not fire either pre-event (Devin is one), the hook
  degrades to matching ownership verbs plus hook-cwd locality, newest
  first;
- either exact or fallback correlation consumes at most as many entries
  per verb as the command text visibly invoked, so one post-tool event
  cannot drain every overlapping call's records;
- entries are consumed by atomic rename, so two post-tool hooks cannot
  both consume the same entry;
- entries are verb-matched (`wait` entries only for `act wait`, and so
  on), and unconsumed entries expire;
- proof-bearing entries are consumed even when the compound shell later
  fails (`bro act resolve … && false`): the mutation evidence is real
  even though the shell's success-only arming heuristic is not;
- the ACP seam keeps the announced command in a bounded in-memory
  toolCallId row because terminal `tool_call_update` events commonly
  omit `rawInput`. The completion uses that remembered command to consume
  the exact execution-window journal evidence; a missing completion can
  never grow the bounded map.

Exact attribution is impossible in the fully general case because hosts
do not expose hook identifiers to child processes and an unrestricted
shell can hide its execution cwd. This design chooses the strongest
available local evidence in order: exact session/tool-call/command
execution window, parsed execution cwd, bounded invocation counts,
atomic consumption, verb match, hook-cwd locality, then recency. Truly
indistinguishable simultaneous implicit commands in the same cwd remain
a documented edge; unparsable cwd evidence degrades conservatively
rather than blocking either command.

Thread-id mutations (`reply`, `resolve`, `resolve --unresolve`) use a
stricter attribution rule than ordinary target resolution: explicit and
current-branch targets are evidence, but the most-recently-open recency
row is never journaled for them. The mutation endpoint does not prove
that the guessed PR contains the thread, and publishing that guess would
block the session over unrelated work.

### Bare `git push`

A push cannot name the PR, but the act-state cache already carries
`headRef`, `state`, and the PR number from the session's own act probes.
The reader uses the same `stateCommonDir` root as the cache writer, so a
`BRO_STATE_DIR` pin applies to both sides. Cache rows are also filtered
by the repository encoded in their file name; a foreign row with the
same branch name is never local ownership evidence. Repository-key
matching is case-insensitive because the cache writer can carry the
host's canonical capitalization while the clone URL carries another
spelling of the same repository. The current repository is derived from
the origin URL through a bounded local git probe, never a host call.

The hook first establishes where the push ran. Bare commands use the
hook cwd; a plainly spelled unquoted `cd <path>` prefix is resolved
lexically so `cd ../feature-worktree && git push` reads that worktree's
branch and cache. Quoted paths, `pushd`/`popd`, multiple pushes, and
other ambiguous directory mutations are rejected rather than guessed.
A later checkout, switch, branch rename, or symbolic-ref mutation in the
same shell command is also rejected: the post-tool hook observes the
branch only after the whole command, so it cannot prove that the
surviving branch is the one that was pushed.

The push directory must resolve to the same git common directory as the
hook cwd. Linked worktrees therefore remain attributable, while
`cd /other/repo && git push` can never copy a foreign PR number into the
local session marker. Cache filenames are recognized with bounded string
operations rather than unbounded regular-expression repetitions.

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
or the checked-out branch when the destination is absent or the same
branch). Tag-only, all-branch, mirror, delete, and
dry-run pushes are excluded. Separate-value push options such as
`-o`/`--push-option` and `--receive-pack` are consumed before positional
remote/refspec parsing; `--repo` spellings are outside the attributable
subset because that option replaces positional-remote semantics. Simple
output redirections are removed together with their targets before Git
arguments are read; input redirection, here-documents, subshells, and
brace groups remain outside the attributable subset because the small
hook lexer cannot prove their execution context. Background `&`,
command/variable substitution, escaped words, pipelines, and separator
forms whose final status can hide a failed push are likewise outside the
attributable subset. Only a bare push or an `&&` chain can prove that a
successful shell result is the push's success. Shell comments are removed
before parsing, and malformed redirections fail closed rather than retain
the hook in its bounded lexer. Clustered short options
that encode dry-run/delete are rejected; clusters ending in push-option
`-o` still consume their separate value. A push without a written
refspec is also unattributable when any configured `remote.*.push`
refspec exists, because that configuration can replace the checked-out
branch as the push source, or when `push.default` is outside the
current-branch modes (`simple`, `current`, and `upstream`) because
`matching`/`nothing` cannot prove the checked-out branch was pushed.
Explicit `HEAD`/current-branch refspecs remain attributable, and every
written refspec is checked so a multi-branch push still records the
current-branch PR when one of its refspecs pushes that branch. Git's
`tag <name>` shorthand is not branch evidence. Before the cached origin
association is used, the positional or implicitly resolved remote is
compared with origin as a normalized repository identity; unrelated
backup remotes therefore remain unattributed, as do unresolvable remote
references. Because the hook shell tokenizer drops
quoted payloads, quoted refspecs are unparsable and therefore outside
the first implementation rather than optimistically treated as bare
pushes. A refspec that pushes some other branch is not attributed to
the session by this mechanism. If no usable cache row exists, ownership
cannot be established without a host call; the hook records nothing
rather than violating the host-free invariant.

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
  ownership; no cache row records nothing; foreign-repository rows are
  ignored.
- unit/e2e: a plainly spelled `cd ../worktree && git push` reads the
  pushed worktree; ambiguous directory mutations record nothing.
- unit: an ACP terminal update without `rawInput` still consumes the
  announced act command's resolution evidence.
