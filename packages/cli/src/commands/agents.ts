/**
 * `bro agents` — the supervisor surface over the agents facade.
 * Spec: specs/sessions/bro-f4ot/spec.md.
 *
 *   bro agents status [<id|step>] [--json] [--connector <name>]
 *                       agent plane: every backend × its agents; an arg
 *                       prints one agent's detail. Degraded backends
 *                       warn — never a hard failure of the view.
 *   bro agents up [<step>] [--connector <name>] [--worktree <path>]
 *                  [--prompt-file <file>] [--beads-dir <dir>]
 *                       no arg: the resolved backend's supervisor up —
 *                       `supervisor:'none'` backends (native) are
 *                       self-sufficient, so it's a reported no-op.
 *                       with <step>: spawn the step's agent — a lost /
 *                       exited agent is RESPAWNED on the same agentId
 *                       (the claim rebinds), a live one is a SpawnError.
 *                       A `blocked` one (rate_limited/quota cause with
 *                       the block still held) is refused with the
 *                       provider's reset — `down` clears it.
 *                       This is the action behind fleet's
 *                       `lost — respawn?` decision surface.
 *                       Provider vocabulary (spec bro-5hx1.1):
 *                       --provider/--model/--profile/--auto-approve
 *                       resolve through fleet.profiles →
 *                       agents.<backend>.provider → the legacy
 *                       command template, pinning BRO_AGENT_PROVIDER/
 *                       BRO_AGENT_MODEL provenance onto the worker.
 *                       --class names a fleet.routing lane (spec
 *                       bro-1x7p) — the routed chain supplies the
 *                       provider when no explicit lane was picked.
 *   bro agents down [<id|step>] [--connector <name>]
 *                       no arg: supervisor down. With a target: stop
 *                       that one agent — idempotent, a gone agent is
 *                       the desired end state, exit 0.
 *   bro agents steer <id|step> <text> [--interrupt] [--connector <name>]
 *                       deliver text to a LIVE worker mid-run —
 *                       --interrupt first cancels the in-flight turn
 *                       (herdr send-keys esc) so the text becomes the
 *                       NEXT instruction, not a queued composer
 *                       follow-up consumed after the current turn.
 *   bro agents log <id|step> [--follow] [--lines <N>]
 *                       tail the agent's recorded .log — the wire
 *                       streams into it, nothing else surfaces it
 *                       (spec bro-j1kk2.1). --follow is tail -F:
 *                       truncation and remove/respawn-reopen are
 *                       reported on stderr, never silently skipped.
 *
 * The respawn semantics live in the connector (spawn dedup correlates
 * the beads claim with the registry's liveness); this command only
 * resolves the SpawnSpec — worktree (recorded → <repo>--<step>
 * convention → spawn-owns-enter → --worktree), prompt (--prompt-file → the dead agent's
 * stored prompt → the bead's own text), and the pinned shared store.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  CommandError,
  isCommandError,
  bdAt,
  countSessionReservations,
  EXIT,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  getTasks,
  gitCommonDir,
  hasHelpFlag,
  isBatchSpawn,
  leaseStoreFor,
  mintAdhocStep,
  printUsage,
  readAgentRegistry,
  SESSION_SLOT_TTL_MS,
  removeAgentRegistryEntries,
  routeStepClass,
  sessionPlanes,
  sessionQuotaConfig,
  sessionSlotsDir,
  stepClassInfo,
  taskStoreAt,
  type AgentConnector,
  type TaskDepEdge,
  type TaskRow,
  type TaskStore,
  BATCH_MARKER_ENV,
  type AgentInfo,
  type AgentRegistryEntry,
  type DiscoveredSession,
  type Lease,
  type LeaseStore,
  type SpawnSpec,
} from '@broject/core';
import type { ExitCode } from '@broject/core';
import type { AcpSeam, FetchFn } from '@broject/providers';
import { otelHeader, otelSpan } from '@broject/providers';
import { beadsDir } from '@broject/convoy';
import { LEARN_RETRO_CLOSEOUT } from '@broject/loop';
import { listLessonsAt, rankLessons } from '@broject/learn';
import {
  agentPromptPath,
  applyFleetMatrix,
  applyFleetRouter,
  eachAgentConnector,
  fleetCapOf,
  fleetOccupancyFor,
  fleetProfileOf,
  loadAgentEnv,
  matrixLanePick,
  pidAlive,
  profileModelFor,
  resolveAgentConnector,
  resolveSpawnProvider,
  resolveSpawnRoute,
  settleAcpSessions,
  worktreeTelemetryDims,
  type AgentConnectorEnv,
} from '../agent-connectors.ts';
import { laneStatus, laneStatusLines, type LaneStatusRow } from '../lane.ts';
import { otherLiveWork } from './hooks.ts';
import { devinSessionTranscript, devinTranscriptsDir, renderDevinTranscript } from '@broject/devin';
import { flag, flagZone, positionals } from './args.ts';
import { mainWorktree, worktreePathFor } from './work.ts';
import { selectReapable } from '@broject/rig';

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `usage:
  bro agents status [<id|step>] [--json] [--connector <name>]
  bro agents up [<step>] [--connector <name>] [--worktree <path>] [--prompt-file <file>] [--beads-dir <dir>]
                [--provider <name>] [--model <m>] [--profile <name>] [--class <name>] [--auto-approve]
  bro agents run [<prompt>…] [--prompt <text>] [--prompt-file <file>] [--connector <name>]
                [--worktree <path>] [--provider <name>] [--model <m>] [--profile <name>]
                [--class <name>] [--auto-approve] [--beads-dir <dir>] [--for <bead>]
                ad-hoc spawn — mints a phantom adhoc-<hex> step (no bead,
                no claim) and sends the prompt through the same
                registry/worktree/quota path as up <step>. --for binds the
                spawn to the bead's claim instead — a live agent or a
                foreign claim refuses; with no prompt the bead's own text
                supplies it. Either way a live agent/session in this repo
                with a near-identical prompt earns a warning (advisory —
                the spawn still lands)
  bro agents down [<id|step>] [--connector <name>]
  bro agents steer <id|step> <text> [--interrupt] [--connector <name>]
                deliver text to a LIVE worker mid-run; --interrupt cancels
                the in-flight turn first — a plain prompt only queues
                behind it. backends without an input channel say so.
  bro agents log <id|step> [--follow] [--lines <N>] [--connector <name>]
  bro agents prune [--connector <name>] [--older-than <N>d] [--json]
                reap terminal registry entries (exited/lost/stopped —
                'blocked' is respawn-able debt, never litter)`,
    exitCode
  );
}

// a function declaration, not a const arrow — tsc only treats calls to
// never-returning function declarations as terminating the control flow,
// so the die() call sites below narrow correctly
function die(msg: string): never {
  throw new CommandError(`error: ${msg}`, EXIT.error);
}

/** One backend's plane — the connector plus what its list() saw. */
export interface AgentBackendPlane {
  conn: AgentConnector;
  agents: AgentInfo[];
  degraded?: string;
}

/** All backends' agent planes — a throwing factory or list() is
 *  degrade-equivalent (one `degraded` note), never a hard failure.
 *  Throws (not exits) on an unregistered --connector so `bro serve`
 *  can map it to a 400; command callers render it via die. */
