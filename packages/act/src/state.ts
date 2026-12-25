/**
 * Open-PR state for the act loop — threads + checks + mergeability
 * aggregated into the PrActState the exit gate reads. Domain rules only;
 * every host call goes through the injected ReviewFacade.
 */
import {
  DEFAULT_CONFIG,
  DEFAULT_IGNORE_CONSECUTIVE_FAILURES,
  DEFAULT_IGNORE_THREAD_WINDOW_DAYS,
  isDevinGhQuotaError,
} from '@broject/core';
import type {
  ApprovalProbeOpts,
  ApprovalVerdict,
  CheckInfo,
  IgnoreCheckEntry,
  IgnoreCheckRule,
  NoteReviewerConfig,
  PrMeta,
  PrTarget,
  ReviewFacade,
  ReviewThread,
  VetoReview,
} from '@broject/core';
import type { CheckHistory } from './check-history.ts';
import { docsOnlyPr, effectiveMaxRounds } from './docs.ts';
import { applyBotPatterns, summarizeWatchedNotes } from './notes.ts';
import type { PrStateCache } from './state-cache.ts';
import { detectReopenedThreads } from './reopened.ts';
import type { ResolveLedger } from './resolve-log.ts';
import type { PrActState } from './types.ts';

// Word boundaries: a check merely *containing* "kilo"/"gemini" (e.g.
// "kilometer-tests") is not an AI reviewer.
const AI_REVIEWER_RE =
  /\b(cubic|code\s*rabbit|amazon\s*q|qodo|chatgpt\s*codex|gemini|kilo|kody|codeant|devin\s*review)\b/i;

/** Static-scanner check-name stems — the must-fix set BY DEFAULT. A
 *  scanner's failed job or error annotation is a real project finding,
 *  not reviewer flake — the proof-of-life model does not apply to it.
 *  An explicit act.ignoreChecks entry overrides this default (the
 *  operator named the scanner advisory; advisoryFilter's rule lookup
 *  runs first for exactly that reason). */
const SAST_NAMES = [
  'sonarcloud',
  'sonarqube',
  'codacy',
  'codescene',
  'codeclimate',
  'codefactor',
  'deepsource',
  'codeql',
  'semgrep',
  'opengrep',
  'trivy',
  'snyk',
  'skillspector',
  'gitguardian',
  'checkov',
  'kics',
  'tfsec',
  'gitleaks',
];

export function isSast(name: string): boolean {
  const lower = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SAST_NAMES.some(s => lower.includes(s));
}

/** A check name, normalized for matching: case-folded, every run of
 *  non-alphanumerics collapsed to one space. 'act-gate', 'Act Gate' and
 *  'act_gate' are the same name — a self-check setting that missed its
 *  own check would restore the deadlock it exists to prevent. */
function normalizeCheckName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// SKIPPED means the run never produced output — every other conclusion
// (SUCCESS, NEUTRAL included) can still carry failure-level annotations
const isLiveSast = (c: CheckInfo): boolean => isSast(c.name) && c.state !== 'SKIPPED';

/** The gate's ci set — non-reviewer checks that aren't pass/skipped/
 *  neutral. Exported so drive's CI-fail fixer names exactly the checks
 *  the gate counted (a second classifier would rot). Feed it the
 *  post-ignore list — advisory checks never gate. */
export function gatedCiChecks(checks: CheckInfo[]): CheckInfo[] {
  return checks.filter(
    c =>
      c.bucket !== 'pass' &&
      c.state !== 'SKIPPED' &&
      c.state !== 'NEUTRAL' &&
      !AI_REVIEWER_RE.test(c.name)
  );
}

/** The ci_failing set — gatedCi that settled red. */
export function failingCiChecks(checks: CheckInfo[]): CheckInfo[] {
  return gatedCiChecks(checks).filter(c => c.bucket === 'fail');
}

/** Non-skipped SAST checks — the annotation-inspection set the gate
 *  reads, green and NEUTRAL runs included (a SUCCESS or NEUTRAL
 *  conclusion can still carry failure-level annotations). */
export function liveSastChecks(checks: CheckInfo[]): CheckInfo[] {
  return checks.filter(isLiveSast);
}

function countFindings(
  checks: CheckInfo[],
  annotations: Map<string, number | null>,
  requiredNames: Set<string>,
  out: { pending: number; unknown: number }
): void {
  for (const check of checks) {
    const count = annotations.get(check.name);
    if (count === undefined) {
      continue;
    }
    if (count === null) {
      if (requiredNames.has(check.name)) {
        out.unknown += 1;
      }
    } else {
      out.pending += count;
    }
  }
}

