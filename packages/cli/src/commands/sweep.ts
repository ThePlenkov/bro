/**
 * `bro sweep` — gated lifecycle disposal for closed beads
 * (spec: specs/bro-pj2g.1.md). The bead lifecycle's missing outflow
 * stage:
 *
 *   status   read-only report — harvested vs unharvested closed beads,
 *            age vs sweep.olderThanDays, the would-burn set
 *   open     close stale open beads (landed work or dead debt files) so
 *            they enter the same harvest pipeline instead of rotting open
 *   distill  materialize harvest work — learn-cited beads auto-mark
 *            `sweep=distilled`; the rest pour as an agent molecule
 *   run      the gated pipeline: gate → archive → sync-verify →
 *            prune → flatten. The gate refuses while unharvested
 *            closed beads age past olderThanDays — the refusal is the
 *            feature; --force overrides explicitly, never silently.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, statSync, realpathSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  bd,
  bdJson,
  bdTry,
  checkBeads,
  dataRefCommit,
  dataRefPush,
  dataRefRoot,
  getTasks,
  gitTry,
  hasHelpFlag,
  printUsage,
  taskStore,
  BdCompatError,
  CommandError,
  EXIT,
  type ExitCode,
  type TaskRow,
  type TaskStore,
} from '@broject/core';
import { beadsDir, inlineFormulaDoc, pourFormula } from '@broject/convoy';
import { listLessons } from '@broject/learn';
import { stringify } from 'smol-toml';
import { positionals } from './args.ts';
import { parseWorktreePorcelain, type WorktreeInfo } from './work.ts';
import { loadBroConfig } from '../plugins.ts';

const DAY_MS = 86_400_000;
const MARK = 'sweep:distilled';
const SWEEP_USAGE =
  'usage: bro sweep status | open [--dry-run] | distill [--dry-run] | run [--dry-run] [--force] [--no-flatten]';
/** argv-bound bulk close chunks — same count ceiling as bulk `bd show`,
 *  plus a conservative serialized-argv budget. Reasons are per-id text,
 *  so count alone can otherwise cross win32's ~32k command-line cap. */
const CLOSE_CHUNK = 500;
const CLOSE_ARGV_BUDGET = 24_000;
const CLOSE_TIMEOUT_MS = 120_000;
/** Sweep reads are pre-loop batch operations, not hook-path probes:
 *  `bd orphans` scans commit history and a large debt list can exceed
 *  the 15s interactive default on a loaded host. Give batch reads their
 *  own budget instead of reading a slow store as an outage. */
const SWEEP_READ_TIMEOUT_MS = 120_000;

interface OrphanRef {
  id: string;
  commit?: string;
}

interface OpenCandidate {
  id: string;
  facts: string[];
}

function fail(msg: string, code: ExitCode = EXIT.usage): never {
  throw new CommandError(`error: ${msg}`, code);
}

/** Read the detector with the sweep's batch budget: a nonzero exit is
 *  the store's real failure, malformed JSON is contract drift. */
