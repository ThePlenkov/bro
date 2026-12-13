/**
 * `bro archive` — the git-linked retention surface (spec bro-acpx §3,
 * migrated into specs/sessions/BRO-15-sessions.spec.md).
 *
 * Age is not the axis; git state is. The verdict legs fuse the worktree's
 * porcelain state, the recorded session branch's upstream distance, the
 * review host's open PRs, and the session's own liveness — every leg fails
 * closed: what cannot be verified blocks the archive, because the
 * assertion downstream is a deletion.
 *
 * Archive layout has one rule: the export document lives at the archive
 * root and its `.git.json` sidecar lives under the root's `sidecars/`
 * namespace, whichever backend wrote the document. The sidecar's
 * `exportFile` is the binding between them.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat as statAsync } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type ArchiveRow,
  eventsFile,
  type PaneVerdict,
  type RetentionLegs,
  type RetentionVerdict,
  retentionVerdict,
  rowVerdict,
} from '@broject/acp-session';
import {
  type AcpxArchiveClient,
  type AcpxArchiveLiveness,
  type AcpxLocalSessionsCache,
  AcpxArchiveRecordMissingError,
  acpxExportResultRecordId,
  createAcpxLocalSessionsCache,
  createArchiveClient,
  type GitSidecar,
  gitSidecar,
  probeArchiveSessionLiveness,
  readGitSidecar,
  sanitizeSessionKey,
  sidecarPath,
  writeGitSidecar,
} from '@broject/acpx';
import {
  CommandError,
  EXIT,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDir,
  gitCommonDirAsync,
  gitTryAsync,
  firstOpenPrForBranchAsync,
  ledgerFacadeAsync,
  type LedgerFacade,
  type MaybePromise,
  printUsage,
  readAgentRegistryAsync,
  reviewHostAsync,
  type ReviewFacade,
  type SessionRow,
} from '@broject/core';
import type { SessionJournalRow, SessionStoreConfig } from '@broject/session-store';
import { loadBroConfig, loadBroConfigAsync } from '../plugins.ts';
import { composeSessionStore, type SessionStoreComposition } from '../session-store.ts';
import { flag, positionals } from './args.ts';

const USAGE = `usage: bro archive status [session] [--json]
       bro archive run [--dry-run] [--session <s>] [--dir <archive-dir>]
       bro archive prune [--dry-run] [--dir <archive-dir>]

  status   session × verdict table — blocked rows name their reason
           (dirty/unpushed/pr/active); exit 1 when anything is blocked
  run      export every archivable session + write the git sidecar
           (sidecars/<session>.git.json) in the archive root; respects
           sessionStore.backend — ahp writes the AHP document through
           the session-store facade, the default uses acpx export
  prune    delete ONLY sessions with a completed export + sidecar —
           no archive, no prune

The verdict is git state ∧ session liveness, fail closed: a leg that
cannot verify (no upstream, host unreachable, gone worktree) blocks the
archive — the downstream assertion is a deletion.`;

/** One enumerated session, normalized off the ledger row. */
export interface ArchiveSession {
  /** `<host>:<sid>` — the table key and sidecar identity. */
  key: string;
  host: string;
  sid: string;
  /** Positive ACP provenance recovered through the spawned-by agent
   *  registry. When present this, not the host-native ledger sid, is the
   *  acpx lookup identity; the original key still owns archive filenames. */
  acpSessionId?: string;
  agentId?: string;
  cwd: string | null;
  branch: string | null;
  active: boolean;
  lastSeen: number;
}

/** The git/review edges behind the verdict legs — `undefined` means
 *  UNVERIFIABLE, which every consumer must read as fail-closed. Branch is
 *  always the session-recorded branch, never whichever branch happens to be
 *  checked out now: mixing those identities would let a moved checkout
 *  launder the session branch's unpushed state. */
export interface ArchiveGitEdges {
  /** true — porcelain-empty worktree; false — dirty; undefined — unknown. */
  gitClean(cwd: string): MaybePromise<boolean | undefined>;
  /** false — everything on the session branch is pushed; true/undefined —
   *  unpushed or unverifiable (no upstream counts as unpushed). */
  hasUnpushed(cwd: string, branch: string): MaybePromise<boolean | undefined>;
  /** null — no open PR; number — the open PR; undefined — unverifiable. */
  openPr(cwd: string, branch: string): MaybePromise<number | null | undefined>;
  headSha(cwd: string, branch: string): MaybePromise<string | undefined>;
  baseSha(cwd: string, branch: string): MaybePromise<string | undefined>;
}

export interface ArchiveDeps {
  dir?: string | undefined;
  sessions?: (() => Promise<ArchiveSession[]> | ArchiveSession[]) | undefined;
  edges?: ArchiveGitEdges | undefined;
  /** The session-store composition — tests inject; production composes
   *  from `sessionStore` config, re-rooted at the archive dir so export and
   *  sidecar stay colocated. */
  store?: SessionStoreComposition | undefined;
  archiveClient?: AcpxArchiveClient | undefined;
  /** Archive output dir — default `<git-common>/bro/archive` (or the
   *  configured session-store dir for ahp when no explicit dir is given). */
  archiveDir?: string | undefined;
  /** Journal row reader for the ahp backend — default reads the bro
   *  events journal in the session's own repository. */
  journalRows?:
    | ((session: ArchiveSession) => MaybePromise<SessionJournalRow[] | undefined>)
    | undefined;
  now?: (() => number) | undefined;
  out?: ((line: string) => void) | undefined;
}

/* ------------------------------------------------------------------ */
/* verdict fusion                                                      */
/* ------------------------------------------------------------------ */

const CLOSED_LEGS = (active: boolean): RetentionLegs => ({
  gitClean: false,
  unpushed: true,
  prOpen: true,
  sessionActive: active,
});

/** Bounded parallel map — archive rows are independent writer units, but
 *  a machine-wide ledger must never become an unbounded acpx spawn burst. */
async function mapPool<T, R>(
  cap: number,
  items: readonly T[],
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const slots = new Map<number, { value: R }>();
  const it = items.entries();
  await Promise.all(
    Array.from({ length: Math.min(cap, items.length) }, async () => {
      for (const [index, item] of it) {
        slots.set(index, { value: await fn(item) });
      }
    })
  );
  return items.map((_, index) => {
    const slot = slots.get(index);
    if (slot === undefined) throw new Error('archive worker pool lost a result slot');
    return slot.value;
  });
}

/** Fuse the session row with the probed edges into the retention legs —
 *  the pure core of every subcommand. Every unverifiable leg fails
 *  closed: a missing worktree or branch is unverifiable everything. */
