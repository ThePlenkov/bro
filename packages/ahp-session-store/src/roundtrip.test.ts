import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { ChatState } from '@microsoft/agent-host-protocol';
import type {
  AhpChatDocument,
  SessionJournalInput,
  StoredSession,
  Turn,
} from '@broject/session-store';
import {
  createAhpSessionStore,
  readArchiveJournal,
  serializeJournal,
  SessionStoreMappingError,
} from './index.ts';

const ts = (seconds: number): string => `2026-01-02T10:00:${String(seconds).padStart(2, '0')}.000Z`;

export const fixture: SessionJournalInput = {
  sessionId: 'session-fixture',
  title: 'Fixture session',
  agentId: 'agent-1',
  worktree: '/repo/worktree',
  beads: ['bro-rtmwu'],
  workingDirectories: ['/repo/worktree'],
  modifiedAt: ts(11),
  rows: [
    { kind: 'turn', phase: 'start', ts: ts(0) },
    { kind: 'prompt', ts: ts(0), text: 'Fix the flaky test' },
    {
      kind: 'update',
      ts: ts(1),
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Inspecting ' },
      },
    },
    {
      kind: 'update',
      ts: ts(2),
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'the flake' },
      },
    },
    {
      kind: 'update',
      ts: ts(3),
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'I found ' },
      },
    },
    {
      kind: 'update',
      ts: ts(4),
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'the cause.' },
      },
    },
    {
      kind: 'update',
      ts: ts(5),
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'Run tests',
        name: 'bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'npm test' },
      },
    },
    {
      kind: 'permission',
      ts: ts(6),
      phase: 'ask',
      toolCallId: 'call-1',
      title: 'Run tests',
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
    {
      kind: 'permission',
      ts: ts(7),
      phase: 'answer',
      toolCallId: 'call-1',
      title: 'Run tests',
      verdict: 'approved',
      optionId: 'allow',
      optionKind: 'allow_once',
    },
    {
      kind: 'update',
      ts: ts(8),
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '2 passing' } }],
        rawOutput: { metadata: { exit: 0, truncated: false } },
      },
    },
    {
      kind: 'usage',
      ts: ts(9),
      provider: 'fixture-provider',
      model: 'fixture-model',
      tokens: 17,
      inputTokens: 12,
      outputTokens: 5,
      costUsd: 0.001,
    },
    { kind: 'turn', phase: 'stop', ts: ts(10), stopReason: 'end_turn' },
  ],
};

const objectAt = (values: unknown[], index: number): Record<string, unknown> =>
  values[index] as Record<string, unknown>;

const jsonParts = (turn: Turn): Record<string, unknown>[] =>
  JSON.parse(JSON.stringify(turn.responseParts)) as Record<string, unknown>[];

function assertTurnShape(turn: Turn): void {
  assert.equal(turn.message.text, 'Fix the flaky test');
  assert.equal(turn.startedAt, ts(0));
  assert.equal(turn.duration, 10_000);
  assert.equal(String(turn.state), 'complete');
}

function assertTextParts(parts: Record<string, unknown>[]): void {
  assert.equal(parts[0]?.kind, 'reasoning');
  assert.equal(parts[0]?.content, 'Inspecting the flake');
  assert.equal(parts[0]?.startedAt, ts(1));
  assert.equal(parts[0]?.duration, undefined);
  assert.equal(parts[1]?.kind, 'markdown');
  assert.equal(parts[1]?.content, 'I found the cause.');
  assert.equal(parts[2]?.kind, 'toolCall');
}

function assertToolProjection(parts: Record<string, unknown>[]): void {
  const tool = objectAt(parts, 2).toolCall as Record<string, unknown>;
  const meta = tool._meta as Record<string, unknown>;
  assert.equal(tool.toolCallId, 'call-1');
  assert.equal(tool.status, 'completed');
  assert.equal(tool.success, true);
  assert.equal(tool.confirmed, 'user-action');
  assert.equal((tool.selectedOption as Record<string, unknown>).id, 'allow');
  assert.equal((tool.content as Record<string, unknown>[])[0]?.text, '2 passing');
  assert.equal(meta['x-bro-status'], 'completed');
  assert.deepEqual(meta['x-bro-raw-output'], { metadata: { exit: 0, truncated: false } });
  assert.equal((meta['x-bro-permissions'] as unknown[]).length, 2);
}

function assertUsageProjection(turn: Turn): void {
  assert.equal(turn.usage?.inputTokens, 12);
  assert.equal(turn.usage?.outputTokens, 5);
  assert.equal(turn.usage?.model, 'fixture-model');
  assert.equal(turn.usage?._meta?.['x-bro-cost-usd'], 0.001);
  assert.equal(turn.usage?._meta?.['x-bro-tokens'], 17);
}

function assertMeaningfulProjection(stored: StoredSession): void {
  assert.equal(stored.turns.length, 1);
  const turn = stored.turns[0] as Turn;
  assertTurnShape(turn);
  const parts = jsonParts(turn);
  assertTextParts(parts);
  assertToolProjection(parts);
  assertUsageProjection(turn);
}

