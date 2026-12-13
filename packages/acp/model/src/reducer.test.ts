// The archive-turn contract (PR #876 review): a `turn_started` event
// opens an OBSERVED turn — items it births carry origin `other`, never
// `self`; and a second start on a turn with nothing pending re-anchors
// `startedAt` so the next turn_end's duration doesn't span the dropped
// turn.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelEvent } from './index.ts';
import { createSession, reduce } from './index.ts';

/** Wire-shape builders — the events are untyped archive rows, so each
 *  literal narrows through the cast once, here. */
const started = (at = 1000): ModelEvent => ({ type: 'turn_started', at }) as ModelEvent;
const upd = (update: Record<string, unknown>, at: number): ModelEvent =>
  ({ type: 'session_update', update, at }) as ModelEvent;
const chunk = (text: string, at: number): ModelEvent =>
  upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, at);
const messageChunk = (messageId: string, text: string, at: number): ModelEvent =>
  upd({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } }, at);

test('an archive-sourced turn marks its items origin "other"', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(s, chunk('hi', 1100));
  const item = [...s.items.values()].find(i => i.kind === 'agent_message');
  assert.equal(item?.origin, 'other');
});

test('a prompt-opened turn still marks its items "self"', () => {
  let s = createSession();
  s = reduce(s, { type: 'prompt_sent', text: 'go', at: 1000 } as ModelEvent);
  s = reduce(s, chunk('hi', 1100));
  const item = [...s.items.values()].find(i => i.kind === 'agent_message');
  assert.equal(item?.origin, 'self');
});

test('a permission opened from the live archive does not make following activity self-owned', () => {
  let s = createSession();
  s = reduce(s, {
    type: 'permission_opened',
    toolCallId: 't1',
    request: {
      sessionId: 'archive',
      toolCall: { toolCallId: 't1', title: 'run it', status: 'in_progress' },
      options: [],
    },
    at: 1000,
  } as ModelEvent);
  s = reduce(s, chunk('observed after the permission', 1100));

  const message = [...s.items.values()].find(i => i.kind === 'agent_message');
  assert.equal(message?.origin, 'other');
  assert.equal(s.turn?.archive, true);
});

test('a second turn_started re-anchors an idle-pending turn', () => {
  let s = createSession();
  s = reduce(s, started());
  // no stop row ever landed, but nothing is pending either — the next
  // start begins a new turn, it does not extend the dropped one
  s = reduce(s, started(9000));
  s = reduce(s, { type: 'prompt_response', stopReason: 'end_turn', at: 10_000 } as ModelEvent);
  const end = [...s.items.values()].find(i => i.kind === 'marker' && i.markerKind === 'turn_end');
  assert.equal(end?.kind === 'marker' && end.markerKind === 'turn_end' ? end.durationMs : -1, 1000);
});

test('a fresh turn_started seals the dropped turn — an id-less chunk never joins it', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(s, chunk('hi', 1100));
  // the first turn's stop was dropped mid-window; the next start
  // seals its live item so a later id-less chunk cannot append to it
  s = reduce(s, started(9000));
  s = reduce(s, chunk('there', 9100));
  const texts = [...s.items.values()]
    .filter(i => i.kind === 'agent_message')
    .map(i => (i.kind === 'agent_message' ? i.text : ''));
  assert.deepEqual(texts, ['hi', 'there']);
});

test('reopening an earlier message seals the text item that was live', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(s, messageChunk('first', 'one', 1100));
  s = reduce(s, messageChunk('second', 'two', 1200));
  s = reduce(s, messageChunk('first', ' again', 1300));

  const first = s.items.get('agent_message:first');
  const second = s.items.get('agent_message:second');
  assert.equal(first?.kind === 'agent_message' ? first.text : '', 'one again');
  assert.equal(first?.status, 'live');
  assert.equal(second?.status, 'final');
});

test('a sealed turn abandons its tool call — live status reads failed, never glows live', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(
    s,
    upd(
      { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run it', status: 'in_progress' },
      1100
    )
  );
  s = reduce(s, started(9000));
  const tool = [...s.items.values()].find(i => i.kind === 'tool_call');
  assert.equal(tool?.status, 'final');
  assert.equal(tool?.kind === 'tool_call' ? tool.toolStatus : '', 'failed');
  // the seal stamps endedAt like every other terminal — a run that
  // never ends has no duration to render
  assert.equal(tool?.kind === 'tool_call' ? tool.endedAt : 0, 9000);
});

