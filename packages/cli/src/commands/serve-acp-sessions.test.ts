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
import { ledgerFacade, sessionProject, type LedgerFacade } from '@broject/core';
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
const openSession = async (url: string, cwd: string) => {
  const c = openClient(url);
  try {
    await c.agent.request('initialize', INIT_PARAMS);
    await c.agent.request('session/new', { cwd, mcpServers: [] });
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
  ledger: LedgerFacade,
  cwd = '/w'
): Promise<{
  url: string;
  client: ReturnType<typeof openClient>;
  closeAll: () => Promise<void>;
}> => {
  const server = await listenAcp(fake, ledger);
  try {
    const s = await openSession(server.url, cwd);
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

/** The registration defers past the response (the bounded project probe
 *  runs off the accept path) — reads poll for a row SATISFYING the
 *  expectation, bounded; an earlier row of a previous lifecycle must
 *  not satisfy a later assertion. */
async function untilRow(
  ledger: LedgerFacade,
  what: string,
  opts: {
    query?: { host: string; sid?: string };
    expect?: (row: Awaited<ReturnType<LedgerFacade['sessions']>>[number]) => boolean;
    ms?: number;
  } = {}
): Promise<Awaited<ReturnType<LedgerFacade['sessions']>>[number] | undefined> {
  const t0 = Date.now();
  const query = opts.query ?? { host: 'acp' };
  const ms = opts.ms ?? 10_000;
  for (;;) {
    const rows = await ledger.sessions(query);
    const row = opts.expect === undefined ? rows[0] : rows.find(opts.expect);
    if (row !== undefined) {
      return row;
    }
    if (Date.now() - t0 > ms) {
      throw new Error(`untilRow() timed out — ${what} (last: ${JSON.stringify(rows[0] ?? null)})`);
    }
    await new Promise(r => setTimeout(r, 20));
  }
}

describe('serve /api/v1/acp — Route 1 session-tree registration (spec bro-w1i)', () => {
  test('an accepted session/new registers host=acp, the upstream sid, acp-child and the serve trace id', async () => {
    const f = ledgerFixture();
    // the serve process's TRACEPARENT is the parent the session span
    // resolves, and a configured exporter is what makes the trace id
    // worth recording — pin both so the row's trace join is deterministic
    const trace = 'e'.repeat(32);
    const prevTp = process.env.TRACEPARENT;
    const prevEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const prevTel = process.env.BRO_TELEMETRY;
    process.env.TRACEPARENT = `00-${trace}-${'7'.repeat(16)}-01`;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    delete process.env.BRO_TELEMETRY;
    // a real directory as the session cwd — the project anchor must be
    // the same identity `bro sessions --project` filters on
    const cwd = f.dir;
    const project = sessionProject(cwd);
    let s: Awaited<ReturnType<typeof openAcpSession>> | undefined;
    try {
      s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger, cwd);
      const row = (await untilRow(f.ledger, 'the accepted session row'))!;
      assert.equal(row.sid, 'sess-1');
      assert.equal(row.origin, 'acp-child');
      assert.equal(row.state, 'live');
      // the row joins the trace the session's own span rode — the
      // serve plane honors the process trace, not a fresh root
      assert.equal(row.traceId, trace);
      // the session's cwd anchors it for the project-scoped reads
      assert.equal(row.cwd, cwd);
      assert.equal(row.project, project);
      const inProject = await f.ledger.sessions({ project });
      assert.equal(inProject.length, 1);
      assert.equal(inProject[0]?.sid, 'sess-1');
    } finally {
      if (prevTp === undefined) delete process.env.TRACEPARENT;
      else process.env.TRACEPARENT = prevTp;
      if (prevEp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEp;
      if (prevTel === undefined) delete process.env.BRO_TELEMETRY;
      else process.env.BRO_TELEMETRY = prevTel;
      await s?.closeAll();
      f.cleanup();
    }
  });

  test('telemetry off — the row records no trace id that would join nothing', async () => {
    const f = ledgerFixture();
    // the exporter endpoint AND the off-switch are both pinned: with no
    // endpoint the gate stays closed regardless, so only the pair
    // proves the off-switch itself closes it
    const prevOff = process.env.BRO_TELEMETRY;
    const prevEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.BRO_TELEMETRY = '0';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    const s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
    try {
      const row = (await untilRow(f.ledger, 'the telemetry-off row'))!;
      assert.equal(row.traceId, null);
      assert.equal(row.state, 'live');
    } finally {
      if (prevOff === undefined) delete process.env.BRO_TELEMETRY;
      else process.env.BRO_TELEMETRY = prevOff;
      if (prevEp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEp;
      await s.closeAll();
      f.cleanup();
    }
  });

  test('a prompt refreshes the row\'s last_seen — an active session reads active', async () => {
    const f = ledgerFixture();
    const s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
    try {
      const opened = (await untilRow(f.ledger, 'the opened row'))!;
      // a prompt turn costs real wire time — the refreshed stamp lands
      // strictly after the open registration's
      await new Promise(r => setTimeout(r, 20));
      await s.client.agent.request('session/prompt', {
        sessionId: 'sess-1',
        prompt: [{ type: 'text', text: 'go' }],
      });
      const active = (await untilRow(f.ledger, 'the refreshed row', {
        query: { host: 'acp', sid: 'sess-1' },
        expect: r => r.state === 'live' && (r.lastSeen ?? 0) > (opened.lastSeen ?? 0),
      }))!;
      assert.equal(active.state, 'live');
    } finally {
      await s.closeAll();
      f.cleanup();
    }
  });

  test('a failed prompt leaves the row ended — the refresh never resurrects a dead child', async () => {
    const f = ledgerFixture();
    const s = await openAcpSession(fakeAcpAgent({ failPrompt: 'auth' }), f.ledger);
    try {
      await untilRow(f.ledger, 'the opened row');
      await assert.rejects(
        s.client.agent.request('session/prompt', {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'go' }],
        }),
        (e: unknown) => e instanceof RequestError
      );
      // the eviction queued `ended` on the chain — the prompt-path
      // refresh must not follow it with `live`
      const row = (await untilRow(f.ledger, 'the ended row', {
        query: { host: 'acp', sid: 'sess-1' },
        expect: r => r.state === 'ended',
      }))!;
      assert.equal(row.state, 'ended');
    } finally {
      await s.closeAll();
      f.cleanup();
    }
  });

  test('session/close marks the row ended — an ACP child without client hooks does not stay live', async () => {
    const f = ledgerFixture();
    const s = await openAcpSession(fakeAcpAgent({ replyText: 'ok' }), f.ledger);
    try {
      await s.client.agent.request('session/close', { sessionId: 'sess-1' });
      // the writes serialize through the ledger chain — the close's
      // 'ended' lands after the open's 'live' by construction
      const row = (await untilRow(f.ledger, 'the ended row', {
        query: { host: 'acp', sid: 'sess-1' },
        expect: r => r.state === 'ended',
      }))!;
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
      // give the (nonexistent) registration the same deference the
      // success path gets — nothing may appear
      await new Promise(r => setTimeout(r, 300));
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
      const first = await openSession(url, '/w');
      await first.client.agent.request('session/close', { sessionId: 'sess-1' });
      await first.close();
      const ended = (await untilRow(f.ledger, 'the ended row', {
        query: { host: 'acp', sid: 'sess-1' },
        expect: r => r.state === 'ended',
      }))!;
      assert.equal(ended.state, 'ended');
      // the retry re-registers 'live' over the same key (the fake answers
      // the same upstream id) — origin and trace re-stamp with it
      const retry = await openSession(url, '/w');
      const row = (await untilRow(f.ledger, 'the re-registered row', {
        query: { host: 'acp', sid: 'sess-1' },
        expect: r => r.state === 'live',
      }))!;
      assert.equal(row.state, 'live');
      assert.equal(row.origin, 'acp-child');
      await retry.close();
    } finally {
      await close();
      f.cleanup();
    }
  });
});
