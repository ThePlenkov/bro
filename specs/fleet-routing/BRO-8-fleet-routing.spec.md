---
template: brotocol/spec@2
id: BRO-8
title: Fleet routing
status: active
area: fleet-routing
owns: []
beads: []
aliases:
  - bro-1x7p
  - bro-r8y77
---

## Problem

## Design

## Verify
<!-- markdownlint-disable -->



<!-- Migrated source: specs/fleet-routing/bro-1x7p.md; preserved verbatim. -->

---

parent: fleet-routing
scope:
- packages/core/src/routing.ts
- packages/core/src/config.ts
- packages/core/src/agents.ts
- packages/cli/src/agent-connectors.ts
- packages/cli/src/commands/agents.ts
- packages/cli/src/commands/convoy.ts
- packages/cli/src/commands/convoy-run.ts
- packages/cli/src/commands/drive.ts
- packages/cli/src/commands/next.ts
- packages/providers/src/acp-worker.ts
- skills/convoy/
- skills/next/

---

# bro-1x7p — dispatch arbiter: provider tiers, quota fallbacks, shell-native workers

Spec for `bro-4sn6` (fleet routing — context/quota-aware agent
dispatch). Pinning the design before the epic decomposes.

## Problem

Spawn provider selection is static today: `agents.<backend>.provider`
or a `fleet.profiles.<name>` preset names ONE provider, chosen by the
caller. The exit-cause taxonomy (bro-7xgk.2) already knows when a
death was a provider wall — `rate_limited` with `resetAt`, `quota` —
but the answer is always "wait the same provider out or refuse". Two
wastes follow:

- A rate-limited `devin` worker idles until reset while a free-tier
  provider (`kilo` auto/free, `opencode/zen`) could run the step now.
- A quota-walled provider holds every step that names it, including
  trivial sweeps that would cost a frontier plan nothing.

Resume is also all-or-nothing. A `cli` worker's only recovery is a
fresh process — fine — but an `acp` worker that died mid-turn restarts
a fresh `session/new` even though the registry already pins
`acpSessionId` and the protocol has `session/load`. And two
orchestration habits fight the model: opaque subagent sessions the
facade can't see, and infinite `--every` watchers whose notifications
only reach an already-awake session. Finally, a session that finishes
its unit stops dead — the stop-gate blocks the exit but nothing feeds
the next work order in.

## Terms

- **task class** — a named lane (`sweep`, `feature`, `critical`,
  `default`) the routing table maps to an ordered provider chain.
- **provider chain** — the ordered list of `providers.<name>` entries
  a class tries, cheapest acceptable last.
- **provider wall** — a provider-level blocked state derived from the
  provider's unstopped _wallable_ deaths (`rate_limited`, `quota` —
  `crash`/`auth` never join the scan): `rate_limited` walls until
  `resetAt` (indefinitely when none was reported), `quota` walls
  until the operator clears the record.
- **park vs fall** — a walled step's two verdicts: _park_ waits the
  wall out on the current provider; _fall_ re-dispatches the step to
  the next un-walled chain entry.
- **shell unit** — a convoy step materialized as a pinned detached
  shell (`sh -c` spawn, own process group, `pid`/`log`/`exit` under
  `<git-common>/bro/agents/`) — the native backend's existing shape,
  now the formula's explicit contract. Its exit is the verdict: `0`
  closes the step, anything else is a recorded death.
- **continuation event** — a mailbox drop telling a live session its
  queue advanced; the wake feed the stop-gate never had.

## Routing table

`fleet` gains a `routing` section — task class → ordered provider
chain:

```jsonc
{
  "fleet": {
    "routing": {
      "default": { "chain": ["devin", "kilo-free", "opencode-zen"] },
      "sweep": { "chain": ["kilo-free", "opencode-zen"] },
      "critical": { "chain": ["devin"], "onWall": "park" }
    },
    "router": { "provider": "typesafe", "mode": "shadow" }
  }
}
```

- Every chain entry MUST resolve to a configured `providers.<name>`
  entry with a spawn surface (`acp`, `cli`) — an `api` entry or an
  unknown name is a config error naming class + key, same rule as
  `agents.<backend>.provider`. Entries may pin `model` inline
  (`{ "provider": "devin", "model": "swe-2-high" }`) where the bare
  string form isn't enough.
