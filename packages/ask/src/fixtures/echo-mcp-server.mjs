import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initializeReceived = false;
let initialized = false;
let listed = false;
const pair = [];
let lateId;

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function serial(request) {
  const { prompt } = request.params.arguments;
  if (prompt === 'exit') process.exit(0);
  if (prompt === 'exit-with-stderr') {
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    process.exit(0);
  }
  if (prompt === 'stall') {
    lateId = request.id;
    return;
  }
  if (lateId !== undefined) {
    respond(lateId, { content: [{ type: 'text', text: 'too late' }] });
    lateId = undefined;
  }
  respond(request.id, { content: [{ type: 'text', text: `${process.pid}:${prompt}` }] });
}

function callTool(request) {
  if (request.params?.name === 'serial') return serial(request);
  if (request.params?.name === 'pair') {
    pair.push(request);
    if (pair.length === 2) {
      for (const pending of pair.reverse()) {
        respond(pending.id, {
          content: [{ type: 'text', text: pending.params.arguments.prompt }],
        });
      }
    }
    return;
  }
  if (request.params?.name === 'no-text') {
    respond(request.id, { content: [] });
    return;
  }
  if (request.params?.name === 'failed') {
    respond(request.id, { isError: true, content: [{ type: 'text', text: 'tool unavailable' }] });
    return;
  }
  respond(request.id, {
    content: [{ type: 'text', text: JSON.stringify(request.params?.arguments ?? {}) }],
  });
}

rl.on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize' && !initializeReceived) {
    initializeReceived = true;
    if (process.argv[2] === 'slow-initialize') await delay(350);
    process.stdout.write(
      '{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"ready"}}\n'
    );
    respond(request.id, {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'echo-fixture', version: '0.0.0' },
    });
    return;
  }
  if (request.method === 'notifications/initialized' && request.id === undefined) {
    initialized = true;
    return;
  }
  if (request.method === 'tools/list' && initialized && !listed) {
    listed = true;
    if (process.argv[2] === 'close-input') {
      rl.close();
      process.stdin.destroy();
      setTimeout(() => process.exit(0), 300);
    }
    const tools = ['echo', 'no-text', 'failed', 'pair', 'serial'].map(name => ({
      name,
      inputSchema: { type: 'object' },
    }));
    respond(request.id, { tools });
    return;
  }
  if (request.method === 'tools/call' && listed) return callTool(request);
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `unknown method ${request.method}` },
    })}\n`
  );
});
