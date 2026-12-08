import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  getDecision,
  listDecisions,
  migrateStore,
  openStore,
  routerStorePath,
  textHash,
} from '@broject/router-store';
import type { DecisionRow } from '@broject/router-store';
import { parseReplayDecision } from './bench-replay.ts';
import { isSpawnRow, journalSpawnDecision, type SpawnJournalPayload } from './spawn-journal.ts';
import type { SpawnDecision } from './spawn-decide.ts';

const scratch = mkdtempSync(join(tmpdir(), 'brouter-spawn-journal-'));
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
process.env['XDG_CONFIG_HOME'] = join(scratch, 'config');
after(() => rmSync(scratch, { recursive: true, force: true }));

const DECISION: SpawnDecision = {
  status: 'decided',
  capacity: 'worker',
  profile: 'feature',
  kind: 'kilo',
  model: 'glm-flash',
  lane: 'base',
  probabilities: { capacity: 0.88, lane: 0.8, agent_kind: 0.7 },
  topAnswers: { capacity: 'worker', lane: 'base', agent_kind: 'kilo/glm-flash' },
  pending: ['typesafe/jev-latest'],
  filtersFired: ['omp: capability — lacks slack'],
  modelId: 'jev-9.9',
  ms: 412,
};

async function rows(): Promise<DecisionRow[]> {
  const handle = openStore(routerStorePath());
  assert.ok(handle.ok);
  try {
    migrateStore(handle.db);
    return await listDecisions(handle.db);
  } finally {
    handle.close();
  }
}

describe('the spawn journal', () => {
  test('one self-describing row per spawn — kind spawn, the payload under stages', async () => {
    const before = (await rows()).length;
    const out = await journalSpawnDecision({
      dir: scratch,
      taskDigest: 'add a route to the table',
      needs: ['slack'],
      decision: DECISION,
      mode: 'shadow',
      beadId: 'bead-1',
    });
    assert.equal(out.recorded, true);
    const all = await rows();
    assert.equal(all.length, before + 1, 'exactly one row');
    const row = all.at(-1);
    assert.ok(row !== undefined);
    const payload = JSON.parse(row.stageAnswers ?? '{}') as { spawn?: SpawnJournalPayload };
    assert.equal(payload.spawn?.kind, 'spawn');
    assert.equal(payload.spawn?.questions?.length, 5);
    assert.equal(payload.spawn?.status, 'decided');
    assert.equal(payload.spawn?.capacity, 'worker');
    assert.deepEqual(payload.spawn?.pending, DECISION.pending);
    assert.equal(payload.spawn?.taskHash, textHash('add a route to the table'));
    assert.deepEqual(JSON.parse(row.taskJson ?? '{}').needs, ['slack']);
    assert.equal(row.taskText, 'add a route to the table');
    assert.ok(!row.stageAnswers?.includes('add a route to the table'));
    assert.equal(row.picked, 'spawn');
    assert.equal(row.route, null, 'a spawn row claims no route');
    assert.equal(row.tableJson, null, 'no route table snapshot');
    assert.equal(row.candidatesJson, null, 'no route candidates');
    assert.equal(row.beadId, 'bead-1');
  });

  test('the row is retrievable by id and carries the decision identity', async () => {
    const out = await journalSpawnDecision({
      dir: scratch,
      taskDigest: 'fix the flaky test',
      decision: {
        ...DECISION,
        status: 'voided',
        probabilities: { capacity: 0.3 },
        topAnswers: { capacity: 'worker' },
        reason: 'capacity below the bar',
      },
      mode: 'enforce',
    });
    const handle = openStore(routerStorePath());
    assert.ok(handle.ok);
    try {
      const row = await getDecision(handle.db, out.decisionId);
      assert.ok(row !== undefined);
      assert.equal(row.picked, 'spawn');
      assert.equal(row.provider, 'kilo');
      assert.equal(row.model, 'glm-flash');
      const payload = JSON.parse(row.stageAnswers ?? '{}') as { spawn?: SpawnJournalPayload };
      assert.equal(payload.spawn?.status, 'voided');
      assert.equal(payload.spawn?.mode, 'enforce');
      assert.match(payload.spawn?.reason ?? '', /capacity/);
      assert.deepEqual(payload.spawn?.topAnswers, { capacity: 'worker' });
      assert.deepEqual(payload.spawn?.probabilities, { capacity: 0.3 });
    } finally {
      handle.close();
    }
  });
});

