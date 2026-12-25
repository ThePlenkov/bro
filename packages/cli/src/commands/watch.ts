/**
 * `bro watch` — the deterministic observer: one last-state snapshot of
 * every read plane a supervisor glues together by hand today — open
 * molecules (nextStep), act exit gates for fleet PRs, the fleet itself,
 * and in-flight loop agents (spec bro-9lpn3 — silence is advisory, never
 * a kill). Spec: specs/sessions/bro-f4ot/bro-vf1j.md.
 *
 *   bro watch [--once]      one snapshot (default — the last-state read)
 *   bro watch --every N --for S   tick the snapshot every N seconds;
 *         --for bounds the loop — required for the session pulse, the
 *         exit is the event a session waits on (omitted = unbounded,
 *         only an external supervisor may own that lifecycle).
 *         The session pulse (bro-killn): holds <git-common>/bro/pulse.lock
 *         for its lifetime — one pulse per repo, a duplicate stands by —
 *         and refuses to run under BRO_AGENT_ID (workers never arm the
 *         cadence; the orchestrator session owns it)
 *   bro watch --notify      drop each tick's snapshot into the mailbox
 *   bro watch --json        machine-readable {ts, attention, mols, gates, fleet}
 *   bro watch install [--every N] [--print]   arm the session pulse —
 *         writes <git-common>/bro/pulse.json and strips any legacy
 *         systemd/crontab entry (OS timers are retired, bro-killn)
 *   bro watch uninstall     disarm the marker + strip any legacy entry
 *
 * `--every` is the pulse — the orchestrator session's bounded watcher
 * window; on its end the session runs one `bro drive` pass, digests,
 * and re-arms. Never claims, never mutates beads; the three writes are
 * `--notify`'s mailbox drop, the last-state file (`<git-common>/bro/
 * heartbeat.json` — the durable last-known-state read by `bro status`
 * and session-start context; bro-dxoa5), and the janitor — `runJanitor`
 * (bro-f6zp) reaps dead session/agent state under `<git-common>/bro/`
 * on each tick, because watch is the cadence a reaper survives on.
 *
 * Mailbox — `<git-common-dir>/bro/notify/`, the contract the notify
 * connector (bro-d8zo) drains. One atomic file per emission
 * (`watch-<epoch_ms>-<rand>.txt`, tmp+rename). In `--every` mode an
 * unchanged snapshot is not re-emitted — an observer reports
 * transitions, not noise.
 */
import {
  CommandError,
  EXIT,
  awaitFileLock,
  busProbe,
  busSocketPath,
  dropMailbox,
  emitWorkerSilent,
  facadeName,
  git,
  gitTry,
  janitorDidWork,
  janitorLine,
  mailboxDir,
  prOwnership,
  prOwnershipMark,
  hasHelpFlag,
  printUsage,
  readAgentRegistry,
  reviewHost,
  runJanitor,
  sweepOrphanProcs,
  wallText,
  type BroConfig,
  type JanitorReport,
  type MergedPr,
  type PrOwnership,
  type ProviderWall,
  type ReviewFacade,
} from '@broject/core';
import { prDebtState } from '@broject/debt';
import {
  checkHistory,
  evaluateExitGate,
  fetchPrActState,
  resolveLedger,
  prStateCache,
  type FetchPrActStateOpts,
  type PrStateCache,
} from '@broject/act';
import { listMolecules, loadMolecule, nextStep } from '@broject/convoy';
import { loopSection } from '@broject/loop';
import { loadBroConfig } from '../plugins.ts';
import { flag } from './args.ts';
import { MAX_INTERVAL_SEC, MIN_INTERVAL_SEC } from './drive-config.ts';
import { collectAgents, fleetRows, fleetTableLines, type FleetRow } from './fleet.ts';
import { candidateBranches, FLEET_BRANCH_PREFIXES } from './drive.ts';
import { collectLoopRuns, type LoopRunView } from './loop-state.ts';
import { providerWallsFor } from '../agent-connectors.ts';
import { parseWorktreePorcelain, type WorktreeInfo } from './work.ts';
import { installWatch, uninstallWatch } from './watch-install.ts';
import { isOrchestratorSession, pulseLockPath } from './watch-pulse.ts';
import { daemonProbe, readDriveMarker } from './daemon.ts';
import { writeHeartbeat } from './watch-heartbeat.ts';
import { clockPlane, clockSkewText, type WatchClock } from './watch-clock.ts';
import { watchSection, type WatchConfig } from './watch-config.ts';
import { agentEventLine } from '../planes/events.ts';
import { collectReviewThreads } from './debt-scan.ts';
import { refreshDebtLedger } from './debt-sources.ts';

export interface WatchMol {
  mol: string;
  state: string;
  /** ready steps as {id,title,kind} — a watcher needs to name the step */
  ready: { id: string; title: string; kind: string }[];
  gates: string[];
  inProgress: string[];
  blocked: string[];
}

export interface WatchPrGate {
  pr: number;
  link: string;
  /** absent = the exit gate evaluated; present = the probe itself failed */
  ok?: boolean;
  blockers?: string[];
  /** advisory-check alerts (silent reviewers) — never blockers */
  alerts?: string[];
  error?: string;
  /** Structured gate detail for board renders (the /fleet PR board
   *  shows mergeable/threads/CI columns); the text observer stays on
   *  the blockers prose. Populated only on a successful probe. */
  mergeable?: string;
  mergeState?: string;
  openThreads?: number;
  /** threads bro resolved that came back open — the cycle-guard count;
   *  emitted on every successful probe (0 = none) */
  reopenedThreads?: number;
  ciPending?: number;
  ciFailing?: number;
  reviewersPending?: number;
  sastPending?: number;

  /** who lands the PR (spec bro-c650l) — absent when the label read
   *  itself failed; 'human' means no bro marker */
  ownership?: PrOwnership;
}

export interface WatchGates {
  /** false when no review host resolved (or it died) — the section is
   *  `unavailable`, never a phantom dead fleet */
  available: boolean;
  reason?: string;
  /** the probe machinery itself threw — distinct from per-PR `error`:
   *  every gate is unprobed, which is not "no PRs" */
  error?: string;
  /** branch→PR lookups that failed — an empty `prs` then means
   *  "couldn't resolve", not "nothing to gate" */
  lookupErrors?: string[];
  prs: WatchPrGate[];
}

/** The loop plane — in-flight `bro loop` worker records. `stallMin` is
 *  the advisory threshold attention judged against (loop.stallMin), so
 *  a consumer reads the verdict with the bound that produced it. */
