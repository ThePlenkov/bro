/**
 * Connectors — bro's boundary to external SYSTEMS. A connector is the
 * system (beads, github, gitlab, jira, sonar); a facade is a capability
 * it provides, exposed as an OPTIONAL member — presence advertises the
 * capability, absence is honest ("jira has no reviews"), never faked.
 *
 * Commands ask for a facade, never a connector:
 *
 *   facade('tasks', { dir })      → the configured/detected TaskStore
 *   connectorHooks({ dir })       → every connector's hook probes
 *
 * Resolution precedence for a named facade:
 *   1. explicit opts.connector
 *   2. bro.config.json "connectors": { "<facade>": "<name>" }
 *   3. remote match — a connector whose matchRemote() answers the
 *      origin URL wins over registry order
 *   4. first registered provider (built-ins register first)
 *
 * Facade interfaces are named by domain semantics — threads, checks,
 * mergeable — never vendor API names (no checkRuns/graphql in the
 * contract). New facades join FacadeMap + Connector together, and only
 * when a real consumer exists.
 */
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkBeads } from './bd.ts';
import type { ClaimFacade } from './claims.ts';
import { claimsFacade } from './claims-store.ts';
import { loadConfig } from './config.ts';
import type { EventsFacade } from './events.ts';
import { gitTry, gitTryAsync, gitWorktreeRoots } from './git.ts';
import type { Guard } from './guards.ts';
import { guardProblems } from './guards.ts';
import { cacheKey, hookCacheDir, isJsonData, readCacheFile, writeCacheFile } from './hook-cache.ts';
import type { JudgeFacade } from './judge.ts';
import type { LedgerFacade, Mode } from './ledger.ts';
import { ledgerFacade } from './ledger-store.ts';
import { markerOwner } from './proc.ts';
import type { QueryFacade } from './queries.ts';
import type { MergeQueueFacade, ReviewFacade } from './review.ts';
import type { SpecStore } from './specs.ts';
import type { StackFacade } from './stacks.ts';
import { gitStacks } from './stacks.ts';
import type { TaskRow, TaskStore, TaskStoreAsync } from './tasks.ts';
import { taskStore, taskStoreAsync } from './tasks.ts';

export interface ConnectorCtx {
  /** Working dir — repo root for project-scoped facades, the resolved
   *  global dir for user-level ones (same contract as taskStore(dir)). */
  dir: string;
  /** The host client's id for the tool call being judged — the two
   *  hook events of ONE call (a pre-tool and a permission request)
   *  share it. A guard that budgets per call keys its slot on it
   *  (spec bro-bww9v). */
  toolUseId?: string;
  /** Firing session's id — lets probes distinguish this session's claims
   *  (recorded in `<git-common-dir>/bro/hooks/<session>.<aspect>` markers)
   *  from foreign live work. Absent outside hook events. */
  sessionId?: string;
  /** The firing process's agent-root owner (pid + start) — the marker
   *  owner tag's counterpart. Session ids rotate across restarts and
   *  client rehydrations while the owning agent process stays; a claim
   *  marker owned by this process tree is this agent's own work, not a
   *  foreign session's (bro-7022c). Absent when the caller can't or
   *  doesn't want to resolve it — ownership then falls back to the
   *  sessionId-only match. */
  owner?: { pid: number; start: string } | null;
  /** The firing session's resolved mode (specs/bro-izpyk.2.md) — the
   *  hook resolves file > `modes.default` > `observe` once per event
   *  and stamps it here so every collector can apply each connector's
   *  `activeIn` declaration. `undefined` = unrestricted: library
   *  callers (the acp proxy, tests) that never resolved a mode keep
   *  today's behavior — every probe runs. */
  mode?: Mode;
  /** The firing session's host — hookHostOf's answer (claude|codex|
   *  cursor|devin|unknown), resolved alongside `mode` so per-session
   *  files (the F4 inbox, specs/bro-izpyk.4.md) name the same
   *  `<host>-<sid>` stem run.sh gated on. `undefined`/`'unknown'` means
   *  the host could not be proven — consumers must not guess one. */
  host?: string;
}

/** Capability → facade type. Optional on Connector; required here once
 *  the facade exists. `findings`, `sast` join when their first real
 *  consumer lands. */
export interface FacadeMap {
  tasks: TaskStore;
  /** The probe-path read surface — parallel sweeps await these instead
   *  of blocking on each other's bd spawns. Connectors without it are
   *  wrapped sync→Promise by tasksAsync() — API-compatible, just not
   *  parallel (no worse than before). */
  tasksAsync: TaskStoreAsync;
  reviews: ReviewFacade;
  /** External merge queue — mergify/graphite-class connectors. Opt-in
   *  by name only (spec specs/bro-huy5o.6.md): `mergeQueueHost` never
   *  auto-picks. */
  mergeQueue: MergeQueueFacade;
  specs: SpecStore;
  judge: JudgeFacade;
  events: EventsFacade;
  /** Raw GraphQL data plane — `query` plans fan out over it
   *  (spec bro-14h8.1). Distinct from `providers[]`, which is the
   *  model plane. */
  queries: QueryFacade;
  /** Stacked-change ops — chain hints, post-merge cascade ownership,
   *  native whole-chain merge (spec bro-r6vge). */
  stacks: StackFacade;
  /** Machine-wide session/hook ledger — installs, sessions, events,
   *  stats, modes (epic spec specs/sessions/bro-izpyk.md; impl
   *  specs/bro-izpyk.1.1.md). Default backend: node:sqlite under
   *  $XDG_STATE_HOME/bro/, drained lazily from the hook spool. */
  ledger: LedgerFacade;
  /** Session leases on resource URIs — contract landed in F1a, first
   *  provider in bro-izpyk.3: the ledger connector's sqlite `claims`
   *  table (claims-store.ts), `task:*` delegated to the tasks facade. */
  claims: ClaimFacade;
}

export type MaybePromise<T> = T | Promise<T>;

/** One system's answer to "may this session stop?" — the hook applies
 *  the arming policy; the connector only reports state:
 *  - `block`    — reason line, fires only when the session armed `aspect`
 *  - `armedHint`— context for an armed session that isn't blocked
 *  - `passive`  — ambient context for sessions that never armed it */
export interface GateContribution {
  /** Arming aspect — matches the post-tool marker name ('act', 'drill',
   *  'work', or a connector-owned name). */
  aspect: string;
  block?: string;
  armedHint?: string;
  passive?: string;
}

/** A connector's verdict on an about-to-run tool call — the guard plane's
 *  vocabulary. `block` vetoes the call outright; `input` rewrites the
 *  call's tool_input (merged across connectors in order); `warn` is the
 *  advisory tier (specs/bro-izpyk.8.md) — rendered as context, the call
 *  still runs. All absent is abstention. */
export interface PreToolVerdict {
  /** Reason line — presence means "do not run this". */
  block?: string;
  /** Args override — merged onto the call's tool_input. */
  input?: Record<string, unknown>;
  /** Advisory line — never vetoes; the hook renders it as context so the
   *  session sees the caveat on the call it was about to run. */
  warn?: string;
}

/** What `bro exec` hands the taskFinish probes — one finished shell
 *  command: the display string, its verdict, wall time, and a bounded
 *  output tail. Side-effect probes (a pane report-back, a ledger entry)
 *  consume this; line probes never see it. */
export interface TaskFinishReport {
  cmd: string;
  /** Exit code; null when the child died on a signal. */
  exitCode: number | null;
  /** Signal name when exitCode is null. */
  signal?: string;
  durationMs: number;
  /** Interleaved stdout+stderr tail, capped by the caller. */
  tail?: string;
}

/** Context a connector contributes to the agent lifecycle — the
 *  per-connector answer to "what does this system know that the session
 *  must see". All probes are fail-open: a wedged system yields no lines,
 *  never a stalled hook. Probes may be async — a review host's gate
 *  check is a network call. */
