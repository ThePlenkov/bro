/**
 * `bro merge <PR>` — the full merge cycle as one verb (spec:
 * specs/bro-merge.md). Composes the act verbs: ready → the act exit-gate
 * poll → a pinned direct merge on the head the gate just verified
 * (host auto-merge is only the refusal fallback — an armed --auto
 * merge would land blind to threads posted after arming, bro-gqn54) →
 * settle poll → retrospect record → bead close. Re-entrant: every
 * finished phase is a no-op on re-run, so `bro merge` after fixing a
 * blocker resumes where it left off.
 */

import {
  type GateWaitResult,
  type PrActState,
  acquireMergeSlot,
  prStateCache,
  releaseMergeSlot,
  resolveLedger,
  waitForGate,
  watchBegin,
  watchEnd,
} from '@broject/act';
import {
  type ExitCode,
  emitLifecycle,
  ensureAuth,
  facadeName,
  ghTry,
  hasHelpFlag,
  isDevinGhQuotaError,
  isDevinGhQuotaText,
  mergeQueueHost,
  osc8Link,
  printUsage,
  type ReviewFacade,
  reviewHost,
  supportsOsc8,
  taskStore,
} from '@broject/core';
import { recordRetro } from '@broject/retro';
import { loadBroConfig } from '../plugins.ts';
import {
  closeLandedBead,
  gateStateFetcher,
  landPr,
  mergeMethod,
  type ResolvedTarget,
  reportActOutcome,
  resolvePr,
  waitOpts,
  warnHumanOwned,
} from './act.ts';
import { sweepMergedPrLabels } from './act-land.ts';
import { flag } from './args.ts';
import { hasOpenClassifyBeadForPr, mergeCycleActions } from './merge-cycle.ts';
import { reconcileOutcomes } from './outcome-report.ts';

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `Usage: bro merge <PR> [flags]

The full merge cycle as one verb — ready → gate → automerge → retro.

Phases (each idempotent — a finished phase is a no-op on re-run):
  ready      draft PR → mark-ready on the host
  gate       the act exit-gate poll (threads/CI/SAST/conflict/BEHIND)
  land       pinned merge on the verified head (auto-merge is the
             refusal fallback; post-arm threads disarm + re-enter gate)
  settle     poll until MERGED / CLOSED / timeout
  retro      MERGED → record the cycle's findings as a retro bead
  bead       --bead discharges the claimed bead on MERGED

Flags:
  --squash|--merge|--rebase   merge strategy (default: squash)
  --bead <id>[,<id>…]         beads the merge discharges
  --no-retro                  skip the post-merge retro record
  --interval <s>              poll cadence (default 60)
  --timeout <m>               poll budget per wait phase (default 45)
  --admin                     allow the fallback merge to bypass review rules
  --json                      final verdict as one JSON line`,
    exitCode
  );
}

/** The cycle's carry-through — what a phase hands the next one. */
interface MergeCtx {
  rev: ReviewFacade;
  /** Resolved reviews-connector name — host mutations that only gh can
   *  do (ready, --auto) guard on it instead of mutating the wrong host. */
  host: string;
  queue: ReturnType<typeof mergeQueueHost>;
  t: ResolvedTarget;
  argv: string[];
  json: boolean;
  method: NonNullable<ReturnType<typeof mergeMethod>>;
  fetcher: ReturnType<typeof gateStateFetcher>;
  /** Decision-only full fetcher: no digest pinning and no shared state
   *  cache. gateDecision uses this for the final merge re-probe. */
  decisionFetcher: ReturnType<typeof gateStateFetcher>;
  opts: NonNullable<Parameters<typeof waitForGate>[1]>;
  started: number;
  cache: ReturnType<typeof prStateCache>;
  /** Thread ids the cycle opened on — the retro's evidence. */
  threadsAtStart: string[];
  /** Why the host still owns the landing on a settle timeout. */
  armedNote?: string;
  /** landPr emits its own merged event — the run's emit must not double it. */
  mergedEventEmitted?: boolean;
  /** Settle disarmed auto-merge on post-arm threads — the outer loop
   *  re-enters the gate instead of ending the run. */
  reenterGate?: boolean;
  /** A finding class was observed on more than one reviewed head. */
  repeatedFindingClass: { value: boolean };
  /** Programmatic watchers (runMergeCycle) — absent for the CLI entry. */
  observer?: MergeObserver;
}

