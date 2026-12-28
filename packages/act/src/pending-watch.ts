/**
 * Pending-watch markers — `bro act wait` polls a PR gate in a
 * session-bound process: when the turn dies the poll dies with it and
 * the promised "I'll report when it merges" never lands (bro-97lk).
 * The wait drops a marker in <git-common-dir>/bro/watches/ for its
 * lifetime; a marker whose pid is dead at the next session start is
 * the stale promise — the act connector surfaces it in session-start
 * lines and retires it so it flags exactly once.
 *
 * A wait that settles BLOCKED leaves a second, separate record — a
 * `<pr>-blocked-*.json` verdict marker carrying the named blockers —
 * so the settle rehydrates as a finding at session start even when
 * nobody read the watching shell's exit (bro-q4iq0).
 *
 * Fail-open throughout: no git dir, unwritable dir, unreadable marker —
 * the wait still runs, the hook just has nothing to report.
 */
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  GIT_SYNC_PROBE_TIMEOUT_MS,
  pidAlive,
  procStat,
  stateCommonDir,
  stateCommonDirAsync,
} from '@broject/core';

export interface PendingWatch {
  pr: number;
  /** Display link, e.g. `[#42](https://github.com/o/r/pull/42)`. */
  link: string;
  pid: number;
  /** Watcher's /proc start identity — a live pid with a different start
   *  is a reused pid, not the watch that recorded this marker. */
  pidStart?: string;
  merge: boolean;
  /** The original wait's --cleanup — rearm replays it so a resurrected
   *  watch keeps the whole promise, not just the poll. */
  cleanup?: boolean;
  /** The directory the watcher ran in. --cleanup retires the worktree
   *  containing the watcher's cwd — replaying it from another checkout
   *  would tear down the wrong worktree, so rearm needs the original. */
  workdir?: string;
  /** The loop-claimed bead a landed merge finalizes — a rearmed wait
   *  inherits it so the merge closes the work item, not just the PR
   *  (bro-q6ppv: a dead loop's marker replayed as `act wait --merge
   *  --cleanup` retired everything but never ran finalizeMerge). */
  bead?: string;
  /** A settled wait's verdict — 'blocked' markers are findings, not
   *  promises: they never count as live coverage and never rearm; a
   *  session-start report flags the blockers until a covering watch or
   *  the TTL removes the record. */
  verdict?: 'blocked';
  /** The gate's blocker names at settle — the finding's payload. */
  blockers?: string[];
  startedAt: number;
  timeoutMin: number;
}

export interface ListedWatch {
  watch: PendingWatch;
  /** Marker path — the reporter removes it once flagged. */
  file: string;
  /** Watching process still lives — parallel work, not a broken promise. */
  alive: boolean;
  /** Renamed to `.retired` — a session already claimed the report, but
   *  the claim says nothing about delivery; a fresh retired marker is
   *  still listed so a lost warning re-flags at the next session start. */
  reported?: boolean;
}

/** A marker older than a day is residue regardless of pid — unless the
 *  wait recorded a longer timeout; the marker must outlive its poll. */
const WATCH_TTL_MS = 24 * 60 * 60 * 1000;

function watchTtlMs(w: PendingWatch): number {
  const configured = Number.isFinite(w.timeoutMin) ? w.timeoutMin * 60_000 : 0;
  return Math.max(WATCH_TTL_MS, configured);
}

/** <git-common-dir>/bro/watches — the common dir so a watch started in
 *  one linked worktree is visible to sessions in every other, on the
 *  canonical bounded probe — a hung git fails open instead of stalling
 *  a wait start or the session-start hook. */
function watchesDir(dir: string): string | null {
  const common = stateCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'watches');
}

/** Async watchesDir — the probe-path twin (spec bro-36sx7.2): the
 *  rev-parse under the sync form is a spawnSync that freezes a
 *  parallel hook sweep. */
async function watchesDirAsync(dir: string): Promise<string | null> {
  const common = await stateCommonDirAsync(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'watches');
}

