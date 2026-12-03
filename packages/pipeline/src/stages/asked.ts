/**
 * The ship stages' question round (specs/BRO-21-ship.spec.md
 * §Interview contract, slice S3) — the one place `interview` and
 * `spec-author` settle the questions they parked on. It COMPOSES the
 * S2 machinery and rebuilds none of it: answers resolve through
 * {@link answerQuestion} (an author option is the customer's own
 * decision, the core `judge` option delegates), a standing delegation
 * resolves through {@link resolveDelegation} + {@link delegateQuestion},
 * and a judge that abstains or is unreachable hands the question back
 * through {@link reaskQuestion} — it never times out into a default.
 *
 * Answers ride the run's customer channel as `bro pipeline answer`
 * records: `{kind:"answer", item, answers:{<question id>: <option id>}}`.
 * A record that names another item, an unknown question or an unknown
 * option fails closed (`answer-malformed`) — a silent drop would turn
 * the customer's answer into a no-op.
 */
import { JudgeUnavailable, type MaybePromise } from '@broject/core';
import type { AnswerFeed } from '../customer.ts';
import { type DelegationQuery, delegationStamp, resolveDelegation } from '../delegation.ts';
import {
  answerQuestion,
  delegateQuestion,
  JUDGE_OPTION,
  type JudgeDecision,
  type Question,
  type QuestionResolution,
  QuestionSchemaError,
  reaskQuestion,
  validateQuestion,
} from '../questions.ts';
import { type EngineAlert, PARK_ALERTS, type StageCall } from '../runner.ts';
import type { AcceptJudge } from './accept.ts';

/** One settled question — what the customer (or their judge) chose,
 *  with the R3 provenance a delegated decision carries. */
export interface AskedAnswer {
  question: string;
  option: string;
  label: string;
  decided_by: 'customer' | 'judge';
  model?: string;
  confidence?: number;
}

/** Judge wiring for delegated questions — the accept gate's
 *  {@link AcceptJudge} resolver plus the run's raw channel rows the
 *  standing-delegation reader walks. */
export interface QuestionDelegate {
  resolve: () => MaybePromise<AcceptJudge>;
  channel: (call: StageCall) => MaybePromise<readonly unknown[]>;
  /** the channel's HMAC key — undefined is the unsigned label mode */
  key?: (call: StageCall) => string | undefined;
}

/** What a question-asking stage binds — both optional: no feed means
 *  no answers ever arrive (the stage parks until bound), no delegate
 *  means `judge` answers hand back as `judge-unavailable`. */
export interface AskedDeps {
  answers?: (call: StageCall) => MaybePromise<AnswerFeed>;
  delegate?: QuestionDelegate;
}

/** A settled round — what was decided, and what is still the
 *  customer's (unanswered, or handed back by the judge). */