/** Failure-level SAST annotations → gate counts. A `null` annotation
 *  value means the run's annotations could not be fetched — unknown,
 *  and only counted for required checks (an optional SAST must not hold
 *  the gate; with no required checks configured at all, a flaky
 *  annotations endpoint stays infra noise). The input set here is
 *  already advisory-filtered — a scanner survives into these counts
 *  unless the operator explicitly named it in act.ignoreChecks —
 *  findings on surviving checks are must-fix. */
async function sastCounts(
  rev: ReviewFacade,
  target: PrTarget,
  checks: CheckInfo[],
  loadRequiredNames: () => Promise<Set<string>>,
  headSha: string
): Promise<{ pending: number; unknown: number }> {
  const out = { pending: 0, unknown: 0 };
  const sastChecks = liveSastChecks(checks);
  if (sastChecks.length === 0) {
    return out;
  }
  let annotations: Map<string, number | null>;
  try {
    // only these names are ever read below — the unfiltered scan fetches
    // annotations for every check-run on the commit, one host call each
    // (a 40-run suite fanned a gh child per run into one cgroup, the
    // bro-2l7r9 OOM)
    const wanted = new Set(sastChecks.map(c => c.name));
    annotations =
      rev.checkAnnotationsAsync === undefined
        ? rev.checkAnnotations(target.repo, headSha, wanted)
        : await rev.checkAnnotationsAsync(target.repo, headSha, wanted);
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    // a transient check-runs failure must not sink the whole gate
    // state — every gated SAST check reads as "unknown" (required
    // ones count below)
    annotations = new Map(sastChecks.map(c => [c.name, null]));
  }
  // Required-check membership is only needed when an annotation read is
  // unknown. Fetching it eagerly costs one host call on every green gate.
  let requiredNames: Set<string> | undefined;
  for (const check of sastChecks) {
    if (annotations.get(check.name) === null) {
      requiredNames ??= await loadRequiredNames();
      break;
    }
  }
  countFindings(sastChecks, annotations, requiredNames ?? new Set(), out);
  return out;
}

/** Ignore entries reach here already normalized by the config schema —
 *  this second pass keeps direct callers (tests, embedders) on the same
 *  contract: a bare string is a rule with default thresholds. */
function ignoreRules(entries: IgnoreCheckEntry[]): IgnoreCheckRule[] {
  const rules: IgnoreCheckRule[] = [];
  for (const e of entries) {
    const rule: IgnoreCheckRule =
      typeof e === 'string'
        ? {
            name: e,
            consecutiveFailures: DEFAULT_IGNORE_CONSECUTIVE_FAILURES,
            threadWindowDays: DEFAULT_IGNORE_THREAD_WINDOW_DAYS,
          }
        : e;
    // an empty substring would match EVERY check name
    if (rule.name.trim() !== '') {
      rules.push(rule);
    }
  }
  return rules;
}

/** Does this PR carry fresh thread output BY the ignored check's bot —
 *  the evidence that a failing reviewer is flaky-but-alive rather than
 *  down? Attribution is a name-stem match on the comment author
 *  (`kilo` covers `kilo-code[bot]`); human threads must not certify a
 *  silent reviewer. */
function hasFreshThreadActivity(
  threads: ReviewThread[],
  ruleName: string,
  windowDays: number
): boolean {
  const stem = ruleName.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (stem === '') {
    return false;
  }
  const cutoff = Date.now() - windowDays * 86_400_000;
  return threads.some(t => {
    const c = t.comment;
    if (c === null) {
      return false;
    }
    const author = c.author.toLowerCase().replace(/[^a-z0-9]/g, '');
    const ts = Date.parse(c.createdAt);
    return author.includes(stem) && Number.isFinite(ts) && ts >= cutoff;
  });
}

/** Advisory checks (act.ignoreChecks) never gate — but a *failing* one
 *  earns the quiet ignore only with proof of life: `consecutiveFailures`
 *  failing head shas in a row AND fresh thread activity. Without it the
 *  check is still excluded from the gate and recorded as an alert — a
 *  downed reviewer must not read as a pass. The observation is recorded
 *  before the verdict so the current failure counts toward the streak. */