export interface ConnectorHooks {
  /** Ambient context lines for session-start rehydration — e.g. beads
   *  reports the ready queue. */
  sessionStart?(ctx: ConnectorCtx): MaybePromise<string[]>;
  /** Signals that OTHER live work exists here — claimed items, held
   *  slots; grouped under the parallel-work nudge, never a block. */
  parallelWork?(ctx: ConnectorCtx): MaybePromise<string[]>;
  /** Prompt-submit context — the raw prompt lets each system spot its
   *  own references (github sees PR URLs, jira would see issue keys). */
  promptSubmit?(ctx: ConnectorCtx, prompt: string): MaybePromise<string[]>;
  /** Post-tool context — cheap per-event probes that run on every tool
   *  landing, success or not; the notify connector drains the session
   *  mailbox here so child events arrive mid-turn. */
  postTool?(ctx: ConnectorCtx): MaybePromise<string[]>;
  /** Stop-gate contributions — non-empty `block` means the session has
   *  unfinished business in this system. */
  stopGate?(ctx: ConnectorCtx): MaybePromise<GateContribution[]>;
  /** Pre-execution verdicts — the guard plane: veto a tool call or
   *  rewrite its args before it runs (a plugin's `tool.execute.before`,
   *  a hook host's `PreToolUse`). */
  preTool?(
    ctx: ConnectorCtx,
    input: { tool: string; input: Record<string, unknown> }
  ): MaybePromise<PreToolVerdict[]>;
  /** A `bro exec`-wrapped command finished — side-effect probe for
   *  systems that report completion to a waiting party (the herdr
   *  connector prompts the pane; agents without a native task-exit
   *  wake get one). Not a context probe: returns nothing, the caller
   *  discards output. */
  taskFinish?(ctx: ConnectorCtx, report: TaskFinishReport): MaybePromise<void>;
}

export interface Connector {
  readonly name: string;
  /** Remote-URL matcher — the connector claims hosts it can serve
   *  (github.com, gitlab.*, a self-hosted domain). Drives facade
   *  auto-detect ahead of registry order. */
  matchRemote?(url: string): boolean;
  /** Project-layout matcher — the connector claims repos whose
   *  directories it recognizes (`.specify/`, `openspec/`). Tried after
   *  matchRemote for facades where the project picks the tool, not the
   *  host (specs). */
  matchDir?(dir: string): boolean;
  /** Auth/readiness probe — the SYSTEM owns its credential check, so a
   *  facade-backed command on a foreign host never demands `gh auth`.
   *  null = ready; a string is the remediation line a command prints.
   *  Sync: probes shell out like the rest of the facade surface — a
   *  non-string return (an async probe) is reported back as the
   *  plugin's defect, never awaited. */
  auth?(ctx: ConnectorCtx): string | null;
  tasks?(ctx: ConnectorCtx): TaskStore;
  /** Async read surface for probe paths — when absent, tasksAsync()
   *  wraps the sync `tasks` store in Promise.resolve. */
  tasksAsync?(ctx: ConnectorCtx): TaskStoreAsync;
  reviews?(ctx: ConnectorCtx): ReviewFacade;
  mergeQueue?(ctx: ConnectorCtx): MergeQueueFacade;
  specs?(ctx: ConnectorCtx): SpecStore;
  judge?(ctx: ConnectorCtx): JudgeFacade;
  events?(ctx: ConnectorCtx): EventsFacade;
  queries?(ctx: ConnectorCtx): QueryFacade;
  stacks?(ctx: ConnectorCtx): StackFacade;
  ledger?(ctx: ConnectorCtx): LedgerFacade;
  claims?(ctx: ConnectorCtx): ClaimFacade;
  /** Only ever picked BY NAME (`"connectors": {"<kind>": "<name>"}`) —
   *  never by detection, and never a reason to warn about ambiguity on
   *  its own. A transport that must be opted into (it needs a daemon, or
   *  it changes where events go) declares this; a designed default that
   *  has only opt-in alternatives is not ambiguous, it is configured. */
  optIn?: boolean;
  /** The per-facade form of optIn — a connector whose OTHER facades are
   *  detectable (github's reviews) but whose `tasks` must never be
   *  silently claimed by remote/dir matching. Named picks bypass the
   *  exclusion, same as `optIn`. */
  optInFacades?: (keyof FacadeMap)[];
  hooks?(ctx: ConnectorCtx): ConnectorHooks;
  /** Mode gating for the hook probes (specs/bro-izpyk.2.md) — which
   *  session modes each probe kind may run in. A kind absent from the
   *  map (or the whole field absent) runs in EVERY mode, preserving
   *  pre-modes behavior for connectors that never declare it. `observe`
   *  is the implicit default mode, so a connector that wants passive
   *  sessions to stay cheap declares the active modes explicitly.
   *  `ctx.mode === undefined` (library callers) bypasses the gate. */
  activeIn?: Partial<Record<keyof ConnectorHooks, readonly Mode[]>>;
  /** Declarative prompt contributions (spec specs/sessions/bro-nkn6.md)
   *  — pure declarations the guard engine evaluates centrally; a
   *  connector never evaluates its own `when`. */
  guards?(ctx: ConnectorCtx): Guard[];
}

// --- built-in: beads -----------------------------------------------------------

const shortTitle = (t: string | undefined): string => {
  const flat = (t ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
};

/** Bead ids the spawn pinned into this session's env — BRO_BEAD_ID plus
 *  the comma-joined BRO_BEAD_IDS clump. Unlike marker ids these are
 *  *assigned* claims: `claimStep` refusing aborts the spawn, so a live
 *  pin is proof the rig claimed the bead for this session before it
 *  started. `isOwnClaim` trusts a pin outright — the claim's assignee
 *  may be a claimAs worker identity (gascity binds the step id), never
 *  this actor's. */
export function sessionPinnedClaims(): Set<string> {
  const out = new Set<string>();
  for (const raw of [process.env.BRO_BEAD_ID, process.env.BRO_BEAD_IDS]) {
    for (const id of raw?.split(',') ?? []) {
      const t = id.trim();
      if (t !== '') {
        out.add(t);
      }
    }
  }
  return out;
}

/** Bead ids this session claimed — the `task` aspect marker records one
 *  claim per detail line (line 1 is the timestamp) and a spawned
 *  worker's assignment arrives as env pins. No session and no pins →
 *  nothing is "mine". Exported for policy connectors (sdd) that scope
 *  their nudges to the session's own claims.
 *
 *  The marker is written from command classification alone, so marker
 *  ids are *attempted* claims: `bro work enter <bead>` arms the id even
 *  when its best-effort claim was refused (another actor holds the
 *  bead). Confirm real ownership per row with `isOwnClaim` before
 *  treating one as ours. */
export function sessionTaskClaims(ctx: ConnectorCtx): Set<string> {
  const mine = sessionPinnedClaims();
  if (!ctx.sessionId) {
    return mine;
  }
  try {
    const gd = gitTry(['-C', ctx.dir, 'rev-parse', '--git-common-dir']);
    if (gd.code !== 0) {
      return mine;
    }
    // --git-common-dir is relative in the main worktree ('.git') and
    // absolute in linked ones — resolve against ctx.dir, never cwd
    return claimsFromHooksDir(mine, join(resolve(ctx.dir, gd.out.trim()), 'bro', 'hooks'), ctx);
  } catch {
    // no git dir — the session claimed nothing
    return mine;
  }
}

/** Async sessionTaskClaims — the probe-path twin (spec bro-36sx7.2):
 *  hook probes that wrapped the sync form in Promise.resolve still
 *  froze the sweep on the rev-parse spawn. Marker reads stay sync fs. */
export async function sessionTaskClaimsAsync(ctx: ConnectorCtx): Promise<Set<string>> {
  const mine = sessionPinnedClaims();
  if (!ctx.sessionId) {
    return mine;
  }
  try {
    const gd = await gitTryAsync(['-C', ctx.dir, 'rev-parse', '--git-common-dir']);
    if (gd.code !== 0) {
      return mine;
    }
    return claimsFromHooksDir(mine, join(resolve(ctx.dir, gd.out.trim()), 'bro', 'hooks'), ctx);
  } catch {
    // no git dir — the session claimed nothing
    return mine;
  }
}

/** Marker-scan half of the claims probe, once the hooks dir resolves —
 *  the session's own marker plus same-owner folds (bro-7022c). */
function claimsFromHooksDir(mine: Set<string>, hooks: string, ctx: ConnectorCtx): Set<string> {
  const safe = (ctx.sessionId ?? '').replace(/[^\w.-]/g, '_');
  for (const id of markerDetails(join(hooks, `${safe}.task`))) {
    mine.add(id);
  }
  // A session id is the CLIENT's handle — it rotates on restart and
  // rehydration while the owning agent process persists. Markers
  // stamped by this same agent tree (owner pid + start match) are own
  // claims under a stale id; folding them in keeps the parallel-work
  // probe from re-nudging the agent about its own beads (bro-7022c).
  if (ctx.owner) {
    for (const id of ownerTaskClaims(hooks, `${safe}.task`, ctx.owner)) {
      mine.add(id);
    }
  }
  return mine;
}

/** Raw lines of one session marker — empty on any read failure. */
function markerLines(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').split('\n');
  } catch {
    return [];
  }
}

