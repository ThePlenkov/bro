/** BRO-21 production wiring (bead bro-l42lx.2, bro-vzatz): the production
 *  EngineMap binds every engine the ship and contract formulas name, and
 *  the ship-only seams (interview assess, spec draft, triage probes,
 *  fanout drive, e2e push) behave as bound. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DecideResult, JudgeFacade, ReviewFacade } from '@broject/core';
import type { EngineHandler, EngineMap, StageCall } from '@broject/pipeline';
import { initRepo, inside } from './commands/testrepo.ts';
import { engines } from './pipeline-engines.ts';
import {
  CONTRACT_FORMULA,
  childDriver,
  embeddedFormula,
  SHIP_FORMULA,
  worktreePush,
} from './ship-drive.ts';
import {
  draftPrompt,
  formulaEngines,
  hostOpenPrs,
  inFlightLimit,
  judgeAssess,
  liveClaims,
  mapBounded,
  PR_FILES_IN_FLIGHT,
  parseDraft,
  SHIP_ENGINE_SLOTS,
  shipEngines,
  ShipSeamError,
  type ShipEngineDeps,
} from './ship-engines.ts';

const call = { runId: 'r1', item: 'bro-x', ctx: {} } as unknown as StageCall;

function invokeOf(v: EngineMap[keyof EngineMap]): EngineHandler['invoke'] {
  if (typeof v === 'function') return v;
  assert.ok(v !== undefined, 'engine slot must be bound');
  return v.invoke;
}

function fakeJudge(
  noul: Record<string, number>,
  low: string[] = []
): JudgeFacade & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    decide: async (_state, questions) => {
      asked.push(Object.keys(questions));
      const answers = Object.fromEntries(
        Object.keys(questions).map(k => [
          k,
          { type: 'noul' as const, noul: noul[k] ?? 0, confidence: 0.9, decidedBy: 'fake' },
        ])
      );
      return { answers, model: 'fake', latencyMs: 0, lowConfidence: low } satisfies DecideResult;
    },
  };
}

describe('ship formulas', () => {
  test('ship.pipeline.toml composes interview→spec→incept→triage→develop→evidence→capture (R1)', () => {
    const f = embeddedFormula(SHIP_FORMULA);
    assert.deepEqual(
      f.formula.stages.map(s => s.name),
      ['interview', 'spec', 'incept', 'triage', 'develop', 'evidence', 'capture']
    );
    assert.deepEqual(formulaEngines(f.formula), [
      'interview',
      'spec-author',
      'incept',
      'triage',
      'fanout',
      'evidence',
      'learn',
    ]);
  });

  test('contract.pipeline.toml is the canonical bro-7d5nb stage set', () => {
    const f = embeddedFormula(CONTRACT_FORMULA);
    assert.deepEqual(
      f.formula.stages.map(s => s.name),
      ['classify', 'route', 'intake', 'work', 'verify', 'review', 'accept', 'merge', 'capture']
    );
  });

  test('a missing embedded formula fails loud', () => {
    assert.throws(
      () => embeddedFormula('nope.pipeline.toml'),
      /embedded formula nope\.pipeline\.toml is missing/
    );
  });
});

describe('production engines(dir) — ship bindings', () => {
  test('binds every engine named in ship.pipeline.toml and contract.pipeline.toml', () => {
    const { root, main } = initRepo('bro-ship-engines-');
    inside(main, root, () => {
      const map = engines(main);
      for (const name of [SHIP_FORMULA, CONTRACT_FORMULA]) {
        for (const engine of formulaEngines(embeddedFormula(name).formula)) {
          assert.equal(
            typeof invokeOf(map[engine as keyof EngineMap]),
            'function',
            `${name}: ${engine} must be bound`
          );
        }
      }
      for (const slot of SHIP_ENGINE_SLOTS)
        assert.ok(map[slot] !== undefined, `${slot} must be bound`);
    });
  });

  test('building the ship engine map does not resolve the review host', () => {
    let resolved = 0;
    const deps = {
      dir: process.cwd(),
      host: () => {
        resolved += 1;
        throw new Error('host resolved eagerly');
      },
    } as unknown as ShipEngineDeps;
    shipEngines(deps);
    assert.equal(resolved, 0);
  });
});

describe('interview assess over the judge', () => {
  test('confidently-stated elements are supplied from the intent', async () => {
    const judge = fakeJudge({ outcome: 0.9, acceptance: 0.8, scope: 0.7 });
    const a = await judgeAssess(judge)(call, {
      intent: 'add --since to bro debt list',
      answers: [],
    });
    assert.equal(a.verdict, 'assessed');
    if (a.verdict !== 'assessed') return;
    assert.deepEqual(a.dor.outcome, {
      status: 'supplied',
      source: 'intent',
      value: 'add --since to bro debt list',
    });
  });

  test('an unstated or low-confidence element becomes a question with a default', async () => {
    const judge = fakeJudge({ outcome: 0.9, acceptance: 0.1, scope: 0.9 }, ['scope']);
    const a = await judgeAssess(judge)(call, { intent: 'x', answers: [] });
    assert.ok(a.verdict === 'assessed');
    assert.equal(a.dor.acceptance.status, 'missing');
    assert.equal(a.dor.scope.status, 'missing');
    if (a.dor.acceptance.status === 'missing') assert.equal(a.dor.acceptance.default, 'as-written');
  });

  test('answers settle their elements without re-asking the judge; decline declines', async () => {
    const judge = fakeJudge({ outcome: 0.9 });
    const answer = (q: string, option: string) => ({
      question: q,
      option,
      label: option,
      decided_by: 'judge' as const,
    });
    const a = await judgeAssess(judge)(call, {
      intent: 'x',
      answers: [answer('dor-acceptance', 'as-written'), answer('dor-scope', 'as-written')],
    });
    assert.deepEqual(judge.asked, [['outcome']]);
    assert.ok(a.verdict === 'assessed' && a.dor.scope.status === 'supplied');
    const d = await judgeAssess(judge)(call, {
      intent: 'x',
      answers: [answer('dor-scope', 'decline')],
    });
    assert.equal(d.verdict, 'declined');
  });
});

describe('spec draft turn', () => {
  const draft = {
    title: 'T',
    area: 'cli',
    owns: ['packages/cli/src/x.ts'],
    problem: 'p',
    design: 'd',
    requirements: ['R1'],
    verify: 'v',
    openPoints: [],
  };

  /** Two well-formed options — the minimum a customer point needs. */
  const customerOptions = [
    { id: 'a', label: 'store A', consequence: 'claims live in A' },
    { id: 'b', label: 'store B', consequence: 'claims live in B' },
  ];

  test('the prompt carries the key, intent and lint findings', () => {
    const p = draftPrompt({ key: 'BRO-99', intent: 'do x', dor: {}, answers: [], findings: [] });
    assert.match(p, /BRO-99/);
    assert.match(p, /Intent: do x/);
  });

  test('a fenced JSON reply parses; a malformed one throws', () => {
    assert.deepEqual(parseDraft(`here:\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``), draft);
    assert.throws(() => parseDraft('no json'), ShipSeamError);
    assert.throws(
      () => parseDraft(JSON.stringify({ ...draft, owns: 'x' })),
      /malformed field\(s\) owns/
    );
  });

  test('the bro-l42lx.6 evidence shape — verify as a list, openPoints as bare strings — normalizes', () => {
    const natural = {
      ...draft,
      verify: ['run npm run build', 'run npm test'],
      openPoints: ['which store backend', 'how claims expire'],
    };
    const parsed = parseDraft(JSON.stringify(natural));
    assert.equal(parsed.verify, 'run npm run build\nrun npm test');
    assert.deepEqual(parsed.openPoints, [
      { id: 'op-1', point: 'which store backend', disposition: 'implementer' },
      { id: 'op-2', point: 'how claims expire', disposition: 'implementer' },
    ]);
  });

  test('object open points keep their id/disposition; missing ones are manufactured', () => {
    const parsed = parseDraft(
      JSON.stringify({
        ...draft,
        openPoints: [
          { point: 'spike the store', disposition: 'spike' },
          {
            id: 'op-x',
            point: 'ask the customer',
            disposition: 'customer',
            options: customerOptions,
          },
        ],
      })
    );
    assert.deepEqual(parsed.openPoints, [
      { id: 'op-1', point: 'spike the store', disposition: 'spike' },
      { id: 'op-x', point: 'ask the customer', disposition: 'customer', options: customerOptions },
    ]);
    assert.deepEqual(
      parseDraft(JSON.stringify({ ...draft, openPoints: undefined })).openPoints,
      []
    );
  });

  test('a customer point without valid options is malformed — the stage cannot complete it', () => {
    const customer = (extra: Record<string, unknown>): unknown[] => [
      { point: 'ask the customer', disposition: 'customer', ...extra },
    ];
    const malformed = /malformed field\(s\) openPoints/;
    // no options at all
    assert.throws(
      () => parseDraft(JSON.stringify({ ...draft, openPoints: customer({}) })),
      malformed
    );
    // empty, non-array and short options; entries missing id/label/consequence;
    // duplicate ids; the reserved judge id
    for (const options of [
      [],
      'yes',
      [{}],
      [{ id: 'a', label: 'l', consequence: 'c' }],
      [
        { id: 'a', label: 'l', consequence: 'c' },
        { id: 'b', label: 'l' },
      ],
      [
        { id: 'a', label: 'l', consequence: 'c' },
        { id: 'a', label: 'l2', consequence: 'c2' },
      ],
      [
        { id: 'a', label: 'l', consequence: 'c' },
        { id: 'judge', label: 'l2', consequence: 'c2' },
      ],
    ]) {
      assert.throws(
        () => parseDraft(JSON.stringify({ ...draft, openPoints: customer({ options }) })),
        malformed
      );
    }
    // a valid options array passes through — and leniency stays for implementer points
    const parsed = parseDraft(
      JSON.stringify({
        ...draft,
        openPoints: [
          { point: 'implementer decides', disposition: 'implementer' },
          { point: 'ask the customer', disposition: 'customer', options: customerOptions },
        ],
      })
    );
    assert.deepEqual(parsed.openPoints?.[1], {
      id: 'op-2',
      point: 'ask the customer',
      disposition: 'customer',
      options: customerOptions,
    });
  });

  test('genuinely malformed drafts still fail loud', () => {
    assert.throws(
      () => parseDraft(JSON.stringify({ ...draft, verify: 42 })),
      /malformed field\(s\) verify/
    );
    assert.throws(
      () => parseDraft(JSON.stringify({ ...draft, verify: ['  '], openPoints: [] })),
      /malformed field\(s\) verify/
    );
    assert.throws(
      () => parseDraft(JSON.stringify({ ...draft, openPoints: [{ id: 'x' }] })),
      /malformed field\(s\) openPoints/
    );
    assert.throws(
      () =>
        parseDraft(
          JSON.stringify({ ...draft, openPoints: [{ point: 'p', disposition: 'nobody' }] })
        ),
      /malformed field\(s\) openPoints/
    );
  });
});

describe('triage probes', () => {
  test('open PRs come from the host with their files', async () => {
    const host = {
      resolveRepo: () => 'o/r',
      openPrs: () => [{ pr: 5, headRef: 'b' }],
      prFiles: () => ['a.ts'],
      prLink: (repo: string, pr: number) => `https://h/${repo}/pull/${pr}`,
    } as unknown as ReviewFacade;
    assert.deepEqual(await hostOpenPrs(() => host)(), [
      { ref: 'https://h/o/r/pull/5', files: ['a.ts'] },
    ]);
    const bare = { resolveRepo: () => 'o/r' } as unknown as ReviewFacade;
    await assert.rejects(hostOpenPrs(() => bare)(), /cannot list open PRs/);
  });

  test('per-PR file fetches overlap but never exceed the in-flight bound (Kody perf + scanner bound)', async () => {
    let inFlight = 0;
    let peak = 0;
    const host = {
      resolveRepo: () => 'o/r',
      openPrs: () => Array.from({ length: 10 }, (_, i) => ({ pr: i + 1, headRef: `b${i}` })),
      prFiles: () => assert.fail('the async twin must be preferred'),
      prFilesAsync: async ({ pr }: { pr: number }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight -= 1;
        return [`f${pr}.ts`];
      },
      prLink: (_repo: string, pr: number) => `#${pr}`,
    } as unknown as ReviewFacade;
    const prs = await hostOpenPrs(() => host)();
    assert.equal(peak, PR_FILES_IN_FLIGHT, 'fetches overlap up to the bound, never past it');
    assert.deepEqual(
      prs.map(p => p.files[0]),
      Array.from({ length: 10 }, (_, i) => `f${i + 1}.ts`),
      'results keep the host listing order'
    );
  });

  test('mapBounded honours a custom limit; an invalid limit fails loud', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapBounded({
      items: [1, 2, 3, 4, 5],
      limit: inFlightLimit(2),
      fn: async (n: number) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 2));
        inFlight -= 1;
        return n * 10;
      },
    });
    assert.deepEqual(out, [10, 20, 30, 40, 50]);
    assert.equal(peak, 2);
    for (const bad of [0, -1, 1.5, Number.NaN])
      assert.throws(() => inFlightLimit(bad), /positive integer/);
  });

  test('live claims overlapping a path; expired leases drop', async () => {
    const rows = async () => [
      { resource: 'packages/cli/src/*', sid: 's1', leaseUntil: null },
      { resource: 'docs/', sid: 's2', leaseUntil: 5 },
      { resource: 'packages/core/', sid: 's3', leaseUntil: null },
    ];
    const got = await liveClaims(rows, () => 10)(call, ['packages/cli/src/ship.ts', 'docs/a.md']);
    assert.deepEqual(got, [{ resource: 'packages/cli/src/*', holder: 's1' }]);
  });

  test('a claim resource strips trailing globs in linear time (sonar S8786)', async () => {
    // pathological for /\*+$/: a long star run that does not end the string
    const evil = `${'*'.repeat(200_000)}x`;
    const rows = async () => [
      { resource: evil, sid: 's1', leaseUntil: null },
      { resource: 'packages/cli/**', sid: 's2', leaseUntil: null },
      { resource: '***', sid: 's3', leaseUntil: null },
    ];
    const t0 = performance.now();
    const got = await liveClaims(rows, () => 10)(call, ['packages/cli/src/ship.ts']);
    assert.ok(performance.now() - t0 < 500, 'trailing-glob strip stays linear');
    assert.deepEqual(got, [
      { resource: 'packages/cli/**', holder: 's2' },
      { resource: '***', holder: 's3' },
    ]);
  });
});

