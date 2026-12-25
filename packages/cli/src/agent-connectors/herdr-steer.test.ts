import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAgentRegistry } from '@broject/core';
import { makeHerdrConnector } from '../agent-connectors.ts';
import type { AgentConnectorEnv } from '../agent-connectors.ts';
import { initRepo } from '../commands/testrepo.ts';

/** A fake `herdr` for the steer tests — every argv lands in
 *  FAKE_HERDR_LOG (one JSON line each); `agent get` answers
 *  FAKE_HERDR_STATE; `agent prompt` fails when
 *  FAKE_HERDR_PROMPT_FAILS=1; everything else is an empty success
 *  envelope. Same pattern as the projector's fake herdr. */
const FAKE_HERDR = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_HERDR_LOG) {
  fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + '\\n');
}
const verb = args.slice(0, 2).join(' ');
if (verb === 'agent get') {
  console.log(JSON.stringify({ result: { agent_status: process.env.FAKE_HERDR_STATE ?? 'idle' } }));
} else if (verb === 'agent prompt' && process.env.FAKE_HERDR_PROMPT_FAILS === '1') {
  console.error('agent_prompt_stalled — agent blocked');
  process.exit(1);
} else {
  console.log(JSON.stringify({ result: {} }));
}
`;

const env = (): AgentConnectorEnv => ({ agents: {}, connectors: {} });

/** Fixture root with the fake bin and one herdr registry row — the
 *  agentId the steer targets. `main` is the git repo the connector
 *  anchors its registry read to. */
function steerFixture(): { root: string; main: string; agentId: string; log: string } {
  const { root, main } = initRepo('bro-herdr-steer-');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'herdr'), FAKE_HERDR);
  chmodSync(join(binDir, 'herdr'), 0o755);
  const agentId = 'steer-agent-1';
  writeAgentRegistry(main, {
    'fx-1': { agentId, backend: 'herdr', spawnedAt: '2026-01-01T00:00:00Z' },
  });
  return { root, main, agentId, log: join(root, 'herdr-calls.log') };
}

/** Bind the fake-bin env for one call — HERDR_BIN_PATH rides per test,
 *  the state/fail dials per scenario. */
function withEnv<T>(extra: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(extra)) saved[k] = process.env[k];
  try {
    Object.assign(process.env, extra);
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const callsOf = (log: string): string[][] =>
  readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as string[]);

/** conn.steer with the optional-method narrowing done once — the call
 *  sites below read as the product call they mirror. */
function steer(
  conn: ReturnType<typeof makeHerdrConnector>,
  id: string,
  text: string,
  opts?: { interrupt?: boolean }
): Promise<{ state: string; interrupted: boolean }> {
  const fn = conn.steer;
  if (fn === undefined) throw new Error('herdr connector lost its steer');
  return fn.call(conn, id, text, opts);
}

describe('herdr connector — steer', () => {
  test('an idle worker gets the prompt straight — no interrupt keys', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(
        {
          HERDR_BIN_PATH: join(fx.root, 'bin', 'herdr'),
          FAKE_HERDR_LOG: fx.log,
          FAKE_HERDR_STATE: 'idle',
        },
        () => steer(conn, fx.agentId, 'do the other thing')
      );
      assert.deepEqual(res, { state: 'idle', interrupted: false });
      const calls = callsOf(fx.log);
      const first = calls[0];
      assert.ok(first !== undefined, 'the state read happened');
      assert.equal(first[1], 'get');
      assert.equal(typeof first[2], 'string');
      assert.equal(calls.filter(c => c[1] === 'send-keys').length, 0);
      const prompt = calls.find(c => c[1] === 'prompt');
      assert.ok(prompt !== undefined, 'prompt was submitted');
      assert.ok(prompt.includes('do the other thing'));
      assert.deepEqual(prompt.slice(-3), ['--wait', '--until', 'working']);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a working worker + interrupt — esc, settle wait, then prompt', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(
        {
          HERDR_BIN_PATH: join(fx.root, 'bin', 'herdr'),
          FAKE_HERDR_LOG: fx.log,
          FAKE_HERDR_STATE: 'working',
        },
        () => steer(conn, fx.agentId, 'stop that', { interrupt: true })
      );
      assert.deepEqual(res, { state: 'working', interrupted: true });
      const calls = callsOf(fx.log);
      const esc = calls.find(c => c[1] === 'send-keys');
      assert.ok(esc !== undefined, 'esc was sent');
      assert.equal(esc[3], 'esc');
      const wait = calls.find(c => c[1] === 'wait');
      assert.ok(wait !== undefined, 'settle wait happened');
      const promptIdx = calls.findIndex(c => c[1] === 'prompt');
      const escIdx = calls.findIndex(c => c[1] === 'send-keys');
      assert.ok(escIdx < promptIdx, 'esc precedes the prompt');
      assert.ok(wait !== undefined && calls.findIndex(c => c[1] === 'wait') < promptIdx);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a working worker without interrupt — prompt only, no keys', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(
        {
          HERDR_BIN_PATH: join(fx.root, 'bin', 'herdr'),
          FAKE_HERDR_LOG: fx.log,
          FAKE_HERDR_STATE: 'working',
        },
        () => steer(conn, fx.agentId, 'next time do X')
      );
      assert.deepEqual(res, { state: 'working', interrupted: false });
      const calls = callsOf(fx.log);
      assert.equal(calls.filter(c => c[1] === 'send-keys').length, 0);
      assert.equal(calls.filter(c => c[1] === 'wait').length, 0);
      assert.equal(calls.filter(c => c[1] === 'prompt').length, 1);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a blocked worker rejects the prompt — herdr wording surfaces', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      await assert.rejects(
        withEnv(
          {
            HERDR_BIN_PATH: join(fx.root, 'bin', 'herdr'),
            FAKE_HERDR_LOG: fx.log,
            FAKE_HERDR_STATE: 'blocked',
            FAKE_HERDR_PROMPT_FAILS: '1',
          },
          () => steer(conn, fx.agentId, 'hello', { interrupt: true })
        ),
        /agent_prompt_stalled/
      );
      // blocked is not working — the esc never fires; the rejection is
      // the answer surface
      assert.equal(callsOf(fx.log).filter(c => c[1] === 'send-keys').length, 0);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('an unknown id is an AgentNotFound-shaped rejection', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      await withEnv({ HERDR_BIN_PATH: join(fx.root, 'bin', 'herdr') }, async () => {
        await assert.rejects(steer(conn, 'no-such-agent', 'hi'), /no herdr agent no-such-agent/);
      });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
