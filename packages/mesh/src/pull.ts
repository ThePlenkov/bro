/**
 * beads-remote replication — the read-only pull path. Each peer's
 * dolt store materializes as a detached `dolt clone` under
 * `<git-common>/bro/mesh/peers/<alias>`; refreshes are `dolt pull`
 * inside the replica. The replica never merges into our working set
 * and never writes back — sovereignty is structural: the transport
 * has no write verb.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PEER_ALIAS_RE } from './peers.ts';

export interface PeerReplica {
  gitCommon: string;
  alias: string;
}

export interface ReplicaQuery {
  dir: string;
  timeoutMs?: number;
}

export interface CapabilityQuery extends ReplicaQuery {
  capability: string;
}

export interface IssueQuery extends ReplicaQuery {
  id: string;
}

export interface DoltResult {
  code: number;
  out: string;
  err: string;
}

function outputText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function dolt(args: string[], cwd?: string, timeoutMs = 120_000): DoltResult {
  const p = spawnSync(
    'dolt', // NOSONAR — PATH lookup is the contract (same as core/git.ts)
    args,
    {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      // a caller's deadline slice replaces the default; clamped ≥1 —
      // a 0 here means NO kill to spawnSync, the unbounded footgun
      timeout: Math.max(1, Math.floor(timeoutMs)),
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  const stderr = outputText(p.stderr).trim();
  const msg = (p.error?.message ?? '').trim();
  let err = stderr;
  if (err === '') {
    err = msg;
  }
  if (err === '') {
    err = p.signal ? `dolt killed by signal ${p.signal}` : 'dolt failed';
  }
  return {
    code: p.status ?? 1,
    out: outputText(p.stdout),
    err,
  };
}

export function replicaDir(replica: PeerReplica): string {
  if (!PEER_ALIAS_RE.test(replica.alias)) {
    throw new Error(`unsafe peer alias "${replica.alias}" — refusing a replica path`);
  }
  return join(replica.gitCommon, 'bro', 'mesh', 'peers', replica.alias);
}

/** Clone when absent, pull when present. Returns the replica path on
 *  success, or an error string — a peer that can't be fetched is an
 *  empty inbox, not a crash (fail-open, same policy as the bus). */
export function syncReplica(
  gitCommon: string,
  alias: string,
  remote: string,
  timeoutMs?: number
): { path?: string; error?: string } {
  const dir = replicaDir({ gitCommon, alias });
  if (remote.startsWith('-')) {
    return { error: `${alias}: invalid remote '${remote}' — must not start with '-'` };
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is confined by replicaDir's validated alias
  const r = existsSync(join(dir, '.dolt'))
    ? dolt(['pull'], dir, timeoutMs)
    : dolt(['clone', remote, dir], undefined, timeoutMs);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is confined by replicaDir's validated alias
  if (r.code !== 0 || !existsSync(join(dir, '.dolt'))) {
    return { error: `${alias}: replica sync failed — ${r.err || r.out}`.trim() };
  }
  return { path: dir };
}

export interface IssueRow {
  id: string;
  title: string;
  description?: string;
  notes?: string;
  status?: string;
  priority?: number;
  external_ref?: string | null;
}

const MESH_SQL = `select id, title, description, status, priority, external_ref from issues where id in (select issue_id from labels where label = 'mesh:v:1')`;

/** All mesh-labelled issues in a replica — labels are fetched per row
 *  (the fan-out is small by definition: mesh traffic is requests, not
 *  bulk). JSON rows come from `dolt sql -r json`. */
export function meshIssues(query: ReplicaQuery): { rows: IssueRow[]; error?: string } {
  const r = dolt(['sql', '-q', MESH_SQL, '-r', 'json'], query.dir, query.timeoutMs);
  if (r.code !== 0) {
    return { rows: [], error: r.err || r.out };
  }
  try {
    const parsed = JSON.parse(r.out) as { rows?: IssueRow[] };
    return { rows: parsed.rows ?? [] };
  } catch {
    return { rows: [], error: `replica query returned unparseable json` };
  }
}

/** bd's ship rule restated on a replica: a CLOSED issue labelled
 *  provides:<capability> releases the dep. This is the one record the
 *  inbox path cannot return (scanReplica drops closed rows), and dolt
 *  sql is how a raw replica answers it — it is not a beads project, so
 *  `bd` cannot address it. */
/** a provides:<capability> id is a bead-id token — the charset is the
 *  allowlist the SQL interpolation boundary checks against */
export const CAPABILITY_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
/** Replica issue ids are a different domain value from capabilities even
 *  when both use bd's portable token charset. Keep the validators and
 *  branded tokens separate so one cannot be passed where the other is
 *  required by accident. */
export const ISSUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;

declare const capabilityBrand: unique symbol;
declare const issueIdBrand: unique symbol;
export type CapabilityToken = string & { readonly [capabilityBrand]: 'capability' };
export type IssueId = string & { readonly [issueIdBrand]: 'issue-id' };

export function capabilityToken(value: string): CapabilityToken | null {
  return CAPABILITY_RE.test(value) ? (value as CapabilityToken) : null;
}

export function issueIdToken(value: string): IssueId | null {
  return ISSUE_ID_RE.test(value) ? (value as IssueId) : null;
}

/** Constant SQL — the dolt CLI has no bind parameters, and a template
 *  interpolation is an injection surface even behind an allowlist. The
 *  query narrows to the rare provides:-labels of closed issues and the
 *  exact capability match happens in application code. */
const SHIPPED_SQL = `select i.id as id, l.label as label from issues i inner join labels l on l.issue_id = i.id where i.status = 'closed' and l.label like 'provides:%'`;

export function shippedIssues(query: CapabilityQuery): { shipped?: boolean; error?: string } {
  // the capability allowlist stays as domain validation — a malformed token
  // is rejected before any work, even though it no longer reaches SQL
  const safeCapability = capabilityToken(query.capability);
  if (safeCapability === null) {
    return { error: `unsafe capability "${query.capability}" — refusing the query` };
  }
  const r = dolt(['sql', '-q', SHIPPED_SQL, '-r', 'json'], query.dir, query.timeoutMs);
  if (r.code !== 0) {
    return { error: r.err || r.out };
  }
  try {
    const parsed = JSON.parse(r.out) as { rows?: { id?: string; label?: string }[] };
    const wanted = `provides:${safeCapability}`;
    return { shipped: (parsed.rows ?? []).some(row => row.label === wanted) };
  } catch {
    return { error: `replica query returned unparseable json` };
  }
}

/** the replica's materialization stamp — `.dolt/noms/manifest`'s mtime
 *  is the sync stamp (dolt rewrites it on clone/pull); missing pieces
 *  fall back to `.dolt`, then the replica root. undefined when nothing
 *  stats — the caller treats that as "no replica". The stamp travels
 *  separately from its age so comparisons never reconstruct it from a
 *  later clock reading. */
export function replicaSyncedAtMs(dir: string): number | undefined {
  for (const p of [join(dir, '.dolt', 'noms', 'manifest'), join(dir, '.dolt'), dir]) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- p is a fixed stamp inside replicaDir's validated replica path
      return statSync(p).mtimeMs;
    } catch {
      // absent — try the shallower stamp
    }
  }
  return undefined;
}

