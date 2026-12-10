/** BRO-21 production wiring (bead bro-l42lx.2, bro-vzatz): the production
 *  EngineMap binds every engine the ship and contract formulas name, and
 *  the ship-only seams (interview assess, spec draft, triage probes,
 *  fanout drive, e2e push) behave as bound. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import type { DecideResult, JudgeFacade, ReviewFacade, TaskRow } from '@broject/core';
import type {
  CustomerDelegation,
  EngineHandler,
  EngineMap,
  JournalRow,
  PipelineJournal,
  StageCall,
} from '@broject/pipeline';
import {
  appendCustomerRecord,
  customerChannelPath,
  delegationRecord,
  memoryJournal,
  parsePipelineFormula,
  readCustomerFile,
  resolveDelegation,
  resumePipeline,
  runPipeline,
  SHIP_LINEAGE_CTX,
} from '@broject/pipeline';
import { initRepo, inside } from './commands/testrepo.ts';
import { engines } from './pipeline-engines.ts';
import {
  CONTRACT_FORMULA,
  childDriver,
  embeddedFormula,
  inheritDelegation,
  SHIP_FORMULA,
  slicePrPublish,
  worktreePush,
} from './ship-drive.ts';
import { shellWords } from '@broject/providers';
import {
  draftPrompt,
  executableVerifyCommand,
  fanoutRepair,
  formulaEngines,
  hostOpenPrs,
  inFlightLimit,
  judgeAssess,
  liveClaims,
  mapBounded,
  PR_FILES_IN_FLIGHT,
  parseDraft,
  SHIP_ENGINE_SLOTS,
  SPEC_DRAFT_MAX_RETRIES,
  shipEngines,
  ShipSeamError,
  type ShipEngineDeps,
  verifyCommandOf,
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

const SPEC_ONLY = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "spec"
engine = "spec-author"
verdicts = ["drafted", "questions", "failed"]
[transitions]
spec = { drafted = "end", questions = "park", failed = "retry" }
`)
);

type DraftEvent = { turn: number; raw: string; error?: string };
type DraftRow = JournalRow & { spec_draft?: DraftEvent };

const draftEvents = (journal: PipelineJournal): DraftEvent[] =>
  journal
    .rows()
    .map(row => (row as DraftRow).spec_draft)
    .filter((event): event is DraftEvent => event !== undefined);

/** A temp repo the production spec workspace can allocate/write/lint in. */
function specRepo(): { root: string; main: string } {
  return initRepo('bro-ship-spec-retry-', main => {
    mkdirSync(join(main, 'specs'), { recursive: true });
    mkdirSync(join(main, 'src'), { recursive: true });
    writeFileSync(join(main, 'src', 'b.ts'), 'export {};\n');
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ sdd: { dir: 'specs' } }));
  });
}

/** The production ship binding around a scripted model turn. The fake
 *  host already knows a PR for the branch, so publish stays idempotent
 *  and never pushes in the unit fixture. */
interface SpecHarnessInput {
  dir: string;
  replies: string[];
}

function shipSpecHarness(input: SpecHarnessInput): {
  engines: Pick<EngineMap, 'spec-author'>;
  prompts: string[];
} {
  const { dir, replies } = input;
  const prompts: string[] = [];
  const host = {
    resolveRepo: () => 'o/r',
    prsForBranch: () => [7],
    createPr: () => ({ pr: 7, url: 'https://example.test/o/r/pull/7' }),
  } as unknown as ReviewFacade;
  const deps = {
    dir,
    store: {},
    judge: fakeJudge({}),
    delegated: () => ({ judge: undefined, confidence: 1 }),
    turn: async (prompt: string) => {
      prompts.push(prompt);
      const reply = replies.shift();
      assert.ok(reply !== undefined, 'the scripted model has a reply for every turn');
      return reply;
    },
    host: () => host,
    claims: async () => [],
    drive: async () => {
      throw new Error('fanout is outside this spec-stage harness');
    },
  } as unknown as ShipEngineDeps;
  const bound = shipEngines(deps);
  return { engines: { 'spec-author': bound['spec-author'] }, prompts };
}

interface SpecRunInput extends SpecHarnessInput {
  runId: string;
}

