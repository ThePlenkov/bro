---
template: brotocol/spec@2
id: BRO-75
title: bro session facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-75-session.spec.md
beads: []
aliases: []
---

## Problem

Fleet commands currently treat session journals, host connector state, process supervision, behavior modes, wake ownership, and recovery as one mutable pile. That makes the agent's most important operational surface non-replaceable: a local pane supervisor, an ACP-backed host, and a hosted agent service cannot implement the same lifecycle without imitating bro's files or process layout. It also lets shared command logic reach behind the facade boundary into session stores, provider clients, git state, and bd.

`session` owns the operational truth about logical agents and their live or retained sessions: the session ledger, agent registry, behavior mode, spawn and supervision lifecycle, resume/recovery intent, pulse ownership, and session archival. It does not own worktree topology, mailbox delivery, provider catalog/routing, coordination leases, goals, or retrospective knowledge. Those are referenced or composed through their facades. The session ledger is authoritative for lifecycle; `memory.write` episode copies are derived operational episodes only, never lifecycle truth. Spawn is powerful but must never become runtime plugin resolution: every host binding runtime can use is fixed by `bro setup` in `bro.lock`.

## Design

### Machine surface and slots

The canonical machine surface is `bro session <op> --json`; legacy flat spellings and `fleet <op>` group-member paths are permanent compatibility aliases or shims per BRO-4. Flat leaf aliases register with `aliasOf` pointing at the canonical spelling; `fleet` is a group host, so `flatDeprecated` never attaches to it or its member paths. No spelling carries `flatDeprecated` unless BRO-4 retires that individual flat leaf spelling by per-name decision, never a bulk retirement. The facade uses BRO-71's `Actor`, `CommandResult`, `QueryResult`, `ImplResult`, `Failure`, idempotency, provenance, cursor, and timeout rules unchanged. Identifiers are opaque, timestamps RFC 3339, durations milliseconds. A timeout, empty result, missing host answer, and ended session are never interchangeable.

