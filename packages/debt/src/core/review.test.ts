import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyThread, collectThreads, type DebtReviewThread } from './review.ts';
import type { AuthorPolicy } from './model.ts';

const CONFIG: AuthorPolicy = { excluded_authors: [], non_actionable_authors: [] };
const META = {
  title: 'a change',
  url: 'https://github.com/acme/widgets/pull/42',
  mergedAt: '2026-01-02T00:00:00Z',
  mergeSha: 'abc123',
};

function thread(opts: Partial<DebtReviewThread> & { id: string }): DebtReviewThread {
  return {
    resolved: false,
    outdated: false,
    comment: {
      author: 'reviewer-bot',
      bot: true,
      path: 'src/a.ts',
      line: 3,
      body: 'fix this',
      createdAt: '2026-01-01T00:00:00Z',
    },
    ...opts,
  };
}

describe('classifyThread', () => {
  test('excluded authors skip; humans and bots keep ledger-compatible classes', () => {
    assert.deepEqual(
      classifyThread({
        author: 'noise-bot',
        config: { ...CONFIG, excluded_authors: ['noise-bot'] },
      }),
      { priority: 'noise', needs: 'skip', harvest: false }
    );
    assert.deepEqual(classifyThread({ author: 'alice', config: CONFIG }), {
      priority: 'human',
      needs: 'code_change',
      harvest: true,
    });
    assert.deepEqual(classifyThread({ author: 'app actor', bot: true, config: CONFIG }), {
      priority: 'nit',
      needs: 'code_change',
      harvest: true,
    });
  });
});

describe('collectThreads', () => {
  test('meta + threads classify into ledger-compatible records', () => {
    const res = collectThreads({
      meta: META,
      threads: [thread({ id: 'THR_1' })],
      pr: 42,
      runId: 'test',
      config: CONFIG,
      harvestedAt: '2026-01-03T00:00:00Z',
    });
    assert.equal(res.pr, 42);
    assert.equal(res.incoming.length, 1);
    const row = res.incoming[0];
    assert.equal(row?.thread_id, 'THR_1');
    assert.equal(row?.source_pr, 42);
    assert.equal(row?.source_pr_url, META.url);
    assert.equal(row?.harvested_at, '2026-01-03T00:00:00Z');
    assert.equal(row?.area, 'src/a.ts');
  });

  test('resolved threads become terminal-inert notes; outdated and commentless rows skip', () => {
    const res = collectThreads({
      meta: META,
      threads: [
        thread({ id: 'THR_1', resolved: true }),
        thread({ id: 'THR_2', outdated: true }),
        thread({ id: 'THR_3', comment: null }),
        thread({ id: 'THR_4' }),
      ],
      pr: 42,
      runId: 'test',
      config: CONFIG,
    });
    assert.equal(res.incoming.length, 2);
    assert.equal(res.skippedOutdated, 1);
    assert.equal(res.skipped, 1);
    const note = res.incoming.find(r => r.thread_id === 'THR_1');
    assert.equal(note?.status, 'done');
    assert.equal(note?.needs, 'skip');
    assert.equal(note?.kind, 'note');
    const live = res.incoming.find(r => r.thread_id === 'THR_4');
    assert.equal(live?.status, 'open');
  });

  test('threadAuthor filtering preserves the existing substring semantics and counter', () => {
    const res = collectThreads({
      meta: META,
      threads: [
        thread({
          id: 'THR_1',
          comment: { author: 'alice', bot: false, path: 'a.ts', line: 1, body: 'x', createdAt: '' },
        }),
        thread({ id: 'THR_2' }),
      ],
      pr: 42,
      runId: 'test',
      threadAuthor: 'alice',
      config: CONFIG,
    });
    assert.equal(res.incoming.length, 1);
    assert.equal(res.incoming[0]?.author, 'alice');
    assert.equal(res.skippedThreadAuthor, 1);
  });
});
