---
template: brotocol/spec@2
id: BRO-15
title: Sessions and orchestration
status: active
area: sessions
owns: []
beads: []
aliases:
  - bro-1rir
  - bro-6zgq
  - bro-acpx
  - bro-b3om
  - bro-c3no8
  - bro-chc5
  - bro-d8s
  - bro-dgp
  - bro-f6zp
  - bro-huy5o.9
  - bro-izpyk
  - bro-n54z
  - bro-nkn6
  - bro-tui8
  - bro-vf1j
---

## Problem

## Design

## Verify
<!-- markdownlint-disable -->



<!-- bro:migrated-content -->

<!-- Migrated source: specs/sessions/bro-6zgq.md; preserved verbatim. -->

# bro-6zgq — drill up --report: durable md report artifact

## Problem

Drill frames return their RESULT + PREVENTION memo into beads — right
for ephemeral coordination, wrong for "I drilled this ON PURPOSE and
want the report visible in the project". Postmortems, investigations,
audits deserve a committed, readable artifact reviewed with the code.

## Design

Beads stay the coordination substrate (claims, frames, deps) — files
are the *output*, not the store. On `bro drill up`:

```text
bro drill up --result "…" --prevent "…" --report
→ drills/<frame-id>.md   (written into the worktree; it rides the
                                  branch like any file — drill up never commits)
```

Report shape — md with frontmatter, template-driven:

```markdown
---
drill: <frame-id>
scope: <what was drilled>
parent-chain: [root, …, frame]
date: <iso>
result: "<one line — quoted scalars: result/prevention text may
          carry colons, newlines, YAML markers>"
prevention: ["<one line>", …]   # list — --prevent is repeatable
---
# drill report — <title>

## Result

<result text>

## Prevention

- <item> (<bead-id>)   # or `(none)`

## Trail

- children:
  - `<id>` — <title>
- evidence:
  - <link>
```

- `drill.report` config section (loaded like other sections via
  loadConfig in the drill command): `dir` (default `drills/`), `mode`
  (`off` default | `prompt` | `always`). `prompt` degrades to `off`
  non-interactively (no TTY → no question, no file). `always` covers
  persistent frames only — ephemeral coordination frames need an
  explicit `--report`, matching the "durable output is intentional"
  rule.
- Fit the existing doctypes store if it absorbs it cheaply; else a
  plain `drills/` dir + `bro drill report` to list them.

## Plan

- [ ] `--report` flag + `drill.report` config on `drill up`
- [ ] report template + frontmatter writer
- [ ] `bro drill report` listing
- [ ] tests + drill SKILL.md row


<!-- Migrated source: specs/sessions/bro-acpx.md; preserved verbatim. -->

---
parent: sessions
scope:
  - packages/acpx/
  - packages/cli/src/commands/archive.ts
  - packages/cli/src/guard-probes.ts
  - packages/providers/src/acp-proxy.ts
  - packages/acp/session/src/archive/
  - bro.config.json
---

# bro-acpx — session archival: acpx facade + git-linked retention verdict

## Problem

Agent session history grows without bound and nothing owns its
retention. Measured on this host: Devin's `sessions.db` is 7.8 GB,
`opencode.db` 604 MB, `kilo.db` 464 MB, acpx records + event files
accumulate under `~/.acpx/sessions/` — and the obvious prune
(`--older-than N days`) is wrong: a two-month-old session on a dirty
worktree with unpushed commits is *unfinished work*, while
yesterday's session on a merged branch is dead weight. Age is not
the axis; **git state is**.

What decides "may this history leave the store" is the worktree the
session was bound to: dirty files, commits not on the upstream, an
open PR — any of them means the conversation still has a job. bro
already owns that state (`bro work` worktree lifecycle,
`bro cleanup`'s merged-PR intersection over local branches, the
closed guard-probe registry, the archive LED verdict in
`packages/acp/session/src/archive`) and the hook plane to speak up
at the right moment. Missing pieces:

1. a **facade over acpx** — session state is read by shelling the
   acpx CLI and parsing text; nothing can answer a thin client's
   "what's archivable?" without spawning a subprocess;
2. a **retention verdict** fusing git state with session liveness —
   nothing computes it, so nothing can gate export or prune on it;
3. an **ACP surface** for the verdict — the session pane and
   `bro serve` clients can neither see nor trigger archival.

## Design

### 1. bro is a facade over acpx — as a TypeScript dependency

acpx@0.21 publishes `acpx/runtime` (`createSharedAcpRuntime`,
`findSession`, `watchSession`, `close`, …) — the same session store
and queue owners the CLI uses. bro takes it as a real npm dependency
in a new `packages/acpx`, so `zod`/`commander`/`tsx` land only where
the facade is used; the root already dedupes
`@agentclientprotocol/sdk` to a single ^1.9 copy, satisfying both
bro's ^1.7 range and acpx's ^1.9.

- **reads + lifecycle** → the runtime API in-process: `findSession`
  (no agent launch), status, watch, soft-close;
- **export / import / prune** → the acpx CLI with `--format json`
  (documented JSON shapes; the runtime exposes no archive surface
  yet). The CLI wraps behind one module so the seam moves if acpx
  grows runtime equivalents.

No text parsing anywhere: every CLI leg is `--format json`.

### 2. The retention verdict — git state ∧ session liveness

```ts
archivable(s) = gitClean(s.worktree)
             ∧ ¬unpushed(s.worktree)
             ∧ ¬prOpen(s.worktree)
             ∧ ¬sessionActive(s)
```

- `gitClean` — `git status --porcelain`, the memoized read the
  guard probes already share (one porcelain per sweep);
- `unpushed` — `git log @{u}..HEAD` empty; **no upstream counts as
  unpushed** (never delete what has no remote copy);
- `prOpen` — review-host open PR for the worktree's branch, the
  same facade `bro cleanup` queries for merged state;
- `sessionActive` — acpx-native sessions fuse the local record,
  owner status, and turn-lock evidence: a closed record is inactive;
  an open record is inactive only when acpx reports an idle owner AND
  no live turn lock exists. An alive owner or live turn lock is active;
  dead/unreachable/mismatched status is unverifiable and therefore
  active. Bro-managed sessions use the archive LED
  (`rowVerdict`/`eventsVerdict`) — `working`/`blocked` are active,
  `idle` is not. When both acpx and bro journal evidence exist, the
  newer timestamped evidence wins; a newer non-verdict journal row is
  activity, never neutrality evidence.

The hook ledger's `sid` is host-native; it has no separate ACP column.
For bro-spawned sessions, `spawnedBy` joins the repo agent registry,
whose acp driver records `acpSessionId` after `session/new`. Positive
provenance becomes the acpx lookup identity while `<host>:<sid>` remains
the archive/sidecar identity. Without that provenance, resolution still
uses only exact acpSessionId/record-id/name matches; ambiguity refuses.

Fail-closed, like every guard probe: a leg that can't verify (no
upstream, review host unreachable, status error) yields **not
archivable** — a predicate that can't verify doesn't assert, and
here the assertion is a deletion.

### 3. Commands — `bro archive`

```text
bro archive status [session]   # session × verdict table; blocked rows
                               # name their reason (dirty/unpushed/pr/
                               # active); exit 1 if anything blocked —
                               # CI-able, `bro spec check` shape
bro archive run [--dry-run]    # export every archivable session via
                               # acpx export + write the git sidecar
bro archive prune [--dry-run]  # delete ONLY sessions with a completed
                               # export + sidecar — no archive, no prune
```

Sidecar `sidecars/<session>.git.json` inside the archive root, with the
export document itself at that root: worktree, branch, base/head SHAs,
PR, verdict legs, archived-at, and the verified acpx record id when the
export is acpx-owned — so a restored import can be re-dated and
re-audited later, and prune can rebind to the exact record.

### 4. Hooks — one probe, one guard, no new hot-path cost

The mega-hook stays untouched: this spec adds ONE named probe to the
closed `GUARD_PROBES` registry — `archive-eligible` — reading the
verdict legs (plus an optional `minIdle` age floor; age alone never
qualifies, it only holds a finished session back). Declared in
`bro.config.json` like the existing defs:

```json
{ "name": "archive-eligible",
  "when": { "on": ["stop"], "state": { "probes": [
    { "name": "archive-eligible", "args": { "minIdle": "7d" } } ] } },
  "say": "idle ≥7d, worktree clean, nothing unpushed, no open PR — `bro archive run` exports it; `bro archive prune` reclaims it" }
```

Zero cost where the repo doesn't declare it. No stop-gate:
archival is a suggestion, never a blocker (gates, not loops — and
this one has no business gating Stop).

### 5. ACP facade extension — `_bro/archive*`

The proxy pump forwards `_`-methods verbatim (spec bro-rs8sp; the
`_acpx/echo` test pins it), so extension methods already cross both
legs untouched. This spec adds the one deliberate interception: the
pump answers a `_bro/` **prefix locally** instead of forwarding —

- `_bro/archiveStatus` → `{ archivable, blockedBy: [...], led }`
  for the session pane / `bro serve` thin clients;
- `_bro/archive` → runs `bro archive run` for this session and
  returns the export path.

Everything else keeps crossing verbatim — the intercept is a closed
prefix set (`_bro/`), not a handler list that can rot.

## Plan

- [x] verdict module (pure; git/review/acpx edges injected) + tests
      per blocked leg and the fail-closed paths
- [x] `packages/acpx` facade: runtime reads, CLI export/import/prune
      wrappers (all `--format json`), sidecar writer
- [x] `bro archive status|run|prune` + `--dry-run` + exit codes
- [x] `archive-eligible` probe in `GUARD_PROBES` + config example +
      `bro guard test` coverage
- [x] `_bro/*` prefix interception in acp-proxy + tests beside the
      `_acpx/echo` ones
- [x] CHANGELOG + site docs (`bro archive` reference)


<!-- Migrated source: specs/sessions/bro-b3om.md; preserved verbatim. -->

# bro-b3om — loop worktrees: pin agent bd at the shared store; honor a close verdict

## Problem

A loop worktree is a full checkout, and an agent's `bd` inside it is not
guaranteed to resolve the main store — a tracked `.beads` copy can shadow
git-common-dir discovery, and older bd versions lack that discovery
entirely. Every `bd close`/`bd update` then lands in a database that dies
with the worktree. Worse, even when writes do reach main, the loop counts
"agent exited, no PR" as failure: `failNoPr` reopens the bead,
resurrecting a deliberate close as phantom-open in `bd ready`. Seen in
docker-x/devenv (9 beads) and cdk8s-charts (2) — all verified-done by
agents, all still open in main.

## Design

Two coupled changes in `bro loop`:

- **Pin the store.** At run start, resolve the beads dir the loop's own
  `taskStore` calls use (`bd where --json` → `.path`) and inject it as
  `BEADS_DIR` into the spawned agent's env (and bootstrap's). An explicit
  env pin beats discovery on every bd version — the worktree cannot fork
  bead state, whatever it contains.
- **Honor the verdict.** The work prompt gains a rule: when the task
  needs no code, `bd close "$BRO_BEAD_ID" --reason '<why>'` IS the
  verdict. `runItem` checks bead status when the agent leaves no PR:
  `closed` → a new `closed` tally bucket, not a reopen. A bd outage on
  the check falls through to the existing failure path.

Non-goal: `bro work enter` — it spawns no process, so env cannot be
pinned; its sessions are human-driven and current bd already resolves
the common-dir store.

## Plan

- [ ] `resolveBeadsDir` + `BEADS_DIR` in agent/bootstrap spawn env
      (`packages/cli/src/commands/loop.ts`)
- [ ] `agentVerdict` — agent-closed bead without a PR tallies `closed`,
      not `failed`
- [ ] work-prompt verdict rule (`packages/loop/src/prompt.ts`) + skill doc
- [ ] tests + `npm test`


<!-- Migrated source: specs/sessions/bro-c3no8.md; preserved verbatim. -->

# bro-c3no8 — loop spawns through the provider registry, not a raw sh template

## Problem

`bro loop --agent` accepts only a raw shell template. The provider
machinery (`providers.<name>` `type: acp`/`cli`, `fleet.profiles`,
`--provider`/`--profile`/`--model`/`--auto-approve` on `bro agents up`)
already exists and spawns `devin acp` as a headless stdio ACP server —
but loop bypasses it entirely. Consequence seen live: an unquoted
`--agent devin -p …` degraded into a bare interactive `devin` and opened
Devin IDE windows on the Windows side through WSL interop. ACP spawn is
headless by construction; the shell template is not.

`specs/sessions/bro-5hx1.1.md` shipped the spawn facade and explicitly
deferred this: "`bro loop` keeps its own spawnAgent path over
`loop.agent` — provider consumption does not reach it in v1." This bead
lands that consumption.

## Design

`bro loop` resolves an **agent lane** once at startup, before claiming
anything — a bad provider name is a config error that must not claim
and park beads. Two lanes:

- **Provider lane** — resolved through the same `resolveSpawnProvider`
  facade `bro agents up` and `bro drive` use (`agent-connectors.ts`).
  The resolved `SpawnWorker` replaces the template:
  - `acp` providers → an `argv` worker (`bro acp-worker --command …
    <promptFile>`). The loop runs the argv through the same
    `sh -c 'exec "$@"'` positional wrapper the native backend builds —
    `sh` resolves `argv[0]` on PATH — and awaits the exit code itself;
    the `.exit`-file wrapper exists only for detached registry spawns.
  - `cli` providers → a `template` worker — the provider's `command`
    substitutes for `loop.agent` and expands `{promptFile}` exactly as
    the legacy template does.
  - `api` providers have no spawn surface — `requireProviderSurface`'s
    `ProviderSurfaceError`, re-thrown by the facade as `SpawnError`.
    Loud, before claims.
- **Template lane** — `loop.agent` / a non-provider `--agent` value —
  unchanged: `sh -c` + `expandAgentCmd`.

### Naming a provider

The total order mirrors the facade's explicit → preset → backend ladder:

```
--provider <name>                    explicit flag
--agent <name>                     explicit flag — iff the value is a
                                   literal key of providers.<name>
loop.profile / --profile <name>    fleet.profiles preset (fills
                                   provider/model/autoApprove piecewise)
loop.provider                      config default
agents.native.provider             backend default (inside the facade)
loop.agent / --agent '<template>'  legacy escape hatch
```

