/**
 * observeEvidence ruleset-read semantics (bro-3ski8 review debt):
 * one snapshot fetch feeds both the required contexts and their app
 * pins, a failing specs read degrades only itself, and the pin table
 * stores even a context literally named `__proto__`.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CheckInfo, PrMeta, PrTarget } from '@broject/core';
import { type EvidenceHost, observeEvidence } from './ship-observe.ts';

const REPO = 'acme/widgets';
const MERGE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const target: PrTarget = { repo: REPO, pr: 42 };

const meta = (): PrMeta =>
  ({
    state: 'MERGED',
    isDraft: false,
    url: 'https://example.test/acme/widgets/pull/42',
    headSha: HEAD_SHA,
    headRef: 'work/x',
    baseRef: 'main',
    mergeable: 'UNKNOWN',
    mergeState: 'UNKNOWN',
    mergeSha: MERGE_SHA,
  }) as PrMeta;

const landedGreen: CheckInfo[] = [
  { name: 'ci', state: 'SUCCESS', bucket: 'pass' },
  { name: 'lint', state: 'SUCCESS', bucket: 'pass' },
];

function host(over: Partial<EvidenceHost>): EvidenceHost {
  return {
    prMeta: meta,
    requiredStatusChecks: () => ['ci', 'lint'],
    commitChecks: (repo: string, sha: string): CheckInfo[] => {
      assert.equal(repo, REPO);
      assert.equal(sha, MERGE_SHA);
      return landedGreen;
    },
    ...over,
  } as EvidenceHost;
}

describe('observeEvidence ruleset reads', () => {
  test('a failing specs read degrades itself — direct landed checks still report', () => {
    const rev = host({
      requiredStatusCheckSpecs: () => {
        throw new Error('ruleset detail: boom');
      },
    });
    const { obs } = observeEvidence(rev, target);
    assert.equal(obs.error, undefined);
    assert.deepEqual(
      obs.checks?.map(c => c.name),
      ['ci', 'lint']
    );
    assert.deepEqual(obs.required, ['ci', 'lint']);
    assert.equal(obs.requiredApps, undefined, 'pins absent, evidence intact');
  });

  test('a context literally named __proto__ stores as an own pin key', () => {
    const rev = host({
      requiredCheckSnapshot: () => ({
        contexts: ['__proto__', 'ci'],
        specs: [
          { name: '__proto__', app: '777' },
          { name: 'ci', app: '12345' },
        ],
      }),
    });
    const { obs } = observeEvidence(rev, target);
    const key = '__proto' + '__'; // literal indexing would trip the proto lints — the probe IS the proto key
    assert.equal(Object.hasOwn(obs.requiredApps ?? {}, key), true);
    assert.equal(obs.requiredApps?.[key], '777');
    assert.equal(obs.requiredApps?.ci, '12345');
  });

  test('the snapshot host is read once — no separate contexts/specs fetches', () => {
    let snapshotReads = 0;
    let contextReads = 0;
    let specReads = 0;
    const rev = host({
      requiredCheckSnapshot: () => {
        snapshotReads += 1;
        return {
          contexts: ['ci', 'lint'],
          specs: [{ name: 'ci', app: '12345' }, { name: 'lint' }],
        };
      },
      requiredStatusChecks: () => {
        contextReads += 1;
        return ['ci', 'lint'];
      },
      requiredStatusCheckSpecs: () => {
        specReads += 1;
        return [];
      },
    });
    const { obs } = observeEvidence(rev, target);
    assert.equal(snapshotReads, 1);
    assert.equal(contextReads, 0, 'no separate contexts fetch');
    assert.equal(specReads, 0, 'no separate specs fetch');
    assert.deepEqual(obs.required, ['ci', 'lint']);
    assert.deepEqual({ ...obs.requiredApps }, { ci: '12345' });
  });
});
