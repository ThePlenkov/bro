/** Regression: classifyTarget bead-depth boundary (BRO-60#R1). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyTarget } from './ship-args.ts';

test('classifyTarget: known bead id with 4 numeric child segments is a bead; 5 stays free text', () => {
  const known = (id: string) => id === 'bro-abc.1.2.3.4' || id === 'bro-abc.1.2.3.4.5';

  assert.deepEqual(classifyTarget('bro-abc.1.2.3.4', known), {
    kind: 'bead',
    id: 'bro-abc.1.2.3.4',
  });
  assert.deepEqual(classifyTarget('bro-abc.1.2.3.4.5', known), {
    kind: 'text',
    text: 'bro-abc.1.2.3.4.5',
  });
});
