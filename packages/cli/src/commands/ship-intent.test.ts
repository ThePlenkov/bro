/** The `bro ship` intent path driven end to end through @broject/pipeline
 *  (BRO-21 R1/R11 Verify, bead bro-l42lx.2): a free-text target mints one
 *  run under ship.pipeline.toml at interview — the real interview stage
 *  over a fake judge — and walks every stage to `proven`, with fakes for
 *  the hosts and the task store. Scratch repos only. */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { JudgeFacade, TaskInput, TaskRow } from '@broject/core';
import {
  customerChannelPath,
  type EngineMap,
  fileJournal,
  interviewStage,
  pipelineDir,
  pipelineJournalPath,
  resumePipeline,
  type StageCall,
} from '@broject/pipeline';
import { embeddedFormula, SHIP_FORMULA } from '../ship-drive.ts';
import { judgeAssess } from '../ship-engines.ts';
import { classifyTarget, parseShipArgv } from './ship-args.ts';
import { formulaFrom, runShipIntent, type ShipIntentDeps } from './ship-intent.ts';
import { initRepo } from './testrepo.ts';

const fail = (msg: string): never => {
  throw new Error(msg);
};

const statingJudge = (noul: number): JudgeFacade => ({
  decide: async (_s, qs) => ({
    answers: Object.fromEntries(
      Object.keys(qs).map(k => [k, { type: 'noul', noul, confidence: 0.9, decidedBy: 'fake' }])
    ),
    model: 'fake',
    latencyMs: 0,
    lowConfidence: [],
  }),
});

interface Harness {
  deps: ShipIntentDeps;
  seen: Map<string, StageCall>;
  created: TaskInput[];
  out: string[];
  map: EngineMap;
}

function harness(main: string, judge: JudgeFacade, rows: TaskRow[] = []): Harness {
  const seen = new Map<string, StageCall>();
  const created: TaskInput[] = [];
  const out: string[] = [];
  const stub =
    (stage: string, verdict: string, payload: Record<string, unknown> = {}) =>
    (call: StageCall) => {
      seen.set(stage, call);
      return { verdict, payload };
    };
  const map: EngineMap = {
    interview: interviewStage({ assess: judgeAssess(judge) }),
    'spec-author': stub('spec', 'drafted', { key: 'BRO-99', path: 'specs/BRO-99-x.spec.md' }),
    incept: stub('incept', 'planned'),
    triage: stub('triage', 'clear'),
    fanout: stub('develop', 'landed'),
    evidence: stub('evidence', 'proven'),
    learn: stub('capture', 'captured'),
  };
  return {
    seen,
    created,
    out,
    map,
    deps: {
      dir: main,
      formula: embeddedFormula(SHIP_FORMULA),
      engines: () => map,
      tasks: {
        get: <T extends TaskRow = TaskRow>(id: string) =>
          rows.find(r => r.id === id) as T | undefined,
        create: <T extends TaskRow = TaskRow>(i: TaskInput) => {
          created.push(i);
          return { id: 'bro-epic1', title: i.title } as T;
        },
      },
      customer: flag => flag ?? 'alice',
      key: () => undefined,
      interactive: () => false,
      out: l => out.push(l),
      log: () => {},
      runId: () => 'shiprun1',
    },
  };
}

const ship = (argv: string[], h: Harness, known: (id: string) => boolean = () => false) => {
  const args = parseShipArgv(argv, fail);
  const target = classifyTarget(args.target ?? '', known);
  assert.notEqual(target.kind, 'pr');
  if (target.kind === 'pr') throw new Error('unreachable');
  return runShipIntent(args, target, h.deps, fail);
};