function readOrphans(dir: string): unknown {
  const r = bdTry(['orphans', '--json'], SWEEP_READ_TIMEOUT_MS, dir);
  if (r.code !== 0) {
    fail(`bd orphans failed — ${r.err || `exit ${r.code}`}`, EXIT.error);
  }
  try {
    return JSON.parse(r.out) as unknown;
  } catch (err) {
    throw new BdCompatError(
      `bd orphans returned malformed JSON — ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** `bd orphans --json` is the landed-work detector — bro composes the
 *  verdict rows, never re-scans commit history. `--fix` is confirmation-
 *  interactive and cannot apply the claim/prefix write filter, so the
 *  close itself is bro's verified bulk write. Shape drift is compat
 *  failure, not an empty sweep. */
function parseOrphanRefs(payload: unknown): OrphanRef[] {
  if (!Array.isArray(payload)) {
    throw new BdCompatError(
      `bd orphans --json returned ${payload === null ? 'null' : typeof payload} — expected an array`
    );
  }
  return payload.map(row => {
    if (typeof row !== 'object' || row === null) {
      throw new BdCompatError('bd orphans --json rows are non-objects — output shape drifted');
    }
    const r = row as Record<string, unknown>;
    if (typeof r.issue_id !== 'string' || r.issue_id === '') {
      throw new BdCompatError(
        'bd orphans --json rows lack a string `issue_id` — output shape drifted'
      );
    }
    return {
      id: r.issue_id,
      commit:
        typeof r.latest_commit === 'string' && r.latest_commit !== '' ? r.latest_commit : undefined,
    };
  });
}

const inPrefix = (id: string, prefix: string | undefined): boolean =>
  prefix === undefined || id.startsWith(`${prefix}-`);

/** The write filter is part of every leg, not only the final close:
 *  foreign-prefix rows are never even write candidates, and claim-aware
 *  means exactly open + no assignee pin. */
const writableOpen = (row: TaskRow, prefix: string | undefined): boolean =>
  inPrefix(row.id, prefix) &&
  (row.status ?? '').toLowerCase() === 'open' &&
  (row.assignee ?? '').trim() === '';

function addFact(candidates: Map<string, OpenCandidate>, row: TaskRow, fact: string): void {
  const existing = candidates.get(row.id);
  if (existing !== undefined) {
    if (!existing.facts.includes(fact)) {
      existing.facts.push(fact);
    }
    return;
  }
  candidates.set(row.id, { id: row.id, facts: [fact] });
}

const landedFact = (ref: OrphanRef): string =>
  ref.commit === undefined
    ? 'landed work referenced by bd orphans'
    : `landed work referenced in commit ${ref.commit}`;

/** Landed leg — one `bd orphans` scan plus one bounded-chunk bulk
 *  `bd show` read for claim/status/prefix verification. */
function addLandedCandidates(
  dir: string,
  store: TaskStore,
  prefix: string | undefined,
  candidates: Map<string, OpenCandidate>
): void {
  const refs = parseOrphanRefs(readOrphans(dir))
    .filter(ref => inPrefix(ref.id, prefix))
    .reduce((byId, ref) => byId.set(ref.id, byId.get(ref.id) ?? ref), new Map<string, OrphanRef>());
  const rows = new Map(
    getTasks(store, [...refs.keys()], SWEEP_READ_TIMEOUT_MS).map(row => [row.id, row])
  );
  type RowRef = { ref: OrphanRef; row: TaskRow };
  const writableRow = (entry: { ref: OrphanRef; row?: TaskRow }): entry is RowRef =>
    entry.row !== undefined && writableOpen(entry.row, prefix);
  [...refs.values()]
    .map(ref => ({ ref, row: rows.get(ref.id) }))
    .filter(writableRow)
    .forEach(({ ref, row }) => {
      addFact(candidates, row, landedFact(ref));
    });
}

/** Branchy validation stays string operations: one ASCII drive letter,
 *  a colon, then either Windows separator. Host-platform `isAbsolute`
 *  cannot see this shape on POSIX, but a shared store crosses hosts. */
const windowsDriveAbsolute = (path: string): boolean =>
  path.length >= 3 &&
  ((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z')) &&
  path[1] === ':' &&
  (path[2] === '/' || path[2] === '\\');

/** Boundary-safe containment test on two realpaths: `rel` escaping means
 *  `..` exactly, a `..`-prefixed hop, or an absolute result (cross-drive
 *  on win32). Equality — the root itself — is contained. */
function realpathEscapes(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  // the first hop is '..' exactly when the target is the parent or
  // beneath it — boundary-safe without a second startsWith operand
  return isAbsolute(rel) || rel.split(sep)[0] === '..';
}

/** Structured debt metadata is repo-relative by contract. Anything
 *  absolute or escaping the root is reported and skipped — never a write
 *  candidate, never a silent drop. */
function repoRelative(root: string, path: string): string | undefined {
  // Windows-absolute shapes (`C:\...`, `\\host\share`) are relative on
  // POSIX but absolute in intent — a shared store crosses hosts, so reject
  // them on every platform rather than resolving them inside the root.
  if (isAbsolute(path) || windowsDriveAbsolute(path) || path.startsWith('\\\\')) {
    return undefined;
  }
  const rel = relative(root, resolve(root, path));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  // Lexical confinement is not enough: an in-repo symlink can point outside
  // the checkout, and probing through it leaks existence facts (and closes
  // beads on foreign files). Compare realpaths — a missing target resolves
  // to itself, which is exactly the dead-file case the probe cares about.
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- root comes from dataRefRoot, the repo-confined data dir
    const realRoot = realpathSync(root);
    const target = resolve(root, rel);
    // A missing target cannot realpath — but it can sit BENEATH an in-repo
    // symlinked directory pointing outside the checkout, and the later
    // existence probe would follow it. Realpath the nearest existing
    // ancestor instead; the confinement verdict then reflects where the
    // probe actually lands.
    let probe = target;
    // lstat, not existsSync: a symlink component must count as present so
    // the realpath resolution below evaluates IT — existsSync follows the
    // link and a dangling one would be walked past, hiding the escape.
    const present = (p: string): boolean => {
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- probe paths derive from repoRelative-validated input under the realpath-verified root
        lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };
    if (!present(probe)) {
      let dir = dirname(probe);
      while (!present(dir) && dir !== dirname(dir)) {
        dir = dirname(dir);
      }
      probe = present(dir) ? dir : probe;
    }
    // probe is present by lstat (possibly a dangling symlink), so realpath
    // must resolve IT rather than falling back to the lexical in-repo path:
    // a dangling symlink to an outside directory is still an escape, and a
    // realpath failure makes the evidence unverifiable rather than confined.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same confinement chain
    const realTarget = realpathSync(probe);
    if (realpathEscapes(realRoot, realTarget)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return rel;
}

/** Every live checkout sharing this repository — bd discovers the store
 *  through the git common dir, so a debt file present in ANY linked
 *  worktree is live even when this checkout does not carry that branch's
 *  files. Prunable/missing entries contribute no evidence; a failed list
 *  is undefined, which callers treat as unprovable rather than falling
 *  back to the current checkout alone. */
type WorktreeRootProbe = { path?: string; inaccessible: boolean };

/** Probe one porcelain entry without letting a missing checkout masquerade
 *  as evidence either way. */
function probeWorktreeRoot(w: WorktreeInfo): WorktreeRootProbe {
  if (w.bare || w.prunable !== undefined) {
    return { inaccessible: false };
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- git's own worktree-list output names checkout roots
    lstatSync(w.path);
    return { path: w.path, inaccessible: false };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // An inaccessible checkout is not an empty one — it may still hold the
    // live file, so sibling evidence as a whole is unprovable.
    return { inaccessible: code !== 'ENOENT' && code !== 'ENOTDIR' };
  }
}

function sharedWorktreeRoots(dir: string, timeoutMs: number): string[] | undefined {
  const wt = gitTry(['-C', dir, 'worktree', 'list', '--porcelain'], timeoutMs);
  if (wt.code !== 0) {
    return undefined;
  }
  const probes = parseWorktreePorcelain(wt.out).map(probeWorktreeRoot);
  if (probes.some(p => p.inaccessible)) {
    return undefined;
  }
  const roots = probes.flatMap(p => (p.path === undefined ? [] : [p.path]));
  return roots.length === 0 ? undefined : [...new Set(roots)];
}

/** Dead-file proof across every live sibling checkout: present anywhere
 *  means live; missing everywhere means dead. One unreadable or
 *  unconfinable checkout makes the verdict inconclusive — never close on
 *  evidence only the current worktree could not disprove. */
function fileMissingAcrossWorktrees(roots: string[], path: string): boolean | undefined {
  let inconclusive = false;
  for (const root of roots) {
    const rel = repoRelative(root, path);
    if (rel === undefined) {
      inconclusive = true;
      continue;
    }
    const missing = fileMissing(resolve(root, rel));
    if (missing === false) {
      return false;
    }
    if (missing === undefined) {
      inconclusive = true;
    }
  }
  return inconclusive ? undefined : true;
}

type DeadFileScan =
  | { kind: 'fact'; row: TaskRow; fact: string }
  | { kind: 'skip'; row: TaskRow; reason: string }
  | { kind: 'none'; row: TaskRow };

/** Classify one debt row without iterating: every early return is a
 *  validation guard, and the caller's scan stays a filter/map pipeline. */
function scanDeadFileRow(roots: string[], row: TaskRow): DeadFileScan {
  const pathRaw = row.metadata?.path;
  // Non-file debt rows (stale-PR sweep debt, thread-level findings)
  // carry no path or an empty one — absence is not a dead-file signal.
  if (typeof pathRaw !== 'string' || pathRaw.trim() === '') {
    return { kind: 'none', row };
  }
  // Trim once so scan and write-time re-probe read the same file.
  const path = pathRaw.trim();
  if (path.includes('\\')) {
    // Separator semantics are platform-dependent: a path written on
    // Windows means something different from its POSIX reading, and we
    // cannot tell which the bead's author meant. Unverifiable, not dead.
    return {
      kind: 'skip',
      row,
      reason: 'metadata.path carries backslashes — separator semantics unverifiable',
    };
  }
  const rel = repoRelative(roots[0] ?? '', path);
  if (rel === undefined) {
    return { kind: 'skip', row, reason: `metadata.path is not repo-relative: ${path}` };
  }
  // Tri-state like the write-time probe: only ENOENT-positive absence in
  // every sibling checkout is dead-file evidence; a live file anywhere —
  // or one inconclusive checkout — is never a close licence.
  const missing = fileMissingAcrossWorktrees(roots, path);
  if (missing === true) {
    return { kind: 'fact', row, fact: `dead file ${path}` };
  }
  if (missing === undefined) {
    return {
      kind: 'skip',
      row,
      reason: 'metadata.path unreadable — dead-file evidence inconclusive',
    };
  }
  return { kind: 'none', row };
}

const deadFileFact = (scan: DeadFileScan): scan is Extract<DeadFileScan, { kind: 'fact' }> =>
  scan.kind === 'fact';
const deadFileSkip = (scan: DeadFileScan): scan is Extract<DeadFileScan, { kind: 'skip' }> =>
  scan.kind === 'skip';

/** Dead-file leg — one bulk open debt-bead read; the filesystem check is
 *  a positive missing proof on metadata.path alone (never prose extraction),
 *  swept across every worktree sharing the bead store. */
function addDeadFileCandidates(
  roots: string[],
  store: TaskStore,
  prefix: string | undefined,
  candidates: Map<string, OpenCandidate>
): void {
  const filter = { status: 'open', labels: ['debt'], limit: 0 };
  const rows = store.listWithTimeout?.(filter, SWEEP_READ_TIMEOUT_MS) ?? store.list(filter);
  const scans = rows
    .filter(row => writableOpen(row, prefix))
    .map(row => scanDeadFileRow(roots, row));
  scans.filter(deadFileFact).forEach(scan => {
    addFact(candidates, scan.row, scan.fact);
  });
  scans.filter(deadFileSkip).forEach(scan => {
    console.log(`skipped\t${sanitize(scan.row.id)}\t${sanitize(scan.reason)}`);
  });
}

function staleOpenCandidates(dir: string): OpenCandidate[] {
  const store = taskStore(dir);
  const prefix = store.prefix();
  // Fail closed on foreign ownership: with no issue_prefix every id passes
  // inPrefix, and a shared/replicated store can carry another project's
  // beads — sweep would close them. Ownership is unprovable without the
  // prefix, so the write legs refuse to run and say why.
  if (prefix === undefined) {
    fail(
      'task store has no issue_prefix — sweep cannot prove bead ownership, refusing writes. Set one: bd config set issue_prefix PREFIX',
      EXIT.error
    );
  }
  const candidates = new Map<string, OpenCandidate>();
  addLandedCandidates(dir, store, prefix, candidates);
  const root = dataRefRoot(dir);
  if (root === null) {
    fail('not inside a git worktree — the dead-file check needs the repo root', EXIT.error);
  }
  const roots = sharedWorktreeRoots(dir, SWEEP_READ_TIMEOUT_MS);
  if (roots === undefined) {
    fail(
      'git worktree list failed — dead-file evidence across sibling checkouts is unprovable',
      EXIT.error
    );
  }
  addDeadFileCandidates(roots, store, prefix, candidates);
  return [...candidates.values()];
}

// A path of unbounded length must not blow the argv budget even when the
// bead closes alone — the reason is operator-facing evidence, not a byte
// copy: truncate the middle, keep both ends for recognition.
const closeReason = (c: OpenCandidate): string => {
  const full = sanitize(`sweep open: ${c.facts.join('; ')}`);
  return full.length <= 200 ? full : `${full.slice(0, 120)}…${full.slice(-60)}`;
};

/** existsSync cannot tell "missing" apart from "unreadable" — a
 *  permission or I/O error answers false either way, and in a dead-file
 *  re-probe that false is a close licence on stale evidence. Tri-state:
 *  true = positively missing (ENOENT), false = present, undefined =
 *  inconclusive — callers treat inconclusive as no-proof. */
function fileMissing(p: string): boolean | undefined {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers pass repoRelative+realpath-verified confined paths only
    statSync(p);
    return false;
  } catch (e) {
    // ENOTDIR means an ancestor is a regular file — the path cannot exist,
    // which is as positive a proof of missing as ENOENT.
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? true : undefined;
  }
}

/** Sweep's filesystem-write seam: callers pass either bd's own formulas
 *  directory or the operator-configured archive directory after the synced-
 *  set confinement check. Centralizing the two writes keeps that trust
 *  boundary explicit instead of scattering fs calls through the stages. */
function ensureSweepDir(path: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- sweep-owned formulas dir or archive-dir-confined operator path
  mkdirSync(path, { recursive: true });
}

function writeSweepFile(path: string, content: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same sweep filesystem-write seam as ensureSweepDir
  writeFileSync(path, content);
}

/** One candidate's conservative argv cost: id + one `--reason` token
 *  pair, with slack for separators and quoting. */
const closeArgvCost = (c: OpenCandidate): number => c.id.length + closeReason(c).length + 24;

function closeChunks(candidates: OpenCandidate[]): OpenCandidate[][] {
  const out: OpenCandidate[][] = [];
  let chunk: OpenCandidate[] = [];
  let cost = 0;
  for (const c of candidates) {
    const added = closeArgvCost(c);
    if (chunk.length > 0 && (chunk.length >= CLOSE_CHUNK || cost + added > CLOSE_ARGV_BUDGET)) {
      out.push(chunk);
      chunk = [];
      cost = 0;
    }
    chunk.push(c);
    cost += added;
  }
  if (chunk.length > 0) {
    out.push(chunk);
  }
  return out;
}

/** Rows `bd update --json` printed for the conditional close prep. Only a
 *  row the mutation itself reports as blocked+unassigned is close-prepared;
 *  malformed output is backend contract drift, never an empty success. */
function closePreparedRow(row: unknown): TaskRow {
  if (typeof row !== 'object') {
    throw new BdCompatError('bd update --json rows lack a string `id` — output shape drifted');
  }
  if (row === null) {
    throw new BdCompatError('bd update --json rows lack a string `id` — output shape drifted');
  }
  const r = row as TaskRow;
  if (typeof r.id !== 'string') {
    throw new BdCompatError('bd update --json rows lack a string `id` — output shape drifted');
  }
  return r;
}

/** The prepared close marker is the state the guarded update itself
 *  reports: blocked and still unassigned. */
function closePreparedId(row: unknown): string | undefined {
  const r = closePreparedRow(row);
  if ((r.status ?? '').toLowerCase() !== 'blocked') {
    return undefined;
  }
  if ((r.assignee ?? '').trim() !== '') {
    return undefined;
  }
  return r.id;
}

function parseClosePreparedIds(out: string): Set<string> {
  if (out.trim() === '') {
    return new Set();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(out) as unknown;
  } catch (err) {
    throw new BdCompatError(
      `bd update returned malformed JSON — ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!Array.isArray(payload)) {
    throw new BdCompatError('bd update --json returned a non-array shape — output drifted');
  }
  const ids = payload.flatMap(row => {
    const id = closePreparedId(row);
    return id === undefined ? [] : [id];
  });
  return new Set(ids);
}

/** Best-effort compensation for the close prep's intermediate state. The
 *  same CAS shape means rows already closed by a partial `bd close` (or
 *  independently mutated) are untouched; only still-blocked+unassigned rows
 *  return to open. */
function rollbackClosePrepared(dir: string, ids: string[]): void {
  if (ids.length === 0) {
    return;
  }
  const r = bdTry(
    ['update', ...ids, '--status', 'open', '--if-status', 'blocked', '--if-assignee', ''],
    CLOSE_TIMEOUT_MS,
    dir
  );
  if (r.code !== 0 && r.code !== 13) {
    console.error(
      `warning: rollback of prepared sweep closes failed — ${r.err || `exit ${r.code}`}; ` +
        'rows may be left blocked; inspect and reopen them manually'
    );
  }
}

/** `bd close` has no compare-and-set guard, so the close is two-phase.
 *  First one bulk guarded update moves rows that are STILL open+unassigned
 *  to blocked; bd's claim CAS requires status open, so a successful
 *  transition closes the claim race before the reason-carrying close write.
 *  Exit 13 is bd's documented all-guard-mismatch result — those racers are
 *  skips, while rows whose own mutation succeeded are still close-prepared. */
function prepareOpenClose(dir: string, candidates: OpenCandidate[]): Set<string> {
  const ids = candidates.map(c => c.id);
  const args = [
    'update',
    ...ids,
    '--status',
    'blocked',
    '--if-status',
    'open',
    '--if-assignee',
    '',
    '--json',
  ];
  const r = bdTry(args, CLOSE_TIMEOUT_MS, dir);
  if (r.code !== 0 && r.code !== 13) {
    rollbackClosePrepared(dir, ids);
    fail(`bd conditional close prepare failed — ${r.err || `exit ${r.code}`}`, EXIT.error);
  }
  try {
    return parseClosePreparedIds(r.out);
  } catch (err) {
    rollbackClosePrepared(dir, ids);
    throw err;
  }
}

/** Best-effort post-failure read: a multi-id close can commit a prefix of
 *  its batch and still exit nonzero (or die after a partial flush). When
 *  the verification read itself is down, the original close error stays
 *  authoritative and the partial report degrades to prior chunks only. */
function readWriteVerificationRows(
  store: TaskStore,
  candidates: OpenCandidate[]
): Map<string, TaskRow> | undefined {
  try {
    return new Map(
      getTasks(
        store,
        candidates.map(c => c.id),
        CLOSE_TIMEOUT_MS
      ).map(row => [row.id, row])
    );
  } catch {
    return undefined;
  }
}

function closedWithinFailedChunk(store: TaskStore, candidates: OpenCandidate[]): OpenCandidate[] {
  const rows = readWriteVerificationRows(store, candidates);
  if (rows === undefined) {
    return [];
  }
  return candidates.filter(c => (rows.get(c.id)?.status ?? '').toLowerCase() === 'closed');
}

/** The write shape is bulk even when a huge queue chunks argv: each
 *  `bd close` carries many ids plus one positionally-mapped --reason per
 *  id — never a per-bead shell-out loop. */
function closeOpenCandidates(dir: string, candidates: OpenCandidate[]): OpenCandidate[] {
  // Narrow the check→write race: a worker can claim a candidate, or a dead
  // file can reappear, between the scan and the close. The window cannot be
  // eliminated without store-level locking, but a fresh bulk re-read plus a
  // dead-file re-probe immediately before each write shrinks it to the
  // write itself. A flipped candidate is reported and skipped — unless only
  // its dead-file fact went stale, in which case independent evidence still
  // closes it, reported as amended.
  const closed: OpenCandidate[] = [];
  const store = taskStore(dir);
  const prefix = store.prefix();
  const root = dataRefRoot(dir);
  const roots = root === null ? undefined : sharedWorktreeRoots(dir, CLOSE_TIMEOUT_MS);
  if (prefix === undefined) {
    // inPrefix treats an unknown prefix as a wildcard — that is the scan's
    // fail-open fallback for read-only reporting, never a write licence.
    for (const c of candidates) {
      console.log(
        `skipped\t${sanitize(c.id)}\tstore prefix unreadable at write time — not closing`
      );
    }
    return closed;
  }
  for (const chunk of closeChunks(candidates)) {
    const rows = new Map(
      getTasks(
        store,
        chunk.map(c => c.id),
        CLOSE_TIMEOUT_MS
      ).map(row => [row.id, row])
    );
    const live = chunk.filter(c => {
      const row = rows.get(c.id);
      if (row === undefined || !writableOpen(row, prefix)) {
        console.log(
          `skipped\t${sanitize(c.id)}\tclaim or status changed since the scan — not closing`
        );
        return false;
      }
      const deadFileLeg = c.facts.some(f => f.startsWith('dead file '));
      if (roots === undefined && deadFileLeg) {
        // No root at write time means no re-probe is possible — and a
        // dead-file verdict REQUIRES positive write-time proof. Independent
        // evidence (landed work) still closes on its own merits.
        const rest = c.facts.filter(f => !f.startsWith('dead file '));
        if (rest.length === 0) {
          console.log(
            `skipped\t${sanitize(c.id)}\troot unavailable at write time — dead-file evidence unprovable`
          );
          return false;
        }
        console.log(
          `amended\t${sanitize(c.id)}\troot unavailable — dead-file facts dropped, closing on the rest`
        );
        c.facts = rest;
      }
      if (deadFileLeg && row.labels !== undefined && !(row.labels ?? []).includes('debt')) {
        console.log(`skipped\t${sanitize(c.id)}\tdebt label lost since the scan — not closing`);
        return false;
      }
      if (roots !== undefined && deadFileLeg) {
        // A dead-file verdict must positively re-prove at write time. When
        // the re-probe fails — the file reappeared, or the path evidence
        // degraded since the scan — only the dead-file FACT is stale: a
        // candidate carrying independent evidence (landed work) still
        // closes on that evidence; one whose every fact was dead-file is
        // skipped, since closing on stale evidence is exactly the race the
        // re-probe exists to prevent.
        const path = typeof row.metadata?.path === 'string' ? row.metadata.path.trim() : '';
        // Same platform-semantics rejection as the scan — a backslash path
        // is unverifiable evidence, never a close licence.
        const rel =
          path === '' || path.includes('\\') ? undefined : repoRelative(roots[0] ?? '', path);
        const missing = rel === undefined ? undefined : fileMissingAcrossWorktrees(roots, path);
        if (missing === true) {
          return true;
        }
        if (missing === undefined && rel !== undefined) {
          console.log(
            `skipped\t${sanitize(c.id)}\tdead-file re-probe inconclusive (unreadable path) — not closing on unproven evidence`
          );
          return false;
        }
        const rest = c.facts.filter(f => !f.startsWith('dead file '));
        if (rest.length === 0) {
          console.log(
            `skipped\t${sanitize(c.id)}\t${rel === undefined ? 'dead-file evidence degraded since the scan' : 'dead file reappeared since the scan'} — not closing`
          );
          return false;
        }
        console.log(
          `amended\t${sanitize(c.id)}\tdead-file evidence stale at write time — closing on the remaining facts`
        );
        c.facts = rest;
      }
      return true;
    });
    if (live.length === 0) {
      continue;
    }
    const prepared = prepareOpenClose(dir, live);
    const closeable = live.filter(c => {
      if (prepared.has(c.id)) {
        return true;
      }
      console.log(
        `skipped\t${sanitize(c.id)}\tclaim or status changed while closing — not closing`
      );
      return false;
    });
    if (closeable.length === 0) {
      continue;
    }
    const args = ['close', ...closeable.map(c => c.id)];
    for (const c of closeable) {
      args.push('--reason', closeReason(c));
    }
    const r = bdTry(args, CLOSE_TIMEOUT_MS, dir);
    if (r.code !== 0) {
      rollbackClosePrepared(
        dir,
        closeable.map(c => c.id)
      );
      // Earlier chunks may already have closed beads — and THIS chunk is
      // not atomic either: bd can commit a prefix before its nonzero exit.
      // Re-read the failed chunk so every actually-closed row reaches the
      // report even though the run dies here.
      const partiallyClosed = [...closed, ...closedWithinFailedChunk(store, closeable)];
      if (partiallyClosed.length > 0) {
        printOpenCandidates(partiallyClosed, false);
      }
      fail(`bd close failed — ${r.err || `exit ${r.code}`}`, EXIT.error);
    }
    closed.push(...closeable);
  }
  return closed;
}

/** Bead metadata is operator-uncontrolled input — a hostile or corrupted
 *  path can carry terminal control sequences into the sweep report. Strip
 *  C0/C1 controls before anything reaches the tty or a close reason. */
const sanitize = (s: string): string =>
  [...s]
    .map(ch => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code <= 159) ? '?' : ch;
    })
    .join('');

