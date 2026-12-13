/**
 * Named probes the cli registers into the guard engine — the closed
 * registry's concrete entries (spec: specs/sessions/bro-nkn6.md). A
 * probe is an argv-git/file read bounded to its own work; every failure
 * mode is `{ ok: false, detail }` — a predicate that can't verify
 * doesn't assert (and the detail is what `bro guard test` shows).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  loadConfig,
  specStore,
  tasksStoreAsync,
  type SpecStore,
  type TaskRow,
  type TaskStoreAsync,
} from '@broject/core';
import {
  firstOpenPrForBranchAsync,
  gitTryAsync as gitTryAsyncCore,
  GIT_SYNC_PROBE_TIMEOUT_MS as PROBE_TIMEOUT_MS,
  gitCommonDirAsync as gitCommonDirAsyncCore,
  reviewHostAsync,
} from '@broject/core';
import type { NamedProbe, ProbeResult } from '@broject/guard';
import { defaultArchiveSessions } from './commands/archive.ts';
import {
  driftEnv,
  driftRow,
  localSpecPath,
  specLinkPath,
  SPEC_LINK,
  type DriftEnv,
} from './spec-drift.ts';

/** Per-process memos — hook invocations and `guard test` are one-shot
 *  runs, so the sweep's N probes share one connector resolution, one
 *  tasks facade, and one drift env instead of re-paying the resolution
 *  spawns (remote-url probe, matchDir walks, ref/shallow checks) per
 *  clause. Same lifetime assumption spec-drift's logRecordsCache makes. */
const specStoreMemo = new Map<string, SpecStore>();
const tasksStoreMemo = new Map<string, Promise<TaskStoreAsync>>();
const driftEnvMemo = new Map<string, DriftEnv>();

/** The specs facade degrades rather than kills the clause — an
 *  `args.spec` drift never consults the store (scope reads the file's
 *  own frontmatter), and an `args.id` one without a spec: link gets
 *  'no local spec file to date' from an empty tree — unverifiable,
 *  not a crash. Mirrors spec.ts's specs() degrade. */
function specsOrDegraded(dir: string): SpecStore {
  let spec = specStoreMemo.get(dir);
  if (spec !== undefined) {
    return spec;
  }
  try {
    spec = specStore(dir, loadConfig(dir).connectors);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    spec = {
      hasSpec: () => false,
      remedy: () => `fix connectors.specs (${msg})`,
      policy: () => `specs facade unavailable: ${msg}`,
      tree: () => [],
    };
  }
  specStoreMemo.set(dir, spec);
  return spec;
}

/** The tasks facade a probe's bead read goes through — async, so the
 *  sweep's `bd show` calls overlap rather than serialize ~1s each, and
 *  resolved once per dir (facade resolution itself shells git). */
function tasksStore(dir: string): Promise<TaskStoreAsync> {
  let store = tasksStoreMemo.get(dir);
  if (store === undefined) {
    store = tasksStoreAsync(dir, loadConfig(dir).connectors);
    tasksStoreMemo.set(dir, store);
  }
  return store;
}

/** driftEnv keyed by (dir, ref) — the comparison ref and shallow check
 *  are repo facts, invariant inside one run. `undefined` (auto-detect)
 *  and `''` (a real arg driftEnv keeps verbatim) are different envs, so
 *  the undefined key gets no trailer instead of collapsing into ''. */
function driftEnvFor(dir: string, ref?: string): DriftEnv {
  const key = ref === undefined ? dir : `${dir}\0${ref}`;
  let env = driftEnvMemo.get(key);
  if (env === undefined) {
    env = driftEnv(dir, ref);
    driftEnvMemo.set(key, env);
  }
  return env;
}

/** args.spec — explicit file wins; validation is localSpecPath's, so a
 *  URL/absent/dir arg is a clean `unverifiable`, not a throw. */
