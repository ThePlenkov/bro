/**
 * `bro act wait` — the gate-watcher cluster: the poll loop and its
 * options, the settled-tail verdicts, the detached spawn that survives
 * the arming session, and the rearm pass that resurrects dead watch
 * markers. Extracted from act.ts verbatim; settleWait's three outcome
 * branches became named helpers (settleMergedWait, settleUnlandedWait)
 * behind a shared WaitSettleCtx.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  bareUrl,
  checkHistory,
  type ExitGate,
  evaluateExitGate,
  fetchPrActState,
  type GateWaitResult,
  hasRecentBlockedVerdict,
  listWatches,
  type PrActState,
  prStateCache,
  type RearmPlan,
  type RearmResult,
  rearmWatches,
  resolveLedger,
  gatePending,
  staleStatus,
  waitForGate,
  watchMarkerKind,
  watchVerdict,
  writeHandoff,
  digestGatedFetcher,
} from '@broject/act';
import {
  acquireFileLock,
  CommandError,
  emitLifecycle,
  ensureAuth,
  facade,
  gitCommonDir,
  supervise,
  type PrTarget,
  type ReviewFacade,
  reviewHost,
  EXIT,
} from '@broject/core';
import { githubPrWake } from '@broject/github';
import { loadBroConfig } from '../plugins.ts';
import { type ResolvedTarget, type ResolveMode, resolvePr } from './act-args.ts';
import {
  closeBeadIfLanded,
  closeLandedBead,
  cmdMerge,
  harvestClosedPr,
  reportActOutcome,
  sweepMergedPrLabels,
} from './act-land.ts';
import { landedLine, landedPhrase, printStatus, settledLabel, waitVerdict } from './act-report.ts';
import { flag } from './args.ts';
import { reconcileOutcomes } from './outcome-report.ts';
import { SELF_ENTRY } from './self-entry.ts';

/** Stop-guard contract with the `mr-act-open` guard (user config
 *  guard.defs): while this flag exists, a session may not end silently on
 *  a watched MR. Arming a detached watcher writes it; a green or
 *  externally-closed settle clears it. A blocked or timed-out settle
 *  deliberately keeps it — that is the "do not hand the blocked loop back
 *  without acting" rule made mechanical. */
const GUARD_FLAG_RELATIVE = join('.bro', 'mr-act-open.flag');

/** The exclude pattern covers the flag — and its atomic-write sibling —
 *  wherever the wait's cwd sat: a `.bro/` dir is created per cwd, and a
 *  root-anchored pattern would miss a subdirectory run. The doublestar
 *  prefix matches the worktree root too. */
const GUARD_FLAG_EXCLUDE_PATTERN = '**/.bro/mr-act-open.flag*';

export function guardFlagPath(dir: string): string {
  return join(dir, GUARD_FLAG_RELATIVE);
}

/** The flag's lines are the outstanding WATCHED WAITS — one line per
 *  owner, so two detached waits on the same pr are two owners and a
 *  failed attempt's rollback removes only its own line (coderabbit
 *  #1878). */
function readGuardPrs(path: string): number[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path; reads the outstanding prs back
  return readFileSync(path, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^\d+$/.test(line))
    .map(line => Number(line));
}

/** Replace the flag atomically — tmp then rename, so a reader never
 *  sees a torn ownership list (coderabbit #1878). */
function writeGuardFlag(path: string, prs: number[]): void {
  const tmp = `${path}.tmp`;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path; content is resolved pr numbers, never caller input
  writeFileSync(tmp, `${prs.join('\n')}\n`);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path
  renameSync(tmp, path);
}

/** The guard flag's read-modify-write runs under one repo-scoped lock —
 *  two concurrent waits arm or clear through the same critical section,
 *  so neither write can resurrect a stale pr list (greptile #1878).
 *  Returns false when the lock could not be taken: callers refuse the
 *  mutation rather than run it unlocked — proceeding unlocked defeats
 *  the ownership protection exactly when serialization is unavailable
 *  (coderabbit #1878). */
function withGuardLock(dir: string, section: () => void): boolean {
  const common = gitCommonDir(dir);
  if (common === null) {
    section(); // outside a repo the flag is single-owner anyway
    return true;
  }
  let release: () => void;
  try {
    release = acquireFileLock(join(common, 'bro', 'guard-flag.lock'), {
      label: 'guard flag lock',
    });
  } catch {
    return false;
  }
  try {
    section();
  } finally {
    release();
  }
  return true;
}

export function armGuardFlag(dir: string, pr: number): void {
  const path = guardFlagPath(dir);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is bro's own cwd and the tail is a constant; the flag lives under the repo's .bro/ dir
  mkdirSync(dirname(path), { recursive: true });
  if (
    !withGuardLock(dir, () => {
      let prs: number[] = [];
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path; existence probe only
        prs = existsSync(path) ? readGuardPrs(path) : [];
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          // an unreadable flag is someone's live ownership — refusing the
          // arm keeps it, and the spawn's error path reports the refusal
          throw err;
        }
        prs = []; // vanished between the probe and the read — nothing to lose (kilo #1878)
      }
      // always a new line — this attempt owns its own rollback
      prs.push(pr);
      writeGuardFlag(path, prs);
      excludeGuardFlagFromGit(dir);
    })
  ) {
    throw new CommandError(
      'error: the guard flag lock is held — refusing to arm without serialization',
      { kind: 'runtime' }
    );
  }
}

/** The flag is the wait's own runtime state — keep it out of every
 *  dirty-file check (cleanup keeps a "dirty" worktree, never force-
 *  removes it) via the repo-local git exclude, never the committed
 *  .gitignore. Best-effort: outside a git repo there is nothing to
 *  exclude, and an unwritable exclude only costs the dirtiness. */