export async function archiveLegs(
  session: ArchiveSession,
  edges: ArchiveGitEdges
): Promise<RetentionLegs> {
  if (session.cwd === null) return CLOSED_LEGS(session.active);
  if (session.cwd === '') return CLOSED_LEGS(session.active);
  if (session.branch === null) return CLOSED_LEGS(session.active);
  if (session.branch === '') return CLOSED_LEGS(session.active);
  const cwd = session.cwd;
  const branch = session.branch;
  const [clean, unpushed, pr] = await Promise.all([
    edges.gitClean(cwd),
    edges.hasUnpushed(cwd, branch),
    edges.openPr(cwd, branch),
  ]);
  return {
    gitClean: clean === true,
    unpushed: unpushed !== false,
    prOpen: pr === undefined ? true : pr !== null,
    sessionActive: session.active,
  };
}

export async function archiveVerdict(
  session: ArchiveSession,
  edges: ArchiveGitEdges
): Promise<RetentionVerdict> {
  return retentionVerdict(await archiveLegs(session, edges));
}

/* ------------------------------------------------------------------ */
/* default edges — the production wiring                               */
/* ------------------------------------------------------------------ */

const gitOkAsync = async (args: string[]): Promise<string | undefined> => {
  const r = await gitTryAsync(args, GIT_SYNC_PROBE_TIMEOUT_MS);
  return r.code === 0 ? r.out.trim() : undefined;
};

const branchRef = (branch: string): string => `refs/heads/${branch}`;

async function upstreamRefAsync(cwd: string, branch: string): Promise<string | undefined> {
  return gitOkAsync(['-C', cwd, 'rev-parse', '--symbolic-full-name', `${branch}@{u}`]);
}

async function branchHeadAsync(cwd: string, branch: string): Promise<string | undefined> {
  return gitOkAsync(['-C', cwd, 'rev-parse', '--verify', `${branchRef(branch)}^{commit}`]);
}

/** Bounded per-cwd review-host resolution. The machine-wide ledger spans
 *  repositories, so the invoking directory's connector pin must never be
 *  applied to a foreign session; each exact worktree path resolves and
 *  caches its own config/auto-detection. The bounded LRU cap bounds connector
 *  fanout for pathological ledgers while keeping repeated session rows
 *  inside one worktree on one resolution. */
const ARCHIVE_REVIEW_HOST_CACHE_CAP = 16;

function archiveReviewHostResolver(): (cwd: string) => Promise<ReviewFacade> {
  const cache = new Map<string, Promise<ReviewFacade>>();
  return cwd => {
    const key = resolve(cwd);
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    if (cache.size >= ARCHIVE_REVIEW_HOST_CACHE_CAP) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    // config discovery rides the genuinely async twin (bro-olc46): the
    // sync loadBroConfig scan can block the event loop for the whole git
    // probe budget on a cold worktree cache, freezing every unrelated
    // probe in a machine-wide archive scan. The per-worktree connector
    // pin is unchanged — only the IO edge moved.
    const host = (async () => {
      const config = await loadBroConfigAsync(key);
      return reviewHostAsync(key, config.connectors);
    })();
    cache.set(key, host);
    // a rejected resolution is not a cacheable answer — without eviction
    // the rejection replays forever and one transient config/host failure
    // poisons every later probe for that worktree. The branch is observed
    // here so the eviction itself never raises an unhandled rejection;
    // callers still receive the original rejected promise.
    host.catch(() => {
      if (cache.get(key) === host) cache.delete(key);
    });
    return host;
  };
}

/** The production git/review edges — genuinely async probes bounded by
 *  the async git timeout. Review resolution is per session cwd; a failed
 *  host read is unverifiable, never "no PR", and a sync-only facade is
 *  unverifiable rather than wrapped in a promise at this boundary. */
export function defaultGitEdges(): ArchiveGitEdges {
  const hostFor = archiveReviewHostResolver();
  return {
    async gitClean(cwd) {
      const out = await gitOkAsync(['-C', cwd, 'status', '--porcelain', '--untracked-files=all']);
      return out === undefined ? undefined : out === '';
    },
    async hasUnpushed(cwd, branch) {
      if ((await branchHeadAsync(cwd, branch)) === undefined) return true;
      const upstream = await upstreamRefAsync(cwd, branch);
      if (upstream === undefined || upstream === '') return true;
      const ahead = await gitOkAsync([
        '-C',
        cwd,
        'rev-list',
        '--count',
        `${upstream}..${branchRef(branch)}`,
      ]);
      return ahead === undefined ? true : ahead !== '0';
    },
    async openPr(cwd, branch) {
      const host = await hostFor(cwd).catch(() => undefined);
      return firstOpenPrForBranchAsync(host, branch);
    },
    headSha(cwd, branch) {
      return branchHeadAsync(cwd, branch);
    },
    async baseSha(cwd, branch) {
      const upstream = await upstreamRefAsync(cwd, branch);
      if (upstream === undefined || upstream === '') return undefined;
      return gitOkAsync(['-C', cwd, 'merge-base', branchRef(branch), upstream]);
    },
  };
}

function configuredEdges(deps: ArchiveDeps): ArchiveGitEdges {
  return deps.edges ?? defaultGitEdges();
}

/* ------------------------------------------------------------------ */
/* enumeration + journals                                              */
/* ------------------------------------------------------------------ */

export function ledgerSession(row: SessionRow): ArchiveSession {
  return {
    key: `${row.host}:${row.sid}`,
    host: row.host,
    sid: row.sid,
    ...(row.spawnedBy === null ? {} : { agentId: row.spawnedBy }),
    cwd: row.cwd,
    branch: row.branch,
    active: row.state === 'live',
    lastSeen: row.lastSeen,
  };
}

/** Recover positive ACP-session provenance for a bro-spawned ledger row.
 *  SessionRow itself has no acpSessionId column: the hook ledger sid is
 *  host-native. The agent registry entry keyed through `spawnedBy` is where
 *  the acp driver records the protocol session id after session/new. Absent
 *  or unreadable provenance is simply no evidence — resolution still exact-
 *  matches sid/name/record id and ambiguity fails before export. */
function registryCoordinate(row: SessionRow): { agentId: string; cwd: string } | undefined {
  if (row.spawnedBy === null || row.spawnedBy === '') return undefined;
  if (row.cwd === null || row.cwd === '') return undefined;
  return { agentId: row.spawnedBy, cwd: row.cwd };
}

function registryEntryAcpSessionId(
  entry: Awaited<ReturnType<typeof readAgentRegistryAsync>>[string],
  agentId: string
): string | undefined {
  if (entry.agentId !== agentId) return undefined;
  if (typeof entry.acpSessionId !== 'string' || entry.acpSessionId === '') return undefined;
  return entry.acpSessionId;
}

