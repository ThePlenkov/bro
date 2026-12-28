import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

rl.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    respond(request.id, {
      protocolVersion: '2024-11-05',
      capabilities: {},
      serverInfo: { name: 'echo-fixture', version: '0.0.0' },
    });
    return;
  }
  if (request.method === 'tools/call') {
    if (request.params?.name === 'no-text') {
      respond(request.id, { content: [] });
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
