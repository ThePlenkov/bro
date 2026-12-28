/** The fleet projector's herdr-facing half — the ownership ledger,
 *  the managed∩open target set, and every write surface (workspace
 *  labels, report-metadata tokens, fleet-state files, managed-pane
 *  presentation metadata, and the constrained report-agent write). The
 *  bro-plane reads (act cache, loop runs,
 *  beads, proc probes, config) are injected by the caller — this
 *  module only ever talks to herdr and the fleet-state dir. */
import { createHash, randomInt } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type { PaneLed } from '@broject/acp-session';
import { callJson, callOk, nextSeq, PANE_SOURCE, plain, reportArgs } from '../client/index.ts';
import {
  definedFields,
  type HerdrPaneRow,
  type HerdrProcessInfo,
  labelFor,
  managedPaneRows,
  paneLed,
  paneProcessLive,
  projectTree,
  statusString,
  type TreeInput,
  type TreeProjection,
} from './classify.ts';
import {
  type FleetPaneState,
  fleetStatusPath,
  pruneFleetStatus,
  readFleetState,
  writeFleetState,
} from './state.ts';

export interface HerdrWorktree {
  path: string;
  branch?: string;
  open_workspace_id?: string;
}

export interface HerdrWorkspace {
  workspace_id: string;
  label?: string;
  tokens?: Record<string, string>;
}

function realpathOrNull(p: string): string | null {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- canonicalising the git-common/plugin-state path is the purpose of this ledger seam; no content crosses it
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** Existence probes for herdr/plugin-owned runtime paths — dynamic
 *  checkout and state roots are the design; this helper is the boundary. */
function pathExists(p: string): boolean {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the path is a herdr-reported worktree or bro-owned runtime-state file; existence is the only probe
  return existsSync(p);
}

/** What the projector reads out of the plugin's state file — the
 *  ownership records AND the status-pane bindings, one parse. */
interface PluginLedger {
  /** worktree path → the plugin's workspace binding + ownership flag. */
  workspaces: Map<string, { ws?: string; managed?: boolean }>;
  /** workspace id → `bro: status` pane candidates, newest first —
   *  compatibility rows for managed-pane discovery; a newer stale
   *  binding's dead `pane_id` falls back to an older live one instead
   *  of clobbering (spec bro-idsat). */
  statusPanes: Map<string, string[]>;
}

/** The plugin's ownership ledger — `managed: true` marks workspaces a
 *  plugin opened (the only ones we may relabel), and `statuses` maps
 *  each managed worktree to its status pane. Read-only here; the
 *  plugin still owns writes. Reads EVERY plausible ledger — the scope
 *  hashes the git common dir as the plugin resolved it (raw and
 *  realpath: a symlinked checkout must not partition the fleet), in
 *  `$HERDR_PLUGIN_STATE_DIR` and the default dir (a plugin host and a
 *  daemon configured differently must still agree on ownership). */
/** One parsed `state-<scope>.json` — the fields the ledger reads. */
interface PluginLedgerFile {
  workspaces?: Record<string, { ws?: string; managed?: boolean }>;
  statuses?: Record<string, { pane_id?: string; workspace?: string }>;
}

/** One record candidate, scored for the pick: `live` means its bound
 *  workspace id exists in herdr right now — a stale file's dead
 *  binding can never outrank a live one, mtime only breaks ties. */
interface Scored<T> {
  rec: T;
  mtime: number;
  live: boolean;
  /** collection order — on equal liveness+mtime the later-scanned
   *  candidate wins, matching the old same-dir scoped-wins rule. */
  order: number;
}

/** The winning record for one key: any live-ws candidate beats every
 *  dead one; among candidates of one liveness class the newest file
 *  wins (collection order preserves the old same-dir scoped-wins
 *  behaviour on an mtime tie). */
function pickLive<T>(cands: Scored<T>[]): T | undefined {
  let best: Scored<T> | undefined;
  for (const c of cands) {
    if (
      best === undefined ||
      (c.live && !best.live) ||
      (c.live === best.live && c.mtime >= best.mtime)
    ) {
      best = c;
    }
  }
  return best?.rec;
}

export function pluginLedgerDirs(): string[] {
  const home = process.env.HOME ?? '/tmp';
  return [
    ...new Set(
      [
        process.env.HERDR_PLUGIN_STATE_DIR,
        join(home, '.config', 'bro-herdr-plugin'),
        // herdr's own plugin-state root — host-spawned plugin panes get
        // HERDR_PLUGIN_STATE_DIR pointing here, the daemon does not
        join(
          process.env.XDG_STATE_HOME ?? join(home, '.local', 'state'),
          'herdr',
          'plugins',
          'bro.fleet'
        ),
      ].filter((d): d is string => d !== undefined)
    ),
  ];
}

type WsRec = { ws?: string; managed?: boolean };
type StRec = { pane_id?: string; workspace?: string };

/** Every dir×scope×file candidate path — raw and realpath scopes
 *  both hash in (a symlinked checkout must not partition the
 *  fleet). */
function ledgerPaths(ctx: { root: string; common: string | null }): string[] {
  const base = ctx.common ?? ctx.root;
  const real = realpathOrNull(base);
  const scopes = new Set(
    [base, ...(real === null || real === base ? [] : [real])].map(p =>
      createHash('sha1').update(p).digest('hex').slice(0, 12)
    )
  );
  const paths: string[] = [];
  for (const dir of pluginLedgerDirs()) {
    for (const scope of scopes) {
      paths.push(join(dir, 'state.json'), join(dir, `state-${scope}.json`));
    }
  }
  return paths;
}

/** Remove a workspace binding after its worktree has disappeared. The
 * projector reads every possible ledger generation, so retire the row from
 * every copy too; otherwise a legacy or host-side copy would resurrect the
 * zombie on the next pass. */
function dropLedgerRow(
  ctx: { root: string; common: string | null },
  path: string,
  wsId: string
): void {
  for (const p of ledgerPaths(ctx)) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- p is one fixed state.json/state-<scope>.json candidate inside bro's plugin-state directories
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as PluginLedgerFile;
      if (parsed.workspaces === undefined) continue;
      const entry = Object.entries(parsed.workspaces).find(([key]) => key === path);
      const rec = entry?.[1];
      if (rec?.managed !== true || rec.ws !== wsId) continue;
      parsed.workspaces = Object.fromEntries(
        Object.entries(parsed.workspaces).filter(([key]) => key !== path)
      );
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- same fixed plugin-ledger candidate boundary as the read above
      writeFileSync(p, JSON.stringify(parsed));
    } catch {
      // A concurrent plugin write or a missing legacy copy is harmless: the
      // next projector pass can close the workspace again and retry cleanup.
    }
  }
}