A `--agent` value that exactly matches a configured `providers` key is a
provider name, not a template. A typo'd name still parses as a template
(today's behavior — the escape hatch cannot distinguish), so `--provider`
is the strict spelling: an unknown name fails `providers.<name> is not
configured`, exit 2.

`--model` and `--auto-approve` ride the provider lane only (model has no
wire in a raw template; auto-approve is an acp permission policy). A
`--model`/`--auto-approve`/`--provider`/`--profile` flag beside a
template `--agent` is contradictory input → exit 2. The same picks —
flags or `loop.model`/profile config — with no provider resolvable at
all → exit 2 (`--model/--auto-approve need a provider`).

A template `--agent` flag is the escape hatch: it replaces the whole
provider lane for that run, including a configured `loop.provider` —
one stderr line notes the bypass.

### Spawn shape

`spawnAgent` keeps its contract — synchronous, detached process group,
exit code to the caller. The `agentTimeoutMin` group-kill was removed
in bro-9lpn3 — a worker's lifetime is the orchestrator's call, made at
check-in, never a wall clock inside the spawn. The lane picks the
child:

- argv worker → `spawn('sh', ['-c', 'exec "$@"', 'loop-agent', …argv,
  promptFile])` — the same `"$@"` positional exec the native backend
  builds; the acp driver is headless by construction (spec
  bro-5hx1.1 §7).
- template worker / legacy → `spawn('sh', ['-c', expandAgentCmd(cmd,
  promptFile)])` where `cmd` is `worker.command` or the configured
  template.

Env pins stay identical (`BRO_BEAD_ID`, `BRO_BEAD_TITLE`,
`BRO_PROMPT_FILE`, `BEADS_DIR`) plus provenance: `BRO_AGENT` is the
worker's `cliName` (argv) or `commandCliName` of the effective command;
`BRO_AGENT_PROVIDER`/`BRO_AGENT_MODEL` pin the resolved provider lane,
matching `agentEnvPins` in the registry path.

The `{promptFile}` warning applies to the *effective* command — a cli
provider's `command` — and is skipped for argv workers (the prompt file
is a positional argv slot by contract, never a TUI trigger).

## Explicit non-goals (v1)

- **The agent registry / detached supervision** — the loop's spawn stays
  synchronous: the gate driver needs the agent *done* before polling the
  PR, and claim ownership already lives on the bead itself. No
  `agents.json` row, no fleet cap, no `.exit` record.
- **`fleet.routing` per-bead classes** — a bead's `class:` label picking
  a routed provider chain is bro-zmned's bead.
- **Session-plane quotas** — `agents.<cli>.maxSessions` admission
  (`sessionQuotaOf`) is not wired into the loop lane in v1.
- **Claim semantics** — `bro next`'s claim rules are untouched; the
  loop still claims the bead, so acp-worker provenance patches
  (`patchAgentRegistry` on `BRO_BEAD_ID`) stay advisory no-ops without
  a registry row.


<!-- Migrated source: specs/sessions/bro-chc5.md; preserved verbatim. -->

# bro-chc5 — bro stack: stacked bead → worktree → PR chains

## Problem

Beads already chain by `blocks` deps, but the execution plane doesn't:
every `bro work enter` branches off main, every PR targets main. Work
that genuinely builds on an unmerged sibling either waits for the merge
(serial, slow) or hand-manages rebases (drift, conflict storms). Users
of gh-stack/graphite know the shape: a stack of branches where each PR
targets its predecessor.

## Design

`bro stack` — a stack is an ordered chain of beads; each member gets a
worktree based on the previous member's branch and a PR targeting it.

```text
bro stack push <bead>     → branch stack/<name>/<n>-<slug> (work enter
                            --base <tip> --branch <name>); worktree keeps
                            the sibling <repo>--<slug> path
bro stack list [<name>]   → the chain: bead, branch, PR, state
bro stack sync [<name>]   → retarget/rebase after a member merges
```

- First member bases on `main`; member N bases on member N-1's branch.
- `gh pr create --base <prev-branch>`; merge order bottom-up — on a
  member's squash-merge, `stack sync` retargets open child PRs and
  rebases child branches. A dirty or locked child worktree is never
  touched: sync skips it and reports; the owner rebases by hand
  before continuing (`work enter` never rebases).
- Stacks reuse `bro work enter --base <ref>` (the existing arbitrary-
  base primitive — no new flag) and the existing `.git/bro/stack/`
  edge registry; a named stack is a view over edges + bead deps, not a
  parallel registry.
- `stack push` is ordered failure-safe: worktree+branch atomically
  (`git worktree add <path> -b <branch> <base>` inside `enter`), then
  the registry edge last. The edge write is advisory — a failed write
  leaves worktree and branch standing without stack metadata, a
  partial state `stack list`/`sync` reconciles against live
  worktrees/branches.
- `bro loop --stack <name>` drives the chain.

## Plan

- [ ] reuse `bro work enter --base <ref>` — `stack push` passes the stack tip
- [ ] `bro stack push/list` — stack registry + members
- [ ] PR base targeting on `gh pr create`
- [ ] `bro stack sync` — post-merge rebase + retarget cascade
- [ ] loop integration + SKILL.md


<!-- Migrated source: specs/sessions/bro-d8s.md; preserved verbatim. -->

# bro-d8s — hook/policy: mutations through bro subcommands cite their governing skill

## Problem

Skills activate on user-facing triggers (`/act`, `bro:` pings) — a shell
call like `bro act resolve` mid-flow loads nothing, so policy enforcement
falls back to agent memory, which fails under context pressure (retro
bro-cj0: silent-resolve violated twice despite the rule living in both
SKILL.md and AGENTS.md). bro-1kk added a point-of-use stderr note inside
`act resolve`; the general mechanism — naming the governing skill at the
mutation boundary — does not exist, and the same gap covers debt, drill,
wtf/retrospect, work, convoy, next, loop, sync.

## Design

The post-tool hook already watches every exec command, classifies bro
invocations, and arms per-session aspects. Extend it:

- `classifySkillMutation(cmd)` maps a mutating `bro <cmd> <verb>` (and
  `npx @broject/bro …`) to its governing skill name. Reads never cite —
  the hint exists because prose doesn't reach the point of use, so it
  fires only on calls that change state:
  - verb tables: `act` resolve|reply|merge (`wait` only with
    `--merge`/`--cleanup`), `drill` down|up|distill, `retrospect`
    capture|record, `debt` collect|mark|set|sync, `work` enter|leave|prune,
    `convoy` pour|claim|done, `spec` new
  - bare mutations: `next` (claims; `--list` is a read), `loop`
    (`--dry-run` is a read), `sync`, `unwind` (alias for `drill up`)
  - `wtf` mutates when it carries any argument (bare `bro wtf` is status)
- Once per session per skill: a dedup marker under
  `<git-common-dir>/bro/hooks/hinted/<session>.<skill>` — a subdir keeps
  arming markers pure (`readArmed` scans `<session>.*` suffixes as gate
  aspects). Marker TTL matches the arming TTL; stale markers re-hint.
- The hint is a PostToolUse `additionalContext` line naming the skill and
  its SKILL.md — emitted alongside (not instead of) the existing
  pr-merge/pr-create lines.

No CLI-side stderr change in this bead — the hook covers plugin-installed
sessions, which is where skills exist to be cited. Non-hook environments
(humans, bare scripts) get nothing.

## Plan

- [ ] `classifySkillMutation` + hint markers + `emitPostTool` wiring in
      `packages/cli/src/commands/hooks.ts`
- [ ] classifier tests in `hooks.test.ts` (verbs, bare mutations, quoted
      args, reads produce no hint)
- [ ] `npm test`


<!-- Migrated source: specs/sessions/bro-dgp.md; preserved verbatim. -->

# bro-dgp — E2E matrix for dangerous paths: loop auto-merge, hook gates, worktree lifecycle

## Problem

bro's riskiest mechanics are its least tested:

- `bro loop` claims beads, spawns an agent in a worktree, and **merges PRs
  autonomously** — yet the whole drive-gate/finalize path (claim → spawn →
  gate → merge → close → cleanup) has zero end-to-end coverage. A
  regression lands code nobody reviewed or strands claimed beads and
  worktrees silently.
- `bro hooks` carries the **fail-open contract** — a wedged hook must
  never stall an agent session, and the stop gate must only block
  sessions that armed the aspect. Both invariants are pure policy with
  no process-level test; a broken `hooks/run.sh` or a swallowed
  `decision: block` ships unnoticed.
- `bro work` owns the **worktree lifecycle** — spawn/leave/prune. Refusal
  paths (dirty tree, locked, main worktree, stale admin entries) are the
  data-loss guardrails; they are only unit-tested at the parser level.

## Design

Tests run the **built CLI** (`packages/cli/dist/index.js` — CI builds
before `npm test`) against real-git fixture repos (`initRepo` in
`testrepo.ts`). No `bd`, no `gh`, no network:

- **Fake `bd`** — a node shim earlier on `PATH`, backed by a JSON file
  (`FAKE_BD_DB`). Implements the loop surface: `ready`, `show`,
  `update --claim/--status/--notes`, `close`, `list`, `where`,
  `config get issue_prefix`, `merge-slot create|acquire|release`,
  `--version`. Real claim semantics: claiming a non-open bead fails.
- **Fake review host** — an external connector plugin (`fakehost.ts`
  written into the fixture, loaded via bro.config.json `plugins` +
  `connectors.reviews`), driven by a `host.json` state file the test and
  the fake agent mutate. `mergePr` persists state so the post-merge
  `prMeta` probe sees `MERGED`. Also exercises the external-plugin seam.
- **Fake agent** — `node fake-agent.js` as `loop.agent`; keys off the
  scenario env var and the prompt file (`<review-threads>` marks a fix
  round), commits in the worktree, opens the "PR" by writing `host.json`,
  or closes the bead via the fake `bd`.
- **Hook gates** — spawn `bro hooks <event>` with a JSON stdin payload in
  fixture repos: armed markers are real files under
  `<git-common>/bro/hooks/`, the `work` stop-gate contribution is real
  (dirty linked worktree), so `decision: block` and the arming scoping
  are verified through the actual dispatch, plus `hooks/run.sh` itself.
- **Work lifecycle** — spawn `bro work enter|leave|list|prune`: exit
  codes and fs state are the assertions (exit paths can't run
  in-process — `process.exit` would kill the test runner).

## Matrix

### loop (`loop.e2e.test.ts`)

- `--dry-run` prints the plan and claims nothing
- land: claim → agent → green gate → merge → `bd close` → worktree +
  branch removed → clean audit
- fail: agent exits non-zero, no PR → bead reopened + noted, worktree
  kept
- verdict: agent `bd close`s the bead → result `closed`, never reopened
- park: open threads with `fixRounds: 0` → parked, worktree kept, claim
  released into a deferred snooze (`loop.parkedWakeMin`; bro-hl22w)
- fix round: open threads → agent respawned on fix prompt → threads
  resolved → landed
- park: `mergePr` reports a non-MERGED post state (merge queue) → parked
- park: PR closed externally while the gate polls → parked
- park: PR lookup failure → parked — the claim snoozes rather than
  reopens on a bead whose PR may still exist

### hooks (`hooks.e2e.test.ts`)

- stop: unarmed session in dirty linked worktree → no block (ambient
  state is passive, not an obligation)
- stop: armed `work` + dirty linked worktree → `decision: block`
- stop: `stop_hook_active` → silent (no re-block loop)
- stop: armed `work` + clean worktree → armedHint, not a block
- post-tool: successful `git push` arms `act`; `bro work enter` arms
  `work` + `task`; failed tool_response arms nothing
- permission: `bd`/`bro` auto-approve; other commands don't
- fail-open: garbage stdin, unknown event, non-bro dir → exit 0, silent
- session-start: main checkout gets the parallel-friendly nudge
- `hooks/run.sh`: exits 0 on unknown events; emits the stop block when
  armed + dirty (the real launch path)

### work (`work.e2e.test.ts`)

- enter → sibling worktree on `work/<slug>`; second enter fails
- enter a bead slug → claim surfaces in output (fake `bd`)
- leave → clean linked tree removed, branch kept; `--delete-branch`
  deletes it
- leave refuses a dirty tree; `--force` removes it
- leave refuses the main worktree and a locked tree
- prune drops an admin entry whose directory was deleted by hand
- list reports linked/main with state labels

## Plan

- [ ] spec (this file)
- [ ] `testrepo.ts`: `runCli` (dist spawn, sanitized env), fake `bd`
      installer, fake host plugin + fake agent writers
- [ ] `loop.e2e.test.ts` — the auto-merge matrix
- [ ] `hooks.e2e.test.ts` — gate arming + fail-open + `run.sh`
- [ ] `work.e2e.test.ts` — lifecycle + refusal paths
- [ ] `npm test` (tsx --test, the CI command) green; lint/typecheck


<!-- Migrated source: specs/sessions/bro-f4ot/bro-1rir.md; preserved verbatim. -->

# bro-1rir — fleet webui: site route consuming bro serve

Parent: `bro-f4ot` (agents facade + bro fleet). `bro fleet --live`
(bro-n54z) is the human at the terminal; `bro watch` (bro-vf1j) is the
machine heartbeat; `bro serve` (bro-dr1s) already hosts every read plane
those views are built from. The webui is the same fleet view in a
browser — a site route on the serve host, no new data plane.

## Problem

A supervisor away from the terminal has no fleet view: `--live` needs a
TTY, `bro watch --json` needs a reader. The serve host already answers
`/api/v1/snapshot` with mols × gates × fleet — what's missing is a page
that renders it.

## Design

`bro serve` gains one site route:

```text
GET /fleet    text/html — the fleet dashboard
```

A single self-contained page (inline CSS + JS, no build step, no deps —
the CLI ships bundled `dist/` only, so the document is a TS module
string, not a static asset). The page polls `GET /api/v1/snapshot` and
renders the same planes `bro watch` prints:

- **attention** — the heartbeat's answer first; empty renders `quiet`.
- **fleet** — the `bro fleet` columns (mol, step, state, agent,
  worktree, pr). PR links are real `<a>` — the webui's one upgrade over
  the TTY.
- **gates** — per-PR act exit-gate state; `unavailable` when the review
  host can't resolve, never a phantom "no PRs".
- **mols** — every open molecule's `nextStep` state.

Same honesty rules as `--live` and `watch`: a degraded backend renders
`unknown`, never `lost`; a throwing plane renders `unavailable`, never a
false empty fleet. Fleet `degraded`/`conflicts`/`prErrors` notes render
as a warnings block.

- **Poll discipline** — chained `setTimeout` at 2s (a slow collect
  stretches the cadence, never stacks), `tick()` returns early while
  `document.hidden` or a fetch is in flight, `visibilitychange` re-arms
  and polls immediately on return when idle; an active fetch renders on
  completion. A failed fetch dims the frame and reports the error — it
  never blanks the last good snapshot.
- **Read-only** — the page issues GETs only. The respawn decision stays
  a surface, not a button; spawn/stop stay API ops for real clients.
- **Injection-safe** — bead titles are user input: every value lands via
  `textContent`, never `innerHTML`. The response carries a CSP —
  `default-src 'none'; script-src 'sha256-…'; style-src 'sha256-…';
  connect-src 'self'` — hashes computed at module load from the exact
  `<script>`/`<style>` bytes served, so a smuggled title can't execute
  or load anything even if markup injection ever slips through.
- **Trust boundary unchanged** — the page rides the same loopback Host
  check as every route; DNS rebinding is refused before routing.

`ServeResponse` gains `contentType` (+ `headers`) so a non-JSON route
sends its body verbatim — the JSON envelope stays the default.

## Plan

- [x] `packages/cli/src/commands/webui.ts` — `FLEET_PAGE` document;
      client JS polls `/api/v1/snapshot`, renders the four sections via
      DOM `textContent`
- [x] `serve.ts` — `GET /fleet` in ROUTES + router; `ServeResponse`
      `contentType`/`headers`; `send` honors them; module doc route list
- [x] `serve.test.ts` — `/fleet` status+content-type+CSP on the wire,
      405 on non-GET, JSON routes unaffected
- [x] `skills/serve/SKILL.md` route table row; regen `skills-data.ts`
- [x] `npm test` (exact CI command)


