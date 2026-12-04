/**
 * Ship evidence with the red-branch asks (specs/BRO-21-ship.spec.md
 * §Failure and compensation, S7). Wraps {@link evidenceStage}:
 *
 * - `red` never reports shipped. It files one P0 `regression` bead
 *   (`ship:<run>`, idempotent over the run and the landed sha) and asks
 *   fix-forward (default) · revert PR through the same pipeline · judge.
 * - The answer settles as its own verdict — `fix-forward` keeps the
 *   regression bead as the work; `revert` files a P0 revert bead the
 *   pipeline ships like any other change. Nothing is pushed to main
 *   directly, and reverting merged code is always asked (interview 5).
 *
 * Orchestrated runs park on the question; the `bro review drive` tick's
 * pipeline wake pass resumes them once `bro pipeline answer` lands.
 */
import { createHash } from 'node:crypto';
import type { TaskStore } from '@broject/core';
import { RUN_ID_RE } from '../journal.ts';
import { askQuestion, type Question } from '../questions.ts';
import type {
  EngineAlert,
  EngineFn,
  EngineHandler,
  EngineOutcome,
  EngineResult,
  StageCall,
} from '../runner.ts';
import { type AskedAnswer, type AskedDeps, priorQuestions, settleQuestions } from './asked.ts';
import {
  EVIDENCE_VERDICTS,
  type EvidenceDeps,
  type EvidenceReport,
  evidenceStage,
} from './evidence.ts';
import { shipRunLabel } from './incept.ts';

export const FIX_FORWARD = 'fix-forward';
export const REVERT = 'revert';
/** The question id a red default branch asks under. */
export const REGRESSION_QUESTION = 'evidence-red';

/** Evidence's verdicts plus the two answers to a red ask. */
export const SHIP_EVIDENCE_VERDICTS = [...EVIDENCE_VERDICTS, FIX_FORWARD, REVERT] as const;
export type ShipEvidenceVerdict = (typeof SHIP_EVIDENCE_VERDICTS)[number];

export interface RegressionPayload extends EvidenceReport {
  /** the P0 regression bead filed for the red read */
  regression: string;
  questions?: Question[];
  decision?: AskedAnswer;
  /** the revert bead — set on a `revert` answer */
  revert?: string;
}

export type RegressionTasks = Pick<TaskStore, 'list' | 'create'>;

export interface ShipEvidenceDeps extends EvidenceDeps, AskedDeps {
  /** where regression and revert beads are filed */
  tasks: (call: StageCall) => RegressionTasks;
}

export class RegressionError extends Error {
  constructor(message: string) {
    super(`evidence: ${message}`);
    this.name = 'RegressionError';
  }
}

const hash12 = (parts: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);

/** Idempotence label of the regression bead — the canonical (run, sha)
 *  tuple hashed, never a bare concat. */
export const regressionLabel = (run: string, sha: string | undefined): string =>
  `regression:${hash12([run, sha ?? ''])}`;
