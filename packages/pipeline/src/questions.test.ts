/**
 * question contract suite (specs/BRO-21-ship.spec.md §Interview
 * contract, R2/R3): the core appends the `judge` option to every
 * question, the schema rejects any question without it, and a
 * delegated answer is honored only at/above `judge.confidence` —
 * abstention, low confidence and an unconfigured or unreachable
 * judge hand the question back to the customer, marked.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  type DecideResult,
  type JudgeFacade,
  type JudgeQuestion,
  JudgeUnavailable,
} from '@broject/core';
import {
  answerQuestion,
  askQuestion,
  delegateQuestion,
  JUDGE_OPTION,
  judgeQuestionFor,
  type Question,
  type QuestionDraft,
  QuestionSchemaError,
  questionIssues,
  reaskQuestion,
  validateQuestion,
} from './questions.ts';

const DRAFT: QuestionDraft = {
  id: 'dup',
  stage: 'triage',
  prompt: 'bro-x2 looks like a duplicate of bro-x1 — what now?',
  options: [
    { id: 'link', label: 'link and close', consequence: 'bro-x2 closes as a dup of bro-x1' },
    { id: 'proceed', label: 'proceed', consequence: 'both beads stay open' },
  ],
  default: 'proceed',
};

/** A scripted judge — answers `qid` with `choice` at `confidence`. */
const judgeAnswering = (
  qid: string,
  choice: string,
  confidence: number,
  over: Partial<DecideResult> = {}
) => {
  const calls: { state: unknown; questions: Record<string, JudgeQuestion> }[] = [];
  const judge: JudgeFacade = {
    decide: async (state, questions) => {
      calls.push({ state, questions });
      return {
        answers: {
          [qid]: {
            type: 'choice',
            choice,
            probabilities: { [choice]: confidence },
            confidence,
            decidedBy: 'systemone',
          },
        },
        model: 'jev-1',
        latencyMs: 1,
        lowConfidence: [],
        ...over,
      };
    },
  };
  return { judge, calls };
};

