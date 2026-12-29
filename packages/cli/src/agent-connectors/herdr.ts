import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openArgs } from './herdr-open.ts';
import { startAgentArgs } from './herdr-start-args.ts';
import { mainWorktreeRoot, patchAgentRegistry } from '@broject/core';
import { assertMutableConfig } from '../config-policy.ts';
import type { AgentConnectorEnv } from './core.ts';
import {
  AgentNotFound,
  agentsHome,
  externalGuardOf,
  findAgentEntry,
  fleetCapOf,
  isPhantomAdhoc,
  markStoppedEntry,
  prepareSpawn,
  probeStep,
  readAgentRegistry,
  registerAgentConnector,
  releaseSpawnLease,
  SpawnError,
  stepParent,
  withAgentRegistryLock,
} from './core.ts';

import type {
  AgentConnector,
  AgentInfo,
  AgentRegistryEntry,
  ConnectorCtx,
  SpawnSpec,
} from './types.ts';

type HerdrResult = { result?: Record<string, unknown> };

interface HerdrCallInput {
  args: string[];
  cwd?: string;
}

function herdrCall(input: HerdrCallInput): Record<string, unknown> {
  const { args, cwd } = input;
  const bin = process.env.HERDR_BIN_PATH ?? 'herdr';
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    env: process.env,
  });
  if (result.status !== 0) {
    const parts: string[] = [];
    if (result.error instanceof Error) parts.push(result.error.message);
    if (typeof result.stderr === 'string' && result.stderr.trim() !== '') {
      parts.push(result.stderr.trim());
    }
    if (result.status !== null) parts.push(`exit ${String(result.status)}`);
    throw new SpawnError(
      `herdr ${args.slice(0, 2).join(' ')} failed — ${parts.join(' · ')}`,
      'unavailable'
    );
  }
  try {
    const parsed = JSON.parse(result.stdout) as HerdrResult;
    return parsed.result ?? {};
  } catch {
    throw new SpawnError(
      `herdr ${args.slice(0, 2).join(' ')} returned invalid JSON`,
      'unavailable'
    );
  }
}

function workId(input: { value: string }): string {
  const { value } = input;
  const safe = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/_/g, '-');
  const suffix = createHash('sha256').update(value).digest('hex').slice(0, 8);
  return `${safe.slice(0, 22) || 'bro-worker'}-${suffix}`;
}

/** The MAIN repo root a herdr workspace anchors to — core's
 *  mainWorktreeRoot handles every layout (standard checkout, bro's
 *  linked-worktree siblings `<repo>--<slug>`, --separate-git-dir
 *  back-pointers) and returns null when git cannot answer; a non-repo
 *  has no herdr workspace to anchor, so this fails loud. */
function mainRepoRoot(dir: string): string {
  const root = mainWorktreeRoot(dir);
  if (root === null) {
    throw new SpawnError('herdr spawn requires a git repository', 'config');
  }
  return root;
}

function agentInfo(input: { step: string; entry: AgentRegistryEntry }): AgentInfo {
  const { step, entry } = input;
  return {
    id: entry.agentId,
    molStep: step,
    backend: entry.backend,
    state: entry.stopped === true ? 'stopped' : 'running',
    spawnedAt: entry.spawnedAt,
    runId: entry.runId,
    provider: entry.provider,
    model: entry.model,
    worktree: typeof entry.worktree === 'string' ? entry.worktree : undefined,
    log: typeof entry.log === 'string' ? entry.log : undefined,
  };
}

function workspaceId(result: Record<string, unknown>): string {
  const direct = result.workspace_id;
  if (typeof direct === 'string' && direct !== '') return direct;
  const nested = result.workspace;
  if (typeof nested === 'object' && nested !== null) {
    const id = (nested as { workspace_id?: unknown }).workspace_id;
    if (typeof id === 'string' && id !== '') return id;
  }
  throw new SpawnError('herdr worktree open returned no workspace id', 'unavailable');
}

