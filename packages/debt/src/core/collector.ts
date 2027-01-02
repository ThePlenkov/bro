/**
 * Transport-neutral collector contracts and pure ledger helpers. Scanner
 * credentials, config-file discovery, and bro command wiring belong to
 * consumers; this surface is the stable shape a debt feed produces.
 */
import type { DebtPriority, DebtRecord } from './model.ts';
import { bodyPreview, deriveArea, fingerprint } from './text.ts';

export interface DebtCollectorContext {
  repo: string;
  runId: string;
  harvestedAt: string;
  /** Checkout root for collectors that read repository-local files. */
  dir?: string;
  /** Per-source configuration bags, keyed by source name. Validation of
   *  each bag belongs to that source's collector. */
  sourceConfig?: Record<string, Record<string, unknown>>;
}

export type DebtCollectFn<Ctx extends DebtCollectorContext = DebtCollectorContext> = (
  ctx: Ctx,
  staleDays: number
) => DebtRecord[];

/** One record a PR-decorating source dropped plus the open row that
 *  covers it. */
export interface DedupeDupe {
  record: DebtRecord;
  coveredBy: string;
}

export interface DebtDedupeResult {
  kept: DebtRecord[];
  duped: DedupeDupe[];
}

export type DebtDedupeFn = (records: DebtRecord[], existing: DebtRecord[]) => DebtDedupeResult;

/** Object-shaped collector contract for embedders that want metadata and
 *  collection/dedupe behavior behind one stable name. */
export interface DebtCollector<Ctx extends DebtCollectorContext = DebtCollectorContext> {
  name: string;
  collect: DebtCollectFn<Ctx>;
  dedupe?: DebtDedupeFn;
}

/** Build one ledger-compatible row for a non-review-thread feed. The
 *  field mapping is the same one @broject/debt has always used: alerts
 *  have no source PR, so provenance rides `source`, `thread_id`, and
 *  timestamps rather than inventing a pull-request number. */
export function baseDebtRecord(
  ctx: DebtCollectorContext,
  opts: {
    threadId: string;
    url: string;
    priority: DebtPriority;
    path: string;
    line?: number | null;
    author: string;
    body: string;
    createdAt: string;
    source: string;
  }
): DebtRecord {
  return {
    thread_id: opts.threadId,
    thread_url: opts.url,
    status: 'open',
    priority: opts.priority,
    needs: 'code_change',
    source_pr: 0,
    source_pr_url: '',
    source_pr_title: opts.source,
    merged_at: opts.createdAt,
    merged_sha: '',
    path: opts.path,
    line: opts.line ?? null,
    author: opts.author,
    body: opts.body,
    body_preview: bodyPreview(opts.body),
    fingerprint: fingerprint({ body: opts.body, path: opts.path }),
    area: deriveArea(opts.path),
    harvested_at: ctx.harvestedAt,
    harvest_run_id: ctx.runId,
    times_seen: 1,
    fix_pr: null,
    fixed_at: null,
    notes: null,
    source: opts.source,
  };
}

/** Review-thread dedupe shared by sources whose services decorate PRs.
 *  A fresh record is dropped when an OPEN review-thread row covers it
 *  per the source-specific `covers` predicate. */
export function dedupeByThreads(
  records: DebtRecord[],
  existing: DebtRecord[],
  covers: (rec: DebtRecord, thread: DebtRecord) => boolean
): DebtDedupeResult {
  const threads = existing.filter(
    r => r.status === 'open' && (r.source === undefined || r.source === 'review-threads')
  );
  const kept: DebtRecord[] = [];
  const duped: DedupeDupe[] = [];
  for (const rec of records) {
    const cover = threads.find(t => covers(rec, t));
    if (cover === undefined) {
      kept.push(rec);
    } else {
      duped.push({ record: rec, coveredBy: cover.thread_id });
    }
  }
  return { kept, duped };
}

/** Open server-side findings absent from a complete fresh snapshot have
 *  resolved upstream. `inScope` constrains which existing rows the sweep
 *  may close so a partial/import-scoped snapshot cannot retire rows it
 *  did not re-read. */
export function resolvedThreadIds(
  existing: DebtRecord[],
  source: string,
  fresh: DebtRecord[],
  inScope?: (row: DebtRecord) => boolean
): string[] {
  const live = new Set(fresh.map(r => r.thread_id));
  return existing
    .filter(
      r =>
        r.source === source &&
        r.status === 'open' &&
        !live.has(r.thread_id) &&
        (inScope === undefined || inScope(r))
    )
    .map(r => r.thread_id);
}
