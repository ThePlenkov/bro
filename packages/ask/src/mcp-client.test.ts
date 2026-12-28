import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import type { AskerEntry } from '@broject/core';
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

async function withRpcServer<T>(
  handler: (body: Record<string, unknown>, res: ServerResponse) => void | Promise<void>,
  fn: (url: string) => Promise<T>
): Promise<T> {
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    await handler(body, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  try {
    return await fn(`http://127.0.0.1:${address.port}/mcp`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('stdio MCP initializes and joins text content from tool calls', async () => {
  const out = await callMcpTool(
    { kind: 'stdio', command: fixtureCommand() },
    'echo',
    { prompt: 'hello' },
    5
  );
  assert.equal(out, '{"prompt":"hello"}');
});

test('HTTP MCP initializes and joins text content from tool calls', async () => {
  await withRpcServer(
    async (body, res) => {
      const method = body.method;
      const id = body.id;
      const result =
        method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'test' } }
          : {
              content: [
                { type: 'text', text: 'first' },
                { type: 'text', text: 'second' },
              ],
            };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    },
    async url => {
      const out = await callMcpTool({ kind: 'http', url }, 'echo', { prompt: 'hello' }, 5);
      assert.equal(out, 'first\nsecond');
    }
  );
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

test('HTTP MCP rejects no-text tool responses naming server and tool', async () => {
  await withRpcServer(
    async (body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [] } }));
    },
    async url => {
      await assert.rejects(
        () => callMcpTool({ kind: 'http', url }, 'echo', { prompt: 'hello' }, 5),
        /no text content.*echo/
      );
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
    async (body, res) => {
      const method = body.method;
      const result =
        method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'test' } }
          : { content: [{ type: 'text', text: 'ok' }] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    },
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