<!-- Migrated source: specs/sessions/bro-f4ot/bro-n54z.md; preserved verbatim. -->

# bro-n54z — bro fleet --live: TUI refresh dashboard over agents facade

Parent: `bro-f4ot` (agents facade + bro fleet). `bro fleet` (bro-g4vn)
renders one table and exits; `bro watch` (bro-vf1j) is the machine
heartbeat. `--live` is the human at the terminal: the same fleet view,
refreshed in place until quit.

## Problem

Watching a fleet today means re-running `bro fleet` in a loop —
`watch -n2 bro fleet` repaints in place, but its keys aren't ours to
bind, stderr warnings land outside the frame, and a collect slower
than the interval can't stretch the cadence. A supervisor human wants
a stable dashboard: table redraws
in place, `lost — respawn?` rows stay visible, one key quits. The data
plane already exists (`collectAgents` + `fleetRows`); only the render
loop is missing.

## Design

`bro fleet --live` runs the one-shot collection on a cadence and
repaints a full-screen frame:

```text
bro fleet --live            full-screen table, refresh every 2s
bro fleet --live --every N  refresh every N seconds
```

`--every` implies `--live` — both forms are the TTY dashboard and
exit 2 without a TTY.

- **Same rows, same honesty rules** — the frame is `fleetTableLines`
  over `collectAgents`/`fleetRows`; a degraded backend still renders
  `unknown`, never `lost`. Warnings (degraded/conflict/PR errors)
  render as a footer block, not stderr — stderr would scroll under
  the frame.
- **Screen discipline** — alternate screen + hidden cursor on entry,
  restored on every exit path (q, Esc, Ctrl-C, SIGINT/SIGTERM,
  error). No scrollback pollution, no stranded raw mode.
- **Tick discipline** — `setTimeout` chained after each collection
  completes, never `setInterval`: a slow backend stretches the
  interval instead of stacking overlapping collects. A `resize` event
  repaints immediately.
- **Keys** — `q`, Esc, Ctrl-C quit. Raw mode on stdin; everything else
  is ignored.
- **Not a TTY → not live.** `--live` without a TTY exits 2 pointing at
  `bro watch --every N` (the non-interactive heartbeat) — a repaint
  loop into a pipe is noise. `--live` + `--json` is a usage error for
  the same reason.
- **Still read-only** — `--live` collects and renders; it never
  claims, mutates, or respawns. The respawn decision stays a surface,
  not a button.

No deps: ANSI escapes + `stdin` raw mode, same as the rest of the CLI.

## Plan

- [ ] `fleet.ts`: `fleetArgs` (`--json|--live|--every N`), the live
      loop (alt-screen enter/restore, chained setTimeout tick, key +
      resize handlers), frame render = header + table + warnings +
      footer
- [ ] `fleet.test.ts`: arg parsing (live/every/json conflicts, --every
      bounds), frame composition
- [ ] plugin summary for `fleet` mentions `--live`
- [ ] `npm test` (exact CI command)


<!-- Migrated source: specs/sessions/bro-f4ot/bro-tui8.md; preserved verbatim. -->

# bro-tui8 — bro drive — the post-PR review driver

Parent: `bro-f4ot` (agents facade + bro fleet). `bro watch` is the
read-only heartbeat: it reports `PR #N blocked — open_threads`. `bro
drive` is the write-side counterpart for that one attention class — it
acts on orphaned PRs, nothing else.

## Problem

A convoy/loop session's job ends at PR-open; the review loop does not.
Threads that arrive after the owner session exits have no owner — the
`bro-mol-3n2`/656-min stall proved it: review rounds kept landing on
open PRs while nothing resolved them. The interim fix was a hand-rolled
`/tmp/review-driver.sh` (poll `bro act status`, spawn `devin -p` fixers,
pgrep guards) — real enough to keep shipping, wrong enough to race a
live owner (bro-pywx) and invisible to `bro fleet`.

The gap is not "watch harder" — it is a supervisor that *owns* the loop:
poll the exit gate → spawn a fixer agent through the facade (not an
anonymous nohup) → merge on green.

## Design

```text
bro drive [--once]        one supervision pass over open PRs (default)
bro drive --every N       a pass every N seconds — cadence owned by
                          the deployment, same contract as bro watch
bro drive --no-merge      supervise only — never merge (drive.merge too)
bro drive --json          one JSON line per PR verdict
```

`drive` config section: `{intervalSec: 300, merge: 'auto'|'never'}`.

### Candidate set

Open PRs on fleet branches — every worktree's branch plus local
`work/*`, `loop/*`, `stack/*` branches (a `bro work leave` orphans the
PR, not the branch). Branch → open PRs via `prsForBranch`; per-PR
lookup failures are reported, never read as "no PRs".

### Per-PR verdict each pass

1. `fetchPrActState` + `evaluateExitGate` (the repo's
   `act.ignoreChecks`/`maxRounds` — the same gate `bro act status`
   shows).
2. `state ≠ OPEN` — close the PR's fixer bead if one is still open.
3. `gate.ok` — green. **Occupied?** report `green — owner live` and
   leave the merge to the owner session. Orphaned → `bro act merge`
   (the gate re-evaluates inside; merge slot + expectedHeadSha pin
   apply), then retire the worktree when clean and close the fixer
   bead. `drive.merge: 'never'`/`--no-merge` reports `green` and
   stops there.
4. `open_threads > 0` — **occupied?** skip (`occupied — <why>`); a live
   session owns the worktree and its own review loop. Orphaned →
   spawn/respawn the fixer agent for the PR's fixer bead.
5. Otherwise (CI/reviewers pending, hard blockers) — report, no action.

### Occupancy — the guard bro-pywx hardens

A PR is *occupied* when any plane reports a live worker on its
worktree — spawning then would race the owner (the incident this bead
exists because of). Layers, cheap to strong:

- **agent plane** — a facade agent (any backend) live against the
  fixer bead, or recorded with this worktree.
- **supervision plane** (bro-0aa87) — a live *foreign* watch marker on
  the PR: a `bro loop` heartbeat (`<pr>-loop-<pid>.json`, written from
  PR discovery until the item settles), an `act wait` marker, a convoy
  heartbeat. Drive exists for *unsupervised* PRs — a live supervisor
  is an occupant. Drive-kind markers self-exclude so two `bro drive`
  processes stay dedup'd by the fixer bead + merge slot rather than
  starving each other.
- **`.work` markers** — a fresh `<common>/bro/hooks/*.work` marker
  whose detail names the branch/slug/worktree (the same signal
  session-start parallel detection reads).
- **`/proc` cwd scan** — a live process whose cwd sits inside the
  worktree AND whose cmdline matches a known agent CLI
  (`devin|claude|codex|gemini|aider|opencode`) or carries
  `BRO_AGENT_ID` in its environ. Linux-only layer — absent `/proc`
  skips it (the first two planes still apply); it is a fallback for
  sessions that never armed a marker.

Occupied is always the *safe* verdict: worst case is a PR waits a
pass, never double-work on one branch.

### The fixer bead

One persistent bead per PR, lazily created: label `fixer`,
`external_ref = drive:pr:<n>` (idempotent upsert across passes — a
dead session's restart finds the same bead). The fixer's `molStep` is
this bead — which buys the whole facade contract for free:

- live fixer → `spawn` refuses (dedup);
- dead fixer → respawn rebinds the claim on the **same agentId** —
  bro-q0f2's respawn semantics, the use case they were built for;
- `bro fleet`/`bro agents status` see the fixer — no more anonymous
  `/tmp` processes.

The work bead's claim is never touched — a fixer does not steal
ownership of the work, it resolves review threads on its PR.

### Fixer worktree + prompt

Reuse the worktree the PR branch is checked out in. Gone → create
`<repo>--<slug>` on the branch (`git fetch` first; local branch →
`worktree add <dir> <branch>`, else `--track` off `origin/<branch>`).
A dir standing on a *different* branch is skipped, never clobbered.

The prompt carries the unresolved thread list (`reviewThreads` at
spawn time), the PR link, the branch, and the rules: fix on this
branch, push, resolve silently on fix / reply+resolve on reject,
defer non-blocking nits to debt beads, **never merge** — the driver
owns the merge. `BRO_PR`/`BRO_PR_URL` ride in `spec.env`.

## Plan

- [ ] `packages/core/src/agents.ts` — `driveSection` config schema
      (intervalSec, merge)
- [ ] `packages/cli/src/commands/drive.ts` — arg parsing, candidate
      enumeration, occupancy verdict, fixer-bead upsert, spawn, merge
- [ ] `bro drive` plugin entry (`drive`, skill `drive`, config
      `drive`) in plugins.ts
- [ ] `skills/drive/SKILL.md` + `agents/openai.yaml`; regen
      skills-data
- [ ] `drive.test.ts` — args, candidate set, occupancy layers,
      fixer-bead lookup (fixture repo)
- [ ] `npm test` (exact CI command)


<!-- Migrated source: specs/sessions/bro-f4ot/bro-vf1j.md; preserved verbatim. -->

# bro-vf1j — bro watch — one-shot convoy/session status surface

Parent: `bro-f4ot` (agents facade + bro fleet). `bro fleet` (bro-g4vn)
renders one table; `bro watch` is the deterministic heartbeat an
orchestrator calls — the same snapshot whether the driver is a
subagent, nohup, or cron.

## Problem

Supervising parallel convoys is hand-rolled per session: `bro convoy
status` per mol, `bro fleet` for agents, `bro act status` per PR —
three reads a watcher must glue together, and none answers the actual
question: *what needs attention right now?* A fleet row marked
`lost — respawn?`, a human gate that became ready, a PR whose exit
gate went BLOCKED — those are events a parent session should see, but
today they only surface when someone thinks to look.

## Design

`bro watch` composes the three read planes into one snapshot:

- **mols** — every open molecule through `nextStep()`: `state`
  (step/gate/blocked/complete), ready steps, gates, in-progress,
  blocked. Pure beads reads — no backend, no network.
- **gates** — the act exit gate per PR discovered through the fleet
  (worktree branch → open PR). `fetchPrActState` +
  `evaluateExitGate` with the repo's `act.ignoreChecks`/`maxRounds`.
  Best-effort, three failure levels: no review host (or a dead one)
  renders the section `unavailable — <reason>`; a probe machinery
  failure renders `probe failed — <err>`; a single PR's lookup
  failure lands on that row (`WatchPrGate.error`). None kills the
  snapshot.
- **fleet** — the `bro fleet` rows (mols × steps × agents ×
  worktrees × PRs), same machinery, same honesty rules: a degraded
  backend renders `unknown`, never `lost`.

The snapshot leads with an **attention** list — the heartbeat's
answer: ready human gates, `lost — respawn?` agents, BLOCKED exit
gates, probe and lookup failures. Empty list = no attention condition
fired — read it alongside the degraded/unavailable lines (backend
degradation and an unavailable review host are warnings, not
attention) before calling the fleet quiet.

```text
bro watch [--once]      one snapshot (default — the heartbeat call)
bro watch --every N     tick the snapshot every N seconds
bro watch --notify      drop each tick's snapshot into the mailbox
bro watch --json        machine-readable: {ts, attention, mols, gates, fleet}
```

`--every` exists so `bro watch` *can* loop, but the cadence owner is
the deployment — a supervisor that wants ticks on a schedule re-invokes
`--once`; the flags compose (`--every 60 --notify`).

**Read-only.** `bro watch` never claims and never mutates beads. The
native agent connector's `list()` may still do registry bookkeeping
(status/work markers) as a read side effect — snapshots aren't
side-effect-free, but no claim or bead ever changes. The only
deliberate write is `--notify`'s mailbox drop.

**Mailbox** — `<git-common-dir>/bro/notify/`, the contract bro-d8zo's
notify connector drains. Each emission is one atomic file
(`watch-<epoch_ms>-<rand>.txt`, tmp+rename — a reader never sees a
half-written event) containing the rendered snapshot. The mailbox
receives the initial snapshot plus each transition — in `--every`
mode an unchanged snapshot is not re-emitted (a heartbeat reports
transitions, not noise), and the dedup state lives in-process, so
every scheduled `--once --notify` run emits. No common dir →
`--notify` warns and skips.

The `watch` skill carries arming policy only (when a session should
run a watcher) — all mechanics live here.

## Plan

- [ ] `packages/cli/src/commands/watch.ts` — snapshot collection +
      render + `--every`/`--notify`/`--json`
- [ ] fleet.ts: export `collectAgents`/`fleetRows`; `FleetRow` gains
      `prNum` so watch can feed PRs to the act gate without re-parsing
      the rendered link
- [ ] plugin entry (`watch`, skill `watch`) in plugins.ts
- [ ] `skills/watch/SKILL.md` + `agents/openai.yaml`; regen
      skills-data + plugin adapters
- [ ] `watch.test.ts` — arg parsing, attention derivation, notify
      dedup/atomicity (fixture repo)
- [ ] `npm test` (exact CI command)


<!-- Migrated source: specs/sessions/bro-f4ot/plan.md; preserved verbatim. -->

# bro-f4ot mega-plan — execution DAG

Agent-delegatable decomposition of the agents-facade epic. Every node is a
bead; edges are `blocks` deps; each bead links back via `spec:`.

## Waves

```text
wave 0 (human): merge this spec → main
wave 1 (parallel):
  spike-gascity        bro-4bkv  research, no code — verdict bead
  agents-facade        bro-g4vn  contract + registry + native connector
wave 2 (needs bro-g4vn):
  fleet-one-shot       bro-vf1j  bro fleet table over facade.list()
  agents-supervisor    bro-q0f2  bro agents up/down + agentId registry +
                                 respawn-on-lost (the watcher becomes code)
  bro-serve            bro-dr1s  facade host (HTTP/JSON or MCP) for clients
wave 3 (needs bro-g4vn; gascity-connector also needs bro-4bkv green):
  gascity-connector    bro-cduq  only if bro-4bkv green
  tmux-connector       bro-uqkr  interactive panes backend (facade only)
wave 4 (polish):
  fleet-live-tui       bro-n54z  --live refresh     [needs bro-vf1j]
  fleet-webui          bro-1rir  site route over bro serve [needs bro-dr1s]
  paseo/cao connectors — later, issue-first per external-repo rules
```

## Delegation mechanics

Each wave-1+ bead pours `ship-bead` — tracked at
`formulas/ship-bead.formula.toml` and installed into `.beads/formulas/`
by `bro setup --beads` — → convoy session in own worktree. `bro fleet`
(once wave 2 lands) is the supervisor that monitors the convoys building
it — the system observes itself.

Gates: the ship-bead proto takes `merge=auto|human` — `auto` (the convoy
default) covers the merge inside the act formula via `bro act wait --merge`
armed in-session or by a driver; `--var merge=human` pours a human
merge-gate per PR instead.

## Risks named up front

- gascity may not expose spawn/list/stop surface → connector deferred,
  native stays the path (decided by bro-4bkv, not assumed).
- `agentId` stability across respawn: registry in the common git dir
  (`bro/agents.json`, atomic write) — defined in spec.md.
- facade contract frozen at `spawn/list/stop/status/capabilities`;
  enrichment (attach, logs, resources) is capability-declared, not assumed.


<!-- Migrated source: specs/sessions/bro-f4ot/spec.md; preserved verbatim. -->

# Agents facade + bro fleet — orchestrator connectors

Parent: `sessions` capability. See `../spec.md`.

## Problem

Detached `devin -p` sessions work (convoys prove it), but supervision is
hand-rolled per session: `pgrep` patterns, `kill -0` watchers, log tails.
Fleet visibility, respawn decisions, and external runtimes (gascity, tmux,
paseo, cao) need one contract — not per-backend shell folklore.

## Terms

- **mol-step** — a molecule's child bead (convoy step). The unit an agent
  claims.
- **shared dolt** — the repo's beads store (`.beads/` dolt DB, synced via
  `refs/dolt/data`). `.beads/` is stealth — not committed — but the store
  is the coordination plane every backend MUST claim into.