export async function collectAgentBackends(
  dir: string,
  env: AgentConnectorEnv,
  connectorName?: string
): Promise<{ backends: AgentBackendPlane[] }> {
  const backends: AgentBackendPlane[] = [];
  for (const conn of eachAgentConnector({ dir }, env, (name, err) => {
    // --connector scopes failures too — an unrelated backend's throwing
    // factory must not leak a degraded stub into the selected view
    if (connectorName === undefined || name === connectorName) {
      backends.push({
        conn: { name, capabilities: () => ({ supervisor: 'none' as const }) } as AgentConnector,
        agents: [],
        degraded: `factory: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })) {
    if (connectorName !== undefined && conn.name !== connectorName) {
      continue;
    }
    try {
      const res = await conn.list();
      backends.push({ conn, agents: res.agents, degraded: res.degraded });
    } catch (err) {
      backends.push({
        conn,
        agents: [],
        degraded: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (connectorName !== undefined && !backends.some(b => b.conn.name === connectorName)) {
    throw new Error(`agent connector "${connectorName}" is not registered`);
  }
  return { backends };
}

/** Target → agent + its backend, matched on agentId OR molStep.
 *  `degraded` names backends whose list() failed — a miss next to a
 *  degraded backend is "couldn't verify", not "gone". */
export function findInBackends(
  backends: AgentBackendPlane[],
  target: string
): { hit?: { conn: AgentConnector; agent: AgentInfo }; degraded: string[] } {
  const degraded = backends
    .filter(b => b.degraded !== undefined)
    .map(b => `${b.conn.name}: ${b.degraded}`);
  for (const { conn, agents } of backends) {
    const hit = agents.find(a => a.id === target || a.molStep === target);
    if (hit) {
      return { hit: { conn, agent: hit }, degraded };
    }
  }
  return { degraded };
}

export async function findAgent(
  dir: string,
  env: AgentConnectorEnv,
  target: string,
  connectorName?: string
): Promise<{ hit?: { conn: AgentConnector; agent: AgentInfo }; degraded: string[] }> {
  const { backends } = await collectAgentBackends(dir, env, connectorName);
  return findInBackends(backends, target);
}

// --- status -------------------------------------------------------------------

/** Fleet slot accounting the table and --json both surface — the cap
 *  (0 = uncapped) plus the registry-based, fail-closed occupancy the
 *  admission check enforces. Counted across every backend: a
 *  --connector-scoped view still shows the fleet numerator, and an
 *  unverifiable entry keeps its slot, so a degraded backend can't make
 *  the line under-report what a spawn would count. */
export interface FleetOccupancy {
  occupied: number;
  maxConcurrent: number;
}

export function occupancyOf(dir: string, env: AgentConnectorEnv): FleetOccupancy {
  return {
    occupied: fleetOccupancyFor(dir, env),
    maxConcurrent: fleetCapOf(env),
  };
}

/** Session-kind quotas the status surfaces — each registered plane
 *  counts its own live sessions host-wide (the plane owns how), plus
 *  admitted reservations whose session mark hasn't landed yet. A plane
 *  whose `agents.<kind>` lane is unconfigured shows nothing — the
 *  scans don't run. A present-but-broken cap shows `invalid`; an
 *  unverifiable count shows `live: -1` rather than pretending zero. */
export interface SessionQuotaView {
  kind: string;
  /** 'sessions' is the maxSessions lane, 'workers' the maxWorkers one. */
  lane: 'sessions' | 'workers';
  live: number;
  max: number;
  invalid?: boolean;
  /** The malformed knob — the invalid row names it. */
  invalidKey?: string;
}

/** One armed lane's status row — an unverifiable count reads -1
 *  (rendered `?`) rather than taking the status view down. */
function laneView(
  kind: string,
  lane: 'sessions' | 'workers',
  max: number,
  count: () => number
): SessionQuotaView {
  let live = -1;
  try {
    live = count();
  } catch {
    // unverifiable — a scan failure must not take down the status view
  }
  return { kind, lane, live, max };
}

export function sessionQuotaViewsOf(env: AgentConnectorEnv): SessionQuotaView[] {
  const out: SessionQuotaView[] = [];
  for (const plane of sessionPlanes()) {
    const q = sessionQuotaConfig(env.agents, plane.kind);
    if (q === undefined) {
      continue;
    }
    if (q.invalid === true) {
      out.push({
        kind: plane.kind,
        lane: 'sessions',
        live: -1,
        max: 0,
        invalid: true,
        invalidKey: q.invalidKey,
      });
      continue;
    }
    const bag = env.agents[plane.kind] ?? {};
    const reservations = () =>
      countSessionReservations(sessionSlotsDir(plane.kind, q.reservationsDir));
    if (q.maxSessions > 0) {
      out.push(
        laneView(plane.kind, 'sessions', q.maxSessions, () => plane.countLive(bag) + reservations())
      );
    }
    const countWorkers = plane.countWorkers;
    if (q.maxWorkers !== undefined && q.maxWorkers > 0) {
      out.push(
        countWorkers === undefined
          ? // an armed worker cap the plane cannot count is a config
            // bug — surface it like a malformed value
            {
              kind: plane.kind,
              lane: 'workers',
              live: -1,
              max: 0,
              invalid: true,
              invalidKey: 'maxWorkers',
            }
          : laneView(plane.kind, 'workers', q.maxWorkers, () => countWorkers(bag) + reservations())
      );
    }
  }
  return out;
}

/** A session-plane discovery row tagged with the plane that saw it. */
export interface DiscoveredAgentSession extends DiscoveredSession {
  kind: string;
}

/** Sessions the planes see live that never passed through the agents
 *  registry — interactive sessions, foreign spawns, acp workers a
 *  legacy spawn path skipped registering (the /fleet board's union
 *  rows). A plane without listLive contributes nothing; a plane whose
 *  scan throws degrades to a note — one broken state dir must not take
 *  the whole board's agent list down with it. */
export function discoverSessions(env: AgentConnectorEnv): {
  sessions: DiscoveredAgentSession[];
  degraded: string[];
} {
  const sessions: DiscoveredAgentSession[] = [];
  const degraded: string[] = [];
  for (const plane of sessionPlanes()) {
    if (plane.listLive === undefined) {
      continue;
    }
    try {
      for (const s of plane.listLive(env.agents[plane.kind] ?? {})) {
        sessions.push({ kind: plane.kind, ...s });
      }
    } catch (err) {
      degraded.push(`${plane.kind}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { sessions, degraded };
}

/** `fleet: 2/3 slots occupied` — `uncapped` instead of the ceiling when
 *  the config disables it. */
export function occupancyLine(o: FleetOccupancy): string {
  const cap = o.maxConcurrent > 0 ? `/${o.maxConcurrent}` : '';
  return `fleet: ${o.occupied}${cap} agent slots occupied${o.maxConcurrent > 0 ? '' : ' (uncapped)'}`;
}

/** The lane's wall/gate state (spec bro-y3jvd) — wall, paused
 *  workers, and the rate-gate budget, before the per-agent table.
 *  Silent when no lane has anything to say. */
function printLaneSection(lanes: LaneStatusRow[]): void {
  const lines = laneStatusLines(lanes);
  if (lines.length === 0) {
    return;
  }
  console.log('lanes:');
  for (const l of lines) {
    console.log(l);
  }
}

function printStatusTable(
  backends: AgentBackendPlane[],
  occupancy: FleetOccupancy,
  sessions: SessionQuotaView[],
  lanes: LaneStatusRow[] = []
): void {
  console.log(occupancyLine(occupancy));
  for (const s of sessions) {
    const label = s.lane === 'workers' ? 'workers' : 'sessions';
    if (s.invalid === true) {
      console.log(
        `${s.kind} ${label}: invalid agents.${s.kind}.${s.invalidKey ?? 'maxSessions'} — must be a positive integer`
      );
    } else {
      console.log(`${s.kind} ${label}: ${s.live >= 0 ? `${s.live}/${s.max}` : `?/${s.max}`} live`);
    }
  }
  printLaneSection(lanes);
  const cols = [
    'backend',
    'supervisor',
    'agent',
    'step',
    'state',
    'cause',
    'learn',
    'pid',
    'worktree',
  ];
  const rows = backends.flatMap(({ conn, agents }) => {
    const sup = conn.capabilities().supervisor;
    if (agents.length === 0) {
      return [[conn.name, sup, '—', '—', '—', '—', '—', '—', '—']];
    }
    return agents.map(a => [
      conn.name,
      sup,
      a.id,
      a.molStep,
      a.state,
      a.cause === undefined ? '—' : a.cause,
      // the exit-harvest learn/retro verdict (spec bro-xkv42.2) — 'miss'
      // is the named tail: exited with no learn/retro evidence
      a.learnCheck === undefined ? '—' : a.learnCheck,
      a.pid === undefined ? '—' : String(a.pid),
      a.worktree === undefined ? '—' : basename(a.worktree),
    ]);
  });
  const widths = cols.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)));
  const line = (vals: string[]) =>
    vals
      .map((v, i) => v.padEnd(widths[i]!))
      .join('  ')
      .trimEnd();
  console.log(line(cols));
  for (const r of rows) {
    console.log(line(r));
  }
  for (const { conn, degraded } of backends) {
    if (degraded) {
      console.error(`warning: backend degraded — ${conn.name}: ${degraded}`);
    }
  }
}

/** Targeted `status <id|step>`: detail on a hit; a miss dies naming the
 *  checked backends. Degraded backends warn on the targeted read too — a
 *  found agent doesn't mean the fleet view is complete (stderr, so
 *  --json stays parseable). */
function statusDetail(backends: AgentBackendPlane[], target: string, json: boolean): void {
  const { hit, degraded } = findInBackends(backends, target);
  if (!hit) {
    const blind = degraded.length > 0 ? ` (degraded: ${degraded.join('; ')})` : '';
    die(
      `no agent "${target}"${blind} — checked ${backends.map(b => b.conn.name).join(', ') || 'no backends'}`
    );
  }
  for (const d of degraded) {
    console.error(`warning: backend degraded — ${d}`);
  }
  const a = hit.agent;
  if (json) {
    console.log(JSON.stringify(a, null, 2));
    return;
  }
  console.log(`agent     ${a.id}`);
  console.log(`backend   ${a.backend} (supervisor: ${hit.conn.capabilities().supervisor})`);
  console.log(`step      ${a.molStep}`);
  console.log(`state     ${a.state}`);
  if (a.provider !== undefined) console.log(`provider  ${a.provider}`);
  if (a.model !== undefined) console.log(`model     ${a.model}`);
  if (a.class !== undefined) console.log(`class     ${a.class}`);
  if (a.matrix !== undefined) console.log(`matrix    ${a.matrix}`);
  if (a.delegatedBy !== undefined) console.log(`delegatedBy ${a.delegatedBy}`);
  if (a.cause !== undefined) console.log(`cause     ${a.cause}`);
  if (a.resetAt !== undefined) console.log(`resetAt   ${a.resetAt}`);
  if (a.learnCheck !== undefined) {
    console.log(
      `learn     ${a.learnCheck}${a.learnEvidence === undefined ? '' : ` — ${a.learnEvidence}`}`
    );
  }
  if (a.pid !== undefined) console.log(`pid       ${a.pid}`);
  if (a.worktree !== undefined) console.log(`worktree  ${a.worktree}`);
  if (a.log !== undefined) console.log(`log       ${a.log}`);
  if (a.stderrLog !== undefined) console.log(`stderr    ${a.stderrLog}`);
}

async function cmdStatus(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(['--connector']));
  if (pos.length > 1) {
    usage();
  }
  const target = pos[0];
  const json = argv.includes('--json');
  const connectorName = flag(argv, '--connector');
  const { backends } = await collectAgentBackends(dir, env, connectorName).catch((err: unknown) =>
    die(err instanceof Error ? err.message : String(err))
  );

  if (target !== undefined) {
    // the fleet read already collected — search it, don't list() twice
    statusDetail(backends, target, json);
    return;
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          occupancy: occupancyOf(dir, env),
          sessions: sessionQuotaViewsOf(env),
          lanes: laneStatus(dir, env),
          backends: backends.map(({ conn, agents, degraded }) => ({
            name: conn.name,
            capabilities: conn.capabilities(),
            agents,
            ...(degraded !== undefined ? { degraded } : {}),
          })),
        },
        null,
        2
      )
    );
    return;
  }
  printStatusTable(backends, occupancyOf(dir, env), sessionQuotaViewsOf(env), laneStatus(dir, env));
}

// --- up / down ------------------------------------------------------------------

/** Supervisor lifecycle on the resolved backend. `none` backends are
 *  self-sufficient — the verb is a reported no-op, not an error. A
 *  supervised backend without the method is a real gap: name it. */
async function supervisorVerb(conn: AgentConnector, verb: 'up' | 'down'): Promise<void> {
  const sup = conn.capabilities().supervisor;
  if (sup === 'none') {
    console.log(
      `${conn.name}: supervisor 'none' — detached agents are self-sufficient, nothing to ${verb}`
    );
    return;
  }
  const fn = verb === 'up' ? conn.up : conn.down;
  if (fn === undefined) {
    die(`${conn.name} declares supervisor '${sup}' but implements no ${verb}() — connector gap`);
  }
  await fn!.call(conn);
  console.log(`${conn.name}: supervisor ${verb}`);
}

/** The step's worktree: explicit --worktree → the registry's recorded
 *  path (a respawn reuses the dead agent's checkout) → the
 *  `<repo>--<step>` sibling convention → the spawn-owns-enter intent
 *  (rig bro-oy3k1.4: `enter` tells prepareSpawn to mint the worktree
 *  under the registry lock, same transition as the claim). */
function resolveWorktree(
  dir: string,
  molStep: string,
  explicit: string | undefined,
  backend: string
): { path: string; enter?: NonNullable<SpawnSpec['enter']> } {
  if (explicit !== undefined) {
    return { path: explicit };
  }
  // recorded state is the resolving backend's — `--connector x` must not
  // inherit backend-y's worktree/prompt for the same step
  const entry = readAgentRegistry(dir)[molStep];
  const recorded = entry?.backend === backend ? entry.worktree : undefined;
  if (typeof recorded === 'string' && existsSync(recorded)) {
    return { path: recorded };
  }
  const main = mainWorktree();
  const conventional = worktreePathFor(main.path, molStep);
  if (existsSync(conventional)) {
    return { path: conventional };
  }
  // a remote-only backend needs no local checkout — the copilot
  // connector reads repoRoot only for the origin remote it dispatches
  // against, and the caller's repo IS that remote's checkout
  if (backend === 'copilot') {
    return { path: dir };
  }
  return {
    path: conventional,
    enter: {
      branch: `work/${molStep}`,
      base: main.branch ?? main.head,
      mainPath: main.path,
      mainBranch: main.branch,
      mainHead: main.head,
    },
  };
}

