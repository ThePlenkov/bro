/** serve /api/v1/acp — Route 1 session-tree registration (spec bro-w1i):
 *  an accepted `session/new` registers the ledger row at the same
 *  (host='acp', upstream sid) the serve plane addresses on every later
 *  turn; the close marks it 'ended'; a failed open (no key to own)
 *  registers nothing. The ledger rides the transport's third seam — a
 *  real hermetic store, the same shape production resolves. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { client, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { ClientContext, InitializeRequest } from '@agentclientprotocol/sdk';
import { createHttpStream } from '@agentclientprotocol/sdk/experimental/http-client';
import { fakeAcpAgent, type FakeAcpAgent } from '@broject/providers/testkit';
import type { LedgerFacade } from '@broject/core';
import { acpTransport } from './serve-acp.ts';
import { ledgerFixture } from './ledger-testkit.ts';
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

function openClient(url: string): { agent: ClientContext; close(): Promise<void> } {
  const app = client({ name: 'test-client' }).onRequest('session/request_permission', () => ({
    outcome: { outcome: 'selected', optionId: 'allow' },
  }));
  const conn = app.connect(createHttpStream(`${url}/api/v1/acp`, { headers: authHeaders }));
  return { agent: conn.agent, close: async () => void (await conn.close()) };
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

/** initialize + session/new — the accepted-open path every test walks.
 *  A setup failure closes the client before rethrowing — no caller ever
 *  receives a half-open handle. */
const openSession = async (url: string) => {
  const c = openClient(url);
  try {
    await c.agent.request('initialize', INIT_PARAMS);
    await c.agent.request('session/new', { cwd: '/w', mcpServers: [] });
  } catch (err) {
    await c.close();
    throw err;
  }
  return { client: c, close: () => c.close() };
};

/** The listen+open pair with the WHOLE setup inside one cleanup
 *  boundary — a failure anywhere closes the listener (and openSession
 *  closes its own client) before the error escapes. */
const openAcpSession = async (
  fake: FakeAcpAgent,
  ledger: LedgerFacade
): Promise<{
  url: string;
  client: ReturnType<typeof openClient>;
  closeAll: () => Promise<void>;
}> => {
  const server = await listenAcp(fake, ledger);
  try {
    const s = await openSession(server.url);
    const closeAll = async (): Promise<void> => {
      await s.close();
      await server.close();
    };
    return { url: server.url, client: s.client, closeAll };
  } catch (err) {
    await server.close();
    throw err;
  }
};

describe('serve /api/v1/acp — Route 1 session-tree registration (spec bro-w1i)', () => {
  test('an accepted session/new registers host=acp, the upstream sid, acp-child and the serve trace id', async () => {
    const f = ledgerFixture();
    // the serve process's TRACEPARENT is the parent the session span
    // resolves, and a configured exporter is what makes the trace id
    // worth recording — pin both so the row's trace join is deterministic
    const trace = 'e'.repeat(32);
    const prevTp = process.env.TRACEPARENT;
    const prevEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.TRACEPARENT = `00-${trace}-${'7'.repeat(16)}-01`;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    let s: Awaited<ReturnType<typeof openAcpSession>> | undefined;
    try {
      s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
      const rows = await f.ledger.sessions({ host: 'acp' });
      assert.equal(rows.length, 1);
      const row = rows[0]!;
      assert.equal(row.sid, 'sess-1');
      assert.equal(row.origin, 'acp-child');
      assert.equal(row.state, 'live');
      // the row joins the trace the session's own span rode — the
      // serve plane honors the process trace, not a fresh root
      assert.equal(row.traceId, trace);
      // the session's cwd anchors it for the project-scoped reads
      assert.equal(row.cwd, '/w');
      assert.notEqual(row.project, undefined);
    } finally {
      if (prevTp === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = prevTp;
      if (prevEp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEp;
      await s?.closeAll();
      f.cleanup();
    }
  });

  test('telemetry off — the row records no trace id that would join nothing', async () => {
    const f = ledgerFixture();
    const prevOff = process.env.BRO_TELEMETRY;
    process.env.BRO_TELEMETRY = '0';
    const s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
    try {
      const row = (await f.ledger.sessions({ host: 'acp' }))[0]!;
      assert.equal(row.traceId, null);
      assert.equal(row.state, 'live');
    } finally {
      if (prevOff === undefined) delete process.env.BRO_TELEMETRY;
      else process.env.BRO_TELEMETRY = prevOff;
      await s.closeAll();
      f.cleanup();
    }
  });

  test('session/close marks the row ended — an ACP child without client hooks does not stay live', async () => {
    const f = ledgerFixture();
    const s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
    try {
      await s.client.agent.request('session/close', { sessionId: 'sess-1' });
      const row = (await f.ledger.sessions({ host: 'acp', sid: 'sess-1' }))[0]!;
      assert.equal(row.state, 'ended');
    } finally {
      await s.closeAll();
      f.cleanup();
    }
  });

  test('a failed session/new owns no key — no row is registered, nothing guessed', async () => {
    const f = ledgerFixture();
    const { url, close } = await listenAcp(fakeAcpAgent({ failNew: 'auth' }), f.ledger);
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
    const { url, close } = await listenAcp(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
    try {
      // first lifecycle: open → close → ended
      const first = await openSession(url);
      await first.client.agent.request('session/close', { sessionId: 'sess-1' });
      await first.close();
      assert.equal((await f.ledger.sessions({ host: 'acp', sid: 'sess-1' }))[0]?.state, 'ended');
      // the retry re-registers 'live' over the same key (the fake answers
      // the same upstream id) — origin and trace re-stamp with it
      const retry = await openSession(url);
      const row = (await f.ledger.sessions({ host: 'acp', sid: 'sess-1' }))[0]!;
      assert.equal(row.state, 'live');
      assert.equal(row.origin, 'acp-child');
      await retry.close();
    } finally {
      await close();
      f.cleanup();
    }
  });
});
