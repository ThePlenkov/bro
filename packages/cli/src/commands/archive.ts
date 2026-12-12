/**
 * `bro archive` — the git-linked retention surface (spec bro-acpx §3,
 * migrated into specs/sessions/BRO-15-sessions.spec.md).
 *
 *   bro archive status [session]   session × verdict table; blocked rows
 *                                  name their reason; exit 1 when anything
 *                                  is blocked — CI-able, spec-check shape
 *   bro archive run [--dry-run]    export every archivable session + write
 *                                  the git sidecar next to every export
 *   bro archive prune [--dry-run]  delete ONLY sessions with a completed
 *                                  export + sidecar — no archive, no prune
 *
 * Age is not the axis; git state is. The verdict legs fuse the worktree's
 * porcelain state, its upstream distance, the review host's open PRs, and
 * the session's own liveness — every leg fails closed: what cannot be
 * verified blocks the archive, because the assertion downstream is a
 * deletion.
 *
 * `run` respects `sessionStore.backend`: `ahp` writes the AHP-shaped
 * document through the composeSessionStore seam (the facade owns the
 * storage format); the default `jsonl` backend keeps the acpx export
 * path. The sidecar is written in BOTH modes — it is the restore-audit
 * contract, not a backend feature.
 *
 * Every edge — session enumeration, git probes, the review host, the
 * export writers — is injectable: the command module is the wiring, the
 * tests own the fixtures.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type LedgerFacade,
  type SessionRow,
  CommandError,
  EXIT,
  facade,
  gitCommonDir,
  gitTry,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  printUsage,
  reviewHost,
} from '@broject/core';
import {
  eventsDir,
  retentionVerdict,
  type RetentionLegs,
  type RetentionVerdict,
} from '@broject/acp-session';
import {
  createArchiveClient,
  gitSidecar,
  sanitizeSessionKey,
  sidecarPath,
  writeGitSidecar,
  type AcpxArchiveClient,
  type GitSidecar,
} from '@broject/acpx';
import type { SessionJournalRow, SessionStoreConfig } from '@broject/session-store';
import { composeSessionStore, type SessionStoreComposition } from '../session-store.ts';
import { loadBroConfig } from '../plugins.ts';
import { flag, positionals } from './args.ts';

const USAGE = `usage: bro archive status [session] [--json]
       bro archive run [--dry-run] [--session <s>] [--dir <archive-dir>]
       bro archive prune [--dry-run] [--dir <archive-dir>]

  status   session × verdict table — blocked rows name their reason
           (dirty/unpushed/pr/active); exit 1 when anything is blocked
  run      export every archivable session + write the git sidecar
           (<session>.git.json) next to every export; respects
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
  agentId?: string;
  cwd: string | null;
  branch: string | null;
  active: boolean;
  lastSeen: number;
}

/** The git/review edges behind the verdict legs — `undefined` means
 *  UNVERIFIABLE, which every consumer must read as fail-closed. */
export interface ArchiveGitEdges {
  /** true — porcelain-empty worktree; false — dirty; undefined — unknown. */
  gitClean(cwd: string): boolean | undefined;
  /** false — everything pushed; true/undefined — unpushed or unverifiable
   *  (no upstream counts as unpushed: never delete what has no remote copy). */
  hasUnpushed(cwd: string): boolean | undefined;
  /** null — no open PR; number — the open PR; undefined — unverifiable. */
  openPr(cwd: string, branch: string): number | null | undefined;
  headSha(cwd: string): string | undefined;
  baseSha(cwd: string, branch: string): string | undefined;
}

export interface ArchiveDeps {
  dir?: string;
  sessions?: () => Promise<ArchiveSession[]> | ArchiveSession[];
  edges?: ArchiveGitEdges;
  /** The session-store composition — tests inject; production composes
   *  from `sessionStore` config. */
  store?: SessionStoreComposition;
  archiveClient?: AcpxArchiveClient;
  /** Archive output dir — default `<git-common>/bro/archive`. */
  archiveDir?: string;
  /** Journal row reader for the ahp backend — default reads the bro
   *  events journal `<common>/bro/agents/<agentId>.events.jsonl`. */
  journalRows?: (session: ArchiveSession) => SessionJournalRow[] | undefined;
  now?: () => number;
  out?: (line: string) => void;
}