/** The spawn prompt: --prompt-file → the previous run's stored prompt
 *  (respawn keeps a custom-prompt agent's real instructions — the
 *  agentId outlives the process, so its prompt file does too) → the
 *  bead's own text, the convoy formula's rendered instructions. Throws —
 *  the command layer renders via die, the serve host maps to 4xx. */
interface ComposedPromptWork {
  workOrder?: string;
  notes?: string;
  fixRound?: number;
  /** pipeline provenance rides every pipeline spawn — even one carrying
   *  no work order yet — so a respawn recomposes the CURRENT bead rather
   *  than serving the prior attempt's stored prompt, and the completion
   *  contract is never dropped (bound verification rejects dirty trees). */
  pipeline?: boolean;
}

/** Pipeline-only instructions the bead text cannot carry: the review-ahead
 *  work order, the verify fix round, and the committed-tree completion
 *  contract. They are composed fresh on every fleet spawn — never served
 *  back from a prior attempt's stored prompt. */
function pipelinePromptWork(work: ComposedPromptWork): string {
  const sections: string[] = [];
  if (work.workOrder !== undefined && work.workOrder.trim() !== '') {
    sections.push(`## Review-ahead work order\n\n${work.workOrder.trim()}`);
  }
  if (work.notes !== undefined && work.notes.trim() !== '') {
    const round = work.fixRound === undefined ? '' : ` ${work.fixRound}`;
    sections.push(
      `## Verification fix round${round}\n\n` +
        `The previous verification failed. Address every note exactly:\n\n${work.notes.trim()}`
    );
  }
  if (sections.length === 0 && work.pipeline !== true) return '';
  const contract =
    '## Completion contract\n\n' +
    'Before your final message, commit every intended change on the slice branch and leave ' +
    'the worktree clean (`git status --porcelain` prints nothing). Verification proves the ' +
    'committed tree; uncommitted work cannot be pushed or accepted. Revert unintended files ' +
    'rather than leaving them dirty.';
  const body = sections.join('\n\n');
  return body === '' ? contract : `${body}\n\n${contract}`;
}

interface BeadPromptRow {
  title?: string;
  description?: string;
}

/** An explicit prompt file is verbatim operator input. */
function promptFileText(promptFile: string | undefined): string | undefined {
  if (promptFile === undefined) return undefined;
  if (!existsSync(promptFile)) {
    throw new SpawnInputError(`prompt file ${promptFile} does not exist`);
  }
  return readFileSync(promptFile, 'utf8');
}

/** The prior attempt's verbatim prompt, when this is the same backend's
 *  respawn. Keeps every condition a single early return so the reuse path
 *  stays a narrow compatibility seam rather than boolean soup. */
function reusableStoredPrompt(dir: string, molStep: string, backend: string): string | undefined {
  const entry = readAgentRegistry(dir)[molStep];
  if (entry?.backend !== backend) return undefined;
  const agentId = entry.agentId;
  if (agentId === undefined) return undefined;
  const stored = agentPromptPath(dir, agentId);
  if (stored === null) return undefined;
  if (!existsSync(stored)) return undefined;
  return readFileSync(stored, 'utf8');
}

/** Read the bead behind a composed prompt; an unreadable store is never
 *  an empty prompt. */
function beadPromptRow(beads: string, molStep: string): BeadPromptRow | undefined {
  try {
    return taskStoreAt(beads).get(molStep);
  } catch (err) {
    throw new SpawnInputError(
      `cannot render a prompt — bead ${molStep} unreadable ` +
        `(${err instanceof Error ? err.message : String(err)}); pass --prompt-file`
    );
  }
}

const promptless = (row: BeadPromptRow | undefined): boolean =>
  row === undefined || [row.title, row.description].every(v => (v ?? '').trim() === '');

function assertPromptable(row: BeadPromptRow | undefined, molStep: string): void {
  if (promptless(row)) {
    throw new SpawnInputError(
      `bead ${molStep} has no title/description to prompt with — pass --prompt-file`
    );
  }
}

/** The bead's own text — title first, description second. */
function beadBasePrompt(row: BeadPromptRow | undefined, molStep: string): string {
  return `# ${row?.title ?? molStep}\n\n${row?.description ?? ''}`.trim();
}

/** Join the composed prompt's middle sections; no context section means
 *  no empty heading between bead text and closeout. */
function composeBeadPrompt(base: string, ctx: string, additions: string): string {
  const middle = [ctx, additions].filter(part => part !== '').join('\n\n');
  return middle === ''
    ? `${base}\n\n${LEARN_RETRO_CLOSEOUT}`
    : `${base}\n\n${middle}\n\n${LEARN_RETRO_CLOSEOUT}`;
}

/** Copy only the composition inputs a caller actually supplied. Keeping
 *  these presence branches out of spawnStepAgent leaves the spawn
 *  orchestration readable; absent and empty stay distinct here. */
function promptWorkOf(req: StepSpawnRequest): ComposedPromptWork {
  const work: ComposedPromptWork = {};
  if (req.workOrder !== undefined) work.workOrder = req.workOrder;
  if (req.notes !== undefined) work.notes = req.notes;
  if (req.fixRound !== undefined) work.fixRound = req.fixRound;
  if (req.pipeline !== undefined) work.pipeline = true;
  return work;
}

/** Pipeline provenance as a spread — absent means the key is absent,
 *  not present-but-undefined. */
function pipelineSpecOf(
  req: StepSpawnRequest
): Pick<SpawnSpec, 'pipeline'> | Record<string, never> {
  return req.pipeline === undefined ? {} : { pipeline: req.pipeline };
}

function resolvePrompt(
  dir: string,
  beads: string,
  molStep: string,
  promptFile: string | undefined,
  backend: string,
  work: ComposedPromptWork = {}
): string {
  const explicit = promptFileText(promptFile);
  if (explicit !== undefined) return explicit;
  // Pipeline work is per-attempt instructions: a rescoped bead, a fresh
  // work order, or verify fix notes make the prior attempt's stored prompt
  // stale by construction. Operator/custom prompts (no composed work) keep
  // the respawn-stable stored-prompt contract.
  const composed =
    [work.workOrder, work.notes, work.fixRound].some(v => v !== undefined) ||
    work.pipeline === true;
  const reused = composed ? undefined : reusableStoredPrompt(dir, molStep, backend);
  if (reused !== undefined) return reused;
  const row = beadPromptRow(beads, molStep);
  assertPromptable(row, molStep);
  const base = beadBasePrompt(row, molStep);
  const store = taskStoreAt(beads);
  // the composed work order carries the shared closeout contract
  // (spec bro-xkv42.1) — mol/convoy step beads get it through this
  // wrapper regardless of which formula poured them. The --prompt-file,
  // stored-prompt, and literal-prompt paths stay the caller's verbatim
  // text: those are operator work orders, not bro-composed ones.
  const ctx = spawnContext(dir, beads, store, molStep, base);
  return composeBeadPrompt(base, ctx, pipelinePromptWork(work));
}

/** Line cap per `## Context` part — the section stays lean even on a
 *  dense store (bro-nfl0e). */
const CONTEXT_PART_CAP = 10;

/** Dep edges touching the bead — canonical `<issue> -[rel]-> <dep>`
 *  reads "issue depends on dep via rel" (`bro-x -[blocked]-> bro-y` =
 *  bro-x is blocked by bro-y); the OTHER endpoint's title rides along
 *  when the store hydrates it. */
function contextDepLines(store: TaskStore, molStep: string): string[] {
  try {
    const edges = store.deps<TaskDepEdge>([molStep]);
    const others = [
      ...new Set(edges.flatMap(e => [e.issue_id, e.depends_on_id]).filter(id => id !== molStep)),
    ];
    const titles = new Map(getTasks(store, others).map(r => [r.id, r.title ?? '']));
    return edges
      .map(e => {
        const other = e.issue_id === molStep ? e.depends_on_id : e.issue_id;
        const t = (titles.get(other) ?? '').trim();
        return `- ${e.issue_id} -[${e.type}]-> ${e.depends_on_id}${t === '' ? '' : ` — ${t}`}`;
      })
      .slice(0, CONTEXT_PART_CAP);
  } catch {
    return [];
  }
}

/** Open beads whose text reads near-identical to this work order —
 *  the same promptSimilar floor the spawn-time duplicate advisory
 *  uses, lifted into the prompt so the worker sees the collision. */
function contextDuplicateLines(store: TaskStore, molStep: string, base: string): string[] {
  try {
    return store
      .list({ status: 'open', limit: 200 })
      .filter(
        r => r.id !== molStep && promptSimilar(base, `${r.title ?? ''}\n${r.description ?? ''}`)
      )
      .slice(0, CONTEXT_PART_CAP)
      .map(r => `- ${r.id}${(r.title ?? '').trim() === '' ? '' : ` — ${r.title}`}`);
  } catch {
    return [];
  }
}

/** Lessons the store ranks against this work order — `bro learn
 *  probe`'s matcher, fired at assembly time instead of leaving the
 *  hit to chance hooks. */
function contextLessonLines(beads: string, base: string): string[] {
  try {
    const { lessons } = listLessonsAt(beads);
    return rankLessons(base, lessons)
      .slice(0, CONTEXT_PART_CAP)
      .map(h => `- ${h.lesson.id}: ${h.lesson.lesson}`);
  } catch {
    return [];
  }
}

/** `bd remember` notes — the always-on memory plane, pinned to the
 *  same store the worker claims from. */
function contextMemoryLines(beads: string): string[] {
  try {
    const res = bdAt(beads, ['memories', '--json'], 10_000);
    if (res.code !== 0) {
      return [];
    }
    const v: unknown = JSON.parse(res.out);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      return [];
    }
    return Object.entries(v as Record<string, unknown>)
      .filter(([k, val]) => k !== 'schema_version' && typeof val === 'string')
      .slice(0, CONTEXT_PART_CAP)
      .map(([k, val]) => `- ${k}: ${val}`);
  } catch {
    return [];
  }
}

/** Other sessions' live `.work` markers — markers live in the common
 *  git dir, so this sees armed work in sibling worktrees too. The
 *  caller's own process tree is already excluded inside
 *  otherLiveWork's owner check. */
