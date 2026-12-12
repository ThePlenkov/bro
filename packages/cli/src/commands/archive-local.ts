/**
 * The `_bro/` local surface behind the acp-proxy interception (spec
 * bro-acpx §5) — the seam leg the pump calls for every `_bro/` method.
 *
 *   _bro/archiveStatus → { archivable, blockedBy: [...], led }
 *   _bro/archive       → runs archive run for the session's worktree
 *                        and returns the export path(s)
 *
 * The proxy pump owns the interception mechanics; this module owns the
 * archive answer. Both methods scope to the session/new-bound cwd —
 * never the proxy's own cwd, same rule as every other seam leg.
 */
import type { PaneLed } from '@broject/acp-session';
import type { AcpxArchiveClient } from '@broject/acpx';
import type { SessionJournalRow } from '@broject/session-store';
import {
  archiveStatusRows,
  defaultArchiveDir,
  defaultArchiveSessions,
  defaultGitEdges,
  runArchiveCommand,
  type ArchiveDeps,
  type ArchiveGitEdges,
  type ArchiveSession,
} from './archive.ts';
import { type SessionStoreComposition } from '../session-store.ts';

export interface BroLocalDeps {
  sessions?: () => Promise<ArchiveSession[]> | ArchiveSession[];
  edges?: ArchiveGitEdges;
  store?: SessionStoreComposition;
  archiveClient?: AcpxArchiveClient;
  archiveDir?: string;
  journalRows?: (session: ArchiveSession) => SessionJournalRow[] | undefined;
}

/** The sessions bound to one worktree — plus, when the caller names a
 *  sessionId, any ledger row whose sid matches. The archive question is
 *  always about a worktree's sessions: the ledger is bro's enumeration. */
async function sessionsForCwd(
  cwd: string,
  deps: BroLocalDeps,
  sessionId?: string
): Promise<ArchiveSession[]> {
  const all = await (deps.sessions !== undefined
    ? Promise.resolve(deps.sessions())
    : defaultArchiveSessions(cwd));
  return all.filter(s => s.cwd === cwd || (sessionId !== undefined && s.sid === sessionId));
}

/** `_bro/archiveStatus` — the merged verdict over the worktree's
 *  sessions: one blocked row blocks the answer, and its reasons ride
 *  (deduped, first-seen order). No sessions bound here is not proof of
 *  archivable — an unreadable store fails closed upstream, so an empty
 *  set answers archivable only when the enumeration itself succeeded. */
/** The LED one blocked row owns, else the first row's — idle when the
 *  table is empty. Extracted: the nesting here is a decision ladder,
 *  not an expression. */
function pickPaneLed(
  blocked: { verdict: { led: PaneLed } } | undefined,
  rows: readonly { verdict: { led: PaneLed } }[]
): PaneLed {
  if (blocked !== undefined) return blocked.verdict.led;
  if (rows.length === 0) return { state: 'idle' };
  return rows.at(0)?.verdict.led ?? { state: 'idle' };
}

export async function broArchiveStatus(
  cwd: string,
  sessionId: string | undefined,
  deps: BroLocalDeps = {}
): Promise<{ archivable: boolean; blockedBy: string[]; led: PaneLed }> {
  const edges = deps.edges ?? defaultGitEdges();
  const sessions = await sessionsForCwd(cwd, deps, sessionId);
  const rows = archiveStatusRows(sessions, edges);
  const blockedBy: string[] = [];
  for (const row of rows) {
    for (const b of row.verdict.blockedBy) {
      if (!blockedBy.includes(b)) blockedBy.push(b);
    }
  }
  const blocked = rows.find(row => !row.verdict.archivable);
  const led = pickPaneLed(blocked, rows);
  return { archivable: blockedBy.length === 0, blockedBy, led };
}

/** `_bro/archive` — run the export for the worktree's archivable
 *  sessions; the answer carries the export paths (and the skips) so a
 *  thin client can paint what happened. A blocked worktree is an error —
 *  the client asked for a deletion-adjacent act the verdict forbids. */
/** The ArchiveDeps projection of the seam deps — present fields carry,
 *  absent fields fall to the command's own production wiring. */
function archiveDepsFor(cwd: string, deps: BroLocalDeps, out: (line: string) => void): ArchiveDeps {
  return {
    dir: cwd,
    ...(deps.sessions === undefined ? {} : { sessions: deps.sessions }),
    ...(deps.edges === undefined ? {} : { edges: deps.edges }),
    ...(deps.store === undefined ? {} : { store: deps.store }),
    ...(deps.archiveClient === undefined ? {} : { archiveClient: deps.archiveClient }),
    archiveDir: deps.archiveDir ?? defaultArchiveDir(cwd),
    ...(deps.journalRows === undefined ? {} : { journalRows: deps.journalRows }),
    out,
  };
}

export async function broArchiveRun(
  cwd: string,
  sessionId: string | undefined,
  deps: BroLocalDeps = {}
): Promise<{ exported: string[]; skipped: string[] }> {
  const lines: string[] = [];
  const sessionArgs = sessionId === undefined ? [] : ['--session', sessionId];
  const code = await runArchiveCommand(
    ['run', ...sessionArgs],
    archiveDepsFor(cwd, deps, line => lines.push(line))
  );
  const exported = lines
    .filter(l => l.startsWith('exported '))
    .map(l => (l.slice('exported '.length).split(' → ')[1] ?? '').split(' ')[0])
    .filter(path => path !== '');
  const skipped = lines.filter(l => l.startsWith('skipped ')).map(l => l.slice('skipped '.length));
  if (code !== 0 && exported.length === 0) {
    throw new Error(lines.join('; ') || 'archive run failed');
  }
  return { exported, skipped };
}

/** The seam leg — method dispatch for the closed `_bro/` prefix.
 *  Deliberately NOT async: validation failures (unknown method, no
 *  cwd binding) are synchronous protocol errors the pump shapes into
 *  JSON-RPC errors from its invocation try/catch — an async body would
 *  mix two error channels (sync validation vs operational rejection)
 *  into one, and a scanner cannot tell them apart. Unknown methods
 *  throw: the prefix set stays closed rather than silently growing a
 *  forward hole. */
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
      return broArchiveStatus(cwd, sessionId, deps);
    case '_bro/archive':
      return broArchiveRun(cwd, sessionId, deps);
    default:
      throw new Error(`unknown _bro method: ${method}`);
  }
}