function printOpenCandidates(candidates: OpenCandidate[], dryRun: boolean): void {
  console.log(
    `sweep open${dryRun ? ' --dry-run' : ''}: ${candidates.length} stale bead(s)` +
      `${dryRun ? ' — no writes' : ''}`
  );
  for (const c of candidates) {
    console.log(
      `${dryRun ? 'candidate' : 'closed'}\t${sanitize(c.id)}\t${sanitize(c.facts.join('; '))}`
    );
  }
}

/** `bro sweep open` — close stale open beads so they enter the existing
 *  closed-bead harvest→prune pipeline instead of bypassing it. */
function cmdOpen(dir: string, dryRun: boolean): void {
  const candidates = staleOpenCandidates(dir);
  if (dryRun) {
    printOpenCandidates(candidates, true);
    return;
  }
  if (candidates.length === 0) {
    console.log('sweep open: nothing stale');
    return;
  }
  printOpenCandidates(closeOpenCandidates(dir, candidates), false);
}

interface SweepCfg {
  olderThanDays: number;
  dir: string;
  flatten: boolean;
}

function sweepCfg(dir: string): SweepCfg {
  const c = loadBroConfig(dir).sweep;
  // BRO_SWEEP_DIR wins over config, mirroring BRO_DEBT_DIR
  return { ...c, dir: process.env.BRO_SWEEP_DIR ?? c.dir };
}

