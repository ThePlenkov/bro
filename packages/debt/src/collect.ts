/**
 * Collect unresolved review threads from a merged PR into DebtRecords.
 * The pure classification/conversion pipeline lives in ./core/review.ts;
 * this module is the bro adapter that loads bro's author-policy config and
 * reads thread evidence through the review-host facade.
 */
import type { ReviewFacade, ReviewThread } from '@broject/core';
import type { AuthorPolicy } from './core/model.ts';
import { collectThreads as collectThreadsCore, type CollectPrResult } from './core/review.ts';
import { loadAuthorPolicy } from './store.ts';

export { classifyThread } from './core/review.ts';
export type { CollectPrResult } from './core/review.ts';

/** Bro-facing twin of the pure core pipeline — same evidence and result,
 *  with `AuthorPolicy` either supplied explicitly or loaded from the
 *  effective bro config in `cwd`. */
export function collectThreads(opts: {
  meta: { title: string; url: string; mergedAt: string; mergeSha: string };
  threads: ReviewThread[];
  pr: number;
  runId: string;
  threadAuthor?: string | null;
  cwd?: string;
  config?: AuthorPolicy;
  harvestedAt?: string;
}): CollectPrResult {
  return collectThreadsCore({
    meta: opts.meta,
    threads: opts.threads,
    pr: opts.pr,
    runId: opts.runId,
    config: opts.config ?? loadAuthorPolicy(opts.cwd),
    threadAuthor: opts.threadAuthor ?? null,
    harvestedAt: opts.harvestedAt,
  });
}

export async function collectPr(
  rev: ReviewFacade,
  opts: {
    repo: string;
    pr: number;
    mergedSha?: string;
    runId: string;
    threadAuthor?: string | null;
    cwd?: string;
  }
): Promise<CollectPrResult> {
  const meta = rev.mergedPrInfo({ repo: opts.repo, pr: opts.pr }, opts.mergedSha);
  const harvestedAt = new Date().toISOString();
  const threads = await rev.reviewThreads({ repo: opts.repo, pr: opts.pr });
  return collectThreads({
    ...opts,
    meta: {
      title: meta.title,
      url: meta.url,
      mergedAt: meta.mergedAt ?? meta.closedAt ?? '',
      mergeSha: meta.mergeSha,
    },
    threads,
    harvestedAt,
  });
}