/** The scored candidates a ledger gathers per key. */
interface LedgerCands {
  ws: Map<string, Scored<WsRec>[]>;
  st: Map<string, Scored<StRec>[]>;
}

/** Read one candidate file and bank its records — openSync+fstatSync+
 *  readFileSync(fd) couples each candidate's content to the mtime of
 *  that same file generation: a stat-then-read race can never pair
 *  fresh bytes with a stale rank. Missing/unreadable files simply
 *  contribute nothing. */
function scanLedgerFile(
  p: string,
  liveWs: { has(id: string): boolean },
  add: <T>(map: Map<string, Scored<T>[]>, key: string, c: Omit<Scored<T>, 'order'>) => void,
  out: LedgerCands
): void {
  let fd: number | undefined;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- p is one fixed state.json/state-<scope>.json candidate inside bro's plugin-state directories
    fd = openSync(p, 'r');
    const mtime = fstatSync(fd).mtimeMs;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fd is the same ledger-candidate descriptor opened on the line above, so bytes and mtime cannot diverge
    const parsed = JSON.parse(readFileSync(fd, 'utf8')) as PluginLedgerFile;
    for (const [path, rec] of Object.entries(parsed.workspaces ?? {})) {
      add(out.ws, path, { rec, mtime, live: rec.ws !== undefined && liveWs.has(rec.ws) });
    }
    for (const r of Object.values(parsed.statuses ?? {})) {
      // an incomplete status row (no pane_id) is never a candidate —
      // a newer half-written sibling must not hide an older valid
      // binding
      if (r.workspace !== undefined && r.pane_id !== undefined) {
        add(out.st, r.workspace, { rec: r, mtime, live: liveWs.has(r.workspace) });
      }
    }
  } catch {
    // missing file or unreadable JSON at this candidate — the others
    // still apply
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // a close failure leaves nothing actionable behind
      }
    }
  }
}

