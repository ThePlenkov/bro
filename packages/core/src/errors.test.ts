import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandError, isCommandError, normalizeCommandError } from './errors.ts';
import { EXIT } from './exits.ts';

test('CommandError carries its classification and exit contract', () => {
  const cause = new Error('underlying failure');
  const error = new CommandError('invalid config', {
    kind: 'config',
    code: EXIT.error,
    hint: 'check bro.config.json',
    details: { section: 'act' },
    cause,
  });

  assert.equal(error.name, 'CommandError');
  assert.equal(error.code, EXIT.error);
  assert.equal(error.kind, 'config');
  assert.equal(error.classification, 'config');
  assert.equal(error.hint, 'check bro.config.json');
  assert.deepEqual(error.details, { section: 'act' });
  assert.equal(error.cause, cause);
  assert.equal(isCommandError(error), true);
});

test('usage errors default to the usage exit code', () => {
  const error = new CommandError('missing command', { kind: 'usage', usage: 'bro <command>' });
  assert.equal(error.code, EXIT.usage);
  assert.equal(error.usage, 'bro <command>');
});

test('deprecated positional usage errors retain usage classification', () => {
  const error = new CommandError('missing command', EXIT.usage);
  assert.equal(error.kind, 'usage');
  assert.equal(error.classification, 'usage');
});

test('isCommandError recognizes errors from a duplicate package copy', () => {
  assert.equal(isCommandError({ name: 'CommandError', message: 'failed', code: EXIT.error }), true);
  assert.equal(isCommandError(new Error('failed')), false);
});

test('normalization preserves thrown values for diagnostics', () => {
  const cause = 'config missing';
  const error = normalizeCommandError(cause);
  assert.equal(error.message, cause);
  assert.equal(error.cause, cause);
});
