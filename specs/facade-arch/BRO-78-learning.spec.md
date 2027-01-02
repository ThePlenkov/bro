---
template: brotocol/spec@2
id: BRO-78
title: bro learning facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-78-learning.spec.md
beads: []
aliases: []
---

## Problem

bro's self-improvement loop is today scattered across raw backend access:
lessons live in bd kv behind `bro learn`, retrospects and prevention intents
are task beads behind `bro retro`/`bro wtf`, drill frames descend into beads
directly, and intake queues manipulate the same store. Each of these is a
retrospective artifact — knowledge about how work went, captured so the next
session does better. Ratified decisions assign all of it to one facade:
**learning owns ALL retrospective artifacts** (retrospects, lessons, drill
frames, intake queues). `memory.write` episodes are operational session
episodes only and must never carry lesson or drill state (BRO-71); goals
belong to `coordinate`, not here.

The facade exists so that capture, quarantine, promotion, and probe of
organizational knowledge are stable contracts independent of bd — and so
that the trust boundary of BRO-66 is enforceable: anything captured or
distilled is quarantined until human approval, and nothing quarantined may
reach an agent prompt.

## Design

### Machine surface and common envelope

`learning` is a facade plugin. Its slots are governed by BRO-62/BRO-63;
setup resolves implementations into `bro.lock` and runtime never rediscovers
them. The canonical machine interface is `bro learning <op> --json` with the
BRO-71 envelope: opaque string identifiers, RFC 3339 timestamps, `actor` on
every mutation, `idempotencyKey` on creation, `CommandResult`/`QueryResult`
with provenance, tagged-union multi-source fan-out, and empty/error/timeout
always distinct. This spec uses BRO-71's `Actor`, `Provenance`, `Failure`,
and envelope types unchanged.

| slot | contract |
| --- | --- |
| `learning.command` | `command` 1.0.0; modes `["single"]`; timeout 10,000 ms |
| `learning.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

Flat and group aliases — `bro learn`, `bro drill`, `bro retro`,
`bro retrospect`, `bro wtf`, `bro unwind`, `bro queue` — are compatibility
shims over these operations and retire after one major cycle (ratified
decision 4). `wtf` is exactly `capture` with verbatim body; `unwind` is
exactly `frame.up`. The shim layer adds no semantics.

### Artifact types

```ts
type LessonState = "draft" | "quarantined" | "active" | "retired";
type Lesson = {
  id: ID; revision: string; state: LessonState;
  title: string; body: string; tags: string[];
  scope: "global" | "project" | "local";
  source: { kind: "manual" | "capture" | "distill"; frameId?: ID; retroId?: ID };
  contentHash: string;            // lowercase hex SHA-256 of canonical body
  createdAt: string; updatedAt: string; promotedAt?: string; promotedBy?: Actor;
};

type RetroStatus = "captured" | "recorded" | "closed";
type PreventionKind = "task" | "skill" | "rule" | "config";
type PreventionAction = {
  id: ID; kind: PreventionKind; body: string;
  state: "proposed" | "projected" | "rejected" | "done";
  projection?: { facade: "task"; id: ID };   // work reference, portable as provenance only
};
type Retro = {
  id: ID; revision: string; status: RetroStatus;
  trigger: string;                // what went wrong or unusually well
  verbatim: string;               // the raw vent; never rewritten
  summary?: string;               // written at record time, not capture time
  prevention: PreventionAction[];
  capturedAt: string; recordedAt?: string; actor: Actor;
};

type FrameStatus = "active" | "parked" | "waiting" | "done";
type DrillFrame = {
  id: ID; parent?: ID; status: FrameStatus;
  scope: ID[];                    // task ids this frame descends into; references only
  question: string;               // why the frame was entered
  result?: string;                // outcome memo, written on frame.up
  preventionMemo?: string;        // prevention intent captured on frame.up
  depth: number;                  // 0 for a root frame
  enteredAt: string; closedAt?: string; actor: Actor;
};