/** Does watch `a` keep marker `b`'s promise? Same PR, and `a`'s merge
 *  mode at least as strong: a merge wait also watches, so merge:true
 *  covers both modes; a watch-only wait covers only another watch-only
 *  promise — a dead merge:true marker left behind by a merge:false
 *  replacement still has to flag, or the merge intent dies silently
 *  with the old process. */
function covers(a: PendingWatch, b: PendingWatch): boolean {
  return a.pr === b.pr && (a.merge || !b.merge);
}

function coveredBy(live: ListedWatch[], w: PendingWatch): boolean {
  return live.some(l => covers(l.watch, w));
}

/** Drop a marker for the running wait — best-effort. The marker is
 *  published via tmp write + atomic rename so a crash mid-write never
 *  leaves a partial marker. Dead markers the new wait covers are NOT
 *  retired here — the replacement hasn't kept the promise yet, so they
 *  stay on disk (hidden from reports by listWatches) until the covering
 *  watch ends. A replacement that crashes leaves both records
 *  flaggable; one that completes retires them in watchEnd. */
/** Write a marker atomically — tmp then rename, so a reader never sees
 *  a torn marker. The payload gains the writing process's block (pid,
 *  pidStart, startedAt). Returns the marker's path, or null when the
 *  watches dir is unwritable — markers are best-effort state, never a
 *  gate. */
function writeWatchMarker(
  dir: string,
  name: string,
  payload: Record<string, unknown>
): string | null {
  const wd = watchesDir(dir);
  if (wd === null) {
    return null;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- wd is bro's own watches dir under the git common dir; the name is module-generated
    mkdirSync(wd, { recursive: true });
    const path = join(wd, name);
    const tmp = `${path}.tmp`;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned marker path
    writeFileSync(
      tmp,
      JSON.stringify(
        {
          ...payload,
          pid: process.pid,
          pidStart: procStat(process.pid)?.start ?? undefined,
          startedAt: Date.now(),
        },
        null,
        2
      )
    );
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned marker path
    renameSync(tmp, path);
    return path;
  } catch {
    return null;
  }
}

export function watchBegin(dir: string, w: Omit<PendingWatch, 'pid' | 'startedAt'>): string | null {
  // unique per wait — two waits on the same PR in one process each own
  // their marker, so neither publish nor watchEnd clobbers the other's
  return writeWatchMarker(dir, `${w.pr}-${process.pid}-${randomBytes(6).toString('hex')}.json`, w);
}

/** Remove this wait's own marker — called on settle, timeout, or throw.
 *  Ending is also the retire point for dead markers this watch covered:
 *  while it lived they were a promise still being kept (listWatches hid
 *  them), and the ending session reported the outcome itself, so the
 *  superseded record must not resurface as a false stale flag. Dead
 *  markers it never covered — or another live watch still covers —
 *  stay. */
export function watchEnd(path: string | null): void {
  if (!path) {
    return;
  }
  const w = readMarker(path);
  try {
    rmSync(path);
  } catch {
    // the marker is best-effort — a failed remove leaves residue the TTL prunes
  }
  if (w === null) {
    return;
  }
  const listed = listWatchesIn(dirname(path));
  const live = listed.filter(l => l.alive);
  for (const d of listed) {
    if (!d.alive && covers(w, d.watch) && !coveredBy(live, d.watch)) {
      try {
        rmSync(d.file);
      } catch {
        // retire is best-effort
      }
    }
  }
}

/** A coverage marker for a long-lived supervisor (`bro drive --every`)
 *  that can't bracket its coverage with begin/end — it polls forever, so
 *  the marker's name is deterministic per (pr, kind, pid) and each sweep
 *  rewrites the same file. Coverage lives exactly as long as the
 *  supervisor's pid: a dead drive leaves a dead coverage marker, which is exactly
 *  the stale-supervision flag the session-start hook reports. */
export function watchHeartbeat(
  dir: string,
  w: Omit<PendingWatch, 'pid' | 'startedAt'>,
  kind = 'supervisor'
): string | null {
  return writeWatchMarker(dir, `${w.pr}-${kind}-${process.pid}.json`, w);
}

