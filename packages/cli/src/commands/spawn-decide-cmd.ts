/**
 * The spawn decider's WIRING — config in, `SpawnDecideInput` out.
 *
 * Lives in the CLI layer because it is the only layer that owns the
 * repo's config file, the operator's provider entries and the filesystem
 * paths. The brouter package stays pure policy: the shapes, the filter
 * arithmetic, the combine rules.
 *
 * Fail-open (design §7): every resolution gap degrades to `undefined`
 * here — no formula, no provider, no budget — and the decider's own
 * ladder turns that into `fallback`/unknown rather than a refusal to
 * spawn. Only a MALFORMED formula throws, because a formula the
 * operator wrote and the parser cannot read is a config error they must
 * hear about.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  budgetFilter,
  budgetSnapshot,
  type BudgetSnapshot,
  type BudgetSource,
  capabilityFilter,
  type CapabilityVerdict,
  decisionContextId,
  decideSpawn,
  journalSpawnDecision,
  parseSpawnFormulaText,
  readSpawnFormula,
  type SpawnCandidate,
  type SpawnDecision,
  type SpawnFormula,
  type SpawnLaneCandidate,
} from '@broject/brouter';
import type { BrouterSpawnConfig, JudgeFacade, ProviderEntry } from '@broject/core';
import { judgeConfig, providerJudge } from '@broject/judge';

/** The shipped formula's default location, repo-relative. */
export const DEFAULT_SPAWN_FORMULA = 'docs/brouter-spawn.formula.md';

/** The resolved spawn posture: mode plus the decider input it implies. */
export interface SpawnPlan {
  mode: 'off' | 'shadow' | 'enforce';
  formula?: SpawnFormula;
  formulaPath?: string;
  /** why the decider is unavailable — never blocks a spawn */
  unavailable?: string;
}

/** The spawn section off the loaded config, mode defaulted to 'off'. */
export function spawnConfigOf(config: unknown): BrouterSpawnConfig {
  const brouter = (config as { brouter?: { spawn?: BrouterSpawnConfig } }).brouter;
  return brouter?.spawn ?? { mode: 'off' };
}

/** The formula's path — the configured file, else the shipped default;
 *  relative paths resolve against the repo dir. */
export function spawnFormulaPath(dir: string, cfg: BrouterSpawnConfig): string {
  const configured = cfg.formula ?? DEFAULT_SPAWN_FORMULA;
  return isAbsolute(configured) ? configured : join(dir, configured);
}

/** Read the formula. A missing file is `unavailable` (fail-open); a
 *  malformed file THROWS (the operator's config error). */
export function loadSpawnFormula(
  dir: string,
  cfg: BrouterSpawnConfig
): { formula?: SpawnFormula; formulaPath: string; unavailable?: string } {
  const formulaPath = spawnFormulaPath(dir, cfg);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is the operator's configured formula location
  if (!existsSync(formulaPath)) {
    return { formulaPath, unavailable: `spawn formula ${formulaPath} does not exist` };
  }
  return { formula: readSpawnFormula(formulaPath), formulaPath };
}

/** The budget source the filter reads — absent config = `undefined`,
 *  which the decider records as "budget unknown" and passes through. */
export function spawnBudgetSource(cfg: BrouterSpawnConfig): BudgetSource | undefined {
  const budget = cfg.budget;
  if (budget === undefined) {
    return undefined;
  }
  return {
    kind: budget.source,
    ...(budget.path === undefined ? {} : { path: budget.path }),
    ...(budget.capUsd === undefined ? {} : { capUsd: budget.capUsd }),
    ...(budget.providerCapsUsd === undefined ? {} : { providerCapsUsd: budget.providerCapsUsd }),
  };
}

/** The snapshot the decider filters on — an absent or unreadable source
 *  answers `unknown` (pass-through, journaled). */