function excludeGuardFlagFromGit(dir: string): void {
  const common = gitCommonDir(dir);
  if (common === null) return;
  try {
    const infoDir = join(common, 'info');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- bro's own repo-local git info dir, derived from the git common dir
    mkdirSync(infoDir, { recursive: true });
    const exclude = join(infoDir, 'exclude');
    let existing = '';
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- same repo-local git exclude; reads back before appending
      existing = readFileSync(exclude, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // no exclude file (deleted, or a bare init) — start one fresh (coderabbit #1878)
    }
    if (
      existing.split('\n').some(line => {
        const trimmed = line.trim();
        return trimmed === GUARD_FLAG_EXCLUDE_PATTERN || trimmed === GUARD_FLAG_RELATIVE;
      })
    ) {
      return;
    }
    const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n';
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same repo-local git exclude; appends the flag rule, preserving every local ignore rule
    writeFileSync(exclude, `${existing}${prefix}${GUARD_FLAG_EXCLUDE_PATTERN}\n`);
  } catch {
    /* exclude is polish — the flag arms either way */
  }
}

/** Clear this pr's ownership from the guard flag.
 *
 *  - `settle` — the pr reached GREEN/MERGED/CLOSED: it is no longer
 *    actionable, so EVERY outstanding watch on it retires, including
 *    blocked or timed-out attempts a retry resolved (greptile #1878).
 *  - `rollback` — a failed start: removes exactly this attempt's own
 *    line; a live earlier watch on the same pr keeps its ownership
 *    (coderabbit #1878). */
export function clearGuardFlag(
  dir: string,
  pr: number,
  mode: 'settle' | 'rollback' = 'settle'
): void {
  const path = guardFlagPath(dir);
  if (
    !withGuardLock(dir, () => {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path; existence probe only
      if (!existsSync(path)) return;
      let prs: number[];
      try {
        prs = readGuardPrs(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          // ownership unproven means deletion unproven — an unreadable flag
          // stays for its owner (greptile/amazon-q #1878)
        }
        return; // unreadable or vanished between the probe and the read — leave it
      }
      if (prs.length === 0) {
        // an ownerless flag (empty or corrupt) belongs to whoever clears first
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path; only the owner pr removes it
          unlinkSync(path);
        } catch {
          // best-effort — a failed remove leaves the flag for its owner (coderabbit #1878)
        }
        return;
      }
      const idx = prs.indexOf(pr);
      if (idx === -1) return; // another watcher's prs stay untouched
      const rest = (() => {
        if (mode === 'rollback') {
          // this attempt's line only — a live earlier watch keeps its ownership
          return [...prs.slice(0, idx), ...prs.slice(idx + 1)];
        }
        // a settled pr is no longer actionable — retire every watch on it.
        // The exception is a watch still RUNNING for this flag's own
        // directory (a watch-only wait settling while a --merge wait
        // keeps polling): its settle would be its own last act, so it
        // keeps one line. Supervisor heartbeats never clear a flag, and
        // another worktree's wait owns its own — neither counts.
        const liveHere = listWatches(dir).some(
          l =>
            l.alive &&
            l.watch.pr === pr &&
            watchMarkerKind(l.file, l.watch) === 'wait' &&
            (l.watch.workdir === undefined || l.watch.workdir === dir)
        );
        return liveHere ? [pr, ...prs.filter(p => p !== pr)] : prs.filter(p => p !== pr);
      })();
      try {
        if (rest.length === 0) {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned guard-flag path; only the owner pr removes it
          unlinkSync(path);
        } else {
          writeGuardFlag(path, rest);
        }
      } catch {
        // best-effort — a failed rewrite leaves the old list; the next
        // settle (or the TTL prune) retries (coderabbit #1878)
      }
    })
  ) {
    console.error('warning: the guard flag lock is held — the flag stays as-is');
  }
}

/** Both wait paths open the same way — authenticate the review connector,
 *  build the facade, resolve the PR. Only the strictness differs: the
 *  detached arm always refuses without a target, the foreground wait
 *  reads leniently unless it will merge. */
function openWaitTarget(
  argv: string[],
  mode: ResolveMode
): { rev: ReviewFacade; t: ResolvedTarget } {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const t = resolvePr(rev, argv, mode);
  return { rev, t };
}

/** The cadence flags parse once and refuse once — the foreground wait and
 *  the detached arm share the same numbers, so a typo'd flag fails
 *  identically in either path. */
function parseWaitCadence(argv: string[]): { interval: number; timeout: number } {
  const interval = Number(flag(argv, '--interval') ?? '60');
  const timeout = Number(flag(argv, '--timeout') ?? '45');
  if (!Number.isFinite(interval) || interval <= 0 || !Number.isFinite(timeout) || timeout <= 0) {
    console.error('error: --interval/--timeout must be positive numbers (seconds/minutes)');
    throw new CommandError('', EXIT.usage);
  }
  return { interval, timeout };
}

/** `bro act wait` — the gate-watcher as a primitive: poll until nothing is
 *  pending (gate green, threads/failures to act on, or timeout), print the
 *  verdict. `--merge` lands the PR when the gate settles OK — the whole
 * "watcher + merge on green" loop in one backgroundable command. */
