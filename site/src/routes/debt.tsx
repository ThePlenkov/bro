import { useEffect, useMemo, useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import css from '../styles.css?url';

export const Route = createFileRoute('/debt')({
  head: () => ({ links: [{ rel: 'stylesheet', href: css }] }),
  component: DebtDashboard,
});

const GITHUB = 'https://github.com/ThePlenkov/bro';
const BASE_URL = import.meta.env.BASE_URL;
const DOCS = `${BASE_URL}docs`;

// bro keeps its own review-debt ledger on refs/bro/data — a data ref, not
// a branch, so it never shows up in MR diffs. The page resolves the ref
// tip through the git API, then reads the artifacts by sha off
// raw.githubusercontent (which serves any commit, not just heads).
const REF_API = 'https://api.github.com/repos/ThePlenkov/bro/git/ref/bro/data';
const TREE_API = 'https://api.github.com/repos/ThePlenkov/bro/git/trees';
const RAW = 'https://raw.githubusercontent.com/ThePlenkov/bro';
const SUMMARY_PATH = '.agents/review-debt/debt-summary.json';
const LEDGER_PATH = '.agents/review-debt/ledger.jsonl';
const HARVEST_PREFIX = '.agents/review-debt/harvests/';
// harvests/ holds one .jsonl per collect run — filenames sort by time;
// only the newest few are needed for the recent-findings table
const HARVEST_FETCH = 10;
const SNAPSHOT_KEY = 'bro:debt:snapshot:v1';

interface Summary {
  generated_at: string;
  open_count: number;
  by_area: Record<string, number>;
  by_author: Record<string, number>;
  duplicate_fingerprints: Array<{ fingerprint: string; count: number; prs: number[] }>;
  oldest_open: string | null;
}

interface Row {
  thread_id: string;
  status: string;
  fix_pr: number | null;
  fixed_at: string | null;
  notes: string | null;
}

/** A harvested review finding — these land before any status verdict,
 *  so the dashboard needs them beyond the ledger's status overlay. */
interface Finding {
  thread_id: string;
  thread_url?: string;
  status: string;
  priority?: string;
  source_pr: number;
  source_pr_title?: string;
  path?: string;
  line?: number | null;
  author?: string;
  body_preview?: string;
  area?: string;
  fingerprint?: string;
  harvested_at?: string;
}

interface Data {
  summary: Summary;
  rows: Row[];
  findings: Finding[];
}

interface CachedSnapshot {
  fetched_at: string;
  sha: string;
  summary: Summary;
  rows: Row[];
  findings: Finding[];
}

type LoadError =
  | {
      kind: 'rate_limited';
      status: number;
      retryAfter?: string | null;
      reset?: string | null;
      message: string;
    }
  | { kind: 'ref_missing'; message: string }
  | { kind: 'summary_failed'; message: string }
  | { kind: 'unknown'; message: string };

type CacheReason = 'rate_limited' | 'ref_missing' | 'summary_failed' | 'network' | 'unknown' | null;

function isRateLimitedStatus(status: number, res?: Response, body?: string) {
  if (status === 429) return true;
  if (status === 403) {
    const remaining = res?.headers.get('x-ratelimit-remaining');
    if (remaining === '0') return true;
    if (body && /rate limit/i.test(body)) return true;
    return false;
  }
  return false;
}

function getRateLimitHeaders(res: Response) {
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  const retryAfter = res.headers.get('retry-after');
  return { remaining, reset, retryAfter };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The cache fallback is one shape — build it once. */
function cacheHit(cached: CachedSnapshot, cacheReason: CacheReason) {
  return {
    data: { summary: cached.summary, rows: cached.rows, findings: cached.findings },
    source: 'cache' as const,
    fetchedAt: cached.fetched_at,
    sha: cached.sha,
    cacheReason,
  };
}

function readSnapshot(): CachedSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !isPlainObject(parsed) ||
      typeof parsed.fetched_at !== 'string' ||
      typeof parsed.sha !== 'string' ||
      !isPlainObject(parsed.summary)
    ) {
      return null;
    }
    const summary = parsed.summary;
    if (
      typeof summary.generated_at !== 'string' ||
      typeof summary.open_count !== 'number' ||
      !Number.isFinite(summary.open_count) ||
      !isPlainObject(summary.by_area) ||
      !isPlainObject(summary.by_author) ||
      !Array.isArray(summary.duplicate_fingerprints) ||
      summary.duplicate_fingerprints.some(
        (d: unknown) =>
          !isPlainObject(d) ||
          typeof (d as any).fingerprint !== 'string' ||
          typeof (d as any).count !== 'number' ||
          !Number.isFinite((d as any).count) ||
          !Array.isArray((d as any).prs) ||
          (d as any).prs.some((pr: unknown) => typeof pr !== 'number' || !Number.isFinite(pr))
      ) ||
      Object.values(summary.by_area as Record<string, unknown>).some(
        v => typeof v !== 'number' || !Number.isFinite(v)
      ) ||
      Object.values(summary.by_author as Record<string, unknown>).some(
        v => typeof v !== 'number' || !Number.isFinite(v)
      )
    ) {
      return null;
    }
    if (summary.oldest_open !== null && typeof summary.oldest_open !== 'string') {
      return null;
    }
    if (
      !Array.isArray(parsed.rows) ||
      parsed.rows.some((r: unknown) => {
        if (!isPlainObject(r)) return true;
        if (typeof (r as Row).thread_id !== 'string' || typeof (r as Row).status !== 'string')
          return true;
        if (
          (r as Row).fix_pr !== null &&
          (typeof (r as Row).fix_pr !== 'number' || !Number.isFinite((r as Row).fix_pr))
        )
          return true;
        if ((r as Row).fixed_at !== null && typeof (r as Row).fixed_at !== 'string') return true;
        if ((r as Row).notes !== null && typeof (r as Row).notes !== 'string') return true;
        return false;
      }) ||
      !Array.isArray(parsed.findings) ||
      parsed.findings.some((f: unknown) => {
        if (!isPlainObject(f)) return true;
        if (
          typeof (f as Finding).thread_id !== 'string' ||
          typeof (f as Finding).status !== 'string'
        )
          return true;
        if (
          typeof (f as Finding).source_pr !== 'number' ||
          !Number.isFinite((f as Finding).source_pr)
        )
          return true;
        if (
          (f as Finding).thread_url !== undefined &&
          typeof (f as Finding).thread_url !== 'string'
        )
          return true;
        if ((f as Finding).priority !== undefined && typeof (f as Finding).priority !== 'string')
          return true;
        if (
          (f as Finding).source_pr_title !== undefined &&
          typeof (f as Finding).source_pr_title !== 'string'
        )
          return true;
        if ((f as Finding).path !== undefined && typeof (f as Finding).path !== 'string')
          return true;
        if (
          (f as Finding).line !== undefined &&
          (f as Finding).line !== null &&
          (typeof (f as Finding).line !== 'number' || !Number.isFinite((f as Finding).line))
        )
          return true;
        if ((f as Finding).author !== undefined && typeof (f as Finding).author !== 'string')
          return true;
        if (
          (f as Finding).body_preview !== undefined &&
          typeof (f as Finding).body_preview !== 'string'
        )
          return true;
        if ((f as Finding).area !== undefined && typeof (f as Finding).area !== 'string')
          return true;
        if (
          (f as Finding).fingerprint !== undefined &&
          typeof (f as Finding).fingerprint !== 'string'
        )
          return true;
        if (
          (f as Finding).harvested_at !== undefined &&
          typeof (f as Finding).harvested_at !== 'string'
        )
          return true;
        return false;
      })
    ) {
      return null;
    }
    return {
      fetched_at: parsed.fetched_at,
      sha: parsed.sha,
      summary: summary as Summary,
      rows: parsed.rows as Row[],
      findings: parsed.findings as Finding[],
    };
  } catch {
    return null;
  }
}

