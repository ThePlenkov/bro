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
import type { DecideResult, JudgeFacade, JudgeQuestion } from '@broject/core';
import type { FormulaQuestion } from '@broject/router-routes';
import { decodeSpawnResult, topAnswer } from './spawn-answers.ts';
import { type BudgetSnapshot, budgetFilter } from './spawn-budget.ts';
import { spawnCache, type SpawnCacheStore } from './spawn-cache.ts';
import { type SpawnCandidate, capabilityFilter } from './spawn-capabilities.ts';
import {
  orderedLane,
  type SpawnFormula,
  type SpawnLaneCandidate,
  type SpawnQuestionId,
} from './spawn-formula.ts';

export type { SpawnCacheStore } from './spawn-cache.ts';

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
  /** Formula entries the caller could not bind to a live provider/model. */
  unavailableCandidates?: SpawnDecision['filtered'];
  /** If the configured decision provider cannot be constructed. */
  judgeUnavailable?: string;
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
  const options = id === 'agent_kind' ? kindOptions : q.options;
  return {
    type: 'choice',
    instructions,
    criteria: Object.fromEntries(options.map(option => [option, null])),
  };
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

/** Ask in formula order. If explicit kind choices had no survivors, omit
 * the optional question rather than sending an empty choice to the judge. */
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
    if (id === 'agent_kind' && kindOptions.length === 0) continue;
    Object.defineProperty(out, id, {
      value: wireQuestion(id, formula, kindOptions),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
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
interface FilterEvidence {
  fired: string[];
  filtered: Array<{ name: string; reason: string }>;
  pending: string[];
}

interface FilteredLanes extends FilterEvidence {
  lanes: Record<string, SpawnLaneCandidate[]>;
}

function applyFilters({
  formula,
  candidates,
  budget,
  needs,
  unavailableCandidates = [],
}: SpawnDecideInput): FilteredLanes {
  const matrix = matrixFor(candidates);
  const acc: FilterEvidence = {
    fired: unavailableCandidates.map(({ name, reason }) => `${name}: ${reason}`),
    filtered: [...unavailableCandidates],
    pending: [],
  };
  const capability = { matrix, needs, acc, enabled: formula.filters.capability };
  const lanes: Record<string, SpawnLaneCandidate[]> = {};
  for (const [laneName, list] of Object.entries(formula.lanes)) {
    const kept = budgetPass(formula, orderedLane(list), budget, acc);
    const surviving = capabilityPass(kept, capability);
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
  acc: FilterEvidence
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
interface CapabilityContext {
  matrix: ReturnType<typeof matrixFor>;
  needs: readonly string[];
  acc: FilterEvidence;
  enabled: boolean;
}

function capabilityPass(kept: SpawnLaneCandidate[], ctx: CapabilityContext): SpawnLaneCandidate[] {
  const { matrix, needs, acc } = ctx;
  if (!ctx.enabled || needs.length === 0) return kept;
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

function filterEvidence({ fired, filtered, pending }: FilterEvidence) {
  return { filtersFired: fired, filtered, pending };
}

function fallback(filtered: FilterEvidence, reason: string, ms = 0): SpawnDecision {
  return {
    ...filterEvidence(filtered),
    status: 'fallback',
    to: 'table-order',
    probabilities: {},
    ms,
    reason,
  };
}

/** The decision — filters, then one model call, then the combine rules. */
export async function decideSpawn(input: SpawnDecideInput): Promise<SpawnDecision> {
  const { formula, decider } = input;
  const filtered = applyFilters(input);
  if (Object.keys(filtered.lanes).length === 0) {
    return fallback(filtered, 'every lane emptied by the hard filters — the table order stands');
  }
  if (decider === undefined) {
    return fallback(
      filtered,
      `${input.judgeUnavailable ?? 'no decision model configured'} — the table order stands`
    );
  }
  const started = Date.now();
  const questions = spawnQuestions(formula, offeredKinds(formula, filtered.lanes));
  const facts = spawnFacts(input, filtered);
  const ask = { task: input.taskDigest, questions, facts };
  try {
    const res = await loadAnswers(input, decider, ask);
    return combine(res, filtered, Date.now() - started);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return fallback(
      filtered,
      `the decision model could not answer — ${reason}; the table order stands`,
      Date.now() - started
    );
  }
}

async function loadAnswers(
  input: SpawnDecideInput,
  decider: JudgeFacade,
  ask: {
    task: string;
    questions: Record<string, JudgeQuestion>;
    facts: ReturnType<typeof spawnFacts>;
  }
): Promise<DecideResult> {
  const cache = await spawnCache(input, ask);
  if (cache?.hit !== undefined) return cache.hit;
  const state = { task: ask.task, ...ask.facts.state };
  const raw = await askWithin(decider, state, ask.questions, input.timeoutMs ?? SPAWN_TIMEOUT_MS);
  const decoded = decodeSpawnResult(raw, ask.questions);
  if ('problem' in decoded) throw new Error(`invalid ${decoded.problem} answer`);
  await cache?.store(decoded.result);
  return decoded.result;
}

/** Bare provider options in existing formulas are allowlist selectors,
 * not ambiguous wire choices. Each offered choice is a concrete identity. */
function offeredKinds(formula: SpawnFormula, lanes: FilteredLanes['lanes']): string[] {
  const question = formula.questions.agent_kind;
  const allow = new Set(question.type === 'choice' ? question.options : []);
  const names = Object.values(lanes)
    .flat()
    .flatMap(candidate => {
      const { name, provider } = candidateFor(candidate);
      return allow.size === 0 || allow.has(name) || allow.has(provider) ? [name] : [];
    });
  return [...new Set(names)];
}

/** Facts whose changes invalidate cache reuse, even if they leave the
 * same visible candidates or round to the same judge budget summary. */
function spawnFacts(input: SpawnDecideInput, filtered: FilteredLanes) {
  const state = {
    needs: [...input.needs],
    rubric: input.formula.prose,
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
  const { budget } = input;
  const sourceFacts =
    budget.state === 'ok'
      ? {
          source: budget.source,
          scope: budget.scope,
          period: budget.period,
          byProvider: budget.byProvider,
          providerCapsUsd: budget.providerCapsUsd,
        }
      : budget;
  return {
    state,
    sourceFacts,
    version: input.formula.version,
    filters: input.formula.filters,
    laneOrder: Object.keys(filtered.lanes),
    filtered,
  };
}

function answerEvidence(res: DecideResult) {
  const tops = Object.entries(res.answers).flatMap(([id, answer]) => {
    const top = topAnswer(answer);
    return top === undefined ? [] : ([[id, top]] as const);
  });
  return {
    probabilities: Object.fromEntries(tops.map(([id, top]) => [id, top.probability])),
    topAnswers: Object.fromEntries(tops.map(([id, top]) => [id, top.value])),
  };
}

type Evidence = ReturnType<typeof answerEvidence>;

function trustedChoice(evidence: Evidence, id: SpawnQuestionId): string | undefined {
  const probability: unknown = Reflect.get(evidence.probabilities, id);
  return typeof probability === 'number' && probability >= SPAWN_CONFIDENCE
    ? (Reflect.get(evidence.topAnswers, id) as string)
    : undefined;
}

function combine(res: DecideResult, filtered: FilteredLanes, ms: number): SpawnDecision {
  const base = {
    ...answerEvidence(res),
    ...filterEvidence(filtered),
    modelId: res.model,
    ms,
  };
  const capacity = trustedChoice(base, 'capacity') as SpawnDecision['capacity'];
  if (capacity === undefined)
    return { ...base, status: 'voided', reason: 'capacity below the confidence bar — no spawn' };
  if (capacity === 'current') {
    return { ...base, status: 'decided', capacity };
  }
  return { ...base, capacity, ...childVerdict(base, filtered) };
}

interface SurvivingLane {
  lane: string;
  list: SpawnLaneCandidate[];
  head: SpawnLaneCandidate;
}

/** A confident answer may name a formula lane the hard filters emptied. */
function survivingLane(selectedLane: string, filtered: FilteredLanes): SurvivingLane | undefined {
  const lane = Object.hasOwn(filtered.lanes, selectedLane)
    ? selectedLane
    : cheapestLane(filtered.lanes);
  if (lane === undefined) return undefined;
  const list: SpawnLaneCandidate[] = Reflect.get(filtered.lanes, lane);
  const head = list.at(0);
  if (head === undefined) return undefined;
  return { lane, list, head };
}

function noSurvivingLane() {
  return {
    status: 'fallback' as const,
    to: 'table-order' as const,
    reason: 'no surviving lane — the table order stands',
  };
}

function decidedChild(evidence: Evidence, surviving: SurvivingLane) {
  const kind = trustedChoice(evidence, 'agent_kind');
  const chosen = surviving.list.find(c => candidateFor(c).name === kind) ?? surviving.head;
  const profile = trustedChoice(evidence, 'profile');
  return {
    status: 'decided' as const,
    lane: surviving.lane,
    kind: chosen.provider,
    ...(chosen.model === undefined ? {} : { model: chosen.model }),
    ...(profile === undefined ? {} : { profile }),
  };
}

function childVerdict(evidence: Evidence, filtered: FilteredLanes) {
  const selectedLane = trustedChoice(evidence, 'lane');
  if (selectedLane === undefined)
    return { status: 'voided' as const, reason: 'lane below the confidence bar — no spawn' };
  const surviving = survivingLane(selectedLane, filtered);
  if (surviving === undefined) return noSurvivingLane();
  return decidedChild(evidence, surviving);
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
