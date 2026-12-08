import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { DecideResult, JudgeAnswer, JudgeFacade, JudgeQuestion } from '@broject/core';
import { openStore, routerStorePath } from '@broject/router-store';
import { budgetSnapshot } from './spawn-budget.ts';
import { capabilityFilter } from './spawn-capabilities.ts';
import { decideSpawn, type SpawnDecideInput } from './spawn-decide.ts';
import { parseSpawnFormulaText, type SpawnFormula } from './spawn-formula.ts';

const scratch = mkdtempSync(join(tmpdir(), 'brouter-spawn-decide-'));
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
process.env['XDG_CONFIG_HOME'] = join(scratch, 'config');
after(() => rmSync(scratch, { recursive: true, force: true }));

const FORMULA = parseSpawnFormulaText(
  `---
kind: spawn-formula
questions:
  isolate_worthwhile: { type: bool }
  capacity: { type: choice, options: [current, subagent, worker] }
  profile: { type: choice, options: [sweep, feature] }
  agent_kind: { type: choice }
  lane: { type: choice, options: [base, smart] }
lanes:
  base:
    - { provider: kilo, model: glm-flash, costWeight: 1 }
    - { provider: omp, model: flash-2, costWeight: 1.5 }
  smart:
    - { provider: typesafe, model: jev-latest, costWeight: 9 }
filters: { budget: true, capability: true }
---
Bounded single-file work → subagent. Repo-wide work → worker.
`,
  'test.md'
);

function answer(p: Partial<JudgeAnswer> & Record<string, unknown>): JudgeAnswer {
  if (p['type'] === 'noul') {
    return {
      type: 'noul',
      noul: 0.9,
      confidence: 0.9,
      decidedBy: 'systemone',
      ...p,
    } as JudgeAnswer;
  }
  return {
    type: 'choice',
    choice: 'worker',
    probabilities: { worker: 0.9 },
    confidence: 0.9,
    decidedBy: 'systemone',
    ...p,
  } as JudgeAnswer;
}

/** A scripted judge — records the questions, answers from a table. */
function fakeJudge(answers: Record<string, JudgeAnswer>): {
  judge: JudgeFacade;
  calls: Array<{ state: unknown; questions: Record<string, JudgeQuestion> }>;
} {
  const calls: Array<{ state: unknown; questions: Record<string, JudgeQuestion> }> = [];
  return {
    calls,
    judge: {
      decide: async (state, questions) => {
        calls.push({ state, questions });
        return {
          answers,
          model: 'jev-9.9',
          latencyMs: 12,
          lowConfidence: [],
        } satisfies DecideResult;
      },
    },
  };
}

const ANSWERS = {
  isolate_worthwhile: answer({ type: 'noul', noul: 0.81 }),
  capacity: answer({ choice: 'worker', probabilities: { worker: 0.88, subagent: 0.1 } }),
  profile: answer({ choice: 'feature', probabilities: { feature: 0.75 } }),
  agent_kind: answer({ choice: 'kilo/glm-flash', probabilities: { 'kilo/glm-flash': 0.7 } }),
  lane: answer({ choice: 'base', probabilities: { base: 0.8 } }),
};

function knownBudget() {
  process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({ spent: 10, cap: 100 });
  return budgetSnapshot({ kind: 'gateway' }, Date.UTC(2026, 11, 16));
}

function baseline(patch: Partial<SpawnDecideInput> = {}): SpawnDecideInput {
  return {
    taskDigest: 'private task text',
    needs: [],
    budget: knownBudget(),
    candidates: [],
    formula: FORMULA,
    ...patch,
  };
}

