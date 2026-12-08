/** The delegate contract — `bro fleet delegate` agent A activates
 *  agent B (spec bro-z8tng). One request shape, two modes:
 *
 *   --wait   the synchronous short ask — one pooled ACP turn on a
 *            providers.<name> acp entry (delegate-wait.ts), text +
 *            provenance back, no registry entry.
 *   --detach real work — the same registry spawn `bro agents run`
 *            takes (routing, walls, fleet.maxConcurrent, session
 *            quotas, claim artifacts), returning an agentId.
 *
 *  The caller's BRO_AGENT_ID rides as delegatedBy provenance on both.
 *  The CLI surface lives in delegate-cli.ts; both it and the agents
 *  plane's exec('delegate') run the delegate() dispatcher here. */
import {
  loadConfig,
  mintAdhocStep,
  resolveStepClass,
  SpawnError,
  type AgentInfo,
  type ResolvedClass,
} from '@broject/core';
import { type AcpSeam, type FetchFn } from '@broject/providers';
import { beadsDir } from '@broject/convoy';
import { type AgentConnectorEnv } from '../agent-connectors.ts';
import { SpawnInputError, spawnStepAgent } from './agents.ts';
import { delegatePrompt, delegateWorkPrompt } from './delegate-prompt.ts';
import { delegateWait } from './delegate-wait.ts';
import { card, sessionLine } from '@broject/brouter';
import { runSpawnDecision, spawnBinding, spawnConfigOf } from './spawn-decide-cmd.ts';

export { DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC } from './delegate-timeout.ts';

/** A pooled-turn payload — generous for diffs/specs, never a stream. */
export const MAX_PROMPT_FILE_BYTES = 1024 * 1024;

/** The mode-independent request — the CLI parser and the plane's
 *  exec('delegate') args map onto this one shape. */
export interface DelegateRequest {
  prompt?: string;
  promptFile?: string;
  /** 'wait' (default) = pooled ACP turn; 'detach' = registry spawn. */
  mode?: 'wait' | 'detach';
  provider?: string;
  class?: string;
  model?: string;
  /** --wait deadline seconds (default 120). */
  timeoutSec?: number;
  connector?: string;
  worktree?: string;
  autoApprove?: boolean;
  /** agentId of the asking agent — CLI defaults it from the caller's
   *  BRO_AGENT_ID pin; the exec boundary never accepts it (provenance
   *  derives from caller identity, not request fields). */
  delegatedBy?: string;
  beadsDir?: string;
}

export interface DelegateWaitResult {
  mode: 'wait';
  provider: string;
  model: string;
  class?: string;
  /** ACP's stop reason; on a chat-completions turn the wire's finish
   *  reason, or null when the wire reports none. */
  stopReason: string | null;
  text: string;
  delegatedBy?: string;
}

export interface DelegateDetachResult {
  mode: 'detach';
  delegatedBy?: string;
  agent: AgentInfo;
}

export type DelegateResult = DelegateWaitResult | DelegateDetachResult;

/** The resolved side of a request — the routing lane verdict plus the
 *  provenance stamp (BRO_AGENT_ID fallback already applied). */
export interface DelegateSel {
  req: DelegateRequest;
  routed?: ResolvedClass;
  delegatedBy?: string;
}

export type DelegateOpts = {
  fetch?: FetchFn;
  acp?: AcpSeam;
  /** Test seam — scripted candidates for --detach's adhoc molStep
   *  mint (mintAdhocStep's re-mint loop consumes them in order), so a
   *  registry hit is exercised without brute-forcing randomBytes. */
  mintStep?: () => string;
  /** Test seam — the loaded config (the spawn decider reads it) */
  config?: unknown;
  /** Test seam — a scripted decider replacing the configured lane */
  spawnDecider?: Parameters<typeof runSpawnDecision>[0]['decider'];
  /** Suppress the session line + card (JSON surfaces) */
  quiet?: boolean;
};

/** fleet.routing is "declared" only when it holds at least one lane —
 *  an empty table reads the same as none. */