/** Gather every candidate record per key, then pick one: a
 *  herdr-hosted plugin pane and a daemon-side run write different
 *  state dirs, and after a herdr restart the stale file's dead ws
 *  bindings must not clobber the live writer's fresh ones — a
 *  record wins only when its bound workspace id is alive, so even a
 *  NEWER file re-saved with a dead ws loses. */
function gatherLedger(
  ctx: { root: string; common: string | null },
  liveWs: { has(id: string): boolean }
): LedgerCands {
  const out: LedgerCands = { ws: new Map(), st: new Map() };
  let seq = 0;
  const add = <T>(
    map: Map<string, Scored<T>[]>,
    key: string,
    c: Omit<Scored<T>, 'order'>
  ): void => {
    const arr = map.get(key) ?? [];
    arr.push({ ...c, order: seq++ });
    map.set(key, arr);
  };
  for (const p of ledgerPaths(ctx)) scanLedgerFile(p, liveWs, add, out);
  return out;
}

/** ws → every status-pane candidate, live-first then newest — the
 *  push walks the list until a pane row actually answers. */
function orderStatusPanes(cands: Map<string, Scored<StRec>[]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [ws, c] of cands) {
    const ordered = [...c]
      .sort((a, b) => Number(b.live) - Number(a.live) || b.mtime - a.mtime || b.order - a.order)
      .map(x => x.rec.pane_id)
      .filter((p): p is string => p !== undefined);
    if (ordered.length > 0) out.set(ws, ordered);
  }
  return out;
}

function pluginLedger(
  ctx: { root: string; common: string | null },
  liveWs: { has(id: string): boolean }
): PluginLedger {
  const cands = gatherLedger(ctx, liveWs);
  const workspaces = new Map<string, WsRec>();
  for (const [path, c] of cands.ws) {
    const w = pickLive(c);
    if (w !== undefined) workspaces.set(path, w);
  }
  return { workspaces, statusPanes: orderStatusPanes(cands.st) };
}

export interface ProjectResult {
  /** herdr answered `worktree list` — false means binary or socket
   *  unreachable and the tick was a no-op. */
  reachable: boolean;
  /** managed workspaces seen this pass. */
  workspaces: number;
  /** rename/report-metadata calls that succeeded. */
  writes: number;
  /** fleet-state files written this pass — content-dedup'd, so a
   *  steady-state pass writes 0. */
  files: number;
  /** constrained `pane report-agent` calls that succeeded — at most one
   *  per workspace pass, and only on a managed pane proven live. */
  leds: number;
  /** A plane read that failed while herdr itself answered — named so
   *  the tick can say it instead of looking like a clean skip. */
  degraded?: string;
}

interface WsTarget {
  tree: HerdrWorktree;
  wsId: string;
  live: HerdrWorkspace;
  /** Ledger-recorded status panes newest-first — compatibility candidates
   *  for managed-pane discovery when an older row lacks the `bro:` label. */
  statusPanes?: string[];
}

/** The managed∩open set — workspaces the plugin opened AND still owns;
 *  a user's own workspace is never a target. */
function managedTargets(
  trees: HerdrWorktree[],
  ledger: PluginLedger,
  wsById: Map<string, HerdrWorkspace>
): WsTarget[] {
  const out: WsTarget[] = [];
  for (const tree of trees) {
    const wsId = tree.open_workspace_id;
    if (wsId === undefined) continue;
    const live = wsById.get(wsId);
    if (live === undefined) continue;
    const rec = ledger.workspaces.get(tree.path);
    if (rec?.managed !== true || rec.ws !== wsId) continue;
    const statusPanes = ledger.statusPanes.get(wsId);
    out.push({ tree, wsId, live, ...(statusPanes !== undefined ? { statusPanes } : {}) });
  }
  return out;
}

/** One projection pass over every plugin-managed open workspace. The
 *  herdr probes (worktree/workspace/pane lists) run here through the
 *  client seam; the TreeInput each target projects from is the
 *  caller's build — bro-plane reads stay outside the kit. `common` is
 *  the REAL git common dir (the plugin ledger's scope hash mirrors the
 *  plugin's own resolution); `state` is bro's runtime-state root —
 *  the fleet-status files live there, same base the status/session
 *  panes resolve (stateCommonDir), so a BRO_STATE_DIR pin moves both
 *  ends together. */
/** The write pass's wall-clock budget — one herdr write call times out
 *  at 5s, so this admits a handful of stalled workspaces per pass while
 *  keeping the drive tick's worst case finite. */
