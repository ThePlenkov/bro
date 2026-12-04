/**
 * push guards — `ship.prePush` (specs/BRO-21-ship.spec.md §Push
 * guards, slice S6, R7): ordered, stop at the first red, bypass
 * refused.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  bypasses,
  checkGuardCommands,
  guardFixNotes,
  outputTail,
  PushGuardError,
  type RunCommand,
  runPushGuards,
} from './push-guard.ts';

const runner = (codes: Record<string, number>) => {
  const calls: Array<[string, string]> = [];
  const run: RunCommand = (cmd, cwd) => {
    calls.push([cmd, cwd]);
    return { code: codes[cmd] ?? 0, output: `out of ${cmd}` };
  };
  return { run, calls };
};

describe('push guards (BRO-21 S6, R7)', () => {
  test('all green → green; every command ran in order in the worktree', async () => {
    const r = runner({});
    const out = await runPushGuards({
      commands: ['npm run lint', 'npm run check:sast'],
      cwd: '/wt',
      run: r.run,
    });
    assert.deepEqual(out, { status: 'green', ran: ['npm run lint', 'npm run check:sast'] });
    assert.deepEqual(r.calls, [
      ['npm run lint', '/wt'],
      ['npm run check:sast', '/wt'],
    ]);
  });

  test('the first red stops the list and names the command', async () => {
    const r = runner({ 'npm run check:sast': 2 });
    const out = await runPushGuards({
      commands: ['npm run check:sast', 'npm test'],
      cwd: '/wt',
      run: r.run,
    });
    assert.equal(out.status, 'red');
    assert.deepEqual(
      r.calls.map(c => c[0]),
      ['npm run check:sast']
    );
    if (out.status === 'red') {
      assert.deepEqual(out.red, {
        command: 'npm run check:sast',
        code: 2,
        tail: 'out of npm run check:sast',
      });
      const notes = guardFixNotes(out.red);
      assert.match(notes, /npm run check:sast/);
      assert.match(notes, /--no-verify is forbidden/);
    }
  });

  test('a seam throw propagates — an unrunnable guard is not green', async () => {
    const run: RunCommand = () => {
      throw new Error('spawn ENOENT');
    };
    await assert.rejects(runPushGuards({ commands: ['x'], cwd: '/wt', run }), /ENOENT/);
  });

  test('bypass flags are refused in config and at run time', async () => {
    assert.equal(bypasses('git push --no-verify'), true);
    assert.equal(bypasses('npm run verify'), false);
    assert.throws(() => checkGuardCommands(['git commit --no-verify']), PushGuardError);
    await assert.rejects(
      runPushGuards({ commands: ['git push --no-verify'], cwd: '/wt', run: runner({}).run }),
      PushGuardError
    );
  });

  test('config validation fails loud on a malformed list', () => {
    assert.deepEqual(checkGuardCommands(undefined), []);
    assert.deepEqual(checkGuardCommands([' npm test ']), ['npm test']);
    assert.throws(() => checkGuardCommands('npm test'), /array/);
    assert.throws(() => checkGuardCommands(['']), /prePush\[0\]/);
    assert.throws(() => checkGuardCommands([3]), /prePush\[0\]/);
    // the error names the offending entry's own position, not the first
    assert.throws(() => checkGuardCommands(['npm test', '']), /prePush\[1\]/);
    assert.throws(() => checkGuardCommands(['a', 'b', 'git push --no-verify']), /prePush\[2\]/);
  });

  test('the output tail is bounded', () => {
    assert.equal(outputTail('abc\n'), 'abc');
    assert.equal(outputTail('abcdef', 3), '…def');
  });
});
