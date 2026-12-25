/**
 * ReviewFacade — the capability a review-host connector provides: PR/MR
 * state, review threads, checks, merge. Named by domain semantics —
 * threads, checks, mergeable — never vendor API names (no checkRuns,
 * graphql, or notes in the contract). GitHub implements it via `gh`,
 * GitLab via `glab` (MR discussions, pipelines, diff versions).
 */

/** A pull/merge request on a review host — `repo` is the host's project
 *  path: 'owner/name' on GitHub; GitLab nests ('group/sub/proj'). */
export interface PrTarget {
  repo: string;
  pr: number;
}

/** Merge routing evidence already observed while reading PR metadata. */
export interface MergeRoute {
  /** Base branch used for queue probing when the verdict is unknown. */
  base?: string;
  /** Whether the PR belongs to a host-managed stack. */
  stacked?: boolean;
  /** Whether the base branch requires the host merge queue. */
  queued?: boolean;
}

/** Normalized PR head state — vendor enums collapsed to uppercase. */
export interface PrMeta {
  state: string; // OPEN | MERGED | CLOSED
  isDraft: boolean;
  url: string;
  headSha: string;
  headRef: string;
  /** Target branch — stack sync reads it to decide whether a retarget
   *  is needed at all. */
  baseRef: string;
  mergeable: string; // MERGEABLE | CONFLICTING | UNKNOWN
  mergeState: string;
  /** Authenticated viewer login when the host can include it in the
   *  metadata probe. Absent means callers must use their actor probe. */
  viewerLogin?: string;
  /** Head SHAs covered by submitted reviews when the metadata probe can
   *  include the complete first page. Absent means callers must use the
   *  dedicated review-history probe. */
  reviewedShas?: string[];
  /** PR labels when the metadata probe can include the complete first
   *  page. Absent means callers must use the dedicated label probe. */
  labels?: string[];
  /** Merge-route evidence included in the metadata probe when the host
   *  exposes it there; absent callers must use the facade's probe. */
  mergeRoute?: MergeRoute;
  /** Complete first-page review-thread evidence included in the metadata
   *  probe. Absent means callers must use the dedicated thread probe;
   *  an empty array is complete empty evidence, not a sentinel. */
  threads?: ReviewThread[];
  /** Complete changed-path evidence included in the metadata probe.
   *  Absent means callers must use the dedicated file probe — in
   *  particular when a rename needs the old path the GraphQL file row
   *  cannot carry. */
  files?: string[];
  /** Complete PR check-rollup evidence included in the metadata probe,
   *  normalized to the same rows `checks(target, false)` returns.
   *  Absent means callers must use the dedicated check probe. */
  checks?: CheckInfo[];
  /** The required subset of the same complete check-rollup evidence,
   *  normalized to the rows `checks(target, true)` returns. Absent means
   *  callers must use the dedicated required-check probe. */
  requiredChecks?: CheckInfo[];
  /** Host-side review verdict — 'APPROVED' | 'CHANGES_REQUESTED' |
   *  'REVIEW_REQUIRED' (raw host spelling). undefined when the facade
   *  can't say — an approval gate treats absent as "not approved",
   *  never as a pass (bro-3vy93). */
  reviewDecision?: string;
  /** Who landed the PR — the host's merge record. undefined when the
   *  host can't say (or the PR isn't merged): the ledger then has no
   *  actor to stand behind. */
  mergedBy?: string;
  /** The merge commit's sha — what actually landed on the base branch
   *  (the squashed commit for a squash merge). undefined when the PR
   *  isn't merged. */
  mergeSha?: string;
}

/** One status check on the PR head — name + settled verdict. */
export interface CheckInfo {
  name: string;
  state: string;
  /** Rollup bucket — pass | fail | pending | skipping | cancel. */
  bucket: string;
  /** The reporting app's identity as the host names it (GitHub: the
   *  check-run app's integration id as a string). Absent when the host
   *  cannot attribute the report — a legacy commit status carries no
   *  app identity. Tree-identical evidence inheritance scopes on it:
   *  a ruleset-pinned required check never inherits a row another app
   *  (or no attributable app) reported. */
  app?: string;
}

/** One required status check as the host's ruleset declares it — the
 *  context name plus the integration pinned to report it. `app` absent
 *  means the ruleset accepts the context from any source. */