/** Detail lines of one session marker (line 0 is the stamp). */
function markerDetails(path: string): string[] {
  return markerLines(path)
    .slice(1)
    .map(d => d.trim())
    .filter(d => d !== '');
}

/** Detail ids of every `.task` marker owned by `self` — the rotated-id
 *  fold (bro-7022c). `skip` is the caller's own marker, already read. */
function ownerTaskClaims(
  hooks: string,
  skip: string,
  self: { pid: number; start: string }
): string[] {
  const ids: string[] = [];
  for (const f of readdirSync(hooks)) {
    if (f === skip || !f.endsWith('.task')) {
      continue;
    }
    const lines = markerLines(join(hooks, f));
    const owner = markerOwner(lines[0]);
    if (owner === null || owner.pid !== self.pid || owner.start !== self.start) {
      continue;
    }
    for (const d of lines.slice(1)) {
      const id = d.trim();
      if (id) {
        ids.push(id);
      }
    }
  }
  return ids;
}

/** Does `row` belong to this session's claims? The marker alone cannot
 *  say — it records attempts, and a refused `bro work enter` claim leaves
 *  the id armed while another actor holds the bead. Ownership is real only
 *  when the store's assignee matches this actor — pass the *serving*
 *  store's claim identity (`store.actor?.()`); a foreign backend's
 *  assignee is in its own identity space, never comparable to bdActor.
 *  An unverifiable row (missing assignee, unresolvable/absent actor)
 *  keeps the marker's word — probes stay fail-open rather than
 *  re-nudging on claims we can't disprove. A spawn-pinned id needs no
 *  verification at all: the pin exists only because the claim held at
 *  spawn, and its assignee may be a worker identity, not this actor. */
export function isOwnClaim(
  row: TaskRow,
  mine: Set<string>,
  actor: string,
  pinned: Set<string> = sessionPinnedClaims()
): boolean {
  if (!mine.has(row.id)) {
    return false;
  }
  if (pinned.has(row.id)) {
    return true;
  }
  if (actor === '' || row.assignee === undefined || row.assignee === '') {
    return true;
  }
  // some backends join several assignees (github: 'a, b') — own when
  // this actor is among them; exact-equality would disown a shared claim
  return row.assignee
    .split(',')
    .map(a => a.trim())
    .includes(actor);
}

/** The tasks backend this repo actually serves — connector name +
 *  facade-resolved async read surface. The claim/ready probes below
 *  belong to whichever system `connectors.tasks` selects (beads by
 *  default): naming the serving connector keeps the session-start
 *  header and the actor check honest when another backend is pinned.
 *  Async — these probes run inside the hook sweep, so the connector
 *  pick must not spawnSync the remote probe; name and store resolve
 *  concurrently. */
async function servingTasks(dir: string): Promise<{ name: string; store: TaskStoreAsync }> {
  const prefer = loadConfig(dir).connectors;
  const [name, store] = await Promise.all([
    facadeNameAsync('tasks', { dir }, { prefer }),
    tasksStoreAsync(dir, prefer),
  ]);
  return { name, store };
}

