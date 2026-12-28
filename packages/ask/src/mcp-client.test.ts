import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AskerEntry } from '@broject/core';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callMcpTool } from './mcp-client.ts';
import { dispatchTransport, type ResolvedAsker } from './transports.ts';

function fixtureCommand(): string[] {
  return [process.execPath, 'src/fixtures/echo-mcp-server.mjs'];
}

function cleanExitFixtureCommand(): string[] {
  return [process.execPath, 'src/fixtures/clean-exit-mcp-server.mjs'];
}

function entry(overrides: Partial<AskerEntry> = {}): AskerEntry {
  return {
    role: 'search',
    transport: 'mcp',
    timeoutSec: 5,
    maxAnswerChars: 65536,
    tool: 'echo',
    ...overrides,
  };
}

function asker(name: string, overrides: Partial<AskerEntry> = {}): ResolvedAsker {
  return { name, entry: entry(overrides) };
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
  }
  return body;
}

type RpcHandler = (
  body: Record<string, unknown>,
  res: ServerResponse,
  req: IncomingMessage
) => void | Promise<void>;

async function withRpcServer<T>(handler: RpcHandler, fn: (url: string) => Promise<T>): Promise<T> {
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    await handler(body, res, req);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  try {
    return await fn(`http://127.0.0.1:${address.port}/mcp`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

function reply(res: ServerResponse, id: unknown, result: unknown) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

function onToolCall(handler: RpcHandler): RpcHandler {
  return (body, res, req) => {
    if (body.method === 'initialize') {
      reply(res, body.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} } });
    } else if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
    } else if (body.method === 'tools/list') {
      reply(res, body.id, { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] });
    } else {
      return handler(body, res, req);
    }
  };
}

test('stdio MCP ignores status notifications, initializes, discovers and calls the tool', async () => {
  const out = await callMcpTool(
    { kind: 'stdio', command: fixtureCommand() },
    'echo',
    { prompt: 'hello' },
    5
  );
  assert.equal(out, '{"prompt":"hello"}');
});

for (const enableJsonResponse of [false, true]) {
  const mode = enableJsonResponse ? 'JSON' : 'SSE';
  test(`HTTP MCP interoperates with the stateful SDK server (${mode})`, async () => {
    const sdk = new Server({ name: 'test', version: '1' }, { capabilities: { tools: {} } });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => 'test-session',
      enableJsonResponse,
    });
    sdk.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    }));
    sdk.setRequestHandler(CallToolRequestSchema, async req => ({
      content: [
        { type: 'text', text: req.params.name },
        { type: 'text', text: req.params.arguments?.prompt },
      ],
    }));
    await sdk.connect(transport);
    const requests: Array<{ method: unknown; id: unknown; version?: string | string[] }> = [];
    try {
      await withRpcServer(
        async (body, res, req) => {
          requests.push({
            method: body.method,
            id: body.id,
            version: req.headers['mcp-protocol-version'],
          });
          const request = new Request('http://127.0.0.1/mcp', {
            method: 'POST',
            headers: req.headers as Record<string, string>,
            body: JSON.stringify(body),
          });
          const response = await transport.handleRequest(request);
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(await response.text());
        },
        async url => {
          const out = await callMcpTool({ kind: 'http', url }, 'echo', { prompt: 'hello' }, 5);
          assert.equal(out, 'echo\nhello');
        }
      );
    } finally {
      await sdk.close();
    }
    assert.deepEqual(
      requests.map(r => r.method),
      ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']
    );
    assert.equal(requests[1].id, undefined);
    assert.equal(new Set(requests.map(r => r.id)).size, 4);
    assert.ok(requests.slice(1).every(r => typeof r.version === 'string'));
  });
}

test('an unadvertised tool is never called', async () => {
  let calls = 0;
  await withRpcServer(
    onToolCall((body, res) => {
      calls++;
      reply(res, body.id, { content: [{ type: 'text', text: 'wrong' }] });
    }),
    async url => {
      await assert.rejects(
        () => callMcpTool({ kind: 'http', url }, 'absent', {}, 5),
        /tools\/list.*absent/
      );
    }
  );
  assert.equal(calls, 0);
});

test('stdio MCP rejects no-text tool responses naming server and tool', async () => {
  await assert.rejects(
    () => callMcpTool({ kind: 'stdio', command: fixtureCommand() }, 'no-text', {}, 5),
    /no text content.*no-text/
  );
});

test('stdio MCP rejects clean server exit with a tool request pending', async () => {
  await assert.rejects(
    () => callMcpTool({ kind: 'stdio', command: cleanExitFixtureCommand() }, 'echo', {}, 5),
    /clean-exit-mcp-server\.mjs: exited 0.*echo/
  );
});