export async function cmdWait(argv: string[]): Promise<void> {
  // a strategy conflict dooms the post-wait merge — refuse up front so
  // the error reads on this stderr, not in a detached child's log after
  // the whole wait already ran
  if (argv.includes('--squash') && argv.includes('--rebase')) {
    console.error('error: conflicting merge strategies: --squash --rebase');
    throw new CommandError('', EXIT.usage);
  }
  if (argv.includes('--detach')) {
    return cmdWaitDetach(argv);
  }
  const { rev, t } = openWaitTarget(argv, argv.includes('--merge') ? 'strict' : 'read');
  // a watcher's startup drains the outcome outbox — intents a crashed
  // merge/report pass left undelivered retry here (spec bro-0ykhg.4);
  // housekeeping, never a gate on the wait itself
  try {
    await reconcileOutcomes(process.cwd());
  } catch {
    /* reconciliation is best-effort — the next pass retries */
  }
  const act = loadBroConfig().act;
  const { interval, timeout } = parseWaitCadence(argv);
  // the wait's polls ride the shared feed — loop/watch/drive passes
  // share the same entries; the settle→merge dispatch re-gates
  // uncached inside cmdMerge, so a cached green never lands a PR
  const cache = prStateCache(process.cwd());
  const ledger = resolveLedger(process.cwd());
  const fetcher = gateStateFetcher(rev, t, act, cache, ledger);
  const wOpts = waitOpts(rev, t, argv, { interval, timeout }, cache) ?? {};
  // the coverage relay (#1847): the handoff write rides the retire
  // path itself, BEFORE the watch marker comes down. Writing it in
  // settleUnlandedWait left a window — marker down, handoff not yet
  // written — where a dying process uncovered the PR entirely.
  wOpts.beforeWatchEnd = result => {
    // the relay fires on ANY exit whose PR is still open — a green
    // no-merge wait that retires quietly leaves nobody owning the
    // merge decision either (greptile on #1846). In merge mode the
    // merge that follows clears the handoff; if it fails, the handoff
    // is exactly the truth that stands
    if (result.state.state === 'OPEN') {
      writeHandoff(process.cwd(), t.pr, {
        owner: flag(argv, '--bead') ?? 'the next session in this repo',
        blockers: result.gate.blockers,
        note: result.timedOut
          ? 'act wait timed out — the gate never proved itself'
          : result.gate.ok
            ? 'act wait proved the gate green — the merge decision returns to the fleet'
            : 'act wait settled blocked by the exit gate',
        merge: argv.includes('--merge'),
        repo: t.repo,
      });
    }
  };
  const deadline = Date.now() + timeout * 60_000;
  let waited = await waitForGate(fetcher, wOpts);
  // bro#1819 — the settle verdict is a one-way door, and the final
  // poll's snapshot can predate reality: a digest-pinned reuse, a
  // shared-cache hit, or an external merge/resolution landing between
  // the last fetch and this moment. The settle branch (merged / blocked
  // / green) must read NOW, not the poll's snapshot — one uncached
  // re-fetch per settle, digest pin dropped. And when that fresh read
  // shows reality went pending again (a push restarted CI at the
  // boundary), a limbo snapshot is no verdict either — the wait resumes
  // on the remaining budget instead of settling (coderabbit on #1843).
  // A failed re-fetch keeps the snapshot: a best-effort verdict beats none.
  let res = waited;
  for (;;) {
    let now: { state: PrActState; gate: ExitGate };
    try {
      now = await (fetcher.fresh?.() ?? fetcher());
    } catch (err) {
      // the fallback IS the stale-verdict hazard this fix exists to close
      // — say so on stderr, or a silent fallback recreates #1819 with no
      // signal (kilo on #1843). The settle still owes its best-effort
      // verdict; the note is what separates it from a proven one.
      console.error(
        `act wait: settle-time re-fetch failed (${err instanceof Error ? err.message : String(err)}) — verdict reads the poll snapshot, not live state`
      );
      break;
    }
    // terminal states are a verdict regardless of the clock: a PR that
    // landed before the deadline expired inside a pending poll is
    // MERGED, never 'timed out' (codeant/kilo/greptile on #1843). An
    // OPEN state keeps the timeout — a green the wait never proved
    // must not merge inside the review-settle window, which is exactly
    // merge.ts's timedOut guard. The same guard covers a green that
    // appears ONLY in this re-fetch: never proven by the poll loop.
    // a proven green is per-head: the proof expires the moment the
    // head moves — CI and reviewers re-arm on the new sha, so green on
    // a moved head is unproven again (kilo on #1843)
    const waitedGreen =
      !waited.timedOut &&
      waited.gate.ok &&
      waited.state.state === 'OPEN' &&
      waited.state.headSha === now.state.headSha;
    const unprovenFreshGreen = now.gate.ok && now.state.state === 'OPEN' && !waitedGreen;
    // the fresh read is the most truthful state any consumer has —
    // publish it. staleStatus compares lifecycle events against the
    // cache entry's fetchedAt; an uncached settle read never wrote one,
    // so the badge could call the authoritative read STALE against a
    // pre-settle timestamp (kilo/coderabbit on #1843, follow-up #1844).
    try {
      cache?.write(t, now.state);
    } catch {
      // a cache write must never turn the settle into a failure
    }
    if ((gatePending(now.state) || unprovenFreshGreen) && Date.now() < deadline) {
      // reality is still in motion — pending CI, or a green the poll
      // loop never proved. With budget left the wait resumes and the
      // loop's own pending/settle machinery earns the verdict (kilo on
      // #1843); only a spent deadline falls through to the timeout
      // verdict below. The shared cache entry can predate this fresh
      // read — drop it, or a cache-riding host (no digest probe)
      // instantly re-settles on the pre-resume snapshot and the loop
      // spins full fetches without sleeping (greptile on #1843).
      cache?.invalidate(t);
      waited = await waitForGate(fetcher, { ...wOpts, timeoutMs: deadline - Date.now() });
      res = waited;
      continue;
    }
    const timedOut = (waited.timedOut && now.state.state === 'OPEN') || unprovenFreshGreen;
    res = { ...now, timedOut, polls: waited.polls };
    break;
  }
  const stale = staleStatus(process.cwd(), t, res.state, cache);
  // the settled wait is one gate verdict — timeout, blocked, externally
  // settled, or green. Poll snapshots inside waitForGate are noise;
  // only the decision journals here.
  emitLifecycle(process.cwd(), {
    kind: 'gate',
    bead: flag(argv, '--bead'),
    pr: t.pr,
    to: waitVerdict(res),
    detail: {
      via: 'act',
      sha: res.state.headSha,
      open_threads: res.gate.open_threads,
      fix_rounds: res.gate.fix_rounds,
      ...(res.gate.blockers.length > 0 ? { blockers: res.gate.blockers } : {}),
    },
  });
  if (argv.includes('--json')) {
    const verdict = landedPhrase(res.state);
    console.log(
      JSON.stringify(
        {
          pr: res.state,
          exit_gate: res.gate,
          timed_out: res.timedOut,
          stale,
          ...(verdict === undefined ? {} : { verdict }),
        },
        null,
        2
      )
    );
  } else {
    printStatus(res.state, res.gate, stale);
    if (res.timedOut) {
      console.log(`wait: timed out after ${timeout}m — still pending`);
    }
  }
  await settleWait({ argv, rev, t, res }, timeout);
}