function paneId(result: Record<string, unknown>): string {
  const panes = result.panes;
  if (Array.isArray(panes)) {
    const first = panes[0];
    if (typeof first === 'object' && first !== null) {
      const id = (first as { pane_id?: unknown }).pane_id;
      if (typeof id === 'string' && id !== '') return id;
    }
  }
  throw new SpawnError('herdr workspace has no pane', 'unavailable');
}

interface HerdrOpenInput {
  spec: SpawnSpec;
  main: string;
  parentWorkspace: string | undefined;
  kind: string;
  model: string | undefined;
}

/** Opens the workspace, starts the agent, delivers the prompt. Returns
 *  the started agent's NAME — null until `agent start` succeeded, so
 *  the failure path stops only an agent that actually exists (a
 *  molStep-derived stop against a not-yet-started attempt can hit a
 *  live agent of an earlier broken run under the same name). */
// The `worktree open` argv lives in herdr-open.ts (bro-2dc) — a leaf
// module so tests can pin the argv without this connector graph.
function openHerdrAgent(input: HerdrOpenInput): string | null {
  const { spec, main, parentWorkspace, kind, model } = input;
  const opened = herdrCall({
    args: openArgs(main, spec.repoRoot, parentWorkspace),
    cwd: spec.repoRoot,
  });
  const ws = workspaceId(opened);
  const pane = paneId(herdrCall({ args: ['pane', 'list', '--workspace', ws], cwd: spec.repoRoot }));
  const name = workId({ value: spec.molStep });
  herdrCall({
    args: ['agent', 'start', name, '--kind', kind, '--pane', pane, ...startAgentArgs(kind, model)],
    cwd: spec.repoRoot,
  });
  try {
    herdrCall({ args: ['agent', 'prompt', name, spec.prompt], cwd: spec.repoRoot });
  } catch (error) {
    // a started agent whose prompt never landed is untracked the moment
    // this throws — the caller keys its cleanup on the returned name it
    // never receives. Stop it here, while the name is still known.
    stopHerdrAgent(name, spec.repoRoot);
    throw error;
  }
  return name;
}

/** Argv appended after `--` for the started agent, per kind — see
 *  herdr-start-args.ts (the leaf module tests pin without this graph). */

/** Best-effort stop of a herdr agent whose start outlived its spawn —
 *  the registry row it would belong to was never written, so without
 *  this the pane agent runs unregistered until its TTL. */
function stopHerdrAgent(name: string, repoRoot: string): void {
  try {
    herdrCall({ args: ['agent', 'stop', name], cwd: repoRoot });
  } catch {
    return; // the agent never started or already exited
  }
}

/** The live agent's lifecycle state as herdr classifies it — 'unknown'
 *  only when the answer's shape carries no state string. A transport
 *  or parse failure is NOT unknown: it propagates, because steering
 *  decisions (interrupt or not) are keyed on this read and a swallowed
 *  failure would silently skip the interrupt the caller asked for. */
function herdrAgentState(name: string, cwd: string): string {
  const res = herdrCall({ args: ['agent', 'get', name], cwd });
  const nested = res.agent;
  const state =
    res.agent_status ??
    (nested !== null && typeof nested === 'object'
      ? (nested as Record<string, unknown>).agent_status
      : undefined);
  return typeof state === 'string' ? state : 'unknown';
}

/** The states a cancelled turn settles INTO — herdr's documented
 *  default wait match. Anything else ('working' still, 'unknown', an
 *  unreadable shape) is not a confirmed interruption. */
const SETTLED_STATES = new Set(['idle', 'done', 'blocked']);

/** Cancel the in-flight turn and confirm the settle — true only when
 *  the agent is observed IN the settled set. The wait uses herdr's
 *  documented default match (idle|done|blocked) rather than repeated
 *  explicit --until flags. A wait that never resolves is verified by
 *  one fresh read: the esc may have landed after the turn ended on
 *  its own, but 'unknown' is not a settle either — when the agent is
 *  not observed idle/done/blocked the interrupt is honestly
 *  unconfirmed and reported as such. */
