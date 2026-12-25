/** serve /api/v1/acp — Route 1 session-tree registration (spec bro-w1i):
 *  an accepted `session/new` registers the ledger row at the same
 *  (host='acp', upstream sid) the serve plane addresses on every later
 *  turn; the close marks it 'ended'; a failed open (no key to own)
 *  registers nothing. The ledger rides the transport's third seam — a
 *  real hermetic store, the same shape production resolves. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { ClientContext, InitializeRequest } from '@agentclientprotocol/sdk';
import { createHttpStream } from '@agentclientprotocol/sdk/experimental/http-client';
import { fakeAcpAgent, type FakeAcpAgent } from '@broject/providers/testkit';
import { ledgerFacade, type LedgerFacade } from '@broject/core';
import { acpTransport } from './serve-acp.ts';
import { authHeaders, listen, serveDeps as deps } from './serve-testkit.ts';

const CFG = {
  backend: 'dv-acp',
  entry: { type: 'acp' as const, command: 'dv acp' },
  cwd: '/repo',
  timeoutMs: 10_000,
  agents: {},
};

const INIT_PARAMS: InitializeRequest = {
  protocolVersion: PROTOCOL_VERSION,
  clientInfo: { name: 'test-client', version: '0' },
  clientCapabilities: {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
  },
};

/** A hermetic ledger — real sqlite under a throwaway dir, the spool
 *  drain disabled so the host's live spool can never leak rows in. */
function ledgerFixture(): { ledger: LedgerFacade; dbPath: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'bro-acp-sess-'));
  return {
    dbPath: join(dir, 'ledger.db'),
    ledger: ledgerFacade({
      dbPath: join(dir, 'ledger.db'),
      env: { BRO_HOOK_SPOOL: '0' } as NodeJS.ProcessEnv,
    }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function openClient(url: string): { agent: ClientContext; close(): Promise<void> } {
  const app = client({ name: 'test-client' }).onRequest('session/request_permission', () => ({
    outcome: { outcome: 'selected', optionId: 'allow' },
  }));
  const conn = app.connect(createHttpStream(`${url}/api/v1/acp`, { headers: authHeaders }));
  return { agent: conn.agent, close: () => conn.close() };
}

const listenAcp = async (
  fake: FakeAcpAgent,
  ledger: LedgerFacade
): Promise<{ url: string; close: () => Promise<void> }> => {
  const transport = acpTransport(CFG, { acp: { peer: fake.app } }, { ledger });
  const r = await listen(deps({ acp: transport }));
  return {
    url: r.url,
    close: async () => {
      transport.dispose();
      await r.close();
    },
  };
};

describe('serve /api/v1/acp — Route 1 session-tree registration (spec bro-w1i)', () => {
  test('an accepted session/new registers host=acp, the upstream sid, acp-child and the serve trace id', async () => {
    const f = ledgerFixture();
    const fake = fakeAcpAgent({ replyText: 'ok' });
    const { url, close } = await listenAcp(fake, f.ledger);
    const c = openClient(url);
    try {
      await c.agent.request('initialize', INIT_PARAMS);
      await c.agent.request('session/new', { cwd: '/w', mcpServers: [] });
      const rows = await f.ledger.sessions({ host: 'acp' });
      assert.equal(rows.length, 1);
      const s = rows[0]!;
      assert.equal(s.sid, 'sess-1');
      assert.equal(s.origin, 'acp-child');
      assert.equal(s.state, 'live');
      // the row joins the trace the session's own spans ride
      assert.match(s.traceId ?? '', /^[\da-f]{32}$/);
    } finally {
      await c.close();
      await close();
      f.cleanup();
    }
  });

  test('session/close marks the row ended — an ACP child without client hooks does not stay live', async () => {
    const f = ledgerFixture();
    const fake = fakeAcpAgent({ replyText: 'ok' });
    const { url, close } = await listenAcp(fake, f.ledger);
    const c = openClient(url);
    try {
      await c.agent.request('initialize', INIT_PARAMS);
      await c.agent.request('session/new', { cwd: '/w', mcpServers: [] });
      await c.agent.request('session/close', { sessionId: 'sess-1' });
      const s = (await f.ledger.sessions({ host: 'acp', sid: 'sess-1' }))[0]!;
      assert.equal(s.state, 'ended');
    } finally {
      await c.close();
      await close();
      f.cleanup();
    }
  });

  test('a failed session/new owns no key — no row is registered, nothing guessed', async () => {
    const f = ledgerFixture();
    const fake = fakeAcpAgent({ failNew: 'auth' });
    const { url, close } = await listenAcp(fake, f.ledger);
    const c = openClient(url);
    try {
      await c.agent.request('initialize', INIT_PARAMS);
      await assert.rejects(
        c.agent.request('session/new', { cwd: '/w', mcpServers: [] }),
        (e: unknown) => e instanceof RequestError
      );
      assert.equal((await f.ledger.sessions()).length, 0);
    } finally {
      await c.close();
      await close();
      f.cleanup();
    }
  });

  test('a retry re-registers live over the same key after the close ended it', async () => {
    const f = ledgerFixture();
    const fake = fakeAcpAgent({ replyText: 'ok' });
    const { url, close } = await listenAcp(fake, f.ledger);
    try {
      // first lifecycle: open → close → ended
      const c1 = openClient(url);
      await c1.agent.request('initialize', INIT_PARAMS);
      await c1.agent.request('session/new', { cwd: '/w', mcpServers: [] });
      await c1.agent.request('session/close', { sessionId: 'sess-1' });
      await c1.close();
      assert.equal((await f.ledger.sessions({ host: 'acp', sid: 'sess-1' }))[0]?.state, 'ended');
      // the retry re-registers 'live' over the same key (the fake answers
      // the same upstream id) — origin and trace re-stamp with it
      const c2 = openClient(url);
      await c2.agent.request('initialize', INIT_PARAMS);
      await c2.agent.request('session/new', { cwd: '/w', mcpServers: [] });
      const s = (await f.ledger.sessions({ host: 'acp', sid: 'sess-1' }))[0]!;
      assert.equal(s.state, 'live');
      assert.equal(s.origin, 'acp-child');
      await c2.close();
    } finally {
      await close();
      f.cleanup();
    }
  });
});
