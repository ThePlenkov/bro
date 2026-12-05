import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transcode, tailWithin } from '../src/transcode.ts';

function promptRow(text: string, extra: Record<string, unknown> = {}) {
  return {
    ts: '2026-01-01T10:00:00Z',
    kind: 'prompt',
    text,
    session: 'ses_x',
    key: 'native-test',
    bead: 'bro-t1',
    ...extra,
  };
}
function turnRow(phase: string, extra: Record<string, unknown> = {}) {
  return { ts: '2026-01-01T10:01:00Z', kind: 'turn', phase, ...extra };
}
function toolCall(
  id: string,
  opts: {
    name?: string;
    kind?: string;
    rawInput?: Record<string, unknown>;
    locations?: { path: string }[];
  }
) {
  return {
    ts: '2026-01-01T10:02:00Z',
    kind: 'update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: id,
      title: opts.name ?? 'tool',
      name: opts.name,
      kind: opts.kind,
      status: 'pending',
      rawInput: opts.rawInput,
      locations: opts.locations,
    },
  };
}
function toolUpdate(id: string, status: string) {
  return {
    ts: '2026-01-01T10:03:00Z',
    kind: 'update',
    update: { sessionUpdate: 'tool_call_update', toolCallId: id, status },
  };
}
function thought(text: string) {
  return {
    ts: '2026-01-01T10:04:00Z',
    kind: 'update',
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
  };
}

test('task is the first prompt verbatim, never truncated', () => {
  const longTask = 'x'.repeat(20000);
  const pkg = transcode([promptRow(longTask)]);
  assert.equal(pkg.task, longTask);
});

test('provenance rides the rows', () => {
  const pkg = transcode([promptRow('do it')]);
  assert.equal(pkg.provenance.sessionId, 'ses_x');
  assert.equal(pkg.provenance.agentKey, 'native-test');
  assert.equal(pkg.provenance.bead, 'bro-t1');
  assert.equal(pkg.provenance.startedAt, '2026-01-01T10:00:00Z');
});

test('halt: completed when every turn closed', () => {
  const pkg = transcode([promptRow('t'), turnRow('start'), turnRow('end')]);
  assert.equal(pkg.halt.state, 'completed');
  assert.equal(pkg.digest.turnsCompleted, 1);
});

test('halt: interrupted when a turn never ends', () => {
  const pkg = transcode([promptRow('t'), turnRow('start')]);
  assert.equal(pkg.halt.state, 'interrupted');
});

test('halt: failed when a turn end carries an error', () => {
  const pkg = transcode([
    promptRow('t'),
    turnRow('start'),
    turnRow('end', { error: 'Free usage limit reached' }),
  ]);
  assert.equal(pkg.halt.state, 'failed');
  assert.equal(pkg.halt.detail, 'Free usage limit reached');
});

test('in-flight tool calls are the ones never closed', () => {
  const pkg = transcode([
    promptRow('t'),
    toolCall('c1', { name: 'shell', kind: 'execute', rawInput: { command: 'ls' } }),
    toolUpdate('c1', 'completed'),
    toolCall('c2', { name: 'edit', kind: 'edit', rawInput: { filePath: '/x.ts' } }),
  ]);
  assert.deepEqual(pkg.halt.inFlight, ['edit']);
});

test('commands extract with outcomes in call order', () => {
  const pkg = transcode([
    promptRow('t'),
    toolCall('c1', { name: 'shell', kind: 'execute', rawInput: { command: 'npm test' } }),
    toolUpdate('c1', 'completed'),
    toolCall('c2', { name: 'shell', kind: 'execute', rawInput: { command: 'npm build' } }),
    toolUpdate('c2', 'failed'),
  ]);
  assert.deepEqual(pkg.digest.commands, [
    { command: 'npm test', outcome: 'ok' },
    { command: 'npm build', outcome: 'failed' },
  ]);
});

test('files touched count writes, reads are navigation', () => {
  const pkg = transcode([
    promptRow('t'),
    toolCall('c1', { name: 'edit', kind: 'edit', rawInput: { filePath: '/a.ts' } }),
    toolUpdate('c1', 'completed'),
    toolCall('c2', { name: 'write', kind: 'edit', rawInput: { filePath: '/a.ts' } }),
    toolUpdate('c2', 'completed'),
    toolCall('c3', { name: 'read', kind: 'read', rawInput: { filePath: '/b.ts' } }),
    toolUpdate('c3', 'completed'),
  ]);
  assert.deepEqual(pkg.digest.filesTouched, [{ path: '/a.ts', writes: 2 }]);
});