function interruptTurn(name: string, cwd: string): boolean {
  herdrCall({ args: ['agent', 'send-keys', name, 'esc'], cwd });
  try {
    herdrCall({ args: ['agent', 'wait', name, '--timeout', '15000'], cwd });
    return true;
  } catch {
    return SETTLED_STATES.has(herdrAgentState(name, cwd));
  }
}

/** Best-effort state re-read AFTER a proven delivery — informational
 *  only: the prompt already landed (`--wait --until working` returned),
 *  so a transport failure here must not reject the steer and invite a
 *  double-submitting retry. 'unknown' is the honest printout. */
function stateAfterDelivery(name: string, cwd: string): string {
  try {
    return herdrAgentState(name, cwd);
  } catch {
    return 'unknown';
  }
}

/** The knobs bag with its possibly-absent boundary — callers pass the
 *  literal bag (no dynamic keys); the ?? fallback is legitimate here
 *  because the parameter type says the key may be absent. */
function knobsOrEmpty(bag: Record<string, unknown> | undefined): Record<string, unknown> {
  return bag ?? {};
}

type PreparedHerdrSpawn = ReturnType<typeof prepareSpawn>;

/** Normalize the pin before the spawn machinery snapshots it. Blank and
 *  padded pins mean "no explicit verdict" here; the backend config is a
 *  default, so a non-empty explicit or routed spec model still wins. */
function normalizeSpecModel(spec: SpawnSpec, configuredModel: string | undefined): void {
  const specModel = spec.model?.trim();
  spec.model = specModel === '' || specModel === undefined ? configuredModel : specModel;
}

interface FailedHerdrSpawnInput {
  dir: string;
  spec: SpawnSpec;
  lease: PreparedHerdrSpawn['lease'];
  startedAgent: string | null;
  error: unknown;
}

/** A failed attempt must not leave either an untracked pane agent or a
 *  live-looking registry row behind. The stop is keyed on the name this
 *  attempt started, never the molStep-derived name of a concurrent row. */
function cleanupFailedHerdrSpawn(input: FailedHerdrSpawnInput): void {
  if (input.startedAgent !== null) {
    stopHerdrAgent(input.startedAgent, input.spec.repoRoot);
  }
  releaseSpawnLease(input.dir, input.lease);
  patchAgentRegistry(input.dir, input.spec.molStep, {
    spawnError: input.error instanceof Error ? input.error.message : String(input.error),
    stopped: true,
  });
}

interface FinishHerdrSpawnInput {
  spec: SpawnSpec;
  main: string;
  parentWorkspace: string | undefined;
  kind: string;
  prepared: PreparedHerdrSpawn;
  dir: string;
}

function finishHerdrSpawn(input: FinishHerdrSpawnInput): AgentInfo {
  const { spec, main, parentWorkspace, kind, prepared, dir } = input;
  let startedAgent: string | null = null;
  try {
    startedAgent = openHerdrAgent({ spec, main, parentWorkspace, kind, model: spec.model });
    const hit = Object.entries(readAgentRegistry(dir)).find(([step]) => step === spec.molStep);
    if (hit === undefined) {
      throw new SpawnError(`herdr agent ${spec.molStep} was not registered`, 'unavailable');
    }
    return agentInfo({ step: hit[0], entry: hit[1] });
  } catch (error) {
    cleanupFailedHerdrSpawn({ dir, spec, lease: prepared.lease, startedAgent, error });
    throw error;
  }
}

