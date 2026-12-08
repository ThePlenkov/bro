/**
 * The spawn decider — one typed judgment over the systemone wire decides
 * the child's capacity, profile, agent kind and lane (design §1, §9).
 *
 * Order is the contract:
 *
 *  1. HARD FILTERS run first, in code — budget arithmetic and the
 *     capability matrix remove candidates before the model is asked, so
 *     the model cannot spend its way past a fact. A filtered lane stays
 *     visible in the trace with its reasons.
 *  2. ONE decide() asks the five questions. Below-threshold `capacity`
 *     or `lane` VOIDS the decision (safe default: no spawn, today's
 *     behavior). Below-threshold `agent_kind` or `profile` falls back to
 *     the chosen lane's default candidate — the model's unsure opinion
 *     cannot pick a model, but it cannot block the spawn either.
 *  3. All lanes empty → `fallback` to the table's own order, journaled.
 *
 * Fail-open at every edge: no decider, a throw, a timeout, an answer of
 * the wrong shape — the decision degrades to `fallback` (today's
 * behavior), never to a refusal to spawn.
 */
import type { DecideResult, JudgeAnswer, JudgeFacade, JudgeQuestion } from '@broject/core';
import type { FormulaQuestion } from '@broject/router-routes';
import { canonicalJson, contentHash } from '@broject/router-store';
import { consultCache, storeCacheValue } from './decision-cache.ts';
import { decisionContextId } from './context.ts';
import { type BudgetSnapshot, budgetFilter } from './spawn-budget.ts';
import { type SpawnCandidate, capabilityFilter } from './spawn-capabilities.ts';
import {
  orderedLane,
  type SpawnFormula,
  type SpawnLaneCandidate,
  type SpawnQuestionId,
} from './spawn-formula.ts';

/** The decision deadline — interactive budget (design §12). */
export const SPAWN_TIMEOUT_MS = 3000;

/** The per-question confidence bar — the judge's own default. A lane or
 *  capacity answer under it voids; a kind or profile answer under it
 *  falls back to the lane's default candidate. */
export const SPAWN_CONFIDENCE = 0.6;

/** The decision the spawn surface binds to. */
export interface SpawnDecision {
  status: 'decided' | 'voided' | 'fallback';
  capacity?: 'current' | 'subagent' | 'worker';
  profile?: string;
  kind?: string;
  model?: string;
  lane?: string;
  /** the top answer per asked question, with its probability — the
   *  journal's evidence */
  probabilities: Record<string, number>;
  /** the top answer's VALUE per asked question — the card renders these,
   *  so a voided or low-confidence decision still shows what the model
   *  actually said instead of a dash */
  topAnswers?: Record<string, string>;
  /** every filter that removed or degraded a candidate, as facts */
  filtersFired: string[];
  /** the resolved model id the decision model answered as */
  modelId?: string;
  /** wall time the model call took, ms */
  ms: number;
  /** why the decision did not decide — the honest line */
  reason?: string;
  /** the fallback's target — today's table order (never a refusal) */
  to?: 'table-order';
  /** candidates the filters removed, with reasons (kept for the card) */
  filtered?: Array<{ name: string; reason: string }>;
  /** candidates whose matrix could not prove a need */
  pending?: string[];
}

export interface SpawnDecideInput {
  /** the task text the model reads — a digest, not the full prompt */
  taskDigest: string;
  /** the task's declared integration needs */
  needs: readonly string[];
  /** the budget facts at decide time */
  budget: BudgetSnapshot;
  /** the provider candidates in play (lane candidates are resolved by
   *  the formula; this is the capability matrix's input) */
  candidates: readonly SpawnCandidate[];
  formula: SpawnFormula;
  /** the decision model — absent = fail-open to the table order */
  decider?: JudgeFacade;
  /** the project dir the cache + journal namespace — absent = no cache */
  dir?: string;
  /** test seam — the wall clock the cache TTL reads */
  now?: number;
  /** the digest-keyed cache (default on when `dir` is supplied) */
  cache?: 'digest' | 'off';
  /** test seam — the decision deadline (default SPAWN_TIMEOUT_MS) */
  timeoutMs?: number;
  /** test seam — reuse a cache consult across a call, bypassing the store */
  cacheStore?: SpawnCacheStore;
}