async function runSpecStage(
  input: SpecRunInput
): Promise<{ journal: PipelineJournal; prompts: string[]; result?: unknown; error?: unknown }> {
  const harness = shipSpecHarness(input);
  const journal = memoryJournal(input.runId);
  try {
    const result = await runPipeline(SPEC_ONLY, 'bro-x', {
      engines: harness.engines,
      journal,
      formulaSha: 'f00d',
      customer: 'customer-1',
      ctx: { intent: 'add the spec-key command' },
    });
    return { journal, prompts: harness.prompts, result };
  } catch (error) {
    return { journal, prompts: harness.prompts, error };
  }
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
    requirements: ['R1 is executable — test: `npm test -- r1`'],
    verify: 'v',
    openPoints: [],
  };

  /** Two well-formed options — the minimum a customer point needs. */
  const customerOptions = [
    { id: 'a', label: 'store A', consequence: 'claims live in A' },
    { id: 'b', label: 'store B', consequence: 'claims live in B' },
  ];

  /** A draft parse with only the named fields overridden. */
  const parseDraftSafe = (over: Record<string, unknown>) => () =>
    parseDraft(JSON.stringify({ ...draft, ...over }));

  test('the prompt carries the key, intent and lint findings', () => {
    const p = draftPrompt({ key: 'BRO-99', intent: 'do x', dor: {}, answers: [], findings: [] });
    assert.match(p, /BRO-99/);
    assert.match(p, /Intent: do x/);
    assert.match(p, /at least two unique well-formed options/);
    assert.match(p, /Every requirement must be executable acceptance/);
    assert.match(p, /never broad area labels such as "docs"/);
    assert.match(p, /acceptance facets of one change, not a\s+work-breakdown structure/);
    assert.match(p, /carry it forward faithfully/);
  });

  test('a fenced JSON reply parses; a malformed one throws', () => {
    assert.deepEqual(parseDraft(`here:\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``), draft);
    assert.throws(() => parseDraft('no json'), ShipSeamError);
    assert.throws(
      () => parseDraft(JSON.stringify({ ...draft, owns: 'x' })),
      /malformed field\(s\) owns/
    );
  });

  test('bro-l42lx.18: a prose-only requirement is malformed — executable acceptance cannot drop out', () => {
    assert.throws(
      () =>
        parseDraft(
          JSON.stringify({ ...draft, requirements: ['Document the flag in the docs page'] })
        ),
      /malformed field\(s\) requirements/
    );
  });

  test('bro-l42lx.18: the verify command is carried into prose rows with shell syntax explicit', () => {
    const command =
      'grep -q -- "--interactive" site/content/docs/commands/ship.md && grep -q -- "--orchestrated" site/content/docs/commands/ship.md';
    const parsed = parseDraft(
      JSON.stringify({
        ...draft,
        requirements: ['Document the interactive and orchestrated flags.'],
        verify: `Run: ${command}`,
      })
    );
    assert.equal(
      parsed.requirements[0],
      `Document the interactive and orchestrated flags. test: \`sh -c '${command}'\``
    );
  });

  test('compact shell operators still wrap — `a&&b` without spaces is shell syntax', () => {
    assert.equal(
      executableVerifyCommand('grep foo x&&grep bar y'),
      "sh -c 'grep foo x&&grep bar y'"
    );
    assert.equal(executableVerifyCommand('cat in>out'), "sh -c 'cat in>out'");
    assert.equal(executableVerifyCommand('npm test'), 'npm test');
  });

  test('apostrophes escape as POSIX shell words — the wrapped argv round-trips verbatim', () => {
    const command = "grep -q 'it works' x && echo 'don\'t'";
    const wrapped = executableVerifyCommand(command);
    assert.ok(wrapped.includes("'\\''"), 'apostrophes carry the POSIX escape sequence');
    // the runner splits the wrapped text back into argv — the sh -c
    // argument must be byte-identical to the original command
    assert.deepEqual(shellWords(wrapped), ['sh', '-c', command]);
  });

  test('one verify command is never copied across rows it cannot prove', () => {
    const two = parseDraftSafe({
      requirements: ['row one', 'row two'],
      verify: 'Run: npm test -- a',
    });
    assert.throws(two, /malformed field\(s\) requirements/);
    // ambiguous multi-command verify prose carries nothing either
    const ambiguous = parseDraftSafe({
      requirements: ['row one'],
      verify: 'Run: npm test -- a\nRun: npm test -- b',
    });
    assert.throws(ambiguous, /malformed field\(s\) requirements/);
  });

  test('verifyCommandOf reads one Run:/Command: line; distinct commands are ambiguous', () => {
    assert.equal(verifyCommandOf('Run: npm test'), 'npm test');
    assert.equal(verifyCommandOf('Command: npm run build'), 'npm run build');
    assert.equal(verifyCommandOf('Run: npm test\nCommand: npm test'), 'npm test');
    assert.equal(verifyCommandOf('Run: npm test\nRun: npm run build'), undefined);
    assert.equal(verifyCommandOf('prose only'), undefined);
    assert.equal(verifyCommandOf(undefined), undefined);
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

  test('bro-foj9d: an uppercase OP-n id folds to the canonical lowercase — never a KEY-N reference', () => {
    const parsed = parseDraft(
      JSON.stringify({
        ...draft,
        openPoints: [
          { id: 'OP-1', point: 'which store backend', disposition: 'implementer' },
          { id: 'OP-2', point: 'how claims expire', disposition: 'implementer' },
        ],
      })
    );
    assert.deepEqual(parsed.openPoints, [
      { id: 'op-1', point: 'which store backend', disposition: 'implementer' },
      { id: 'op-2', point: 'how claims expire', disposition: 'implementer' },
    ]);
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

  test('bro-l42lx.7: a malformed openPoints draft retries with feedback and the spec stage completes', async () => {
    const { main } = specRepo();
    const natural = {
      ...draft,
      owns: ['src/b.ts'],
      verify: ['run npm run build', 'run npm test'],
    };
    const malformed = JSON.stringify({
      ...natural,
      openPoints: [{ id: 'store', point: 'which store backend', disposition: 'customer' }],
    });
    const corrected = JSON.stringify({ ...natural, openPoints: [] });
    const run = await runSpecStage({
      dir: main,
      replies: [malformed, corrected],
      runId: 'r-spec-retry',
    });

    assert.equal(run.error, undefined);
    assert.equal((run.result as { verdict?: string }).verdict, 'drafted');
    assert.equal(run.prompts.length, 2);
    const feedbackLine =
      'The previous draft failed validation: ship: spec draft: malformed field(s) openPoints. ' +
      'Correct exactly the malformed field(s) and return one corrected JSON object.';
    assert.ok((run.prompts[1] ?? '').split('\n').includes(feedbackLine));
    const events = draftEvents(run.journal);
    assert.ok(events.some(e => e.turn === 1 && e.raw === malformed && e.error === undefined));
    assert.ok(
      events.some(e => e.turn === 1 && e.raw === malformed && e.error?.includes('openPoints'))
    );
    assert.ok(events.some(e => e.turn === 2 && e.raw === corrected));
  });

  test('bro-l42lx.7: persistently malformed drafts fail loud after bounded feedback, fully journaled', async () => {
    const { main } = specRepo();
    const malformed = JSON.stringify({
      ...draft,
      owns: ['src/b.ts'],
      verify: ['run npm run build'],
      openPoints: [{ point: 'ask the customer', disposition: 'customer' }],
    });
    const replies = Array.from({ length: SPEC_DRAFT_MAX_RETRIES + 1 }, () => malformed);
    const run = await runSpecStage({ dir: main, replies, runId: 'r-spec-malformed' });

    assert.ok(run.error instanceof ShipSeamError);
    assert.match(
      (run.error as Error).message,
      /spec draft failed after 3 feedback-bounded turn\(s\): ship: spec draft: malformed field\(s\) openPoints/
    );
    assert.equal(run.prompts.length, SPEC_DRAFT_MAX_RETRIES + 1);
    assert.match(run.prompts[1] ?? '', /malformed field\(s\) openPoints/);
    assert.match(run.prompts[2] ?? '', /malformed field\(s\) openPoints/);
    const events = draftEvents(run.journal);
    assert.equal(events.filter(e => e.error?.includes('openPoints')).length, 3);
    assert.ok(
      [1, 2, 3].every(
        turn =>
          events.some(e => e.turn === turn && e.raw === malformed && e.error === undefined) &&
          events.some(e => e.turn === turn && e.raw === malformed && e.error !== undefined)
      )
    );
  });

  test('bro-l42lx.7: raw-draft journal rows keep the pending intent resumable', async () => {
    const { main } = specRepo();
    const malformed = JSON.stringify({
      ...draft,
      owns: ['src/b.ts'],
      openPoints: [{ point: 'ask the customer', disposition: 'customer' }],
    });
    const replies = Array.from({ length: SPEC_DRAFT_MAX_RETRIES + 1 }, () => malformed);
    const failed = await runSpecStage({ dir: main, replies, runId: 'r-spec-resume' });
    assert.ok(failed.error instanceof ShipSeamError);

    const corrected = JSON.stringify({ ...draft, owns: ['src/b.ts'], openPoints: [] });
    const retry = shipSpecHarness({ dir: main, replies: [corrected] });
    const result = await resumePipeline(SPEC_ONLY, 'bro-x', failed.journal, {
      engines: retry.engines,
      journal: failed.journal,
      formulaSha: 'f00d',
      customer: 'customer-1',
      ctx: { intent: 'add the spec-key command' },
    });

    assert.equal(result.verdict, 'drafted');
    assert.equal(
      retry.prompts.length,
      1,
      'resume re-fires the stage once, not every journaled event'
    );
    assert.ok(draftEvents(failed.journal).some(e => e.raw === corrected));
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

describe('fanoutRepair — the production legacy-slice repair seam (bro-l42lx.12)', () => {
  const BRO31 = [
    '---',
    'template: brotocol/spec@2',
    'id: BRO-31',
    'title: "t"',
    'status: draft',
    'owns:',
    '  - "packages/core/src/exits.ts"',
    '---',
    '',
    '# BRO-31',
    '',
    '## Requirements',
    '',
    '- R1: printUsage emits the usage text through exactly one mechanism.',
  ].join('\n');

  const legacyBead = (): TaskRow => ({
    id: 'bro-s1',
    title: 'BRO-31 s1 — slice',
    status: 'open',
    description: 'spec: BRO-31#R1\n\nSlice s1 of BRO-31 — planned by ship run 5de0b5f5.',
  });

  function memoryStore(rows: TaskRow[]) {
    return {
      rows,
      get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
        rows.find(r => r.id === id) as T | undefined,
      update: (id: string, patch: Record<string, string | number>): void => {
        const row = rows.find(r => r.id === id);
        if (row !== undefined && typeof patch.description === 'string') {
          row.description = patch.description;
        }
      },
      list: <T extends TaskRow = TaskRow>(): T[] => rows as T[],
      create: <T extends TaskRow = TaskRow>(): T => rows[0] as T,
      deps: (): never[] => [],
      link: (): void => undefined,
    };
  }

  const wsOf = (rows: TaskRow[]) => ({
    read: () => ({ path: 'specs/BRO-31.spec.md', text: BRO31 }),
    tasks: () => memoryStore(rows),
  });

  const callCtx = {
    runId: 'ship1',
    item: 'bro-epic',
    ctx: { key: 'BRO-31', path: 'specs/BRO-31.spec.md' },
  } as unknown as StageCall;

  test('enriches a pre-fix bead with the spec-derived sections and reports the appended headings', async () => {
    const rows = [legacyBead()];
    const report = await fanoutRepair(wsOf(rows))(callCtx, { ...SLICE_S1, key: 'S1' });
    assert.deepEqual(report.appended.sort(), ['Acceptance', 'DoD', 'DoR', 'Scenarios']);
    const body = rows[0]?.description ?? '';
    assert.match(body, /## Acceptance[\s\S]*BRO-31#R1/);
    assert.match(body, /## DoR[\s\S]*Outcome:/);
    assert.match(body, /planned by ship run 5de0b5f5/, 'provenance prose is never rewritten');
    const again = await fanoutRepair(wsOf(rows))(callCtx, { ...SLICE_S1, key: 'S1' });
    assert.deepEqual(again.appended, [], 'the re-fire is append-only-absent — it converges');
  });

  test('fails loud when the bead is unknown, the spec dropped the slice, or the run carries no KEY-N', async () => {
    const rows = [legacyBead()];
    await assert.rejects(
      async () => fanoutRepair(wsOf(rows))(callCtx, { ...SLICE_S1, key: 'S1', id: 'bro-gone' }),
      /bro-gone is not a known bead/
    );
    await assert.rejects(
      async () => fanoutRepair(wsOf(rows))(callCtx, { ...SLICE_S1, key: 'S9' }),
      /carries no slice S9/
    );
    const noKey = { ...callCtx, ctx: {} } as unknown as StageCall;
    await assert.rejects(
      async () => fanoutRepair(wsOf(rows))(noKey, { ...SLICE_S1, key: 'S1' }),
      /carries no spec KEY-N/
    );
  });
});

describe('bound-e2e push seam (bro-vzatz)', () => {
  test('pushes HEAD with hooks — never a bypass flag', async () => {
    const ran: [string[], string][] = [];
    await worktreePush(
      (args, cwd) => {
        ran.push([args, cwd]);
        return '';
      },
      () => undefined
    )(call, '/wt');
    assert.deepEqual(ran, [[['push', '--set-upstream', 'origin', 'HEAD'], '/wt']]);
    assert.ok(!ran[0]?.[0].includes('--no-verify'));
  });

  test('a refusing identity guard throws before any push (bro-16l)', () => {
    const ran: [string[], string][] = [];
    assert.throws(
      () =>
        worktreePush(
          (args, cwd) => {
            ran.push([args, cwd]);
            return '';
          },
          () => 'push refused by the identity guard: github.com would decline these commits'
        )(call, '/wt'),
      /push refused by the identity guard/
    );
    assert.deepEqual(ran, []);
  });
});

/** Run/item/customer identities the fanout-drive fixtures share — one
 *  constant per identity, never a scattered literal. */
const PARENT_RUN = 'ship1';
const CHILD_RUN = 'ship1.s1.0';
const EPIC_ITEM = 'bro-epic';
const CUSTOMER_ALICE = 'alice';

/** The slice bead + parent call both fanout-drive suites drive — one
 *  fixture, never a per-test clone. */
const SLICE_S1 = {
  key: 's1',
  id: 'bro-s1',
  title: 'S1',
  requirements: [],
  blocked_by: [],
  created: true,
};
const PARENT_SHIP1 = {
  runId: PARENT_RUN,
  item: EPIC_ITEM,
  ctx: {},
  customer: CUSTOMER_ALICE,
} as unknown as StageCall;

interface RaceChildEnv {
  dir: string;
  barrier: string;
  mode: string;
  key: string;
}

interface RaceTurnInput extends RaceChildEnv {
  round: number;
  run: string;
}

/** Child-process half of the inheritance race regression. The test spawns
 *  this same module so the contending writers share no in-process lock state. */
function waitRaceTurn(input: RaceTurnInput): void {
  writeFileSync(join(input.barrier, `${input.round}-${input.mode}`), '');
  while (readdirSync(input.barrier).length < (input.round + 1) * 2) {
    // synchronous spin — the narrow check→append race window is the point
  }
}

function raceWrite(input: RaceTurnInput): void {
  if (input.mode === 'inherit') {
    inheritDelegation(
      input.dir,
      { runId: PARENT_RUN, item: EPIC_ITEM, customer: CUSTOMER_ALICE },
      { run: input.run, item: SLICE_S1.id }
    );
    return;
  }
  if (input.mode !== 'revoke') throw new Error(`unknown race mode: ${input.mode}`);
  const file = customerChannelPath({ dir: input.dir, runId: input.run });
  assert.ok(file !== null);
  appendCustomerRecord(
    file,
    delegationRecord({
      runId: input.run,
      item: SLICE_S1.id,
      spec: { delegate: 'none' },
      by: CUSTOMER_ALICE,
      key: input.key,
    })
  );
}

function raceChildEnv(): RaceChildEnv {
  const raw = {
    dir: process.env.SHIP_RACE_DIR,
    barrier: process.env.SHIP_RACE_BARRIER,
    mode: process.env.SHIP_RACE_MODE,
    key: process.env.BRO_PIPELINE_KEY,
  };
  const missing = Object.entries(raw)
    .filter(([, value]) => value === undefined)
    .map(([name]) => name);
  if (missing.length > 0) throw new Error(`missing race environment: ${missing.join(',')}`);
  return raw as RaceChildEnv;
}

function runRaceChild(): void {
  const env = raceChildEnv();
  for (let round = 0; round < 40; round += 1) {
    const input = { ...env, round, run: `race-child-${round}` };
    waitRaceTurn(input);
    raceWrite(input);
  }
  process.exit(0);
}

if (process.env.SHIP_INHERIT_RACE_CHILD === '1') runRaceChild();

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
    ...(c.stage.name === 'merge'
      ? {
          payload: {
            verdict: 'landed',
            state: 'MERGED',
            pr: 'https://github.com/ThePlenkov/bro/pull/1663',
            headSha: 'head-sha-1663',
            mergeSha: 'merge-sha-1663',
          },
        }
      : {}),
  });
  const childMap = (seen: StageCall[]): EngineMap => {
    const fn = (c: StageCall) => {
      seen.push(c);
      return stub(c);
    };
    return { judge: fn, intake: fn, fleet: fn, e2e: fn, accept: fn, 'act-gate': fn, learn: fn };
  };

  test('intent-referenced beads ride the child lineage exclusion contract (bro-sgup8)', async () => {
    const { main } = initRepo('bro-ship-drive-ref-');
    const seen: StageCall[] = [];
    const drive = childDriver(main, () => childMap(seen));
    const parent = {
      ...PARENT_SHIP1,
      ctx: { intent: 'continue bro-nowzf and ship its remaining fix' },
    } as unknown as StageCall;
    const out = await drive(parent, { slice: SLICE_S1, run: 'ship1.s1.ref', workOrder: 'WO' });
    assert.equal(out.outcome, 'end');
    assert.deepEqual(seen[0]?.ctx[SHIP_LINEAGE_CTX], {
      run: 'ship1',
      item: 'bro-epic',
      exclude: ['bro-nowzf'],
    });
  });

  test('starts the child under contract.pipeline.toml seeded with the work order, then resumes it', async () => {
    const { main } = initRepo('bro-ship-drive-');
    const seen: StageCall[] = [];
    const drive = childDriver(main, () => childMap(seen));
    const slice = SLICE_S1;
    const parent = PARENT_SHIP1;
    const out = await drive(parent, { slice, run: 'ship1.s1.0', workOrder: 'WO' });
    assert.deepEqual([out.runId, out.outcome, out.stage], ['ship1.s1.0', 'end', 'capture']);
    assert.deepEqual(out.landing, {
      pr: 'https://github.com/ThePlenkov/bro/pull/1663',
      headSha: 'head-sha-1663',
      mergeSha: 'merge-sha-1663',
    });
    assert.equal(seen[0]?.ctx.work_order, 'WO');
    assert.deepEqual(seen[0]?.ctx[SHIP_LINEAGE_CTX], { run: 'ship1', item: 'bro-epic' });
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

describe('fanout drive — standing-delegation inheritance (bro-7ppcu)', () => {
  const KEY = 'k'.repeat(32);
  const parent = PARENT_SHIP1;
  const child = { run: CHILD_RUN, item: SLICE_S1.id };

  const inheritRepo = () => initRepo('bro-ship-inherit-');

  /** Pin the channel key — hermetic on keyed and unkeyed machines alike. */
  const withKey = async (fn: () => Promise<void>): Promise<void> => {
    const saved = process.env.BRO_PIPELINE_KEY;
    process.env.BRO_PIPELINE_KEY = KEY;
    try {
      await fn();
    } finally {
      if (saved === undefined) delete process.env.BRO_PIPELINE_KEY;
      else process.env.BRO_PIPELINE_KEY = saved;
    }
  };

  const parentChannel = (main: string): string => {
    const file = customerChannelPath({ dir: main, runId: PARENT_RUN });
    assert.ok(file !== null, 'the fixture repo has a pipeline plane');
    return file;
  };
  const childRows = (main: string): unknown[] => {
    const file = customerChannelPath({ dir: main, runId: CHILD_RUN });
    assert.ok(file !== null);
    return readCustomerFile(file);
  };
  const signParent = (
    main: string,
    over: Partial<Parameters<typeof delegationRecord>[0]> = {}
  ): void => {
    appendCustomerRecord(
      parentChannel(main),
      delegationRecord({
        runId: PARENT_RUN,
        item: EPIC_ITEM,
        spec: { delegate: 'judge' },
        by: CUSTOMER_ALICE,
        key: KEY,
        ...over,
      })
    );
  };
  const appendChildDelegation = (
    main: string,
    spec: Parameters<typeof delegationRecord>[0]['spec'],
    by = CUSTOMER_ALICE
  ): void => {
    const file = customerChannelPath({ dir: main, runId: CHILD_RUN });
    assert.ok(file !== null);
    appendCustomerRecord(
      file,
      delegationRecord({
        runId: CHILD_RUN,
        item: SLICE_S1.id,
        spec,
        by,
        key: KEY,
      })
    );
  };
  /** The child-channel resolution the accept gate itself would compute. */
  const childQuery = (rows: unknown[], stage: string) =>
    resolveDelegation(rows, {
      runId: CHILD_RUN,
      item: SLICE_S1.id,
      stage,
      customer: CUSTOMER_ALICE,
      key: KEY,
    });
  const childDelegation = (main: string) => childQuery(childRows(main), 'accept');

  test('the parent’s standing delegation reaches the child channel, valid for the child run', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main);
      inheritDelegation(main, parent, child);
      inheritDelegation(main, parent, child);
      const got = childDelegation(main);
      assert.equal(got.status, 'active');
      const rows = childRows(main);
      assert.equal(rows.length, 1, 'exactly one derivative row — never a duplicate');
    }));

  test('a stage-scoped delegation copies its stages verbatim — covered in the child, not beyond', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main, { spec: { delegate: 'judge', stages: ['accept'] } });
      inheritDelegation(main, parent, child);
      assert.equal(childDelegation(main).status, 'active');
      assert.equal(childQuery(childRows(main), 'verify').status, 'none');
    }));

  test('no parent delegation → the child channel stays empty', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      inheritDelegation(main, parent, child);
      assert.deepEqual(childRows(main), []);
    }));

  test('a worker-signed or forged parent row is never inherited', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main, { by: 'worker-7' });
      inheritDelegation(main, parent, child);
      assert.deepEqual(childRows(main), []);
    }));

  test('a direct customer decision on the child channel outranks inheritance', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main);
      // the customer revoked on the child channel directly — inheritance
      // must not re-delegate behind their back
      appendChildDelegation(main, { delegate: 'none' });
      inheritDelegation(main, parent, child);
      assert.equal(childRows(main).length, 1, 'the revocation stays the only row');
      assert.equal(childDelegation(main).status, 'none');
    }));

  test('a later parent revocation supersedes the stale child derivative', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main);
      inheritDelegation(main, parent, child);
      signParent(main, { spec: { delegate: 'none' } });
      inheritDelegation(main, parent, child);
      const rows = childRows(main);
      assert.equal(rows.length, 2, 'the reconciliation appends a child-scoped revocation');
      assert.equal(childDelegation(main).status, 'none');
      const latest = rows.at(-1) as CustomerDelegation;
      assert.deepEqual(latest.inherited_from, { run: PARENT_RUN, item: EPIC_ITEM });
    }));

  test('a narrowed parent grant replaces the stale child scope on resume', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main, { spec: { delegate: 'judge', stages: ['accept'] } });
      inheritDelegation(main, parent, child);
      signParent(main, { spec: { delegate: 'judge', stages: ['verify'] } });
      inheritDelegation(main, parent, child);
      assert.equal(childRows(main).length, 2, 'the narrowed grant becomes the latest row');
      assert.equal(childQuery(childRows(main), 'accept').status, 'none');
      assert.equal(childQuery(childRows(main), 'verify').status, 'active');
    }));

  test('a malformed child row never suppresses the valid parent grant', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main);
      const file = customerChannelPath({ dir: main, runId: CHILD_RUN });
      assert.ok(file !== null);
      appendCustomerRecord(file, { kind: 'delegation' } as unknown as CustomerDelegation);
      inheritDelegation(main, parent, child);
      const rows = childRows(main);
      assert.equal(rows.length, 2, 'the valid derivative supersedes the malformed row');
      assert.equal(childDelegation(main).status, 'active');
    }));

  test('a worker-signed child row never suppresses the valid parent grant', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main);
      appendChildDelegation(main, { delegate: 'judge' }, 'worker-7');
      inheritDelegation(main, parent, child);
      assert.equal(childRows(main).length, 2, 'the valid derivative supersedes the forgery');
      assert.equal(childDelegation(main).status, 'active');
    }));

  interface RaceProcessInput {
    main: string;
    barrier: string;
    mode: string;
  }

  const raceProcess = async (input: RaceProcessInput): Promise<void> =>
    new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          BRO_PIPELINE_KEY: KEY,
          SHIP_INHERIT_RACE_CHILD: '1',
          SHIP_RACE_BARRIER: input.barrier,
          SHIP_RACE_DIR: input.main,
          SHIP_RACE_MODE: input.mode,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr.on('data', chunk => {
        stderr += String(chunk);
      });
      proc.on('error', reject);
      proc.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error(`${input.mode} race process exited ${String(code)}: ${stderr}`));
      });
    });

  test('a customer revocation racing inheritance is never overwritten', () =>
    withKey(async () => {
      const { main } = inheritRepo();
      signParent(main);
      const barrier = join(main, 'race-barrier');
      mkdirSync(barrier);
      await Promise.all([
        raceProcess({ main, barrier, mode: 'inherit' }),
        raceProcess({ main, barrier, mode: 'revoke' }),
      ]);
      const bad: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        const run = `race-child-${i}`;
        const file = customerChannelPath({ dir: main, runId: run });
        assert.ok(file !== null);
        const rows = readCustomerFile(file);
        const status = resolveDelegation(rows, {
          runId: run,
          item: SLICE_S1.id,
          stage: 'accept',
          customer: CUSTOMER_ALICE,
          key: KEY,
        }).status;
        if (rows.length === 0 || status !== 'none') bad.push(run);
      }
      assert.deepEqual(bad, []);
    }));
});