/** Status chatter: stderr under --json so stdout stays one verdict line. */
/** Terminal-facing PR reference: `#N` as an OSC8 hyperlink in terminals
 *  that render hyperlinks, the facade's markdown form everywhere else.
 *  Derived from the facade's own prLink output so every vendor URL shape
 *  (github /pull/, gitlab /-/merge_requests/) is honored unchanged — the
 *  markdown form stays authoritative wherever output is parsed or pasted
 *  into PR bodies (bro-8gh0t). */
function termPr(ctx: MergeCtx, repo: string, pr: number): string {
  const md = ctx.rev.prLink(repo, pr);
  if (!supportsOsc8()) return md;
  const m = md.match(/^\[(#\d+)\]\((https?:\/\/[^)]+)\)$/);
  return m !== null ? osc8Link(m[2], m[1]) : md;
}

function note(ctx: MergeCtx, msg: string): void {
  if (ctx.json) console.error(msg);
  else console.log(msg);
}

/** mark-ready is a host mutation the facade doesn't expose — `gh pr
 *  ready` is the GitHub path; other hosts fail loud instead of gh
 *  resolving the same owner/repo on the wrong host. */
function markReady(ctx: MergeCtx): void {
  const { t } = ctx;
  if (ctx.host !== 'github') {
    throw new Error(`mark-ready unsupported on reviews connector "${ctx.host}"`);
  }
  const r = ghTry(['pr', 'ready', String(t.pr), '-R', t.repo]);
  if (r.code !== 0) {
    throw new Error(`mark-ready failed on ${t.repo}#${t.pr}: ${r.err || r.out}`);
  }
}

type AutoMergeArm = 'armed' | 'refused' | 'unavailable';

/** A wrapper-quota refusal is infrastructure backpressure, not a host
 *  verdict. The gh boundary has already reduced it to the canonical
 *  marker plus any numeric retry hint; surface that safe form and make
 *  the run terminal so no fallback mutation spends more blocked calls. */
function stopForGhQuota(attempt: string, err: string): void {
  console.error(
    `merge: ${attempt} blocked by the gh wrapper quota — ${err.trim()} — ` +
      'no fallback mutation attempted'
  );
  process.exitCode = 1;
}

/** Enable the host's auto-merge for the chosen strategy. 'refused'
 *  means the host itself declined and the pinned fallback is correct;
 *  'unavailable' means the local gh wrapper never let the mutation
 *  reach the host, so falling back would only burn the same budget. */
function enableAutoMerge(ctx: MergeCtx): AutoMergeArm {
  const { t, method } = ctx;
  if (ctx.host !== 'github') return 'refused';
  const r = ghTry(['pr', 'merge', String(t.pr), `--${method}`, '--auto', '-R', t.repo]);
  if (r.code === 0) return 'armed';
  const err = r.err || r.out;
  if (directMergeFailureMode(err) === 'quota') {
    stopForGhQuota('auto-merge', err);
    return 'unavailable';
  }
  // auto-merge actually landing the PR reads as success for the cycle —
  // "already merged" / terminal-state refusals still fall through to the
  // pinned merge, which resolves the already-landed case itself.
  console.error(`merge: auto-merge refused (${err}) — falling back to a pinned merge`);
  return 'refused';
}

/** One numeric flag as a positive number — bad input is a usage error,
 *  not a silently weird wait. */
function positiveNum(raw: string | undefined, fallback: string, name: string): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`error: ${name} must be a positive number`);
    process.exit(2);
  }
  return n;
}

/** Poll cadence (seconds) and budget (minutes). */
function parseTiming(argv: string[]): { interval: number; timeout: number } {
  return {
    interval: positiveNum(flag(argv, '--interval'), '60', '--interval'),
    timeout: positiveNum(flag(argv, '--timeout'), '45', '--timeout'),
  };
}

/** The merge-decision facade has no digest probe: the override hides
 *  those methods without copying the implementation object, so even a
 *  custom connector whose methods live on its prototype is forced onto
 *  gateStateFetcher's full-fetch path. Exported for regression tests. */
export function decisionReviewFacade(rev: ReviewFacade): ReviewFacade {
  return new Proxy(rev, {
    get(target, prop, receiver) {
      if (prop === 'prDigest' || prop === 'prDigestAsync') return undefined;
      return Reflect.get(target, prop, receiver);
    },
  });
}

type GateFetch = ReturnType<typeof gateStateFetcher>;
type GateFetchResult = Awaited<ReturnType<GateFetch>>;
type GateFetcherArgs = Parameters<typeof gateStateFetcher>;

/** Collapse one review-thread finding to the identity the cycle guard
 *  tracks across heads: same reviewer, same file, same normalized text. */