/** Re-stamp an existing marker's clock in place — same file, same
 *  kind, same payload; only `startedAt` moves to now. For a supervisor
 *  whose tenure can outrun the marker's recorded TTL (a loop member
 *  whose worker keeps the gate indefinitely, past even the 24h floor):
 *  the prune keys on `startedAt`, so periodic re-stamping is what keeps
 *  a live owner listed instead of reading as an orphaned PR. A missing
 *  or unreadable marker is left alone — the caller's watchBegin owns
 *  (re)creation; this only services the living. */
export function watchRefresh(path: string | null): void {
  if (path === null) {
    return;
  }
  const w = readMarker(path);
  if (w === null) {
    return;
  }
  const tmp = `${path}.tmp`;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- re-stamps bro's own existing marker in place; the path came from watchBegin
    writeFileSync(tmp, JSON.stringify({ ...w, startedAt: Date.now() }, null, 2));
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned marker path
    renameSync(tmp, path);
  } catch {
    // best-effort — a failed re-stamp leaves the old marker to its TTL
  }
}

/** Drop the settled wait's verdict as a marker — the finding half of a
 *  blocked settle (bro-q4iq0). The filename's `blocked` kind segment
 *  keeps it out of deadWatchPlan (a settled wait is not a promise to
 *  resurrect — rewatching a blocked gate re-settles instantly), and the
 *  record's merge:false means ANY live same-PR watch covers it: the
 *  re-arm IS the answer to the verdict, so covering hides it and the
 *  covering watch's watchEnd sweeps it. */
export function watchVerdict(
  dir: string,
  w: { pr: number; link: string; timeoutMin: number },
  blockers: string[]
): string | null {
  return writeWatchMarker(
    dir,
    `${w.pr}-blocked-${process.pid}-${randomBytes(6).toString('hex')}.json`,
    { ...w, merge: false, verdict: 'blocked', blockers }
  );
}

/** Did a blocked settle for `pr` land a verdict marker at or after
 *  `sinceMs`? The parent's never-armed probe (act-wait detach): a child
 *  that settled BLOCKED between two marker polls exits nonzero with its
 *  watch already down — its verdict marker is the trace that says
 *  "armed, ran, settled". Fail-open false: no git dir, unreadable dir
 *  or marker — absence of evidence is never evidence of a settled
 *  wait. */
export function hasRecentBlockedVerdict(dir: string, pr: number, sinceMs: number): boolean {
  const wd = watchesDir(dir);
  if (wd === null) {
    return false;
  }
  return listWatchesIn(wd).some(
    l =>
      l.watch.pr === pr &&
      // the only verdict readMarker admits is 'blocked' — its presence
      // is the settled-blocked evidence
      l.watch.verdict !== undefined &&
      l.watch.startedAt >= sinceMs
  );
}

/** Is a live watch covering `pr`? Tri-state for gate decisions:
 *  `true`/`false` are verdicts; `null` means the store could not be
 *  read (no git dir, EACCES, ...) — callers that block on "unwatched"
 *  must treat `null` as fail-open, since listWatches' empty list cannot
 *  distinguish "no markers" from "markers unreadable". A missing dir
 *  (ENOENT) IS a verdict: no markers have ever been written. */
export function hasLiveWatch(dir: string, pr: number): boolean | null {
  const wd = watchesDir(dir);
  return wd === null ? null : hasLiveWatchAt(wd, pr);
}

/** Async hasLiveWatch — the probe-path twin (spec bro-36sx7.2). */
export async function hasLiveWatchAsync(dir: string, pr: number): Promise<boolean | null> {
  const wd = await watchesDirAsync(dir);
  return wd === null ? null : hasLiveWatchAt(wd, pr);
}

function hasLiveWatchAt(wd: string, pr: number): boolean | null {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- wd is bro's own watches dir; the readdir is the ENOENT tri-state probe
    readdirSync(wd);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
  }
  return listWatchesIn(wd).some(l => l.alive && l.watch.pr === pr);
}

