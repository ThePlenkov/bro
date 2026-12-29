# bro — omp plugin

bro's full omp plugin package carries the bookkeeping core, orchestration
state, and self-correction machinery into omp's in-process extension API:
the live project board, the lifecycle mechanics, the shared skills link,
the pre-tool guard, `WATCHDOG.md`, and the mode bridges. Both install paths
carry the extension's board, lifecycle wiring, and native stop gate; the
difference is that `bro clients install omp` writes only the loose
`bro.ts` extension without those package-only files. The extension itself is
generated from `packages/agent-plugins/*/src/omp.ts` — the shared adapter
core folded into one self-contained module (node builtins only) by
`npm run gen:plugins`; `check:plugins` fails when it drifts.

## What it wires

- **board widget** — `bro status --json` rendered via
  `ctx.ui.setWidget`/`setStatus`, refreshed on session start, turn
  end, and after a gate.
- **lifecycle** — omp events → `bro hooks <event>`: session-start and
  post-compaction rehydration injected once as a hidden context message,
  pre-compact carried across, prompt-submit nudges, post-tool arming,
  and `session_stop` → the stop gate.
- **the stop gate is native** — omp's `session_stop` accepts
  `{decision:"block", reason}` and re-fires with
  `stop_hook_active: true`. bro's gate maps straight onto it, and
  omp's flag goes straight back into bro's hook payload. No synthetic
  re-prompt, no hand-rolled continuation.
- **`/bro`** — bare refreshes the board; `/bro act|next|fleet|…`
  runs the CLI and drops the output into the transcript.
- **`bro_status` tool** — the board JSON as a model-callable read.

## The mode bridges

omp already has Plan, Goal, Vibe, Prewalk and Advisor. bro does not
reimplement them — it supplies the state they cannot have. See
`modes.ts` for the full mapping; the short version:

| omp mode | what bro adds                                                     |
| -------- | ----------------------------------------------------------------- |
| Plan     | the bead and spec the plan must answer, plus the claims in flight |
| Goal     | the bead the objective belongs to, and the judge that says "met"  |
| Vibe     | the claims — who owns which bead, so two workers never edit one   |
| Prewalk  | the provider routing that says which model is fast _here_         |
| Advisor  | `WATCHDOG.md` — bro's review priorities, plus the debt ledger     |

## Install

```sh
omp plugin install ./plugins/omp/bro     # from a checkout
omp plugin install bro@bro               # from the marketplace
```

Or load it ad hoc: `omp --extension ./integrations/omp/bro.ts`.

The in-process TypeScript module resolves the CLI as local dist (bundled sibling or the
checkout's `packages/cli/dist/index.js` found walking up), then `bro`
on PATH passing the `bro hooks` probe, then `npx -y --prefer-offline
@broject/bro@0.3.4`. Every call is async and fail-open —
a missing CLI or a non-bro directory means no widget and no context,
never an error.
