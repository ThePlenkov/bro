import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { composeSessionStore } from './session-store.ts';

const roots: string[] = [];
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'bro-session-store-compose-'));
  roots.push(root);
  return root;
};

after(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('composeSessionStore', () => {
  test('jsonl composes to the unchanged legacy path — no facade store', () => {
    assert.deepEqual(composeSessionStore({ backend: 'jsonl' }, tempRoot()), { backend: 'jsonl' });
  });

  test('ahp uses an explicitly configured dir', () => {
    const cwd = tempRoot();
    const composed = composeSessionStore({ backend: 'ahp', dir: 'store' }, cwd);
    assert.equal(composed.backend, 'ahp');
    assert.equal(composed.dir, join(cwd, 'store'));
    assert.ok(composed.store !== undefined);
  });

  test('ahp without dir resolves the shared archive layout', () => {
    const cwd = tempRoot();
    execFileSync('git', ['init', '--quiet'], { cwd });
    const composed = composeSessionStore({ backend: 'ahp' }, cwd);
    assert.match(composed.dir ?? '', /\.git[\\/]bro[\\/]agents$/);
    assert.ok(composed.store !== undefined);
  });

  test('ahp without dir outside git fails loudly', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'bro-session-store-nogit-'));
    roots.push(cwd);
    mkdirSync(join(cwd, 'empty'), { recursive: true });
    assert.throws(
      () => composeSessionStore({ backend: 'ahp' }, join(cwd, 'empty')),
      /requires a git worktree/
    );
  });
});
