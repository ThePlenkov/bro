import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandError, usageWriter } from '@broject/core';
import { dispatchFatal } from './dispatch-error.ts';

async function captureExit(run: () => void): Promise<{ code: number; errors: string[] }> {
  const originalExit = process.exit;
  const errors: string[] = [];
  let code = -1;
  let resolveExit!: () => void;
  const exited = new Promise<void>(resolve => {
    resolveExit = resolve;
  });
  const originalWrite = usageWriter.write;
  process.exit = ((value?: number) => {
    code = value ?? 0;
    resolveExit();
  }) as typeof process.exit;
  usageWriter.write = (fd, text) => {
    if (fd === 2) errors.push(text.replace(/\n$/, ''));
  };
  try {
    run();
    await exited;
  } finally {
    process.exit = originalExit;
    usageWriter.write = originalWrite;
  }
  return { code, errors };
}

test('CommandError is presented on stderr and exits with its code', async () => {
  const result = await captureExit(() => dispatchFatal(new CommandError('bad config', 2)));

  assert.equal(result.code, 2);
  assert.deepEqual(result.errors, ['bad config']);
});

test('non-CommandError keeps the existing generic failure behavior', async () => {
  const result = await captureExit(() => dispatchFatal(new Error('unexpected')));

  assert.equal(result.code, 1);
  assert.deepEqual(result.errors, ['unexpected']);
});