function writeSnapshot(snapshot: CachedSnapshot) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // ignore quota/errors
  }
}

function formatAge(iso: string): string {
  try {
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return 'unknown age';
    const diffMs = Date.now() - ts;
    if (diffMs < 0) return 'just now';
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    const date = new Date(ts);
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return 'unknown age';
  }
}

function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return iso;
  }
}

function parseJsonl<T>(text: string): T[] {
  return text
    .split('\n')
    .filter(l => l.trim() !== '')
    .flatMap(l => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return []; // a malformed line drops that row, not the page
      }
    });
}

/** Newest harvest files under <sha> — the trees API lists paths, raw
 *  serves the content by sha (one repo, one dashboard: a handful of GETs). */
/** Harvest filenames are collector-generated: a UTC timestamp plus
 *  sanitized run-id segments, one flat filename under the fixed prefix
 *  (see harvestFilename in packages/debt/src/store.ts). The tree API
 *  answer is repo content — a hostile ref writer can plant `..` or
 *  separator-bearing names, so only the strict flat-filename shape is a
 *  harvest; anything else never reaches the raw-content URL. */
const HARVEST_PATH_RE = /^\.agents\/review-debt\/harvests\/[A-Za-z0-9._-]{1,128}\.jsonl$/;
/** The snapshot ref is either a commit sha or the published mirror branch —
 *  both shapes are fixed before any URL is built. */
