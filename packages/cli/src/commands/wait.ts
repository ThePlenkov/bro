/**
 * `bro wait external:<ref>…` — the dep-plane watcher
 * (specs/cross-repo/bro-y5zcw). A bounded poll over the dep's two
 * stores: the posting store's request bead and the peer plane's
 * `provides:` ship predicate, plus `bro mesh wait`'s reduction for
 * the thread annotation. The exit code IS the verdict:
 *
 *   0 free        — closed provides:<capability> on the peer plane
 *   1 unreadable  — a store the dep names could not be read
 *                   (3 consecutive failures — one bd blip is not a verdict)
 *   2 unresolved  — bad ref, <id> absent on its posting store, or no
 *                   peer binding for the rig — loud, immediate
 *   3 actionable  — the dep will not clear on its own: the request
 *                   bead closed without provides: (closed-unshipped),
 *                   or the thread carries a reject envelope
 *   4 timeout     — still open at the deadline; the ref rides out in
 *                   the summary for re-arming
 *
 * Armed like `act wait` — a session never parks on a wait; the
 * between-turn point check stays `bro mesh wait`. stdout carries one
 * line or one JSON object; progress goes to stderr.
 */
import { gitCommonDir, hasHelpFlag, printUsage } from '@broject/core';
import {
  meshThread,
  parseExternalRef,
  readDepState,
  resolveWaitPlane,
  type DepRead,
  type ExternalRef,
  type MeshPeer,
  type WaitPlane,
} from '@broject/mesh';
import { MAX_INTERVAL_SEC, MIN_INTERVAL_SEC } from './drive-config.ts';
import { meshPeers } from './mesh.ts';

const USAGE = `Usage: bro wait external:<rig>:<id>… [--every SEC] [--timeout SEC] [--json]

Bounded dep-plane watcher over an external:<rig>:<id> edge. The ref is
the argument — \`bro request\` prints the one it wired. Thread-plane
point checks stay \`bro mesh wait <thread>\`.

Exit verdicts: 0 free · 1 unreadable · 2 unresolved · 3 actionable · 4 timeout.
--timeout defaults to 2700s (45m); 0 waits unbounded.
`;

const DEFAULT_TIMEOUT_SEC = 45 * 60;
const DEFAULT_EVERY_SEC = 30;
const MAX_FETCH_ERRORS = 3;
/** close→ship is the normal completion order (`bd ship` needs the
 *  bead closed first), so on a live checkout closed-without-provides
 *  is a transient for one poll — the verdict requires it to persist.
 *  Replica planes use their post-close visibility stamp instead: the
 *  wait never syncs them, so repeated reads of the same stamp are not
 *  fresher evidence. */
const CLOSED_UNSHIPPED_GRACE = 3;

type VerdictKind = 'free' | 'actionable' | 'unresolved' | 'unreadable';

interface Verdict {
  verdict: VerdictKind;
  reason?: string;
  stage?: string;
  turn?: string;
  source: 'live' | 'replica';
  replicaAgeMs?: number;
}

interface Watch {
  /** the arg verbatim — verdicts and re-arm summaries carry it */
  arg: string;
  ref: ExternalRef;
  plane: WaitPlane;
  errors: number;
  /** consecutive closed-without-provides sightings — the grace
   *  counter the close→ship transient has to outlast */
  closedUnshipped: number;
  settled?: Verdict;
}

/** poll-time context — the requester's own repo the thread read
 *  and the posting-store split both key off */
interface WaitCtx {
  dir: string;
  peers: MeshPeer[];
  common: string;
  deadline?: number;
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(2);
}

function fmtAge(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) {
    return 'just now';
  }
  if (m < 60) {
    return `${m}m`;
  }
  return `${Math.round(m / 60)}h`;
}

/** `--every SEC` / `--timeout SEC` — a missing or non-numeric value is
 *  a usage error, not a silent default (a swallowed flag would wait
 *  on bounds the operator never set) */
