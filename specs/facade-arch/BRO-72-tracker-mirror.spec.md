---
template: brotocol/spec@2
id: BRO-72
title: Observe-phase push-only tracker mirror
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-72-tracker-mirror.spec.md
beads: []
aliases: []
---

## Problem

bd is the working truth for agent tasks; GitHub is the human coordination
surface. bd's existing GitHub integration is a batch pull/push synchronizer:
bidirectional by default, additive for relationships, silent to Projects, and
not driven by observe hooks. Using it unchanged would hide drift or create a
dual-write system.

BRO-72 defines a one-directional projection from canonical work events through
observe-phase hooks to GitHub. bd is truth; GitHub is disposable. The mirror
is the acid test of the hook model: events must carry enough state without a
hidden polling protocol, or the gap remains visible.

## Design

### Authority and owned surface

The mirror must never pull tracker content into the backend, consume GitHub
webhooks, or resolve conflicts from tracker edits. Reads are only for
idempotence and drift detection. Human edits to mirrored fields are projection
drift and may be overwritten or removed. Pull direction and comment mirroring
are outside v1.

The owned surface is title, generated body, open/closed state, native issue
type, sub-issue and blocked-by relationships of a mirrored issue, Project
membership, and configured Project status. Do not rewrite comments, assignees,
milestones, reactions, or labels. Never delete a GitHub issue; the
ordinary Issues REST surface lacks deletion and audit history matters.

### Slots and event contract

The mirror facade declares:

- `mirror.sink@1`: event slot, `phases: ["observe"]`,
  `supportedModes: ["multi"]`, `maxReentrancyDepth: 0`, `timeoutMs: 100`.
  The hook must not veto, transform, call a model, or perform network I/O.
- `mirror.control@1`: command slot, `supportedModes: ["single"]`,
  `timeoutMs: 900000`, backing the operator commands below.

The work facade invokes `mirror.sink` once for each canonical work-item
observation. The payload is self-contained; a sink must project the newest
event without querying the backend:

```ts
type MirrorEventV1 = {
  eventVersion: 1; eventId: string; backend: string; backendInstance: string;
  sequence: string;   // unsigned decimal integer in backend commit order
  occurredAt: string; // RFC 3339 diagnostic, never ordering evidence
  op: "snapshot" | "create" | "update" | "close" |
      "delete" | "dep_add" | "dep_remove";
  subject: MirrorWorkItemV1 | { id: string; deleted: true };
  edge?: { kind: "parent" | "blocks"; targetId: string };
};

type MirrorWorkItemV1 = {
  id: string; issueType: string; structural: boolean; ephemeral: boolean;
  title: string; body: string; status: string; labels: string[];
  externalRef?: string; // canonical tracker URL when the backend has one
  parentId: string | null;
  ancestors: Array<{ id: string; issueType: string; structural: boolean; labels: string[] }>;
  blockedBy: string[]; // direct hard blockers normalized for mirror semantics
};
```

`eventId` is an opaque emitter-unique id; `ancestors[0]` is the immediate
parent, ascending toward the root. For `parent`, `targetId` is the parent;
for `blocks`, the blocker. Non-delete events carry the complete post-mutation
subject. Dependency events carry the added or removed edge so removals survive
after disappearing from `blockedBy`; other dependency kinds are update
observations without `edge`. Delete may be only a tombstone. `snapshot`
carries current state and watermark `sequence`.

For bd, `backendInstance` is `bd:` plus lowercase hex SHA-256 of the canonical
absolute `.beads` path. **Bet:** path identity suffices for v1 local stores.
`sequence` is the commit-ordered `bd_events_journal` sequence; `TS` is
diagnostic. Public ops are `create`, `update`, `close`, `delete`, `dep_add`,
`dep_remove`; `comment` only advances the cursor. `snapshot` is synthesized by
the bro work facade. The bd adapter maps `parent-child` to `parent` and hard
`blocks` to `blocks`; `conditional-blocks`, `waits-for`, and association/link
types are omitted, non-GitHub relationships in v1. **Bet:** hard blocks are
the only dependency semantics GitHub's binary relation faithfully represents.

### Selection and queueing

A non-ephemeral item is selected when `structural` is true, when it carries
the leaf opt-in label (default `mirror:github`), or when it is the root or a
descendant of an item carrying the subtree opt-in label (default
`mirror:github-tree`). For bd, `structural` is exactly
`issueType == "epic"` in v1. **Bet:** a spec node is a bd epic until the work
facade grows a separate spec-node fact.