const beadsConnector: Connector = {
  name: 'beads',
  /** beads' auth probe IS the contract check — binary + call shape +
   *  store reachability. Carrying it on the connector keeps the command
   *  gate uniform: every serving backend answers "are you usable" the
   *  same way. */
  auth: ctx => {
    try {
      checkBeads(ctx.dir);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  },
  tasks: ctx => taskStore(ctx.dir),
  tasksAsync: ctx => taskStoreAsync(ctx.dir),
  hooks: () => ({
    async sessionStart(ctx) {
      try {
        const { name, store } = await servingTasks(ctx.dir);
        const ready = (await store.ready())
          .slice(0, 8)
          .map(r => `  ${r.id} ${shortTitle(r.title)}`.trimEnd());
        return ready.length > 0 ? [`${name} ready:\n${ready.join('\n')}`] : [];
      } catch {
        return [];
      }
    },
    async parallelWork(ctx) {
      try {
        // other sessions' live work — own claims are already this
        // session's business, naming them again would be a false nudge.
        // "Own" is verified: a marker id whose claim was refused is
        // foreign work — the exact collision this nudge exists for.
        const mine = await sessionTaskClaimsAsync(ctx);
        const { store } = await servingTasks(ctx.dir);
        const [me, rows] = await Promise.all([
          store.actor ? store.actor() : Promise.resolve(''),
          store.list({ status: 'in_progress' }),
        ]);
        const claimed = rows
          .filter(r => !isOwnClaim(r, mine, me))
          .slice(0, 5)
          .map(r => `${r.id} ${shortTitle(r.title)}`.trim());
        return claimed.length > 0 ? [`claimed beads: ${claimed.join(', ')}`] : [];
      } catch {
        return [];
      }
    },
    async stopGate(ctx) {
      try {
        const { name, store } = await servingTasks(ctx.dir);
        const [mine, me, claimed] = await Promise.all([
          sessionTaskClaimsAsync(ctx),
          store.actor ? store.actor() : Promise.resolve(''),
          store.list({ status: 'in_progress' }),
        ]);
        if (claimed.length === 0) {
          return [];
        }
        // foreign claims are ambient — the session can't close beads it
        // doesn't own, so they must never reach the stop output of a
        // session that armed nothing: armedHint shows only to 'task'-
        // armed sessions, and parallelWork already names them at session
        // start (bro-hpb35). Ownership is the store's assignee, not the
        // marker: a refused claim still arms the id, and a bead held by
        // another actor is never ours to close
        const own = claimed.filter(r => isOwnClaim(r, mine, me));
        const foreign = claimed.filter(r => !isOwnClaim(r, mine, me));
        const fmt = (r: { id: string; title?: string }): string =>
          `${r.id} ${shortTitle(r.title)}`.trim();
        // the close verb belongs to the SERVING backend — a zero-install
        // rig has no bd, so naming it would leave the gate un-clearable
        const verb = name === 'beads' ? '`bd close <id>`' : '`bro task close <id>`';
        // a claimed bead with an unmerged PR closes through the landing,
        // not by hand — surface the exact wiring so the correct path is
        // the easiest one to run (bro-tw20r). The probe is one light
        // host call, and only when an OWN claim blocks the stop at all
        // (kilo on #1194); the generic close-or-release stays the
        // fallback for bead-only work
        const out: GateContribution[] = [];
        if (own.length > 0) {
          let wiring = '';
          try {
            const rev = reviewHost(ctx.dir, loadConfig(ctx.dir).connectors, { quiet: true });
            const cur =
              rev.currentPrAsync === undefined
                ? await Promise.resolve(rev.currentPr())
                : await rev.currentPrAsync();
            if (cur && cur.state === 'OPEN' && own[0].id !== undefined) {
              wiring =
                ` — or wire the landing: \`bro act wait ${cur.pr} --bead ${own[0].id} --merge --cleanup\` ` +
                '(the bead closes when the commits land, never at handoff)';
            }
          } catch {
            // probe failure must never invent a blocker cost — the generic
            // close-or-release tail already covers the stop
          }
          out.push({
            aspect: 'task',
            block:
              `bro: claimed beads open: ${own.slice(0, 5).map(fmt).join(', ')} — ` +
              `close (${verb}) or release the claim before stopping${wiring}`,
          });
        }
        if (foreign.length > 0) {
          out.push({
            aspect: 'task',
            armedHint: `bro: claimed beads open: ${foreign.slice(0, 5).map(fmt).join(', ')}`,
          });
        }
        return out;
      } catch {
        return [];
      }
    },
  }),
  // mode gating (specs/bro-izpyk.2.md): ready-queue context serves every
  // active mode; claimed-work nudges and the own-claims stop gate are
  // code-plane behavior — plan/review sessions coordinate through their
  // own surfaces, and observe runs nothing here.
  activeIn: {
    sessionStart: ['plan', 'code', 'review', 'orchestrate'],
    parallelWork: ['code', 'orchestrate'],
    stopGate: ['code', 'orchestrate'],
  },
};

// --- built-in: git ---------------------------------------------------------------

/** Plain-git stacks — a repo no forge connector claimed still chains,
 *  syncs, and merges locally. Only ever claims via `matchDir` (any git
 *  dir): remote matches outrank it, and the registry-first default is
 *  honest too — a repo without a remote's stack verbs ARE local ops. */
const gitConnector: Connector = {
  name: 'git',
  matchDir: dir => gitTry(['-C', dir, 'rev-parse', '--git-dir']).code === 0,
  auth: ctx =>
    gitTry(['-C', ctx.dir, 'rev-parse', '--git-dir']).code === 0 ? null : 'not a git repository',
  stacks: ctx => gitStacks(ctx.dir),
};

// --- built-in: ledger ---------------------------------------------------------

/** The machine-wide session ledger — node:sqlite under the XDG state
 *  dir, fed lazily by the hook-spool drain. Machine-scoped, not
 *  project-scoped: ctx.dir is irrelevant, env paths decide. The designed
 *  default backend (epic spec's facade table) — never opt-in, and the
 *  only provider until a remote/jsonl backend registers. The facade
 *  memoizes: each instance lazily opens its own SQLite handle and
 *  LedgerFacade has no close — a per-resolution facade would leak one
 *  WAL connection per call in a long-lived process. */
let ledgerSingleton: LedgerFacade | undefined;
/** The claims plane shares the ledger's sqlite home — same memoization
 *  rule: one WAL connection per process, never per resolution. */
let claimsSingleton: ClaimFacade | undefined;
const ledgerConnector: Connector = {
  name: 'ledger',
  ledger: () => (ledgerSingleton ??= ledgerFacade()),
  claims: () =>
    (claimsSingleton ??= claimsFacade({
      // Claims are a ledger capability, but task:* is explicitly owned by
      // the configured tasks connector. Resolve it at claim time because
      // the project directory (and therefore its config) is only known
      // when ClaimFacade.claim/release receives the request.
      tasksForDir: dir => facade('tasks', { dir }, { prefer: loadConfig(dir).connectors }),
    })),
};

// --- registry ------------------------------------------------------------------

const registry: Connector[] = [beadsConnector, gitConnector, ledgerConnector];

/** Names that were in the registry at boot — unregisterConnector refuses
 *  to drop them: removing a built-in breaks facade resolution for every
 *  caller. */
const builtinConnectorNames = new Set(registry.map(x => x.name));

/** Plugin connectors register here (BroPlugin.connectors). Duplicate
 *  names are skipped — a plugin cannot shadow a built-in system. */
export function registerConnector(c: Connector): void {
  if (registry.some(x => x.name === c.name)) {
    console.error(`warning: connector "${c.name}" already registered — skipped`);
    return;
  }
  registry.push(c);
}

/** Remove a previously registered plugin connector by name — test
 *  cleanup counterpart to registerConnector. Built-in connectors
 *  (beads, git) are not removable through this. */
export function unregisterConnector(name: string): void {
  if (builtinConnectorNames.has(name)) {
    return;
  }
  const idx = registry.findIndex(x => x.name === name);
  if (idx >= 0) {
    registry.splice(idx, 1);
  }
}

export function connectors(): readonly Connector[] {
  return registry;
}

// --- resolution ----------------------------------------------------------------

export function remoteUrl(dir: string): string | undefined {
  const r = gitTry(['-C', dir, 'remote', 'get-url', 'origin']);
  return r.code === 0 && r.out.trim() !== '' ? r.out.trim() : undefined;
}

/** Async remoteUrl — hook/probe paths can't pay spawnSync (spec
 *  bro-36sx7.2); bounded like every async git probe. */
async function remoteUrlAsync(dir: string): Promise<string | undefined> {
  const r = await gitTryAsync(['-C', dir, 'remote', 'get-url', 'origin']);
  return r.code === 0 && r.out.trim() !== '' ? r.out.trim() : undefined;
}

export interface FacadeOpts {
  /** Explicit connector name — wins over config and auto-detect. */
  connector?: string;
  /** facade → connector precedence from bro.config.json `connectors`. */
  prefer?: Record<string, string>;
  /** Suppress operator diagnostics (the ambiguity pin hint). Hook planes
   *  set this: their stderr contract is silence, and they fire far too
   *  often for configuration advice to be a per-invocation warning. */
  quiet?: boolean;
}

/** Auto-detect picks memoized per (kind, dir, remote URL, registry
 *  shape, diagnostics mode) — a command resolves the same facade twice
 *  (auth gate, then the facade itself); the memo keeps the ambiguity
 *  warning single. The URL sits in the key so a mid-process
 *  `git remote set-url` re-resolves instead of serving a stale pick;
 *  registry length does the same for a later registerConnector. The
 *  diagnostics mode sits in the key because quiet hook resolution must
 *  not consume the one warning an operator spelling would have seen. */
const pickMemo = new Map<string, Connector>();

/** Ambiguity warning policy — only the bare eligible[0] fallback
 *  deserves a pin hint: a remote or project-layout claim is the
 *  designed winner, and a designed default (registry-first when
 *  matchers exist but none claimed, e.g. specs: bare repo → native)
 *  is settled, not a coin flip. Per-facade opt-ins count the same way
 *  for this kind — they're name-only alternatives here. */
function warnIfAmbiguous(
  kind: string,
  providers: Connector[],
  pick: Connector,
  claimed: boolean
): void {
  if (claimed || providers.length <= 1) {
    return;
  }
  const designedDefault = pick === providers[0] && providers.some(c => c.matchDir !== undefined);
  if (designedDefault) {
    return;
  }
  // A default whose every alternative must be named explicitly is a
  // settled default, not a coin flip — warning on it would train people
  // to ignore the warning that matters. Per-facade opt-ins count the
  // same way for this kind — they're name-only alternatives here.
  const nameOnly = (c: Connector): boolean =>
    c.optIn === true || (c.optInFacades as readonly string[] | undefined)?.includes(kind) === true;
  const others = providers.filter(c => c !== pick);
  if (pick === providers[0] && others.length > 0 && others.every(nameOnly)) {
    return;
  }
  console.error(
    `warning: ${providers.map(c => c.name).join(', ')} all provide "${kind}" ` +
      `— using ${pick.name}; set connectors.${kind} in bro.config.json`
  );
}

/** Hook planes need the same pick with none of the operator advice. The
 *  seam stays outside warnIfAmbiguous so the warning policy itself keeps
 *  one shape: decide whether an ambiguous pick deserves a pin hint. */
function warnAmbiguityUnlessQuiet(
  kind: string,
  providers: Connector[],
  pick: Connector,
  claimed: boolean,
  quiet: boolean
): void {
  if (quiet) {
    return;
  }
  warnIfAmbiguous(kind, providers, pick, claimed);
}

/** The named-connector short-circuit — an explicit `connector:`/`prefer`
 *  pin wins outright and never pays the remote probe. */
function namedConnector<K extends keyof FacadeMap>(
  kind: K,
  providers: Connector[],
  opts: FacadeOpts
): Connector | undefined {
  const named = opts.connector ?? opts.prefer?.[kind];
  if (named === undefined) {
    return undefined;
  }
  const pick = providers.find(c => c.name === named);
  if (!pick) {
    throw new Error(`connector "${named}" does not provide "${kind}"`);
  }
  return pick;
}

/** Auto-detect once the remote URL is resolved — memo + remote/dir
 *  match + ambiguity warning. Shared by the sync and async picks so
 *  both resolve through identical precedence. */
function pickConnectorAuto<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  providers: Connector[],
  url: string | undefined,
  quiet = false
): Connector {
  const key = `${kind}\0${ctx.dir}\0${url ?? ''}\0${registry.length}\0${String(quiet)}`;
  const memo = pickMemo.get(key);
  if (memo !== undefined) {
    return memo;
  }
  // optIn providers are never auto-picked — the flag's whole contract is
  // name-only selection, so an unnamed resolution that reached one would
  // quietly configure a transport the user never asked for. optInFacades
  // applies the same rule per capability.
  const eligible = providers.filter(
    c => c.optIn !== true && !(c.optInFacades as readonly string[] | undefined)?.includes(kind)
  );
  const remote = url === undefined ? undefined : eligible.find(c => c.matchRemote?.(url));
  // no remote claim → project-layout match (specs: .specify/, openspec/)
  const dir = remote === undefined ? eligible.find(c => c.matchDir?.(ctx.dir)) : undefined;
  const pick = remote ?? dir ?? eligible[0];
  if (!pick) {
    throw new Error(
      providers.length === 0
        ? `no connector provides "${kind}"`
        : `every "${kind}" provider is opt-in — set connectors.${kind} in bro.config.json`
    );
  }
  // a remote or project-layout claim is the designed winner, not an
  // ambiguity — the warning exists for the bare eligible[0] fallback
  warnAmbiguityUnlessQuiet(kind, providers, pick, remote !== undefined || dir !== undefined, quiet);
  pickMemo.set(key, pick);
  return pick;
}

