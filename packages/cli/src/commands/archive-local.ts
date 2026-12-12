/**
 * The `_bro/` local surface behind the acp-proxy interception (spec
 * bro-acpx §5) — the seam leg the pump calls for every `_bro/` method.
 *
 * Both methods are confined to the session/new-bound cwd by exact string
 * match. A named session must resolve to exactly one row inside that cwd;
 * a foreign-worktree row with the same sid is never retention evidence here.
 */
import type { PaneLed } from '@broject/acp-session';
import type { AcpxArchiveClient } from '@broject/acpx';
import type { SessionJournalRow } from '@broject/session-store';
import {
  archiveRun,
  archiveStatusRows,
  defaultArchiveSessions,
  defaultGitEdges,
  type ArchiveDeps,
  type ArchiveGitEdges,
  type ArchiveSession,
} from './archive.ts';
import type { SessionStoreComposition } from '../session-store.ts';
import { loadBroConfig } from '../plugins.ts';

export interface BroLocalDeps {
  sessions?: (() => Promise<ArchiveSession[]> | ArchiveSession[]) | undefined;
  edges?: ArchiveGitEdges | undefined;
  store?: SessionStoreComposition | undefined;
  archiveClient?: AcpxArchiveClient | undefined;
  archiveDir?: string | undefined;
  journalRows?: ((session: ArchiveSession) => SessionJournalRow[] | undefined) | undefined;
}

/** The exact wire binding every local archive decision is scoped to. */
export interface BroSessionScope {
  cwd: string;
  sessionId?: string | undefined;
}

async function allSessions(cwd: string, deps: BroLocalDeps): Promise<ArchiveSession[]> {
  return deps.sessions !== undefined
    ? Promise.resolve(deps.sessions())
    : defaultArchiveSessions(cwd);
}

const exactSessionMatch = (session: ArchiveSession, sessionId: string): boolean =>
  [session.sid, session.key, session.agentId].includes(sessionId);

/** Exact cwd confinement first, exact session identity second. The CLI's
 *  prefix filter is deliberately not used here: `_bro/archive` is an RPC
 *  act on one bound session, not a fuzzy user query. */
async function sessionsForCwd(
  scope: BroSessionScope,
  deps: BroLocalDeps
): Promise<ArchiveSession[]> {
  const bound = (await allSessions(scope.cwd, deps)).filter(s => s.cwd === scope.cwd);
  const sessionId = scope.sessionId;
  if (sessionId === undefined) return bound;
  const matches = bound.filter(s => exactSessionMatch(s, sessionId));
  if (matches.length === 0) {
    throw new Error(`_bro/archive: session ${scope.sessionId} is not bound to ${scope.cwd}`);
  }
  if (matches.length > 1) {
    throw new Error(`_bro/archive: session ${scope.sessionId} is ambiguous in ${scope.cwd}`);
  }
  return matches;
}

function pickPaneLed(
  blocked: { verdict: { led: PaneLed } } | undefined,
  rows: readonly { verdict: { led: PaneLed } }[]
): PaneLed {
  if (blocked !== undefined) return blocked.verdict.led;
  const first = rows.at(0);
  if (first === undefined) return { state: 'idle' };
  return first.verdict.led;
}

function edgesFor(cwd: string, deps: BroLocalDeps): ArchiveGitEdges {
  return deps.edges ?? defaultGitEdges(loadBroConfig(cwd).connectors);
}

/** `_bro/archiveStatus` — without a session id, the merged verdict over
 *  the worktree's sessions. With one, the answer is that exact row only;
 *  no exact cwd-bound row is an error, never a vacuous archivable verdict. */
export async function broArchiveStatus(
  scope: BroSessionScope,
  deps: BroLocalDeps = {}
): Promise<{ archivable: boolean; blockedBy: string[]; led: PaneLed }> {
  const sessions = await sessionsForCwd(scope, deps);
  const rows = archiveStatusRows(sessions, edgesFor(scope.cwd, deps));
  if (rows.length === 0) {
    return {
      archivable: false,
      blockedBy: ['no cwd-bound session evidence'],
      led: { state: 'unknown', message: 'no cwd-bound session evidence' },
    };
  }
  const blockedBy = [...new Set(rows.flatMap(row => row.verdict.blockedBy))];
  const blocked = rows.find(row => !row.verdict.archivable);
  const led = pickPaneLed(blocked, rows);
  return { archivable: blockedBy.length === 0, blockedBy, led };
}

/** The ArchiveDeps projection of the seam deps. The sessions callback is
 *  ALWAYS the exact cwd-confined projection; production must not pass the
 *  machine-wide ledger into the archive command. */
function archiveDepsFor(
  cwd: string,
  bound: ArchiveSession[],
  deps: BroLocalDeps,
  out: (line: string) => void
): ArchiveDeps {
  return {
    dir: cwd,
    sessions: () => bound,
    edges: deps.edges,
    store: deps.store,
    archiveClient: deps.archiveClient,
    archiveDir: deps.archiveDir,
    journalRows: deps.journalRows,
    out,
  };
}

/** `_bro/archive` — run the export through the command's structured seam
 *  and return the real paths. Any writer failure is a JSON-RPC error, and
 *  a run that exports nothing (including an all-blocked or unmatched set)
 *  is an error rather than a success-shaped answer. */
export async function broArchiveRun(
  scope: BroSessionScope,
  deps: BroLocalDeps = {}
): Promise<{ exported: string[]; skipped: string[] }> {
  const bound = await sessionsForCwd(scope, deps);
  const lines: string[] = [];
  const result = await archiveRun(
    [],
    archiveDepsFor(scope.cwd, bound, deps, line => lines.push(line))
  );
  if (result.failed.length > 0) {
    throw new Error(result.failed.map(f => `${f.session.key}: ${f.error}`).join('; '));
  }
  if (result.exported.length === 0) {
    const detail = result.skipped.map(s => `${s.session.key}: ${s.reason}`).join('; ');
    throw new Error(
      detail === '' ? 'archive run exported nothing' : `archive run exported nothing — ${detail}`
    );
  }
  return {
    exported: result.exported.map(row => row.exportPath),
    skipped: result.skipped.map(row => `${row.session.key}: ${row.reason}`),
  };
}

/** The seam leg — method dispatch for the closed `_bro/` prefix.
 *  Deliberately NOT async: validation failures (unknown method, no
 *  cwd binding) are synchronous protocol errors the pump shapes into
 *  JSON-RPC errors. Unknown methods throw: the prefix set stays closed. */
export function broLocalMethod(
  method: string,
  params: Record<string, unknown> | undefined,
  session: { cwd?: string; sessionId?: string },
  deps: BroLocalDeps = {}
): Promise<unknown> {
  const cwd = session.cwd;
  if (cwd === undefined) {
    throw new Error(`${method}: requires a cwd-bound session`);
  }
  const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : session.sessionId;
  switch (method) {
    case '_bro/archiveStatus':
      return broArchiveStatus({ cwd, sessionId }, deps);
    case '_bro/archive':
      return broArchiveRun({ cwd, sessionId }, deps);
    default:
      throw new Error(`unknown _bro method: ${method}`);
  }
}
