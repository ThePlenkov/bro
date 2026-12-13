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
  /** The reporting app's identity as the host names it — absent when
   *  the host cannot attribute the report. The scoping key an
   *  app-pinned required check matches on before inheriting. */
  app?: string;
}

/** The PR-head evidence a tree-identical landed commit may inherit.
 *  Tree equality is the whole authorization: equal git trees mean the
 *  two commits carry byte-identical content, so a check result on the
 *  PR head is evidence about the exact landed content. */
export interface EvidenceInheritance {
  /** the PR head sha the host's ruleset evaluated */
  headSha: string;
  headTree?: string;
  landedTree?: string;
  /** checks reported on the PR head — read only after the trees match */
  checks?: EvidenceCheck[];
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
  /** Required-check name → the app/integration the host's ruleset pins
   *  that context to. Absent pins mean the ruleset accepts a report
   *  from any source — name-only matching, the host's own semantics.
   *  A pinned check never inherits a row another app (or no
   *  attributable app) reported: name-only matching could cross-inherit
   *  a same-named foreign run as proof of content the pinned check
   *  never evaluated (bro-3ski8). */
  requiredApps?: Readonly<Record<string, string>>;
  checks?: EvidenceCheck[];
  /** optional PR-head evidence for checks the landed commit never got */
  inherit?: EvidenceInheritance;
  /** why `checks` is undefined — carried into the report verbatim */
  error?: string;
}

/** A check row's status in the proof bundle. */
export type EvidenceCheckStatus = 'pass' | 'fail' | 'pending' | 'missing' | 'unknown';

/** Content-addressed inheritance provenance — the check ran on
 *  `prHeadSha`, and `treeSha` is the byte-identical tree both that head
 *  and `landedSha` carry. */
export interface TreeIdenticalProof {
  kind: 'tree-identical-inherit';
  prHeadSha: string;
  landedSha: string;
  treeSha: string;
}

export interface EvidenceCheckRow {
  name: string;
  status: EvidenceCheckStatus;
  /** the host's raw bucket — absent on a missing row */
  bucket?: string;
  /** the host's raw state — absent when the host gave none */
  state?: string;
  /** absent on direct commit evidence; set only on inherited rows */
  proof?: TreeIdenticalProof;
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

/** The one tree both commits carry — undefined unless the probe
 *  positively read the same non-empty tree sha twice. */
function sharedTree(inherit: EvidenceInheritance): string | undefined {
  const tree = inherit.landedTree;
  if (tree === undefined) return undefined;
  if (tree === '') return undefined;
  if (tree !== inherit.headTree) return undefined;
  return tree;
}

/** The head rows that may stand in for a missing required row — exact
 *  pass/fail buckets under the required name only. An app-pinned
 *  required check scopes the match to rows the pinned app itself
 *  reported: a same-named row from any other app, or one the host
 *  cannot attribute, is never the pinned check's proof. */
function inheritableRows(
  checks: EvidenceCheck[],
  name: string,
  pin: string | undefined
): EvidenceCheck[] {
  return checks.filter(c => {
    if (c.name !== name) return false;
    if (c.bucket !== 'pass' && c.bucket !== 'fail') return false;
    return pin === undefined || c.app === pin;
  });
}

/** Inherit one missing row from the PR head only when both commit
 *  objects name the same tree. Only settled rows are content proof: a
 *  pass can prove green, and a genuine failure can prove red, while
 *  pending, cancelled, skipped and unknown rows stay missing and keep
 *  the wait-then-unverifiable semantics. A present landed row — even
 *  pending, unknown or red — is the direct evidence and is never
 *  overridden. */
function inheritedRow(row: EvidenceCheckRow, obs: EvidenceObservation, landedSha: string) {
  const inherit = obs.inherit;
  if (row.status !== 'missing' || inherit === undefined) return row;
  const tree = sharedTree(inherit);
  if (tree === undefined) return row;
  if (inherit.checks === undefined) return row;
  // Aggregate only settled duplicate head rows: cancellation noise must
  // not mask a genuine exact-bucket failure, and pending/skipped runs
  // carry no content proof either way.
  const settled = inheritableRows(inherit.checks, row.name, obs.requiredApps?.[row.name]);
  if (settled.length === 0) return row;
  const head = rowFor(row.name, settled);
  return {
    ...head,
    proof: {
      kind: 'tree-identical-inherit' as const,
      prHeadSha: inherit.headSha,
      landedSha,
      treeSha: tree,
    },
  };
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
  const landedSha = obs.sha;
  const names =
    obs.required.length > 0 ? [...new Set(obs.required)] : [...new Set(checks.map(c => c.name))];
  const rows = names.map(n => inheritedRow(rowFor(n, checks), obs, landedSha));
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
