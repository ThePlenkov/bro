import assert from 'node:assert/strict';
import test from 'node:test';

import { applyReviewSddPlan, planReviewSddBlock, SDD_BEGIN, SDD_END } from './review-policy.ts';

test('creates a managed block without changing unrelated policy', () => {
  const plan = planReviewSddBlock('# policy\n\nKeep this rule.\n');
  assert.match(plan.content, /Keep this rule\./);
  assert.equal(plan.content.split(SDD_BEGIN).length - 1, 1);
  assert.equal(plan.content.split(SDD_END).length - 1, 1);
  assert.match(plan.content, /critical/);
  assert.match(plan.content, /Owns\/scope/);
});

test('updates one block and is idempotent', () => {
  const first = planReviewSddBlock('before\n').content;
  const second = planReviewSddBlock(first);
  assert.equal(second.content, first);
  assert.equal(second.changed, false);
});

test('rejects duplicate and unbalanced markers', () => {
  assert.throws(() => planReviewSddBlock(`${SDD_BEGIN}\n${SDD_BEGIN}\n${SDD_END}\n`), /duplicate/);
  assert.throws(() => planReviewSddBlock(`${SDD_BEGIN}\npolicy\n`), /unbalanced/);
  assert.throws(() => planReviewSddBlock(`${SDD_END}\npolicy\n`), /unbalanced/);
});

test('rejects a changed snapshot before writing', () => {
  const plan = planReviewSddBlock('policy\n');
  assert.throws(() => applyReviewSddPlan('policy changed\n', plan), /changed after/);
});