const SNAPSHOT_REF_RE = /^(?:bro-data|[0-9a-f]{40})$/;

const isHarvestBlob = (e: { path: string; type: string }) =>
  e.type === 'blob' && HARVEST_PATH_RE.test(e.path);

function assertValidSnapshotRef(sha: string): void {
  if (!SNAPSHOT_REF_RE.test(sha)) {
    throw {
      kind: 'unknown',
      message: 'snapshot ref failed validation — refusing to build harvest URLs',
    } satisfies LoadError;
  }
}

/** Validate-then-combine: the tree answer is repo content, so the path is
 *  re-gated on the strict collector shape at the URL boundary itself, joined
 *  with the validated ref into one relative path against the fixed raw host.
 *  Per-segment encoding is the second barrier — a future regex regression
 *  still cannot smuggle separators or traversal into the fetch URL. */
function fetchHarvestText(sha: string, p: string): Promise<string> {
  if (!HARVEST_PATH_RE.test(p)) return Promise.resolve('');
  const rel = `${sha}/${p.split('/').map(encodeURIComponent).join('/')}`;
  // a non-OK harvest response is a harvest failure, not empty content —
  // resolving to '' here would overwrite the snapshot with partial data
  return fetch(`${RAW}/${rel}`).then(r => {
    if (!r.ok) {
      throw {
        kind: 'unknown',
        message: `harvest fetch failed (HTTP ${r.status})`,
      } satisfies LoadError;
    }
    return r.text();
  });
}

async function fetchHarvests(sha: string): Promise<Finding[]> {
  assertValidSnapshotRef(sha);
  const treeRes = await fetch(`${TREE_API}/${sha}?recursive=1`, {
    signal: AbortSignal.timeout(15_000),
  });
  await throwIfRateLimited(treeRes);
  if (!treeRes.ok) {
    throw {
      kind: 'unknown',
      message: `harvest tree fetch failed (HTTP ${treeRes.status})`,
    } satisfies LoadError;
  }
  const tree = (await treeRes.json()) as { tree?: Array<{ path: string; type: string }> };
  const paths = (tree.tree ?? [])
    .filter(isHarvestBlob)
    .map(e => e.path)
    .sort((a, b) => a.localeCompare(b))
    .slice(-HARVEST_FETCH);
  const texts = await Promise.all(paths.map(p => fetchHarvestText(sha, p)));
  return texts.flatMap(t => parseJsonl<Finding>(t));
}

