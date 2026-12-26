# bro update — self-update (spec)

Date: 2026-12-25 · Status: approved in conversation · Owner: bro · Bead: bro-wxe retro class

## Intent and why

One command that updates bro itself end-to-end: the source checkout's
fresh build becomes the pinned global install, then every installed/stale
GLOBAL-scope host client refreshes its bro plugin/adapter (local-scope
copies refresh via `bro clients install <client> --local`, a separate
decision). Replaces the hand-run
promote dance (pull → deps → build → pack → global install → per-host
plugin reinstall) that the 2026-12-25 session ran manually to ship
`bro groom`.

## Goals / non-goals

- **Goal:** `bro update [--full] [--dry-run] [--skip-clients]
  [--clients <a,b>]` — pull --ff-only the source checkout → npm install
  (or ci with --full) → build → npm pack → global tarball install →
  per-client refresh → report.
- **Non-goal:** publishing to npm (the release flow stays separate);
  installing NEW hosts (`bro clients install` stays the decision point);
  touching a pinned install on a red dependency install (the JFrog 403
  contract — fail loudly, keep the pinned install working).
- **Anti-goal:** metric-gaming the update path; silent fallbacks that
  mask a missing source checkout.

## Design

- New top-level command `bro update`, group `self`, skill
  `skills/update/SKILL.md`, dispatcher fast-path row `/bro update`.
- Config: new `update` section — `update.repo` names the source checkout
  the fresh build comes from. Unset falls back to the sibling
  `bro-stable` of the current repo's ROOT (the rig layout — resolved
  from the caller's `git rev-parse --show-toplevel`, so nested
  directories anchor correctly); missing
  both fails with the exact config hint.
- The clients refresh spawns the NEW on-disk dist entry: after the
  global install the package files are the fresh build, so the spawned
  `clients install <client> --global` runs the new code with new
  adapters.
- Steps before the global install are fail-closed (the JFrog 403
  contract); the global install is the point of no return by design.
- `--dry-run` prints every step and executes nothing.
- `~/.local/bin/bro-promote` becomes a shim: `exec bro update --full`
  — muscle memory preserved, the logic lives in the tested CLI.

## Implementation

- `packages/cli/src/commands/update.ts` — the command + deps-injectable
  steps (tests pin the sequence, the JFrog contract, dry-run, the
  clients selection).
- `packages/core/src/config.ts` — `updateSection` (`update.repo`) +
  CORE_SECTIONS + layers (`policy`) + index export.
- `packages/cli/src/plugins.ts` — registration (group `self`).
- `skills/update/SKILL.md` + the `/bro` dispatcher fast-path row.

## Review focus

1. A red dependency install reaching the global install (the pinned
   install must stay working) — pinned by the JFrog test.
2. The clients refresh running the OLD build — the refresh must spawn
   the NEW on-disk dist entry.
3. The configured source repo ignored in favor of a silent guess —
   config wins, the sibling fallback is explicit.
4. A dry run mutating anything.
