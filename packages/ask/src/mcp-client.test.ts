import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AskerEntry } from '@broject/core';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callMcpTool, McpSession } from './mcp-client.ts';
import { dispatchTransport, type ResolvedAsker } from './transports.ts';
import { mcpTransport } from './transports/mcp.ts';
import { httpChannel } from './transports/mcp-http.ts';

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

test('a short stdio deadline cannot cancel another caller sharing discovery', async () => {
  const session = new McpSession({ kind: 'stdio', command: fixtureCommand() });
  try {
    const [first, second] = await Promise.allSettled([
      session.call('echo', {}, 0.001),
      session.call('echo', { prompt: 'second' }, 5),
    ]);
    assert.equal(first.status, 'rejected');
    assert.match(String(first.reason), /timed out/);
    assert.deepEqual(second, { status: 'fulfilled', value: '{"prompt":"second"}' });
  } finally {
    session.close();
  }
});

test('an abandoned stdio handshake retries on a fresh single-initialize connection', async t => {
  const command = [...fixtureCommand(), 'slow-initialize'];
  const sessions = new Map<string, McpSession>();
  const call = (timeoutSec: number) =>
    mcpTransport(asker('shared', { command, timeoutSec }), 'hello', sessions);
  t.after(() => sessions.get('shared')?.close());

  const first = call(0.1);
  const abandoned = sessions.get('shared');
  await assert.rejects(first, { info: { errorClass: 'Timeout' } });
  assert.equal(await call(5), '{"prompt":"hello"}');
  const fresh = sessions.get('shared');
  assert.ok(abandoned && fresh && fresh !== abandoned);
});

test('HTTP headers stay request-local across negotiation and concurrent sends', async t => {
  const posts = t.mock.method(globalThis, 'fetch');
  await withRpcServer(
    (body, res) => {
      if (body.method === 'initialize') res.setHeader('Mcp-Session-Id', 'one');
      reply(res, body.id, {});
    },
    async url => {
      const channel = httpChannel(url, 100);
      const signal = AbortSignal.timeout(5_000);
      const send = (id: number, method: string, version?: string) =>
        channel.send({ jsonrpc: '2.0', id, method, params: {} }, signal, version);
      await send(1, 'initialize');
      await Promise.all([send(2, 'tools/list', '2025-03-26'), send(3, 'tools/call', '2025-11-25')]);
      await send(4, 'tools/list');
    }
  );
  // Check the original fetch inputs after all responses, not the copies made by Node.
  const headers = posts.mock.calls.map(call => new Headers(call.arguments[1]?.headers));
  assert.deepEqual(
    headers.map(h => [h.get('Mcp-Session-Id'), h.get('MCP-Protocol-Version')]),
    [
      [null, null],
      ['one', '2025-03-26'],
      ['one', '2025-11-25'],
      ['one', null],
    ]
  );
});

interface SdkRequest {
  method: unknown;
  id: unknown;
  version?: string | string[];
}

function sdkEndpoint(
  transport: WebStandardStreamableHTTPServerTransport,
  requests: SdkRequest[]
): RpcHandler {
  return async (body, res, req) => {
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
  };
}

async function sdkRoundTrip(enableJsonResponse: boolean) {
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
  const requests: SdkRequest[] = [];
  try {
    const out = await withRpcServer(sdkEndpoint(transport, requests), url =>
      callMcpTool({ kind: 'http', url }, 'echo', { prompt: 'hello' }, 5)
    );
    return { out, requests };
  } finally {
    await sdk.close();
  }
}

for (const enableJsonResponse of [false, true]) {
  const mode = enableJsonResponse ? 'JSON' : 'SSE';
  test(`HTTP MCP joins text from the stateful SDK server (${mode})`, async () => {
    const { out } = await sdkRoundTrip(enableJsonResponse);
    assert.equal(out, 'echo\nhello');
  });

  test(`HTTP MCP negotiates the SDK session and assigns distinct request ids (${mode})`, async () => {
    const { requests } = await sdkRoundTrip(enableJsonResponse);
    assert.deepEqual(
      requests.map(r => r.method),
      ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']
    );
    assert.equal(requests[1].id, undefined);
    assert.equal(new Set(requests.map(r => r.id)).size, 4);
    assert.ok(requests.slice(1).every(r => typeof r.version === 'string'));
  });
}

test('MCP discovery follows nextCursor and stops when page two advertises the tool', async () => {
  const cursors: unknown[] = [];
  const handle = onToolCall((body, res) => {
    const { name } = body.params as { name: string };
    reply(res, body.id, { content: [{ type: 'text', text: `called ${name}` }] });
  });
  await withRpcServer(
    (body, res, req) => {
      if (body.method !== 'tools/list') return handle(body, res, req);
      const { cursor } = body.params as { cursor?: string };
      cursors.push(cursor);
      const name = cursor === 'opaque/2' ? 'echo' : 'first';
      const tools = [{ name, inputSchema: { type: 'object' } }];
      reply(res, body.id, { tools, nextCursor: cursor ? 'unused' : 'opaque/2' });
    },
    async url => {
      const session = new McpSession({ kind: 'http', url });
      try {
        const replies = await Promise.all([
          session.call('first', {}, 5),
          session.call('echo', {}, 5),
        ]);
        assert.deepEqual(replies, ['called first', 'called echo']);
      } finally {
        session.close();
      }
    }
  );
  assert.deepEqual(cursors, [undefined, 'opaque/2']);
});