export const WRITE_PASS_BUDGET_MS = 25_000;

/** Test/scheduler seam for pane write/probe rotation. Production uses
 *  crypto randomness; a test can make the rotation deterministic. */
export type WriteRotation = (candidateCount: number) => number;

function pastDeadline(deadline: number): boolean {
  return Date.now() >= deadline;
}

/** Rotate a same-pass work window so a wedged fixed prefix cannot
 *  starve the suffix forever. Production randomness matches the
 *  workspace rotation; tests inject a deterministic offset. */
function rotatedRows<T>(rows: T[], rotation: WriteRotation = randomInt): T[] {
  if (rows.length <= 1) return rows;
  const raw = rotation(rows.length);
  const offset = ((raw % rows.length) + rows.length) % rows.length;
  return [...rows.slice(offset), ...rows.slice(0, offset)];
}

function emptyPass(degraded?: string): ProjectResult {
  const base: ProjectResult = { reachable: true, workspaces: 0, writes: 0, files: 0, leds: 0 };
  return degraded === undefined ? base : { ...base, degraded };
}

export function runFleetPass<P extends { beads: { id: string }[] }>(
  ctx: {
    root: string;
    common: string | null;
    state: string | null;
    now: number;
    /** Worktrees armed by other herdr sessions. Fleet-status is shared by
     *  the repo, so a session-scoped worktree list cannot be the prune
     *  authority on its own. */
    armedWorktrees?: readonly string[];
    /** write-pass wall-clock budget — defaults to WRITE_PASS_BUDGET_MS;
     *  injectable so a test doesn't pay real stall time. */
    writeBudgetMs?: number;
    /** pane write/probe rotation — injectable for deterministic starvation
     *  tests; production rotates randomly per pass. */
    writeRotation?: WriteRotation;
  },
  deps: {
    /** lazily assembled — an unreachable herdr or an empty target set
     *  must never pay the bro-plane reads. */
    planes: () => P;
    input: (t: HerdrWorktree, planes: P) => TreeInput;
  }
): ProjectResult {
  const none: ProjectResult = { reachable: false, workspaces: 0, writes: 0, files: 0, leds: 0 };
  const trees = callJson<{ worktrees?: HerdrWorktree[] }>(['worktree', 'list', '--cwd', ctx.root]);
  if (trees?.worktrees === undefined) return none;

  const wsList = callJson<{ workspaces?: HerdrWorkspace[] }>(['workspace', 'list']);
  if (wsList?.workspaces === undefined) return emptyPass('workspace list');
  const wsById = new Map(wsList.workspaces.map(w => [w.workspace_id, w]));
  const targets = managedTargets(trees.worktrees, pluginLedger(ctx, wsById), wsById);
  // state files live under the state root the pane resolves identically
  // (stateCommonDir(worktree) ?? worktree) — prune has the same base
  const statusBase = ctx.state ?? ctx.root;
  const keep = keepPaths(statusBase, trees.worktrees, ctx.armedWorktrees);
  if (targets.length === 0) {
    pruneFleetStatus(statusBase, keep);
    return emptyPass();
  }

  const r = writePass({ ctx, deps, targets, planes: deps.planes(), keep, statusBase });
  pruneFleetStatus(statusBase, keep);
  return {
    reachable: true,
    workspaces: targets.length,
    writes: r.writes,
    files: r.files,
    leds: r.leds,
    ...(r.truncated > 0
      ? { degraded: `write budget — ${r.truncated} workspace(s) deferred to the next pass` }
      : {}),
  };
}

/** The fleet-status paths a live open workspace could still be
 *  rendering — prune keeps these: a tree herdr lists with an open
 *  workspace keeps its file even when the ledger read was blind —
 *  wiping on a transient miss would blank every status pane until
 *  the next good pass. */
function keepPaths(
  statusBase: string,
  trees: HerdrWorktree[],
  armedWorktrees: readonly string[] = []
): Set<string> {
  return new Set([
    ...trees
      .filter(t => t.open_workspace_id !== undefined && pathExists(t.path))
      .map(t => fleetStatusPath(statusBase, t.path)),
    ...armedWorktrees.filter(pathExists).map(t => fleetStatusPath(statusBase, t)),
  ]);
}

