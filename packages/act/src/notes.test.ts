import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ReviewNote } from '@broject/core';
import {
  applyBotPatterns,
  noteReferencesHead,
  scopeReviewNotes,
  summarizeWatchedNotes,
} from './notes.ts';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';

function note(over: Partial<ReviewNote>): ReviewNote {
  return {
    id: over.id ?? 'n1',
    author: over.author ?? 'kody-ai',
    bot: over.bot ?? true,
    body: over.body ?? 'verdict',
    createdAt: over.createdAt ?? '2026-01-02T00:00:00Z',
    ...(over.updatedAt === undefined ? {} : { updatedAt: over.updatedAt }),
    ...(over.url === undefined ? {} : { url: over.url }),
  };
}

describe('review note head scoping', () => {
  test('keeps post-head and SHA-mentioning notes, drops pre-head notes', () => {
    const scoped = scopeReviewNotes(
      [
        note({ id: 'old', createdAt: '2025-12-31T23:59:59Z' }),
        note({ id: 'new', createdAt: '2026-01-01T00:00:00Z' }),
        note({ id: 'mentions', body: `verdict for ${SHA.slice(0, 7)}`, createdAt: '2020-01-01' }),
      ],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.deepEqual(
      scoped.notes.map(n => n.id),
      ['new', 'mentions']
    );
    assert.equal(scoped.headScoped, true);
  });

  test('an edited pre-head note counts as current-head activity', () => {
    const scoped = scopeReviewNotes(
      [
        note({
          id: 'edited',
          createdAt: '2025-12-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:01Z',
        }),
      ],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.deepEqual(
      scoped.notes.map(n => n.id),
      ['edited']
    );
  });

  test('missing head timing fails open and says the scope is not exact', () => {
    const scoped = scopeReviewNotes([note({ id: 'old', createdAt: '2020-01-01' })], {
      headSha: SHA,
    });
    assert.deepEqual(
      scoped.notes.map(n => n.id),
      ['old']
    );
    assert.equal(scoped.headScoped, false);
  });

  test('full and short head SHA mentions count as explicit head evidence', () => {
    assert.equal(noteReferencesHead(note({ body: `head ${SHA}` }), SHA), true);
    assert.equal(noteReferencesHead(note({ body: `head ${SHA.slice(0, 7)}` }), SHA), true);
    assert.equal(noteReferencesHead(note({ body: 'no sha here' }), SHA), false);
    assert.equal(noteReferencesHead(note({ body: `embedded ${SHA.slice(0, 7)}ffff` }), SHA), false);
  });

  test('an invalid updatedAt falls back to createdAt instead of dropping clock evidence', () => {
    const scoped = scopeReviewNotes(
      [note({ createdAt: '2025-01-01T00:00:00Z', updatedAt: 'not-a-date' })],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.deepEqual(scoped, { notes: [], headScoped: true });
  });
});

describe('watched review notes', () => {
  test('matches blockPattern only on the latest head-scoped note per reviewer', () => {
    const summary = summarizeWatchedNotes(
      [
        note({ id: 'bad-old', body: '2 Not met', createdAt: '2026-01-01T00:00:01Z' }),
        note({ id: 'clean-new', body: '0 Not met — all good', createdAt: '2026-01-01T00:00:02Z' }),
      ],
      [
        {
          author: 'kody-ai',
          mode: 'advisory',
          blockPattern: String.raw`\b[1-9][0-9]*\s+Not met\b`,
        },
      ],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.equal(summary.notesOnHead, 2);
    assert.equal(summary.reviewers[0]?.latest?.id, 'clean-new');
    assert.equal(summary.reviewers[0]?.matched, false);
  });

  test('matches a failure verdict when the newest note carries one', () => {
    const summary = summarizeWatchedNotes(
      [
        note({ id: 'clean-old', body: '0 Not met', createdAt: '2026-01-01T00:00:01Z' }),
        note({ id: 'bad-new', body: '3 Not met', createdAt: '2026-01-01T00:00:02Z' }),
      ],
      [{ author: 'kody-ai', mode: 'gate', blockPattern: String.raw`\b[1-9][0-9]*\s+Not met\b` }],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.equal(summary.reviewers[0]?.matched, true);
  });

  test('invalid blockPattern is explicit configuration evidence', () => {
    const summary = summarizeWatchedNotes(
      [note({})],
      [{ author: 'kody-ai', mode: 'gate', blockPattern: '(' }],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.match(summary.reviewers[0]?.invalidPattern ?? '', /invalid/);
  });

  test('gate mode without blockPattern is explicit unusable configuration', () => {
    const summary = summarizeWatchedNotes([note({})], [{ author: 'kody-ai', mode: 'gate' }], {
      headSha: SHA,
      headCommittedAt: '2026-01-01T00:00:00Z',
    });
    assert.match(summary.reviewers[0]?.invalidPattern ?? '', /requires a blockPattern/);
    assert.equal(summary.reviewers[0]?.matched, false);
  });

  test('custom botPatterns extend host bot detection without hiding notes', () => {
    const notes = applyBotPatterns([note({ author: 'svc-reconciler', bot: false })], ['^svc[.-]']);
    assert.equal(notes[0]?.bot, true);
  });

  test('a catastrophic-backtracking shape still evaluates in linear time', () => {
    const summary = summarizeWatchedNotes(
      [note({ body: `${'a'.repeat(20_000)}!` })],
      [{ author: 'kody-ai', mode: 'gate', blockPattern: '(a+)+$' }],
      { headSha: SHA, headCommittedAt: '2026-01-01T00:00:00Z' }
    );
    assert.equal(summary.reviewers[0]?.matched, false);
  });
});
