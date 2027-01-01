import assert from 'node:assert/strict';
import { test } from 'node:test';
import { broCommandSpelling } from './command-spelling.ts';

test('command spelling keeps declared nested commands and drops operands', () => {
  assert.equal(
    broCommandSpelling(['skills', 'distill', 'observe', 'candidate-or-secret']),
    'bro skills distill observe'
  );
  assert.equal(broCommandSpelling(['review', 'act', 'status', '123']), 'bro review act status');
  assert.equal(broCommandSpelling(['act', 'status', 'free-text-secret']), 'bro act status');
  assert.equal(broCommandSpelling(['pipeline', 'accept', 'run-id-secret']), 'bro pipeline accept');
  assert.equal(broCommandSpelling(['pipeline', 'answer', 'run-id-secret']), 'bro pipeline answer');
});

test('command spelling never copies undeclared positional text', () => {
  assert.equal(broCommandSpelling(['plugins', 'secretpos']), 'bro plugins');
  assert.equal(broCommandSpelling(['not-a-command', 'skills']), 'bro');
  assert.equal(broCommandSpelling([]), 'bro');
});
