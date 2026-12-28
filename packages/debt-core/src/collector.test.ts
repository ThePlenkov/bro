import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { baseDebtRecord, dedupeByThreads, resolvedThreadIds } from './collector.ts';
import type { DebtRecord } from './model.ts';

const CTX = { repo: 'acme/widgets', runId: 'run', harvestedAt: '2026-01-03T00:00:00Z' };

function row(threadId: string, source?: string, status: DebtRecord['status'] = 'open'): DebtRecord {
  return {
    ...baseDebtRecord(CTX, {
      threadId,
      url: '',
      priority: 'scan',
      path: 'src/a.ts',
      author: 'scanner',
      body: `finding ${threadId}`,
      createdAt: CTX.harvestedAt,
      source: source ?? 'scanner',
    }),
    status,
    ...(source === undefined ? { source: undefined } : {}),
  };
}

describe('baseDebtRecord', () => {
  test('produces the ledger-compatible non-review-thread shape', () => {
    const rec = baseDebtRecord(CTX, {
      threadId: 'scanner:1',
      url: 'https://example.test/finding/1',
      priority: 'blocking',
      path: 'src/a.ts',
      line: 7,
      author: 'scanner',
      body: 'fix the finding',
      createdAt: '2026-01-02T00:00:00Z',
      source: 'scanner',
    });
    assert.equal(rec.status, 'open');
    assert.equal(rec.source_pr, 0);
    assert.equal(rec.source_pr_title, 'scanner');
    assert.equal(rec.merged_at, '2026-01-02T00:00:00Z');
    assert.equal(rec.line, 7);
    assert.equal(rec.source, 'scanner');
    assert.equal(rec.body_preview, 'fix the finding');
    assert.equal(rec.area, 'src/a.ts');
  });
});

describe('dedupeByThreads', () => {
  test('drops records covered by open review-thread rows only', () => {
    const review = row('THR_1', undefined);
    const scannerDone = row('scanner:done', 'scanner', 'done');
    const fresh = row('scanner:1', 'scanner');
    const res = dedupeByThreads(
      [fresh],
      [review, scannerDone],
      (rec, thread) => rec.path === thread.path
    );
    assert.equal(res.kept.length, 0);
    assert.equal(res.duped[0]?.coveredBy, 'THR_1');
  });
});

describe('resolvedThreadIds', () => {
  test('returns open source rows absent from the fresh complete snapshot', () => {
    const existing = [
      row('scanner:old', 'scanner'),
      row('scanner:live', 'scanner'),
      row('scanner:done', 'scanner', 'done'),
      row('other:old', 'other'),
    ];
    const fresh = [row('scanner:live', 'scanner')];
    assert.deepEqual(resolvedThreadIds(existing, 'scanner', fresh), ['scanner:old']);
  });

  test('inScope prevents a partial sweep from closing outside rows', () => {
    const existing = [row('scanner:in', 'scanner'), row('scanner:out', 'scanner')];
    const ids = resolvedThreadIds(existing, 'scanner', [], r => r.thread_id === 'scanner:in');
    assert.deepEqual(ids, ['scanner:in']);
  });
});
