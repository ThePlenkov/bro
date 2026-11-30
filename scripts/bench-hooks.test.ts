import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { budgetVerdict } from './bench-hooks.ts';

describe('bench-hooks absolute budget enforcement', () => {
  it('passes measurements below the budget even when the noop floor is close', () => {
    const verdict = budgetVerdict(
      { key: 'runsh:post-tool', cap: 400 },
      { p50: 319, errors: 0 },
      { p50: 300, errors: 0 }
    );

    assert.equal(verdict.failed, false);
    assert.match(verdict.line, /delta=19ms/);
  });

  it('passes the recurrence measurements while they remain below the cap', () => {
    for (const p50 of [294, 298, 293]) {
      const verdict = budgetVerdict(
        { key: 'fast:pre-tool', cap: 300 },
        { p50, errors: 0 },
        { p50: 2, errors: 0 }
      );
      assert.equal(verdict.failed, false, `p50=${p50} should be within the 300 ms budget`);
    }
  });

  it('fails a genuine regression beyond the absolute budget', () => {
    const verdict = budgetVerdict(
      { key: 'runsh:post-tool', cap: 400 },
      { p50: 700, errors: 0 },
      { p50: 300, errors: 0 }
    );

    assert.equal(verdict.failed, true);
    assert.match(verdict.line, /OVER/);
  });

  it('falls back to the absolute budget without a noop twin', () => {
    const verdict = budgetVerdict(
      { key: 'dist:session-start', cap: 500 },
      { p50: 501, errors: 0 },
      undefined
    );

    assert.equal(verdict.failed, true);
    assert.match(verdict.line, /floor=missing \(absolute fallback\)/);
  });
});