/** Closed, non-ephemeral beads — prune's own scope, read once per run. */
function closedSet(dir: string): TaskRow[] {
  return taskStore(dir)
    .list({ status: 'closed', all: true, limit: 0 })
    .filter(r => r.ephemeral !== true);
}

const harvested = (r: TaskRow): boolean => r.labels?.includes(MARK) === true;

/** Age in whole days; undefined when closed_at is missing/unparsable —
 *  an undated closed bead can't be proven old, and can't be proven
 *  young either, so the gate treats it as blocking (a human looks). */
function ageDays(r: TaskRow, now: number): number | undefined {
  const t = Date.parse(r.closed_at ?? '');
  if (!Number.isFinite(t)) {
    return undefined;
  }
  return Math.floor((now - t) / DAY_MS);
}

/** The gate set: unharvested beads already past the age line, plus
 *  undated ones (can't prove they're safe — they block until marked or
 *  fixed). */
function gateSet(rows: TaskRow[], olderThanDays: number, now: number): TaskRow[] {
  return rows.filter(r => {
    if (harvested(r)) {
      return false;
    }
    const age = ageDays(r, now);
    return age === undefined || age >= olderThanDays;
  });
}

/** What `bd prune --older-than Nd` would delete — closed beads past the
 *  line. Harvest is the gate's concern, not prune's: once the gate
 *  passes, everything old is harvested by construction. */
