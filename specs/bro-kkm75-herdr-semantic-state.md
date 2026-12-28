# bro-kkm75 — herdr semantic state reports

## Problem

Issue #943 asks that fleet state reach herdr as semantic state rather
than only as workspace-label text. The issue describes the pre-refactor
`plugins/herdr` reconcile writer; in the current tree the daemon fleet
projector is the single writer of workspace fleet status (spec
bro-u19mq), while the plugin reconcile intentionally owns only pane and
workspace lifecycle. The correct implementation point is therefore the
projector pass, not a second writer in the session plugin.

The current projection still leaves three gaps:

1. workspace metadata carries one label-shaped `status` string rather
   than durable semantic `status` plus orthogonal `pr` and `gate` tokens;
2. mirror/renderer panes do not carry `--state-label` presentation
   metadata;
3. the daemon's status-pane backstop can push `report-agent` without
   proving that a live non-shell foreground process exists, even though
   herdr silently drops or auto-clears reports on dead/idle panes.

## Design

Keep the single-writer split. `plugins/herdr` reconcile continues to own
`worktree open`, mirror/renderer/session/status pane lifecycle, and the
`managed` workspace ledger. The daemon projector owns every fleet-state
projection write.

### Workspace metadata

For every managed∩open workspace projection pass, ensure these
server-side tokens through `workspace report-metadata` with source
`bro.fleet`:

- `status` — the semantic LED state (`working`, `blocked`, `idle`, or
  `unknown`) produced by the shared `paneLed` classifier. This is a
  deliberate narrowing of the legacy combined detail token: issue #943
  requires a server-side semantic state that survives pane death, while
  the detailed text remains available in `--state-label` and the
  fleet-state file;
- `pr` — the decimal PR number when one resolves;
- `gate` — the compact gate fragment when the act cache supplies one.

Vacated `pr`/`gate` values are cleared. The historical dotted plugin keys
(`bro.worker`, `bro.pr`, `bro.gate`) are deliberately not cleared in the
semantic write: current herdr accepts only ASCII alphanumeric,
underscore, and hyphen token keys, so a dotted clear is rejected and
would poison the whole report. Those keys belong to the pre-reporting
plugin lineage; the new semantic tokens are the machine surface. Writes
remain diffed against the live workspace token set: metadata persists
server-side, so an unchanged pass need not rewrite it; a herdr restart
or token loss appears as a diff and is repaired on the next pass.

### Managed-pane presentation metadata

For every pane in a managed workspace that carries bro's managed-pane
label (`bro: …` or `✖ bro: …`), and for the ledger-recorded status pane
compatibility candidate, write `pane report-metadata` with the projector
identity and a current `--state-label <semantic>=<status detail>`. The
status detail is the same compact text the workspace label brackets use
(`silent16h·#765 1f`, `no PR`, …), falling back to the LED message or
semantic word when no detail exists. The projector deliberately omits
herdr's optional `--agent` guard: a guarded state-label is hidden unless
that agent is the pane's effective authority, which would defeat the
metadata channel on devin/self-owned panes. Its source is the distinct
`bro:fleet-projector`, not the report authority's `bro:fleet`: herdr keys
pane metadata by source alone, so sharing the authority source would let
the daemon replace a status/session view's richer display-agent record.
The daemon does not clear labels or rewrite `--display-agent`:
status/session pane foreground processes own those richer presentation
fields, and a clear would clobber them.

### Constrained `report-agent`

Each pass may assert the semantic LED with `pane report-agent` only on
one managed pane that satisfies all of these constraints:

1. the pane is present in the workspace's live `pane list`;
2. the pane has no foreign recognized agent binding — `devin`,
   `bro-status`, `bro-session`, and every other non-empty agent are hard
   exclusions for this writer. Bro's own `fleet` binding is the one
   exception: it is this writer's self-reported integration label, and
   refreshing it is how a state move reaches herdr after the first
   report lands;
3. `pane process-info` proves a live non-shell foreground process — an
   empty shell or dead pane is never reported to because herdr silently
   drops/auto-clears those reports.

This extends bro-idsat's status-pane backstop rather than replacing
it: the dedicated status view remains self-reporting, while mirror-style
bro panes become eligible carriers because they are the unrecognized
process surfaces for detached `native-*` workers. Session, status, and
renderer panes remain fallbacks. Metadata is still written to managed
panes regardless of their agent binding because metadata does not seize
the pane's HookAuthority. In particular, a devin-managed pane is never
report-agent'd: devin's own authority owns its state.

The probe window is capped at three eligible panes for latency, but its
starting offset rotates randomly on every pass. Exited `✖ bro: …` mirrors
therefore cannot permanently starve a live fourth candidate behind the
same fixed prefix. The report probe runs before the presentation-metadata
fanout, and that fanout rotates through managed panes with the same
fairness rule, so a wedged prefix cannot permanently starve either a live
report carrier or healthy metadata targets. Every herdr write fanout also
observes the fleet pass's wall-clock deadline between calls: once the
budget expires inside a workspace, remaining workspace tokens, pane
metadata, process probes, and report writes are deferred to the next pass
rather than multiplying one wedged pane across the drive tick. Deferral is
not silent: the inner write surfaces propagate it and the pass reports the
workspace in its existing write-budget degradation warning.

## Tests

Unit/integration tests exercise the projector pass over the fake herdr
CLI boundary:

- workspace argv carries separate `status`, `pr`, and `gate` tokens and
  clears vacated `pr`/`gate` keys without emitting invalid dotted legacy clears;
- managed pane rows receive `--state-label` metadata whether or not they
  are report-agent candidates;
- a live unrecognized managed pane receives `report-agent`;
- devin/foreign-agent panes, missing panes, empty shells, and panes with
  unreadable process information never receive `report-agent`;
- user-owned workspaces remain untouched;
- the probe window rotates beyond a fixed three-pane prefix, and the pass
  deadline stops the per-pane fanout after a stalled workspace write.

## Non-goals

- No second fleet-status writer in `plugins/herdr` reconcile.
- No `report-agent` release sweep; semantic state is reasserted only
  where a live eligible pane proves the report can stick.
- Workspace labels remain the human workspace-list surface; they are not
  a replacement for semantic state and are otherwise unchanged.