export interface GateStateFetcher {
  (): Promise<{ state: PrActState; gate: ExitGate }>;
  invalidateDigest?: () => void;
  /** One genuinely fresh full fetch — no digest-pin reuse, no shared
   *  cache. Settle branches and other one-way doors pay for NOW.
   *  Optional: a fetcher with no caching anywhere IS always fresh —
   *  callers fall back to the plain call. */
  fresh?(): Promise<{ state: PrActState; gate: ExitGate }>;
}

/** The fetch+gate closure every poll loop builds on — one place owning
 *  which act knobs feed fetchPrActState and how the exit gate
 *  evaluates, so a composing verb never re-types the closure. */
export function gateStateFetcher(
  rev: ReviewFacade,
  t: ResolvedTarget,
  act: ReturnType<typeof loadBroConfig>['act'],
  cache: ReturnType<typeof prStateCache>,
  ledger: ReturnType<typeof resolveLedger>
): GateStateFetcher {
  const makeFetch = (useCache: boolean) => async () => {
    const state = await fetchPrActState(rev, t, {
      ignoreChecks: act.ignoreChecks,
      selfCheck: act.selfCheck,
      checkHistory: checkHistory(process.cwd()),
      maxRounds: act.maxRounds,
      docsPaths: act.docsPaths,
      docsMaxRounds: act.docsMaxRounds,
      requireApproval: act.requireApproval,
      approvers: act.approvers,
      botPatterns: act.botPatterns,
      noteReviewers: act.noteReviewers,
      // The pinning fetch must bypass the shared 30s state cache
      // (codeant on #1822): the digest is probed NOW, and a cache hit
      // can predate the state the digest describes — pinning the new
      // digest to that stale entry would serve it forever, since every
      // later probe matches. The safe direction is result ≥ digest:
      // probe first, then a genuinely fresh fetch. Quiet polls stay at
      // one probe each; the cache keeps serving non-loop consumers.
      stateCache: useCache ? cache : null,
      resolveLedger: ledger,
    });
    return { state, gate: evaluateExitGate(state, { requireApproval: act.requireApproval }) };
  };
  // Digest-gated polling (bro-s9oy8): a quiet poll costs ONE host probe
  // instead of the full 5-7-call fetch; anything gate-relevant moving
  // re-pins through exactly one full fetch. Hosts without the probe pass
  // straight through — pre-digest behavior.
  const probe =
    rev.prDigestAsync !== undefined
      ? () => rev.prDigestAsync?.(t) ?? Promise.resolve('')
      : rev.prDigest !== undefined
        ? () => Promise.resolve().then(() => rev.prDigest?.(t) ?? '')
        : null;
  if (probe === null) {
    // No probe — nothing is ever pinned under a digest, the stale-pin
    // hazard cannot occur, and the shared cache keeps deduplicating
    // concurrent wait/merge processes exactly as before (kilo on #1822).
    const passthrough = Object.assign(makeFetch(true), { fresh: makeFetch(false) });
    return passthrough;
  }
  const gated = digestGatedFetcher(makeFetch(false), probe);
  const fetcher: GateStateFetcher = Object.assign(async () => (await gated()).result, {
    invalidateDigest: () => gated.invalidate(),
    fresh: makeFetch(false),
  });
  return fetcher;
}

/** The poll loop's knobs — cadence, wake subscription, the session
 *  marker, and the callbacks. `updateBranch` is the "Update branch"
 *  button as a wait step: BEHIND + mergeable is a state to fix, not
 *  to sit on — conflicts still settle for a human. */
export function waitOpts(
  rev: ReviewFacade,
  t: ResolvedTarget,
  argv: string[],
  timing: { interval: number; timeout: number },
  cache: ReturnType<typeof prStateCache>,
  label = 'act wait'
): Parameters<typeof waitForGate>[1] {
  // an auto-resolved target never gets the push: the row is a recency
  // guess, and update-branch writes to the PR (strix CWE-862) — the
  // callback is simply not supplied, not re-flagged off --merge
  const updateBranch =
    t.source === 'auto'
      ? undefined
      : (s: PrActState) => {
          const ok = rev.updateBranch(t, s.headSha);
          console.error(
            `${label} ${rev.prLink(t.repo, t.pr)}: update-branch ${ok ? 'pushed a new head' : 'refused'}`
          );
          // the pushed head obsoletes this PR's feed entry — the next
          // poll must fetch it, not re-serve the pre-update state
          if (ok) cache?.invalidate(t);
          emitLifecycle(process.cwd(), {
            kind: 'gate',
            pr: t.pr,
            to: ok ? 'updated' : 'blocked',
            detail: { via: 'act', action: 'update', sha: s.headSha },
          });
          return ok;
        };
  return {
    intervalMs: timing.interval * 1000,
    timeoutMs: timing.timeout * 60_000,
    // instant green proves nothing about reviewers still writing —
    // Devin Review posts findings as comments, never a check-run, so a
    // bot re-armed by mark-ready is invisible until it posts. The
    // green must hold before it settles (wtf-merge-race)
    greenSettleMs: loadBroConfig().act.reviewSettleMinutes * 60_000,
    // a github:* bus subscription pokes the poll loop early (spec
    // bro-huy5o.7) — broker down arms nothing and the timer rules
    wake: () => githubPrWake(process.cwd(), t.pr),
    // a session-bound watcher that dies with the turn leaves a marker —
    // the session-start hook flags the stale promise (bro-97lk)
    watch: {
      dir: process.cwd(),
      pr: t.pr,
      link: rev.prLink(t.repo, t.pr),
      merge: argv.includes('--merge'),
      cleanup: argv.includes('--cleanup'),
      workdir: process.cwd(),
      bead: flag(argv, '--bead'),
      timeoutMin: timing.timeout,
    },
    onPoll: (s, g) =>
      console.error(
        `${bareUrl(rev.prLink(t.repo, s.pr))}\n${label}: ${staleStatus(process.cwd(), t, s, cache) ? 'STALE ' : ''}threads=${g.open_threads} ci=${g.ci_pending}+${g.ci_failing}f reviewers=${g.reviewers_pending} sast=${g.sast_pending}`
      ),
    onError: (err, n) =>
      console.error(
        `${bareUrl(rev.prLink(t.repo, t.pr))}\n${label}: fetch failed (${n}) — ${err instanceof Error ? err.message : String(err)}`
      ),
    ...(updateBranch ? { updateBranch } : {}),
  };
}

