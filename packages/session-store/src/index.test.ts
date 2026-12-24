import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_SESSION_STORE_CONFIG,
  SessionStoreConfigError,
  sessionStoreSection,
} from './index.ts';

describe('sessionStoreSection', () => {
  test('undefined returns the exact jsonl default', () => {
    assert.deepEqual(sessionStoreSection(undefined), DEFAULT_SESSION_STORE_CONFIG);
    assert.notStrictEqual(sessionStoreSection(undefined), DEFAULT_SESSION_STORE_CONFIG);
  });

  test('accepts ahp and an optional dir', () => {
    assert.deepEqual(sessionStoreSection({ backend: 'ahp', dir: '/tmp/sessions' }), {
      backend: 'ahp',
      dir: '/tmp/sessions',
    });
  });

  test('rejects invalid input loudly', () => {
    for (const raw of [
      null,
      [],
      'ahp',
      { backend: 'memory' },
      { backend: 'ahp', dir: '   ' },
      { backend: 'ahp', dir: 4 },
      { backend: 'ahp', unexpected: true },
    ]) {
      assert.throws(() => sessionStoreSection(raw), SessionStoreConfigError);
    }
  });
});
