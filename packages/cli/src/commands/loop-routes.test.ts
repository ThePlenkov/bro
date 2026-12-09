import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { SpawnError } from '@broject/core';
import {
  getDecision,
  migrateStore,
  openStore,
  recordLimit,
  routerStorePath,
} from '@broject/router-store';
import { parseReplayDecision } from '@broject/brouter';
import { routeTableLane } from './loop-routes.ts';

const scratch = mkdtempSync(join(tmpdir(), 'bro-loop-routes-'));
// the ledger is the operator's own — the test's state dir keeps it out
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
after(() => rmSync(scratch, { recursive: true, force: true }));
process.env['XDG_CONFIG_HOME'] = join(scratch, 'config');

/** A wall on one lane — the ledger says that model is rate-limited. */
async function wall(provider: string, model: string): Promise<void> {
  const handle = openStore(routerStorePath());
  assert.ok(handle.ok);
  migrateStore(handle.db);
  await recordLimit(handle.db, {
    provider,
    model,
    resetAt: Date.now() + 60_000,
    reason: 'rate-limited',
    source: 'devin',
    seenAt: Date.now(),
  });
  handle.close();
}

/** A route table on disk — the operator's own file. */
function tableFile(body: string): string {
  const file = join(scratch, `routes-${Math.random().toString(36).slice(2)}.toml`);
  writeFileSync(file, body);
  return file;
}

const TABLE = [
  'kind = "route"',
  'version = 1',
  '',
  '[routes.sweep]',
  'match = { type = "sweep" }',
  'chain = [{ provider = "devin-acp", model = "swe-2-max" }]',
  'onWall = "fallthrough"',
  '',
  '[routes.fallback]',
  'chain = [{ provider = "kilo-free" }]',
  '',
].join('\n');

test('both legacy spawn producers tag their real retention-zero rows for route replay', async () => {
  const dir = mkdtempSync(join(scratch, 'legacy-'));
  writeFileSync(
    join(dir, 'bro.config.json'),
    JSON.stringify({ brouter: { taskTextRetentionDays: 0 } })
  );
  const table = tableFile(TABLE);
  for (const router of [
    undefined,
    { provider: 'does-not-call-in-off-mode', mode: 'off' as const },
  ]) {
    const lane = await routeTableLane({
      table,
      dir,
      text: 'transient worker task',
      ...(router === undefined ? {} : { router }),
    });
    assert.ok(lane?.decisionId);
    const handle = openStore(routerStorePath());
    assert.ok(handle.ok);
    try {
      const row = await getDecision(handle.db, lane.decisionId);
      assert.ok(row);
      assert.equal(row.taskText, null);
      assert.equal(row.stageAnswers, null);
      assert.ok(row.route, 'legacy rows still carry route evidence');
      assert.notEqual(row.picked, 'spawn', 'retain original selection strategy');
      assert.deepEqual(parseReplayDecision(row), {
        decisionId: lane.decisionId,
        reason: 'spawn-row',
      });
    } finally {
      handle.close();
    }
  }
});

test("no table means no route — the fleet's own routing stands", async () => {
  assert.equal(await routeTableLane({}), undefined);
});

test('fleet.routing is a compatibility alias for the same route resolver', async () => {
  const routed = await routeTableLane({
    legacyRouting: {
      default: { chain: [{ provider: 'devin', model: 'swe' }] },
      review: { chain: [{ provider: 'kilo', model: 'opus' }] },
    },
    label: 'review',
  });
  assert.equal(routed?.class, 'review');
  assert.equal(routed?.provider, 'kilo');
  assert.deepEqual(routed?.chain, [{ provider: 'kilo', model: 'opus' }]);
});

test('fleet.routing does not let an unknown class fall through to default', async () => {
  await assert.rejects(
    routeTableLane({
      legacyRouting: {
        default: { chain: [{ provider: 'devin', model: 'swe' }] },
        review: { chain: [{ provider: 'kilo', model: 'opus' }] },
      },
      label: 'bogus',
    }),
    (err: unknown) =>
      err instanceof SpawnError &&
      err.kind === 'config' &&
      /fleet\.routing has no class "bogus"/.test(err.message)
  );
});

test("the bead's class lands on the route that pins it", async () => {
  const routed = await routeTableLane({ table: tableFile(TABLE), label: 'sweep' });
  assert.equal(routed?.class, 'sweep');
  assert.equal(routed?.provider, 'devin-acp');
  assert.equal(routed?.model, 'swe-2-max');
  assert.equal(routed?.onWall, 'fallthrough');
});

