/**
 * interview — the ship molecule's DoR gate (specs/BRO-21-ship.spec.md
 * §Interview contract, slice S3 AC: an ambiguous intent parks with
 * questions; R4: ship asks only the six cases, never what the repo
 * answers). The stage composes the S2 question machinery: every
 * question carries the core judge option, `judge` answers delegate,
 * and a handed-back question stays the customer's.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { JudgeFacade } from '@broject/core';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { delegationRecord } from '../delegation.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type PipelineJournal } from '../journal.ts';
import { JUDGE_OPTION, type Question } from '../questions.ts';
import { PARK_ALERTS, resumePipeline, runPipeline, type StageCall } from '../runner.ts';
import type { QuestionDelegate } from './asked.ts';
import {
  type DorRead,
  type InterviewAssessment,
  InterviewError,
  type InterviewInput,
  interviewStage,
} from './interview.ts';

const ITEM = 'ship-1';
const CUSTOMER = 'customer-1';

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "interview"
engine = "interview"
verdicts = ["ready", "questions", "declined"]
[transitions]
interview = { ready = "end", questions = "park", declined = "close" }
`)
);

const OPTIONS = [
  { id: 'a', label: 'option a', consequence: 'the run scopes to a' },
  { id: 'b', label: 'option b', consequence: 'the run scopes to b' },
];

const supplied = (source: 'intent' | 'repo' | 'answer', value: string): DorRead => ({
  status: 'supplied',
  source,
  value,
});
const missing = (prompt: string): DorRead => ({ status: 'missing', prompt, options: OPTIONS });

/** A channel the test appends answer records to; consume stamps the
 *  drain point exactly like the file feed. */
const channel = () => {
  const rows: unknown[] = [];
  let drained = 0;
  const feed = (): AnswerFeed => {
    const upto = rows.length;
    return {
      records: rows.slice(drained, upto),
      consume: () => {
        drained = upto;
      },
    };
  };
  const answer = (answers: Record<string, string>, item = ITEM) =>
    rows.push({ kind: 'answer', item, answers, ts: new Date().toISOString() });
  return { rows, feed, answer };
};

/** Assess: scope is missing until the customer answers dor-scope. */
const ambiguousThenClear = (inputs: InterviewInput[]) => (_c: StageCall, input: InterviewInput) => {
  inputs.push(input);
  const scoped = input.answers.some(a => a.question === 'dor-scope');
  const a: InterviewAssessment = {
    verdict: 'assessed',
    dor: {
      outcome: supplied('intent', 'the command prints the KEY'),
      acceptance: supplied('repo', 'packages/cli tests cover it'),
      scope: scoped ? supplied('answer', 'option a') : missing('Which surface does this change?'),
    },
  };
  return a;
};

const harness = (
  assess: (c: StageCall, i: InterviewInput) => InterviewAssessment | Promise<InterviewAssessment>,
  delegate?: QuestionDelegate
) => {
  const ch = channel();
  const engines = { interview: interviewStage({ assess, answers: ch.feed, delegate }) };
  const opts = (journal: PipelineJournal) => ({
    engines,
    journal,
    formulaSha: 'f00d',
    customer: CUSTOMER,
    ctx: { intent: 'make specs allocatable from the CLI' },
  });
  return {
    ch,
    run: (j: PipelineJournal) => runPipeline(MOLECULE, ITEM, opts(j)),
    resume: (j: PipelineJournal) => resumePipeline(MOLECULE, ITEM, j, opts(j)),
  };
};

const questionsOf = (ctx: Record<string, unknown>): Question[] =>
  (ctx.interview as { questions: Question[] }).questions;

const judgeSaying = (choice: string, confidence: number): JudgeFacade => ({
  decide: async (_state, questions) => {
    const [qid] = Object.keys(questions);
    return {
      answers: {
        [qid ?? '']: {
          type: 'choice',
          choice,
          probabilities: {},
          confidence,
          decidedBy: 'systemone',
        },
      },
      model: 'jev-1',
      latencyMs: 1,
      lowConfidence: [],
    };
  },
});

