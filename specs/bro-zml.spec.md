---
id: bro-zml
title: 'groom — «/clear для репо»: checkout default branch, clean merged residue'
status: draft
template: brotocol/spec@2
---

# bro-zml — groom: «/clear для репо»

One command that returns the repo to a clean, synced state on the default
branch — the repo analogue of a session `/clear`. After work lands,
`bro groom` puts you back on a fresh main and sweeps the local residue the
work left behind: merged worktrees, merged local branches, optionally
merged remote branches and the bead outflow (`bro sweep run`).

## Problem

Today no single command does the post-work ritual. The pieces exist in
different families — `bro work leave --delete-branch` (one worktree),
`bro work prune --loop` (litter), `bro sweep run` (beads) — but checkout
to the default branch + ff-pull + merged-branch retirement is a hand-run
git dance repeated after every landed piece of work.

## Non-goals

- Not touching unmerged work — every deletion is merge-proof-gated.
- Not publishing artifacts (`bro work sync`), not rebuilding deps
  (rig sync / bro-promote), not changing `bro sweep` semantics (beads
  stay sweep's territory), not killing live agents.
- Anti-goal: deleting anything whose merge cannot be proven from git
  itself; a dirty or diverged repo fails loudly, never silently.

## Design

### Surface

```text
bro groom [--remote] [--sweep] [--dry-run] [--force] [<branch>]
```

Single command, no subcommands. `/bro groom` gets a fast-path row in the
`/bro` dispatcher table; `skills/groom/SKILL.md` is policy-only — all
mechanics live in the CLI.

### Config — new `groom` section (bro.config.json)

| Key        | Values                            | Default     | Meaning                                                 |
| ---------- | --------------------------------- | ----------- | ------------------------------------------------------- |
| `checkout` | `false \| "default" \| <branch>`  | `"default"` | switch the main checkout to this branch before cleaning |
| `clean`    | `false \| "local" \| "all"`       | `"local"`   | `"all"` adds the remote-branch leg without the flag     |
| `sweep`    | `boolean`                         | `false`     | chain `bro sweep run` (bead outflow) at the end         |

Flags override config for one run: `[<branch>]` overrides the checkout
target (and implies the checkout leg even when config says `false`);
`--remote` upgrades the clean leg to `"all"`; `--sweep` adds the sweep
leg; `--dry-run` prints the plan without acting; `--force` skips bro's
liveness/dirty pre-checks — git's own protections are never bypassed
(dirty `git switch` still fails, unmerged branches are still kept).

### Behavior order (each leg reports; `--dry-run` prints the whole plan)

1. **Guard** — resolve the main worktree (`worktree list --porcelain`).
   Main worktree dirty → refuse (exit 1) unless `--force`. Live-agent
   liveness stays per-worktree (below) — never a global kill.
2. **Checkout** — `git switch <target>` in the **main** checkout (groom
   is repo-level; running from a linked worktree switches the main
   checkout and says so). Then `git pull --ff-only` there; no upstream →
   skip with a note; diverged → loud refuse (exit 1), never an automatic
   rebase. The target resolves remote-agnostically through
   `defaultBranchName()` (work.ts — origin/HEAD first, then any other
   remote's HEAD, then `remote show`, then local main/master).
3. **Clean local** — merged linked worktrees retire under
   `removeMergedWorktree()` (work.ts — clean-status, unoccupied,
   re-verified at removal time). Merged local branches retire through
   `planCleanup` — cleanup's shared safety core (current / protected /
   checked-out guards, tip-vs-merged-head proof) — fed the union of two
   evidence channels: the review host's merged-PR heads (the only proof
   that survives squash merges) and groom's offline ancestry proof
   against `<remote>/<target>`. The target branch is never a candidate;
   the host channel fails closed to keep-everything when offline.
4. **Clean remote** (`--remote` / `clean: "all"`) — on the target's
   tracking remote only (`branch.<target>.remote`, git's own facade;
   fall back to the first configured remote), for each non-default
   remote branch whose tip is provably merged by the same evidence
   union (direct ancestry against the tracking base, or the host's
   merged-PR head) → `git push <remote> --delete <branch>`; then
   `git fetch <remote> --prune --quiet`. A push mirror or a second host
   is never groomed by implication; a remote branch still hosting a
   local worktree stays.