export interface RequiredCheckSpec {
  name: string;
  app?: string;
}

/** One ruleset read: the required contexts AND their app pins derived
 *  from the same applicable-rulesets snapshot (bro-3ski8). Reading both
 *  from one fetch keeps the evidence poll's API cost flat and rules out
 *  the two-fetch race where the contexts and the pins observe different
 *  PR bases. */
export interface RequiredCheckSnapshot {
  contexts: string[];
  specs: RequiredCheckSpec[];
}

export interface ReviewComment {
  author: string;
  bot: boolean;
  path: string | null;
  line: number | null;
  body: string;
  createdAt: string;
}

/** One top-level PR/MR note — issue/MR commentary that is NOT a
 *  resolvable review thread. Advisory bots commonly report verdicts in
 *  this channel, so act reads it beside threads without changing thread
 *  semantics. `id` is the host's note/comment id; `bot` is host metadata
 *  when available, otherwise the connector's bot-name heuristic. */
export interface ReviewNote {
  id: string;
  author: string;
  bot: boolean;
  body: string;
  createdAt: string;
  updatedAt?: string;
  url?: string;
}

/** The human-approval probe's answer (bro-3vy93). `approved` is the
 *  gate input; `reason` is the one-line 'why not' the blocker names —
 *  'changes requested by <login>', 'bot-only approvals', 'approval
 *  predates the head', 'unanswerable'. Point-in-time by nature: a
 *  review revocation on an unchanged head between this probe and the
 *  merge call can't be pinned client-side — the atomic boundary is the
 *  host's required-reviews rule (branch protection / merge queue).
 *  This gate is the pre-merge check, not a substitute for it. */
export interface ApprovalVerdict {
  approved: boolean;
  reason?: string;
  /** The head sha the verdict was evaluated against — the state fetch
   *  discards a verdict whose bound head differs from the metadata
   *  read's (a push mid-fetch means it answers a different question).
   *  Optional: a host without per-read head visibility leaves it
   *  unbound, and the host's own boundary applies (GitLab's
   *  reset-approvals-on-push rule). */
  headSha?: string;
  /** The host's aggregate approval verdict BEFORE the human/trust
   *  filter — one probe answers both the gate's `humanApproval` and
   *  the informational `reviewDecision` on hosts where they share an
   *  endpoint (GitLab approvals), so the fetch never pays for both. */
  hostApproved?: boolean;
}

/** Knobs the approval probe reads — `approvers` is the trusted-login
 *  allowlist (act.approvers): empty means any human actor counts. */
export interface ApprovalProbeOpts {
  approvers?: readonly string[];
}

/** A standing CHANGES_REQUESTED review — the host veto behind
 *  `reviewDecision=CHANGES_REQUESTED` (bro-n1foa). `id` is the host's
 *  opaque review node id — the dismissal handle. `stale` marks the
 *  dismissible case: at least one thread the review's comments reference
 *  exists and EVERY one is resolved AND outdated. Zero referenced
 *  threads is NOT stale — a body-only veto's objection can live in the
 *  review body with no thread anchor, and staleness needs positive
 *  evidence, never absence of it (dismissal is destructive-leaning). */
export interface VetoReview {
  /** The host's review node id — pass to `dismissReview` verbatim. */
  id: string;
  /** Reviewer login as the host reports it ('unknown' when the account
   *  is unattributable — the veto still stands on the host). */
  author: string;
  /** ISO timestamp the review was submitted — '' when unbound. */
  submittedAt: string;
  /** Head sha the review was submitted against — '' when the host
   *  can't bind it. */
  commitSha: string;
  /** Threads the review's comments reference — 0 means the veto
   *  carries no thread evidence (a body-only objection), which reads
   *  LIVE: no thread anchor is not proof the ask went stale. */
  threads: number;
  /** ≥1 referenced thread AND every one resolved AND outdated — the
   *  stale-review rule. Resolved-but-current does not count: a "won't
   *  fix" resolve on live code is not evidence the veto's ask went
   *  stale. */
  stale: boolean;
  /** The review's body text, verbatim — '' or absent when the host
   *  can't provide it. Thread refs only cover INLINE objections; a
   *  body-level ask ("also run a security audit") is invisible to the
   *  stale rule, so consumers surfacing a dismissal decision MUST show
   *  this — the human/agent dismissing is the decision point and needs
   *  the whole objection, not just its threaded half. */
  body?: string;
}