describe('the replay discriminator', () => {
  test('a spawn row parses as skipped by name, not mis-scored', async () => {
    await journalSpawnDecision({
      dir: scratch,
      taskDigest: 'a spawn decision',
      decision: DECISION,
      mode: 'shadow',
    });
    const row = (await rows()).at(-1);
    assert.ok(row !== undefined);
    const parsed = parseReplayDecision(row);
    assert.ok('reason' in parsed);
    assert.equal(parsed.reason, 'spawn-row');
  });

  test('real retention-zero journal rows leave only opaque task identity and skip replay', async () => {
    const dir = join(scratch, 'retention-zero');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({ brouter: { taskTextRetentionDays: 0 } })
    );
    const out = await journalSpawnDecision({
      dir,
      taskDigest: 'retention-off spawn',
      needs: ['browser'],
      decision: DECISION,
      mode: 'shadow',
    });
    const handle = openStore(routerStorePath());
    assert.ok(handle.ok);
    try {
      const row = await getDecision(handle.db, out.decisionId);
      assert.ok(row !== undefined);
      assert.equal(row.taskText, null);
      assert.equal(row.stageAnswers, null);
      assert.ok(!JSON.stringify(row).includes('retention-off spawn'));
      assert.deepEqual(JSON.parse(row.taskJson ?? '{}'), {
        decisionSurface: 'spawn',
        digest: textHash('retention-off spawn'),
        needs: ['browser'],
      });
      const parsed = parseReplayDecision(row);
      assert.ok('reason' in parsed);
      assert.equal(parsed.reason, 'spawn-row', 'the discriminator beats missing-task-text');
    } finally {
      handle.close();
    }
  });

  test('isSpawnRow reads the payload and the picked marker', () => {
    assert.equal(isSpawnRow(null, 'spawn'), true);
    assert.equal(isSpawnRow(JSON.stringify({ spawn: { kind: 'spawn' } }), null), true);
    assert.equal(isSpawnRow(JSON.stringify({ cascade: {} }), 'model'), false);
    assert.equal(isSpawnRow(null, null), false);
    assert.equal(isSpawnRow('not json', null), false);
  });

  test('a route row is untouched by the discriminator', () => {
    const routeRow = {
      decisionId: 'r1',
      contextId: 'c',
      createdAt: 1,
      taskText: 'a task',
      taskJson: null,
      featuresJson: null,
      candidatesJson: JSON.stringify([
        { route: { name: 'ui', match: {}, chain: [{ provider: 'kilo' }] }, score: 2, reasons: [] },
      ]),
      tableJson: JSON.stringify({
        kind: 'route',
        version: 1,
        routes: [{ name: 'ui', match: {}, chain: [{ provider: 'kilo' }] }],
      }),
      tableHash: null,
      formulaText: null,
      formulaHash: null,
      formulaPath: null,
      judgeConfig: null,
      stageAnswers: JSON.stringify({ cascade: { stages: [] } }),
      route: null,
      provider: null,
      model: null,
      picked: 'model',
      cacheKey: null,
      cacheGeneration: null,
      successPredicate: null,
      beadId: null,
      worker: null,
      runId: null,
      pr: null,
    } as DecisionRow;
    const parsed = parseReplayDecision(routeRow);
    assert.equal('reason' in parsed, false, 'a route row still replays');
  });
});