export function spawnBudgetOf(cfg: BrouterSpawnConfig, now: number): BudgetSnapshot {
  const source = spawnBudgetSource(cfg);
  if (source === undefined) {
    return { state: 'unknown', reason: 'no budget source configured' };
  }
  try {
    return budgetSnapshot(source, now);
  } catch (err) {
    return {
      state: 'unknown',
      reason: `budget source failed — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** The capability matrix per candidate name, from the providers config.
 *  Only entries that DECLARE capabilities land; an undeclared entry is
 *  absent from the map, so the filter pends it (never rejects). */
export function spawnCandidates(
  formula: SpawnFormula,
  providers: Record<string, ProviderEntry>
): SpawnCandidate[] {
  const out: SpawnCandidate[] = [];
  const seen = new Set<string>();
  for (const list of Object.values(formula.lanes)) {
    for (const lane of list) {
      const name = laneName(lane);
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      const entry = providerAt(providers, lane.provider);
      const capabilities = entry?.capabilities;
      out.push({
        name,
        provider: lane.provider,
        ...(lane.model === undefined ? {} : { model: lane.model }),
        costWeight: lane.costWeight,
        ...(capabilities === undefined ? {} : { capabilities }),
      });
    }
  }
  return out;
}

function laneName(lane: SpawnLaneCandidate): string {
  return lane.model === undefined ? lane.provider : `${lane.provider}/${lane.model}`;
}

/** The decider — a `JudgeFacade` over the configured systemone lane
 *  entry. Absent config / unknown entry / non-call surface = undefined
 *  (fail-open). */
export function spawnDecider(
  dir: string,
  cfg: BrouterSpawnConfig,
  providers: Record<string, ProviderEntry>,
  opts: { fetch?: typeof fetch } = {}
): SpawnDecider {
  const name = cfg.provider;
  if (name === undefined) {
    return {};
  }
  const entry = providerAt(providers, name);
  if (entry === undefined) {
    return { unavailable: `providers.${name} is not configured` };
  }
  const jcfg = judgeConfig(dir).judge;
  const judge = providerJudge(name, entry, jcfg, {
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    keyField: `providers.${name}.apiKeyEnv`,
  });
  return { judge };
}

/** What the wiring can say about the decider — a judge or a reason. */
export interface SpawnDecider {
  judge?: JudgeFacade;
  unavailable?: string;
}

/** An own-key provider read — a computed provider name never walks the
 *  prototype chain (the providers parser's convention). */
function providerAt(
  providers: Record<string, ProviderEntry>,
  name: string
): ProviderEntry | undefined {
  return Object.hasOwn(providers, name) ? Reflect.get(providers, name) : undefined;
}

/** One resolved spawn ask — everything the decider needs, plus the
 *  rendering facts a caller prints. */
export interface SpawnRun {
  decision: SpawnDecision;
  mode: 'off' | 'shadow' | 'enforce';
  formulaPath?: string;
  /** the journal row landed */
  journaled: boolean;
  decisionId?: string;
  /** the capability filter's standalone verdict (the card's facts) */
  capability?: CapabilityVerdict<SpawnCandidate>;
  budget?: BudgetSnapshot;
  /** the reason the decider could not run, when it could not */
  unavailable?: string;
}

export interface SpawnAskInput {
  dir: string;
  taskDigest: string;
  needs?: readonly string[];
  /** config already loaded by the caller (the spawn path has it) */
  config: unknown;
  providers?: Record<string, ProviderEntry>;
  now?: number;
  /** test seam — a scripted judge replacing the configured lane */
  decider?: JudgeFacade;
  /** test seam — skip the journal write */
  journal?: boolean;
}

/** Run the spawn decision for one ask: formula → budget → candidates →
 *  decider → journal. Never throws for a missing piece; a malformed
 *  formula throws (config error). */
/** The table-order fallback every inert path shares — one shape, one home. */
function fallbackDecision(reason: string): SpawnDecision {
  return {
    status: 'fallback',
    to: 'table-order',
    probabilities: {},
    filtersFired: [],
    ms: 0,
    reason,
  };
}

/** The formula-missing fallback — the decision IS journaled: replay and
 *  audit history cover every spawn the router touched, formula or none.
 *  Only reached for shadow/enforce — `mode: 'off'` returns earlier. */
async function missingFormulaRun(
  input: SpawnAskInput,
  mode: Exclude<SpawnRun['mode'], 'off'>,
  loaded: { formulaPath?: string; unavailable?: string }
): Promise<SpawnRun> {
  const decision = fallbackDecision(
    `no usable spawn formula — ${loaded.unavailable ?? 'not found'}`
  );
  let journaled = false;
  let decisionId: string | undefined;
  if (input.journal !== false) {
    const row = await journalSpawnDecision({
      dir: input.dir,
      taskDigest: input.taskDigest,
      decision,
      mode,
    });
    journaled = row.recorded;
    decisionId = row.decisionId;
  }
  return {
    mode,
    ...(loaded.formulaPath === undefined ? {} : { formulaPath: loaded.formulaPath }),
    journaled,
    ...(loaded.unavailable === undefined ? {} : { unavailable: loaded.unavailable }),
    decision,
    ...(decisionId === undefined ? {} : { decisionId }),
  };
}

export async function runSpawnDecision(input: SpawnAskInput): Promise<SpawnRun> {
  const cfg = spawnConfigOf(input.config);
  const mode = cfg.mode;
  if (mode === 'off') {
    return {
      mode,
      journaled: false,
      decision: fallbackDecision('brouter.spawn.mode is off — the spawn path is untouched'),
    };
  }
  const providers = input.providers ?? {};
  const loaded = loadSpawnFormula(input.dir, cfg);
  if (loaded.formula === undefined) {
    return missingFormulaRun(input, mode, loaded);
  }
  const formula = loaded.formula;
  const now = input.now ?? Date.now();
  const budget = spawnBudgetOf(cfg, now);
  const candidates = spawnCandidates(formula, providers);
  const needs = input.needs ?? [];
  const decider = input.decider ?? spawnDecider(input.dir, cfg, providers).judge;
  const decision = await decideSpawn({
    taskDigest: input.taskDigest,
    needs,
    budget,
    candidates,
    formula,
    ...(decider === undefined ? {} : { decider }),
    dir: input.dir,
    now,
  });
  const capability = needs.length === 0 ? undefined : capabilityFilter(candidates, needs);
  let journaled = false;
  let decisionId: string | undefined;
  if (input.journal !== false) {
    const row = await journalSpawnDecision({
      dir: input.dir,
      taskDigest: input.taskDigest,
      decision,
      mode,
    });
    journaled = row.recorded;
    decisionId = row.decisionId;
  }
  return {
    mode,
    formulaPath: loaded.formulaPath,
    journaled,
    decision,
    ...(decisionId === undefined ? {} : { decisionId }),
    ...(capability === undefined ? {} : { capability }),
    budget,
  };
}

/** The decision's binding verdict for a spawn — the enforce contract
 *  (design §8, §11): the verdict binds only what the operator left
 *  unspecified, and a shadow decision never binds. */
export interface SpawnBinding {
  /** the provider to spawn through — undefined = the caller's own pick */
  provider?: string;
  model?: string;
  /** false = do not spawn at all (a voided verdict under enforce) */
  spawn: boolean;
  /** the honest reason, for rendering */
  reason?: string;
}

/** What the verdict binds. `explicit` names the fields the operator
 *  already pinned — an enforce verdict never overrides them. */
export function spawnBinding(
  decision: SpawnDecision,
  mode: 'off' | 'shadow' | 'enforce',
  explicit: { provider?: string; model?: string; profile?: string } = {}
): SpawnBinding {
  if (mode !== 'enforce') {
    return { spawn: true };
  }
  if (decision.status === 'voided') {
    return { spawn: false, reason: decision.reason ?? 'voided by the spawn decider' };
  }
  if (decision.status !== 'decided') {
    return { spawn: true, reason: 'the decider fell back — the caller’s own pick stands' };
  }
  // capacity: current means the current session absorbs the work — a
  // decided verdict is not always a spawn (design: current vs subagent
  // vs worker, and only the child capacities bind a provider/model)
  if (decision.capacity === 'current') {
    return { spawn: false, reason: 'the decider says the current session absorbs the work' };
  }
  return {
    spawn: true,
    ...(explicit.provider === undefined && decision.kind !== undefined
      ? { provider: decision.kind }
      : {}),
    ...(explicit.model === undefined && decision.model !== undefined
      ? { model: decision.model }
      : {}),
  };
}

/** The text one session line carries — the plan's `--json`/plain split
 *  stays at the command layer. */
export function spawnContextId(dir: string): string {
  return decisionContextId(dir);
}

/** Re-export for the command layer's own formula preview. */
export { parseSpawnFormulaText };

// --- the command surface ---------------------------------------------------

/** The `bro brouter spawn-decide` surface's usage — one ask, the card. */
export const SPAWN_DECIDE_USAGE = `bro brouter spawn-decide --task "<digest>" [--needs a,b] [--task-file f] [--json]

  Runs the spawn decider for one ask (mode from bro.config.json
  brouter.spawn.mode; shadow is the default posture) and prints the card.
  The journal row is written in shadow and enforce alike. --json prints
  the verdict object instead.`;

/** The resolved ask from argv — mutually exclusive --task/--task-file. */
/** The digest resolution — mutually exclusive --task/--task-file, the
 *  file read through the operator's own path. */
function digestOf(argv: string[]): string {
  const task = flagValue(argv, '--task');
  const taskFile = flagValue(argv, '--task-file');
  if (task !== undefined && taskFile !== undefined) {
    throw new Error('--task and --task-file are mutually exclusive');
  }
  const digest =
    task ??
    (taskFile === undefined
      ? undefined
      : // eslint-disable-next-line security/detect-non-literal-fs-filename -- the operator names the file on the command line
        readFileSync(taskFile, 'utf8').trim());
  if (digest === undefined || digest.trim() === '') {
    throw new Error('spawn-decide needs --task "<digest>" or --task-file <path>');
  }
  return digest.trim();
}

/** The needs list — comma-separated, empty segments dropped. */
function needsOf(argv: string[]): string[] {
  const raw = flagValue(argv, '--needs');
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(s => s !== '');
}

export function spawnDecideArgs(argv: string[]): {
  taskDigest: string;
  needs: string[];
  json: boolean;
} {
  return { taskDigest: digestOf(argv), needs: needsOf(argv), json: argv.includes('--json') };
}

/** A `--flag value` read — the last occurrence wins (argv contract).
 *  A flag occupying the FINAL argv position has no value at all:
 *  rejecting beats overwriting an earlier valid occurrence with
 *  undefined (the silent corruption the lenient read produced). */
function flagValue(argv: string[], name: string): string | undefined {
  let out: string | undefined;
  for (const [i, arg] of argv.entries()) {
    if (arg === name) {
      const next: unknown = Reflect.get(argv, i + 1);
      if (next === undefined) {
        throw new Error(`${name} needs a value — it is the final argument`);
      }
      out = next as string;
    } else if (arg.startsWith(`${name}=`)) {
      out = arg.slice(name.length + 1);
    }
  }
  return out;
}