/** Run-start ordering uses `started` only: `lastSeen` is a heartbeat any
 *  later reuse of the agent can bump, so mixing the fields lets an older
 *  row outrank the run the registry actually attests. */
const spawnedRunStamp = (row: SessionRow): number | undefined => row.started ?? undefined;

/** A reused spawnedBy agent id attests only its newest ledger row. Older rows
 *  belong to earlier runs and must not inherit the registry's current ACP id;
 *  a tied newest row is ambiguous and gets no provenance either, and a
 *  null-started row carries no run-start evidence at all. */
function currentSpawnedRun(row: SessionRow, rows: readonly SessionRow[]): boolean {
  if (row.spawnedBy === null || row.spawnedBy === '') return false;
  const stamp = spawnedRunStamp(row);
  if (stamp === undefined) return false;
  const peers = rows
    .map(peer => (peer.spawnedBy === row.spawnedBy ? spawnedRunStamp(peer) : undefined))
    .filter((peer): peer is number => peer !== undefined);
  if (peers.length === 0) return false;
  const newest = Math.max(...peers);
  return stamp === newest && peers.filter(peer => peer === newest).length === 1;
}

/** Per-cwd memo for registry reads inside one enumeration — rows that
 *  share a worktree share one read+parse instead of re-walking the file
 *  per row. Rejections are evicted so a transient read failure retries
 *  on the next row rather than replaying machine-wide. */
export type RegistryReadCache = Map<
  string,
  Promise<Awaited<ReturnType<typeof readAgentRegistryAsync>> | undefined>
>;

function cachedRegistryRead(cwd: string, cache?: RegistryReadCache) {
  if (cache === undefined) {
    return readAgentRegistryAsync(cwd).catch(() => undefined);
  }
  const hit = cache.get(cwd);
  if (hit !== undefined) return hit;
  // the DEGRADED promise is cached — hit and miss must hand callers the
  // same shape, and caching the raw read would replay its rejection into
  // every later row of the same enumeration. A legitimate absent registry
  // (resolving undefined) stays memoized; only a REJECTED read is evicted,
  // letting the next row retry instead of replaying one transient failure.
  const read = readAgentRegistryAsync(cwd);
  const degraded = read.catch(() => undefined);
  cache.set(cwd, degraded);
  read.catch(() => {
    if (cache.get(cwd) === degraded) cache.delete(cwd);
  });
  return degraded;
}

export async function archiveRegistryAcpSessionId(
  row: SessionRow,
  rows: readonly SessionRow[] = [row],
  registryCache?: RegistryReadCache
): Promise<string | undefined> {
  const coordinate = registryCoordinate(row);
  if (coordinate === undefined) return undefined;
  if (!currentSpawnedRun(row, rows)) return undefined;
  const registry = await cachedRegistryRead(coordinate.cwd, registryCache);
  if (registry === undefined) return undefined;
  const matches = Object.values(registry)
    .map(entry => registryEntryAcpSessionId(entry, coordinate.agentId))
    .filter((id): id is string => id !== undefined);
  // Ambiguity refuses only this row's binding — throwing here would escape
  // session enumeration and break archive machine-wide for one bad registry.
  if (matches.length > 1) return undefined;
  return matches[0];
}

/** The acpx lookup identity. Archive/user/sidecar identity remains
 *  `<host>:<ledger sid>`; only resolution against acpx records switches to
 *  positive ACP provenance when the agent registry carries it. */
export function acpxArchiveLookupKey(session: ArchiveSession): string {
  if (session.acpSessionId === undefined || session.acpSessionId === '') return session.key;
  return `${session.host}:${session.acpSessionId}`;
}

async function journalPath(session: ArchiveSession): Promise<string | undefined> {
  if (session.agentId === undefined) return undefined;
  if (session.cwd === null) return undefined;
  if (session.cwd === '') return undefined;
  const common = await gitCommonDirAsync(session.cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) return undefined;
  return eventsFile(common, session.agentId);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function readJournalRows(file: string): Promise<SessionJournalRow[] | undefined> {
  let text: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file joins the git-common events dir with the encoded single-leaf journal name
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  const rows: SessionJournalRow[] = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Only an incomplete final line is tolerated: append-only concurrent
      // journals can expose that tail mid-write. Corruption with any newer
      // row behind it invalidates the whole read instead of dropping rows.
      if (lines.slice(index + 1).some(later => later.trim() !== '')) return undefined;
      break;
    }
    if (!isRecord(parsed)) return undefined;
    rows.push(parsed as SessionJournalRow);
  }
  return rows;
}

/** The bro events journal rows for one session — read in the session's
 *  own repository, never the invoking command's repository. */
async function defaultJournalRows(
  _dir: string,
  session: ArchiveSession
): Promise<SessionJournalRow[] | undefined> {
  const file = await journalPath(session);
  return file === undefined ? undefined : readJournalRows(file);
}

/** Journal-row access for the archive surface. This is deliberately keyed
 *  only by the session: the row's own cwd chooses the repository, so an
 *  invoking repo can never supply or suppress another session's evidence. */
export async function archiveJournalRows(
  session: ArchiveSession
): Promise<SessionJournalRow[] | undefined> {
  return defaultJournalRows('', session);
}

interface JournalActivity {
  verdict?: PaneVerdict;
  at?: number;
  /** A row exists but its activity time cannot be parsed. That is ambiguous
   *  liveness evidence, so every fusion path treats it fail-closed active. */
  malformedTime: boolean;
}

function latestJournalActivity(rows: SessionJournalRow[] | undefined): JournalActivity | undefined {
  if (rows === undefined) return undefined;
  const latest = rows.at(-1);
  if (latest === undefined) return undefined;
  const at = typeof latest.ts === 'string' ? Date.parse(latest.ts) : Number.NaN;
  // A newer non-verdict row (notably prompt before turn:start) is not
  // neutrality evidence: reusing the prior idle verdict would archive a
  // just-started turn. Undefined here keeps the ledger-live session active.
  const verdict = rowVerdict(latest as ArchiveRow);
  return {
    ...(verdict === undefined ? {} : { verdict }),
    ...(Number.isNaN(at) ? {} : { at }),
    malformedTime: Number.isNaN(at),
  };
}

/** Fuse ledger liveness with journal LED evidence. Undefined/missing
 *  evidence never clears a live ledger row; a proven idle archive row does. */
export function journalBackedSessionActive(
  ledgerActive: boolean,
  rows: SessionJournalRow[] | undefined
): boolean {
  const activity = latestJournalActivity(rows);
  if (activity?.malformedTime === true) return true;
  if (!ledgerActive) return false;
  const verdict = activity?.verdict;
  if (verdict === undefined) return true;
  return verdict.led.state === 'working' || verdict.led.state === 'blocked';
}