test('stdio MCP rejects a broken stdin without crashing a parallel request', async () => {
  const command = [...fixtureCommand(), 'close-input'];
  const [failed, sibling] = await Promise.allSettled([
    callMcpTool({ kind: 'stdio', command }, 'echo', { prompt: 'p'.repeat(2 * 1024 * 1024) }, 5),
    callMcpTool({ kind: 'stdio', command: fixtureCommand() }, 'echo', {}, 5),
  ]);
  assert.equal(failed.status, 'rejected');
  assert.match(String(failed.reason), /stdin/);
  assert.deepEqual(sibling, { status: 'fulfilled', value: '{}' });
});

test('stdio MCP bounds a line even when the server never sends a newline', async () => {
  const command = [process.execPath, '-e', `process.stdout.write('x'.repeat(5 * 1024 * 1024))`];
  await assert.rejects(() => callMcpTool({ kind: 'stdio', command }, 'echo', {}, 5), /exceeds/);
});

test('HTTP MCP rejects no-text tool responses naming server and tool', async () => {
  await withRpcServer(
    onToolCall((body, res) => reply(res, body.id, { content: [] })),
    async url => {
      await assert.rejects(
        () => callMcpTool({ kind: 'http', url }, 'echo', { prompt: 'hello' }, 5),
        /no text content.*echo/
      );
    }
  );
});

const failures: Array<{ name: string; handler: RpcHandler; expected: RegExp }> = [
  {
    name: 'non-2xx status without echoing the HTTP body',
    handler: (_body, res) => {
      res.writeHead(503).end('private-response');
    },
    expected: /HTTP 503/,
  },
  {
    name: 'malformed JSON',
    handler: (_body, res) => {
      res.end('not JSON');
    },
    expected: /malformed JSON-RPC/,
  },
  {
    name: 'JSON-RPC error',
    handler: (body, res) => {
      res.end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'offline' } })
      );
    },
    expected: /JSON-RPC error.*offline/,
  },
  {
    name: 'wrong response id',
    handler: (_body, res) => reply(res, 900, { content: [{ type: 'text', text: 'wrong' }] }),
    expected: /response id/,
  },
  {
    name: 'isError even when text is present',
    handler: (body, res) =>
      reply(res, body.id, { isError: true, content: [{ type: 'text', text: 'unavailable' }] }),
    expected: /echo.*failed/,
  },
  {
    name: 'over-budget response body',
    handler: (_body, res) => {
      res.end('x'.repeat(5 * 1024 * 1024));
    },
    expected: /exceeds/,
  },
];

for (const { name, handler, expected } of failures) {
  test(`HTTP MCP rejects ${name}`, async () => {
    await withRpcServer(onToolCall(handler), async url => {
      await assert.rejects(
        () => callMcpTool({ kind: 'http', url }, 'echo', {}, 5),
        (error: Error) => {
          assert.match(error.message, expected);
          assert.doesNotMatch(error.message, /private-response/);
          return true;
        }
      );
    });
  });
}

test('HTTP MCP has one deadline for discovery and tool call', async () => {
  const handle = onToolCall((body, res) =>
    reply(res, body.id, { content: [{ type: 'text', text: 'late' }] })
  );
  await withRpcServer(
    async (body, res, req) => {
      if (body.method === 'initialize' || body.method === 'tools/call') await delay(350);
      await handle(body, res, req);
    },
    async url => {
      await assert.rejects(() => callMcpTool({ kind: 'http', url }, 'echo', {}, 0.5), /timed out/);
    }
  );
});

test('mcp transport maps command entries, passes prompt args, and truncates answers', async () => {
  const out = await dispatchTransport(
    'mcp',
    asker('stdio-asker', { command: fixtureCommand(), maxAnswerChars: 13 }),
    'hello'
  );
  assert.equal(out, '{"prompt":"he…[truncated 5 chars]');
});

test('mcp transport maps url entries and rejects ambiguous bindings naming asker', async () => {
  await withRpcServer(
    onToolCall((body, res) => reply(res, body.id, { content: [{ type: 'text', text: 'ok' }] })),
    async url => {
      assert.equal(await dispatchTransport('mcp', asker('http-asker', { url }), 'hello'), 'ok');
    }
  );

  await assert.rejects(
    () =>
      dispatchTransport(
        'mcp',
        asker('ambiguous', { command: fixtureCommand(), url: 'http://127.0.0.1/mcp' }),
        'hello'
      ),
    /ambiguous.*requires exactly one/
  );
});
