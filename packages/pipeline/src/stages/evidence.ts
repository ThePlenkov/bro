/**
 * The `evidence` stage engine (specs/BRO-21-ship.spec.md §Evidence
 * contract, slice S1) — post-merge proof that a landed change is green
 * on the branch it landed on. The ship molecule's `evidence` stage
 * declares `engine = "evidence"` with verdicts `proven|red|unverifiable`.
 *
 *   proven        every required check succeeded on the first commit
 *                 that contains the merged sha (the merge, squash or
 *                 queue commit the host reports)
 *   red           a required check failed or was cancelled there
 *   unverifiable  the proof cannot be read: no merged sha, a host that
 *                 cannot report commit checks, a required check that
 *                 never reported, a skipped required check, or a check
 *                 still pending when the wait budget ran out
 *
 * Unknown is never green (R9): every branch that is not a positive
 * read of a passing check lands on `pending` (still waiting) or
 * `unverifiable` — never on `proven`.
 *
 * The evaluator is pure and shared: the stage handler below binds it to
 * the runner's `evidence` slot, and `bro ship <PR>`'s fast path drives
 * the same evaluator in its bounded wait. The host surface is injected
 * (`probe`), so the stage never sees a vendor type.
 */
import type { MaybePromise } from '@broject/core';
import type { EngineHandler, EngineOutcome, StageCall } from '../runner.ts';

/** The stage's declared verdicts — the formula's enum. */
export const EVIDENCE_VERDICTS = ['proven', 'red', 'unverifiable'] as const;
export type EvidenceVerdict = (typeof EVIDENCE_VERDICTS)[number];

/** One check as the host reports it on a commit — the ReviewFacade's
 *  CheckInfo shape (`bucket`: pass | fail | pending | skipping | cancel). */
export interface EvidenceCheck {
  name: string;
  bucket: string;
  state?: string;
}

/** What the probe read about the landed commit. `checks: undefined`
 *  means the host could not answer (unsupported or unreachable) — a
 *  different fact from an empty list (nothing reported yet). */
export interface EvidenceObservation {
  /** the branch the merge landed on */
  branch?: string;
  /** the first commit on that branch containing the merged sha */
  sha?: string;
  /** required check names for the branch — empty: every check the
   *  commit reports is treated as required */
  required: string[];
  checks?: EvidenceCheck[];
  /** why `checks` is undefined — carried into the report verbatim */
  error?: string;
}

/** A check row's status in the proof bundle. */
export type EvidenceCheckStatus = 'pass' | 'fail' | 'pending' | 'missing' | 'unknown';

export interface EvidenceCheckRow {
  name: string;
  status: EvidenceCheckStatus;
  /** the host's raw bucket — absent on a missing row */
  bucket?: string;
  /** the host's raw state — absent when the host gave none */
  state?: string;
}

export interface EvidenceReport {
  /** 'pending' only before the wait budget ran out */
  verdict: EvidenceVerdict | 'pending';
  branch?: string;
  sha?: string;
  rows: EvidenceCheckRow[];
  reasons: string[];
}

export interface EvaluateOptions {
  /** the wait budget is spent — a pending read becomes unverifiable */
  final?: boolean;
}

/** Host bucket → row status. Anything unlisted is unknown (R9). */
const BUCKET_STATUS = new Map<string, EvidenceCheckStatus>([
  ['pass', 'pass'],
  ['fail', 'fail'],
  ['cancel', 'fail'],
  ['pending', 'pending'],
  // a skipped required check ran nothing — no proof either way
  ['skipping', 'unknown'],
]);

/** Worst-wins rank when one name reports several runs. */
const STATUS_RANK = new Map<EvidenceCheckStatus, number>([
  ['fail', 4],
  ['unknown', 3],
  ['pending', 2],
  ['missing', 1],
  ['pass', 0],
]);

const rank = (s: EvidenceCheckStatus): number => STATUS_RANK.get(s) ?? 0;