describe('interview — DoR gate (BRO-21 S3)', () => {
  test('an ambiguous intent parks with one question per missing DoR element', async () => {
    const h = harness(ambiguousThenClear([]));
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.outcome, 'park');
    assert.equal(r.verdict, 'questions');
    const qs = questionsOf(r.ctx);
    assert.deepEqual(
      qs.map(q => q.id),
      ['dor-scope']
    );
    // S2 schema: the core appended the judge option
    assert.ok(qs[0]?.options.some(o => o.id === JUDGE_OPTION));
    assert.deepEqual(qs[0]?.judge, { offered: true });
  });

  test('R4: an element the repo supplies is recorded, never asked', async () => {
    const h = harness(ambiguousThenClear([]));
    const r = await h.run(memoryJournal('r1'));
    const qs = questionsOf(r.ctx);
    assert.ok(!qs.some(q => q.id === 'dor-acceptance'));
    assert.deepEqual((r.ctx.interview as { dor: unknown }).dor, {
      outcome: { source: 'intent', value: 'the command prints the KEY' },
      acceptance: { source: 'repo', value: 'packages/cli tests cover it' },
    });
  });

  test('a clear intent is ready without asking anything', async () => {
    const h = harness(() => ({
      verdict: 'assessed',
      dor: {
        outcome: supplied('intent', 'x'),
        acceptance: supplied('intent', 'y'),
        scope: supplied('repo', 'z'),
      },
    }));
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.outcome, 'end');
    assert.equal(r.verdict, 'ready');
    assert.equal((r.ctx.interview as { questions?: unknown }).questions, undefined);
  });

  test('the customer answer wakes the parked round and the run becomes ready', async () => {
    const inputs: InterviewInput[] = [];
    const h = harness(ambiguousThenClear(inputs));
    const j = memoryJournal('r1');
    await h.run(j);
    h.ch.answer({ 'dor-scope': 'a' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'ready');
    assert.deepEqual(inputs.at(-1)?.answers, [
      { question: 'dor-scope', option: 'a', label: 'option a', decided_by: 'customer' },
    ]);
  });

  test('no answer keeps the run parked — never a timeout into a default', async () => {
    const h = harness(ambiguousThenClear([]));
    const j = memoryJournal('r1');
    await h.run(j);
    const r = await h.resume(j);
    assert.equal(r.outcome, 'park');
    assert.equal(r.verdict, 'questions');
  });

  test('declined closes with feedback and asks nothing', async () => {
    const h = harness(() => ({ verdict: 'declined', feedback: 'out of scope for bro' }));
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.outcome, 'close');
    assert.equal((r.ctx.interview as { feedback: string }).feedback, 'out of scope for bro');
  });

  test('an answer naming an unknown option fails closed as answer-malformed', async () => {
    const h = harness(ambiguousThenClear([]));
    const j = memoryJournal('r1');
    await h.run(j);
    h.ch.answer({ 'dor-scope': 'zzz' });
    const r = await h.resume(j);
    assert.equal(r.alert, PARK_ALERTS.answerMalformed);
  });

  test('an answer for an unasked question fails closed', async () => {
    const h = harness(ambiguousThenClear([]));
    const j = memoryJournal('r1');
    await h.run(j);
    h.ch.answer({ 'merge-method': 'a' });
    const r = await h.resume(j);
    assert.equal(r.alert, PARK_ALERTS.answerMalformed);
  });

  test('an answer naming another item fails closed', async () => {
    const h = harness(ambiguousThenClear([]));
    const j = memoryJournal('r1');
    await h.run(j);
    h.ch.answer({ 'dor-scope': 'a' }, 'other-item');
    const r = await h.resume(j);
    assert.equal(r.alert, PARK_ALERTS.answerMalformed);
  });

  test('"let the judge decide" settles through the judge with R3 provenance', async () => {
    const inputs: InterviewInput[] = [];
    const delegate: QuestionDelegate = {
      resolve: () => ({ judge: judgeSaying('b', 0.95), confidence: 0.8 }),
      channel: () => [],
    };
    const h = harness(ambiguousThenClear(inputs), delegate);
    const j = memoryJournal('r1');
    await h.run(j);
    h.ch.answer({ 'dor-scope': JUDGE_OPTION });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'ready');
    assert.deepEqual(inputs.at(-1)?.answers, [
      {
        question: 'dor-scope',
        option: 'b',
        label: 'option b',
        decided_by: 'judge',
        model: 'jev-1',
        confidence: 0.95,
      },
    ]);
  });

  test('a low-confidence judge hands the question back — still parked, marked returned', async () => {
    const delegate: QuestionDelegate = {
      resolve: () => ({ judge: judgeSaying('b', 0.2), confidence: 0.8 }),
      channel: () => [],
    };
    const h = harness(ambiguousThenClear([]), delegate);
    const j = memoryJournal('r1');
    await h.run(j);
    h.ch.answer({ 'dor-scope': JUDGE_OPTION });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'questions');
    assert.equal(questionsOf(r.ctx)[0]?.returned?.marker, 'judge-abstained');
  });

  test('a standing delegation settles a fresh round without parking', async () => {
    const rows = [
      delegationRecord({ runId: 'r1', item: ITEM, spec: { delegate: 'judge' }, by: CUSTOMER }),
    ];
    const inputs: InterviewInput[] = [];
    const delegate: QuestionDelegate = {
      resolve: () => ({ judge: judgeSaying('a', 0.9), confidence: 0.8 }),
      channel: () => rows,
    };
    const h = harness(ambiguousThenClear(inputs), delegate);
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'ready');
    assert.equal(inputs.at(-1)?.answers[0]?.decided_by, 'judge');
  });

  test('a delegation the customer did not sign fails closed as delegation-invalid', async () => {
    const rows = [
      delegationRecord({ runId: 'r1', item: ITEM, spec: { delegate: 'judge' }, by: 'worker-7' }),
    ];
    const delegate: QuestionDelegate = {
      resolve: () => ({ judge: judgeSaying('a', 0.9), confidence: 0.8 }),
      channel: () => rows,
    };
    const h = harness(ambiguousThenClear([]), delegate);
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.alert, PARK_ALERTS.delegationInvalid);
  });

  test('a malformed assessment fails loud — a stray element is outside R4', async () => {
    const bad = {
      verdict: 'assessed',
      dor: {
        outcome: supplied('intent', 'x'),
        acceptance: supplied('intent', 'y'),
        scope: supplied('intent', 'z'),
        branch: missing('Which branch name?'),
      },
    } as unknown as InterviewAssessment;
    const stage = interviewStage({ assess: () => bad });
    await assert.rejects(async () => stage.invoke(call()), InterviewError);
  });

  test('re-asking an answered element fails loud (R4)', async () => {
    const stage = interviewStage({
      assess: () => ({
        verdict: 'assessed',
        dor: {
          outcome: supplied('intent', 'x'),
          acceptance: supplied('intent', 'y'),
          scope: missing('again?'),
        },
      }),
    });
    const prior = {
      verdict: 'ready',
      answers: [{ question: 'dor-scope', option: 'a', label: 'option a', decided_by: 'customer' }],
    };
    await assert.rejects(async () => stage.invoke(call({ interview: prior })), /already answered/);
  });

  test('a run without an intent fails loud', async () => {
    const stage = interviewStage({ assess: ambiguousThenClear([]) });
    await assert.rejects(async () => stage.invoke(call({}, false)), /no intent/);
  });
});

/** A bare StageCall for direct invoke tests. */
function call(ctx: Record<string, unknown> = {}, withIntent = true): StageCall {
  const j = memoryJournal('r1');
  return {
    runId: 'r1',
    item: ITEM,
    stage: { name: 'interview', engine: 'interview', verdicts: ['ready', 'questions', 'declined'] },
    attempt: 1,
    ctx: { ...(withIntent ? { intent: 'do the thing' } : {}), ...ctx },
    journal: j,
  } as unknown as StageCall;
}