/** The connector chosen to serve `kind` — shared by facade() and auth
 *  probing so both resolve through the same precedence. */
function pickConnector<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts
): Connector {
  const providers = registry.filter(c => typeof c[kind as keyof Connector] === 'function');
  return (
    namedConnector(kind, providers, opts) ??
    pickConnectorAuto(kind, ctx, providers, remoteUrl(ctx.dir), opts.quiet === true)
  );
}

/** Async pickConnector — the remote probe rides gitTryAsync so a hook
 *  sweep's resolution doesn't freeze sibling timers on spawnSync. */
async function pickConnectorAsync<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts
): Promise<Connector> {
  const providers = registry.filter(c => typeof c[kind as keyof Connector] === 'function');
  return (
    namedConnector(kind, providers, opts) ??
    pickConnectorAuto(kind, ctx, providers, await remoteUrlAsync(ctx.dir), opts.quiet === true)
  );
}

/** Resolve the facade a command needs. Throws when nothing provides it —
 *  callers that probe rather than require should catch or pre-check
 *  `connectors()`. */
export function facade<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts = {}
): FacadeMap[K] {
  const pick = pickConnector(kind, ctx, opts);
  // static dispatch per facade — pickConnector already proved the
  // method exists, and a dynamic pick[kind] reads as object-injection
  // to SAST while adding nothing
  switch (kind) {
    case 'tasks':
      return pick.tasks!(ctx) as FacadeMap[K];
    case 'tasksAsync':
      return pick.tasksAsync!(ctx) as FacadeMap[K];
    case 'reviews':
      return pick.reviews!(ctx) as FacadeMap[K];
    case 'mergeQueue':
      return pick.mergeQueue!(ctx) as FacadeMap[K];
    case 'specs':
      return pick.specs!(ctx) as FacadeMap[K];
    case 'judge':
      return pick.judge!(ctx) as FacadeMap[K];
    case 'events':
      return pick.events!(ctx) as FacadeMap[K];
    case 'queries':
      return pick.queries!(ctx) as FacadeMap[K];
    case 'stacks':
      return pick.stacks!(ctx) as FacadeMap[K];
    case 'ledger':
      return pick.ledger!(ctx) as FacadeMap[K];
    case 'claims':
      return pick.claims!(ctx) as FacadeMap[K];
    default:
      throw new Error(`connector "${pick.name}" does not provide "${String(kind)}"`);
  }
}

/** The name of the connector facade() would pick for `kind` — same
 *  precedence, for callers that need the serving connector's identity
 *  (e.g. "is the configured fallback the same connector as the
 *  primary?"). */
export function facadeName<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts = {}
): string {
  return pickConnector(kind, ctx, opts).name;
}

/** Async facadeName — same precedence, but the remote probe is the
 *  bounded async git twin (hook paths, spec bro-36sx7.2). */
export async function facadeNameAsync<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts = {}
): Promise<string> {
  return (await pickConnectorAsync(kind, ctx, opts)).name;
}

/** The serving connector's auth probe — null when ready, else the
 *  remediation line. Resolution failures surface as the message: a
 *  missing provider is as unusable as a missing credential. */
export function facadeAuth<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts = {}
): string | null {
  try {
    const c = pickConnector(kind, ctx, opts);
    // the sync signature is a convention plugins can violate — a Promise
    // is truthy, sails past ?? null, and prints as "[object Promise]",
    // so check the shape and name the plugin instead
    const r: unknown = c.auth?.(ctx);
    if (r === null || r === undefined) {
      return null;
    }
    if (typeof r !== 'string') {
      if (r instanceof Promise) {
        // swallow rejections — the diagnostic already carries the bug
        r.catch(() => {});
      }
      const got = r instanceof Promise ? 'a Promise' : typeof r;
      return `connector "${c.name}": auth probe must be sync — got ${got}`;
    }
    return r;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Hard auth gate for commands — exits(1) with the remediation line when
 *  the resolved connector isn't usable. */
import { CommandError } from './errors.ts';
import { EXIT } from './exits.ts';

export function ensureAuth<K extends keyof FacadeMap>(
  kind: K,
  ctx: ConnectorCtx,
  opts: FacadeOpts = {}
): void {
  const msg = facadeAuth(kind, ctx, opts);
  if (msg) {
    throw new CommandError(`error: ${msg}`, EXIT.error);
  }
}

/** Gate a command on the SERVING tasks backend — the connector's own
 *  auth() probe answers "are you usable" (beads → checkBeads: binary +
 *  contract + store; github → `gh auth status`; a plugin → its
 *  remediation line), so a misconfigured pin fails with the connector's
 *  own remediation. Returns the serving connector's name — callers that
 *  still have beads-only tails (BEADS_DIR pinning, bd sync) branch on
 *  it instead of re-resolving. */
export function ensureTasksBackend(dir: string, prefer?: Record<string, string>): string {
  const name = facadeName('tasks', { dir }, { prefer });
  ensureAuth('tasks', { dir }, { prefer });
  return name;
}

/** facade('reviews') bound to a dir — the common resolution path for
 *  review-host commands (act/debt/hooks). */
export function reviewHost(
  dir: string = process.cwd(),
  prefer?: Record<string, string>,
  opts: Pick<FacadeOpts, 'quiet'> = {}
): ReviewFacade {
  return facade('reviews', { dir }, { prefer, quiet: opts.quiet });
}

/** Async reviewHost — connector selection rides the bounded async remote
 *  probe so probe sweeps do not serialize on spawnSync before they even
 *  reach the host. The returned facade is the same connector contract;
 *  callers use its async method twins where probe parallelism matters. */
export async function reviewHostAsync(
  dir: string = process.cwd(),
  prefer?: Record<string, string>,
  opts: Pick<FacadeOpts, 'quiet'> = {}
): Promise<ReviewFacade> {
  const pick = await pickConnectorAsync('reviews', { dir }, { prefer, quiet: opts.quiet });
  if (pick.reviews === undefined) {
    throw new Error(`connector "${pick.name}" does not provide "reviews"`);
  }
  // Invoke through the receiver — connector factories are object methods,
  // and extracting the function would strip a plugin's `this`.
  return pick.reviews({ dir });
}
    throw new Error(`connector "${pick.name}" does not provide "reviews"`);
  }
  // Invoke through the receiver — connector factories are object methods,
  // and extracting the function would strip a plugin's `this`.
  return pick.reviews({ dir });
}

/** Async ledger facade resolution — machine-wide enumeration paths use
 *  the same async connector pick as review probes instead of paying a
 *  synchronous remote probe before reading the ledger. */
export async function ledgerFacadeAsync(
  dir: string = process.cwd(),
  prefer?: Record<string, string>
): Promise<LedgerFacade> {
  const pick = await pickConnectorAsync('ledger', { dir }, { prefer });
  if (pick.ledger === undefined) {
    throw new Error(`connector "${pick.name}" does not provide "ledger"`);
  }
  // Invoke through the receiver — connector factories are object methods,
  // and extracting the function would strip a plugin's `this`.
  return pick.ledger({ dir });
}

