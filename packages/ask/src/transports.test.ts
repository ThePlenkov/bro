import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AskSection, AskerEntry } from '@broject/core';
import { dispatchTransport, selectAskers, type ResolvedAsker } from './transports.ts';

function entry(overrides: Partial<AskerEntry> = {}): AskerEntry {
  return {
    role: 'search',
    transport: 'cli',
    command: ['cat'],
    promptIn: 'stdin',
    timeoutSec: 5,
    maxAnswerChars: 65536,
    ...overrides,
  };
}

function asker(name: string, overrides: Partial<AskerEntry> = {}): ResolvedAsker {
  return { name, entry: entry(overrides) };
}

function cliAsker(
  command: string[],
  promptIn: 'argv' | 'stdin',
  overrides: Partial<AskerEntry> = {}
): ResolvedAsker {
  return asker('cli-one', { command, promptIn, ...overrides });
}

test('unknown transport throws naming asker and transport', async () => {
  await assert.rejects(
    () => dispatchTransport('carrier-pigeon', asker('g'), 'p'),
    /g.*carrier-pigeon/
  );
});

test('prompt goes to stdin verbatim — shell metachars are data', async () => {
  const prompt = '; rm -rf / $(x) `y`';
  const out = await dispatchTransport('cli', cliAsker(['cat'], 'stdin'), prompt);
  assert.equal(out, prompt);
});

test('argv substitution is element-level, one argv entry per {prompt}', async () => {
  const out = await dispatchTransport(
    'cli',
    cliAsker(['printf', '%s|%s', 'x{prompt}', '{prompt}'], 'argv'),
    'a b'
  );
  assert.equal(out, 'x{prompt}|a b');
});

test('multi-megabyte stdout drains and counts the trimmed answer past the capture limit', async () => {
  const script = `process.stdout.write('  ' + 'x'.repeat(5 * 1024 * 1024) + '  \\n')`;
  const out = await dispatchTransport(
    'cli',
    cliAsker([process.execPath, '-e', script], 'stdin', { maxAnswerChars: 10 }),
    ''
  );
  assert.equal(out, 'xxxxxxxxxx…[truncated 5242870 chars]');
});

test('stdout has an independent ceiling even with an oversized answer budget', async () => {
  const script = `process.stdout.write('x'.repeat(5 * 1024 * 1024))`;
  const out = await dispatchTransport(
    'cli',
    cliAsker([process.execPath, '-e', script], 'stdin', { maxAnswerChars: 10_000_000 }),
    ''
  );
  assert.ok(out.length < 5 * 1024 * 1024);
  assert.ok(out.endsWith('…[truncated 1048576 chars]'));
});

test('a noisy failed child leaves a bounded diagnostic and its exit code', async () => {
  const script = `process.stderr.write('x'.repeat(1024 * 1024)); process.exitCode = 7`;
  await assert.rejects(
    () => dispatchTransport('cli', cliAsker([process.execPath, '-e', script], 'stdin'), ''),
    (error: Error) => {
      assert.ok(error.message.length < 65536);
      assert.match(error.message, /cli-one: exited 7/);
      assert.doesNotMatch(error.message, /truncated|xxx/);
      return true;
    }
  );
});

test('a child closing stdin mid-write fails only its own ask', async () => {
  const closed = cliAsker([process.execPath, '-e', 'process.exit(0)'], 'stdin');
  const [failed, sibling] = await Promise.allSettled([
    dispatchTransport('cli', closed, 'p'.repeat(2 * 1024 * 1024)),
    dispatchTransport('cli', asker('sibling'), 'ok'),
  ]);
  assert.equal(failed.status, 'rejected');
  assert.match(String(failed.reason), /cli-one.*stdin/);
  assert.deepEqual(sibling, { status: 'fulfilled', value: 'ok' });
});

test('timeout kills the child and names the asker and timeout', async () => {
  await assert.rejects(
    () => dispatchTransport('cli', cliAsker(['sleep', '2'], 'argv', { timeoutSec: 1 }), 'ignored'),
    /cli-one.*timed out after 1s/
  );
});

test('timeout escalates when the child ignores SIGTERM', { timeout: 4000 }, async () => {
  const startedAt = Date.now();

  await assert.rejects(
    () =>
      dispatchTransport(
        'cli',
        cliAsker(
          [process.execPath, '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
          'argv',
          { timeoutSec: 0.1 }
        ),
        'ignored'
      ),
    /cli-one.*timed out after 0\.1s/
  );

  assert.ok(Date.now() - startedAt < 3000);
});

for (const transport of ['cli', 'mcp']) {
  test(`${transport} timeout also terminates the wrapper's pipe-holding child`, async () => {
    const wrapper = `require('node:child_process').spawn(
      process.execPath, ['-e', 'setTimeout(() => {}, 3500)'], { stdio: 'inherit' }
    )`;
    const target = asker('wrapper', {
      transport,
      command: [process.execPath, '-e', wrapper],
      tool: 'echo',
      timeoutSec: 0.5,
    });
    const startedAt = Date.now();
    await assert.rejects(() => dispatchTransport(transport, target, 'hello'), /timed out/);
    assert.ok(Date.now() - startedAt < 2000, 'timeout must not wait for inherited pipes');
  });
}

test('selectAskers intersects role and agents; empty selection names the config', () => {
  const cfg: AskSection = {
    concurrency: 4,
    events: { fullAnswers: false },
    askers: {
      glean: entry({ role: 'search' }),
      deepwiki: entry({ role: 'search' }),
      planner: entry({ role: 'plan' }),
    },
  };
  assert.deepEqual(selectAskers(cfg, { agents: ['glean', 'planner'], role: 'search' }), [
    { name: 'glean', entry: cfg.askers.glean },
  ]);
  assert.throws(
    () => selectAskers(cfg, { agents: ['glean', 'missing'], role: 'search' }),
    /unknown asker.*missing.*ask\.askers/
  );
  assert.throws(() => selectAskers(cfg, { agents: ['glean', 'toString'] }), /toString/);
  assert.throws(
    () => selectAskers(cfg, { role: 'ask' }),
    /no askers.*configured: glean\(search\), deepwiki\(search\), planner\(plan\).*asked for: role "ask"/i
  );
  // no selector is never an all-askers default — the caller names its
  // askers or its role
  assert.throws(
    () => selectAskers(cfg, {}),
    /no askers match — configured: glean\(search\), deepwiki\(search\), planner\(plan\); asked for: \(all\)/
  );
});
