/**
 * Exit gate — the act loop's "can I stop?" as code instead of prompt text.
 * ok=false carries named blockers so an agent loop can decide, not guess.
 */
import type { ExitGate, PrActState } from './types.ts';
import type { ReopenedThread } from './reopened.ts';

/** Thread blocker text — the cap-hit variant mandates debt-defer, the
 *  plain one just counts. */
function threadsBlocker(state: PrActState): string {
  if (state.maxRounds > 0 && state.fixRounds > state.maxRounds) {
    // bound the act loop: past the round cap, remaining threads defer to
    // debt beads (reply + resolve) instead of another inline-fix push
    return (
      `fix-round cap hit (${state.fixRounds}>${state.maxRounds}` +
      `${state.docsOnly ? ', docs-only PR' : ''}) — ` +
      `defer the ${state.openThreads} remaining thread(s) to debt beads and resolve, do not fix inline`
    );
  }
  return `${state.openThreads} unresolved review thread(s)`;
}

/** The reopened threads on a state — tolerant of a record written
 *  by an older bro, which has no such field. */
function reopenedThreadsOf(state: PrActState): ReopenedThread[] {
  const threads: unknown = state.reopenedThreads;
  return Array.isArray(threads) ? threads : [];
}

/** The reopened-thread cycle-guard report lines — extracted so the
 *  gate function stays under the cognitive-complexity ceiling. */
function reopenedBlockers(state: PrActState): string[] {
  const out: string[] = [];
  // a thread that was resolved and then commented on again: the earlier
  // resolution was wrong, and a blind re-resolve hides that — the user
  // confirms instead
  for (const t of reopenedThreadsOf(state)) {
    out.push(`reopened thread ${t.id} — resolved before, commented on again by ${t.author}`);
  }
  return out;
}

/** Why the approval probe failed — a ternary the gate need not own. */
function approvalReason(state: PrActState): string {
  if (state.humanApproval === false) {
    return state.humanApprovalReason ?? 'not approved';
  }
  return 'approval probe unanswerable';
}

/** The CHANGES_REQUESTED blocker — names the stale/live veto split
 *  when the probe enumerated it (bro-n1foa): a stale veto is one
 *  `bro act dismiss` away from clearing, a live one waits on
 *  re-review. An unenumerated veto (probe absent, failed, or the host
 *  can't say) keeps the generic wording — the block itself never
 *  depended on the enumeration. */
function changesRequestedBlocker(state: PrActState): string {
  const vetoes = state.vetoReviews;
  if (vetoes === undefined || vetoes.length === 0) {
    return (
      'reviewDecision=CHANGES_REQUESTED — a reviewer veto stands; ' +
      'dismiss a stale review or wait for re-review'
    );
  }
  const stale = vetoes.filter(v => v.stale);
  const live = vetoes.filter(v => !v.stale);
  const parts: string[] = [];
  if (stale.length > 0) {
    parts.push(
      `${stale.length} stale veto(s) by ${stale.map(v => v.author).join(', ')} — ` +
        `\`bro act dismiss ${state.pr}\` clears them`
    );
  }
  if (live.length > 0) {
    parts.push(
      `${live.length} live veto(s) by ${live.map(v => v.author).join(', ')} — wait for re-review`
    );
  }
  return `reviewDecision=CHANGES_REQUESTED — ${parts.join('; ')}`;
}

/** The conflict verdict behind rebase_needed. GitHub names the same fact
 *  either mergeable=CONFLICTING or mergeStateStatus=DIRTY (and some host
 *  surfaces collapse it into a dirty mergeable); once any one is visible,
 *  the PR is settled as conflicted even when mergeable itself is still
 *  UNKNOWN — pull_request CI will never fire on that head. */
export function rebaseNeeded(state: PrActState): boolean {
  return (
    state.mergeable === 'CONFLICTING' || state.mergeable === 'DIRTY' || state.mergeState === 'DIRTY'
  );
}

/** Threads, checks, and ruleset-required contexts — the first blocker
 *  group, in report order. */
function threadAndCiBlockers(state: PrActState): string[] {
  const out: string[] = [];
  if (state.openThreads > 0) {
    out.push(threadsBlocker(state));
  }
  if (state.ciPending > 0) {
    out.push(`${state.ciPending} pending check(s)`);
  }
  if (state.ciFailing > 0) {
    out.push(`${state.ciFailing} failing check(s)`);
  }
  for (const context of state.requiredChecksMissing ?? []) {
    out.push(`required status check "${context}" is missing from the head`);
  }
  return out;
}

/** Reviewer/SAST infrastructure blockers. A *failed* reviewer check is
 *  infrastructure (crash/quota/service outage) — the reviewer's actual
 *  findings arrive as threads, which DO block above. reviewersFailing
 *  stays in the report for visibility but never holds the gate; pending
 *  reviewers still wait since they may post findings. */
function reviewerAndSastBlockers(state: PrActState): string[] {
  const out: string[] = [];
  if (state.reviewersPending > 0) {
    out.push(`${state.reviewersPending} AI reviewer(s) still running — recheck`);
  }
  if (state.sastPending > 0) {
    out.push(`${state.sastPending} SAST finding(s)`);
  }
  if (state.sastUnknown > 0) {
    out.push(`${state.sastUnknown} SAST check(s) with unknown annotation status`);
  }
  return out;
}

