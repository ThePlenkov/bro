---
parent: sessions
status: living epic — consolidated after the F1–F4 implementation slices
---

# bro-izpyk — fleet: one ledger for every agent session on the machine

## Problem

bro is wired into the hooks of many host agents (Claude, Codex, Cursor, Devin, opencode, pi,
kilo, omp, …), but nobody can tell where it works, where it fails, or what is running.
The hooks-performance epic (`bro-36sx7`, whose landed child specs are `specs/bro-36sx7.*.md`)
showed the cost of the pre-fleet design: host sessions paid for bro's full hook pipeline — Node
start, git, bd, gh, locks — whether or not the operator wanted bro to do anything in that
session. The result was hosts that freeze, `Command timed out after 10s`, and no record of any
of it.

Coordination primitives exist today, but only for agents that **bro spawned**: the agent
registry, `BRO_AGENT_ID`, the occupancy plane, and the mailbox. Interactive sessions the operator
starts by hand were invisible except through arming markers. After a reboot, the operator cannot
answer "which agent was working in this folder, and how do I get it back?"

## Positioning (prior art, checked)

- **herdr** (herdr.dev) owns the terminals. It is a background server with panes. It detects
  agents in its panes, shows working/blocked/idle, resumes sessions after a restart, and lets
  agents prompt each other over its socket. All of that works **only inside herdr**, and the
  host coverage is whatever herdr recognizes.
- **Session browsers** such as sesh, saisons, showagent, omnisession, cli-continues and agf read
  each host's native store **after the fact** (`~/.claude/projects`, `~/.codex/sessions`,
  opencode's SQLite, …). They list sessions and resume or transfer them. They have no live
  coordination: no claims, no messaging, no modes.
- **beads** owns claims, leases, heartbeat/reclaim, gates, merge-slot and delegated mail. These
  are task-level and per-store, not session-level.
- **gascity / gastown** orchestrate the agents **they** spawn.

So `bro sessions` (list everything in this folder) is **not new on its own**; sesh and saisons
already do it. The new thing is the combination:

- the agent's own hooks give a **live** view;
- it does not depend on which terminal launched the agent;
- every session, including interactive ones, can use the same claims, inbox and tasks;
- behaviour is gated per session by a **mode**;
- every backend sits behind a facade.

## Vocabulary

| Term | Meaning |
| --- | --- |
| **host** | An agent product (claude, codex, devin, …), represented in bro by a host adapter. Host names are lowercase adapter slugs. |
| **session** | One host conversation: `(host, nativeSessionId)`, plus cwd, pid/start-time, mode, and state. A hook payload without a native session id is telemetry only, never a session row. |
| **project** | Identity = realpath of the git common dir (or of the folder when there is no git), plus a remote hash where one exists. Linked worktrees fold into one project. |
| **fleet** | All sessions of one project on this machine. The machine fleet is the union of all projects. |
| **mode** | A per-session behaviour switch: `observe` (implicit default), `plan`, `code`, `review`, `orchestrate`. Exactly one mode is active for a session. |
| **claim** | A session's lease on a resource URI (`worktree:`, `branch:`, `task:`, `pr:`, `path:`, `role:`). A claim is coordination evidence, not a complete occupancy database. |
| **ledger** | The machine-wide store of installs, sessions, hook events, claims and modes. |
| **presence** | The fact that a live session is observed in a cwd. Presence is soft evidence: it may steer automation and produce warnings, but it never vetoes an interactive operation. |

## Core rule: facades only

The core (`@broject/core`) knows contracts, never backends. This spec adds two facades to
`FacadeMap` and extends one registry. Everything else reuses facades that already exist:

| Concern | Contract | Default backend | Swappable for |
| --- | --- | --- | --- |
| hook/event/session storage | **`ledger: LedgerFacade`** | spool + `node:sqlite` (WAL) under `$XDG_STATE_HOME/bro/` | jsonl-only, OTLP sink, remote ledger (mesh, later) |
| resource leases | **`claims: ClaimFacade`** | ledger-sqlite leases | beads (`bd update --claim`) for `task:*`, mesh for cross-host |
| host specifics | **`SessionPlane`** (extended, optional members) | one plane per host | — (vendor names never reach core) |
| messages between sessions | `events: EventsFacade` (exists) | mailbox transport | bus, MQTT, … |
| tasks given to sessions | `tasks: TaskStore` (exists) | beads | linear, jira, … |

