import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  registerConnector,
  type ReviewFacade,
  testRepoInit,
  unregisterConnector,
} from '@broject/core';
import { defaultGitEdges } from './archive.ts';

describe('archive review-host resolution', () => {
  const writeReviewPin = (repo: string, connector: string): void => {
    writeFileSync(
      join(repo, 'bro.config.json'),
      JSON.stringify({ connectors: { reviews: connector } }),
      'utf8'
    );
  };

  test('openPr resolves the connector pin in each session worktree, never the invoking repo', async () => {
    const repoA = mkdtempSync(join(tmpdir(), 'bro-archive-review-host-a-'));
    const repoB = mkdtempSync(join(tmpdir(), 'bro-archive-review-host-b-'));
    testRepoInit(repoA, 'main');
    testRepoInit(repoB, 'main');
    writeReviewPin(repoA, 'archive-test-reviews-a');
    writeReviewPin(repoB, 'archive-test-reviews-b');
    const facadeFor = (prs: number[]): ReviewFacade =>
      ({
        prsForBranchAsync: async () => prs,
      }) as unknown as ReviewFacade;
    let buildsA = 0;
    registerConnector({
      name: 'archive-test-reviews-a',
      reviews: () => {
        buildsA++;
        return facadeFor([11]);
      },
    });
    registerConnector({
      name: 'archive-test-reviews-b',
      reviews: () => facadeFor([22]),
    });
    try {
      const edges = defaultGitEdges();
      assert.equal(await edges.openPr(repoA, 'feat'), 11);
      assert.equal(await edges.openPr(repoA, 'feat'), 11);
      assert.equal(buildsA, 1, 'same-worktree review host resolution was not cached');
      assert.equal(await edges.openPr(repoB, 'feat'), 22);
    } finally {
      unregisterConnector('archive-test-reviews-a');
      unregisterConnector('archive-test-reviews-b');
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
    }
  });
});
