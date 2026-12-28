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
      serverInfo: { name: 'clean-exit-fixture', version: '0.0.0' },
    });
    return;
  }
  if (request.method === 'tools/call') {
    process.exit(0);
  }
});