test("a fresh turn_started commits the dropped turn's reported plan", () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(
    s,
    upd(
      {
        sessionUpdate: 'plan',
        entries: [{ content: 'step one', priority: 'high', status: 'pending' }],
      },
      1100
    )
  );
  s = reduce(s, started(9000));
  const plans = [...s.items.values()].filter(i => i.kind === 'plan');
  assert.equal(plans.length, 1);
  assert.equal(plans[0]?.kind === 'plan' ? plans[0].entries[0]?.content : '', 'step one');
});

test('a v2 plan_update with items content replaces the live plan in full', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(
    s,
    upd(
      {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'p1',
          entries: [{ content: 'step one', priority: 'high', status: 'pending' }],
        },
      },
      1100
    )
  );
  assert.equal(s.plan.length, 1);
  assert.equal(s.plan[0]?.content, 'step one');
  // and the turn flags it reported, like the v1 plan variant does
  assert.equal(s.turn?.planReportedThisTurn, true);
  // a second update replaces in full, keyed or not — the model surface
  // is a single plan
  s = reduce(
    s,
    upd(
      {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'p1',
          entries: [{ content: 'step two', priority: 'low', status: 'in_progress' }],
        },
      },
      1200
    )
  );
  assert.equal(s.plan.length, 1);
  assert.equal(s.plan[0]?.content, 'step two');
});

test('a v2 plan_removed clears the live plan', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(
    s,
    upd(
      {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'p1',
          entries: [{ content: 'step one', priority: 'high', status: 'pending' }],
        },
      },
      1100
    )
  );
  s = reduce(s, upd({ sessionUpdate: 'plan_removed', planId: 'p1' }, 1200));
  assert.equal(s.plan.length, 0);
});

test('a v2 markdown plan_update has no model surface — explicitly ignored', () => {
  let s = createSession();
  s = reduce(s, started());
  const before = s.plan;
  s = reduce(
    s,
    upd(
      { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'p1', content: '# plan' } },
      1100
    )
  );
  assert.equal(s.plan, before);
});

test('a second turn_started keeps the pending permission tracking', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(s, {
    type: 'permission_opened',
    toolCallId: 't1',
    request: {
      sessionId: 'archive',
      toolCall: { toolCallId: 't1', title: 'run it', status: 'in_progress' },
      options: [],
    },
    at: 1100,
  } as ModelEvent);
  assert.equal(s.state, 'requires_action');
  // a start while a permission is still open re-arms the same turn —
  // the pending request survives (a dropped stop must not unblock it)
  s = reduce(s, started(9000));
  assert.equal(s.state, 'requires_action');
  assert.equal(s.turn?.openPermissionToolCallIds.length, 1);
});

test('a session tool-content reference is preserved as an explicit model content variant', () => {
  let s = createSession();
  s = reduce(s, started());
  s = reduce(
    s,
    upd(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-session',
        title: 'delegate',
        status: 'completed',
        content: [{ type: 'session', sessionId: 'child-session' }],
      },
      1100
    )
  );

  const item = [...s.items.values()].find(i => i.kind === 'tool_call');
  assert.equal(item?.kind, 'tool_call');
  assert.deepEqual(item?.kind === 'tool_call' ? item.content : [], [
    { type: 'session_reference', sessionId: 'child-session' },
  ]);
});

test('recognised but unimplemented unstable updates are explicit ignores, not silent drops', () => {
  for (const sessionUpdate of ['prompt_suggestions_update', 'cursor_update', 'session_rewound']) {
    const s0 = createSession();
    const debug: string[] = [];
    const s1 = reduce(s0, upd({ sessionUpdate }, 1100), info => debug.push(info.kind));
    assert.equal(s1, s0);
    assert.deepEqual(debug, ['ignored_session_update']);
  }
});

test('a genuinely unknown update string remains an unknown-update debug signal', () => {
  const s0 = createSession();
  const debug: string[] = [];
  const s1 = reduce(s0, upd({ sessionUpdate: 'future_update' }, 1100), info =>
    debug.push(info.kind)
  );
  assert.equal(s1, s0);
  assert.deepEqual(debug, ['unknown_session_update']);
});