function findingClassKey(comment: { author: string; path: string | null; body: string }): string {
  return [
    comment.author,
    comment.path,
    comment.body.replace(/\s+/g, ' ').trim().toLowerCase(),
  ].join('\0');
}

/** One shared observation map for polling and decision fetches — the two
 *  evidence paths are different reads of the same review conversation. */
function repeatedFindingTracker(repeatedFindingClass: { value: boolean }) {
  const findingsByClass = new Map<string, Set<string>>();
  return (result: GateFetchResult): GateFetchResult => {
    for (const thread of result.state.threads) {
      const comment = thread.comment;
      if (comment === null) continue;
      const key = findingClassKey(comment);
      const heads = findingsByClass.get(key) ?? new Set<string>();
      heads.add(result.state.headSha);
      findingsByClass.set(key, heads);
      if (heads.size > 1) repeatedFindingClass.value = true;
    }
    return result;
  };
}

/** Quiet-poll and merge-decision fetchers. The decision path deliberately
 *  strips digest pinning and shared-cache reuse while sharing finding-class
 *  tracking with the polling path. */
function cycleFetchers(
  rev: ReviewFacade,
  t: ResolvedTarget,
  act: GateFetcherArgs[2],
  cache: GateFetcherArgs[3],
  ledger: GateFetcherArgs[4],
  repeatedFindingClass: { value: boolean }
): Pick<MergeCtx, 'fetcher' | 'decisionFetcher'> {
  const baseFetcher = gateStateFetcher(rev, t, act, cache, ledger);
  const baseDecisionFetcher = gateStateFetcher(decisionReviewFacade(rev), t, act, null, ledger);
  const trackFindings = repeatedFindingTracker(repeatedFindingClass);
  const fetcher: GateFetch = async () => trackFindings(await baseFetcher());
  if (baseFetcher.invalidateDigest !== undefined) {
    fetcher.invalidateDigest = () => baseFetcher.invalidateDigest?.();
  }
  return {
    fetcher,
    decisionFetcher: async () => trackFindings(await baseDecisionFetcher()),
  };
}

/** Flags, auth, hosts — everything before the first poll. */
function setupCycle(argv: string[]): MergeCtx {
  const cfg = loadBroConfig();
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: cfg.connectors });
  const rev = reviewHost(undefined, cfg.connectors);
  const queue = mergeQueueHost(undefined, cfg.connectors);
  if (queue) {
    ensureAuth('mergeQueue', { dir: process.cwd() }, { prefer: cfg.connectors });
  }
  const t = resolvePr(rev, argv, 'strict');
  const method = mergeMethod(argv);
  if (!method) {
    process.exit(2);
  }
  const cache = prStateCache(process.cwd());
  const json = argv.includes('--json');
  // every status print (own + shared act helpers) is chatter — under
  // --json only the verdict line belongs on stdout
  if (json) console.log = console.error;
  const ledger = resolveLedger(process.cwd());
  const repeatedFindingClass = { value: false };
  const { fetcher, decisionFetcher } = cycleFetchers(
    rev,
    t,
    cfg.act,
    cache,
    ledger,
    repeatedFindingClass
  );
  return {
    rev,
    host: facadeName('reviews', { dir: process.cwd() }, { prefer: cfg.connectors }),
    queue,
    t,
    argv,
    json,
    method,
    fetcher,
    decisionFetcher,
    opts: waitOpts(rev, t, argv, parseTiming(argv), cache, 'merge wait') ?? {},
    started: Date.now(),
    cache,
    threadsAtStart: [],
    repeatedFindingClass,
  };
}

/** A draft gates nothing — mark ready on the host and refresh the
 *  feed entry. Returns the snapshot the cycle opened on (the retro
 *  reads its thread ids). */
function readyPhase(ctx: MergeCtx, first: Awaited<ReturnType<MergeCtx['fetcher']>>): boolean {
  if (first.state.state !== 'OPEN' || !first.state.isDraft) return true;
  try {
    markReady(ctx);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return false;
  }
  // the ready flip obsoletes the feed entry — the gate must fetch the
  // post-ready state, not re-serve the draft snapshot it blocked on
  ctx.cache?.invalidate(ctx.t);
  note(ctx, `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} marked ready`);
  emitLifecycle(process.cwd(), {
    kind: 'gate',
    pr: ctx.t.pr,
    to: 'ready',
    detail: { via: 'merge', sha: first.state.headSha },
  });
  return true;
}

