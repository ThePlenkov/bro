/**
 * `bro ship` run store (specs/BRO-21-ship.spec.md §Evidence contract) —
 * `<git-common>/bro/ship/<run>/` holds the run record (`run.json`) and
 * the proof bundle (`evidence.json`). Linked worktrees share the plane;
 * nothing lands in git.
 *
 * Ownership: a run id is content-addressed over (repo, pr, start, pid)
 * and its dir is claimed with a non-recursive mkdir — a second writer
 * on the same id fails loud instead of interleaving. Every write is
 * tmp + rename, so a reader never sees half a record.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitCommonDir } from '@broject/core';
import type { EvidenceCheckRow, EvidenceVerdict } from '@broject/pipeline';

export const SHIP_SCHEMA = 1;

/** The stage table — the spec's molecule order. S1 wires `merge` (the
 *  PR fast path's entry) and `evidence`; later slices slot their
 *  stages in ahead of `merge` without touching the runner. */
export const SHIP_STAGES = ['merge', 'evidence'] as const;
export type ShipStage = (typeof SHIP_STAGES)[number];

/** A run's terminal reading — the evidence verdicts plus `parked` (a
 *  stage stopped before evidence could run) and `abandoned` (S7 —
 *  `bro ship abandon` compensated it). */
export type ShipVerdict = EvidenceVerdict | 'parked' | 'abandoned';

export interface ShipStageRecord {
  stage: ShipStage;
  status: 'done' | 'parked';
  verdict?: string;
  at: string;
  reasons?: string[];
}

export interface ShipRun {
  schema: typeof SHIP_SCHEMA;
  run: string;
  target: { repo: string; pr: number; link: string };
  entry: ShipStage;
  startedAt: string;
  updatedAt: string;
  /** the stage the run is on, or ended on */
  stage: ShipStage;
  verdict: ShipVerdict | 'running';
  stages: ShipStageRecord[];
  /** absolute path of evidence.json — set once the bundle is written */
  bundle?: string;
}

/** The final act gate snapshot — the gate's own lines, verbatim. */
export interface GateSnapshot {
  lines: string[];
  capturedAt: string;
}

export interface VerifyRow {
  ac: string;
  verdict: EvidenceVerdict;
  proof: { kind: string; ref: string };
}

export interface SliceEvidence {
  /** markdown PR link — never a bare #N */
  pr: string;
  repo: string;
  number: number;
  mergedSha?: string;
  branch?: string;
  gate: GateSnapshot | null;
  checks: {
    sha?: string;
    rows: EvidenceCheckRow[];
    reasons: string[];
    checkedAt: string;
    timeoutMin: number;
    polls: number;
  };
  verify: VerifyRow[];
}

export interface EvidenceBundle {
  schema: typeof SHIP_SCHEMA;
  run: string;
  verdict: EvidenceVerdict;
  generatedAt: string;
  slices: SliceEvidence[];
}

/** Path-safe run ids — the pipeline journal's token rule. */
export const SHIP_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;

/** `<git-common>/bro/ship/` — null outside a git repo. */
export function shipRoot(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'ship');
}

/** Content-addressed run id over the canonical (JSON) tuple — never a
 *  bare concat. The PR number leads so `ls` stays readable. */
export function mintShipRunId(
  seed: Pick<ShipRun, 'startedAt'> & Pick<ShipRun['target'], 'repo' | 'pr'>
): string {
  const key = JSON.stringify([seed.repo, seed.pr, seed.startedAt, process.pid]);
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 12);
  return `ship-${seed.pr}-${digest}`;
}

/** One run's address: the ship root plus its (validated) run id. */
export interface RunRef {
  root: string;
  run: string;
}

/** The character rule plus the exact-dot exclusion — `.`/`..` are in the
 *  alphabet but cannot be directory names inside the run root. */
export function isShipRunId(run: string): boolean {
  return SHIP_RUN_ID_RE.test(run) && run !== '.' && run !== '..';
}

export function assertRunId(run: string): void {
  if (!isShipRunId(run)) {
    throw new Error(`ship: unsafe run id ${JSON.stringify(run)}`);
  }
}

/** Claim the run's dir — a non-recursive mkdir fails on an existing
 *  dir, so two writers never share one run. */