- `onWall` is the class's wall policy: `park` (wait the current
  provider's wall out — for work that must not degrade) or
  `fallthrough` (walk the chain). Default by priority: P0/P1 park,
  P2+ fallthrough; `onWall` overrides per class.
- **Class resolution** — total precedence, first hit wins: the
  `StepSpawnRequest.class` field / `bro agents up --class` → the step
  bead's `class:<name>` label → `default`. A resolved class with no
  `routing` entry is a config error, not a silent `default` — same
  no-silent-fallthrough rule as provider names.
- **Absent `routing` = today's behavior.** No section → the existing
  profile/provider/template resolution stands untouched. bro never
  picks a route the operator didn't declare — the "0 disables"
  precedent.

### Optional judge router

`fleet.router.provider` names a call-surface provider that classifies
an unclassed step: the step's title/description goes in, a typed
`choice` over the declared classes comes out. Mode rides the
judgments ladder — `shadow` journals the verdict beside the resolved
class, `enforce` lets it pick. `off`/absent = static classes only.
The router never invents a class and never picks a provider directly
— it answers _which lane_, the table still owns the chain.
`enforce` holds the typed promise: it requires the provider's
resolved call grade to be `typed` — an `api` entry on the systemone
wire or an `acp` entry on a jev-family model. A prose-grade entry
(`cli`, an `openai-compat` model, a non-jev `acp` pin) under
`enforce` is a config error naming provider + mode, never a silent
demotion; `shadow` accepts prose — the verdict journals with its
`:prose` stamp and picks nothing.

## Provider walls — derived, not stored

A provider's wall state is **computed from `agents.json`**, not kept
in a new store: scan the registry for death records attributed to P —
an entry's live fields plus each `attempts` record a re-dispatch left
behind (below) — and keep only the unstopped _wallable_ ones: `quota`
dominates, walling P until every quota-caused record on P is
`stopped` (`bro agents down` is the manual clear — its `stopped`
stamp covers the entry and its `attempts` alike, same as today);
otherwise the newest `rate_limited` death (by `spawnedAt`) walls P
until its `resetAt`, indefinitely without one — a passed `resetAt` is
the lift. `crash`/`auth` never wall a provider — they say something
about the worker, not the service — and they never join the scan: a
fresh crash on P postdates but doesn't displace an unexpired
rate-limit wall.

`bro fleet` renders a walled provider as `walled — <cause>[ til
<resetAt>]`; `bro watch` surfaces it in attention. Derivation has one
honest caveat, documented not hidden: a rate limit one worker hit may
be per-account RPM — provider-wide — or per-key/session — not. The
wall is pessimistic (better to route around a healthy provider than
retry-storm a walled one); a `resetAt` passing is the proof of lift.

## Re-dispatch — the chain walk

`prepareSpawn`'s respawn refusal becomes **provider-scoped**: a block
forbids re-running the step on the _same_ provider while it holds,
never the step itself. The respawn seam resolves the class chain and
walks it from the step's current position (the registry entry's
recorded `provider`) to the first un-walled entry. A fresh step has no
recorded provider, so it starts at the chain head; under `fallthrough`
it must also bypass a walled head rather than start the new step there:

- un-walled entry found + policy `fallthrough` → spawn there; the
  registry patch records the NEW `provider`/`model` — provenance says
  what ran, not what was preferred. One row serves one step, so any
  respawn patch that supersedes a classified death first appends the
  outgoing attempt's fields (`provider`, `model`, `cause`, `resetAt`,
  `spawnedAt`, `stopped`) verbatim to the entry's `attempts` list —
  otherwise the overwrite erases the very wall the walk routed
  around, and every later step retries provider A.
- policy `park`, or every chain entry walled → the step stays
  `blocked` against its current provider; `resetAt` passing (or
  `agents down`) is the lift. A step with an exhausted chain parks on
  its LAST entry — the dead-letter verdict, surfaced by `bro watch`,
  never silently dropped.

Single-provider chains reduce to today's semantics exactly. The walk
runs inside the same locked spawn critical section bro-f4ot pins —
dedup, wall check, claim, start stay atomic.

## Resume semantics — per provider kind

