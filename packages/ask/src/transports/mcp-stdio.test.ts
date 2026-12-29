import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stdioChannel } from './mcp-stdio.ts';

// A cancelled request goes unanswered until a probe asks for that specific late reply.
const lateServer = `
  const input = require('node:readline').createInterface({ input: process.stdin });
  input.on('line', line => {
    const { id, params } = JSON.parse(line);
    if (!params.late) return;
    for (const reply of [params.late, id]) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: reply, result: {} }));
    }
  });
`;

test('stdio retains recent cancellations but evicts the oldest unanswered id', async t => {
  const channel = stdioChannel([process.execPath, '-e', lateServer], 100);
  t.after(() => channel.close?.());
  const send = (id: number, signal: AbortSignal, late?: number) =>
    channel.send({ jsonrpc: '2.0', method: 'tools/call', id, params: { late } }, signal);
  for (let id = 1; id <= 257; id++) {
    const controller = new AbortController();
    const pending = send(id, controller.signal);
    controller.abort(new Error('cancelled'));
    await assert.rejects(pending, /cancelled/);
  }
  const signal = AbortSignal.timeout(5_000);
  assert.deepEqual(await send(258, signal, 2), { id: 258, result: {} });
  assert.deepEqual(await send(259, signal, 257), { id: 259, result: {} });
  await assert.rejects(send(260, signal, 1), /unexpected JSON-RPC response id 1/);
});