/** Claim a reported stale marker — the rename is the atomic claim:
 *  exactly one concurrent caller wins it. The `.retired` file is kept,
 *  not deleted — the claim proves nothing about delivery, so the marker
 *  stays listed as `reported` and re-flags at the next session start if
 *  the warning was lost; the normal TTL prune (or a covering watchEnd)
 *  is what finally removes it. Returns true only for the winner. */
export function watchRetire(file: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- renames bro's own marker to its .retired claim; the path comes from the watches listing
    renameSync(file, `${file}.retired`);
  } catch {
    return false; // gone or claimed by a racing retire — it reports
  }
  return true;
}

function readMarker(file: string): PendingWatch | null {
  try {
    // the JSON.parse cast lies about `verdict` (a runtime string, not
    // the literal union) — the field checks below ARE the runtime
    // validation, so read through the widened view
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- reads bro's own marker; the path comes from the watches listing
    const w = JSON.parse(readFileSync(file, 'utf8')) as Omit<PendingWatch, 'verdict'> & {
      verdict?: unknown;
    };
    return typeof w.pr === 'number' &&
      typeof w.link === 'string' &&
      typeof w.pid === 'number' &&
      (w.pidStart === undefined || typeof w.pidStart === 'string') &&
      typeof w.merge === 'boolean' &&
      (w.cleanup === undefined || typeof w.cleanup === 'boolean') &&
      (w.workdir === undefined || typeof w.workdir === 'string') &&
      (w.bead === undefined || typeof w.bead === 'string') &&
      (w.verdict === undefined || w.verdict === 'blocked') &&
      (w.blockers === undefined ||
        (Array.isArray(w.blockers) && w.blockers.every(b => typeof b === 'string'))) &&
      // an Infinity/NaN startedAt poisons the TTL check — Date.now() -
      // Infinity is never > ttl, so the marker would never be pruned
      typeof w.startedAt === 'number' &&
      Number.isFinite(w.startedAt) &&
      typeof w.timeoutMin === 'number'
      ? (w as PendingWatch) // every field is proven above — this is the validation boundary
      : null;
  } catch {
    return null;
  }
}

function pruneFile(file: string): void {
  try {
    rmSync(file);
  } catch {
    // prune is best-effort
  }
}

function fileAge(file: string): number {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- stats bro's own marker; the path comes from the watches listing
    return statSync(file).mtimeMs;
  } catch {
    return 0; // vanished — the prune attempt below fails silently too
  }
}

/** All recorded watches with pid liveness — a dead pid means the session
 *  that promised to watch is gone and nobody is polling. Anything that
 *  isn't a fresh, well-formed marker (abandoned tmp write, malformed
 *  JSON, TTL-expired, retire residue) is pruned on the way through. */
function listWatchesIn(wd: string): ListedWatch[] {
  let files: string[];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- wd is bro's own watches dir under the git common dir
    files = readdirSync(wd);
  } catch {
    return [];
  }
  const out: ListedWatch[] = [];
  for (const f of files) {
    const file = join(wd, f);
    const retired = f.endsWith('.json.retired');
    if (!f.endsWith('.json') && !retired) {
      // a .tmp between write and rename is a marker mid-publication —
      // prune it only once it is old enough to be crash residue
      if (!f.endsWith('.tmp') || Date.now() - fileAge(file) > WATCH_TTL_MS) {
        pruneFile(file);
      }
      continue;
    }
    const w = readMarker(file);
    if (w === null || Date.now() - w.startedAt > watchTtlMs(w)) {
      pruneFile(file);
      continue;
    }
    // a retired marker is stale by definition — pid reuse since the
    // claim must not resurrect it into a live watch. A verdict marker
    // never reads live either — its pid is the exited wait's own, and
    // a finding must not count as coverage
    out.push({
      watch: w,
      file,
      alive: !retired && w.verdict === undefined && pidAlive(w.pid, w.pidStart),
      reported: retired,
    });
  }
  return out;
}

/** All recorded watches with pid liveness — a dead pid means the session
 *  that promised to watch is gone and nobody is polling. Anything that
 *  isn't a fresh, well-formed marker (abandoned tmp write, malformed
 *  JSON, TTL-expired, retire residue) is pruned on the way through. A
 *  dead marker superseded by a live watcher that covers its merge mode
 *  is not reported — the replacement already keeps the promise, so
 *  flagging the old one would be a false stale flag. */
