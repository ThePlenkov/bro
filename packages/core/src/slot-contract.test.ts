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

test('isSlotId accepts qualified @ns/<id> form with the BRO-65 namespace grammar', () => {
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

test('validateSlotContract rejects non-string values that stringify to valid tokens', () => {
  // String() conversion must never validate a malformed type: an array
  // shape stringifies to a valid token but is not the contract's type.
  const arrayShape = validateSlotContract({ ...command, shape: ['command'] });
  assert.equal(
    arrayShape.some(i => i.path === 'shape'),
    true
  );
  const nestedModes = validateSlotContract({ ...command, supportedModes: [['single']] });
  assert.equal(
    nestedModes.some(i => i.path === 'supportedModes'),
    true
  );
  const numericShape = validateSlotContract({ ...command, shape: 0 });
  assert.equal(
    numericShape.some(i => i.path === 'shape'),
    true
  );
});

test('validateSlotContract rejects non-string merge, onError, and phase items', () => {
  const queryBase = {
    shape: 'query',
    id: 'search.provider',
    semver: '1.0.0',
    supportedModes: ['multi'],
    timeoutMs: 100,
  };
  const arrayMerge = validateSlotContract({
    ...queryBase,
    merge: ['tagged-union'],
    onError: 'fail-closed',
  });
  assert.equal(
    arrayMerge.some(i => i.path === 'merge'),
    true
  );
  const arrayOnError = validateSlotContract({
    ...queryBase,
    merge: 'concat-dedupe',
    onError: ['fail-closed'],
  });
  assert.equal(
    arrayOnError.some(i => i.path === 'onError'),
    true
  );
  const eventBase = {
    shape: 'event',
    id: 'hooks.signal',
    semver: '1.0.0',
    supportedModes: ['multi'],
    maxReentrancyDepth: 0,
    timeoutMs: 10,
  };
  const nestedPhases = validateSlotContract({ ...eventBase, phases: [['validate']] });
  assert.equal(
    nestedPhases.some(i => i.path === 'phases'),
    true
  );
  // the string-typed originals still pass — the strictness is about type, not value
  assert.deepEqual(
    validateSlotContract({ ...queryBase, merge: 'concat-dedupe', onError: 'fail-closed' }),
    []
  );
  assert.deepEqual(validateSlotContract({ ...eventBase, phases: ['validate'] }), []);
});

test('validateSlotContract validates the BRO-73 mcp declaration as facade metadata', () => {
  const valid = validateSlotContract({
    ...command,
    mcp: {
      agentSafe: true,
      description: 'Run a merge command.',
    },
  });
  assert.deepEqual(valid, []);

  const badSchema = validateSlotContract({
    ...command,
    mcp: { agentSafe: true, inputSchema: { type: 'array' } },
  });
  assert.equal(
    badSchema.some(issue => issue.path === 'mcp'),
    true
  );

  const unknownKey = validateSlotContract({
    ...command,
    mcp: { agentSafe: true, pluginProse: 'not facade law' },
  });
  assert.equal(
    unknownKey.some(issue => issue.path === 'mcp'),
    true
  );
});

test('mcp.agentSafe is meaningless outside command contracts', () => {
  const query = {
    shape: 'query',
    id: 'search.provider',
    semver: '1.0.0',
    supportedModes: ['multi'],
    merge: 'tagged-union',
    timeoutMs: 100,
    onError: 'fail-closed',
    mcp: { agentSafe: true },
  };
  const issues = validateSlotContract(query);
  assert.equal(
    issues.some(issue => issue.path === 'mcp.agentSafe'),
    true
  );
});

test('event contracts cannot declare a projection surface they never project to', () => {
  const event = {
    shape: 'event',
    id: 'hooks.precommit',
    semver: '1.0.0',
    supportedModes: ['multi'],
    phases: ['observe'],
    maxReentrancyDepth: 0,
    timeoutMs: 100,
    mcp: { description: 'never projected' },
  };
  const issues = validateSlotContract(event);
  assert.equal(
    issues.some(issue => issue.path === 'mcp' && issue.message.includes('command and query')),
    true
  );
});
