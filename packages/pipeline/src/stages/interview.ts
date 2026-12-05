/**
 * The `interview` stage engine (specs/BRO-21-ship.spec.md §Interview
 * contract, slice S3) — the Definition-of-Ready gate an underspecified
 * intent passes before a spec is drafted. The ship molecule's
 * `interview` stage declares `engine = "interview"` with verdicts
 * `ready|questions|declined`:
 *
 *   ready      the intent names an observable outcome, an acceptance
 *              signal and a scope boundary — each supplied by the
 *              intent, the repo, or a customer answer
 *   questions  a DoR element neither the intent nor the repo supplies —
 *              the run parks with one question per missing element
 *   declined   the intent is out of bounds — the run closes with
 *              feedback and nothing is created
 *
 * R4 is structural here: the only questions this engine can emit are
 * the three DoR elements (MUST-ask case 1), one question each, and
 * only for an element the assessment reports MISSING. An element the
 * repo answers is recorded with `source: "repo"` and never asked; the
 * engine has no channel to ask about CLI-owned mechanics at all. The
 * judgment itself is the `assess` seam — the engine owns the contract
 * around it, and a malformed assessment fails loud.
 */
import type { MaybePromise } from '@broject/core';
import { askQuestion, type Question, type QuestionOption } from '../questions.ts';
import type {
  EngineAlert,
  EngineHandler,
  EngineOutcome,
  EngineResult,
  StageCall,
} from '../runner.ts';
import {
  type AskedAnswer,
  type AskedDeps,
  priorAnswers,
  priorQuestions,
  settleQuestions,
} from './asked.ts';

/** The stage's declared verdicts — the formula's enum. */
export const INTERVIEW_VERDICTS = ['ready', 'questions', 'declined'] as const;
export type InterviewVerdict = (typeof INTERVIEW_VERDICTS)[number];

/** The Definition-of-Ready elements (§Interview case 1). */
export const DOR_ELEMENTS = ['outcome', 'acceptance', 'scope'] as const;
export type DorElement = (typeof DOR_ELEMENTS)[number];

/** Where a supplied DoR element came from — `repo` is the R4 proof
 *  that a repo-answerable fact was looked up, not asked. */
export const DOR_SOURCES = ['intent', 'repo', 'answer'] as const;
export type DorSource = (typeof DOR_SOURCES)[number];

/** One DoR element as the assessment read it. */
export type DorRead =
  | { status: 'supplied'; source: DorSource; value: string }
  | {
      status: 'missing';
      prompt: string;
      options: QuestionOption[];
      default?: string;
    };

/** The `assess` seam's judgment over the intent + answers so far. */
export type InterviewAssessment =
  | { verdict: 'assessed'; dor: Record<DorElement, DorRead> }
  | { verdict: 'declined'; feedback: string };

/** What the assessment reads. */
export interface InterviewInput {
  intent: string;
  /** every settled DoR answer so far — the customer's or the judge's */
  answers: AskedAnswer[];
}

export interface InterviewDeps extends AskedDeps {
  assess: (call: StageCall, input: InterviewInput) => MaybePromise<InterviewAssessment>;
}

/** A supplied element as journaled — the spec author reads these. */
export interface DorValue {
  source: DorSource;
  value: string;
}

/** The journaled payload; flat-merged into ctx, so `dor` and
 *  `answers` reach the spec stage. */
export interface InterviewPayload {
  verdict: InterviewVerdict;
  intent?: string;
  dor?: Partial<Record<DorElement, DorValue>>;
  answers?: AskedAnswer[];
  questions?: Question[];
  feedback?: string;
}

export class InterviewError extends Error {
  constructor(message: string) {
    super(`interview: ${message}`);
    this.name = 'InterviewError';
  }
}