const journalVerdictActive = (verdict: PaneVerdict): boolean =>
  verdict.led.state === 'working' || verdict.led.state === 'blocked';

const journalNewerThanRuntime = (
  journal: JournalActivity | undefined,
  runtime: AcpxArchiveLiveness
): boolean =>
  journal?.at !== undefined && runtime.observedAt !== undefined && journal.at > runtime.observedAt;

/** Fuse acpx runtime owner/turn evidence with bro journal LED evidence.
 *  Present-tense runtime activity is the top of the lattice: a live owner or
 *  live turn lock is active regardless of any historical journal row. An
 *  unverifiable runtime also stays fail-closed active. Only inactive runtime
 *  evidence can be displaced by the journal — a malformed journal timestamp
 *  is ambiguous and fails active; otherwise a newer journal verdict/activity
 *  row decides, with non-verdict activity failing active. `missing` means
 *  this is not an acpx-local record and the bro journal/ledger path keeps
 *  ownership. */
function inactiveRuntimeFusedActive(
  rows: SessionJournalRow[] | undefined,
  runtime: AcpxArchiveLiveness
): boolean {
  const journal = latestJournalActivity(rows);
  if (journal?.malformedTime === true) return true;
  if (!journalNewerThanRuntime(journal, runtime)) return false;
  if (journal?.verdict === undefined) return true;
  return journalVerdictActive(journal.verdict);
}

export function acpxFusedSessionActive(
  ledgerActive: boolean,
  rows: SessionJournalRow[] | undefined,
  runtime: AcpxArchiveLiveness
): boolean {
  if (runtime.state === 'missing') return journalBackedSessionActive(ledgerActive, rows);
  if (runtime.state === 'unverifiable') return true;
  if (runtime.state === 'active') return true;
  return inactiveRuntimeFusedActive(rows, runtime);
}

/** Production liveness is evidence fusion. The ledger alone is only a
 *  lifecycle hint — stale-live and stale-idle both lie — so acpx-native
 *  rows are decided by present-tense owner/turn evidence first, with bro
 *  journal rows consulted only when acpx proves the runtime inactive. */
async function honestSessionActive(
  session: ArchiveSession,
  listCache?: AcpxLocalSessionsCache
): Promise<boolean> {
  const rows = await defaultJournalRows('', session);
  const runtime = await probeArchiveSessionLiveness(
    acpxArchiveLookupKey(session),
    session.cwd ?? undefined,
    {},
    listCache
  ).catch(() => undefined);
  if (runtime === undefined) return true;
  return acpxFusedSessionActive(session.active, rows, runtime);
}

/** Production enumeration — the session ledger is bro's machine-wide
 *  session store; every host's row normalizes into an ArchiveSession. */
export async function defaultArchiveSessions(dir: string): Promise<ArchiveSession[]> {
  const prefer = (await loadBroConfigAsync(dir)).connectors;
  const ledger: LedgerFacade = await ledgerFacadeAsync(dir, prefer);
  const rows = await ledger.sessions();
  const registryCache: RegistryReadCache = new Map();
  // one enumeration shares one acpx list spawn per agent across every
  // session liveness probe (bro-vvlzr) — without the memo the sweep's
  // spawn cost scales per session instead of per agent
  const listCache = createAcpxLocalSessionsCache();
  return mapPool(4, rows, async row => {
    const session = ledgerSession(row);
    const acpSessionId = await archiveRegistryAcpSessionId(row, rows, registryCache);
    const withProvenance = { ...session, ...(acpSessionId === undefined ? {} : { acpSessionId }) };
    return { ...withProvenance, active: await honestSessionActive(withProvenance, listCache) };
  });
}

function enumerateSessions(dir: string, deps: ArchiveDeps): Promise<ArchiveSession[]> {
  if (deps.sessions !== undefined) {
    return Promise.resolve(deps.sessions());
  }
  return defaultArchiveSessions(dir);
}

/** `<git-common>/bro/archive` — the shared archive root. */
export function defaultArchiveDir(dir: string): string {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    throw new CommandError('error: bro archive requires a git worktree', EXIT.error);
  }
  return join(common, 'bro', 'archive');
}

function sessionStoreSection(dir: string): SessionStoreConfig | undefined {
  return (loadBroConfig(dir) as Record<string, unknown>).sessionStore as
    | SessionStoreConfig
    | undefined;
}

function resolveArchiveDir(dir: string, deps: ArchiveDeps, explicit?: string): string {
  if (deps.archiveDir !== undefined) return resolve(dir, deps.archiveDir);
  if (explicit !== undefined) return resolve(dir, explicit);
  const section = sessionStoreSection(dir);
  if (section?.backend === 'ahp' && section.dir !== undefined) {
    return composeSessionStore(section, dir).dir ?? defaultArchiveDir(dir);
  }
  return defaultArchiveDir(dir);
}

/** Export and sidecar are one layout — an ahp store rooted anywhere
 *  else would split the export from its provenance. Validated at
 *  composition time, never after bytes moved. */
function assertAhpStoreLayout(
  store: SessionStoreComposition,
  dir: string,
  archiveDir: string
): void {
  if (store.backend !== 'ahp') return;
  if (store.dir === undefined) {
    throw new CommandError(
      'error: ahp archive store dir is missing — export and sidecar are one layout',
      EXIT.error
    );
  }
  if (resolve(dir, store.dir) !== resolve(archiveDir)) {
    throw new CommandError(
      'error: ahp archive store must be rooted at the archive dir — export and sidecar are one layout',
      EXIT.error
    );
  }
}

function resolveStore(dir: string, deps: ArchiveDeps, archiveDir: string): SessionStoreComposition {
  if (deps.store !== undefined) {
    assertAhpStoreLayout(deps.store, dir, archiveDir);
    return deps.store;
  }
  const section = sessionStoreSection(dir);
  if (section?.backend === 'ahp') {
    return composeSessionStore({ ...section, dir: archiveDir }, dir);
  }
  return composeSessionStore(section, dir);
}

/* ------------------------------------------------------------------ */
/* status                                                              */
/* ------------------------------------------------------------------ */

export interface ArchiveStatusRow {
  session: ArchiveSession;
  verdict: RetentionVerdict;
  legs: RetentionLegs;
}

export async function archiveStatusRows(
  sessions: ArchiveSession[],
  edges: ArchiveGitEdges,
  filter?: string
): Promise<ArchiveStatusRow[]> {
  const filtered = sessions.filter(
    s =>
      filter === undefined ||
      s.key === filter ||
      s.sid === filter ||
      s.sid.startsWith(filter) ||
      s.agentId === filter
  );
  const rows = await mapPool(4, filtered, async session => {
    const legs = await archiveLegs(session, edges);
    return { session, legs, verdict: retentionVerdict(legs) };
  });
  rows.sort((a, b) => b.session.lastSeen - a.session.lastSeen);
  return rows;
}