```ts
// core/src/ledger.ts — shape, not a stale implementation dump
export interface LedgerFacade {
  append(rows: LedgerRow[]): Promise<void>          // drain-side batch insert
  sessions(q: SessionQuery): Promise<SessionRow[]>  // bro sessions
  installs(): Promise<InstallRow[]>                 // where bro is wired + firing
  stats(q: StatsQuery): Promise<HookStat[]>         // p50/p95, timeouts, errors per host×event
  setMode(s: SessionKey, mode: Mode): Promise<void>
  drainWarning?(): string | undefined               // stale/held rows must be visible
}

// core/src/claims.ts
export interface ClaimFacade {
  claim(r: ResourceUri, s: SessionKey, o?: ClaimOptions): Promise<ClaimResult>
  release(r: ResourceUri, s: SessionKey, o?: ClaimReleaseOptions): Promise<void>
  list(q: ClaimQuery): Promise<ClaimRow[]>
}

// SessionPlane optional host-adapter members
interface SessionPlane {
  // …existing countLive/listLive/countWorkers…
  detectHook?(env: NodeJS.ProcessEnv): boolean               // is this hook invocation mine?
  normalizeHook?(payload: unknown): CanonicalHookEvent       // session id, event, tool, cwd
  resumeArgv?(nativeSessionId: string, cwd: string): string[] | null
  history?(since: Date): AsyncIterable<SessionRow>           // optional backfill from native store
}
```

The hot path does not use any facade. It writes the spool wire format. Only drain and read
commands go through `LedgerFacade`. That is why the database can be swapped without touching the
hooks. In-process adapters must emit the same spool rows inside the `bro hooks` invocation they
already perform; they must not append directly to `ledger.db` (concurrent writers bypass ingest,
pairing, killed synthesis and rollups).

## Hook pipeline: tiers and budgets

### Tier 0: telemetry first, behaviour gated

`run.sh` owns the shell hot path. Its universal work is deliberately small:

1. Capture the hook payload once when the event needs inspection or the session id.
2. Append one spool start row and exactly one end row (`O_APPEND`, one write per row, no lock).
3. Decide whether this event needs Node. Mode files and inbox files are checked only after the
   cheap repo opt-in probe says the project is bro-enabled. The telemetry row is the one
   machine-wide cost; every active behaviour (mode, inbox, rehydration, guards, probes) is gated
   on bro-enabled repositories.
4. Exit 0 on every hook-side failure. Hooks fail open toward the host, but ledger failures must
   be recorded or surfaced by read commands; a missing ledger must never be rendered as an empty
   fleet.

Shell-only fast paths are for events with no live decision. The often-quoted **p95 ≤ 15 ms**
budget applies to those fast-path events, not to events that intentionally enter Node. Node
starts only for events that need a live decision or active-mode behaviour:

- `permission` / `pre-tool` whenever a live safety veto is active (the session-cap veto is a
  safety control and remains live in every mode);
- any event in a non-observe mode;
- `post-tool` carrying a conservative `bro mode …` invocation or a non-empty inbox;
- events whose payload/identity cannot be classified cheaply and safely.

Hard watchdog in `run.sh`: kill and exit 0 after 2 s (5 s for `stop`). bro never reaches the
host's timeout. Indicative budgets:

| event | observe, no live decision | observe, live safety veto | active mode |
| --- | --- | --- | --- |
| post-tool, prompt-submit | ≤ 15 ms | — (never live) | ≤ 30 ms |
| session-start, compaction | ≤ 15 ms | — | ≤ 50 ms snapshot hit; live probes otherwise |
| permission, pre-tool | shell answer only when no live veto applies | ≤ 300 ms | ≤ 300 ms |
| stop | ≤ 15 ms | — | ≤ 50 ms; ≤ 3 s only when armed work requires it |