Selection is sticky after projection: removing opt-in must not untrack an
existing issue, closure does not end tracking, and only backend delete does.
**Bet:** sticky projection is safer than misleading unprojection because
GitHub issues cannot be reliably deleted.

The observe hook durably enqueues and returns within its timeout. GitHub I/O
occurs in a later drain after the invoking command, on a subsequent hook, or
through `bro mirror sync`; the persistent queue survives process exit.
Delivery is at-least-once and writes are idempotent. Pending operations
coalesce by item id at the greatest arbitrary-precision unsigned `sequence`;
older operations never overwrite newer snapshots. The source cursor may
advance once an event is durably represented as applied or per-item pending
work.

Drain order is object fields (ancestors first where both are present),
sub-issue parents, blocked-by links, Project membership/status, then atomic
state recording. Mutating calls are serialized per target with at least one
second between mutations. Network, rate-limit, and 5xx failures remain
pending; honor `Retry-After`, otherwise use exponential backoff capped at one
hour. Authentication failure, invalid configuration, duplicate markers, and
eight consecutive item failures are dead letters carrying backend id,
operation, sequence, sanitized HTTP status, and remediation. Dead letters
must never be dropped silently.

### Configuration and trust

```ts
type GitHubMirrorConfigV1 = {
  apiUrl?: string;     // REST base, default https://api.github.com
  apiVersion?: string; // default 2022-11-28, sent as X-GitHub-Api-Version
  graphqlUrl?: string; // default https://api.github.com/graphql
  repository: string;  // "owner/repo"; one target per configuration
  tokenEnv?: string;   // default GITHUB_TOKEN; variable name only
  issueTypeMap?: { [backendType: string]: string | null };
  leafLabel?: string; subtreeLabel?: string;
  reconcileIntervalHours?: number; // default 24; 0 disables opportunistic scans
  project: null | {
    ownerType: "org" | "user"; owner: string; number: number;
    statusField: string; statusMap: Record<string, string>;
  };
};
```

Default type mapping is `epic: "Epic"`, `task: "Task"`, `bug: "Bug"`,
`feature: "Feature"`, `chore: "Task"`. If present, `issueTypeMap` replaces
that whole map; explicit `null` writes no type, and an unmapped mirrored type
is a dead letter. Never emulate native types with `type::` labels. For
organization repositories, setup validates names through
`GET /orgs/{org}/issue-types` and rejects missing or disabled types; it must
never create or mutate them. For user-owned repositories, every effective
value must be `null`. **Bet:** organization repositories are primary because
documented type administration is organization-scoped.

Configuration is setup-time law resolved into `bro.lock`. Any target, mapping,
label, or credential-source change requires `bro setup` and full
reconciliation before green.

Only `core`, `verified`, and `org` may install or resolve the mirror; `local`,
`untrusted`, and `distilled` fail setup with `trust.tier_denied`. **Bet:**
`core` is above the org/verified minimum; `local` is not acceptable for
token-bearing write code. In v1 the token comes only from the environment
variable named by `tokenEnv` and never appears in config, argv, echoes, state,
logs, errors, or `bro.lock`. Setup/doctor proves repository, issue-type, and
Project read access; repository permission includes issue write, and a
configured Project reports `viewerCanUpdate: true`. Missing permission fails
loudly. Project mutation requires GitHub's `project` scope or equivalent app
permission. v1 supports one target per backend instance.

### GitHub projection

The generated body is exactly the backend body followed by:

```markdown

---
Mirrored from `<pct-backend>` item `<pct-id>` by bro. Edit the backend item, not this issue.
<!-- bro:mirror:v1:backend=<pct-backend>:id=<pct-id> -->
```

`<pct-backend>` and `<pct-id>` are RFC 3986 percent-encoded; bytes outside
`A-Z a-z 0-9 . _ ~ -` use uppercase hex. Rewrite `<!-- bro:mirror:` inside
the backend body as `&lt;!-- bro:mirror:` so only the footer is readable. The
marker is unique, stable recovery metadata. Never write it or a created issue
reference back into bd. **Bet:** state plus marker scanning suffices; even
provenance writeback would blur push-only authority.