/** Settle's failure exit — one shape for closed / timeout / armed-timeout. */
function settleFail(
  ctx: MergeCtx,
  res: GateWaitResult,
  verdict: string,
  state: PrActState
): undefined {
  emitVerdict(gateVerdict(ctx, res), verdict, state, ctx.argv);
  if (ctx.armedNote !== undefined) {
    console.error(
      `merge: ${ctx.armedNote} on ${termPr(ctx, ctx.t.repo, ctx.t.pr)} — poll timed out; ` +
        'the host still owns the merge'
    );
  }
  process.exitCode = 1;
  return undefined;
}

/** The settle poll after a merge was armed or enqueued — the gate
 *  waits for *green*, settle waits for *terminal*: a green-but-still-open
 *  PR is the host mid-merge, not a timeout. Returns the landed state or
 *  reports and exits. */
async function settlePhase(ctx: MergeCtx, res: GateWaitResult): Promise<PrActState | undefined> {
  const deadline = Date.now() + (ctx.opts.timeoutMs ?? 45 * 60_000);
  const interval = ctx.opts.intervalMs ?? 60_000;
  // the gate's marker ended with its wait — settle is a fresh watch so a
  // session dying mid-landing still leaves a rearmable promise
  const marker = ctx.opts.watch ? watchBegin(ctx.opts.watch.dir, ctx.opts.watch) : null;
  try {
    return await settlePoll(ctx, res, deadline, interval);
  } finally {
    watchEnd(marker);
  }
}

async function settlePoll(
  ctx: MergeCtx,
  res: GateWaitResult,
  deadline: number,
  interval: number
): Promise<PrActState | undefined> {
  const follow = await fetchBounded(ctx);
  if (follow.state.state === 'MERGED') return follow.state;
  if (follow.state.state !== 'OPEN') return settleFail(ctx, res, 'closed', follow.state);
  // threads that landed after arming reopen the gate — an armed --auto
  // merge lands blind to them (bro-gqn54): disarm and let the outer
  // loop re-verify before anything lands. An external merge queue owns
  // the landing outright and can't be disarmed from here.
  if (ctx.armedNote === 'auto-merge armed' && follow.state.openThreads > 0) {
    note(
      ctx,
      `merge: ${follow.state.openThreads} new unresolved thread(s) post-arm — ` +
        'disarming auto-merge, re-entering the gate'
    );
    disarmAutoMerge(ctx);
    ctx.reenterGate = true;
    return undefined;
  }
  const remain = deadline - Date.now();
  if (remain <= 0) {
    return settleFail(ctx, res, ctx.armedNote ? 'armed-timeout' : 'timeout', follow.state);
  }
  // never sleep past the deadline — a huge --interval must not smear
  // a small --timeout
  await new Promise(r => setTimeout(r, Math.min(interval, remain)));
  return settlePoll(ctx, res, deadline, interval);
}

/** Bounded fetch retries — a transient host hiccup mid-wait must not
 *  abort the cycle. `attempts` total tries, 5s apart. */
async function fetchBounded(
  ctx: MergeCtx,
  attempts = 3,
  n = 0
): Promise<Awaited<ReturnType<MergeCtx['fetcher']>>> {
  try {
    return await ctx.fetcher();
  } catch (err) {
    // Wrapper quota is deterministic infrastructure backpressure, not a
    // transient host hiccup: every immediate retry is blocked before gh
    // reaches GitHub and only burns the same budget. Surface the retry hint.
    if (isDevinGhQuotaError(err) || n + 1 >= attempts) throw err;
    ctx.opts.onError?.(err, n + 1);
    await new Promise(r => setTimeout(r, 5_000));
    return fetchBounded(ctx, attempts, n + 1);
  }
}

/** The fresh evidence is a merge decision only when it describes the same
 *  open head through a still-green gate. Early returns keep terminal-state
 *  rejection independent from head-drift rejection. */
function usableFreshDecision(fresh: GateFetchResult, res: GateWaitResult): boolean {
  if (fresh.state.headSha !== res.state.headSha) return false;
  if (!fresh.gate.ok) return false;
  return fresh.state.state === 'OPEN';
}

/** One genuinely fresh decision read. Null means the head moved or the
 *  fresh gate is no longer green; otherwise the returned snapshot carries
 *  the fresh state, so mergeRoute/labels and the pinned merge all consume
 *  the same evidence that validated the decision. Exported for focused
 *  regression tests. */
export async function freshGateDecision(
  fetcher: ReturnType<typeof gateStateFetcher>,
  res: GateWaitResult,
  invalidate: () => void
): Promise<GateWaitResult | null> {
  invalidate();
  const fresh = await fetcher();
  // A terminal PR is never a merge decision, even with an unchanged head
  // and an ok gate: evaluateExitGate reports MERGED/CLOSED as green by
  // design, and the head SHA does not move when the PR lands externally.
  // Re-entering the gate lets the normal path handle already-merged and
  // closed terminal states instead of attempting a doomed mutation.
  if (!usableFreshDecision(fresh, res)) {
    return null;
  }
  return { ...res, state: fresh.state, gate: fresh.gate };
}