export interface QuestionRound {
  answered: AskedAnswer[];
  open: Question[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An answer record — verdict, delegation and consumed rows share
 *  the channel and are not question input. */
const isAnswerRecord = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && v.kind === 'answer';

/** The record's `answers` map → question id → option id, or why the
 *  record is malformed. Only string option ids are answers. */
function answerMap(r: Record<string, unknown>, item: string): Map<string, string> | string {
  if (r.item !== item) {
    return `answer record names item ${JSON.stringify(r.item)}, not ${item}`;
  }
  if (!isRecord(r.answers)) {
    return 'answers must map question ids to option ids';
  }
  const entries = Object.entries(r.answers);
  const notId = entries.find(([, option]) => typeof option !== 'string');
  if (notId !== undefined) return `answer to ${notId[0]} must be an option id string`;
  return new Map(entries as [string, string][]);
}

/** Every pending answer record folded into one map (latest wins per
 *  question) plus the malformed ones — a record naming a question
 *  the stage never asked is malformed too. */
function collectAnswers(
  records: readonly unknown[],
  item: string,
  asked: ReadonlyMap<string, Question>
): { picks: Map<string, string>; bad: string[] } {
  const picks = new Map<string, string>();
  const bad: string[] = [];
  for (const r of records.filter(isAnswerRecord)) {
    const m = answerMap(r, item);
    if (typeof m === 'string') bad.push(m);
    else foldPicks({ m, asked, picks, bad });
  }
  return { picks, bad };
}

/** One record's picks into the round — an unasked question id is
 *  malformed, never silently dropped. */
function foldPicks(acc: {
  m: ReadonlyMap<string, string>;
  asked: ReadonlyMap<string, Question>;
  picks: Map<string, string>;
  bad: string[];
}): void {
  for (const [qid, option] of acc.m) {
    if (acc.asked.has(qid)) acc.picks.set(qid, option);
    else acc.bad.push(`answer names unasked question ${JSON.stringify(qid)}`);
  }
}

/** The judge for a delegated question — a throwing resolver reads as
 *  unavailable (the question comes back), a caller bug propagates. */
async function judgeFor(d: QuestionDelegate | undefined): Promise<AcceptJudge> {
  if (d === undefined) return { judge: undefined, confidence: 1 };
  try {
    return await d.resolve();
  } catch (e) {
    if (e instanceof JudgeUnavailable) return { judge: undefined, confidence: 1 };
    throw e;
  }
}

const labelOf = (q: Question, option: string): string =>
  q.options.find(o => o.id === option)?.label ?? option;

const picked = (q: Question, option: string, by: AskedAnswer['decided_by']): AskedAnswer => ({
  question: q.id,
  option,
  label: labelOf(q, option),
  decided_by: by,
});

/** A resolution → the settled answer, or the question handed back. */
function settled(
  q: Question,
  res: QuestionResolution
): { answer: AskedAnswer } | { reasked: Question } {
  if (res.status === 'answered') return { answer: picked(q, res.option, 'customer') };
  if (res.status === 'decided') {
    const answer = picked(q, res.option, 'judge');
    return { answer: { ...answer, model: res.model, confidence: res.confidence } };
  }
  return { reasked: reaskQuestion(q, res) };
}

interface RoundCtx {
  deps: AskedDeps;
  call: StageCall;
  state: unknown;
}

/** One question with the customer's pick → settled or handed back.
 *  An option the question does not offer is malformed input. */
async function resolvePick(ctx: RoundCtx, q: Question, option: string): Promise<Settled> {
  const j = option === JUDGE_OPTION ? await judgeFor(ctx.deps.delegate) : undefined;
  try {
    const res = await answerQuestion(q, option, {
      judge: j?.judge,
      confidence: j?.confidence ?? 1,
      state: ctx.state,
    });
    return settled(q, res);
  } catch (e) {
    if (e instanceof QuestionSchemaError) return { bad: e.message };
    throw e;
  }
}

/** The standing delegation over a still-open question — none (or a
 *  question already handed back) leaves it the customer's. */
async function delegateOpen(
  ctx: RoundCtx,
  q: Question,
  active: boolean
): Promise<{ answer: AskedAnswer } | { reasked: Question }> {
  if (!active || q.returned !== undefined) return { reasked: q };
  const j = await judgeFor(ctx.deps.delegate);
  const d: JudgeDecision = await delegateQuestion({
    judge: j.judge,
    confidence: j.confidence,
    question: q,
    state: ctx.state,
  });
  return settled(q, d);
}

/** The delegation in force for this stage — `invalid` fails closed as
 *  a `delegation-invalid` alert (stamped with the row's fingerprint so
 *  a fresh row, not the same one, wakes the stage). */
async function delegationActive(ctx: RoundCtx): Promise<boolean | EngineAlert> {
  const d = ctx.deps.delegate;
  if (d === undefined) return false;
  const query: DelegationQuery = {
    runId: ctx.call.runId,
    item: ctx.call.item,
    stage: ctx.call.stage.name,
    customer: ctx.call.customer,
    key: d.key?.(ctx.call),
  };
  const status = resolveDelegation(await d.channel(ctx.call), query);
  if (status.status === 'invalid') {
    return {
      alert: PARK_ALERTS.delegationInvalid,
      detail: `${status.detail}${delegationStamp(status.fingerprint)}`,
    };
  }
  return status.status === 'active';
}

const malformed = (bad: readonly string[]): EngineAlert => ({
  alert: PARK_ALERTS.answerMalformed,
  detail: `${bad.length} malformed answer(s): ${bad.join('; ')}`,
});

type Settled = { answer: AskedAnswer } | { reasked: Question } | { bad: string };

/** One settled question into its bucket. */
function place(out: Settled, round: QuestionRound, bad: string[]): void {
  if ('bad' in out) bad.push(out.bad);
  else if ('answer' in out) round.answered.push(out.answer);
  else round.open.push(out.reasked);
}

/** A picked question resolves; an unpicked one may be delegated. */
function settleOne(
  ctx: RoundCtx,
  q: Question,
  at: { pick: string | undefined; active: boolean }
): Promise<Settled> {
  return at.pick === undefined ? delegateOpen(ctx, q, at.active) : resolvePick(ctx, q, at.pick);
}

/** Settle every open question against the drained picks. */
async function settleAll(
  ctx: RoundCtx,
  open: readonly Question[],
  picks: ReadonlyMap<string, string>
): Promise<QuestionRound | EngineAlert> {
  const active = await delegationActive(ctx);
  const round: QuestionRound = { answered: [], open: [] };
  const bad: string[] = [];
  // one judge/provider call at a time, in question order — a round's
  // fan-out never exceeds one in-flight decision. The promise chain
  // makes that intentional sequencing explicit without an await-in-loop.
  await open.reduce(async (previous, q) => {
    await previous;
    place(await settleOne(ctx, q, { pick: picks.get(q.id), active: active === true }), round, bad);
  }, Promise.resolve());
  if (bad.length > 0) return malformed(bad);
  if (typeof active !== 'boolean' && round.open.length > 0) return active;
  return round;
}

const NO_FEED: AnswerFeed = { records: [], consume: () => undefined };

/** The customer's pending answers — none wired reads as an empty feed. */
function feedOf(deps: AskedDeps, call: StageCall): MaybePromise<AnswerFeed> {
  return deps.answers === undefined ? NO_FEED : deps.answers(call);
}

/**
 * Settle a parked round of `open` questions: drain the customer's
 * pending answers, resolve each pick (author option → the customer's
 * decision; `judge` → delegated), route still-unanswered questions
 * through a standing delegation when one is in force, and stamp the
 * drain. Returns the round, or a fail-closed alert. `state` is what a
 * delegated judge decides over — the stage's own payload.
 */
export async function settleQuestions(
  deps: AskedDeps,
  call: StageCall,
  open: readonly Question[],
  state: unknown
): Promise<QuestionRound | EngineAlert> {
  if (open.length === 0) return { answered: [], open: [] };
  const feed = await feedOf(deps, call);
  const asked = new Map(open.map(q => [q.id, q]));
  const { picks, bad } = collectAnswers(feed.records, call.item, asked);
  const out = bad.length > 0 ? malformed(bad) : await settleAll({ deps, call, state }, open, picks);
  // consumed means "offered once" — a malformed row must not re-alert
  // every wake; a crash before the verdict row re-parks the same
  // questions (the customer re-answers), never a default
  await feed.consume();
  return out;
}

/** The journaled questions a stage parked on — every one re-validated
 *  against the S2 schema (a tampered payload fails loud). */
export function priorQuestions(raw: unknown): Question[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new QuestionSchemaError(['journaled questions must be an array']);
  }
  return raw.map(validateQuestion);
}

const DECIDERS = new Set(['customer', 'judge']);
const ANSWER_KEYS = new Set(['question', 'option', 'label', 'decided_by', 'model', 'confidence']);

/** [holds?, issue] — the first failing check names the answer's flaw. */
const ANSWER_CHECKS: readonly (readonly [(v: Record<string, unknown>) => boolean, string])[] = [
  [
    v => ['question', 'option', 'label'].every(k => typeof v[k] === 'string'),
    'answer needs question/option/label strings',
  ],
  [v => DECIDERS.has(String(v.decided_by)), 'answer decided_by must be customer|judge'],
];

function answerIssue(v: unknown): string | undefined {
  if (!isRecord(v)) return 'answer must be an object';
  const stray = Object.keys(v).find(k => !ANSWER_KEYS.has(k));
  if (stray !== undefined) return `answer carries unknown field ${stray}`;
  return ANSWER_CHECKS.find(([holds]) => !holds(v))?.[1];
}

/** The journaled answers a stage carried forward — shape-checked. */
export function priorAnswers(raw: unknown): AskedAnswer[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new QuestionSchemaError(['journaled answers must be an array']);
  }
  const issues = raw.map(answerIssue).filter((i): i is string => i !== undefined);
  if (issues.length > 0) throw new QuestionSchemaError(issues);
  return raw as AskedAnswer[];
}