/** The settled wait's moving parts — argv (json/bead/merge flags),
 *  the review host, the resolved target, and the gate result. One
 *  struct so the outcome helpers don't re-list the same four. */
interface WaitSettleCtx {
  argv: string[];
  rev: ReviewFacade;
  t: PrTarget;
  res: GateWaitResult;
}

/** The settled tail — verdict events, the loop-claimed bead's discharge
 *  on external settle, and the green path's optional merge. An external
 *  merge settles the wait before mergeIfAsked ever runs — watchEnd
 *  already swept the marker, so nothing is left for `act rearm`'s
 *  settle-path reconcile to see. */
async function settleWait(ctx: WaitSettleCtx, timeout: number): Promise<void> {
  const { res } = ctx;
  if (!res.timedOut && res.state.state === 'MERGED') {
    await settleMergedWait(ctx);
    return;
  }
  if (res.timedOut || !res.gate.ok || res.state.state !== 'OPEN') {
    await settleUnlandedWait(ctx, timeout);
    return;
  }
  const landed = await mergeIfAsked(ctx.argv, ctx.t.pr);
  // mergeIfAsked throws typed failures; a clean return means the wait
  // ended at a green gate (and --merge landed or queued).
  await recordSettledVerdict(ctx.rev, ctx.t, res.state.url, landed ?? 'GREEN');
  clearGuardFlag(process.cwd(), ctx.t.pr);
}

/** The externally-landed settle — the verdict is MERGED, whatever the
 *  gate says: a PR that another actor landed while the checks were
 *  still red is a landing, not a block (spec: specs/bro-0i1lm.md). The
 *  gate's state cannot demote a landed PR to a blocked one. */
async function settleMergedWait(ctx: WaitSettleCtx): Promise<void> {
  const { argv, rev, t, res } = ctx;
  const json = argv.includes('--json');
  if (!json) {
    // a landed PR is a verdict, not a lifecycle failure — the caller
    // gets the landing and its actor (spec: specs/bro-0i1lm.md)
    console.log(landedLine(rev, t, res.state));
  }
  await recordSettledVerdict(rev, t, res.state.url, settledLabel(res.state));
  clearGuardFlag(process.cwd(), t.pr);
  // the bead's twin rule: MERGED closes, CLOSED-unmerged keeps
  closeBeadIfLanded(argv, rev, t, res.state.state);
  await harvestClosedPr(rev, t, res.state.state, argv);
  // externally-landed merges report too — the already-merged
  // reconciliation the spec wants (bro-0ykhg.4); own merges already
  // reported inside cmdMerge and dedupe on the same event id
  if (res.state.state === 'MERGED') {
    sweepMergedPrLabels(rev, t, res.state.labels);
    await reportActOutcome(argv, t, res.state, 'merged');
  }
}

/** The unlanded settle — timeout, blocked, or externally closed between
 *  polls. Records the verdict, runs the bead's twin rule (MERGED
 *  closes, CLOSED-unmerged keeps), harvests a closed PR's debt, and
 *  maps the outcome onto the wait's exit code. */
async function settleUnlandedWait(ctx: WaitSettleCtx, timeout: number): Promise<void> {
  const { argv, rev, t, res } = ctx;
  if (!res.timedOut && !res.gate.ok) {
    await recordBlockedVerdict(rev, t, res, timeout);
    // a blocked settle keeps the guard flag: the stop guard must block a
    // silent session end while the loop is still actionable
  } else if (!res.timedOut && res.state.state !== 'OPEN') {
    // externally settled (closed between polls) — the "wait
    // finished" moment a sink is for (spec: specs/bro-huy5o.8.md)
    await recordSettledVerdict(rev, t, res.state.url, settledLabel(res.state));
    // a closed PR is a dead end: nothing left to drive, un-arm the guard
    clearGuardFlag(process.cwd(), t.pr);
  }
  // the bead's twin rule: MERGED closes, CLOSED-unmerged keeps
  closeBeadIfLanded(argv, rev, t, res.state.state);
  if (!res.timedOut) {
    await harvestClosedPr(rev, t, res.state.state, argv);
  }
  if (res.timedOut || !res.gate.ok) {
    // the coverage relay's handoff write already happened — inside
    // waitForGate's retire path via beforeWatchEnd, BEFORE the marker
    // came down (#1847). The write is fail-open: a store failure left
    // no record, and this throw still reports the blocked settle.
    throw new CommandError(
      res.timedOut ? 'act wait timed out' : 'act wait blocked by the exit gate',
      { kind: 'runtime' }
    );
  }
}

/** A settled blocked verdict is a finding, not just an exit code — a
 *  detached or turn-dead watcher leaves nobody reading it, so it lands
 *  where rehydrate looks: a verdict marker session-start flags plus a
 *  keyed mailbox drop live sessions drain mid-turn (bro-q4iq0). */
async function recordBlockedVerdict(
  rev: ReviewFacade,
  t: PrTarget,
  res: GateWaitResult,
  timeoutMin: number
): Promise<void> {
  const link = rev.prLink(t.repo, t.pr);
  watchVerdict(process.cwd(), { pr: t.pr, link, timeoutMin }, res.gate.blockers);
  try {
    await facade('events', { dir: process.cwd() }, { prefer: loadBroConfig().connectors }).publish({
      topic: 'act',
      kind: 'block',
      key: `act-wait-${t.pr}`,
      source: 'act-wait',
      ref: res.state.url,
      payload:
        `act wait on ${link} settled BLOCKED — ${res.gate.blockers.join('; ')} — ` +
        `\`bro act threads ${t.pr}\` lists them`,
    });
  } catch {
    // fail-open — the verdict record must never turn the exit-code
    // contract into a failure
  }
}