/** One review thread — `comment` is the thread's first comment (what
 *  consumers read); `comments` is the full ordered history, which the
 *  act gate needs to tell a thread that was resolved and then
 *  re-commented from one that was never touched. Hosts that cannot
 *  answer the history leave `comments` undefined rather than empty —
 *  "no history" and "no comments" are different facts. */
export interface ReviewThread {
  id: string;
  resolved: boolean;
  outdated: boolean;
  comment: ReviewComment | null;
  /** Every comment in the thread, oldest first. Undefined when the host
   *  does not expose the history. */
  comments?: ReviewComment[];
}

export type ReactionKind = '+1' | '-1' | 'thumbs_up' | 'thumbs_down' | 'eyes';

export interface ReactionResult {
  artifact: string;
  reaction: ReactionKind;
  removed: boolean;
  counts: Record<string, number>;
}

export interface MergedPr {
  number: number;
  mergedAt: string | null;
  updatedAt: string | null;
  author: string;
  labels: string[];
  /** Source branch + its tip sha at merge — cleanup maps branches it
   *  can retire onto these. */
  headRef: string;
  headSha: string;
  state?: string;
  closedAt?: string | null;
}

export interface MergedPrInfo {
  title: string;
  url: string;
  mergedAt: string | null;
  mergeSha: string;
  state?: string;
  closedAt?: string | null;
}

/** Everything a post-merge debt scan needs about one PR — meta + threads
 *  + labels + updatedAt observed at probe time. `scanMergedPrs` carries
 *  it in one bulk fetch so a repo-wide collect doesn't pay one serial
 *  round-trip per field per PR. */
export interface MergedPrScan {
  info: MergedPrInfo;
  threads: ReviewThread[];
  /** Labels + updatedAt at probe time — fresh enough for the labeling
   *  decision and to seed the processed cursor for PRs that get no
   *  label write. */
  labels: string[];
  updatedAt: string | null;
}

export interface ScanOpts {
  /** In-flight host-call ceiling — the connector picks a default. */
  concurrency?: number;
  /** Called as batches finish — (PRs probed so far, total). */
  onProgress?: (done: number, total: number) => void;
}

/** One review-thread write — the host-neutral shape a batching connector
 *  can fold into one host call. `reply` carries the body it posts;
 *  `resolve` only flips the thread's resolution state. */
export type ReviewThreadMutation =
  { action: 'reply'; threadId: string; body: string } | { action: 'resolve'; threadId: string };

/** One outcome per input mutation, at the same array index. Implementations
 *  must preserve per-mutation attribution: a failed batch member never
 *  erases the outcomes of its siblings. */
export type ReviewThreadMutationOutcome = { ok: true } | { ok: false; error: string };

/** One label write in `labelPrs` — add + remove on a single PR. */
export interface PrLabelOp {
  t: PrTarget;
  add: string[];
  remove: string[];
}

/** Selection for mergedPrs — `ids` present (even empty) is an explicit
 *  selection; unmerged ids are warned and skipped by the connector,
 *  not thrown. Duplicates collapse — each id yields at most one row.
 *  When every fetch fails the connector throws — a
 *  batch-wide outage is not a selection result. */
export interface MergedPrQuery {
  ids?: number[];
  author?: string;
  label?: string;
  limit?: number;
  /** List path only: merged at/after this ISO stamp, pushed into the
   *  host query so the `limit` cap can't crowd window-eligible PRs out
   *  behind post-merge updates (hosts cap by updated_at). The
   *  explicit-ids path ignores it — named PRs are the selection. A
   *  caller that needs a hard guarantee still filters the result. */
  mergedSince?: string;
  /** Terminal-state selection. List path: 'merged' (default) returns
   *  merged PRs, 'closed' returns closed-unmerged, 'all' returns both.
   *  Explicit-ids path: the ids are the selection — `state` only widens
   *  which terminal states are accepted: 'closed'/'all' admit
   *  closed-unmerged rows while the default keeps the merged-only
   *  contract for callers that mean "merged" (judge replay, cleanup). */
  state?: 'merged' | 'closed' | 'all';
}

/** A pull/merge request creation request — connector-neutral; `head`
 *  is the already-pushed branch on the target repo. */
