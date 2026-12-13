import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ToolCallItem } from '@broject/acp-model';
import { acpCardRows, acpLine, lineText, wrapPlain, wrapSegs } from './acp-lines.ts';

const toolWithDiff = (oldText: string, newText: string): ToolCallItem =>
  ({
    kind: 'tool_call',
    content: [{ type: 'diff', path: 'example.txt', oldText, newText }],
  }) as unknown as ToolCallItem;

describe('ACP diff card rows', () => {
  test('preserves blank lines while keeping subsequent line numbers honest', () => {
    const rows = acpCardRows(toolWithDiff('before\n\nold third', 'before\n\nnew third'), 80);
    const text = rows.map(row => lineText(row.segments));

    assert.deepEqual(text, [
      'example.txt',
      '-  1 before',
      '-  2 ',
      '-  3 old third',
      '+  1 before',
      '+  2 ',
      '+  3 new third',
    ]);
  });
});

const tool = (overrides: Record<string, unknown> = {}) =>
  ({
    kind: 'tool_call',
    toolCallId: 't1',
    toolName: 'shell',
    title: 'a very long title\nleaked second line',
    toolKind: null,
    toolStatus: 'completed',
    content: [],
    index: 1,
    ...overrides,
  }) as never;

test('tool titles are reduced to their first line', () => {
  const row = acpLine(tool(), { width: 80, frame: 0, findTool: () => undefined });
  assert.equal(lineText(row).includes('leaked second line'), false);
});

test('clipped tool rows retain the status glyph', () => {
  const row = acpLine(tool(), { width: 20, frame: 0, findTool: () => undefined });
  assert.equal(row[0]?.text, '✓ ');
  assert.equal(lineText(row).startsWith('✓ '), true);
});

describe('width-aware wrapping', () => {
  test('wrapPlain splits overflow into width-sized rows', () => {
    assert.deepEqual(wrapPlain('abcdefghijklmnop', 8), ['abcdefgh', 'ijklmnop']);
  });

  test('wrapPlain never drops a character', () => {
    const text = 'x'.repeat(103);
    assert.equal(wrapPlain(text, 10).join(''), text);
  });

  test('wrapSegs preserves tokens across the split', () => {
    const rows = wrapSegs([{ text: 'abcdefghij', token: 'arg' }], 8);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.[0]?.token, 'arg');
    assert.equal(rows[1]?.[0]?.text, 'ij');
    assert.equal(rows[1]?.[0]?.token, 'arg');
  });

  test('overflow breaks at spaces — words survive whole', () => {
    assert.deepEqual(wrapPlain('aa bb cc dd ee', 8), ['aa bb', 'cc dd ee']);
  });

  test('a token longer than the width hard-breaks mid-token', () => {
    assert.deepEqual(wrapPlain('abcdefghij zzz', 8), ['abcdefgh', 'ij zzz']);
  });

  test('word wrap never drops a non-space character', () => {
    const text = 'the quick brown fox jumps over the lazy dog repeatedly';
    const joined = wrapPlain(text, 12).join(' ').replace(/ +/g, ' ');
    assert.equal(joined, text);
  });

  test('an overflowing tool row keeps its full text — no clip', () => {
    const longTitle = 'git commit -m ' + 'x'.repeat(100);
    const row = acpLine(tool({ title: longTitle }), {
      width: 30,
      frame: 0,
      findTool: () => undefined,
    });
    assert.equal(lineText(row).includes(longTitle), true);
    assert.equal(lineText(row).endsWith('…'), false);
  });

  test('a one-line tool row keeps its right-aligned index', () => {
    const row = acpLine(tool({ title: 'ls' }), { width: 80, frame: 0, findTool: () => undefined });
    const text = lineText(row);
    assert.equal(text.endsWith('#1'), true);
    // right-aligned means the tail lands at the width's edge, padded —
    // not glued to the title
    assert.equal(text.length, 80);
    assert.equal(text.includes('ls') && text.indexOf('#1') > 10, true);
  });
});

test('nested-session tool content renders as an explicit reference line', () => {
  const rows = acpCardRows(
    tool({ content: [{ type: 'session_reference', sessionId: 'child-session' }] }),
    80
  );
  assert.deepEqual(
    rows.map(row => lineText(row.segments)),
    ['▸ nested session child-session']
  );
});

test('a long nested-session id stays inside the requested width', () => {
  const rows = acpCardRows(
    tool({ content: [{ type: 'session_reference', sessionId: 'x'.repeat(100) }] }),
    20
  );
  for (const row of rows) {
    assert.ok(lineText(row.segments).length <= 20, 'row exceeds the requested width');
  }
});