/** facade('mergeQueue') — null when `connectors.mergeQueue` isn't
 *  configured. Queue connectors are opt-in only, so an unnamed
 *  resolution would throw 'every provider is opt-in'; the explicit
 *  null keeps "no external queue" a value, not an exception. A
 *  configured-but-unknown name still throws — a misconfigured queue
 *  fails loud, never silently direct-merges. */
export function mergeQueueHost(
  dir: string = process.cwd(),
  prefer?: Record<string, string>
): MergeQueueFacade | null {
  if (prefer?.mergeQueue === undefined) {
    return null;
  }
  return facade('mergeQueue', { dir }, { prefer });
}

/** facade('specs') bound to a dir — the SDD tool this project runs.
 *  hasSpec is coverage over the WHOLE checkout set: a spec living in a
 *  linked worktree counts (a bead's spec committed on its feature
 *  branch reads MISSING from the main checkout otherwise — recurring
 *  false-positive nags, bro-3rhzs). The wrap stays connector-agnostic —
 *  each sibling answers with the same resolved tool (prefer rides
 *  along); tree/scope/scaffold stay single-checkout, drift resolves
 *  where the file actually lives. */
export function specStore(dir: string = process.cwd(), prefer?: Record<string, string>): SpecStore {
  const store = facade('specs', { dir }, { prefer });
  // delegate, never spread — a class-instance store's prototype methods
  // must survive the wrap (spread copies own enumerable props only)
  const wrapped: SpecStore = {
    hasSpec: id => store.hasSpec(id) || siblingHasSpec(dir, prefer, id),
    remedy: id => store.remedy(id),
    policy: () => store.policy(),
    tree: () => store.tree(),
  };
  if (store.scaffold !== undefined) {
    wrapped.scaffold = (id, opts) => store.scaffold!(id, opts);
  }
  if (store.scope !== undefined) {
    wrapped.scope = id => store.scope!(id);
  }
  if (store.resolve !== undefined) {
    wrapped.resolve = id => store.resolve!(id);
  }
  if (store.list !== undefined) {
    wrapped.list = filter => store.list!(filter);
  }
  if (store.status !== undefined) {
    wrapped.status = id => store.status!(id);
  }
  return wrapped;
}

/** The worktree-scan half of coverage — runs only on a local miss, so
 *  a found spec never pays the `worktree list` spawn. The caller's own
 *  checkout is skipped (its connector already answered); a bare dir
 *  owns no checkout, so every listed root is a sibling there. A sibling
 *  whose dir vanished or whose resolution throws fails open — a stale
 *  admin entry never flips a verdict. Raw facade per sibling, not
 *  specStore — the wrapped form would rescan siblings recursively. */
function siblingHasSpec(
  dir: string,
  prefer: Record<string, string> | undefined,
  id: string
): boolean {
  const roots = gitWorktreeRoots(dir);
  if (roots.length === 0) {
    return false;
  }
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const top = gitTry(['-C', dir, 'rev-parse', '--show-toplevel']);
  const own = top.code === 0 ? real(top.out.trim()) : null;
  for (const wt of roots) {
    if (own !== null && real(wt) === own) {
      continue;
    }
    try {
      if (facade('specs', { dir: wt }, { prefer }).hasSpec(id)) {
        return true;
      }
    } catch {
      // fail-open per worktree
    }
  }
  return false;
}

/** facade('stacks') bound to a dir — stack ops dispatch (sync cascade
 *  ownership, native chain merge). Resolution never throws to callers
 *  that probe — wrap at the call site like reviewHost users do. */
export function stackHost(
  dir: string = process.cwd(),
  prefer?: Record<string, string>
): StackFacade {
  return facade('stacks', { dir }, { prefer });
}

/** facade('tasksAsync') bound to a dir — the probe-path task surface.
 *  A connector without `tasksAsync` gets its sync `tasks` store
 *  wrapped in async signatures — reads stay sequential for it, which
 *  is exactly the status quo; the API just stops forcing sync on
 *  everyone else. */
export function tasksAsync(
  dir: string = process.cwd(),
  prefer?: Record<string, string>
): TaskStoreAsync {
  // An explicit connectors.tasksAsync preference wins outright. Else
  // resolve the SAME connector `tasks` would pick — prefer/matchDir/
  // remote all apply — so the probe path never silently reads a
  // different backend than command paths do. A connector without
  // `tasksAsync` gets its sync store wrapped: reads stay sequential for
  // it, which is exactly the status quo.
  if (prefer?.tasksAsync !== undefined) {
    try {
      return facade('tasksAsync', { dir }, { prefer });
    } catch {
      // fall through to the selected tasks connector
    }
  }
  return taskStoreFromPick(pickConnector('tasks', { dir }, { prefer }), dir);
}

/** Async-resolution tasksAsync — the probe-path twin for hook sweeps:
 *  identical precedence, but the connector pick's remote probe rides
 *  gitTryAsync instead of a spawnSync that would freeze the sweep. */
export async function tasksStoreAsync(
  dir: string = process.cwd(),
  prefer?: Record<string, string>
): Promise<TaskStoreAsync> {
  if (prefer?.tasksAsync !== undefined) {
    try {
      return facade('tasksAsync', { dir }, { prefer });
    } catch {
      // fall through to the selected tasks connector
    }
  }
  return taskStoreFromPick(await pickConnectorAsync('tasks', { dir }, { prefer }), dir);
}

/** The picked connector → TaskStoreAsync — the connector's own
 *  `tasksAsync` surface when it has one, else its sync store wrapped
 *  in async signatures (reads stay sequential for it). */
function taskStoreFromPick(pick: Connector, dir: string): TaskStoreAsync {
  if (pick.tasksAsync !== undefined) {
    return pick.tasksAsync({ dir });
  }
  const s = pick.tasks!({ dir });
  return {
    list: f => Promise.resolve(s.list(f)),
    ready: f => Promise.resolve(s.ready(f)),
    get: id => Promise.resolve(s.get(id)),
    // exposed only when the sync store really batches — a faked serial
    // getMany would hide the capability from the degrade decision
    ...(s.getMany === undefined
      ? {}
      : { getMany: (ids: string[]) => Promise.resolve(s.getMany!(ids)) }),
    children: id => Promise.resolve(s.children(id)),
    deps: (ids, opts) => Promise.resolve(s.deps(ids, opts)),
    neighbors: (id, opts) => Promise.resolve(s.neighbors(id, opts)),
    actor: () => Promise.resolve(s.actor?.() ?? ''),
    slotHolder:
      s.slot === undefined ? undefined : name => Promise.resolve(s.slot!(name)?.holder() ?? null),
  };
}

/** Every registered connector's hook probes paired with its name —
 *  hooks collect, never pick: each system reports its own ambient
 *  state. The name rides along so perf rows can blame a connector, and
 *  `activeIn` rides along so collectors can apply mode gating without a
 *  second registry lookup. */
export function connectorHooks(ctx: ConnectorCtx): {
  name: string;
  hooks: ConnectorHooks;
  activeIn?: Connector['activeIn'];
}[] {
  const out: { name: string; hooks: ConnectorHooks; activeIn?: Connector['activeIn'] }[] = [];
  for (const c of registry) {
    try {
      const h = c.hooks?.(ctx);
      if (h) {
        out.push({ name: c.name, hooks: h, activeIn: c.activeIn });
      }
    } catch {
      // a wedged connector contributes no probes — fail-open
    }
  }
  return out;
}

/** Whether `kind` may run for this connector under `mode` — the
 *  `activeIn` contract (specs/bro-izpyk.2.md): no declaration or no
 *  ctx.mode means unrestricted; a declared kind list must contain the
 *  mode. `observe` sessions therefore only ever see probes a connector
 *  explicitly opened to them (or never gated at all). */
export function connectorHookActive(
  activeIn: Connector['activeIn'],
  kind: keyof ConnectorHooks,
  mode: Mode | undefined
): boolean {
  if (mode === undefined || activeIn === undefined) {
    return true;
  }
  const modes = activeIn[kind];
  return modes === undefined || modes.includes(mode);
}