- **agent** — one running worker bound to a claimed mol-step.

## Model

`agents` facade over orchestrator backends — selected through the
existing `connectors.agents` seam in `bro.config.json` (explicit
`--connector` → `connectors.agents` → `matchRemote`/`matchDir` →
registry order; `native` is the designed default). Backend-specific
knobs live under `agents.<backend>` (e.g. `agents.gascity.configDir`).
- **Connector contract** (typed, minimal):

  ```ts
  interface AgentConnector {
    spawn(spec: SpawnSpec): Promise<AgentInfo>  // throws SpawnError (duplicate/conflict)
    list(): Promise<ListResult>                 // {agents: AgentInfo[], degraded?: string}
    status(id: string): Promise<AgentInfo>      // throws AgentNotFound
    stop(id: string): Promise<void>             // idempotent; no-op if gone
    capabilities(): AgentCapabilities           // {attach?, respawn?, supervisor:'none'|'ondemand'|'required'}
  }

  interface SpawnSpec {
    molStep: string        // bead id the agent claims — the stable key
    repoRoot: string       // worktree path to run in
    beadsDir: string       // resolved shared-store identity — connectors MUST
                           // claim here, not in their own store
    prompt: string         // rendered instructions (convoy formula text)
    env?: Record<string,string>
  }
  interface AgentInfo {
    id: string             // stable per molStep (see registry below)
    pid?: number           // backend-liveness handle; absent for remote
    molStep: string; backend: string
    state: 'spawned'|'running'|'exited'|'lost'|'stopped'
    worktree?: string; log?: string
  }
  ```

  `spawn` dedup must correlate both planes, not fail on claim alone —
  otherwise a crashed worker's stale `in_progress` claim makes respawn
  impossible:

  - **fail fast** only when the molStep is claimed AND the claim resolves
    to a *live* agent (registry entry with running/spawned state, or a
    remote backend reporting it alive);
  - **respawn path** — molStep claimed but its agent is `lost`/`exited`:
    spawn re-claims/rebinds the step (the claim transfers to the new
    worker) and reuses the registry entry's `agentId`;
  - **unclaimed** molStep: spawn claims it fresh.
  - **indeterminate liveness** — if the molStep is claimed but the
    backend cannot resolve the agent state (unreachable supervisor, a
    failed liveness probe), spawn fails with `SpawnError` and MUST NOT
    re-claim, rebind, or start a worker. Respawn requires a successful
    resolution to `lost`/`exited`, never a guess over a stale claim.

  `spawn` is one serialized critical section per molStep, not a
  read-then-act: the dedup probes (registry liveness + shared-store
  claim), the decision, the claim/rebind into `beadsDir`, and the worker
  start MUST be atomic against concurrent `spawn()` calls — two racing
  spawns end with exactly one worker. A `tmp+rename` registry write
  makes each *write* atomic but not the read→decide→claim sequence, so
  it alone does not satisfy this contract. v1 anchors the section on an
  O_EXCL lockfile at `<agents.json>.lock` (broken only after the holder
  proves dead — an age-based break can steal the section mid-start — or
  fenced by a lease renewed for the full section) that every backend's
  `spawn` wraps around dedup → claim → backend start → registry patch —
  a per-repo hold, strictly stronger than a per-step key. Where
  `beadsDir` offers a native atomic claim-and-rebind keyed by molStep,
  that is equivalent only if the claim is an exclusive reservation held
  across dedup through worker start and registry patch — preventing
  competing spawns from both patching the registry or starting workers,
  and leaving the registry entry matching the sole started worker.

  `list()` returning `degraded` (backend unreachable) means `bro fleet`
  renders `unknown`, never `lost — respawn?` — a failed read must not
  look like a dead fleet. **Scope note:** cross-clone exclusivity is
  best-effort — `refs/dolt/data` sync is not atomic across clones; true
  multi-machine dedup needs a shared lock plane and is out of v1 scope
  (single-repo, single-machine fleet first).

- **agentId registry** — `<git-common-dir>/bro/agents.json`, atomic-write
  (tmp+rename) map `molStep → {agentId, backend, spawnedAt}`. Native keeps
  pid+exit-status alongside; external backends keep their remote handle.
  Respawn of the same molStep reuses the entry — id survives process death.
- **Beads claim stays the single source of truth across ALL backends**: any
  connector's agent claims its step via `beadsDir` in the shared dolt →
  `bro fleet` sees it regardless of who spawned it.
- Backend-specific config never leaks up: a connector translates
  `bro.config.json` + molecule into whatever its runtime needs (gascity
  packs, tmux sessions, paseo config). `bro agents up|down` owns the
  supervisor lifecycle; `native` is `capabilities.supervisor:'none'`
  (detached processes are self-sufficient).

## `bro fleet`

Read-only view, works regardless of backend: mols × steps × agents ×
worktrees × PR gates. Phase 1 one-shot table; `--live` TUI later; site
route over `bro serve`. An agent dead while its step stays claimed renders
as `lost — respawn?` — the respawn decision surface — only on a
successful `list()`; a `degraded` list renders `unknown` instead.

`bro serve` is the facade host for thin clients (TUI/webui). Trust
boundary, v1: binds `127.0.0.1` only, no remote exposure. The "local
session context" is concrete — the server generates a random session
token at listen time and publishes it inside
`<git-common-dir>/bro/serve.json` (tmp+rename, mode `0600`), so
**possession of the token is the authorization check**: every write
(POST/PUT/PATCH/DELETE — spawn
and stop mutate agents and beads claims) must present
`Authorization: Bearer <token>` or get a 401. The file's `0600` mode
makes the token normally readable only by its owner, so possession in
practice means a same-UID local process — the same privilege needed to
run `bro agents up` directly — while a different local user can't read
it and a hostile web page can't mint the header cross-site (a
non-simple header forces a preflight the server never answers). The
browser layers stay underneath: every request needs a loopback `Host`
(a rebound name is 403 — DNS rebinding), writes refuse a non-loopback
`Origin` (403 — the browser stamps every cross-site request), and
body-bearing writes (POST/PUT/PATCH) also require
`content-type: application/json`. Reads keep the Host guard alone and
take no token — any local user can reach the GET planes over loopback,
which v1 accepts: the gated surface is mutation, and the planes expose
repo state the owner's own processes could read from disk anyway.
Remote orchestration, if ever, is a separate spec.

## Filetree

```text
packages/core/src/agents.ts           contract + facade
packages/cli/src/agent-connectors.ts  connector registry + built-in backends (native, tmux, gascity)
packages/cli/src/commands/fleet.ts    bro fleet
packages/cli/src/commands/agents.ts   bro agents up/down/status
packages/cli/src/commands/serve.ts    bro serve (facade host for clients)
```

## Milestones

1. `bro-4bkv` spike: is gascity automatable? (CLI surface, generated
   config/packs, on-demand supervisor) — decides whether the gascity
   connector is viable or degenerate.
2. `bro-g4vn` MVP: facade contract + registry + native connector.
3. `bro-vf1j` `bro fleet` one-shot; `bro-q0f2` supervisor lifecycle;
   `bro-dr1s` `bro serve` facade host.
4. Connectors: `bro-cduq` gascity (gated on spike), `bro-uqkr` tmux;
   paseo/cao later (external repos — issue-first).
5. `bro-n54z` fleet `--live` TUI; `bro-1rir` fleet webui.


<!-- Migrated source: specs/sessions/bro-f4ot/spike-gascity.md; preserved verbatim. -->

# Spike verdict — is gascity automatable? (bro-4bkv)

Verdict: **GREEN — viable connector, not degenerate.** `gc` 1.4.2 exposes
a typed, scriptable surface for every contract member; the gap is a model
mismatch (configured agents + routed work, not ephemeral per-step
processes) that the connector absorbs, not the facade.

## Contract mapping

`AgentConnector` members vs `gc` surface (all probed on gc 1.4.2):

| Contract | gc surface | Notes |
| --- | --- | --- |
| `spawn(spec)` | `gc session new <template> --no-attach --json`, then `gc sling <session> <molStep>` | `session new` returns typed JSON: `{session_id, session_name, alias, work_dir, deferred_start}` (`--json-schema` on every command emits result/failure schemas — connector typing is free). Alternative: sling directly to a pooled agent, letting its `work_query`/`gc hook --claim` pick the bead up. |
| `list()` | `gc session list --json --state all`, `gc status --json` | `--state` filter: active/suspended/closed/all. Supervisor unreachable ⇒ `degraded` (probe via `gc supervisor status` before reporting `lost`). |
| `status(id)` | `gc session list --json` filtered by session id/alias | Session states map onto `AgentInfo.state`: active→running, suspended→stopped, closed→exited; registry `lost` still needs a liveness probe (`gc rig status`). |
| `stop(id)` | `gc session close` / `gc session kill` | Idempotent at the connector layer: not-found ⇒ no-op. `kill` force-kills the runtime (reconciler may restart — `close` is the terminal op). `gc runtime drain` is session-internal, not an external stop path. |
| `capabilities()` | `{attach: 'gc session attach', respawn: re-sling, supervisor: 'required'}` | Sessions start via the supervisor's reconciler (`session new --wait-timeout` waits for it), so supervision is required — but lifecycle is city-scoped, see below. |

## Shared-dolt claim contract — satisfiable

- `gc rig add <repo> --adopt` adopts a directory that already has a
  `.beads/` (metadata.json + config.yaml), runs a non-destructive
  idempotent config sync, never reinitializes — the rig's beads DB *is*
  the repo's store, so claims land where `bro fleet` reads them.
- `gc init --dolt-host/--dolt-port/--dolt-database/--dolt-project-id`
  pins a city to an external/hosted Dolt outright — a shared remote
  ledger is natively supported if we ever want it.
- `gc sling --force` can dispatch a bead that doesn't resolve in the
  rig store — a dispatch with no shared-store claim, so `bro fleet`
  would see work with no ownership and duplicate workers become
  possible. **Not a fallback**: the connector must never use it; the
  only dispatch path is adopt-then-sling so the claim is real.

## Externally-generated config/packs — supported

- `gc init --file city.toml --preserve-existing --no-start` accepts a
  fully pre-authored config — bro can write `city.toml` +
  `agents/<name>/prompt.template.md` itself (`gc agent add --prompt-template`
  scaffolds the same layout) and validate with `gc config show` /
  `gc config explain` (resolved config + provenance) and `gc lint`.
- Packs are git repos cached locally, pinnable to refs (`gc pack
  fetch/list`, `gc rig add --include <pack>`) — a bro-owned pack repo is
  a viable distribution channel later, but inline city.toml is enough
  for v1.

## Supervisor lifecycle — city-scoped on-demand

- The supervisor is a **machine-wide singleton** managing all registered
  cities via one API process (`gc supervisor start/stop/status/run`).
  `bro agents down` must therefore be `gc stop <city>` / `gc suspend` —
  never `gc supervisor stop`, which would kill other cities' agents.
- `gc start <city>` registers + ensures supervisor + reconciles;
  `gc stop` graceful-stops the city's sessions (`--force` skips grace).
  So `capabilities.supervisor: 'required'` and `bro agents up/down`
  map to `gc start`/`gc stop` — on-demand at city granularity.

## Caveats carried into bro-cduq

- **Ephemeral vs configured.** gc agents are templates in city.toml and
  sessions are persistent conversations; bro's `spawn(molStep)` is
  per-step. Connector absorbs this: one worker template per city,
  per-step identity = session alias + `bro/agents.json` registry entry.
- **Two ledgers risk.** A city has its own beads ledger *and* each rig
  has one. Connector must adopt the repo as the rig and route into the
  rig store — never let the city's own ledger become the claim plane.
- **No first-class "respawn".** Registry-entry reuse + re-sling covers
  it; `gc session reset` preserves the bead while restarting the session
  — worth probing during implementation.
- **Remote is free but deferred.** `--city-url`/`--context` and the
  supervisor HTTP API (`/v0/…`, `gc events --follow` SSE) mean a remote
  gascity backend is reachable — out of v1 scope per spec.md.

## Recommendation

Proceed with `bro-cduq` (gascity connector) after `bro-g4vn` lands the
facade. Connector plan: author `city.toml` + worker template → `gc init
--file city.toml --no-start` → `gc rig add <repo> --adopt` → spawn =
`session new --no-attach` + `sling` → fleet reads via `session list
--json`.


<!-- Migrated source: specs/sessions/bro-f4ot.1-learn.md; preserved verbatim. -->

# bro-f4ot.1 — bro learn — self-improvement loop

Parent: `bro-f4ot` (agents facade + bro fleet) → `sessions` capability.
See `bro-f4ot/spec.md` and `spec.md`.

## Problem

Every iteration produces learnings — a drill prevention memo, a retro
root cause, a reviewer finding that kept recurring, a hard-won answer to
a codebase question — and almost all of them die in session transcripts.
The survivors get hand-edited into `AGENTS.md` recurrence rules: manual,
delayed, and unconditional (an always-on rule about `act` loads even in
sessions that never touch a PR). The system needs the loop the
recurrence convention approximates: capture a lesson with its trigger,
store it durably, and inject it exactly when the trigger fires.

## Terms

- **lesson** — one durable unit of agent knowledge: a rule or fact plus
  the trigger that decides when it surfaces. Not a bead, not a memory —
  see Store.
- **trigger** — the declarative matcher on a lesson: hook events plus
  context conditions (terms, commands, paths, tools, errors).
- **session trace** — the per-session journal of tool landings
  (commands run, paths touched, errors seen) the hooks layer already
  sits on; the matcher's evidence plane for `post-tool` triggers.
- **harvest** — distilling a finished artifact (drill frame, retro bead,
  act/debt outcome, molecule run) into trigger-shaped lessons.
- **promotion** — a lesson graduating out of the store into a rule edit
  (skill / AGENTS.md / rules file) via a bead — the permanent fix the
  lesson was approximating.

## Lesson schema