// --- detached wait -------------------------------------------------------------

/** Cap the per-PR wait log — append-only state in a .git dir still
 *  shouldn't grow without bound; keep the tail where fresh entries are. */
const WAIT_LOG_CAP = 512 * 1024;

/** `<git-common>/bro/act-wait-<pr>.log` — the detached waiter's
 *  stdout/stderr. The watch marker under bro/watches/ records the pid
 *  and the promise; this keeps the words. */
function waitLogPath(dir: string, pr: number): string | null {
  const common = gitCommonDir(dir);
  return common === null ? null : join(common, 'bro', `act-wait-${pr}.log`);
}

/** Append fd for the wait log, or undefined — the spawn then falls back
 *  to `stdio: 'ignore'`, never to a broken fd. */
function waitLogFd(dir: string, pr: number): number | undefined {
  const p = waitLogPath(dir, pr);
  if (p === null) {
    return undefined;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- p is bro's own wait-log path derived from the git common dir
    mkdirSync(dirname(p), { recursive: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned wait-log path; the size probe caps the local log
    if (statSync(p).size > WAIT_LOG_CAP) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned wait-log path; the trim rewrites only its tail bytes
      writeFileSync(p, readFileSync(p, 'utf8').slice(-WAIT_LOG_CAP / 2));
    }
  } catch {
    // no log yet or unreadable — the append below creates/keeps it
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned wait-log path opened append-only for the detached child
    return openSync(p, 'a');
  } catch {
    return undefined;
  }
}

interface DetachedWait {
  pid: number;
  /** 'armed' — the child's own live watch marker was seen: the wait is
   *  running detached. 'settled' — the child already exited 0: an
   *  already-set gate finishes the wait inside the spawn (a merge armed
   *  with --merge already ran). 'pending' — alive at the deadline
   *  without a marker yet (late arming — a slow auth probe); the pid is
   *  real, the marker may still land. */
  state: 'armed' | 'settled' | 'pending';
}

/** The green twin of recordBlockedVerdict — "act wait finished" is a
 *  human moment even when nothing went wrong: a settled watcher is the
 *  one that stopped needing eyes (spec: specs/bro-huy5o.8.md). Same
 *  event key as the block verdict — a wait that settled after earlier
 *  BLOCKED news supersedes it. */
async function recordSettledVerdict(
  rev: ReviewFacade,
  t: PrTarget,
  url: string,
  outcome: string
): Promise<void> {
  const link = rev.prLink(t.repo, t.pr);
  try {
    await facade('events', { dir: process.cwd() }, { prefer: loadBroConfig().connectors }).publish({
      topic: 'act',
      kind: 'result',
      key: `act-wait-${t.pr}`,
      source: 'act-wait',
      ref: url,
      payload: `act wait on ${link} settled ${outcome}`,
    });
  } catch {
    // fail-open — same rule as the blocked verdict
  }
}

/** Spawn `act wait <args>` detached + unref'd — the nohup-equivalent a
 *  session-bound exec shell can't give (bro-b16er): own process group,
 *  stdio on the per-PR log under <git-common>/bro/. `SELF_ENTRY` is
 *  the running cli entry, so the child re-runs this same binary.
 *
 *  The marker is the arm contract — 'armed' resolves only once the
 *  child's own live marker shows in listWatches, so a spawn that exits
 *  early never reports "watching". An exit during arming is read off
 *  the 'exit' event (signal-killed children leave exitCode null): a
 *  clean 0 means the gate was already settled — the wait did its whole
 *  job inline; anything else is a failed spawn and resolves undefined. */
async function spawnDetachedWait(opts: {
  dir: string;
  pr: number;
  args: string[];
  cwd: string;
}): Promise<DetachedWait | undefined> {
  const entry = SELF_ENTRY;
  if (entry === null) {
    return undefined;
  }
  const fd = waitLogFd(opts.dir, opts.pr);
  const child = spawnWaitChild(opts, entry, fd);
  if (child === undefined) {
    return undefined;
  }
  // an unhandled 'error' event (ENOENT on cwd, EACCES on the entry)
  // would crash the caller mid-loop — swallow it; state stays the verdict
  child.on('error', () => {});
  let exited: number | null | undefined; // undefined = still running; null = signaled
  child.once('exit', code => {
    exited = code;
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) {
    return undefined;
  }
  return awaitWaitMarker(opts.dir, pid, () => exited);
}

function spawnWaitChild(
  opts: { args: string[]; cwd: string },
  entry: string,
  fd: number | undefined
): ChildProcess | undefined {
  try {
    if (fd !== undefined) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fd is the append descriptor opened above for bro's own wait log
      appendFileSync(fd, `\n--- bro ${opts.args.join(' ')} — ${new Date().toISOString()}\n`);
    }
    return spawn(process.execPath, [entry, ...opts.args], {
      cwd: opts.cwd,
      detached: true,
      env: { ...process.env, BRO_ACT_RESOLUTION_JOURNAL: '0' },
      stdio: fd === undefined ? 'ignore' : ['ignore', fd, fd],
    });
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

// the deadline ends the loop, not the read — the last sleep can cross
// it, so take one final read: a child that armed or died inside that
// sleep must not be misreported 'pending'
async function awaitWaitMarker(
  dir: string,
  pid: number,
  exited: () => number | null | undefined
): Promise<DetachedWait | undefined> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const live = listWatches(dir).find(l => l.alive && l.watch.pid === pid);
    if (live !== undefined) {
      return { pid, state: 'armed' };
    }
    const code = exited();
    if (code !== undefined) {
      return code === 0 ? { pid, state: 'settled' } : undefined;
    }
    if (Date.now() >= deadline) {
      return { pid, state: 'pending' };
    }
    await new Promise(r => setTimeout(r, 100));
  }
}

/** `bro act wait --detach` — arm the wait as a detached child and
 *  return: the poll, the --merge/--cleanup finalize, and the watch
 *  marker all outlive the arming session (bro-b16er). Target and flag
 *  validation stay in the parent so a typo'd PR or bad flag fails where
 *  stderr is read; the child re-runs the same wait argv minus --detach. */
async function cmdWaitDetach(argv: string[]): Promise<void> {
  const { interval, timeout } = parseWaitCadence(argv);
  // a detached child hitting this post-settle reports into a log nobody
  // reads — refuse in the parent where the error is seen
  if (argv.includes('--cleanup') && !argv.includes('--merge')) {
    console.error('error: --cleanup requires --merge — nothing to clean without it');
    throw new CommandError('', EXIT.usage);
  }
  const { rev, t } = openWaitTarget(argv, 'strict');
  const args = detachWaitArgs(argv, t.pr, interval, timeout);
  // arm the stop-guard before the child starts: a green settle inside the
  // spawn clears it, a spawn that never arms un-arms it below
  armGuardFlag(process.cwd(), t.pr);
  const armedAt = Date.now();
  const supervised = await supervise({
    name: `act wait ${t.pr}`,
    detachedOnly: true,
    detached: () => spawnDetachedWait({ dir: process.cwd(), pr: t.pr, args, cwd: process.cwd() }),
  });
  const r = supervised.handle;
  const link = rev.prLink(t.repo, t.pr);
  const log = waitLogPath(process.cwd(), t.pr);
  const logTag = (sep: string): string => (log === null ? '' : `${sep}log: ${log}`);
  if (r === undefined) {
    // A child that settled BLOCKED between two marker polls exits
    // nonzero with its watch already down — indistinguishable from a
    // child that never started by the marker alone. Its verdict marker
    // is the trace that says "armed, ran, settled": a blocked settle
    // deliberately keeps the guard flag (greptile #1878).
    if (hasRecentBlockedVerdict(process.cwd(), t.pr, armedAt)) {
      // the verdict marker proves a recent BLOCKED settle for this PR —
      // it may be another overlapping wait's child, so the message
      // attributes the evidence to the PR, never to this attempt
      console.error(
        `error: detached act wait on ${link} never armed its marker — a recent ` +
          `BLOCKED verdict for this PR is on record, so the guard flag stays ` +
          `armed${logTag('; ')}`
      );
      throw new CommandError(
        `error: detached act wait on ${link} never armed its marker — a recent ` +
          `BLOCKED verdict for this PR is on record, so the guard flag stays ` +
          `armed${logTag('; ')}`,
        { kind: 'runtime' }
      );
    }
    // the child never armed — rollback removes only this attempt's line;
    // a live earlier watch on the same pr keeps its ownership
    clearGuardFlag(process.cwd(), t.pr, 'rollback');
    console.error(
      `error: detached act wait on ${link} never armed — the child exited ` +
        `before its marker landed${logTag('; ')}`
    );
    throw new CommandError(
      `error: detached act wait on ${link} never armed — the child exited before its marker landed${logTag('; ')}`,
      { kind: 'runtime' }
    );
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ pr: t.pr, pid: r.pid, state: r.state, log }, null, 2));
    return;
  }
  if (r.state === 'settled') {
    // the gate was already settled — the wait ran to its verdict inside
    // the spawn (a --merge already landed), no watcher is needed at all
    console.log(
      `act wait ${link} — gate already settled; the wait ran to completion ` +
        `in the child (exit 0)${logTag(' — ')}`
    );
    return;
  }
  console.log(
    `act wait ${link} ${supervised.substrate} — pid ${r.pid} polling every ${interval}s, timeout ${timeout}m`
  );
  if (supervised.reason !== undefined) console.error(`  supervision: ${supervised.reason}`);
  console.log(`  inspect: \`bro act status --pr ${t.pr}\`${logTag(' · ')}`);
  if (r.state === 'pending') {
    console.error('warning: marker not confirmed within 10s — the child may still be arming');
  }
}