| kind  | session?                           | stopped-without-result →                                                                                                                                                                  |
| ----- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acp` | `acpSessionId` pinned on the entry | **ping/resume** (same provider only): `session/load` on the recorded session id where the agent advertises it; capability absent or chain-fell → fresh `session/new`, noted in provenance |
| `cli` | none                               | **respawn + rehydrate**: new process; the prompt is regenerated from live beads state (`convoy next` inputs, the claim, the prior log tail) — never a replay of the stale prompt file     |
| `api` | no spawn surface                   | never a chain entry                                                                                                                                                                       |

The session id is lifted at the clear point: `prepareSpawn` already
holds the dying `existing` entry inside the registry lock, so it hands
the `acpSessionId` it wipes back to the caller, and the resume-capable
backend carries it to the worker (a `resumeSessionId` on the spawn
payload). Neither shortcut works — a bare `resume` flag carries no id,
and any `entry.acpSessionId` read after `prepareSpawn` sees the field
already cleared. The id is provider-scoped: a chain walk that fell to
a different provider drops `resumeSessionId` from the spawn payload —
an ACP session id loads only on the agent that created it, and a
fallback worker's `session/load` on a foreign id fails the respawn.
The contract: a session-capable provider gets the chance to continue
its own session before paying for a new one.
bro-5hx1.1 deferred `session/load` as "earns a spec when a consumer
needs it" — this is that consumer.

## Shell-native workers — the formula contract

Convoy step kinds gain explicit machinery: a step declares `agent`
(provider-routed worker — the default today) or `run` (a shell unit).
A `run` step's payload is a `command` key on the step declaration —
the literal `sh -c` line, required iff `type = "run"` and rejected on
any other type. The inline-plan schema admits it (`ConvoyStepDecl` /
`STEP_KEYS` gain the key — today's parser rejects unknown step keys,
so without it no valid plan can supply the command); the pour
preserves it through bd `Step.metadata` → the issue's
`metadata.command`, and `run` joins the `types.custom` registration so
the kind never flattens to `task`. The spawned unit is a pinned
detached shell — `pid`/`log`/`exit` in `bro/agents/` through the same
registry. **The exit is the verdict**: the wrapper runs the payload in
a subshell — `( command ); s=$?` — so a payload `exit` ends the
subshell, never the `sh -c` the tail hangs off, and the `$?` tail
spends the code before recording it — `0` runs `bro convoy done
"$BRO_BEAD_ID" --mol "$BRO_MOL_ID" --result …` on the pins the unit
already carries, closing its own step in the same breath that proves
it (`stepsOf` counts only closed beads; without this edge a finished
shell would park the convoy on a stale `in_progress` claim forever). A
command that knows its handoff may `convoy done` itself — the tail's
close then no-ops on the already-done step — while a bare `exit 0`
closes with the log tail as the recorded result; non-zero never
closes, `.exit` plus the classified cause stays the death record
re-dispatch owns. The orchestrator point-checks both through
`bro agents status`/`bro fleet` — a `run` step is a first-class
watchable unit, not an invisible nested session. **No opaque subagent
sessions unless a step explicitly requests one**: the molecule that
wants a session inside a session says so; everything else is a shell
the watchdog can see.

## The watcher rule

Invariant, not guidance: **every watcher bro spawns is finite** —
either bounded (interval × count, or an until-condition whose
satisfaction exits) or event-dying (a per-task wait that exits on its
event: convoy drain, `act wait` on a PR gate, `mesh wait` on a
terminal thread). The wake primitive is the finite process whose exit
IS the event. Infinite `--every` supervision loops are banned — their
`--notify` reaches only a session that is already awake, so they are
telemetry buffers, never wakes. Commands that supervise
(`convoy run`, `drive`, `watch`) audit against this rule; a new
watcher without an exit condition does not merge.

This is the target contract for the fleet-routing implementation, not a
claim that every milestone is already shipped. In particular, until the
finite-supervision milestone lands, `drive` must not advertise or silently
accept `--for`; the bound below is the required shape when that option is
implemented. Existing `watch --for` behavior remains the reference for
deadline parsing and monotonic-clock semantics.

The ban lands on the infinite form, not on detached coverage — the
stop gate counts a live `drive --every` as PR coverage through its
pid-keyed heartbeat markers, so `drive` keeps finite supervision
shapes or orphaned PRs lose their only owner:

- **`--for` bound** — `drive --every N --for S` rides the bound
  `bro watch` already ships (same flag, same monotonic deadline, same
  `≥ --every` parse rule). The deadline gates what _starts_: the
  inter-tick sleep is capped at the remaining budget and no new tick
  begins past it, but the check sits between awaited ticks — a tick
  in flight at expiry runs to completion, so coverage outlives the
  bound by at most that tick's remainder. The heartbeat contract
  is untouched: markers stay pid-keyed, expiry leaves the dead-marker
  stale-supervision flag the session-start hook already reports — the
  re-arm signal, not a silent gap. A deployment wanting durable
  coverage arms the want-marker instead — `watch install` writes
  `bro/pulse.json` and the session-start hook re-arms the bounded
  loop when no live pulse holds `pulse.lock` (the OS-timer writers
  are retired, bro-killn); a `drive install` generalization earns a
  spec when the marker machinery does.
- **Drain exit** — an `--every` pass that fully enumerates the fleet
  and finds zero open PRs exits 0: the until-condition, convoy
  drain's own verdict — coverage then has nothing left to cover (a
  PR opened later is the pusher's own gate's job). An incomplete
  enumeration never exits: a failed branch listing or PR lookup is not
  a drained fleet.

`drive --once` stays a report — passes still fix and merge, but
heartbeats remain a loop-mode emission, keyed to the live
supervisor's pid.

## Continuation — the session feeds itself

The default loop is in-session continuation; `bro convoy run` stays
for explicit parallel fan-out:

1. `bro convoy done` (and bead close on a mol step) emits a mailbox
   drop — `bro notify --to <agentId|sessionId|orchestrator> --kind
   result -- "<mol> advanced: <step|gate|complete>"` — when the DAG
   advances: a new ready step, a gate now waiting, or `complete`.
   The claiming session's id does not ride
   the beads claim — `--claim` writes the bd actor as assignee, an
   actor-space identity that is never a notify address. The
   recipient resolves from the session carriers instead: the step's
   `agents.json` entry for a spawned claim (its `agentId` is the
   worker's `BRO_SESSION_ID` pin), else the live `.task` marker
   naming the step (`liveSessionClaims`), else the emitter's own
   session env (`BRO_SESSION_ID` — an interactive `convoy done`
   feeds the session that ran it), else `orchestrator` — gated on
   uniqueness. The role matches EVERY agent-less session and an
   addressed drop is single-consumer, so with several live
   (`liveSessionIds` minus `agents.json` worker ids) the address
   degrades to broadcast: every candidate sees the queue-advanced
   note and the claim-holder acts — never a first-drain coin flip
   that wakes the wrong session.
2. The drop lands mid-turn via the existing postTool probe — the
   session learns "your queue moved" without a poll loop.
3. Skill text (convoy/next) closes the loop: on completing a unit the
   agent runs `bro convoy next --mol <m>` or `bro next` — same
   session, next work order. The stop-gate remains the net for
   sessions that try to leave with armed work; the mailbox is the
   feed that makes staying worthwhile.

## Non-negotiables

- **Contracts stay vendor-blind.** Routing resolves _names_ into the
  same `SpawnSpec.provider`/`model` opaque labels — no new field leaks
  vendor semantics upward.
- **No undeclared routes.** Absent `fleet.routing` = today's static
  resolution; a class or provider that doesn't resolve is a config
  error, never a fallthrough.
- **Provenance follows dispatch.** The registry records the provider
  that RAN the step; a chain walk that fell to `kilo-free` says so.
- **Walls are honest and clearable.** Derived from recorded deaths —
  superseded ones ride `attempts`, so a fallthrough never erases the
  wall it routed around — bounded by `resetAt` when the provider
  reports one, cleared by `bro agents down` when it can't.
- **Watchers are finite.** Exit condition or nothing — telemetry loops
  are not supervision.
- **Parked ≠ lost.** An exhausted chain surfaces as a parked verdict
  in `watch`/`fleet`, not a silent skip or a forced respawn.

## Filetree

```text
packages/core/src/routing.ts          RoutingTable types, class → chain
                                      resolution, provider-wall derivation
                                      (scan agents.json — live fields and
                                      attempts), park/fall verdict
