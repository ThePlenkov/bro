/**
 * The per-worktree fleet-state file (spec bro-idsat) — the contract
 * between the daemon projector (the only classifier/writer) and the
 * `bro: status` pane process (the primary LED reporter). One JSON
 * document per managed worktree under
 * `<git-common>/bro/fleet-status/`, swapped atomically and only when
 * the content moved (the pane's fs.watch must not fire on a no-op
 * rewrite).
 */
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { LedState, PaneLed } from '@broject/acp-session';

/** The LED vocabulary lives in @broject/acp-session (archive layer) —
 *  re-exported here so this file's many callers keep resolving. */
export type { LedState, PaneLed };

/** One managed worktree's projection, as the status pane consumes it. */
export interface FleetPaneState {
  v: 1;
  /** Absolute worktree path this file describes. */
  worktree: string;
  /** The herdr workspace id the projector targeted — informational. */
  workspace: string;
  /** Display title (bead title or path basename). */
  title: string;
  /** Bead/claim slug when one resolved — the `--display-agent` text. */
  slug?: string;
  /** `statusString` — the bracket text the workspace label carries. */
  status: string;
  /** The PR's html_url — the status-view wraps `#N` in an OSC8 link
   *  so a click opens the PR without the URL ever taking space. */
  prUrl?: string;
  /** The agent binary driving the pipeline (opencode, devin, …) —
   *  the pane's `--display-agent` name instead of `fleet`. */
  agent?: string;
  /** The `bro: session` pane's attach identity — the registry's
   *  recorded acpSessionId on the worktree's session-owning agent.
   *  Present does not mean loadable: the pane still gates on the
   *  provider's type and the agent's loadSession capability. */
  acpSessionId?: string;
  /** The session-owning agent's provider name — the pane resolves
   *  `providers.<name>.command` from it (only when type==="acp"). */
  provider?: string;
  /** The session-owning agent's recorded model — display text. */
  model?: string;
  /** The session-owning agent's native log — the pane's fallback
   *  stream when no ACP attach resolves. */
  log?: string;
  /** The workspace's lane kind (spec bro-l8wqu) — 'acp' when the
   *  session-owning agent's provider resolves `type === 'acp'`: the
   *  workspace composes exactly one pane (the session view) and its
   *  label keeps the 🤖 prefix; absent means the interactive/
   *  fallback set (⚙️ prefix, mirror + status + events). */
  lane?: 'acp';
  /** The session-owning agent's `.events.jsonl` archive —
   *  `<common>/bro/agents/<agentId>.events.jsonl` — the pane's live
   *  cross-process stream (spec bro-l8wqu): raw session/update rows
   *  bookended by turn start/stop, written by the worker's pumpTurn.
   *  Present only on the acp lane when the owner carries a badge. */
  events?: string;
  /** Native session bind, including foreign sessions with no registry row. */
  session?: { id: string; events?: string };
  led: PaneLed;
  /** Wall-clock ms the projector classified at — staleness display. */
  ts: number;
}

/** `<base>/bro/fleet-status` — base is the git common dir, or the
 *  worktree itself when no common dir resolves (a repo-less fixture). */
export function fleetStatusDir(base: string): string {
  return join(base, 'bro', 'fleet-status');
}

const safe = (s: string): string => s.replace(/[^\w.-]+/g, '_');

/** The `bro:fleet` report seq — moved to @broject/herdr-kit's envelope
 *  so every reporter (pane, cli, projector) shares one process-wide
 *  counter; re-exported here for this file's many callers. */
export { nextSeq } from '../client/index.ts';

/** The state file for one worktree — readable basename plus a hash of
 *  the realpath so two trees sharing a basename can never collide
 *  (and a symlinked spelling resolves to the same file). */
export function fleetStatusPath(base: string, worktree: string): string {
  let real = worktree;
  try {
    real = realpathSync(worktree);
  } catch {
    // unresolved — hash the spelling we were given
  }
  const h = createHash('sha1').update(real).digest('hex').slice(0, 12);
  return join(fleetStatusDir(base), `${safe(basename(worktree))}.${h}.json`);
}

/** One string field or the parse fails. */
const isStr = (v: unknown): v is string => typeof v === 'string';

/** The scalar string fields every document must carry. */
const REQUIRED_STR: readonly (keyof FleetPaneState)[] = [
  'worktree',
  'workspace',
  'title',
  'status',
];

/** The led subdocument — a reportable state word plus an optional
 *  message. Anything else is a miss. */
function ledOk(led: unknown): led is PaneLed {
  if (typeof led !== 'object' || led === null) return false;
  const l = led as Partial<PaneLed>;
  if (!['working', 'blocked', 'idle', 'unknown'].includes(l.state as string)) return false;
  return l.message === undefined || isStr(l.message);
}

/** JSON.parse + object check — the doc shape the guards below ride on. */
function jsonObj(raw: string): Partial<FleetPaneState> | undefined {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === 'object' && v !== null ? (v as Partial<FleetPaneState>) : undefined;
  } catch {
    return undefined;
  }
}

/** Optional string fields — a non-string (a `null`, a number) is
 *  stripped, never fatal: the doc's required fields still carry the
 *  state and a bad optional must not blank the pane. */
const OPTIONAL_STR: readonly (keyof FleetPaneState)[] = [
  'slug',
  'prUrl',
  'agent',
  'acpSessionId',
  'provider',
  'model',
  'log',
  'lane',
  'events',
];

/** The required-shape guards — version, the scalar strings, a valid
 *  led, a numeric ts. One predicate list, every miss is a parse miss:
 *  a torn write or a schema bump must not kill the pane. */
const SHAPE_OK: readonly ((s: Partial<FleetPaneState>) => boolean)[] = [
  s => s.v === 1,
  s => REQUIRED_STR.every(k => isStr(s[k])),
  s => ledOk(s.led),
  s => typeof s.ts === 'number',
];

export function parseFleetState(raw: string): FleetPaneState | undefined {
  const s = jsonObj(raw);
  if (s === undefined || !SHAPE_OK.every(g => g(s))) return undefined;
  for (const k of OPTIONAL_STR) {
    if (s[k] !== undefined && !isStr(s[k])) delete s[k];
  }
  if (
    s.session !== undefined &&
    (typeof s.session !== 'object' ||
      s.session === null ||
      typeof s.session.id !== 'string' ||
      (s.session.events !== undefined && typeof s.session.events !== 'string'))
  ) {
    delete s.session;
  }
  return s as FleetPaneState;
}

/** Read the state file — absent/corrupt is undefined, not an error. */
export function readFleetState(path: string): FleetPaneState | undefined {
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    return parseFleetState(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Atomic tmp+rename write that no-ops on identical content — the
 *  pane's watch fires on real moves only. Returns whether a write
 *  happened. */
export function writeFleetState(path: string, s: FleetPaneState): boolean {
  const body = `${JSON.stringify(s)}\n`;
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    if (readFileSync(path, 'utf8') === body) return false;
  } catch {
    // absent or unreadable — write it
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  writeFileSync(tmp, body);
  renameSync(tmp, path);
  return true;
}

/** Remove state files for worktrees no longer managed — a stale file
 *  would paint a dead verdict if a pane ever reopened the tree. The
 *  `keep` set holds every path this pass still writes. */
export function pruneFleetStatus(base: string, keep: Set<string>): void {
  const dir = fleetStatusDir(base);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const f of names) {
    if (!f.endsWith('.json') || keep.has(join(dir, f))) continue;
    try {
      rmSync(join(dir, f), { force: true });
    } catch {
      // residue is harmless — next pass retries
    }
  }
}