```ts
interface Lesson {
  id: string                    // learn-<slug> — stable, dedup key
  trigger: LessonTrigger
  lesson: string                // the rule — imperative, quotable as one line
  evidence: Evidence[]          // where it was learned — never empty
  confidence: 'tentative' | 'established' | 'proven'
  source: 'manual' | 'capture:drill' | 'capture:retro' | 'capture:act'
        | 'capture:mol' | 'probe'
  createdAt: string             // ISO
  updatedAt?: string
  promotedTo?: string           // bead/PR ref once graduated to a rule edit
}

interface Evidence {
  kind: 'bead' | 'pr' | 'session' | 'command' | 'text'
  ref: string                   // bead id, PR url, session id, or literal
}

interface LessonTrigger {
  /** Hook events the lesson may fire on — at least one. */
  on: Array<'session-start' | 'prompt-submit' | 'post-tool'>
  /** Conjunctive across keys, disjunctive within a list: every present
   *  key must hit, any list entry satisfies its key. */
  match?: {
    terms?: string[]      // substring, case-insensitive — vs prompt text,
                          // claimed-bead titles/labels, trace lines
    commands?: string[]   // prefixes vs exec commands in the session trace
                          // ('gh pr merge', 'bro act resolve', 'git push')
    paths?: string[]      // globs vs paths touched in the trace / worktree
                          // ('packages/act/**', 'specs/**', 'bro.config.json')
    tools?: string[]      // tool names in the trace ('exec', 'edit', 'write')
    errors?: boolean      // trace shows ≥1 failed tool landing this session
  }
  /** Max fires per session (default 1) — a post-tool lesson must not
   *  nudge on every tool landing. */
  budget?: number
}
```

`evidence` is load-bearing, not decorative: capture dedup keys on
source refs, confidence derives from evidence count and independence,
and a lesson that cannot cite where it was learned is not storable.

`confidence` ladder: **tentative** = one evidence item, unverified;
**established** = ≥2 independent evidences, or one evidence where the
lesson already held under a real gate (the PR it warned about merged
green, the prevention it stated closed the retro); **proven** = survived
re-injection — fired at a trigger and the session it fired into did not
repeat the mistake (recorded by the matcher as a hit/outcome pair, v2 —
v1 promotes on evidence count alone and never blocks on the ladder).

## Store — `bd kv`, not `bd remember`

Lessons persist in the repo's beads Dolt store as `bd kv` entries:
key `learn/<id>`, value the `Lesson` JSON. Enumeration is `bd kv list`
filtered on the `learn/` prefix; reads are exact `bd kv get`; deletes
are `bd kv clear`. Dolt sync via `refs/dolt/data` makes lessons
cross-session and cross-machine for free, and the store inherits the
same stealth property as beads — nothing lands in git.

Why not `bd remember`: memories are the **always-on** channel — they
inject unconditionally at `bd prime`. Lessons exist precisely to be
trigger-gated; storing them as memories floods every session with every
lesson and recreates the AGENTS.md problem in a new place. `remember`
stays right for context-free knowledge ("repo uses native TS"); `learn`
owns conditioned knowledge ("when running `gh pr merge`, sweep debt").

Why not beads: a lesson is not work — it has no open/closed lifecycle,
no assignee, no priority. Beads enter the model only at promotion time
(the rule-edit action) and as evidence refs.

`bro learn` writes through `bd` — the CLI never opens Dolt itself.
Schema validation happens in `@broject/learn` at read: a kv entry that
fails the schema is skipped with a warn line, never a crash (lessons
written by a newer bro must not wedge an older one — same
fail-open-as-skip rule spec parsing already follows).

## Injection — the `learn` connector

A `learn` connector registers alongside the built-ins and contributes
three probes. All three are fail-open and budget-capped like every
probe — a wedged store yields zero lines, never a stalled hook.

- **`sessionStart`** — match `on: session-start` lessons against session
  context: repo name, branch, this session's claimed beads (titles +
  labels), in-progress mol steps, and the previous session's trace tail
  when resumable. Resumable discovery is pinned, not invented — and
  pinned to what the hooks actually receive: **no host supplies a
  prior-session id**, `HookInput` carries `session_id` and nothing else
  resumable (Cursor only renames `conversation_id` into it), so there
  is no resume field to honour and the probe discovers the tail purely
  by fallback. Newest mtime wins among `trace/*.jsonl` entries that are
  **not this session's own file** and **not owned by a provably live
  session**: a live session's trace is concurrent work, not a resume
  tail, so it is skipped via the same `markerLive` read the
  parallel-work nudge uses (owned marker — its pid lives; ownerless —
  inside the 24 h window). No markers for a candidate proves nothing
  and leaves it eligible; unverifiable is not live, and an advisory tail
  beats silence. Candidates older than the 7-day marker TTL are past the
  bound, and nothing eligible — no `trace/` dir yet, every candidate
  live or stale — yields zero lines like any other failed probe. If a
  host ever ships a prior-session field, it wins over the fallback and
  the probe reads `trace/<prior>.jsonl` by name; that lands as a
  `HookInput` widening in hooks, not as a field this spec assumes.
  Matched lessons render as context lines under the rehydration block.
- **`promptSubmit`** — match `terms` against the raw prompt. This is the
  highest-precision trigger (the user just said the thing the lesson is
  about) and the cheapest (no store scan beyond the terms index).
- **`postTool`** — match `commands`/`paths`/`tools`/`errors`/`terms`
  against the session trace. To give the matcher its evidence plane, the
  hooks layer gains a **session trace journal**: `emitPostTool` appends
  one JSONL line per event to
  `<git-common>/bro/hooks/trace/<session>.jsonl` —
  `{ts, tool, command?, paths?, ok}` — per-session keyed like the arming
  markers but **in a `trace/` subdir, never flat beside them**:
  `readArmed` scans `<session>.*` files as gate aspects within the
  marker TTL, so a flat `<session>.trace.jsonl` would arm a phantom
  `trace.jsonl` aspect on every post-tool event (the `hinted/` subdir
  exists for exactly this reason — same rule applies here). The subdir
  sits **below** the dir `armSession` prunes, so — like `hinted/` —
  each subdir prunes itself at the marker TTL or the journals
  accumulate one file per session forever. Two failure modes, two
  bounds. *Stale files:* the sweep rides the write that can afford it
  — `trace/` when a session creates its journal (the
  once-per-session tick; a weekly TTL doesn't need a dir scan on every
  post-tool event), `fired/` on every append — each best-effort at the
  same TTL as the marker prune. *One huge file:* crossing 256 KiB
  trims the journal — the oldest lines drop, the newest 500 stay (well
  past the 100-line tail read), so a long session never grows a file
  every probe re-reads whole. 256 KiB is the trim trigger, not a
  file-size cap: entries carry no size limit, so the kept tail can
  still sit above it. The learn probe reads the trace tail, matches,
  and renders at most `budget` fires per lesson per session — the fired
  set lives in `<git-common>/bro/hooks/fired/<session>` (subdir for the
  same reason) so restarts don't re-fire.
  Concretely, `journalTrace` in the hooks layer sweeps `trace/` after
  a session's first append, and the learn connector's `recordFired`
  sweeps `fired/` after each append. Both remove entries older than
  the same 7-day marker TTL, and both are best-effort.

  The journal records what the hook payload actually carries —
  `HookInput` widens to read `tool_name` and the path-bearing
  `tool_input` fields each tool family uses (`command` on exec,
  `file_path`/`path` on edit/write, `files` where present). Fields the
  payload lacks stay absent from the trace line — a `paths`/`tools`
  trigger key on a tool family that never reports them simply can't
  match, which degrades the lesson to its other keys rather than
  misfiring.

  The trace is the reusable part: it is also what a future `stopGate`
  "did you repeat a mistake a lesson warned about" contribution reads.
  Hooks own the journal write (they already parse tool_input);
  connectors only read — the hook keeps owning arming policy.

Matched lessons inject through the existing
`{hookSpecificOutput: {additionalContext}}` channel — dynamic guards at
zero cost until fired.

## Capture — `bro learn capture`

`bro learn capture [--source drill|retro|act|mol|all] [--mol <id>] [--dry-run]`
distills finished artifacts into trigger-shaped lessons:

- **drill** — closed drill frames' prevention memos and `prevention`
  beads: the memo text becomes the lesson, the frame's scope (paths,
  command) becomes the trigger match, the bead id the evidence.
  Prevention items auto-promote: a closed prevention bead with a
  `sink:` route is captured without a flag.
- **retro** — retro beads recorded by `bro retrospect record`: root
  cause + prevention actions → lesson + trigger; the retro bead id and
  originating `wtf` bead are evidence.
- **act** — closed `debt` findings and resolved review threads:
  recurring reviewer findings (same normalized finding across PRs)
  become lessons triggered on the paths/commands that attracted them.
- **mol** — `--mol <id>` harvests a closed molecule: per-step `--result`
  lines flagged as learnings, plus any drill/retro artifacts the run
  produced.

Dedup is by normalized lesson text plus evidence union: re-capturing a
source merges new evidence refs and recomputes confidence instead of
writing a second lesson. `--dry-run` renders the would-be lessons —
capture is a proposal surface, and the agent (or a review thread)
decides nothing it can't see.

## Probe — `bro learn probe`

Proactive acquisition, two phases under one verb:

```text
bro learn probe <question>                     phase 1 — store-first query
bro learn probe <question> --lesson "<answer>" [--on …] [--match-… …]
                                               phase 2 — store the distilled answer
```

Phase 1 ranks stored lessons against the question's terms — a hit
short-circuits (the knowledge was already paid for). On a miss it
emits the question plus gathered candidates (trace/store context the
matcher can offer cheaply) and the question is logged to the fired set
as an open gap. Phase 2 stores the session-distilled answer as a
`source: probe` lesson — one investigation's output becomes the next
session's trigger-indexed knowledge, which is the entire point of the
loop: probing is how a session *asks*; the stored lesson is how the next
session never has to.

## CLI surface

```text
bro learn add --lesson "<rule>" --on <event>…
              [--match-terms …] [--match-commands …] [--match-paths …]
              [--match-tools …] [--match-errors] [--budget N]
              --evidence <kind>:<ref>…          → stores a manual lesson —
              ≥1 --evidence REQUIRED (schema: never empty); `capture`
              synthesizes evidence from source ids and `probe --lesson`
              auto-records {kind:'session', ref:<probe session>} plus the
              question — only `add` asks for it by hand
bro learn list [--json] [--source …] [--confidence …]
bro learn show <id>
bro learn forget <id>                          → bd kv clear learn/<id>
bro learn capture [--source …] [--mol <id>] [--dry-run]
bro learn probe <question> [--lesson … --on … --match-… …]
bro learn promote <id>                         → opens the rule-edit bead
```

`<event> ∈ session-start|prompt-submit|post-tool` — `--on` is
repeatable like `--evidence`/`--match-*`; each occurrence appends to the
trigger's `on` array (a lesson may fire on several events).

`promote` does not edit skills or AGENTS.md itself — it opens a bead
carrying the lesson, its evidence, and the proposed rule text; the edit
lands through the normal spec/PR path and the lesson records
`promotedTo`. A promoted lesson keeps firing until the rule lands
(the gap between "we know" and "the rule is written" is exactly where
repeats happen), then goes quiet.

Config section (plugin-shaped growth): `learn` in `bro.config.json` —
`{enabled?, maxInject?: number, sources?: string[]}` — `maxInject` caps
lines any single probe may emit (default small; injection is a budget,
not a dump).

## Filetree

```text
packages/learn/src/lesson.ts        schema + validation + confidence
packages/learn/src/store.ts         bd kv CRUD (learn/ prefix)
packages/learn/src/match.ts         trigger matching (session ctx, prompt, trace)
packages/learn/src/capture.ts       drill/retro/act/mol harvest + dedup
packages/learn/src/probe.ts         store-first query + gap log
packages/learn/src/connector.ts     learnConnector — the three probes
packages/cli/src/commands/learn.ts  bro learn <verb>
packages/cli/src/commands/hooks.ts  session trace journal append (emitPostTool)
skills/learn/SKILL.md               policy only — mechanics live in the CLI
```

## Milestones

1. `bro-f4ot.1.1` this spec.
2. `bro-f4ot.1.2` store — schema + `bd kv` CRUD; `bro learn
   add|list|show|forget`.
3. `bro-f4ot.1.3` inject — session trace journal in hooks.ts, matcher,
   `learn` connector probes, fired-set dedup.
4. `bro-f4ot.1.4` capture — drill/retro/act/mol harvest with
   evidence-union dedup; auto-promote of routed prevention items.
5. `bro-f4ot.1.5` probe — store-first query + phase-2 record.
6. `bro-f4ot.1.6` docs+tests — `skills/learn/SKILL.md`, AGENTS.md row,
   tests for store/matcher/capture/probe, embedded regen, CHANGELOG.

## Risks named up front

- **Injection spam.** A lesson that fires on every post-tool event is
  worse than no lesson — `budget` (default 1/session) and `maxInject`
  cap it; the fired set makes re-fires explicit, not accidental.
- **Store-vs-memory confusion.** Contributors will reach for
  `bd remember` because it exists; the spec decision is recorded in
  Store and enforced by the `learn/` kv prefix — lessons are only
  lessons if the matcher controls their surfacing.
- **Trigger rot.** A lesson whose trigger never fires is dead weight
  indistinguishable from a working one. `bro learn list` surfaces
  fire-count/last-fired once the matcher records hits (v2); until then
  `probe` and `capture --dry-run` are the audit surface.
- **Prompt-submit cost.** Terms matching runs per prompt — the terms
  index must be built once per hook invocation from `kv list`, not per
  lesson, or the hook grows linearly with the store.


<!-- Migrated source: specs/sessions/bro-f4ot.2-judge.md; preserved verbatim. -->

---
parent: bro-f4ot
scope:
  - packages/core/src/judge.ts
  - packages/judge/
  - packages/cli/src/commands/judge.ts
  - packages/act/
  - packages/cli/src/commands/drive.ts
  - skills/judge/
---

# bro-f4ot.2 — judge facade + systemone connector: calibrated decisions for act triage

Parent: `bro-f4ot` (agents facade + bro fleet) → `sessions` capability.
See `bro-f4ot/spec.md` and `spec.md`.

## Problem

The act loop's cheapest decision is also its most expensive one: every
unresolved review thread asks an agent "does this block correctness, how
severe is it, fix/reply/defer?" — and the agent answers with a frontier
LLM's reasoning budget, per thread, per poll round, per fixer spawn.
`bro drive` makes the same call again when it decides whether a PR
needs a fixer at all. The judgment is real — severity-aware triage is
what keeps the act loop off the "fix everything inline" treadmill —
but it is paid for in agent tokens, is unlogged, and is uncalibrated:
nobody can say how often the triage was right, because the verdict was
never recorded.

A calibrated decision model is built for exactly this shape: typed
questions over a compact state, typed answers back, sub-second, priced
in fractions of a cent. But a decision model must not become the exit
gate — the gate is deterministic by design. The judge's place in v1 is
**shadow**: it answers, it logs, it annotates — and it never acts.
Whether it earns the right to advise is a measured question (dogfood),
not an assumed one.

## Terms

- **judge** — the `judge` facade: `decide(state, questions) → typed
  answers`. One capability, many backends (systemone, llm-judge cascade).
- **verdict** — the recorded output of one `decide()` call: the
  questions asked, the answers returned, who answered, what it cost.
- **shadow mode** — the only v1 mode: verdicts are logged and rendered
  as annotation, never applied. The exit gate, thread resolution, and
  fixer spawns stay exactly as deterministic as today.
- **outcome** — what actually happened to the subject (a thread got
  fixed/replied/deferred/rejected). The agreement metric's ground
  truth, observed after the fact.
- **escalation** — a low-confidence answer re-decided by the fallback
  connector (llm-judge), marked by its decider.