function burnSet(rows: TaskRow[], olderThanDays: number, now: number): TaskRow[] {
  return rows.filter(r => {
    const age = ageDays(r, now);
    return age !== undefined && age >= olderThanDays;
  });
}

/** The sync contract is positional (spec): the archive dir must live
 *  inside the synced set — `.agents/` or the configured debt dir —
 *  or `bro sync` never carries it and `run` would prune without the
 *  archive reaching the data ref. Returns the artifact dir
 *  dataRefCommit should own ('.agents' covers anything under it), or
 *  null when the dir can't sync. */
function syncedArtifactDir(root: string, dir: string, debtDir: string): string | null {
  // resolve() collapses `..`/`.`/symlink-shape segments before the
  // prefix check — `.agents/../x` must not slip through as `.agents/*`
  const rel = relative(root, resolve(root, dir)).replaceAll('\\', '/').replace(/\/+$/, '');
  if (rel === '' || rel === '..' || rel.startsWith('../')) {
    return null;
  }
  const debt = debtDir.replaceAll('\\', '/').replace(/\/+$/, '');
  if (rel === '.agents' || rel.startsWith('.agents/')) {
    return '.agents';
  }
  if (rel === debt || rel.startsWith(`${debt}/`)) {
    return debt;
  }
  return null;
}