/** The bounded write loop over the target set. Bounded because every
 *  write is a herdr call with its own timeout, and N stalled
 *  workspaces otherwise multiply into a pass that outlasts the drive
 *  tick it serves (bro-1fv9e) — whatever the budget doesn't reach is
 *  not lost, the next tick retries it. */
interface WritePassJob<P extends { beads: { id: string }[] }> {
  ctx: {
    root: string;
    common: string | null;
    now: number;
    writeBudgetMs?: number;
    writeRotation?: WriteRotation;
  };
  deps: { input: (t: HerdrWorktree, planes: P) => TreeInput };
  targets: WsTarget[];
  planes: P;
  keep: Set<string>;
  statusBase: string;
}

/** Rotate the starting target per pass: a prefix that repeatedly eats
 *  the whole budget must not starve the suffix forever — a random
 *  offset makes every workspace the head of some pass (cubic on #1240).
 *  crypto, not Math.random — the scanner's weak-randomness finding is
 *  noise for a rotation offset, but the strong primitive costs nothing. */
function rotatedTargets(targets: WsTarget[]): WsTarget[] {
  const offset = targets.length > 1 ? randomInt(targets.length) : 0;
  return [...targets.slice(offset), ...targets.slice(0, offset)];
}

/** Close and unown a workspace whose worktree disappeared. */
function retireMissingTarget<P extends { beads: { id: string }[] }>(
  j: WritePassJob<P>,
  t: WsTarget
): void {
  if (!callOk(['workspace', 'close', t.wsId])) return;
  dropLedgerRow(j.ctx, t.tree.path, t.wsId);
  j.keep.delete(fleetStatusPath(j.statusBase, t.tree.path));
}

interface TargetWrites {
  writes: number;
  files: number;
  leds: number;
  deferred: boolean;
  path: string;
}

/** Project and write one live workspace target. */
function writeLiveTarget<P extends { beads: { id: string }[] }>(
  j: WritePassJob<P>,
  t: WsTarget,
  deadline: number
): TargetWrites {
  const { projection, title, slug } = projectTree(j.deps.input(t.tree, j.planes));
  // an empty bead plane means the backend read failed or is empty —
  // a live titled label beats a path-basename downgrade in that gap
  const safe = j.planes.beads.length === 0 ? (liveTitle(t.live.label) ?? title) : title;
  const wsWrites = writeDiffs({ ws: t, proj: projection, title: safe, now: j.ctx.now, deadline });
  const pane = paneWrites({
    ws: t,
    proj: projection,
    title: safe,
    slug,
    base: j.statusBase,
    now: j.ctx.now,
    deadline,
    ...(j.ctx.writeRotation !== undefined ? { rotation: j.ctx.writeRotation } : {}),
  });
  return {
    writes: wsWrites.writes + pane.meta,
    files: pane.files,
    leds: pane.leds,
    deferred: wsWrites.deferred || pane.deferred,
    path: pane.path,
  };
}

function writePass<P extends { beads: { id: string }[] }>(
  j: WritePassJob<P>
): { writes: number; files: number; leds: number; truncated: number } {
  let writes = 0;
  let files = 0;
  let leds = 0;
  const passStart = Date.now();
  const deadline = passStart + (j.ctx.writeBudgetMs ?? WRITE_PASS_BUDGET_MS);
  let truncated = 0;
  const ordered = rotatedTargets(j.targets);
  let done = 0;
  for (const t of ordered) {
    if (pastDeadline(deadline)) {
      truncated = ordered.length - done;
      break;
    }
    if (!pathExists(t.tree.path)) {
      retireMissingTarget(j, t);
      done++;
      continue;
    }
    const r = writeLiveTarget(j, t, deadline);
    writes += r.writes;
    files += r.files;
    leds += r.leds;
    j.keep.add(r.path);
    if (r.deferred) {
      truncated = ordered.length - done;
      break;
    }
    done++;
  }
  return { writes, files, leds, truncated };
}

/** Everything one workspace's write pass needs — the projection, the
 *  title it lands under, and the seq instant. */
interface WriteJob {
  ws: WsTarget;
  proj: TreeProjection;
  title: string;
  now: number;
  deadline: number;
}

/** Push one workspace's diffs — the live label and tokens are the
 *  dedup record. The metadata token mirrors the label's bracket
 *  contents, so a NEEDED rename that failed vetoes the metadata write:
 *  tokens claiming a status the label doesn't show are a split-brain
 *  workspace (bro-7tdbs). A failing write otherwise skips that surface
 *  only. */