/** The merge decision probe bypasses both digest pinning and the shared
 *  pollers' cache; invalidating the shared entry and the polling digest pin
 *  keeps other pollers from serving the pre-decision snapshot as fresh
 *  evidence afterward. */
function gateDecision(ctx: MergeCtx, res: GateWaitResult): Promise<GateWaitResult | null> {
  return freshGateDecision(ctx.decisionFetcher, res, () => {
    ctx.cache?.invalidate(ctx.t);
    // Scanner annotations are gate evidence outside the digest inputs: a
    // fresh decision can expose a new finding while the digest is unchanged.
    // Drop the polling pin too, or re-entering the gate would re-serve the
    // pinned green state forever instead of reporting the finding.
    ctx.fetcher.invalidateDigest?.();
  });
}

/** Disarm the host's auto-merge — post-arm threads reopen the gate, so
 *  whatever the host was about to land must be re-verified first. */
function disarmAutoMerge(ctx: MergeCtx): void {
  if (ctx.host !== 'github') return;
  const r = ghTry(['pr', 'merge', String(ctx.t.pr), '--disable-auto', '-R', ctx.t.repo]);
  if (r.code !== 0) {
    const err = r.err || r.out;
    if (directMergeFailureMode(err) === 'quota') {
      throw new Error(err);
    }
    console.error(`merge: --disable-auto refused (${err})`);
  }
  ctx.armedNote = undefined;
}

/** The armed path — gh --auto hands landing to the host; settle watches. */
function armedSettle(ctx: MergeCtx, res: GateWaitResult): Promise<PrActState | undefined> {
  note(ctx, `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} — auto-merge armed (${ctx.method})`);
  emitLifecycle(process.cwd(), {
    kind: 'gate',
    pr: ctx.t.pr,
    to: 'automerge',
    detail: { via: 'merge', sha: res.state.headSha, method: ctx.method },
  });
  ctx.armedNote = 'auto-merge armed';
  return settlePhase(ctx, res);
}

/** The pinned path — landPr merges directly or enqueues on the
 *  configured external queue (which owns the landing from there). */
function pinnedLand(ctx: MergeCtx, res: GateWaitResult): Promise<PrActState | undefined> {
  const head = landPr(
    ctx.rev,
    ctx.t,
    {
      method: ctx.method,
      admin: ctx.argv.includes('--admin'),
      route: res.state.mergeRoute,
      labels: res.state.labels,
    },
    { ref: res.state.headRef, sha: res.state.headSha },
    ctx.queue
  );
  if (head !== undefined) {
    ctx.mergedEventEmitted = true; // landPr emitted 'merged' itself
    return Promise.resolve(mergedDecisionState(res.state));
  }
  if (process.exitCode === 1) {
    emitVerdict(gateVerdict(ctx, res), 'merge-failed', res.state, ctx.argv);
    return Promise.resolve(undefined);
  }
  // enqueued on an external merge queue — settle is still a poll
  ctx.armedNote ??= 'merge queued';
  return settlePhase(ctx, res);
}

/** Direct merge while the just-verified gate snapshot is fresh — the
 *  sha pin lands exactly the head the gate saw, leaving no window for
 *  post-arm threads (bro-gqn54). 'refused' hands off to the armed
 *  fallback; a non-MERGED answer means a merge queue owns the landing. */
type DirectLandOutcome = 'landed' | 'queued' | 'refused' | 'unavailable';

/** Classify a failed direct mutation before choosing a fallback. Host
 *  refusals (base policy, head mismatch, permissions) may legitimately
 *  cascade; wrapper quota never reached the host, so every fallback would
 *  hit the same infrastructure wall. Exported for focused regression tests. */
export function directMergeFailureMode(error: unknown): 'quota' | 'refusal' {
  const text = error instanceof Error ? error.message : String(error);
  return isDevinGhQuotaError(error) || isDevinGhQuotaText(text) ? 'quota' : 'refusal';
}

/** A successful direct merge mutation is authoritative completion
 *  evidence: the pre-mutation snapshot still carries the gate evidence,
 *  but its PR state must not continue to report OPEN. Zero host calls —
 *  the successful mutation already proved the terminal transition.
 *  Exported for focused regression tests. */
