/**
 * The payload-scaled timeout budget (bro-l42lx.11) — a reasoning
 * backend's latency grows with the prompt it reads, so
 * `judge.timeoutMs` scales one granule per 4 KiB of decide input,
 * capped at 8x, instead of turning every large spec-stage settle
 * into a spurious timeout.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { DecideResult } from '@broject/core';
import {
  deadlineJudge,
  judgeBudgetMs,
  TIMEOUT_SCALE_CAP,
  TIMEOUT_SCALE_GRANULE_BYTES,
} from './deadline.ts';

const Q = { q1: { type: 'choice', instructions: '?', criteria: { a: 'A', b: 'B' } } } as const;

/** A string of exactly n bytes. */
const sized = (n: number): string => 'x'.repeat(n);

describe('judgeBudgetMs (bro-l42lx.11)', () => {
  test('a small payload keeps the base budget', () => {
    assert.equal(judgeBudgetMs(3_000, 's', { ...Q }), 3_000);
  });

  test('a payload past one granule scales the budget linearly', () => {
    // ~3 granules of state → 3x the base
    const state = sized(TIMEOUT_SCALE_GRANULE_BYTES * 2 + 1);
    assert.equal(judgeBudgetMs(1_000, state, {}), 3_000);
  });

  test('the scale is capped — a pathological payload still bounds the call', () => {
    const state = sized(TIMEOUT_SCALE_GRANULE_BYTES * 100);
    assert.equal(judgeBudgetMs(1_000, state, {}), 1_000 * TIMEOUT_SCALE_CAP);
  });

  test('a circular payload reads as zero — base budget, never a crash', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(judgeBudgetMs(2_000, circular, {}), 2_000);
  });
});

describe('deadlineJudge payload scaling', () => {
  const result: DecideResult = { answers: {}, model: 'fake', latencyMs: 0, lowConfidence: [] };

  test('decide() widens the deadline for a large payload', async () => {
    const seen: number[] = [];
    const j = deadlineJudge(1_000, async (_s, _q, deadline) => {
      seen.push(deadline - Date.now());
      return result;
    });
    await j.decide('tiny', {});
    await j.decide(sized(TIMEOUT_SCALE_GRANULE_BYTES * 3), {});
    assert.equal(seen.length, 2);
    const [small, large] = seen as [number, number];
    assert.ok(small <= 1_000, `small payload bounded by the base budget, got ${small}`);
    assert.ok(large > 2_000, `a four-granule payload buys ~4x the base budget, got ${large}`);
  });

  test('a spent deadline still fails open before any fetch', async () => {
    const j = deadlineJudge(1_000, async () => result);
    await assert.rejects(j.decideWithin('s', {}, Date.now() - 1), /budget spent/);
  });
});
