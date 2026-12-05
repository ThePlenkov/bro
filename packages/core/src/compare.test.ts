import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareCodeUnits } from './compare.ts';

test('compareCodeUnits is a total UTF-16 ordering independent of locale', () => {
  assert.equal(compareCodeUnits('same', 'same'), 0);
  assert.equal(compareCodeUnits('B', 'a'), -1);
  assert.equal(compareCodeUnits('a', 'B'), 1);
  assert.deepEqual(['a', 'B', 'aa'].sort(compareCodeUnits), ['B', 'a', 'aa']);
  assert.deepEqual(['\uE000', '\u{10000}'].sort(compareCodeUnits), ['\u{10000}', '\uE000']);
});
