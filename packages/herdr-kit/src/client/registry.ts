/** The agent-plane probes — liveness checks and the `<git-common>/bro/
 *  agents.json` registry readers every pane-side process shares.
 *  Converged from the plugin's lib.ts and tui/main.ts twins. */
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pidAlive as corePidAlive } from '@broject/core';

/** One `bro/agents.json` entry — the registry's per-agent record. */
export interface AgentEntry {
  worktree?: string;
  pid?: number;
  provider?: string;
  /** the agent's native log path — its stem (`native-<hash>`) is
   *  also the events journal's stem and the pane's `--agent` id. */
  log?: string;
  [key: string]: unknown;
}

/** The whole agents registry — `<base>/bro/agents.json`, {} when
 *  absent or unreadable. */
export function agentsJson(base: string): Record<string, AgentEntry> {
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    return JSON.parse(readFileSync(join(base, 'bro', 'agents.json'), 'utf8')) as Record<
      string,
      AgentEntry
    >;
  } catch {
    return {};
  }
}

/** An entry's archive stem — its log's basename minus `.log`, or
 *  undefined when `log` is absent or not a string. The registry is an
 *  unvalidated JSON boundary: `?.` guards null/undefined only, a
 *  `log: 42` entry would throw the `.replace` — and `basename` reads
 *  both separators where a split('/') sees only one. */
export function logStem(entry: AgentEntry | undefined): string | undefined {
  return typeof entry?.log === 'string' ? basename(entry.log).replace(/\.log$/, '') : undefined;
}

/** The bases a lookup walks — one home, or a fallback CHAIN in
 *  authority order: the first home holding the id wins, so a bound
 *  journal's own home stays authoritative over the real common a
 *  later fallback names (a BRO_STATE_DIR pin parks the journal under
 *  the pin while agents.json stays on the real common — the pinned
 *  home reads empty and the real common answers). */
const homesOf = (base: string | readonly string[]): readonly string[] =>
  typeof base === 'string' ? [base] : base;

/** Walk the home chain with one pick — the first home whose registry
 *  answers wins. `id === undefined` never reaches the files. */