describe('bound-e2e push seam (bro-vzatz)', () => {
  test('pushes HEAD with hooks — never a bypass flag', async () => {
    const ran: [string[], string][] = [];
    await worktreePush((args, cwd) => {
      ran.push([args, cwd]);
      return '';
    })(call, '/wt');
    assert.deepEqual(ran, [[['push', '--set-upstream', 'origin', 'HEAD'], '/wt']]);
    assert.ok(!ran[0]?.[0].includes('--no-verify'));
  });
});

describe('fanout drive — one child contract run per slice (bro-vzatz)', () => {
  const BY_STAGE: Record<string, string> = {
    classify: 'solo',
    route: 'spawn',
    intake: 'accepted',
    work: 'done',
    verify: 'verified',
    review: 'push',
    accept: 'accepted',
    merge: 'landed',
    capture: 'captured',
  };
  // classify reads the item as cheap-class, so review's gate skips it
  const stub = (c: StageCall) => ({
    verdict: BY_STAGE[c.stage.name] ?? 'nope',
    ...(c.stage.name === 'classify' ? { payload: { complexity: 'simple' } } : {}),
  });
  const childMap = (seen: StageCall[]): EngineMap => {
    const fn = (c: StageCall) => {
      seen.push(c);
      return stub(c);
    };
    return { judge: fn, intake: fn, fleet: fn, e2e: fn, accept: fn, 'act-gate': fn, learn: fn };
  };

  test('starts the child under contract.pipeline.toml seeded with the work order, then resumes it', async () => {
    const { main } = initRepo('bro-ship-drive-');
    const seen: StageCall[] = [];
    const drive = childDriver(main, () => childMap(seen));
    const slice = {
      key: 's1',
      id: 'bro-s1',
      title: 'S1',
      requirements: [],
      blocked_by: [],
      created: true,
    };
    const parent = {
      runId: 'ship1',
      item: 'bro-epic',
      ctx: {},
      customer: 'alice',
    } as unknown as StageCall;
    const out = await drive(parent, { slice, run: 'ship1.s1.0', workOrder: 'WO' });
    assert.deepEqual([out.runId, out.outcome, out.stage], ['ship1.s1.0', 'end', 'capture']);
    assert.equal(seen[0]?.ctx.work_order, 'WO');
    assert.equal(seen[0]?.customer, 'alice');
    assert.equal(seen[0]?.item, 'bro-s1');
    const n = seen.length;
    const again = await drive(parent, { slice, run: 'ship1.s1.0', workOrder: 'WO' });
    assert.equal(again.outcome, 'end');
    assert.equal(
      seen.length,
      n,
      'a finished child resumes from its journal without re-running stages'
    );
  });
});