async function resolveApiSnapshotSha(): Promise<string> {
  const refRes = await fetch(REF_API, { signal: AbortSignal.timeout(15_000) });
  await throwIfRateLimited(refRes);
  if (!refRes.ok) {
    throw {
      kind: refRes.status === 404 ? 'ref_missing' : 'unknown',
      message:
        refRes.status === 404
          ? 'data ref not found — the review-debt snapshot may not be published yet.'
          : `Failed to resolve bro/data ref (HTTP ${refRes.status}).`,
    } satisfies LoadError;
  }
  const refJson = (await refRes.json()) as { object?: { sha?: string } };
  if (!refJson.object?.sha) {
    throw { kind: 'ref_missing', message: 'data ref not found' } satisfies LoadError;
  }
  // The ref tip becomes every artifact URL — it must validate before any use.
  assertValidSnapshotRef(refJson.object.sha);
  return refJson.object.sha;
}

async function throwIfRateLimited(res: Response): Promise<void> {
  const body = await res
    .clone()
    .text()
    .catch(() => '');
  if (!isRateLimitedStatus(res.status, res, body)) return;
  const { retryAfter, reset } = getRateLimitHeaders(res);
  const resetMsg = reset ? ` reset at ${new Date(parseInt(reset, 10) * 1000).toISOString()}.` : '';
  throw {
    kind: 'rate_limited',
    status: res.status,
    retryAfter,
    reset,
    message: retryAfter
      ? `GitHub API rate limit reached (HTTP ${res.status}); retry after ${retryAfter}s.`
      : `GitHub API rate limit reached (HTTP ${res.status})${resetMsg}`,
  } satisfies LoadError;
}

