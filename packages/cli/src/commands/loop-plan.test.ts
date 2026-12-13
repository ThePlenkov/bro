import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const loopPlanUrl = pathToFileURL(join(repoRoot, 'packages/cli/src/commands/loop-plan.ts')).href;

function runParallelWidth(width: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const source = `
    import { effectiveLoopConfig } from ${JSON.stringify(loopPlanUrl)};
    const cfg = effectiveLoopConfig({ parallel: 1 }, ['--parallel', ${JSON.stringify(width)}]);
    console.log(cfg.parallel);
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', source], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

describe('effectiveLoopConfig — --parallel width validation', () => {
  test('a fractional width is a usage error, never a fleet cap', () => {
    const child = runParallelWidth('2.5');
    assert.equal(child.status, 2);
    assert.match(child.stderr, /invalid parallel width \(must be an integer >= 1\)/);
    assert.equal(child.stderr.includes('2.5'), false);
  });

  test('a positive integer width is accepted verbatim', () => {
    const child = runParallelWidth('2');
    assert.equal(child.status, 0);
    assert.equal(child.stdout.replace(/\x1b\[[0-9;]*m/g, '').trim(), '2');
  });
});
