/** `bro loop` — the autonomous backlog runner. bro owns the loop: claim
 *  the top ready bead → fresh worktree → spawn the configured agent →
 *  drive the PR gate → close → repeat. The agent only ever sees one
 *  bead's work order; scheduling, gates and bookkeeping stay here. */

/** A bead as `bd ready --json` reports it (subset the loop needs). */
export interface LoopBead {
  id: string;
  title: string;
  description?: string;
  priority: number;
  issue_type: string;
}

/** `loop` config section — which agent to spawn and the budgets. */
export interface LoopConfig {
  /** Shell template for the agent invocation — `{promptFile}` is replaced
   *  with the work-order file path (e.g. `devin --prompt-file {promptFile}
   *  -p`, `claude -p "$(cat {promptFile})"`, `codex exec "$(cat
   *  {promptFile})"`). Empty = no agent configured. */
  agent: string;
  /** `providers.<name>` — a configured provider routes the spawn through
   *  the shared facade (acp workers are headless; cli providers supply
   *  the command template) instead of expanding `agent`. Empty = the raw
   *  `agent` template lane. */
  provider: string;
  /** `fleet.profiles.<name>` preset — fills provider/model/autoApprove
   *  piecewise for the provider lane. */
  profile: string;
  /** Model override for the provider lane — meaningless on a raw
   *  template (the template carries its own flags). */
  model: string;
  /** Seconds between supervised re-scans — `bro loop --every` and the
   *  `loop install` want-marker cadence. The gate's own in-run poll
   *  stays `--interval`; this is the outer pass cadence the daemon
   *  re-enters the queue on. */
  everySec: number;
  /** Optional shell command run once in the fresh worktree before the
   *  agent spawns (e.g. `npm install`). */
  bootstrap: string;
  /** Minutes of output silence before a live loop agent surfaces as a
   *  check-in advisory (`bro watch`/`bro status`). Advisory only — the
   *  orchestrator decides; there is no agent wall-clock kill. */
  stallMin: number;
  /** A spawn gone in under this never ran — broken dist/agent/env, not
   *  a bead outcome: park instead of reopening into a crash-burn
   *  (bro-sovl3). 0 = reopen on every no-PR exit (legacy). */
  crashExitMs: number;
  /** Minutes the merge gate may stay pending before the item is parked. */
  mergeTimeoutMin: number;
  /** Max review-fix respawns per bead — defaults to act.maxRounds. */
  fixRounds: number;
  /** The worker's merge mode: true arms GitHub auto-merge on its PR
   *  (`gh pr merge --auto --squash`) and the order ends there — no
   *  orchestrator gate, no fix rounds. GitHub deletes the head branch only
   *  when the repository's delete-branch-on-merge setting enables it; false
   *  keeps the order's 'do not merge' rule (the supervisor drives the act
   *  gate).
   *  Withheld when `act.requireApproval` is set — a human sign-off
   *  must still gate the land. */
  autoMerge: boolean;
  /** Max beads per `bro loop` run — 0 = until the queue is gated/idle. */
  maxItems: number;
  /** Max open PRs the run's gate stack may hold — at cap pushes stop
   *  and only gate service runs until a merge frees a slot. 1 is the
   *  near-serial shape (spec bro-zsmwq). */
  maxOpen: number;
  /** Hard ceiling on TOTAL open fleet PRs — every open PR on a fleet
   *  head (`work/`, `loop/`, `stack/`, `fix/bro-`), not just this
   *  run's stack members. While the count is at or above it the loop
   *  claims nothing: gate service and stale-PR reconcile run, pushes
   *  hold (spec bro-jis0c). 0 = off. */
  maxOpenTotal: number;
  /** Linked-worktree hygiene mark — the run warns once it counts more
   *  than this many checkouts (spec bro-jis0c). 0 = off. */
  worktreeWarn: number;
  /** Estimated disk footprint of one open slot in MB — the worktree
   *  checkout plus bootstrap/agent litter (~350M observed for this
   *  repo's npm install). The disk floor prices every slot at this
   *  cost (spec bro-2spp7). */
  worktreeMb: number;
  /** Disk floor in slot units — a push is admitted only while free
   *  disk covers `diskMinSlots × worktreeMb` on every filesystem the
   *  run writes to (worktree parent, tmpdir). 0 disables the
   *  watermark. */
  diskMinSlots: number;
  /** Max beads one claim may clump into a single work item — one
   *  worktree, one worker, one PR closing them all (spec bro-nspj7).
   *  1 = solo claims only (legacy). Clumping binds on the lead's
   *  affinity key (spec/epic/area/path) and never reaches past
   *  batchMinPriority. */
  batch: number;
  /** Max collision-free clumps in flight at once (spec bro-5z43f) —
   *  the parallel fan-out width. > 1 lifts the gate-stack cap to at
   *  least K (a larger explicit maxOpen still wins) and turns on the
   *  disjointness proof: two beads sharing any affinity key never fly
   *  together, and a keyless bead — unprovable file domains —
   *  serializes the fleet until it leaves. 1 = legacy serial claims.
   *  The fleet ceiling (maxOpenTotal) binds parallel passes exactly
   *  as it binds serial ones. */
  parallel: number;
  /** The lowest urgency allowed into a clump — a bead batches only
   *  when `priority >= batchMinPriority` (bd numbering: 3 = P3 nits,
   *  4 = P4 noise). Urgent work always claims solo. */
  batchMinPriority: number;
  /** Parked-worktree resume cache cap — the litter sweep keeps at most
   *  this many clean open-bead trees (newest first); extras reap.
   *  0 = uncapped (spec bro-ho09d). */
  parkedKeep: number;
  /** Parked trees idle past this many days reap regardless of the cap —
   *  a stale cache is not a resume aid. 0 = no age bound. */
  parkedTtlDays: number;
  /** Minutes a parked bead stays deferred before it wakes to `open` —
   *  the claim-side park TTL (spec bro-hl22w): the snooze that replaces
   *  the old held-forever claim. 0 = indefinite icebox, `bd undefer`
   *  is the only way back. */
  parkedWakeMin: number;
}

export const DEFAULT_LOOP_CONFIG: LoopConfig = {
  agent: '',
  provider: '',
  profile: '',
  model: '',
  everySec: 300,
  bootstrap: '',
  stallMin: 45,
  crashExitMs: 10_000,
  mergeTimeoutMin: 45,
  fixRounds: 3,
  autoMerge: false,
  maxItems: 0,
  maxOpen: 1,
  maxOpenTotal: 10,
  worktreeWarn: 40,
  worktreeMb: 400,
  diskMinSlots: 2,
  batch: 1,
  parallel: 1,
  batchMinPriority: 3,
  parkedKeep: 3,
  parkedTtlDays: 14,
  parkedWakeMin: 120,
};
