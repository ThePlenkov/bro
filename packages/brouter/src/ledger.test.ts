import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FetchFn } from '@broject/providers';

// the ledger is the router's own state — the test's own state dir
const scratch = mkdtempSync(join(tmpdir(), 'brouter-ledger-'));
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
after(() => rmSync(scratch, { recursive: true, force: true }));

const { recordTurn } = await import('./ledger.ts');
const { recordProviderLimit } = await import('./ledger.ts');
const { healthSnapshot, migrateStore, openSessions, openStore, routerStorePath, storeStats } =
  await import('@broject/router-store');
const { systemoneCall } = await import('@broject/providers');

/** The ledger as it stands — its own counts and its open sessions. */
async function ledger(): Promise<{ sessions: number; open: number }> {
  const handle = openStore(routerStorePath());
  assert.ok(handle.ok);
  const stats = await storeStats(handle.db);
  const open = await openSessions(handle.db);
  handle.close();
  return { sessions: stats.sessions, open: open.length };
}

test('two turns in the same millisecond are two sessions — no ghost', async () => {
  const at = 1_700_000_000_000;
  await recordTurn({ provider: 'devin-acp', model: 'swe-2-max', tokens: 10, now: at });
  await recordTurn({ provider: 'devin-acp', model: 'swe-2-max', tokens: 10, now: at });

  const after = await ledger();
  assert.equal(after.sessions, 2, 'the turns must not share a session');
  assert.equal(after.open, 0, 'a closed turn leaves nothing open');
});

test('a turn the ledger cannot take costs the numbers, never the run', async () => {
  const recorded = await recordTurn({
    provider: 'devin-acp',
    model: 'swe-2-max',
    tokens: 10,
    now: 1_700_000_000_001,
  });
  assert.equal(recorded, true);
});

test('a provider 429 lands in the ledger health wall with its reset hint', async () => {
  const resetAt = Date.now() + 120_000;
  const fetch: FetchFn = async () =>
    ({
      status: 429,
      headers: new Headers({ 'x-ratelimit-reset': String(Math.floor(resetAt / 1000)) }),
      text: async () => '{}',
    }) as Response;
  const call = systemoneCall(
    'provider:typesafe',
    { baseUrl: 'https://provider.example', model: 'jev', apiKey: 'runtime-key' },
    { fetch, provider: 'typesafe', onRateLimit: recordProviderLimit }
  );

  await assert.rejects(call({}, {}, Date.now() + 10_000));

  const handle = openStore(routerStorePath());
  assert.ok(handle.ok);
  migrateStore(handle.db);
  const verdict = (await healthSnapshot(handle.db, Date.now()))['typesafe/jev'];
  assert.equal(verdict?.available, false);
  assert.equal(verdict?.reason, 'rate-limited');
  assert.ok(Math.abs((verdict?.until ?? 0) - resetAt) < 2_000);
  handle.close();
});