function advisoryFilter(
  c: CheckInfo,
  rules: IgnoreCheckRule[],
  history: CheckHistory | null,
  threads: ReviewThread[],
  target: PrTarget,
  headSha: string,
  alerts: string[]
): boolean {
  const rule = rules.find(r => c.name.toLowerCase().includes(r.name.toLowerCase()));
  if (rule === undefined) {
    // a static scanner is must-fix BY DEFAULT: a failed job or an error
    // annotation IS the finding, not reviewer flake — so a SAST-named
    // check gates unless an explicit act.ignoreChecks entry overrides.
    // The override is deliberate operator policy: naming a scanner is
    // never a silent no-op, and a failing one still surfaces as an
    // alert until proven flaky and alive (below).
    return true;
  }
  history?.record({
    repo: target.repo,
    pr: target.pr,
    sha: headSha,
    name: c.name,
    bucket: c.bucket,
  });
  // only 'fail' is judged — pending/pass/cancel stay quietly ignored;
  // shielding a stuck pending state is the option's original purpose
  if (c.bucket !== 'fail') {
    return false;
  }
  const streak = history?.consecutiveFailures(c.name) ?? 0;
  const alive = hasFreshThreadActivity(threads, rule.name, rule.threadWindowDays);
  if (streak >= rule.consecutiveFailures && alive) {
    return false; // proven flaky and still producing findings — quiet ignore
  }
  alerts.push(
    alive
      ? `advisory check "${c.name}" failing (${streak}/${rule.consecutiveFailures} consecutive) — not yet proven flaky`
      : isSast(c.name)
        ? // a scanner's verdict lives in the check output/dashboard, not
          // review threads — thread silence proves nothing; the alert
          // must name the failure, not guess at a dead reviewer
          `advisory check "${c.name}" failing — scanner verdicts live in the check output, not threads; read the check before classifying`
        : `advisory check "${c.name}" failing with no thread activity in ${rule.threadWindowDays}d — the reviewer may be down`
  );
  return false;
}

/** Resolve an async facade method, falling back to its sync twin when
 *  the host doesn't implement one — the sweep must not stall on a
 *  backend that only knows the spawnSync surface. The sync call is
 *  deferred through .then so a synchronous throw becomes a rejection
 *  the caller's .catch sees, not a throw that escapes fetchPrActState. */
const orSync = <T, A extends unknown[]>(
  asyncFn: ((...a: A) => Promise<T>) | undefined,
  syncFn: (...a: A) => T,
  ...args: A
): Promise<T> =>
  asyncFn === undefined ? Promise.resolve().then(() => syncFn(...args)) : asyncFn(...args);

/** Advisory probes degrade to unknown on transient host failures, but
 *  wrapper quota is deterministic backpressure and must stay terminal. */
function ignoreProbeFailure(err: unknown): undefined {
  if (isDevinGhQuotaError(err)) {
    throw err;
  }
  return undefined;
}

/** Review-history evidence: use the complete page inlined in metadata
 *  when the host supplied one; otherwise pay the dedicated reviews read.
 *  A failure is never an empty history — the probe itself propagates. */
async function reviewedShaEvidence(
  rev: ReviewFacade,
  target: PrTarget,
  meta: PrMeta
): Promise<string[]> {
  const inline = meta.reviewedShas ?? undefined;
  if (inline !== undefined) return inline;
  return orSync(rev.reviewedShasAsync?.bind(rev), (t: PrTarget) => rev.reviewedShas(t), target);
}

/** Label evidence: metadata inlines the complete page in the common case;
 *  a truncated/missing page must pay the dedicated probe rather than drop
 *  label-based merge routing and post-merge cleanup. */
function labelEvidence(
  rev: ReviewFacade,
  target: PrTarget,
  meta: PrMeta
): Promise<string[] | undefined> {
  if (meta.labels !== undefined) return Promise.resolve(meta.labels);
  if (typeof rev.labels !== 'function') return Promise.resolve(undefined);
  return Promise.resolve()
    .then(() => rev.labels(target))
    .catch(ignoreProbeFailure);
}

/** Ruleset-required contexts. The already-fetched metadata base ref is
 *  threaded through so ruleset resolution does not pay a duplicate PR
 *  metadata host call. */
function rulesetRequiredContexts(
  rev: ReviewFacade,
  target: PrTarget,
  baseRef: string
): Promise<string[]> {
  return orSync(
    rev.requiredStatusChecksAsync?.bind(rev),
    (t: PrTarget, knownBaseRef?: string) => rev.requiredStatusChecks?.(t, knownBaseRef) ?? [],
    target,
    baseRef
  );
}