describe('AHP session journal mapping', () => {
  test('emits a compile-time-conformant versioned AHP chat document', () => {
    const doc = serializeJournal(fixture);
    const conformance: AhpChatDocument = doc;
    const chatState: ChatState = conformance.chatState;

    assert.equal(doc.ahpVersion, '1.1');
    assert.equal(chatState.resource, 'ahp-chat:/session-fixture');
    assert.equal(chatState.turns.length, 1);
    assert.deepEqual(chatState.workingDirectories, ['file:///repo/worktree']);
    assert.equal(chatState._meta?.['x-bro-agent-id'], 'agent-1');
    assert.equal(chatState._meta?.['x-bro-worktree'], '/repo/worktree');
    assert.deepEqual(chatState._meta?.['x-bro-beads'], ['bro-rtmwu']);
  });

  test('round-trips the meaningful projection through the filesystem store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-ahp-store-'));
    after(() => rmSync(dir, { recursive: true, force: true }));

    const store = createAhpSessionStore({ dir });
    const written = await store.write(fixture);
    assert.ok(written.bytes > 0);
    assert.equal((await store.list()).length, 1);

    const stored = await store.read('session-fixture');
    assert.ok(stored !== undefined);
    assertMeaningfulProjection(stored);
  });

  test('loads the archive events.jsonl plus prompt.md seed without duplicating prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-ahp-archive-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const eventsPath = join(dir, 'agent-1.events.jsonl');
    const rowsWithoutPrompt = fixture.rows.filter(row => row.kind !== 'prompt');
    writeFileSync(eventsPath, `${rowsWithoutPrompt.map(row => JSON.stringify(row)).join('\n')}\n`);
    writeFileSync(join(dir, 'agent-1.prompt.md'), 'Seeded prompt\n');

    const loaded = await readArchiveJournal({ eventsPath, sessionId: 'archive-fixture' });
    assert.equal(loaded.rows[0]?.kind, 'prompt');
    assert.equal(loaded.rows[0]?.text, 'Seeded prompt\n');
    assert.equal(loaded.rows.filter(row => row.kind === 'prompt').length, 1);
    const doc = serializeJournal({ ...loaded, worktree: '/repo/worktree' });
    assert.equal(doc.chatState.turns[0]?.message.text, 'Seeded prompt\n');
  });

  test('uncorrelated headless permission rows are preserved as system evidence', () => {
    const doc = serializeJournal({
      sessionId: 'permission-fixture',
      rows: [
        { kind: 'prompt', ts: ts(0), text: 'run' },
        { kind: 'permission', ts: ts(1), title: 'Run ls', verdict: 'approved' },
      ],
    });
    const part = doc.chatState.activeTurn?.responseParts[0];
    assert.equal(part?.kind, 'systemNotification');
    if (part?.kind !== 'systemNotification') assert.fail('expected a system notification');
    const rowMeta = part._meta?.['x-bro-row'];
    assert.ok(rowMeta !== undefined && typeof rowMeta === 'object');
    assert.equal((rowMeta as Record<string, unknown>).verdict, 'approved');
  });

  test('ACP pending without a permission ask stays pre-run streaming, not input-needed', () => {
    const doc = serializeJournal({
      sessionId: 'pending-fixture',
      rows: [
        { kind: 'prompt', ts: ts(0), text: 'run' },
        {
          kind: 'update',
          ts: ts(1),
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-pending',
            title: 'shell',
            status: 'pending',
            rawInput: { cwd: '/repo/worktree' },
          },
        },
      ],
    });
    const part = doc.chatState.activeTurn?.responseParts[0];
    assert.equal(part?.kind, 'toolCall');
    if (part?.kind !== 'toolCall') assert.fail('expected a tool call part');
    assert.equal(part.toolCall.status, 'streaming');
    assert.equal(doc.chatState.status, 8);
  });

  test('derives bro identity and worktree binding from real journal row fields', () => {
    const doc = serializeJournal({
      sessionId: 'derived-fixture',
      rows: [
        {
          kind: 'prompt',
          ts: ts(0),
          text: 'do it',
          key: 'native-fixture',
          bead: 'bro-rtmwu',
        },
        {
          kind: 'update',
          ts: ts(1),
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-derived',
            title: 'shell',
            status: 'in_progress',
            rawInput: { cwd: '/derived/worktree', command: 'pwd' },
          },
        },
      ],
    });
    assert.equal(doc.chatState._meta?.['x-bro-agent-id'], 'native-fixture');
    assert.equal(doc.chatState._meta?.['x-bro-worktree'], '/derived/worktree');
    assert.deepEqual(doc.chatState._meta?.['x-bro-beads'], ['bro-rtmwu']);
    assert.deepEqual(doc.chatState.workingDirectories, ['file:///derived/worktree']);
  });

  test('fails loudly on unmapped row kinds and update variants', () => {
    assert.throws(
      () => serializeJournal({ ...fixture, rows: [{ kind: 'future-row', ts: ts(0) }] }),
      SessionStoreMappingError
    );
    assert.throws(
      () =>
        serializeJournal({
          ...fixture,
          rows: [
            { kind: 'turn', phase: 'start', ts: ts(0) },
            { kind: 'update', ts: ts(1), update: { sessionUpdate: 'future_update' } },
          ],
        }),
      SessionStoreMappingError
    );
  });
});
