---

name: update
description: "Use when the user invokes /update or asks to update bro itself — the source checkout's fresh build becomes the pinned global install, then every installed/stale host client refreshes its bro plugin/adapter. Thin wrapper over `bro update` (spec: specs/bro-update.spec.md)."
---

# /update (bro)

**All mechanics live in the `bro` CLI.** This skill is policy only.

`bro update` is the self-update: the source checkout's fresh build
becomes the pinned global install, then every installed/stale host
client refreshes its bro plugin/adapter. Replaces the hand-run
promote dance (pull → deps → build → pack → global install → per-host
plugin reinstall).

## The contract

- Steps in order: pull --ff-only the source checkout → npm install (or
  `npm ci` with `--full`) → build → npm pack → global tarball install →
  per-client refresh.
- **Fail-closed before the global install**: every step before it leaves
  the pinned install working — a red npm install (the JFrog 403 class)
  fails loudly and touches nothing. The global install is the point of
  no return by design: after it, the on-disk dist is the new build and
  the client refresh spawns it.
- **Source checkout**: config `update.repo` wins; unset falls back to
  the sibling `bro-stable` of the current repo's parent (the rig
  layout). Missing both → the command fails with the exact config hint.
- **Clients**: every global client in status installed/stale refreshes
  automatically (the clients surface's own verdict); absent clients
  never do — installing a new host is `bro clients install`, a separate
  decision. `--clients <a,b>` restricts the set; `--skip-clients` drops
  the leg.
- **Dry run**: `--dry-run` prints every step and executes nothing.

## Commands

| Command                                                              | What it does                                                     |
| -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `bro update [--full] [--dry-run] [--skip-clients] [--clients <a,b>]` | pull → deps → build → pack → global install → per-client refresh |

## Policy

- The update runs FROM the installed global CLI — the running process
  is the old build; the on-disk dist becomes the new build after the
  global install, and the client refresh spawns the new entry.
- `--full` pins `npm ci` — use it after suspicious lockfile state.
- Do not bypass the private registry mirror on a red npm install (repo
  policy) — the PINNED GLOBAL install keeps working unchanged; wait for
  the mirror and re-run. (Other installs — the user's local adapter
  copies, per-client caches — are refreshed by the client leg and are
  NOT covered by this guarantee.)