export interface WatchLoop {
  stallMin: number;
  runs: LoopRunView[];
  /** set when the loop plane itself threw — renders `unavailable`,
   *  never a false "no loop runs" */
  error?: string;
}

export interface WatchSnapshot {
  ts: string;
  attention: string[];
  mols: WatchMol[];
  /** set when the mols plane itself threw — the section renders
   *  `unavailable` rather than a false "no open molecules" */
  molsError?: string;
  gates: WatchGates;
  fleet: {
    rows: FleetRow[];
    degraded: string[];
    conflicts: string[];
    /** branch→PR lookups that failed — a quiet PR column must not
     *  read as "no PRs exist" when the lookups errored */
    prErrors?: string[];
    /** Provider walls derived from the registry (spec bro-1x7p) —
     *  surfaced in attention; absent on older snapshots. */
    walls?: ProviderWall[];
    /** the wall derivation itself threw (corrupt registry) — additive
     *  data failed, never the rows; renders as a warning, not
     *  `unavailable` */
    wallsError?: string;
    /** set when the fleet plane itself threw (agent backends or the
     *  molecule re-read in fleetRows) — the section renders
     *  `unavailable`, never a false empty fleet */
    error?: string;
  };
  /** This tick's janitor report — set only when it reaped or capped
   *  something; the attention line carries the same news in text. */
  janitor?: JanitorReport;
  /** In-flight `bro loop` workers + their output-silence read. Advisory
   *  data only — a stale log is reported, never killed (bro-9lpn3). */
  loop: WatchLoop;
  /** The project supervisor (`bro daemon` / raw `bro drive --every`) —
   *  the watchdog's subject: a recorded-but-dead daemon is attention,
   *  absent is just quiet. */
  daemon: WatchDaemon;
  /** 'agent' topic tail — subject key → its "last did X" line
   *  (bro-0ppt0). Absent entirely when the bus recorded nothing — an
   *  idle or broker-less repo reads compact, never a false wall of
   *  silence-reporting. */
  activity?: WatchActivity;
  /** The tick's own clock check — local wall time diffed against the
   *  review host's HTTP Date header (spec bro-i7t3b). Absent when no
   *  github host serves this rig — there is no external clock to
   *  check; `skewed`/`error` mean this tick's stamps are unverifiable. */
  clock?: WatchClock;
}

export interface WatchActivity {
  /** agent key → the one-line verdict of its newest in-turn event. */
  latest: Record<string, string>;
  /** the ring tail was truncated — the map is the newest slice, not
   *  every live agent */
  gapped?: boolean;
}

export interface WatchDaemon {
  live: boolean;
  pid?: number;
  /** an armer record exists (`daemon.json`) — dead+recorded is the
   *  "restart me" signal; live+unrecorded is a manual `bro drive` */
  recorded: boolean;
  /** `bro drive install` armed `bro/drive.json` — a dead daemon under
   *  it is a checkpoint-rearm gap, not a hand-restart ask (bro-y5zon) */
  installed: boolean;
  /** the probe itself threw — renders `unavailable` */
  error?: string;
}

/** The observer's answer: ready human gates, lost agents, walled
 *  providers, blocked and unprobeable PR exit gates. Empty = the fleet
 *  is quiet. */
export function attentionOf(
  mols: WatchMol[],
  rows: FleetRow[],
  prs: WatchPrGate[],
  walls: ProviderWall[] = [],
  loop: WatchLoop = { stallMin: 0, runs: [] }
): string[] {
  return [
    ...molAttention(mols),
    ...agentAttention(rows),
    ...loopAttention(loop),
    ...walls.map(w => `provider ${wallText(w)}`),
    ...prAttention(prs),
  ];
}

function molAttention(mols: WatchMol[]): string[] {
  const out: string[] = [];
  for (const m of mols) {
    if (m.state.startsWith('error')) {
      out.push(`mol ${m.mol} unreadable — ${m.state}`);
      continue;
    }
    for (const g of m.gates) {
      const t = m.ready.find(s => s.id === g)?.title;
      const suffix = t === undefined ? '' : ` (${t})`;
      out.push(`gate ready — ${m.mol}: ${g}${suffix}`);
    }
  }
  return out;
}

function agentAttention(rows: FleetRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.agent === 'lost — respawn?') {
      out.push(`agent lost — ${r.step} (${r.title}) — respawn?`);
    }
    if (r.agent.startsWith('blocked — ')) {
      out.push(`agent ${r.agent} — ${r.step} (${r.title})`);
    }
  }
  return out;
}

/** A run's silence in whole minutes once it crosses loop.stallMin —
 *  the shared predicate behind the attention line and the
 *  `worker.silent` bus emit (bro-294hf); null when the run is dead,
 *  unverifiable, or still under the bound. */
export function silentRunMin(loop: WatchLoop, r: LoopRunView): number | null {
  return loop.stallMin > 0 &&
    r.state !== 'dead' &&
    r.silentMs !== null &&
    r.silentMs >= loop.stallMin * 60_000
    ? Math.floor(r.silentMs / 60_000)
    : null;
}

/** Loop-worker advisories — a live spawn silent past loop.stallMin, or a
 *  record whose pid is gone (a crashed loop's residue). Reported for the
 *  orchestrator's judgment; watch never stops or respawns anything. */
function loopAttention(loop: WatchLoop): string[] {
  const out: string[] = [];
  for (const r of loop.runs) {
    if (r.state === 'dead') {
      out.push(`loop agent ${r.beadId} — pid ${r.pid ?? '?'} gone — crashed run's record`);
      continue;
    }
    const silentMin = silentRunMin(loop, r);
    if (silentMin !== null) {
      out.push(`loop agent ${r.beadId} — output silent ${silentMin}m — inspect?`);
    }
  }
  return out;
}

function prAttention(prs: WatchPrGate[]): string[] {
  const out: string[] = [];
  for (const g of prs) {
    if (g.error !== undefined) {
      out.push(`PR ${g.link} gate probe failed — ${g.error}`);
    } else if (g.ok === false) {
      out.push(`PR ${g.link} blocked — ${(g.blockers ?? []).join('; ')}`);
    }
    if (g.ownership === 'human' && (g.openThreads ?? 0) > 0) {
      out.push(
        `PR ${g.link} needs act — ${g.openThreads} unresolved review thread(s); run bro act ${g.pr}`
      );
    }
    for (const a of g.alerts ?? []) {
      out.push(`PR ${g.link} — ${a}`);
    }
  }
  return out;
}

/** `worker.silent` on the bus — the silence computation already runs
 *  every tick; a per-process Set turns it into transitions (loud→silent
 *  emits once, a run that speaks again re-arms). No heartbeat poller is
 *  invented — the --every cadence is the existing one (bro-294hf).
 *  agentId resolves best-effort off the registry; a run the registry
 *  never claimed still emits keyed on its beadId. */
