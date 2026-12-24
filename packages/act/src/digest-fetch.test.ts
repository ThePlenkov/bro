import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestGatedFetcher } from './digest-fetch.ts';

test('quiet polls cost one probe each — full fetch happens once', async () => {
  let fullCalls = 0;
  let probeCalls = 0;
  const fetcher = digestGatedFetcher(
    async () => {
      fullCalls += 1;
      return { n: fullCalls };
    },
    async () => {
      probeCalls += 1;
      return 'digest-1';
    }
  );
  const first = await fetcher();
  assert.equal(first.source, 'full');
  for (let i = 0; i < 20; i++) {
    const r = await fetcher();
    assert.equal(r.source, 'cached');
    assert.equal(r.result.n, 1, 'the first full result is reused verbatim');
  }
  // 21 polls: 21 probes, exactly ONE full fetch — the pre-digest cost
  // would have been 21 full fetches (each 5-7 gh calls in production).
  assert.equal(probeCalls, 21);
  assert.equal(fullCalls, 1);
});

test('a digest change triggers exactly one full refetch, then re-pins', async () => {
  let fullCalls = 0;
  let digest = 'd1';
  const fetcher = digestGatedFetcher(
    async () => {
      fullCalls += 1;
      return { n: fullCalls };
    },
    async () => digest
  );
  await fetcher(); // full #1, pins d1
  await fetcher(); // cached
  digest = 'd2'; // gate-relevant activity (CI settled, comment, …)
  const moved = await fetcher();
  assert.equal(moved.source, 'full');
  assert.equal(moved.result.n, 2);
  const quiet = await fetcher();
  assert.equal(quiet.source, 'cached');
  assert.equal(fullCalls, 2);
});

test('a facade without the probe passes through — pre-digest behavior', async () => {
  let fullCalls = 0;
  const fetcher = digestGatedFetcher(async () => {
    fullCalls += 1;
    return { n: fullCalls };
  }, null);
  await fetcher();
  await fetcher();
  assert.equal(fullCalls, 2, 'no probe → every poll pays the full fetch, unchanged semantics');
});

test('the reference digest is pinned per fetch — interleaved activity never serves stale state', async () => {
  let fullCalls = 0;
  let digest = 'a';
  const fetcher = digestGatedFetcher(
    async () => {
      fullCalls += 1;
      return { n: fullCalls };
    },
    async () => digest
  );
  await fetcher(); // pins 'a'
  digest = 'b';
  await fetcher(); // full #2, pins 'b'
  digest = 'c';
  await fetcher(); // full #3, pins 'c'
  assert.equal(fullCalls, 3);
  const r = await fetcher();
  assert.equal(r.source, 'cached');
  assert.equal(r.result.n, 3, 'the LATEST full result is what quiet polls serve');
});

test('an empty digest never pins — a broken probe cannot freeze the waiter on stale state', async () => {
  let fullCalls = 0;
  const fetcher = digestGatedFetcher(
    async () => {
      fullCalls += 1;
      return { n: fullCalls };
    },
    async () => '' // broken/undefined-coerced probe (amazon-q #1822)
  );
  await fetcher();
  await fetcher();
  assert.equal(fullCalls, 2, 'every poll pays the full fetch — never a false unchanged verdict');
});

test('invalidate drops the pin even when the digest itself never moved', async () => {
  let fullCalls = 0;
  const fetcher = digestGatedFetcher(
    async () => {
      fullCalls += 1;
      return { n: fullCalls };
    },
    async () => 'same-digest'
  );
  await fetcher();
  const cached = await fetcher();
  assert.equal(cached.source, 'cached');
  fetcher.invalidate();
  const fresh = await fetcher();
  assert.equal(fresh.source, 'full');
  assert.equal(fresh.result.n, 2);
  assert.equal(fullCalls, 2);
});

test('a throwing probe propagates — the poll fails loud, never silently caches', async () => {
  let fullCalls = 0;
  const fetcher = digestGatedFetcher(
    async () => {
      fullCalls += 1;
      return { n: fullCalls };
    },
    async () => {
      throw new Error('probe broke');
    }
  );
  await assert.rejects(() => fetcher(), /probe broke/);
  assert.equal(fullCalls, 0, 'no fetch pinned against an unknown digest');
});