Use `POST /repos/{owner}/{repo}/issues` for create and
`PATCH /repos/{owner}/{repo}/issues/{issue_number}` for title, body, state,
state reason, and `type`; issue `GET` verifies no-op and drift. Create of an
already closed item is followed by close. After writing, read enough fields to
prove type/state were not dropped. Exactly status `closed` maps to
`state: "closed"`; all others are `open`. Reopen sends
`state_reason: "reopened"`, close `"completed"`; rejection is a dead letter.
Backend delete produces close as `"not_planned"`, Project removal, parent
removal, and body `Mirrored backend item <pct-id> was deleted; this issue is
retained as a tombstone.` plus marker. Reusing or reopening it for a
reappearing id is a dead letter.

The desired parent is the nearest selected ancestor; unselected intermediates
collapse. For a mirrored child, convergence must attach, replace, or remove
its parent to match bd. For every mirrored parent, list current sub-issues
and remove children absent from the desired set, even when human-created or
unmirrored; hierarchy is mirror-owned, not shared. **Bet:** strict hierarchy
ownership is safer than a rollup polluted by non-bd edges because the target
is a mirror, not a jointly authored tracker.

Endpoints in this table are relative to `/repos/{owner}/{repo}`.

| operation | endpoint |
| --- | --- |
| read parent | `GET /issues/{issue_number}/parent` |
| list sub-issues | `GET /issues/{parent_number}/sub_issues` |
| attach/reparent | `POST /issues/{parent_number}/sub_issues` with `sub_issue_id`, `replace_parent: true` |
| remove sub-issue | `DELETE /issues/{parent_number}/sub_issue` with `sub_issue_id` |
| list blocked-by | `GET /issues/{issue_number}/dependencies/blocked_by` |
| add blocked-by | `POST /issues/{issue_number}/dependencies/blocked_by` with `issue_id` |
| remove blocked-by | `DELETE /issues/{issue_number}/dependencies/blocked_by/{issue_id}` |

All list endpoints are paginated exhaustively. The desired blocked-by set
contains selected direct hard blockers. For a mirrored issue, links absent
from bd must be removed even when human-created or attached to an unmirrored
endpoint; the relationship set is exact, not additive. Backend dependencies
whose targets are unselected are omitted and counted in status. If a desired
endpoint has no issue mapping yet, the item remains pending as
waiting-for-endpoint rather than erroring.

Projects use GraphQL. Resolve project id through
`organization(login).projectV2(number)` or `user(login).projectV2(number)`
according to `ownerType`, then resolve the single-select status field and
option ids at setup; missing projects, fields, or options fail validation and
must never be auto-created. Add with `addProjectV2ItemById(projectId,
contentId)`; set status with `updateProjectV2ItemFieldValue` and
`singleSelectOptionId`; remove a tombstone with
`deleteProjectV2Item(projectId, itemId)`. For bd, setup requires mappings for
`open`, `in_progress`, `blocked`, `deferred`, `closed`, `pinned`, and
`hooked`; any other unmapped status is a runtime dead letter. Never write
"Sub-issue progress" or "Parent issue"; those are GitHub-derived views made
correct by membership, state, and hierarchy. Because leaf mirroring is
opt-in, the rollup is progress over the mirrored set, not total bd
completion; status and documentation must say so.

### Existing bd integration boundary

Configuration-over-bd is acceptable only as a weaker batch export: explicit
`bd github sync --push-only` or selective `bd github push`, manual scheduling,
bd field mapping, additive relationships, and no Projects or native types.
That mode is outside BRO-72 conformance and must not be called the mirror.

At the analyzed bd revision, selective push and additive sub-issue/blocked-by
creation exist, but required semantics do not: sync is bidirectional unless
constrained, types are label emulation, stale relationships remain, and
Projects are absent. Therefore v1 implements projection writes itself. It may
reuse bd's journal reader, event vocabulary, snapshots, and external-ref
parsing as source evidence, but must never invoke bd pull or unqualified
`bd github sync`. A future bd release may become the implementation only
after capability probes prove every semantic; compatibility is behavior, not
a version assumption.

### State, recovery, concurrency, and operator surface

