# bro-1597 — top-level PR/MR notes are first-class act evidence

## Problem (observed)

`bro review act` inspects only resolvable review threads. GitHub reads
`pullRequest.reviewThreads`; GitLab's `toThreads` deliberately skips
`individual_note === true` and every discussion whose first note is not
resolvable. Advisory automation — requirement reconcilers, triage bots,
CI diagnosticians, summary reviewers — commonly posts top-level issue/MR
comments instead. Those comments can report unmet acceptance criteria or
actionable findings while `bro review act status` still reports
`open_threads=0` and `exit_gate=OK`, and `bro review act threads` gives
the agent nothing to read.

The blind spot is mechanical: the connector contract has no provider-
neutral top-level-note read, so the CLI, the exit gate, the ship formula,
and the `/act` skill cannot even fetch the evidence without host-specific
ad-hoc commands.

## Semantics

### Provider-neutral notes

`ReviewFacade` gains `reviewNotes(t): Promise<ReviewNote[]>`. A
`ReviewNote` is one top-level PR/MR note with `id`, `author`, `bot`,
`body`, `createdAt`, and `updatedAt`/`url` when the host exposes them.
It is deliberately not a `ReviewThread`: it has no resolve state and no
file/line anchor, and adding it must not change what either host counts
as a resolvable thread.

- GitHub reads `pullRequest.comments` (issue comments), paginated.
- GitLab reads MR discussions and returns non-system notes exactly where
  `individual_note === true || first.resolvable !== true`; the existing
  `toThreads` skip set becomes the note set. System notes never count.
  Thread and note projections share one in-flight discussions fetch, and
  notes carry the host note URL (`web_url` or the `#note_<id>` anchor).
- Bot marking uses host metadata when present plus the existing bot-name
  rules, extended by configured `act.botPatterns` at the act/domain
  layer rather than by changing connector thread semantics.

### CLI read

`bro review act notes [PR] [--since-head] [--author <login>] [--json]`
prints top-level notes. Human output is TSV, one note per row, with the
body whitespace-collapsed and bounded for display; `--json` returns the
normalized rows after filtering. `--author` is case-insensitive exact
login matching. `--since-head` scopes to the current PR head: a note is
in scope when it names the current head SHA, or when its latest activity
time (`updatedAt` when present, otherwise `createdAt`) is at/after the
head commit's authored/committer time when the host can supply that
timestamp. Latest activity matters because advisory bots often update one
standing comment instead of posting a new one. Hosts that cannot expose a head timestamp fail
open to unscoped notes with `headScoped: false` rather than dropping
evidence.

### Watched reviewers and optional gates

`bro.config.json` gains:

```json
{
  "act": {
    "botPatterns": ["^svc[.-]"],
    "noteReviewers": [
      {
        "author": "spec-reconciler-bot",
        "mode": "advisory",
        "blockPattern": "\\b[1-9][0-9]*\\s+Not met\\b"
      }
    ]
  }
}
```

`noteReviewers[].author` is required. `mode` is `advisory` (default) or
`gate`. `blockPattern` is a regular-expression source matched against the
latest head-scoped note body for that author. Patterns compile through
RE2JS rather than the native backtracking engine: the supported regex
syntax stays familiar, but catastrophic-backtracking expressions cannot
hang the gate and unsupported constructs are invalid configuration. A valid
`blockPattern` is the executable gate rule: matching the latest note blocks
regardless of whether the row is labelled advisory or gate, because the
operator explicitly named an actionable failure pattern. `mode: "gate"`
without a `blockPattern` cannot invent a verdict classifier and is a
configuration defect. Invalid patterns are configuration defects too; both
block loudly rather than being silently ignored. Advisory rows without a
pattern surface but never block by themselves.

`fetchPrActState` accepts the configured watched-note inputs, fetches
notes lazily through `reviewNotes`, derives the latest head-scoped note
per configured reviewer, and stores count plus per-reviewer summaries on
`PrActState`. A host without the optional `reviewNotes` capability can
produce no note evidence, but configured rows still evaluate locally:
valid rows count zero while invalid pattern/mode configuration still
blocks loudly. Note evidence belongs to open-PR gate evaluation: terminal
metadata (`MERGED`/`CLOSED`) settles without waiting on the optional notes
read, so a note-host failure cannot strand post-merge cleanup.
`evaluateExitGate` adds one blocker per gate-effective
reviewer whose latest head-scoped note matches `blockPattern`. With no
`noteReviewers` configured there is no additional host read, no output
row, and no behavior change.

`botPatterns` are length-bounded regular-expression sources used in addition
to the host/existing `*[bot]` and generated GitLab bot-name rules. They widen
bot detection for note filtering/reporting; they never make an author
disappear by default. An invalid bot pattern is inert — unlike a gate
`blockPattern`, bot classification is advisory and cannot justify blocking
the PR.

### Status surface

Human status prints `notes_on_head=N` when note reviewers are configured
and one indented line per watched reviewer with the latest head-scoped
note time and a short excerpt. JSON status carries the same structured
note summary under the PR state and the gate carries counts/blockers.
Advisory visibility never changes the default exit gate.

### Formula and skill contract

`ship-bead.formula.toml`'s `pr-gate` and the `/act` skill instruct the
agent to run `bro review act notes --since-head --json` beside `threads` and
`status`, read actionable top-level notes before closing the gate, and
avoid noisy acknowledgments to bots.

## What does not change

- Resolvable-thread semantics are unchanged. In particular GitLab
  `toThreads` keeps skipping exactly the notes now exposed through
  `reviewNotes`.
- Unconfigured repositories keep the current exit-gate behavior and host
  cost.
- Notes are read-only evidence: no resolve, reply, acknowledgment, or
  auto-dismiss mutation is implied.
- Reviewer checks, SAST, approval, veto, reopen, mergeability, and round
  semantics keep their existing meanings.

## Verification

- unit: GitLab discussion projection returns individual/unresolvable
  non-system notes and excludes system notes while `toThreads` remains
  unchanged.
- unit: GitHub issue comments map to provider-neutral notes, including
  pagination/bot metadata.
- unit: head scoping includes notes naming the head SHA and edited
  pre-head notes with post-head activity, and excludes clearly stale
  notes when head timing is available; unavailable timing fails open.
- unit: `blockPattern` gate evaluation blocks on the latest matching
  head-scoped note, passes clean verdicts, uses only the latest note per
  reviewer, and stays inert when unconfigured.
- unit: config parsing accepts `noteReviewers`/`botPatterns`, rejects or
  surfaces invalid patterns, and preserves defaults.
- cli/domain tests cover `act notes` TSV/JSON filtering by author and
  head scope.
