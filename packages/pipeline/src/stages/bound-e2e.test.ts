/**
 * the minimal bound e2e engine (specs/BRO-21-ship.spec.md slice S6
 * AC: a red guard produces a fix round, never a push — R7, R10; AC
 * rows with test commands, anything else is `unverifiable`).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TaskSpec } from '@broject/core';
import { parse } from 'smol-toml';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal } from '../journal.ts';
import { runPipeline, type StageCall } from '../runner.ts';
import { settled } from '../testkit.ts';
import {
  type BoundE2eDeps,
  type BoundE2ePayload,
  boundE2eStage,
  testCommandOf,
} from './bound-e2e.ts';
import type { RunCommand } from './push-guard.ts';

const ITEM = 'bro-1';
const WT = '/wt/bro-1';

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "work"
engine = "fleet"
verdicts = ["done"]
[[stages]]
name = "verify"
engine = "e2e"
verdicts = ["verified", "failed", "unverifiable"]
[transitions]
work = { done = "verify" }
verify = { verified = "end", failed = "work", unverifiable = "park" }
`)
);

const specOf = (acceptance?: string[]): TaskSpec => ({
  id: ITEM,
  title: 't',
  ...(acceptance === undefined ? {} : { acceptance }),
});

const AC = [
  'guards hold — test: `npm test -- push-guard`',
  'orders carry policy — test: `npm test -- work-order`',
];

const CLEAN = 'git status --porcelain';
const REV = 'git rev-parse HEAD';
/** A scripted output — a string is constant; an array is consumed one
 *  entry per invocation so a test can script drift across the run. */
type Scripted = string | string[];
const outputOf = (scripted: Scripted | undefined, cmd: string): string => {
  if (Array.isArray(scripted)) return scripted.shift() ?? '';
  if (scripted !== undefined) return scripted;
  return cmd === CLEAN ? '' : `ran ${cmd}`;
};
const harness = (
  acceptance: string[] | undefined,
  codes: Record<string, number> = {},
  outputs: Record<string, Scripted> = {}
) => {
  const ran: Array<[string, string]> = [];
  const pushes: string[] = [];
  const events: Array<{ kind: string; worktree: string }> = [];
  const run: RunCommand = (cmd, cwd) => {
    ran.push([cmd, cwd]);
    return { code: codes[cmd] ?? 0, output: outputOf(outputs[cmd], cmd) };
  };
  const deps: BoundE2eDeps = {
    taskSpec: { spec: id => (id === ITEM ? specOf(acceptance) : undefined) },
    run,
    prePush: ['npm run check:sast', 'npm run lint'],
    push: (_call, wt) => {
      pushes.push(wt);
      events.push({ kind: 'push', worktree: wt });
    },
  };
  return { deps, events, ran, pushes, stage: boundE2eStage(deps) };
};

const callOf = (ctx: Record<string, unknown> = { work: { worktree: WT } }): StageCall => ({
  runId: 'r1',
  item: ITEM,
  stage: MOLECULE.stages[1] as StageCall['stage'],
  attempt: 1,
  ctx,
  journal: memoryJournal('r1'),
});

const invoke = async (h: ReturnType<typeof harness>, call = callOf()) =>
  settled(await h.stage.invoke(call));