test('usage rides usage rows when the provider reports', () => {
  const pkg = transcode([
    promptRow('t'),
    {
      ts: '2026-01-01T10:05:00Z',
      kind: 'usage',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.01,
    },
  ]);
  assert.deepEqual(pkg.digest.usage, { inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
});

test('malformed rows skip silently, garbage-only input yields a valid empty package', () => {
  const pkg = transcode([null, 42, 'string', [], { noKind: true }]);
  assert.equal(pkg.task, null);
  assert.equal(pkg.halt.state, 'completed');
  assert.equal(pkg.tail, '');
});

test('determinism: identical input renders identical package', () => {
  const rows = [
    promptRow('t'),
    turnRow('start'),
    toolCall('c1', { name: 'shell', kind: 'execute', rawInput: { command: 'ls' } }),
    thought('thinking about it'),
  ];
  assert.deepEqual(transcode(rows), transcode(rows));
});

test('tail prefers recency within budget, never cut mid-line', () => {
  const long = 'a'.repeat(100) + '\n' + 'b'.repeat(100) + '\n' + 'c'.repeat(100);
  const pkg = transcode([promptRow('t'), thought(long)], { tailBudget: 150 });
  assert.ok(pkg.tail.length <= 150);
  // exact: the slice starts mid-b-line, drops it, keeps the whole c-line
  assert.equal(pkg.tail, 'c'.repeat(100));
});

test('tailWithin: short text passes through, long cuts on line boundary', () => {
  assert.equal(tailWithin('short', 100), 'short');
  // a slice starting exactly after a newline holds only complete lines —
  // spec's newest-first collection keeps them all (11 chars fit both)
  assert.equal(tailWithin('line1\nline2\nline3', 11), 'line2\nline3');
  // mid-line start drops the partial first line only
  assert.equal(tailWithin('line1\nline2\nline3', 10), 'line3');
  assert.equal(tailWithin('aaa\nbbb', 3), 'bbb');
  // never cut mid-line: no newline in the budget slice → empty, not a
  // partial line (kody PRRT_kwDOUamqtM69y8Zo)
  assert.equal(tailWithin('x'.repeat(5000), 4000), '');
  assert.equal(tailWithin('aaaa\n' + 'x'.repeat(5000), 4000), '');
});

test('malformed locations skip silently — one bad row never kills the transcode', () => {
  for (const bad of [{ path: 'x' }, 42, true]) {
    const pkg = transcode([
      promptRow('t'),
      // the cast IS the test: journals are wild data, the type is a lie rows tell
      toolCall('c1', {
        name: 'write_file',
        kind: 'write',
        locations: bad as unknown as { path: string }[],
      }),
    ]);
    assert.equal(pkg.task, 't');
  }
});

test('hostile rows never reach the prototype chain — constructor/toString skip silently', () => {
  const pkg = transcode([
    promptRow('t'),
    { kind: 'constructor', ts: '2025-01-01T00:00:00Z' },
    { kind: 'update', ts: '2025-01-01T00:00:01Z', update: { sessionUpdate: 'toString' } },
    { kind: 'update', ts: '2025-01-01T00:00:02Z', update: { sessionUpdate: '__proto__' } },
    { kind: 'update', ts: '2025-01-01T00:00:03Z', update: { sessionUpdate: 'hasOwnProperty' } },
  ]);
  assert.equal(pkg.task, 't');
  assert.equal(pkg.halt.state, 'completed');
});

test('cwd rides the first tool call rawInput', () => {
  const pkg = transcode([
    promptRow('t'),
    toolCall('c1', {
      name: 'shell',
      kind: 'execute',
      rawInput: { command: 'ls', cwd: '/worktree' },
    }),
  ]);
  assert.equal(pkg.provenance.cwd, '/worktree');
});

test('permissions pair ask with answer verdict', () => {
  const pkg = transcode([
    promptRow('t'),
    {
      ts: '2026-01-01T10:06:00Z',
      kind: 'permission',
      phase: 'ask',
      toolCallId: 'p1',
      title: 'Run ls',
    },
    {
      ts: '2026-01-01T10:07:00Z',
      kind: 'permission',
      phase: 'answer',
      toolCallId: 'p1',
      optionId: 'allow',
      optionKind: 'allow_once',
    },
  ]);
  assert.deepEqual(pkg.digest.permissions, [{ title: 'Run ls', verdict: 'allow_once' }]);
});

test('update rawInput wins key collisions — it carries the fuller input', () => {
  const rows = [
    promptRow('t'),
    toolCall('c1', { name: 'shell', kind: 'execute', rawInput: { command: 'WRONG', cwd: '/w' } }),
    {
      ts: '2026-01-01T10:03:00Z',
      kind: 'update',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        rawInput: { command: 'RIGHT' },
      },
    },
  ];
  const pkg = transcode(rows);
  assert.deepEqual(pkg.digest.commands, [{ command: 'RIGHT', outcome: 'ok' }]);
});

test('halt: a recovered session ends clean — failed turn followed by clean turn is not failed', () => {
  const pkg = transcode([
    promptRow('t'),
    turnRow('start'),
    turnRow('end', { error: 'transient' }),
    turnRow('start'),
    turnRow('end'),
  ]);
  assert.equal(pkg.halt.state, 'completed');
});

test('render escaping: backslashes escape before backticks', async () => {
  const { renderSeed } = await import('../src/render.ts');
  const pkg = transcode([
    promptRow('t'),
    toolCall('c1', {
      name: 'shell',
      kind: 'execute',
      rawInput: { command: 'echo `date` \\path\\x' },
    }),
    toolUpdate('c1', 'completed'),
  ]);
  const md = renderSeed(pkg);
  // the command renders inside one intact inline-code span: backslashes
  // doubled first, backticks escaped — no break-out of the span
  assert.ok(
    md.includes('echo \\`date\\` \\\\path\\\\x'),
    `got: ${md.slice(md.indexOf('echo'), md.indexOf('echo') + 60)}`
  );
});