/** Veto detail is lazy and advisory: only a standing CHANGES_REQUESTED
 *  pays the enumeration. Transient failure degrades to undefined while
 *  wrapper quota remains terminal. */
async function vetoReviewEvidence(
  rev: ReviewFacade,
  target: PrTarget,
  reviewDecision: string | undefined
): Promise<VetoReview[] | undefined> {
  if (reviewDecision !== 'CHANGES_REQUESTED') return undefined;
  if (rev.vetoReviews === undefined) return undefined;
  try {
    return await rev.vetoReviews(target);
  } catch (err) {
    ignoreProbeFailure(err);
    return undefined;
  }
}

/** The head committer clock is useful only for note scoping. A missing
 *  host probe or transient failure fails open inside scopeReviewNotes;
 *  wrapper quota remains terminal through ignoreProbeFailure. */
async function noteHeadCommittedAt(
  rev: ReviewFacade,
  target: PrTarget,
  headSha: string
): Promise<string | undefined> {
  if (headSha === '') return undefined;
  return orSync(
    rev.commitTimeAsync?.bind(rev),
    (repo: string, sha: string): string | undefined => rev.commitTime?.(repo, sha),
    target.repo,
    headSha
  ).catch(ignoreProbeFailure);
}

/** Configured watched-note evidence. The read is opt-in: no configured
 *  reviewers means zero added host cost and zero behavior change. A host
 *  without reviewNotes leaves the signal absent rather than pretending
 *  the channel is empty. */
async function watchedNoteEvidence(
  rev: ReviewFacade,
  target: PrTarget,
  meta: PrMeta,
  opts: FetchPrActStateOpts | undefined
) {
  const reviewers = opts?.noteReviewers ?? [];
  if (reviewers.length === 0 || meta.state !== 'OPEN') return undefined;
  if (rev.reviewNotes === undefined) {
    // A host without the optional notes capability cannot produce note
    // evidence, but configuration defects are knowable locally and must
    // still block loudly instead of disappearing with the capability.
    return summarizeWatchedNotes([], reviewers, { headSha: meta.headSha });
  }
  const [rawNotes, headCommittedAt] = await Promise.all([
    rev.reviewNotes(target),
    noteHeadCommittedAt(rev, target, meta.headSha),
  ]);
  const notes = applyBotPatterns(rawNotes, opts?.botPatterns ?? []);
  return summarizeWatchedNotes(notes, reviewers, {
    headSha: meta.headSha,
    ...(headCommittedAt === undefined ? {} : { headCommittedAt }),
  });
}

/** Cache/inflight identity for the note probe — author/mode/pattern all
 *  answer a different gate question and must never serve across configs. */
const noteProbeKey = (opts?: FetchPrActStateOpts): string => {
  const reviewers = opts?.noteReviewers ?? [];
  if (reviewers.length === 0) return '';
  return JSON.stringify({
    reviewers: reviewers.map(r => [r.author.toLowerCase(), r.mode, r.blockPattern ?? null]),
    botPatterns: opts?.botPatterns ?? [],
  });
};

function noteEvidenceFields(
  noteSummary: Awaited<ReturnType<typeof watchedNoteEvidence>>,
  opts: FetchPrActStateOpts | undefined
): Pick<PrActState, 'notesOnHead' | 'notesHeadScoped' | 'noteReviewers' | 'noteProbeKey'> {
  const probeKey = noteProbeKey(opts);
  return {
    notesOnHead: noteSummary?.notesOnHead,
    notesHeadScoped: noteSummary?.headScoped,
    noteReviewers: noteSummary?.reviewers,
    ...(probeKey === '' ? {} : { noteProbeKey: probeKey }),
  };
}

