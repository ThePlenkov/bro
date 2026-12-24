import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { openArgs } from './herdr-open.ts';

describe('openArgs (bro-2dc)', () => {
  test('a fresh open labels the workspace with the robot', () => {
    const args = openArgs('/main', '/repo/.work/bro-x', undefined);
    const at = args.indexOf('--label');
    assert.ok(at !== -1, 'a bro-spawned workspace is labeled at open time');
    assert.equal(args[at + 1], '🤖 bro-x');
  });

  test('a nested open rides the parent workspace and keeps the label', () => {
    const args = openArgs('/main', '/repo/.work/bro-x', 'w0');
    assert.ok(args.includes('--workspace'));
    assert.ok(!args.includes('--cwd'));
    const at = args.indexOf('--label');
    assert.equal(args[at + 1], '🤖 bro-x');
  });

  test('the workspace is trusted before the agent starts (bro-8zs, carried through the #1825 merge)', () => {
    const args = openArgs('/main', '/repo/.work/bro-x', undefined);
    const trust = args.indexOf('--trust-repository');
    assert.ok(trust !== -1, 'an untrusted workspace races the prompt delivery and eats it');
    assert.ok(trust < args.indexOf('--label'));
  });

  test('the no-focus flag stays ahead of the label', () => {
    const args = openArgs('/main', '/repo/.work/bro-x', undefined);
    assert.ok(args.indexOf('--no-focus') < args.indexOf('--label'));
  });
});