type QueueItemStatus = "queued" | "promoted" | "dropped";
type QueueItem = {
  id: ID; frame?: ID;             // frame-scoped intake; absent means root intake
  rank: number;                   // ordering key within (frame,status="queued")
  body: string; status: QueueItemStatus;
  projection?: { facade: "task" | "frame"; id: ID };
  createdAt: string; actor: Actor;
};
```

All four artifact types are retrospective artifacts: they record how work
went or what to do differently. None of them is operational session state;
`memory.write` must never carry them (BRO-71 boundary, ratified decision 6).
A learning implementation MAY fill `memory.query` as a read-only provider
returning `kind:"lesson"` for `active` lessons only — never `draft`,
`quarantined`, or `retired` ones, and never frames or retrospects.

### Commands

```ts
type LearningCommandInput =
  // retrospects
  | { op: "retro.capture"; trigger: string; verbatim: string; actor: Actor; idempotencyKey: string }
  | { op: "retro.record"; id: ID; summary: string; prevention: { kind: PreventionKind; body: string }[]; actor: Actor }
  | { op: "retro.close"; id: ID; actor: Actor }
  | { op: "retro.prevent.update"; retroId: ID; actionId: ID; state: "projected" | "rejected" | "done"; projection?: { facade: "task"; id: ID }; actor: Actor }
  // lessons
  | { op: "lesson.add"; title: string; body: string; tags?: string[]; scope: Lesson["scope"]; source?: { kind: "manual" | "capture" | "distill"; frameId?: ID; retroId?: ID }; actor: Actor; idempotencyKey: string }
  | { op: "lesson.promote"; id: ID; actor: Actor }
  | { op: "lesson.retire" | "lesson.forget"; id: ID; actor: Actor; reason?: string }
  // drill frames
  | { op: "frame.down"; question: string; scope?: ID[]; parent?: ID; actor: Actor; idempotencyKey: string }
  | { op: "frame.up"; id: ID; result: string; preventionMemo?: string; actor: Actor }
  | { op: "frame.park" | "frame.wake"; id: ID; actor: Actor }
  | { op: "frame.distill"; id: ID; actor: Actor; idempotencyKey: string }
  // intake queue
  | { op: "queue.add"; frame?: ID; body: string; rank?: number; actor: Actor; idempotencyKey: string }
  | { op: "queue.bump"; id: ID; rank: number; actor: Actor }
  | { op: "queue.rm"; id: ID; actor: Actor; reason?: string }
  | { op: "queue.promote"; id: ID; actor: Actor; idempotencyKey: string };
```

`retro.capture` is the vent path (`wtf`): it stores the verbatim text
unmodified and returns a `captured` retro. Capture never summarizes, never
classifies, never projects anything — it is the zero-judgment write.
`retro.record` attaches the deliberate summary and proposed prevention
actions, moving the retro to `recorded`; the verbatim is immutable forever.
`retro.close` is terminal and idempotent. TOML retro plan files are
migration glue only (ratified decision 3): a `record` adapter may accept the
legacy plan encoding during migration, flagged `deprecated` in diagnostics,
and the adapter retires with the alias shims. The canonical input is the
typed `prevention` array above.

Prevention actions are **projections into other facades**, never direct
backend writes. A `task`-kind action becomes a task only through the locked
`task` facade; the learning implementation emits the projection request and
records the returned reference in `projection`. A learning implementation
must never create, mutate, or close tasks through any other channel —
agents never touch trackers directly, and neither do facade implementations
on an agent's behalf. `skill`/`rule`/`config` actions are proposed artifacts
for other planes; v1 records them without projecting.

`lesson.add` carries explicit provenance in `source` because provenance
determines the initial state: an absent `source` or `kind:"manual"` creates
a `draft` lesson; `kind:"capture"` or `kind:"distill"` creates a
`quarantined` one. `capture` may carry the originating `retroId`; `distill`
must carry the originating `frameId` — a distill source without one fails
`invalid`, and unknown frame/retro references fail `not_found`. The input
provenance is copied verbatim into the stored `Lesson.source`; a caller
cannot launder captured or distilled content into `draft` by omitting or
rewriting provenance, and implementations must reject a `manual` source
carrying `frameId`/`retroId` as `invalid`. `frame.distill` output enters the
store through this same operation with `kind:"distill"` provenance, never
through a private write path. `lesson.promote` is the BRO-66 approval gate:
it moves a lesson to `active`, records `promotedBy`, and is the only path to
`active`. `lesson.forget` tombstones; deletion never erases audit.

`frame.down` enters a frame; explicit `parent` must be `active` or the call
fails `conflict.frame`. `frame.up` requires `result` — a frame never closes
without saying what happened — and accepts the prevention memo that feed
`frame.distill`. `frame.distill` converts a done frame's result and
prevention memos into `quarantined` lesson candidates (source `distill`,
`frameId` set). Distillation is deterministic for the same frame revision;
it never auto-promotes.

`queue.promote` drills into or files the item: with the item's frame present
it may create a child frame (`facade:"frame"` projection) or project a task
through the locked `task` facade (`facade:"task"`). Either way the item
becomes `promoted` exactly once per idempotency key. `rank` is a dense
operator-visible ordering key; within one `(frame, status)` ordering, rows
sort by `rank` ascending then UTF-8 byte order of `id`.

### Queries

```ts
type LearningQueryInput =
  | { op: "retro.get"; id: ID }
  | { op: "retro.list"; status?: RetroStatus[]; since?: string; limit: number }
  | { op: "lesson.get"; id: ID }
  | { op: "lesson.list"; state?: LessonState[]; tags?: string[]; scope?: Lesson["scope"]; limit: number }
  | { op: "lesson.probe"; text: string; tags?: string[]; limit: number }
  | { op: "frame.get"; id: ID } | { op: "frame.current" }
  | { op: "frame.tree"; root?: ID }
  | { op: "frame.report"; root?: ID; since?: string }
  | { op: "queue.list"; frame?: ID; status?: QueueItemStatus[]; limit: number };