function probeSpecArg(
  dir: string,
  specArg: string,
  label: string,
  ref: string | undefined,
  spec: SpecStore
): ProbeResult {
  const link = localSpecPath(dir, specArg);
  if (link === undefined) {
    return { ok: false, detail: `no local spec file: ${specArg}` };
  }
  const row = driftRow(dir, label, spec, driftEnvFor(dir, ref), link);
  return { ok: row.state === 'STALE', detail: `${row.state} — ${row.detail}` };
}

/** args.id — the bead's own spec declaration wins, then the tree pick.
 *  Async: the bead read is a `bd show` (~1s of dolt startup) — through
 *  tasksAsync the whole sweep's reads overlap instead of serializing. */
async function probeIdArg(
  dir: string,
  idArg: string,
  ref: string | undefined,
  spec: SpecStore
): Promise<ProbeResult> {
  let row0: TaskRow | undefined;
  try {
    row0 = await (await tasksStore(dir)).get(idArg);
  } catch (err) {
    return { ok: false, detail: `tasks read failed: ${err instanceof Error ? err.message : err}` };
  }
  if (row0 === undefined) {
    return { ok: false, detail: `no bead ${idArg}` };
  }
  // a declared `spec:` that resolves to no local file is unverifiable
  // on its own — the tree pick must not silently substitute a spec the
  // bead never declared (same contract as `bro spec drift`)
  const link = specLinkPath(dir, row0.description);
  if (SPEC_LINK.test(row0.description ?? '') && link === undefined) {
    return { ok: false, detail: 'unverifiable — no local spec file to date' };
  }
  const row = driftRow(dir, idArg, spec, driftEnvFor(dir, ref), link);
  return { ok: row.state === 'STALE', detail: `${row.state} — ${row.detail}` };
}

/** `spec-drift` — the bro-fvhz freshness audit as a guard predicate.
 *
 *  args.spec: drift a repo-relative spec file directly — no bead read;
 *             scope comes from the file's own frontmatter.
 *  args.id:   drift a bead — its `spec:` link wins, else the tree pick;
 *             when the spec lacks frontmatter, `(<id>)` commits scope it.
 *             A declared `spec:` resolving to no local file fails closed
 *             (unverifiable) — the tree pick must not substitute a spec
 *             the bead never declared, same as `bro spec drift`.
 *  args.ref:  comparison ref override (default: driftEnv's origin/HEAD
 *             → main → HEAD chain).
 *
 *  ok = STALE. `fresh`, `no-scope`, `unverifiable` all fail closed with
 *  the row's detail — a probe answers truth, and "can't date the spec"
 *  is not "the spec is stale". */
const specDrift: NamedProbe = async (args, dir): Promise<ProbeResult> => {
  const specArg = typeof args?.spec === 'string' ? args.spec : undefined;
  const idArg = typeof args?.id === 'string' ? args.id : undefined;
  const ref = typeof args?.ref === 'string' ? args.ref : undefined;
  if (specArg === undefined && idArg === undefined) {
    return { ok: false, detail: 'args.spec or args.id required' };
  }
  const spec = specsOrDegraded(dir);
  if (specArg !== undefined) {
    return probeSpecArg(dir, specArg, idArg ?? specArg, ref, spec);
  }
  return probeIdArg(dir, idArg!, ref, spec);
};

/** `core-vendor` — the REVIEW.md layering rule as a guard predicate:
 *  `args.terms` (string[]) are vendor identifiers that must not appear
 *  as word tokens in `args.path` (default `packages/core/src`), `*.ts`
 *  only; `*.test.*` files are skipped — a fixture naming a vendor as
 *  data is not coupling, the boundary lives in shipped source. ok = a
 *  violation exists (the guard fires). Any fs error is
 *  `{ ok: false, detail }` — a probe that can't scan doesn't assert. */