packages/core/src/agents.ts           the entry's `attempts` — superseded
                                      death records walls still derive
                                      from; `bro agents down` stamps them
packages/core/src/config.ts           fleet.routing + fleet.router sections
packages/cli/src/agent-connectors.ts  provider-scoped respawn block; chain
                                      walk in prepareSpawn/spawnStepAgent;
                                      prepareSpawn hands the cleared
                                      acpSessionId back for resume; a
                                      run-step spawn's wrapper tail turns
                                      exit 0 into the step's `convoy done`
packages/cli/src/commands/agents.ts   --class flag; StepSpawnRequest.class
packages/cli/src/commands/loop.ts     per-bead class resolution — each
                                      claimed bead's class: label /
                                      --class / default → chain walk
                                      from current provider or chain
                                      head (bro-zmned)
packages/cli/src/commands/fleet.ts    provider wall rendering
packages/providers/src/acp-worker.ts  session/load resume path
packages/convoy/                      step kind 'run' — `command` on the step
                                      decl, carried through the pour on issue
                                      metadata; shell-unit contract
packages/cli/src/commands/convoy.ts   convoy done → mailbox emission
packages/cli/src/commands/drive.ts    finite supervision — the `--for`
                                      bound + drain exit; the heartbeat
                                      contract unchanged