function eachRegistry<T>(
  base: string | readonly string[],
  id: string | undefined,
  pick: (reg: Record<string, AgentEntry>, id: string) => T | undefined
): T | undefined {
  if (id === undefined) return undefined;
  for (const b of homesOf(base)) {
    const hit = pick(agentsJson(b), id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** The key whose entry's archive stem equals `k` — pane argv carries
 *  the journal stem `native-<hash>` while the registry keys on the
 *  run id. */
const stemKey = (reg: Record<string, AgentEntry>, k: string): string | undefined =>
  Object.keys(reg).find(key => logStem(reg[key]) === k);

/** One registry entry — undefined when the id or the file is absent.
 *  The id matches a registry KEY first, then an entry's archive stem
 *  (its log basename minus `.log`) — pane argv carries the journal
 *  stem `native-<hash>` while the registry keys on the run id. */
export function agentEntry(
  base: string | readonly string[],
  id: string | undefined
): AgentEntry | undefined {
  return eachRegistry(base, id, (reg, k) => {
    const key = reg[k] !== undefined ? k : stemKey(reg, k);
    return key === undefined ? undefined : reg[key];
  });
}

/** The registry KEY for an id — the readable run id (`bro-2bv6q`)
 *  the pane reports as its agent name instead of the archive stem
 *  (`native-ab656051`, cryptic in the agents view). Same lookup
 *  contract as agentEntry: key first, then the log stem. */
export function agentKey(
  base: string | readonly string[],
  id: string | undefined
): string | undefined {
  return eachRegistry(base, id, (reg, k) => (reg[k] !== undefined ? k : stemKey(reg, k)));
}

/** The pane's display agent — the TRUE agent name, the registry
 *  entry's provider (`opencode-iceman`, `devin`, `omp-minimax`) the
 *  in-render labels already print. The readable run id falls back
 *  when the spawn carried no provider; a registry-known agent's
 *  archive stem (`native-<hash>`) is never the surface — only an id
 *  the registry has never seen returns verbatim. */
export function displayAgentOf(
  base: string | readonly string[],
  id: string | undefined
): string | undefined {
  if (id === undefined) return undefined;
  for (const b of homesOf(base)) {
    // the registry is an unvalidated JSON boundary — only a non-empty
    // string provider is a display name; anything else falls through
    // to the readable run key at the same home, then the next home
    const provider = agentEntry(b, id)?.provider;
    if (typeof provider === 'string' && provider) return provider;
    const key = agentKey(b, id);
    if (key !== undefined) return key;
  }
  return id;
}

/** Is the pid live? `start` (the recorded /proc start stamp) tightens
 *  the check against pid reuse — a recycled pid with a different start
 *  reads dead. The core probe answers two lies a bare kill(0) tells:
 *  an unreaped zombie still answers, and a foreign-owned pid (EPERM)
 *  is alive, not absent — /proc stat is world-readable, so ownership
 *  never makes identity unverifiable. */
export function pidAlive(pid: number, start?: string): boolean {
  // '' is "stamp never landed" — unverifiable, not a mismatch: the core
  // probe compares a recorded '' against /proc and reads a live pid dead
  return corePidAlive(pid, start === '' ? undefined : start);
}

/** A journal is "actively written" when its mtime is this young —
 *  an agent mid-turn streams updates constantly; longer silence on a
 *  live pid means it is waiting or done, not working. */
export const ACTIVE_MS = 15 * 60_000;

/** mtime tolerance for clock drift and float precision — stat's
 *  mtimeMs is fractional where Date.now() truncates, so a file
 *  written this instant can read a millisecond "in the future".
 *  A stopped clock lies by minutes and hours, not sub-ms. */
const FUTURE_SKEW_MS = 60_000;

/** The registry's git common dir recovered from a journal's own
 *  location — `<git-common>/bro/agents/<id>.events.jsonl` walks up
 *  three. Any other layout yields undefined (the caller's fallback
 *  stands), never a wrong home — the worktree-less direct bind's
 *  scratch cwd must not blind the worker floor. */
export function registryHomeOf(eventsPath: string): string | undefined {
  const agents = dirname(eventsPath);
  const bro = dirname(agents);
  return basename(agents) === 'agents' && basename(bro) === 'bro' ? dirname(bro) : undefined;
}

/** The attempt's `.exit` record — `<agentId>.<runId>.exit` (or the
 *  legacy `<agentId>.exit`) beside the journal. The worker publishes
 *  it before the registry harvest lands, so a clean finish reads
 *  here while `exitStatus` is still unwritten — without it a dead
 *  pid + missing field is indistinguishable from a crash. First
 *  whitespace token is the code; absent/unreadable → undefined. */
/** The recorded agentId when it is a bare name — anything else falls
 *  back to the journal's stem. */
function agentIdOf(entry: AgentEntry, eventsPath: string): string {
  return typeof entry.agentId === 'string' && basename(entry.agentId) === entry.agentId
    ? entry.agentId
    : basename(eventsPath).replace(/\.events\.jsonl$/, '');
}

/** A run id safe to embed in a filename — anything else is absent. */
const runIdOf = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v) ? v : undefined;

/** `<agentId>.<runId>.exit`, or the legacy `<agentId>.exit` when no
 *  run id recorded. */
function exitFileName(entry: AgentEntry, eventsPath: string): string {
  const runId = runIdOf(entry.runId);
  const agentId = agentIdOf(entry, eventsPath);
  return runId === undefined ? `${agentId}.exit` : `${agentId}.${runId}.exit`;
}

function exitCodeOf(entry: AgentEntry, eventsPath: string | undefined): number | undefined {
  if (eventsPath === undefined) return undefined;
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    const v = readFileSync(join(dirname(eventsPath), exitFileName(entry, eventsPath)), 'utf8')
      .trim()
      .split(/\s+/)[0];
    // an empty file is a truncated record, not exit 0 — `Number('')`
    // is 0, so the empty case must bail before the parse
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isInteger(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** A dead pid's floor verdict: a recorded exit beats the stopped flag —
 *  a `down` on a crashed worker writes stopped:true while exitStatus
 *  keeps the failure. `exitStatus`/`stopped` are attempt-scoped and go
 *  stale on a respawn, so they only read when the pid is actually gone. */
function deadLedState(entry: AgentEntry, eventsPath: string | undefined): 'idle' | 'blocked' {
  const code =
    typeof entry.exitStatus === 'number' ? entry.exitStatus : exitCodeOf(entry, eventsPath);
  if (code !== undefined) return code === 0 ? 'idle' : 'blocked';
  return entry.stopped === true ? 'idle' : 'blocked';
}

/** Is the journal provably being written — an unreadable, empty, or
 *  stale one is 'idle' (the loop's long-lived supervisor cannot fake
 *  it, and a failed first append leaves an empty file with a fresh
 *  mtime). A FUTURE mtime past skew is a stopped clock's lie — it
 *  passes the freshness window until wall time catches up. */
function journalLive(eventsPath: string, now: number): boolean {
  try {
    const st = statSync(eventsPath);
    return !(st.size === 0 || st.mtimeMs - now > FUTURE_SKEW_MS || now - st.mtimeMs > ACTIVE_MS);
  } catch {
    return false;
  }
}

/** The worker LED floor for a direct-bound pane, pid-first: a dead
 *  recorded pid is 'blocked' unless a clean exit is proven —
 *  `stopped`/`exitStatus 0` in the registry, or the attempt's own
 *  `.exit 0` beside the journal (published before the harvest).
 *  `exitStatus`/`stopped` are attempt-scoped and go stale on a
 *  respawn, so they only read when the pid is actually gone. On a
 *  live pid, 'working' still requires a journal being written: loop
 *  records can point at the long-lived supervisor, and a
 *  silent-for-days journal is idle, not working. */
export function workerLedState(
  entry: AgentEntry | undefined,
  eventsPath: string | undefined,
  now = Date.now()
): 'working' | 'idle' | 'blocked' | 'unknown' {
  // no registry record means nothing is provable — 'unknown' lets the
  // archive's own verdict ride (a direct-bound pane on an
  // unregistered agent must not be capped by a blind floor)
  if (entry === undefined) return 'unknown';
  // a pid-less entry carrying spawnError is a FAILED spawn, not a
  // never-attempted one — the pane must show the crash, not idle
  if (entry.pid === undefined) return typeof entry.spawnError === 'string' ? 'blocked' : 'idle';
  const alive = pidAlive(
    entry.pid,
    typeof entry.pidStart === 'string' ? entry.pidStart : undefined
  );
  if (!alive) return deadLedState(entry, eventsPath);
  // a live pid alone is a lie — 'working' needs a journal provably
  // being written: no path means none is coming
  if (eventsPath === undefined) return 'idle';
  return journalLive(eventsPath, now) ? 'working' : 'idle';
}