/** `bro sweep status` — the report. */
function cmdStatus(dir: string, cfg: SweepCfg): void {
  const now = Date.now();
  const rows = closedSet(dir);
  const undated = rows.filter(r => ageDays(r, now) === undefined);
  const unh = rows.filter(r => !harvested(r));
  const old = burnSet(rows, cfg.olderThanDays, now);
  const oldUnharvested = old.filter(r => !harvested(r));
  // would-burn must predict run's gate — undated unharvested beads
  // refuse it even when every old bead is harvested
  const gate = gateSet(rows, cfg.olderThanDays, now);
  console.log(
    `closed: ${rows.length}  harvested: ${rows.length - unh.length}  ` +
      `unharvested: ${unh.length}  undated: ${undated.length}`
  );
  console.log(
    `older-than ${cfg.olderThanDays}d: ${old.length} ` + `(${oldUnharvested.length} unharvested)`
  );
  console.log(`would-burn now: ${gate.length === 0 ? old.length : 0}`);
  if (undated.length > 0) {
    console.log(`undated (gate-blocking): ${undated.map(r => r.id).join(' ')}`);
  }
  if (oldUnharvested.length > 0) {
    for (const r of oldUnharvested) {
      console.log(`unharvested\t${r.id}\t${r.title ?? ''}`);
    }
  }
  const root = dataRefRoot(dir);
  if (root !== null) {
    const debtDir = process.env.BRO_DEBT_DIR ?? loadBroConfig(root).debt.dir;
    if (syncedArtifactDir(root, cfg.dir, debtDir) === null) {
      console.log(
        `warning: sweep.dir ${cfg.dir} is outside the synced set ` +
          `(.agents/, ${debtDir}) — run would refuse before prune`
      );
    }
  }
}

