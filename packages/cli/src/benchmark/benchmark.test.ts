import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { runArenaTrial } from './arena.ts';
import { collectRunLedger, toPairedResult } from './collector.ts';

function makeFixtureRepo(root: string): { source: string; revision: string } {
  const source = join(root, 'source');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  writeFileSync(join(source, 'task.txt'), 'fixture');
  execFileSync('git', ['-C', source, 'add', '.']);
  execFileSync('git', [
    '-C',
    source,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'fixture',
  ]);
  const revision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  return { source, revision };
}

test('arena checks out the pinned revision and applies identical controls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-'));
  const { source, revision } = makeFixtureRepo(root);
  const checkout = join(root, 'checkout');
  const ledger = await runArenaTrial(
    {
      runId: 'run-fixture',
      taskId: 'task-fixture',
      revision,
      variant: 'bro',
      repeat: 1,
      model: 'fake-model',
      toolVersion: 'fixture',
      sourceRepo: source,
      checkoutRoot: checkout,
      taskPrompt: 'do the fixture task',
      command: 'true',
      timeoutMs: 1000,
    },
    {
      keepCheckout: true,
      command: async (_command, cwd, _timeout, environment) => {
        assert.equal(environment.BRO_BENCHMARK_RUN_ID, 'run-fixture');
        assert.equal(
          execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          revision
        );
        return { exitCode: 0, durationMs: 1 };
      },
    }
  );
  assert.equal(ledger.outcome, 'pass');
  assert.equal(ledger.checkout.revision, revision);
  rmSync(root, { recursive: true, force: true });
});

test('collector joins explicit identities and preserves unknowns', () => {
  const base = {
    schemaVersion: 1 as const,
    runId: 'run-1',
    taskId: 'task-1',
    revision: 'abc',
    variant: 'bare' as const,
    repeat: 1,
    model: 'model',
    toolVersion: 'tool',
    checkout: { path: '/tmp/checkout', revision: 'abc' },
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    elapsedMs: 1000,
    timeToGreenMs: 1000,
    humanInterventions: 0,
    controlPlaneCalls: null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    toolCalls: null,
    actRounds: null,
    contextPeakTokens: null,
    duplicateWorkCount: null,
    abandonedWorkCount: null,
    mergedFindingsWithoutFollowup: null,
    costUsd: null,
    outcome: 'partial' as const,
    commands: [],
    interventions: [],
    identities: { sessionId: null, beadId: null, branch: null, prNumber: null, headSha: null },
    notes: [],
  };
  const ledger = collectRunLedger({
    ledger: base,
    journal: { runId: 'run-1', controlPlaneCalls: 3 },
    otel: { runId: 'run-1', input: 10, output: 2 },
  });
  assert.equal(ledger.controlPlaneCalls, 3);
  assert.equal(ledger.tokens.input, 10);
  assert.equal(ledger.tokens.cacheRead, null);
  assert.throws(() => toPairedResult(ledger), /unknown metrics/);
  assert.throws(() => collectRunLedger({ ledger: base, journal: { runId: 'other' } }), /mismatch/);

  assert.equal(
    collectRunLedger({ ledger: base, journal: { runId: 'run-1', controlPlaneCalls: 3.5 } })
      .controlPlaneCalls,
    null
  );
  assert.equal(
    collectRunLedger({ ledger: base, journal: { runId: 'run-1', actRounds: 1.5 } }).actRounds,
    null
  );
  assert.equal(
    collectRunLedger({ ledger: base, otel: { runId: 'run-1', toolCalls: 2.5 } }).toolCalls,
    null
  );
  assert.equal(
    collectRunLedger({ ledger: base, otel: { runId: 'run-1', contextPeakTokens: 10.5 } })
      .contextPeakTokens,
    null
  );
});

test('published draft-07 schema accepts the zod ledger shape', () => {
  const schema = JSON.parse(
    readFileSync(
      join(import.meta.dirname, '../../schemas/benchmark/run-ledger.schema.json'),
      'utf8'
    )
  ) as object;
  const validate = new Ajv({ strict: false }).compile(schema);
  const row = {
    schemaVersion: 1,
    runId: 'run-1',
    taskId: 'task-1',
    revision: 'abc',
    variant: 'bare',
    repeat: 1,
    model: 'model',
    toolVersion: 'tool',
    checkout: { path: '/tmp/checkout', revision: 'abc' },
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    elapsedMs: 1000,
    timeToGreenMs: null,
    humanInterventions: 0,
    controlPlaneCalls: null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    toolCalls: null,
    actRounds: null,
    contextPeakTokens: null,
    duplicateWorkCount: null,
    abandonedWorkCount: null,
    mergedFindingsWithoutFollowup: null,
    costUsd: null,
    outcome: 'partial',
    commands: [],
    interventions: [],
    identities: { sessionId: null, beadId: null, branch: null, prNumber: null, headSha: null },
    notes: [],
  };
  assert.equal(validate(row), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...row, schemaVersion: 2 }), false);
});