export function mergedDecisionState(state: PrActState): PrActState {
  return { ...state, state: 'MERGED' };
}

function tryDirectLand(ctx: MergeCtx, res: GateWaitResult): DirectLandOutcome {
  try {
    const after = ctx.rev.mergePr(ctx.t, {
      method: ctx.method,
      expectedHeadSha: res.state.headSha,
      deleteBranch: true,
      admin: ctx.argv.includes('--admin'),
      route: res.state.mergeRoute,
    });
    if (after === 'MERGED') {
      note(ctx, `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} merged (${ctx.method})`);
      ctx.mergedEventEmitted = true;
      emitLifecycle(process.cwd(), {
        kind: 'merge',
        pr: ctx.t.pr,
        to: 'merged',
        detail: { via: 'merge', sha: res.state.headSha, method: ctx.method },
      });
      return 'landed';
    }
    note(
      ctx,
      `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} accepted but state=${after} — ` +
        'a merge queue owns the landing'
    );
    emitLifecycle(process.cwd(), {
      kind: 'merge',
      pr: ctx.t.pr,
      to: 'enqueued',
      detail: { via: 'merge', sha: res.state.headSha, state: after },
    });
    return 'queued';
  } catch (err) {
    if (directMergeFailureMode(err) === 'quota') {
      stopForGhQuota('direct merge', err instanceof Error ? err.message : String(err));
      return 'unavailable';
    }
    console.error(
      `merge: direct merge refused — ${err instanceof Error ? err.message : String(err)}; ` +
        'trying auto-merge'
    );
    return 'refused';
  }
}

/** Gate green: land the verified head directly, or fall back to armed
 *  auto-merge / the external queue. Returns the landed state or exits. */
async function landPhase(ctx: MergeCtx, res: GateWaitResult): Promise<PrActState | undefined> {
  const decision = await gateDecision(ctx, res);
  if (decision === null) {
    note(ctx, 'merge: gate state moved since green — re-entering the gate');
    const again = await gatePhase(ctx);
    if (again === undefined) return undefined;
    // An external actor may have landed the PR while the decision fetch
    // was rejecting the terminal snapshot. gatePhase passes MERGED through
    // as terminal success; sending it back into gateDecision would reject
    // it forever as not-OPEN.
    if (again.state.state === 'MERGED') return again.state;
    return landPhase(ctx, again);
  }
  warnHumanOwned(ctx.rev, ctx.t, decision.state.labels);
  // a configured merge queue owns landing — direct or armed, gh can't
  // bypass it
  if (ctx.queue) return pinnedLand(ctx, decision);
  const direct = tryDirectLand(ctx, decision);
  if (direct === 'landed') return mergedDecisionState(decision.state);
  if (direct === 'queued') {
    ctx.armedNote ??= 'merge queued';
    return settlePhase(ctx, decision);
  }
  if (direct === 'unavailable') return undefined;
  const auto = enableAutoMerge(ctx);
  if (auto === 'armed') return armedSettle(ctx, decision);
  if (auto === 'unavailable') return undefined;
  return pinnedLand(ctx, decision);
}

/** The act exit-gate poll, verbatim. A green gate (or a terminal
 *  state) passes through; a settled blocker reports and ends the run
 *  — re-entry resumes, finished phases no-op. */
async function gatePhase(ctx: MergeCtx): Promise<GateWaitResult | undefined> {
  let res = await waitForGate(ctx.fetcher, ctx.opts);
  if (!res.gate.ok && !res.timedOut && res.state.state === 'OPEN') {
    // a settled-blocked verdict is a decision point, and the feed is a
    // pollers' cache (bro-amnmo): a thread resolved since the last fetch
    // must not end the run on a stale read — invalidate and run the wait
    // again so its first read is fresh. A genuinely blocked PR costs one
    // extra fetch (the re-run settles immediately); a stale one re-enters
    // the full transition logic — BEHIND branch-updates included
    ctx.cache?.invalidate(ctx.t);
    res = await waitForGate(ctx.fetcher, ctx.opts);
  }
  const verdict = gateVerdict(ctx, res);
  if (!res.gate.ok && res.state.state === 'OPEN') {
    for (const b of res.gate.blockers) {
      console.error(`  blocker: ${b}`);
    }
    console.error(
      `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} blocked — fix and re-run; ` +
        'finished phases no-op on re-entry'
    );
    emitVerdict(verdict, 'blocked', res.state, ctx.argv);
    process.exitCode = 1;
    return undefined;
  }
  if (res.state.state === 'CLOSED') {
    console.error(`error: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} is CLOSED — nothing to merge`);
    emitVerdict(verdict, 'closed', res.state, ctx.argv);
    process.exitCode = 1;
    return undefined;
  }
  if (res.timedOut) {
    // a green read the wait could not prove — the deadline expired
    // inside the review-settle window (bro greenSettle). Landing here
    // would reopen the review-vs-arm race the window exists to close;
    // the run costs one re-entry once the window has held
    console.error(
      `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} wait timed out before the green gate proved itself — ` +
        're-run; finished phases no-op on re-entry'
    );
    emitVerdict(verdict, 'timeout', res.state, ctx.argv);
    process.exitCode = 1;
    return undefined;
  }
  return res;
}