function publishSilentTransitions(dir: string, snap: WatchSnapshot, seen: Set<string>): void {
  pruneSilentSeen(snap.loop.runs, seen);
  let reg: ReturnType<typeof readAgentRegistry> | undefined;
  const registry = (): ReturnType<typeof readAgentRegistry> => {
    if (reg === undefined) {
      try {
        reg = readAgentRegistry(dir);
      } catch {
        reg = {}; // a wedged registry is no agentId, never a dead tick
      }
    }
    return reg;
  };
  for (const r of snap.loop.runs) {
    trackSilentTransition(dir, snap.loop, r, seen, registry);
  }
}

/** A run that ended while silent leaves no row to re-clear its entry —
 *  prune gone beads or a respawn on the same bead can never emit again. */
function pruneSilentSeen(runs: LoopRunView[], seen: Set<string>): void {
  const live = new Set(runs.map(r => r.beadId));
  for (const beadId of seen) {
    if (!live.has(beadId)) {
      seen.delete(beadId);
    }
  }
}

/** One run's edge: loud/dead re-arms, the first tick past stallMin
 *  emits `worker.silent` once per silent stretch. */
function trackSilentTransition(
  dir: string,
  loop: WatchLoop,
  r: LoopRunView,
  seen: Set<string>,
  registry: () => ReturnType<typeof readAgentRegistry>
): void {
  const silentMin = silentRunMin(loop, r);
  if (silentMin === null) {
    seen.delete(r.beadId);
    return;
  }
  if (seen.has(r.beadId)) {
    return;
  }
  seen.add(r.beadId);
  emitRunSilent(dir, r, silentMin, registry);
}

/** One run past its silence bound → a keyed `worker.silent` envelope.
 *  agentId resolves best-effort off the registry; a run the registry
 *  never claimed still emits keyed on its beadId. */
function emitRunSilent(
  dir: string,
  r: LoopRunView,
  silentMin: number,
  registry: () => ReturnType<typeof readAgentRegistry>
): void {
  const entry = Object.getOwnPropertyDescriptor(registry(), r.beadId)?.value as
    | ReturnType<typeof readAgentRegistry>[string]
    | undefined;
  emitWorkerSilent(dir, {
    bead: r.beadId,
    silentMin,
    ...(typeof entry?.agentId === 'string' && entry.agentId !== ''
      ? { agentId: entry.agentId }
      : {}),
    ...(r.log !== undefined ? { log: r.log } : {}),
  });
}

/** The notify dedup key — the snapshot minus its timestamp. --every
 *  re-emits only on transitions; an observer reports change, not noise.
 *  The clock's readings (local/remote/skewMs) move every tick — the key
 *  keeps the verdict fields so only a skew/unverified transition mails,
 *  never the routine re-read. */
export function snapshotKey(s: WatchSnapshot): string {
  const clock =
    s.clock === undefined ? undefined : { skewed: s.clock.skewed, error: s.clock.error };
  // clockAttention's lines embed the moving readings too (local/host
  // stamps, skewMs) — strip them; the normalized `clock` field above is
  // what keys the skew/unverified transition
  const attention = s.attention.filter(
    l => !l.startsWith('clock skew ') && !l.startsWith('clock unverified — ')
  );
  return JSON.stringify({ ...s, ts: '', clock, attention });
}

/** The debt label is the collector's durable "already swept" marker. */
export function unprocessedClosedPrs(closed: MergedPr[]): number[] {
  return closed.filter(pr => prDebtState(pr.labels) === null).map(pr => pr.number);
}

export function closedPrSweepNote(pending: number[], result: { failed: number }): string {
  if (result.failed > 0) {
    throw new Error(`${result.failed} PR(s) failed collection`);
  }
  return `closed-PR debt sweep: harvested ${pending.length} unprocessed PR(s)`;
}

/** One atomic mailbox file — tmp+rename (dropMailbox in core) so a
 *  draining reader never sees a half-written event. Outside a repo
 *  there is no mailbox — report false instead of throwing. */
export function emitMailbox(dir: string, text: string): boolean {
  const mb = mailboxDir(dir);
  if (mb === null) {
    return false;
  }
  dropMailbox(mb, text, 'watch');
  return true;
}

/** --notify's transition drop: a changed snapshot mails once. Marked
 *  notified only on a successful emit — a transient failure retries on
 *  the next tick, and a throw warns without killing the heartbeat. */
function dropTransition(
  dir: string,
  snap: WatchSnapshot,
  text: string,
  lastNotified: string
): string {
  const key = snapshotKey(snap);
  if (key === lastNotified) {
    return lastNotified;
  }
  try {
    return emitMailbox(dir, text) ? key : lastNotified;
  } catch (err) {
    console.error(
      `warning: mailbox drop failed — ${err instanceof Error ? err.message : String(err)}`
    );
    return lastNotified;
  }
}

/** mols section — every open molecule through nextStep; pure beads
 *  reads, no backend, no network. A molecule whose load/nextStep
 *  throws degrades to an `error` row — one bad mol must not blank
 *  the plane or kill the heartbeat. */
function collectMols(): WatchMol[] {
  return listMolecules().map(m => {
    try {
      const n = nextStep(loadMolecule(m.id));
      return {
        mol: m.id,
        state: n.state,
        ready: n.ready.map(s => ({ id: s.id, title: s.title, kind: s.kind })),
        gates: n.gates,
        inProgress: n.inProgress,
        blocked: n.blocked,
      };
    } catch (err) {
      return {
        mol: m.id,
        state: `error — ${err instanceof Error ? err.message : String(err)}`,
        ready: [],
        gates: [],
        inProgress: [],
        blocked: [],
      };
    }
  });
}