export function archiveStatusTable(rows: ArchiveStatusRow[]): string[] {
  const head = 'SESSION                                   VERDICT     BLOCKED';
  const lines = [head];
  for (const row of rows) {
    const key = row.session.key.length > 40 ? `…${row.session.key.slice(-39)}` : row.session.key;
    const verdict = row.verdict.archivable ? 'archivable' : 'blocked';
    const blocked = row.verdict.blockedBy.join(',');
    lines.push(`${key.padEnd(40)}  ${verdict.padEnd(10)}  ${blocked === '' ? '—' : blocked}`);
  }
  return lines;
}

/** The machine-readable shape of one status row — the full verdict,
 *  legs included; a contract consumer validates against exactly this. */
function statusJson(rows: ArchiveStatusRow[]): string {
  return JSON.stringify(
    {
      sessions: rows.map(row => ({
        key: row.session.key,
        host: row.session.host,
        branch: row.session.branch,
        cwd: row.session.cwd,
        archivable: row.verdict.archivable,
        blockedBy: row.verdict.blockedBy,
        legs: {
          gitClean: row.legs.gitClean,
          unpushed: row.legs.unpushed,
          prOpen: row.legs.prOpen,
          sessionActive: row.legs.sessionActive,
        },
      })),
    },
    null,
    2
  );
}

async function runStatus(argv: string[], deps: ArchiveDeps): Promise<number> {
  const dir = deps.dir ?? process.cwd();
  const rest = positionals(argv, new Set(), { boolFlags: new Set(['--json']), strict: true });
  if (rest.length > 1) {
    throw new CommandError(`error: unexpected argument "${rest[1]}"\n${USAGE}`, EXIT.usage);
  }
  const out = deps.out ?? console.log;
  const sessions = await enumerateSessions(dir, deps);
  const rows = await archiveStatusRows(sessions, configuredEdges(deps), rest[0]);
  if (argv.includes('--json')) {
    out(statusJson(rows));
  } else if (rows.length === 0) {
    out('no sessions');
  } else {
    for (const line of archiveStatusTable(rows)) out(line);
  }
  return statusExit(rows, rest.length === 1);
}

/** A named filter matching nothing is not an all-clear — it is zero
 *  evidence, and zero evidence fails closed. */
function statusExit(rows: ArchiveStatusRow[], namedFilter: boolean): number {
  if (namedFilter && rows.length === 0) return EXIT.error;
  return rows.some(row => !row.verdict.archivable) ? EXIT.error : EXIT.ok;
}

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

export interface ArchiveRunResult {
  exported: { session: ArchiveSession; exportPath: string; sidecarPath: string }[];
  skipped: { session: ArchiveSession; reason: string }[];
  failed: { session: ArchiveSession; error: string }[];
  dryRun: boolean;
}

/** Backend-owned export leaf. jsonl uses bro's injective session encoding;
 *  ahp uses the session-store layout exactly (`encodeURIComponent`). Both
 *  are single leaves inside the archive dir. */
export function archiveExportLeaf(sessionKey: string, backend: 'jsonl' | 'ahp'): string {
  return backend === 'ahp'
    ? `${encodeURIComponent(sessionKey)}.ahp.json`
    : `${sanitizeSessionKey(sessionKey)}.json`;
}

/** The export plan for one archivable session — where the document
 *  lands and which writer produces it. Pure decision, edges execute. */
export function archiveExportPlan(
  session: ArchiveSession,
  archiveDir: string,
  backend: 'jsonl' | 'ahp' = 'jsonl'
): { exportPath: string } {
  return { exportPath: join(archiveDir, archiveExportLeaf(session.key, backend)) };
}

interface ExportRunContext {
  dir: string;
  archiveDir: string;
  backend: 'jsonl' | 'ahp';
  composition: SessionStoreComposition;
  client: AcpxArchiveClient;
  journalRows: (session: ArchiveSession) => MaybePromise<SessionJournalRow[] | undefined>;
  edges: ArchiveGitEdges;
  now: () => number;
  out: (line: string) => void;
}