/** ms since the replica last materialized — the age view of
 *  replicaSyncedAtMs, captured against the caller's clock. */
export function replicaAgeMs(dir: string, now: number = Date.now()): number | undefined {
  const synced = replicaSyncedAtMs(dir);
  return synced === undefined ? undefined : Math.max(0, now - synced);
}

/** Constant SQL for the same reason: the join narrows the scan to labels
 *  of mesh-labelled issues — every caller walks mesh rows, so the scan stays
 *  proportional to mesh traffic — and the exact id match happens in
 *  application code rather than through an interpolated literal. */
const LABELS_SQL = `select l.issue_id as issue_id, l.label as label from labels l inner join labels m on m.issue_id = l.issue_id and m.label = 'mesh:v:1'`;

export function issueLabels(query: IssueQuery): { labels: string[]; error?: string } {
  // Replica rows are peer-controlled input; the id allowlist stays as
  // domain validation even though the id no longer reaches SQL.
  const safeId = issueIdToken(query.id);
  if (safeId === null) {
    return { labels: [], error: `unsafe issue id "${query.id}" — refusing the query` };
  }
  const r = dolt(['sql', '-q', LABELS_SQL, '-r', 'json'], query.dir, query.timeoutMs);
  if (r.code !== 0) {
    return { labels: [], error: r.err || r.out };
  }
  try {
    const parsed = JSON.parse(r.out) as { rows?: { issue_id: string; label: string }[] };
    return {
      labels: (parsed.rows ?? []).filter(row => row.issue_id === safeId).map(row => row.label),
    };
  } catch {
    return { labels: [], error: `label query returned unparseable json` };
  }
}

/** The same constant scan read once and indexed by issue id — the inbox
 *  walk needs every mesh row's labels, and one scan plus an application-side
 *  index keeps it linear instead of one full scan per row. */
export function meshLabelIndex(query: ReplicaQuery): {
  index?: Map<string, string[]>;
  error?: string;
} {
  const r = dolt(['sql', '-q', LABELS_SQL, '-r', 'json'], query.dir, query.timeoutMs);
  if (r.code !== 0) {
    return { error: r.err || r.out };
  }
  try {
    const parsed = JSON.parse(r.out) as { rows?: { issue_id: string; label: string }[] };
    const index = new Map<string, string[]>();
    for (const row of parsed.rows ?? []) {
      const arr = index.get(row.issue_id) ?? [];
      arr.push(row.label);
      index.set(row.issue_id, arr);
    }
    return { index };
  } catch {
    return { error: `label query returned unparseable json` };
  }
}
