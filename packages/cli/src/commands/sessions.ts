/**
 * `bro sessions` — every agent session on the machine, read from the
 * session ledger (epic spec specs/sessions/bro-izpyk.md "Sessions and
 * resume"; impl spec specs/bro-izpyk.1.2.md).
 *
 *   bro sessions                 all sessions, most recently seen first
 *   bro sessions --project       only sessions of the current project
 *   bro sessions --host claude   one host
 *   bro sessions --live          only sessions live now (derived state)
 *   bro sessions --json          the same rows, machine-readable
 *   bro sessions resume <id|--last|--pick>   run the host's resume argv (F4)
 *
 * The ledger (`facade('ledger')`) drains pending spool rows on every
 * read, so the listing is always fresh — no worker tick, no lock.
 * `bro sessions resume` (F4, bro-izpyk.4) resolves a session and runs
 * its host's `SessionPlane.resumeArgv` — or reports that the host has
 * no resume command bro knows, never a guess.
 *
 * Two fields are resolved client-side because the ledger does not (and
 * must not — the write path is F1a's) carry them:
 *
 *  - state: the store only writes `live`; `interrupted` is derived at
 *    read time per the epic rule — a session whose last event predates
 *    this boot cannot be live (`os.uptime`, no /proc parsing).
 *  - bead: the spool carries no bead id. The honest binding that exists
 *    today is the agent registry — a bro-spawned session's `spawnedBy`
 *    is its agentId and `<git-common>/bro/agents.json` maps
 *    `molStep → { agentId }`, where molStep IS the bead/step id.
 *    Interactive sessions and unresolvable lookups render `—`.
 *
 * The epic's claims and resume fields (deferred by specs/bro-izpyk.1.2.md
 * until the claims plane existed) join at read time now
 * (specs/bro-izpyk.11.md):
 *
 *  - claims: one `ClaimFacade.list({})` per collect pass, grouped by
 *    session key onto each row — held resource URIs (`worktree:`,
 *    `role:`, `branch:`, …), never a per-row query. `task:*` stays out
 *    by design: the bd claim is its source of truth and the facade
 *    does not enumerate it.
 *  - resume: `sessionResumeArgv(host, sid, cwd)` marks whether the
 *    host has a resume command bro knows — the same plane lookup
 *    `bro sessions resume` and `bro fleet resume` render.
 */
import { homedir, uptime } from 'node:os';
import {
  CommandError,
  EXIT,
  facade,
  hasHelpFlag,
  listModeFiles,
  printUsage,
  readAgentRegistry,
  sessionFileStem,
  sessionProject,
  type ClaimFacade,
  type ClaimRow,
  type LedgerFacade,
  type Mode,
  type SessionOrigin,
  type SessionRow,
  type SessionState,
} from '@broject/core';
import { flag, positionals } from './args.ts';
import { loadBroConfig } from '../plugins.ts';
// side effect (the import itself): registers the resumeArgv planes
// (claude|codex|opencode|cursor) and @broject/devin's plane — the read
// path `bro sessions` / `bro sessions resume` resolves through
// (specs/bro-izpyk.4.md)
import { safeResumeArgv } from '../session-planes/resume.ts';
import { runSessionsResume } from './sessions-resume.ts';

const USAGE = `usage: bro sessions [--project|--all] [--host <h>] [--live] [--tree] [--json]
       bro sessions resume [--print] [--last|--pick] [<host>:<sid>|<sid>|<agentId>]

  --project    only sessions of the current project (worktrees fold in)
  --all        every session on the machine — the default
  --host <h>   only sessions of this host (claude, codex, devin, …)
  --live       only sessions whose derived state is live
  --tree       render the ancestry forest — children indented under
               their (parent_host, parent_sid) key, unknown parents
               root with — (spec bro-w1i)
  --json       {sessions, warnings} — epoch-ms times, full sids

State is derived at read time: a session last seen before this boot is
'interrupted'; the ledger itself only records 'live' today. The bead
column resolves bro-spawned agents through the per-project agent
registry — interactive sessions show —. CLAIMS lists the resource
URIs the session holds (bro claim list); RESUME marks whether the
host has a resume command — 'bro sessions resume <host>:<sid>' runs
it, --json carries the resolved argv.

PARENT/ORIGIN/TRACE carry the session tree (spec bro-w1i): the parent's
ledger key (host:sid), the plane that produced the row (interactive |
subagent | acp-child | herdr-worker) and the trace the session's spans
join. --tree renders the forest those keys form.

resume runs the host CLI's own resume command in the session's cwd —
<host>:<sid>, a sid (exact or unique prefix), an agentId, --last, or
--pick; --print shows the argv without spawning. A host with no resume
command is reported, never guessed.`;