async function resolveSnapshotSha(): Promise<string> {
  // The sync command mirrors refs/bro/data to a branch. Raw content is
  // unauthenticated and cacheable, so the normal dashboard path never spends
  // the browser's shared GitHub REST quota.
  const branch = await fetch(`${RAW}/bro-data/${SUMMARY_PATH}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (branch.ok) return 'bro-data';
  const branchBody = await branch
    .clone()
    .text()
    .catch(() => '');
  if (isRateLimitedStatus(branch.status, branch, branchBody)) {
    throw {
      kind: 'rate_limited',
      status: branch.status,
      ...getRateLimitHeaders(branch),
      message: `GitHub raw snapshot unavailable (HTTP ${branch.status}); retry later.`,
    } satisfies LoadError;
  }
  if (branch.status !== 404) {
    throw {
      kind: 'summary_failed',
      message: `snapshot branch unavailable (HTTP ${branch.status})`,
    } satisfies LoadError;
  }
  return resolveApiSnapshotSha();
}

async function load(): Promise<{
  data: Data;
  source: 'live' | 'cache';
  fetchedAt: string;
  sha?: string;
  cacheReason?: CacheReason;
}> {
  let sha: string;
  try {
    sha = await resolveSnapshotSha();
  } catch (err) {
    const cached = readSnapshot();
    if (cached) {
      return cacheHit(cached, (err as { kind?: CacheReason }).kind ?? 'network');
    }
    throw err;
  }

  try {
    const [summaryRes, ledgerRes, findingsRes] = await Promise.allSettled([
      fetch(`${RAW}/${sha}/${SUMMARY_PATH}`).then(r => {
        if (!r.ok)
          throw {
            kind: 'summary_failed',
            message: `summary fetch failed (HTTP ${r.status})`,
          } satisfies LoadError;
        return r.json() as Promise<Summary>;
      }),
      // the status overlay is optional — a fresh ledger may not exist yet;
      // a 404 means "no rows", not a broken dashboard. Transient failures
      // must fall back to cache rather than overwriting it with empty rows.
      fetch(`${RAW}/${sha}/${LEDGER_PATH}`).then(r => {
        if (r.ok) return r.text();
        if (r.status === 404) return '';
        throw {
          kind: 'unknown',
          message: `ledger fetch failed (HTTP ${r.status})`,
        } satisfies LoadError;
      }),
      fetchHarvests(sha)
        .then(f => ({ findings: f, ok: true }))
        .catch(() => ({ findings: [] as Finding[], ok: false })), // harvests missing ≠ broken dashboard
    ]);

    if (summaryRes.status !== 'fulfilled') {
      const err = summaryRes.reason;
      if ((err as { kind?: string } | null)?.kind) {
        const cached = readSnapshot();
        if (cached) {
          return cacheHit(cached, (err as LoadError).kind);
        }
        throw err;
      }
      throw err;
    }

    if (ledgerRes.status !== 'fulfilled') {
      const err = ledgerRes.reason;
      if ((err as { kind?: string } | null)?.kind) {
        const cached = readSnapshot();
        if (cached) {
          return cacheHit(cached, (err as LoadError).kind);
        }
        throw err;
      }
      const cached = readSnapshot();
      if (cached) {
        return cacheHit(cached, 'unknown');
      }
      throw err;
    }

    const summary = summaryRes.value;
    const ledgerText = ledgerRes.value;
    const harvestRes =
      findingsRes.status === 'fulfilled'
        ? findingsRes.value
        : { findings: [] as Finding[], ok: false };
    // Only cache if all artifact fetches completed successfully (ledger ok or 404, harvests ok)
    if (!harvestRes.ok) {
      const cached = readSnapshot();
      if (cached) {
        return cacheHit(cached, 'unknown');
      }
      // Harvests failed and there is no cache — do not overwrite the snapshot with empty data
      throw { kind: 'unknown', message: 'failed to load harvests' } satisfies LoadError;
    }
    const findings = harvestRes.findings;
    const data: Data = { summary, rows: parseJsonl<Row>(ledgerText), findings };
    const fetchedAt = new Date().toISOString();
    writeSnapshot({
      fetched_at: fetchedAt,
      sha,
      summary,
      rows: data.rows,
      findings: data.findings,
    });
    return { data, source: 'live', fetchedAt, sha };
  } catch (err) {
    if ((err as { kind?: string } | null)?.kind) {
      const cached = readSnapshot();
      if (cached) {
        return cacheHit(cached, (err as LoadError).kind);
      }
      throw err;
    }
    const cached = readSnapshot();
    if (cached) {
      return cacheHit(cached, 'unknown');
    }
    throw err;
  }
}

const STATUS_ORDER = ['open', 'claimed', 'done', 'wontfix', 'duplicate'];

function DebtDashboard() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<LoadError['kind'] | null>(null);
  const [source, setSource] = useState<'live' | 'cache' | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [sha, setSha] = useState<string | undefined>(undefined);
  const [cacheReason, setCacheReason] = useState<CacheReason>(null);

  useEffect(() => {
    let active = true;
    load().then(
      res => {
        if (!active) return;
        setData(res.data);
        setSource(res.source);
        setFetchedAt(res.fetchedAt);
        setSha(res.sha);
        setCacheReason(res.cacheReason ?? null);
        setError(null);
        setErrorKind(null);
      },
      (err: unknown) => {
        if (!active) return;
        console.error('debt dashboard:', err);
        setSource(null);
        setCacheReason(null);
        setFetchedAt(null);
        setSha(undefined);
        if (err && typeof err === 'object' && 'kind' in err) {
          const e = err as LoadError;
          setErrorKind(e.kind);
          if (e.kind === 'rate_limited') {
            setError(e.message);
          } else if (e.kind === 'ref_missing') {
            setError('data ref not found — the review-debt snapshot may not be published yet.');
          } else if (e.kind === 'summary_failed') {
            setError('summary fetch failed — could not load the latest review-debt summary.');
          } else {
            setError('could not load the ledger — check the console for details');
          }
          setData(null);
        } else if (err instanceof Error) {
          setErrorKind('unknown');
          setError(
            err.message === 'data ref not found'
              ? 'data ref not found — the review-debt snapshot may not be published yet.'
              : 'could not load the ledger — check the console for details'
          );
          setData(null);
        } else {
          setErrorKind('unknown');
          setError('could not load the ledger — check the console for details');
          setData(null);
        }
      }
    );
    return () => {
      active = false;
    };
  }, []);

  const { counts, total, recent } = useMemo(() => {
    const c = new Map<string, number>();
    for (const r of data?.rows ?? []) {
      c.set(r.status, (c.get(r.status) ?? 0) + 1);
    }
    const closed = (data?.rows ?? [])
      .filter(r => r.status !== 'open' && r.status !== 'claimed' && r.fix_pr !== null)
      .sort((a, b) => (b.fixed_at ?? '').localeCompare(a.fixed_at ?? ''))
      .slice(0, 10);
    return { counts: c, total: data?.rows.length ?? 0, recent: closed };
  }, [data]);

  const openFindings = useMemo(() => {
    // findings with a closed ledger overlay are not open anymore —
    // and the same finding repeats across harvest runs, so dedupe
    const closedIds = new Set(
      (data?.rows ?? [])
        .filter(r => r.status !== 'open' && r.status !== 'claimed')
        .map(r => r.thread_id)
    );
    const seen = new Set<string>();
    const out: Finding[] = [];
    for (const f of data?.findings ?? []) {
      if (f.status !== 'open' || closedIds.has(f.thread_id)) continue;
      const key = f.fingerprint ?? f.thread_id;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
    out.sort((a, b) => (b.harvested_at ?? '').localeCompare(a.harvested_at ?? ''));
    return out.slice(0, 12);
  }, [data]);

  return (
    <>
      <main>
        <section className="hero">
          <p className="kicker">bro keeps books on itself</p>
          <h1>
            Review debt, <em>live</em>.
          </h1>
          <p className="lede">
            This is bro's own ledger — every unresolved review thread a merged PR left behind,
            fetched straight from <code>refs/bro/data</code> on {GITHUB.replace('https://', '')}. No
            database, no backend: git is the store, this page is the view.
          </p>
        </section>

        {error !== null && (
          <section className="debt-empty">
            <p>
              ⚠ {error}
              {errorKind === 'rate_limited' && (
                <>
                  {' '}
                  <a href="https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api">
                    GitHub rate limits
                  </a>{' '}
                  apply to unauthenticated requests.
                </>
              )}
            </p>
          </section>
        )}
        {source === 'cache' && data !== null && (
          <section className="debt-empty">
            <p>
              Showing last available snapshot
              {fetchedAt ? ` from ${formatDateTime(fetchedAt)} (${formatAge(fetchedAt)})` : ''}.
              {sha && sha !== 'bro-data' ? (
                <>
                  {' '}
                  Saved snapshot is pinned to commit{' '}
                  <a href={`${GITHUB}/commit/${sha}`}>
                    <code>{sha.slice(0, 7)}</code>
                  </a>
                  .
                </>
              ) : null}{' '}
              {cacheReason === 'rate_limited' &&
                'Live data may be temporarily unavailable due to GitHub API limits.'}
              {cacheReason === 'ref_missing' &&
                'Live data may be temporarily unavailable — the review-debt ref could not be resolved.'}
              {cacheReason === 'summary_failed' &&
                'Live data may be temporarily unavailable — the review-debt summary could not be loaded.'}
              {cacheReason === 'network' &&
                'Live data may be temporarily unavailable due to a network issue.'}
              {(cacheReason === 'unknown' || cacheReason === null) &&
                'Live data may be temporarily unavailable.'}
            </p>
          </section>
        )}
        {source === 'live' && data !== null && (
          <section className="debt-empty">
            <p>
              Snapshot generated {formatAge(data.summary.generated_at)} (
              {formatDateTime(data.summary.generated_at)}). This timestamp is the data age, not the
              page load time.
            </p>
          </section>
        )}
        {data === null && error === null && (
          <section className="debt-empty">
            <p>fetching the ledger…</p>
          </section>
        )}

        {data !== null && (
          <>
            <section className="debt-grid">
              <div className="stat">
                <span className="stat-n">{data.summary.open_count}</span>
                <span className="stat-l">open findings</span>
              </div>
              <div className="stat">
                <span className="stat-n">{total}</span>
                <span className="stat-l">ledger rows</span>
              </div>
              <div className="stat">
                <span className="stat-n">
                  {total === 0 ? '—' : `${Math.round(((counts.get('done') ?? 0) / total) * 100)}%`}
                </span>
                <span className="stat-l">resolved</span>
              </div>
              <div className="stat">
                <span className="stat-n">
                  {new Date(data.summary.generated_at).toLocaleDateString('en-GB', {
                    day: 'numeric',
                    month: 'short',
                  })}
                </span>
                <span className="stat-l">
                  last sync{' '}
                  {new Date(data.summary.generated_at).toLocaleTimeString('en-GB', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  {source === 'cache' && fetchedAt ? ` · snapshot ${formatAge(fetchedAt)}` : ''}
                </span>
              </div>
            </section>

            <section className="debt-cols">
              <div>
                <h2>By status</h2>
                <table className="debt-table">
                  <tbody>
                    {STATUS_ORDER.filter(s => (counts.get(s) ?? 0) > 0).map(s => (
                      <tr key={s}>
                        <td>{s}</td>
                        <td className="num">{counts.get(s)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h2>By area</h2>
                {Object.keys(data.summary.by_area).length === 0 ? (
                  <p className="debt-note">no open findings — areas show up when the ledger owes</p>
                ) : (
                  <table className="debt-table">
                    <tbody>
                      {Object.entries(data.summary.by_area).map(([area, n]) => (
                        <tr key={area}>
                          <td>{area}</td>
                          <td className="num">{n}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <h2>By reviewer</h2>
                {Object.keys(data.summary.by_author).length === 0 ? (
                  <p className="debt-note">empty when nothing is open</p>
                ) : (
                  <table className="debt-table">
                    <tbody>
                      {Object.entries(data.summary.by_author).map(([a, n]) => (
                        <tr key={a}>
                          <td>{a}</td>
                          <td className="num">{n}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>

            <section>
              <h2>Open findings</h2>
              {openFindings.length === 0 ? (
                <p className="debt-note">nothing owed — the ledger is clean</p>
              ) : (
                <table className="debt-table">
                  <tbody>
                    {openFindings.map(f => (
                      <tr key={f.fingerprint ?? f.thread_id}>
                        <td>
                          {f.source_pr > 0 ? (
                            <a href={`${GITHUB}/pull/${f.source_pr}`}>#{f.source_pr}</a>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{f.priority ?? '—'}</td>
                        <td className="debt-note">
                          {f.path ?? ''}
                          {f.line ? `:${f.line}` : ''} — {f.body_preview ?? f.author ?? ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            <section>
              <h2>Latest closed debt</h2>
              <table className="debt-table">
                <tbody>
                  {recent.map(r => (
                    <tr key={r.thread_id}>
                      <td>
                        <a href={`${GITHUB}/pull/${r.fix_pr}`}>#{r.fix_pr}</a>
                      </td>
                      <td>{r.status}</td>
                      <td>{r.fixed_at?.slice(0, 10)}</td>
                      <td className="debt-note">{r.notes ?? '—'}</td>
                    </tr>
                  ))}
                  {recent.length === 0 && (
                    <tr>
                      <td className="debt-note">nothing closed yet — the ledger just started</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </section>
          </>
        )}
      </main>

      <footer className="foot">
        <p>bro doesn't fix your code. bro makes sure it gets fixed.</p>
        <p className="links">
          <a href={DOCS}>docs</a> · <a href={`${BASE_URL}debt`}>debt</a> ·{' '}
          <a href={GITHUB}>github</a> · <a href="https://www.npmjs.com/package/@broject/bro">npm</a>{' '}
          · MIT
        </p>
      </footer>
    </>
  );
}