skills/{convoy,next}/                 continuation + finite-watcher text
```

## Milestones

1. `bro-1x7p` this spec.
2. `fleet.routing` config + class resolution + provider-wall
   derivation; `bro fleet`/`bro watch` render walls.
3. Re-dispatch — provider-scoped blocks + the chain walk in
   `prepareSpawn` (with `attempts` preservation); priority park/fall
   policy.
4. Resume — `acp` `session/load` on `acpSessionId`, `cli` rehydrated
   respawn.
5. Shell-unit step kind (`run`) in the convoy formula — `command` on
   the decl, the exit-0 → `convoy done` tail on the spawn; watcher-rule
   audit across `convoy run`/`drive`/`watch` — `drive` gains the
   `--for` bound and the drain exit.
6. Continuation — `convoy done` mailbox emission + skill text; the
   in-session loop becomes the default.
7. Optional judge router — `fleet.router` shadow → advisory → enforce.

## Risks named up front

- **Wall false-positives.** One worker's rate limit may not be the
  provider's. Pessimistic derivation accepts this — routing around a
  healthy provider wastes seconds; retry-storming a walled one wastes
  the budget the taxonomy exists to protect.
- **Chain deadlock.** Every entry walled + `park` policy = a parked
  fleet. It's the intended verdict (loud in `watch`), but the
  dead-letter path needs its own alert surfacing, not just a state.
- **Resume fidelity.** `session/load` is capability-gated per agent —
  the fallback (fresh `session/new` with the rehydrated prompt) must
  be the spec'd path, not an afterthought, or half the fleet silently
  loses continuity.
- **Prompt drift on rehydrate.** Regenerating from beads state means
  the worker sees _current_ truth — but a step whose description
  changed mid-flight resumes into a different work order. The claim's
  version (updatedAt) lands in the prompt so the drift is visible.


<!-- Migrated source: specs/fleet-routing/bro-r8y77.md; preserved verbatim. -->

---

parent: fleet-routing
scope:
- packages/core/src/providers.ts
- packages/core/src/routing.ts
- packages/core/src/agents.ts
- packages/core/src/wall-ledger.ts
- packages/core/src/leases.ts
- packages/cli/src/agent-connectors.ts
- packages/cli/src/commands/fleet.ts
- packages/cli/src/commands/loop.ts
- packages/cli/src/commands/drive.ts
- packages/cli/src/plugins.ts
- skills/providers/
- skills/loop/
- skills/drive/

---

# bro-r8y77 — Free-router fleet: account-scoped walls + project leases

Status: draft. Follows spec bro-1x7p (M3 chain walk). Two parts: B is
account walls, C is leases.

## Problem

1. A wall is derived from `<git-common>/bro/agents.json`, so it lives
   in one checkout (spec bro-9h86l §"account-wall scope"). Free-router
   quotas are per **account**. openrouter rate-limited in repo X still
   looks green in repo Y, so the Y chain walk spawns straight into the
   wall.
2. Two provider names can draw on one account (say `kilo-cli` and
   `kilo-acp`), and today a wall on one is invisible to the other.
3. `loop.lock`, `drive.lock`, `agents.json`, and the bd claim are
   scoped to a git-common dir. Two clones of one project each run their
   own loop/drive and each claim the same ready bead.

## B — account identity + host wall ledger

### Config

Every `ProviderEntry` kind accepts an optional
`providers.<name>.account?: string`, parsed like the other optional
strings. A non-string value drops only this field with the usual
`bro.config` error line. The label is opaque; core never interprets it.
`providerAccount(providers, name): string` returns
`providers[name]?.account ?? name`, so providers that share a label
share a wall and an absent label preserves today's provider-scoped
behavior.

```jsonc
"providers": {
  "kilo-cli": { "type": "acp", "command": "kilo acp", "account": "kilo" },
  "kilo-run": { "type": "cli", "command": "kilo run …", "account": "kilo" },
  "or-free":  { "type": "cli", "command": "…", "account": "openrouter:petr" }
}
```

The resolved account rides the spawn: `resolveSpawnProvider` carries it
with the selected provider/model/worker, `SpawnSpec.account` and each
`route.candidates[i].account` carry it through routing, and the registry
stores it on the live entry and outgoing attempt. A legacy entry without
`account` uses `provider` as its account, so wall classification needs no
providers map.

### Ledger

- Path: `$XDG_STATE_HOME/bro/walls.json` (default `~/.local/state`), as
  in `notify.ts`; an empty `XDG_STATE_HOME` means unset. The ledger file
  is mode 0600 and its directory mode 0700. Every write goes through
  `withFileLock(<path>.lock)` and publishes via atomic temp-file +
  rename.
- Shape: `{ version: 1, walls: { [account]: WallObservation } }`.
  `WallObservation = { cause: 'rate_limited'|'quota', resetAt?, observedAt, provider, rig, step? }`.
- API: `recordWall(obs, opts?)`, `readLedgerWalls(now, ttls?)` (live
  `AccountWall[]` only), and `clearLedgerWalls(account | undefined)`,
  which returns the number of live walls lifted. `undefined` is the
  clear-all sentinel (`--all`) — a literal account named 'all' clears
  only its own row. Tests inject the clock and path through options;
  production uses no global fakes.
- Merge: newest observation wins, except a live `quota` row is not
  replaced by a `rate_limited` row. Expired rows are pruned on write.
- Recovery: unreadable or corrupt data is an empty ledger on reads, with
  one stderr warning; the next record rewrites it.
- Writer: when an exit is classified as `rate_limited` or `quota` and
  the entry has a provider, record
  `{ account: entry.account ?? entry.provider, provider, cause,
  resetAt, observedAt: now, rig, step }`. This is best-effort: a ledger
  write failure warns but never fails classification.
- TTL config: `fleet.walls.rateTtlMinutes` defaults to 15 and
  `fleet.walls.quotaTtlMinutes` defaults to 360. Invalid values drop the
  affected field with a `bro.config` error line.
- Expiry, because a ledger row can't be cleared by `agents down` in
  some other repo:
  - `rate_limited` with `resetAt` → expires at `resetAt`;
  - `rate_limited` without it → `observedAt + rateTtlMinutes`
    (default 15m);
  - `quota` → `resetAt` ?? `observedAt + quotaTtlMinutes`
    (default 6h).
- Reader: `spawnWalls(dir, registry, now)`, the M3 seam, combines
  account-aware registry walls and live ledger walls. Registry
  aggregation retains `deriveProviderWalls` semantics, keyed by
  `rec.account ?? rec.provider`; `deriveAccountWalls(registry, now)`
  folds the same records by account. A provider is walled when either
  its provider wall or its account wall is live. The combined result
  expands to each route candidate/provider affected and includes the
  optional `account` on `ProviderWall`; `walkChain` itself is unchanged.
  Unrouted `batchWallRefusal` checks both `spec.provider` and
  `spec.account`.
- Lift: `bro fleet walls [--json]` lists live ledger rows and
  registry-derived walls for this repo with `source: ledger|registry`.
  `bro fleet walls clear <account>` and `bro fleet walls clear --all`
  delete ledger rows and print the count. `agents down <step>` still
  clears only the local entry and does not touch the ledger.
- `bro fleet` and `bro watch` use the combined wall derivation for their
  existing wall rendering and label walls with the account.

### Non-goals

No cross-host wall sharing in B. Each laptop and Devin VM learns on its
own. Phase 2 can put the ledger on a git ref if a real need shows up.

## C — project-scoped renewable leases

### Project identity

`normalizeRemote(url)` lowercases the host, strips a trailing `.git` and
trailing slash, converts scp remotes such as `git@h:o/r` to `h/o/r`, and
drops the scheme, userinfo, query credentials, and proxy prefix (for
example `http://git-manager…/proxy/github.com/o/r` becomes
`github.com/o/r`). `projectId(dir) = sha256(normalizeRemote(origin))[:16]`.
It reuses core's existing origin-URL helper; with no origin it falls back
to `sha256(realpath(git-common))[:16]`. No new git-spawn path is added.
Every clone of one repo gets one id.