interface WriteOutcome {
  writes: number;
  /** true when the deadline made this surface skip pending work. */
  deferred: boolean;
}

function writeDiffs(j: WriteJob): WriteOutcome {
  const args = metaCallArgs(j);
  if (pastDeadline(j.deadline)) {
    return { writes: 0, deferred: renameNeeded(j) || args !== null };
  }
  const renamed = renameDiff(j);
  if (renamed < 0) {
    return { writes: 0, deferred: false };
  }
  if (pastDeadline(j.deadline)) {
    return { writes: renamed, deferred: args !== null };
  }
  return { writes: renamed + (args !== null && callOk(args) ? 1 : 0), deferred: false };
}

function renameNeeded(j: WriteJob): boolean {
  return (j.ws.live.label ?? '') !== labelFor(j.ws.tree.path, j.proj);
}

/** 1 written, 0 nothing to write, -1 a needed write failed. */
function renameDiff(j: WriteJob): number {
  if (!renameNeeded(j)) {
    return 0;
  }
  const label = labelFor(j.ws.tree.path, j.proj);
  return callOk(['workspace', 'rename', j.ws.wsId, label]) ? 1 : -1;
}

function metaCallArgs(j: WriteJob): string[] | null {
  return metaArgs({
    wsId: j.ws.wsId,
    status: paneLed(j.proj).state,
    ...(j.proj.pr !== undefined ? { pr: String(j.proj.pr) } : {}),
    ...(j.proj.gate !== undefined ? { gate: j.proj.gate } : {}),
    tokens: j.ws.live.tokens ?? {},
    now: j.now,
  });
}

/** Everything a report-metadata diff needs — the target workspace's
 *  live tokens are the dedup record, `now` is the seq. */
interface MetaCall {
  wsId: string;
  /** herdr's semantic state — durable even when no pane can report it. */
  status: string;
  pr?: string;
  gate?: string;
  tokens: Record<string, string>;
  now: number;
}

/** Add one token set/clear diff. Returns whether the call became dirty. */
interface MetaToken {
  key: string;
  value: string | undefined;
}

function tokenDiff(args: string[], tokens: ReadonlyMap<string, string>, token: MetaToken): boolean {
  const current = tokens.get(token.key);
  if (token.value !== undefined && token.value !== '') {
    if (current === token.value) return false;
    args.push('--token', `${token.key}=${token.value}`);
    return true;
  }
  if (current === undefined) return false;
  args.push('--clear-token', token.key);
  return true;
}

/** The report-metadata argv — or null when the live tokens already
 *  hold the projection. `status` is the semantic LED state; `pr` and
 *  `gate` are orthogonal machine tokens, cleared when their layer
 *  vacates. The historical dotted plugin keys are deliberately not
 *  cleared here: current herdr rejects dotted token keys, so mixing
 *  those clears into this call would poison the semantic write. */
function metaArgs(j: MetaCall): string[] | null {
  const args = [
    'workspace',
    'report-metadata',
    j.wsId,
    '--source',
    'bro.fleet',
    '--seq',
    String(j.now),
  ];
  const tokens = new Map(Object.entries(j.tokens));
  let dirty = false;
  for (const token of [
    { key: 'status', value: j.status },
    { key: 'pr', value: j.pr },
    { key: 'gate', value: j.gate },
  ]) {
    dirty = tokenDiff(args, tokens, token) || dirty;
  }
  return dirty ? args : null;
}

// --- the status-pane write (spec bro-idsat) ---------------------------------------

/** Everything one workspace's pane-side write needs — the projection,
 *  its display title/slug, the fleet-status dir base, and the seq
 *  instant. */
interface PaneJob {
  ws: WsTarget;
  proj: TreeProjection;
  title: string;
  slug?: string;
  base: string;
  now: number;
  deadline: number;
  rotation?: WriteRotation;
}

/** The daemon projector's pane identity — self-reported by design,
 *  never a herdr-reserved or builtin agent name. */
const FLEET_PANE_IDENTITY = { source: PANE_SOURCE, agent: 'fleet' } as const;

/** The one presentation-metadata call the daemon owns. It deliberately
 *  carries no `--agent` guard: herdr hides guarded presentation fields
 *  unless that agent is the pane's effective authority, which would make
 *  the label invisible on exactly the devin/self-owned panes metadata is
 *  meant to annotate. It also does not clear labels or rewrite
 *  display-agent: status/session view processes own those richer fields,
 *  and clearing would clobber them. */