describe('bound e2e — guards (BRO-21 S6 AC: a red guard produces a fix round, never a push)', () => {
  test('green guards + passing AC commands → verified, then pushed from the worktree', async () => {
    const h = harness(AC);
    const r = await invoke(h);
    assert.equal(r.verdict, 'verified');
    assert.deepEqual(h.ran, [
      [CLEAN, WT],
      [REV, WT],
      ['npm run check:sast', WT],
      ['npm run lint', WT],
      ['npm test -- push-guard', WT],
      ['npm test -- work-order', WT],
      [REV, WT],
      [CLEAN, WT],
    ]);
    assert.deepEqual(h.pushes, [WT]);
    const p = r.payload as BoundE2ePayload;
    assert.equal(p.pushed, true);
    assert.deepEqual(p.rows[0]?.proof, {
      kind: 'test-run',
      ref: 'npm test -- push-guard (exit 0)',
    });
  });

  test('the prepare seam commits deterministic inputs before cleanliness, guards, ACs, or push', async () => {
    const h = harness(AC);
    const order: string[] = [];
    const run = h.deps.run;
    h.deps.run = (cmd, cwd) => {
      order.push(cmd);
      return run(cmd, cwd);
    };
    h.deps.prepare = () => {
      order.push('prepare');
    };
    const r = await invoke(h);
    assert.equal(r.verdict, 'verified');
    assert.deepEqual(order.slice(0, 2), ['prepare', CLEAN]);
    assert.deepEqual(h.pushes, [WT]);
  });

  test('a dirty worktree → failed demanding a commit; no guards, ACs, or push run', async () => {
    const h = harness(AC, {}, { [CLEAN]: ' M site/content/docs/commands/ship.md\n' });
    const r = await invoke(h);
    assert.equal(r.verdict, 'failed');
    assert.deepEqual(h.ran, [[CLEAN, WT]]);
    assert.deepEqual(h.pushes, []);
    const p = r.payload as BoundE2ePayload;
    assert.match(p.notes ?? '', /Commit every intended change/);
    assert.match(p.notes ?? '', /uncommitted work cannot|never dirty worktree edits/);
    assert.match(p.dirty ?? '', /ship\.md/);
  });

  test('a red guard → failed with the guard as the fix scope; no AC runs, no push', async () => {
    const h = harness(AC, { 'npm run check:sast': 1 });
    const r = await invoke(h);
    assert.equal(r.verdict, 'failed');
    assert.deepEqual(h.ran, [
      [CLEAN, WT],
      [REV, WT],
      ['npm run check:sast', WT],
    ]);
    assert.deepEqual(h.pushes, []);
    const p = r.payload as BoundE2ePayload;
    assert.equal(p.guard?.command, 'npm run check:sast');
    assert.match(p.notes ?? '', /push guard `npm run check:sast` failed/);
  });

  test('in the run: the red guard re-enters work with its notes as the fix round', async () => {
    const h = harness(AC, { 'npm run check:sast': 1 });
    const works: Array<string | undefined> = [];
    const r = await runPipeline(MOLECULE, ITEM, {
      engines: {
        fleet: call => {
          works.push(call.notes);
          return { verdict: 'done', payload: { worktree: WT } };
        },
        e2e: h.stage,
      },
      journal: memoryJournal('r1'),
      runId: 'r1',
      formulaSha: 'f00d',
      admit: () => true,
      maxSteps: 7,
    });
    assert.notEqual(r.outcome, 'end');
    assert.equal(works[0], undefined);
    assert.match(works[1] ?? '', /push guard `npm run check:sast` failed/);
    assert.deepEqual(h.pushes, []);
  });

  test('a failing AC command → failed; no push', async () => {
    const h = harness(AC, { 'npm test -- work-order': 1 });
    const r = await invoke(h);
    assert.equal(r.verdict, 'failed');
    assert.deepEqual(h.pushes, []);
    assert.match((r.payload as BoundE2ePayload).notes ?? '', /work-order \(exit 1\)/);
  });

  test('no recorded worktree fails loud — guards that cannot run are not green', async () => {
    const h = harness(AC);
    await assert.rejects(invoke(h, callOf({})), /no recorded worktree/);
  });
});

describe('bound e2e — the verify→push binding (drift is never pushed)', () => {
  /** One drift scenario: the scripted seam outputs in, the settled
   *  verdict, pushes and payload out. */
  const driftRun = async (outputs: Record<string, Scripted>) => {
    const h = harness(AC, {}, outputs);
    const r = await invoke(h);
    return { h, r, p: r.payload as BoundE2ePayload };
  };
  /** Drift failures always carry the headline the binding contract
   *  promises — fail the test when the payload omits it. */
  const driftSummaryOf = (p: BoundE2ePayload): string => {
    if (p.summary === undefined) assert.fail('drift failure payload has no summary');
    return p.summary;
  };

  test('a moved HEAD during verification → failed, no push, the drift named', async () => {
    const { h, r, p } = await driftRun({ [REV]: ['aaa', 'bbb'] });
    assert.equal(r.verdict, 'failed');
    assert.deepEqual(h.pushes, []);
    assert.equal(p.pushed, false);
    assert.match(driftSummaryOf(p), /drifted during verification/);
    assert.match(p.notes ?? '', /revision moved \(aaa → bbb\)/);
  });

  test('a dirtied tree after verification → failed, no push', async () => {
    const { h, r, p } = await driftRun({ [CLEAN]: ['', ' M src/x.ts\n'] });
    assert.equal(r.verdict, 'failed');
    assert.deepEqual(h.pushes, []);
    assert.match(driftSummaryOf(p), /drifted during verification/);
    assert.match(p.dirty ?? '', /src\/x\.ts/);
  });

  test('a stable clean tree at one revision → verified and pushed (the binding passes)', async () => {
    const { h, r } = await driftRun({ [REV]: 'aaa' });
    assert.equal(r.verdict, 'verified');
    assert.deepEqual(h.pushes, [WT]);
  });
});