/** Bead ids already cited as learn evidence — distilled by fact
 *  (spec: pre-sweep captures must not wedge the marker-only gate). */
function learnCitedIds(dir: string): Set<string> {
  const ids = new Set<string>();
  try {
    for (const l of listLessons(dir).lessons) {
      for (const e of l.evidence) {
        if (e.kind === 'bead') {
          ids.add(e.ref);
        }
      }
    }
  } catch {
    // an unreadable learn store auto-marks nothing — beads stay
    // unharvested and land in the molecule instead
  }
  return ids;
}

/** `bro sweep distill` — auto-mark learn-cited beads; pour the rest as
 *  an agent molecule (one step per bead, ending in set-state). */
function cmdDistill(dir: string, dryRun: boolean): void {
  const unharvested = closedSet(dir).filter(r => !harvested(r));
  if (unharvested.length === 0) {
    console.log('distill: nothing unharvested');
    return;
  }
  const cited = learnCitedIds(dir);
  const automark = unharvested.filter(r => cited.has(r.id));
  const steps = unharvested.filter(r => !cited.has(r.id));
  if (dryRun) {
    console.log(`distill --dry-run: ${automark.length} auto-mark, ${steps.length} step(s)`);
    for (const r of automark) {
      console.log(`auto-mark\t${r.id}\t${r.title ?? ''}`);
    }
    for (const r of steps) {
      console.log(`step\t${r.id}\t${r.title ?? ''}`);
    }
    return;
  }
  for (const r of automark) {
    bd(['set-state', r.id, 'sweep=distilled'], dir);
    console.log(`marked\t${r.id}`);
  }
  if (steps.length === 0) {
    console.log(`distill: ${automark.length} auto-marked, no steps needed`);
    return;
  }
  // same materialization as convoy's inline pour: a generated formula
  // keeps declared `agent` step types through `bd mol pour`
  const name = `bro-sweep-distill-${randomBytes(3).toString('hex')}`;
  const formulasDir = join(beadsDir(), 'formulas');
  ensureSweepDir(formulasDir);
  const file = join(formulasDir, `${name}.formula.toml`);
  writeSweepFile(
    file,
    stringify(
      inlineFormulaDoc(
        {
          title: 'sweep distill — harvest closed beads',
          description:
            'Each step reads one closed bead, captures what is worth keeping ' +
            '(bd remember / a sink bead via bro wtf), then marks it: ' +
            '`bd set-state <id> sweep=distilled`. The marker is the prune ' +
            "gate's only input — a step is done when its bead carries it.",
          steps: steps.map(r => ({
            id: `d-${r.id}`,
            title: `Distill ${r.id}: ${(r.title ?? '').slice(0, 80)}`,
            type: 'agent',
            description:
              `Bead ${r.id} is closed and unharvested. ` +
              '`bd show ' +
              r.id +
              '` — decide what is worth keeping: durable knowledge → `bd ' +
              'remember`; a prevention/fix item → a bead via the sink: route ' +
              '(bro wtf). Nothing worth keeping is a valid verdict. ' +
              `Then mark it: \`bd set-state ${r.id} sweep=distilled\`.`,
          })),
        },
        name
      )
    )
  );
  try {
    const rootId = pourFormula(name, {});
    console.log(
      `distill: molecule ${rootId} poured — ${steps.length} step(s), ${automark.length} auto-marked`
    );
  } finally {
    rmSync(file, { force: true });
  }
}

/** `bro sweep run --dry-run` — the plan, printed and nothing else. */
function printRunDryRun(cfg: SweepCfg, gate: TaskRow[], burn: TaskRow[], flatten: boolean): void {
  console.log(`sweep --dry-run (olderThanDays=${cfg.olderThanDays}):`);
  console.log(
    `  gate:    ${gate.length === 0 ? 'PASS' : `REFUSE — ${gate.length} unharvested/undated bead(s)`}`
  );
  console.log(`  archive: bd export → ${cfg.dir}/<ts>.jsonl + provenance dump`);
  console.log(`  sync:    commit ${cfg.dir} to the data ref, verify present`);
  console.log(`  prune:   bd prune --older-than ${cfg.olderThanDays}d — ${burn.length} bead(s)`);
  console.log(`  flatten: ${flatten ? 'bd flatten' : 'skipped'}`);
  for (const r of gate) {
    console.log(`  gate\t${r.id}\t${r.title ?? ''}`);
  }
}

/** The archive dir's lexical confinement (syncedArtifactDir) collapses
 *  `..` but says nothing about symlinks: a symlinked component under
 *  .agents can resolve outside the repo, and bd export would write the
 *  archive outside the synced set while verifyArchiveSynced then fails
 *  to find it. Realpath the ensured dir against the real root —
 *  symlinked parents that stay inside the repo are fine; escapes refuse. */
function assertSweepDirConfined(root: string, absDir: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- root comes from dataRefRoot, the repo-confined data dir
  const realRoot = realpathSync(root);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- absDir is ensured just above; realpath only reads it
  const realDir = realpathSync(absDir);
  if (realpathEscapes(realRoot, realDir)) {
    fail(
      'sweep dir resolves outside the repository root through a symlink — ' +
        'refusing to archive outside the synced set',
      1
    );
  }
}

/** Archive — issues JSONL + per-bead provenance dump (bd prune drops
 *  provenance rows with the bead — verified behavior, so the dump
 *  joins the archive). Returns the issues file for the sync check plus
 *  the ids whose dump failed — a failed dump records an error marker,
 *  not coverage, so it must block prune (the run's own gate rule:
 *  refuse rather than burn what the archive didn't capture). */
