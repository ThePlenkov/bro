import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { laneOf, lanesRead, robotsRead } from '../src/lanes.ts';
import { desiredLabel } from '../src/reconcile.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-herdr-lanes-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes one fleet-status doc the way the projector does — the file
 *  name shape only matters for the dir scan (`.json` suffix). */
function doc(common: string, body: Record<string, unknown>): void {
  mkdirSync(join(common, 'bro', 'fleet-status'), { recursive: true });
  writeFileSync(join(common, 'bro', 'fleet-status', 'w1.json'), JSON.stringify(body));
}

describe('robotsRead (bro-2dc)', () => {
  test('an agentOwned doc marks the worktree for the robot', () => {
    const common = tmp();
    doc(common, { worktree: '/repo/.work/bro-x', agentOwned: true });
    const tree = '/repo/.work/bro-x';
    assert.equal(robotsRead(common)[tree], true);
    // the lane stays untouched — agentOwnership is not the acp lane
    assert.equal(laneOf(lanesRead(common), tree), undefined);
  });

  test('a doc without agentOwned marks nothing', () => {
    const common = tmp();
    doc(common, { worktree: '/repo/.work/scratch', lane: undefined });
    assert.deepEqual(robotsRead(common), {});
  });

  test('no fleet-status dir → empty map', () => {
    assert.deepEqual(robotsRead(tmp()), {});
  });
});

describe('desiredLabel (bro-2dc)', () => {
  const tree = (path: string): { path: string } => ({ path });

  test('an agent-owned tree wears the robot without the acp lane', () => {
    const path = '/repo/.work/bro-x';
    assert.equal(desiredLabel(tree(path), undefined, true), `🤖 ${basename(path)}`);
  });

  test('an acp-lane tree keeps the robot', () => {
    const path = '/repo/.work/bro-y';
    assert.equal(desiredLabel(tree(path), 'acp', false), `🤖 ${basename(path)}`);
  });

  test('a plain armed human tree stays gear', () => {
    const path = '/repo/.work/scratch';
    assert.equal(desiredLabel(tree(path), undefined, false), `⚙️ ${basename(path)}`);
  });
});