## The facade — `judge` joins `FacadeMap`

`judge` is a capability on `Connector` like `tasks`/`reviews`/`specs`:
an optional member whose presence advertises the backend. Resolution
reuses the existing precedence — explicit `--connector` →
`bro.config.json` `connectors.judge` → registry order — and the
contract is named by domain semantics (`decide`, `choice`, `score`,
`noul`), never vendor API names.

```ts
/** One typed question — the three kinds systemone (and the contract) speak.
 *  `choice` picks among labelled options; `score` rates on an ordered
 *  2–10 level scale; `noul` is a calibrated yes/no probability. */
type JudgeQuestion =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }
  | { type: 'noul'; instructions: string }

/** The answer's shape is fixed by its question's type — callers branch
 *  on `type` in plain code, no parsing. `decidedBy` names the connector
 *  that produced this answer (an escalated answer says 'llm-judge'). */
type JudgeAnswer =
  | { type: 'choice'; choice: string; probabilities: Record<string, number>
      confidence: number; decidedBy: string }
  | { type: 'score'; score: number; probabilities: Record<string, number>
      confidence: number; decidedBy: string }
  | { type: 'noul'; noul: number; confidence: number; decidedBy: string }

interface DecideResult {
  answers: Record<string, JudgeAnswer>  // keyed to the questions asked
  model: string                         // resolved model version
  latencyMs: number
  usage?: { inputTokens?: number; costUsd?: number }
  /** Answer keys below the configured confidence threshold AND not
   *  escalated (no fallback, or fallback also unsure) — advisory
   *  consumers render these dimmed; nobody auto-trusts them. */
  lowConfidence: string[]
}

interface JudgeFacade {
  decide(
    state: unknown,
    questions: Record<string, JudgeQuestion>
  ): Promise<DecideResult>
}
```

Contract rules:

- **Fail-open, always.** A wedged backend (network, 401/403,
  5xx-after-retries) throws `JudgeUnavailable` — consumers treat "no
  verdict" as "no annotation", never as a gate input. A judge that can
  stall the act loop is a judge that gets turned off; it must not be
  able to.
- **`state` is the caller's payload** — string, object, or array; the
  connector serializes. Input budgets live at the backend: an
  over-limit or malformed payload comes back `422`, which the facade
  surfaces as an ordinary error — callers trim, they don't retry
  bigger.
- **One call, many questions.** Consumers batch a subject's questions
  into one `decide()` — systemone evaluates them in parallel in one round
  trip; a question-per-call loop is a cost bug.
- **`noul` confidence is derived.** systemone returns only the P(yes)
  probability; the connector sets `confidence = max(noul, 1 - noul)` —
  a confident "no" is still confident, and the escalation/calibration
  machinery treats every answer type uniformly.
- **Confidence is per-answer.** The threshold (`judge.confidence`,
  default 0.6) is applied by the chain, not the caller: low-confidence
  answers escalate to `judge.fallback` when configured; answers that
  stay low land in `lowConfidence` marked, not hidden.
