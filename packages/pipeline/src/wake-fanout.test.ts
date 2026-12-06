/** Fanout wake-input regressions (BRO-21 S7, bro-l42lx.29): a pending
 *  ship develop re-drive depends on child-run settled state, so child
 *  terminal capture is a new wake world immediately — not at the next
 *  re-emit age bucket. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { parse } from 'smol-toml';
import { parsePipelineFormula } from './formula.ts';
import { appendJournalRow } from './journal.ts';
import type { RunResult } from './runner.ts';
import { SPEC_FORMULA } from './spec-formula.fixture.ts';
import { childRunId } from './stages/fanout.ts';
import { CUSTOMER, ITEM, repo, SHA, writeRun } from './wake-fixture.ts';
import { type WakeDeps, type WakeRunReport, wakePipeline } from './wake.ts';

const CONTRACT = parsePipelineFormula(parse(SPEC_FORMULA));

/** The parent tail's fanout stage — enough formula for anchor
 *  classification; child runs resolve the canonical contract formula. */
const DEVELOP = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "develop"
engine = "fanout"
verdicts = ["landed", "partial", "abandon"]
[transitions]
develop = { landed = "end", partial = "park", abandon = "abandon" }
`)
);

function writeParent(d: string): void {
  writeRun(d, 'R1', ITEM, [
    {
      stage: 'triage',
      intent: 'triage',
      verdict: 'clear',
      extra: {
        payload: {
          verdict: 'clear',
          slices: [
            { key: 'S1', id: 'bro-slice', title: 'slice', requirements: [], blocked_by: [] },
          ],
        },
      },
    },
    { stage: 'develop', intent: 'develop' },
  ]);
}

function writeMovingChild(d: string, child: string): void {
  writeRun(d, child, 'bro-slice', [
    { stage: 'merge', intent: 'gate', verdict: 'landed' },
    { stage: 'capture', intent: 'capture' },
  ]);
}

function settleCapture(d: string, child: string): void {
  appendJournalRow(join(d, `${child}.journal.jsonl`), {
    run_id: child,
    item: 'bro-slice',
    seq: 2,
    stage: 'capture',
    intent: 'capture',
    attempt: 1,
    formula_sha: SHA,
    ts: '2026-01-01T00:02:00.000Z',
    customer: CUSTOMER,
    verdict: 'captured',
  });
}

function wakeDeps(dir: string): WakeDeps {
  return {
    dir,
    resolve: async view => ({
      formula: view.runId === 'R1' ? DEVELOP : CONTRACT,
      opts: { engines: {}, dir, formulaSha: SHA, admit: () => true },
    }),
    resume: async (_f, item) => ({ item }) as unknown as RunResult,
  };
}

async function parentReport(deps: WakeDeps): Promise<WakeRunReport | undefined> {
  const report = await wakePipeline(deps);
  return report.runs.find(r => r.runId === 'R1' && r.item === ITEM);
}

describe('wakePipeline — fanout child inputs', () => {
  test('child terminal capture re-wakes pending parent develop immediately', async () => {
    const { dir, d } = repo();
    writeParent(d);
    const child = childRunId('R1', 'S1', 0);
    writeMovingChild(d, child);
    const deps = wakeDeps(dir);

    assert.equal((await parentReport(deps))?.action, 'woken');
    const deduped = await parentReport(deps);
    assert.equal(deduped?.action, 'waiting');
    assert.equal(deduped?.detail, 'already woken for this world');

    settleCapture(d, child);
    assert.equal((await parentReport(deps))?.action, 'woken');
  });
});