// the wait's whole flag surface replays — merge mode + strategy the
// child's mergeIfAsked dispatches on, the bead its marker re-records
function detachWaitArgs(argv: string[], pr: number, interval: number, timeout: number): string[] {
  const args = [
    'act',
    'wait',
    String(pr),
    '--interval',
    String(interval),
    '--timeout',
    String(timeout),
  ];
  for (const f of ['--merge', '--cleanup', '--squash', '--rebase', '--admin']) {
    if (argv.includes(f)) {
      args.push(f);
    }
  }
  const bead = flag(argv, '--bead');
  if (bead !== undefined) {
    args.push('--bead', bead);
  }
  return args;
}

/** Detached `act wait` resurrection — the same spawnDetachedWait shape
 *  `--detach` arms directly (bro-tafj, bro-b16er).
 *
 *  The returned pid is CONFIRMED — this resolves only once the child's
 *  own live marker shows up in listWatches, so a spawn that exits early
 *  (auth gate, config error) resolves undefined and the dead markers
 *  stay on disk as the still-unkept promise. A child alive but unmarked
 *  at the deadline also resolves undefined: keeping the dead markers
 *  flags the promise again rather than trusting a pid that may yet die
 *  pre-arm. A child that settled 0 during arming did the wait's whole
 *  job — its pid discharges the dead markers too. */
