import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fmtCost, fmtUsage } from './fmt.ts';

describe('fmtCost', () => {
  test('USD reads as the symbol prefix', () => {
    assert.equal(fmtCost(0.42, 'USD'), '$0.42');
    assert.equal(fmtCost(3, undefined), '$3.00');
  });

  test('sub-cent amounts print four digits — never a lying $0.00', () => {
    assert.equal(fmtCost(0.0042, 'USD'), '$0.0042');
  });

  test('non-USD currencies suffix the code', () => {
    assert.equal(fmtCost(1.5, 'EUR'), '1.50 EUR');
  });

  test('a nonzero amount below the precision floor admits a bound — never zero', () => {
    assert.equal(fmtCost(0.00001, 'USD'), '$<0.0001');
  });

  test('zero prints as zero, not four-digit noise', () => {
    assert.equal(fmtCost(0, 'USD'), '$0.00');
  });
});

describe('fmtUsage', () => {
  test('zero size drops the percentage', () => {
    assert.equal(fmtUsage(69000, 0), '69k/0');
  });

  test('the percentage floors at <1 rather than rounding to nothing', () => {
    assert.equal(fmtUsage(100, 262000), '100/262k · <1%');
  });
});
