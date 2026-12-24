import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { firstOpenPrForBranchAsync } from './review.ts';
import type { ReviewFacade } from './review.ts';

const facade = (edge: unknown): ReviewFacade =>
  ({
    resolveRepo: () => 'o/r',
    prLink: (_r: string, pr: number) => `https://x/${pr}`,
    currentPr: () => null,
    prsForBranch: () => [],
    prsForBranchAsync: edge,
  }) as unknown as ReviewFacade;

describe('firstOpenPrForBranchAsync sync-throw degradation', () => {
  test('a non-async edge that throws synchronously degrades to undefined, not a rejection', async () => {
    const host = facade((() => {
      throw new Error('sync config failure');
    }) as never);
    assert.equal(await firstOpenPrForBranchAsync(host, 'b'), undefined);
  });

  test('a rejecting async edge degrades to undefined', async () => {
    const host = facade((async () => {
      throw new Error('host unreachable');
    }) as never);
    assert.equal(await firstOpenPrForBranchAsync(host, 'b'), undefined);
  });

  test('an empty verified listing is null, a populated one is the first pr', async () => {
    assert.equal(
      await firstOpenPrForBranchAsync(
        facade(async () => []),
        'b'
      ),
      null
    );
    assert.equal(
      await firstOpenPrForBranchAsync(
        facade(async () => [42, 43]),
        'b'
      ),
      42
    );
  });

  test('a facade without the async edge is unverifiable', async () => {
    assert.equal(await firstOpenPrForBranchAsync(facade(undefined), 'b'), undefined);
    assert.equal(await firstOpenPrForBranchAsync(undefined, 'b'), undefined);
  });
});