function declaredRouting(
  env: AgentConnectorEnv
): NonNullable<AgentConnectorEnv['fleet']>['routing'] {
  const routing = env.fleet?.routing;
  return routing !== undefined && Object.keys(routing).length > 0 ? routing : undefined;
}

/** Shared provider/lane resolution: --provider pins directly, --class
 *  names a fleet.routing lane whose chain[0] supplies provider (+model);
 *  an unclassed request falls to the 'default' lane when routing is
 *  declared. undefined when no routing is declared and no provider is
 *  pinned — --wait refuses, --detach spawns provider-less like `bro
 *  agents run`. */
function routedLane(env: AgentConnectorEnv, req: DelegateRequest): ResolvedClass | undefined {
  if (req.provider !== undefined && req.class !== undefined) {
    throw new SpawnInputError('--provider and --class are mutually exclusive');
  }
  // an explicit provider pin bypasses lane resolution entirely — the
  // pin IS the lane, and a routing table with no usable default must
  // not reject a request that never asked for one
  if (req.provider !== undefined) {
    return undefined;
  }
  const routing = declaredRouting(env);
  if (routing === undefined) {
    if (req.class !== undefined) {
      throw new SpawnInputError(
        '--class names a fleet.routing lane — no fleet.routing is declared'
      );
    }
    return undefined;
  }
  // a delegate spawn/ask has no bead to read a class: label off — the
  // phantom molStep is minted per request, so the lane resolves the
  // same way routeStepClass would for a label-less step
  return resolveStepClass(routing, env.providers ?? {}, { class: req.class });
}

/** --detach — the same spawn 'bro agents run' resolves: routing,
 *  walls, fleet.maxConcurrent, session quotas and the claim artifacts
 *  all ride spawnStepAgent. BRO_BATCH marks the fleet's lane (wall
 *  refusal + batch budget); delegatedBy stamps via the spec's
 *  provenance pin. */
/** The spawn decider's verdict for this detach — 'off' returns nothing.
 *  Shadow journals + renders, the ORIGINAL spawn proceeds. Enforce binds
 *  what the operator left unpinned (design §8, §11). */
async function spawnVerdict(
  dir: string,
  env: AgentConnectorEnv,
  req: DelegateRequest,
  opts: DelegateOpts
): Promise<{ provider?: string; model?: string; refuse?: string } | undefined> {
  const config = opts.config ?? loadConfig(dir);
  const mode = spawnConfigOf(config).mode;
  if (mode === 'off') {
    return undefined;
  }
  // the digest is the ask TEXT, never the filename — a file-carried
  // prompt reads through the same bounded regular-file gate the spawn
  // applies; when no prompt exists yet the placeholder stands (the
  // spawn itself refuses a missing prompt downstream)
  let taskDigest = '(no prompt)';
  try {
    taskDigest = delegatePrompt(req);
  } catch {
    // the spawn's own prompt gate rethrows with full context — the
    // decisioning layer only needs best-effort text
  }
  const run = await runSpawnDecision({
    dir,
    taskDigest,
    config,
    ...(env.providers === undefined ? {} : { providers: env.providers }),
    ...(opts.spawnDecider === undefined ? {} : { decider: opts.spawnDecider }),
  });
  if (opts.quiet !== true) {
    console.log(
      card(run.decision, run.decisionId ?? '(unjournaled)', {
        shadow: mode !== 'enforce',
      })
    );
    console.log(sessionLine(run.decision, { shadow: mode !== 'enforce' }));
  }
  const binding = spawnBinding(run.decision, mode, {
    ...(req.provider === undefined ? {} : { provider: req.provider }),
    ...(req.model === undefined ? {} : { model: req.model }),
  });
  if (!binding.spawn) {
    throw new SpawnError(
      `spawn decider refused this detach under enforce — ${binding.reason ?? 'voided verdict'}`,
      'config'
    );
  }
  return {
    ...(binding.provider === undefined ? {} : { provider: binding.provider }),
    ...(binding.model === undefined ? {} : { model: binding.model }),
  };
}