export interface CreatePrInput {
  repo: string;
  head: string;
  title: string;
  body: string;
  base?: string;
  draft?: boolean;
}

export interface CreatedPr {
  pr: number;
  url: string;
}

export interface MergeOpts {
  method: 'squash' | 'merge' | 'rebase';
  /** Pin the merge to the sha the gate evaluated — a head that moved
   *  since fails closed instead of landing an unseen commit. */
  expectedHeadSha: string;
  deleteBranch?: boolean;
  admin?: boolean;
  /** Routing evidence from the just-evaluated gate snapshot. Supplying
   *  it avoids paying a second host probe for the same merge decision. */
  route?: MergeRoute;
  /** What a host policy refusal may do. 'arm' preserves the interactive
   *  `bro merge` fallback to host auto-merge; 'never' makes the refusal
   *  final for automation whose own gate must re-evaluate before any
   *  future landing. Absent reads as 'arm' for backward compatibility. */
  autoMerge?: 'arm' | 'never';
}

export interface EnqueueOpts {
  /** Checkout holding the PR head — checkout-bound queue CLIs
   *  (graphite `gt`) merge from the worktree, not the API. */
  dir?: string;
  /** The PR's head branch — the connector verifies the checkout is on
   *  it before running anything that merges "the current stack". */
  headRef?: string;
  /** The sha the gate evaluated — a head that moved since must refuse
   *  the signal rather than queue a commit the gate never saw. */
  expectedHeadSha?: string;
}

/** MergeQueueFacade — an external merge queue's capability: park a PR
 *  on the queue instead of direct-merging it. Opt-in by name only
 *  (`connectors.mergeQueue`) — a queue is never auto-detected, so a
 *  connector providing it must also be `optIn`. */
export interface MergeQueueFacade {
  /** Park the PR on the connector's queue. Returns 'merged' when the
   *  call landed the PR outright (a queue-less repo merges directly) —
   *  the honest answer from a state re-read, never a guess. Throws on
   *  refusal: a failed enqueue is a failed merge, never "maybe queued". */
  enqueue(t: PrTarget, opts?: EnqueueOpts): 'enqueued' | 'merged';
}

/** First host PR for a branch through the genuinely async facade twin.
 *  `undefined` means unverifiable — either the facade has no async edge
 *  or the host read failed; `null` means the host verified no open PR. */
export async function firstOpenPrForBranchAsync(
  host: ReviewFacade | undefined,
  branch: string
): Promise<number | null | undefined> {
  if (host?.prsForBranchAsync === undefined) return undefined;
  // the call itself is inside an async arrow: a connector whose edge is
  // not declared `async` can throw synchronously (before any promise
  // exists), and that throw must degrade to the same unverifiable
  // `undefined` as a rejection — never escape the probe as a hard error.
  const prs = await (async () => host.prsForBranchAsync?.(branch))().catch(() => undefined);
  if (prs === undefined) return undefined;
  return prs.length === 0 ? null : prs[0];
}