/** The DoR question id for an element — one question per element. */
export const dorQuestionId = (e: DorElement): string => `dor-${e}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** The intent the run was seeded with — `bro ship "<intent>"`. */
function intentOf(call: StageCall): string {
  const intent = call.ctx.intent;
  if (!nonEmpty(intent)) {
    throw new InterviewError('the run carries no intent — seed ctx.intent');
  }
  return intent;
}

/** This stage's own earlier payload (a parked round) — journaled
 *  questions and answers, re-validated. */
function priorRound(call: StageCall): {
  questions: Question[];
  answers: AskedAnswer[];
} {
  const prior = call.ctx[call.stage.name];
  if (!isRecord(prior)) return { questions: [], answers: [] };
  return {
    questions: priorQuestions(prior.questions),
    answers: priorAnswers(prior.answers),
  };
}

const DOR_SOURCE_SET = new Set<string>(DOR_SOURCES);

/** A supplied read must name its source; `answer` must point at a
 *  settled answer for that element. */
function suppliedIssue(
  e: DorElement,
  r: Record<string, unknown>,
  answered: Set<string>
): string | undefined {
  if (typeof r.source !== 'string' || !DOR_SOURCE_SET.has(r.source)) {
    return `${e}: source must be ${DOR_SOURCES.join('|')}`;
  }
  if (!nonEmpty(r.value)) return `${e}: a supplied element needs its value`;
  if (r.source === 'answer' && !answered.has(dorQuestionId(e))) {
    return `${e}: source "answer" but ${dorQuestionId(e)} was never answered`;
  }
  return undefined;
}

/** A missing element must carry the question's prompt; it may not
 *  re-ask an element the customer already settled (R4 — never ask
 *  what is answered). */
function missingIssue(
  e: DorElement,
  r: Record<string, unknown>,
  answered: Set<string>
): string | undefined {
  if (answered.has(dorQuestionId(e))) return `${e}: already answered — re-asking violates R4`;
  return nonEmpty(r.prompt) && Array.isArray(r.options)
    ? undefined
    : `${e}: a missing element needs prompt + options`;
}

function readIssue(e: DorElement, r: unknown, answered: Set<string>): string | undefined {
  if (!isRecord(r)) return `${e}: no read`;
  if (r.status === 'supplied') return suppliedIssue(e, r, answered);
  if (r.status === 'missing') return missingIssue(e, r, answered);
  return `${e}: status must be supplied|missing`;
}

const isDeclined = (raw: unknown): raw is Record<string, unknown> =>
  isRecord(raw) && raw.verdict === 'declined';
const isAssessed = (raw: unknown): raw is { verdict: 'assessed'; dor: Record<string, unknown> } =>
  isRecord(raw) && raw.verdict === 'assessed' && isRecord(raw.dor);
const DOR_ELEMENT_SET = new Set<string>(DOR_ELEMENTS);

function declinedOf(raw: Record<string, unknown>): InterviewAssessment {
  if (!nonEmpty(raw.feedback)) throw new InterviewError('declined needs feedback');
  return raw as InterviewAssessment;
}

function dorIssues(dor: Record<string, unknown>, answers: readonly AskedAnswer[]): string[] {
  const answered = new Set(answers.map(a => a.question));
  const stray = Object.keys(dor).filter(k => !DOR_ELEMENT_SET.has(k));
  return [
    ...stray.map(k => `${k}: not a DoR element — the interview asks only outcome|acceptance|scope`),
    ...DOR_ELEMENTS.map(e => readIssue(e, dor[e], answered)),
  ].filter((i): i is string => i !== undefined);
}

/** The seam's assessment, checked — every DoR element read, no
 *  stray element (a question about anything else is outside R4). */
function checkAssessment(raw: unknown, answers: readonly AskedAnswer[]): InterviewAssessment {
  if (isDeclined(raw)) return declinedOf(raw);
  if (!isAssessed(raw)) {
    throw new InterviewError(
      'assessment must be {verdict:"assessed", dor} or {verdict:"declined", feedback}'
    );
  }
  const issues = dorIssues(raw.dor, answers);
  if (issues.length > 0) throw new InterviewError(`malformed assessment — ${issues.join('; ')}`);
  return raw as InterviewAssessment;
}

/** The missing elements → the parked questions (S2 schema: the core
 *  appends the judge option). */
function dorQuestions(call: StageCall, dor: Record<DorElement, DorRead>): Question[] {
  const out: Question[] = [];
  for (const e of DOR_ELEMENTS) {
    const r = dor[e];
    if (r.status !== 'missing') continue;
    out.push(
      askQuestion({
        id: dorQuestionId(e),
        stage: call.stage.name,
        prompt: r.prompt,
        options: r.options,
        default: r.default,
      })
    );
  }
  return out;
}

function suppliedValues(dor: Record<DorElement, DorRead>): Partial<Record<DorElement, DorValue>> {
  const out: Partial<Record<DorElement, DorValue>> = {};
  for (const e of DOR_ELEMENTS) {
    const r = dor[e];
    if (r.status === 'supplied') out[e] = { source: r.source, value: r.value };
  }
  return out;
}

/** The assessment → the settled verdict + payload. */
function outcomeOf(
  call: StageCall,
  intent: string,
  answers: AskedAnswer[],
  a: InterviewAssessment
): EngineOutcome {
  if (a.verdict === 'declined') {
    const payload: InterviewPayload = {
      verdict: 'declined',
      feedback: a.feedback,
    };
    return { verdict: 'declined', payload };
  }
  const questions = dorQuestions(call, a.dor);
  const dor = suppliedValues(a.dor);
  const verdict: InterviewVerdict = questions.length > 0 ? 'questions' : 'ready';
  const payload: InterviewPayload = { verdict, intent, dor, answers };
  if (questions.length > 0) payload.questions = questions;
  return { verdict, payload };
}

const isAlert = (v: unknown): v is EngineAlert => isRecord(v) && typeof v.alert === 'string';

/** The `questions` verdict — the run parks on `questions`. */
function parked(
  intent: string,
  answers: AskedAnswer[],
  questions: Question[],
  dor?: InterviewPayload['dor']
): EngineOutcome {
  const payload: InterviewPayload = { verdict: 'questions', intent, answers, questions };
  if (dor !== undefined) payload.dor = dor;
  return { verdict: 'questions', payload };
}

interface Assessing {
  deps: InterviewDeps;
  call: StageCall;
  intent: string;
}

const isVerdict = (out: EngineOutcome): out is EngineResult =>
  typeof out === 'object' && 'verdict' in out;

/** The parked payload a standing delegation may still settle — none
 *  without a delegate or for a non-verdict outcome. */
function delegable(deps: InterviewDeps, out: EngineOutcome): InterviewPayload | undefined {
  if (deps.delegate === undefined) return undefined;
  return isVerdict(out) ? (out.payload as InterviewPayload) : undefined;
}

/** Assess, and route a FRESH round through a standing delegation once
 *  before parking: the parked wake listens for customer answers, so a
 *  delegation in force must settle the round now or never. A second
 *  assessment (after delegated answers) parks on whatever it asks. */
async function assessRound(
  a: Assessing,
  answers: AskedAnswer[],
  delegated: boolean
): Promise<EngineOutcome> {
  const { deps, call, intent } = a;
  const read = checkAssessment(await deps.assess(call, { intent, answers }), answers);
  const out = outcomeOf(call, intent, answers, read);
  const payload = delegated ? undefined : delegable(deps, out);
  if (payload?.questions === undefined) return out;
  const round = await settleQuestions(deps, call, payload.questions, { intent, answers });
  if (isAlert(round)) return round;
  const next = [...answers, ...round.answered];
  return round.open.length > 0
    ? parked(intent, next, round.open, payload.dor)
    : assessRound(a, next, true);
}

/**
 * The interview stage as an EngineHandler for the runner's `interview`
 * slot. A parked round re-enters here: pending answers settle first
 * (unanswered questions keep the run parked — never a default), then
 * the assessment re-reads the intent with every answer so far.
 *
 *   engines: { interview: interviewStage(deps) }
 */
export function interviewStage(deps: InterviewDeps): EngineHandler {
  return {
    invoke: async (call: StageCall): Promise<EngineOutcome> => {
      const intent = intentOf(call);
      const prior = priorRound(call);
      const round = await settleQuestions(deps, call, prior.questions, {
        intent,
        answers: prior.answers,
      });
      if (isAlert(round)) return round;
      const answers = [...prior.answers, ...round.answered];
      if (round.open.length > 0) return parked(intent, answers, round.open);
      return assessRound({ deps, call, intent }, answers, false);
    },
  };
}