function toRow(name: string, c: EvidenceCheck): EvidenceCheckRow {
  const row: EvidenceCheckRow = {
    name,
    status: BUCKET_STATUS.get(c.bucket) ?? 'unknown',
    bucket: c.bucket,
  };
  if (c.state !== undefined) row.state = c.state;
  return row;
}

/** One required name → its row; several runs → the worst one. */
function rowFor(name: string, checks: EvidenceCheck[]): EvidenceCheckRow {
  const rows = checks.filter(c => c.name === name).map(c => toRow(name, c));
  const missing: EvidenceCheckRow = { name, status: 'missing' };
  return rows.reduce(
    (worst, r) => (rank(r.status) > rank(worst.status) ? r : worst),
    rows[0] ?? missing
  );
}

const reasonFor = (r: EvidenceCheckRow): string =>
  r.status === 'missing' ? `${r.name}: never reported` : `${r.name}: ${r.bucket ?? r.status}`;

/** Row statuses → verdict, worst first; a pending/missing read waits
 *  until the budget is spent, then reads unverifiable. */
function verdictFor(rows: EvidenceCheckRow[], final: boolean): EvidenceReport['verdict'] {
  const has = (s: EvidenceCheckStatus): boolean => rows.some(r => r.status === s);
  if (has('fail')) return 'red';
  if (has('unknown')) return 'unverifiable';
  if (has('pending') || has('missing') || rows.length === 0) {
    return final ? 'unverifiable' : 'pending';
  }
  return 'proven';
}

function base(obs: EvidenceObservation): Pick<EvidenceReport, 'branch' | 'sha'> {
  const out: Pick<EvidenceReport, 'branch' | 'sha'> = {};
  if (obs.branch !== undefined) out.branch = obs.branch;
  if (obs.sha !== undefined && obs.sha !== '') out.sha = obs.sha;
  return out;
}

/** The pure evaluator — one observation → the evidence report. */
export function evaluateEvidence(
  obs: EvidenceObservation,
  opts: EvaluateOptions = {}
): EvidenceReport {
  if (obs.sha === undefined || obs.sha === '') {
    return { ...base(obs), verdict: 'unverifiable', rows: [], reasons: ['no merged sha'] };
  }
  if (obs.checks === undefined) {
    const why = obs.error ?? 'host cannot report commit checks';
    return { ...base(obs), verdict: 'unverifiable', rows: [], reasons: [why] };
  }
  const checks = obs.checks;
  const names =
    obs.required.length > 0 ? [...new Set(obs.required)] : [...new Set(checks.map(c => c.name))];
  const rows = names.map(n => rowFor(n, checks));
  const verdict = verdictFor(rows, opts.final === true);
  const reasons = rows.filter(r => r.status !== 'pass').map(reasonFor);
  if (rows.length === 0) reasons.push(`no checks reported on ${obs.sha}`);
  return { ...base(obs), verdict, rows, reasons };
}

export interface EvidenceDeps {
  /** Read the landed commit's checks — `undefined` when the run names
   *  no landed PR the probe can resolve. */
  probe(call: StageCall): MaybePromise<EvidenceObservation | undefined>;
  /** The wait-budget policy — true once a pending read must settle as
   *  unverifiable. Absent: pending re-parks until a wake re-asks. */
  final?(call: StageCall): MaybePromise<boolean>;
}

async function settle(call: StageCall, deps: EvidenceDeps): Promise<EngineOutcome> {
  const obs = await deps.probe(call);
  const final = deps.final === undefined ? false : await deps.final(call);
  const report: EvidenceReport =
    obs === undefined
      ? { verdict: 'unverifiable', rows: [], reasons: ['no landed PR to prove'] }
      : evaluateEvidence(obs, { final });
  if (report.verdict === 'pending') return 'pending';
  return { verdict: report.verdict, payload: report };
}

/** The evidence stage as an EngineHandler for the runner's `evidence`
 *  slot — invoke and recheck share one read-only probe. */
export function evidenceStage(deps: EvidenceDeps): EngineHandler {
  return {
    invoke: (call: StageCall): Promise<EngineOutcome> => settle(call, deps),
    recheck: (call: StageCall): Promise<EngineOutcome> => settle(call, deps),
  };
}
