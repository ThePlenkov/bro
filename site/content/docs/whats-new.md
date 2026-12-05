---

title: What's New
description: Human-readable release notes — what each bro release lets you do, grouped by capability.
---

Release notes for people, not for `git log`. Every release gets one
section — what you can now do, grouped by capability, plus whatever
upgrading actually asks of you. The canonical ledger stays in
[CHANGELOG.md](https://github.com/ThePlenkov/bro/blob/main/CHANGELOG.md);
this page is its narrative twin.

## Since 0.3.0 — the rig grows a nervous system

The recent work is less about another top-level command than about making
the workflow legible across repositories, agents, and evidence:

### Rigs can talk without surrendering ownership

Mesh is now a transport facade, not a second source of truth. Rigs keep
their beads and git state sovereign while requests travel as `mesh/1`
envelopes. The NATS bridge uses the structured subjects
`mesh.<rig>.inbox` and `mesh.<rig>.reply`; the daemon owns the connection,
adopts an already-listening endpoint first, and reports the binding through
`bro doctor`. JetStream streams and explicit acknowledgements keep inbox
messages available while a rig is offline, with hub/leaf accounts narrowing
who may publish and consume. The existing `bro mesh` verbs stay the
operator surface: [mesh commands](/docs/commands/mesh) and the
[mesh design](/docs/design/mesh). (PRs
[#1570](https://github.com/ThePlenkov/bro/pull/1570)–[#1576](https://github.com/ThePlenkov/bro/pull/1576);
[spec](https://github.com/ThePlenkov/bro/blob/main/specs/mesh/BRO-10-mesh.spec.md).)

### Specs became a working subsystem

Product specs now have stable `KEY-N` identities and a lifecycle of their
own: `bro spec init`, `status`, `list`, `show`, `lint`, `migrate`, `check`,
`drift`, `new`, and `tree`. `check` audits bidirectional evidence and
reports `conformant`, `spec-ahead`, or `code-ahead`, with missing evidence
explicit. Start at the [spec command reference](/docs/commands/spec).
(PRs [#1556](https://github.com/ThePlenkov/bro/pull/1556)–[#1566](https://github.com/ThePlenkov/bro/pull/1566).)

### Benchmarks can compare the work, not the demo

BRO-20 adds the honest measurement boundary: an arena creates equivalent
checkouts, a run ledger records each trial, and a collector joins provider
usage with journal/OTEL evidence without turning unknown into zero. Paired
bare-vs-bro trials share task, revision, model, CI, and repeat; the report
keeps failed and partial rows visible. See the [benchmark command
docs](/docs/reference/benchmark) and [BRO-20
spec](https://github.com/ThePlenkov/bro/blob/main/specs/BRO-20-benchmark.spec.md).
(PRs [#1579](https://github.com/ThePlenkov/bro/pull/1579)–[#1581](https://github.com/ThePlenkov/bro/pull/1581).)

### The CLI contracts its edges

Commands now return a typed `CommandError`; the dispatcher owns exit
translation, and an AST boundary check keeps command modules from bypassing
that contract. `bro next` also orders work by unblocking leverage, so the
next item is the one that releases the most downstream work first. (PRs
[#1542](https://github.com/ThePlenkov/bro/pull/1542)–[#1545](https://github.com/ThePlenkov/bro/pull/1545)
and [#1553](https://github.com/ThePlenkov/bro/pull/1553).)

### Skills install what they say they install

The locked skills installer is pinned, names every locked skill in
`--dry-run`, refuses to replace a drifted copy, restores the committed
lockfile after install, and surfaces the actual reason when installation
fails. (PRs [#1209](https://github.com/ThePlenkov/bro/pull/1209),
[#1215](https://github.com/ThePlenkov/bro/pull/1215), and
[#1218](https://github.com/ThePlenkov/bro/pull/1218)–[#1220](https://github.com/ThePlenkov/bro/pull/1220).)

## 0.3.0 — the rig wakes up

### Watch a worker think

A running agent used to read as "frozen, then — everything at once."
The wire always streamed; nothing surfaced it. Now it does:

- **`bro fleet agents log <ref> --follow`** (flat alias
  `bro agents log --follow`) — a live tail of any managed agent's
  recorded log, by agent id or molecule step. Janitor truncation and
  respawn-reopen are announced on stderr, never silently skipped;
  stdout carries log bytes only, so it pipes clean.
- The same tail over HTTP:
  **`GET /api/v1/agents/<ref>/log?follow`** on `bro fleet serve` —
  server-sent events, gated by the serve bearer token (agent logs can
  carry secrets; loopback alone is not the auth boundary).
- Underneath, a generic seam: ACP `onUpdate` notifications are now a
  streaming surface providers can ride — `chat`/`call` stream where
  the backend supports it, and the acp conductor keeps one session
  per client conversation instead of respawning per turn.

### `bro fleet serve` grew a catalog

The HTTP facade stopped being a pile of hand-written routes:

- **`GET /api/v1/planes`** — the plane index: every registered plane
  with declared reads, verbs, and live capabilities. Reads
  (`/api/v1/planes/<plane>`, `/<plane>/<read|ref>`) and verbs
  (`POST /api/v1/planes/<plane>/<verb>`) are generated from the same
  descriptors the MCP server consumes — REST and MCP can never
  disagree about what a plane exposes.
- **`GET /ui`** — a dashboard generated from that index: one panel
  per plane, live capability badges, degraded planes dim instead of
  faking empty lists, and an SSE upgrade when the events plane can
  stream. The index _is_ the layout contract.
- **`GET /api/v1/events/stream`** — server→client SSE over the local
  bus with native `Last-Event-ID` resume; `asyncapi.json` ships the
  generated schema next to it.
- The **ACP conductor** re-landed: `POST /v1/messages` rides
  `devin acp` — claude-class models through the operator's existing
  devin auth, no Anthropic key — now with image content blocks on the
  wire and retained sessions (see
  [the provider plane](/docs/commands/status)).

### One engine under the orchestration

`loop`, `drive`, and `convoy` each reinvented fragments of the same
lifecycle. The rig engine is the single state machine they now share
— worktree = materialized work item, replay from durable state as the
resume model:

- **`bro work queue <subject>`** — frame-scoped intake: rank-ordered
  items (`ls`, `bump`, `rm`) that promote to drill frames with
  `bro work queue drill <id>` — the queue is labels on beads, so it
  syncs with the store.
- **`bro work drill park --wake "<predicate>"`** /
  **`bro work drill wake`** — a frame can suspend itself until
  something is true; the waiting stack (`waiting`) stops cluttering
  the active set.
- **`bro fleet agents up <step>`** mints the worktree itself —
  enter → claim → spawn is one transition. No more manual
  `git worktree add` mid-flow.
- **`bro rig next`** — the engine's stateless re-entry verdict
  (`step|gate|wait|done|blocked`); loop and drive re-entry now ride
  it instead of keeping private schedulers.

Design notes: [the rig engine](/docs/design/rig-engine).

### A human in the merge gate

`drive.merge:auto` could land agent output with zero human sign-off —
a green exit gate meant threads, CI, reviewers, and SAST settled, never
that a human approved the code. **`act.requireApproval: true`** (in
`bro.config`) adds the sign-off: auto-merge waits for a trusted human's
approving review **on the PR's current head** — the latest decision
review per reviewer decides, a standing `CHANGES_REQUESTED` vetoes, bot
approvals never count, and **`act.approvers`** narrows "trusted" to
named logins so a machine account can't sign off on the agent's own
output. GitLab approvals map lazily — probed only while the gate is on
— and an unanswerable probe reads as _not approved_, never a pass. On
GitLab, current-head binding rides the project's
reset-approvals-on-push rule; keep `drive.merge: 'never'` plus branch
protection as the server-side boundary either way.

### The site you're reading

The docs caught up with the product: the landing rewritten around one
job-to-be-done ("your agent opened a PR — who drives it to merge?"),
a [glossary](/docs/glossary) — one line per concept — a generated
[command reference](/docs/reference/agents) with one page per registry
command so docs can't drift from the CLI, a curated
[design section](/docs/design/rig-engine) for the load-bearing specs,
and this page.

### Upgrading to 0.3.0

- **Package:** `@theplenkov/bro` is deprecated — install
  **`@broject/bro`** (`npx -y @broject/bro@0`). The npx pin now
  derives from the plugin's own major, so it can't lag a release
  again.
- **Commands:** nothing was removed. Grouped spellings
  (`bro <group> <member>`) are canonical; flat spellings still
  dispatch. The `flatDeprecated` knob shipped — a flagged flat name
  warns once and points at its grouped form — and no built-in name is
  flagged yet. Retirement, when it comes, is per-name, never in bulk.
- **Config:** `act.requireApproval` defaults off — opt in for human
  sign-off on auto-merge.
- **Also in the ledger:** `bro fleet status` surfaces stale-checkout
  drift (a sync row when you're behind upstream); worktree removal
  refuses while processes are rooted in it; drive enumerates
  remote-only fleet branches as PR candidates; a devin session plane
  rides a read-mostly connector; the claude-plugin dogfood scenario
  joined the self-test runbook. Fixes, test work, and CI bumps stay
  in [CHANGELOG.md](https://github.com/ThePlenkov/bro/blob/main/CHANGELOG.md).