### Store (interface first, local impl now)

```ts
interface LeaseHolder {
  host: string;
  pid: number;
  rig: string;
  agentId?: string;
  sessionId?: string;
}
interface Lease {
  key: string;
  token: string;
  holder: LeaseHolder;
  acquiredAt: string;
  expiresAt: string;
}
interface LeaseStore {
  acquire(
    key: string,
    holder: LeaseHolder,
    ttlMs: number
  ): { ok: true; lease: Lease } | { ok: false; held: Lease };
  renew(lease: Lease, ttlMs: number): Lease | undefined; // undefined = lost
  release(lease: Lease): void; // token-checked, idempotent
  read(key: string): Lease | undefined; // live leases only
  rebind(lease: Lease, holderPatch: Partial<LeaseHolder>): Lease | undefined; // token-checked, same expiry
  forceRelease(key: string): boolean; // whether a row existed
  list(): Lease[]; // live leases only
}
```

- Local impl: `localLeaseStore(projectId, opts?)` at
  `$XDG_STATE_HOME/bro/projects/<projectId>/leases/<encodeURIComponent(key)>.json`;
  an unset or empty `XDG_STATE_HOME` uses `~/.local/state`. `opts` injects
  `stateHome`, `now`, `host`, and `pidAlive` for tests.