describe('bound e2e — AC rows (anything without a test command is unverifiable)', () => {
  test('no AC → unverifiable; nothing runs', async () => {
    const h = harness(undefined);
    assert.equal((await invoke(h)).verdict, 'unverifiable');
    assert.deepEqual(h.ran, []);
  });

  test('an AC without a test command → unverifiable, naming it; nothing runs', async () => {
    const h = harness([AC[0] as string, 'the UI feels fast']);
    const r = await invoke(h);
    assert.equal(r.verdict, 'unverifiable');
    assert.deepEqual((r.payload as BoundE2ePayload).untestable, ['the UI feels fast']);
    assert.deepEqual(h.ran, []);
  });

  test('test commands are the backticked span after `test:`', () => {
    assert.equal(testCommandOf('x — test: `npm test`'), 'npm test');
    assert.equal(testCommandOf('x — Test:`a b`'), 'a b');
    assert.equal(testCommandOf('x — test: npm test'), undefined);
    assert.equal(testCommandOf('x — test: `npm test'), undefined);
    assert.equal(testCommandOf('x — test: ``'), undefined);
    assert.equal(testCommandOf('plain'), undefined);
  });
});

describe('bound e2e — the publish seam (bro-blzlc: a pushed slice becomes a journaled PR)', () => {
  /** The harness with a scripted publish seam attached. */
  const withPublish = (publish: BoundE2eDeps['publish'], codes: Record<string, number> = {}) => {
    const h = harness(AC, codes);
    const instrumented: BoundE2eDeps['publish'] =
      publish === undefined
        ? undefined
        : async (call, wt) => {
            h.events.push({ kind: 'publish', worktree: wt });
            return publish(call, wt);
          };
    const deps: BoundE2eDeps = { ...h.deps, publish: instrumented };
    return { ...h, stage: boundE2eStage(deps) };
  };

  test('verified + pushed → publish runs once and draft_pr lands in the payload', async () => {
    const published: string[] = [];
    const h = withPublish((_call, wt) => {
      published.push(wt);
      return { pr: 'https://github.test/owner/repo/pull/42' };
    });
    const r = await invoke(h);
    assert.equal(r.verdict, 'verified');
    assert.deepEqual(h.pushes, [WT]);
    assert.deepEqual(published, [WT]);
    assert.deepEqual(h.events, [
      { kind: 'push', worktree: WT },
      { kind: 'publish', worktree: WT },
    ]);
    const p = r.payload as BoundE2ePayload;
    assert.equal(p.pushed, true);
    assert.equal(p.draft_pr, 'https://github.test/owner/repo/pull/42');
  });

  test('a failed verify never publishes — no push, no PR', async () => {
    const published: string[] = [];
    const h = withPublish(
      (_call, wt) => {
        published.push(wt);
        return { pr: 'x' };
      },
      { 'npm test -- work-order': 1 }
    );
    const r = await invoke(h);
    assert.equal(r.verdict, 'failed');
    assert.deepEqual(h.pushes, []);
    assert.deepEqual(published, []);
    assert.equal((r.payload as BoundE2ePayload).draft_pr, undefined);
  });

  test('a publish failure propagates loud — never a pushed slice without its PR', async () => {
    const h = withPublish(() => {
      throw new Error('review host unreachable');
    });
    await assert.rejects(invoke(h), /review host unreachable/);
  });

  test('without a publish seam the payload still journals the push alone', async () => {
    const h = harness(AC);
    const r = await invoke(h);
    assert.equal(r.verdict, 'verified');
    const p = r.payload as BoundE2ePayload;
    assert.equal(p.pushed, true);
    assert.equal(p.draft_pr, undefined);
  });
});