function contextOverlapLines(dir: string): string[] {
  try {
    const gd = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
    if (gd === null) {
      return [];
    }
    return otherLiveWork(join(gd, 'bro', 'hooks'), '')
      .slice(0, CONTEXT_PART_CAP)
      .map(w => `- session ${w.session.slice(0, 8)} armed work on ${w.detail}`);
  } catch {
    return [];
  }
}

/** The composed work order's `## Context` section (bro-nfl0e): dep
 *  tree, look-alike beads, matching learn lessons, bd memories, and
 *  live `.work`-marker overlap — the pieces a worker would re-derive
 *  or never see. Every part is fail-open and capped; a store or
 *  marker plane that can't answer contributes nothing, never a
 *  spawn failure. Only composed prompts get it — --prompt-file,
 *  stored-prompt, and literal prompts stay verbatim. */
function spawnContext(
  dir: string,
  beads: string,
  store: TaskStore,
  molStep: string,
  base: string
): string {
  const parts: [string, string[]][] = [
    ['### Dependencies', contextDepLines(store, molStep)],
    ['### Similar beads', contextDuplicateLines(store, molStep, base)],
    ['### Lessons', contextLessonLines(beads, base)],
    ['### Notes', contextMemoryLines(beads)],
    ['### Live work in this repo', contextOverlapLines(dir)],
  ];
  const body = parts.flatMap(([h, lines]) => (lines.length === 0 ? [] : [h, ...lines])).join('\n');
  return body === '' ? '' : `## Context\n${body}`;
}

/** Bad spawn input (missing worktree/prompt file, exclusive fields) —
 *  400 territory, distinct from SpawnError's conflict/refusal (409). */
export class SpawnInputError extends Error {
  override name = 'SpawnInputError';
}

/** A spawn request — `bro agents up <step>` flags and `bro serve`'s
 *  POST body share this shape. `prompt` is literal text (serve);
 *  `promptFile` is a path (both). The provider vocabulary (spec
 *  bro-5hx1.1) resolves in one order everywhere: these explicit
 *  fields → the named fleet.profiles preset (piecewise — an explicit
 *  provider/model beats the preset's) → agents.<backend>.provider →
 *  the legacy command template. */
export interface StepSpawnRequest {
  /** The spawn's lane — REQUIRED, no default. */
  lane: 'batch' | 'interactive';
  molStep: string;
  connector?: string;
  worktree?: string;
  promptFile?: string;
  prompt?: string;
  beadsDir?: string;
  /** `run --for` — the molStep is promised a real bead: the claim guards
   *  never take the `adhoc-*` phantom shortcut on it, so a missing or
   *  mistyped id fails instead of spawning unclaimed (spec bro-7dila). */
  claimRequired?: boolean;
  /** Extra env for the spawned process — identity pins (BEADS_DIR,
   *  BRO_BEAD_ID, BRO_AGENT_ID, BRO_AGENT_PROVIDER/MODEL) still win,
   *  so a caller can't redirect the claim store, re-badge the worker,
   *  or forge which provider ran it. */
  env?: Record<string, string>;
  /** A `providers.<name>` entry — the spawn must honor it (spawn-
   *  surface required) or refuse. */
  provider?: string;
  /** Model override — beats the profile's and the entry's pin. */
  model?: string;
  /** A `fleet.profiles.<name>` preset — expands provider/model/backend
   *  piecewise; `backend` redirects connector resolution only when no
   *  explicit connector was named. */
  profile?: string;
  /** acp permission policy override — the driver's
   *  session/request_permission allow answer. */
  autoApprove?: boolean;
  /** The routing lane — wins over the step bead's `class:<name>` label
   *  (spec bro-1x7p). Read only when `fleet.routing` is declared; a
   *  resolved class with no routing entry is a config error. */
  class?: string;
  /** The delegating agent's agentId — `bro fleet delegate --detach`
   *  provenance (spec bro-z8tng). Stamped into the registry and pinned
   *  into the worker's env as BRO_DELEGATED_BY. */
  delegatedBy?: string;
  /** Resume an existing acp session instead of opening a fresh one
   *  (spec bro-5qsnr §3) — spliced into argv workers as `--resume`. */
  resumeSessionId?: string;
  /** Pipeline provenance and the work-stage composition inputs — fleet
   *  spawns only; explicit prompt/promptFile callers stay verbatim. */
  pipeline?: SpawnSpec['pipeline'];
  workOrder?: string;
  notes?: string;
  fixRound?: number;
}

/** The spawn behind `up <step>` and POST /api/v1/agents — resolve the
 *  connector, provider, worktree, prompt, and shared store, then
 *  conn.spawn. Throws on every failure (SpawnError on conflict/
 *  refusal) — callers render; nothing exits here. Validation before
 *  the async resolution chain throws SYNCHRONOUSLY (callers/tests
 *  rely on it); provider errors arrive as a rejected promise. */
export function spawnStepAgent(
  dir: string,
  env: AgentConnectorEnv,
  req: StepSpawnRequest,
  /** Test seams — the fleet router's provider call takes a scripted
   *  transport or an in-process acp peer. */
  opts: { fetch?: FetchFn; acp?: AcpSeam } = {}
): Promise<AgentInfo> {
  if (req.prompt !== undefined && req.promptFile !== undefined) {
    throw new SpawnInputError('prompt and promptFile are mutually exclusive');
  }
  // '' would slip past `??` below and spawn an agent with no instructions
  if (req.prompt?.trim() === '') {
    throw new SpawnInputError('prompt must not be empty');
  }
  // lane is required by the type — this guard is for untyped callers
  // (deserialized bodies, JS) where "required" is a convention: an
  // omitted lane must fail loud, not silently classify the spawn
  const lane = req.lane;
  if (lane !== 'batch' && lane !== 'interactive') {
    throw new SpawnInputError('lane must be "batch" or "interactive"');
  }
  // BRO_BATCH:'' reads as unset (isBatchSpawn's contract) — the env
  // merge below scrubs it; only a LIVE marker contradicts interactive
  if (lane === 'interactive' && isBatchSpawn(req.env)) {
    throw new SpawnInputError(
      `lane "interactive" conflicts with caller-set env[${BATCH_MARKER_ENV}]`
    );
  }
  // --profile expands piecewise BEFORE connector resolution — the
  // preset's `backend` picks the connector only when --connector was
  // not named, and its provider/model lose to explicit fields
  const profile = req.profile === undefined ? undefined : fleetProfileOf(env, req.profile);
  const conn = resolveAgentConnector(
    { dir },
    { connector: req.connector ?? profile?.backend },
    env
  );
  const beads = req.beadsDir ?? beadsDir();
  const resolved = resolveWorktree(dir, req.molStep, req.worktree, conn.name);
  const repoRoot = resolved.path;
  if (resolved.enter === undefined && !existsSync(repoRoot)) {
    throw new SpawnInputError(`worktree ${repoRoot} does not exist`);
  }
  const prompt =
    req.prompt ??
    resolvePrompt(dir, beads, req.molStep, req.promptFile, conn.name, promptWorkOf(req));
  // a whitespace-only FILE resolves to nothing as surely as a
  // whitespace-only flag — check the resolved text, not just req.prompt
  if (prompt.trim() === '') {
    throw new SpawnInputError('prompt must not be empty');
  }
  // class resolution (spec bro-1x7p): runs whenever fleet.routing is
  // declared — the lane pins provenance regardless of who named the
  // provider. The routed chain head is the initial provider only when
  // no explicit lane was picked (--provider/--profile outrank the table);
  // prepareSpawn may walk forward from the registry's current provider.
  // M7 fleet.router: fires only on an UNCLASSED step (no --class, no
  // class: label) with a table declared and the router armed — its one
  // `bd show` carries both the label check and the title/description
  // the judge sees. fleet.matrix (bro-v0pvd.1) judges the TASK, not the
  // lane — an explicit --class does not exempt the bead, so the info
  // read arms on EITHER router and keeps req.class gating only the
  // class router's own eligibility.
  const routerArmed =
    env.fleet?.router !== undefined &&
    env.fleet.router.mode !== 'off' &&
    req.class === undefined &&
    env.fleet.routing !== undefined &&
    Object.keys(env.fleet.routing).length > 0;
  const matrixArmed =
    env.fleet?.matrix !== undefined &&
    env.fleet.matrix.provider !== undefined &&
    env.fleet.matrix.mode !== 'off' &&
    Object.keys(env.fleet.matrix.models).length > 0;
  const info = routerArmed || matrixArmed ? stepClassInfo(beads, req.molStep) : undefined;
  const routed = routeStepClass(
    env.fleet,
    env.providers ?? {},
    beads,
    req.molStep,
    req.class,
    info
  );
  return applyFleetRouter(
    dir,
    env,
    req.molStep,
    // an explicit --class pin withholds info from the class router —
    // the matrix's info read must not re-open its eligibility (the pin
    // is the top precedence tier; loop.ts gates the same pin on
    // ctx.sel.class directly). applyFleetMatrix still gets the real
    // info: it judges the task, not the lane.
    req.class === undefined ? info : undefined,
    routed,
    opts
  )
    .then(async route => {
      // the matrix verdict is journaled under every armed mode; under
      // 'enforce' it also resolves the lane — a pick binds
      // provider/model/autoApprove piecewise below, while no-fit and
      // unanswered hold via matrixLanePick's MatrixHoldError (spec
      // bro-v0pvd.1.1). Shadow returns undefined: journal only, the
      // static lane proceeds untouched.
      const verdict = await applyFleetMatrix(dir, env, req.molStep, info, opts);
      return { route, matrixPick: matrixLanePick(verdict, env) };
    })
    .then(({ route, matrixPick }) => {
      // precedence: explicit flags > --profile > matrix pick > class
      // route head > static lane. The matrix pick sits below every
      // operator pick and above every config default — under enforce
      // it is the task-shape authority (spec bro-v0pvd.1.1)
      const provider = req.provider ?? profile?.provider ?? matrixPick?.provider ?? route?.provider;
      let namedBy: 'flag' | 'profile' | 'backend' = 'backend';
      if (req.provider !== undefined) {
        namedBy = 'flag';
      } else if (profile !== undefined || matrixPick !== undefined) {
        namedBy = 'profile';
      }
      return resolveSpawnProvider(
        env,
        conn.name,
        {
          provider,
          model:
            req.model ??
            // a profile's model rides only on its own provider's lane
            profileModelFor(profile, provider) ??
            // the matrix pick's model rides only on the lane it picked —
            // an explicit provider override must not inherit it
            (provider !== undefined && provider === matrixPick?.provider
              ? matrixPick?.model
              : undefined) ??
            // the routed model pin pairs with the routed provider — an
            // explicit provider override must not inherit chain[0]'s model
            (provider !== undefined && provider === route?.provider ? route.model : undefined),
          autoApprove: req.autoApprove ?? profile?.autoApprove ?? matrixPick?.autoApprove,
        },
        namedBy
      ).then(async pick => {
        // a flag-named profile's provider is an explicit pick — it
        // outranks the table like --provider does, so matching the chain
        // head must not arm the walk (a provider-less profile only
        // presets fields; routing stays armed for it). A matrix pick
        // suppresses the walk the same way: its lane is already the
        // vetted one, chain candidates were never capability-checked
        const routeSpec =
          route !== undefined &&
          matrixPick === undefined &&
          req.provider === undefined &&
          profile?.provider === undefined &&
          provider === route.provider
            ? await resolveSpawnRoute(
                env,
                conn.name,
                route,
                {
                  model: req.model ?? profile?.model,
                  autoApprove: req.autoApprove ?? profile?.autoApprove,
                },
                namedBy
              )
            : undefined;
        // a spawned worker is a child trace: the span ctx crosses the
        // process boundary as TRACEPARENT (and the endpoint itself so the
        // worker emits without sourcing provider.env) — the worker's own
        // bro.cmd/acp.* spans nest under this one in Tempo. The worktree
        // triple rides the span too — the same dims agentEnvPins pins
        // into the worker's env (spec bro-xgejl.1)
        const dims = worktreeTelemetryDims(repoRoot);
        const span = otelSpan('agent.spawn', {
          'agent.step': req.molStep ?? '',
          'agent.backend': conn.name,
          'agent.provider': pick.provider ?? '',
          'agent.model': pick.model ?? '',
          'agent.worktree': dims.worktree,
          ...(dims.branch === undefined ? {} : { 'agent.branch': dims.branch }),
          ...(dims.repo === undefined ? {} : { 'agent.repo': dims.repo }),
        });
        const tp = otelHeader(span.ctx);
        const ep = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        return conn
          .spawn({
            molStep: req.molStep,
            claimRequired: req.claimRequired,
            repoRoot,
            beadsDir: beads,
            prompt,
            env: (() => {
              const merged: Record<string, string> = {
                ...(req.env ?? {}),
                TRACEPARENT: tp,
                ...(ep !== undefined && ep !== '' ? { OTEL_EXPORTER_OTLP_ENDPOINT: ep } : {}),
              };
              if (lane === 'batch') {
                merged[BATCH_MARKER_ENV] = '1';
              } else {
                delete merged[BATCH_MARKER_ENV];
              }
              return merged;
            })(),
            provider: pick.provider,
            account: pick.account,
            model: pick.model,
            class: route?.class,
            // the fleet.matrix lane the enforce pick resolved to —
            // absent on shadow/off/unrouted spawns (spec bro-v0pvd.1.1)
            matrix: matrixPick?.lane,
            delegatedBy: req.delegatedBy,
            worker: pick.worker,
            resumeSessionId: req.resumeSessionId,
            ...pipelineSpecOf(req),
            ...(routeSpec === undefined ? {} : { route: routeSpec }),
            enter: resolved.enter,
          })
          .then(r => {
            // the registry's stamped provenance is what ran — a chain
            // walk can move the spawn off the head pick the span opened
            // with, so end-attrs overwrite them
            span.end({
              'agent.id': String(r.id ?? ''),
              'agent.pid': r.pid ?? 0,
              'agent.provider': r.provider ?? '',
              'agent.model': r.model ?? '',
            });
            return r;
          });
      });
    });
}

