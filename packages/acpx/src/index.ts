import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { RetentionVerdict } from '@broject/acp-session';
import type { AcpRuntimeHandle, AcpRuntimeStatus, SessionWatchEvent } from 'acpx/runtime';
import {
  createSharedAcpRuntime,
  type SharedAcpRuntime,
  type SharedAcpRuntimeOptions,
} from 'acpx/runtime';

export interface AcpxCliOptions {
  executable?: string;
  cwd?: string;
  signal?: AbortSignal;
}

/** Run acpx with a complete argv and decode its documented JSON result.
 *  `--format json` is a top-level option in acpx 0.24: it must precede the
 *  agent token (`acpx --format json claude sessions export …`); appended
 *  after the nested sessions verb the CLI rejects it as an unknown option. */
export function runAcpxArgv<T>(argv: string[], options: AcpxCliOptions = {}): Promise<T> {
  const executable = options.executable ?? 'acpx';
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--format', 'json', ...argv], {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', code => {
      const command = argv.join(' ');
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim();
        reject(new Error(`acpx ${command} failed (${code ?? 'signal'}): ${detail}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as T);
      } catch (error) {
        reject(new Error(`acpx ${command} returned invalid JSON`, { cause: error }));
      }
    });
  });
}

export interface AcpxArchiveClient {
  exportSession(session: string, destination: string, cwd?: string): Promise<unknown>;
  importSession(archive: string): Promise<unknown>;
  pruneSession(session: string, cwd?: string): Promise<unknown>;
}

interface ArchiveSessionKey {
  agent: string;
  name: string;
}

/** bro's archive identity is `<host>:<sid>`; acpx's CLI identity is the
 *  agent token plus a sessions-group name. The first colon is the split —
 *  sids themselves may contain colons. */
export function splitArchiveSessionKey(session: string): ArchiveSessionKey {
  const at = session.indexOf(':');
  if (at <= 0 || at === session.length - 1) {
    throw new Error(`archive session "${session}" is not <agent>:<session>`);
  }
  return { agent: session.slice(0, at), name: session.slice(at + 1) };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface AcpxPruneResult {
  pruned?: unknown;
}

const prunedRecordIds = (value: AcpxPruneResult): string[] => {
  if (!Array.isArray(value.pruned)) return [];
  if (value.pruned.some(id => typeof id !== 'string')) {
    throw new Error('acpx prune dry-run returned a non-string id');
  }
  return value.pruned as string[];
};

function archiveAgentField(raw: unknown): unknown {
  if (!isRecord(raw)) throw new Error('session archive is not an object');
  const session = raw.session;
  return isRecord(session) ? session.agent_name : undefined;
}

async function agentNameFromArchive(archive: string): Promise<string> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- archive is the operator-selected portable session document being imported
  const raw: unknown = JSON.parse(await readFile(archive, 'utf8'));
  const agent = archiveAgentField(raw);
  if (typeof agent !== 'string' || agent.trim() === '') {
    throw new Error('session archive does not name its acpx agent');
  }
  return agent;
}

export interface AcpxLocalSessionRecord {
  recordId: string;
  acpSessionId?: string;
  name?: string;
  cwd?: string;
  closed: boolean;
  closedAtMs?: number;
  lastUsedAtMs?: number;
  agentStartedAtMs?: number;
  lastPromptAtMs?: number;
  eventLogActivePath?: string;
}

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

const validStringProp = (value: unknown): string | undefined =>
  nonEmptyString(value) ? value : undefined;

const validTimeProp = (value: unknown): number | undefined => {
  if (!nonEmptyString(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
};

function eventLogActivePath(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return validStringProp(value.active_path);
}

function definedProps<T extends Record<string, unknown>>(props: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(props).filter(([, propValue]) => propValue !== undefined)
  ) as Partial<T>;
}

function localSessionRecord(value: unknown): AcpxLocalSessionRecord {
  if (!isRecord(value)) {
    throw new Error('acpx sessions list returned a non-object record');
  }
  const recordId = validStringProp(value.acpxRecordId);
  if (recordId === undefined) {
    throw new Error('acpx sessions list returned a record without acpxRecordId');
  }
  return {
    recordId,
    ...definedProps({
      acpSessionId: validStringProp(value.acpSessionId),
      name: validStringProp(value.name),
      cwd: validStringProp(value.cwd),
      closedAtMs: validTimeProp(value.closedAt),
      lastUsedAtMs: validTimeProp(value.lastUsedAt),
      agentStartedAtMs: validTimeProp(value.agentStartedAt),
      lastPromptAtMs: validTimeProp(value.lastPromptAt),
      eventLogActivePath: eventLogActivePath(value.eventLog),
    }),
    closed: value.closed === true,
  };
}

/** The resolved ledger identity is not an acpx-local record. Archive
 *  treats this as backend-unavailable evidence (the journal writer may
 *  still archive bro-managed rows); prune treats it as a hard refusal. */
export class AcpxArchiveRecordMissingError extends Error {
  constructor(session: string) {
    super(`acpx archive identity ${session} resolved to no local record`);
    this.name = 'AcpxArchiveRecordMissingError';
  }
}

function archiveIdentityMatches(
  record: AcpxLocalSessionRecord,
  key: ArchiveSessionKey,
  cwd: string | undefined
): boolean {
  const identities = [record.acpSessionId, record.recordId, record.name];
  if (!identities.includes(key.name)) return false;
  if (cwd === undefined) return true;
  return record.cwd === cwd;
}

/** One `acpx <agent> sessions list --local` spawn, validated. */
async function listLocalSessionRecords(
  agent: string,
  options: AcpxCliOptions
): Promise<AcpxLocalSessionRecord[]> {
  const listed = await runAcpxArgv<unknown>([agent, 'sessions', 'list', '--local'], options);
  if (!Array.isArray(listed)) {
    throw new Error(`acpx ${agent} sessions list --local returned non-array JSON`);
  }
  return listed.map(localSessionRecord);
}

/** Per-agent memo for `sessions list --local` (bro-vvlzr). A machine-wide
 *  archive enumeration probes one liveness per SESSION, but the list
 *  answer is per AGENT — sessions sharing an agent share one spawn
 *  instead of scaling the sweep's spawn count with the ledger. Keyed by
 *  the agent token exactly (argv identity, never cwd-scoped: `--local`
 *  is machine-wide for the agent; the cwd filter applies to matching,
 *  not to listing). Mirrors archive.ts's RegistryReadCache idiom: the
 *  promise itself is memoized so concurrent probes of one agent join
 *  the same in-flight spawn, and a REJECTED read is evicted so one
 *  transient acpx failure retries on the next session rather than
 *  replaying machine-wide. The cache's lifetime is one enumeration —
 *  export/prune resolution deliberately re-lists because record state
 *  (closed, presence) is the destructive operation's evidence. */
export type AcpxLocalSessionsCache = Map<string, Promise<AcpxLocalSessionRecord[]>>;

export function createAcpxLocalSessionsCache(): AcpxLocalSessionsCache {
  return new Map();
}

function listLocalSessionRecordsCached(
  agent: string,
  options: AcpxCliOptions,
  cache: AcpxLocalSessionsCache | undefined
): Promise<AcpxLocalSessionRecord[]> {
  if (cache === undefined) {
    return listLocalSessionRecords(agent, options);
  }
  const hit = cache.get(agent);
  if (hit !== undefined) {
    return hit;
  }
  const read = listLocalSessionRecords(agent, options);
  cache.set(agent, read);
  read.catch(() => {
    if (cache.get(agent) === read) cache.delete(agent);
  });
  return read;
}

/** Resolve bro's `<host>:<sid>` archive identity against acpx's local
 *  records before invoking a name-scoped CLI verb. acpx 0.24's export
 *  positional is a session NAME, while bro's sid is usually the ACP session
 *  id (or occasionally the acpx record id); passing it straight through
 *  would silently address the wrong session or none. No unique record is a
 *  hard failure — archival must never guess identity. */
async function resolveArchiveRecord(
  key: ArchiveSessionKey,
  cwd: string | undefined,
  options: AcpxCliOptions,
  cache?: AcpxLocalSessionsCache
): Promise<AcpxLocalSessionRecord | undefined> {
  const records = await listLocalSessionRecordsCached(key.agent, options, cache);
  const matches = records.filter(record => archiveIdentityMatches(record, key, cwd));
  if (matches.length === 0) return undefined;
  if (matches.length !== 1) {
    throw new Error(
      `acpx archive identity ${key.agent}:${key.name} resolved to ${matches.length} local record(s)`
    );
  }
  return matches[0];
}

export type AcpxArchiveLivenessState = 'active' | 'inactive' | 'unverifiable' | 'missing';

/** acpx-native liveness evidence. `observedAt` is the newest timestamped
 *  transition behind the state (close, prompt/owner start, or turn-lock
 *  publication), NOT the probe wall-clock time; archive fusion compares it
 *  with journal rows so newer bro journal evidence can win. */
export interface AcpxArchiveLiveness {
  state: AcpxArchiveLivenessState;
  recordId?: string;
  observedAt?: number;
  reason: string;
}

interface AcpxRuntimeEvidence {
  state: Exclude<AcpxArchiveLivenessState, 'missing'>;
  observedAt?: number;
  reason: string;
}

const runtimeEvidence = (
  state: AcpxRuntimeEvidence['state'],
  reason: string,
  observedAt?: number
): AcpxRuntimeEvidence => ({
  state,
  reason,
  ...(observedAt === undefined ? {} : { observedAt }),
});

const newestTime = (...times: (number | undefined)[]): number | undefined =>
  times
    .filter((value): value is number => value !== undefined)
    .reduce<number | undefined>(
      (newest, value) => (newest === undefined || value > newest ? value : newest),
      undefined
    );

const recordObservedAt = (record: AcpxLocalSessionRecord): number | undefined =>
  newestTime(
    record.closedAtMs,
    record.lastUsedAtMs,
    record.agentStartedAtMs,
    record.lastPromptAtMs
  );

function statusArgv(key: ArchiveSessionKey, record: AcpxLocalSessionRecord): string[] {
  if (record.cwd === undefined) {
    throw new Error('acpx status probe requires the session record cwd');
  }
  // `--cwd` is a global acpx option and must precede the agent token; the
  // record's own cwd binds status to exactly the resolved session scope.
  return [
    '--cwd',
    record.cwd,
    key.agent,
    'status',
    ...(record.name === undefined ? [] : ['--session', record.name]),
  ];
}

function turnLockPath(record: AcpxLocalSessionRecord): string | undefined {
  const activePath = record.eventLogActivePath;
  if (activePath === undefined || !isAbsolute(activePath)) return undefined;
  const safeId = encodeURIComponent(record.recordId);
  if (basename(activePath) !== `${safeId}.stream.ndjson`) return undefined;
  // acpx 0.24 derives `<safe-id>.stream.lock` beside the active stream the
  // public `--local` record exposes as eventLog.active_path.
  return join(dirname(activePath), `${safeId}.stream.lock`);
}

type PidLiveness = 'alive' | 'dead' | 'unknown';

const turnPidEvidence = {
  alive: { state: 'active', reason: 'live acpx turn lock' },
  dead: { state: 'inactive', reason: 'stale acpx turn lock' },
  unknown: { state: 'unverifiable', reason: 'acpx turn lock owner is unverifiable' },
} as const satisfies Record<PidLiveness, { state: AcpxRuntimeEvidence['state']; reason: string }>;

function probePid(pid: number): PidLiveness {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (isRecord(error) && error.code === 'ESRCH') return 'dead';
    if (isRecord(error) && error.code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function lockPayloadPid(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const pid = value.pid;
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** One pinned read of the lock path: open, fstat and read share a single
 *  descriptor, so content and mtime are the same lock-file generation even
 *  when acpx atomically replaces the path. O_NONBLOCK keeps a FIFO at the
 *  path from parking the probe on a writer that never comes, and the
 *  regular-file check keeps a device path from streaming unbounded data. */
async function readTurnLockPinned(path: string): Promise<{ raw: string; observedAt: number }> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is bound to the exact encodeURIComponent(recordId) leaf in the acpx-exposed session stream directory
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('acpx turn lock is not a regular file');
    return { raw: await handle.readFile('utf8'), observedAt: info.mtimeMs };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** A live acpx turn lock is turn evidence; a missing or dead-pid lock is
 *  absence of a turn. Anything malformed/unreadable is unverifiable and
 *  therefore fails closed in the caller. PID reuse can only over-report a
 *  stale lock as live, never under-report a dead owner as gone. */
async function turnLockEvidence(record: AcpxLocalSessionRecord): Promise<AcpxRuntimeEvidence> {
  const path = turnLockPath(record);
  if (path === undefined)
    return runtimeEvidence('unverifiable', 'acpx turn lock path is unverifiable');
  let raw: string;
  let observedAt: number;
  try {
    const pinned = await readTurnLockPinned(path);
    raw = pinned.raw;
    observedAt = pinned.observedAt;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return runtimeEvidence('inactive', 'no acpx turn lock');
    }
    return runtimeEvidence('unverifiable', 'acpx turn lock is unreadable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    void error;
    return runtimeEvidence('unverifiable', 'acpx turn lock is malformed', observedAt);
  }
  const pid = lockPayloadPid(parsed);
  if (pid === undefined) {
    return runtimeEvidence('unverifiable', 'acpx turn lock owner is malformed', observedAt);
  }
  const mapped = turnPidEvidence[probePid(pid)];
  return runtimeEvidence(mapped.state, mapped.reason, observedAt);
}

function statusRecordMatches(payload: unknown, record: AcpxLocalSessionRecord): boolean {
  return isRecord(payload) && payload.acpxRecordId === record.recordId;
}

async function ownerEvidence(
  key: ArchiveSessionKey,
  record: AcpxLocalSessionRecord,
  options: AcpxCliOptions
): Promise<AcpxRuntimeEvidence> {
  const status: unknown = await runAcpxArgv(statusArgv(key, record), options);
  if (!statusRecordMatches(status, record)) {
    return runtimeEvidence('unverifiable', 'acpx status did not bind to the resolved record');
  }
  const state = isRecord(status) ? status.status : undefined;
  if (state === 'alive') return runtimeEvidence('active', 'acpx queue owner is alive');
  if (state === 'idle') return turnLockEvidence(record);
  return runtimeEvidence('unverifiable', 'acpx queue owner state is unavailable');
}

const withRecordTime = (
  evidence: AcpxRuntimeEvidence,
  record: AcpxLocalSessionRecord
): AcpxRuntimeEvidence =>
  runtimeEvidence(
    evidence.state,
    evidence.reason,
    newestTime(evidence.observedAt, recordObservedAt(record))
  );

/** Probe acpx-native runtime evidence for one archive identity. `missing`
 *  means the identity is not an acpx-local record; every backend/protocol
 *  failure is `unverifiable`, never silently inactive. Closed records are
 *  inactive without a status probe. Open records require acpx's owner
 *  status plus the turn lock: an alive owner blocks because acpx export
 *  itself refuses locked/running sessions, while only `idle` + no live
 *  turn lock is inactive evidence. */
export async function probeArchiveSessionLiveness(
  session: string,
  cwd?: string,
  options: AcpxCliOptions = {},
  listCache?: AcpxLocalSessionsCache
): Promise<AcpxArchiveLiveness> {
  const key = splitArchiveSessionKey(session);
  try {
    const record = await resolveArchiveRecord(key, cwd, options, listCache);
    if (record === undefined) {
      return { state: 'missing', reason: 'no acpx-local record' };
    }
    if (record.closed) {
      const evidence = runtimeEvidence(
        'inactive',
        'acpx record is closed',
        recordObservedAt(record)
      );
      return { ...evidence, recordId: record.recordId };
    }
    const evidence = withRecordTime(await ownerEvidence(key, record, options), record);
    return { ...evidence, recordId: record.recordId };
  } catch (error) {
    void error;
    return { state: 'unverifiable', reason: 'acpx runtime status is unavailable' };
  }
}

function exportArgv(
  key: ArchiveSessionKey,
  record: AcpxLocalSessionRecord,
  destination: string,
  cwd: string | undefined
): string[] {
  return [
    key.agent,
    'sessions',
    'export',
    ...(record.name === undefined ? [] : [record.name]),
    '--output',
    destination,
    ...(cwd === undefined ? [] : ['--cwd', cwd]),
  ];
}

function assertExactPruneSelection(session: string, ids: string[], recordId: string): void {
  if (ids.length !== 1) {
    throw new Error(
      `acpx selective prune unavailable for ${session}: agent-wide dry-run selects ${ids.length} closed record(s)`
    );
  }
  if (ids[0] !== recordId) {
    throw new Error(
      `acpx selective prune unavailable for ${session}: agent-wide dry-run selects a different record`
    );
  }
}

function pruneArgv(key: ArchiveSessionKey, cutoff: string, dryRun: boolean): string[] {
  return [key.agent, 'sessions', 'prune', ...(dryRun ? ['--dry-run'] : []), '--before', cutoff];
}

function dryRunPruneIds(
  key: ArchiveSessionKey,
  cutoff: string,
  options: AcpxCliOptions
): Promise<string[]> {
  return runAcpxArgv<AcpxPruneResult>(pruneArgv(key, cutoff, true), options).then(dry =>
    prunedRecordIds(dry)
  );
}

function exportedRecordId(exported: unknown): unknown {
  if (!isRecord(exported)) return undefined;
  const session = exported.session;
  return isRecord(session) ? session.record_id : undefined;
}

/** Name/cwd lookup is a lossy selector for closed historical records:
 *  the portable document itself carries the authoritative record id.
 *  Verify it before bro writes provenance that could authorize pruning
 *  the session we intended to archive rather than a same-name sibling. */
async function readExportedRecordId(destination: string): Promise<unknown> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- destination is the fresh archive-dir-confined export path this invocation just wrote
  const exported: unknown = JSON.parse(await readFile(destination, 'utf8'));
  return exportedRecordId(exported);
}

/** The facade's optional metadata envelope for export callers. The method
 *  remains `unknown`-typed for alternate archive clients, but the acpx
 *  implementation returns this shape so archive provenance can carry the
 *  exact verified record id into prune. */
export function acpxExportResultRecordId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return nonEmptyString(value.recordId) ? value.recordId : undefined;
}

/** Pure validation — synchronous by nature: the mismatch is a protocol
 *  violation the caller learns as an ordinary thrown error, not a
 *  rejection needing an awaiting caller at the throw site. */
function assertRecordMatches(
  session: string,
  actual: unknown,
  record: AcpxLocalSessionRecord
): void {
  if (actual !== record.recordId) {
    // the foreign document's content is deliberately not echoed into the
    // error — an unexpected record id is operator evidence enough, and
    // interpolating unvalidated export content is an injection surface
    throw new Error(
      `acpx export for ${session} wrote a record whose id does not match the expected ${record.recordId}`
    );
  }
}

/** The archive-only seam; callers never need to construct acpx argv.
 *  acpx 0.24 exposes export/import/prune only under `<agent> sessions`.
 *  Prune has no selective-session argument upstream, so this seam first
 *  dry-runs the agent-wide prune and refuses unless the closed set it
 *  would delete is exactly the requested record. That keeps bro's
 *  "no archive, no prune" invariant safe instead of silently deleting
 *  unrelated closed sessions; upstream selective prune is the deep fix. */
export function createArchiveClient(options: AcpxCliOptions = {}): AcpxArchiveClient {
  return {
    exportSession: async (session, destination, cwd) => {
      const key = splitArchiveSessionKey(session);
      const record = await resolveArchiveRecord(key, cwd, options);
      if (record === undefined) throw new AcpxArchiveRecordMissingError(session);
      const result = await runAcpxArgv(exportArgv(key, record, destination, cwd), options);
      assertRecordMatches(session, await readExportedRecordId(destination), record);
      return { recordId: record.recordId, result };
    },
    importSession: async archive => {
      const agent = await agentNameFromArchive(archive);
      return runAcpxArgv([agent, 'sessions', 'import', archive], options);
    },
    pruneSession: async (session, cwd) => {
      const key = splitArchiveSessionKey(session);
      // acpx still exposes no record selector. Freeze the prune cutoff before
      // record resolution so a close during that RPC is outside the destructive
      // invocation's selection window (`closedAt < cutoff`). The same cutoff is
      // revalidated immediately before prune; the residual race is a close whose
      // timestamp precedes the cutoff but whose record write becomes visible
      // only after the second dry-run read.
      const cutoff = new Date().toISOString();
      const record = await resolveArchiveRecord(key, cwd, options);
      if (record === undefined) throw new AcpxArchiveRecordMissingError(session);
      assertExactPruneSelection(
        session,
        await dryRunPruneIds(key, cutoff, options),
        record.recordId
      );
      assertExactPruneSelection(
        session,
        await dryRunPruneIds(key, cutoff, options),
        record.recordId
      );
      return runAcpxArgv(pruneArgv(key, cutoff, false), options);
    },
  };
}

export interface AcpxFacade {
  runtime: SharedAcpRuntime;
  archive: AcpxArchiveClient;
  findSession(input: {
    sessionKey: string;
    agent: string;
    cwd?: string;
  }): ReturnType<SharedAcpRuntime['findSession']>;
  status(handle: AcpRuntimeHandle): Promise<AcpRuntimeStatus>;
  watch(handle: AcpRuntimeHandle, signal?: AbortSignal): AsyncIterable<SessionWatchEvent>;
  close(handle: AcpRuntimeHandle, reason?: string): Promise<void>;
  /** Kept on the facade so ACP consumers have one stable result shape. */
  verdict: (value: RetentionVerdict) => RetentionVerdict;
}

export function createAcpxFacade(
  runtimeOptions: SharedAcpRuntimeOptions,
  cliOptions: AcpxCliOptions = {}
): AcpxFacade {
  const runtime = createSharedAcpRuntime(runtimeOptions);
  return {
    runtime,
    archive: createArchiveClient(cliOptions),
    findSession: input => runtime.findSession(input),
    status: handle => runtime.getStatus({ handle }),
    watch: (handle, signal) => runtime.watchSession({ handle, signal }),
    close: (handle, reason = 'closed by bro') => runtime.close({ handle, reason }),
    verdict: value => value,
  };
}

export * from './sidecar.ts';