5. **Sweep** (`--sweep` / `groom.sweep: true`) — invoke the existing
   `runSweepCommand(['run'])` best-effort: a sweep gate refusal is
   reported and does not fail groom (the refusal is sweep's feature).
   No bead store → leg no-ops with a note.
6. **Report** — one line per action: switched/pulled/kept-dirty,
   worktrees removed/kept, branches deleted/kept, remote deleted/kept,
   sweep outcome. Exit 0 unless checkout/pull hard-failed.

### Reused primitives (owned by `work.ts` / `cleanup.ts` / `sweep.ts` — groom imports, never reimplements)

- `defaultBranchName()` — work.ts (remote-agnostic: origin/HEAD → any
  remote's HEAD → `remote show` → local main/master)
- `parseWorktreePorcelain()`, `dirtyCount()`, `isAncestor()`,
  `removeMergedWorktree()`, `deleteMergedLocalBranch()` — work.ts
- `planCleanup()`, `mergedPrEvidence()`, `localBranches()`,
  `checkedOutBranches()` — cleanup.ts (the merged-branch safety core +
  the review-host merge knowledge that survives squash merges)
- `runSweepCommand()` — sweep.ts (sweep leg)
- `gitTry` / `git`, `CommandError`, `EXIT`, `loadConfig` — @broject/core

The proof base resolves through git's own facades —
`branch.<target>.remote` names the tracking remote,
`refs/remotes/<remote>/<target>` is the proof ref; no remote names are
hardcoded. Missing proof ref only disables the offline ancestry
channel — the host channel still plans (and keeps everything when it
has no evidence either).

### Guards summary (fail-closed)

- Merged evidence is a fact, never a heuristic — the review host's
  merged-PR heads or `merge-base --is-ancestor`; unmerged work is never
  deleted — not even by `--force`.
- `removeMergedWorktree` internally re-verifies clean status, no live
  processes/sessions/registry claims, at removal time.
- Diverged upstream is a manual-fix situation — reported, not resolved.

## Implementation plan

Tasks are independently testable; each ends in its own commit.
Constraints: cognitive complexity ≤ 15 per function; data-driven
dispatch; conventional commits; generated surfaces are regenerated via
`npm run gen:*`, never hand-edited; before push `npm run check:sast`
on the working tree, then `npm run check:codescene` on the commit range.

### Task 1 — `groomSection` config section (core)

Modify `packages/core/src/config.ts`: add `groom` to `DEFAULT_CONFIG`
beside `sweep`; add `groomSection` + `.jsonSchema` beside `sweepSection`
(~line 238), same normalization idiom; wire into the section table
`sweepSection` uses. Test in `packages/core/src/config.test.ts` (beside
the sweep block at ~line 755): defaults deep-equal
`{ checkout: 'default', clean: 'local', sweep: false }`; junk section →
defaults; `checkout: false` and `clean: false` kept; `clean` only
`'local' | 'all' | false` counts; blank/non-string `checkout` → default;
`sweep` boolean-only. Verify: `cd packages/core && npx tsx --test
src/config.test.ts`. Commit: `feat(core): groom config section —
checkout/clean/sweep defaults`.

### Task 2 — `bro groom` command (CLI)

Create `packages/cli/src/commands/groom.ts`; test
`packages/cli/src/commands/groom.test.ts`. Export exactly
`runGroomCommand(argv: string[]): void | Promise<void>`; internals stay
private. Imports: `defaultBranch` from `./act-land.ts`;
`parseWorktreePorcelain`, `dirtyCount`, `isAncestor`,
`removeMergedWorktree`, `deleteMergedLocalBranch` from `./work.ts`;
`runSweepCommand` from `./sweep.ts`; `positionals` from `./args.ts`
(`strict: true`, `boolFlags: --remote --sweep --dry-run --force`);
`gitTry`, `CommandError`, `EXIT`, `loadConfig` from `@broject/core`.
Config read: `loadConfig(root, { groom: groomSection })` (the `cmdPrune`
pattern, work.ts:1344). Exit contract: 0 success; 1 guard/pull refusal
(`CommandError`, `EXIT.error`); 2 usage.

Nine tests, fixtures via `initRepo(prefix, seed)` from `./testrepo.ts`
(it fabricates `origin/main` tracking refs locally) + `exits()` from
`./command-test-harness.ts`:

1. `removes merged worktree and branch, keeps unmerged` — merged branch
   and its worktree gone; unmerged branch kept with a `kept:` line.
2. `refuses when the main worktree is dirty` — exit 1, nothing deleted.
3. `dry-run prints the plan and deletes nothing`.
4. `checkout false skips switch and pull` — main stays on its side
   branch; cleanup still ran.
5. `switches the main checkout when run from a linked worktree` — plain
   branch `side` checked out NOWHERE (git refuses a branch another
   worktree holds); run with cwd = the linked worktree, argv `['side']`;
   main ends on `side`, the linked worktree stays on its branch.
6. `refuses loudly when upstream diverged` — real bare origin, diverged
   histories; exit 1, nothing deleted.
7. `remote leg deletes merged remote branch, keeps unmerged` — bare
   origin, argv `['--remote']`; merged remote branch gone from origin,
   unmerged stays.
8. `sweep refusal does not fail groom` — no bead store, argv
   `['--sweep']`; exit 0, `sweep skipped` reported.
9. `force keeps unmerged branches` — dirty main + unmerged branch, argv
   `['--force']`; exit 0, unmerged branch still exists.

Verify focused: `cd packages/cli && npx tsx --test
src/commands/groom.test.ts`; neighbors: `work.test.ts`,
`work-cleanup.test.ts`, `sweep.e2e.test.ts`. Commit: `feat(cli): bro
groom — checkout default branch, clean merged residue`.

### Task 3 — register the family, regenerate generated surfaces

Modify `packages/cli/src/plugins.ts`: import `runGroomCommand` (beside
`runSweepCommand`, ~line 129) and `groomSection` (beside `sweepSection`,
~line 39); `definePlugin` beside sweep's (~line 1235) — flags-only
command, no `contract` block (the `request` precedent, plugins.ts:1317):

```ts
definePlugin({
  name: 'groom',
  group: 'work',
  summary:
    'Repo reset ritual: checkout default branch, ff-pull, retire merged worktrees/branches (--remote, --sweep opt-in)',
  run: runGroomCommand,
  skill: 'groom',
  configKey: 'groom',
  configSchema: groomSection,
}),
```

Then `npm run build` + `npm run gen:config-schema` +
`npm run gen:command-docs` + `npm run gen:plugins`; verify drift gates
`npm run check:config-schema && npm run check:command-docs &&
npm run check:plugins && npm run check:contract`; registry suites
`plugins.test.ts`, `help-contract.e2e.test.ts`. Commit: `feat(cli):
register groom family — config schema, plugin help, docs`.

### Task 4 — `skills/groom/SKILL.md` + dispatcher row

Create `skills/groom/SKILL.md` (thin wrapper, must pass
`scripts/check-skill-size.ts`): frontmatter `name: groom` + description
"use when the user invokes /groom or asks to reset the repo to a clean
synced main"; command table; the three config keys; policy invariants
(merge proofs absolute, diverged upstream is manual, sweep leg
best-effort, unmerged always kept). Add the fast-path row to
`skills/bro/SKILL.md`: `| /bro groom | bro groom |
skills/groom/SKILL.md |` after `/bro work`. Regenerate copies:
`npm run gen:plugins`; verify `npm run check:plugins &&
npm run check:docs`. Commit: `docs(skills): /bro groom — policy skill +
dispatcher row`.

### Task 5 — full gate (pre-push discipline)

`npm run build && npm test && npm run typecheck && npm run lint`; then
`npm run check:sast` on the working tree; commit; `npm run
check:codescene` on the commit range; fix every finding. Stop for the
human before push/PR.

## Review focus (pinned by Task 2 tests)

1. Unmerged-but-similar branch deleted → test 1.
2. Diverged upstream silently resolved → test 6.
3. Wrong checkout mutated from a linked worktree → test 5.
4. `--force` deleting unmerged work → test 9.
5. Sweep-leg gate refusal failing the whole groom → test 8.