/** The stop behind `down <target>` and DELETE /api/v1/agents/<ref>. */
export interface StopOutcome {
  found: boolean;
  degraded: string[];
  /** the state the verdict was probed on — the post-stop status() read
   *  when one ran, else the pre-stop snapshot (either can differ from
   *  the list() snapshot) */
  agent?: AgentInfo;
  backend?: string;
  /** true when the backend CONFIRMED the worker is gone after stop() —
   *  probe verdict (bro-l8c4f.3): true on a recorded-terminal agent
   *  that still probes terminal, and on a live stop only when the
   *  post-stop status() read says so.
   *  stop() itself is the request landing, not proof of death: a
   *  TERM-resistant worker survives the bounded kill-wait */
  stopped: boolean;
  /** post-stop truth from one status() re-probe (absent only on a
   *  `blocked` read — the clear IS the result, and on a recorded-
   *  terminal read that still probes terminal):
   *  'stopped' the backend confirms the worker is gone/terminal;
   *  'still-running' the worker survived stop() (TERM-resistant, the
   *  connector's bounded wait expired) — including a terminal
   *  snapshot that went stale;
   *  'unverified' the probe cannot confirm death either way (no death
   *  record, a missing entry, or the backend failed to answer) */
  verdict?: 'stopped' | 'still-running' | 'unverified';
  /** the agent already read terminal when we looked — stop() still ran
   *  (idempotent), the flag just says there was nothing live to kill */
  terminal?: boolean;
  /** the agent read `blocked` — stop() still ran and lifted the block,
   *  so callers confirm the manual clear instead of reporting
   *  "nothing to stop" */
  cleared?: boolean;
  /** pid changed between list() and status() — a respawn raced us */
  respawned?: { from?: number; to?: number };
  /** the connector stop() error when it threw — 'cannot verify …
   *  stopped' carries real diagnostics the generic verdict hides
   *  (bro-kqvpt); absent when stop() returned */
  stopError?: string;
}

/** One post-stop status() re-probe — the verdict ladder (bro-l8c4f.3):
 *  a terminal read confirms death, a live read proves survival, anything
 *  else (lost, blocked, or a probe failure — AgentNotFound included: a
 *  missing row is the registry's silence, not a death record) stays
 *  unverified. */
async function probeStopVerdict(
  conn: AgentConnector,
  id: string
): Promise<{ verdict: NonNullable<StopOutcome['verdict']>; after?: AgentInfo }> {
  let after: AgentInfo;
  try {
    after = await conn.status(id);
  } catch {
    // a backend that cannot answer must not be read as a kill
    // confirmation — and a worker can outlive a pruned entry
    return { verdict: 'unverified' };
  }
  if (after.state === 'exited' || after.state === 'stopped') {
    return { verdict: 'stopped', after };
  }
  if (after.state === 'running' || after.state === 'spawned') {
    return { verdict: 'still-running', after };
  }
  return { verdict: 'unverified', after };
}

/** Stop one agent by agentId or molStep. Idempotent by contract — a
 *  gone agent is the desired end state (`found:false`), not an error;
 *  `degraded` tells the caller the miss is unverified, not confirmed.
 *  stop() is called unconditionally on a hit: skipping it on a terminal
 *  read would leave a racing respawn running while the caller believes
 *  the step is dead. */
export async function stopAgent(
  dir: string,
  env: AgentConnectorEnv,
  target: string,
  connectorName?: string
): Promise<StopOutcome> {
  const { hit, degraded } = await findAgent(dir, env, target, connectorName);
  if (!hit) {
    return { found: false, degraded, stopped: false };
  }
  // bind the stop to what the backend reports NOW, not the list()
  // snapshot — a respawn between the two reuses the agentId with a new
  // pid, and a dead agent is already the desired end state
  let current = hit.agent;
  try {
    current = await hit.conn.status(hit.agent.id);
  } catch {
    // the read failed — stop() still binds to the observed id
  }
  // 'lost' is NOT terminal: it is the absence of a death record, not a
  // record of death — a live process-group descendant can sit under it,
  // and the post-stop probe is what separates a real corpse from that
  // survivor. 'blocked' carries no running unit at all (stop() IS the
  // clear), and recorded deaths (exited/stopped) still probe — a
  // terminal snapshot can go stale between the read and stop() (a
  // respawn, or a descendant the pre-read hadn't surfaced yet).
  const terminal =
    current.state === 'exited' || current.state === 'stopped' || current.state === 'blocked';
  const respawned =
    current.pid !== hit.agent.pid ? { from: hit.agent.pid, to: current.pid } : undefined;
  // the generation the connector's stop binds is the registry's CURRENT
  // entry for this agentId (a respawn reuses the id) — capture it
  // BEFORE the stop so the release below can be token-checked against
  // ITS lease. Re-reading after stop (or keying off leaseKey alone)
  // re-opens the double-spawn window: A stops → B legitimately
  // acquires the key → A's release deletes B's live row → C duplicates.
  const stoppedEntry = readAgentRegistry(dir)[current.molStep];
  let stopError: string | undefined;
  try {
    await hit.conn.stop(hit.agent.id);
    if (stoppedEntry?.agentId === hit.agent.id && stoppedEntry.backend === hit.conn.name) {
      releaseEntryLease(dir, stoppedEntry);
    }
  } catch (err) {
    // a connector whose own liveness probe fails must not crash the
    // verdict path — the post-stop status read below carries the
    // outcome, and serve's 409 contract needs a verdict, not an
    // exception escaping. The error itself is kept: 'cannot verify …
    // stopped' is exactly the diagnostic a still-running/unverified
    // verdict otherwise hides (bro-kqvpt)
    stopError = err instanceof Error ? err.message : String(err);
  }
  // stop() returning proves the REQUEST landed, not the death — a
  // TERM-resistant worker survives the connector's bounded kill-wait,
  // so `stopped` is re-probed from the backend before anyone reports
  // it (bro-l8c4f.3). `blocked` alone skips the probe — the clear IS
  // the result.
  let verdict: StopOutcome['verdict'];
  let after: typeof current | undefined;
  if (current.state !== 'blocked') {
    const probe = await probeStopVerdict(hit.conn, hit.agent.id);
    after = probe.after;
    verdict = probe.verdict;
    // an already-terminal snapshot that still probes terminal keeps its
    // "nothing was live" contract — the probe exists to catch the
    // snapshot going stale (running/spawned above → still-running)
    if (terminal && verdict === 'stopped') {
      verdict = undefined;
    }
  }
  return {
    found: true,
    degraded,
    // the post-stop read when we have it — error text reports the state
    // the probe verified, never the stale pre-stop snapshot
    agent: after ?? current,
    backend: hit.conn.name,
    stopped: verdict === undefined || verdict === 'stopped',
    verdict,
    terminal,
    cleared: current.state === 'blocked' ? true : undefined,
    respawned,
    ...(stopError !== undefined ? { stopError } : {}),
  };
}