export interface ReviewFacade {
  /** Identity rules for references parsed from free text. Hosts may have
   *  case-insensitive URLs (GitHub) or case-sensitive project paths. */
  refIdentity?: {
    host: string;
    sameHost(left: string, right: string): boolean;
    sameRepo(left: string, right: string): boolean;
  };
  /** 'owner/repo' — from positional args or the bound dir's remote. */
  resolveRepo(positional?: string[]): string;
  /** Async twin — probe paths must not serialize behind a sync `gh`. */
  resolveRepoAsync?(positional?: string[]): Promise<string>;
  /** Clickable PR reference for user-facing output — vendor URL shape. */
  prLink(ownerRepo: string, pr: number): string;
  /** The PR for the bound dir's checked-out branch — null when the
   *  branch has none or the host is unreachable. */
  currentPr(): { pr: number; state: string; url: string } | null;
  currentPrAsync?(): Promise<{ pr: number; state: string; url: string } | null>;
  /** PR numbers whose head is this branch — the loop's "did the agent
   *  open one" probe. Default `open`; `all` adds merged/closed PRs in
   *  the host's listing order — stack sync needs them to see a member's
   *  merge land. */
  prsForBranch(branch: string, state?: 'open' | 'all'): number[];
  /** Async twin — probe paths must not serialize behind a sync host CLI.
   *  Optional while connector migration completes; probe callers that
   *  require non-blocking evidence must treat absence as unverifiable
   *  rather than wrap the sync method in a promise. */
  prsForBranchAsync?(branch: string, state?: 'open' | 'all'): Promise<number[]>;
  /** Every open PR on the repo — {pr, headRef} rows for one-call
   *  discovery (the watch gates tick wants the set, not N per-branch
   *  lookups), most recently updated first (act's no-target auto-resolve
   *  reads row 0 as "the current PR"). Optional — a host without it
   *  leaves callers on the prsForBranch scan. Connector-bounded (one
   *  listing page); a repo past the cap under-counts, never errors. */
  openPrs?(repo: string): { pr: number; headRef: string }[];
  /** Create a PR/MR for an already-pushed head branch. Implementations
   *  must be idempotent on `head` plus `base` when the caller names one:
   *  an open request for the same branch and target is found and returned,
   *  never duplicated, mutated, or confused with a same-head request
   *  against another base; multiple matches are ambiguous and fail loud.
   *  Optional — a host without PR creation leaves callers fail closed. */
  createPr?(input: CreatePrInput): CreatedPr;
  /** Close a PR/MR without merging it (orphan/reconcile cleanup).
   *  Optional — hosts without it report once and skip the action. */
  closePr?(t: PrTarget): void;
  /** A PR reference in free text (the host's own URL shape) → target —
   *  the prompt-submit probe's way to spot its PRs. Null when the text
   *  names none. */
  parsePrRef(text: string): PrTarget | null;

  /** Gate-polling digest — one cheap host call returning an opaque string
   *  that changes whenever any gate-relevant PR input changes (head sha,
   *  state, mergeability, review verdict, CI rollup, thread/comment
   *  activity). Optional: hosts without it leave digest-gated polling
   *  on the full-fetch path. The string is opaque — equality is the only
   *  contract, never structure. */
  prDigest?(t: PrTarget): string;
  prDigestAsync?(t: PrTarget): Promise<string>;
  prMeta(t: PrTarget): PrMeta;
  /** Async twins of the gate-path reads — sync spawnSync methods block
   *  the event loop AND every other probe's timeout timer when they run
   *  inside a hook sweep. Optional: `fetchPrActState` falls back to the
   *  sync method wrapped in a resolved Promise for hosts without them. */
  prMetaAsync?(t: PrTarget): Promise<PrMeta>;
  /** The host's review verdict when prMeta can't carry it — GitLab
   *  approvals live on a separate endpoint, so a lazy probe keeps the
   *  call off every poll. Optional — fetched only when a caller's
   *  gate needs it (act.requireApproval, bro-3vy93). */
  reviewDecision?(t: PrTarget): string | undefined;
  reviewDecisionAsync?(t: PrTarget): Promise<string | undefined>;
  /** 'a trusted human's approving review stands on the current head' —
   *  the verdict behind act.requireApproval. Latest decision review per
   *  reviewer: an approval counts only against the head being merged
   *  (bot approvals never count; `opts.approvers`, when non-empty,
   *  narrows "trusted" to those logins), and a standing
   *  CHANGES_REQUESTED vetoes regardless of which head it reviewed.
   *  `reason` names the refusal for the blocker text. Optional + lazy
   *  like reviewDecisionAsync — a host without the probe reads
   *  "unanswerable" → not approved (bro-3vy93). The #561 contract
   *  returned a bare boolean — the union keeps connectors on the old
   *  shape typechecking, and the fetch normalizes it away. */
  humanApproved?(t: PrTarget, opts?: ApprovalProbeOpts): ApprovalVerdict | boolean;
  humanApprovedAsync?(t: PrTarget, opts?: ApprovalProbeOpts): Promise<ApprovalVerdict | boolean>;
  /** The standing CHANGES_REQUESTED reviews on the PR — latest decision
   *  review per reviewer, each annotated with thread staleness (the
   *  dismissible set behind reviewDecision=CHANGES_REQUESTED,
   *  bro-n1foa). Optional + lazy like humanApproved: probed only when
   *  the gate sees the veto — every other read pays nothing. A host
   *  without the probe leaves the veto undifferentiated: the gate
   *  still blocks on reviewDecision, `act dismiss` reports the host
   *  unsupported. Fails closed — a truncated page throws, never a
   *  partial veto list. */
  vetoReviews?(t: PrTarget): Promise<VetoReview[]>;
  /** PR detail for harvest — throws when the PR isn't merged/closed in a
   *  harvestable state or a MERGED PR reports no mergedAt. */
  mergedPrInfo(t: PrTarget, mergeSha?: string): MergedPrInfo;
  mergedPrs(repo: string, q?: MergedPrQuery): MergedPr[];