| slot | contract |
| --- | --- |
| `session.command` | `command` 1.0.0; modes `["single"]`; timeout 30,000 ms |
| `session.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |
| `session.events` | `event` 1.0.0; modes `["multi"]`; phases `["observe"]`; maxReentrancyDepth `0`; timeout 2,000 ms |
| `session.host.invoke` | `command` 1.0.0; modes `["multi"]`; multiDispatch `owner-targeted`; timeout 30,000 ms |

`session.command` is the control mutation contract. Implementations may use files, a local service, a host API, or a remote control plane internally; none of that storage or administration is exposed. `session.query` may fan out to several locked read providers, but records remain tagged by source. Setup must warn when the active command implementation is not active for query; the facade must not silently add it to fan-out. `session.events` is observational only: observer failure never rolls back a durable lifecycle mutation and is surfaced with provenance. `session.host.invoke` is the internal host-backend execution slot. It is multi only so independently installed host backends may be locked in one active set, but invocation is owner-targeted dispatch rather than payload fan-out: before dispatch the facade reads the locked spawn binding, selects exactly one owner implementation, and invokes only that owner. Prompt, input, steer body, workspace reference, incarnation, journal selector, actor, and every other operation payload must never be serialized into a broadcast envelope or delivered to a non-owner. A non-owner that nevertheless receives a host invocation returns `disposition:"skipped"` without process, network, credential, file, or provider I/O; that skip is defensive evidence of misrouting, never the routing mechanism. `unsupported.host` means the locked owner is absent or inactive and nothing else: a bound owner that is invoked but times out or returns an error propagates that timeout or error per the BRO-71 failure rules and is never reclassified as `unsupported.host`, because the timed-out or failed call may already have taken effect. More than one invoked outcome is `conflict.host_binding` even if one appears successful. The tightened tier floor is defense in depth for the selected owner; it is not a substitute for owner-only payload delivery.

Because this facade can steer agents and read prompt-bearing journals, only `core`, `verified`, `org`, or `local` implementations may fill its slots. `untrusted` and `distilled` implementations are denied at setup with `trust.tier_denied` even though BRO-66 permits untrusted implementations in some ordinary command/query slots. Runtime re-checks the locked tier and artifact hashes before loading or launching anything.

### Ledger model

An agent is a logical worker identity. A session is a logical host conversation or supervised execution belonging to an agent. Host-native process and conversation identifiers are incarnations of that logical session, never the primary key.

```ts
type SessionMode = "observe" | "plan" | "code" | "review" | "orchestrate";
type SessionState = "starting" | "running" | "idle" | "waiting" | "stopping" | "exited" | "lost" | "archived";
type AgentState = "registered" | "active" | "stopped" | "lost" | "retired";
type AgentRecord = {
  agentId:ID; revision:string; state:AgentState; kind:string; host:string;
  title?:string; labels:string[]; taskRefs:string[]; workspaceRef?:string;
  createdAt:string; updatedAt:string;
};
type SessionIncarnation = {
  generation:number; binding:string; nativeSessionId?:string; processRef?:string;
  startedAt:string; endedAt?:string; resumeToken?:string;
};
type SessionRecord = {
  sessionId:ID; revision:string; agentId:ID; host:string; state:SessionState;
  mode?:SessionMode; title?:string; parentSessionId?:ID; resumedFromSessionId?:ID;
  origin:Record<string,unknown>; incarnations:SessionIncarnation[];
  startedAt:string; lastSeenAt:string; endedAt?:string; archiveId?:ID;
};
type SupervisorRecord = {
  supervisorId:ID; revision:string; scope:"project"|"machine"; agentId:ID;
  sessionId?:ID; state:"starting"|"running"|"stopping"|"stopped"|"lost";
  everyMs?:number; lastHeartbeatAt?:string;
};
type PulseRecord = {
  sessionId:ID; intervalMs:number; leaseKey:string; owner:Actor; notify:boolean;
  command?:string[]; startedAt:string; lastBeatAt?:string; stoppedAt?:string;
};
type ArchiveRecord = {
  archiveId:ID; sessionId:ID; state:"pending"|"complete"|"failed"|"pruned";
  artifactRefs:string[]; sha256?:string; createdAt:string; completedAt?:string;
  prunedAt?:string; failure?:string;
};
```

`kind` and `host` are lowercase opaque keys; `taskRefs` and `workspaceRef` are foreign facade references, not tracker- or git-native payloads. `generation` starts at `1` and increases on resume or reattach; `binding` is the projection `host` key used for that incarnation. `origin` may carry bead ids, parent trace ids, prompt fingerprints, and worktree refs. It must not carry prompt text, credentials, provider tokens, or environment values. Query output never includes coordinate fencing tokens, provider credentials, or host secrets. `resumeToken` is opaque to bro and must be redacted or omitted when the host treats it as sensitive; its presence is represented by capability metadata rather than by exposing the token.

Agent state is derived and updated with the session mutation that causes it. Because sessions of one agent may disagree (one running while another is lost), exactly one value is derived by the first matching rule in this fixed precedence order: (1) `active` when any session is non-terminal; (2) `lost` when no session is non-terminal and the implementation can no longer verify a previously active incarnation; (3) `stopped` after all sessions terminate cleanly; (4) `registered` before first spawn. A live session therefore always wins over lost evidence at agent level; the loss remains visible on the individual session record. `retired` is never derived — it is set only through explicit retire. `exited`, `lost`, and `archived` are the terminal session states.

### Command contract

```ts
type SessionTarget = { sessionId:ID } | { agentId:ID };
type DelegateTarget = { kind:"host"; host:string } | { kind:"agent"; agentId:ID } | { kind:"session"; sessionId:ID };
type NewAgent = { agentId?:ID; kind:string; host:string; title?:string; labels?:string[]; taskRefs?:string[]; workspaceRef?:string };
type SpawnInput = {
  op:"spawn"; host:string; title?:string; prompt?:string; input?:unknown;
  taskRefs?:string[]; workspaceRef?:string; parentSessionId?:ID; mode?:SessionMode;
  detach:boolean; actor:Actor; idempotencyKey:string;
} & (
  | { agentId:ID; kind?:never }       // existing agent; kind is ledger fact, not spawn input
  | { agentId?:undefined; kind:string } // creation requires the AgentRecord kind explicitly
);
type DelegateInput = {
  op:"delegate"; target:DelegateTarget; ask:string; actor:Actor; idempotencyKey:string;
} & (
  | { delivery:"sync"; provider?:{ providerId:string; modelId?:string }; timeoutMs?:number }
  | { delivery:"detach"; provider?:never; timeoutMs?:never }
);
type SessionCommandInput =
| { op:"agent.register"; agent:NewAgent; actor:Actor; idempotencyKey:string }
| { op:"agent.retire"; agentId:ID; actor:Actor; reason?:string }
| { op:"agent.prune"; before:string; states:("retired"|"stopped"|"lost")[]; actor:Actor }
| SpawnInput
| { op:"session.resume"; sessionId:ID; actor:Actor; idempotencyKey:string }
| { op:"session.stop"; target:SessionTarget; actor:Actor; reason?:string }
| { op:"session.steer"; sessionId:ID; body:string; actor:Actor; idempotencyKey:string }
| { op:"mode.set"; sessionId:ID; mode:SessionMode; actor:Actor }
| { op:"mode.clear"; sessionId:ID; actor:Actor }
| DelegateInput
| { op:"pulse.start"; sessionId:ID; intervalMs:number; notify:boolean; command?:string[]; actor:Actor; idempotencyKey:string }
| { op:"pulse.stop"; sessionId:ID; actor:Actor; reason?:string }
| { op:"supervisor.start"; scope:"project"|"machine"; agentId:ID; everyMs?:number; actor:Actor; idempotencyKey:string }
| { op:"supervisor.stop"; supervisorId:ID; actor:Actor; reason?:string }
| { op:"recover.apply"; planId:ID; inputHash:string; actor:Actor; idempotencyKey:string }
| { op:"archive.run"; sessionId?:ID; actor:Actor; idempotencyKey:string }
| { op:"archive.prune"; archiveId:ID; confirmation:string; actor:Actor; idempotencyKey:string };
```

`spawn` selects the unique locked binding whose `host` equals the input host. No other selection exists: there is no PATH search, plugin scan, provider negotiation, or host fallback. A missing binding fails `unsupported.host`; a binding whose implementation artifact hash or trust tier no longer matches the lockfile fails `lockfile.integrity_mismatch` or `trust.tier_denied`. `prompt` and `input` are invocation payload, never a mechanism for overriding the locked implementation, environment, or artifact. `detach` distinguishes an independently supervised session from a caller-attached one; it never means waiting for work completion inside the command invocation. When `agentId` is absent the implementation registers the agent as part of the same logical operation, and `kind` is required because the created `AgentRecord.kind` has no safe default. When `agentId` is present, `kind` must be absent rather than restated or mutated; a payload carrying both is `invalid`. Registration defaults are empty `labels` and `taskRefs`, state `registered`, and an implementation-generated id when `NewAgent.agentId` is absent. If the host starts but ledger registration fails, the implementation must stop the incarnation when possible and must record a `lost` or `starting` partial record; silent hidden execution is a conformance failure.

`agent.register` creates a new record; a caller-supplied existing `agentId` fails `conflict.exists` unless the request is an exact idempotency replay, and `spawn` with an unknown `agentId` fails `not_found`. `agent.retire` is idempotent for an already retired agent and fails `conflict.active_sessions` when any non-terminal session remains; it never stops sessions implicitly.

`session.resume` requires a live locked binding and resumable host state. It appends a new incarnation generation rather than rewriting history. A backend that cannot prove continuity returns `unsupported` or `not_found`; it must not fabricate a fresh session while claiming it is a resume. `session.stop` targets one session when given `sessionId`, or every non-terminal session of the agent when given `agentId`; an already terminal target is idempotent success, and an agent with no non-terminal sessions returns an empty list. `session.steer` is valid only for `running`, `idle`, or `waiting`; host timeout is reported as `timeout`, never as successful delivery.

`mode.set` writes the session's behavior mode as ledger state and emits an event. It does not directly mutate provider behavior, hooks, skills, or agent instructions. Host adapters consume the mode through their normal locked hook/config surfaces. `mode.clear` removes the explicit override; the locked `defaultMode` then applies, with `observe` as the fixed fallback when the projection has none. The five modes are the whole v1 vocabulary. Host-specific rendering is implementation detail and never adds modes.

`delegate` is explicitly a composition boundary. With `delivery:"sync"` the session facade invokes the provider facade for the ask; it never constructs an ACP, OpenAI, CLI, or vendor client itself. The provider invocation target is fixed and never negotiated at runtime: an explicit `provider` input selects `{ providerId, modelId? }`; when it is absent, the locked `delegateProvider` default of the `bro-75.sessionPolicy` projection applies; when neither exists, sync delivery fails `invalid` rather than scanning the catalog or picking any available provider. This missing-target `invalid` is determined before provider availability, so it remains the deterministic failure even when no provider slot is filled. Once a target exists, an unfilled or unavailable provider facade fails `unavailable.provider`. The chosen `providerId` (and `modelId` when present) is passed verbatim as the BRO-79 invoke target; there is no alias expansion, fallback provider, or model inference inside this facade. Sync delivery is for bounded control-plane asks, not long-running work: `timeoutMs` absent means 25,000; it must not exceed 25,000 in v1, larger values fail `invalid`, and longer delegation must use detach. With `delivery:"detach"` it delegates by `spawn` or, for an existing target, `session.steer`; the result carries both session provenance and whether any provider invocation occurred. `provider` and `timeoutMs` have sync-only meaning, are not part of the detach input variant, and must fail `invalid` before any spawn or steer side effect when present on the wire. Compatibility flags `--wait` and `--detach` map to these two deliveries but do not define semantics.

Pulse wake ownership is a `coordinate` lease, not a session row. `pulse.start` is not naturally idempotent — it acquires a lease and writes a record — so it carries `idempotencyKey` per the BRO-71 mutation rule: reusing a key with identical canonical input returns the original `PulseRecord` without a second lease acquisition, and reusing it with different input fails `conflict.idempotency`. Starting an already active pulse with identical canonical input returns the existing record; starting it with different input fails `conflict.exists`. `pulse.start` writes the `PulseRecord` only after acquiring lease key `session.pulse.` plus the session id percent-encoded bytewise: unreserved ASCII `[A-Za-z0-9._~-]` remains literal and every other UTF-8 byte becomes uppercase `%HH`. The lease TTL is at least `max(2 * intervalMs, policy.pulse.minLeaseTtlMs)`; the owner heartbeats before half the TTL elapses. If ledger write fails after acquire, the implementation must attempt release before returning the error; a hidden active pulse is a conformance failure. The fencing token never appears in query output. A conflicting unexpired lease fails `conflict.claimed`; an unfilled or unavailable coordinate facade fails `unavailable.coordinate`. Recovery may reclaim only after expiry with evidence and must then start a new owner generation. `pulse.stop` is idempotent for an already stopped pulse; otherwise it releases the lease when the owner token is still valid, and failure to release is explicit, not success. `intervalMs` must be a positive integer. When present, `command` is a non-empty argv vector executed without a shell on each beat; it is operator-supplied wake action, never a substitute host binding, and it must not contain secrets. Every externally visible beat action must cross a fencing-aware execution boundary; a separate lease check followed later by execution is explicitly insufficient because the owner can pause through expiry and reclaim before acting. The owner never executes `command` or emits the wake notification merely because an earlier check succeeded. For each beat it submits the lease key, owner identity, generation, fencing token, and action to one implementation-owned compare-and-execute critical section. That boundary must validate the fencing token with coordinate and commit the action atomically with respect to lease validation: after validation succeeds, no pause, expiry, release, or reclaim may interleave while the action is still merely pending rather than irrevocably dispatched. If validation fails or coordinate is unavailable, the action does not run. If the implementation cannot provide that backend-specific atomic boundary for both command execution and wake notification, `pulse.start` with `command` or `notify:true` fails `unsupported` at start rather than degrading to check-then-act. An ambiguous boundary failure is recorded in the session journal and emitted in pulse diagnostics as `timeout` or `unavailable.coordinate` with provenance, and the same beat is not retried under the same identity; later beats are distinct actions. When a heartbeat or boundary validation fails, the owner stops its beat loop for that generation; it never re-acquires silently inside the same generation, and the unowned pulse is exactly the `rearm-pulse` evidence recovery scans for. A paused former owner therefore cannot start a wake action after another owner has reclaimed the lease, because its stale fencing token is rejected at the execution boundary.

`supervisor.start` is the daemon lifecycle operation. Its required `agentId` names an existing non-retired logical agent under which the supervisor runs; an unknown agent fails `not_found` and a retired one fails `conflict.agent_retired`, so every `SupervisorRecord` has valid ownership rather than an inferred identity. It spawns or attaches one supervisor for the scope and records a `SupervisorRecord`; a second start for the same live scope with identical canonical input returns the existing record under the same idempotency rules rather than a duplicate daemon, while a different `agentId` or cadence for that live scope fails `conflict.exists`. The foreground `run` form of a daemon is a host execution detail launched by this operation or by operator compatibility sugar, not a separate canonical contract. `supervisor.stop` is idempotent and never kills sessions it does not own.

`agent.prune` is registry retention, not storage administration. It may remove only agents in the requested terminal states whose latest session ended before `before` and whose sessions all have `complete` or `pruned` archives. Ineligible agents are skipped with reasons. Output rows are sorted by UTF-8 byte order of `agentId`; deletion never erases audit or archive evidence.

`archive.run` exports immutable archives for `exited` or `lost` sessions. With `sessionId` it considers exactly that session; without it, candidates are sorted by UTF-8 byte order of `sessionId`. Export is atomic at the archive-record level: a retry with the same idempotency key returns the original record, and a partial artifact set is `failed`, never `complete`. A `complete` archive transitions the session to `archived` and sets `archiveId`. `retentionMs` selects automatic candidates only; it never weakens eligibility evidence.

`archive.prune` requires `confirmation` exactly equal to `archiveId` and carries the common mutation `idempotencyKey`: replay with identical canonical input returns the original `ArchiveRecord`, while reuse with different input fails `conflict.idempotency`. Only a `complete` archive whose artifact hashes verify may be pruned. Active, unverifiable, dirty, unpushed, or otherwise unresolved sessions are ineligible by default; workspace evidence needed for those verdicts is obtained through the workspace facade, never direct git inspection. Pruning removes local operational retention only. It never rewrites the immutable archive artifact, audit history, or prior incarnations.

Every complete archive contains an index object with schema `"bro-75.sessionArchive.v1"`:

```ts
type SessionArchiveIndex = {
  schema:"bro-75.sessionArchive.v1"; archiveId:ID; sessionId:ID;
  sourceImplementation:string; createdAt:string;
  files:{ path:string; sha256:string; bytes:number }[];
};
```

`files` are sorted by UTF-8 byte order of `path`; paths are relative, contain no `.` or `..` segment, and include the normalized journal plus any sidecars. `ArchiveRecord.sha256` is the lowercase hex SHA-256 of the RFC 8785 canonical JSON index. Verification recomputes the index hash and every listed file hash before `complete` or `prune` is accepted.

Command results are typed by operation: `agent.register` and `agent.retire` return `AgentRecord`; `agent.prune` returns `{ pruned:ID[]; skipped:{ agentId:ID; reason:string }[] }`; `spawn` returns `{ agent:AgentRecord; session:SessionRecord }`; `session.resume` and `session.steer` return `SessionRecord`; `session.stop` returns `{ sessions:SessionRecord[] }` sorted by UTF-8 byte order of `sessionId`; mode operations return `SessionRecord`; pulse operations return `PulseRecord`; supervisor operations return `SupervisorRecord`; `archive.run` returns `{ archives:ArchiveRecord[]; skipped:{ sessionId:ID; reason:string }[] }` with both arrays sorted by UTF-8 byte order of `sessionId`; `archive.prune` returns `ArchiveRecord`. `delegate` returns `{ session?:SessionRecord; answer?:unknown; delivery; providerUsed:boolean }`. `recover.apply` returns `{ planId; actions:RecoveryAction[] }` in the same order as the plan.

### Query contract

```ts
type SessionJournalItem = {
  sessionId:ID; at:string; kind:string; actor?:Actor; generation?:number; data:unknown;
};
type SessionStatus = {
  agents:Record<AgentState,number>; sessions:Record<SessionState,number>;
  supervisors:{ running:number; lost:number }; pulses:{ active:number; leaseConflicts:number };
  archives:Record<ArchiveRecord["state"],number>;
};
type RecoveryAction = {
  sessionId:ID;
  action:"verify"|"resume"|"rearm-pulse"|"revive-supervisor"|"mark-lost"|"skip";
  reason:string;
};
type HostCapability = {
  host:string; implementation:string; trustTier:"core"|"verified"|"org"|"local";
  capabilities:{ detach:boolean; resume:boolean; steer:boolean; logs:boolean };
};
type SessionQueryInput =
| { op:"agent.get"; agentId:ID }
| { op:"agent.list"; state?:AgentState[]; host?:string; limit:number }
| { op:"session.get"; sessionId:ID }
| { op:"session.list"; state?:SessionState[]; host?:string; mode?:SessionMode; parentSessionId?:ID; activeOnly?:boolean; limit:number }
| { op:"session.tree"; rootSessionId?:ID; depth?:number }
| { op:"journal.tail"; sessionId:ID; since?:string; limit:number }
| { op:"host.list" } | { op:"host.check"; host:string }
| { op:"mode.get"; sessionId:ID } | { op:"mode.list" } | { op:"mode.render"; sessionId:ID; mode?:SessionMode }
| { op:"pulse.get"; sessionId:ID } | { op:"pulse.list"; activeOnly?:boolean; limit:number }
| { op:"supervisor.get"; supervisorId:ID } | { op:"supervisor.list"; scope?:"project"|"machine"; limit:number }
| { op:"status"; deep?:boolean }
| { op:"recover.plan"; since?:string; limit:number; after?:{ sessionId:ID; action:RecoveryAction["action"] } }
| { op:"archive.status"; sessionId?:ID }
| { op:"archive.list"; state?:ArchiveRecord["state"][]; limit:number };
```

Query item types are fixed: `agent.*` yields `AgentRecord`; `session.get` and `session.list` yield `SessionRecord`; `session.tree` yields one `{ nodes:SessionRecord[]; edges:{ from:ID; to:ID; kind:"parent"|"resume" }[]; cycles:ID[][] }`; `journal.tail` yields `SessionJournalItem`; `host.*` yields `HostCapability`; `mode.list` yields one `{ modes:SessionMode[] }` sorted by UTF-8 byte order; `mode.get` yields one `{ explicit?:SessionMode; effective:SessionMode }`; `mode.render` yields one `{ mode:SessionMode; text:string }`; `pulse.*` yields `PulseRecord`; `supervisor.*` yields `SupervisorRecord`; `status` yields one `SessionStatus`; `recover.plan` yields one `{ planId, actions, generatedAt, inputHash, truncated:boolean }`; `archive.status` yields one `{ counts:Record<ArchiveRecord["state"],number>; oldestUnarchivedAt?:string }`; `archive.list` yields `ArchiveRecord`. State arrays are unions, while host, mode, parent, and active-only filters are conjunctive. `activeOnly` means `starting`, `running`, `idle`, `waiting`, or `stopping`.

List operations are deterministic: `agent.list`, `session.list`, `host.list`, `pulse.list`, `supervisor.list`, and `archive.list` sort by UTF-8 byte order of their primary id or host before applying the per-source cursor. `journal.tail` uses authoritative backend journal order within each source. `mode.render` is deterministic for the same locked implementation, session, and mode.

`status` is only the session slice of a fleet board. Task, drill, git, PR, and workspace facts are deliberately absent; higher-level `fleet status` sugar composes those facades. `session.tree` follows `parentSessionId` and `resumedFromSessionId` edges, reports cycles as data rather than looping, and orders sibling ids by UTF-8 byte order; omitted depth is unlimited, depth `1` is direct edges only, depth `0` is empty, and negative depth is `invalid`. `journal.tail` treats `since` as inclusive and yields normalized journal items without exposing backend paths. `host.check` verifies the locked implementation ref, trust tier, and artifact hash before returning capability; drift is the integrity error, never a degraded yes. `recover.plan` is read-only; `recover.apply` requires that exact `planId` plus the full `inputHash` returned with the plan, and the sixteen-character `planId` prefix is never sufficient evidence by itself. `inputHash` is lowercase hex SHA-256 of the RFC 8785 canonical JSON object containing the scan input plus every relevant `(sessionId,revision)` pair sorted by UTF-8 byte order of `sessionId`; `planId` is `rp-` plus the first sixteen characters of that hash.

Recovery classification is evidence-based. An incarnation with a verified live heartbeat/process/remote handle is `verify`; one with usable resume state is `resume`; one with a pulse record but expired or missing wake ownership is `rearm-pulse`; a supervisor intent whose session is lost is `revive-supervisor`; otherwise it is `mark-lost`. Actions are sorted by UTF-8 byte order of `sessionId`, then by the action order above. The plan contains at most `policy.recovery.maxActionsPerPlan` actions in that order; `truncated:true` explicitly reports omitted actions rather than hiding them. A truncated plan is pageable: `after` is a continuation cursor naming the last action of the previous plan, and the scan excludes every action that sorts at or before `(after.sessionId, after.action)` in the same `(sessionId, action)` order before applying the limit. Because a `verify` action can leave its session live, an uncontinued re-plan would select the same first action forever; callers walking a truncated plan must pass the last returned action as `after`, so already-processed sessions — including still-live verified ones — are never re-selected within the walk. `after` is part of the scan input, so each continuation page has its own `inputHash` and `planId` and the stale-evidence check below applies unchanged. Applying a plan is idempotent and must not duplicate a live session. A plan/input-hash mismatch fails `conflict.recovery_plan` rather than applying stale recovery evidence.

### Spawn bindings and policy projections

A host backend declares facts only in its plugin manifest:

```ts
type SessionHostPluginFacts = {
  hosts?:{
    host:string;
    capabilities:{ detach:boolean; resume:boolean; steer:boolean; logs:boolean };
  }[];
};
type SessionConfigLaw = {
  hostBindings?:Record<string,string>;      // host -> plugin ref
  hostEnvAllowlist?:Record<string,string[]>; // host -> variable names, never values
  defaultMode?:SessionMode;
  pulse?:{ minLeaseTtlMs:number };
  archive?:{ retentionMs:number|null };
  recovery?:{ maxActionsPerPlan:number };
  delegateProvider?:{ providerId:string; modelId?:string };
};
```

`SessionConfigLaw` is the value of the top-level `session` key in `bro.config.ts` — the same facade-owned key whose policy legislation is rendered into `bro-75.sessionPolicy` below. Layering follows BRO-64's coarse whole-key replacement one level below `session`: `hostBindings` and `hostEnvAllowlist` are independent replacement units, each defined wholly by the highest-precedence layer (`local > project > global`) that defines it; there is no per-host merge across layers. The policy fields named by the `bro-75.sessionPolicy` schema are likewise independent second-level replacement units under `session`. Active implementations remain legislation of the core `slots` key, never of this facade key.

Those facts never activate, order, or prefer an implementation. Active implementations are legislated only through the core `slots` key; the `session` key legislates `hostBindings`, `hostEnvAllowlist`, and the policy fields above. If exactly one active implementation declares a host, that active-set fact is sufficient; if several declare it without explicit `hostBindings` legislation, setup fails `config.host_binding_ambiguous`. An explicit binding to an inactive or undeclaring plugin fails `config.host_unbound`. An unconfigured host simply has no row and fails only when spawned.

Setup writes projection key `"bro-75.spawnBindings"` with schema `"bro-75.spawnBindings.v1"`:

```ts
interface SessionSpawnBindingsProjection {
  schema:"bro-75.spawnBindings.v1";
  bindings:{
    host:string; implementation:string;
    trustTier:"core"|"verified"|"org"|"local";
    capabilities:{ detach:boolean; resume:boolean; steer:boolean; logs:boolean };
    envAllowlist:string[];
  }[];
}
```

Rows are unique by `host` and sorted by UTF-8 byte order of `host`. `host` matches `^[a-z0-9][a-z0-9-]*$`. `implementation` is a locked plugin ref active for `session.host.invoke`; runtime joins it back to `bro.lock` and verifies trust tier plus the plugin tree hash through BRO-63 rather than copying executable state into this projection. `envAllowlist` contains variable names only, sorted by UTF-8 byte order. Backend-specific executable paths, endpoints, accounts, profiles, and credential-source metadata are not part of the base schema: the backend's own spec must project them into `bro.lock` at setup, must never store secret values, and must fail `unsupported.host` when required static configuration is absent. Changing any binding or backend setting requires `bro setup` and a new lockfile.

The session facade invokes host work through the typed `session.host.invoke` slot:

```ts
type HostInvokeStateOp = "spawn"|"resume"|"verify"|"stop"|"steer";
type HostInvokeInput = {
  host:string; owner:string; requestId:string; timeoutMs:number; actor:Actor;
} & (
  | { op:"spawn"; incarnation?:never; prompt?:string; input?:unknown; detach:boolean; mode?:SessionMode; workspaceRef?:string }
  | { op:"resume"|"verify"; incarnation:SessionIncarnation }
  | { op:"stop"; incarnation:SessionIncarnation; reason?:string }
  | { op:"steer"; incarnation:SessionIncarnation; body:string }
  | { op:"journal.tail"; incarnation:SessionIncarnation; since?:string; limit:number }
);
type HostInvokeOutcome =
| { disposition:"skipped"; reason:"not-bound"; requestId:string }
| ({ disposition:"invoked"; requestId:string; nativeSessionId?:string;
     processRef?:string; resumeToken?:string; detail?:Record<string,unknown> } & (
   | { op:HostInvokeStateOp; state:SessionState }
   | { op:"journal.tail"; items:SessionJournalItem[] }
 ));