async function cmdUp(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(
    argv,
    new Set([
      '--connector',
      '--worktree',
      '--prompt-file',
      '--beads-dir',
      '--provider',
      '--model',
      '--profile',
      '--class',
    ])
  );
  const connectorName = flag(argv, '--connector');
  if (pos.length > 1) {
    usage();
  }
  const molStep = pos[0];
  if (molStep === undefined) {
    // spawn-only flags have no step to land on — 'up --provider x'
    // riding the supervisor branch would read as a spawn that happened
    const stray = [
      '--worktree',
      '--prompt-file',
      '--beads-dir',
      '--provider',
      '--model',
      '--profile',
      '--class',
      '--auto-approve',
    ].find(f => argv.includes(f) || argv.some(a => a.startsWith(`${f}=`)));
    if (stray !== undefined) {
      die(`${stray} requires a molStep`);
    }
    await supervisorVerb(resolveAgentConnector({ dir }, { connector: connectorName }, env), 'up');
    return;
  }
  let info: AgentInfo;
  try {
    info = await spawnStepAgent(dir, env, {
      lane: 'interactive',
      molStep,
      connector: connectorName,
      worktree: flag(argv, '--worktree'),
      promptFile: flag(argv, '--prompt-file'),
      beadsDir: flag(argv, '--beads-dir'),
      provider: flag(argv, '--provider'),
      model: flag(argv, '--model'),
      profile: flag(argv, '--profile'),
      class: flag(argv, '--class'),
      autoApprove: argv.includes('--auto-approve') ? true : undefined,
    });
  } catch (err) {
    if (isCommandError(err)) throw err;
    die(err instanceof Error ? err.message : String(err));
  }
  reportSpawn(info, molStep);
}

/** The spawn report — `up <step>` and `run` share it: id/state/backend
 *  first, then the provenance and handles the caller needs next. */
function reportSpawn(info: AgentInfo, molStep: string): void {
  const pid = info.pid === undefined ? '' : ` pid ${info.pid}`;
  console.log(`agent ${info.id} ${info.state} for ${molStep} (${info.backend}${pid})`);
  if (info.provider !== undefined) {
    console.log(
      `  provider: ${info.provider}${info.model === undefined ? '' : ` · model ${info.model}`}`
    );
  }
  if (info.log !== undefined) {
    console.log(`  log: ${info.log}`);
  }
  if (info.worktree !== undefined) {
    console.log(`  worktree: ${info.worktree}`);
  }
}

// --- dedup guard (spec bro-7dila) ------------------------------------------------

/** Lowercase alphanumeric word tokens — similarity compares word sets,
 *  not text: a session title slug `foo-bar-baz` and a prompt naming
 *  "foo bar baz" tokenize identically. */
export function promptTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(t => t !== '')
  );
}

/** Overlap coefficient `|A∩B| / min(|A|,|B|)` — "near-identical" needs
 *  ≥ 0.6 AND ≥ 3 shared tokens; the shared floor keeps one-word prompts
 *  from warning on everything (spec bro-7dila). */
export function promptSimilar(a: string, b: string): boolean {
  const ta = promptTokens(a);
  const tb = promptTokens(b);
  if (ta.size === 0 || tb.size === 0) {
    return false;
  }
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  let shared = 0;
  for (const t of small) {
    if (big.has(t)) {
      shared++;
    }
  }
  return shared >= 3 && shared / small.size >= 0.6;
}

/** Advisory liveness — a row counts as work in flight when its pid is
 *  alive, or when it never got one but sits inside the spawn-handoff
 *  window (mid-spawn; the pid lands within seconds). Terminal rows and
 *  pid-less crash remnants past the window are not work in flight. */
function registryEntryLiveish(e: {
  pid?: number;
  pidStart?: string;
  spawnedAt: string;
  exitStatus?: number;
  stopped?: boolean;
}): boolean {
  if (typeof e.exitStatus === 'number' || e.stopped === true) {
    return false;
  }
  if (typeof e.pid === 'number') {
    const start = typeof e.pidStart === 'string' && e.pidStart !== '' ? e.pidStart : undefined;
    return pidAlive(e.pid, start);
  }
  return Date.now() - Date.parse(e.spawnedAt) < SESSION_SLOT_TTL_MS;
}

/** The agent's stored prompt text — undefined when absent/unreadable. */
function storedPromptText(dir: string, agentId: string): string | undefined {
  const file = agentPromptPath(dir, agentId);
  if (file === null) {
    return undefined;
  }
  try {
    const text = readFileSync(file, 'utf8');
    return text.trim() === '' ? undefined : text;
  } catch {
    return undefined;
  }
}

/** realpath where possible — a dangling path compares literally. */
function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Session-plane suspects — live rows whose cwd resolves to the same
 *  git common dir. `seenAgents` marks workers whose stored prompt
 *  already compared (richer than the title) plus the excluded --for
 *  row. One bounded probe per distinct cwd: a stalled mount degrades
 *  this advisory, never hangs the spawn behind it. */
function sessionSuspects(
  dir: string,
  env: AgentConnectorEnv,
  seenAgents: Set<string>
): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  const ours = gitCommonDir(dir, ADVISORY_PROBE_MS);
  if (ours === null) {
    return out;
  }
  const oursReal = realOrSelf(ours);
  const probeCache = new Map<string, string | null>();
  const commonOf = (cwd: string): string | null => {
    if (!probeCache.has(cwd)) {
      probeCache.set(cwd, gitCommonDir(cwd, ADVISORY_PROBE_MS));
    }
    return probeCache.get(cwd) ?? null;
  };
  for (const s of discoverSessions(env).sessions) {
    if (s.name === undefined || s.cwd === undefined) {
      continue;
    }
    if (s.agentId !== undefined && seenAgents.has(s.agentId)) {
      continue; // its stored prompt already compared — richer than the title
    }
    const common = commonOf(s.cwd);
    if (common === null || realOrSelf(common) !== oursReal) {
      continue;
    }
    out.push({
      label: `session "${s.name}" (${s.kind}, pid ${s.pid})`,
      text: s.name.replaceAll('-', ' '),
    });
  }
  return out;
}

/** Work already live in this repo that a new spawn could duplicate —
 *  `{label, text}` pairs the caller's prompt is compared against:
 *  non-terminal registry agents contribute their stored prompt; live
 *  sessions the planes see contribute their name when their cwd
 *  resolves to the same git common dir. A session already counted via
 *  its registry prompt (agentId known here) is skipped — one suspect
 *  per worker. Advisory by contract: unreadable/degraded state
 *  contributes nothing, never a thrown failure. */
export function collectDuplicateSuspects(
  dir: string,
  env: AgentConnectorEnv,
  opts: { excludeStep?: string } = {}
): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  const seenAgents = new Set<string>();
  let registry: ReturnType<typeof readAgentRegistry> = {};
  try {
    registry = readAgentRegistry(dir);
  } catch {
    // a corrupt registry throws — advisory loses the agent pool, not the spawn
  }
  for (const [molStep, e] of Object.entries(registry)) {
    // the --for target's own row is the same work item, not a duplicate —
    // the spawn guards carry its real verdict (refuse/respawn). Marked
    // seen so the worker's session row can't echo it as a suspect either
    if (molStep === opts.excludeStep) {
      seenAgents.add(e.agentId);
      continue;
    }
    if (!registryEntryLiveish(e)) {
      continue;
    }
    // only a consumed prompt marks the agent seen — an unreadable one
    // leaves the worker's session title as the fallback suspect
    const text = storedPromptText(dir, e.agentId);
    if (text !== undefined) {
      seenAgents.add(e.agentId);
      out.push({ label: `agent ${e.agentId} for ${molStep}`, text });
    }
  }
  return out.concat(sessionSuspects(dir, env, seenAgents));
}

/** Per-probe bound on the advisory's `git rev-parse` — one stalled
 *  mounted checkout must cost the spawn a couple of seconds, not a hang. */
const ADVISORY_PROBE_MS = 2_000;

/** The text the similarity floor compares — the effective prompt,
 *  resolved in the same precedence the spawn uses: the literal prompt,
 *  the prompt file's content, a dead registry agent's stored prompt
 *  (respawn reuses it — comparing the bead text instead would check
 *  words the worker never receives), then the `--for` bead's
 *  title/description. undefined when nothing readable resolves — an
 *  advisory check never throws on behalf of a spawn that will produce
 *  its own errors. `backend` is the resolved connector name — the
 *  stored prompt applies only under resolvePrompt's backend gate (a
 *  row registered to another backend respawns there, so its prompt is
 *  text this spawn never receives). */
function advisoryPromptText(
  dir: string,
  beads: string,
  molStep: string,
  prompt: string | undefined,
  promptFile: string | undefined,
  backend: string | undefined
): string | undefined {
  if (prompt !== undefined) {
    return prompt;
  }
  if (promptFile !== undefined) {
    try {
      return readFileSync(promptFile, 'utf8');
    } catch {
      return undefined;
    }
  }
  try {
    const entry = readAgentRegistry(dir)[molStep];
    const stored =
      entry !== undefined && backend !== undefined && entry.backend === backend
        ? agentPromptPath(dir, entry.agentId)
        : null;
    if (stored !== null && existsSync(stored)) {
      return readFileSync(stored, 'utf8');
    }
  } catch {
    // advisory — fall through to the bead text
  }
  try {
    const row = taskStoreAt(beads).get(molStep);
    const text = `# ${row?.title ?? ''}\n\n${row?.description ?? ''}`.trim();
    return text === '#' ? undefined : text;
  } catch {
    return undefined;
  }
}

/** The similarity floor: resolve the effective prompt, compare it
 *  against same-repo live work, warn on stderr per near-identical
 *  suspect. Advisory by contract — every leg degrades, nothing here
 *  throws into the spawn path. */
function adviseDuplicates(
  dir: string,
  env: AgentConnectorEnv,
  beads: string,
  molStep: string,
  prompt: string | undefined,
  promptFile: string | undefined,
  argv: string[]
): void {
  // mirror spawnStepAgent's connector resolution — the stored-prompt
  // branch needs resolvePrompt's backend gate; a resolution failure is
  // the spawn's error to raise, the advisory just degrades
  let connName: string | undefined;
  try {
    const profileName = flag(argv, '--profile');
    const profile = profileName === undefined ? undefined : fleetProfileOf(env, profileName);
    connName = resolveAgentConnector(
      { dir },
      { connector: flag(argv, '--connector') ?? profile?.backend },
      env
    ).name;
  } catch {
    connName = undefined;
  }
  const warnText = advisoryPromptText(dir, beads, molStep, prompt, promptFile, connName);
  if (warnText === undefined) {
    return;
  }
  // --for's own registry row is excluded — the guards carry that verdict
  for (const s of collectDuplicateSuspects(dir, env, { excludeStep: molStep })) {
    if (promptSimilar(warnText, s.text)) {
      console.error(`warning: possible duplicate — ${s.label} reads near-identical to this prompt`);
    }
  }
}

/** `bro agents run <prompt>` — the ad-hoc front door (spec bro-fqen0).
 *  Same spawn machinery as `up <step>`; the only difference is the
 *  minted `adhoc-<hex>` step — a phantom id, never a bead: no claim,
 *  no `bd ready` litter, nothing to close. The registry row still
 *  answers status/log/down under the minted id. `--for <bead>` binds
 *  the spawn to the bead's claim instead (spec bro-7dila) — the shared
 *  claim/registry guards then dedup it like `up`. */