### Spool wire contract

Spool v2 is the deployed compatibility input. New writers target **v3**, and readers must accept
both. v3 is a strict single-line TSV with no free-text tail:

```text
start: v3 <ts_ms> start <id> <host> <sid> <event> <pid> <ppid> <agent> <adapter> <proot> <launcher> <cwd>
end:   v3 <ts_ms> end   <id> <host> <sid> <event> <pid> <ppid> <agent> <adapter> <proot> <launcher> <rc> <outcome> <elapsed_ms> <cwd>
```

Rules:

- Every variable string field uses the canonical control-byte encoding: `%` is encoded as
  `%25`, tab as `%09`, LF as `%0A`, CR as `%0D`; all other bytes are passed through. The encoding
  is injective, fields never contain raw line delimiters, and `cwd` is not an escaping exception.
  Invalid escape sequences or wrong field counts make the row malformed.
- A malformed row is telemetry garbage: it is counted in the drain warning and never renews a
  claim or mutates a session/mode. A row with a valid but unsupported future version is **held**:
  the drain cursor stops before it, later rows are not consumed past it, and `drainWarning()`/
  read surfaces report that a newer writer is present. This is deliberate back-pressure, not
  silent loss. Rows malformed under a supported version may be skipped after being counted.
- `sid` empty means the payload carried no native session id. Such rows update installs, events
  and stats only; ingest must not upsert `(host, '')` into `sessions`, create mode/inbox files,
  or renew claims. There is no invented fallback identity — an unknown session is honestly
  unknown.
- `elapsed_ms` is the measured end-to-end hook duration in milliseconds. Writers with a
  subsecond clock record the measured value. Writers without one record it empty rather than
  fabricating 0/1000 ms from epoch-second timestamps; rollups with no measured samples report
  null percentiles. Latency stats use measured `elapsed_ms`, never a difference of one-second
  timestamps.
- The spool is telemetry, not a command channel. Tool commands and prompts are not persisted in
  it. Mode binding parses the current hook payload in memory inside the post-tool hook.

### Session file keys

Mode and inbox paths must use an injective session-file key. The canonical layout is:

```text
$XDG_STATE_HOME/bro/sessions/<host>/<percent-encoded-sid>.mode
$XDG_STATE_HOME/bro/inbox/<host>/<percent-encoded-sid>
```

The filename codec percent-encodes every UTF-8 byte outside `[A-Za-z0-9._-]`, including `%` and
`/`, using uppercase hex. It is injective: two distinct session ids never share a mode or inbox
file. The shell fast path may use a zero-fork path for ids already inside the safe alphabet;
ids outside it defer to Node rather than falling back to a lossy folded name. Legacy flat
`<host>-<sid>` files may be read during migration, but new writers use the canonical layout.

### No resident worker is the current lifecycle

There is no required resident `bro fleet worker`. That design was superseded by the landed F1/F2
slices:

- `LedgerFacade` reads opportunistically drain complete spool rows before answering;
- mode binding and `bro msg` inbox writes happen synchronously in the command/hook that causes
  them;
- snapshot rendering is on demand and throttled;
- retention, killed-row synthesis and stats rollups run inside drains.

A future worker may exist as an optimization behind the same contracts, but it is not required
for correctness and no correctness-critical write may wait for it. In particular, when no CLI is
available Tier 0 writes the `no-cli` outcome and fails open; it does not promise an in-session
install hint it cannot render. `no-cli` rows are installation-health evidence for fleet/doctor
surfaces.

## Modes

- **observe** (implicit default): passive. The session is visible in `bro sessions`, receives
  inbox delivery, and can hold claims through explicit CLI calls. It gets no rehydration, no
  declared guards, no arming nudges and no stop gates. Live safety vetoes such as session-cap
  still run; they are resource protection, not session behaviour.
- **plan**: context = ready tasks, specs and the open plan. The stop gate checks that the plan is
  recorded.
- **code**: today's arming behaviour (work, task and drill gates), guard and claim enforcement.
- **review**: the act gate, threads and PR context.
- **orchestrate**: exclusive per project, implemented as an exclusive claim on
  `role:orchestrator@<project>`. Context = the fleet board plus worker mail. Gets the supervisor
  duties (drive, resume, convoy dispatch).