const coreVendor: NamedProbe = (args, dir): ProbeResult => {
  const terms = Array.isArray(args?.terms)
    ? args.terms.filter((t): t is string => typeof t === 'string' && t !== '')
    : [];
  if (terms.length === 0) {
    return { ok: false, detail: 'args.terms (string[]) required' };
  }
  const root = typeof args?.path === 'string' && args.path !== '' ? args.path : 'packages/core/src';
  // the scan root must stay inside the repo — a config-supplied `..`
  // or absolute escape is a config bug, not a verdict
  if (isAbsolute(root) || root.split('/').includes('..')) {
    return { ok: false, detail: `path escapes the repo: ${root}` };
  }
  const base = join(dir, root);
  const hits: string[] = [];
  const re = new RegExp(
    `\\b(${terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
    'i'
  );
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.name.endsWith('.ts') && !e.name.includes('.test.')) {
        const lines = readFileSync(p, 'utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          const m = re.exec(lines[i]!);
          if (m !== null) {
            hits.push(`${p.slice(dir.length + 1)}:${i + 1} ${m[1]}`);
            break; // one hit per file-line suffices for the say
          }
        }
      }
    }
  };
  try {
    walk(base);
  } catch (err) {
    return { ok: false, detail: `scan failed: ${err instanceof Error ? err.message : err}` };
  }
  return hits.length === 0
    ? { ok: false, detail: `${root} clean of ${terms.length} terms` }
    : {
        ok: true,
        detail: hits.slice(0, 8).join('; ') + (hits.length > 8 ? `; +${hits.length - 8} more` : ''),
      };
};

/** `archive-eligible` — the bro-acpx retention verdict as a guard
 *  predicate (spec bro-acpx §4). ONE probe, never a stop-gate: ok=true
 *  means the worktree's sessions may leave the store, and the guard's
 *  `say` is a suggestion — archival never blocks a Stop.
 *
 *  The legs are the archive command's own, fail closed: unverifiably
 *  clean is dirty, no upstream is unpushed, an unreachable review host
 *  is an open PR. `args.minIdle` (`<N>d`) is an age floor on the newest
 *  bro journal activity under the git-common dir — age alone never
 *  qualifies, it only holds a finished session back. */
export interface ArchiveEligibleEdges {
  gitClean(cwd: string): boolean | undefined | Promise<boolean | undefined>;
  hasUnpushed(cwd: string, branch: string): boolean | undefined | Promise<boolean | undefined>;
  openPr(
    cwd: string,
    branch: string
  ): number | null | undefined | Promise<number | null | undefined>;
  branch(cwd: string): string | undefined | Promise<string | undefined>;
  /** Count of active sessions exactly bound to this worktree; undefined
   *  means liveness could not be verified and the probe must refuse. */
  activeSessions(cwd: string): number | undefined | Promise<number | undefined>;
  /** Epoch-ms mtimes of the worktree project's session journals —
   *  the idle clock. Undefined means the scan itself is unverifiable;
   *  an empty list is verified absence of journal activity. */
  journalMtimes(cwd: string): number[] | undefined | Promise<number[] | undefined>;
  now(): number;
}

const DAY_MS = 86_400_000;

/** Parse the `<N>d` age floor — same spelling `bro agents prune
 *  --older-than` uses. Invalid input fails loud: a restriction that
 *  silently drops becomes a no-op. */
export function parseIdleFloor(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string') {
    throw new TypeError(`archive-eligible args.minIdle must be "<N>d", got ${typeof raw}`);
  }
  const m = /^(\d+)d$/.exec(raw);
  if (m === null) {
    throw new Error(`archive-eligible args.minIdle must be "<N>d", got "${raw}"`);
  }
  return Number(m[1]) * DAY_MS;
}

async function gitProbe(args: string[]): Promise<string | undefined> {
  const r = await gitTryAsyncCore(args, PROBE_TIMEOUT_MS);
  return r.code === 0 ? r.out.trim() : undefined;
}

async function branchUpstream(cwd: string, branch: string): Promise<string | undefined> {
  return gitProbe([
    '-C',
    cwd,
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    `${branch}@{u}`,
  ]);
}

async function asyncGitClean(cwd: string): Promise<boolean | undefined> {
  const out = await gitProbe(['-C', cwd, 'status', '--porcelain', '--untracked-files=all']);
  return out === undefined ? undefined : out === '';
}

async function asyncHasUnpushed(cwd: string, branch: string): Promise<boolean | undefined> {
  const head = await gitProbe(['-C', cwd, 'rev-parse', '--verify', branch]);
  if (head === undefined) return true;
  const upstream = await branchUpstream(cwd, branch);
  if (upstream === undefined || upstream === '') return true;
  const ahead = await gitProbe(['-C', cwd, 'rev-list', '--count', `${upstream}..${branch}`]);
  return ahead === undefined ? undefined : ahead !== '0';
}

/** Review-host probe edge — genuinely async end to end: connector
 *  selection rides the async remote probe and the host read uses the
 *  facade's async twin. A sync-only facade is unverifiable; wrapping its
 *  blocking method in a promise would only move the stall, not remove it.
 *  The probe runs quiet — guard probes ride the hook path, where facade
 *  ambiguity diagnostics are noise against the silent-plane contract. */
async function openPrAsync(cwd: string, branch: string): Promise<number | null | undefined> {
  const host = await reviewHostAsync(cwd, loadConfig(cwd).connectors, { quiet: true }).catch(
    () => undefined
  );
  return firstOpenPrForBranchAsync(host, branch);

}

async function asyncBranch(cwd: string): Promise<string | undefined> {
  const branch = await gitProbe(['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD']);
  return branch === undefined || branch === 'HEAD' ? undefined : branch;
}

async function activeSessionsIn(cwd: string): Promise<number | undefined> {
  // error-as-value at the boundary — rejection is unverifiability, and
  // the probe fails closed on undefined; matches the gitProbe idiom
  const sessions = await defaultArchiveSessions(cwd).catch(() => undefined);
  if (sessions === undefined) return undefined;
  return sessions.filter(session => session.cwd === cwd && session.active).length;
}

/** One journal entry's mtime — a vanished file carries no activity
 *  evidence (the journal is append-only and concurrently written). */
async function journalMtime(dir: string, name: string): Promise<number | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- joins the journal root with one readdir entry filtered to the .events.jsonl suffix
  const stats = await stat(join(dir, name)).catch(() => undefined);
  if (stats === undefined) return undefined;
  return stats.mtimeMs;
}

function isMissingPath(error: unknown): boolean {
  if (typeof error !== 'object') return false;
  if (error === null) return false;
  return (error as { code?: unknown }).code === 'ENOENT';
}

/** The newest-activity clock the minIdle floor reads. A missing journal
 *  root is verified absence; a repo/readdir failure is undefined and the
 *  caller fails closed rather than treating unverifiability as infinite idle. */
async function scanJournalMtimes(cwd: string): Promise<number[] | undefined> {
  const common = await gitCommonDirAsyncCore(cwd, PROBE_TIMEOUT_MS);
  if (common === null) return undefined;
  const dir = join(common, 'bro', 'agents');
  let names: string[];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the git-common-derived bro/agents journal root, never caller input
    names = await readdir(dir);
  } catch (error) {
    if (isMissingPath(error)) return [];
    return undefined;
  }
  const mtimes = await Promise.all(
    names.filter(name => name.endsWith('.events.jsonl')).map(name => journalMtime(dir, name))
  );
  return mtimes.filter((mtime): mtime is number => mtime !== undefined);
}

/** Production edge implementations. One object is constructed once and
 *  shared by every leg; its subprocess/filesystem legs use the async probe
 *  twins so the guard sweep's parallelism and timeout are not defeated. */
export function defaultArchiveEligibleEdges(): ArchiveEligibleEdges {
  return {
    gitClean: asyncGitClean,
    hasUnpushed: asyncHasUnpushed,
    openPr: openPrAsync,
    branch: asyncBranch,
    activeSessions: activeSessionsIn,
    journalMtimes: scanJournalMtimes,
    now: () => Date.now(),
  };
}

/** One leg of the eligibility verdict — a probe the archive command
 *  already owns, re-read as a pass/fail row with its refusal detail. */
interface EligibilityLeg {
  eligible: boolean;
  detail: string;
}

interface LegContext {
  edges: ArchiveEligibleEdges;
  dir: string;
  floorMs: number;
}

async function cleanLeg(ctx: LegContext): Promise<EligibilityLeg> {
  const clean = await ctx.edges.gitClean(ctx.dir);
  if (clean === true) return { eligible: true, detail: 'worktree clean' };
  return {
    eligible: false,
    detail: clean === undefined ? 'worktree cleanliness unverifiable' : 'worktree dirty',
  };
}

async function unpushedLeg(ctx: LegContext): Promise<EligibilityLeg> {
  const branch = await ctx.edges.branch(ctx.dir);
  if (branch === undefined) return { eligible: false, detail: 'branch unverifiable' };
  const unpushed = await ctx.edges.hasUnpushed(ctx.dir, branch);
  return unpushed === false
    ? { eligible: true, detail: 'nothing unpushed' }
    : {
        eligible: false,
        detail:
          unpushed === undefined
            ? 'unpushed state unverifiable'
            : 'unpushed commits or no upstream',
      };
}

async function prLeg(ctx: LegContext): Promise<EligibilityLeg> {
  const branch = await ctx.edges.branch(ctx.dir);
  if (branch === undefined) {
    return { eligible: false, detail: 'branch unverifiable' };
  }
  const pr = await ctx.edges.openPr(ctx.dir, branch);
  if (pr === null) return { eligible: true, detail: 'no open PR' };
  return {
    eligible: false,
    detail: pr === undefined ? 'review host unreachable — unverifiable' : `open PR #${pr}`,
  };
}