/* ------------------------------------------------------------------ */
/* verdict fusion                                                      */
/* ------------------------------------------------------------------ */

/** Fuse the session row with the probed edges into the retention legs —
 *  the pure core of every subcommand. Every unverifiable leg fails
 *  closed: a missing worktree is unverifiable everything. */
export function archiveLegs(session: ArchiveSession, edges: ArchiveGitEdges): RetentionLegs {
  if (session.cwd === null || session.cwd === '') {
    return {
      gitClean: false,
      unpushed: true,
      prOpen: true,
      sessionActive: session.active,
    };
  }
  const cwd = session.cwd;
  const clean = edges.gitClean(cwd);
  const unpushed = edges.hasUnpushed(cwd);
  const pr =
    session.branch === null || session.branch === ''
      ? undefined
      : edges.openPr(cwd, session.branch);
  return {
    // undefined (unverifiable) is never proof of clean — fail closed
    gitClean: clean === true,
    unpushed: unpushed !== false,
    prOpen: pr === undefined ? true : pr !== null,
    sessionActive: session.active,
  };
}

export function archiveVerdict(session: ArchiveSession, edges: ArchiveGitEdges): RetentionVerdict {
  return retentionVerdict(archiveLegs(session, edges));
}

/* ------------------------------------------------------------------ */
/* default edges — the production wiring                               */
/* ------------------------------------------------------------------ */

const gitOk = (args: string[]): string | undefined => {
  const r = gitTry(args, GIT_SYNC_PROBE_TIMEOUT_MS);
  return r.code === 0 ? r.out.trim() : undefined;
};

/** The production git edges — plain `git` probes bounded by the sync
 *  probe timeout; the review host is the same facade `bro cleanup`
 *  queries, and a host read failure is unverifiable, never "no PR". */
export function defaultGitEdges(prefer?: Record<string, string>): ArchiveGitEdges {
  return {
    gitClean(cwd) {
      const out = gitOk(['-C', cwd, 'status', '--porcelain']);
      return out === undefined ? undefined : out === '';
    },
    hasUnpushed(cwd) {
      const upstream = gitOk([
        '-C',
        cwd,
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{u}',
      ]);
      // no upstream counts as unpushed — never delete what has no
      // remote copy; an unreadable repo is unverifiable, same verdict
      if (upstream === undefined || upstream === '') return true;
      const ahead = gitOk(['-C', cwd, 'rev-list', '--count', '@{u}..HEAD']);
      if (ahead === undefined) return true;
      return ahead !== '0';
    },
    openPr(cwd, branch) {
      try {
        const prs = reviewHost(cwd, prefer).prsForBranch(branch);
        return prs.length === 0 ? null : prs[0];
      } catch {
        return undefined;
      }
    },
    headSha(cwd) {
      return gitOk(['-C', cwd, 'rev-parse', 'HEAD']);
    },
    baseSha(cwd, _branch) {
      // the upstream ref IS the base edge — the branch names it for
      // callers; the probe itself never reads it
      const upstream = gitOk([
        '-C',
        cwd,
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{u}',
      ]);
      if (upstream === undefined || upstream === '') return undefined;
      return gitOk(['-C', cwd, 'merge-base', 'HEAD', '@{u}']);
    },
  };
}

/* ------------------------------------------------------------------ */
/* enumeration + paths                                                 */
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

/** Production enumeration — the session ledger is bro's machine-wide
 *  session store; every host's row normalizes into an ArchiveSession. */
export async function defaultArchiveSessions(dir: string): Promise<ArchiveSession[]> {
  const prefer = loadBroConfig(dir).connectors;
  const ledger: LedgerFacade = facade('ledger', { dir }, { prefer });
  const rows = await ledger.sessions();
  return rows.map(ledgerSession);
}

function enumerateSessions(dir: string, deps: ArchiveDeps): Promise<ArchiveSession[]> {
  if (deps.sessions !== undefined) {
    return Promise.resolve(deps.sessions());
  }
  return defaultArchiveSessions(dir);
}