/** Watched-note blockers. Advisory visibility never gates; a configured
 *  blockPattern is the operator's opt-in machine-verdict rule. An invalid
 *  pattern blocks as a configuration defect because silently ignoring it
 *  would weaken a gate the project explicitly declared. */
function noteBlockers(state: PrActState): string[] {
  const out: string[] = [];
  for (const reviewer of state.noteReviewers ?? []) {
    if (reviewer.invalidPattern !== undefined) {
      const diagnosis =
        reviewer.blockPattern === undefined
          ? reviewer.invalidPattern
          : `invalid blockPattern — ${reviewer.invalidPattern}`;
      out.push(`note reviewer "${reviewer.author}" ${diagnosis} — fix act.noteReviewers`);
      continue;
    }
    if (reviewer.matched && reviewer.blockPattern !== undefined) {
      out.push(
        `note reviewer "${reviewer.author}" latest head note matches blockPattern ` +
          `/${reviewer.blockPattern}/ — read \`bro act notes ${state.pr} --since-head\``
      );
    }
  }
  return out;
}

/** Merge-shape blockers. BEHIND means the merge can't proceed without an
 *  update; BLOCKED is not listed — required-review blocks are intentionally
 *  bypassed via --admin, and UNSTABLE overlaps the all-checks ci_pending
 *  count. When the rebase verdict stands, the behind-line is suppressed:
 *  updating the branch can't cure conflicts, so the rebase is the only
 *  actionable verdict (GitHub's mergeStateStatus is a single enum, but a
 *  synthesized or non-GitHub state can carry both signals). */
function mergeReadinessBlockers(state: PrActState, rebase: boolean): string[] {
  const out: string[] = [];
  if (rebase) {
    out.push('rebase needed — CI will never run while the PR has merge conflicts');
  }
  if (state.mergeable === 'UNKNOWN' && !rebase) {
    out.push('mergeability still computing — recheck');
  }
  if (state.mergeState === 'BEHIND' && !rebase) {
    out.push('branch is behind the base — update it');
  }
  if (state.isDraft) {
    out.push('PR is a draft');
  }
  return out;
}

/** reviewDecision is a third axis beside threads and checks: a standing
 *  CHANGES_REQUESTED vetoes the merge on the host even when every thread
 *  resolved (bro-n1foa — #931 refused with open_threads=0). */
function reviewDecisionBlockers(state: PrActState): string[] {
  if (state.reviewDecision !== 'CHANGES_REQUESTED') {
    return [];
  }
  return [changesRequestedBlocker(state)];
}

/** act.requireApproval — the hostile-input hardening: agent output never
 *  auto-lands without a trusted human's approving review on the CURRENT
 *  head (latest review per reviewer; a standing CHANGES_REQUESTED vetoes —
 *  bro-3vy93 round 2). The flag is a gate-time option, not cached state —
 *  a stale cached `false` must never slip the check (state.ts usable()
 *  re-fetches entries that predate the probe). An unanswerable probe reads
 *  as "not approved" — never a pass. */
function approvalBlockers(state: PrActState, opts?: { requireApproval?: boolean }): string[] {
  if (opts?.requireApproval !== true || state.humanApproval === true) {
    return [];
  }
  return [
    `no trusted human approval on the current head — act.requireApproval ` +
      `requires a human's approving review on the latest head ` +
      `(${approvalReason(state)})`,
  ];
}

/** All blockers for an open PR, in the exact report order the status
 *  surface contracts quote. */
function openPrBlockers(
  state: PrActState,
  rebase: boolean,
  opts?: { requireApproval?: boolean }
): string[] {
  return [
    ...threadAndCiBlockers(state),
    ...reviewerAndSastBlockers(state),
    ...noteBlockers(state),
    // The reopened-thread cycle-guard rides the report (see
    // reopenedBlockers) — it blocks, and its lines are part of blockers
    ...reopenedBlockers(state),
    ...mergeReadinessBlockers(state, rebase),
    ...reviewDecisionBlockers(state),
    ...approvalBlockers(state, opts),
  ];
}

export function evaluateExitGate(
  state: PrActState,
  opts?: { requireApproval?: boolean }
): ExitGate {
  // the gate guards an open PR's merge readiness — on a merged/closed PR
  // stale pending statuses (e.g. a reviewer that never finished) are
  // noise, not blockers
  const rebase = rebaseNeeded(state);
  const base = {
    open_threads: state.openThreads,
    ci_pending: state.ciPending,
    ci_failing: state.ciFailing,
    reviewers_pending: state.reviewersPending,
    reviewers_failing: state.reviewersFailing,
    sast_pending: state.sastPending,
    sast_unknown: state.sastUnknown,
    is_draft: state.isDraft,
    fix_rounds: state.fixRounds,
    max_rounds: state.maxRounds,
    docs_only: state.docsOnly,
    rebase_needed: rebase,
    // advisory-check alerts are a report, not a gate — a silent reviewer
    // must surface everywhere the verdict does without ever blocking it
    alerts: state.alerts,
    // reopened threads DO block — the count rides along for the report
    reopened_threads: reopenedThreadsOf(state).length,
    // absent when act.noteReviewers is unconfigured — JSON omits the key,
    // which keeps the default status contract byte-compatible
    notes_on_head: state.notesOnHead,
  };
  if (state.state !== 'OPEN') {
    return { ok: true, blockers: [], ...base };
  }
  const blockers = openPrBlockers(state, rebase, opts);
  return { ok: blockers.length === 0, blockers, ...base };
}