```

`lesson.probe` is the re-investigation guard: given the text of what an
agent is about to dig into, it returns matching `active` lessons ordered by
relevance then `updatedAt` descending then UTF-8 byte order of `id`.
Default matching is case-insensitive substring over `title`, `body`, `tags`;
backends may advertise semantic matching and must return `unsupported` when
it is absent rather than fabricating ranking. Probe never returns
non-`active` lessons. `frame.tree` yields nested frames with result/prevention
memos; pure task-hierarchy reads are explicitly not here — they project
through `project` (taxonomy disposition). `frame.report` yields one summary
item per frame: `{frame, result?, preventionMemo?, distilledLessonIds}`.
`queue.list` ordering is the rank ordering defined above.

### Trust tiers and the quarantine boundary

Trust is enforced at setup, verified at runtime (BRO-62 invariant 4), and
learning is where the `distilled` tier does its work:

- **Capture is unconditionally accepted.** `retro.capture`, `lesson.add`,
  and `frame.distill` output are `distilled`-tier artifacts, quarantined by
  construction. Quarantine is a property of the artifact, not a config
  toggle.
- **Promotion is human or operator-approved.** `lesson.promote` requires
  `actor.kind:"human"` or an operator-configured delegate; non-interactive
  workers must refuse promotion of content they generated in the same
  session (`conflict.self_promotion`). Approval-on-write is a defect.
- **Prompt injection reads only `active`.** Any hook, skill, or agent
  surface that injects lessons into prompts must read `lesson.probe`/
  `lesson.list` filtered to `active`, and runtime verifies artifact hashes
  against the lockfile projection below. An untrusted or quarantined lesson
  in a prompt is a trust-boundary violation, not a content bug.
- **Fan-out is loud.** Query fan-out across learning backends carries
  per-source provenance; a silent empty is never a missing answer.

The promoted-lesson set is locked at setup time so that prompt-affecting
content is hash-verified like every other artifact. The lockfile projection
lives at key `"bro-78.promotedLessons"` with schema
`"bro-78.promotedLessons.v1"`:

```ts
interface PromotedLessonsProjection {
  schema: "bro-78.promotedLessons.v1";
  lessons: {
    id: string;                   // facade lesson id
    contentHash: string;          // matches Lesson.contentHash at setup
    scope: "global" | "project" | "local";
    tags: string[];
  }[];
}
```

Rows are unique and sorted by UTF-8 byte order of `id`. A row exists exactly
when the lesson was `active` at `bro setup` time. Runtime prompt assembly
verifies each served lesson's hash against this table and refuses mismatches
loudly; lessons promoted after setup are fully queryable through the facade
but enter prompt-injection surfaces only on the next `bro setup`. This is
invariant 2 applied to knowledge: no runtime re-resolution of what shapes
agent behavior, and no illusion that promotion is instant prompt law.

### What is forbidden

- `memory.write` carrying lessons, drill frames, retrospects, or prevention
  intents — the BRO-71 boundary is absolute.
- Direct tracker access by learning implementations: task creation for
  prevention or queue promotion goes through the locked `task` facade only.
- Auto-promotion of any captured or distilled artifact; capture-to-active
  without the promote gate is a trust violation.
- Rewriting the retro `verbatim` or deleting audit history on `forget`.
- Goals: goal state belongs to `coordinate` (ratified decision 2); a
  learning slot must not grow goal operations.
- Runtime discovery of lesson stores or capture sinks; all bindings are
  lockfile-resolved.
- Cross-source merging or deduplication of lessons in fan-out; duplicates
  remain separately tagged records.

### Replaceability conformance

Conformance is slot-contract level and backend-neutral, per BRO-71: it runs
in a temporary directory without the bd binary, Dolt, or tracker access.
Mandatory non-bd vectors:

| area | vectors |
| --- | --- |
| retro | capture preserves verbatim byte-exactly; record attaches prevention; close terminal and idempotent; prevention projection recorded as reference |
| lesson | add defaults to correct state by source; promote requires human actor; self-promotion refused; retire/forget tombstone with audit intact |
| quarantine | probe and list never leak non-active lessons; memory.query provider (if filled) serves active only |
| frame | down/up nesting depth correct; up without result fails `invalid`; park/wake round-trip; distill yields quarantined lessons with frame provenance |
| queue | rank ordering with UTF-8 id tiebreak; promote idempotent exactly once; rm tombstones |
| boundary | conformance harness observes zero direct bd/tracker invocations when task projection is exercised against a stub task facade |

## Verify

- `bro spec lint` accepts this document and the facade-architecture index remains valid.
- Every slot carries shape, semver, modes, timeout, and query merge/error policy.
- Conformance suite passes without bd, Dolt, or tracker network access, including the no-direct-tracker boundary vector.
- `bro learning <op> --json` covers every operation of the four legacy surfaces (`learn`, `retro`/`wtf`, `drill`/`unwind`, `queue`); aliases are shims with no added semantics.
- `memory.write` accepts no lesson/drill/retro payload; the boundary vector proves it.
- Promotion of captured or distilled artifacts is impossible without `lesson.promote` by a human-tier actor.
- `"bro-78.promotedLessons.v1"` rows are unique, UTF-8 byte-order sorted, and hash-verified at runtime; mismatch refuses loudly.
- Multi-source query output preserves empty, error, timeout, and provenance distinctly.
- TOML retro plan input is marked deprecated in diagnostics and carries a stated retirement horizon.

## Open points

1. **Cross-facade composition mechanism.** BRO-71 open point 1 is unresolved
   root architecture: whether a facade implementation may invoke another
   facade's typed contract (here `task` for prevention and queue promotion),
   or whether projections must be config-visible pairings. This spec assumes
   invocation through the locked `task` slot is legal; if the root decides
   otherwise, prevention projection needs a redirection mechanism and this
   contract's `projection` field is the seam.
2. **Promotion vs. lockfile latency.** Lessons promoted after `bro setup`
   are queryable but not prompt-injected until the next setup. Whether that
   is acceptable friction or needs an operator-approved incremental lock
   amendment (which would not be runtime resolution but operator-initiated
   re-setup) is a BRO-63/BRO-64 question this spec deliberately does not
   answer.
3. **Queue generality.** The taxonomy asks whether intake queues are
   frame-scoped learning artifacts or generic task ordering. Ratified
   decision 2 places them here; if operational use shows the queue is really
   a task-priority surface, the queue op set moves to `task` and this facade
   keeps only frame-scoped intake. The `frame`-optional shape of `QueueItem`
   is the migration seam.
4. **Semantic probe.** Whether `lesson.probe` semantic matching is a
   provider-backed capability (provider facade dependency) or always
   substring in v1. Bet: substring mandatory, semantic optional with
   `unsupported` honesty; no model call may enter a hook hot path.
5. **Skill/rule/config prevention projection.** v1 records these actions
   without projecting them. Which facades consume `skill` (BRO-69) and
   `rule`/`config` prevention artifacts, and whether projection is
   quarantined-authored content requiring its own approval pass, is open.