for (const [problem, listing] of [
  ['missing tools array', {}],
  ['invalid cursor', { tools: [{ name: 'echo' }], nextCursor: 3 }],
  ['invalid tool name', { tools: [{ name: 'echo' }, {}] }],
] as const) {
  test(`MCP retries a malformed discovery page without partial results: ${problem}`, async () => {
    let pages = 0;
    const handle = onToolCall((body, res) =>
      reply(res, body.id, { content: [{ type: 'text', text: 'ok' }] })
    );
    await withRpcServer(
      (body, res, req) => {
        if (body.method === 'tools/list' && ++pages === 1) return reply(res, body.id, listing);
        return handle(body, res, req);
      },
      async url => {
        const session = new McpSession({ kind: 'http', url });
        try {
          await assert.rejects(session.call('echo', {}, 5), (err: Error) =>
            err.message.includes(`tools/list: ${problem}`)
          );
          assert.equal(await session.call('echo', {}, 5), 'ok');
        } finally {
          session.close();
        }
      }
    );
    assert.equal(pages, 2);
  });
}

test('MCP discovery bounds a never-ending cursor chain', async () => {
  let pages = 0;
  const handle = onToolCall(() => assert.fail('unadvertised tool called'));
  await withRpcServer(
    (body, res, req) => {
      if (body.method !== 'tools/list') return handle(body, res, req);
      reply(res, body.id, { tools: [], nextCursor: String(++pages) });
    },
    async url => {
      await assert.rejects(
        () => callMcpTool({ kind: 'http', url }, 'echo', {}, 5),
        /tools\/list.*echo/
      );
    }
  );
  assert.equal(pages, 10);
});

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

for (const sse of [false, true]) {
  test(`HTTP MCP truncates a valid 4,194,305-character answer (${sse ? 'SSE' : 'JSON'})`, async () => {
    await withRpcServer(
      onToolCall((body, res) => {
        res.writeHead(200, { 'Content-Type': sse ? 'text/event-stream' : 'application/json' });
        if (sse) res.write('event: message\ndata: ');
        res.write('{"result":{"content":[{"type":"text","text":"');
        const chunk = 'x'.repeat(65536);
        for (let i = 0; i < 64; i++) res.write(chunk);
        res.end(`x"}]},"jsonrpc":"2.0","id":${body.id}}${sse ? '\n\n' : ''}`);
      }),
      async url => {
        const target = asker('large', { url, maxAnswerChars: 10 });
        const answer = await dispatchTransport('mcp', target, 'p');
        assert.equal(answer, 'xxxxxxxxxx…[truncated 4194295 chars]');
      }
    );
  });
}

test('stdio MCP counts decoded text past the wire limit without counting JSON escapes', async () => {
  const target = asker('large', { command: fixtureCommand(), maxAnswerChars: 13 });
  const answer = await dispatchTransport('mcp', target, 'x'.repeat(4_194_305));
  assert.equal(answer, '{"prompt":"xx…[truncated 4194305 chars]');
});

test('annotated MCP blocks retain the envelope without pinning discarded text chunks', () => {
  // Isolate GC from the test runner and measure while the frame is still live.
  const probe = `
    import { RpcDocument } from './src/transports/mcp-document.ts';
    const doc = new RpcDocument(10);
    const annotations = { lastModified: '2026-12-29T00:00:00Z' };
    const block = { type: 'text', text: 'x'.repeat(64_000), annotations };
    doc.append('{"jsonrpc":"2.0","id":1,"result":{"content":[');
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 512; i++) doc.append((i ? ',' : '') + JSON.stringify(block));
    doc.append(']}}');
    gc();
    const retained = process.memoryUsage().heapUsed - before;
    const { id, result, text } = doc.finish();
    const envelope = JSON.stringify({ jsonrpc: '2.0', id, result }).length;
    console.log(JSON.stringify({ text, retained, envelope }));
  `;
  const output = execFileSync(process.execPath, ['--expose-gc', '--input-type=module'], {
    input: probe,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const { text, retained, envelope } = JSON.parse(output) as {
    text: string;
    retained: number;
    envelope: number;
  };
  assert.equal(text, 'xxxxxxxxxx…[truncated 32768501 chars]');
  assert.equal(envelope, 41_007);
  // Allow ample per-token overhead; a pinned input chunk costs ~800x its metadata.
  assert.ok(retained < 128 * envelope, `${retained} bytes retained for ${envelope} characters`);
});

test('MCP counts joined, escaped text and still honors isError after oversized content', async () => {
  const content = [
    { type: 'resource', resource: { uri: 'file:///ignored', text: 'not an answer' } },
    { text: 'a"\\é', type: 'text' },
    { text: '\n'.repeat(2_097_153), type: 'text' },
  ];
  await withRpcServer(
    onToolCall((body, res) => {
      const { arguments: args } = body.params as { arguments: { prompt: string } };
      reply(res, body.id, { content, isError: args.prompt === 'fail' });
    }),
    async url => {
      const target = asker('large', { url, maxAnswerChars: 6 });
      const answer = await dispatchTransport('mcp', target, 'ok');
      assert.equal(answer, 'a"\\é\n\n…[truncated 2097152 chars]');
      await assert.rejects(() => dispatchTransport('mcp', target, 'fail'), {
        info: { errorClass: 'McpTool' },
        message: /echo.*failed/,
      });
    }
  );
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
