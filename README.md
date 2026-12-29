# bro 🤝

[![npm](https://img.shields.io/npm/v/@broject/bro)](https://www.npmjs.com/package/@broject/bro)
[![CI](https://github.com/ThePlenkov/bro/actions/workflows/ci.yml/badge.svg)](https://github.com/ThePlenkov/bro/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D26.4-brightgreen)](https://nodejs.org)

> Every agent needs a bro — your agent's best friend. An extendable swiss knife of hooks and skills: bookkeeping core, orchestration engine, and self-correction machinery. **bro keeps the books.**
>
> **Landing:** [broject.dev](https://broject.dev) · **Docs:** [broject.dev/docs](https://broject.dev/docs/)

**ICP:** maintainers and small teams with existing agents, a task store, and PR/CI.  
**JTBD:** deterministic lifecycle closure — `task → agent → PR → gate → debt`.  
**Entry point:** the review gate and debt ledger on the tools you already have — no fleet, no model-gateway required.
**Shape:** today bro ships a broad grouped CLI plus plugins, layered config, host adapters, and a mixed skill tree. The ratified direction is a limited facade core, an unbounded plugin marketplace, and instruction-program skills distilled from repeated work; that migration has not finished.

```bash
npx @broject/bro act status             # review gate verdict
npx @broject/bro debt prs               # unprocessed merged PRs not yet swept into the ledger
npx @broject/bro debt collect           # sweep threads into the ledger
npx @broject/bro debt status            # what's left
```

## End-to-end scenario (no fleet/model gateway required)

```bash
# 1) Claim work from your task store
npx @broject/bro next
BEAD="<bead-id>"  # replace <bead-id> with the ID from the claimed work order
git switch -c "work/$BEAD"  # bro next does not cut a branch — create one before committing

# 2) Implement and open a PR for the claimed work
git add -A
git diff --cached  # skim what's staged — intended changes only, no secrets
git commit -m "$BEAD: <summary>"
git push -u origin HEAD
gh pr create --fill  # GitHub; GitLab remotes: glab mr create — the gate inspects either

# 3) Drive the PR through the review gate
npx @broject/bro act status        # verdict: threads/ci/reviewers/sast/mergeable
npx @broject/bro act threads       # work unresolved threads
#    Must resolve all listed threads before merging (the gate blocks until clean).
#    Work and resolve every listed thread (e.g. via `bro act resolve`/replies),
#    then re-check with `bro act status` until it is green.
npx @broject/bro act merge --bead "$BEAD"  # merge only when green; pass the claimed bead to close it

# 4) Sweep leftovers from earlier merged PRs into debt
npx @broject/bro debt prs          # merged PRs nobody processed yet
npx @broject/bro debt collect      # harvest threads -> .agents/review-debt/ + labels
npx @broject/bro debt status       # what's left
npx @broject/bro debt next         # top open finding
```

## What's the deal

Review bots dump comments on your PRs. You merge, the threads stay
unresolved, the findings evaporate. `bro` harvests them into a local
ledger (`.agents/review-debt/`) and slaps `debt:*` labels on the PRs it
already swept — so nothing gets scanned twice and nothing hides.

```text
PR merged → bro debt collect → findings land in .agents/review-debt/
                            → PR gets debt:collected (or debt:clean)
                            → you see exactly what's left: bro debt prs
```

## What bro does now

bro is the bookkeeping core, orchestration engine, and self-correction
machinery around your agent. Today that ships as a broad grouped CLI —
77 command keys across 10 groups in `contract/cli.json` — plus external
plugins, connector/facade binding, layered config, host adapters, and a
mixed skill tree. The ratified direction is narrower at the center: a
limited core of facade contracts, an unbounded plugin marketplace that
implements and extends them, and config binding the two. That correction
is documented direction, not a completed migration.

Skills sit above the system. Some already act as instruction programs,
chaining CLI calls, scripts, judgment steps, and other skills; 29 legacy
skills still describe themselves as thin wrappers. The direction is to
migrate and distill the tree from repeated observed work, not to pretend
the migration already happened. Host plugins are transport; hooks put
state back in front of the agent at every lifecycle boundary; connectors
swap the backends (review host, task store, agent plane, events).

The review gate and debt ledger are the way in because that pain is
immediate. They are not the boundary of the system. What bro verifies
is deterministic lifecycle bookkeeping: `act` reads the PR gate instead
of trusting memory, `debt` keeps unresolved findings after the merge,
`goal` survives compaction, `ship` records whether the landed commit's
checks are green. bro is not a model gateway and does not make your
agent smarter — it keeps the receipts the conversation loses. bro runs
bro's own repo — a bead becomes a convoy becomes a PR, `act` gates the
merge, `debt` sweeps the threads, `learn` keeps the lesson.

- **Planning:** `next`, `spec`, `stack`, `query` — pick the work, write the contract, line up the chain, ask the providers.
- **Orchestration:** `loop`, `convoy`, `fleet`, `notify`/`bus` — run the backlog, pour the molecules, watch the workers. Non-blocking by design: long waits (`bro act wait`, `bro watch --every`) run in a background shell, not a subagent — zero tokens while they poll, and your agent keeps working.
- **Review:** `act`, `debt`, `judge`, `guard` — the gate as code, the ledger, the verdicts, the nudges.
- **Self-reflection:** `drill`, `wtf`/`retrospect`, `learn` — descend, vent, remember.
- **Plumbing:** `providers`, `status`/`serve`, `sweep`, `sync`, `setup`/`doctor`/`check`/`run`/`plan`/`cleanup`/`plugins` — connect, host, dispose, move, wire.

## Install

```bash
npx -y @broject/bro --help     # zero install
npm i -g @broject/bro          # or keep bro around: bro debt status
```

npm `latest` is **0.3.4** — the grouped `bro <group> <member>`
spellings dispatch (`bro review debt status`), and this page keeps the
flat names (`bro debt status`) that remain available as aliases. Commands
introduced in 0.3.0 are marked `0.3.0`.

Requires: `node >= 26.4`, `gh` authenticated, `bd`
([beads](https://github.com/gastownhall/beads)) — it's a default store, so
it's required unless you opt out. That's it. No tokens to babysit, no
config files to confess to. (Zero-beads fallback: `"stores": ["jsonl"]`
in `bro.config.local.json`.)

## Install as an agent plugin

This repo is a plugin marketplace + registry. The vision is shared; the
host adapters are not one-size-fits-all, because the hosts are not either:

| Client        | Install                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------- |
| Other clients | `bro clients install <client>`                                                              |
| Claude Code   | `/plugin marketplace add ThePlenkov/bro` → `/plugin install bro@bro`                        |
| Codex         | `codex plugin marketplace add ThePlenkov/bro` → install `bro`                               |
| Cursor        | `/add-plugin https://github.com/ThePlenkov/bro`, then install `bro`                         |
| Devin         | `devin plugins install ThePlenkov/bro`                                                      |
| OpenCode      | add `"plugin": ["@broject/bro"]` to `opencode.json`, or `bro clients install opencode`      |
| Kilo          | `bro clients install kilo`                                                                  |
| pi            | `bro clients install pi`                                                                    |
| omp           | full package: `omp plugin install bro@bro`; loose extension only: `bro clients install omp` |

What each adapter ships:

- **Claude Code, Codex, Cursor, and Devin** — the shared skills tree
  (mixed today, migrating toward instruction programs) plus host-native lifecycle hooks. Claude and Codex install the
  repository root; Cursor and Devin carry a plugin directory with a `skills`
  link. The shell-hook adapters resolve local dist → `bro` on PATH, with
  no network fallback on the hook path, always fail-open. Cursor speaks
  its own hook schema (`additional_context`, one `followup_message` on
  stop); cloud agents do not run `sessionStart`, so the first prompt
  rehydrates once.
- **OpenCode** — a native catalog plugin: server hooks, tools and commands,
  the TUI board, and the typed RPC contract both halves share. Skills register
  through opencode's own skill plane rather than a copied skills directory.
- **Kilo** — a native plugin module: bro subcommands as a tool, session
  rehydration, scoped bro/bd auto-approval, and a stop-gate warning. Kilo has
  no hard stop refusal surface.
- **pi** — an in-process extension: live board, lifecycle hooks, `/bro`, and
  a model-callable board read. Stop refusal arrives as one re-prompt.
- **omp** — two different surfaces. Both paths carry the in-process
  extension's live board, lifecycle wiring, and native stop gate. The full
  package installed with `omp plugin install bro@bro` adds the skills link,
  pre-tool guard, `WATCHDOG.md`, and `modes.ts` mode bridges: Plan, Goal,
  Vibe, Prewalk and Advisor keep omp's semantics while bro supplies the
  durable state they lack. `bro clients install omp` writes only the loose
  generated `bro.ts` extension; it does not install those package-only
  skills, watchdog, permission-hook, or mode-bridge files.
- **herdr** — not a prompt adapter: a pull-only orchestration channel that
  reconciles herdr workspaces and panes with bro's fleet, work, and PR planes.

The native pi, omp, kilo, and opencode adapters are generated from the
shared core in `packages/agent-plugins/adapter-core`: the core holds the
bro mechanics, each client holds only its host's vocabulary, and the build
folds them into standalone modules. See [specs/bro-omp-plugin.md](specs/bro-omp-plugin.md)
for the omp mode-bridge contract.

OpenCode v2 loads a plugin as a _directory_, and raises the TUI half only
for a package that also has a server. bro's adapter is therefore the catalog
plugin `plugins/opencode/bro/` — `index.ts` the server entrypoint, `tui.tsx`
the terminal half, `rpc.ts` the contract both halves share. Two consequences:

- **Install by directory.** `bro clients install opencode` materializes
  the three modules into `~/.config/opencode/plugins/bro/` (or
  `<repo>/.opencode/plugins/bro/`). The v1-era loose `bro.ts` /
  `bro-cli.ts` files are swept away by the same command — opencode
  loads those too, and two bro plugins would fight over the session.
- **The stop gate re-prompts instead of blocking.** OpenCode has no pre-stop
  hook; `session.idle` arrives after the turn is over. bro feeds the blocker
  back as a synthetic turn **once per session** — a second block is logged but
  never re-prompted. Same "gates, not loops" rule the other adapters get from
  `stop_hook_active`, and an aborted or errored turn never gates at all.

## Commands

Full reference: [broject.dev/docs](https://broject.dev/docs).

### Planning

| Command                                                      | What bro does                                                         |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `bro next [--list] [--json] [--global]`                      | Claim the top ready bead and print the work order                     |
| `bro spec check\|drift\|new\|tree\|init`                     | Check spec coverage and drift, scaffold specs, and inspect their tree |
| `bro stack push\|list\|sync` (+ `publish`, `merge` in 0.3.0) | Build, register, retarget, and land stacked bead→worktree→PR chains   |
| `bro query <plan.toml>`                                      | Run a cross-provider GraphQL fan-out plan — one merged JSON answer    |
| `bro work enter\|leave\|list\|prune`                         | Manage sibling worktrees and their recorded stack membership          |

### Orchestration

| Command                                                                       | What bro does                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro loop [--max N] [--dry-run] [--stack NAME] [--label a,b]`                 | Claim, work, pass the gate, close, and repeat                                                                                                                                                                   |
| `bro convoy pour\|status\|next\|claim\|done\|list\|run`                       | Run a beads formula as a claimable molecule — `run` is the molecule queue                                                                                                                                       |
| `bro fleet [--json\|--live]`                                                  | View molecules, steps, agents, worktrees, and PRs                                                                                                                                                               |
| `bro fleet walls [--json]` / `bro fleet walls clear <account>\|--all`         | Inspect or clear host-wide provider account walls                                                                                                                                                               |
| `bro agents status\|up\|down\|prune`                                          | Inspect, spawn, respawn, stop, or reap detached agents                                                                                                                                                          |
| `bro watch [--once\|--every N\|--notify]`, `bro watch install\|uninstall`     | Read-only observer; its durable last-state file is `bro/heartbeat.json`; `--every` is the session pulse (`bro/pulse.lock`, one per repo); `install` arms the want-marker (`bro/pulse.json`) — OS timers retired |
| `bro notify <text>`                                                           | Drop an event into the session mailbox — addressed, typed, coalesced                                                                                                                                            |
| `bro bus serve\|publish\|subscribe\|status`                                   | The local event broker behind the events facade                                                                                                                                                                 |
| `bro drive [--once\|--every N\|--no-merge]` (+ `install\|uninstall` in 0.3.0) | Apply the act gate to fleet PRs; merge only on green. `install` arms the merge path (`bro/drive.json`) — session checkpoints rearm a dead supervisor                                                            |

### Review

| Command                                                        | What bro does                                                                                         |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `bro act status [PR]`                                          | **Exit gate as code** — open threads, pending CI, SAST findings, mergeability; non-zero while blocked |
| `bro act threads\|resolve\|reply\|wait\|merge`                 | Work the threads; merge only when the gate is green                                                   |
| `bro act rearm [--dry-run]`                                    | Resurrect dead PR watchers — a pushed PR is never unwatched                                           |
| `bro debt collect\|prs\|status\|next\|set\|sync\|stats\|trend` | Harvest unresolved threads on merged PRs into the ledger, then work them off                          |
| `bro judge decide\|stats\|replay`                              | Calibrated decisions for agent loops — typed questions, typed answers with confidence                 |
| `bro guard list\|test`                                         | Inspect and dry-run declarative prompt guards — nudges, never gates                                   |

### Self-reflection

| Command                                                      | What bro does                                                        |
| ------------------------------------------------------------ | -------------------------------------------------------------------- |
| `bro drill down\|up\|current\|tree\|list\|distill`           | Scoped descent frames — result and prevention required on the way up |
| `bro wtf <complaint>`                                        | Capture the complaint verbatim as a bead                             |
| `bro retrospect record\|status\|schema\|list`                | Turn `wtf`s into retro records and prevention beads                  |
| `bro learn add\|list\|show\|forget\|promote\|capture\|probe` | Store lessons and surface them when their triggers match             |

### Plumbing

| Command                                          | What bro does                                                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `providers` config                               | Named model-plane registry (`api`/`acp`/`cli` kinds) consumed by judge and fleet — `bro doctor` reports it |
| `bro status [--json\|--deep]`                    | The compact live board — beads + fleet + drill + git in one read                                           |
| `bro serve [--port N]`                           | The fleet facade over loopback HTTP/JSON for thin clients                                                  |
| `bro sweep open\|status\|distill\|run`           | Bead lifecycle sweep — stale-open close, gate → archive → prune → flatten                                  |
| `bro sync [--pull]`                              | Push or restore bro artifacts on `refs/bro/data`                                                           |
| `bro setup [--beads] [--skills] [--pack [NAME]]` | Configure the repo and optionally install beads, skills, or a capability pack                              |
| `bro doctor [--json]`                            | Diagnose Node, git, auth, beads, hooks, providers, and configuration                                       |
| `bro check [--evaluate] [--json]`                | Run the repo's Sverka workflow; `--evaluate` applies its policy gate                                       |
| `bro run <plan.toml>` / `bro plan validate`      | Execute or check a validated plan                                                                          |
| `bro plugins`                                    | Print the live plugin registry                                                                             |
| `bro clients list\|install\|uninstall`           | Inspect, install, or remove client adapters (opencode, kilo, pi, omp)                                      |
| `bro task\|store …`                              | Document verbs; `--global` targets the user-level store                                                    |
| `bro cleanup [--remote] [--dry-run]`             | Delete local branches whose PR merged and stale temp dirs                                                  |

## The pipeline (beads)

`bro setup --beads` drops `debt-pipeline.formula.toml` into `.beads/formulas/`:

```bash
bd mol pour debt-pipeline
#   collect → HUMAN GATE (triage) → fix → PR gate → sync
```

Every step is a `bro` command; the human gate is the point. bro collects
and carries — the verdict is yours.

## Config (optional)

`bro.config.json` in the repo root — committed project policy, merged over
`~/.config/bro/config.json` (global user) and under `bro.config.local.json`
(gitignored machine overrides — `bro setup` writes there). Everything's
optional:

```json
{
  "stores": ["jsonl", "beads"],
  "personality": "terse",
  "debt": {
    "dir": ".agents/review-debt",
    "sources": ["review-threads", "dependabot", "secret-scanning"],
    "stale_days": 14
  },
  "connectors": { "reviews": "github", "tasks": "beads" },
  "sdd": { "mode": "remind", "dir": "specs" }
}
```

`connectors` pins which registered connector serves a facade when several
could — e.g. a self-hosted GitHub Enterprise or GitLab instance. Remote-URL
matching auto-detects github.com and gitlab.com; anything else (GHES,
self-hosted GitLab, a future Jira connector) resolves through this map.

`sdd` opts the repo into spec-driven development: `remind` nudges via
session/prompt hook context when a claimed bead lacks `specs/<id>.md`
(or a `spec:` link), `gate` also lets the stop gate block once. Commit
the section — it then applies to every agent in the repo.

For the `loop`, `drive`, `agents`, `learn`, `sdd`, `check`, `drill`,
`stack`, and `beads` sections, see the
[configuration reference](https://broject.dev/docs/configuration).

`stores` lists the backends debt writes to. `jsonl` is the evidence ledger
(always written — drop it and bro adds it back). `beads` is on **by
default**: the ledger alone is a log — the beads projection is the queue
(`bd ready -l debt`, drill frames, `bro next`). A normal collect auto-runs
`bd init --stealth --skip-agents --skip-hooks` when a repo is missing
`.beads` (skipped by `--dry-run`, `--list-only`, and an empty ledger) —
announced on stderr, never silent — and projects every record
into `bd`. Stealth means local-only: `.beads` lands in `.git/info/exclude`,
nothing is committed, `rm -rf .beads` undoes it. Opt out with an explicit
`"stores": ["jsonl"]`. Requires `bd` installed; a missing bd fails the run
after evidence is written.

The ledger dir is machine-local state too — bro adds it to
`.git/info/exclude` on first write so harvest evidence can't be committed
by accident.

`debt.sources` picks which collectors `bro debt collect` runs. The
default is `["review-threads"]` — the original merged-PR sweep. Opt-in
sources feed the same ledger and beads projection (`debt:<source>`
labels, `thread_id` is the source's stable key):

| Source            | Feeds on                                                                                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review-threads`  | Unresolved review threads on merged PRs (default)                                                                                                                                                                                              |
| `dependabot`      | Open Dependabot alerts — skipped when an open `dependabot/*` PR already covers the dependency                                                                                                                                                  |
| `code-scanning`   | Open code-scanning alerts (rule + file ref)                                                                                                                                                                                                    |
| `secret-scanning` | Open secret-scanning alerts — always blocking priority                                                                                                                                                                                         |
| `stale-prs`       | Open PRs idle > `debt.stale_days` days or failing checks (WIP drafts don't count)                                                                                                                                                              |
| `failed-ci`       | Latest default-branch workflow run, if it failed                                                                                                                                                                                               |
| `sonarcloud`      | Open SonarCloud issues + TO_REVIEW hotspots on new code (`SONAR_TOKEN`; project key from `debt.sourceConfig.sonarcloud.project_key` or `sonar-project.properties`). Skips findings a Sonar PR comment already covered                          |
| `codacy`          | Current repo issues from Codacy API v3 (`CODACY_API_TOKEN` or repo-scoped `CODACY_PROJECT_TOKEN`; `debt.sourceConfig.codacy.{host,provider}` for self-hosted/non-GitHub). Skips findings a Codacy PR comment already covered                   |
| `codescene`       | Failed quality gates + per-file code-health declines from stored delta analyses (`CODESCENE_TOKEN`; project id from `debt.sourceConfig.codescene.project_id` or `CODESCENE_PROJECT_ID`). Skips findings a CodeScene PR comment already covered |

Alert sources reconcile both ways: a finding that disappears upstream is
marked `done` in the ledger on the next collect.

## Spawn routing (brouter)

When bro needs child capacity — `bro fleet delegate --detach`, convoy
workers — _which_ capacity (the current session, a subagent, a worker),
_which_ profile, and _which_ agent kind + model is a decision, not a habit.
`brouter.spawn` makes it a calibrated, journaled, visually explained one:
arithmetic and hard filters in code, semantic judgment on the TypeSafe
(System One) wire, one journal row per spawn.

```jsonc
// bro.config.json
{
  "brouter": {
    "spawn": {
      "mode": "shadow", // off (default) | shadow | enforce
      "formula": "docs/brouter-spawn.formula.md",
      "provider": "spawn-judge", // configure this judge entry under providers
      "budget": {
        "source": "gateway", // BROUTER_BUDGET_QUOTA_JSON, or "ledger"
        "path": "~/.local/state/bro/spend.jsonl", // ledger source
        "capUsd": 200,
        "providerCapsUsd": { "kilo-cli": 60 }
      }
    }
  }
}
```

**Modes.** `off` leaves the spawn path exactly as it was — the shipped
default. `shadow` decides, journals and prints, then performs the ORIGINAL
spawn (the card is marked `shadow` so an unspawned worker is never mistaken
for a live one). Under `enforce`, detach and convoy workers use the decided
provider/model unless an operator pin or routing-class label applies. A
voided verdict or a decision of `current` launches no child. The `profile`
and `isolate_worthwhile` answers are advisory, not execution settings.

**The card.** `bro router spawn-decide --task "<digest>" [--needs a,b]`
prints the card for a new ask, and both call sites can print it inline.
The command does not replay a journal row by ID.

```text
┌──────────────────────────────────────────────────────────────────────┐
│              brouter spawn — decided                                 │
│  task        add a spawn route                                       │
│  decision    6f1c…                                                   │
├─ ANSWERS ────────────────────────────────────────────────────────────┤
│  capacity    worker                                                  │
│  lane        base                                                    │
│  kind        kilo/glm-5.3-flash                                      │
│  profile     feature                                                 │
├─ QUESTIONS ──────────────────────────────────────────────────────────┤
│  capacity    worker  88%                                             │
│  kind        kilo  70%                                               │
│  lane        base  80%                                               │
├─ FACTS ──────────────────────────────────────────────────────────────┤
│  filter      omp: capability — lacks slack                           │
│  pending     acme/gpt-x                                              │
├─ META ───────────────────────────────────────────────────────────────┤
│  latency     0.5s                                                    │
│  model       jev-9.9                                                 │
└──────────────────────────────────────────────────────────────────────┘
▸ brouter: worker · kilo/glm-5.3-flash (base) — decided by Jev · 1 filter · 0.5s
```

**Fail-open ladder.** Unavailable decision infrastructure falls back to the existing route, journaled with
the reason: no decider, no formula, an unreachable backend, a 3s timeout, an
invalid required `capacity`/`lane` answer, or every lane emptied by filters.
A usable required answer below the confidence bar is instead a deliberate
refusal under `enforce`. A malformed formula throws a config error.

**Hard filters (code, never the model).** The budget filter prices the
UTC calendar month from gateway quota or the local ledger. Provider caps
apply when provider spend is known; aggregate-only quota uses its aggregate
cap. An unreadable source is _unknown_ and passes with `budget unknown`.
The capability filter matches a task's declared `needs` against each
`providers.<name>.capabilities` list; an undeclared matrix is _pending_
(kept and listed), never rejected.

The shipped policy — lanes, questions and prose — lives in
[`docs/brouter-spawn.formula.md`](docs/brouter-spawn.formula.md). The design
rationale is [`docs/brouter-spawn-router.md`](docs/brouter-spawn-router.md).

## Labels bro manages

| Label            | Meaning                                     |
| ---------------- | ------------------------------------------- |
| `debt:collected` | Swept, findings in the ledger               |
| `debt:clean`     | Swept, nothing found — bro won't look twice |
| `debt:skipped`   | You told bro to chill. bro chills.          |

## Philosophy

bro doesn't fix your code. bro doesn't write essays in your PRs. bro
collects what's owed, keeps the books clean, and waits. bro got you.

## Dev

```bash
git clone https://github.com/theplenkov/bro
cd bro && npm install
npm run build && npm test
```

Workspace packages live in `packages/*` (`@broject/core`, `@broject/debt`, `@broject/act`,
the CLI itself). Skills in `skills/` are a mixed tree: some are instruction
programs chaining CLI mechanics, scripts, judgment, and other skills, while
legacy thin-wrapper entries remain migration inventory. Nx inference comes
from the published `@nx-devkit/*` plugins.

## Releasing

CI-driven, human-gated. `Actions → Release → Run workflow`:

- `specifier` — `auto` derives the bump from conventional commits since
  the last `v*` tag (`feat:` → minor, fixes → patch, `BREAKING` → major,
  0.x shifted), or pick `patch` / `minor` / `major` / `prerelease`.
- `preid` — set (e.g. `beta`) to cut `vX.Y.Z-beta.N` instead.
- `dryRun` — prints the nx release plan, changes nothing.

The workflow runs `nx release version` on the `main` checkout, commits
the bump to a `release/vX.Y.Z` branch, and opens a PR. Merge it →
`release-tag.yml` cuts the `v*` tag + GitHub
release on `main` and dispatches `publish.yml`, which ships to npm via
OIDC trusted publishing. No tokens, no manual tags. `release-tag.yml`
can also be run manually (`Actions → Tag Release`) to catch up a version
that predates the pipeline.

MIT. PRs welcome — bro reviews them anyway.
