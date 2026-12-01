import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessConformance } from './conformance.ts';

test('conformant requires both directions of evidence', () => {
  assert.equal(assessConformance({ specAhead: false, codeAhead: false }).assessment, 'conformant');
  assert.equal(assessConformance({ specAhead: false }).assessment, 'unknown');
  assert.equal(
    assessConformance({ available: false, specAhead: false, codeAhead: false }).assessment,
    'unknown'
  );
});

test('spec-ahead is permitted only with an open linked bead', () => {
  const open = assessConformance({
    specAhead: true,
    codeAhead: false,
    linkedBeads: [{ id: 'bro-1', status: 'open' }],
  });
  assert.equal(open.assessment, 'spec-ahead');
  assert.equal(open.findings[0]?.permitted, true);
  const closed = assessConformance({
    specAhead: true,
    codeAhead: false,
    linkedBeads: [{ id: 'bro-1', status: 'closed' }],
  });
  assert.equal(closed.findings[0]?.permitted, false);
});

test('code-ahead is always a defect and both directions remain visible', () => {
  const result = assessConformance({
    specAhead: true,
    codeAhead: true,
    linkedBeads: [{ id: 'bro-1', status: 'open' }],
  });
  assert.equal(result.assessment, 'code-ahead');
  assert.deepEqual(
    result.findings.map(finding => finding.direction),
    ['spec-ahead', 'code-ahead']
  );
  assert.equal(result.findings[1]?.permitted, false);
});

test('a reviewed no-behavior exception is conformant, but an unreviewed one is unknown', () => {
  assert.equal(
    assessConformance({ noBehaviorChange: { reason: 'rename only', reviewed: true } }).assessment,
    'conformant'
  );
  assert.equal(
    assessConformance({ noBehaviorChange: { reason: 'rename only', reviewed: false } }).assessment,
    'unknown'
  );
});
