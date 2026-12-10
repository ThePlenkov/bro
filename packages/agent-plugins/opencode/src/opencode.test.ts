import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  lruGet,
  lruSet,
  MAX_SESSION_CACHE_ENTRIES,
  toolSucceeded,
} from './opencode.ts';

// Modern OpenCode server plugin only (https://opencode.ai/docs/build/plugins/server/).
// Behavioral coverage lives in opencode.setup.test.ts (BroSetup).
describe('plugin shape', () => {
  test('default export declares id and setup', () => {
    const p = plugin as { id?: string; setup?: unknown; server?: unknown };
    assert.equal(p.id, 'bro');
    assert.equal(typeof p.setup, 'function');
    assert.equal(p.server, undefined);
  });
});

describe('session cache LRU', () => {
  test('evicts the oldest entry at the cap and refreshes recency on hits', () => {
    const cache = new Map<string, number>();
    for (let i = 0; i < MAX_SESSION_CACHE_ENTRIES + 1; i++) {
      lruSet(cache, `ses_${i}`, i);
    }
    assert.equal(cache.size, MAX_SESSION_CACHE_ENTRIES);
    assert.equal(cache.has('ses_0'), false);
    assert.equal(cache.has('ses_1'), true);

    assert.equal(lruGet(cache, 'ses_1'), 1);
    lruSet(cache, 'ses_next', MAX_SESSION_CACHE_ENTRIES + 1);
    assert.equal(cache.has('ses_1'), true);
    assert.equal(cache.has('ses_2'), false);
    assert.equal(cache.size, MAX_SESSION_CACHE_ENTRIES);
  });
});

describe('toolSucceeded', () => {
  test('exit code wins over a missing error key', () => {
    assert.equal(toolSucceeded({ exit: 0 }), true);
    assert.equal(toolSucceeded({ exit: 1 }), false);
    assert.equal(toolSucceeded({ error: 'boom' }), false);
    assert.equal(toolSucceeded({ error: 'boom', exit: 0 }), false);
    assert.equal(toolSucceeded({}), true);
    assert.equal(toolSucceeded(null), true);
  });
});