function archiveBurn(
  root: string,
  cfg: SweepCfg,
  burn: TaskRow[],
  ts: string
): { issuesFile: string; provFailed: string[] } {
  const absDir = resolve(root, cfg.dir);
  ensureSweepDir(absDir);
  assertSweepDirConfined(root, absDir);
  const issuesFile = join(absDir, `${ts}.jsonl`);
  const provFile = join(absDir, `${ts}.provenance.jsonl`);
  bd(['export', '-o', issuesFile], root);
  let provRows = 0;
  const provLines: string[] = [];
  const provFailed: string[] = [];
  for (const r of burn) {
    try {
      const rows = bdJson<unknown[]>(['provenance', 'log', r.id, '--json'], root);
      for (const row of rows) {
        provLines.push(JSON.stringify(row));
        provRows++;
      }
    } catch {
      provLines.push(JSON.stringify({ issue: r.id, error: 'provenance dump failed' }));
      provFailed.push(r.id);
    }
  }
  writeSweepFile(provFile, provLines.join('\n') + (provLines.length > 0 ? '\n' : ''));
  console.log(`archive: ${cfg.dir}/${ts}.jsonl (+${provRows} provenance rows)`);
  return { issuesFile, provFailed };
}

/** The archive must reach the data ref before prune — verify against
 *  the ref, not the remote (a push failure is transport, not loss). */
function verifyArchiveSynced(
  root: string,
  cfgAll: ReturnType<typeof loadBroConfig>,
  syncDir: string,
  issuesFile: string,
  ts: string
): void {
  const head = dataRefCommit(root, syncDir, `bro data: sweep ${ts}`, cfgAll.sync.ref);
  if (head === null) {
    fail('archive did not commit to the data ref — not pruning', 1);
  }
  const relFile = relative(root, issuesFile).replaceAll('\\', '/');
  const inRef = gitTry(['-C', root, 'cat-file', '-e', `${cfgAll.sync.ref}:${relFile}`]);
  if (inRef.code !== 0) {
    fail(`archive absent from ${cfgAll.sync.ref}:${relFile} — not pruning`, 1);
  }
  if (!dataRefPush(root, cfgAll.sync.remote, cfgAll.sync.ref)) {
    // local ref holds the archive — the next sync carries it
    console.error('warning: data-ref push failed — archive is local-only until the next sync');
  }
}

/** `bro sweep run` — gate → archive → sync-verify → prune → flatten. */
function cmdRun(dir: string, dryRun: boolean, force: boolean, flatten: boolean): void {
  const cfg = sweepCfg(dir);
  const now = Date.now();
  const rows = closedSet(dir);
  const gate = gateSet(rows, cfg.olderThanDays, now);
  const burn = burnSet(rows, cfg.olderThanDays, now);

  if (dryRun) {
    printRunDryRun(cfg, gate, burn, flatten);
    return;
  }

  if (gate.length > 0 && !force) {
    console.error(
      `sweep: ${gate.length} unharvested/undated bead(s) older than ${cfg.olderThanDays}d — distill or --force:`
    );
    for (const r of gate) {
      console.error(`  ${r.id}\t${r.title ?? ''}`);
    }
    throw new CommandError(`sweep: gate refused — ${gate.length} bead(s) listed above`, EXIT.error);
  }

  if (burn.length === 0) {
    console.log(`sweep: nothing older than ${cfg.olderThanDays}d — done`);
    return;
  }

  const root = dataRefRoot(dir);
  if (root === null) {
    fail('not inside a git worktree — the archive needs the data ref', 1);
  }
  const cfgAll = loadBroConfig(root);
  const debtDir = process.env.BRO_DEBT_DIR ?? cfgAll.debt.dir;
  const syncDir = syncedArtifactDir(root, cfg.dir, debtDir);
  if (syncDir === null) {
    fail(
      `sweep.dir ${cfg.dir} is outside the synced set (.agents/, ${debtDir}) — ` +
        'archiving there would prune without the archive reaching the data ref',
      1
    );
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const { issuesFile, provFailed } = archiveBurn(root, cfg, burn, ts);
  verifyArchiveSynced(root, cfgAll, syncDir, issuesFile, ts);

  // a dump failure leaves an error marker where provenance should be —
  // the archive (marker included) is synced, but prune would burn what
  // was never captured, so refuse exactly like the gate does
  if (provFailed.length > 0) {
    fail(`provenance dump failed for ${provFailed.join(' ')} — archive preserved, not pruning`, 1);
  }

  // prune — bd's own protections apply unchanged (pinned, open,
  // ephemeral, cited-by-open all skip)
  bd(['prune', '--older-than', `${cfg.olderThanDays}d`, '--force'], root);
  console.log(`prune: closed beads older than ${cfg.olderThanDays}d removed`);

  if (flatten) {
    bd(['flatten'], root);
    console.log('flatten: dolt history squashed + gc');
  } else {
    console.log('flatten: skipped');
  }
}

export function runSweepCommand(argv: string[]): void {
  if (hasHelpFlag(argv)) {
    printUsage(SWEEP_USAGE, 0);
  }
  const [sub, ...rest] = positionals(argv, new Set(), {
    boolFlags: new Set(['--dry-run', '--force', '--no-flatten']),
    strict: true,
  });
  if (rest.length > 0) {
    fail(`unexpected args: ${rest.join(' ')}`);
  }
  const dryRun = argv.includes('--dry-run');
  const dir = process.cwd();
  switch (sub) {
    case 'status':
      cmdStatus(dir, sweepCfg(dir));
      return;
    case 'open':
      checkBeads(dir);
      cmdOpen(dir, dryRun);
      return;
    case 'distill':
      checkBeads(dir);
      cmdDistill(dir, dryRun);
      return;
    case 'run':
      checkBeads(dir);
      cmdRun(
        dir,
        dryRun,
        argv.includes('--force'),
        !argv.includes('--no-flatten') && sweepCfg(dir).flatten
      );
      return;
    default:
      fail(SWEEP_USAGE);
  }
}