function worktreeList(errors?: string[]): WorktreeInfo[] {
  try {
    return parseWorktreePorcelain(git(['worktree', 'list', '--porcelain']));
  } catch (err) {
    // a failed worktree read hides every worktree branch's PR — report
    // it instead of letting gates claim "no PRs in the fleet"
    errors?.push(`worktree list: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** The row-resolved half — every PR on a fleet row's branch is gated;
 *  prNum is only the display pick. */
function addRowPrs(rows: FleetRow[], add: (pr: number, link?: string) => void): void {
  for (const row of rows) {
    for (const pr of row.prNums ?? (row.prNum === undefined ? [] : [row.prNum])) {
      add(pr, pr === row.prNum ? row.pr : undefined);
    }
  }
}

/** One listing call covers the whole open-PR set — an exact branch
 *  match for worktree heads, the fleet prefix for remote-only ones. A
 *  failed listing is a lookupError, never a silent "no PRs". */
function addListedPrs(
  openPrs: NonNullable<ReviewFacade['openPrs']>,
  repo: string,
  branches: string[],
  add: (pr: number) => void,
  lookupErrors: string[]
): void {
  try {
    const branchSet = new Set(branches);
    for (const { pr, headRef } of openPrs(repo)) {
      if (branchSet.has(headRef) || FLEET_BRANCH_PREFIXES.some(p => headRef.startsWith(p))) {
        add(pr);
      }
    }
  } catch (err) {
    lookupErrors.push(`open-PR listing: ${errText(err)}`);
  }
}

/** The per-branch fallback for hosts without `openPrs` — one lookup per
 *  candidate branch; a failed branch lands in lookupErrors, not a
 *  quietly dropped PR. */
function addBranchPrs(
  rev: ReviewFacade,
  branches: string[],
  add: (pr: number) => void,
  lookupErrors: string[]
): void {
  for (const branch of branches) {
    try {
      for (const pr of rev.prsForBranch(branch)) {
        add(pr);
      }
    } catch (err) {
      lookupErrors.push(`${branch}: ${errText(err)}`);
    }
  }
}

/** Open-PR discovery for the gates plane — the fleet rows' resolved
 *  PRs unioned with every open PR on a fleet branch. The registry is
 *  not the PR plane (bro-hn7kx): rows only exist for steps of OPEN
 *  molecules, so a landed mol or a finished step leaves its open PR
 *  invisible — 'no PRs' while the repo's fleet branches carry live
 *  ones. `branches` is the same candidate set drive enumerates
 *  (worktree branches + local work//loop//stack/). A host with
 *  `openPrs` lists once — also covering fleet-prefixed heads whose
 *  local branch is gone; without it, per-branch `prsForBranch` is the
 *  fallback. Failures land in `lookupErrors` — a partial set must not
 *  read as "no PRs". */
export function openPrTargets(
  rev: ReviewFacade,
  repo: string,
  rows: FleetRow[],
  branches: string[],
  lookupErrors: string[]
): { pr: number; link: string }[] {
  const seen = new Map<number, string>();
  const add = (pr: number, link?: string): void => {
    if (!seen.has(pr)) {
      seen.set(pr, link ?? rev.prLink(repo, pr));
    }
  };
  addRowPrs(rows, add);
  if (rev.openPrs === undefined) {
    addBranchPrs(rev, branches, add, lookupErrors);
  } else {
    addListedPrs(rev.openPrs, repo, branches, add, lookupErrors);
  }
  return [...seen.entries()].map(([pr, link]) => ({ pr, link }));
}

/** The act section's fetch options for one heartbeat pass — hoisted so
 *  every PR in the fan-out shares one literal (and the gate loop stays
 *  small). */
function gateStateOpts(
  act: BroConfig['act'],
  dir: string,
  cache: PrStateCache | null
): FetchPrActStateOpts {
  return {
    ignoreChecks: act.ignoreChecks,
    checkHistory: checkHistory(dir),
    maxRounds: act.maxRounds,
    docsPaths: act.docsPaths,
    docsMaxRounds: act.docsMaxRounds,
    requireApproval: act.requireApproval,
    approvers: act.approvers,
    botPatterns: act.botPatterns,
    noteReviewers: act.noteReviewers,
    stateCache: cache,
    resolveLedger: resolveLedger(dir),
  };
}

/** The act exit gate per distinct fleet PR — probed in parallel so a
 *  large fleet doesn't serialize one heartbeat into a long blocking
 *  sequence. A failed probe is recorded per-PR (`error`), not folded
 *  into "blocked" and never kills the rest. */
async function gateFleetPrs(
  rev: ReviewFacade,
  repo: string,
  rows: FleetRow[],
  dir: string,
  lookupErrors: string[]
): Promise<WatchPrGate[]> {
  const act = loadBroConfig(dir).act;
  // the shared feed — a heartbeat overlapping loop/drive/act-wait
  // passes serves the one in-flight fetch instead of duplicating it
  const cache = prStateCache(dir);
  const stateOpts = gateStateOpts(act, dir, cache);
  const candidates = candidateBranches(dir);
  if (!candidates.complete) {
    lookupErrors.push('branch enumeration failed — the open-PR set may under-count');
  }
  const targets = openPrTargets(rev, repo, rows, candidates.branches, lookupErrors);
  return Promise.all(
    targets.map(async ({ pr, link }) => {
      try {
        const state = await fetchPrActState(rev, { repo, pr }, stateOpts);
        const gate = evaluateExitGate(state, { requireApproval: act.requireApproval });
        // ownership marker — one extra labels read per PR; a failure
        // degrades the marker, never the gate row it rides on
        let ownership: PrOwnership | undefined;
        try {
          ownership = prOwnership(rev.labels({ repo, pr }));
        } catch {
          /* unprobed — the row renders without it */
        }
        return {
          pr,
          link,
          ok: gate.ok,
          blockers: gate.blockers,
          alerts: gate.alerts,
          mergeable: state.mergeable,
          mergeState: state.mergeState,
          openThreads: state.openThreads,
          reopenedThreads: reopenedThreadCount(state),
          ciPending: state.ciPending,
          ciFailing: state.ciFailing,
          reviewersPending: state.reviewersPending,
          sastPending: state.sastPending,
          ownership,
        };
      } catch (err) {
        return { pr, link, error: err instanceof Error ? err.message : String(err) };
      }
    })
  );
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Each plane degrades to its own error state — the snapshot composes
 *  results, it never dies on one plane. */
function molsPlane(): { mols: WatchMol[]; error?: string } {
  try {
    return { mols: collectMols() };
  } catch (err) {
    return { mols: [], error: errText(err) };
  }
}

interface ResolvedHost {
  rev?: ReviewFacade;
  repo: string;
  /** the serving reviews connector — set only when the facade AND the
   *  repo resolved; the clock plane probes `gh` off this name, so a
   *  github-named host whose gh is dead never spawns a doomed probe */
  name?: string;
  reason?: string;
}

function hostPlane(dir: string): ResolvedHost {
  try {
    const rev = reviewHost(dir);
    return { rev, repo: rev.resolveRepo([]), name: facadeName('reviews', { dir }) };
  } catch (err) {
    return { repo: '', reason: errText(err) };
  }
}

/** fleet — same machinery as `bro fleet`; a throwing read (backends,
 *  worktree list, the molecule re-read in fleetRows) degrades the
 *  section, never the heartbeat. */
async function fleetPlane(dir: string, host: ResolvedHost): Promise<WatchSnapshot['fleet']> {
  try {
    const { byStep, degraded, conflicts } = await collectAgents(dir);
    const prErrors: string[] = [];
    const rows = fleetRows(
      byStep,
      degraded.length > 0,
      host.rev,
      host.repo,
      worktreeList(prErrors),
      prErrors
    );
    // walls are additive data — a failed derivation (corrupt registry)
    // degrades this one datum, never the rows the plane collected
    let walls: ProviderWall[] | undefined;
    let wallsError: string | undefined;
    try {
      walls = providerWallsFor(dir);
    } catch (err) {
      wallsError = errText(err);
    }
    return { rows, degraded, conflicts, prErrors, walls, wallsError };
  } catch (err) {
    return { rows: [], degraded: [], conflicts: [], prErrors: [], error: errText(err) };
  }
}

/** gates — no review host renders the section unavailable; a throwing
 *  probe renders `error`, distinct from a host failure. Discovery is
 *  the branch plane (bro-hn7kx); fleet prErrors already report through
 *  the fleet section + attention, so lookupErrors here collects only
 *  the gates plane's own discovery failures — seeding both into the
 *  same list would double-report them. */
async function gatesPlane(dir: string, host: ResolvedHost, rows: FleetRow[]): Promise<WatchGates> {
  if (host.rev === undefined) {
    return { available: false, reason: host.reason, prs: [] };
  }
  const lookupErrors: string[] = [];
  try {
    const prs = await gateFleetPrs(host.rev, host.repo, rows, dir, lookupErrors);
    return {
      available: true,
      prs,
      lookupErrors: lookupErrors.length > 0 ? lookupErrors : undefined,
    };
  } catch (err) {
    return {
      available: true,
      error: errText(err),
      prs: [],
      lookupErrors: lookupErrors.length > 0 ? lookupErrors : undefined,
    };
  }
}

/** daemon — `drive.lock` holder + `daemon.json` armer record. Pure fs +
 *  pid reads; a throwing plane degrades its section, never the
 *  observer. */
function daemonPlane(dir: string): WatchDaemon {
  try {
    const probe = daemonProbe(dir);
    return {
      live: probe.live,
      pid: probe.pid,
      recorded: probe.recorded !== null,
      installed: readDriveMarker(dir) !== null,
    };
  } catch (err) {
    return { live: false, recorded: false, installed: false, error: errText(err) };
  }
}

/** loop — run records under <git-common>/bro/loop/. Pure fs + pid
 *  reads; a throwing plane degrades its section, never the observer. */
function loopPlane(dir: string): WatchLoop {
  try {
    const cfg = loadBroConfig(dir) as Record<string, unknown>;
    return { runs: collectLoopRuns(dir), stallMin: loopSection(cfg.loop).stallMin };
  } catch (err) {
    return { runs: [], stallMin: 0, error: errText(err) };
  }
}

/** The snapshot — pure reads across all planes. Every plane is
 *  best-effort on its own: a throwing plane degrades its section, never
 *  kills the observer. */
export async function collectSnapshot(dir: string): Promise<WatchSnapshot> {
  const molsPlane_ = molsPlane();
  const host = hostPlane(dir);
  const fleet = await fleetPlane(dir, host);
  const gates = await gatesPlane(dir, host, fleet.rows);
  const loop = loopPlane(dir);
  const daemon = daemonPlane(dir);
  const activity = await activityPlane(dir);
  const clock = await clockPlane(dir, host);

  const attention = attentionOf(molsPlane_.mols, fleet.rows, gates.prs, fleet.walls ?? [], loop);
  // fleet prErrors and gates lookupErrors can name the same failure
  // (one dead host failing both scans) — the headline reports it once.
  // Promoting gates lookupErrors keeps an under-counted PR set from
  // reading as quiet.
  const reported = new Set(attention);
  for (const e of [...(fleet.prErrors ?? []), ...(gates.lookupErrors ?? [])]) {
    const line = `PR lookup failed — ${e}`;
    if (!reported.has(line)) {
      reported.add(line);
      attention.push(line);
    }
  }
  attention.push(
    ...planeErrorLines([
      ['gates probe', gates.error],
      ['fleet plane', fleet.error],
      ['mols plane', molsPlane_.error],
      ['loop plane', loop.error],
    ]),
    ...daemonAttention(daemon),
    ...clockAttention(clock)
  );

  return {
    ts: new Date().toISOString(),
    attention,
    mols: molsPlane_.mols,
    molsError: molsPlane_.error,
    gates,
    fleet,
    loop,
    daemon,
    ...(activity !== undefined ? { activity } : {}),
    ...(clock !== undefined ? { clock } : {}),
  };
}

/** `<label> failed — <err>` per throwing plane. Labels differ per
 *  plane, so the caller carries them. */
function planeErrorLines(
  planes: ReadonlyArray<readonly [label: string, error: string | undefined]>
): string[] {
  const lines: string[] = [];
  for (const [label, error] of planes) {
    if (error !== undefined) {
      lines.push(`${label} failed — ${error}`);
    }
  }
  return lines;
}

/** The daemon's verdict — a throwing probe degrades the plane; a
 *  recorded/installed-but-dead supervisor is attention on its own (the
 *  record says someone armed a watchdog that isn't running). */
function daemonAttention(daemon: WatchDaemon): string[] {
  if (daemon.error !== undefined) {
    return [`daemon plane failed — ${daemon.error}`];
  }
  if (daemon.live || (!daemon.recorded && !daemon.installed)) {
    return [];
  }
  return [
    daemon.installed
      ? `drive supervisor installed but dead — the next session checkpoint rearms it`
      : `daemon recorded but dead — 'bro daemon up' restarts`,
  ];
}

/** The tick's own clock check — skew past the bound or an unverified
 *  probe both name themselves on the headline; a verified clock and an
 *  absent plane stay quiet. */
function clockAttention(clock: WatchClock | undefined): string[] {
  if (clock === undefined) {
    return [];
  }
  if (clock.skewed) {
    return [
      `clock skew ${clockSkewText(clock.skewMs ?? 0)} (local ${clock.local} vs host ${clock.remote}) — reported times unverifiable`,
    ];
  }
  return clock.error !== undefined ? [`clock unverified — ${clock.error}`] : [];
}

/** The 'agent' bus tail — one probe over the ring narrowed to the
 *  agent topic, folded to the newest event per subject key. The live
 *  half of "agent last did X"; the durable half is each worker's
 *  .events.jsonl. Undefined when no agent events ride the ring — the
 *  section renders only when there is something to report. */
async function activityPlane(dir: string): Promise<WatchActivity | undefined> {
  const sock = busSocketPath(dir);
  if (sock === null) {
    return undefined;
  }
  // a snapshot read, not a tail — the replay arrives as one contiguous
  // prefix, so a short quiet beat is enough; holding the whole 250ms
  // window would tax every collectSnapshot with dead time
  const res = await busProbe(sock, {
    filter: { topics: ['agent'] },
    limit: 128,
    settleMs: 50,
  });
  const latest: Record<string, string> = {};
  for (const e of res.events) {
    if (typeof e.key === 'string') {
      latest[e.key] = agentEventLine(e);
    }
  }
  if (Object.keys(latest).length === 0) {
    return undefined;
  }
  return { latest, ...(res.gapped ? { gapped: true } : {}) };
}

function attentionLines(attention: string[]): string[] {
  return attention.length === 0 ? ['  (quiet)'] : attention.map(a => `  ${a}`);
}

/** `reopenedThreads` is required on fresh state, but a shared cache row can
 *  predate the field — count only real arrays, never trust the type alone. */
function reopenedThreadCount(state: { reopenedThreads?: unknown }): number {
  return Array.isArray(state.reopenedThreads) ? state.reopenedThreads.length : 0;
}

/** Render a fixed-column table without indexed type lies: `.at` carries the
 *  out-of-range case in the type instead of asserting it away. */
function tableLines(head: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map(r => (r.at(i) ?? '').length)));
  const line = (vals: readonly string[]) =>
    `  ${vals
      .map((v, i) => v.padEnd(widths.at(i) ?? v.length))
      .join('  ')
      .trimEnd()}`;
  return [line(head), ...rows.map(line)];
}

function molLines(mols: WatchMol[]): string[] {
  if (mols.length === 0) {
    return ['  no open molecules'];
  }
  const head = ['mol', 'state', 'ready', 'gates', 'in-progress', 'blocked'];
  const rows = mols.map(m => [
    m.mol,
    m.state,
    m.ready.map(r => r.id).join(',') || '—',
    m.gates.join(',') || '—',
    m.inProgress.join(',') || '—',
    m.blocked.join(',') || '—',
  ]);
  return tableLines(head, rows);
}

function gateVerdict(g: WatchPrGate): string {
  if (g.error !== undefined) {
    return `probe failed — ${g.error}`;
  }
  const verdict = g.ok ? 'ok' : `blocked — ${(g.blockers ?? []).join('; ')}`;
  const alerts = g.alerts ?? [];
  return alerts.length === 0 ? verdict : `${verdict} +alert: ${alerts.join('; ')}`;
}

function gateLines(gates: WatchGates): string[] {
  if (!gates.available) {
    const reason = gates.reason === undefined ? '' : ` — ${gates.reason}`;
    return [`  unavailable${reason}`];
  }
  if (gates.error !== undefined) {
    return [`  probe failed — ${gates.error}`];
  }
  const lookupWarn =
    gates.lookupErrors === undefined
      ? []
      : [`  warning: ${gates.lookupErrors.length} branch→PR lookup(s) failed — see attention`];
  if (gates.prs.length === 0) {
    return gates.lookupErrors === undefined
      ? ['  no open PRs on fleet branches']
      : ['  no PRs resolved', ...lookupWarn];
  }
  return [
    ...gates.prs.map(
      g =>
        `  ${g.link}  ${gateVerdict(g)}` +
        (g.ownership === undefined ? '' : `  · ${prOwnershipMark(g.ownership)}`)
    ),
    ...lookupWarn,
  ];
}

function fleetLines(fleet: WatchSnapshot['fleet']): string[] {
  const out =
    fleet.error !== undefined
      ? [`  unavailable — ${fleet.error}`]
      : fleet.rows.length === 0
        ? ['  no open molecules — nothing in the fleet']
        : fleetTableLines(fleet.rows).map(l => `  ${l}`);
  for (const d of fleet.degraded) {
    out.push(`  warning: backend degraded — ${d}`);
  }
  for (const c of fleet.conflicts) {
    out.push(`  warning: agent conflict — ${c}`);
  }
  for (const e of fleet.prErrors ?? []) {
    out.push(`  warning: PR lookup failed — ${e}`);
  }
  for (const w of fleet.walls ?? []) {
    out.push(`  ${wallText(w)}`);
  }
  if (fleet.wallsError !== undefined) {
    out.push(`  warning: provider walls unreadable — ${fleet.wallsError}`);
  }
  return out;
}

function loopLines(loop: WatchLoop): string[] {
  if (loop.error !== undefined) {
    return [`  unavailable — ${loop.error}`];
  }
  if (loop.runs.length === 0) {
    return ['  no loop agents on record'];
  }
  const head = ['run', 'state', 'pid', 'silent', 'log'];
  const rows = loop.runs.map(r => [
    r.beadId,
    r.state,
    String(r.pid ?? '—'),
    r.silentMs === null ? '—' : `${Math.floor(r.silentMs / 60_000)}m`,
    r.log ?? '—',
  ]);
  return tableLines(head, rows);
}

function daemonLines(daemon: WatchDaemon): string[] {
  if (daemon.error !== undefined) {
    return [`  unavailable — ${daemon.error}`];
  }
  if (daemon.live) {
    return [
      `  up — pid ${daemon.pid}${daemon.recorded ? '' : ' (unrecorded holder)'}${daemon.installed ? ' · installed' : ''}`,
    ];
  }
  if (daemon.installed) {
    return ['  installed but dead — the next session checkpoint rearms it'];
  }
  return [daemon.recorded ? '  dead — recorded supervisor is gone' : '  down'];
}

/** The headline's clock caveat — a skewed or unverified tick's `ts`
 *  (and every "Nm ago" derived from it) can't be trusted; the flag
 *  rides the first line so the mailbox drop carries it too. */
function clockTag(clock: WatchClock | undefined): string {
  if (clock?.skewed === true) {
    return ` · clock skew ${clockSkewText(clock.skewMs ?? 0)}`;
  }
  return clock?.error !== undefined ? ' · clock unverified' : '';
}

/** Text render — attention first; an empty list is the "fleet is quiet"
 *  answer, printed as such rather than omitted. */
export function renderSnapshot(s: WatchSnapshot): string {
  return [
    `bro watch — ${s.ts}${clockTag(s.clock)}`,
    '',
    'attention',
    ...attentionLines(s.attention),
    '',
    'mols',
    ...(s.molsError === undefined ? molLines(s.mols) : [`  unavailable — ${s.molsError}`]),
    '',
    'gates',
    ...gateLines(s.gates),
    '',
    'fleet',
    ...fleetLines(s.fleet),
    ...(s.activity === undefined
      ? []
      : [
          '',
          'activity',
          ...Object.values(s.activity.latest).map(l => `  ${l}`),
          ...(s.activity.gapped === true ? ['  (ring tail truncated — newest events only)'] : []),
        ]),
    '',
    'loop',
    ...loopLines(s.loop),
    '',
    'daemon',
    ...daemonLines(s.daemon),
  ].join('\n');
}

/** Parsed watch flags — `--once` is the default so it needs no field. */
export function watchArgs(argv: string[]): {
  json: boolean;
  notify: boolean;
  everySec?: number;
  forSec?: number;
} {
  const everyRaw = flag(argv, '--every');
  const forRaw = flag(argv, '--for');
  const base = { json: argv.includes('--json'), notify: argv.includes('--notify') };
  if (everyRaw === undefined) {
    if (forRaw !== undefined) {
      throw new Error('--for bounds a --every loop — pass both or neither');
    }
    return base;
  }
  const everySec = Number(everyRaw);
  // setTimeout clamps delays over 2^31-1 ms to ~1ms — a huge --every
  // would busy-tick instead of waiting; a sub-floor --every is a busy
  // loop either way. Both bounds fail closed here.
  if (!Number.isFinite(everySec) || everySec < MIN_INTERVAL_SEC || everySec > MAX_INTERVAL_SEC) {
    throw new Error(
      `--every needs a seconds value ≥${MIN_INTERVAL_SEC} up to ${MAX_INTERVAL_SEC}s, got "${everyRaw}"`
    );
  }
  if (forRaw === undefined) {
    return { ...base, everySec };
  }
  const forSec = Number(forRaw);
  // a --for whose ms conversion overflows to Infinity is no bound at all
  if (!Number.isFinite(forSec) || forSec < everySec || !Number.isFinite(forSec * 1000)) {
    throw new Error(`--for needs a finite seconds value ≥ --every (${everySec}s), got "${forRaw}"`);
  }
  return { ...base, everySec, forSec };
}

/** One reap for one tick — the report when it did work plus the
 *  attention line. Housekeeping must never kill the observer: a
 *  throwing janitor surfaces as an attention line, not a dead watch
 *  (bro-f6zp — a silent janitor is indistinguishable from a broken one). */
/** The orphan-sweep half of the tick as one note string — extraction
 *  keeps tickJanitor under the complexity bar; every failure mode is a
 *  loud note, never a silent skip. */
function orphanSweepNote(repoRoot: string): string {
  try {
    const o = sweepOrphanProcs('bd', repoRoot);
    if (o.degraded !== undefined) {
      return `bd-orphan sweep degraded — ${o.degraded}`;
    }
    if (o.signaled.length === 0 && o.failed.length === 0) {
      return '';
    }
    const failed = o.failed.length > 0 ? ` (${o.failed.length} resisted SIGTERM)` : '';
    return `bd-orphans: signaled ${o.signaled.length}${failed}`;
  } catch (err) {
    return `bd-orphan sweep failed — ${err instanceof Error ? err.message : String(err)}`;
  }
}

function tickJanitor(dir: string): { janitor?: JanitorReport; note: string } {
  // Orphaned bd procs ride the same tick: a supervisor dying mid-call
  // leaves them holding the embedded noms LOCK forever (bro-8845g).
  // Scope by repo root — a watch launched from a subdirectory would
  // never see the root's orphans otherwise.
  const repoRoot = gitTry(['-C', dir, 'rev-parse', '--show-toplevel']).out.trim() || dir;
  const orphanNote = orphanSweepNote(repoRoot);
  try {
    const j = runJanitor(dir);
    const note = j !== null && janitorDidWork(j) ? janitorLine(j) : '';
    return { janitor: j ?? undefined, note: [note, orphanNote].filter(s => s !== '').join(' · ') };
  } catch (err) {
    return {
      note: [orphanNote, `janitor failed — ${err instanceof Error ? err.message : String(err)}`]
        .filter(s => s !== '')
        .join(' · '),
    };
  }
}

/** `install|uninstall` — arm/disarm the session pulse (bro-killn):
 *  install writes the want-marker session-start rearms from and strips
 *  any legacy systemd/crontab entry; uninstall removes both. */
function runWatchSched(argv: string[]): void {
  const dir = process.cwd();
  const cfg =
    ((loadBroConfig(dir) as Record<string, unknown>).watch as WatchConfig | undefined) ??
    watchSection(undefined);
  if (argv[0] === 'uninstall') {
    const r = uninstallWatch(dir);
    console.log(r.detail);
    if (r.state === 'error') {
      throw new CommandError('', EXIT.error);
    }
    return;
  }
  const everyRaw = flag(argv, '--every');
  const everySec = everyRaw === undefined ? cfg.intervalSec : Number(everyRaw);
  // the shared floor still matters: the armed cadence lands verbatim in
  // the marker and the rearm command — a 0.05s pulse is a busy loop
  if (!Number.isFinite(everySec) || everySec < MIN_INTERVAL_SEC || everySec > MAX_INTERVAL_SEC) {
    console.error(
      `error: --every needs a seconds value ≥${MIN_INTERVAL_SEC} up to ${MAX_INTERVAL_SEC}s, got "${everyRaw ?? everySec}"`
    );
    throw new CommandError('', EXIT.usage);
  }
  const r = installWatch(dir, {
    everySec,
    pulseSec: cfg.pulseSec,
    print: argv.includes('--print'),
  });
  console.log(r.detail);
  if (r.state === 'error') {
    throw new CommandError('', EXIT.error);
  }
}

/** One observer tick, collected: the janitor's reap (the cadence a
 *  reaper survives on — one reap per tick, before the snapshot so the
 *  planes read post-reap state, bro-f6zp), the snapshot, the rendered
 *  text. Printing, the last-state file, and the notify drop stay with
 *  the caller — `watch --notify` dedups transitions in-process, `bro
 *  pulse` mails every beat (silence must mean dead, not unchanged). */
export async function tickOnce(dir: string): Promise<{ snap: WatchSnapshot; text: string }> {
  const { janitor, note } = tickJanitor(dir);
  const sweepNote = await sweepClosedPrs(dir);
  const snap = await collectSnapshot(dir);
  snap.janitor = janitor;
  if (note !== '') {
    snap.attention.push(note);
  }
  if (sweepNote !== undefined) {
    snap.attention.push(sweepNote);
  }
  return { snap, text: renderSnapshot(snap) };
}

/**
 * Closed PRs do not appear in the gates plane, so a PR closed outside
 * `act wait` could otherwise bypass review-debt harvesting forever. The
 * observer is already the repository's periodic poll; use the debt
 * label (the collector's durable idempotency marker) rather than adding
 * another state file or daemon.
 */
async function sweepClosedPrs(dir: string): Promise<string | undefined> {
  const host = hostPlane(dir);
  if (host.rev === undefined) {
    return undefined;
  }
  try {
    const closed = host.rev.mergedPrs(host.repo, { state: 'closed', limit: 100 });
    const pending = unprocessedClosedPrs(closed);
    if (pending.length === 0) {
      return undefined;
    }
    // The foreground collect path reports scan failures through
    // process.exitCode; the observer handles them as attention notes
    // instead, so the sweep must not leak a nonzero exit into one-shot
    // watch/pulse runs — snapshot and restore around the collect.
    const priorExitCode = process.exitCode;
    let result: { failed: number };
    try {
      result = await collectReviewThreads(host.rev, {
        repo: host.repo,
        filters: {
          prIds: pending,
          mergedSince: null,
          mergedUntil: null,
          lastN: null,
          prAuthor: null,
          labels: [],
        },
        threadAuthor: null,
        runId: 'watch',
        dryRun: false,
        listOnly: false,
        reharvest: false,
        noLabel: false,
        sources: ['review-threads'],
        includeClosed: true,
      });
    } finally {
      process.exitCode = priorExitCode;
    }
    // Rows committed by successful scans belong in the ledger even when
    // sibling scans failed — refresh before the fail-closed note check,
    // or labeled PRs are never re-swept and the ledger stays stale.
    refreshDebtLedger();
    return closedPrSweepNote(pending, result);
  } catch (err) {
    return `closed-PR debt sweep failed — ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** The help/install prelude — routed before the ticker path so
 *  runWatchCommand stays a snapshot loop, not a dispatcher. */
function dispatchWatchPrelude(argv: string[]): boolean {
  if (hasHelpFlag(argv)) {
    printUsage(
      'usage: bro watch [--every SEC] [--for SEC] [--json] [--notify] | bro watch install|uninstall',
      0
    );
  }
  if (argv[0] === 'install' || argv[0] === 'uninstall') {
    runWatchSched(argv);
    return true;
  }
  return false;
}

export async function runWatchCommand(argv: string[]): Promise<void> {
  if (dispatchWatchPrelude(argv)) {
    return;
  }
  const args = parseWatchArgs(argv);
  const { json, notify, everySec, forSec } = args;
  const dir = process.cwd();

  if (notify && mailboxDir(dir) === null) {
    console.error('warning: --notify has no mailbox — not inside a git repo; skipping drops');
  }

  // The dedup key is the snapshot minus its timestamp — --notify re-emits
  // only on transitions, an observer reports change not noise.
  let lastNotified = '';
  // beadIds already reported silent this process — the transition edge
  // for worker.silent (cleared when a run goes loud or settles)
  const silentSeen = new Set<string>();
  const tick = async (): Promise<void> => {
    const { snap, text } = await tickOnce(dir);
    publishSilentTransitions(dir, snap, silentSeen);
    console.log(json ? JSON.stringify(snap, null, 2) : text);
    try {
      // the durable last-state file — mailbox drops expire in an hour,
      // this is what overnight state reads from (bro-dxoa5)
      writeHeartbeat(dir, snap);
    } catch (err) {
      console.error(
        `warning: last-state file write failed — ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (notify) {
      lastNotified = dropTransition(dir, snap, text, lastNotified);
    }
  };

  const windowEnd = () => {
    const event = {
      ts: new Date().toISOString(),
      event: 'window-end' as const,
    };
    console.log(json ? JSON.stringify(event) : 'watch: window-end');
    if (notify) {
      try {
        emitMailbox(dir, `watch: window-end (${event.ts})`);
      } catch (err) {
        console.error(
          `warning: window-end mailbox drop failed — ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  };
  if (everySec === undefined) {
    await tick();
    return;
  }
  await runWatchPulse(dir, everySec, forSec, tick, windowEnd);
}

function parseWatchArgs(argv: string[]): ReturnType<typeof watchArgs> {
  try {
    return watchArgs(argv);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    throw new CommandError('', EXIT.usage);
  }
}

/** The session pulse (bro-killn): orchestrator-only, one per repo via
 *  `bro/pulse.lock`, bounded by --for measured from entry so a standby
 *  behind the incumbent spends the same budget as ticking. */
export async function runWatchPulse(
  dir: string,
  everySec: number,
  forSec: number | undefined,
  tick: () => Promise<void>,
  expired: () => void
): Promise<void> {
  // GUARD (bro-killn): spawned workers pin BRO_AGENT_ID at spawn — they
  // must never arm the cadence; the orchestrator session owns it. The
  // connector's nudge applies the same predicate on the read side.
  if (!isOrchestratorSession()) {
    console.error(
      'error: BRO_AGENT_ID is set — spawned workers never arm the watch pulse; ' +
        'the orchestrator session owns the cadence'
    );
    throw new CommandError('', EXIT.usage);
  }
  // The bound starts here, before the lock wait: a standby behind the
  // incumbent spends the same --for budget as ticking — a wait that eats
  // the whole window exits without a tick (the incumbent covered it).
  // Monotonic clock: a wall-clock step backward must not stretch the
  // bound past its elapsed budget.
  const deadline =
    forSec === undefined ? Number.POSITIVE_INFINITY : performance.now() + forSec * 1000;
  // One pulse per repo: `bro/pulse.lock` is held as a renewed lock hold for the
  // process lifetime — a duplicate stands by behind the incumbent and
  // takes over when it exits, never ticks concurrently (spec bro-2duu9).
  // The lock's holder pid is also the session-start liveness read.
  const lock = pulseLockPath(dir);
  const releasePulse =
    lock === null
      ? () => {}
      : await awaitFileLock(lock, {
          label: 'watch pulse lock',
          onStandby: pid =>
            console.error(
              `bro watch: pulse already held${pid === null ? '' : ` by pid ${pid}`} — standing by`
            ),
        });
  try {
    if (performance.now() >= deadline) {
      expired();
      return;
    }
    await tick();
    // --every: tick on a cadence until killed — or until --for expires.
    // An unbounded watch is only legal while a supervisor owns the
    // lifecycle; session-side watchers must pass --for so their exit
    // exists as an event.
    for (;;) {
      if (performance.now() >= deadline) {
        expired();
        return;
      }
      // cap the sleep at the remaining budget so expiry lands on its
      // boundary, not one full --every late
      await new Promise(r =>
        setTimeout(r, Math.min(everySec * 1000, deadline - performance.now()))
      );
      if (performance.now() >= deadline) {
        expired();
        return;
      }
      await tick();
    }
  } finally {
    releasePulse();
  }
}