/** The cache seam — production rides decision-cache's store; tests can
 *  inject a map-backed store. */
export interface SpawnCacheStore {
  get(keyHash: string): { valueJson: string } | undefined;
  set(keyHash: string, keyJson: string, contextId: string, valueJson: string): Promise<boolean>;
}

/** The lane candidate as a filter input — its name is provider/model. */
function candidateFor(lane: SpawnLaneCandidate): SpawnCandidate {
  return {
    name: lane.model === undefined ? lane.provider : `${lane.provider}/${lane.model}`,
    provider: lane.provider,
    ...(lane.model === undefined ? {} : { model: lane.model }),
    costWeight: lane.costWeight,
  };
}

/** The capability matrix per candidate name, from the providers config
 *  the caller supplies. A candidate with no entry stays undeclared. */
function matrixFor(
  candidates: readonly SpawnCandidate[]
): (lane: SpawnLaneCandidate) => SpawnCandidate {
  const byName = new Map(candidates.map(c => [c.name, c]));
  return lane => {
    const declared = byName.get(candidateFor(lane).name);
    return declared ?? candidateFor(lane);
  };
}

/** The wire question for one formula question — the options come from
 *  the formula, or from the live candidate set when the formula left
 *  them open (agent_kind). */
function wireQuestion(
  id: SpawnQuestionId,
  formula: SpawnFormula,
  kindOptions: string[]
): JudgeQuestion {
  const q: FormulaQuestion = Reflect.get(formula.questions, id);
  const instructions = q.instructions ?? defaultInstructions(id);
  if (q.type === 'bool') {
    return { type: 'noul', instructions };
  }
  if (q.type === 'score') {
    return { type: 'score', instructions, criteria: [...q.levels] };
  }
  const options = q.options.length > 0 ? q.options : kindOptions;
  const criteria: Record<string, null> = {};
  for (const option of options) {
    Object.defineProperty(criteria, option, {
      value: null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { type: 'choice', instructions, criteria };
}

function defaultInstructions(id: SpawnQuestionId): string {
  switch (id) {
    case 'isolate_worthwhile':
      return 'Would isolating this task in its own session pay for the setup? Answer yes or no.';
    case 'capacity':
      return 'Which capacity should run this task: the current session, a subagent, or a worker?';
    case 'profile':
      return 'Which work profile fits this task?';
    case 'agent_kind':
      return 'Which agent kind should run this task — one of the offered candidates?';
    default:
      return 'Which lane fits this task — the cheap base lane or the smart lane?';
  }
}

/** The questions the decider asks — in the design's order, every one of
 *  the five. */
export function spawnQuestions(
  formula: SpawnFormula,
  kindOptions: string[]
): Record<string, JudgeQuestion> {
  const out: Record<string, JudgeQuestion> = {};
  const ids: SpawnQuestionId[] = [
    'isolate_worthwhile',
    'capacity',
    'profile',
    'agent_kind',
    'lane',
  ];
  for (const id of ids) {
    Object.defineProperty(out, id, {
      value: wireQuestion(id, formula, kindOptions),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** One answer's top value + probability — undefined when the answer's
 *  shape does not match its question (drift reads as no answer). */
function topChoice(
  answer: JudgeAnswer | undefined
): { value: string; probability: number } | undefined {
  if (answer === undefined || answer.type !== 'choice') {
    return undefined;
  }
  const probability = Object.hasOwn(answer.probabilities, answer.choice)
    ? answer.probabilities[answer.choice]
    : undefined;
  return { value: answer.choice, probability: typeof probability === 'number' ? probability : 0 };
}

const CAPACITIES = new Set(['current', 'subagent', 'worker']);

function capacityOf(answer: JudgeAnswer | undefined): SpawnDecision['capacity'] | undefined {
  const top = topChoice(answer);
  return top !== undefined && CAPACITIES.has(top.value)
    ? (top.value as SpawnDecision['capacity'])
    : undefined;
}

/** An own-key lane write — a '__proto__' lane name can never reach the
 *  prototype setter (the providers parser's convention). An EMPTY list
 *  is never written: the design's "an emptied lane falls to the next
 *  lane" only holds when emptied lanes are absent from the record —
 *  a present-but-empty lane would stay selectable and void a confident
 *  answer that the next-lane fallback should have absorbed. */
function putLane(
  lanes: Record<string, SpawnLaneCandidate[]>,
  name: string,
  list: SpawnLaneCandidate[]
): void {
  if (list.length === 0) return;
  Object.defineProperty(lanes, name, {
    value: list,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** The hard-filter pass over every lane — the surviving lanes and the
 *  facts that removed the rest. A lane whose every candidate fell is
 *  removed (the design's "an emptied lane falls to the next lane"). */
interface FilteredLanes {
  lanes: Record<string, SpawnLaneCandidate[]>;
  fired: string[];
  filtered: Array<{ name: string; reason: string }>;
  pending: string[];
}

function applyFilters(
  formula: SpawnFormula,
  candidates: readonly SpawnCandidate[],
  budget: BudgetSnapshot,
  needs: readonly string[]
): FilteredLanes {
  const matrix = matrixFor(candidates);
  const acc = {
    fired: [] as string[],
    filtered: [] as Array<{ name: string; reason: string }>,
    pending: [] as string[],
  };
  const lanes: Record<string, SpawnLaneCandidate[]> = {};
  for (const [laneName, list] of Object.entries(formula.lanes)) {
    const kept = budgetPass(formula, orderedLane(list), budget, acc);
    const surviving = capabilityPass(formula, kept, matrix, needs, acc);
    putLane(lanes, laneName, surviving);
  }
  return { lanes, ...acc };
}

/** The budget-filter leg over one lane's candidates — survivors returned,
 *  rejections and advisory reasons accumulated into the facts. */
function budgetPass(
  formula: SpawnFormula,
  ordered: SpawnLaneCandidate[],
  budget: BudgetSnapshot,
  acc: { fired: string[]; filtered: Array<{ name: string; reason: string }> }
): SpawnLaneCandidate[] {
  if (!formula.filters.budget) return ordered;
  return ordered.filter(laneCandidate => {
    const verdict = budgetFilter(budget, laneCandidate.provider);
    if (!verdict.pass) {
      acc.fired.push(`${laneCandidate.provider}: ${verdict.reason ?? 'over budget'}`);
      acc.filtered.push({
        name: candidateFor(laneCandidate).name,
        reason: verdict.reason ?? 'over budget',
      });
      return false;
    }
    if (verdict.reason !== undefined) {
      acc.fired.push(`${laneCandidate.provider}: ${verdict.reason}`);
    }
    return true;
  });
}

/** The capability-filter leg over one lane's survivors — the rejected
 *  drop out of the lane, the pending and the facts accumulate. */
function capabilityPass(
  formula: SpawnFormula,
  kept: SpawnLaneCandidate[],
  matrix: ReturnType<typeof matrixFor>,
  needs: readonly string[],
  acc: { fired: string[]; filtered: Array<{ name: string; reason: string }>; pending: string[] }
): SpawnLaneCandidate[] {
  if (!formula.filters.capability || needs.length === 0) return kept;
  const capability = capabilityFilter(kept.map(matrix), needs);
  const rejected = new Set(capability.rejected.map(r => r.name));
  acc.filtered.push(...capability.rejected);
  acc.fired.push(...capability.rejected.map(r => `${r.name}: ${r.reason}`));
  acc.pending.push(...capability.pending);
  return kept.filter(c => !rejected.has(candidateFor(c).name));
}

/** A lane by cost order — the first lane with any candidate: the
 *  table-order default when the model says nothing trustworthy. */
function cheapestLane(lanes: Record<string, SpawnLaneCandidate[]>): string | undefined {
  let best: string | undefined;
  let bestWeight = Number.POSITIVE_INFINITY;
  for (const [name, list] of Object.entries(lanes)) {
    // a lane record never holds an empty list (applyFilters drops them),
    // but a stray empty one just contributes nothing
    const head = list.at(0);
    if (head !== undefined && head.costWeight < bestWeight) {
      best = name;
      bestWeight = head.costWeight;
    }
  }
  return best;
}

/** The top candidate of a lane — the below-threshold kind fallback. */
function defaultCandidate(lane: SpawnLaneCandidate[] | undefined): SpawnLaneCandidate | undefined {
  return lane === undefined ? undefined : lane[0];
}

/** The lane the trace names when the formula left no lane option open —
 *  the cost order the design calls "next lane by cost order". */
type LaneVerdict =
  | { trusted: true; lane: string; probability: number }
  | { trusted: false; probability: number };

function laneAnswer(
  answer: JudgeAnswer | undefined,
  lanes: Record<string, SpawnLaneCandidate[]>
): LaneVerdict {
  const top = topChoice(answer);
  if (top === undefined) {
    return { trusted: false, probability: 0 };
  }
  if (top.probability < SPAWN_CONFIDENCE) {
    return { trusted: false, probability: top.probability };
  }
  if (Object.hasOwn(lanes, top.value)) {
    return { lane: top.value, trusted: true, probability: top.probability };
  }
  // the model named a lane the filters emptied — design §9: fall to the
  // next lane by cost order rather than voiding a confident answer
  const next = cheapestLane(lanes);
  return next === undefined
    ? { trusted: false, probability: top.probability }
    : { trusted: true, lane: next, probability: top.probability };
}

/** The decision — filters, then one model call, then the combine rules. */
export async function decideSpawn(input: SpawnDecideInput): Promise<SpawnDecision> {
  const { formula, budget, needs, candidates, decider } = input;
  const filtered = applyFilters(formula, candidates, budget, needs);
  if (!Object.values(filtered.lanes).some(list => list.length > 0)) {
    return {
      status: 'fallback',
      to: 'table-order',
      probabilities: {},
      filtersFired: filtered.fired,
      filtered: filtered.filtered,
      pending: filtered.pending,
      ms: 0,
      reason: 'every lane emptied by the hard filters — the table order stands',
    };
  }
  if (decider === undefined) {
    return {
      status: 'fallback',
      to: 'table-order',
      probabilities: {},
      filtersFired: filtered.fired,
      filtered: filtered.filtered,
      pending: filtered.pending,
      ms: 0,
      reason: 'no decision model configured — the table order stands',
    };
  }
  const kindOptions = uniqueProviders(filtered.lanes);
  const questions = spawnQuestions(formula, kindOptions);
  const state = spawnState(input, formula, filtered);
  const started = Date.now();
  const cache = await spawnCache(input, state);
  if (cache?.hit !== undefined) {
    return combine({ res: cache.hit, formula, filtered, started });
  }
  let res: DecideResult;
  try {
    res = await askWithin(decider, state, questions, input.timeoutMs ?? SPAWN_TIMEOUT_MS);
  } catch (err) {
    return {
      status: 'fallback',
      to: 'table-order',
      probabilities: {},
      filtersFired: filtered.fired,
      filtered: filtered.filtered,
      pending: filtered.pending,
      ms: Date.now() - started,
      reason: `the decision model could not answer — ${
        err instanceof Error ? err.message : String(err)
      }; the table order stands`,
    };
  }
  await cache?.store(res);
  return combine({ res, formula, filtered, started });
}

/** The provider names a kind choice offers — the surviving candidates,
 *  in cost order, deduped. */
function uniqueProviders(lanes: Record<string, SpawnLaneCandidate[]>): string[] {
  const out: string[] = [];
  for (const list of Object.values(lanes)) {
    for (const c of list) {
      if (!out.includes(c.provider)) {
        out.push(c.provider);
      }
    }
  }
  return out;
}

/** The model's state — the digest, the facts, and the rubric prose. */
function spawnState(
  input: SpawnDecideInput,
  formula: SpawnFormula,
  filtered: FilteredLanes
): Record<string, unknown> {
  return {
    task: input.taskDigest,
    needs: [...input.needs],
    rubric: formula.prose,
    ...(input.budget.state === 'ok'
      ? {
          budget: {
            spentUsd: input.budget.spentUsd,
            capUsd: input.budget.capUsd,
            daysLeft: Math.round(input.budget.daysLeft * 10) / 10,
            burnPerDayUsd: Math.round(input.budget.burnPerDayUsd * 100) / 100,
          },
        }
      : { budget: 'unknown' }),
    lanes: Object.fromEntries(
      Object.entries(filtered.lanes).map(([name, list]) => [
        name,
        list.map(c => ({ provider: c.provider, model: c.model ?? null })),
      ])
    ),
  };
}

/** The top answer's probability, whatever the answer's shape. */
function probabilityOf(answer: JudgeAnswer): number | undefined {
  if (answer.type === 'choice') {
    return Object.hasOwn(answer.probabilities, answer.choice)
      ? answer.probabilities[answer.choice]
      : undefined;
  }
  if (answer.type === 'score') {
    return Object.hasOwn(answer.probabilities, String(answer.score))
      ? answer.probabilities[String(answer.score)]
      : undefined;
  }
  return Number.isFinite(answer.noul) ? Math.max(answer.noul, 1 - answer.noul) : undefined;
}

/** The combine rules — the second half of the contract. */
function combine(input: {
  res: DecideResult;
  formula: SpawnFormula;
  filtered: FilteredLanes;
  started: number;
}): SpawnDecision {
  const { res, formula, filtered, started } = input;
  const answers = res.answers;
  const probabilities: Record<string, number> = {};
  for (const [id, answer] of Object.entries(answers)) {
    const p = probabilityOf(answer);
    if (p !== undefined) {
      Object.defineProperty(probabilities, id, {
        value: p,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  const topAnswers: Record<string, string> = {};
  for (const [id, answer] of Object.entries(answers)) {
    const top = topChoice(answer);
    if (top !== undefined) {
      Object.defineProperty(topAnswers, id, {
        value: top.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  const base = {
    probabilities,
    topAnswers,
    filtersFired: filtered.fired,
    filtered: filtered.filtered,
    pending: filtered.pending,
    modelId: res.model,
    ms: Date.now() - started,
  };
  const capacity = capacityOf(answers['capacity']);
  if (capacity === undefined || (probabilities['capacity'] ?? 0) < SPAWN_CONFIDENCE) {
    return {
      ...base,
      status: 'voided',
      reason: 'capacity below the confidence bar — no spawn',
    };
  }
  if (capacity === 'current') {
    return { ...base, status: 'decided', capacity };
  }
  const lane = laneAnswer(answers['lane'], filtered.lanes);
  if (!lane.trusted) {
    return {
      ...base,
      status: 'voided',
      capacity,
      reason: 'lane below the confidence bar — no spawn',
    };
  }
  const list = filtered.lanes[lane.lane] ?? [];
  const chosen =
    kindAnswer(answers['agent_kind'], list, probabilities['agent_kind']) ?? defaultCandidate(list);
  const profile = profileAnswer(answers['profile'], formula, probabilities['profile']);
  if (chosen === undefined) {
    return {
      ...base,
      status: 'fallback',
      to: 'table-order',
      capacity,
      lane: lane.lane,
      reason: `lane "${lane.lane}" has no surviving candidate — the table order stands`,
    };
  }
  return {
    ...base,
    status: 'decided',
    capacity,
    lane: lane.lane,
    kind: chosen.provider,
    ...(chosen.model === undefined ? {} : { model: chosen.model }),
    ...(profile === undefined ? {} : { profile }),
  };
}

/** One decide() under the deadline — a model that outlives the budget
 *  stops counting, it never stalls the spawn (fail-open). */
async function askWithin(
  decider: JudgeFacade,
  state: Record<string, unknown>,
  questions: Record<string, JudgeQuestion>,
  timeoutMs: number
): Promise<DecideResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out after ${timeoutMs}ms`)),
      Math.max(timeoutMs, 1)
    );
  });
  try {
    return await Promise.race([decider.decide(state, questions), expired]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** The digest-keyed cache's live half — the key is the ask's identity
 *  (digest + needs + formula bytes + the offered lane candidates), so an
 *  answer is only replayed for the same QUESTION. Only the ANSWERS are
 *  cached; the filters re-run every time (budget moves). */
interface SpawnCacheHandle {
  hit?: DecideResult;
  store(res: DecideResult): Promise<void>;
}

const CACHE_TTL_MS = 24 * 3_600_000;

async function spawnCache(
  input: SpawnDecideInput,
  state: Record<string, unknown>
): Promise<SpawnCacheHandle | undefined> {
  if (input.cache === 'off') {
    return undefined;
  }
  if (input.cacheStore !== undefined) {
    return injectedCache(input.cacheStore, state);
  }
  const dir = input.dir;
  if (dir === undefined) {
    return undefined;
  }
  return storeCache(dir, state);
}

/** The test seam — a map-backed store with the same semantics. */
async function injectedCache(
  store: SpawnCacheStore,
  state: Record<string, unknown>
): Promise<SpawnCacheHandle> {
  const keyJson = canonicalJson({ v: 1, kind: 'spawn-answers', ask: state });
  const keyHash = contentHash(keyJson);
  const entry = store.get(keyHash);
  return {
    ...(entry === undefined ? {} : { hit: decodeAnswers(entry.valueJson) }),
    store: async res => {
      await store.set(keyHash, keyJson, 'test', JSON.stringify({ answers: res }));
    },
  };
}

/** The cached answers, shape-validated — a malformed or hostile cache row
 *  is a miss, never a crash out of combine. Every answer must be a
 *  plain object carrying its string type; anything less is dropped wholesale
 *  (a half-valid answer set would decide on partial evidence). */
function decodeAnswers(valueJson: string): DecideResult | undefined {
  try {
    const parsed: unknown = JSON.parse(valueJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    // the cached shape is { answers: DecideResult } — validate one level
    // down: the result's own answers map, every entry a typed answer object
    const res = (parsed as Record<string, unknown>).answers;
    if (typeof res !== 'object' || res === null || Array.isArray(res)) return undefined;
    const inner = (res as Record<string, unknown>).answers;
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) return undefined;
    const valid = Object.values(inner as Record<string, unknown>).every(
      v =>
        typeof v === 'object' &&
        v !== null &&
        typeof (v as Record<string, unknown>).type === 'string'
    );
    if (!valid) return undefined;
    return res as DecideResult;
  } catch {
    return undefined;
  }
}

/** The production store — decision-cache's own consult/write pair. A
 *  store that cannot answer is a miss, never a spawn failure. */
async function storeCache(
  dir: string,
  state: Record<string, unknown>
): Promise<SpawnCacheHandle | undefined> {
  const keyJson = canonicalJson({ v: 1, kind: 'spawn-answers', ask: state });
  const keyHash = contentHash(keyJson);
  const contextId = decisionContextId(dir);
  const consult = await consultCache(keyHash);
  const hit = consult?.hit === undefined ? undefined : decodeAnswers(consult.hit.valueJson);
  return {
    ...(hit === undefined ? {} : { hit }),
    store: async res => {
      if (consult === undefined) {
        return;
      }
      await storeCacheValue(
        { keyHash, keyJson, contextId },
        { generation: consult.generation },
        { kind: 'answers', res, t3: false },
        CACHE_TTL_MS
      );
    },
  };
}

/** A trusted kind answer resolves to the lane candidate whose provider
 *  it names; below the bar (or naming nothing) the lane's default
 *  candidate stands. */
function kindAnswer(
  answer: JudgeAnswer | undefined,
  lane: SpawnLaneCandidate[],
  probability: number | undefined
): SpawnLaneCandidate | undefined {
  if (probability !== undefined && probability < SPAWN_CONFIDENCE) {
    return undefined;
  }
  const top = topChoice(answer);
  if (top === undefined) {
    return undefined;
  }
  return lane.find(c => c.provider === top.value) ?? lane.find(c => c.model === top.value);
}

/** The profile — advisory metadata; an untrusted answer stays absent. */
function profileAnswer(
  answer: JudgeAnswer | undefined,
  formula: SpawnFormula,
  probability: number | undefined
): string | undefined {
  const q = formula.questions.profile;
  const top = topChoice(answer);
  if (top === undefined || probability === undefined || probability < SPAWN_CONFIDENCE) {
    return undefined;
  }
  if (q.type === 'choice' && q.options.length > 0 && !q.options.includes(top.value)) {
    return undefined;
  }
  return top.value;
}
