import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RpcDocument } from './mcp-document.ts';
import { parseResponse } from './mcp-rpc.ts';

const escaped = String.raw`{"jsonrpc":"2.0","result":{
  "meta":{"content":[{"type":"text","text":"not an answer"}]},
  "co\u006etent":[
    {"te\u0078t":"a\u0062\\\"\n","ty\u0070e":"te\u0078t"},
    {"type":"image","text":"not an answer"},
    {"text":"","type":"text"},
    {"type":"text","text":"\ud83d\ude03!","annotations":{"text":"metadata"}}
  ]},"id":5}`;

for (const width of [1, 2, 5, 11, escaped.length]) {
  test(`decodes split escapes and only joins direct text blocks (width ${width})`, () => {
    const doc = new RpcDocument(100);
    for (let i = 0; i < escaped.length; i += width) doc.append(escaped.slice(i, i + width));
    const response = doc.finish();
    assert.equal(response?.id, 5);
    assert.equal(response?.text, 'ab\\"\n\n\n😃!');
    assert.deepEqual(response?.result, {
      meta: { content: [{ type: 'text', text: 'not an answer' }] },
      content: [
        { text: '', type: 'text' },
        { type: 'image', text: '' },
        { text: '', type: 'text' },
        { type: 'text', text: '', annotations: { text: 'metadata' } },
      ],
    });
  });
}

test('a reused document starts with an empty budget and block state on each line', () => {
  const doc = new RpcDocument(2);
  doc.append(escaped);
  assert.equal(doc.finish()?.text, 'ab…[truncated 8 chars]');
  doc.append('{"jsonrpc":"2.0","method":"notifications/progress"}');
  assert.equal(doc.finish(), undefined);
  doc.append('{"id":7,"result":{"content":[{"type":"text","text":"ok"}]},"jsonrpc":"2.0"}');
  assert.equal(doc.finish()?.text, 'ok');
});

test('escaped text discarded past the answer budget is still validated', () => {
  const doc = new RpcDocument(1);
  doc.append('{"id":1,"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"prefix\\u');
  assert.throws(() => doc.append('00x0"}]}}'), /malformed JSON-RPC response/);
});

for (const [name, fields] of [
  ['missing result and error', { id: 1 }],
  ['ambiguous success', { id: 1, result: null, error: { code: 0 } }],
  ['non-object error', { id: 1, error: null }],
  ['non-integer id', { id: 1.5, result: {} }],
  ['id-less response', { result: {} }],
] as const) {
  test(`rejects JSON-RPC ${name}`, () => {
    assert.throws(() => parseResponse(JSON.stringify({ jsonrpc: '2.0', ...fields })), {
      info: { errorClass: 'McpProtocol' },
      message: /malformed JSON-RPC response/,
    });
  });
}