/** One collected guard declaration — `guard` set means it validated;
 *  `problems` set means a malformed contribution (connector) or a def
 *  dropped at config parse (config defs never reach collection). */
export interface CollectedGuard {
  /** 'config' for repo defs, else the contributing connector's name. */
  source: string;
  guard?: Guard;
  /** The offending declaration's name when it was readable — lets
   *  `bro guard list` identify a skipped entry. */
  name?: string;
  problems?: string[];
}

/** All guard declarations in resolution order — config defs first,
 *  then connectors in registry order; a duplicate name loses to the
 *  earlier declaration (warn + annotated, never silently). Connector
 *  contributions fail open: throws and malformed entries are skipped.
 *
 *  Hook-path cache (spec bro-gwh2a): the collected set is replayed from
 *  a per-(dir, session, defs, contributor-set) record under
 *  `<git-common>/bro/hooks/cache/` when the fingerprint holds — each
 *  hook invocation is a fresh process, so without it the same
 *  declarations are collected and the same dedup warnings emitted on
 *  EVERY call. Collection itself stays cheap; the win is warnings
 *  firing once per fingerprint instead of once per event, plus skipped
 *  connector `guards()` calls. A connector that computes contributions
 *  per call is an anti-pattern (guard clauses exist for per-event
 *  dynamism) — the TTL bounds even that to COLLECTED_GUARDS_TTL_MS. */
export function collectGuards(ctx: ConnectorCtx, defs: Guard[] = []): CollectedGuard[] {
  const cached = readCollectedGuards(ctx, defs);
  if (cached !== undefined) {
    return cached;
  }
  const collected = collectGuardsLive(ctx, defs);
  writeCollectedGuards(ctx, defs, collected);
  return collected;
}

/** Bounds the one thing the fingerprint can't see — a connector
 *  `guards()` whose result varies behind an unchanged config. */
const COLLECTED_GUARDS_TTL_MS = 5 * 60_000;

interface CollectedGuardsRecord {
  v: 1;
  dir: string;
  sessionId: string;
  defsHash: string;
  contributors: string;
  ts: number;
  collected: CollectedGuard[];
}

/** The fingerprint inputs: defs serialize to a content hash (config
 *  edits invalidate immediately), contributor names capture registry
 *  changes (external plugin load, test register/unregister). `file`
 *  is the record's path — undefined key means "cache off, run live". */
function collectedGuardsKey(
  ctx: ConnectorCtx,
  defs: Guard[]
): (Omit<CollectedGuardsRecord, 'ts' | 'collected'> & { file: string }) | undefined {
  const dir = resolve(ctx.dir);
  const cacheDir = hookCacheDir(dir);
  if (cacheDir === null || !isJsonData(defs)) {
    // no repo/disabled → no cache; a def that can't round-trip can't
    // be fingerprinted
    return undefined;
  }
  const sessionId = ctx.sessionId ?? '';
  return {
    v: 1,
    dir,
    sessionId,
    defsHash: cacheKey(JSON.stringify(defs)),
    contributors: registry
      .filter(c => c.guards !== undefined)
      .map(c => c.name)
      .join(','),
    file: join(cacheDir, `guards-collected-${cacheKey(`${dir}|${sessionId}`)}.json`),
  };
}

/** A replayed row must carry the collectRow contract: `source` plus a
 *  still-valid `guard` or a `problems` list — a hand-edited or stale
 *  record can't feed the engine a malformed declaration. */
function isCollectedRow(row: unknown): row is CollectedGuard {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    return false;
  }
  const r = row as Record<string, unknown>;
  return (
    typeof r.source === 'string' &&
    (r.guard === undefined || guardProblems(r.guard).length === 0) &&
    (r.name === undefined || typeof r.name === 'string') &&
    (r.problems === undefined ||
      (Array.isArray(r.problems) && r.problems.every(p => typeof p === 'string'))) &&
    (r.guard !== undefined || r.problems !== undefined)
  );
}

function readCollectedGuards(ctx: ConnectorCtx, defs: Guard[]): CollectedGuard[] | undefined {
  try {
    const key = collectedGuardsKey(ctx, defs);
    if (key === undefined) {
      return undefined;
    }
    const rec = readCacheFile(key.file);
    if (
      rec === undefined ||
      rec.v !== 1 ||
      rec.dir !== key.dir ||
      rec.sessionId !== key.sessionId ||
      rec.defsHash !== key.defsHash ||
      rec.contributors !== key.contributors ||
      typeof rec.ts !== 'number' ||
      Date.now() - rec.ts >= COLLECTED_GUARDS_TTL_MS ||
      !Array.isArray(rec.collected) ||
      !isJsonData(rec.collected) ||
      !rec.collected.every(isCollectedRow)
    ) {
      return undefined;
    }
    return rec.collected as CollectedGuard[];
  } catch {
    return undefined; // any cache failure → live collect (fail-open)
  }
}

function writeCollectedGuards(ctx: ConnectorCtx, defs: Guard[], collected: CollectedGuard[]): void {
  try {
    const key = collectedGuardsKey(ctx, defs);
    if (key === undefined || !isJsonData(collected)) {
      return;
    }
    const { file, ...fingerprint } = key;
    const record: CollectedGuardsRecord = { ...fingerprint, ts: Date.now(), collected };
    writeCacheFile(file, record, 'guards-collected-');
  } catch {
    // caching is best-effort — a failed write degrades to re-collect
  }
}

function collectGuardsLive(ctx: ConnectorCtx, defs: Guard[] = []): CollectedGuard[] {
  const seen = new Set<string>();
  const out: CollectedGuard[] = [];
  const push = (source: string, guard?: Guard, problems?: string[], name?: string): void => {
    out.push(collectRow(seen, source, guard, problems, name));
  };
  for (const g of defs) {
    push('config', g);
  }
  for (const c of registry) {
    collectConnectorGuards(ctx, c, push);
  }
  return out;
}

/** One declaration → its collected row. A live guard de-dupes by name;
 *  a `problems` carry means the row annotates a skipped entry. */
function collectRow(
  seen: Set<string>,
  source: string,
  guard: Guard | undefined,
  problems: string[] | undefined,
  name: string | undefined
): CollectedGuard {
  if (guard !== undefined && seen.has(guard.name)) {
    console.error(
      `bro: guard '${guard.name}' from ${source} duplicates an earlier declaration — skipped`
    );
    return {
      source,
      name: guard.name,
      problems: [`duplicate name — shadowed by an earlier declaration`],
    };
  }
  if (guard !== undefined) {
    seen.add(guard.name);
  }
  return problems === undefined ? { source, guard } : { source, name, problems };
}

/** One connector's contributions — fail open: a throwing `guards()` or
 *  a malformed entry is warned + skipped, never fatal. */
function collectConnectorGuards(
  ctx: ConnectorCtx,
  c: Connector,
  push: (source: string, guard?: Guard, problems?: string[], name?: string) => void
): void {
  let declared: Guard[] | undefined;
  try {
    declared = c.guards?.(ctx);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`bro: connector '${c.name}' guards() threw — skipped: ${detail}`);
    // a problems row marks the collection degraded — consumers that
    // record resolved coverage (the hook fast-path's guards/ dir) must
    // not mistake "skipped" for "contributes nothing"
    push(c.name, undefined, [`guards() threw: ${detail}`]);
    return;
  }
  if (declared !== undefined && !Array.isArray(declared)) {
    console.error(`bro: connector '${c.name}' guards() returned a non-array — skipped`);
    push(c.name, undefined, ['guards() returned a non-array']);
    return;
  }
  for (const raw of declared ?? []) {
    const problems = guardProblems(raw);
    if (problems.length === 0) {
      push(c.name, raw);
      continue;
    }
    const id = (raw as { name?: unknown } | null)?.name;
    const label = typeof id === 'string' ? `'${id}'` : '<unnamed>';
    console.error(
      `bro: connector '${c.name}' guard ${label} is malformed — skipped: ${problems.join('; ')}`
    );
    push(c.name, undefined, problems, typeof id === 'string' ? id : undefined);
  }
}