describe('bro ship <free text> — intent path through the pipeline', () => {
  test('free text --delegate judge --orchestrated runs interview → … → capture to proven, no human', async () => {
    const { main } = initRepo('bro-ship-intent-');
    const h = harness(main, statingJudge(0.95));
    const outcome = await ship(
      ['add a --since flag to bro debt list', '--delegate', 'judge', '--orchestrated', '--json'],
      h
    );
    assert.equal(outcome, 'proven');
    assert.deepEqual(
      h.created.map(c => [c.title, c.type]),
      [['add a --since flag to bro debt list', 'epic']]
    );
    // the epic's description is the intent text itself — never a
    // stringified object (sonar S6551)
    assert.deepEqual(
      h.created.map(c => c.description),
      ['add a --since flag to bro debt list']
    );
    assert.deepEqual(
      [...h.seen.keys()],
      ['spec', 'incept', 'triage', 'develop', 'evidence', 'capture']
    );
    const spec = h.seen.get('spec');
    assert.equal(spec?.ctx.intent, 'add a --since flag to bro debt list');
    assert.equal(spec?.customer, 'alice');
    assert.equal(spec?.item, 'bro-epic1');
    const line = JSON.parse(h.out.at(-1) ?? '{}');
    assert.deepEqual(
      [line.run, line.entry, line.outcome, line.stage],
      ['shiprun1', 'interview', 'proven', 'capture']
    );
    const channel = customerChannelPath({ dir: main, runId: 'shiprun1' });
    assert.ok(
      channel !== null && existsSync(channel),
      'the delegation record is on the run channel'
    );
    const rec = JSON.parse(readFileSync(channel, 'utf8').trim().split('\n')[0] ?? '{}');
    assert.equal(rec.by, 'alice');
    assert.ok(
      existsSync(join(pipelineDir({ dir: main }) ?? '', 'shiprun1.formula.toml')),
      'formula sidecar for wake'
    );
  });

  test('an intent the judge cannot read parks at interview with DoR questions (exit 1 path)', async () => {
    const { main } = initRepo('bro-ship-park-');
    const h = harness(main, statingJudge(0.05));
    assert.equal(await ship(['do something', '--orchestrated'], h), 'parked');
    assert.equal(h.seen.size, 0);
  });

  test('wake replay carries the seeded intent and mode — no opts.ctx on resume', async () => {
    const { main } = initRepo('bro-ship-wake-seed-');
    const h = harness(main, statingJudge(0.05));
    assert.equal(await ship(['ship the seeded intent', '--orchestrated'], h), 'parked');
    const file = pipelineJournalPath({ dir: main, runId: 'shiprun1' });
    assert.ok(file !== null);
    const journal = fileJournal(file);
    assert.equal(journal.rows()[0]?.seed_ctx?.intent, 'ship the seeded intent');
    assert.equal(journal.rows()[0]?.seed_ctx?.mode, 'orchestrated');

    const seen: StageCall[] = [];
    const engines: EngineMap = {
      ...h.map,
      interview: call => {
        seen.push(call);
        return { verdict: 'ready' };
      },
    };
    const resumed = await resumePipeline(h.deps.formula.formula, 'bro-epic1', journal, {
      dir: main,
      runId: 'shiprun1',
      engines,
      formulaSha: h.deps.formula.sha,
      admit: () => true,
      // deliberately no ctx: the wake resolver reconstructs it from the journal
    });
    assert.equal(resumed.outcome, 'end');
    assert.equal(seen[0]?.ctx.intent, 'ship the seeded intent');
    assert.equal(seen[0]?.ctx.mode, 'orchestrated');
  });

  test('--dry-run resolves the entry and writes nothing', async () => {
    const { main } = initRepo('bro-ship-dry-');
    const h = harness(main, statingJudge(0.95));
    const outcome = await ship(
      ['add a flag', '--delegate', 'judge', '--orchestrated', '--dry-run', '--json'],
      h
    );
    assert.equal(outcome, 'dry-run');
    const view = JSON.parse(h.out[0] ?? '{}');
    assert.equal(view.entry, 'interview');
    assert.deepEqual(view.stages, [
      'interview',
      'spec',
      'incept',
      'triage',
      'develop',
      'evidence',
      'capture',
    ]);
    assert.equal(h.created.length, 0);
    const plane = pipelineDir({ dir: main });
    assert.ok(plane === null || !existsSync(plane) || readdirSync(plane).length === 0);
  });

  test('KEY-N enters incept; a bead enters interview over its own text; bad --from refuses', async () => {
    const { main } = initRepo('bro-ship-forms-');
    const h = harness(main, statingJudge(0.95), [
      { id: 'bro-ab12', title: 'Bead T', description: 'body' } as TaskRow,
    ]);
    assert.equal(await ship(['BRO-21', '--orchestrated', '--dry-run', '--json'], h), 'dry-run');
    assert.equal(JSON.parse(h.out[0] ?? '{}').entry, 'incept');
    assert.equal(
      await ship(['bro-ab12', '--orchestrated', '--dry-run', '--json'], h, id => id === 'bro-ab12'),
      'dry-run'
    );
    const bead = JSON.parse(h.out[1] ?? '{}');
    assert.deepEqual([bead.entry, bead.item, bead.target], ['interview', 'bro-ab12', 'bead']);
    await assert.rejects(ship(['x', '--from', 'nope', '--dry-run'], h), /--from nope: not a stage/);
    await assert.rejects(ship(['x', '--delegate', 'bogus', '--dry-run'], h), /--delegate bogus/);
  });

  test('formulaFrom declares the entry first and re-hashes the bytes', () => {
    const base = embeddedFormula(SHIP_FORMULA);
    const f = formulaFrom(base, 'triage');
    assert.equal(f.formula.stages[0]?.name, 'triage');
    assert.equal(f.formula.stages.length, base.formula.stages.length);
    assert.notEqual(f.sha, base.sha);
    assert.equal(formulaFrom(base, 'interview'), base);
  });
});