**Orchestrator authority is strict.** A session may rearm or drive supervisors only when both
facts hold: its effective mode is `orchestrate`, and it holds the live exclusive
`role:orchestrator@<project>` claim. An unclaimed role does not authorize anyone. Spawned workers
(`BRO_AGENT_ID`) never take the role. `bro mode orchestrate` acquires the claim or refuses with
the standing holder; leaving orchestrate releases it.

**Activation is synchronous.** `bro mode <name|off>` (also as the skill `/bro mode …`) runs from
the agent's own shell tool. When session env is available the CLI writes the mode file directly.
When it is not, Tier 0 recognizes a conservative single `bro mode` invocation in the post-tool
payload and forces the Node hook path; the post-tool hook parses `tool_input.command`, writes the
mode file atomically, updates `LedgerFacade.setMode`, and finishes before that hook returns. The
next hook therefore reads the new mode. No detached worker acknowledgement is part of the
contract, and the command text is not written to the spool.

`bro mode off` is the explicit spelling of observe and wins over `modes.default`; `bro mode
clear` removes the file and re-enables the default resolution. Effective mode resolution is
**mode file > `modes.default` > `observe`**. Connectors declare `activeIn` per hook kind;
connectors without an observe declaration do not run in observe except for the explicitly passive
channels (notify/inbox, passive learning, host bookkeeping) and live safety vetoes.

## Sessions, lifecycle and resume

- `bro sessions [--project|--all] [--host h] [--live] [--json]` lists rows from the ledger: host,
  id, project/branch, mode, state, last activity, claims and whether the host has a resume
  command.
- `stop` is a **response-complete/idle signal**, not proof that the conversation closed. Claude,
  Cursor, Kilo and OpenCode emit stop/idle events while the session remains open. Implementations
  must not treat `stop` as `ended` or use it to suppress interruption detection.
- The canonical close event is `session-end`; an adapter may emit it only when the host
  guarantees the conversation closed. The audited integrations do not provide a portable close
  event today, so absence of `session-end` is normal and not an error.
- State derivation is honest about uncertainty:
  - `live` — activity observed since this boot and no close event;
  - `idle` — the latest post-boot activity is response completion;
  - `ended` — an explicit `session-end` was observed;
  - `interrupted` — the session's last observed activity predates this boot and no close event
    was observed. This means "not proven live across boot"; it cannot distinguish a crash, a
    power loss, or a normal close the host did not report. Resume is therefore best-effort, not a
    claim that the session crashed.
- `bro sessions resume <id|--last|--pick>` runs `plane.resumeArgv()`: `claude --resume <id>`,
  `codex resume <id>`, `opencode --session <id>`, and others per adapter. A host with no
  resume command reports that instead of guessing.
- `bro fleet resume` lists interrupted sessions together with their resume commands. Launching
  them into tmux or herdr is a later launcher facade and out of scope here.
- `plane.history()` backfills sessions from before bro was installed. This is optional and
  lowest priority, since sesh and saisons already cover it.

## Claims, leases and occupancy

Resource URIs: `worktree:<path>`, `branch:<name>`, `task:<id>`, `pr:<n>`, `path:<glob>`,
`role:<name>@<project>`.

- **Leases and heartbeat.** Any valid hook event from the holder renews its leases. A lease is
  released when the session explicitly ends, when the holder pid is provably dead, or when its
  TTL expires under the lease liveness rule. Malformed/unsupported spool rows never renew leases.
- **`task:*`** delegates to the tasks facade (the bd claim stays the source of truth). Claim
  enumeration does not scan the tasks store.
- **Conflict policy by mode.** In observe, a refused explicit claim is surfaced as an inbox note.
  In active modes, the pre-tool conflict verdict warns by default and blocks only when
  `claims.conflicts: "block"` opts in. Orchestrator-role acquisition is the one strict hard
  conflict because exclusivity is the mode's meaning.