export const revertLabel = (run: string, sha: string | undefined): string =>
  `revert:${hash12([run, sha ?? ''])}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isAlert = (v: unknown): v is EngineAlert => isRecord(v) && typeof v.alert === 'string';

function runLabel(call: StageCall): string {
  if (!RUN_ID_RE.test(call.runId)) {
    throw new RegressionError(`run id ${JSON.stringify(call.runId)} is not label-safe`);
  }
  return shipRunLabel(call.runId);
}

/** File once, find after — the label carries the identity. */
function fileOnce(
  tasks: RegressionTasks,
  key: string,
  input: Parameters<TaskStore['create']>[0]
): string {
  const prior = tasks.list({ labels: [key], all: true }).find(r => (r.labels ?? []).includes(key));
  return prior?.id ?? tasks.create({ ...input, labels: [...(input.labels ?? []), key] }).id;
}

const at = (r: EvidenceReport): string =>
  `${r.branch ?? 'the default branch'} @ ${r.sha ?? 'unknown sha'}`;

function regressionBead(deps: ShipEvidenceDeps, call: StageCall, r: EvidenceReport): string {
  return fileOnce(deps.tasks(call), regressionLabel(call.runId, r.sha), {
    title: `Regression: ${at(r)} red after ship ${call.runId}`,
    description: [
      `Ship run ${call.runId} landed and the required checks went red on ${at(r)}.`,
      `Failing: ${r.reasons.join('; ') || 'see the evidence bundle'}.`,
      'The run never reports shipped while this is open; nothing is pushed to main directly.',
    ].join('\n\n'),
    type: 'bug',
    priority: 0,
    labels: [runLabel(call), 'regression'],
  });
}

function revertBead(deps: ShipEvidenceDeps, call: StageCall, p: RegressionPayload): string {
  return fileOnce(deps.tasks(call), revertLabel(call.runId, p.sha), {
    title: `Revert ship ${call.runId} (${at(p)})`,
    description: [
      `The customer chose to revert ship run ${call.runId} after ${at(p)} went red (regression ${p.regression}).`,
      'Open the revert PR through the same pipeline — review, merge gate and evidence apply; it is never pushed to main directly.',
    ].join('\n\n'),
    type: 'bug',
    priority: 0,
    labels: [runLabel(call), 'revert'],
    deps: [`related:${p.regression}`],
  });
}

function redQuestion(call: StageCall, r: EvidenceReport, regression: string): Question {
  return askQuestion({
    id: REGRESSION_QUESTION,
    stage: call.stage.name,
    prompt: `${at(r)} is red after this ship (regression ${regression}). How should it be fixed?`,
    options: [
      {
        id: FIX_FORWARD,
        label: 'fix forward',
        consequence: 'the P0 regression bead is the next work; the merged change stays',
      },
      {
        id: REVERT,
        label: 'revert',
        consequence: 'a P0 revert bead ships a revert PR through the same pipeline',
      },
    ],
    default: FIX_FORWARD,
  });
}

/** The prior red ask this stage journaled, when one is outstanding. */
/** Each check a prior payload must pass to still be an open red ask. */
const OPEN_RED: readonly ((p: Record<string, unknown>) => boolean)[] = [
  p => p.verdict === 'red',
  p => typeof p.regression === 'string',
  p => Array.isArray(p.questions) && p.questions.length > 0,
];

function outstanding(call: StageCall): RegressionPayload | undefined {
  const p = call.ctx[call.stage.name];
  if (!isRecord(p)) return undefined;
  return OPEN_RED.every(ok => ok(p)) ? (p as unknown as RegressionPayload) : undefined;
}

/** The outcome's verdict — undefined for a bare outcome without one. */
const verdictOf = (out: EngineOutcome): unknown =>
  typeof out === 'object' && 'verdict' in out ? out.verdict : undefined;

async function firstRead(
  deps: ShipEvidenceDeps,
  call: StageCall,
  read: EngineFn
): Promise<EngineOutcome> {
  const out = await read(call);
  if (verdictOf(out) !== 'red') return out;
  const report = (out as EngineResult).payload as EvidenceReport;
  const regression = regressionBead(deps, call, report);
  const payload: RegressionPayload = {
    ...report,
    regression,
    questions: [redQuestion(call, report, regression)],
  };
  return { verdict: 'red', payload };
}

function decided(
  deps: ShipEvidenceDeps,
  call: StageCall,
  prior: RegressionPayload,
  a: AskedAnswer
): EngineOutcome {
  const { questions: _asked, ...rest } = prior;
  if (a.option === REVERT) {
    return {
      verdict: REVERT,
      payload: { ...rest, decision: a, revert: revertBead(deps, call, prior) },
    };
  }
  return { verdict: FIX_FORWARD, payload: { ...rest, decision: a } };
}

async function prove(
  deps: ShipEvidenceDeps,
  call: StageCall,
  read: EngineFn
): Promise<EngineOutcome> {
  const prior = outstanding(call);
  if (prior === undefined) return firstRead(deps, call, read);
  const round = await settleQuestions(deps, call, priorQuestions(prior.questions), prior);
  if (isAlert(round)) return round;
  const answer = round.answered.find(a => a.question === REGRESSION_QUESTION);
  if (answer === undefined) return { verdict: 'red', payload: { ...prior, questions: round.open } };
  return decided(deps, call, prior, answer);
}

/** The ship evidence stage — evidence plus the red asks, for the
 *  runner's `evidence` slot. */
export function shipEvidenceStage(deps: ShipEvidenceDeps): EngineHandler {
  // evidence's invoke and recheck are the same read-only probe
  const read = evidenceStage(deps).invoke;
  return {
    invoke: call => prove(deps, call, read),
    recheck: call => prove(deps, call, read),
  };
}