interface PaneWriteTarget {
  paneId: string;
  seq: number;
}

/** Presentation metadata uses a source distinct from the report-agent
 *  authority and from the status/session view reporters. herdr keys pane
 *  metadata by source alone, so sharing `bro:fleet` would let this pass
 *  replace a view's richer display-agent/guard record. */
const FLEET_METADATA_SOURCE = 'bro:fleet-projector';

function projectorMetaArgs(target: PaneWriteTarget, proj: TreeProjection, led: PaneLed): string[] {
  const detail = statusString(proj) || led.message || led.state;
  return [
    'pane',
    'report-metadata',
    target.paneId,
    '--source',
    FLEET_METADATA_SOURCE,
    '--seq',
    String(target.seq),
    '--state-label',
    `${led.state}=${plain(detail)}`,
  ];
}

/** The fleet-state doc one job writes — every optional field rides a
 *  spread so a half-populated projection never lands as a null column.
 *  The title keeps the file's previous value when the projection
 *  degraded to the basename (a bead-read outage must not flicker a
 *  real title away). */
function stateOf(j: PaneJob, path: string, led: PaneLed): FleetPaneState {
  const prev = readFleetState(path);
  const degraded = j.title === basename(j.ws.tree.path);
  const title =
    degraded && prev?.title !== undefined && prev.title !== '' && prev.slug === j.slug
      ? prev.title
      : j.title;
  return {
    v: 1,
    worktree: j.ws.tree.path,
    workspace: j.ws.wsId,
    title,
    ...definedFields({ slug: j.slug }),
    status: statusString(j.proj),
    ...definedFields({
      prUrl: j.proj.prUrl,
      agent: j.proj.agent,
      acpSessionId: j.proj.acpSessionId,
      provider: j.proj.provider,
      model: j.proj.model,
      log: j.proj.log,
      lane: j.proj.acp === true ? ('acp' as const) : undefined,
      // bro-2dc — the label's robot rides the doc; the lane itself is
      // untouched (acp-watch and the session view keep their semantics)
      agentOwned: j.proj.agentOwned === true ? true : undefined,
      events: j.proj.events,
      session: j.proj.session,
    }),
    led,
    ts: j.now,
  };
}

/** At most this many eligible panes get a process-info probe per pass —
 *  one wedged pane costs one herdr timeout, so the cap bounds the tick. */
const REPORT_PROBE_MAX = 3;

/** Pane-role preference for the one report-agent carrier: mirrors first
 *  (the unrecognized surface of detached native workers), then the two
 *  self-reporting view panes, then the event renderer. */
function reportRank(row: HerdrPaneRow, recorded: string[]): number {
  if (row.label === 'bro: session') return 1;
  if (row.label === 'bro: status' || recorded.includes(row.pane_id)) return 2;
  if (row.label === 'bro: events') return 3;
  return 0;
}

/** The daemon may refresh its own fleet binding — `fleet` is a
 *  self-reported integration label, not a foreign recognized agent. Any
 *  other non-empty binding belongs to the pane's own authority. */
function fleetReportableAgent(row: HerdrPaneRow): boolean {
  if (row.agent === undefined) return true;
  if (row.agent === '') return true;
  return row.agent === FLEET_PANE_IDENTITY.agent;
}

/** Candidates that satisfy the ownership half of the report-agent rule:
 *  managed panes only, and only panes carrying no foreign recognized
 *  agent. An existing fleet binding is refreshed so state moves land. */
function reportCandidates(
  rows: HerdrPaneRow[],
  recorded: string[],
  rotation: WriteRotation = randomInt
): HerdrPaneRow[] {
  const eligible = managedPaneRows(rows, recorded)
    .filter(fleetReportableAgent)
    .sort((a, b) => reportRank(a, recorded) - reportRank(b, recorded));
  return rotatedRows(eligible, rotation).slice(0, REPORT_PROBE_MAX);
}

interface ProcessInfoEnvelope extends HerdrProcessInfo {
  process_info?: HerdrProcessInfo;
}

/** The liveness half of the report-agent rule — process-info must prove
 *  a non-shell foreground process. Dead panes and empty shells fail closed. */
function paneBusy(row: HerdrPaneRow): boolean {
  const pi = callJson<ProcessInfoEnvelope>(['pane', 'process-info', '--pane', row.pane_id]);
  return paneProcessLive(pi?.process_info ?? pi);
}

