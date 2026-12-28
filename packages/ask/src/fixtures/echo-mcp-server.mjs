import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
let listed = false;
const pair = [];

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

rl.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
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
    const tools = ['echo', 'no-text', 'failed', 'pair'].map(name => ({
      name,
      inputSchema: { type: 'object' },
    }));
    respond(request.id, { tools });
    return;
  }
  if (request.method === 'tools/call' && listed) {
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
    return;
  }
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `unknown method ${request.method}` },
    })}\n`
  );
});