- **Claims are not the occupancy plane.** Arming markers, `agents.json`, backend liveness (tmux,
  docker, native handles), tasks-store assignees, claims, and live session presence each carry
  evidence the others cannot. Occupancy consumers must treat them as a union. A claims listing is
  never sold as a complete replacement for marker or spawned-agent occupancy.
- **Arming writes claims.** Explicit work arms dual-write a `worktree:<cwd>` claim beside the
  marker. Spawned-agent backend occupancy stays in the agent registry; stamping claims for every
  spawned worker is a separate future write-side slice, not assumed here.
- **Presence is soft.** A live session in a worktree is evidence that automation should avoid
  surprise overlap. Batch lanes must read that evidence and prefer other units/worktrees; when
  they proceed despite it they must warn. Presence and soft leases never veto an interactive
  operation.
- **Soft interactive bead leases never block.** The `bro-r8y77` lease plane is separate from
  session claims: `bead/<id>`, `pr/<owner>/<repo>/<n>`, `role/loop`, and `role/drive` leases live
  in the configured `fleet.leases.store` (`local` by default, `git` for cross-host opt-in). The
  interactive `work enter`/`bd claim` path writes a soft `bead/<id>` lease after the bd claim
  lands. A collision is a warning only, never a refusal. Automated lanes use live soft leases as
  negative-capacity evidence (pick other work first); the human checkout is never lease-gated.

## Messages and tasks

- `bro msg <session|role> <text>` addresses fleet recipients. `<host>:<sid>` is the exact
  session-key form. A bare sid is accepted only when it is an exact or unique-prefix ledger match;
  ambiguity is a usage error listing candidates. Mailbox fallback vocabulary (`agentId`, raw sid,
  `orchestrator`) is used only when no inbox-capable session resolution exists. A composite
  host-qualified key must never be reinterpreted as a raw mailbox recipient.
- Delivery uses the per-session inbox for inbox-capable hosts. `bro msg` appends one JSONL entry
  (`{ts, from, kind, text}`) to the recipient inbox. Tier 0 only tests `[ -s ]` and wakes Node;
  it never cats the file into context. The notify connector atomically claims, parses, renders,
  and drains the JSONL entries. The events publish remains the bus/audit record and is addressed
  so the mailbox transport cannot deliver a second copy.
- Ended sessions are skipped and reported; messages to unknown or unsupported hosts use the
  mailbox fallback when one exists, otherwise fail as a resolution error. Messaging must never
  silently report delivery that did not happen.
