/**
 * review-ahead work orders (specs/BRO-21-ship.spec.md §Review-ahead,
 * slice S6, R7): the task, its spec requirements and the review
 * policy — nothing more.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { reviewPolicyOf, sddBlocks, WorkOrderError, workOrder } from './work-order.ts';

const REVIEW = `# Review policy

<!-- BEGIN bro:sdd -->
## SDD gate
- code ahead of the spec is critical
<!-- END bro:sdd -->

## Severity
- secrets in argv are critical
`;

const input = (over: Partial<Parameters<typeof workOrder>[0]> = {}) => ({
  task: 'bro-1',
  title: 'push guards',
  spec: 'BRO-21',
  requirements: ['R7'],
  texts: new Map([['R7', 'Each slice work order includes the review policy.']]),
  policy: reviewPolicyOf(REVIEW, ['scanner gate: `npm run check:sast` must be clean']),
  prePush: ['npm run check:sast'],
  ...over,
});

describe('work orders (BRO-21 S6, R7)', () => {
  test('carries the task, the requirement text, the sdd gate, the conventions, the guards and REVIEW.md', () => {
    const order = workOrder(input());
    assert.match(order, /^# bro-1 — push guards/);
    assert.match(order, /- BRO-21#R7 — Each slice work order includes the review policy\./);
    assert.match(order, /## Spec gate\n\n## SDD gate\n- code ahead of the spec is critical/);
    assert.match(order, /scanner gate/);
    assert.match(order, /- `npm run check:sast`/);
    assert.match(order, /--no-verify/);
    assert.match(order, /secrets in argv are critical/);
  });

  test('no stage names and no verdicts leak to the worker', () => {
    const order = workOrder(input());
    for (const word of ['fanout', 'develop', 'triage', 'landed', 'partial', 'verdict']) {
      assert.equal(order.includes(word), false, word);
    }
  });

  test('a requirement the spec does not carry fails loud', () => {
    assert.throws(() => workOrder(input({ requirements: ['R99'] })), WorkOrderError);
  });

  test('sdd blocks are read between markers; an unterminated one fails loud', () => {
    assert.deepEqual(sddBlocks(REVIEW), ['## SDD gate\n- code ahead of the spec is critical']);
    assert.deepEqual(sddBlocks('no blocks'), []);
    assert.throws(() => sddBlocks('<!-- BEGIN bro:sdd -->\nhalf'), WorkOrderError);
  });

  test('no guards and no policy → just the brief', () => {
    const order = workOrder(input({ prePush: [], policy: reviewPolicyOf(''), requirements: [] }));
    assert.equal(order.includes('Before every push'), false);
    assert.match(order, /the spec BRO-21 is the yardstick/);
  });
});