describe('slicePrPublish — the pushed slice becomes one PR (bro-blzlc)', () => {
  const publishCall = { runId: CHILD_RUN, item: SLICE_S1.id, ctx: {} } as unknown as StageCall;

  function host(created: import('@broject/core').CreatePrInput[]): ReviewFacade {
    return {
      resolveRepo: () => 'owner/repo',
      prsForBranch: () => [],
      createPr: (input: import('@broject/core').CreatePrInput) => {
        created.push(input);
        return { pr: 42, url: 'https://github.test/owner/repo/pull/42' };
      },
    } as unknown as ReviewFacade;
  }

  test('reads the branch off the worktree and creates the PR through the host seam', () => {
    const created: import('@broject/core').CreatePrInput[] = [];
    const cwds: string[] = [];
    const git = (args: string[], cwd: string) => {
      cwds.push(cwd);
      if (args[0] === 'rev-parse') return 'work/bro-s1\n';
      if (args[0] === 'symbolic-ref') return 'origin/main\n';
      return '';
    };
    const publish = slicePrPublish(
      () => host(created),
      () => 'slice title',
      git
    );
    assert.deepEqual(publish(publishCall, '/wt'), {
      pr: 'https://github.test/owner/repo/pull/42',
    });
    assert.deepEqual(cwds, ['/wt', '/wt']);
    assert.equal(created.length, 1);
    assert.equal(created[0]?.head, 'work/bro-s1');
    assert.equal(created[0]?.base, 'main');
    assert.equal(created[0]?.repo, 'owner/repo');
    assert.equal(created[0]?.title, 'slice title');
    assert.match(created[0]?.body ?? '', /bro-s1/);
  });

  test('a detached worktree fails loud — the pushed branch cannot be named', () => {
    const created: import('@broject/core').CreatePrInput[] = [];
    const git = () => 'HEAD\n';
    const publish = slicePrPublish(
      () => host(created),
      () => 't',
      git
    );
    assert.throws(() => publish(publishCall, '/wt'), /detached/);
    assert.equal(created.length, 0);
  });

  test('a host without PR creation fails closed', () => {
    const noCreate = {
      resolveRepo: () => 'owner/repo',
      prsForBranch: () => [],
    } as unknown as ReviewFacade;
    const git = (args: string[]) =>
      args[0] === 'symbolic-ref' ? 'origin/main\n' : 'work/bro-s1\n';
    const publish = slicePrPublish(
      () => noCreate,
      () => 't',
      git
    );
    assert.throws(() => publish(publishCall, '/wt'), /cannot create pull requests/);
  });
});
