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
  SpawnFormulaError,
  type SpawnCandidate,
  type SpawnDecision,
  type SpawnFormula,
  type SpawnLaneCandidate,
} from '@broject/brouter';
import {
  cliCommandModel,
  requireProviderSurface,
  type BrouterSpawnConfig,
  type JudgeFacade,
  type ProviderEntry,
} from '@broject/core';
import { judgeConfig, providerJudge } from '@broject/judge';
import { redactSecrets } from '@broject/router-store';
import { SPAWN_FORMULA } from '../skills-data.ts';

/** The shipped formula's default location, repo-relative. */
export const DEFAULT_SPAWN_FORMULA = 'docs/brouter-spawn.formula.md';
type SpawnMode = BrouterSpawnConfig['mode'];

/** Free text is bounded/redacted before it reaches the judge, and its
 * persistent cache/journal identity is computed separately downstream. */
export function boundedSpawnTask(text: string): string {
  return redactSecrets(text.slice(0, 8_000));
}

/** The resolved spawn posture: mode plus the decider input it implies. */
export interface SpawnPlan {
  mode: SpawnMode;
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
 *  malformed file THROWS (the operator's config error) — shadow mode
 *  callers catch it and take the fallback; enforce must surface it.
 *  When the operator left the path at its default and the target repo
 *  ships no copy, the installed package's embedded formula answers. */
export function loadSpawnFormula(
  dir: string,
  cfg: BrouterSpawnConfig
): { formula?: SpawnFormula; formulaPath: string; unavailable?: string } {
  const formulaPath = spawnFormulaPath(dir, cfg);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is the operator's configured formula location
  if (!existsSync(formulaPath)) {
    if (cfg.formula === undefined && SPAWN_FORMULA !== '') {
      return {
        formula: parseSpawnFormulaText(SPAWN_FORMULA, DEFAULT_SPAWN_FORMULA),
        formulaPath,
      };
    }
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

function candidateModel(entry: ProviderEntry, candidate: SpawnLaneCandidate): string | undefined {
  if (entry.type !== 'cli') return candidate.model ?? entry.model;
  return cliCommandModel(
    entry.command,
    entry.model,
    candidate.model,
    model => new Error(`CLI command cannot honor model "${model}" without {model}`),
    () => new Error('CLI command uses {model} with no model selected')
  ).model;
}

function resolveCandidates(formula: SpawnFormula, providers: Record<string, ProviderEntry>) {
  const matrix = new Map<string, SpawnCandidate>();
  const rejected = new Map<string, string>();
  const lanes = Object.fromEntries(
    Object.entries(formula.lanes).map(([name, list]) => [
      name,
      list.flatMap(candidate => resolveCandidate(candidate, { providers, matrix, rejected })),
    ])
  );
  return {
    formula: { ...formula, lanes },
    candidates: [...matrix.values()],
    unavailableCandidates: [...rejected].map(([name, reason]) => ({ name, reason })),
  };
}

interface CandidateRegistry {
  providers: Record<string, ProviderEntry>;
  matrix: Map<string, SpawnCandidate>;
  rejected: Map<string, string>;
}

function resolveCandidate(
  candidate: SpawnLaneCandidate,
  registry: CandidateRegistry
): SpawnLaneCandidate[] {
  try {
    const entry = requireProviderSurface(registry.providers, candidate.provider, 'spawn');
    const model = candidateModel(entry, candidate);
    const resolved = { ...candidate, ...(model === undefined ? {} : { model }) };
    const name = laneName(resolved);
    registry.matrix.set(name, {
      ...resolved,
      name,
      ...(entry.capabilities === undefined ? {} : { capabilities: entry.capabilities }),
    });
    return [resolved];
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    registry.rejected.set(laneName(candidate), error.message);
    return [];
  }
}

export function spawnCandidates(
  formula: SpawnFormula,
  providers: Record<string, ProviderEntry>
): SpawnCandidate[] {
  return resolveCandidates(formula, providers).candidates;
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
  try {
    const judge = providerJudge(name, entry, jcfg, {
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
      keyField: `providers.${name}.apiKeyEnv`,
    });
    return { judge };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { unavailable: `spawn judge providers.${name} is unavailable: ${error.message}` };
  }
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
  mode: SpawnMode;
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

type EnabledMode = Exclude<SpawnMode, 'off'>;
interface AskContext {
  input: SpawnAskInput;
  cfg: BrouterSpawnConfig;
  mode: EnabledMode;
  providers: Record<string, ProviderEntry>;
  now: number;
  needs: readonly string[];
}

async function finishRun(
  ctx: AskContext,
  run: Omit<SpawnRun, 'mode' | 'journaled' | 'decisionId'>
): Promise<SpawnRun> {
  const { input, mode, needs } = ctx;
  if (input.journal === false) return { ...run, mode, journaled: false };
  const row = await journalSpawnDecision({
    dir: input.dir,
    taskDigest: input.taskDigest,
    needs,
    decision: run.decision,
    mode,
  });
  return { ...run, mode, journaled: row.recorded, decisionId: row.decisionId };
}

async function loadedRun(
  ctx: AskContext,
  loaded: { formula: SpawnFormula; formulaPath: string }
): Promise<SpawnRun> {
  const { input, cfg, providers, now, needs } = ctx;
  const budget = spawnBudgetOf(cfg, now);
  const resolved = resolveCandidates(loaded.formula, providers);
  const judge =
    input.decider === undefined
      ? spawnDecider(input.dir, cfg, providers)
      : { judge: input.decider };
  const { unavailable } = judge;
  const decision = await decideSpawn({
    ...resolved,
    taskDigest: input.taskDigest,
    needs,
    budget,
    dir: input.dir,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(judge.judge === undefined ? {} : { decider: judge.judge }),
    ...(unavailable === undefined ? {} : { judgeUnavailable: unavailable }),
  });
  return finishRun(ctx, {
    decision,
    budget,
    formulaPath: loaded.formulaPath,
    ...(needs.length === 0 ? {} : { capability: capabilityFilter(resolved.candidates, needs) }),
    ...(unavailable === undefined ? {} : { unavailable }),
  });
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
  const ctx: AskContext = {
    input,
    cfg,
    mode,
    providers: input.providers ?? {},
    now: input.now ?? Date.now(),
    needs: input.needs ?? [],
  };
  let loaded: ReturnType<typeof loadSpawnFormula>;
  try {
    loaded = loadSpawnFormula(input.dir, cfg);
  } catch (err) {
    // shadow is advisory — a malformed operator formula degrades to the
    // journaled fallback there; enforce must surface the config error
    if (mode !== 'shadow' || !(err instanceof SpawnFormulaError)) {
      throw err;
    }
    loaded = {
      formulaPath: spawnFormulaPath(input.dir, cfg),
      unavailable: `spawn formula malformed — ${err.message}`,
    };
  }
  if (loaded.formula === undefined) {
    return finishRun(ctx, {
      formulaPath: loaded.formulaPath,
      ...(loaded.unavailable === undefined ? {} : { unavailable: loaded.unavailable }),
      decision: fallbackDecision(`no usable spawn formula — ${loaded.unavailable ?? 'not found'}`),
    });
  }
  return loadedRun(ctx, { formula: loaded.formula, formulaPath: loaded.formulaPath });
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
  mode: SpawnMode,
  explicit: { provider?: string; model?: string; profile?: string; class?: string } = {}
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
  // A model-only pin can select its own provider through the existing
  // resolver. A class pin owns both fields. Neither is half a verdict.
  if (explicit.class !== undefined || explicit.model !== undefined) return { spawn: true };
  if (
    decision.kind === undefined ||
    (explicit.provider !== undefined && explicit.provider !== decision.kind)
  ) {
    return { spawn: true };
  }
  return {
    spawn: true,
    ...(explicit.provider === undefined ? { provider: decision.kind } : {}),
    ...(decision.model === undefined ? {} : { model: decision.model }),
  };
}

/** The text one session line carries — the plan's `--json`/plain split
 *  stays at the command layer. */
export function spawnContextId(dir: string): string {
  return decisionContextId(dir);
}

/** Re-export for the command layer's own formula preview. */
export { parseSpawnFormulaText } from '@broject/brouter';

// --- the command surface ---------------------------------------------------

/** The spawn-decide surface's usage — one ask, the card. */
export const SPAWN_DECIDE_USAGE = `bro router spawn-decide (--task "<digest>" | --task-file f) [--needs a,b] [--json]

  Runs the spawn decider for one ask (mode from bro.config.json
  brouter.spawn.mode; off by default) and prints the card.
  The journal row is written in shadow and enforce alike. --json prints
  the verdict object instead.`;

const VALUE_FLAGS = ['--task', '--task-file', '--needs'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];
type Values = ReadonlyMap<ValueFlag, string>;

/** Read the task through the operator's own path. */
function digestOf(values: Values): string {
  const task = values.get('--task');
  const taskFile = values.get('--task-file');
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
function needsOf(values: Values): string[] {
  const raw = values.get('--needs');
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
  const { values, json } = parseFlags(argv);
  // the operator's task text is bounded and redacted at the parse seam —
  // the same contract the delegate and convoy ask paths apply before the
  // text can reach the judge or a retention-enabled journal row
  return { taskDigest: boundedSpawnTask(digestOf(values)), needs: needsOf(values), json };
}

/** Values are read once and the last occurrence wins. */
function parseFlags(argv: readonly string[]): { values: Values; json: boolean } {
  const values = new Map<ValueFlag, string>();
  // eslint-disable-next-line security/detect-object-injection -- argv is the CLI's own argument vector; the flags read from it are the closed VALUE_FLAGS list
  const args = argv[Symbol.iterator]();
  let json = false;
  for (const arg of args) {
    if (arg === '--json') json = true;
    const name = VALUE_FLAGS.find(flag => arg === flag || arg.startsWith(`${flag}=`));
    if (name === undefined) continue;
    const value = arg === name ? args.next().value : arg.slice(name.length + 1);
    if (value === undefined) throw new Error(`${name} needs a value — it is the final argument`);
    values.set(name, value);
  }
  return { values, json };
}