/** The cycle's first read — a transient host error aborts the run before
 *  any phase; one retry keeps a hiccup from killing a re-entry. */
async function firstFetch(ctx: MergeCtx): Promise<Awaited<ReturnType<MergeCtx['fetcher']>>> {
  return fetchBounded(ctx, 2);
}

/** One act-gate snapshot the cycle acted on — the green gate it landed
 *  through, or the record a re-entry found already MERGED. */
export interface MergeGateSnapshot {
  state: PrActState;
  gate: GateWaitResult['gate'];
}

/** Programmatic watchers on one merge cycle (BRO-21 `bro ship`): the
 *  composer reads what the cycle saw instead of re-deriving it. Every
 *  hook is optional; a hook never steers the cycle. */
export interface MergeObserver {
  /** the gate snapshot the landing went through — fires again when a
   *  settle re-enters the gate, so the last call is the final one */
  onGate?(snap: MergeGateSnapshot): void;
  /** the PR landed (this cycle or before it) — the landed state */
  onLanded?(state: PrActState): void;
}

export async function runMergeCommand(argv: string[]): Promise<void> {
  await runMergeCycle(argv);
}

/** `bro merge` as a callable cycle — the CLI entry and `bro ship`'s
 *  merge stage share it, so ship composes the pinned-merge semantics
 *  (R8) rather than reimplementing them. */
export async function runMergeCycle(argv: string[], observer: MergeObserver = {}): Promise<void> {
  if (hasHelpFlag(argv)) usage();
  const ctx = setupCycle(argv);
  ctx.observer = observer;
  try {
    await reconcileOutcomes(process.cwd());
  } catch {
    /* housekeeping, never a gate */
  }

  const first = await firstFetch(ctx);
  ctx.threadsAtStart = first.state.threads.map(th => th.id);
  if (await alreadyLanded(ctx, first)) return;
  if (!readyPhase(ctx, first)) return;

  await landCycle(ctx);
}

/** gate → land, looping while settle re-opens the gate: post-arm
 *  threads disarm --auto and the gate re-verifies before the next
 *  landing attempt — finished phases stay no-ops. */
