import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandError, usageWriter } from '@broject/core';
import { dispatchFatal } from './dispatch-error.ts';

function captureExit(run: () => void): { code: number; errors: string[] } {
  const originalExit = process.exit;
  const errors: string[] = [];
  let code = -1;
  const originalWrite = usageWriter.write;
  process.exit = ((value?: number) => {
    code = value ?? 0;
    throw new Error('exit intercepted');
  }) as typeof process.exit;
  usageWriter.write = (fd, text) => {
    if (fd === 2) errors.push(text.replace(/\n$/, ''));
  };
  try {
    assert.throws(run, /exit intercepted/);
  } finally {
    process.exit = originalExit;
    usageWriter.write = originalWrite;
  }
  return { code, errors };
}

test('CommandError is presented on stderr and exits with its code', () => {
  const result = captureExit(() => dispatchFatal(new CommandError('bad config', 2)));

  assert.equal(result.code, 2);
  assert.deepEqual(result.errors, ['bad config']);
});

test('non-CommandError keeps the existing generic failure behavior', () => {
  const result = captureExit(() => dispatchFatal(new Error('unexpected')));

  assert.equal(result.code, 1);
  assert.deepEqual(result.errors, ['unexpected']);
});
