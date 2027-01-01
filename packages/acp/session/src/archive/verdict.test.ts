import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventsVerdict, paintedMode, rowVerdict } from './verdict.ts';

test('an auto-approved permission row is idle, not blocked', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T00:15:00') });
  assert.deepEqual(
    rowVerdict({
      kind: 'permission',
      title: 'Read package.json',
      verdict: 'approved',
      ts: '2026-01-01T12:00:00',
    }),
    {
      led: { state: 'idle' },
      mode: 'permission — approved · since 01 Jan 12:00',
      since: '2026-01-01T12:00:00',
    }
  );
});

test('a denied permission row remains blocked', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T00:15:00') });
  assert.deepEqual(
    rowVerdict({
      kind: 'permission',
      title: 'Write package.json',
      verdict: 'denied',
      ts: '2026-01-01T12:00:00',
    }),
    {
      led: { state: 'blocked' },
      mode: 'permission — denied · since 01 Jan 12:00',
      since: '2026-01-01T12:00:00',
    }
  );
});

test('turn terminal rows use their own journal timestamp', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T00:15:00') });
  const ts = '2026-01-01T12:00:00';
  assert.deepEqual(rowVerdict({ kind: 'turn', phase: 'stop', ts }), {
    led: { state: 'idle' },
    mode: 'turn complete · since 01 Jan 12:00',
    since: ts,
  });
  assert.deepEqual(rowVerdict({ kind: 'turn', phase: 'stop', error: 'crash', ts }), {
    led: { state: 'blocked' },
    mode: 'turn error · since 01 Jan 12:00',
    since: ts,
  });
});

test('painting a carried stamp re-qualifies the date after midnight', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T00:15:00') });
  const stamp = '2026-01-01T23:45:00';
  assert.equal(
    paintedMode({ led: { state: 'idle' }, mode: 'turn complete · since 23:45', since: stamp }),
    'turn complete · since 01 Jan 23:45'
  );
});

test('a since-only mode re-paints without doubling the clause', () => {
  // the idle verdict's terse mode is the bare clause 'since 19:00' —
  // splitting it on ' · since ' never matches, so a naive re-paint
  // yields 'since 19:00 · since 19:00'
  const out = paintedMode({
    led: { state: 'idle' },
    mode: 'since 19:00',
    since: '2026-01-01T19:00:00.000Z',
  });
  assert.equal(out.startsWith('since '), true);
  assert.equal(out.split('since').length - 1, 1);
  // a STALE clause must be repainted, not passed through: the mode's
  // painted time differs from the stamp, and the stamp must win
  const repainted = paintedMode({
    led: { state: 'idle' },
    mode: 'since 00:00',
    since: '2026-01-01T19:00:00.000Z',
  });
  assert.equal(repainted.includes('00:00'), false);
  assert.equal(repainted.split('since').length - 1, 1);
});

test('an archive with no row preserves an unknown worker verdict', () => {
  assert.deepEqual(eventsVerdict({ state: 'unknown' }, undefined), {
    led: { state: 'unknown' },
    mode: 'session events',
  });
});

test('an archive with no row preserves a proven worker verdict', () => {
  assert.deepEqual(eventsVerdict({ state: 'working' }, undefined), {
    led: { state: 'working' },
    mode: 'session events',
  });
  assert.deepEqual(eventsVerdict({ state: 'idle' }, undefined), {
    led: { state: 'idle' },
    mode: 'session events',
  });
});
