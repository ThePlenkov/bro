import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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

interface AcpxLocalSessionRecord {
  recordId: string;
  acpSessionId?: string;
  name?: string;
  cwd?: string;
}

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

const validStringProp = (value: unknown): string | undefined =>
  nonEmptyString(value) ? value : undefined;

function localSessionRecord(value: unknown): AcpxLocalSessionRecord {
  if (!isRecord(value)) {
    throw new Error('acpx sessions list returned a non-object record');
  }
  const recordId = validStringProp(value.acpxRecordId);
  if (recordId === undefined) {
    throw new Error('acpx sessions list returned a record without acpxRecordId');
  }
  const acpSessionId = validStringProp(value.acpSessionId);
  const name = validStringProp(value.name);
  const cwd = validStringProp(value.cwd);
  return {
    recordId,
    ...(acpSessionId === undefined ? {} : { acpSessionId }),
    ...(name === undefined ? {} : { name }),
    ...(cwd === undefined ? {} : { cwd }),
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

/** Resolve bro's `<host>:<sid>` archive identity against acpx's local
 *  records before invoking a name-scoped CLI verb. acpx 0.24's export
 *  positional is a session NAME, while bro's sid is usually the ACP session
 *  id (or occasionally the acpx record id); passing it straight through
 *  would silently address the wrong session or none. No unique record is a
 *  hard failure — archival must never guess identity. */
async function resolveArchiveRecord(
  key: ArchiveSessionKey,
  cwd: string | undefined,
  options: AcpxCliOptions
): Promise<AcpxLocalSessionRecord | undefined> {
  const listed = await runAcpxArgv<unknown>([key.agent, 'sessions', 'list', '--local'], options);
  if (!Array.isArray(listed)) {
    throw new Error(`acpx ${key.agent} sessions list --local returned non-array JSON`);
  }
  const records = listed.map(localSessionRecord);
  const matches = records.filter(record => archiveIdentityMatches(record, key, cwd));
  if (matches.length === 0) return undefined;
  if (matches.length !== 1) {
    throw new Error(
      `acpx archive identity ${key.agent}:${key.name} resolved to ${matches.length} local record(s)`
    );
  }
  return matches[0];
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

function dryRunPruneIds(key: ArchiveSessionKey, options: AcpxCliOptions): Promise<string[]> {
  return runAcpxArgv<AcpxPruneResult>([key.agent, 'sessions', 'prune', '--dry-run'], options).then(
    dry => prunedRecordIds(dry)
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
      return result;
    },
    importSession: async archive => {
      const agent = await agentNameFromArchive(archive);
      return runAcpxArgv([agent, 'sessions', 'import', archive], options);
    },
    pruneSession: async (session, cwd) => {
      const key = splitArchiveSessionKey(session);
      const record = await resolveArchiveRecord(key, cwd, options);
      if (record === undefined) throw new AcpxArchiveRecordMissingError(session);
      assertExactPruneSelection(session, await dryRunPruneIds(key, options), record.recordId);
      // acpx still exposes only an agent-wide prune. Re-read the closed set
      // immediately before the destructive call: this narrows the dry-run →
      // prune race to milliseconds, while upstream selective prune remains
      // the elimination fix.
      assertExactPruneSelection(session, await dryRunPruneIds(key, options), record.recordId);
      return runAcpxArgv([key.agent, 'sessions', 'prune'], options);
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
