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

export interface DigestGatedFetcher<T> {
  (): Promise<DigestFetchResult<T>>;
  /** Drop the pinned digest/result pair. Needed when evidence outside the
   *  digest (for example scanner annotations) proves the pinned result
   *  stale even though the digest itself did not move. */
  invalidate(): void;
}

export function digestGatedFetcher<T>(
  fullFetch: () => Promise<T>,
  probe: DigestProbe | null
): DigestGatedFetcher<T> {
  if (probe === null) {
    const passthrough: DigestGatedFetcher<T> = async () => ({
      result: await fullFetch(),
      source: 'full' as const,
    });
    passthrough.invalidate = () => undefined;
    return passthrough;
  }
  // One nullable slot instead of parallel reference/last vars — the
  // pairing can never tear, and the quiet-path check stays a single
  // comparison (codescene complex-conditional finding on #1822).
  let pinned: { digest: string; result: T } | null = null;
  const fetcher: DigestGatedFetcher<T> = async () => {
    const digest = await probe();
    if (pinned?.digest === digest) {
      return { result: pinned.result, source: 'cached' as const };
    }
    const result = await fullFetch();
    // A probe that errors or returns garbage must never pin: an empty
    // digest would make every subsequent poll read 'unchanged' and serve
    // stale state forever (amazon-q on #1822). Throwing probes propagate
    // — the waiter's retry semantics already handle a failed poll.
    if (digest !== '') {
      pinned = { digest, result };
    }
    return { result, source: 'full' as const };
  };
  fetcher.invalidate = () => {
    pinned = null;
  };
  return fetcher;
}