describe('the spawn decider', () => {
  test('one request carries exactly the five questions', async () => {
    const { judge, calls } = fakeJudge(ANSWERS);
    await decideSpawn({
      taskDigest: 'add a route',
      needs: [],
      budget: knownBudget(),
      candidates: [],
      formula: FORMULA,
      decider: judge,
    });
    assert.equal(calls.length, 1, 'one model call, not five');
    assert.deepEqual(Object.keys(calls[0]?.questions ?? {}), [
      'isolate_worthwhile',
      'capacity',
      'profile',
      'agent_kind',
      'lane',
    ]);
  });

  test('answers map onto the decision', async () => {
    const { judge } = fakeJudge(ANSWERS);
    const d = await decideSpawn({
      taskDigest: 'add a route',
      needs: [],
      budget: knownBudget(),
      candidates: [],
      formula: FORMULA,
      decider: judge,
    });
    assert.equal(d.status, 'decided');
    assert.equal(d.capacity, 'worker');
    assert.equal(d.profile, 'feature');
    assert.equal(d.kind, 'kilo');
    assert.equal(d.model, 'glm-flash');
    assert.equal(d.lane, 'base');
    assert.equal(d.modelId, 'jev-9.9');
    assert.equal(d.probabilities['capacity'], 0.88);
    assert.equal(d.topAnswers?.['isolate_worthwhile'], 'yes');
    assert.equal(d.probabilities['isolate_worthwhile'], 0.81);
  });

  for (const [id, value, status, field, expected] of [
    ['capacity', 'worker', 'voided', 'reason', 'capacity below the confidence bar — no spawn'],
    ['lane', 'base', 'voided', 'reason', 'lane below the confidence bar — no spawn'],
    ['agent_kind', 'omp/flash-2', 'decided', 'model', 'glm-flash'],
    ['profile', 'feature', 'decided', 'profile', undefined],
  ] as const) {
    test(`a valid below-threshold ${id} answer is ${status}`, async () => {
      const { judge } = fakeJudge({
        ...ANSWERS,
        [id]: answer({ choice: value, probabilities: { [value]: 0.2 } }),
      });
      const d = await decideSpawn(baseline({ decider: judge }));
      assert.equal(d.status, status);
      assert.equal(d[field], expected);
    });
  }

  test('malformed required live evidence falls back and never enters the cache', async () => {
    for (const answers of [
      { ...ANSWERS, capacity: undefined },
      { ...ANSWERS, capacity: answer({ choice: 'unknown', probabilities: { unknown: 1 } }) },
      { ...ANSWERS, lane: undefined },
      { ...ANSWERS, lane: answer({ choice: 'base', probabilities: null }) },
      { ...ANSWERS, lane: answer({ choice: 'base', probabilities: { base: Number.NaN } }) },
    ]) {
      const { judge } = fakeJudge(answers as Record<string, JudgeAnswer>);
      const d = await decideSpawn(
        baseline({
          decider: judge,
          cacheStore: {
            get: () => undefined,
            set: async () => assert.fail('cached invalid result'),
          },
        })
      );
      assert.equal(d.status, 'fallback');
      assert.match(d.reason ?? '', /invalid (capacity|lane) answer/);
    }
  });

  test('unusable optional answers cannot bind or enter evidence', async () => {
    const { judge } = fakeJudge({
      ...ANSWERS,
      agent_kind: answer({ choice: 'omp/flash-2', probabilities: {} }),
      profile: answer({ choice: 'feature', probabilities: { feature: Infinity } }),
      isolate_worthwhile: answer({ type: 'noul', noul: 1.1 }),
    });
    const d = await decideSpawn(baseline({ decider: judge }));
    assert.equal(d.kind, 'kilo');
    assert.equal(d.profile, undefined);
    assert.deepEqual(d.topAnswers, { capacity: 'worker', lane: 'base' });
  });

  test('filters run BEFORE the model and remove candidates it cannot pick', async () => {
    const { judge, calls } = fakeJudge({
      ...ANSWERS,
      agent_kind: ANSWERS.agent_kind,
    });
    const budget = knownBudget();
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: ['slack'],
      budget,
      candidates: [
        { name: 'kilo/glm-flash', provider: 'kilo', capabilities: ['slack'] },
        { name: 'omp/flash-2', provider: 'omp', capabilities: [] },
      ],
      formula: FORMULA,
      decider: judge,
    });
    // the kind choice never offers omp — the capability filter removed it
    const kind = calls[0]?.questions['agent_kind'];
    assert.equal(kind?.type, 'choice');
    const offered = Object.keys(kind.type === 'choice' ? kind.criteria : {});
    assert.ok(offered.includes('kilo/glm-flash'), `offered: ${offered.join(',')}`);
    assert.ok(!offered.includes('omp/flash-2'), 'a filtered candidate is never offered');
    assert.equal(d.status, 'decided');
    assert.equal(d.kind, 'kilo');
    assert.ok(d.filtersFired.some(f => f.includes('omp')));
  });

  test('an unknown budget passes the filter and journals the degradation', async () => {
    delete process.env['BROUTER_BUDGET_QUOTA_JSON'];
    const { judge } = fakeJudge(ANSWERS);
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: [],
      budget: budgetSnapshot({ kind: 'gateway' }, Date.now()),
      candidates: [],
      formula: FORMULA,
      decider: judge,
    });
    assert.equal(d.status, 'decided');
    assert.ok(
      d.filtersFired.some(f => f.includes('budget unknown')),
      `filtersFired: ${d.filtersFired.join(' | ')}`
    );
  });

  test('all lanes empty → fallback to the table order, journaled', async () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({ spent: 100, cap: 100 });
    const { judge, calls } = fakeJudge(ANSWERS);
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: [],
      budget: budgetSnapshot({ kind: 'gateway' }, Date.now()),
      candidates: [],
      formula: FORMULA,
      decider: judge,
    });
    assert.equal(d.status, 'fallback');
    assert.equal(d.to, 'table-order');
    assert.equal(calls.length, 0, 'no model call once every lane is empty');
  });

  test('no decider → fallback, today’s behavior untouched', async () => {
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: [],
      budget: knownBudget(),
      candidates: [],
      formula: FORMULA,
    });
    assert.equal(d.status, 'fallback');
    assert.equal(d.to, 'table-order');
  });

  test('a throwing decider fails open, never blocks the spawn', async () => {
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: [],
      budget: knownBudget(),
      candidates: [],
      formula: FORMULA,
      decider: {
        decide: async () => {
          throw new Error('backend down');
        },
      },
    });
    assert.equal(d.status, 'fallback');
    assert.match(d.reason ?? '', /backend down/);
  });

  test('a decider that outlives the budget fails open at the deadline', async () => {
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: [],
      budget: knownBudget(),
      candidates: [],
      formula: FORMULA,
      timeoutMs: 20,
      decider: {
        decide: () => new Promise<DecideResult>(() => {}),
      },
    });
    assert.equal(d.status, 'fallback');
    assert.match(d.reason ?? '', /timed out/);
  });

  test('the digest-keyed cache replays answers, never the filters', async () => {
    const store = new Map<string, string>();
    const { judge, calls } = fakeJudge(ANSWERS);
    const input = {
      taskDigest: 'add a route',
      needs: [] as string[],
      budget: knownBudget(),
      candidates: [],
      formula: FORMULA,
      decider: judge,
      cacheStore: {
        get: (k: string) => (store.has(k) ? { valueJson: store.get(k) ?? '' } : undefined),
        set: async (k: string, _j: string, _c: string, v: string) => {
          store.set(k, v);
          return true;
        },
      },
    };
    const first = await decideSpawn(input);
    const second = await decideSpawn(input);
    assert.equal(calls.length, 1, 'the second ask is a cache hit');
    assert.deepEqual(second.probabilities, first.probabilities);
    const changed = await decideSpawn({ ...input, budget: { state: 'unknown', reason: 'down' } });
    assert.equal(calls.length, 2);
    assert.ok(changed.filtersFired.some(fact => fact.includes('budget unknown')));
  });

  test('SQLite cache round-trips private asks and misses on project, question or corrupt data', async () => {
    const dir = join(scratch, 'first');
    const other = join(scratch, 'second');
    mkdirSync(dir);
    mkdirSync(other);
    const { judge, calls } = fakeJudge(ANSWERS);
    const ask = baseline({ dir, decider: judge });
    assert.equal((await decideSpawn(ask)).kind, 'kilo');
    assert.equal((await decideSpawn(ask)).kind, 'kilo');
    assert.equal(calls.length, 1);
    assert.equal((calls[0]?.state as { task: string }).task, ask.taskDigest);
    const handle = openStore(routerStorePath());
    assert.ok(handle.ok);
    try {
      const db = handle.db.$client;
      const row = db.prepare('select key_json, value_json from decision_cache').get();
      assert.ok(row);
      assert.ok(!JSON.stringify(row).includes(ask.taskDigest));
      assert.match(String(row['key_json']), /"taskHash":"[a-f0-9]{64}"/);
      db.prepare('update decision_cache set value_json = ?').run(
        JSON.stringify({
          kind: 'answers',
          t3: false,
          res: { model: 'fake', answers: { capacity: null } },
        })
      );
    } finally {
      handle.close();
    }
    assert.equal((await decideSpawn(ask)).modelId, 'jev-9.9');
    await decideSpawn({ ...ask, dir: other });
    await decideSpawn({
      ...ask,
      formula: {
        ...FORMULA,
        questions: {
          ...FORMULA.questions,
          capacity: { ...FORMULA.questions.capacity, instructions: 'A new rubric.' },
        },
      },
    });
    assert.equal(calls.length, 4);
  });

  test('filtered explicit kind options offer concrete models and bind only inside the lane', async () => {
    const variant = { provider: 'kilo', model: 'better', costWeight: 3 };
    const formula: SpawnFormula = {
      ...FORMULA,
      lanes: { ...FORMULA.lanes, base: [...(FORMULA.lanes['base'] ?? []), variant] },
      questions: {
        ...FORMULA.questions,
        agent_kind: { type: 'choice', options: ['kilo', 'omp/flash-2'] },
      },
    };
    const { judge, calls } = fakeJudge({
      ...ANSWERS,
      agent_kind: answer({ choice: 'kilo/better', probabilities: { 'kilo/better': 1 } }),
    });
    const d = await decideSpawn(
      baseline({
        formula,
        needs: ['slack'],
        candidates: [{ name: 'omp/flash-2', provider: 'omp', capabilities: [] }],
        decider: judge,
      })
    );
    const kind = calls[0]?.questions['agent_kind'];
    assert.ok(kind?.type === 'choice');
    assert.deepEqual(Object.keys(kind.criteria), ['kilo/glm-flash', 'kilo/better']);
    assert.equal(d.model, 'better');
  });

  test('an empty explicit kind intersection asks no empty choice and keeps the lane default', async () => {
    const formula: SpawnFormula = {
      ...FORMULA,
      questions: {
        ...FORMULA.questions,
        agent_kind: { type: 'choice', options: ['not-a-survivor'] },
      },
    };
    const { judge, calls } = fakeJudge(ANSWERS);
    const decision = await decideSpawn(baseline({ formula, decider: judge }));
    assert.ok(calls[0]);
    assert.equal(Object.hasOwn(calls[0].questions, 'agent_kind'), false);
    assert.equal(decision.status, 'decided');
    assert.equal(decision.kind, 'kilo');
    assert.equal(decision.topAnswers?.['agent_kind'], undefined);
  });

  test('current capacity needs no lane and no candidate', async () => {
    const { judge } = fakeJudge({
      capacity: answer({ choice: 'current', probabilities: { current: 0.9 } }),
    });
    const d = await decideSpawn(baseline({ decider: judge }));
    assert.equal(d.status, 'decided');
    assert.equal(d.capacity, 'current');
    assert.equal(d.kind, undefined);
  });

  test('a confident lane answer naming an emptied lane falls to the next by cost', async () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({
      providers: {
        kilo: { spent: 10, cap: 10 },
        omp: { spent: 10, cap: 10 },
        typesafe: { spent: 0, cap: 10 },
      },
    });
    const { judge } = fakeJudge({
      ...ANSWERS,
      lane: answer({ choice: 'base', probabilities: { base: 0.9 } }),
      agent_kind: answer({ choice: 'omp', probabilities: { omp: 0.9 } }),
    });
    const snap = budgetSnapshot({ kind: 'gateway' }, Date.now());
    assert.ok(snap.state === 'ok');
    const d = await decideSpawn({
      taskDigest: 'x',
      needs: [],
      budget: snap,
      candidates: [],
      formula: FORMULA,
      decider: judge,
    });
    assert.equal(d.status, 'decided');
    assert.equal(d.lane, 'smart');
    assert.equal(d.kind, 'typesafe');
  });
});

describe('the capability filter in the decider', () => {
  test('a need no lane carries leaves the fallback', () => {
    // the standalone filter's contract, exercised through the same shape
    const out = capabilityFilter(
      [
        { name: 'kilo/glm-flash', provider: 'kilo', capabilities: [] },
        { name: 'omp/flash-2', provider: 'omp' },
      ],
      ['browser']
    );
    assert.deepEqual(
      out.rejected.map(r => r.name),
      ['kilo/glm-flash']
    );
    assert.deepEqual(out.pending, ['omp/flash-2']);
  });
});