Durable state is keyed by `(backend, backendInstance, apiUrl, repository,
project)` in bro's state area. It records cursor, queue, per-item `(backend
id -> issue id, number, node id, project item id)`, desired parent and
blocked-by sets, last success, dead letters, omissions, hook health, and last
full reconciliation. Writes must be atomic. A drain records success or
failure per item independently; partial remote writes are never rolled back
or hidden. Timeout or process kill leaves a resumable checkpoint, and an
interrupted `sync` reports incomplete and exits non-zero.

Lost mappings are rebuilt by paginating repository issues with `state=all`,
ignoring pull requests, and parsing markers. Recovery precedence is durable
state, then marker, then a snapshot `externalRef` targeting the configured
repository; an adopted external-ref issue gains the marker on its first
write. Duplicate markers or marker/externalRef disagreement are dead letters;
never match by title. A missing remote marker on a state-mapped issue is
drift and must be rewritten; a marker pointing to another backend id is a
conflict. If a state-mapped issue is missing or redirects outside the target
repository, record a missing-remote dead letter; never silently create a
duplicate or adopt the redirect. One drain per state key runs under an atomic
cross-process lease with heartbeat. A competing drain reports `mirror.locked`;
an expired lease may be broken only after recording owner and expiry.

`bro mirror sync [--dry-run]` drains pending events and performs full
snapshot reconciliation. Dry-run prints planned object, link, and Project
mutations without writing; the command exits non-zero if any selected item
fails. `bro mirror status [--json]` reports target, backend instance, cursor,
pending count, dead letters, omissions, hook health, last full
reconciliation, and last sanitized error. Exit zero requires healthy hook
coverage and no dead letters or conflicts; degraded coverage exits 2, dead
letters or conflicts exit 1, and ordinary pending work alone exits 0.

A full reconciliation input is a finite complete snapshot set plus its source
watermark. If completeness cannot be established, received snapshots may be
updated but absence processing must not run. After a complete scan, every
previously mirrored id absent from the backend set is treated as a backend
delete. Newer incremental events win over older snapshots by sequence even
when the scan finishes later. Any drain whose last full reconciliation is
older than `reconcileIntervalHours` schedules one; this is recovery, not a
replacement for observe hooks. Every diagnostic carries backend id, sequence,
target, operation class, and failing stage.

## Verify

- `bro spec lint` accepts this document and the facade-architecture tree
  index remains valid.
- Hook tests prove observe-only behavior, durable enqueue within timeout, no
  inline network/model call, and no reentrant emission.
- Hermetic replay covers create, update, reparent, block, unblock, close, and
  delete with the expected REST/GraphQL sequence; a second no-op drain has
  no mutations.
- Human edits to owned fields are overwritten; comments, assignees,
  milestones, and non-owned labels are preserved.
- Native type, sub-issue, blocked-by, Project membership, and Project status
  appear in recorded payloads. No `type::` label is emitted and no mutation
  targets "Sub-issue progress" or "Parent issue".
- Leaf tasks are absent by default, present after explicit or subtree opt-in,
  and bootstrap does not create hundreds of ordinary task records.
- Queue truncation, crash before drain, duplicate markers, auth failure, rate
  limiting, missing Project options, unsupported endpoints, and backend
  delete produce visible state or dead letters.
- The implementation never invokes the source backend's own out-of-contract
  sync/pull facilities (for the bd backend: `bd pull` or unqualified
  `bd github sync`) and never writes backend content or created tracker
  references back into the source work store.

## Open points

1. **Mirror facade ownership and slot ids.** The bd analysis names a `mirror`
   facade, while BRO-62's BRO-71 row enumerates the other work facades without
   saying whether mirror control belongs there or here. This spec treats
   `mirror.sink@1` and `mirror.control@1` as BRO-72-owned working contracts;
   BRO-67/BRO-71 harmonization must ratify or rename them without changing
   payload semantics.
2. **Snapshot re-emission seam.** Incremental observe events are specified,
   but the backend-neutral mechanism by which `bro mirror sync` obtains a
   complete ordered snapshot set is not. BRO-71 must own that seam; without it
   bootstrap can be backend-specific only and must report that limitation.
3. **Cross-machine singleton authority.** bd's journal is clone-local while
   the GitHub target is shared. This spec can enforce a local drain lease, but
   a distributed exactly-one mirror lease depends on the `coordinate`
   facade/lease contract that BRO-71 has not yet specified. Until then,
   operators must configure exactly one active mirror worker per state key,
   and `status` must make that deployment assumption visible.
4. **Dependency taxonomy.** The addendum's `bd dep ↔ blocked-by` mapping is
   narrower than bd's actual dependency taxonomy. This spec chooses
   hard-`blocks`-only for v1 because `conditional-blocks` and `waits-for` are
   not binary blockers, but BRO-71 must ratify the canonical dependency
   semantics and decide whether those kinds need a non-GitHub projection.
5. **Secret-source contract.** The architecture has no credential slot yet.
   v1 deliberately uses `tokenEnv` as an environment indirection rather than
   locking secret material, but BRO-63/BRO-66 must ratify how token-bearing
   plugins declare credentials without violating setup-time resolution.