describe('question schema — the judge option is mandatory (R2)', () => {
  test('askQuestion appends the judge option last and marks judge offered', () => {
    const q = askQuestion(DRAFT);
    assert.deepEqual(
      q.options.map(o => o.id),
      ['link', 'proceed', JUDGE_OPTION]
    );
    assert.deepEqual(q.judge, { offered: true });
    assert.equal(q.options.at(-1)?.label, 'let the judge decide');
    // the result round-trips through the schema
    assert.deepEqual(validateQuestion(JSON.parse(JSON.stringify(q))), q);
  });

  test('the schema rejects a question without the judge marker', () => {
    const { judge: _drop, ...bare } = askQuestion(DRAFT);
    assert.throws(() => validateQuestion(bare), QuestionSchemaError);
    assert.ok(questionIssues(bare).some(i => /judge/.test(i)));
  });

  test('the schema rejects a question whose options lack the judge option', () => {
    const q = askQuestion(DRAFT);
    const stripped = { ...q, options: q.options.filter(o => o.id !== JUDGE_OPTION) };
    assert.throws(
      () => validateQuestion(stripped),
      (e: unknown) => e instanceof QuestionSchemaError && /judge option/.test(e.message)
    );
  });

  test('the schema rejects a sparse options array — every index is validated', () => {
    const q = askQuestion(DRAFT);
    // a hole between author options — JSON would journal it as null
    const sparse: unknown[] = [];
    sparse[0] = q.options[0];
    sparse[2] = q.options[1];
    sparse[3] = q.options[2];
    const holed = { ...q, options: sparse };
    assert.ok(questionIssues(holed).some(i => /options\[1\]/.test(i)));
    assert.throws(() => validateQuestion(holed), QuestionSchemaError);
  });

  test('the schema rejects judge.offered other than true', () => {
    const q = { ...askQuestion(DRAFT), judge: { offered: false } };
    assert.throws(() => validateQuestion(q), QuestionSchemaError);
  });

  test('an author cannot pre-empt the judge option — the id is reserved', () => {
    const draft = {
      ...DRAFT,
      options: [...DRAFT.options, { id: JUDGE_OPTION, label: 'x', consequence: 'y' }],
    };
    assert.throws(() => askQuestion(draft), /reserved/);
  });

  const BAD: [string, unknown][] = [
    ['not a record', 'dup?'],
    ['empty id', { ...DRAFT, id: '' }],
    ['missing stage', { ...DRAFT, stage: undefined }],
    ['blank prompt', { ...DRAFT, prompt: '  ' }],
    ['options not an array', { ...DRAFT, options: 'link' }],
    ['one author option', { ...DRAFT, options: [DRAFT.options[0]], default: undefined }],
    [
      'option without consequence',
      { ...DRAFT, options: [DRAFT.options[0], { id: 'b', label: 'b' }] },
    ],
    ['duplicate option ids', { ...DRAFT, options: [DRAFT.options[0], DRAFT.options[0]] }],
    ['default naming no option', { ...DRAFT, default: 'nope' }],
  ];
  for (const [what, raw] of BAD) {
    test(`a malformed draft fails loud — ${what}`, () => {
      assert.throws(() => askQuestion(raw as QuestionDraft), QuestionSchemaError);
    });
  }

  test('the schema rejects a forged judge option — right id, rewritten label or consequence', () => {
    const q = askQuestion(DRAFT);
    const judgeOpt = q.options.at(-1);
    assert.ok(judgeOpt !== undefined);
    for (const over of [{ label: 'accept for me' }, { consequence: 'the run merges silently' }]) {
      const forged = { ...q, options: [...q.options.slice(0, -1), { ...judgeOpt, ...over }] };
      assert.throws(
        () => validateQuestion(forged),
        (e: unknown) => e instanceof QuestionSchemaError && /core's label/.test(e.message)
      );
    }
  });

  test('the default can never be the judge — no silent delegation', () => {
    const q = { ...askQuestion(DRAFT), default: JUDGE_OPTION };
    assert.throws(() => validateQuestion(q), /default/);
  });

  test('judgeQuestionFor is a choice over the OTHER options only', () => {
    const jq = judgeQuestionFor(askQuestion(DRAFT));
    assert.equal(jq.type, 'choice');
    assert.deepEqual(Object.keys(jq.type === 'choice' ? jq.criteria : {}), ['link', 'proceed']);
  });
});