export function listWatches(dir: string): ListedWatch[] {
  const wd = watchesDir(dir);
  return wd === null ? [] : listWatchesAt(wd);
}

/** Async listWatches — the probe-path twin (spec bro-36sx7.2). */
export async function listWatchesAsync(dir: string): Promise<ListedWatch[]> {
  const wd = await watchesDirAsync(dir);
  return wd === null ? [] : listWatchesAt(wd);
}

function listWatchesAt(wd: string): ListedWatch[] {
  const out = listWatchesIn(wd);
  const live = out.filter(l => l.alive);
  return out.filter(l => l.alive || !coveredBy(live, l.watch));
}

/** Who a dead marker's resurrection belongs to, read off the filename.
 *  A plain wait marker is `<pr>-<pid>[-nonce].json` — the recorded pid
 *  sits in the second '-'-separated segment (watchBegin's nonce is a
 *  third; pre-nonce markers have none). A supervisor coverage marker is
 *  `<pr>-<kind>-<pid>.json` — a kind word ('drive') where the pid would
 *  sit. The `.retired` suffix a report claim adds is stripped first, so
 *  a flagged-but-still-dead marker classifies the same. Returns 'wait'
 *  or the recorded kind — a 'blocked' verdict classifies like a
 *  supervisor coverage marker: it is a finding, not a promise to resurrect. */
export function watchMarkerKind(file: string, w: PendingWatch): string {
  const second = basename(file)
    .replace(/\.json(\.retired)?$/, '')
    .split('-')
    .at(1);
  return second === String(w.pid) ? 'wait' : (second ?? 'supervisor');
}

/** The resurrection plan one dead wait-marker set yields — the fields
 *  a respawned `act wait` replays, the loop-claimed `bead` the merge
 *  finalizes, and `files`, this PR's dead markers to drop once the
 *  replacement watch is up. */
export interface RearmPlan {
  pr: number;
  merge: boolean;
  cleanup: boolean;
  timeoutMin: number;
  workdir?: string;
  bead?: string;
  files: string[];
}

/** Dead watches deduped to one rearm plan per PR — the strongest
 *  recorded mode wins (a dead merge:true marker re-arms as --merge even
 *  when a watch-only marker died alongside). The caller checks the PR
 *  is still open before respawning. */
export function deadWatchPlan(dir: string): RearmPlan[] {
  return deadWatchPlanFrom(listWatches(dir));
}

/** Async deadWatchPlan — the probe-path twin (spec bro-36sx7.2); the
 *  rearm sweep is reached from hook paths via the connector. */
export async function deadWatchPlanAsync(dir: string): Promise<RearmPlan[]> {
  return deadWatchPlanFrom(await listWatchesAsync(dir));
}

function deadWatchPlanFrom(listed: ListedWatch[]): RearmPlan[] {
  const byPr = new Map<
    number,
    {
      merge: boolean;
      cleanup: boolean;
      timeoutMin: number;
      workdir?: string;
      bead?: string;
      files: string[];
    }
  >();
  for (const l of listed) {
    if (l.alive) {
      continue;
    }
    // only wait-shaped markers resurrect — a dead supervisor coverage marker
    // (<pr>-<kind>-<pid>.json) belongs to the supervisor's own restart
    // story; respawning it as a bare wait would degrade the coverage it
    // recorded
    if (watchMarkerKind(l.file, l.watch) !== 'wait') {
      continue;
    }
    const cur = byPr.get(l.watch.pr);
    if (cur === undefined) {
      byPr.set(l.watch.pr, {
        merge: l.watch.merge,
        cleanup: l.watch.merge === true && l.watch.cleanup === true,
        timeoutMin: l.watch.timeoutMin,
        workdir: l.watch.workdir,
        bead: l.watch.bead,
        files: [l.file],
      });
      continue;
    }
    cur.files.push(l.file);
    // the merge marker's workdir is the cleanup target — adopt it with
    // the mode it recorded; a watch-only marker's cwd and its cleanup
    // flag never feed the merge plan (a wait without --merge promised
    // no worktree retirement, so its marker can't conjure one)
    if (l.watch.merge && !cur.merge) {
      cur.workdir = l.watch.workdir ?? cur.workdir;
      cur.bead = l.watch.bead ?? cur.bead;
    } else {
      cur.workdir = cur.workdir ?? l.watch.workdir;
      cur.bead = cur.bead ?? l.watch.bead;
    }
    cur.merge = cur.merge || l.watch.merge;
    cur.cleanup = cur.cleanup || (l.watch.merge === true && l.watch.cleanup === true);
    cur.timeoutMin = Math.max(cur.timeoutMin, l.watch.timeoutMin);
  }
  return [...byPr.entries()].map(([pr, p]) => ({ pr, ...p }));
}

