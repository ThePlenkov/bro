import assert from 'node:assert/strict';
import { test } from 'node:test';
import { referencedBeadIds } from './bead-references.ts';

test('referencedBeadIds keeps dotted child beads and strips only sentence punctuation', () => {
  assert.deepEqual(referencedBeadIds('continue bro-l42lx.31.', 'bro-epic'), ['bro-l42lx.31']);
  assert.deepEqual(referencedBeadIds('continue bro-nowzf and bro-l42lx.31', 'bro-epic'), [
    'bro-nowzf',
    'bro-l42lx.31',
  ]);
});

test('referencedBeadIds honors namespace boundaries without a dynamic regex', () => {
  assert.deepEqual(referencedBeadIds('xbro-nowzf bro-nowzf', 'bro-epic'), ['bro-nowzf']);
  assert.deepEqual(referencedBeadIds('other-nowzf', 'bro-epic'), []);
});