describe('judge delegation — confidence gating (R3)', () => {
  const q: Question = askQuestion(DRAFT);

  test('a confident answer at the threshold is honored and names decided_by', async () => {
    const { judge, calls } = judgeAnswering('dup', 'link', 0.8);
    const d = await delegateQuestion({ judge, confidence: 0.8, question: q, state: { pr: 7 } });
    assert.deepEqual(d, {
      status: 'decided',
      option: 'link',
      decided_by: 'judge',
      model: 'jev-1',
      confidence: 0.8,
    });
    // the stage payload rides the decide state — explicit invocation
    assert.deepEqual(calls[0]?.state, { question: q.prompt, payload: { pr: 7 } });
  });

  test('below the threshold the question returns — judge-abstained', async () => {
    const { judge } = judgeAnswering('dup', 'link', 0.59);
    const d = await delegateQuestion({ judge, confidence: 0.6, question: q, state: {} });
    assert.ok(d.status === 'judge-abstained' && /0\.59/.test(d.detail));
  });

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -0.1]) {
    test(`a judge confidence outside 0..1 is never honored — ${bad}`, async () => {
      const { judge } = judgeAnswering('dup', 'link', bad);
      const d = await delegateQuestion({ judge, confidence: 0, question: q, state: {} });
      assert.ok(d.status === 'judge-abstained' && /not a probability/.test(d.detail));
    });
  }

  test('a chain-flagged lowConfidence answer is never honored', async () => {
    const { judge } = judgeAnswering('dup', 'link', 0.9, { lowConfidence: ['dup'] });
    const d = await delegateQuestion({ judge, confidence: 0.6, question: q, state: {} });
    assert.equal(d.status, 'judge-abstained');
    // the reason is the chain's flag — never a false "0.9 < 0.6" comparison
    assert.ok(d.status === 'judge-abstained' && /chain flagged it low-confidence/.test(d.detail));
    assert.ok(!d.detail.includes('< judge.confidence'));
  });

  test('no answer, or a choice naming no option, abstains', async () => {
    const none = await delegateQuestion({
      judge: judgeAnswering('other', 'link', 1).judge,
      confidence: 0.6,
      question: q,
      state: {},
    });
    assert.equal(none.status, 'judge-abstained');
    const stray = await delegateQuestion({
      judge: judgeAnswering('dup', JUDGE_OPTION, 1).judge,
      confidence: 0.6,
      question: q,
      state: {},
    });
    assert.equal(stray.status, 'judge-abstained');
  });

  test('an unconfigured judge returns the question — judge-unavailable', async () => {
    const d = await delegateQuestion({ judge: undefined, confidence: 0.6, question: q, state: {} });
    assert.equal(d.status, 'judge-unavailable');
  });

  test('an unreachable judge returns the question — judge-unavailable', async () => {
    const judge: JudgeFacade = {
      decide: async () => {
        throw new JudgeUnavailable('typesafe: 503');
      },
    };
    const d = await delegateQuestion({ judge, confidence: 0.6, question: q, state: {} });
    assert.deepEqual(d, { status: 'judge-unavailable', detail: 'typesafe: 503' });
  });

  test('a caller bug in the judge propagates — never masquerades as abstention', async () => {
    const judge: JudgeFacade = {
      decide: async () => {
        throw new TypeError('bad question shape');
      },
    };
    await assert.rejects(
      delegateQuestion({ judge, confidence: 0.6, question: q, state: {} }),
      TypeError
    );
  });

  test('an invalid threshold fails loud', async () => {
    const { judge } = judgeAnswering('dup', 'link', 1);
    await assert.rejects(
      delegateQuestion({ judge, confidence: 1.5, question: q, state: {} }),
      /confidence/
    );
  });

  test('reaskQuestion marks the returned question and keeps the judge option', async () => {
    const { judge } = judgeAnswering('dup', 'link', 0.1);
    const d = await delegateQuestion({ judge, confidence: 0.6, question: q, state: {} });
    assert.ok(d.status !== 'decided');
    const back = reaskQuestion(q, d);
    assert.equal(back.returned?.marker, 'judge-abstained');
    assert.ok(back.options.some(o => o.id === JUDGE_OPTION));
    assert.deepEqual(validateQuestion(back), back);
  });
});

describe('answerQuestion — customer answers, judge-backed when delegated', () => {
  const q = askQuestion(DRAFT);

  test('an author option is the customer decision', async () => {
    const r = await answerQuestion(q, 'proceed', { judge: undefined, confidence: 0.6, state: {} });
    assert.deepEqual(r, { status: 'answered', option: 'proceed', decided_by: 'customer' });
  });

  test('answering judge delegates through decide', async () => {
    const { judge } = judgeAnswering('dup', 'link', 0.9);
    const r = await answerQuestion(q, JUDGE_OPTION, { judge, confidence: 0.6, state: {} });
    assert.deepEqual(r, {
      status: 'decided',
      option: 'link',
      decided_by: 'judge',
      model: 'jev-1',
      confidence: 0.9,
    });
  });

  test('a customer answer to an invalid question fails the schema — no judge option', async () => {
    const stripped = { ...q, options: q.options.filter(o => o.id !== JUDGE_OPTION) };
    await assert.rejects(
      answerQuestion(stripped, 'proceed', { judge: undefined, confidence: 0.6, state: {} }),
      (e: unknown) => e instanceof QuestionSchemaError && /judge option/.test(e.message)
    );
  });

  test('an answer naming no option fails loud', async () => {
    await assert.rejects(
      answerQuestion(q, 'maybe', { judge: undefined, confidence: 0.6, state: {} }),
      QuestionSchemaError
    );
  });
});