export async function respawnWatcher(dir: string, plan: RearmPlan): Promise<number | undefined> {
  // --cleanup retires the worktree containing the watcher's cwd — it is
  // replayed only when the recorded workdir still exists. Replaying it
  // from the rearm cwd (or a marker old enough to lack workdir) could
  // tear down the wrong checkout.
  const workdir =
    plan.workdir !== undefined &&
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- plan.workdir is bro-recorded local watch state and this probe checks existence only
    existsSync(plan.workdir)
      ? plan.workdir
      : undefined;
  const args = ['act', 'wait', String(plan.pr), '--timeout', String(plan.timeoutMin)];
  if (plan.merge) {
    args.push('--merge');
    // --cleanup only has meaning behind --merge — a wait armed with
    // cleanup alone exits on the post-wait dispatch, so a merge:false
    // marker's cleanup bit (user error at arm time) isn't replayed
    if (plan.cleanup && workdir !== undefined) {
      args.push('--cleanup');
    }
  }
  // the loop-claimed bead rides along in either mode — the respawned
  // wait's own marker re-records it, so a second rearm keeps the
  // identity; on merge it is the bead the dead loop never closed
  if (plan.bead !== undefined) {
    args.push('--bead', plan.bead);
  }
  const cwd = workdir ?? dir;
  const r = await spawnDetachedWait({ dir, pr: plan.pr, args, cwd });
  return r !== undefined && r.state !== 'pending' ? r.pid : undefined;
}

/** `<git-common>/bro/act-rearm.lock` — serializes the plan→respawn
 *  critical section across `act rearm` and `fleet resume` callers:
 *  two concurrent passes both seeing a dead marker would otherwise
 *  each spawn a wait on the same PR. rearmWatches re-plans inside the
 *  hold, so the second pass sees the first's swept files and does
 *  nothing. A wedged lock degrades to no lock — an advisory pass must
 *  not brick on residue. */
function rearmLock(dir: string): () => void {
  const common = gitCommonDir(dir);
  if (common === null) {
    return () => {};
  }
  try {
    return acquireFileLock(join(common, 'bro', 'act-rearm.lock'), {
      label: 'act rearm lock',
    });
  } catch {
    return () => {};
  }
}

/** The rearm pass without its rendering — shared by `act rearm` and
 *  `fleet resume`: resolve the review host, probe each dead marker's
 *  PR, respawn a detached wait on every still-open one, sweep +
 *  reconcile the settled (a MERGED verdict discharges a loop-claimed
 *  bead exactly like finalizeMerge — bro-q6ppv). `dry` plans only:
 *  nothing spawns, no marker moves, open PRs report pid 0. */
export async function rearmPass(
  dir: string,
  dry: boolean
): Promise<RearmResult & { link: (pr: number) => string }> {
  // dir-scoped config — a linked worktree may carry a different
  // committed bro.config than the checkout the watches live under
  const rev = reviewHost(undefined, loadBroConfig(dir).connectors);
  const repo = await (rev.resolveRepoAsync === undefined
    ? Promise.resolve(rev.resolveRepo([]))
    : rev.resolveRepoAsync([]));
  // prMeta answers both probes — the OPEN gate and the settle-path
  // reconcile below — cache it so the second read costs nothing
  const metas = new Map<number, { state: string }>();
  const isOpen = async (pr: number): Promise<boolean> => {
    const meta =
      rev.prMetaAsync === undefined
        ? rev.prMeta({ repo, pr })
        : await rev.prMetaAsync({ repo, pr });
    metas.set(pr, meta);
    return meta.state === 'OPEN';
  };
  const release = rearmLock(dir);
  let res: Awaited<ReturnType<typeof rearmWatches>>;
  try {
    res = await rearmWatches({
      dir,
      isOpen,
      respawn: dry ? undefined : plan => respawnWatcher(dir, plan),
    });
  } finally {
    release();
  }
  if (!dry) {
    for (const s of res.settled) {
      if (s.bead !== undefined && metas.get(s.pr)?.state === 'MERGED') {
        closeLandedBead(rev, { repo, pr: s.pr }, s.bead);
      }
    }
  }
  return { ...res, link: pr => rev.prLink(repo, pr) };
}

/** `bro act rearm` — dead watch markers mean their watcher died with
 *  the promise unkept (bro-tafj). Per still-open PR a detached wait
 *  goes back up with the recorded mode; settled PRs' markers sweep.
 *  --dry-run prints the plan without spawning or touching markers. */
export async function cmdRearm(argv: string[]): Promise<void> {
  const dry = argv.includes('--dry-run');
  const { link, ...res } = await rearmPass(process.cwd(), dry);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ dryRun: dry, ...res }, null, 2));
  } else {
    reportRearm(res, dry, link);
  }
}

/** Human lines for a rearm result — kept out of cmdRearm so the
 *  command reads as resolve → run → report. */
function reportRearm(
  res: {
    rearmed: Array<{ pr: number; pid: number }>;
    settled: Array<{ pr: number; bead?: string }>;
    kept: Array<{ pr: number; reason: string }>;
  },
  dry: boolean,
  link: (pr: number) => string
): void {
  for (const r of res.rearmed) {
    console.log(
      `rearm: ${link(r.pr)} — ${dry ? 'would respawn a watcher' : `watcher up (pid ${r.pid})`}`
    );
  }
  for (const s of res.settled) {
    console.log(`rearm: ${link(s.pr)} settled — marker swept`);
  }
  for (const k of res.kept) {
    console.error(`rearm: ${link(k.pr)} kept — ${k.reason}`);
  }
  if (res.rearmed.length === 0 && res.settled.length === 0 && res.kept.length === 0) {
    console.log('rearm: no dead watches');
  }
}

/** Post-wait merge dispatch: `--merge` lands the PR (with `--cleanup`
 *  and `--bead` forwarded); `--cleanup` alone is an error — nothing was
 *  merged. Returns the settled label when the PR was already merged by
 *  somebody else — the wait journals the landing, not a green gate. */
async function mergeIfAsked(argv: string[], pr: number): Promise<string | undefined> {
  if (argv.includes('--merge')) {
    const mergeArgs = argv.filter(a =>
      ['--squash', '--rebase', '--admin', '--cleanup'].includes(a)
    );
    const bead = flag(argv, '--bead');
    if (bead !== undefined) {
      mergeArgs.push('--bead', bead);
    }
    return cmdMerge([String(pr), ...mergeArgs]);
  } else if (argv.includes('--cleanup')) {
    throw new CommandError(
      'error: --cleanup requires --merge — nothing was merged, nothing to clean',
      { kind: 'usage' }
    );
  }
  return undefined;
}
