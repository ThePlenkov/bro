import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withAgentRegistryLock } from '@broject/core';
import { deferLessonCapture } from './core.ts';

test('lesson capture yields past the registry lock before running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-lock-yield-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const events: string[] = [];
  const setImmediateOriginal = globalThis.setImmediate;
  globalThis.setImmediate = ((callback: () => void) => {
    events.push('scheduled-immediate');
    return setImmediateOriginal(callback);
  }) as typeof setImmediate;
  try {
    withAgentRegistryLock(dir, () => {
      deferLessonCapture(dir, 'fixture-step', () => {
        events.push('capture');
      });
      queueMicrotask(() => events.push('microtask'));
      events.push('locked');
    });
    events.push('released');

    await new Promise<void>(resolve => setImmediateOriginal(resolve));

    assert.deepEqual(events, [
      'scheduled-immediate',
      'locked',
      'released',
      'microtask',
      'capture',
    ]);
  } finally {
    globalThis.setImmediate = setImmediateOriginal;
    rmSync(dir, { recursive: true, force: true });
  }
});