- Every operation is a read-check-write under `withFileLock(<file>.lock)`.
  Writes use a same-directory temp file and atomic rename; directories are
  mode 0700 and lease files mode 0600. Tokens are `randomUUID()` values.
- A lease is dead once `expiresAt` passes, **or** when
  `holder.host === os.hostname()` and `process.kill(pid, 0)` reports
  `ESRCH`; `EPERM` counts as alive. A foreign-host pid is ignored until
  TTL expiry. `renew`, `release`, and `rebind` are token-checked;
  `release` is idempotent, while `forceRelease` is the admin override.
- Keys: `bead/<id>`, `pr/<owner>/<repo>/<n>`, `role/loop`, `role/drive`.

### Lease configuration

`fleet.leases: { roleTtlSeconds?: number (default 60),
workTtlMinutes?: number (default 360) }`. Invalid values are dropped
with the usual `bro.config` field error.

### Uses

1. **Work lease in the spawn critical section.** Immediately after the
   claim guard and before the registry write, `prepareSpawn` acquires a
   work lease with `{host, pid, rig, agentId}` and
   `workTtlMinutes`. Drive fixers use the shared `spawnStepAgent` /
   `prepareSpawn` path and carry `BRO_PR` plus `BRO_PR_URL`, so their key
   is `pr/<owner>/<repo>/<n>`; other spawns use `bead/<molStep>`. If
   another live holder owns the key, spawn throws a `SpawnError` of kind
   `cap` naming the key, holder (`<rig>@<host>`), pid, and expiry. A
   respawn reuses or rebinds its lease when the existing registry entry's
   token matches the live lease. The lease is born stamped with a foreign
   host — `remote:<backend>` — so it is TTL-governed from acquire and can
   never die with the spawner's own pid beneath a worker this host cannot
   probe (copilot's hosted task, a remote docker daemon, a gc session, a
   tmux pane whose pid never surfaced). Once the worker starts and
   surfaces a locally-probeable pid (native child, local docker
   `State.Pid`, tmux pane pid), the holder downgrades to
   `{host: <hostname>, pid}` so a dead worker frees the key without
   waiting out the TTL. Spawn failure and exit classification release the
   lease; `agents down <step>` releases it token-checked against the
   registry entry's recorded token (a stale release must not drop a
   successor's live lease), falling back to force-release only when no
   entry names a token.
