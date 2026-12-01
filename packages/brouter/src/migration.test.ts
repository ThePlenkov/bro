import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createFacadeJournal } from './facade-journal.ts';
import { turnWithMigration, survivingLanes, type Lane, type MigrationSeams } from './migration.ts';

const scratch = mkdtempSync(join(tmpdir(), 'mig-'));
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
after(() => rmSync(scratch, { recursive: true, force: true }));

function lane(provider: string, behavior: (text: string) => Promise<{ stopReason: string }>): Lane {
  const typed = async (text: string) => ({
    stopReason: (await behavior(text)).stopReason as never,
  });
  return {
    provider,
    prompt: async (_t, _d, _o) => typed(_t),
    close: () => {},
  };
}

function seams(over: Partial<MigrationSeams> = {}): MigrationSeams {
  return {
    openLane: async p => lane(p, async () => ({ stopReason: 'end_turn' })),
    loadHealth: async () => ({}),
    recordWall: async () => {},
    renderSeed: async () => 'SEED-BRIEFING',
    ...over,
  };
}

const POLICY = { auto: true, maxWaitMs: 300_000, chains: { opencode: ['claude', 'pi'] } };

function args(l: Lane, extra: Record<string, unknown> = {}) {
  return {
    text: 'do the task',
    deadline: Date.now() + 600_000,
    lane: l,
    policy: POLICY,
    journal: createFacadeJournal(`t-${Math.random().toString(36).slice(2)}`),
    onUpdate: () => {},
    seams: seams(),
    ...extra,
  };
}

test('a clean turn never touches the brain — passthrough on the same lane', async () => {
  const l = lane('opencode', async () => ({ stopReason: 'end_turn' }));
  const out = await turnWithMigration(args(l));
  assert.equal(out.stopReason, 'end_turn');
  assert.equal(out.lane, l);
  assert.equal(out.migratedTo, undefined);
});

test('non-wall failures rethrow untouched — the brain only owns walls', async () => {
  const l = lane('opencode', async () => {
    throw new Error('syntax error in file.ts');
  });
  await assert.rejects(turnWithMigration(args(l)), /syntax error/);
});

test('THE ACT: wall mid-turn migrates to the first surviving chain lane, seed prepended, session continuous', async () => {
  const walled = lane('opencode', async () => {
    throw new Error('Error: Free usage limit reached. Upgrade to continue.');
  });
  const seen: string[] = [];
  const target = lane('claude', async text => {
    seen.push(text);
    return { stopReason: 'end_turn' };
  });
  const opened: string[] = [];
  const journal = createFacadeJournal('the-act');
  const out = await turnWithMigration(
    args(walled, {
      journal,
      seams: seams({
        openLane: async p => {
          opened.push(p);
          return target;
        },
      }),
    })
  );
  assert.equal(out.stopReason, 'end_turn');
  assert.equal(out.migratedTo, 'claude');
  assert.equal(out.lane, target);
  assert.deepEqual(opened, ['claude']);
  // the re-issued prompt carries the seed prepended to the original text
  assert.equal(seen.length, 1);
  assert.ok(seen[0].startsWith('SEED-BRIEFING\n\n---\n\n'), 'seed prepended');
  assert.ok(seen[0].endsWith('do the task'), 'original prompt re-issued wholesale');
  // the journal evidences the act: wall error + migration decision
  const rows = readFileSync(journal.path, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.ok(
    rows.some(r => r.kind === 'error' && /usage limit/i.test(r.error)),
    'wall error journaled'
  );
  const mig = rows.find(r => r.kind === 'migration');
  assert.ok(mig, 'migration row journaled');
  assert.equal(mig.action, 'migrate');
  assert.equal(mig.target, 'claude');
});

test('wait: a short known wall retries the same lane after the window', async () => {
  let calls = 0;
  const flaky = lane('opencode', async () => {
    calls += 1;
    if (calls === 1) throw new Error('rate limit exceeded, retry after 1 seconds');
    return { stopReason: 'end_turn' };
  });
  const opened: string[] = [];
  const out = await turnWithMigration(
    args(flaky, {
      seams: seams({
        openLane: async p => {
          opened.push(p);
          return lane(p, async () => ({ stopReason: 'x' }));
        },
      }),
    })
  );
  assert.equal(out.stopReason, 'end_turn');
  assert.equal(calls, 2, 'retried same lane');
  assert.equal(opened.length, 0, 'no migration happened');
  assert.equal(out.migratedTo, undefined);
});

test('migration attempts are bounded — a fleet re-walling every lane fails instead of spinning', async () => {
  // every lane walls forever: without a cap the loop would migrate in cycles
  const walledLane = () =>
    lane('any', async () => {
      throw new Error('Free usage limit reached');
    });
  let opens = 0;
  const chains = { any: ['b', 'c'], b: ['any'], c: [] };
  await assert.rejects(
    turnWithMigration(
      args(walledLane(), {
        policy: { auto: true, maxWaitMs: 0, chains },
        seams: seams({
          openLane: async () => {
            opens += 1;
            return walledLane();
          },
        }),
      })
    ),
    /usage limit/i
  );
  // 3 total chain lanes across all chains bound the attempts — never unbounded
  assert.ok(opens <= 4, `expected bounded migration attempts, got ${opens}`);
});

test('lane swap propagates on the error path — a failed re-issue never leaves the facade holding the closed lane', async () => {
  const walled = lane('opencode', async () => {
    throw new Error('Free usage limit reached');
  });
  const swapped: Lane[] = [];
  const failingTarget = lane('claude', async () => {
    throw new Error('some non-wall failure on the new lane');
  });
  await assert.rejects(
    turnWithMigration(
      args(walled, {
        onLaneChange: (l: Lane) => swapped.push(l),
        seams: seams({ openLane: async () => failingTarget }),
      })
    ),
    /non-wall failure/
  );
  // the swap propagated BEFORE the failure rethrew — the caller owns the live lane
  assert.equal(swapped.length, 1);
  assert.equal(swapped[0], failingTarget);
});

test('fail: nothing survives and the window is unknown — the error passes through', async () => {
  const walled = lane('opencode', async () => {
    throw new Error('Free usage limit reached');
  });
  await assert.rejects(
    turnWithMigration(args(walled, { policy: { ...POLICY, chains: {} } })),
    /usage limit/i
  );
});

test('auto off — the brain is inert even with lanes available', async () => {
  const walled = lane('opencode', async () => {
    throw new Error('Free usage limit reached');
  });
  await assert.rejects(
    turnWithMigration(args(walled, { policy: { ...POLICY, auto: false } })),
    /usage limit/i
  );
});

test('survivingLanes drops ledger-walled lanes, keeps order', () => {
  const health = {
    claude: { status: 'down' as const, reason: 'quota' as const },
    pi: { status: 'ok' as const },
  };
  assert.deepEqual(survivingLanes(['claude', 'pi'], health as never), ['pi']);
  assert.deepEqual(survivingLanes(['claude', 'pi'], {}), ['claude', 'pi']);
});