async function cmdRun(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(
    argv,
    new Set([
      '--connector',
      '--worktree',
      '--prompt',
      '--prompt-file',
      '--beads-dir',
      '--provider',
      '--model',
      '--profile',
      '--class',
      '--for',
    ])
  );
  const promptFlag = flag(argv, '--prompt');
  if (promptFlag !== undefined && pos.length > 0) {
    die('positional text and --prompt are the same channel — pick one');
  }
  const prompt = promptFlag ?? (pos.length > 0 ? pos.join(' ') : undefined);
  const promptFile = flag(argv, '--prompt-file');
  const forBead = flag(argv, '--for');
  if (prompt === undefined && promptFile === undefined && forBead === undefined) {
    die(
      'run requires a prompt — positional text, --prompt <text>, or --prompt-file <file> (or --for <bead>)'
    );
  }
  const molStep = forBead ?? mintAdhocStep(dir);
  const beads = flag(argv, '--beads-dir') ?? beadsDir();
  // the similarity floor (spec bro-7dila): an ad-hoc spawn has no claim
  // to dedup on, so a live agent/session in this repo whose prompt or
  // title reads near-identical earns a warning — advisory, the spawn
  // still lands
  adviseDuplicates(dir, env, beads, molStep, prompt, promptFile, argv);
  let info: AgentInfo;
  try {
    info = await spawnStepAgent(dir, env, {
      lane: 'interactive',
      molStep,
      connector: flag(argv, '--connector'),
      worktree: flag(argv, '--worktree'),
      prompt,
      promptFile,
      beadsDir: beads,
      // --for promised a real bead — a probe miss must fail the claim,
      // never slip into the adhoc phantom namespace on a mistyped id
      claimRequired: forBead !== undefined,
      provider: flag(argv, '--provider'),
      model: flag(argv, '--model'),
      profile: flag(argv, '--profile'),
      class: flag(argv, '--class'),
      autoApprove: argv.includes('--auto-approve') ? true : undefined,
    });
  } catch (err) {
    if (isCommandError(err)) throw err;
    die(err instanceof Error ? err.message : String(err));
  }
  reportSpawn(info, molStep);
}

/** Resolve the steer target or die trying — the not-found verdict is
 *  honest about degraded backends (a miss beside a degraded read is
 *  unverified, never 'gone'), and a backend without a live input
 *  channel points at `down` instead of pretending to steer. */
async function steerTarget(
  dir: string,
  env: AgentConnectorEnv,
  target: string,
  connectorName: string | undefined
): Promise<{
  conn: AgentConnector & { steer: NonNullable<AgentConnector['steer']> };
  agent: AgentInfo;
}> {
  const { hit, degraded } = await findAgent(dir, env, target, connectorName);
  if (!hit) {
    if (degraded.length > 0) {
      die(`steer: no agent "${target}" found — backend(s) degraded: ${degraded.join('; ')}`);
    }
    die(`steer: no agent "${target}"`);
  }
  const { conn, agent } = hit;
  const steerFn = conn.steer;
  if (steerFn === undefined || conn.capabilities().steer !== true) {
    die(
      `steer: backend ${conn.name} has no live input channel for ${agent.id} — stop it with 'bro agents down ${target}' instead`
    );
  }
  // the methods are closures over the backend's state, never `this` —
  // the spread just retypes the boundary the guard above proved
  return { conn: { ...conn, steer: steerFn }, agent };
}

/** `bro agents steer <id|step> <text> [--interrupt]` — the ONE call for
 *  "correct/stop that worker NOW": the connector cancels the in-flight
 *  turn when --interrupt asks it to, then delivers the text as the next
 *  instruction with delivery proven (herdr --wait --until working).
 *  Distinct from `bro msg` (hook-paced inbox, lands between turns) and
 *  from `down` (a stop, not a correction). */
async function cmdSteer(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(['--connector']), {
    strict: true,
    boolFlags: new Set(['--interrupt']),
  });
  const connectorName = flag(argv, '--connector');
  // the flag zone ONLY — a `--interrupt` token inside the steered text
  // after `--` is payload, not the option (greptile P1 on #1867)
  const interrupt = flagZone(argv).includes('--interrupt');
  if (pos.length < 2) {
    usage();
  }
  const [target, ...words] = pos;
  const text = words.join(' ').trim();
  if (target === undefined || text === '') {
    usage();
  }
  const { conn, agent } = await steerTarget(dir, env, target, connectorName);
  try {
    const res = await conn.steer(agent.id, text, { interrupt });
    console.log(
      `steer → ${agent.id} (${conn.name}) — ${res.interrupted ? 'interrupted + ' : ''}prompt delivered (state: ${res.state})`
    );
  } catch (err) {
    die(`steer: ${agent.id} (${conn.name}) — ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function cmdDown(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(['--connector']));
  const connectorName = flag(argv, '--connector');
  if (pos.length > 1) {
    usage();
  }
  const target = pos[0];
  if (target === undefined) {
    await supervisorVerb(resolveAgentConnector({ dir }, { connector: connectorName }, env), 'down');
    return;
  }
  const outcome = await stopAgent(dir, env, target, connectorName).catch((err: unknown) => {
    if (isCommandError(err)) throw err;
    die(err instanceof Error ? err.message : String(err));
  });
  if (!outcome.found) {
    // a degraded read can't confirm "gone" — report unverified, don't
    // claim the desired end state was reached
    if (outcome.degraded.length > 0) {
      die(`down: no agent "${target}" found — backend(s) degraded: ${outcome.degraded.join('; ')}`);
    }
    forceReleaseStepLease(dir, target);
    // stop() is idempotent — a gone agent is the desired end state
    console.log(`down: no agent "${target}" — nothing to stop`);
    return;
  }
  const agent = outcome.agent!;
  if (outcome.terminal) {
    // a blocked entry is terminal BUT the stop was the manual clear —
    // confirm that, don't report "nothing to stop"
    console.log(
      outcome.cleared === true
        ? `down: ${agent.id} was blocked (${agent.cause ?? '?'}) — cleared`
        : `down: ${agent.id} is ${agent.state} — nothing to stop`
    );
    return;
  }
  if (outcome.respawned) {
    const fmt = (p: number | undefined) => (p === undefined ? 'unknown' : String(p));
    console.error(
      `note: ${agent.id} respawned since lookup (pid ${fmt(outcome.respawned.from)} → ${fmt(outcome.respawned.to)}) — stopping current instance`
    );
  }
  // truthfulness (bro-l8c4f.3): only a confirmed-dead worker may read
  // as `stopped` — a survivor or an unverifiable death is an error the
  // operator must see before respawning anything
  const stopNote = outcome.stopError !== undefined ? ` — stop() error: ${outcome.stopError}` : '';
  if (outcome.verdict === 'still-running') {
    die(
      `${agent.id} (${agent.molStep}, ${outcome.backend}) survived the stop signal — still running (pid ${agent.pid ?? 'unknown'})${stopNote} — not safe to respawn`
    );
  }
  if (outcome.verdict === 'unverified') {
    die(
      `${agent.id} (${agent.molStep}, ${outcome.backend}) — stop unconfirmed: the backend reports ${agent.state}, death not verified${stopNote} — not safe to respawn`
    );
  }
  console.log(`stopped ${agent.id} (${agent.molStep}, ${outcome.backend})`);
}

/** A stored lease record only releases when the entry's own key+token
 *  still agree with it — a diverged pair is tampered state, not a
 *  release handle. */
function recordedLease(entry: AgentRegistryEntry | undefined): Lease | undefined {
  const record = entry?.leaseRecord;
  if (record === undefined) {
    return undefined;
  }
  if (record.key !== entry?.leaseKey || record.token !== entry?.leaseToken) {
    return undefined;
  }
  return record;
}

/** The live row an entry's key+token still owns — read returns live
 *  rows only, so a stale token can never name a successor's lease. */
function tokenKeyedLease(
  store: LeaseStore,
  entry: AgentRegistryEntry | undefined
): Lease | undefined {
  if (typeof entry?.leaseKey !== 'string' || typeof entry.leaseToken !== 'string') {
    return undefined;
  }
  const live = store.read(entry.leaseKey);
  return live?.token === entry.leaseToken ? live : undefined;
}

/** Release a step's work lease. When the registry entry carries lease
 *  identity the release is TOKEN-checked (releaseClassifiedLease's
 *  shape in agent-connectors.ts): a blind forceRelease(key) re-opens
 *  the double-spawn window — a stale actor's release lands after a
 *  successor legitimately acquired the key and deletes its live row,
 *  so a third spawn duplicates the worker. Raw forceRelease stays for
 *  rows no token names: the operator path on a lease-less entry, or a
 *  fallback key with no entry at all. */
function releaseEntryLease(
  dir: string,
  entry: AgentRegistryEntry | undefined,
  fallbackKey?: string
): void {
  try {
    const store = leaseStoreFor(dir);
    const lease = recordedLease(entry) ?? tokenKeyedLease(store, entry);
    if (lease !== undefined) {
      store.release(lease);
      return;
    }
    // the entry names a lease identity nothing live matched — the row
    // a stale token would free belongs to a successor; a blind
    // forceRelease re-opens the double-spawn window the token check
    // exists to close, so a token-carrying mismatch releases nothing
    if (typeof entry?.leaseToken === 'string') {
      return;
    }
    const key = typeof entry?.leaseKey === 'string' ? entry.leaseKey : fallbackKey;
    if (key !== undefined) {
      store.forceRelease(key);
    }
  } catch (err) {
    console.error(
      `warning: work lease release failed — ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function forceReleaseStepLease(dir: string, target: string): void {
  const registry = readAgentRegistry(dir);
  const entry =
    registry[target] ?? Object.values(registry).find(candidate => candidate.agentId === target);
  releaseEntryLease(dir, entry, `bead/${target}`);
}

async function cmdPrune(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(['--connector', '--older-than']));
  const connectorName = flag(argv, '--connector');
  const olderThan = flag(argv, '--older-than');
  const json = argv.includes('--json');
  if (pos.length > 0) {
    usage();
  }
  let cutoff: number | undefined;
  if (olderThan !== undefined) {
    const m = /^(\d+)d$/.exec(olderThan);
    if (m === null) {
      die(`--older-than takes <N>d days, got "${olderThan}"`);
    }
    cutoff = Date.now() - Number(m[1]) * 86_400_000;
  }
  const { backends } = await collectAgentBackends(dir, env, connectorName);
  const { reapable, skipped, expected } = selectReapable(backends, cutoff);
  // a reaped row takes its recorded acp session id with it — run the
  // provider's sessionRm while the id is still on file, or an adhoc
  // `agents run` worker's session outlives its only record (the
  // PR-settle hook in spec bro-5qsnr never fires for phantom steps)
  if (reapable.length > 0) {
    settleAcpSessions(dir, env, { molSteps: reapable });
  }
  const removed = reapable.length === 0 ? [] : removeAgentRegistryEntries(dir, reapable, expected);
  if (json) {
    console.log(JSON.stringify({ pruned: removed, skippedDegraded: skipped }, null, 2));
    return;
  }
  console.log(
    removed.length === 0
      ? 'prune: nothing terminal to reap'
      : `prune: reaped ${removed.length} — ${removed.join(', ')}`
  );
  for (const s of skipped) {
    console.error(`note: ${s} — entries not verified, left in place`);
  }
}

// --- log -----------------------------------------------------------------------

const DEFAULT_LOG_LINES = 50;
const LOG_POLL_MS = 250;

/** The newest `n` whole lines of `text` — a trailing partial line (a
 *  worker that died mid-write) counts as a line and keeps its missing
 *  newline; `n <= 0` or empty input prints nothing. */
export function tailLines(text: string, n: number): string {
  if (n <= 0 || text === '') {
    return '';
  }
  const hadNl = text.endsWith('\n');
  const body = hadNl ? text.slice(0, -1) : text;
  return `${body.split('\n').slice(-n).join('\n')}${hadNl ? '\n' : ''}`;
}

export interface LogFollowHandlers {
  /** Appended log bytes — the only data channel. */
  data(chunk: string): void;
  /** State markers (truncated/removed/reopened) — a side channel, so
   *  callers can keep stdout pure log bytes. */
  note(line: string): void;
}

export interface LogFollowHandle {
  stop(): void;
}

/** tail -F over `path`: offset-tracked appends on a poll loop, honest
 *  about the two loss shapes instead of pretending the file is a stream:
 *
 *  - size < offset (the janitor tail-cap dropped the head) →
 *    `[log truncated — resyncing]`, re-read from 0;
 *  - path disappears / reappears (reaped, then a respawn rewrites the
 *    same per-id path) → one note each way, offset resets on reopen —
 *    the watcher's interest is the agentId's log, which outlives one
 *    process generation.
 *
 *  Returns a handle; `signal` or `.stop()` ends the loop. */
export function followLog(
  path: string,
  on: LogFollowHandlers,
  opts: { pollMs?: number; signal?: AbortSignal; startOffset?: number } = {}
): LogFollowHandle {
  const pollMs = opts.pollMs ?? LOG_POLL_MS;
  // the decoder carries a partial multibyte tail between chunks — it
  // resets when the byte stream restarts (truncation/reopen) and
  // drains into `data` on stop so a torn tail is reported, not dropped
  let decoder = new TextDecoder();
  let offset = opts.startOffset ?? 0;
  let fd: number | undefined;
  let missing = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const close = () => {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // a path that vanished under the fd — nothing to report
      }
      fd = undefined;
    }
  };
  const stop = () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const tail = decoder.decode();
    if (tail !== '') {
      on.data(tail);
    }
    close();
  };
  opts.signal?.addEventListener('abort', stop, { once: true });

  const onMissing = () => {
    if (!missing) {
      on.note('[log removed — watching for a respawn]');
      missing = true;
    }
    close();
  };
  const readAppended = (size: number) => {
    if (fd === undefined) {
      try {
        fd = openSync(path, 'r');
      } catch {
        return;
      }
    }
    const buf = Buffer.allocUnsafe(size - offset);
    const n = readSync(fd, buf, 0, buf.length, offset);
    offset += n;
    if (n > 0) {
      on.data(decoder.decode(buf.subarray(0, n), { stream: true }));
    }
  };
  const onPresent = (size: number) => {
    if (missing) {
      on.note('[log reopened]');
      missing = false;
      offset = 0;
      decoder = new TextDecoder();
    }
    if (size < offset) {
      on.note('[log truncated — resyncing]');
      offset = 0;
      decoder = new TextDecoder();
      // a replaced file is a new inode — the open fd still resolves
      // the OLD one's bytes; drop it so the next read reopens fresh
      close();
    }
    if (size > offset) {
      readAppended(size);
    }
  };
  const tick = () => {
    if (stopped) {
      return;
    }
    let size: number | undefined;
    try {
      size = statSync(path).size;
    } catch {
      size = undefined;
    }
    if (size === undefined) {
      onMissing();
    } else {
      onPresent(size);
    }
    if (!stopped) {
      timer = setTimeout(tick, pollMs);
    }
  };

  timer = setTimeout(tick, pollMs);
  return { stop };
}