- **Model pinned.** `judge.model` pins the version (System One docs: pin in
  production so thresholds don't drift under the same inputs).

## Connectors

### `systemone` — the primary

Hosted decision API — TypeSafe's System One. Facts pinned from
`https://docs.typesafe.ai/api.md` (the live contract; the bead's
`jevtypesafeai.com` citation described a dead `/v1/decide` endpoint):

```text
POST {baseUrl}/v1/systemone   baseUrl default https://api.typesafe.ai
                              (env override: TYPESAFE_BASE_URL)
Authorization: Bearer $TYPESAFE_API_KEY   (env var only, never
                              committed, never in bro.config.json)
{ state, model, questions: {<qid>: typed question} }
    model is required — `jev-latest` alias by default, `judge.model`
    pins a version in production
→ { model, answers: {<qid>: typed answer}, usage: {input_tokens, output_tokens} }
    choice:  { type, choice, probabilities: {<option>: p}, confidence }
    score:   { type, score (0..N-1, fractional), legend, probabilities, confidence }
    noul:    { type, noul }   — no confidence on the wire; derived below
```

Error semantics the connector maps: `401/403` auth (throw
`JudgeUnavailable` with the remediation line), `422` validation (our
bug — throw a plain error, don't fail-open), `429` and every `5xx`
(bounded retry with backoff, then `JudgeUnavailable`).
`judge.timeoutMs` (default 3000) bounds the **whole `decide()` call**,
not one backend attempt — the chain spends it across primary, retries,
and escalation within one deadline (an escalation that starts with
200ms of budget left gets 200ms, not a fresh 3000). The decision's
value is cheapness; a judge slower than the thing it annotates is
overhead, not help.

The bead notes jev also rides OrcaRouter's OpenAI-compat wrapper as
`typesafe/jev-1.13`; the **native `/v1/systemone` shape is the v1
connector** (typed answers, no parsing), the OpenAI-compat path is what
`llm-judge` already is. If a deployment only has OrcaRouter access,
`connectors.judge: llm-judge` + `judge.llm.model: typesafe/jev-1.13`
covers it with no second client.

### `llm-judge` — the fallback

An OpenAI-compatible chat endpoint driven into the same `JudgeQuestion`
contract: the connector renders state + questions into one structured
prompt, maps the model's reply back onto typed answers, and reports its
own confidence (parsed or mapped — never fabricated high). Config:
`judge.llm: { baseUrl, model, apiKeyEnv }`. It exists for two jobs:
escalation on low confidence (the bead's "LLM cascade"), and as the
whole judge where systemone isn't provisioned. It is slower and costlier —
its answers carry `decidedBy: 'llm-judge'` so stats can score each
backend on its own record.

### The chain

`judge.fallback` names the escalation connector. `decide()` on the
serving facade runs: primary answers → answers under
`judge.confidence` re-asked on the fallback → merge (fallback answers
keep `decidedBy` honest) → `lowConfidence` lists whatever neither
backend answered confidently. No fallback configured → low-confidence
answers just mark the list. This is facade-internal: the consumer
called one `decide()`.

## Shadow mode — the verdict journal

Every `decide()` a bro command makes is recorded — that is what shadow
means: the verdict exists durably, so it can be scored. The journal is
`<git-common-dir>/bro/judge/verdicts.jsonl`, one line per call:

```ts
interface Verdict {
  ts: string                    // ISO
  kind: string                  // 'act-thread' v1 — the consumer surface
  subject: { pr?: number; threadId?: string; headSha?: string
             commentSha?: string }       // subject identity — call-site dedup key
  questions: Record<string, JudgeQuestion>
  answers: Record<string, JudgeAnswer>
  model: string
  latencyMs: number
  costUsd?: number
  outcome?: string              // filled by stats once observed:
                                // 'fixed' | 'replied' | 'deferred' | 'rejected'
  replay?: boolean              // dogfood verdicts — kept out of live stats
}
```

Append-only, one line per verdict, tmp+rename not needed (append is
atomic at this size). `subject.commentSha` keys the subject: a caller
whose (threadId, commentSha) already has a verdict in the journal
re-reads it instead of paying for a second `decide()` — cost dedup
happens at the call site, not in the journal. The journal appends a
new verdict only when the inputs moved (new `commentSha`/`headSha`)
or the call is an intentional replay (marked `replay: true`, excluded
from live stats); stats scores at most one verdict per
(threadId, commentSha) pair either way.

`outcome` is recorded where the disposition happens, then inferred
where it isn't — first hit wins:

1. **act disposition** — `bro act resolve/reply/defer` knows the
   verdict when it mutates the thread; the act plane appends a
   disposition record (`kind: 'act-disposition'`, carrying
   threadId + commentSha + outcome) that stats joins onto the
   matching verdict. This is the only reliable `replied` vs
   `rejected` signal — `ReviewThread` exposes only current state and
   the first comment.
2. **lifecycle inference** — for pre-judge history and threads
   resolved outside `bro act`: resolved with the anchor moved off the
   diff (the host's `outdated` flag — the observable proxy for a fix
   commit on a later `headSha`) → `fixed`; resolved with a defer-bead
   external ref → `deferred`; resolved after a reply with no code
   change → `replied`/`rejected` is **unresolvable** from facade state
   → excluded; unresolved when the PR settled → excluded. A push alone
   never counts — a commit stamped after the comment may be unrelated
   to the finding.
3. **unclassifiable** → dropped from the agreement set — silent
   misclassification is worse than a smaller sample.

The journal lives in the common git dir for the same reason the agents
registry and hook traces do: linked worktrees share it, nothing lands
in git, `bro sync` can ship it if evidence must move machines.

## First consumer — act triage annotation

`bro act threads` (and the drive fixer prompt's thread list) renders
judge answers beside each unresolved thread when `judge.mode: shadow`:

```text
PRRT_…  src/x.ts:42  cubic
  "…deref of possibly-null…"
  judge: blocks_correctness 0.91 · severity 2.8/4 (should-fix) · action resolve
        — decided by jev-1.13.0 (240ms, $0.0009)
```

Questions the act surface asks per thread (the v1 question set, tuned
in dogfood):

- `blocks_correctness` — **noul**: "Does this thread report an issue
  that must be fixed before merge for correctness/security reasons?"
- `severity` — **score** on 4 levels: cosmetic/docs · minor (debt
  material) · should-fix-before-merge · blocking correctness. (The
  contract's 2–10 is the allowed level *count*; `score` is a possibly
  fractional value on the declared scale — `2.8` of 4 levels renders
  `2.8/4`.)
- `action` — **choice**: resolve | reply | defer — the act plan's own
  verdict space (`ActThreadVerdict`), so agreement is measurable
  against the recorded outcome: `resolve` covers both
  fix-then-resolve and invalid-finding-resolve (the outcome field
  distinguishes them); `reply` a substantive answer; `defer` a debt
  bead.

Non-negotiable: annotation is rendered, **never applied**. Thread
resolution still needs `bro act resolve/reply`, the exit gate still
reads deterministic state, `act.maxRounds` still bounds the loop.
Shadow exists to *measure* whether the judge deserves advisory weight —
a verdict applied unmeasured is an unearned gate.

## Success metrics — what dogfood must prove

From the bead, as measurable thresholds `bro judge stats` reports:

- **agreement ≥ 85%** — judge `action` vs recorded outcomes on
  archived review threads (merged PRs' resolved threads, where the
  outcome is known). Per-decider: systemone alone, llm-judge alone,
  escalated set.
- **`blocks_correctness` is proxy-scored** — an outcome says what
  happened, not whether the thread truly blocked correctness. It is
  measured against the outcome proxy (`deferred`/`rejected` ≈
  not-blocking, `fixed` ≈ blocking) and **reported separately** with
  that caveat; it does not count toward the 85% bar. If proxy
  agreement is poor, a hand-adjudicated subset is the follow-up, not
  a relaxed threshold.
- **latency < 1s** — p50 `latencyMs` per `decide()` call (systemone advertises
  70–500ms; the margin absorbs fallback escalations).
- **cost < $0.01** — mean `costUsd` per `decide()` call (systemone advertises
  ~$0.001). Reported with total spend so a noisy week is visible.
- **calibration buckets** — confidence 0.5–0.6, …, 0.9–1.0 × empirical
  agreement: a judge that says 0.9 and is right 60% of the time is not
  calibrated, whatever its raw agreement.

Dogfood verdict: pass → `judge.mode` may gain `advisory` (verdicts
pre-fill the agent's act plan as suggestions, still overridable — a
separate spec); fail or inconclusive → systemone stays shadow or the feature
is shelved. The judge earns advisory by measurement, not enthusiasm.

## CLI surface

```text
bro judge decide --state <file|-> --questions <file>   smoke the connector —
                                                      one call, prints answers + usage
bro judge stats [--since <iso>] [--json]               agreement matrix, calibration
                                                      buckets, latency/cost report
bro judge replay [--pr <n>… | --merged-since <iso>]    dogfood: re-judge archived
                                                      threads, write verdicts + report
```

`decide` is the connector smoke-test (does the key work, what does the
model return); `stats` reads the journal + outcomes; `replay`
reconstructs `decide()` inputs from merged PRs' threads and judges them
as they would have been judged — the accuracy report lives in the
journal and its summary on the bead.

Config section (plugin-shaped, `judge` in `bro.config.json`):

```jsonc
{
  "judge": {
    "mode": "shadow",                    // off | shadow — v1 has no acting mode
    "model": "jev-1.13.0",               // pinned (default: jev-latest)
    "baseUrl": "https://api.typesafe.ai",
    "apiKeyEnv": "TYPESAFE_API_KEY",
    "confidence": 0.6,                   // below → escalate / mark lowConfidence
    "fallback": "llm-judge",             // connector name; omit for none
    "timeoutMs": 3000,
    "maxDecisionsPerRun": 50,            // cost bound per command invocation
    "llm": { "baseUrl": "…", "model": "…", "apiKeyEnv": "…" }
  }
}
```

`connectors.judge: "systemone"` picks the primary when several register —
same seam as `connectors.reviews`.

## Filetree

```text
packages/core/src/judge.ts            JudgeFacade contract, Verdict, JudgeUnavailable
packages/core/src/connectors.ts       FacadeMap.judge + Connector.judge?
packages/judge/src/systemone.ts       systemone connector — /v1/systemone client + error mapping
packages/judge/src/llm-judge.ts       llm-judge connector — OpenAI-compat → typed answers
packages/judge/src/chain.ts           primary→fallback decide(), low-confidence merge
packages/judge/src/journal.ts         verdicts.jsonl append + read (common git dir)
packages/judge/src/shadow.ts          act/drive annotation wiring (read-only consumers)
packages/judge/src/stats.ts           agreement, calibration, latency/cost over journal
packages/judge/src/replay.ts          archived-thread reconstruction for dogfood
packages/cli/src/commands/judge.ts    bro judge decide|stats|replay
packages/cli/src/commands/act.ts      threads rendering gains annotation lines
skills/judge/SKILL.md                 policy only — mechanics live in the CLI
```

## Milestones

1. `bro-f4ot.2.1` this spec.
2. `bro-f4ot.2.2` connector — `JudgeFacade` + systemone `/v1/systemone` client,
   llm-judge fallback on low confidence, `bro judge decide` smoke path.
3. `bro-f4ot.2.3` shadow — verdict journal + act/drive thread
   annotation; nothing applied, gate unchanged.
4. `bro-f4ot.2.4` `bro judge stats` — agreement matrix, calibration
   buckets, latency/cost report over the journal.
5. `bro-f4ot.2.5` dogfood — `bro judge replay` over archived review
   threads; publish the accuracy report on the bead; flip-or-shelve
   verdict against the thresholds above.

## Risks named up front

- **The judge creeps toward the gate.** Every consumer it annotates is
  one prompt edit away from "just apply the high-confidence verdicts."
  Shadow is a boundary, not a mood: the exit gate stays deterministic,
  application needs the dogfood report *and* a follow-up spec.
- **Cost as a rate, not a price.** $0.001/decision × every thread ×
  every poll = real money at convoy scale. `maxDecisionsPerRun` bounds
  a run; callers dedup on (threadId, commentSha) — a re-poll re-reads
  the journal's verdict for an unchanged subject before re-paying,
  and only moved inputs (new `commentSha`/`headSha`) or a marked
  replay justify a fresh `decide()`.
- **Confidence that lies.** llm-judge self-reporting confidence is
  calibration theatre until proven — the stats buckets are the only
  evidence accepted, per-decider.
- **Secret handling.** TypeSafe keys ride env vars only —
  `apiKeyEnv` names the variable, config never holds the value; same
  rule as every credential this repo touches.
- **Archived-thread reconstruction is lossy.** A replayed thread lacks
  the push-time diff context its original triage had — the dogfood
  report must state the reconstruction's limits so ≥85% agreement means
  what it claims.


<!-- Migrated source: specs/sessions/bro-f6zp.md; preserved verbatim. -->

# bro-f6zp — janitor: retention and reaping for agent state

## Problem

Nobody reaps the state bro accumulates under `<git-common>/bro/`.
Evidence on 2026-10-04: `bro/notify` held 83 orphaned `.seen-<session>`
cursors for sessions that no longer exist, agent homes
(`bro/agents/<agentId>.{prompt.md,log,exit}`) have no reaper at all — the
only unlink in agent-connectors is the `.work` marker, and it exists for
respawn races, not retention — and nothing bounds the append-only logs:
a 13-day-old session trace journal held 21864 nodes and still grows.
The counter-example that proves the shape: the mailbox itself reaps
correctly (drops expire, drained notes unlink) — per-note lifecycle is
solved, per-session and per-agent lifecycle is not.

## Design

The janitor is a **function, not a process** — `runJanitor(dir)` in
`@broject/core`, invoked as a side effect of `bro watch`'s tick (the
existing cadence; no new daemon, no cron) and reported by `bro doctor`
as a dry-run probe. It walks `<git-common>/bro/` and returns a report —
a silent janitor is indistinguishable from a broken one, so every reap
and truncation is counted and the watch tick prints what it removed.

Reap rules (bead RULES, made concrete):

1. **Lifetime follows the registry entry.** An `agents.json` entry that
   recorded its death (`stopped === true` or `exitStatus` set) and aged
   past `DEAD_RETENTION_MS` (7d — long enough for `bro agents status` /
   fleet views to keep reporting the death) is removed under the same
   registry lock; its `agents/<agentId>.*` files go with it — the
   `<agentId>.*` naming already makes that a single unlink set, no new
   bookkeeping. `agents/<id>.*` files whose id no registry entry points
   at are reaped unconditionally — the entry IS the lifetime proof, a
   file without one is debris.
2. **Cap by size regardless of liveness.** `hooks/trace/*.jsonl`,
   `agents/*.log`, `judge/*.jsonl` truncate to the newest whole-line
   tail past `LOG_MAX_BYTES` (1 MiB → keep 512 KiB). Rewrite is in-place
   (read tail, write at 0, `ftruncate`) — a spawned agent holds its
   `.log` fd open, and tmp+rename would strand its output on a dead
   inode. `act-checks.jsonl` is exempt — it self-caps (bro-8xv6).
3. **Session-scoped state needs an owner or an expiry.** A session's
   footprint is its hooks markers `<sid>.<aspect>` — registry-present
   while ANY marker could still arm a gate (`markerLive` on the marker
   TTL: owner pid alive, or ownerless mtime inside `MARKER_TTL_MS` and
   the shared 60-second future-mtime tolerance — reaping uses the
   armed-state bar, not the 24h detection one, since deleting a marker
   disarms a stop gate). A session with no present
   marker is dead; its state reaps when its worktree is also gone — no
   `.work` marker detail line resolving to an existing absolute path
   (the conjunctive clause keeps a dead-owned marker whose checkout
   still exists, since a session resume on that tree re-uses it).
   Reaped per dead session: all `hooks/<sid>.*`, `hinted/<sid>.*`,
   `fired/<sid>`, and `notify/.seen-<sid>`. Unverifiable sessions get
   expiry instead:
   markerless cursors reap past a day of drain-idleness (a live
   session's postTool rewrites its cursor constantly; a cursor
   untouched for a day belongs to nobody — reaping loses nothing, the
   drops it dedups die in an hour anyway), and every marker / hinted /
   fired / trace / cursor file reaps past `MARKER_TTL_MS` (7d) as the
   absolute floor. Trace journals reap on TTL/size only — never on
   session death; they are the postmortem record `bro learn` reads.
4. **A lock older than the agent it guards is garbage.** `*.lock`
   files under `bro/` reap by the filelock's own steal rule — a dead
   `<pid>:<rand>` owner, or a live hold past the abandoned bound — via
   `reapStaleLock`'s capture-then-check: the instance is renamed aside
   and re-verified, so a live replacement swapped in mid-race is put
   back rather than unlinked. Lock-adjacent debris
   (`<lock>.<pid>.<rand>.tmp` staged tokens, `<lock>.cap-*` captured
   instances, mailbox `.*.tmp` drops) reaps past a one-minute floor;
   expired `*.txt` drops reap without waiting for a drain.
5. **The janitor prints what it removed.** `bro watch` folds a
   `janitor: …` line into attention (and a `janitor` field into
   `--json`) only when it did work; `bro doctor` reports pending debris
   from a dry run — read-only stays read-only.

Every unlink revalidates just before `rmSync` (a marker re-armed or an
agent file recreated between scan and delete is a live file, not
debris; a lock is capture-then-checked by the filelock's own steal
path), and registry mutation runs inside `agents.json.lock` — the
same lock spawns and `.work` arms hold — so a respawn mid-sweep keeps
its identity. The janitor's lock wait is 250ms, far under the 20s
filelock default: a held lock skips the serialized passes rather than
stalling the heartbeat, and a failed acquisition FAILS CLOSED — the
session sweep and the idle-cursor verdict it feeds never run
unlocked.

## Out of scope / approximations

- **The bus** (bro-2hno) — per-consumer cursors become a broker seq in
  memory; the janitor still reaps today's file debris and stays correct
  after it lands.
- **Sockets** — none exist under `bro/` today; dead-pid locks are the
  actionable half of rule 4. A `.sock` file is reaped only by the
  generic TTL floor if one ever appears — a listening socket re-binds
  on reconnect anyway.
- **`watches/`** — pending-watch markers already self-prune on read
  (dead pid, TTL, retire residue); not the janitor's job.
- **`agents.json.lock` while scanning markers** — the sweep takes the
  shared occupancy lock so a `.work` arm cannot interleave between the
  dead-verdict and the unlink (same reasoning as armSession's lock).
- **Retention is fixed, not configured** — 7d retention, 24h session
  liveness, 1 MiB log cap mirror the existing marker/cursor/ledger
  constants; a knob belongs in a `janitor` config section when someone
  needs one, not preemptively.


<!-- Migrated source: specs/sessions/bro-huy5o.9.md; preserved verbatim. -->

---
parent: sessions
scope:
  - packages/cli/src/agent-connectors.ts
  - packages/cli/src/session-planes/
  - packages/providers/
---

# bro-huy5o.9 — spike: cloud agent backends (claude headless, codex cloud, copilot coding agent)

Parent: `sessions` capability. See `spec.md` and `bro-f4ot/spec.md`.

Verdict: **GREEN — ship the GitHub Copilot coding agent (`gh agent-task`)
as the first cloud agent connector.** It is the only candidate that is
both genuinely remote and unblocked end-to-end, its artifact is a PR —
which the existing act gate already supervises — and it adds zero
binary prerequisites (`gh` is already the review-host dependency).
Claude Code headless is already served by the `cli`/`acp` provider kinds
— a connector buys it nothing; file a session-plane/preset bead instead.
Codex cloud is deferred: environment IDs are mintable only in the web
UI and cancel lives only in the private REST API.

## Capability matrix

Contract members from `bro-f4ot/spec.md` (`spawn`, `list`, `status`,
`stop`, `capabilities`) plus the two fleet concerns: **exit cause** (the
`.exit` record taxonomy) and **quota** (the `agents.<kind>.maxSessions`/
`maxWorkers` session plane).

| Contract | Claude Code headless / Agent SDK | Codex cloud tasks | Copilot coding agent |
| --- | --- | --- | --- |
| spawn | Local subprocess: `claude -p "<prompt>" --output-format stream-json --verbose`; `--model`, `--max-turns`, `--max-budget-usd`, `--permission-mode`, `--add-dir`; multi-turn via stream-json stdin; Agent SDK (`@anthropic-ai/claude-agent-sdk`, TS/Python) embeds the same. Cloud variant `claude --cloud` exists but rides a private `/v1/sessions` OAuth API — unstable. | `codex cloud exec --env <ENV_ID> "<prompt>" [--branch X] [--attempts 1-4]` → prints task URL. **ENV_ID provisioning is web-UI-only** (chatgpt.com/codex / TUI picker; no create/resolve CLI — openai/codex#24777). | `gh agent-task create "<prompt>" [--repo o/r] [--base b]` (gh ≥2.80.0, preview); REST `POST /agents/repos/{o}/{r}/tasks` (prompt, model, custom_agent, base_ref, create_pull_request); issue flow via `createIssue`/`replaceActorsForAssignable` + `agentAssignment` (needs `GraphQL-Features` headers). |
| status | Local: pid liveness; `session_id` in every envelope; `--resume`/`--continue`/`--fork-session`. Cloud: session URL, no public list API. | `codex cloud status <id>`; `codex cloud list [--env] --json` (limit ≤20, cursor). | `gh agent-task list`, `gh agent-task view <id\|pr#>`; REST `GET /agents/tasks/{id}` (task + sessions), repo-scoped `GET /agents/repos/{o}/{r}/tasks/{task_id}`. |
| exit cause | **Typed**: result envelope `type:"result"`, `subtype`: `success` / `error_max_turns` / `error_during_execution` / `error_max_budget_usd`; `is_error`, `num_turns`, `duration_ms`, `total_cost_usd`. Richer than exit-code classification. | Task summary state machine (`TaskSummary`); `--attempts` best-of-N yields sibling attempts. Diff availability is the completion signal. | Session state via `view`; terminal artifact = pushed branch + optional PR — the PR then carries its own gate signal (checks, threads, SAST) through bro act. |
| logs | stream-json NDJSON (assistant/tool/result/`rate_limit_event`); on-disk transcript `~/.claude/projects/<dir-slug>/<session>.jsonl`. | No `logs` verb — `codex cloud diff` (final diff) + `apply`; messages via private client API only. | `gh agent-task view --log [--follow]` — live session log stream. |
| cancel | SIGTERM on the subprocess; SDK `interrupt()`. | **Not in the CLI** (exec/status/list/apply/diff only); private `POST /api/tasks/:id/cancel` is undocumented; web UI can stop. | **No CLI/REST cancel** — "Stop session" is web-UI-only; workaround: `gh run cancel` the backing Actions workflow run (discoverable from the session/PR check-runs). |
| quota | `--max-budget-usd` per-run cap + `--max-turns`; plan windows (Pro/Max) or API pay-per-token; `rate_limit_event` in-stream. Live count = pid-based plane (same /proc `BRO_AGENT_ID` probe as the devin plane). | ChatGPT plan task limits; `--attempts` multiplies. `list --json` can count in-flight tasks. | Premium requests per plan + Actions minutes; server-side session cap; **`GET /agents/tasks` enumerates account tasks — remote count for `agents.copilot.maxWorkers` is real**. |
| claim | Local worker in the worktree — standard on-behalf/native claim path. | Remote (OpenAI-managed container, server-side clone) — cannot reach the shared dolt; connector claims on behalf before dispatch. | Remote (GitHub Actions runner) — cannot reach the shared dolt; connector claims on behalf before dispatch. Steering via `@copilot` PR comments maps onto the act reply path. |

## Connector-fit read

- **Claude headless — no connector needed.** `spawn` is a local
  subprocess; `providers.<name>.type: cli` (`claude -p … < {promptFile}`)
  or `type: acp` (zed-industries `claude-code-acp` adapter) already runs
  it through the native backend today. What a dedicated backend would
  add — result-envelope exit causes, `--resume`, a pid session plane —
  is a *session-plane + preset* bead, not a connector. Filing as
  follow-up, not the recommendation.
- **Codex cloud — deferred.** The contract maps (`spawn`/`list`/`status`
  exist, `stop` degraded to private REST), but adoption-first fails at
  the first run: no scriptable way to mint or resolve an `ENV_ID`, so
  `bro agents up` cannot spawn until a human provisions the environment
  in a browser. Revisit when openai/codex#24777 ships
  (`codex cloud env list/resolve --repo`); also watch for a CLI `cancel`.
- **Copilot agent-task — recommended.** Full contract coverage:
  `spawn` = `gh agent-task create`; `list`/`status` = `agent-task
  list`/`view` + REST tasks endpoints (remote states map onto
  `AgentInfo.state`; gh failure → `degraded`, never `lost`); `logs` =
  `view --log`; `stop` = best-effort `gh run cancel` on the backing run
  then registry `stopped` (honest degradation — the one real gap);
  `capabilities` = `{attach: 'gh agent-task view --log --follow',
  respawn: create-new-task, supervisor: 'none'}` (GitHub hosts the
  runtime). `repoRoot` reads as `owner/repo` from the origin remote —
  no local worktree; the artifact is a remote-only `copilot/*` branch
  +PR, so `bro act` supervises it by number (`bro act wait <pr>
  --merge` armed at spawn off the registry entry's pinned `pr`).
  `bro drive` never sees it: its candidate set is local-only (worktree
  branches + `work/`/`loop/`/`stack/` local branches). A
  registry-sourced PR feed for drive is implementation-bead scope.

## Caveats carried into the implementation bead

- **Cancel is best-effort.** `stop()` must not promise teardown: cancel
  the Actions run when its id resolves, else mark `stopped` and surface
  the session URL for manual stop. A still-running cloud session is the
  documented failure mode, not a bug.
- **Enablement is a spawn-time gate.** Coding agent must be enabled
  (plan + org policy + Actions on). Probe cheaply and fail with a
  `SpawnError` naming the prerequisite — never a silent fallthrough.
- **Claim-before-dispatch is the integrity rule.** The remote worker
  cannot touch the shared dolt; the connector claims `molStep` into
  `beadsDir` *before* `agent-task create`, and pins `taskId`/PR into
  the `agents.json` entry. Same on-behalf pattern gascity uses.
- **Public-preview surface.** `gh agent-task` is a preview command
  (gh ≥2.80.0); pin REST endpoints as the primary plane where the CLI
  shape is thin (list/view already exist) and treat flag drift as a
  probe-failure, not a crash.
- **Quota plane is remote — and `countLive` is sync.** The live count
  comes from `GET /agents/tasks` filtered to in-progress, but
  `SessionPlane.countLive` is synchronous and runs inside the
  host-wide admission mutex: an awaited `fetch` cannot run there, and
  a blocking subprocess call stalls every plane's admissions behind
  one HTTP roundtrip. Implement it as a cached-count plane —
  `list`/`status`/`spawn` refresh a count file (the plane's own local
  state plane) and `countLive` reads it synchronously; an absent or
  stale cache fails closed (`unavailable`), same contract as the
  devin plane.

## Recommendation

Proceed with a `copilot` agent connector:

`spawn` = claim on behalf → `gh agent-task create "<prompt>" --repo
<origin> --base <default>` → registry entry `{taskId, pr?}`.
`status`/`list` = `agent-task view`/`list` + REST. `stop` = run-cancel
workaround + registry `stopped`. `capabilities.supervisor` = `'none'`.
`agents.copilot.maxWorkers` rides a remote-count session plane.

Follow-ups filed separately: claude/codex local headless as `cli`
provider presets + a claude session plane (envelope exit causes,
`--max-budget-usd`, resume); codex cloud when env provisioning is
scriptable.


<!-- Migrated source: specs/sessions/bro-izpyk.md; preserved verbatim. -->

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


<!-- Migrated source: specs/sessions/bro-nkn6.md; preserved verbatim. -->

---
parent: sessions
scope:
  - packages/guard/
  - packages/core/src/connectors.ts
  - packages/cli/src/commands/guard.ts
  - packages/cli/src/commands/hooks.ts
  - packages/cli/src/plugins.ts
  - skills/guard/
  - bro.config.json
---

# bro-nkn6 — bro guard: declarative prompt contributions to the mega-hook

Parent: `sessions` capability. See `spec.md`.

## Problem

The hook aggregation plane exists: `hooks.json` calls `bro hooks
<event>`, connector probes (`sessionStart`/`promptSubmit`/`postTool`/
`stopGate`) assemble one control JSON, and every contribution is
fail-open under a per-probe timeout. What a connector cannot declare
today is a *prompt-shaped* contribution — a fragment of context that
should appear only when a condition on session/diff state holds. Every
nudge that exists (skill citation on first mutation, PR-created →
act-gate hint, parallel-work lines) is hand-coded inside
`commands/hooks.ts`, so a new policy ("src/ changed without tests",
"spec went stale") means editing the mega-hook's core rather than
declaring a module beside the connector that owns the state.

`bro learn` already proves the demand for trigger-gated prompt
fragments — but lessons are *learned knowledge* gated on text/trace
matching (terms, commands, paths, tools, errors over the prompt and the
session trace journal). A guard is *declared policy* gated on **state**:
the worktree diff, the armed aspects, the branch, the repo layout. Same
injection plane, different condition space — and a guard's author is a
connector or the repo's own config, never a captured session artifact.

## Terms

- **guard** — a declarative module `{ name, when, say }`: `say` is the
  prompt fragment injected when `when` holds. Pure — a guard has no
  run(), no side effect, no command surface; it is data the mega-hook
  evaluates.
- **`when`** — the guard's condition: hook events (`on`), an optional
  trace/prompt `match` (the lesson `TriggerMatch` DSL, reused), an
  optional `state` predicate set over live repo/session state, an
  optional `judge` clause. Conjunctive across keys.
- **probe** — a named state predicate the engine implements
  (`diff`, `branch`, `armed`, `exists`, …). Guards reference probes by
  name; the probe registry is closed — a new predicate is an engine
  change, not config.
- **fired set** — the per-session dedup plane guards share with learn:
  `<git-common>/bro/hooks/fired/<session>`, one id per line, appended
  under the same file lock. Guard entries carry the `guard:<name>`
  prefix so the two namespaces cannot collide.
- **judge clause** — an optional `decide()` input that may *suppress* a
  firing guard. Veto-only, abstains when the judge can't answer —
  see below.

## Guard schema

```ts
interface Guard {
  /** `[\w][\w.-]*` — unique across config defs and connector
   *  contributions; first declaration wins, later dupes warn+skip. */
  name: string
  when: GuardWhen
  /** The prompt fragment. Rendered as `bro guard <name>: <say>`; the
   *  engine truncates past a bound (fragments stay fragments). */
  say: string
}

interface GuardWhen {
  /** Events the guard may fire on — ≥1. 'session-start' covers all
   *  three rehydrate events (they share emitSessionContext); 'stop'
   *  contributes a passive hint line, never a block. */
  on: Array<'session-start' | 'prompt-submit' | 'post-tool' | 'stop'>
  /** Trace/prompt conditions — the same TriggerMatch shape learn
   *  uses: conjunctive across keys, disjunctive within a list.
   *  terms/commands/paths/tools/errors evaluate against the prompt
   *  text and the session trace tail, unchanged. */
  match?: TriggerMatch
  /** Live-state predicates — conjunctive across keys. */
  state?: {
    /** Worktree diff (`git status --porcelain`, repo-relative):
     *  `changed` needs ≥1 path hitting a glob; `without` needs zero
     *  hits — "src/ touched, no test file" is
     *  `{ changed: ['src/**'], without: ['**/*.test.*'] }`. */
    diff?: { changed?: string[]; without?: string[] }
    /** Glob vs `git branch --show-current`. */
    branch?: string
    /** Gate aspects this session armed (readArmed) — all must hold. */
    armed?: string[]
    /** Repo-relative paths that must exist. */
    exists?: string[]
    /** Engine-registered named probes — the extensible slot where
     *  costlier predicates (spec-drift, docs freshness) plug in. An
     *  unknown name fails the clause and shows in `bro guard test`. */
    probes?: Array<{ name: string; args?: Record<string, unknown> }>
  }
  /** Optional decision-model clause — a single noul question asked of
   *  the judge facade with the guard's evaluated evidence as `state`.
   *  Fires the guard iff `noul >= threshold` (default
   *  `judge.confidence`). Veto-only: judge off/unavailable/low-
   *  confidence abstains — the deterministic clauses decide, and the
   *  emitted line is marked `(unjudged)`. */
  judge?: { question: string; threshold?: number }
  /** Max fires per session, default 1 — same semantics as the lesson
   *  budget. */
  budget?: number
}
```

A bare `{ on: [...] }` fires on every matching event (budget-capped) —
same event-only rule as a lesson trigger with no `match`.

Validation is `guardProblems()` with the learn convention's two faces:
config `defs` fail closed (a malformed def is dropped with a stderr
warning at load), connector-contributed guards fail open (a malformed
contribution is skipped with a warn line, never a crash).

## Sources — two ways to declare

- **Connector contribution** — `Connector` gains
  `guards?(ctx: ConnectorCtx): Guard[]`, collected by a `collectGuards`
  mirroring `connectorHooks`: every registered connector's declarations,
  fail-open per connector. `guards()` runs synchronously and is not
  bounded by `PROBE_TIMEOUT_MS`; each declaration must return promptly.
  Declarations are data — collection stays cheap; *evaluation* is
  centralized in the engine, not in the connector; state probes never
  run inside a connector.
- **Repo config** — `bro.config.json` gains a `guard` section; `defs`
  is the repo's own guard list so a project can nudge without shipping
  a connector:

  ```jsonc
  {
    "guard": {
      "enabled": true,          // kill switch — off emits nothing
      "maxPerEvent": 3,         // cap on emitted guard lines per hook event
      "defs": [ { "name": "…", "when": {…}, "say": "…" } ]
    }
  }
  ```

Aggregation order: config `defs` first, then connectors in registry
order; a duplicate `name` loses to the earlier declaration with a warn
line (the repo can always shadow a plugin's guard).

## Aggregation in the mega-hook

The engine — `packages/guard` — owns evaluation; `commands/hooks.ts`
gains one call per emit path:

```text
session-start / post-compaction / pre-compact
      append fired guard lines to `parts` (after connector probes)
prompt-submit   match.terms sees the raw prompt, state sees live repo
post-tool       match sees the journaled trace tail (same file, same
                100-line tail read learn makes); state sees live repo
stop            fired lines join `hints` — additionalContext only;
                `decision: block` stays owned by GateContributions +
                the session-arming policy. A guard is a nudge, not a
                gate — nothing in `when` can produce a block.
```

`MatchContext` is built once per event: prompt-submit uses the prompt +
trace tail; post-tool and rehydrate events use the trace tail (plus the
session-context text on session-start — the same inputs the learn
connector assembles). The trace read happens only when some eligible
guard declares `match`; `state` probes are lazy per clause — an
`armed`-only guard never pays for `git status`.

## Budgets and dedup vs prompt spam

Three independent bounds, each pinned to machinery that already exists:

- **Per-session budget** — `when.budget` (default 1) enforced through
  the shared fired set: `guard:<name>` lines appended to
  `<git-common>/bro/hooks/fired/<session>` inside the same
  `` `withFileLock(`${fired}.lock`)` `` critical section learn uses —
  concurrent post-tool hooks can't double-fire a budget-1 guard. No
  session id → no fired set → guards don't fire (the learn rule:
  an unbudgeted post-tool nudge on every landing is the failure this
  prevents). Fired files prune on the marker TTL.
- **Per-event cap** — `guard.maxPerEvent` (default 3) bounds the lines
  one event may emit — injection is a budget, not a dump.
- **Fragment bound** — `say` is truncated at 2000 chars / 20 lines
  with an ellipsis marker; a guard is a pointer to policy, not a
  document.

Dedup across events is the budget: a guard that fired on post-tool
doesn't repeat its `say` on stop unless `budget > 1`. There is no
content-hash dedup in v1 — `budget: 1` already covers it.

## Judge-decision inputs

A guard's `when.judge` rides the existing `judge` facade — the
`decide(state, questions)` contract and its shadow-mode rules are
pinned by `specs/sessions/bro-f4ot.2-judge.md` (question types
`choice|score|noul`, fail-open `JudgeUnavailable`, `judge.timeoutMs`
bounding the whole call, `judge.maxDecisionsPerRun` bounding spend):

- The clause is **one `noul` question** — "should `<name>` fire in this
  state?" — asked only for a guard whose deterministic clauses already
  pass. A guard the diff never triggered never spends a decision.
- `state` for the call is the evaluated evidence: which match keys hit,
  which state probes held, the diff/branch summary — the connector
  serializes, per the contract.
- The answer can only **suppress**: `noul < threshold` vetoes the
  firing (journaled, visible in `bro guard test` and the verdict
  journal as `kind: 'guard'`). Judge off (`judge.mode`), unavailable,
  or answering under `judge.confidence` → the clause abstains and the
  deterministic `when` decides — identical to the clause being absent.
  A judge that could mute a configured guard by wedging would make
  guard behavior depend on a network call; it must not be able to.
- Verdicts append to the same `verdicts.jsonl` journal with
  `kind: 'guard'` — suppression accuracy is measurable before any
  stronger use is considered, same dogfood discipline as act triage.

## `bro guard` — the facade

```text
bro guard list [--json]     every resolved guard: name, source
                            (config|<connector>), on-events, budget,
                            validation state — TSV like spec drift
bro guard test <name>       evaluate `when` against the live dir and
    [--event <e>]           this session context: per-clause verdicts
    [--prompt <text>]       (match hit/miss, each state probe's result,
                            the judge answer or 'abstained'), then
                            FIRE|SKIP plus the exact rendered line
```

`test` never records to the fired set and never writes a verdict —
it is a read on the engine, safe to run mid-session. Exit codes follow
the repo convention: `test` exits 1 on SKIP (CI-able), 2 on usage
errors, 0 on FIRE.

## Filetree

```text
packages/core/src/guards.ts       Guard/GuardWhen schema + guardProblems — the
                                  seam types live beside Connector, which owns
                                  guards?; @broject/guard re-exports them
packages/guard/src/probes.ts      state predicate impls — diff/branch/armed/exists
packages/guard/src/engine.ts      collect→evaluate→budget→fired-set, per event
packages/guard/src/config.ts      `guard` config section (enabled/maxPerEvent/defs)
packages/guard/src/index.ts       exports
packages/core/src/connectors.ts   Connector.guards? + collectGuards
packages/cli/src/commands/guard.ts    bro guard list|test
packages/cli/src/commands/hooks.ts    guard evaluation in the four emit paths
packages/cli/src/plugins.ts           guard plugin entry + connector registration
skills/guard/SKILL.md                 policy only — mechanics live in the CLI
```

## Plan

- [x] bro-nkn6.1 this spec
- [x] guard schema + `guard` config section + `collectGuards` seam
      (`Connector.guards?`, config defs, dedup/warn rules) +
      `bro guard list`
- [x] state probes (diff/branch/armed/exists) + engine evaluation +
      fired-set budget in the four emit paths; `bro guard test`
- [x] `when.judge` veto clause through the judge facade,
      `kind: 'guard'` verdicts
- [x] first real guards: test-coverage-on-stop
      (`stop` + `diff.changed src/**` + `without` tests) and the
      spec-drift nudge probe (bro-fvhz); docs/site freshness and
      changelog/debt linkage land as their consumer beads add probes
- [x] tests — schema, matcher reuse, per-probe fixtures, fired-set
      concurrency, per-event cap, judge abstain paths; CHANGELOG +
      embedded-data regen (changelog lands via nx release conventional
      commits; `skills/guard/SKILL.md` ships the policy doc)

## Risks named up front

- **Guard spam is the feature failing.** Every new injection surface
  re-opens the prompt-budget question; that is why budget defaults to
  one fire per session, `maxPerEvent` caps an event, and the fired set
  is the same file learn already locks — no second dedup plane to
  disagree with.
- **State probes get expensive.** A named probe that runs `bro spec
  drift` or hits the network sits inside a hook with a 10–25s host
  timeout — probes must be argv-git/file reads with their own bounds;
  anything costlier fires on cached state or doesn't ship as a probe.
- **Judge creep, second front.** The veto clause is deliberately
  one-sided: suppression only, abstain on doubt, journaled as
  `kind: 'guard'`. A judge answer that *causes* a firing needs the
  same measured graduation the act annotation is earning — separate
  spec, after stats say it earned it.
- **Guards vs lessons drift apart.** The condition spaces overlap at
  `match` (deliberately the same TriggerMatch code). If the DSLs
  diverge — guards gain keys lessons can't read — the shared matcher
  stops being shared and this spec's reuse argument dies; keep the
  split at "trace/text" vs "live state", not at diverging syntax.


<!-- Migrated source: specs/sessions/spec.md; preserved verbatim. -->

---
parent: project
---

# sessions — agent lifecycle: hooks, worktrees, drill, loop

## Scope

`bro hooks <event>` — seven lifecycle events (session-start,
post-compaction, pre-compact, prompt-submit, post-tool, stop,
permission): session/prompt probes, post-tool nudges, stop-gate
contributions, and permission auto-approval; session arming
markers; parallel-work detection. `bro work` — linked worktree
lifecycle. `bro drill` — scoped descent frames.
`bro loop` — claim→agent→gate→close automation; `bro next` — claim and
emit a work order. `bro agents` + `bro fleet` — orchestrator facade
(backend connectors: native/gascity/tmux/paseo/cao) and the read-only
fleet view; `bro serve` — facade host for thin clients.
Session planes — host-wide admission quotas per session kind
(`agents.<kind>.maxSessions` for all sessions, `agents.<kind>.maxWorkers`
for the spawned subset): core owns the abstract registry, the
TTL reservation lifecycle, and the serialized admit under one host
mutex; each vendor plane (`packages/cli/src/session-planes/`)
registers itself and owns only how its live sessions are detected and
counted. Vendor names never reach core.

## Owns

```text
hooks.json  hooks/run.sh
packages/cli/src/commands/{hooks,work,drill,loop,next,convoy}.ts
packages/cli/src/commands/{agents,fleet,serve}.ts
packages/core/src/agents.ts  packages/cli/src/agent-connectors.ts
packages/core/src/session-planes.ts  packages/cli/src/session-planes/
packages/loop/ packages/drill/ packages/convoy/
skills/{work,drill,loop,next,convoy}/
```