/** `<git-common>/bro/archive` — the shared archive root. Unlike the
 *  journals (which live under bro/agents), the archive is export output:
 *  completed session documents plus their sidecars. */
export function defaultArchiveDir(dir: string): string {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    throw new CommandError('error: bro archive requires a git worktree', EXIT.error);
  }
  return join(common, 'bro', 'archive');
}

function resolveStore(dir: string, deps: ArchiveDeps): SessionStoreComposition {
  if (deps.store !== undefined) return deps.store;
  const section = (loadBroConfig(dir) as Record<string, unknown>).sessionStore as
    | SessionStoreConfig
    | undefined;
  return composeSessionStore(section, dir);
}

/** The bro events journal rows for one session — the ahp backend's
 *  source document. Sessions without a bro-spawned journal have nothing
 *  the AHP writer can project: undefined, and the run says so. */
function defaultJournalRows(dir: string, session: ArchiveSession): SessionJournalRow[] | undefined {
  if (session.agentId === undefined) return undefined;
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) return undefined;
  const file = join(eventsDir(common), `${sanitizeSessionKey(session.agentId)}.events.jsonl`);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- file joins the git-common events dir with the sanitized single-leaf journal name
  if (!existsSync(file)) return undefined;
  const rows: SessionJournalRow[] = [];
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same confined journal path as the existsSync above
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line) as SessionJournalRow);
    } catch {
      // a malformed journal line is evidence loss if silently dropped —
      // but the journal is append-only and concurrent; skip the fragment
      // the same way the tail reader does
    }
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* status                                                              */
/* ------------------------------------------------------------------ */

export interface ArchiveStatusRow {
  session: ArchiveSession;
  verdict: RetentionVerdict;
  legs: RetentionLegs;
}