async function landCycle(ctx: MergeCtx): Promise<void> {
  for (;;) {
    const res = await gatePhase(ctx);
    if (res === undefined) return;
    ctx.observer?.onGate?.({ state: res.state, gate: res.gate });
    ctx.reenterGate = false;
    const landed = res.state.state === 'MERGED' ? res.state : await landPhase(ctx, res);
    if (landed !== undefined) {
      await finishCycle(ctx, res, landed);
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- landPhase's nested settle/disarm path can set this after the reset above
    if (!ctx.reenterGate) return;
  }
}

/** Re-entry on a landed PR: phases all no-op — report the record, never
 *  re-record it (retro/bead writes don't replay). */
async function alreadyLanded(
  ctx: MergeCtx,
  first: Awaited<ReturnType<MergeCtx['fetcher']>>
): Promise<boolean> {
  if (first.state.state !== 'MERGED') return false;
  ctx.observer?.onGate?.({ state: first.state, gate: first.gate });
  ctx.observer?.onLanded?.(first.state);
  // discharge owns the one post-merge sweep, using the labels already in
  // evidence; a second sweep here would repeat the same host work.
  note(ctx, `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} already MERGED`);
  emitVerdict(
    gateVerdict(ctx, { ...first, polls: 0, timedOut: false }),
    'already-merged',
    first.state,
    ctx.argv
  );
  await discharge(ctx, first.state);
  return true;
}

/** --bead close + outcome record — one shape for the early and the
 *  full-cycle success paths. */
async function discharge(ctx: MergeCtx, state: PrActState): Promise<void> {
  sweepMergedPrLabels(ctx.rev, ctx.t, state.labels);
  const bead = flag(ctx.argv, '--bead');
  if (bead !== undefined) {
    closeLandedBead(ctx.rev, ctx.t, bead);
  }
  await reportActOutcome(ctx.argv, ctx.t, state, 'merged');
}

/** The success tail — merged event (unless landPr emitted its own),
 *  verdict on the LANDED state, bead close, outcome, cycle retro. */
async function finishCycle(ctx: MergeCtx, res: GateWaitResult, landed: PrActState): Promise<void> {
  note(ctx, `merge: ${termPr(ctx, ctx.t.repo, ctx.t.pr)} MERGED`);
  ctx.observer?.onLanded?.(landed);
  if (!ctx.mergedEventEmitted) {
    emitLifecycle(process.cwd(), {
      kind: 'merge',
      pr: ctx.t.pr,
      to: 'merged',
      // the landed SHA, not the gate-green one — auto-merge and merge
      // queues land a head the gate never saw
      detail: { via: 'merge', sha: landed.headSha },
    });
  }
  emitVerdict(gateVerdict(ctx, res), 'merged', landed, ctx.argv);

  await discharge(ctx, landed);

  // —— phase: retro ——
  if (!ctx.argv.includes('--no-retro')) {
    recordCycleRetro(ctx, res, landed);
  }
}

function gateVerdict(ctx: MergeCtx, res: GateWaitResult): Record<string, unknown> {
  return {
    pr: ctx.rev.prLink(ctx.t.repo, ctx.t.pr),
    open_threads: res.gate.open_threads,
    fix_rounds: res.gate.fix_rounds,
    polls: res.polls,
    timed_out: res.timedOut,
    blockers: res.gate.blockers,
  };
}

function emitVerdict(
  base: Record<string, unknown>,
  verdict: string,
  state: PrActState,
  argv: string[]
): void {
  if (argv.includes('--json')) {
    // console.log is stderr under --json — the verdict is stdout's only line
    process.stdout.write(`${JSON.stringify({ ...base, verdict, state: state.state })}\n`);
  } else {
    console.log(`merge: verdict=${verdict}`);
  }
}

/** The cycle's evidence as a retro record — resolved threads, blockers
 *  the run saw, fix rounds, wall time — plus one backlog action that
 *  turns the raw findings into prevention work. A failed retro write
 *  warns; it never un-merges (spec: infra failures don't block). */
function recordCycleRetro(ctx: MergeCtx, res: GateWaitResult, landed: PrActState): void {
  const { state } = res;
  const { threadsAtStart, started } = ctx;
  // structured record — markdown form, never terminal escapes (review #1254)
  const link = ctx.rev.prLink(ctx.t.repo, ctx.t.pr);
  const minutes = Math.round((Date.now() - started) / 60_000);
  const slot = acquireRetroSlot();
  try {
    const classifyAlreadyFiled = hasOpenClassifyBeadForPr(
      taskStore().list({ all: true, limit: 0 }),
      ctx.t.pr
    );
    const retro = recordRetro({
      what: `merge cycle for ${link}: ${threadsAtStart.length} thread(s) at start, ${state.fixRounds} fix round(s), ${minutes}m wall`,
      why: 'full MR cycle retro — `bro merge` records what the gate and reviewers surfaced so prevention lands where the finding lives',
      scope: 'project',
      // a cycle retro answers no wtf — without the explicit null
      // recordRetro closes whichever single wtf bead happens to be open
      wtf: null,
      evidence: [
        `pr: ${link}`,
        // the landed head, not the gate-green one — the queue may have
        // landed a commit the gate snapshot predates
        `head: ${landed.headSha}`,
        `threads at start: ${threadsAtStart.length ? threadsAtStart.join(', ') : 'none'}`,
        `threads at land: ${landed.threads.length ? landed.threads.map(t => t.id).join(', ') : 'none'}`,
        `blockers seen: ${res.gate.blockers.length ? res.gate.blockers.join('; ') : 'none'}`,
        `fix rounds: ${state.fixRounds}`,
        `wall time: ${minutes}m`,
      ],
      actions: mergeCycleActions(
        link,
        threadsAtStart.length,
        state.fixRounds,
        classifyAlreadyFiled,
        ctx.repeatedFindingClass.value
      ),
    });
    console.log(`merge: retro recorded as ${retro.retroId}`);
  } catch (err) {
    console.error(
      `merge: retro record failed — ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    if (slot.kind === 'acquired') releaseMergeSlot();
  }
}

/** Wait for the rig-global slot rather than treating unrelated contention as
 *  evidence that this PR already has a classify bead. */
function acquireRetroSlot(): ReturnType<typeof acquireMergeSlot> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const slot = acquireMergeSlot();
    if (slot.kind !== 'held') return slot;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  return acquireMergeSlot();
}
