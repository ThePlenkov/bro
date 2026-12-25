/**
 * act domain types — the open-PR review loop. Ported from the act skill's
 * pr-state.ts, same semantics minus the shell plumbing.
 */
import type { CheckInfo, MergeRoute, ReviewThread, VetoReview } from '@broject/core';
import type { NoteReviewerState } from './notes.ts';
import type { ReopenedThread } from './reopened.ts';

export type { CheckInfo as PrCheck };

export interface PrActState {
  pr: number;
  url: string;
  headSha: string;
  headRef: string;
  state: string;
  isDraft: boolean;
  mergeable: string;
  mergeState: string;
  /** Merge-route evidence observed in the same metadata snapshot when
   *  the facade can provide it. */
  mergeRoute?: MergeRoute;
  openThreads: number;
  threads: ReviewThread[];
  /** Threads that were resolved in the previous observation and are open
   *  again now — the act loop's reopened-thread cycle-guard. Empty when
   *  there is no previous observation (fail-open). */
  reopenedThreads: ReopenedThread[];
  /** Non-reviewer checks still running/queued — all checks, not just required. */
  ciPending: number;
  /** Non-reviewer checks settled red (failure/cancelled/timed out). */
  ciFailing: number;
  /** AI reviewer checks still running — they may yet open threads. */
  reviewersPending: number;
  /** AI reviewer checks that failed — the review may never have run. */
  reviewersFailing: number;
  /** SAST check runs with failure-level annotations. */
  sastPending: number;
  /** SAST checks whose annotations could not be fetched. */
  sastUnknown: number;
  /** Pushes made after the first review comment landed — the act loop's
   *  round counter. */
  fixRounds: number;
  /** The effective round cap — when fixRounds exceeds this, open threads
   *  must defer to debt beads instead of another inline-fix round.
   *  0 = unbounded. Usually act.maxRounds; on a docs-only PR the tighter
   *  of it and act.docsMaxRounds. */
  maxRounds: number;
  /** Every file the PR touches matches act.docsPaths — the signal that
   *  swapped in the tighter round cap. Probed only while threads are
   *  open (the cap's sole consumer): false means "not docs-only OR not
   *  probed". */
  docsOnly: boolean;
  /** Conditional-ignore alerts — advisory checks (act.ignoreChecks)
   *  that are failing without having earned the quiet ignore (repeated
   *  failure + fresh thread activity). The silent-reviewer signal:
   *  visible, never blocking. */
  alerts: string[];
  /** Ruleset-required contexts absent from the head's check rollup. */
  requiredChecksMissing?: string[];
  /** Head-scoped top-level notes authored by configured watched
   *  reviewers. Absent when act.noteReviewers is empty or the host has
   *  no notes capability — the signal is opt-in, never default cost. */
  notesOnHead?: number;
  /** False when missing commit/comment clock evidence made head scoping
   *  fail open. Surfaced so a count is never over-sold as precise. */
  notesHeadScoped?: boolean;
  /** Latest-note evidence per configured watched reviewer. */
  noteReviewers?: NoteReviewerState[];
  /** Cache provenance for the note-reviewer configuration fingerprint. */
  noteProbeKey?: string;
  /** Host review verdict ('APPROVED' etc.) — undefined when the facade
   *  can't say. Probed lazily via the facade's optional reviewDecision
   *  when meta doesn't carry it (GitLab approvals are a second call). */
  reviewDecision?: string;
  /** The standing CHANGES_REQUESTED reviews with thread staleness —
   *  the dismissible set behind a veto (bro-n1foa). Probed lazily via
   *  the facade's optional vetoReviews ONLY when reviewDecision reads
   *  CHANGES_REQUESTED: undefined means "no veto standing, the probe
   *  didn't run, or the host can't enumerate" — the gate blocks on
   *  reviewDecision regardless and only loses the enumeration detail. */
  vetoReviews?: VetoReview[];
  /** Who landed the PR — the host's merge record (GitHub's
   *  `mergedBy.login`). undefined when the host can't say (or the PR
   *  isn't merged): the landed verdict then names the landing without
   *  naming an actor — never a guess. */
  mergedBy?: string;
  /** Labels batched into the metadata probe when complete. Absent means
   *  callers must use the host's dedicated label probe. */
  labels?: string[];
  /** The merge commit sha the host recorded (the squash/merge/queue
   *  commit on the base branch). undefined while open or when the host
   *  cannot say — landed evidence may never invent it. */
  mergeSha?: string;
  /** 'a trusted human's approving review stands on the current head' —
   *  the probe behind act.requireApproval. Latest decision review per
   *  reviewer: head-bound approval, bots excluded, standing
   *  CHANGES_REQUESTED vetoed upstream. Probed lazily via the facade's
   *  optional humanApproved — undefined = unanswerable, which the
   *  gate reads as "not approved" (bro-3vy93). Data, not policy —
   *  the requireApproval flag itself lives on the gate call so a
   *  cached state can never smuggle a stale option through. */
  humanApproval?: boolean;
  /** The probe's one-line 'why not' — 'changes requested by …',
   *  'approval predates the head', 'bot-only', 'outside act.approvers'.
   *  Undefined when the verdict is true or unanswerable. */
  humanApprovalReason?: string;
  /** The allowlist the verdict was probed under — cache/dedup paths
   *  compare it against the caller's act.approvers so a verdict probed
   *  under a different trust set never serves a stricter caller. */
  humanApprovalApprovers?: string[];
  /** The head the verdict was evaluated against — when set it must
   *  equal headSha; a mismatch means the verdict answers a different
   *  head's question (a mid-fetch push) and never serves. */
  humanApprovalHeadSha?: string;
  /** The probe generation that produced the verdict — cached entries
   *  written by a different APPROVAL_PROBE_VERSION answered a different
   *  question and never serve. */
  humanApprovalProbe?: string;
}

export interface ExitGate {
  ok: boolean;
  blockers: string[];
  open_threads: number;
  ci_pending: number;
  ci_failing: number;
  reviewers_pending: number;
  reviewers_failing: number;
  sast_pending: number;
  sast_unknown: number;
  is_draft: boolean;
  fix_rounds: number;
  max_rounds: number;
  docs_only: boolean;
  /** The PR is conflicted: no pull_request CI will fire until the head
   *  is rebased/updated. Surfaced as a first-class verdict row because
   *  otherwise the gate reads as ordinary pending forever. */
  rebase_needed: boolean;
  /** Advisory-check alerts — see PrActState.alerts. Surfaced for
   *  visibility; never part of `blockers`. */
  alerts: string[];
  /** Reopened threads — see PrActState.reopenedThreads. These DO block;
   *  the count is here for the report. */
  reopened_threads: number;
  /** Watched top-level notes on the current head — present only when
   *  act.noteReviewers configures the read. Advisory by default; a
   *  matching blockPattern adds a blocker. */
  notes_on_head?: number;
}
