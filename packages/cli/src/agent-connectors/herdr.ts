import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { gitTry, patchAgentRegistry } from '@broject/core';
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
    throw new SpawnError(
      `herdr ${args.slice(0, 2).join(' ')} failed — ${result.stderr?.trim() || result.error?.message || result.status}`,
      'unavailable'
    );
  }
  try {
    const parsed = JSON.parse(result.stdout ?? '') as HerdrResult;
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

/** The main repo root a herdr workspace anchors to — the git common
 *  dir's parent. Falls back to dirname(dir) when git itself fails (the
 *  spawn already refuses non-repos downstream). */
function mainRepoRoot(dir: string): string {
  const r = gitTry(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const common = r.code === 0 ? r.out.trim() : '';
  return common === '' ? dirname(dir) : dirname(common);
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
}

function openHerdrAgent(input: HerdrOpenInput): void {
  const { spec, main, parentWorkspace, kind } = input;
  const opened = herdrCall({
    args: [
      'worktree',
      'open',
      ...(parentWorkspace === undefined
        ? ['--cwd', resolve(main)]
        : ['--workspace', parentWorkspace]),
      '--path',
      resolve(spec.repoRoot),
      // the workspace must be trusted BEFORE the agent starts — a trust
      // dialog races the prompt delivery and eats it (bro-8zs dogfood)
      '--trust-repository',
      '--no-focus',
    ],
    cwd: spec.repoRoot,
  });
  const ws = workspaceId(opened);
  const pane = paneId(herdrCall({ args: ['pane', 'list', '--workspace', ws], cwd: spec.repoRoot }));
  const name = workId({ value: spec.molStep });
  herdrCall({
    args: ['agent', 'start', name, '--kind', kind, '--pane', pane, ...startAgentArgs(kind)],
    cwd: spec.repoRoot,
  });
  herdrCall({ args: ['agent', 'prompt', name, spec.prompt], cwd: spec.repoRoot });
}

/** Argv appended after `--` for the started agent, per kind. `cursor`
 *  defaults to --trust: without it a fresh workspace's trust dialog
 *  races the prompt delivery and swallows the brief (bro-8zs dogfood);
 *  approval policy itself stays the user's cli-config choice. The
 *  separator is required — herdr rejects unknown options before `--`. */
function startAgentArgs(kind: string): string[] {
  return kind === 'cursor' ? ['--', '--trust'] : [];
}

export function makeHerdrConnector(ctx: ConnectorCtx, env: AgentConnectorEnv): AgentConnector {
  const dir = ctx.dir;
  const knobs = env.agents.herdr ?? {};
  const kind = typeof knobs.kind === 'string' && knobs.kind !== '' ? knobs.kind : 'devin';
  const parentWorkspace = typeof knobs.workspace === 'string' ? knobs.workspace : undefined;
  /** The MAIN repo root the herdr workspace anchors to — the git common
   *  dir's parent, not dirname(dir): bro's linked worktrees are SIBLINGS
   *  of the main checkout (`<repo>--<slug>` beside `<repo>`), so the old
   *  dirname walk landed on a plain directory herdr refused
   *  (not_git_worktree). Works for spawns from the main checkout and
   *  from any linked worktree alike. */
  const main = mainRepoRoot(dir);
  const find = (id: string) => findAgentEntry(dir, 'herdr', id);

  return {
    name: 'herdr',

    async spawn(spec: SpawnSpec): Promise<AgentInfo> {
      assertMutableConfig(dir);
      const home = agentsHome(dir);
      if (home === null) throw new SpawnError('herdr requires a git worktree', 'config');
      // agents-run adhoc contract (spec bro-fqen0): a minted adhoc-<hex>
      // step is never a bead — skip parent resolution for phantoms, keep
      // it loud for every real step (claimRequired never shortcuts).
      const step = probeStep(spec.beadsDir, spec.molStep);
      if (
        !isPhantomAdhoc(spec, step) &&
        stepParent(spec.beadsDir, spec.molStep) === undefined
      ) {
        throw new SpawnError(`cannot resolve ${spec.molStep}`, 'input');
      }
      return withAgentRegistryLock(dir, () => {
        const prepared = prepareSpawn(dir, home, 'herdr', spec, {
          isLive: entry => entry.stopped !== true,
          liveDetail: entry => `herdr agent ${entry.agentId}`,
          claimAs: spec.molStep,
          cap: { max: fleetCapOf(env), env },
          env,
          external: externalGuardOf(env),
        });
        try {
          openHerdrAgent({ spec, main, parentWorkspace, kind });
        } catch (error) {
          releaseSpawnLease(dir, prepared.lease);
          patchAgentRegistry(dir, spec.molStep, {
            spawnError: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        const entry = readAgentRegistry(dir)[spec.molStep];
        if (entry === undefined) {
          throw new SpawnError(`herdr agent ${spec.molStep} was not registered`, 'unavailable');
        }
        return agentInfo({ step: spec.molStep, entry });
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

    capabilities: () => ({ attach: true, respawn: true, supervisor: 'none' }),
  };
}

registerAgentConnector('herdr', makeHerdrConnector, {}, { builtin: true });
