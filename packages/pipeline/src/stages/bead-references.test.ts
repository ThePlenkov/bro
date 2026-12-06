import assert from 'node:assert/strict';
import { test } from 'node:test';
import { referencedBeadIds } from './bead-references.ts';

test('referencedBeadIds keeps dotted child beads and strips only sentence punctuation', () => {
  assert.deepEqual(referencedBeadIds({ intent: 'continue bro-l42lx.31.', item: 'bro-epic' }), [
    'bro-l42lx.31',
  ]);
  assert.deepEqual(
    referencedBeadIds({ intent: 'continue bro-nowzf and bro-l42lx.31', item: 'bro-epic' }),
    ['bro-nowzf', 'bro-l42lx.31']
  );
});

test('referencedBeadIds honors namespace boundaries without a dynamic regex', () => {
  assert.deepEqual(referencedBeadIds({ intent: 'xbro-nowzf bro-nowzf', item: 'bro-epic' }), [
    'bro-nowzf',
  ]);
  assert.deepEqual(referencedBeadIds({ intent: 'other-nowzf', item: 'bro-epic' }), []);
});

test('referencedBeadIds consumes a suffix holding the namespace prefix', () => {
  assert.deepEqual(referencedBeadIds({ intent: 'bro-a bro-bro-c', item: 'bro-epic' }), [
    'bro-a',
    'bro-bro-c',
  ]);
  assert.deepEqual(referencedBeadIds({ intent: 'xbro-a bro-', item: 'bro-epic' }), []);
});
