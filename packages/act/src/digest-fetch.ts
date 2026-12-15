/**
 * Digest-gated polling (spec specs/bro-s9oy8): a gate wait's steady-state
 * poll costs ONE cheap host probe instead of the full 5-7-call state
 * fetch. The probe yields an opaque digest string covering every input
 * the gate-pending verdict reads (head sha, PR state, mergeability,
 * review verdict, CI rollup, thread/comment activity via updatedAt).
 * Digest unchanged since the last full fetch → the previous full result
 * is still accurate and is reused verbatim. Digest changed → exactly one
 * full fetch, and the reference digest is re-pinned.
 *
 * Correctness: every gate-relevant transition moves at least one digest
 * input — CI-only transitions move the rollup fields, anything
 * thread/comment/review-shaped bumps updatedAt. A facade without the
 * probe passes straight through to the full fetch (pre-digest behavior).
 */
export interface DigestProbe {
  (): Promise<string>;
}

export interface DigestFetchResult<T> {
  result: T;
  /** 'full' — this poll paid the full fetch; 'cached' — digest unchanged,
   *  the previous full result was reused; exposes the savings to callers
   *  and tests without peeking inside. */
  source: 'full' | 'cached';
}

export function digestGatedFetcher<T>(
  fullFetch: () => Promise<T>,
  probe: DigestProbe | null
): () => Promise<DigestFetchResult<T>> {
  if (probe === null) {
    return async () => ({ result: await fullFetch(), source: 'full' });
  }
  let reference: string | null = null;
  let last: T | null = null;
  return async () => {
    const digest = await probe();
    if (reference !== null && digest === reference && last !== null) {
      return { result: last, source: 'cached' };
    }
    const result = await fullFetch();
    last = result;
    reference = digest;
    return { result, source: 'full' };
  };
}