/** The re-arm pass result — one named shape shared by `rearmWatches`
 *  and its CLI wrapper (`rearmPass`), so the wrapper stays a
 *  pass-through over the same triple instead of restating it. */
export interface RearmResult {
  rearmed: Array<{ pr: number; pid: number }>;
  settled: Array<{ pr: number; bead?: string }>;
  kept: Array<{ pr: number; reason: string }>;
}

/** Resurrect dead watchers: host reboot / turn teardown kills the
 *  polling process but the promise — and a still-open PR — stays. Per
 *  open PR `respawn` puts a fresh `act wait` up (its marker covers the
 *  dead one); a settled PR's markers just get swept — reality already
 *  kept the promise. A host probe that can't answer keeps the marker:
 *  dropping the flag on an unverified PR is exactly the silent loss the
 *  marker exists to prevent. `settled` carries the plan's bead so the
 *  caller can close the loop-claimed bead whose finalizeMerge never
 *  ran (bro-q6ppv). */
export async function rearmWatches(opts: {
  dir: string;
  isOpen: (pr: number) => Promise<boolean>;
  /** Absent → plan-only dry run: nothing respawns, no marker moves,
   *  open PRs report as `rearmed` with pid 0. A returned pid means the
   *  replacement watcher is CONFIRMED up (its live marker exists) — a
   *  bare spawn that exits early must resolve to undefined, keeping the
   *  dead markers instead of sweeping the only record of the promise. */
  respawn?: (plan: RearmPlan) => number | undefined | Promise<number | undefined>;
}): Promise<RearmResult> {
  const out: RearmResult = {
    rearmed: [],
    settled: [],
    kept: [],
  };
  for (const plan of await deadWatchPlanAsync(opts.dir)) {
    await rearmOne(plan, opts, out);
  }
  return out;
}

/** One dead-marker's verdict: settled sweeps, unverifiable keeps, open
 *  respawns (or dry-run-reports). Extracted so rearmWatches reads as
 *  the loop it is. */
async function rearmOne(
  plan: RearmPlan,
  opts: {
    isOpen: (pr: number) => Promise<boolean>;
    respawn?: (plan: RearmPlan) => number | undefined | Promise<number | undefined>;
  },
  out: RearmResult
): Promise<void> {
  const sweep = (): void => {
    for (const f of plan.files) {
      pruneFile(f);
    }
  };
  let open: boolean;
  try {
    open = await opts.isOpen(plan.pr);
  } catch (err) {
    out.kept.push({ pr: plan.pr, reason: err instanceof Error ? err.message : String(err) });
    return;
  }
  if (!open) {
    out.settled.push(plan.bead === undefined ? { pr: plan.pr } : { pr: plan.pr, bead: plan.bead });
    // a dry run reports but never mutates — markers move only on a real sweep
    if (opts.respawn !== undefined) {
      sweep();
    }
    return;
  }
  if (opts.respawn === undefined) {
    out.rearmed.push({ pr: plan.pr, pid: 0 });
    return;
  }
  const pid = await opts.respawn(plan);
  if (pid === undefined) {
    out.kept.push({ pr: plan.pr, reason: 'respawn failed' });
    return;
  }
  out.rearmed.push({ pr: plan.pr, pid });
  sweep();
}