export interface FetchPrActStateOpts {
  ignoreChecks?: IgnoreCheckEntry[];
  /** The check that IS the gate (act.selfCheck) — a name substring. The
   *  gate never counts itself: a gate published as a required check is
   *  pending while it runs, and a gate that waits for its own check can
   *  never go green. */
  selfCheck?: string;
  checkHistory?: CheckHistory | null;
  maxRounds?: number;
  docsPaths?: string[];
  docsMaxRounds?: number;
  /** act.requireApproval — when true the gate also requires an
   *  approving review verdict before auto-merge may land (bro-3vy93). */
  requireApproval?: boolean;
  /** act.approvers — trusted reviewer logins; the approval probe counts
   *  only these when non-empty (any human actor when empty). */
  approvers?: readonly string[];
  /** act.botPatterns — extra bot-author regex sources applied to note
   *  evidence. Bot marking is advisory and never hides a note. */
  botPatterns?: readonly string[];
  /** act.noteReviewers — watched top-level-note authors. Empty means the
   *  notes host read is never paid and the gate is unchanged. */
  noteReviewers?: readonly NoteReviewerConfig[];
  /** The shared gate-state feed (bro-0tcrl): observe-path callers pass
   *  `prStateCache(dir)` so concurrent pollers share one fetch per
   *  target per TTL window instead of each paying the full 5-7 host
   *  calls. Decision points (merge gates, post-merge re-probes) omit
   *  it — they act on the state, so it must be this fetch's own. */
  stateCache?: PrStateCache | null;
  /** The resolve ledger — the source of "this thread was resolved
   *  before", which the reopened-thread cycle-guard needs. Null when the
   *  caller has no ledger (no git dir): the guard then detects nothing
   *  (fail-open). */
  resolveLedger?: ResolveLedger | null;
  /** The authenticated review-host login bro acts as — the reopen
   *  detector suppresses comments by this actor (own replies unresolve
   *  the thread host-side; bro-c593y). */
  selfLogin?: string;
}

/** In-flight fetches by `repo#pr` + approval-probe inputs — same-process
 *  concurrency through the shared observe cache (a Promise.all sweep,
 *  overlapping hook probes) shares the one running fetch rather than
 *  duplicating it. Decision-point fetches deliberately omit the cache:
 *  they must never join a probe that started before their mutation or
 *  merge decision, so they bypass this map entirely. The probe inputs
 *  ride the key: requireApproval/approvers decide whether the probe ran
 *  and under which trust set, so a verdict probed for different
 *  gate semantics must never serve this caller. Other opts stay
 *  outside the key — they're config-level and repo-shared. */
const inflight = new Map<string, Promise<PrActState>>();

/** The humanApproved probe's generation — bump on any semantic change
 *  (what counts as an approver, how reviews fold). Cached/in-flight
 *  verdicts from another generation answered a different question and
 *  never serve. */
const APPROVAL_PROBE_VERSION = '2';

/** The inflight/cache identity of an approval probe — normalized so
 *  ['a','B'] and ['B','a'] share a fetch. */
const approvalProbeKey = (opts?: FetchPrActStateOpts): string =>
  opts?.requireApproval === true
    ? `+${[...(opts.approvers ?? [])]
        .map(a => a.toLowerCase())
        .sort((a, b) => a.localeCompare(b))
        .join(',')}`
    : '';

/** A cached entry serves only when it answers what the caller asked —
 *  requireApproval needs the humanApproval probe run under the SAME
 *  allowlist; an entry fetched without it carries no verdict (the
 *  probe is lazy). */
const entryUsable = (s: PrActState, probeKey: string, notesKey = ''): boolean => {
  // Exact match in both directions: a configured note probe must not serve
  // an unconfigured caller (its blockers would become default behavior),
  // and an unconfigured entry must not serve a configured probe either.
  if ((s.noteProbeKey ?? '') !== notesKey) {
    return false;
  }
  if (probeKey === '') {
    return true;
  }
  if (s.humanApproval === undefined) {
    return false;
  }
  // provenance: a verdict from another probe generation answered a
  // different question; a verdict bound to a head that isn't this
  // snapshot's was answered against a different head — neither serves
  if (s.humanApprovalProbe !== APPROVAL_PROBE_VERSION) {
    return false;
  }
  if (s.humanApprovalHeadSha !== undefined && s.humanApprovalHeadSha !== s.headSha) {
    return false;
  }
  const theirs = [...(s.humanApprovalApprovers ?? [])]
    .map(a => a.toLowerCase())
    .sort((a, b) => a.localeCompare(b))
    .join(',');
  return theirs === probeKey.slice(1);
};