async function delegateDetach(
  dir: string,
  env: AgentConnectorEnv,
  sel: DelegateSel,
  opts: DelegateOpts
): Promise<DelegateDetachResult> {
  const { req, delegatedBy } = sel;
  const verdict = await spawnVerdict(dir, env, req, opts);
  const agent = await spawnStepAgent(
    dir,
    env,
    {
      lane: 'batch',
      molStep: mintAdhocStep(dir, opts.mintStep),
      connector: req.connector,
      worktree: req.worktree,
      // the composed work order — ask text + the shared learn+retro
      // closeout (spec bro-xkv42.1); resolves prompt XOR promptFile
      // here so the file read gets the same gates --wait applies
      prompt: delegateWorkPrompt(sel.req),
      beadsDir: req.beadsDir ?? beadsDir(),
      // an operator-pinned --class is a lane pin the enforce verdict never
      // overrides: the verdict's provider only binds when no class names
      // the lane already (an injected provider reads as an explicit pin at
      // the spawn resolver and would silently beat the class)
      provider: req.provider ?? (req.class === undefined ? verdict?.provider : undefined),
      model: req.model ?? verdict?.model,
      class: req.class,
      autoApprove: req.autoApprove,
      delegatedBy,
    },
    opts
  );
  return {
    mode: 'detach',
    ...(delegatedBy !== undefined ? { delegatedBy } : {}),
    agent,
  };
}

type ModeFieldCheck = readonly [field: string, present: (req: DelegateRequest) => boolean];

/** Fields that only make sense under one mode — the other mode refuses
 *  them rather than silently ignoring a caller's intent. Every read is a
 *  literal field access inside the row's predicate. */
const DETACH_ONLY_FIELDS: readonly ModeFieldCheck[] = [
  ['connector', req => req.connector !== undefined],
  ['worktree', req => req.worktree !== undefined],
  ['autoApprove', req => req.autoApprove !== undefined],
];
const WAIT_ONLY_FIELDS: readonly ModeFieldCheck[] = [
  ['timeoutSec', req => req.timeoutSec !== undefined],
];

/** Mode-shape gate the CLI and the plane share — the exec boundary
 *  would otherwise accept mode-foreign fields the CLI's parser dies
 *  on. */
function checkModeFields(req: DelegateRequest): void {
  const mode = req.mode ?? 'wait';
  const checks = mode === 'wait' ? DETACH_ONLY_FIELDS : WAIT_ONLY_FIELDS;
  const foreign = checks.filter(([, present]) => present(req)).map(([field]) => field);
  if (foreign.length > 0) {
    const other = mode === 'wait' ? 'detach' : 'wait';
    throw new SpawnInputError(`${foreign.join(', ')} only apply to --${other}`);
  }
}

function selectDelegate(env: AgentConnectorEnv, req: DelegateRequest): DelegateSel {
  return {
    req,
    routed: routedLane(env, req),
    delegatedBy: req.delegatedBy ?? (process.env.BRO_AGENT_ID?.trim() || undefined),
  };
}

function runDelegate(
  dir: string,
  env: AgentConnectorEnv,
  sel: DelegateSel,
  opts: DelegateOpts
): Promise<DelegateResult> {
  return (sel.req.mode ?? 'wait') === 'wait'
    ? delegateWait(dir, env, sel, opts)
    : delegateDetach(dir, env, sel, opts);
}

/** The delegate contract — both CLI and the agents plane's
 *  exec('delegate') run it. Throws SpawnInputError on bad input,
 *  SpawnError on refusal/config/availability — plus the provider
 *  layer's own classes a turn already surfaces unwrapped
 *  (JudgeUnavailable on a failed peer, AcpCooldownError on a late
 *  wall refusal, spec bro-acjzf). Callers render; the plane maps. */
export async function delegate(
  dir: string,
  env: AgentConnectorEnv,
  req: DelegateRequest,
  opts: DelegateOpts = {}
): Promise<DelegateResult> {
  checkModeFields(req);
  return runDelegate(dir, env, selectDelegate(env, req), opts);
}