  /** Bulk post-merge probe — meta + threads + labels + updatedAt for many
   *  PRs with bounded host calls. Optional fast-path: when absent (or a PR
   *  is missing from the map — a per-PR probe failure) callers fall back
   *  to the per-PR methods, so correctness never depends on the bulk path. */
  scanMergedPrs?(targets: PrTarget[], opts?: ScanOpts): Promise<Map<number, MergedPrScan>>;

  /** Bulk label write — each op adds + removes on one PR under bounded
   *  concurrency. Resolves to post-write `updatedAt` per applied PR for
   *  cursor bookkeeping (null when the host can't observe it); PRs absent
   *  from the map are failed writes. Optional — absent → per-PR
   *  addLabel/removeLabel + prUpdatedAt. */
  labelPrs?(ops: PrLabelOp[], opts?: { concurrency?: number }): Promise<Map<number, string | null>>;

  /** Paths this PR touches — the diff's file list. Optional — a host
   *  without the capability leaves callers treating the PR as unknown
   *  scope (never "docs-only"). */
  prFiles?(t: PrTarget): string[];

  checks(t: PrTarget, requiredOnly?: boolean): CheckInfo[];
  checksAsync?(t: PrTarget, requiredOnly?: boolean): Promise<CheckInfo[]>;
  /** Status-check contexts required by repository rulesets, including
   * contexts whose check-run never appeared on the head. Callers that
   * already read PR metadata may pass its base ref so the host facade
   * does not pay a duplicate metadata call. */
  requiredStatusChecks?(t: PrTarget, baseRef?: string): string[];
  requiredStatusChecksAsync?(t: PrTarget, baseRef?: string): Promise<string[]>;
  /** The ruleset's required status checks WITH the integration each
   *  context is pinned to (bro-3ski8) — the scoping key tree-identical
   *  evidence inheritance matches PR-head rows on. Optional: a host
   *  without it leaves inheritance matching name-only, the pre-scoping
   *  semantics. */
  requiredStatusCheckSpecs?(t: PrTarget): RequiredCheckSpec[];
  /** Both ruleset reads from ONE applicable-rulesets resolution — the
   *  host fetches the ruleset list and detail documents once and derives
   *  contexts and specs from that single snapshot. Preferred over the
   *  separate reads when present: half the API cost per evidence poll
   *  and no cross-read race on the PR base. */
  requiredCheckSnapshot?(t: PrTarget): RequiredCheckSnapshot;
  /** Every check reported on one commit — check-runs plus legacy
   *  commit statuses — as CheckInfo rows (BRO-21 post-merge evidence).
   *  Optional — a host without it leaves the evidence engine
   *  `unverifiable`, never green. Throws when the host cannot be read. */
  commitChecks?(repo: string, sha: string): CheckInfo[];
  /** The git tree sha one commit carries — the content address behind
   *  BRO-21 tree-identical evidence inheritance. Optional: a host that
   *  cannot answer leaves inheritance dark and the evidence semantics
   *  unchanged. Throws when the host cannot be read. */
  commitTree?(repo: string, sha: string): string | undefined;
  /** The committer timestamp one commit carries — the head-scope clock
   *  for top-level notes. Optional: without it note scoping falls back
   *  to SHA mentions and explicit caller-provided timing evidence. */
  commitTime?(repo: string, sha: string): string | undefined;
  commitTimeAsync?(repo: string, sha: string): Promise<string | undefined>;
  /** Check name → failure-annotation count at a head sha. `null` means
   *  the run exists but its annotations could not be fetched — a caller
   *  that gates on findings must count it as unknown, not zero. An
   *  absent key means the check has no annotations endpoint at all.
   *  `names`, when given, is the set of check names the caller will read —
   *  a connector may skip fetching the rest (per-run fetches are a
   *  subprocess each, so an unfiltered scan fans out badly). */
  checkAnnotations(
    repo: string,
    headSha: string,
    names?: ReadonlySet<string>
  ): Map<string, number | null>;
  checkAnnotationsAsync?(
    repo: string,
    headSha: string,
    names?: ReadonlySet<string>
  ): Promise<Map<string, number | null>>;
  /** Distinct reviewed head SHAs — pushes that entered the review loop. */
  reviewedShas(t: PrTarget): string[];
  reviewedShasAsync?(t: PrTarget): Promise<string[]>;
  /** prFiles async twin — docsOnlyPr awaits it on the gate path. */
  prFilesAsync?(t: PrTarget): Promise<string[]>;