/** Full open-PR state for the act loop — threads + checks + mergeability. */
export async function fetchPrActState(
  rev: ReviewFacade,
  target: PrTarget,
  opts?: FetchPrActStateOpts
): Promise<PrActState> {
  const cache = opts?.stateCache ?? null;
  const probeKey = approvalProbeKey(opts);
  const notesKey = noteProbeKey(opts);
  const hit = cache?.read(target);
  if (hit != null && entryUsable(hit, probeKey, notesKey)) {
    return hit;
  }
  if (cache === null) {
    // An uncached read is authoritative by contract (merge preflight,
    // post-mutation proof). Joining ANY already-running fetch would
    // answer with a snapshot whose host reads predate this caller's
    // decision point — exactly the stale-read race the caller omitted
    // the cache to avoid.
    return fetchShared(rev, target, opts, cache);
  }
  const key = `${target.repo}#${target.pr}${probeKey}|${notesKey}`;
  const flying = inflight.get(key);
  if (flying !== undefined) {
    return flying;
  }
  const p = fetchShared(rev, target, opts, cache).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** The fetch side of the feed — one process's fetch publishes for
 *  every poller. The per-target lock serializes read→fetch→write so a
 *  contender that arrived mid-fetch waits for the winner's write
 *  instead of duplicating its host calls; a failed acquire just means
 *  fetching uncached-for-this-window. */
async function fetchShared(
  rev: ReviewFacade,
  target: PrTarget,
  opts: FetchPrActStateOpts | undefined,
  cache: PrStateCache | null
): Promise<PrActState> {
  const release = (await cache?.acquireAsync(target)) ?? null;
  try {
    if (release !== null && cache !== null) {
      const hit = cache.read(target);
      if (hit != null && entryUsable(hit, approvalProbeKey(opts), noteProbeKey(opts))) {
        return hit;
      }
    }
    const state = await fetchState(rev, target, opts);
    cache?.write(target, state);
    return state;
  } finally {
    release?.();
  }
}

async function fetchState(
  rev: ReviewFacade,
  target: PrTarget,
  opts: FetchPrActStateOpts | undefined
): Promise<PrActState> {
  // Metadata decides which dedicated probes are still needed, so it
  // reads first; the surviving fallbacks overlap below. Inside a hook
  // sweep each sync variant would serialize AND block probe-timeout timers.
  const checksP = (requiredOnly: boolean): Promise<CheckInfo[]> =>
    orSync(
      rev.checksAsync?.bind(rev),
      (t: PrTarget, req?: boolean) => rev.checks(t, req),
      target,
      requiredOnly
    );
  const meta = await orSync(rev.prMetaAsync?.bind(rev), (t: PrTarget) => rev.prMeta(t), target);
  // Complete evidence inlined in metadata is already paid for; partial
  // or absent evidence falls back to the facade's dedicated probes. The
  // two fallback probes still overlap — the metadata read must finish
  // first because it is what tells us whether they are needed at all.
  const [threads, checksAll, noteSummary] = await Promise.all([
    meta.threads === undefined ? rev.reviewThreads(target) : Promise.resolve(meta.threads),
    meta.checks === undefined ? checksP(false) : Promise.resolve(meta.checks),
    // Notes overlap the thread read deliberately: on GitLab both are
    // projections of one discussions document and can share its in-flight
    // pagination only when this probe starts before reviewThreads settles.
    watchedNoteEvidence(rev, target, meta, opts),
  ]);
  // A failed reviews endpoint is not an empty review history. Treating it
  // as [] makes fixRounds fall to zero and can silently omit the
  // merge-cycle's classify action. Hosts that inline the complete review
  // page in metadata (GitHub) avoid the extra probe entirely.
  // Metadata decides which probes are necessary; the independent fallback
  // probes then overlap instead of adding serial host latency.
  const [shas, labels, rulesetRequired] = await Promise.all([
    reviewedShaEvidence(rev, target, meta),
    labelEvidence(rev, target, meta),
    // The caller already paid for PR metadata; pass its base ref through so
    // ruleset evaluation does not pay a duplicate metadata host call.
    rulesetRequiredContexts(rev, target, meta.baseRef),
  ]);
  const rules = ignoreRules(opts?.ignoreChecks ?? []);
  const alerts: string[] = [];
  const history = opts?.checkHistory ?? null;
  // The gate's own check is not part of the gate's input — a gate that
  // publishes itself as a required check is pending while it runs, and
  // waiting for it means the gate can never settle green. Matched by
  // NAME (act.selfCheck): the normalized name must BE the gate's name,
  // or end with it as the job segment of a composite 'workflow / job'
  // name. A substring match would drop unrelated checks from the gate —
  // the one thing the gate must never do (Kody rule: no substring
  // checks as semantic tests).
  const selfName = opts?.selfCheck;
  const isSelf = (c: CheckInfo): boolean => {
    // absent is not the same as empty: a missing setting means "this
    // project has no gate check", an empty one means "the gate names
    // nothing" — neither excludes a check, and neither is a sentinel
    // for the other (Kody rule: discriminate on presence).
    if (selfName === undefined) {
      return false;
    }
    const self = normalizeCheckName(selfName);
    if (self === '') {
      return false;
    }
    const name = normalizeCheckName(c.name);
    return name === self || name.endsWith(` ${self}`);
  };
  const checks = checksAll.filter(
    c => !isSelf(c) && advisoryFilter(c, rules, history, threads, target, meta.headSha, alerts)
  );
  const reportedNames = new Set(checksAll.map(c => normalizeCheckName(c.name)));
  const requiredChecksMissing = rulesetRequired
    .filter(name => {
      if (selfName === undefined || normalizeCheckName(selfName) === '') {
        return true;
      }
      const normalized = normalizeCheckName(name);
      const self = normalizeCheckName(selfName);
      return normalized !== self && !normalized.endsWith(` ${self}`);
    })
    .filter(name => !reportedNames.has(normalizeCheckName(name)));

  // "CI green" means every check — an optional check that fails is still
  // a red job on the PR. Required names are read lazily below: they only
  // decide whether a SAST annotation fetch failure counts as unknown.
  const loadRequiredNames = async (): Promise<Set<string>> => {
    const rows = meta.requiredChecks ?? (await checksP(true));
    return new Set(rows.map(c => c.name));
  };
  // Pending and failing split here: pending is worth
  // waiting out (act wait), failing is a settled verdict to act on.
  const ciChecks = gatedCiChecks(checks);
  const ciPending = ciChecks.filter(c => c.bucket === 'pending').length;
  const ciFailing = failingCiChecks(checks).length;

  // A pending AI reviewer can still open threads — declaring the gate OK
  // while one is running invites exactly the "threads after OK" surprise.
  // A *failed* reviewer check is infra noise (crash/quota/outage) — real
  // findings arrive as threads regardless, so the count is reported for
  // visibility but the gate does not block on it.
  const reviewersPending = checks.filter(
    c => AI_REVIEWER_RE.test(c.name) && c.bucket === 'pending'
  ).length;
  const reviewersFailing = checks.filter(
    c => AI_REVIEWER_RE.test(c.name) && c.bucket === 'fail'
  ).length;

  // A SAST scan can report "success" while still carrying failure-level
  // annotations — inspect every non-skipped SAST check, not just pending.
  const sast = await sastCounts(rev, target, checks, loadRequiredNames, meta.headSha);
  const sastPending = sast.pending;
  const sastUnknown = sast.unknown;

  // The approval verdict is lazy: prMeta carries it for free on hosts
  // that expose it (GitHub), and the approvals probe only pays its call
  // when the gate is on (bro-3vy93). One probe answers both questions —
  // `hostApproved` is the host's aggregate verdict, so a host where the
  // two share an endpoint (GitLab approvals) never pays a second call.
  // the human-approval probe — the verdict behind act.requireApproval:
  // a trusted human's approval on the current head, latest review per
  // reviewer. A host without the probe is 'unanswerable' — undefined,
  // which the gate reads as "not approved" (never a pass)
  const approvers = opts?.approvers ?? [];
  const requireApproval = opts?.requireApproval === true;
  const rawProbe = requireApproval
    ? await orSync(
        rev.humanApprovedAsync?.bind(rev),
        (t: PrTarget, o?: ApprovalProbeOpts): ApprovalVerdict | boolean | undefined =>
          rev.humanApproved?.(t, o),
        target,
        { approvers }
      ).catch(ignoreProbeFailure)
    : undefined;
  // the #561 contract answered a bare boolean — the union type keeps
  // those connectors compiling; normalize it away here
  const verdict: ApprovalVerdict | undefined =
    rawProbe === undefined
      ? undefined
      : typeof rawProbe === 'boolean'
        ? { approved: rawProbe }
        : rawProbe;
  const reviewDecision =
    meta.reviewDecision ?? (verdict?.hostApproved === true ? 'APPROVED' : undefined);
  // a verdict is only as fresh as the head it was read against — the
  // probe binds to ITS fetch's head; when that isn't meta's head a push
  // landed mid-fetch and the verdict answers a different question.
  // Refuse it (fail closed) — the next pass re-probes the moved head. A
  // probe that can't report its head can't be checked; the host's own
  // boundary applies there.
  const staleProbe =
    verdict !== undefined && verdict.headSha !== undefined && verdict.headSha !== meta.headSha;
  const approvalProbe: ApprovalVerdict | undefined = staleProbe
    ? {
        approved: false,
        reason: 'the head moved while the approval probe ran — re-probe on the next pass',
      }
    : verdict;
  const humanApproval = approvalProbe?.approved;
  const humanApprovalReason = approvalProbe?.reason;
  // the veto enumeration is lazy the same way — only a standing
  // CHANGES_REQUESTED pays the reviews+threads read; every other
  // decision and every host without the probe leaves it undefined. A
  // failed probe degrades to undefined like reviewedShas: the gate
  // still blocks on reviewDecision itself, only the dismiss detail is
  // lost (act dismiss re-probes directly and reports the real error).
  // try/catch, not .catch-on-promise: the facade contract types the
  // probe Promise-returning but a non-async impl can throw BEFORE its
  // promise exists — a sync throw would escape the whole fetch (the
  // orSync .then rule, applied to a probe with no sync twin)
  const vetoReviews = await vetoReviewEvidence(rev, target, reviewDecision);
  // the allowlist the verdict was probed under — cached entries must
  // not serve a caller trusting a different set (usable() compares)
  const humanApprovalApprovers = requireApproval ? [...approvers] : undefined;
  // provenance pins the verdict to this snapshot's head and this probe
  // generation — cached/in-flight reuse checks both before serving
  const humanApprovalHeadSha = requireApproval ? approvalProbe?.headSha : undefined;
  const humanApprovalProbe = requireApproval ? APPROVAL_PROBE_VERSION : undefined;

  // A "fix round" is a reviewed push after the first — counting distinct
  // reviewed head SHAs, not commits: one push can carry many commits, and
  // committer dates are commit-time, not push-time. The first reviewed
  // head is the baseline (the PR as submitted); every head reviewed after
  // it is one round of the fix loop. Reviews exist without threads
  // (approvals), so this isn't gated on threads. `shas` already carries
  // the reviews fetch — a flaky endpoint degraded to [] above.
  const fixRounds = Math.max(0, shas.length - 1);

  // The cycle-guard's reopened-thread signal: a thread the resolve ledger
  // says bro resolved before and that is open now. The ledger — not the
  // state cache — is the source of "before": the cache TTL is 30s, so
  // its entry is gone between polls (see reopened.ts).
  const reopenedThreads = detectReopenedThreads(
    opts?.resolveLedger ?? null,
    target.repo,
    target.pr,
    threads,
    opts?.selfLogin ?? meta.viewerLogin
  );

  // A docs-only PR churns reviewer threads on every push — the tighter
  // docsMaxRounds cap moves the tail to debt sooner. The file list is
  // only probed while threads are open: that's the cap's sole consumer,
  // and it keeps a per-poll host call off a quiet PR.
  const isDocsOnly =
    threads.some(t => !t.resolved) &&
    (await docsOnlyPr(rev, target, { docsPaths: opts?.docsPaths, files: meta.files }));
  const maxRounds = effectiveMaxRounds(
    opts?.maxRounds ?? 0,
    isDocsOnly,
    opts?.docsMaxRounds ?? DEFAULT_CONFIG.act.docsMaxRounds
  );

  return {
    pr: target.pr,
    url: meta.url,
    headSha: meta.headSha,
    headRef: meta.headRef,
    state: meta.state,
    isDraft: meta.isDraft,
    mergeable: meta.mergeable,
    mergeState: meta.mergeState,
    mergeRoute: meta.mergeRoute,
    openThreads: threads.filter(t => !t.resolved).length,
    threads,
    reopenedThreads,
    ciPending,
    ciFailing,
    reviewersPending,
    reviewersFailing,
    sastPending,
    sastUnknown,
    fixRounds,
    maxRounds,
    docsOnly: isDocsOnly,
    alerts,
    requiredChecksMissing,
    ...noteEvidenceFields(noteSummary, opts),
    reviewDecision,
    vetoReviews,
    mergedBy: meta.mergedBy,
    labels,
    mergeSha: meta.mergeSha,
    humanApproval,
    humanApprovalReason,
    humanApprovalApprovers,
    humanApprovalHeadSha,
    humanApprovalProbe,
  };
}