/** Per-probe budget — a hung connector (dead network, wedged CLI) must
 *  not stall the whole hook. Racing the probe means the output goes out
 *  on time even if a spawned child lingers. */
export const PROBE_TIMEOUT_MS = 4_000;

/** Sentinel fallback — lets a collector tell "probe timed out" apart
 *  from a probe that genuinely answered `undefined`. */
const PROBE_TIMED_OUT: unique symbol = Symbol('probe-timed-out');

async function probeWithTimeout<T>(p: () => MaybePromise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    // The thunk runs AFTER the timer is armed — for a sync probe that's
    // still a blocking call no timer can preempt, but the budget is at
    // least honest about what it measured.
    return await Promise.race([Promise.resolve().then(p), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A connector sweep's lines plus whether every probe answered inside
 *  its budget — `settled: false` means a timeout or throw hid state, so
 *  empty `lines` reads "unknown", not "nothing to report". */
export interface ProbeResult {
  lines: string[];
  settled: boolean;
}

/** One probe's timing row — the perf journal's per-connector record.
 *  `timedOut` = the probe raced past its budget; `failed` = it threw
 *  (or a missing probe was skipped — absent probes report nothing). */
export interface ProbeTiming {
  connector: string;
  ms: number;
  timedOut?: true;
  failed?: true;
  /** Output hit the connector byte cap — the child was killed and the
   *  retained stdout is a prefix, not the probe's full answer. */
  truncated?: true;
}

/** Report one timing row per probe — wired to the perf journal by the
 *  hooks bus; collectors default to silent so tests and non-hook
 *  callers see no behavior change. */
export type ProbeReporter = (rows: ProbeTiming[]) => void;

/** Collect a line-producing probe across all connectors — fail-open
 *  per connector, one wedged system must not starve the rest. A probe
 *  that times out or throws still contributes nothing, but flips
 *  `settled` so the caller can retry instead of caching the miss.
 *  Probes run in parallel — the sweep's worst case is ONE probe
 *  budget, not N; output order stays registry order. */
async function collectLines(
  ctx: ConnectorCtx,
  kind: keyof ConnectorHooks,
  probe: (h: ConnectorHooks) => MaybePromise<string[] | undefined>,
  onProbe?: ProbeReporter
): Promise<ProbeResult> {
  const rows = await Promise.all(
    connectorHooks(ctx)
      .filter(({ activeIn }) => connectorHookActive(activeIn, kind, ctx.mode))
      .map(async ({ name, hooks }) => {
        const t0 = Date.now();
        try {
          const r = await probeWithTimeout<string[] | undefined | typeof PROBE_TIMED_OUT>(
            () => probe(hooks),
            PROBE_TIMED_OUT
          );
          return {
            name,
            lines: r === PROBE_TIMED_OUT ? [] : (r ?? []),
            timing: {
              connector: name,
              ms: Date.now() - t0,
              ...(r === PROBE_TIMED_OUT ? { timedOut: true as const } : {}),
            },
            settled: r !== PROBE_TIMED_OUT,
          };
        } catch {
          return {
            name,
            lines: [] as string[],
            timing: { connector: name, ms: Date.now() - t0, failed: true as const },
            settled: false,
          };
        }
      })
  );
  onProbe?.(rows.map(r => r.timing));
  return {
    lines: rows.flatMap(r => r.lines),
    settled: rows.every(r => r.settled),
  };
}

/** Collect session-start context lines from all connectors. */
export async function sessionStartLines(ctx: ConnectorCtx): Promise<string[]> {
  return (await sessionStartProbe(ctx)).lines;
}

/** Session-start lines plus the settle flag — rehydrate marks are only
 *  honest when every probe answered. */
export function sessionStartProbe(
  ctx: ConnectorCtx,
  onProbe?: ProbeReporter
): Promise<ProbeResult> {
  return collectLines(ctx, 'sessionStart', h => h.sessionStart?.(ctx), onProbe);
}

/** Collect parallel-work signals from all connectors. */
export async function parallelWorkLines(ctx: ConnectorCtx): Promise<string[]> {
  return (await parallelWorkProbe(ctx)).lines;
}

/** Parallel-work lines plus the settle flag. */
export function parallelWorkProbe(
  ctx: ConnectorCtx,
  onProbe?: ProbeReporter
): Promise<ProbeResult> {
  return collectLines(ctx, 'parallelWork', h => h.parallelWork?.(ctx), onProbe);
}

/** Collect prompt-submit context from all connectors. */
export async function promptContextLines(
  ctx: ConnectorCtx,
  prompt: string,
  onProbe?: ProbeReporter
): Promise<string[]> {
  return (await collectLines(ctx, 'promptSubmit', h => h.promptSubmit?.(ctx, prompt), onProbe))
    .lines;
}

/** Collect post-tool context lines from all connectors — mailbox
 *  drains and other per-event probes. */
export async function postToolLines(ctx: ConnectorCtx, onProbe?: ProbeReporter): Promise<string[]> {
  return (await collectLines(ctx, 'postTool', h => h.postTool?.(ctx), onProbe)).lines;
}

/** Fire every connector's taskFinish probe — the `bro exec` report-back
 *  sweep. Side-effect probes, parallel and fail-open like the line
 *  collectors: one wedged system must not delay the caller's own exit. */
export async function taskFinishProbes(
  ctx: ConnectorCtx,
  report: TaskFinishReport,
  onProbe?: ProbeReporter
): Promise<void> {
  const rows = await Promise.all(
    connectorHooks(ctx)
      .filter(({ activeIn }) => connectorHookActive(activeIn, 'taskFinish', ctx.mode))
      .map(async ({ name, hooks }) => {
        const t0 = Date.now();
        try {
          const r = await probeWithTimeout<void | typeof PROBE_TIMED_OUT>(
            () => hooks.taskFinish?.(ctx, report),
            PROBE_TIMED_OUT
          );
          return {
            connector: name,
            ms: Date.now() - t0,
            ...(r === PROBE_TIMED_OUT ? { timedOut: true as const } : {}),
          };
        } catch {
          return { connector: name, ms: Date.now() - t0, failed: true as const };
        }
      })
  );
  onProbe?.(rows);
}

/** Collect stop-gate contributions from all connectors — the caller
 *  applies the session-arming policy to each. Parallel like the line
 *  sweeps: one wedged probe must not serialize the gate. */
export async function stopGateContributions(
  ctx: ConnectorCtx,
  onProbe?: ProbeReporter
): Promise<GateContribution[]> {
  const rows = await Promise.all(
    connectorHooks(ctx)
      .filter(({ activeIn }) => connectorHookActive(activeIn, 'stopGate', ctx.mode))
      .map(async ({ name, hooks }) => {
        const t0 = Date.now();
        try {
          const r = await probeWithTimeout<GateContribution[] | undefined | typeof PROBE_TIMED_OUT>(
            () => hooks.stopGate?.(ctx),
            PROBE_TIMED_OUT
          );
          return {
            contributions: r === PROBE_TIMED_OUT ? [] : (r ?? []),
            timing: {
              connector: name,
              ms: Date.now() - t0,
              ...(r === PROBE_TIMED_OUT ? { timedOut: true as const } : {}),
            },
          };
        } catch {
          return {
            contributions: [] as GateContribution[],
            timing: { connector: name, ms: Date.now() - t0, failed: true as const },
          };
        }
      })
  );
  onProbe?.(rows.map(r => r.timing));
  return rows.flatMap(r => r.contributions);
}

/** Collect pre-tool verdicts from all connectors — the caller decides
 *  whether a block or an input override wins. */
export async function preToolVerdicts(
  ctx: ConnectorCtx,
  tool: string,
  input: Record<string, unknown>
): Promise<PreToolVerdict[]> {
  // parallel probes, registry-order merge — a wedged connector can't
  // stall the queue and verdict order stays the config's
  const verdicts = await Promise.all(
    connectorHooks(ctx)
      .filter(({ activeIn }) => connectorHookActive(activeIn, 'preTool', ctx.mode))
      .map(async ({ hooks }) => {
        try {
          return (
            (await probeWithTimeout(() => hooks.preTool?.(ctx, { tool, input }), undefined)) ?? []
          );
        } catch {
          return []; // fail-open
        }
      })
  );
  return verdicts.flat();
}