test('the explicit class outranks the label', async () => {
  const routed = await routeTableLane({
    table: tableFile(TABLE),
    class: 'sweep',
    label: 'something-else',
  });
  assert.equal(routed?.class, 'sweep');
});

test('a bead with no class falls on the catch-all route', async () => {
  const routed = await routeTableLane({ table: tableFile(TABLE) });
  assert.equal(routed?.class, 'fallback');
  assert.equal(routed?.provider, 'kilo-free');
});

test('a broken table is a config error, never a silent fallback', async () => {
  const file = tableFile('kind = "route"\n\n[routes.sweep]\nchain = []\n');
  await assert.rejects(() => routeTableLane({ table: file }), SpawnError);
});

test('a route naming a model the declaration contradicts is a config error', async () => {
  // the operator declared devin-acp for the swe-2 family — a route that
  // lands on another model of that provider is wrong, not unusual
  const table = tableFile(
    [
      'kind = "route"',
      'version = 1',
      '',
      '[routes.sweep]',
      'match = { type = "sweep" }',
      'chain = [{ provider = "devin-acp", model = "claude-opus-5" }]',
      '',
    ].join('\n')
  );
  await assert.rejects(
    () =>
      routeTableLane({
        table,
        label: 'sweep',
        served: { 'swe-2-max': [{ provider: 'devin-acp' }] },
      }),
    SpawnError
  );
});

test('a declaration silent about the provider is no verdict', async () => {
  const routed = await routeTableLane({
    table: tableFile(TABLE),
    label: 'sweep',
    served: { 'swe-2-max': [{ provider: 'other-lane' }] },
  });
  assert.equal(routed?.class, 'sweep');
});

test('the verdict rides with the lane — the reasons do not die', async () => {
  const routed = await routeTableLane({ table: tableFile(TABLE), label: 'sweep' });
  assert.equal(routed?.decision.route?.name, 'sweep');
  assert.match(routed?.decision.reason ?? '', /the table's own order/);
  assert.equal(routed?.decision.picked, 'static');
});

test('the health rides with the lane — the walls are part of the why', async () => {
  const routed = await routeTableLane({ table: tableFile(TABLE), label: 'sweep' });
  // the snapshot is a map with NO prototype — the keys are what it holds
  assert.deepEqual(Object.keys(routed?.snapshot ?? {}), []);
});

test('a walled head drops out — the lane lands on the next entry', async () => {
  await wall('walled-acp', 'm1');
  const table = tableFile(
    [
      'kind = "route"',
      'version = 1',
      '',
      '[routes.sweep]',
      'match = { type = "sweep" }',
      'chain = [{ provider = "walled-acp", model = "m1" }, { provider = "kilo-free" }]',
      '',
    ].join('\n')
  );
  const routed = await routeTableLane({ table, label: 'sweep' });
  assert.equal(routed?.provider, 'kilo-free', 'the walled head is not the lane');
  assert.deepEqual(
    routed?.decision.dropped.map(d => d.entry.provider),
    ['walled-acp'],
    'the dropped entry rides with the verdict'
  );
});

test('bead labels and the repo id reach match.labels/match.repo (bro-0ykhg.2)', async () => {
  const table = tableFile(
    [
      'kind = "route"',
      'version = 1',
      '',
      '[routes.uiwork]',
      'match = { labels = ["ui"] }',
      'chain = [{ provider = "devin-acp", model = "swe-2-max" }]',
      '',
      '[routes.thisrepo]',
      'match = { repo = "ThePlenkov/bro" }',
      'chain = [{ provider = "kilo-free" }]',
      '',
      '[routes.fallback]',
      'chain = [{ provider = "omp" }]',
      '',
    ].join('\n')
  );
  // labels + repo both carried — uiwork pins one label AND outscores on fit
  const routed = await routeTableLane({
    table,
    labels: ['ui', 'bug'],
    repo: 'ThePlenkov/bro',
  });
  assert.equal(routed?.class, 'uiwork');
  assert.equal(routed?.provider, 'devin-acp');
  // repo alone lands the repo-pinned route over the catch-all
  const byRepo = await routeTableLane({ table, repo: 'ThePlenkov/bro' });
  assert.equal(byRepo?.class, 'thisrepo');
  // a different repo satisfies no repo pin — catch-all stands
  const elsewhere = await routeTableLane({ table, repo: 'other/repo' });
  assert.equal(elsewhere?.class, 'fallback');
});
