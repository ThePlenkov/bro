import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const waiting = [];
let lateId;

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function text(id, value) {
  respond(id, { content: [{ type: 'text', text: value }] });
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
    text(lateId, 'too late');
    lateId = undefined;
  }
  text(request.id, `${process.pid}:${prompt}`);
}

function pair(request) {
  waiting.push(request);
  if (waiting.length !== 2) return;
  for (const pending of waiting.reverse()) text(pending.id, pending.params.arguments.prompt);
}

function echo(request) {
  text(request.id, JSON.stringify(request.params?.arguments ?? {}));
}

function failed(request) {
  respond(request.id, { isError: true, content: [{ type: 'text', text: 'tool unavailable' }] });
}

const tools = new Map([
  ['echo', echo],
  ['no-text', request => respond(request.id, { content: [] })],
  ['failed', failed],
  ['pair', pair],
  ['serial', serial],
]);

function callTool(request) {
  const handler = tools.get(request.params?.name) ?? echo;
  handler(request);
}

async function initialize(request) {
  methods.delete('initialize');
  if (process.argv[2] === 'slow-initialize') await delay(350);
  process.stdout.write(
    '{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"ready"}}\n'
  );
  respond(request.id, {
    protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'echo-fixture', version: '0.0.0' },
  });
}

function initialized(request) {
  if (request.id !== undefined) return unknownMethod(request);
  if (!methods.has('tools/call')) methods.set('tools/list', listTools);
}

function listTools(request) {
  methods.delete('tools/list');
  methods.set('tools/call', callTool);
  if (process.argv[2] === 'close-input') {
    rl.close();
    process.stdin.destroy();
    setTimeout(() => process.exit(0), 300);
  }
  const advertised = Array.from(tools.keys(), name => ({ name, inputSchema: { type: 'object' } }));
  respond(request.id, { tools: advertised });
}

function unknownMethod(request) {
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `unknown method ${request.method}` },
    })}\n`
  );
}

// Initialization and discovery are single-use; tools/call is unavailable until listed.
const methods = new Map([
  ['initialize', initialize],
  ['notifications/initialized', initialized],
]);

rl.on('line', line => {
  const request = JSON.parse(line);
  const handler = methods.get(request.method) ?? unknownMethod;
  return handler(request);
});