export interface SessionsArgs {
  project: boolean;
  all: boolean;
  host?: string;
  live: boolean;
  tree: boolean;
  json: boolean;
}

/** Parsed sessions flags. `--project` and `--all` are mutually exclusive
 *  spellings of the scope choice (all is the default); strict positional
 *  parsing rejects unknown flags and stray positionals as usage errors. */
export function sessionsArgs(argv: string[]): SessionsArgs {
  const rest = positionals(argv, new Set(['--host']), {
    boolFlags: new Set(['--project', '--all', '--live', '--json', '--tree']),
    strict: true,
  });
  if (rest.length > 0) {
    throw new CommandError(`error: unexpected argument "${rest[0]}"\n${USAGE}`, EXIT.usage);
  }
  const project = argv.includes('--project');
  const all = argv.includes('--all');
  if (project && all) {
    throw new CommandError('error: --project and --all are mutually exclusive', EXIT.usage);
  }
  const host = flag(argv, '--host');
  if (host !== undefined && host.trim() === '') {
    throw new CommandError('error: --host requires a non-empty value', EXIT.usage);
  }
  return {
    project,
    all,
    host,
    live: argv.includes('--live'),
    tree: argv.includes('--tree'),
    json: argv.includes('--json'),
  };
}

/** Boot time in epoch ms — `os.uptime()` is seconds since boot, so this
 *  needs no /proc parsing and works on every platform Node runs on. */
export function sessionBootTimeMs(now: number = Date.now(), upSeconds: number = uptime()): number {
  // floor to integer epoch ms — ledger timestamps are integral and a
  // fractional boot bound would compare against them inconsistently
  return now - Math.floor(upSeconds * 1000);
}

/** The epic spec's read-time rule: a session whose last event predates
 *  this boot cannot be live — it is `interrupted`. Stored non-live states
 *  (`ended`, `idle`, a future `interrupted`) pass through untouched — a
 *  writer's verdict is never re-derived. */
export function deriveSessionState(row: SessionRow, bootTimeMs: number): SessionState {
  if (row.state === 'live' && row.lastSeen < bootTimeMs) {
    return 'interrupted';
  }
  return row.state;
}

/** Compact relative age for table cells — "45s", "12m", "3h", "2d",
 *  "5mo". Single-unit floor: the --json payload carries exact epoch ms,
 *  the table is a glance surface. */