export function makeHerdrConnector(ctx: ConnectorCtx, env: AgentConnectorEnv): AgentConnector {
  const dir = ctx.dir;
  const knobs = knobsOrEmpty(env.agents.herdr);
  const kind = typeof knobs.kind === 'string' && knobs.kind !== '' ? knobs.kind : 'devin';
  const configuredModel =
    typeof knobs.model === 'string' && knobs.model.trim() !== '' ? knobs.model.trim() : undefined;
  const parentWorkspace = typeof knobs.workspace === 'string' ? knobs.workspace : undefined;
  const find = (id: string) => findAgentEntry(dir, 'herdr', id);

  return {
    name: 'herdr',

    async spawn(spec: SpawnSpec): Promise<AgentInfo> {
      assertMutableConfig(dir);
      const home = agentsHome(dir);
      if (home === null) throw new SpawnError('herdr requires a git worktree', 'config');
      const main = mainRepoRoot(dir);
      // agents-run adhoc contract (spec bro-fqen0): a minted adhoc-<hex>
      // step is never a bead — skip parent resolution for phantoms, keep
      // it loud for every real step (claimRequired never shortcuts).
      const step = probeStep(spec.beadsDir, spec.molStep);
      if (!isPhantomAdhoc(spec, step) && stepParent(spec.beadsDir, spec.molStep) === undefined) {
        throw new SpawnError(`cannot resolve ${spec.molStep}`, 'input');
      }
      return withAgentRegistryLock(dir, () => {
        normalizeSpecModel(spec, configuredModel);
        const prepared = prepareSpawn(dir, home, 'herdr', spec, {
          isLive: entry => entry.stopped !== true,
          liveDetail: entry => `herdr agent ${entry.agentId}`,
          claimAs: spec.molStep,
          cap: { max: fleetCapOf(env), env },
          env,
          external: externalGuardOf(env),
        });
        return finishHerdrSpawn({ spec, main, parentWorkspace, kind, prepared, dir });
      });
    },

    async list() {
      try {
        return {
          agents: Object.entries(readAgentRegistry(dir))
            .filter(([, entry]) => entry.backend === 'herdr')
            .map(([step, entry]) => agentInfo({ step, entry })),
        };
      } catch (error) {
        return { agents: [], degraded: error instanceof Error ? error.message : String(error) };
      }
    },

    async status(id: string) {
      const hit = find(id);
      if (hit === undefined) throw new AgentNotFound(`no herdr agent ${id}`);
      return agentInfo({ step: hit[0], entry: hit[1] });
    },

    async stop(id: string) {
      const hit = find(id);
      if (hit === undefined) return;
      herdrCall({ args: ['agent', 'stop', workId({ value: hit[0] })], cwd: dir });
      markStoppedEntry({ dir, molStep: hit[0], entry: hit[1], id, stillLive: () => false });
    },

    async steer(id: string, text: string, opts?: { interrupt?: boolean }) {
      const hit = find(id);
      if (hit === undefined) throw new AgentNotFound(`no herdr agent ${id}`);
      const name = workId({ value: hit[0] });
      const state = herdrAgentState(name, dir);
      // cancel the in-flight turn FIRST — a prompt submitted now only
      // queues behind it (the composer drains when the current turn
      // ends), which is the exact delay steering exists to avoid.
      // `interrupted` is true only when the settle was observed.
      const interrupted =
        opts?.interrupt === true && state === 'working' && interruptTurn(name, dir);
      // --wait --until working proves DELIVERY: the text is the next
      // instruction and a turn is running. A blocked agent rejects the
      // prompt (agent_blocked) — that rejection surfaces verbatim, an
      // answer is what a blocked agent needs, not a queue.
      herdrCall({
        args: ['agent', 'prompt', name, text, '--wait', '--until', 'working'],
        cwd: dir,
      });
      // re-read AFTER the prompt: the pre-prompt state is stale the
      // moment the delivery wait returns. Best effort — the delivery
      // is already proven, a flaky read must not fail the steer
      return { state: stateAfterDelivery(name, dir), interrupted };
    },

    capabilities: () => ({ attach: true, respawn: true, supervisor: 'none', steer: true }),
  };
}

registerAgentConnector('herdr', makeHerdrConnector, {}, { builtin: true });