async function livenessLeg(ctx: LegContext): Promise<EligibilityLeg> {
  const active = await ctx.edges.activeSessions(ctx.dir);
  if (active === 0) return { eligible: true, detail: 'no active sessions' };
  return {
    eligible: false,
    detail: active === undefined ? 'session liveness unverifiable' : `${active} active session(s)`,
  };
}

async function idleLeg(ctx: LegContext): Promise<EligibilityLeg> {
  const mtimes = await ctx.edges.journalMtimes(ctx.dir);
  if (mtimes === undefined) {
    return { eligible: false, detail: 'journal activity unverifiable' };
  }
  const newest = mtimes.reduce((a, b) => Math.max(a, b), 0);
  const idleMs = newest === 0 ? Number.POSITIVE_INFINITY : ctx.edges.now() - newest;
  if (idleMs < ctx.floorMs) {
    return {
      eligible: false,
      detail: `idle ${Math.floor(idleMs / DAY_MS)}d < minIdle ${Math.floor(ctx.floorMs / DAY_MS)}d`,
    };
  }
  return { eligible: true, detail: `idle ≥${Math.floor(ctx.floorMs / DAY_MS)}d` };
}

/** The dir-binding factory — the registry entry. A probe fires
 *  (ok=true) only when every leg verifies: clean worktree, nothing
 *  unpushed, no open PR, and the idle floor satisfied — one table of
 *  legs, the first failure is the detail. */