function nonEmptyFile(path: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is an archive-dir-confined export or sidecar-derived sibling
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

function journalRowsPresent(rows: SessionJournalRow[] | undefined): rows is SessionJournalRow[] {
  if (rows === undefined) return false;
  return rows.length > 0;
}

function ahpJournalInput(
  row: ArchiveStatusRow,
  journal: SessionJournalRow[],
  stamp: { archivedAt: string }
): Parameters<NonNullable<SessionStoreComposition['store']>['write']>[0] {
  return {
    sessionId: row.session.key,
    rows: journal,
    ...(row.session.agentId === undefined ? {} : { agentId: row.session.agentId }),
    ...(row.session.cwd === null ? {} : { worktree: row.session.cwd }),
    ...(row.session.cwd === null ? {} : { workingDirectories: [row.session.cwd] }),
    modifiedAt: stamp.archivedAt,
  };
}

/** The ahp writer — the journal evidence goes in, the store owns
 *  projection; returns the document path or undefined when the session
 *  has no journal to project. */
async function ahpWrite(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  stamp: { archivedAt: string }
): Promise<string | undefined> {
  if (ctx.composition.store === undefined) {
    throw new Error('sessionStore.backend "ahp" composed without a store');
  }
  const journal = await ctx.journalRows(row.session);
  if (!journalRowsPresent(journal)) return undefined;
  const written = await ctx.composition.store.write(ahpJournalInput(row, journal, stamp));
  if (!nonEmptyFile(written.path)) {
    throw new Error(`ahp export ${written.path} is missing or empty after write`);
  }
  return written.path;
}

function journalExportBody(rows: SessionJournalRow[]): string {
  return rows.map(r => JSON.stringify(r)).join('\n') + (rows.length === 0 ? '' : '\n');
}

async function invokeAcpxExport(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  tempPath: string
): Promise<unknown> {
  try {
    return await ctx.client.exportSession(
      acpxArchiveLookupKey(row.session),
      tempPath,
      row.session.cwd ?? undefined
    );
  } catch (error) {
    // A ledger row acpx does not own is not an export failure: bro's
    // journal is the archive evidence for that backend. Ambiguous or
    // failing acpx lookups still throw — identity guesses never fall back.
    if (!(error instanceof AcpxArchiveRecordMissingError)) throw error;
    return undefined;
  }
}

async function materializeJournalEvidence(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  tempPath: string
): Promise<void> {
  const journal = (await ctx.journalRows(row.session)) ?? [];
  if (journal.length === 0) {
    throw new Error('acpx export produced no file and no journal evidence exists');
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- tempPath is a fresh random single leaf inside the archive dir
  writeFileSync(tempPath, journalExportBody(journal), 'utf8');
}

async function verifyExportEvidence(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  tempPath: string
): Promise<void> {
  if (!nonEmptyFile(tempPath)) await materializeJournalEvidence(row, ctx, tempPath);
  if (!nonEmptyFile(tempPath)) {
    throw new Error(`export ${tempPath} is empty after write`);
  }
}

/** The jsonl/default writer. acpx writes a unique temporary sibling, never
 *  the deterministic final path: a leftover final file can never masquerade
 *  as this run's export. The temp is verified non-empty (or replaced by
 *  non-empty journal evidence when acpx does not own the ledger session)
 *  and only then renamed over the destination. */
async function jsonlWrite(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  exportPath: string
): Promise<unknown> {
  const tempPath = join(
    dirname(exportPath),
    `.${basename(exportPath)}.tmp-${process.pid}-${randomUUID()}`
  );
  try {
    const exported = await invokeAcpxExport(row, ctx, tempPath);
    await verifyExportEvidence(row, ctx, tempPath);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same archive-dir-confined temp/final pair; same-directory rename is the atomic write boundary
    renameSync(tempPath, exportPath);
    return exported;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

async function archiveGitProvenance(
  session: ArchiveSession,
  edges: ArchiveGitEdges
): Promise<{ worktree?: string; branch?: string; headSha?: string; baseSha?: string }> {
  if (session.cwd === null) return {};
  if (session.cwd === '') return {};
  if (session.branch === null) return {};
  if (session.branch === '') return {};
  const worktree = session.cwd;
  const branch = session.branch;
  const [headSha, baseSha] = await Promise.all([
    edges.headSha(worktree, branch),
    edges.baseSha(worktree, branch),
  ]);
  return {
    worktree,
    branch,
    ...(headSha === undefined ? {} : { headSha }),
    ...(baseSha === undefined ? {} : { baseSha }),
  };
}

/** The sidecar document — written in BOTH modes into the archive root's
 *  sidecars namespace. Optional provenance drops out rather than serializing
 *  as undefined. */
async function sidecarFor(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  coordinate: { exportPath: string; archivedAt: string; acpxRecordId?: string }
): Promise<GitSidecar> {
  const { exportPath, archivedAt, acpxRecordId } = coordinate;
  const provenance = await archiveGitProvenance(row.session, ctx.edges);
  return gitSidecar({
    session: row.session.key,
    backend: ctx.backend,
    exportFile: basename(exportPath),
    ...provenance,
    ...(acpxRecordId === undefined ? {} : { acpxRecordId }),
    legs: row.legs,
    blockedBy: row.verdict.blockedBy,
    archivedAt,
  });
}

async function exportOne(
  row: ArchiveStatusRow,
  ctx: ExportRunContext
): Promise<{ exportPath: string; sidecarPath: string } | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- archiveDir is the operator-configured or git-common-derived archive root
  mkdirSync(ctx.archiveDir, { recursive: true });
  const archivedAt = new Date(ctx.now()).toISOString();
  const plan = archiveExportPlan(row.session, ctx.archiveDir, ctx.backend);
  let exportPath = plan.exportPath;
  if (ctx.backend === 'ahp') {
    const written = await ahpWrite(row, ctx, { archivedAt });
    if (written === undefined) return undefined;
    exportPath = written;
    if (resolve(exportPath) !== resolve(plan.exportPath)) {
      throw new Error('ahp export did not land at the canonical ahp export path');
    }
  }
  let acpxRecordId: string | undefined;
  if (ctx.backend !== 'ahp') {
    acpxRecordId = acpxExportResultRecordId(await jsonlWrite(row, ctx, exportPath));
  }
  const sidecar = await sidecarFor(row, ctx, {
    exportPath,
    archivedAt,
    ...(acpxRecordId === undefined ? {} : { acpxRecordId }),
  });
  const carPath = writeGitSidecar(ctx.archiveDir, sidecar);
  return { exportPath, sidecarPath: carPath };
}

function exportArgs(argv: string[]): { dryRun: boolean; session?: string; dir?: string } {
  const rest = positionals(argv, new Set(['--session', '--dir']), {
    boolFlags: new Set(['--dry-run']),
    strict: true,
  });
  if (rest.length > 0) {
    throw new CommandError(`error: unexpected argument "${rest[0]}"\n${USAGE}`, EXIT.usage);
  }
  return {
    dryRun: argv.includes('--dry-run'),
    ...(flag(argv, '--session') === undefined ? {} : { session: flag(argv, '--session') }),
    ...(flag(argv, '--dir') === undefined ? {} : { dir: flag(argv, '--dir') }),
  };
}

interface ExportOutcome {
  line: string;
  exported?: { session: ArchiveSession; exportPath: string; sidecarPath: string };
  skipped?: { session: ArchiveSession; reason: string };
  failed?: { session: ArchiveSession; error: string };
}

function skippedOutcome(session: ArchiveSession, reason: string): ExportOutcome {
  return {
    line: `skipped ${session.key}: ${reason}`,
    skipped: { session, reason },
  };
}

async function dryRunOutcome(row: ArchiveStatusRow, ctx: ExportRunContext): Promise<ExportOutcome> {
  const plan = archiveExportPlan(row.session, ctx.archiveDir, ctx.backend);
  if (ctx.backend === 'ahp') {
    const journal = await ctx.journalRows(row.session);
    if (!journalRowsPresent(journal)) {
      return skippedOutcome(row.session, 'no journal rows to project');
    }
  }
  return {
    line: `would export ${row.session.key} → ${plan.exportPath} (backend ${ctx.backend}) + ${sidecarPath({ exportDir: ctx.archiveDir, session: row.session.key })}`,
  };
}

async function writeOutcome(row: ArchiveStatusRow, ctx: ExportRunContext): Promise<ExportOutcome> {
  try {
    const written = await exportOne(row, ctx);
    if (written === undefined) return skippedOutcome(row.session, 'no journal rows to project');
    return {
      line: `exported ${row.session.key} → ${written.exportPath} (+ ${written.sidecarPath})`,
      exported: { session: row.session, ...written },
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      line: `export failed ${row.session.key}: ${error}`,
      failed: { session: row.session, error },
    };
  }
}

async function exportRowOutcome(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  dryRun: boolean
): Promise<ExportOutcome> {
  if (!row.verdict.archivable) {
    return skippedOutcome(row.session, `blocked: ${row.verdict.blockedBy.join(',')}`);
  }
  return dryRun ? dryRunOutcome(row, ctx) : writeOutcome(row, ctx);
}

interface ArchiveRunExecution {
  result: ArchiveRunResult;
  lines: string[];
  exitCode: number;
}

async function executeArchiveRun(deps: ArchiveDeps, argv: string[]): Promise<ArchiveRunExecution> {
  const dir = deps.dir ?? process.cwd();
  const args = exportArgs(argv);
  const out = deps.out ?? console.log;
  const archiveDir = resolveArchiveDir(dir, deps, args.dir);
  const composition = resolveStore(dir, deps, archiveDir);
  const edges = configuredEdges(deps);
  const ctx: ExportRunContext = {
    dir,
    archiveDir,
    backend: composition.backend,
    composition,
    client: deps.archiveClient ?? createArchiveClient(),
    journalRows: deps.journalRows ?? (s => defaultJournalRows(dir, s)),
    edges,
    now: deps.now ?? (() => Date.now()),
    out,
  };
  const sessions = await enumerateSessions(dir, deps);
  const rows = await archiveStatusRows(sessions, edges, args.session);
  const outcomes = await mapPool(4, rows, row => exportRowOutcome(row, ctx, args.dryRun));
  const result: ArchiveRunResult = { exported: [], skipped: [], failed: [], dryRun: args.dryRun };
  const lines: string[] = [];
  for (const outcome of outcomes) {
    lines.push(outcome.line);
    if (outcome.exported !== undefined) result.exported.push(outcome.exported);
    if (outcome.skipped !== undefined) result.skipped.push(outcome.skipped);
    if (outcome.failed !== undefined) result.failed.push(outcome.failed);
  }
  if (rows.length === 0) lines.push('no sessions');
  for (const line of lines) out(line);
  return { result, lines, exitCode: result.failed.length > 0 ? EXIT.error : EXIT.ok };
}

/** Structured archive-run seam for local RPC callers. Human output is
 *  still emitted through deps.out exactly as the CLI emits it; callers use
 *  this result instead of parsing paths out of text. */
export async function archiveRun(
  argv: string[],
  deps: ArchiveDeps = {}
): Promise<ArchiveRunResult> {
  return (await executeArchiveRun(deps, argv)).result;
}

async function runExport(deps: ArchiveDeps, argv: string[]): Promise<number> {
  return (await executeArchiveRun(deps, argv)).exitCode;
}

/* ------------------------------------------------------------------ */
/* prune                                                               */
/* ------------------------------------------------------------------ */

export interface PruneCandidate {
  session: string;
  sessionRow: ArchiveSession;
  archiveDir: string;
  exportPath: string;
  sidecarPath: string;
  sidecar?: GitSidecar;
  complete: boolean;
}

function sidecarIdentityMatches(
  car: GitSidecar | undefined,
  session: ArchiveSession
): car is GitSidecar {
  if (car === undefined) return false;
  if (car.session !== session.key) return false;
  return car.exportFile === archiveExportLeaf(session.key, car.backend);
}

/** The prune gate: completed export evidence is resolved THROUGH the
 *  fully validated sidecar, not by guessing a backend-specific path. The
 *  sidecar must belong to this session, name the canonical backend leaf
 *  at the archive root, and the leaf must exist non-empty. Any malformed
 *  or mismatched evidence fails closed. */
export function pruneCandidates(archiveDir: string, sessions: ArchiveSession[]): PruneCandidate[] {
  return sessions.map(s => {
    const carPath = sidecarPath({ exportDir: archiveDir, session: s.key });
    const car = readGitSidecar(carPath);
    const exportPath =
      car === undefined
        ? join(archiveDir, archiveExportLeaf(s.key, 'jsonl'))
        : join(archiveDir, car.exportFile);
    const identity = sidecarIdentityMatches(car, s);
    return {
      session: s.key,
      sessionRow: s,
      archiveDir,
      exportPath,
      sidecarPath: carPath,
      ...(car === undefined ? {} : { sidecar: car }),
      complete: identity && nonEmptyFile(exportPath),
    };
  });
}

function hasPruneCoordinate(
  session: ArchiveSession
): session is ArchiveSession & { cwd: string; branch: string } {
  if (session.cwd === null) return false;
  if (session.cwd === '') return false;
  if (session.branch === null) return false;
  return session.branch !== '';
}

function sidecarCoordinateChanged(car: GitSidecar, session: ArchiveSession): boolean {
  if (car.worktree !== session.cwd) return true;
  return car.branch !== session.branch;
}

function archiveLegRefusal(legs: RetentionLegs): string | undefined {
  if (legs.sessionActive) return 'session active';
  if (!legs.gitClean) return 'worktree dirty or unverifiable';
  if (legs.unpushed) return 'unpushed commits or upstream unverifiable';
  if (legs.prOpen) return 'open PR or review host unverifiable';
  return undefined;
}

function archivedHeadMoved(car: GitSidecar, head: string | undefined): boolean {
  if (car.headSha === undefined) return true;
  if (head === undefined) return true;
  return head !== car.headSha;
}

interface PruneEvidence {
  car: GitSidecar;
  exportPath: string;
}

/** Re-read prune evidence at deletion time. The enumeration snapshot is
 *  only a candidate filter; truncation or replacement after it must degrade
 *  to refusal, never deletion. */
function freshPruneEvidence(c: PruneCandidate): PruneEvidence | undefined {
  const car = readGitSidecar(c.sidecarPath);
  if (!sidecarIdentityMatches(car, c.sessionRow)) return undefined;
  if (car.acpxRecordId !== c.sidecar?.acpxRecordId) return undefined;
  const exportPath = join(c.archiveDir, car.exportFile);
  if (!nonEmptyFile(exportPath)) return undefined;
  return { car, exportPath };
}

interface RepoJournalScan {
  newest: number | undefined;
  unverifiable: boolean;
}

/** The mtime of THIS session's own journal — sibling sessions' activity
 *  is not evidence against this archive. A session without an agent
 *  identity carries no journal to compare: verified absence, not
 *  unverifiability. Filesystem/read failures fail closed. */
async function scanSessionJournalMtime(
  cwd: string,
  agentId: string | undefined
): Promise<RepoJournalScan> {
  if (agentId === undefined) return { newest: undefined, unverifiable: false };
  const common = await gitCommonDirAsync(cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) return { newest: undefined, unverifiable: false };
  const file = eventsFile(common, agentId);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is eventsFile's git-common-derived journal path for the registry-issued agent id
    return { newest: (await statAsync(file)).mtimeMs, unverifiable: false };
  } catch (error) {
    const missing = isRecord(error) && error.code === 'ENOENT';
    return { newest: undefined, unverifiable: !missing };
  }
}

async function journalAdvancedSinceArchive(
  car: GitSidecar,
  cwd: string,
  agentId: string | undefined
): Promise<'yes' | 'no' | 'unknown'> {
  const scan = await scanSessionJournalMtime(cwd, agentId);
  if (scan.unverifiable) return 'unknown';
  if (scan.newest === undefined) return 'no';
  return scan.newest > Date.parse(car.archivedAt) ? 'yes' : 'no';
}

/** Every way the archive snapshot can have gone stale between the sidecar
 *  write and the deletion call — one linear ladder, each rung a refusal.
 *  Extracted from pruneRefusal so the evidence re-read sandwich reads at
 *  one glance. */
async function archiveStalenessRefusal(
  car: GitSidecar,
  s: PruneCandidate['sessionRow'],
  edges: ArchiveGitEdges
): Promise<string | undefined> {
  if (s.active) return 'session active';
  if (!hasPruneCoordinate(s)) return 'worktree or branch unverifiable';
  if (sidecarCoordinateChanged(car, s)) return 'worktree or branch identity changed';
  const legRefusal = archiveLegRefusal(await archiveLegs(s, edges));
  if (legRefusal !== undefined) return legRefusal;
  const head = await edges.headSha(s.cwd, s.branch);
  if (archivedHeadMoved(car, head)) return 'HEAD moved or is unverifiable since archive';
  const advanced = await journalAdvancedSinceArchive(car, s.cwd, s.agentId);
  if (advanced === 'yes') return 'journal advanced since archive';
  if (advanced === 'unknown') return 'journal activity unverifiable';
  return undefined;
}

/** Deletion-time re-verification. The archive-time pair is necessary but
 *  not sufficient: before calling prune we require the session still
 *  inactive, the recorded worktree/branch identity unchanged, every git
 *  verdict leg still passing, and the session branch head exactly equal to
 *  the sidecar's archived head. HEAD equality is deliberately stricter
 *  than "still pushed" — a moved branch is new work the archive did not
 *  evidence, so prune refuses rather than reasoning across it. */
async function pruneRefusal(
  c: PruneCandidate,
  edges: ArchiveGitEdges
): Promise<string | undefined> {
  const evidence = freshPruneEvidence(c);
  if (evidence === undefined) return 'export evidence degraded';
  const staleness = await archiveStalenessRefusal(evidence.car, c.sessionRow, edges);
  if (staleness !== undefined) return staleness;
  // The final evidence read is deliberately the last check before the
  // destructive client call: export/sidecar degradation after enumeration
  // (or after the git probes) is a refusal, never a prune.
  if (freshPruneEvidence(c) === undefined) return 'export evidence degraded';
  return undefined;
}

function acpxRecordBoundSessionKey(session: string, recordId: string): string {
  const at = session.indexOf(':');
  if (at <= 0) return session;
  return `${session.slice(0, at)}:${recordId}`;
}

async function pruneOne(
  c: PruneCandidate,
  ctx: {
    client: AcpxArchiveClient;
    dryRun: boolean;
    edges: ArchiveGitEdges;
    out: (line: string) => void;
  }
): Promise<'kept' | 'would' | 'pruned' | 'failed'> {
  if (!c.complete) {
    ctx.out(`kept ${c.session}: no completed export + sidecar`);
    return 'kept';
  }
  const recordId = c.sidecar?.acpxRecordId;
  if (recordId === undefined) {
    ctx.out(`kept ${c.session}: no exact acpx record binding in sidecar`);
    return 'kept';
  }
  const refusal = await pruneRefusal(c, ctx.edges);
  if (refusal !== undefined) {
    ctx.out(`kept ${c.session}: archive verdict stale: ${refusal}`);
    return 'kept';
  }
  if (ctx.dryRun) {
    ctx.out(`would prune ${c.session} (export ${c.exportPath} + sidecar complete)`);
    return 'would';
  }
  try {
    await ctx.client.pruneSession(
      acpxRecordBoundSessionKey(acpxArchiveLookupKey(c.sessionRow), recordId),
      c.sessionRow.cwd ?? undefined
    );
    ctx.out(`pruned ${c.session}`);
    return 'pruned';
  } catch (err) {
    ctx.out(`prune failed ${c.session}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

async function runPrune(argv: string[], deps: ArchiveDeps): Promise<number> {
  const dir = deps.dir ?? process.cwd();
  const dryRun = argv.includes('--dry-run');
  const dirFlag = flag(argv, '--dir');
  const rest = positionals(argv, new Set(['--dir']), {
    boolFlags: new Set(['--dry-run']),
    strict: true,
  });
  if (rest.length > 0) {
    throw new CommandError(`error: unexpected argument "${rest[0]}"\n${USAGE}`, EXIT.usage);
  }
  const out = deps.out ?? console.log;
  const archiveDir = resolveArchiveDir(dir, deps, dirFlag);
  const client = deps.archiveClient ?? createArchiveClient();
  const sessions = await enumerateSessions(dir, deps);
  const edges = configuredEdges(deps);
  const candidates = pruneCandidates(archiveDir, sessions);
  const steps = await mapPool(4, candidates, c => pruneOne(c, { client, dryRun, edges, out }));
  const failures = steps.filter(step => step === 'failed').length;
  const pruned = steps.filter(step => step === 'pruned').length;
  if (candidates.length === 0) out('no sessions');
  if (!dryRun && pruned > 0) out(`pruned ${pruned} session${pruned === 1 ? '' : 's'}`);
  return failures > 0 ? EXIT.error : EXIT.ok;
}

/* ------------------------------------------------------------------ */
/* entry                                                               */
/* ------------------------------------------------------------------ */

/** `bro archive …` — dispatch. Returns the exit code rather than
 *  exiting so tests drive the same path the bin does. */
export async function runArchiveCommand(argv: string[], deps: ArchiveDeps = {}): Promise<number> {
  const HELP_TOKENS = new Set(['--help', '-h']);
  const sub = HELP_TOKENS.has(argv.at(0) ?? '') ? argv.at(1) : argv.at(0);
  if (sub === undefined || HELP_TOKENS.has(sub)) {
    printUsage(USAGE, EXIT.ok);
  }
  const at = argv.indexOf(sub);
  const rest = [...argv.slice(0, at), ...argv.slice(at + 1)];
  switch (sub) {
    case 'status':
      return runStatus(rest, deps);
    case 'run':
      return runExport(deps, rest);
    case 'prune':
      return runPrune(rest, deps);
    default:
      throw new CommandError(`error: unknown archive subcommand "${sub}"\n${USAGE}`, EXIT.usage);
  }
}
