import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type CommandSlotContract,
  type EventSlotContract,
  type QuerySlotContract,
  isSlotId,
  validateSlotContract,
} from './slot-contract.ts';

test('isSlotId accepts unqualified dotted lowercase ids', () => {
  assert.equal(isSlotId('search.provider'), true);
  assert.equal(isSlotId('arena.agent'), true);
  assert.equal(isSlotId('a.b.c.d'), true);
  assert.equal(isSlotId('x9.y2'), true);
});

test('isSlotId accepts qualified @ns/<id> form (BRO-65 placeholder grammar)', () => {
  assert.equal(isSlotId('@broject/arena.agent'), true);
  assert.equal(isSlotId('@my-org2/search.provider'), true);
});

test('isSlotId rejects malformed ids', () => {
  for (const bad of [
    '',
    'single',
    'A.b',
    'a.B',
    'a..b',
    '.a.b',
    'a.b.',
    'a_b.c',
    'a. b',
    '@/a.b',
    '@/a.b',
    '@ns',
    '@-bad/a.b',
    '@UPPER/a.b',
    '@ns/a',
    'a.b/c.d',
  ]) {
    assert.equal(isSlotId(bad), false, bad);
  }
});

const command: CommandSlotContract = {
  shape: 'command',
  id: 'merge.driver',
  semver: '2.1.0',
  supportedModes: ['single'],
  timeoutMs: 5000,
};

test('validateSlotContract passes well-formed contracts of all three shapes', () => {
  assert.deepEqual(validateSlotContract(command), []);
  const query: QuerySlotContract = {
    shape: 'query',
    id: 'search.provider',
    semver: '1.0.0',
    supportedModes: ['multi'],
    merge: 'tagged-union',
    timeoutMs: 1000,
    onError: 'fail-open-with-provenance',
  };
  assert.deepEqual(validateSlotContract(query), []);
  const event: EventSlotContract = {
    shape: 'event',
    id: 'hooks.precommit',
    semver: '1.0.0',
    supportedModes: ['multi'],
    phases: ['validate', 'transform', 'observe'],
    maxReentrancyDepth: 1,
    timeoutMs: 250,
  };
  assert.deepEqual(validateSlotContract(event), []);
});

test('validateSlotContract flags a bad id and non-object input', () => {
  const issues = validateSlotContract({ ...command, id: 'Merge.Driver' });
  assert.equal(
    issues.some(i => i.path === 'id'),
    true
  );
  assert.equal(validateSlotContract(null).length > 0, true);
  assert.equal(validateSlotContract('x').length > 0, true);
});

test('validateSlotContract rejects a fourth shape and mode "exclusive"', () => {
  const fourth = validateSlotContract({ ...command, shape: 'stream' });
  assert.equal(
    fourth.some(i => i.path === 'shape'),
    true
  );
  // "single" IS the exclusivity mechanism — the token never appears (BRO-63)
  const exclusive = validateSlotContract({ ...command, supportedModes: ['exclusive'] });
  assert.equal(
    exclusive.some(i => i.path === 'supportedModes'),
    true
  );
  const empty = validateSlotContract({ ...command, supportedModes: [] });
  assert.equal(
    empty.some(i => i.path === 'supportedModes'),
    true
  );
});

test('validateSlotContract checks query-specific fields', () => {
  const base = {
    shape: 'query',
    id: 'search.provider',
    semver: '1.0.0',
    supportedModes: ['multi'],
    timeoutMs: 100,
  };
  const badMerge = validateSlotContract({ ...base, merge: 'yolo', onError: 'fail-closed' });
  assert.equal(
    badMerge.some(i => i.path === 'merge'),
    true
  );
  const badOnError = validateSlotContract({ ...base, merge: 'concat-dedupe', onError: 'shrug' });
  assert.equal(
    badOnError.some(i => i.path === 'onError'),
    true
  );
});

test('validateSlotContract checks event phases, reentrancy, timeout, shims', () => {
  const base = {
    shape: 'event',
    id: 'hooks.signal',
    semver: '1.0.0',
    supportedModes: ['multi'],
    phases: ['validate'],
    maxReentrancyDepth: 0,
    timeoutMs: 10,
  };
  assert.deepEqual(validateSlotContract(base), []);
  const depth = validateSlotContract({ ...base, maxReentrancyDepth: 2 });
  assert.equal(
    depth.some(i => i.path === 'maxReentrancyDepth'),
    true
  );
  const phases = validateSlotContract({ ...base, phases: ['mutate'] });
  assert.equal(
    phases.some(i => i.path === 'phases'),
    true
  );
  const timeout = validateSlotContract({ ...base, timeoutMs: 0 });
  assert.equal(
    timeout.some(i => i.path === 'timeoutMs'),
    true
  );
  const shims = validateSlotContract({ ...command, shimMajors: [1, 2] });
  assert.deepEqual(shims, []);
  const badShims = validateSlotContract({ ...command, shimMajors: [1.5] });
  assert.equal(
    badShims.some(i => i.path === 'shimMajors'),
    true
  );
});