/** Follow a JSON transcript by step watermark — the file is rewritten
 *  wholesale on each flush (not appended), so the byte-tail in
 *  followLog can't ride it: poll, re-render past the watermark, emit.
 *  Torn reads and vanishes skip a tick. Same stop-handle contract as
 *  followLog — stoppable without a signal. */
export function followTranscript(
  path: string,
  startWatermark: number,
  emit: (s: string) => void
): { stop: () => void } {
  let watermark = startWatermark;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  };
  const tick = () => {
    if (stopped) {
      return;
    }
    try {
      const r = renderDevinTranscript(readFileSync(path, 'utf8'), watermark);
      if (r !== undefined) {
        if (r.lines.length > 0) {
          emit(r.lines.join('\n') + '\n');
        }
        watermark = r.watermark;
      }
    } catch {
      // mid-rewrite or reaped — retry next tick
    }
    if (!stopped) {
      timer = setTimeout(tick, 2000);
    }
  };
  timer = setTimeout(tick, 2000);
  return { stop };
}

/** The devin-transcript branch of `agents log` — a devin session's
 *  readable plane is its ATIF transcript (a.log is the acp-bridge
 *  plumbing trace). Returns false when the agent isn't a devin session
 *  or never flushed a transcript — the caller falls back to the byte
 *  tail. */
export function devinTranscriptForAgent(a: AgentInfo, env: AgentConnectorEnv): string | undefined {
  const devinName =
    a.backend === 'devin' && a.id.startsWith('devin:') ? a.id.slice('devin:'.length) : undefined;
  return devinName === undefined
    ? undefined
    : devinSessionTranscript(devinName, devinTranscriptsDir(env.agents['devin'] ?? {}));
}

async function cmdLogDevinTranscript(
  a: AgentInfo,
  env: AgentConnectorEnv,
  lines: number,
  follow: boolean
): Promise<boolean> {
  const transcript = devinTranscriptForAgent(a, env);
  if (transcript === undefined) {
    return false;
  }
  console.error(`agent ${a.id} (${a.state}) — ${transcript}`);
  let rendered = renderDevinTranscript(readFileSync(transcript, 'utf8'));
  if (rendered === undefined) {
    // the file is mid-rewrite — one beat later usually parses
    await new Promise(resolve => setTimeout(resolve, 250));
    rendered = renderDevinTranscript(readFileSync(transcript, 'utf8'));
  }
  if (rendered === undefined) {
    die(`transcript unreadable mid-rewrite: ${transcript} — retry`);
  }
  process.stdout.write(tailLines(rendered.lines.join('\n') + '\n', lines));
  if (!follow) {
    return true;
  }
  const handle = followTranscript(transcript, rendered.watermark, s => process.stdout.write(s));
  await new Promise<void>(resolve => process.once('SIGINT', resolve));
  handle.stop();
  return true;
}

async function cmdLog(dir: string, env: AgentConnectorEnv, argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(['--connector', '--lines']), {
    boolFlags: new Set(['--follow']),
  });
  if (pos.length !== 1) {
    usage();
  }
  const target = pos[0]!;
  const connectorName = flag(argv, '--connector');
  const linesArg = flag(argv, '--lines');
  let lines = DEFAULT_LOG_LINES;
  if (linesArg !== undefined) {
    if (!/^\d+$/.test(linesArg)) {
      die(`--lines takes a non-negative integer, got "${linesArg}"`);
    }
    lines = Number(linesArg);
  }
  const follow = argv.includes('--follow');

  const { backends } = await collectAgentBackends(dir, env, connectorName).catch((err: unknown) =>
    die(err instanceof Error ? err.message : String(err))
  );
  const { hit, degraded } = findInBackends(backends, target);
  if (!hit) {
    const blind = degraded.length > 0 ? ` (degraded: ${degraded.join('; ')})` : '';
    die(
      `no agent "${target}"${blind} — checked ${backends.map(b => b.conn.name).join(', ') || 'no backends'}`
    );
  }
  for (const d of degraded) {
    console.error(`warning: backend degraded — ${d}`);
  }
  const a = hit.agent;
  if (await cmdLogDevinTranscript(a, env, lines, follow)) {
    return;
  }
  if (a.log === undefined) {
    die(`agent ${a.id} has no recorded log — backend ${a.backend} may not keep one`);
  }
  // a remote backend records its attach pointer, not a file — name it
  // instead of misreporting 'reaped' (copilot keeps a sessionUrl here)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(a.log)) {
    die(
      `agent ${a.id}'s log is remote — ${a.log} (read it through the ${a.backend} backend's own surface)`
    );
  }
  if (!existsSync(a.log)) {
    die(`log missing: ${a.log} — reaped or never written`);
  }
  // stdout stays pure log bytes — the context header rides stderr
  console.error(`agent ${a.id} (${a.state}) — ${a.log}`);
  // one read pins the replay boundary: a second statSync could land past
  // a janitor truncation and fake a 'truncated' resync over printed text
  const replay = readFileSync(a.log, 'utf8');
  process.stdout.write(tailLines(replay, lines));
  if (!follow) {
    return;
  }

  const handle = followLog(
    a.log,
    { data: s => process.stdout.write(s), note: s => console.error(s) },
    { startOffset: Buffer.byteLength(replay) }
  );
  // a SIGINT listener suppresses the default kill — resolve clean (0)
  await new Promise<void>(resolve => process.once('SIGINT', resolve));
  handle.stop();
}

/** Subcommand dispatch — a Map, not a switch: one row per verb, so the
 *  dispatcher's complexity stays flat no matter how many verbs land. */
const SUBCOMMANDS: ReadonlyMap<
  string,
  (dir: string, env: AgentConnectorEnv, argv: string[]) => Promise<void>
> = new Map([
  ['status', cmdStatus],
  ['up', cmdUp],
  ['run', cmdRun],
  ['down', cmdDown],
  ['steer', cmdSteer],
  ['log', cmdLog],
  ['prune', cmdPrune],
]);

export async function runAgentsCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv)) {
    usage(0);
  }
  const dir = process.cwd();
  const env = loadAgentEnv(dir);
  const sub = argv[0];
  const cmd = sub === undefined ? undefined : SUBCOMMANDS.get(sub);
  if (cmd === undefined) {
    if (sub !== undefined) console.error(`error: unknown agents subcommand "${sub}"`);
    usage();
  }
  await cmd(dir, env, argv.slice(1));
}
