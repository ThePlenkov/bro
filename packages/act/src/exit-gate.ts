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

export function evaluateExitGate(
  state: PrActState,
  opts?: { requireApproval?: boolean }
): ExitGate {
  // the gate guards an open PR's merge readiness — on a merged/closed PR
  // stale pending statuses (e.g. a reviewer that never finished) are
  // noise, not blockers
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
    // advisory-check alerts are a report, not a gate — a silent reviewer
    // must surface everywhere the verdict does without ever blocking it
    alerts: state.alerts,
    // reopened threads DO block — the count rides along for the report
    reopened_threads: reopenedThreadsOf(state).length,
  };
  if (state.state !== 'OPEN') {
    return { ok: true, blockers: [], ...base };
  }
  const blockers: string[] = [];
  if (state.openThreads > 0) {
    blockers.push(threadsBlocker(state));
  }
  if (state.ciPending > 0) {
    blockers.push(`${state.ciPending} pending check(s)`);
  }
  if (state.ciFailing > 0) {
    blockers.push(`${state.ciFailing} failing check(s)`);
  }
  for (const context of state.requiredChecksMissing ?? []) {
    blockers.push(`required status check "${context}" is missing from the head`);
  }
  if (state.reviewersPending > 0) {
    blockers.push(`${state.reviewersPending} AI reviewer(s) still running — recheck`);
  }
  // a *failed* reviewer check is infrastructure (crash/quota/service
  // outage) — the reviewer's actual findings arrive as threads, which DO
  // block above. reviewersFailing stays in the report for visibility but
  // never holds the gate; pending reviewers still wait since they may
  // post findings.
  if (state.sastPending > 0) {
    blockers.push(`${state.sastPending} SAST finding(s)`);
  }
  if (state.sastUnknown > 0) {
    blockers.push(`${state.sastUnknown} SAST check(s) with unknown annotation status`);
  }
  // The reopened-thread cycle-guard rides the report (see
  // reopenedBlockers) — it blocks, and its lines are part of blockers
  blockers.push(...reopenedBlockers(state));
  if (state.mergeable === 'CONFLICTING') {
    blockers.push('merge conflicts');
  }
  if (state.mergeable === 'UNKNOWN') {
    blockers.push('mergeability still computing — recheck');
  }
  // BEHIND means the merge can't proceed without an update; BLOCKED is not
  // listed — required-review blocks are intentionally bypassed via --admin,
  // and UNSTABLE overlaps the all-checks ci_pending count
  if (state.mergeState === 'BEHIND') {
    blockers.push('branch is behind the base — update it');
  }
  if (state.isDraft) {
    blockers.push('PR is a draft');
  }
  // reviewDecision is a third axis beside threads and checks: a
  // standing CHANGES_REQUESTED vetoes the merge on the host even when
  // every thread resolved (bro-n1foa — #931 refused with
  // open_threads=0). A review whose threads all resolved+outdated is
  // stale and dismissible (`bro act dismiss`); anything else waits on
  // the reviewer's re-review.
  if (state.reviewDecision === 'CHANGES_REQUESTED') {
    blockers.push(changesRequestedBlocker(state));
  }
  // act.requireApproval — the hostile-input hardening: agent output
  // never auto-lands without a trusted human's approving review on the
  // CURRENT head (latest review per reviewer; a standing
  // CHANGES_REQUESTED vetoes — bro-3vy93 round 2). The flag is a
  // gate-time option, not cached state — a stale cached `false` must
  // never slip the check (state.ts usable() re-fetches entries that
  // predate the probe). An unanswerable probe reads as "not approved"
  // — never a pass.
  if (opts?.requireApproval === true && state.humanApproval !== true) {
    blockers.push(
      `no trusted human approval on the current head — act.requireApproval ` +
        `requires a human's approving review on the latest head ` +
        `(${approvalReason(state)})`
    );
  }
  return { ok: blockers.length === 0, blockers, ...base };
}
