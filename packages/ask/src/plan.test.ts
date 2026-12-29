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
  assert.throws(() => parseAskPlan({ kind: 'ask', steps: [{ asker: 'g', prompt: 'q' }] }), /\.id/);
  assert.throws(() => parseAskPlan({ kind: 'ask', steps: [{ id: 'a', prompt: 'q' }] }), /\.asker/);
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

const steps = [{ id: 'a', asker: 'g', prompt: 'q' }];
test('blank prompts are invalid but valid prompt whitespace reaches the advisor verbatim', () => {
  const step = { id: 'a', asker: 'g' };
  assert.throws(
    () => parseAskPlan({ kind: 'ask', steps: [{ ...step, prompt: ' \n' }] }),
    /steps\[0\]\.prompt/
  );
  const plan = parseAskPlan({
    kind: 'ask',
    steps: [{ ...step, prompt: ' q\n' }],
  });
  assert.equal(plan.steps[0]?.prompt, ' q\n');
});

test('valid step ids and asker names are checked trimmed but preserved verbatim', () => {
  const plan = parseAskPlan({ kind: 'ask', steps: [{ id: ' a ', asker: ' g ', prompt: 'q' }] });
  assert.deepEqual(plan.steps[0], { id: ' a ', asker: ' g ', prompt: 'q' });
});

test('concurrency requires a positive integer without coercion', () => {
  for (const concurrency of ['2', null, 0, -1, 1.5]) {
    assert.throws(() => parseAskPlan({ kind: 'ask', concurrency, steps }), /concurrency/);
  }
  assert.equal(parseAskPlan({ kind: 'ask', concurrency: 2, steps }).concurrency, 2);
});

test('plan and step diagnostics are reported together in source order', () => {
  const doc = { kind: 'ask', env: {}, concurrency: 0, steps: [{ ...steps[0], env: {} }] };
  assert.throws(() => parseAskPlan(doc, 'sample.toml'), {
    message: [
      'sample.toml:',
      '  env: unknown key — allowed: kind, version, $schema, concurrency, steps',
      '  concurrency: must be an integer ≥1 (got 0)',
      '  steps[0].env: unknown key — allowed: id, asker, prompt',
    ].join('\n'),
  });
});

test('the exported parser requires kind without relying on CLI routing', () => {
  assert.throws(() => parseAskPlan({ steps }), /kind/);
});

test('the schema pin must be a string', () => {
  assert.throws(() => parseAskPlan({ kind: 'ask', steps, $schema: 3 }), /\$schema/);
});

test('a plan with no work is not a successful fan-out', () => {
  assert.throws(() => parseAskPlan({ kind: 'ask', steps: [] }), /steps/);
});
