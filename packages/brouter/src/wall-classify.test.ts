import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyWall } from './wall-classify.ts';

test('quota walls — the free-tier exhaustion family', () => {
  for (const text of [
    'Free usage limit reached',
    'Error: Free usage limit reached. Upgrade to continue.',
    'quota exhausted for today',
    'insufficient_quota: you exceeded your current quota',
    'Your usage limit has been reached',
  ]) {
    const v = classifyWall(text);
    assert.equal(v.wall, true, text);
    if (v.wall) assert.equal(v.reason, 'quota', text);
  }
});

test('rate-limit walls — the throttle family', () => {
  for (const text of [
    'rate limit exceeded',
    'Rate limit reached, please try again later',
    '429 Too Many Requests',
    'error 429: rate limited',
    'too many requests, slow down',
  ]) {
    const v = classifyWall(text);
    assert.equal(v.wall, true, text);
    if (v.wall) assert.equal(v.reason, 'rate-limited', text);
  }
});

test('retryAfterMs parses when the text carries a delay', () => {
  const a = classifyWall('rate limit exceeded, retry after 47 seconds');
  assert.equal(a.wall, true);
  if (a.wall) assert.equal(a.retryAfterMs, 47_000);
  const b = classifyWall('429 — retry after 2 minutes');
  assert.equal(b.wall, true);
  if (b.wall) assert.equal(b.retryAfterMs, 120_000);
  const c = classifyWall('quota exhausted');
  assert.equal(c.wall, true);
  if (c.wall) assert.equal(c.retryAfterMs, null);
});

test('conservative — ambiguity and ordinary errors are not walls', () => {
  for (const text of [
    'syntax error in file.ts line 42',
    'the tool call failed: ENOENT no such file',
    'permission denied by user',
    'connection reset by peer',
    '',
  ]) {
    assert.equal(classifyWall(text).wall, false, text);
  }
});

test('case-insensitive — agents shout their walls in mixed case', () => {
  assert.equal(classifyWall('RATE LIMIT EXCEEDED').wall, true);
  assert.equal(classifyWall('Free Usage Limit Reached').wall, true);
});