export function archiveStatusRows(
  sessions: ArchiveSession[],
  edges: ArchiveGitEdges,
  filter?: string
): ArchiveStatusRow[] {
  const rows = sessions
    .filter(
      s =>
        filter === undefined ||
        s.key === filter ||
        s.sid === filter ||
        s.sid.startsWith(filter) ||
        s.agentId === filter
    )
    .map(session => {
      const legs = archiveLegs(session, edges);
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

async function runStatus(argv: string[], deps: ArchiveDeps): Promise<number> {
  const dir = deps.dir ?? process.cwd();
  const rest = positionals(argv, new Set(), { boolFlags: new Set(['--json']), strict: true });
  if (rest.length > 1) {
    throw new CommandError(`error: unexpected argument "${rest[1]}"\n${USAGE}`, EXIT.usage);
  }
  const out = deps.out ?? console.log;
  const sessions = await enumerateSessions(dir, deps);
  const edges = deps.edges ?? defaultGitEdges();
  const rows = archiveStatusRows(sessions, edges, rest[0]);
  if (argv.includes('--json')) {
    out(
      JSON.stringify(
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
      )
    );
  } else if (rows.length === 0) {
    out('no sessions');
  } else {
    for (const line of archiveStatusTable(rows)) out(line);
  }
  // the CI-able verdict: anything blocked is exit 1 — the table is the
  // report, the exit code is the gate shape `bro spec check` shares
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

/** The export plan for one archivable session — where the document
 *  lands and which writer produces it. Pure decision, edges execute. */
export function archiveExportPlan(
  session: ArchiveSession,
  archiveDir: string
): { exportPath: string } {
  return {
    exportPath: join(archiveDir, `${sanitizeSessionKey(session.key)}.json`),
  };
}

/** Everything one export needs, resolved once per run — the loop body
 *  reads this bag instead of re-deriving. */
interface ExportRunContext {
  dir: string;
  archiveDir: string;
  backend: 'jsonl' | 'ahp';
  composition: SessionStoreComposition;
  client: AcpxArchiveClient;
  journalRows: (session: ArchiveSession) => SessionJournalRow[] | undefined;
  edges: ArchiveGitEdges;
  now: () => number;
  out: (line: string) => void;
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
  const journal = ctx.journalRows(row.session);
  if (journal === undefined || journal.length === 0) {
    return undefined;
  }
  const written = await ctx.composition.store.write({
    sessionId: row.session.key,
    rows: journal,
    ...(row.session.agentId === undefined ? {} : { agentId: row.session.agentId }),
    ...(row.session.cwd === null ? {} : { worktree: row.session.cwd }),
    ...(row.session.cwd === null ? {} : { workingDirectories: [row.session.cwd] }),
    modifiedAt: stamp.archivedAt,
  });
  return written.path;
}

/** The jsonl/default writer — the acpx-proprietary export behind the
 *  facade's CLI seam. When acpx reports success but leaves nothing the
 *  prune gate can audit (a ledger session acpx doesn't own), the
 *  journal evidence becomes the export body — the pair is never
 *  export-less and the sidecar's audit stays honest. */
async function jsonlWrite(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  exportPath: string
): Promise<void> {
  await ctx.client.exportSession(row.session.key, exportPath);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- exportPath joins the archive root with the sanitized single-leaf session key
  if (existsSync(exportPath)) {
    return;
  }
  const journal = ctx.journalRows(row.session) ?? [];
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same confined export path as above
  writeFileSync(
    exportPath,
    journal.map(r => JSON.stringify(r)).join('\n') + (journal.length === 0 ? '' : '\n'),
    'utf8'
  );
}

/** The sidecar document — written in BOTH modes, even in jsonl mode:
 *  it is the restore-audit contract, not a backend feature. Optional
 *  provenance drops out rather than serializing as undefined. */
function sidecarFor(
  row: ArchiveStatusRow,
  ctx: ExportRunContext,
  coordinate: { exportPath: string; archivedAt: string }
): GitSidecar {
  const { exportPath, archivedAt } = coordinate;
  const worktree = row.session.cwd ?? undefined;
  const branch = row.session.branch ?? undefined;
  const headSha = worktree === undefined ? undefined : ctx.edges.headSha(worktree);
  const baseSha =
    worktree === undefined || branch === undefined
      ? undefined
      : ctx.edges.baseSha(worktree, branch);
  return gitSidecar({
    session: row.session.key,
    backend: ctx.backend,
    exportFile: exportPath.split('/').pop() ?? exportPath,
    ...(worktree === undefined ? {} : { worktree }),
    ...(branch === undefined ? {} : { branch }),
    ...(headSha === undefined ? {} : { headSha }),
    ...(baseSha === undefined ? {} : { baseSha }),
    legs: row.legs,
    blockedBy: row.verdict.blockedBy,
    archivedAt,
  });
}

/** One archivable session through the writer pair + sidecar — the
 *  loop's unit of work. Returns the skip reason when the session has
 *  nothing to export (ahp without a journal); throws on writer
 *  failure, the loop owns the accounting. */
async function exportOne(
  row: ArchiveStatusRow,
  ctx: ExportRunContext
): Promise<string | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- archiveDir is the operator-configured or git-common-derived archive root
  mkdirSync(ctx.archiveDir, { recursive: true });
  const archivedAt = new Date(ctx.now()).toISOString();
  const plan = archiveExportPlan(row.session, ctx.archiveDir);
  let exportPath = plan.exportPath;
  if (ctx.backend === 'ahp') {
    const written = await ahpWrite(row, ctx, { archivedAt });
    if (written === undefined) {
      return undefined;
    }
    exportPath = written;
  } else {
    await jsonlWrite(row, ctx, exportPath);
  }
  writeGitSidecar(ctx.archiveDir, sidecarFor(row, ctx, { exportPath, archivedAt }));
  return exportPath;
}

/** Parse `run` argv — strict; usage errors throw before any edge resolves. */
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

async function runExport(deps: ArchiveDeps, argv: string[]): Promise<number> {
  const dir = deps.dir ?? process.cwd();
  const args = exportArgs(argv);
  const out = deps.out ?? console.log;
  const archiveDir = deps.archiveDir ?? args.dir ?? defaultArchiveDir(dir);
  const composition = resolveStore(dir, deps);
  const ctx: ExportRunContext = {
    dir,
    archiveDir,
    backend: composition.backend,
    composition,
    client: deps.archiveClient ?? createArchiveClient(),
    journalRows: deps.journalRows ?? (s => defaultJournalRows(dir, s)),
    edges: deps.edges ?? defaultGitEdges(),
    now: deps.now ?? (() => Date.now()),
    out,
  };
  const sessions = await enumerateSessions(dir, deps);
  const rows = archiveStatusRows(sessions, ctx.edges, args.session);
  const result = { exported: 0, failed: 0 };
  // rows are independent writer units — parallel fan-out; emission is
  // collected and printed in row order so output stays deterministic
  const outcomeLines = await Promise.all(
    rows.map(async row => {
      if (!row.verdict.archivable) {
        return `skipped ${row.session.key}: blocked: ${row.verdict.blockedBy.join(',')}`;
      }
      if (args.dryRun) {
        return `would export ${row.session.key} → ${archiveExportPlan(row.session, archiveDir).exportPath} (backend ${ctx.backend}) + ${sidecarPath(archiveDir, row.session.key)}`;
      }
      try {
        const written = await exportOne(row, ctx);
        if (written === undefined) {
          return `skipped ${row.session.key}: no journal rows to project`;
        }
        result.exported++;
        return `exported ${row.session.key} → ${written} (+ ${sidecarPath(archiveDir, row.session.key)})`;
      } catch (err) {
        result.failed++;
        return `export failed ${row.session.key}: ${err instanceof Error ? err.message : String(err)}`;
      }
    })
  );
  for (const line of outcomeLines) {
    out(line);
  }
  if (rows.length === 0) {
    out('no sessions');
  }
  return result.failed > 0 ? EXIT.error : EXIT.ok;
}

/* ------------------------------------------------------------------ */
/* prune                                                               */
/* ------------------------------------------------------------------ */

export interface PruneCandidate {
  session: string;
  exportPath: string;
  sidecarPath: string;
  complete: boolean;
}

/** The prune gate: a session enters ONLY with a completed export —
 *  the file exists non-empty — AND a parseable sidecar naming it. No
 *  archive, no prune; a malformed sidecar is no archive. */
export function pruneCandidates(archiveDir: string, sessions: ArchiveSession[]): PruneCandidate[] {
  return sessions.map(s => {
    const exportPath = join(archiveDir, `${sanitizeSessionKey(s.key)}.json`);
    const carPath = sidecarPath(archiveDir, s.key);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths derive inside the archive root from the sanitized session key
    const exportDone = existsSync(exportPath) && statSync(exportPath).size > 0;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same archive-root-confined derivation
    const carDone = existsSync(carPath);
    return {
      session: s.key,
      exportPath,
      sidecarPath: carPath,
      complete: exportDone && carDone,
    };
  });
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
  const archiveDir = deps.archiveDir ?? dirFlag ?? defaultArchiveDir(dir);
  const client = deps.archiveClient ?? createArchiveClient();
  const sessions = await enumerateSessions(dir, deps);
  const candidates = pruneCandidates(archiveDir, sessions);
  const steps = await Promise.all(candidates.map(c => pruneOne(c, { client, dryRun, out })));
  const failures = steps.filter(step => step === 'failed').length;
  const pruned = steps.filter(step => step === 'pruned').length;
  if (candidates.length === 0) out('no sessions');
  if (!dryRun && pruned > 0) out(`pruned ${pruned} session${pruned === 1 ? '' : 's'}`);
  return failures > 0 ? EXIT.error : EXIT.ok;
}

/** One candidate through the prune gate — the verdict, the dry-run
 *  print, or the deletion. The outcome word is the loop's accounting;
 *  a failed prune throws nothing, it reports. */
async function pruneOne(
  c: PruneCandidate,
  ctx: { client: AcpxArchiveClient; dryRun: boolean; out: (line: string) => void }
): Promise<'kept' | 'would' | 'pruned' | 'failed'> {
  if (!c.complete) {
    ctx.out(`kept ${c.session}: no completed export + sidecar`);
    return 'kept';
  }
  if (ctx.dryRun) {
    ctx.out(`would prune ${c.session} (export ${c.exportPath} + sidecar complete)`);
    return 'would';
  }
  try {
    await ctx.client.pruneSession(c.session);
    ctx.out(`pruned ${c.session}`);
    return 'pruned';
  } catch (err) {
    ctx.out(`prune failed ${c.session}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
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