export function archiveEligibleProbeFor(edges: ArchiveEligibleEdges): NamedProbe {
  return async (args, dir): Promise<ProbeResult> => {
    let floorMs: number;
    try {
      floorMs = parseIdleFloor(args?.minIdle);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    const ctx: LegContext = { edges, dir, floorMs };
    const legs = await Promise.all([
      livenessLeg(ctx),
      idleLeg(ctx),
      cleanLeg(ctx),
      unpushedLeg(ctx),
      prLeg(ctx),
    ]);
    const refusal = legs.find(leg => !leg.eligible);
    if (refusal !== undefined) {
      return { ok: false, detail: refusal.detail };
    }
    return {
      ok: true,
      detail: `idle ≥${Math.floor(floorMs / DAY_MS)}d, no active sessions, worktree clean, nothing unpushed, no open PR`,
    };
  };
}

/** The registry — closed on purpose (spec: unknown names fail their
 *  clause, so an engine that doesn't get this map can't silently
 *  approve a spec-drift guard). `guard test` and the hook emit paths
 *  both install it. */
export const GUARD_PROBES: Readonly<Record<string, NamedProbe>> = {
  'spec-drift': specDrift,
  'core-vendor': coreVendor,
  'archive-eligible': archiveEligibleProbeFor(defaultArchiveEligibleEdges()),
};
