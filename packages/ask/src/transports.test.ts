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

test('oversized answer truncates with a marker, never errors', async () => {
  const out = await dispatchTransport(
    'cli',
    cliAsker(['printf', '12345678901234567890'], 'argv', { maxAnswerChars: 10 }),
    'ignored'
  );
  assert.equal(out, '1234567890…[truncated 10 chars]');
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