```

`owner` is the locked implementation ref and `actor` is the originating facade actor, preserved across this internal boundary so host-side journal and process attribution cannot be anonymized. The facade selects that owner before serialization and sends the payload only to it. An implementation returns skipped without side effects when it is not the owner; receiving such a misrouted payload is already a conformance defect at the dispatcher. Non-spawn operations carry the current incarnation as a required typed field, so a resume, verify, stop, steer, or journal request cannot be executed against an implicit or ambiguous incarnation. The owner must echo `requestId` and `op`, must not invent success, and must redact or omit credential-shaped values. The outcome union makes `state` mandatory for spawn, resume, verify, stop, and steer, and makes `items` mandatory for journal tail; omitting either is a contract violation rather than an empty result. `resumeToken` may cross this internal boundary only when the host does not treat it as a secret; otherwise resume capability is expressed without exposing the token. Implementations must not silently retry inside one slot invocation. This typed slot is the host-backend conformance boundary; any subprocess or network protocol behind it is implementation detail, but its static inputs still come from the lockfile.

Setup writes projection key `"bro-75.sessionPolicy"` with schema `"bro-75.sessionPolicy.v1"`:

```ts
interface SessionPolicyProjection {
  schema:"bro-75.sessionPolicy.v1";
  defaultMode?:SessionMode;
  pulse:{ minLeaseTtlMs:number };
  archive:{ retentionMs:number|null }; // null means no automatic pruning
  recovery:{ maxActionsPerPlan:number };
  delegateProvider?:{ providerId:string; modelId?:string }; // locked default target for sync delegate
}
```

This projection is operator legislation rendered at setup. Runtime never re-reads config files. When any session slot is filled, `pulse`, `archive`, and `recovery` must be present after layering — `archive.retentionMs:null` is an explicit policy, not a missing value; absence of a required object fails setup with `config.session_policy`. `defaultMode` and `delegateProvider` remain optional. `minLeaseTtlMs` must be at least 1,000 and `maxActionsPerPlan` at least 1; invalid values fail setup. When `delegateProvider` is present, setup validates it against the BRO-79 locked provider catalog being written in the same lockfile before writing this projection: the `providerId` must exist; an explicit `modelId` must be valid for that provider under BRO-79's model rules (including membership in an API provider's declared allowlist); and when `modelId` is omitted the provider must have a locked `defaultModel` so a model-omitted invocation resolves deterministically. A stale or unresolvable default fails setup with `config.session_delegate_provider` rather than surfacing on every runtime delegate. If setup cannot join the two projections deterministically in one lockfile assembly, it must fail incomplete rather than write an unvalidated `bro-75.sessionPolicy`. Automatic pruning is never enabled merely because retention expired: archive completeness and hash verification remain mandatory.

### Events and provenance

After durable mutation the facade emits one of `session.agent_changed`, `session.session_changed`, `session.mode_changed`, `session.pulse_changed`, `session.supervisor_changed`, or `session.archive_changed`. Each event carries type, time, actor, object id, and after-state. Delivery is at-most-once in v1, ordered only when the backend provides ordering. Multi-source query output keeps implementation, backend, latency, empty/error/timeout status, and cursor provenance. A backend that cannot see another backend's sessions must say so by partial coverage, not by presenting its local view as global truth.

### Forbidden behavior

The facade and migrated commands must not:

- read or write session-store files, tracker-backend records, host config, provider credentials, or process tables directly outside a locked implementation;
- discover plugins, host adapters, executables, models, or config at runtime;
- use `PATH`, mutable host config, or a fallback host when a locked binding is absent;
- execute an untrusted or distilled spawn binding, even interactively;
- store secrets, tokens, full environment, or credential-shaped values in ledger, origin, archive metadata, events, or argv;
- treat provider sync-ask success as delegated work completion, or a pulse heartbeat as proof that session work is correct;
- use coordinate state as the session ledger or use the session ledger as a mutual-exclusion lock;
- prune any session before a complete verified archive exists;
- expose storage compaction, import/export administration, SQL, raw journal paths, or backend repair as facade operations.

### Migration and conformance

The taxonomy rows migrate onto this contract as follows:

| current command | target contract use |
| --- | --- |
| `bro fleet agents` | `agent.*`, `spawn`, `session.stop`, `session.steer`, `journal.tail` |
| `bro fleet daemon` | `supervisor.start`, `supervisor.stop`, supervisor reads in `status` |
| `bro fleet delegate` | `delegate` with `sync` or `detach` delivery |
| `bro fleet mode` | `mode.set`, `mode.clear`, `mode.get`; render is host projection sugar |
| `bro fleet pulse` | `pulse.start`, `pulse.stop` with coordinate lease ownership |
| `bro fleet resume` | `recover.plan` plus `recover.apply` |
| `bro fleet sessions` | `session.list`, `session.get`, `session.tree`, `session.resume` |
| `bro fleet archive` | `archive.status`, `archive.run`, `archive.prune` |
| session part of `bro fleet`/`status` | `status`, `host.list`, `host.check`, and session list/tree reads; leases and walls are coordinate |

Conformance is backend-neutral and typed at the slot boundary. It must run without inspecting implementation-private files. At least two independent host backends must pass: one local-process backend and one non-local or protocol-backed backend. Passing as one backend never substitutes for the other. Mandatory vectors cover spawn/list/steer/stop; exact idempotent retry; missing host binding; denied untrusted binding; no hidden partial spawn; owner-targeted dispatch with several host implementations bound, proving that the implementation selected from the locked spawn binding — and no other — receives the invocation; resume lineage; mode events; pulse lease conflict/expiry/reclaim against a test coordinate implementation, including a stale beat after reclaim that must not execute `command`; sync and detach delegation against fake provider/session implementations; restart recovery without duplicates; archive-before-prune and hash-mismatch refusal; and tagged multi-source query timeout distinct from empty.

## Verify

- `bro spec lint` accepts this document and the facade-architecture index remains valid.
- Every slot carries shape, semver, modes, timeout, and query merge/error policy.
- Setup emits byte-deterministic `bro-75.spawnBindings` and `bro-75.sessionPolicy` projections sorted as specified.
- Runtime behavior uses only locked bindings and policy; tests prove no PATH scan, plugin scan, config re-read, or host fallback occurs.
- Two independent host backends pass the same conformance suite, including recovery and archive vectors.
- Host invocation tests prove prompt-bearing input is never delivered to a non-owner, a deliberately misrouted non-owner skip performs no I/O, the invoked owner is exactly the implementation selected from the locked spawn binding when several host implementations are bound, and double invocation fails `conflict.host_binding`.
- Pulse tests prove coordinate lease ownership, hidden fencing tokens, conflict failure, expiry-only reclaim, loud coordinate unavailability, and that the compare-and-execute boundary rejects a stale generation before any wake action starts — including a former owner resuming after another generation reclaimed the lease.
- Migrated command implementations contain no direct session-store, provider-client, git, or tracker access; provenance is present on every result.
- Archive tests prove active/unverifiable sessions cannot be pruned and pruning never rewrites archive or audit evidence.

## Open points

1. **Cross-facade composition mechanics.** BRO-71 ratifies the facade-level composition direction: session may compose coordinate, provider, and workspace as a consumer of typed facades through locked slots, while implementations must never convert that requirement into direct backend coupling. The remaining open work is the shared invocation/cancellation/provenance envelope, not the mechanism fork.
2. **Host backend static settings.** The base projection binds host to implementation and capabilities, while executable paths, endpoints, accounts, profiles, and credential-source metadata are delegated to backend-owned lockfile projections. Those backend specs do not exist yet; without them a local-process or remote host implementation cannot fully prove that its static inputs are locked rather than rediscovered.
3. **Audit object coverage.** BRO-71's `AuditObjectKind` does not include agents, sessions, pulses, supervisors, or archives. Either BRO-71 must be amended or session backends need an extension-kind policy; until then audit coverage of session mutations cannot be conformance-tested across backends.
4. **Journal normalization depth.** The contract requires normalized journal items but does not yet fix a transcript schema. Reusing AHP/session-store row shapes is likely, but mandating them here would make one encoding a requirement before the storage contract split lands.
5. **Supervisor policy.** The daemon's actual periodic decisions belong to review/workflow/runner policy, not this facade. The exact handoff by which a supervisor discovers those policies without runtime resolution must be specified when workflow migration begins.
6. **Pulse execution primitive.** BRO-71's v1 coordinate surface has leases and fencing tokens but no lease-conditioned compare-and-execute primitive. This spec nevertheless forbids check-then-act wake execution: until the root coordinate contract or a locked executor contract provides that primitive, a backend that cannot implement the required boundary must reject command/notify pulses as `unsupported` rather than weaken the fencing rule.
