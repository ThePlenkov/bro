/** Route 2 spawn edge (spec bro-w1i) — commitSpawn stamps the parent
 *  key, origin and trace onto the agent registry row; the spawn itself
 *  writes NO sessions row (the child's native hook sid is unknown here).
 *  A failed launch leaves the registry attempt outcome only, and a
 *  retry re-stamps the edge. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  drainHookSpool,
  openLedgerStore,
  patchAgentRegistry,
  readAgentRegistry,
  type Lease,
} from '@broject/core';
// the barrel, not ./core.ts — the connector graph must initialize in the
// barrel's own order or native.ts's core re-exports hit an init cycle
import { commitSpawn } from '../agent-connectors.ts';

const T0 = 1_700_000_000;

interface Fixture {
  repo: string;
  home: string;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'bro-spawn-edge-'));
  const repo = join(root, 'repo');
  spawnSync('git', ['init', '-q', repo]);
  mkdirSync(join(root, 'home'), { recursive: true });
  return {
    repo,
    home: join(root, 'home'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function specOf(repo: string, env: Record<string, string>) {
  return {
    molStep: 'bro-w1i',
    repoRoot: repo,
    beadsDir: repo,
    prompt: 'work the bead',
    env,
  };
}

const LEASE: Lease = {
  key: 'work/bro-w1i',
  token: 't',
  holder: { host: 'h', pid: 1 },
  acquiredAt: 't',
  expiresAt: 't',
};

const RUN = {
  agentId: 'agent-9',
  claimed: false,
  actor: undefined,
  phantom: true,
  existing: undefined,
  lease: LEASE,
  runId: 'run-1',
} as Parameters<typeof commitSpawn>[5];

describe('Route 2 — the commitSpawn registry edge (spec bro-w1i)', () => {
  test('the spawn stamps parentSid/parentHost/origin/traceId from its site knowledge, no sessions row', async () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, { TRACEPARENT: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }),
        // the spawner's own env: a claude session's hook context — the
        // parent identity this spawn site can prove
        {
          parentEnv: {
            CLAUDE_SESSION_ID: 'parent-sess',
            CLAUDE_PLUGIN_ROOT: '/plugins/claude',
          } as NodeJS.ProcessEnv,
        },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.agentId, 'agent-9');
      assert.equal(entry.parentSid, 'parent-sess');
      assert.equal(entry.parentHost, 'claude');
      assert.equal(entry.origin, 'subagent');
      assert.equal(entry.traceId, 'a'.repeat(32));

      // the ledger stays empty — before hooks land there is no native
      // key to key a row with
      const opened = await openLedgerStore(join(fx.repo, 'ledger.db'));
      try {
        assert.equal((await opened.store.sessions()).length, 0);
      } finally {
        opened.close();
      }
    } finally {
      fx.cleanup();
    }
  });

  test('the herdr backend stamps origin herdr-worker', () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'herdr',
        specOf(fx.repo, {}),
        { parentEnv: { BRO_SESSION_ID: 'worker-agent-1' } as NodeJS.ProcessEnv },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.origin, 'herdr-worker');
      assert.equal(entry.parentSid, 'worker-agent-1');
      // no host markers in the env — the host stays unwritten, the sid
      // alone is the same-host edge
      assert.equal(entry.parentHost, undefined);
    } finally {
      fx.cleanup();
    }
  });

  test('a spawn whose site resolves no parent writes no edge — never guessed', () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, {}),
        { parentEnv: {} as NodeJS.ProcessEnv },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.parentSid, undefined);
      assert.equal(entry.parentHost, undefined);
      assert.equal(entry.traceId, undefined);
    } finally {
      fx.cleanup();
    }
  });

  test('spawn failure leaves the registry attempt only; retry re-stamps and hooks land ONE enriched row', async () => {
    const fx = fixture();
    try {
      const env = {
        BRO_SESSION_ID: 'parent-sess',
        CLAUDE_SESSION_ID: 'parent-sess',
        CLAUDE_PLUGIN_ROOT: '/plugins/claude',
      } as NodeJS.ProcessEnv;
      const first = commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, { TRACEPARENT: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }),
        { parentEnv: env },
        RUN
      );
      // the launch fails — the connector's failure path marks the attempt
      // (the herdr/native convention) — NO sessions row exists
      patchAgentRegistry(fx.repo, 'bro-w1i', {
        spawnError: 'launch failed',
        stopped: true,
      });
      const failed = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(failed.spawnError, 'launch failed');
      assert.equal(failed.parentSid, 'parent-sess', 'the edge survives the failed attempt');
      const opened = await openLedgerStore(join(fx.repo, 'ledger.db'));
      try {
        assert.equal((await opened.store.sessions()).length, 0);
      } finally {
        opened.close();
      }

      // the retry re-stamps the edge (fresh run) — the connector clears
      // the dead attempt's failure when the new run commits
      const second = commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, { TRACEPARENT: `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01` }),
        { parentEnv: env },
        { ...RUN, runId: 'run-2', existing: readAgentRegistry(fx.repo)['bro-w1i'] }
      );
      assert.notEqual(second.runId, first.runId);
      const retried = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(retried.spawnError, undefined, 'the fresh commit clears the dead run');
      assert.equal(retried.traceId, 'c'.repeat(32), 'the retry re-stamps the edge');

      // the worker's own hooks land with a payload sid ≠ the pin — the
      // drain back-fills ONE enriched row from the registry edge
      const spool = join(fx.repo, 'hooks.spool');
      const fields = [
        'v2',
        T0,
        'start',
        'pair-1',
        'claude',
        'native-sid',
        'session-start',
        '4242',
        '100',
        'agent-9',
        '',
        '',
        '',
        fx.repo,
      ];
      appendFileSync(spool, `${fields.join('\t')}\n`);
      const drained = await drainHookSpool({
        spoolPath: spool,
        dbPath: join(fx.repo, 'ledger.db'),
        nowMs: (T0 + 10) * 1000,
      });
      assert.equal(drained.ok, true);
      if (!drained.ok) return;
      const reopened = await openLedgerStore(join(fx.repo, 'ledger.db'));
      try {
        const sessions = await reopened.store.sessions();
        assert.equal(sessions.length, 1);
        const s = sessions[0]!;
        assert.equal(s.host, 'claude');
        assert.equal(s.sid, 'native-sid');
        assert.equal(s.parentSid, 'parent-sess');
        assert.equal(s.parentHost, 'claude');
        assert.equal(s.origin, 'subagent');
        assert.equal(s.traceId, 'c'.repeat(32));
      } finally {
        reopened.close();
      }
    } finally {
      fx.cleanup();
    }
  });
});