export function fmtAge(ms: number | null, now: number): string {
  if (ms === null) {
    return '—';
  }
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m`;
  }
  const h = Math.floor(m / 60);
  if (h < 48) {
    return `${h}h`;
  }
  const d = Math.floor(h / 24);
  if (d < 60) {
    return `${d}d`;
  }
  return `${Math.floor(d / 30)}mo`;
}

/** `~`-collapsed cwd for display — the full path stays in --json. */
export function displayWorktree(cwd: string | null): string {
  if (cwd === null || cwd === '') {
    return '—';
  }
  const home = homedir();
  if (cwd === home) {
    return '~';
  }
  if (cwd.startsWith(`${home}/`)) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

export function shortSid(sid: string): string {
  return sid.length > 12 ? `${sid.slice(0, 12)}…` : sid;
}

/** One rendered session — the SessionRow fields plus the
 *  client-resolved columns (`state` derived, `bead`, `claims`,
 *  `resumeArgv`). */
export interface SessionViewRow {
  host: string;
  sid: string;
  project: string | null;
  cwd: string | null;
  branch: string | null;
  mode: Mode;
  /** Derived display state — see deriveSessionState. */
  state: SessionState;
  pid: number | null;
  pidStart: string | null;
  started: number | null;
  lastSeen: number;
  spawnedBy: string | null;
  /** Resolved molStep/bead for bro-spawned sessions; undefined → `—`. */
  bead?: string;
  /** Resource URIs this session holds, sorted — joined in from
   *  `ClaimFacade.list`; absent when the claims plane was not read. */
  claims?: string[];
  /** The host's resume argv — null when the host has no resume command
   *  bro knows (or the plane threw); absent when never computed. */
  resumeArgv?: string[] | null;
  /** The parent's ledger key as `host:sid` (spec bro-w1i) — the row's
   *  own host stands in when parent_host is NULL (same-host rule);
   *  null when the row records no parent. */
  parent: string | null;
  /** The session plane that produced the row (spec bro-w1i). */
  origin: SessionOrigin | null;
  /** The trace the session's spans join (spec bro-w1i). */
  trace: string | null;
}

export interface SessionViews {
  rows: SessionViewRow[];
  warnings: string[];
}

/** The project's agent registry, read once per unique cwd — a fleet of
 *  sessions in one repo pays a single git probe + agents.json parse.
 *  undefined = unresolvable (not a git repo, deleted worktree); a thrown
 *  read is a warning, never silent. */
function registryForCwd(
  cwd: string,
  cache: Map<string, ReturnType<typeof readAgentRegistry> | undefined>,
  warnings: string[]
): ReturnType<typeof readAgentRegistry> | undefined {
  if (cache.has(cwd)) {
    return cache.get(cwd);
  }
  let reg: ReturnType<typeof readAgentRegistry> | undefined;
  try {
    reg = readAgentRegistry(cwd);
  } catch (err) {
    warnings.push(
      `agent registry unreadable for ${cwd} — ${err instanceof Error ? err.message : String(err)}`
    );
  }
  cache.set(cwd, reg);
  return reg;
}

/** Bead resolver shared across a collect pass — agentId → molStep over
 *  the session cwd's agent registry. Every failure mode (not a git repo,
 *  deleted worktree, no match) is undefined — a missing bead is a
 *  missing fact, not a fault. */
export function beadResolver(warnings: string[] = []): (row: SessionRow) => string | undefined {
  const cache = new Map<string, ReturnType<typeof readAgentRegistry> | undefined>();
  return row => {
    if (row.spawnedBy === null || row.spawnedBy === '' || row.cwd === null || row.cwd === '') {
      return undefined;
    }
    const reg = registryForCwd(row.cwd as string, cache, warnings);
    if (reg === undefined) {
      return undefined;
    }
    for (const [step, entry] of Object.entries(reg)) {
      if (entry.agentId === row.spawnedBy) {
        return step;
      }
    }
    return undefined;
  };
}

export interface CollectSessionsOpts {
  /** Resolved project id — the --project filter. */
  project?: string;
  host?: string;
  /** Keep only derived-live sessions (--live). */
  live?: boolean;
  now?: number;
  bootTimeMs?: number;
  beadFor?: (row: SessionRow) => string | undefined;
  /** Claims plane for the CLAIMS column — absent → the join is skipped
   *  silently (the test seam for claim-free collects). A `list` throw
   *  degrades to a warning, never a failed listing. */
  claims?: ClaimFacade;
  /** Live mode-file overlay (specs/bro-izpyk.2.md) — the hook-time
   *  truth wins over the ledger projection, which only updates on
   *  setMode writes. Absent → the ledger mode stands. */
  modeFor?: (host: string, sid: string) => Mode | undefined;
}

/** `host\0sid` — the composite key the claims join groups on. */
function sessionKeyOf(host: string, sid: string): string {
  return `${host}\0${sid}`;
}

/** One machine-wide `claims.list` grouped by session key — the claims
 *  table is small, so this beats a per-row `{session}` query. Sorted
 *  URI lists keep rendering deterministic. A `list` failure is a
 *  warning, never a failed listing: the column renders `—` and the
 *  sessions themselves still answer. */
async function claimsBySession(
  claims: ClaimFacade,
  warnings: string[]
): Promise<Map<string, string[]>> {
  const bySession = new Map<string, string[]>();
  let rows: ClaimRow[];
  try {
    rows = await claims.list({});
  } catch (err) {
    warnings.push(
      `claims unavailable — the CLAIMS column is incomplete (${err instanceof Error ? err.message : String(err)})`
    );
    return bySession;
  }
  for (const c of rows) {
    const key = sessionKeyOf(c.host, c.sid);
    const held = bySession.get(key);
    if (held === undefined) {
      bySession.set(key, [c.resource]);
    } else {
      held.push(c.resource);
    }
  }
  for (const held of bySession.values()) {
    // code-unit compare, not localeCompare — ICU collations differ
    // across hosts and the spec requires deterministic rendering
    held.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return bySession;
}

/** Ledger rows → view rows: derived state, resolved bead, --live filter.
 *  The store already orders by last_seen DESC — the listing keeps that
 *  order (most recently active first). */
export async function collectSessionViews(
  ledger: LedgerFacade,
  opts: CollectSessionsOpts = {}
): Promise<SessionViews> {
  const now = opts.now ?? Date.now();
  const boot = opts.bootTimeMs ?? sessionBootTimeMs(now);
  const warnings: string[] = [];
  const beadFor = opts.beadFor ?? beadResolver(warnings);
  const stored = await ledger.sessions({
    ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(opts.host !== undefined ? { host: opts.host } : {}),
  });
  // a failed opportunistic drain still answers — but the listing may be
  // stale, and the read surface says so rather than implying freshness
  const drain = ledger.drainWarning?.();
  if (drain !== undefined) {
    warnings.push(`spool drain failed — the listing may be stale (${drain})`);
  }
  const held = opts.claims === undefined ? undefined : await claimsBySession(opts.claims, warnings);
  const rows: SessionViewRow[] = [];
  for (const s of stored) {
    const state = deriveSessionState(s, boot);
    if (opts.live === true && state !== 'live') {
      continue;
    }
    const bead = beadFor(s);
    const claims = held?.get(sessionKeyOf(s.host, s.sid));
    rows.push({
      host: s.host,
      sid: s.sid,
      project: s.project,
      cwd: s.cwd,
      branch: s.branch,
      mode: opts.modeFor?.(s.host, s.sid) ?? s.mode,
      state,
      pid: s.pid,
      pidStart: s.pidStart,
      started: s.started,
      lastSeen: s.lastSeen,
      spawnedBy: s.spawnedBy,
      // parent key renders host:sid — parent_host NULL means same-host,
      // so the row's own host stands in (spec bro-w1i)
      parent:
        s.parentSid === null || s.parentSid === ''
          ? null
          : `${s.parentHost ?? s.host}:${s.parentSid}`,
      origin: s.origin,
      trace: s.traceId,
      ...(bead !== undefined ? { bead } : {}),
      ...(claims !== undefined ? { claims } : {}),
      resumeArgv: safeResumeArgv(s.host, s.sid, s.cwd ?? ''),
    });
  }
  return { rows, warnings };
}

/** The --json row — every SessionRow field (state already derived) plus
 *  the resolved bead, held claims, and the resolved resume argv (null
 *  when the host has none — the same verdict `bro sessions resume`
 *  reports). Times stay epoch ms: the ledger's native unit. */
export function sessionJsonRow(r: SessionViewRow): Record<string, unknown> {
  return {
    host: r.host,
    sid: r.sid,
    project: r.project,
    cwd: r.cwd,
    branch: r.branch,
    mode: r.mode,
    state: r.state,
    pid: r.pid,
    pidStart: r.pidStart,
    started: r.started,
    lastSeen: r.lastSeen,
    spawnedBy: r.spawnedBy,
    bead: r.bead ?? null,
    claims: r.claims ?? [],
    resumeArgv: r.resumeArgv ?? null,
    parent: r.parent,
    origin: r.origin,
    trace: r.trace,
  };
}

/** A held-resource URI as a table cell — `worktree:` paths get the same
 *  `~` collapse the WORKTREE column uses; every other scheme renders
 *  verbatim. Display-only: --json carries the full URI. */
export function displayClaimUri(uri: string): string {
  if (uri.startsWith('worktree:')) {
    return `worktree:${displayWorktree(uri.slice('worktree:'.length))}`;
  }
  return uri;
}

/** Table lines — padded columns, `—` for absent facts. Exported pure so
 *  tests see exactly what the TTY gets. `indents` (parallel to rows)
 *  prefixes the first cell — `--tree` nests children under their parent
 *  inside the padded SID column so every column stays aligned. */
export function sessionTableLines(
  rows: SessionViewRow[],
  now: number,
  indents?: readonly number[]
): string[] {
  const cols: [
    keyof SessionViewRow | 'worktree' | 'agent' | 'seen' | 'startedAge' | 'resume',
    string,
  ][] = [
    ['host', 'HOST'],
    ['sid', 'SID'],
    ['state', 'STATE'],
    ['mode', 'MODE'],
    ['agent', 'AGENT'],
    ['bead', 'BEAD'],
    ['claims', 'CLAIMS'],
    ['resume', 'RESUME'],
    ['worktree', 'WORKTREE'],
    ['branch', 'BRANCH'],
    ['startedAge', 'STARTED'],
    ['seen', 'SEEN'],
    // session-tree columns (spec bro-w1i) — appended so the established
    // column positions above stay stable for scripts that split on them
    ['origin', 'ORIGIN'],
    ['parent', 'PARENT'],
    ['trace', 'TRACE'],
  ];
  const cell = (r: SessionViewRow, k: string): string => {
    switch (k) {
      case 'sid':
        return shortSid(r.sid);
      case 'agent':
        return r.spawnedBy ?? '—';
      case 'bead':
        return r.bead ?? '—';
      case 'origin':
        return r.origin ?? '—';
      case 'parent':
        return r.parent ?? '—';
      case 'trace':
        return r.trace === null ? '—' : shortSid(r.trace);
      case 'worktree':
        return displayWorktree(r.cwd);
      case 'branch':
        return r.branch ?? '—';
      case 'claims':
        return !r.claims || r.claims.length === 0 ? '—' : r.claims.map(displayClaimUri).join(', ');
      case 'resume':
        // availability mark only — the full argv lives in --json and
        // `bro sessions resume`/`bro fleet resume` render it for launch
        return r.resumeArgv === null || r.resumeArgv === undefined ? '—' : 'yes';
      case 'startedAge':
        return fmtAge(r.started, now);
      case 'seen':
        return fmtAge(r.lastSeen, now);
      default: {
        const v = r[k as keyof SessionViewRow];
        return v === null || v === undefined || v === '' ? '—' : String(v);
      }
    }
  };
  const cells = rows.map((r, i) => {
    const c = cols.map(([k]) => cell(r, k));
    // .at, not bracket access — the variable index reads as an object
    // injection sink to the scanner (and .at carries the undefined case)
    const depth = indents?.at(i) ?? 0;
    if (depth > 0) {
      c[0] = `${'  '.repeat(depth)}${c[0] ?? ''}`;
    }
    return c;
  });
  const widths = cols.map(([, h], i) => Math.max(h.length, ...cells.map(c => c[i]!.length)));
  const line = (vals: string[]) =>
    vals
      .map((v, i) => v.padEnd(widths[i]!))
      .join('  ')
      .trimEnd();
  return [line(cols.map(([, h]) => h)), ...cells.map(c => line(c))];
}

/** The `host\0sid` key a tree groups children by — the parent key a row
 *  resolves against is `(parent_host, parent_sid)`, with parent_host
 *  NULL meaning the row's own host (the same-host rule, spec bro-w1i). */
const treeKeyOf = (host: string, sid: string): string => `${host}\0${sid}`;

function treeParentKeyOf(r: SessionViewRow): string | undefined {
  if (r.parent === null) {
    return undefined;
  }
  const sep = r.parent.indexOf(':');
  if (sep <= 0) {
    return undefined;
  }
  return treeKeyOf(r.parent.slice(0, sep), r.parent.slice(sep + 1));
}

/** The ancestry forest (spec bro-w1i) — rows in the listing's own
 *  last_seen DESC order; each row lands under its parent's key when
 *  that parent is among the listed rows, otherwise it roots (`—` for
 *  the unknown parent shows in the PARENT column). A cross-plane child
 *  renders under its parent wherever the parent sits. Returns the rows
 *  in render order plus their indent depth; a row already placed (an
 *  ancestry cycle's non-root member) is never placed twice. */
export function sessionTreeOrder(rows: SessionViewRow[]): Array<{
  row: SessionViewRow;
  depth: number;
}> {
  const byKey = new Map(rows.map(r => [treeKeyOf(r.host, r.sid), r]));
  const children = new Map<string, SessionViewRow[]>();
  const roots: SessionViewRow[] = [];
  for (const r of rows) {
    const pk = treeParentKeyOf(r);
    if (pk !== undefined && byKey.has(pk)) {
      const held = children.get(pk);
      if (held === undefined) {
        children.set(pk, [r]);
      } else {
        held.push(r);
      }
    } else {
      roots.push(r);
    }
  }
  const placed = new Set<string>();
  const out: Array<{ row: SessionViewRow; depth: number }> = [];
  const walk = (r: SessionViewRow, depth: number): void => {
    const key = treeKeyOf(r.host, r.sid);
    if (placed.has(key)) {
      return; // cycle guard — the row rendered at its first placement
    }
    placed.add(key);
    out.push({ row: r, depth });
    for (const child of children.get(key) ?? []) {
      walk(child, depth + 1);
    }
  };
  for (const r of roots) {
    walk(r, 0);
  }
  // a cycle's members whose parent chain never bottoms out still answer —
  // rendered as roots after the forest, never dropped
  for (const r of rows) {
    if (!placed.has(treeKeyOf(r.host, r.sid))) {
      out.push({ row: r, depth: 0 });
    }
  }
  return out;
}

export interface SessionsDeps {
  dir?: string;
  ledger?: LedgerFacade;
  /** Claims plane for the CLAIMS column — injectable for tests;
   *  production resolves facade('claims') beside the ledger. */
  claims?: ClaimFacade;
  now?: number;
  bootTimeMs?: number;
  beadFor?: (row: SessionRow) => string | undefined;
  /** Mode-file overlay source — defaults to the live sessions/ dir;
   *  tests inject a map. */
  modeFiles?: ReadonlyMap<string, Mode>;
}

/** Resolve the ledger facade — injectable for tests; production goes
 *  through facade() so a `connectors.ledger` pin is honored. */
function sessionsLedger(dir: string, deps: SessionsDeps): LedgerFacade {
  if (deps.ledger !== undefined) {
    return deps.ledger;
  }
  const prefer = loadBroConfig(dir).connectors;
  return facade('ledger', { dir }, prefer === undefined ? {} : { prefer });
}

/** Resolve the claims facade for the CLAIMS column — injectable; a
 *  resolution failure is a warning line, never a failed listing (the
 *  sessions themselves still answer — degrade like the spool drain). */
function sessionsClaims(
  dir: string,
  deps: SessionsDeps,
  warnings: string[]
): ClaimFacade | undefined {
  if (deps.claims !== undefined) {
    return deps.claims;
  }
  try {
    const prefer = loadBroConfig(dir).connectors;
    return facade('claims', { dir }, prefer === undefined ? {} : { prefer });
  } catch (err) {
    warnings.push(
      `claims unavailable — the CLAIMS column is incomplete (${err instanceof Error ? err.message : String(err)})`
    );
    return undefined;
  }
}

/** Live mode files are the hook-time truth — overlay them onto the
 *  ledger projection so `bro sessions` never shows a stale mode
 *  (specs/bro-izpyk.2.md). Keyed by the sanitized stem both sides
 *  share; tests inject the map directly. */
function sessionModeOverlay(
  injected?: ReadonlyMap<string, Mode>
): (host: string, sid: string) => Mode | undefined {
  const modeFiles =
    injected ??
    new Map(
      // an unreadable/invalid mode file resolves to observe at hook
      // time — the overlay must show that, not fall back to a stale
      // ledger mode
      listModeFiles().map(
        f => [sessionFileStem(f.host, f.sid), (f.mode ?? 'observe') as Mode] as const
      )
    );
  return (host, sid) => modeFiles.get(sessionFileStem(host, sid));
}

export async function runSessionsCommand(argv: string[], deps: SessionsDeps = {}): Promise<void> {
  // `resume` is a subcommand with its own grammar — delegate before
  // sessionsArgs would reject the positional as an unexpected arg.
  // The command framework's helpFirst() leads argv with the help
  // token, so `bro sessions resume --help` arrives as
  // ['--help','resume',…] — the subcommand is the first token after
  // an optional leading help flag. The 'resume' word is stripped and
  // everything else (help included) passes through to the subcommand's
  // own parser.
  const HELP_TOKENS = new Set(['--help', '-h']);
  const sub = HELP_TOKENS.has(argv[0] ?? '') ? argv[1] : argv[0];
  if (sub === 'resume') {
    const at = argv.indexOf('resume');
    return runSessionsResume([...argv.slice(0, at), ...argv.slice(at + 1)], deps);
  }
  if (hasHelpFlag(argv)) {
    printUsage(USAGE, EXIT.ok);
  }
  const args = sessionsArgs(argv);
  const dir = deps.dir ?? process.cwd();
  // --project resolves through the same identity ingest uses — worktrees
  // of one repo fold into a single project id. An unresolvable project
  // (deleted cwd, no git+no realpath) matches nothing, never "all".
  let project: string | undefined;
  if (args.project) {
    project = sessionProject(dir);
    if (project === undefined) {
      if (args.json) {
        console.log(JSON.stringify({ sessions: [], warnings: ['project unresolvable'] }, null, 2));
      } else {
        console.log('no sessions in this project');
      }
      return;
    }
  }
  const ledger = sessionsLedger(dir, deps);
  const modeFor = sessionModeOverlay(deps.modeFiles);
  // collect-time warnings — a claims-resolution failure surfaces here
  // because the collect's own warning list belongs to it
  const preWarnings: string[] = [];
  const claims = sessionsClaims(dir, deps, preWarnings);
  let views: SessionViews;
  try {
    views = await collectSessionViews(ledger, {
      ...(project !== undefined ? { project } : {}),
      ...(args.host !== undefined ? { host: args.host } : {}),
      ...(args.live ? { live: true } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.bootTimeMs !== undefined ? { bootTimeMs: deps.bootTimeMs } : {}),
      ...(deps.beadFor !== undefined ? { beadFor: deps.beadFor } : {}),
      ...(claims !== undefined ? { claims } : {}),
      modeFor,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CommandError(`error: ledger unavailable — ${msg}`, EXIT.error);
  }
  views.warnings.unshift(...preWarnings);
  const now = deps.now ?? Date.now();
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          sessions: views.rows.map(sessionJsonRow),
          warnings: views.warnings,
        },
        null,
        2
      )
    );
    return;
  }
  if (views.rows.length === 0) {
    console.log(args.live ? 'no live sessions' : 'no sessions recorded');
  } else if (args.tree) {
    const forest = sessionTreeOrder(views.rows);
    for (const line of sessionTableLines(
      forest.map(p => p.row),
      now,
      forest.map(p => p.depth)
    )) {
      console.log(line);
    }
  } else {
    for (const line of sessionTableLines(views.rows, now)) {
      console.log(line);
    }
  }
  for (const w of views.warnings) {
    console.error(`warning: ${w}`);
  }
}