  reviewThreads(t: PrTarget): Promise<ReviewThread[]>;
  /** Top-level PR/MR notes — GitHub issue comments and GitLab
   *  individual/unresolvable non-system notes. Optional because some
   *  hosts or test doubles cannot expose them; GitHub and GitLab both
   *  implement it. The read is evidence-only and MUST NOT alter what
   *  `reviewThreads` counts as resolvable. */
  reviewNotes?(t: PrTarget): Promise<ReviewNote[]>;
  /** Apply or remove a host reaction. A PR target reacts to the PR itself;
   * a host-native node id reacts to that review artifact. */
  react?(target: PrTarget | string, reaction: ReactionKind, remove?: boolean): ReactionResult;
  resolveThread(id: string, unresolve?: boolean): void;
  replyThread(id: string, body: string): void;
  /** Apply many thread writes with one outcome per input index. Optional
   *  fast path — a connector may fold the writes into fewer host calls;
   *  callers fall back to resolveThread/replyThread when absent. */
  applyThreadMutations?(mutations: readonly ReviewThreadMutation[]): ReviewThreadMutationOutcome[];
  /** Dismiss a review — clears its standing verdict on the host so
   *  reviewDecision can move (the GitHub `dismissPullRequestReview`
   *  mutation; `reviewId` is the VetoReview.id the probe reported).
   *  `message` is the dismissal note the host records — REQUIRED by
   *  the host contract, so callers always pass one. Optional — a host
   *  without review dismissal can't clear vetoes programmatically. */
  dismissReview?(t: PrTarget, reviewId: string, message: string): void;

  labels(t: PrTarget): string[];
  prUpdatedAt(t: PrTarget): string | null;
  /** The PR body — the `<!-- bro: {...} -->` provenance trailer rides
   *  it (spec specs/bro-c650l.md). Optional pair: a host without body
   *  access leaves the trailer unstamped — labels alone still mark
   *  ownership. */
  prBody?(t: PrTarget): string;
  updatePrBody?(t: PrTarget, body: string): void;
  /** Idempotent — creates or updates the label in place. */
  createLabel(repo: string, name: string, color: string): void;
  addLabel(t: PrTarget, label: string): void;
  /** Ensure-absent — removing a label the PR doesn't carry is a no-op. */
  removeLabel(t: PrTarget, label: string): void;

  /** Wire the PR's auto-close onto tracker items — the host's closing
   *  keyword joined into the body, idempotent per ref ('Fixes #42' on
   *  github). refs are tracker-native item ids as the tasks facade
   *  reports them. Optional — a host without body edits can't wire
   *  auto-close; callers treat absence as "items stamped, links
   *  skipped". */
  linkCloses?(t: PrTarget, refs: string[]): void;

  /** Retarget the PR's base branch (stack sync's half of a rebase — the
   *  branch moves locally, the PR's declared base moves here). False
   *  when the host refuses. Optional — a host without the capability
   *  leaves sync reporting the PR as un-retargetable. */
  retargetPr?(t: PrTarget, base: string): boolean;
  /** The host's "update branch" — merge base into head, pinned to the
   *  seen sha. False when the host refuses (conflict, moved head,
   *  permissions) — the caller treats that as settled. */
  updateBranch(t: PrTarget, expectedHeadSha: string): boolean;
  /** Merge + authoritative verify — returns the post-merge state so a
   *  merge-queue hold surfaces as a non-'MERGED' state to the caller.
   *  Repeating the same pinned request must join/resume the host's
   *  pending landing or fail honestly, never submit a second independent
   *  landing. */
  mergePr(t: PrTarget, opts: MergeOpts): string;
}