function secondsArg(flag: string, raw: string | undefined): number {
  if (raw === undefined || raw.startsWith('--')) {
    fail(`${flag} needs a seconds value`);
  }
  if (raw.trim() === '') {
    fail(`${flag} needs a numeric seconds value, got "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    fail(`${flag} needs a numeric seconds value, got "${raw}"`);
  }
  return n;
}

interface WaitArgs {
  refs: string[];
  every: number;
  timeout: number;
  json: boolean;
}

/** one argv word: a flag (consuming `next` when it takes a value) or
 *  a ref — returns true when `next` was eaten as the flag's value */
function applyArg(out: WaitArgs, a: string, next: string | undefined): boolean {
  if (a === '--json') {
    out.json = true;
    return false;
  }
  if (a === '--every') {
    out.every = secondsArg(a, next);
    return true;
  }
  if (a === '--timeout') {
    out.timeout = secondsArg(a, next);
    return true;
  }
  if (a.startsWith('--')) {
    console.error(`error: unknown flag "${a}"`);
    console.error(USAGE);
    process.exit(2);
  }
  out.refs.push(a);
  return false;
}

function validateBounds(out: WaitArgs): void {
  if (out.refs.length === 0) {
    console.error(USAGE);
    process.exit(2);
  }
  // a sub-floor --every spins the timer at ~0ms — a busy loop, not a poll
  if (out.every < MIN_INTERVAL_SEC || out.every > MAX_INTERVAL_SEC) {
    fail(`--every needs ${MIN_INTERVAL_SEC}..${MAX_INTERVAL_SEC}s, got ${out.every}`);
  }
  if (out.timeout < 0 || !Number.isFinite(out.timeout * 1000)) {
    fail(`--timeout needs a finite non-negative seconds value, got ${out.timeout}`);
  }
}

function parseArgs(args: string[]): WaitArgs {
  const out: WaitArgs = {
    refs: [],
    every: DEFAULT_EVERY_SEC,
    timeout: DEFAULT_TIMEOUT_SEC,
    json: false,
  };
  let skip = false;
  for (const [i, a] of args.entries()) {
    if (skip) {
      skip = false;
      continue;
    }
    skip = applyArg(out, a, args.at(i + 1));
  }
  validateBounds(out);
  return out;
}

/** the per-ref JSON shape — settled verdicts carry reason and stage
 *  annotation; waiting refs read as 'waiting' */
function refEntry(w: Watch): Record<string, unknown> {
  const out: Record<string, unknown> = {
    verdict: w.settled?.verdict ?? 'waiting',
    source: w.plane.replica ? 'replica' : 'live',
  };
  const v = w.settled;
  if (v === undefined) {
    return out;
  }
  if (v.reason !== undefined) {
    out.reason = v.reason;
  }
  if (v.stage !== undefined) {
    out.stage = v.stage;
  }
  if (v.turn !== undefined) {
    out.turn = v.turn;
  }
  if (v.replicaAgeMs !== undefined) {
    out.replicaAgeMs = v.replicaAgeMs;
  }
  return out;
}

/** `arg: verdict (reason) — replica <alias>, synced <age> ago` — the
 *  human line's per-ref detail; live sources carry no annotation */
function detailLine(w: Watch, v: Verdict): string {
  const src =
    v.source === 'replica'
      ? ` — replica ${w.plane.peer.alias}` +
        (v.replicaAgeMs !== undefined ? `, synced ${fmtAge(v.replicaAgeMs)} ago` : ', never synced')
      : '';
  const reason = v.reason !== undefined ? ` (${v.reason})` : '';
  return `${w.arg}: ${v.verdict}${reason}${src}`;
}

interface EmitOpts {
  code: number;
  verdict: string;
  json: boolean;
  extra?: Record<string, unknown>;
}

/** A verdict line/object — terminal verdicts outrank the deadline,
 *  so emit happens mid-loop, never only at the end. */
function emit(watches: Watch[], o: EmitOpts): void {
  if (o.json) {
    const refs = Object.fromEntries(watches.map(w => [w.arg, refEntry(w)]));
    console.log(JSON.stringify({ verdict: o.verdict, refs, ...o.extra }));
  } else {
    const detail = watches
      .flatMap(w => (w.settled === undefined ? [] : [detailLine(w, w.settled)]))
      .join('; ');
    const unsettled = watches.filter(w => w.settled === undefined).map(w => w.arg);
    console.log(
      `wait: ${o.verdict}` +
        (detail !== '' ? ` — ${detail}` : '') +
        (unsettled.length > 0 ? ` (unsettled: ${unsettled.join(' ')})` : '')
    );
  }
  process.exitCode = o.code;
}

/** refs + planes resolve once, before the loop — a bad ref or an
 *  unbound rig is a config verdict, not something a poll can outwait */
function resolveWatches(refs: string[], ctx: WaitCtx): Watch[] {
  return refs.map(arg => {
    const ref = parseExternalRef(arg);
    if (ref === null) {
      fail(
        `"${arg}" is not an external:rig:id dep ref — ` +
          'the thread-plane read is `bro mesh wait THREAD`'
      );
    }
    const plane = resolveWaitPlane(ctx.dir, ctx.peers, ref.rig, ctx.common);
    if (plane === undefined) {
      fail(`no peer binding for ${ref.rig} — ` + '`bro mesh peers add ALIAS RIG REMOTE` binds one');
    }
    return { arg, ref, plane, errors: 0, closedUnshipped: 0 };
  });
}

function srcOf(w: Watch): 'live' | 'replica' {
  return w.plane.replica ? 'replica' : 'live';
}

/** a failed read is a different answer from a read that found
 *  nothing — tolerate blips, settle `unreadable` on a streak */
function noteReadErrors(w: Watch, errors: string[]): void {
  for (const e of errors) {
    console.error(`! wait ${w.arg}: ${e}`);
  }
  if (++w.errors >= MAX_FETCH_ERRORS) {
    w.settled = {
      verdict: 'unreadable',
      reason: `${w.plane.peer.alias} unreadable ${MAX_FETCH_ERRORS} polls running`,
      source: srcOf(w),
    };
  }
}

/** absent on the posting store is a bad ref, not a transient —
 *  the transport says where the bead must land, and it is not there */
function settleAbsent(w: Watch, read: DepRead): void {
  console.error(`error: ${w.arg} — ${w.ref.id} is absent on its posting store`);
  w.settled = {
    verdict: 'unresolved',
    reason: 'absent on its posting store',
    source: srcOf(w),
    replicaAgeMs: read.replicaAgeMs,
  };
}

/** the thread read annotates progress and carries the one actionable
 *  lifecycle fact: a reject envelope means re-post. The verdict is
 *  the envelope SET, not the reduced stage — a ship followed by a
 *  reject is contradictory lifecycle history, not a free dep. */
function threadOf(w: Watch, ctx: WaitCtx, timeoutMs?: number): ReturnType<typeof meshThread> {
  const d = ctx.deadline;
  const rem = d === undefined ? undefined : Math.max(0, d - performance.now());
  if (rem !== undefined && rem < 1) {
    // a spent deadline is not "no bound" — a 0/undefined slice here
    // would hand meshThread the tools' full defaults (dolt/gh 120s,
    // bd 15s) and overshoot the very deadline that just ran out. The
    // skipped read is a FAILED scan, not a clean empty one: without
    // scanFailed a found ship would settle free while a reject sits
    // unread on the planes nobody reached.
    return {
      envelopes: [],
      provenance: {},
      threads: [],
      errors: ['thread read budget exhausted'],
      scanFailed: true,
      scanErrors: ['thread read budget exhausted'],
    };
  }
  // the read's bound is the smaller of its own slice and what the
  // deadline still leaves — an absent slice defers to the deadline
  let t = timeoutMs;
  if (rem !== undefined) {
    const floorRem = Math.max(1, Math.floor(rem));
    t = t === undefined ? floorRem : Math.min(t, floorRem);
  }
  const thread = meshThread(ctx.dir, ctx.peers, w.ref.id, {
    gitCommon: ctx.common,
    pull: false,
    timeoutMs: t,
  });
  for (const e of thread.errors) {
    console.error(`! wait ${w.arg}: ${e}`);
  }
  return thread;
}

function rejected(w: Watch, read: DepRead, thread: ReturnType<typeof meshThread>): boolean {
  if (!thread.envelopes.some(e => e.kind === 'reject')) {
    return false;
  }
  w.settled = {
    verdict: 'actionable',
    reason: 'rejected — re-post the request',
    stage: thread.stage,
    source: srcOf(w),
    replicaAgeMs: read.replicaAgeMs,
  };
  return true;
}

/** could the peer plane have observed a ship that already landed?
 *  A replica materialized before the request's close stamp literally
 *  cannot carry the provides: row — waiting for a fresher pull is the
 *  honest verdict (the stamp is best-effort; absent or unparseable it
 *  falls back to the poll grace). */
function shipCouldBeVisible(w: Watch, read: DepRead): boolean {
  if (!w.plane.replica || read.replicaSyncedAtMs === undefined) {
    return true;
  }
  const stamp = read.request?.closed_at ?? read.request?.updated_at;
  const closeMs = stamp === undefined ? Number.NaN : Date.parse(stamp);
  if (Number.isNaN(closeMs)) {
    return true;
  }
  // Compare the stamp captured when the replica was read — never
  // Date.now() minus an age measured earlier in the poll. On a slow
  // ship/thread read that reconstruction drifts forward and can make a
  // pre-close replica look visible without any pull ever postdating the
  // close.
  return read.replicaSyncedAtMs > closeMs;
}

/** closed-without-provides — the dep's own release rule failed. On a
 *  live checkout close→ship passes through this state normally, so the
 *  verdict needs repeated sightings. The wait never refreshes a replica
 *  plane: once its provably post-close stamp is visible, rereading that
 *  same stamp is wall time, not additional proof, and hoping an outside
 *  pull lands during a fixed poll count is timing luck rather than a
 *  visibility condition. */
function closedUnshipped(w: Watch, read: DepRead): boolean {
  if (!shipCouldBeVisible(w, read)) {
    console.error(
      `wait ${w.arg}: closed — replica predates the close, ` +
        'a landed ship would be invisible; `bro mesh pull` refreshes'
    );
    return false;
  }
  const grace = w.plane.replica ? 1 : CLOSED_UNSHIPPED_GRACE;
  w.closedUnshipped += 1;
  if (w.closedUnshipped < grace) {
    console.error(`wait ${w.arg}: closed — ship pending (${w.closedUnshipped}/${grace})`);
    return false;
  }
  w.settled = {
    verdict: 'actionable',
    reason:
      `closed-unshipped — ${w.ref.id} closed without provides:${w.ref.id}; ` +
      'the dep will not release on its own',
    source: srcOf(w),
    replicaAgeMs: read.replicaAgeMs,
  };
  return true;
}

/** closed provides:<id> on the peer plane — the dep's own release
 *  rule fired, the wait is over */
function shipped(w: Watch, read: DepRead, thread?: ReturnType<typeof meshThread>): boolean {
  if (read.shipped !== true) {
    return false;
  }
  if (thread?.scanFailed === true) {
    return false;
  }
  w.settled = { verdict: 'free', source: srcOf(w), replicaAgeMs: read.replicaAgeMs };
  return true;
}

/** A failed thread scan settles neither free nor reject, but it must not
 *  erase the posting store's close→ship observation. When no provides row
 *  is visible, retain that lifecycle signal so a closed request cannot
 *  time out forever merely because the independent thread read was
 *  transiently unavailable. A visible provides row instead contradicts
 *  closed-unshipped — the scan must retry so a reject can outrank free
 *  honestly. Returns true when the scan failure consumed this poll. */
function scanFailedProgress(
  w: Watch,
  read: DepRead,
  req: NonNullable<DepRead['request']>,
  thread: ReturnType<typeof meshThread>
): boolean {
  if (thread.scanFailed !== true) {
    return false;
  }
  if (req.status === 'closed' && read.shipped !== true) {
    closedUnshipped(w, read);
    return true;
  }
  w.closedUnshipped = 0;
  console.error(
    `wait ${w.arg}: stage=${thread.stage ?? 'none'} shipped=no` +
      (thread.turn !== undefined ? ` — ${thread.turn}'s move` : '')
  );
  return true;
}

/** posting store read clean — thread verdicts outrank ship ones
 *  (reject beats free), the still-open case is just a progress line */
function settleFromPlanes(
  w: Watch,
  ctx: WaitCtx,
  read: DepRead,
  req: NonNullable<DepRead['request']>,
  timeoutMs?: number
): void {
  const thread = threadOf(w, ctx, timeoutMs);
  if (rejected(w, read, thread)) {
    return;
  }
  if (shipped(w, read, thread)) {
    return;
  }
  if (scanFailedProgress(w, read, req, thread)) {
    return;
  }
  if (req.status === 'closed') {
    closedUnshipped(w, read);
    return;
  }
  // a reopen drains the grace — a store that flickered closed→open
  // starts the ship-pending count over, not where it left off
  w.closedUnshipped = 0;
  console.error(
    `wait ${w.arg}: stage=${thread.stage ?? 'none'} shipped=no` +
      (thread.turn !== undefined ? ` — ${thread.turn}'s move` : '')
  );
}

/** one poll of one unsettled watch — records a verdict or bumps the
 *  blip counter; the watch carries the state */
function pollWatch(w: Watch, ctx: WaitCtx, timeoutMs?: number): void {
  const readTimeoutBase = timeoutMs === undefined ? undefined : Math.max(1, Math.floor(timeoutMs));
  // budget reused before reading thread/replica — recompute a smaller
  // slice for any follow-up reads that must fit in the remaining window
  const read = readDepState(w.plane, w.ref.id, readTimeoutBase);
  if (read.errors.length > 0) {
    noteReadErrors(w, read.errors);
    return;
  }
  w.errors = 0;
  const req = read.request;
  if (req === null || req === undefined) {
    // null is a bad ref; undefined means the posting store threw —
    // that failure already spent against the error budget above
    if (req === null) {
      settleAbsent(w, read);
    }
    return;
  }
  settleFromPlanes(w, ctx, read, req, threadReadSlice(readTimeoutBase, ctx));
}

/** the thread read's share — half the read slice, capped by what the
 *  deadline still leaves after the dep read already spent (measured
 *  on a fresh clock, not the poll's entry time) */
function threadReadSlice(readTimeoutBase: number | undefined, ctx: WaitCtx): number | undefined {
  if (readTimeoutBase === undefined) {
    return undefined;
  }
  const half = Math.max(1, Math.floor(readTimeoutBase * 0.5));
  const d = ctx.deadline;
  if (d === undefined) {
    return half;
  }
  const rem = Math.max(0, d - performance.now());
  if (rem < 1) {
    return undefined;
  }
  const slice = Math.min(half, Math.max(1, Math.floor(rem * 0.5)));
  return slice < 1 ? undefined : slice;
}

/** terminal verdicts by precedence — a bad ref (2) outranks a dead
 *  plane (1), which outranks a lifecycle verdict (3). All-settled is
 *  the only free exit; anything still waiting returns undefined and
 *  the loop turns again. */
function aggregate(watches: Watch[]): { code: number; verdict: string } | undefined {
  const precedence: [VerdictKind, number][] = [
    ['unresolved', 2],
    ['unreadable', 1],
    ['actionable', 3],
  ];
  for (const [kind, code] of precedence) {
    if (watches.some(w => w.settled?.verdict === kind)) {
      return { code, verdict: kind };
    }
  }
  return watches.every(w => w.settled !== undefined) ? { code: 0, verdict: 'free' } : undefined;
}

/** this watch's share of the remaining window — recomputed per poll
 *  so N unsettled watches split the budget instead of multiplying it.
 *  'exhausted' ends the turn: nothing fits. */
function watchPollSlice(
  watches: Watch[],
  o: { deadline: number; timeout: number }
): number | undefined | 'exhausted' {
  const remainingMs = o.timeout > 0 ? Math.max(0, o.deadline - performance.now()) : undefined;
  if (remainingMs === undefined) {
    return undefined;
  }
  const unsettledCount = watches.filter(x => x.settled === undefined).length;
  if (unsettledCount === 0) {
    return undefined;
  }
  if (remainingMs < unsettledCount) {
    return 'exhausted';
  }
  const slice = Math.min(120_000, Math.floor(remainingMs / unsettledCount));
  return slice < 1 ? 'exhausted' : slice;
}

/** one turn of the loop — poll every unsettled watch. A throw is a
 *  read failure, not a crash — a long-lived watcher spends it against
 *  the same blip budget */
function pollUnsettled(
  watches: Watch[],
  ctx: WaitCtx,
  o: { deadline: number; timeout: number }
): void {
  for (const w of watches) {
    if (w.settled !== undefined) {
      continue;
    }
    const slice = watchPollSlice(watches, o);
    if (slice === 'exhausted') {
      return;
    }
    try {
      pollWatch(w, ctx, slice);
    } catch (err) {
      noteReadErrors(w, [
        `unexpected poll failure — ${err instanceof Error ? err.message : String(err)}`,
      ]);
    }
  }
}

/** the bounded poll — each turn polls every unsettled watch, emits
 *  a terminal verdict, or sleeps until the next tick/deadline */
async function watchLoop(
  watches: Watch[],
  ctx: WaitCtx,
  o: { every: number; timeout: number; json: boolean }
): Promise<void> {
  // monotonic clock for the bound — a wall-clock step must not stretch
  // a --timeout past its elapsed budget
  const deadline = o.timeout > 0 ? performance.now() + o.timeout * 1000 : Number.POSITIVE_INFINITY;
  (ctx as WaitCtx).deadline = deadline === Number.POSITIVE_INFINITY ? undefined : deadline;
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  while (performance.now() < deadline) {
    // plumb remaining budget into dolt subprocesses so a hung replica read
    // cannot overshoot the --timeout by the full dolt timeout; recompute
    // per watch so sequential polls and elapsed time don't multiply the budget
    pollUnsettled(watches, ctx, { deadline, timeout: o.timeout });
    const out = aggregate(watches);
    if (out !== undefined) {
      emit(watches, { ...out, json: o.json });
      return;
    }
    // cap the poll sleep at the remaining budget — a short --timeout
    // exits on its boundary, not one full interval late
    try {
      await sleep(Math.min(o.every * 1000, deadline - performance.now())); // NOSONAR — the bounded poll's tick sleeps between turns by design, never spins
    } catch {
      // a rejected timer is not a verdict — the next turn re-reads
      // the stores and the deadline either way
    }
  }
  // the bound held — every unsettled ref rides out for re-arming
  emit(watches, {
    code: 4,
    verdict: 'timeout',
    json: o.json,
    extra: { unsettled: watches.filter(w => w.settled === undefined).map(w => w.arg) },
  });
}

export async function runWaitCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv)) {
    printUsage(USAGE, 0);
  }
  const dir = process.cwd();
  const args = parseArgs(argv);
  const common = gitCommonDir(dir);
  if (common === null) {
    fail('bro wait: not inside a git repository');
  }
  const ctx: WaitCtx = { dir, peers: meshPeers(dir), common };
  await watchLoop(resolveWatches(args.refs, ctx), ctx, args);
}