- `bro task give <session|role> <title…>` creates and assigns through the tasks facade, then
  sends the message. It is idempotent under a stable give key: the default key is the SHA-256 of
  the canonical JSON tuple `[project, target, normalizedTitle]`, and `--key <id>` overrides it
  for callers that need several same-title tasks. The key is stored in task metadata (or the
  backend's external reference when metadata is unavailable). Before creating, the command looks
  for that key; on a retry it resumes assignment and message delivery for the already-created
  task instead of creating a duplicate. Backend lookup failures fail loudly rather than turning a
  possible duplicate into silent success.

## Ledger (default backend)

`$XDG_STATE_HOME/bro/ledger.db` uses the built-in `node:sqlite` module with WAL mode. Verified:
Node 24.22, SQLite 3.53. No dependency is added. Tables:

- `installs(host, adapter_version, plugin_root, first_seen, last_seen)`
- `sessions(host, sid, project, cwd, branch, mode, state, pid, pid_start, started, last_seen, spawned_by)`
- `events(ts, host, sid, project, event, phase, ms, outcome, launcher, adapter_version, detail_json, pair)`,
  with outcome one of `ok | fastpath | timeout | killed | error | no-cli`
- `claims(resource, host, sid, project, exclusive, lease_until, claimed_at, pid, pid_start, ttl_ms, detail)`
- `hook_stats_daily(day, host, event, n, p50, p95, timeouts, errors)`

`events.adapter_version` is event-scoped because one session can span upgrades or multiple plugin
roots. `installs.adapter_version` remains the latest observed install fact, not historical truth.

Retention: 14 days of `events`, 180 days of daily stats. Maintenance runs inside drains.

**Local privacy and permissions.** The machine state tree contains session ids and working
paths. Every created state directory (`bro/`, `sessions/`, `inbox/`, snapshot and lease dirs) is
owner-only (`0700`), and every spool/ledger/WAL/mode/inbox/lease file is owner-read/write only
(`0600`) regardless of umask. Existing private-file helpers are the implementation seam. A
permission failure is a ledger/spool error surfaced by the writer or read surface; it is never
silently treated as "no sessions".

Rejected backends:

- **Dolt/beads**: the cold handshake takes 1.5–2 s (the repo's own figure).
- **DuckDB**: a large native binary built for OLAP.
- **LMDB / better-sqlite3**: native dependencies.

## Visibility

- `bro fleet hosts` / `bro status --fleet` shows hosts × installs: adapter version, last event,
  whether hooks fire, p95, timeouts and the last error. Below that, sessions per project.
  `bro fleet` remains the existing spawned-agents board; `bro fleet board` is not a fleet-ledger
  command spelling.
- `bro doctor` reports:
  - **installed but silent**: an adapter is present but there have been no events for N days;
  - **firing but killed**: there are start lines without end lines;
  - **stale or held spool**: unsupported-version rows are waiting for a compatible drain;
  - **duplicate wiring**: two adapters fire for the same session and event, for example
    `.devin/hooks.v1.json` plus the plugin.

## Non-goals

- Owning terminals. That is herdr's job; at most, a launcher facade later.
- Moving a conversation from one host to another. That is omnisession's or showagent's job.
- Multi-machine fleets. The facade allows a remote ledger or claims backend later, through mesh.
  Cross-host project leases are the `bro-r8y77` git lease store and do not make this ledger
  multi-machine by themselves.
- Prompt capture for titles. Prompts and shell command text are not persisted by default; mode
  binding parses the current payload in memory only. Session titles are privacy-sensitive native
  data and belong to optional host-history backfill, not the fleet spool.

## Phases (each is one shippable PR)

1. **F0, perf fixes (Epic A: bro-36sx7)** (from the hooks-performance review): duplicate hooks,
   npx and the probe, lock waits, `gitCommonDir` memoization, async Kilo, watchdog.
2. **F1, ledger (bro-izpyk.1)**: `LedgerFacade`, the Tier 0 spool writer in `run.sh`, drain-on-
   read with sqlite, `bro sessions`, `bro fleet hosts`, and the doctor checks. Core slices are
   landed; v3 encoding/elapsed-time/unsupported-version holdback, owner-only state permissions,
   missing-sid ingest semantics, and event adapter versions are the hardening follow-ups specified
   here.
3. **F2, modes (bro-izpyk.2)**: `bro mode`, mode files, connector `activeIn`, Tier 1 snapshots,
   and observe as the default. Landed in its synchronous form; the injective session-file layout is
   the migration follow-up specified here.
4. **F3, claims (bro-izpyk.3)**: `ClaimFacade`, explicit arming dual-writes, orchestrate
   exclusivity. Landed; strict orchestrate authority is the follow-up correction, and occupancy-union
   language is the consolidated contract here.
5. **F4, messages, tasks, resume (bro-izpyk.4)**: `bro msg`, `bro task give`,
   `bro sessions resume`, and the interrupted-session list in `fleet resume`. Landed except the
   task-give idempotency hardening specified here.
6. **F5, optional (bro-izpyk.5)**: `history()` backfill, a launcher facade (tmux/herdr), and a
   remote ledger.

## Recorded decisions (formerly open questions)

1. **One mode per session.** Active behaviour composition is expressed through connector
   `activeIn`, not simultaneous modes. `orchestrate` is exclusive per project.
2. **Observe conflict notes.** Observe receives notes for explicit refused claims and inbox
   messages. Passive presence does not add another hot-path file test; batch lanes read presence
   off the hot path.
3. **No prompt capture.** The spool and ledger do not store prompt text by default.
4. **Machine-wide ledger.** Project filters are read-time views over one machine ledger.
5. **Resume commands are adapter-owned.** Unsupported hosts report unsupported; no guessing.