export function claimRunDir(ref: RunRef): string {
  assertRunId(ref.run);
  mkdirSync(ref.root, { recursive: true });
  const dir = join(ref.root, ref.run);
  mkdirSync(dir);
  return dir;
}

/** tmp + rename — a reader sees the old record or the new one. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

type FieldGuard = readonly [field: string, ok: (v: unknown) => boolean];

const isStr = (v: unknown): boolean => typeof v === 'string';
const isTime = (v: unknown): boolean => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const isTarget = (v: unknown): boolean => isObj(v) && typeof v.link === 'string';
const isStageList = (v: unknown): boolean =>
  Array.isArray(v) && v.every(s => isObj(s) && typeof s.stage === 'string');

const RUN_FIELDS: readonly FieldGuard[] = [
  ['run', isStr],
  ['startedAt', isTime],
  ['verdict', isStr],
  ['stage', isStr],
  ['target', isTarget],
  ['stages', isStageList],
];

const BUNDLE_FIELDS: readonly FieldGuard[] = [
  ['run', isStr],
  ['verdict', isStr],
  ['slices', Array.isArray],
];

/** A current-schema record whose every guarded field checks out. */
function guarded(raw: unknown, fields: readonly FieldGuard[]): boolean {
  if (!isObj(raw) || raw.schema !== SHIP_SCHEMA) return false;
  return fields.every(([field, ok]) => ok(raw[field]));
}

/** Boundary check for run.json — a record this version cannot read is
 *  reported, never half-trusted. */
export function parseShipRun(raw: unknown): ShipRun | null {
  return guarded(raw, RUN_FIELDS) ? (raw as ShipRun) : null;
}

/** Boundary check for evidence.json. */
export function parseEvidenceBundle(raw: unknown): EvidenceBundle | null {
  return guarded(raw, BUNDLE_FIELDS) ? (raw as EvidenceBundle) : null;
}

/** S7 — `bro ship abandon`'s record: `<run>/abandon.json` always, and
 *  the stored fast-path run (when `stored`) re-read flips to
 *  `abandoned`. The run id is proven safe before any path is built. */
export function recordShipAbandon(
  ref: RunRef,
  record: Readonly<Record<string, unknown>> & { at: string },
  stored: boolean
): void {
  assertRunId(ref.run);
  const dir = join(ref.root, ref.run);
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, 'abandon.json'), record);
  if (!stored) return;
  const read = readShipRun(ref);
  if (read?.ok === true) {
    const run = { ...read.run, verdict: 'abandoned', updatedAt: record.at };
    writeJsonAtomic(join(dir, 'run.json'), run);
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

export type RunRead = { ok: true; run: ShipRun } | { ok: false; run: string; error: string };

/** One run's record — an absent dir reads `undefined`; an unreadable
 *  record is an error row, not absence. */
export function readShipRun(ref: RunRef): RunRead | undefined {
  const { root, run } = ref;
  assertRunId(run);
  let raw: unknown;
  try {
    raw = readJson(join(root, run, 'run.json'));
  } catch (err) {
    if (isObj(err) && err.code === 'ENOENT') return undefined;
    return { ok: false, run, error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = parseShipRun(raw);
  return parsed === null
    ? { ok: false, run, error: 'unrecognized run.json' }
    : { ok: true, run: parsed };
}

export function readEvidenceBundle(ref: RunRef): EvidenceBundle | null {
  assertRunId(ref.run);
  try {
    return parseEvidenceBundle(readJson(join(ref.root, ref.run, 'evidence.json')));
  } catch {
    return null;
  }
}

/** Every run under the root, newest first by the PARSED start time. */
export function listShipRuns(root: string): RunRead[] {
  let names: string[];
  try {
    names = readdirSync(root).filter(n => isShipRunId(n));
  } catch (err) {
    if (isObj(err) && err.code === 'ENOENT') return [];
    throw err;
  }
  const reads = names.flatMap(n => {
    const r = readShipRun({ root, run: n });
    return r === undefined ? [] : [r];
  });
  const startOf = (r: RunRead): number => (r.ok ? Date.parse(r.run.startedAt) : 0);
  return reads.sort((a, b) => startOf(b) - startOf(a));
}
