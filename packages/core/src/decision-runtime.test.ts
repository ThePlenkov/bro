import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEmptyLock } from './bro-lock.ts';
import {
  createDecisionPolicyProjection,
  DECISION_POLICY_PROJECTION_KEY,
} from './decision-policy.ts';
import { decisionMetaMeterFromLock, repositoryDecisionShadowLog } from './decision-runtime.ts';
import { decisionShadowLogPath } from './decision-shadow-log.ts';
import { tmpDir } from './testtmp.ts';

const REPO_HASH = '1'.repeat(64);
const TABLE_HASH = '2'.repeat(64);

function withUnsetStateDir<T>(run: () => T): T {
  const previous = process.env.BRO_STATE_DIR;
  delete process.env.BRO_STATE_DIR;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.BRO_STATE_DIR;
    else process.env.BRO_STATE_DIR = previous;
  }
}

test('decisionShadowLogPath uses the repository-common decide state path', () => {
  withUnsetStateDir(() => {
    const dir = tmpDir('bro-shadow-path-');
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    assert.equal(
      decisionShadowLogPath(dir),
      join(dir, '.git', 'bro', 'decide', 'shadow-log.jsonl')
    );
  });
});

test('runtime helpers construct locked policy mechanisms without re-reading config', () => {
  withUnsetStateDir(() => {
    const dir = tmpDir('bro-shadow-runtime-');
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
    lock.projections[DECISION_POLICY_PROJECTION_KEY] = createDecisionPolicyProjection({
      metaBudgetRatio: 0.04,
      shadowLogMaxBytes: 1024 * 1024,
    });
    assert.equal(decisionMetaMeterFromLock(lock).snapshot().capRatio, 0.04);
    const sink = repositoryDecisionShadowLog(dir, lock, { now: () => 0 });
    assert.ok(sink !== null);
    const appended = sink.append({
      eventType: 'hook.preCommand',
      repoStateHash: REPO_HASH,
      tableHash: TABLE_HASH,
      candidates: [
        {
          messageId: 'message',
          pluginId: 'plugin.a',
          severity: 'warn',
          class: 'advisory',
          tokenEstimate: 2,
        },
      ],
      shown: ['message'],
      suppressed: [],
      fallback: null,
    });
    assert.equal(appended.record.seq, 1);
    assert.equal(existsSync(join(dir, '.git', 'bro', 'decide', 'shadow-log.jsonl')), true);
  });
});
