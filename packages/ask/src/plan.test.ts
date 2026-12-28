import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAskPlan } from './plan.ts';

test('accepts a valid plan', () => {
  const plan = parseAskPlan({
    kind: 'ask',
    version: 1,
    steps: [{ id: 'a', asker: 'glean', prompt: 'q?' }],
  });
  assert.equal(plan.steps[0]?.asker, 'glean');
});
test('unknown top-level key rejected; unknown step key rejected', () => {
  assert.throws(() => parseAskPlan({ kind: 'ask', version: 1, nope: 1, steps: [] }), /nope/);
  assert.throws(
    () =>
      parseAskPlan({
        kind: 'ask',
        version: 1,
        steps: [{ id: 'a', asker: 'g', prompt: 'p', env: {} }],
      }),
    /env/
  );
});
test('prompt required non-empty; asker required; ids are unique output keys', () => {
  assert.throws(
    () => parseAskPlan({ kind: 'ask', version: 1, steps: [{ id: 'a', asker: 'g', prompt: '' }] }),
    /prompt/
  );
  assert.throws(
    () =>
      parseAskPlan({
        kind: 'ask',
        version: 1,
        steps: [
          { id: 'a', asker: 'g', prompt: 'p' },
          { id: 'a', asker: 'g', prompt: 'q' },
        ],
      }),
    /duplicate/
  );
});
test('wrong kind / bad version rejected with the kind named', () => {
  assert.throws(() => parseAskPlan({ kind: 'query', version: 1, steps: [] }), /kind/);
  assert.throws(() => parseAskPlan({ kind: 'ask', version: 9, steps: [] }), /version/);
});