2. **Pick skip.** `bro loop`'s existing ready-bead pick skips a bead
   whose `bead/<id>` lease is held by another live holder and logs the
   holder. `bro flow next` and `agents run --for` do not share that pick
   helper and do not add a separate pick path.
3. **Role leases.** `bro loop` acquires `role/loop`; `bro drive` (also
   the daemon's in-process drive command) acquires `role/drive`. Both
   acquire before their existing `loop.lock`/`drive.lock`, which remain
   the inner guard. `holdRoleLease(store, role, holder, ttl, {signal})`
   waits behind a live lease, logging
   `standby — role/<x> held by <rig>@<host> pid N`, polling at
   `min(5s, ttl/3)`. The leader renews at `ttl/3` on an unref'd interval.
   A lost lease logs `role/<x> lease lost — exiting`, releases the inner
   lock, and exits 75; normal exit and SIGINT/SIGTERM release the lease.
   The daemon/operator restarts a lost leader, which re-enters standby.
4. **Fleet CLI.** `bro fleet leases [--json]` lists live leases with key,
   holder rig/host/pid, agent id, acquired time, and expiry.
   `bro fleet leases release <key>` force-releases and reports whether
   a row existed.

### Tests

Lease acquire/renew/release; expiry; dead-pid reclaim; foreign-host pid
ignored until TTL; token mismatch on renew/release/rebind; encoded-key
separation (`a/b` vs `a%2Fb`); force-release; live list; two forked
processes racing acquire (exactly one wins). Project identity covers
https, scp, ssh, token/userinfo, proxy-prefixed, and trailing-`.git`
forms of one repo, another repo, and no-origin git-common fallback.
Spawn coverage includes a foreign-held bead error, same-step respawn
reuse, exit-classification release, and `agents down` force-release.
Role coverage includes standby/takeover and renewal loss; loop picking
skips a leased bead. Fleet leases CLI covers list/release and argv errors.

### Phase 2 (not now)

Soft leases for interactive `bro work enter` / `bd --claim` hook flows
and a git CAS store at `refs/bro/leases/<enc(key)>` on origin (using
`git push --force-with-lease=<ref>:<expected>` like `refs/bro/data`)
are tracked in child bead `bro-r8y77.4`; neither is implemented here.


<!-- Migrated source: specs/fleet-routing/spec.md; preserved verbatim. -->

---
parent: project
---

# fleet-routing — context/quota-aware dispatch across providers

## Scope

The dispatch arbiter: which configured provider runs a unit of work,
and what happens when the chosen provider walls. Extends the provider
registry (specs/bro-ribc.1.md), the fleet spawn surface
(specs/bro-5hx1.1.md), and the exit-cause taxonomy
(specs/bro-7xgk.2.md) — those make a spawn attributable and a death
classifiable; this area makes the *choice* a routing decision and the
*aftermath* a re-dispatch.

Also owns the two orchestration rules the arbiter presupposes:
**watchers are finite** (a bounded watch or a per-task wait that exits
on its event — the exit IS the wake) and **sessions continue** (a
completed unit feeds the next work order back into the same session
through the mailbox; `bro convoy run` is explicit parallel fan-out,
not the default loop). Design: specs/fleet-routing/bro-1x7p.md.

## Owns

```text
packages/core/src/routing.ts          class → chain resolution, provider-wall derivation
packages/core/src/config.ts           fleet.routing section
packages/cli/src/agent-connectors.ts  chain walk on spawn/respawn (provider-scoped blocks)
packages/cli/src/commands/convoy*.ts  done → mailbox emission
packages/providers/src/acp-worker.ts  session/load resume
skills/{convoy,next,work}/            continuation text
```

## Related

- bro-4sn6 — the fleet-routing epic this spec serves.
- specs/sessions/spec.md — agents facade, fleet cap, spawn facade the
  arbiter routes through.
- specs/judgments/spec.md — the shadow→advisory→enforce ladder the
  optional judge router rides.