interface ReportSelection {
  paneId: string | undefined;
  deferred: boolean;
}

/** Pick the first managed, agent-free pane whose foreground can hold a
 *  self-reported authority. `deferred` means the deadline stopped the
 *  probe before the candidate window was exhausted. */
function selectReportPane(
  rows: HerdrPaneRow[],
  recorded: string[],
  deadline: number,
  rotation?: WriteRotation
): ReportSelection {
  for (const row of reportCandidates(rows, recorded, rotation)) {
    if (pastDeadline(deadline)) return { paneId: undefined, deferred: true };
    if (paneBusy(row)) return { paneId: row.pane_id, deferred: false };
  }
  return { paneId: undefined, deferred: false };
}

/** Probe first, then write the one report-agent assertion. The probe is
 *  ahead of the metadata fanout so stalled presentation writes cannot
 *  starve the semantic carrier; the fanout itself rotates and resumes
 *  fairly on later passes. */
function writeReportProbe(
  rows: HerdrPaneRow[],
  recorded: string[],
  j: PaneJob,
  led: PaneLed
): { leds: number; deferred: boolean } {
  const selected = selectReportPane(rows, recorded, j.deadline, j.rotation);
  if (selected.deferred || selected.paneId === undefined) {
    return { leds: 0, deferred: selected.deferred };
  }
  if (pastDeadline(j.deadline)) return { leds: 0, deferred: true };
  const ok = callOk(reportArgs(selected.paneId, led, nextSeq(j.now), FLEET_PANE_IDENTITY));
  return { leds: ok ? 1 : 0, deferred: false };
}

/** Write presentation metadata to every managed pane. Unlike
 *  report-agent this does not seize HookAuthority, so devin/foreign-agent
 *  panes are valid metadata targets. The rotating start keeps a wedged
 *  prefix from starving healthy suffix panes across passes. */
function writePaneMetadata(panes: HerdrPaneRow[], j: PaneJob, led: PaneLed): WriteOutcome {
  let writes = 0;
  for (const pane of rotatedRows(panes, j.rotation)) {
    if (pastDeadline(j.deadline)) return { writes, deferred: true };
    const args = projectorMetaArgs({ paneId: pane.pane_id, seq: nextSeq(j.now) }, j.proj, led);
    if (callOk(args)) writes += 1;
  }
  return { writes, deferred: false };
}

/** One workspace's pane-side write: the fleet-state file the `bro:
 *  status` pane renders and self-reports, presentation metadata on every
 *  managed pane, and at most one `report-agent` assertion on a managed
 *  pane proven live and free of a foreign recognized agent. */
function paneWrites(j: PaneJob): {
  files: number;
  leds: number;
  meta: number;
  deferred: boolean;
  path: string;
} {
  const path = fleetStatusPath(j.base, j.ws.tree.path);
  const led = paneLed(j.proj);
  const state = stateOf(j, path, led);
  let files = 0;
  try {
    files = writeFleetState(path, state) ? 1 : 0;
  } catch {
    // an unwritable state dir skips the file, never the pass
  }
  const expired = pastDeadline(j.deadline);
  const rows = expired ? undefined : paneRows(j.ws.wsId);
  const recorded = j.ws.statusPanes ?? [];
  const panes = rows === undefined ? [] : managedPaneRows(rows, recorded);
  const probe =
    rows === undefined ? { leds: 0, deferred: false } : writeReportProbe(rows, recorded, j, led);
  const meta = writePaneMetadata(panes, j, led);
  return {
    files,
    leds: probe.leds,
    meta: meta.writes,
    deferred: expired || probe.deferred || meta.deferred,
    path,
  };
}

/** `pane list --workspace <ws>` — managed-pane discovery plus the
 *  bound-agent check. Undefined on any failure — skipped pane writes,
 *  never a tick verdict. */
function paneRows(wsId: string): HerdrPaneRow[] | undefined {
  return callJson<{ panes?: HerdrPaneRow[] }>(['pane', 'list', '--workspace', wsId])?.panes;
}

/** The title a live `[tokens] title` label already carries — the
 *  bead-outage fallback so a backend gap can't clobber a good title
 *  with a bare path basename. */
function liveTitle(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const m = /^\[[^\]]*\] (.+)$/.exec(label);
  return m?.[1];
}
