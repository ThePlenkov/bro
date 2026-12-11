/**
 * Named probes the cli registers into the guard engine — the closed
 * registry's concrete entries (spec: specs/sessions/bro-nkn6.md). A
 * probe is an argv-git/file read bounded to its own work; every failure
 * mode is `{ ok: false, detail }` — a predicate that can't verify
 * doesn't assert (and the detail is what `bro guard test` shows).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  loadConfig,
  specStore,
  tasksStoreAsync,
  type SpecStore,
  type TaskRow,
  type TaskStoreAsync,
} from '@broject/core';
import { readdirSync as readdirSyncFs, statSync as statSyncFs } from 'node:fs';
import { join as joinPath } from 'node:path';
import {
  gitTry as gitTryCore,
  GIT_SYNC_PROBE_TIMEOUT_MS as PROBE_TIMEOUT_MS,
  gitCommonDir as gitCommonDirCore,
} from '@broject/core';
import type { NamedProbe, ProbeResult } from '@broject/guard';
import { defaultGitEdges } from './commands/archive.ts';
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
  gitClean(cwd: string): boolean | undefined;
  hasUnpushed(cwd: string): boolean | undefined;
  openPr(cwd: string, branch: string): number | null | undefined;
  /** Current branch — undefined when unverifiable (detached, no git). */
  branch(cwd: string): string | undefined;
  /** Epoch-ms mtimes of the worktree project's session journals —
   *  the idle clock. Unverifiable/absent is an empty list (no activity
   *  evidence → the floor passes; the git legs carry the safety). */
  journalMtimes(cwd: string): number[];
  now(): number;
}

const DAY_MS = 86_400_000;

/** Parse the `<N>d` age floor — same spelling `bro agents prune
 *  --older-than` uses. Invalid input fails loud: a restriction that
 *  silently drops becomes a no-op. */
export function parseIdleFloor(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string') {
    throw new Error(`archive-eligible args.minIdle must be "<N>d", got ${typeof raw}`);
  }
  const m = /^(\d+)d$/.exec(raw);
  if (m === null) {
    throw new Error(`archive-eligible args.minIdle must be "<N>d", got "${raw}"`);
  }
  return Number(m[1]) * DAY_MS;
}

/** The production edges — the archive command's own git probes plus
 *  the journal scan; injected in tests. */
export function defaultArchiveEligibleEdges(): ArchiveEligibleEdges {
  // the archive command module owns the git-edge wiring — the probe
  // composes it rather than reimplementing a single probe leg
  return {
    gitClean(cwd) {
      return archiveEdgesLazy().gitClean(cwd);
    },
    hasUnpushed(cwd) {
      return archiveEdgesLazy().hasUnpushed(cwd);
    },
    openPr(cwd, branch) {
      return archiveEdgesLazy().openPr(cwd, branch);
    },
    branch(cwd) {
      return archiveEdgesLazy().branch(cwd);
    },
    journalMtimes(cwd) {
      return archiveEdgesLazy().journalMtimes(cwd);
    },
    now: () => Date.now(),
  };
}

/** One journal entry's mtime — a vanished file carries no activity
 *  evidence (the journal is append-only and concurrently written). */
function journalMtime(dir: string, name: string): number | undefined {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- joins the journal root with one readdir entry filtered to the .events.jsonl suffix
    return statSyncFs(joinPath(dir, name)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** The newest-activity clock the minIdle floor reads: mtimes of the
 *  project's bro event journals. Every failure mode is an empty list —
 *  no evidence of activity; the git legs carry the safety. */
function scanJournalMtimes(cwd: string): number[] {
  try {
    const common = gitCommonDirCore(cwd, PROBE_TIMEOUT_MS);
    if (common === null) return [];
    const dir = joinPath(common, 'bro', 'agents');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the git-common-derived bro/agents journal root, never caller input
    return readdirSyncFs(dir)
      .filter(name => name.endsWith('.events.jsonl'))
      .map(name => journalMtime(dir, name))
      .filter((mtime): mtime is number => mtime !== undefined);
  } catch {
    return [];
  }
}

/** Production edge implementations — the archive command's own git
 *  wiring plus the journal scan over the shared events dir. */
function archiveEdgesLazy(): ArchiveEligibleEdges {
  const git = defaultGitEdges();
  // arrow closures, not method extraction — an unbound method reference
  // drops the receiver and linters (correctly) cannot prove the body
  // never touches `this`
  return {
    gitClean: cwd => git.gitClean(cwd),
    hasUnpushed: cwd => git.hasUnpushed(cwd),
    openPr: (cwd, branch) => git.openPr(cwd, branch),
    branch(cwd) {
      const r = gitTryProbe(['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD']);
      return r === undefined || r === 'HEAD' ? undefined : r;
    },
    journalMtimes: scanJournalMtimes,
    now: () => Date.now(),
  };
}

/** One bounded git probe — undefined when the read fails. */
function gitTryProbe(args: string[]): string | undefined {
  const r = gitTryCore(args, PROBE_TIMEOUT_MS);
  return r.code === 0 ? r.out.trim() : undefined;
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

function cleanLeg(ctx: LegContext): EligibilityLeg {
  const clean = ctx.edges.gitClean(ctx.dir);
  if (clean === true) return { eligible: true, detail: 'worktree clean' };
  return {
    eligible: false,
    detail: clean === undefined ? 'worktree cleanliness unverifiable' : 'worktree dirty',
  };
}

function unpushedLeg(ctx: LegContext): EligibilityLeg {
  return ctx.edges.hasUnpushed(ctx.dir) === false
    ? { eligible: true, detail: 'nothing unpushed' }
    : { eligible: false, detail: 'unpushed commits or no upstream' };
}

function prLeg(ctx: LegContext): EligibilityLeg {
  const branch = ctx.edges.branch(ctx.dir);
  if (branch === undefined) {
    return { eligible: false, detail: 'branch unverifiable' };
  }
  const pr = ctx.edges.openPr(ctx.dir, branch);
  if (pr === null) return { eligible: true, detail: 'no open PR' };
  return {
    eligible: false,
    detail: pr === undefined ? 'review host unreachable — unverifiable' : `open PR #${pr}`,
  };
}

function idleLeg(ctx: LegContext): EligibilityLeg {
  const newest = ctx.edges.journalMtimes(ctx.dir).reduce((a, b) => Math.max(a, b), 0);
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
  return (args, dir): ProbeResult => {
    let floorMs: number;
    try {
      floorMs = parseIdleFloor(args?.minIdle);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    const ctx: LegContext = { edges, dir, floorMs };
    const legs = [idleLeg(ctx), cleanLeg(ctx), unpushedLeg(ctx), prLeg(ctx)];
    const refusal = legs.find(leg => !leg.eligible);
    if (refusal !== undefined) {
      return { ok: false, detail: refusal.detail };
    }
    return {
      ok: true,
      detail: `idle ≥${Math.floor(floorMs / DAY_MS)}d, worktree clean, nothing unpushed, no open PR`,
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
