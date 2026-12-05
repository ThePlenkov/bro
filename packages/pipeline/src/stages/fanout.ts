/**
 * The `fanout` engine — ship's develop stage (specs/BRO-21-ship.spec.md
 * §Molecule row 5, slice S6). Each triaged slice is a child run of the
 * canonical formula; fanout drives them in dependency order and maps
 * the set onto the stage verdict: `landed` (every live slice ended),
 * `partial` (a slice parks — an ask: wait · rescope · abandon slice ·
 * judge) or `abandon` (every slice abandoned).
 *
 * Independent slices proceed when one parks: a parked slice blocks
 * only its in-run dependents (R10 — the park is journaled per slice,
 * never dropped). A child that is merely moving (a pending side
 * effect, or waiting for capacity) is no ask — fanout returns
 * `'pending'` and the resume path re-drives. Capacity stays the
 * runner's: the child runs' occupancy under `limits.in_flight` is the
 * semaphore, fanout keeps no second one.
 *
 * Each child is seeded with its review-ahead work order (the `drive`
 * seam carries it into the child run's ctx). A child's run id is
 * derived from (run, slice, generation) — the re-drive after a
 * `'pending'` resume finds the same child, and a rescope starts the
 * next generation.
 */
import { createHash } from 'node:crypto';

import type { MaybePromise, TaskRow, TaskStore } from '@broject/core';
import { askQuestion, type Question } from '../questions.ts';
import {
  type EngineAlert,
  type EngineHandler,
  type EngineOutcome,
  SATURATION_ALERT,
  type StageCall,
} from '../runner.ts';
import {
  type AskedAnswer,
  type AskedDeps,
  priorAnswers,
  priorQuestions,
  settleQuestions,
} from './asked.ts';
import { type ActGatePrRef, isActGatePrRef } from './act-gate.ts';
import { type AbandonedSlice, abandonSlice, type SliceTasks } from './compensation.ts';
import type { InceptSlice } from './incept.ts';

export const FANOUT_VERDICTS = ['landed', 'partial', 'abandon'] as const;
export type FanoutVerdict = (typeof FANOUT_VERDICTS)[number];

/** One slice's place in the fanout. `moving` and `blocked` are
 *  transient; `parked`/`dropped` are asks; `landed`/`abandoned` are
 *  final. */
export type SliceState = 'landed' | 'moving' | 'parked' | 'dropped' | 'blocked' | 'abandoned';

/** The merge identity a completed child established at its act gate —
 *  the exact PR ref and merge commit sha journaled by the child merge
 *  stage, plus optional provenance. This is evidence identity, never a
 *  fanout-owned invention. */
export interface SliceLanding {
  pr: ActGatePrRef;
  mergeSha: string;
  headSha?: string;
  url?: string;
  mergedBy?: string;
}

/** A child run's outcome as the drive seam reports it — the shape of
 *  the runner's RunResult, minus its ctx except for the explicit
 *  landing fact the merge stage established. `end` without that fact is
 *  a drive-contract break: fanout must not journal an unidentifiable
 *  landing as evidence-ready. */
export interface ChildOutcome {
  runId: string;
  outcome: 'end' | 'park' | 'close' | 'abandon';
  stage: string;
  verdict?: string;
  alert?: string;
  detail?: string;
  /** required when `outcome` is `end` — the child merge act-gate's
   *  validated PR identity and merge sha */
  landing?: SliceLanding;
}

/** What the drive seam starts or resumes: the child run `run` for
 *  `slice`, seeded with `workOrder` on first start. */
export interface FanoutChild {
  slice: InceptSlice;
  run: string;
  workOrder: string;
}

export interface SliceRun {
  key: string;
  id: string;
  run: string;
  state: SliceState;
  /** where the child stopped — `stage:verdict|alert` — for an ask */
  at?: string;
  detail?: string;
  /** the blockers a `blocked` slice waits on */
  waiting_on?: string[];
  /** the child merge identity — present on a `landed` slice so evidence
   *  can name exactly what landed without rereading or guessing */
  landing?: SliceLanding;
}

export interface FanoutPayload {
  verdict: FanoutVerdict;
  slices: SliceRun[];
  /** why a degenerate fanout settled without driving children */
  reason?: string;
  /** slice key → rescope generation (absent = 0) */
  generations: Record<string, number>;
  /** slice key → the park point a `wait` answer was given at */
  waits: Record<string, string>;
  /** the slice keys the customer abandoned */
  abandoned: string[];
  decisions: AskedAnswer[];
  questions?: Question[];
  /** S7 compensation of the slices abandoned THIS round — the closed
   *  slice bead and the deferred bead that keeps its requirements */
  compensated?: AbandonedSlice[];
}

export interface FanoutDeps extends AskedDeps {
  /** start or resume the child run — sequential, one at a time */
  drive: (call: StageCall, child: FanoutChild) => MaybePromise<ChildOutcome>;
  /** the task facade foreign blockers are read through */
  tasks: (call: StageCall) => Pick<TaskStore, 'get'>;
  /** the slice's review-ahead work order (see `work-order.ts`) */
  workOrder: (call: StageCall, slice: InceptSlice) => MaybePromise<string>;
  /** S7 — where an abandoned slice's bead closes and its deferred bead
   *  is filed. Unbound: the abandon stays on the payload's record only. */
  compensation?: (call: StageCall) => SliceTasks;
}

export class FanoutError extends Error {
  constructor(message: string) {
    super(`fanout: ${message}`);
    this.name = 'FanoutError';
  }
}

export const WAIT = 'wait';
export const RESCOPE = 'rescope';
export const ABANDON_SLICE = 'abandon';

/** The question id that asks about slice `key`. */
export const sliceQuestionId = (key: string): string => `develop-${key}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(x => typeof x === 'string');

/** Child run id over the canonical tuple — no bare concat collision
 *  between (`a.b`,`c`) and (`a`,`b.c`); the readable prefix is
 *  decoration, the hash is the identity. */
export function childRunId(runId: string, key: string, generation: number): string {
  const h = createHash('sha256')
    .update(JSON.stringify([runId, key, generation]))
    .digest('hex')
    .slice(0, 12);
  return `${runId}.${key}.${h}`;
}

/** Generations the child-of proof scans. The hash is the identity, so
 *  a match at ANY generation is proof of construction — the bound only
 *  limits false negatives. A generation-N child (N ≥ 1) exists only
 *  after a rescope answer, which requires a settled fanout round whose
 *  payload journals the child run id verbatim — payload discovery
 *  covers what the bounded scan cannot. */
export const CHILD_PROOF_GENERATIONS = 128;

const CHILD_TAIL_RE = /^(.+)\.([0-9a-f]{12})$/;

/** Strict child-of evidence: `candidate` is exactly `childRunId(parent,
 *  key, generation)` for the key it carries and some scanned generation.
 *  A run id that merely shares the parent's dot-prefix — an independent
 *  run named `parent.x`, or one whose tail hash never verifies — is NOT
 *  a child; the proof fails closed. */
export function provenChildRunId(parent: string, candidate: string): boolean {
  if (!candidate.startsWith(`${parent}.`)) return false;
  const tail = CHILD_TAIL_RE.exec(candidate.slice(parent.length + 1));
  if (tail === null) return false;
  const [, key] = tail;
  for (let generation = 0; generation < CHILD_PROOF_GENERATIONS; generation += 1) {
    if (childRunId(parent, key, generation) === candidate) return true;
  }
  return false;
}

// --- input ---------------------------------------------------------------------------

const SLICE_CHECKS: ReadonlyArray<readonly [(v: Record<string, unknown>) => boolean, string]> = [
  [v => nonEmpty(v.key), 'slice needs a key'],
  [v => nonEmpty(v.id), 'slice needs its bead id'],
  [v => typeof v.title === 'string', 'slice needs a title'],
  [v => isStringArray(v.requirements), 'slice requirements must be strings'],
  [v => isStringArray(v.blocked_by), 'slice blocked_by must be bead ids'],
];

function sliceIssue(v: unknown): string | undefined {
  if (!isRecord(v)) return 'slice must be an object';
  return SLICE_CHECKS.find(([holds]) => !holds(v))?.[1];
}

/** The triage stage's settled slices — stage-scoped, re-validated. */
function slicesOf(call: StageCall): InceptSlice[] {
  const triage = call.ctx.triage;
  const raw = isRecord(triage) ? triage.slices : undefined;
  if (!Array.isArray(raw)) throw new FanoutError('the run carries no triaged slices');
  const issue = raw.map(sliceIssue).find(i => i !== undefined);
  if (issue !== undefined) throw new FanoutError(issue);
  return raw as InceptSlice[];
}

/** Slices in dependency order (stable: a ready slice keeps its plan
 *  position). A cycle among the run's own slices fails loud. */
export function depOrder(slices: readonly InceptSlice[]): InceptSlice[] {
  const own = new Set(slices.map(s => s.id));
  const out: InceptSlice[] = [];
  const placed = new Set<string>();
  let rest = [...slices];
  while (rest.length > 0) {
    const ready = rest.filter(s => s.blocked_by.every(b => !own.has(b) || placed.has(b)));
    if (ready.length === 0) {
      throw new FanoutError(`slices ${rest.map(s => s.key).join(', ')} block each other`);
    }
    ready.forEach(s => {
      placed.add(s.id);
      out.push(s);
    });
    rest = rest.filter(s => !placed.has(s.id));
  }
  return out;
}

// --- prior state ---------------------------------------------------------------------

interface State {
  generations: Record<string, number>;
  waits: Record<string, string>;
  abandoned: string[];
  decisions: AskedAnswer[];
  questions: Question[];
}

const isCounts = (v: unknown): v is Record<string, number> =>
  isRecord(v) && Object.values(v).every(n => Number.isInteger(n) && (n as number) >= 0);
const isStrings = (v: unknown): v is Record<string, string> =>
  isRecord(v) && Object.values(v).every(s => typeof s === 'string');

function journaled<T>(raw: unknown, guard: (v: unknown) => v is T, empty: T, what: string): T {
  if (raw === undefined) return empty;
  if (!guard(raw)) throw new FanoutError(`journaled ${what} are malformed`);
  return raw;
}

/** This stage's journaled state — re-validated; a tampered payload
 *  fails loud. */
function priorOf(call: StageCall): State {
  const p = call.ctx[call.stage.name];
  if (!isRecord(p))
    return { generations: {}, waits: {}, abandoned: [], decisions: [], questions: [] };
  return {
    generations: journaled(p.generations, isCounts, {}, 'generations'),
    waits: journaled(p.waits, isStrings, {}, 'waits'),
    abandoned: journaled(p.abandoned, isStringArray, [], 'abandoned slices'),
    decisions: priorAnswers(p.decisions),
    questions: priorQuestions(p.questions),
  };
}

/** Apply settled answers. `wait` pins the park point (no re-ask while
 *  the child stays there), `rescope` starts the slice's next
 *  generation (a fresh child over the re-read bead), `abandon` drops
 *  the slice from the run — recorded, never silent. */
function applied(
  state: State,
  answered: readonly AskedAnswer[],
  at: ReadonlyMap<string, string>
): State {
  const generations = new Map(Object.entries(state.generations));
  const waits = new Map(Object.entries(state.waits));
  const abandoned = new Set(state.abandoned);
  for (const a of answered) {
    const key = a.question.slice(sliceQuestionId('').length);
    if (a.option === WAIT) waits.set(key, at.get(key) ?? '');
    if (a.option === RESCOPE) {
      generations.set(key, (generations.get(key) ?? 0) + 1);
      waits.delete(key);
    }
    if (a.option === ABANDON_SLICE) abandoned.add(key);
  }
  return {
    ...state,
    generations: Object.fromEntries(generations),
    waits: Object.fromEntries(waits),
    abandoned: [...abandoned],
    decisions: [...state.decisions, ...answered],
  };
}

/** The park point each asked slice was at — from the question's
 *  journaled slice rows. */
function parkPoints(call: StageCall): Map<string, string> {
  const p = call.ctx[call.stage.name];
  const rows = isRecord(p) && Array.isArray(p.slices) ? p.slices : [];
  return new Map(
    rows
      .filter(isRecord)
      .filter(r => typeof r.key === 'string' && typeof r.at === 'string')
      .map(r => [r.key as string, r.at as string])
  );
}

// --- one pass --------------------------------------------------------------------------

/** A child outcome as a slice state — `end` lands, a close or abandon drops, a park moves or sticks. */
function classify(child: ChildOutcome): Pick<SliceRun, 'state' | 'at' | 'detail'> {
  const detail = child.detail === undefined ? {} : { detail: child.detail };
  if (child.outcome === 'end') return { state: 'landed' };
  const at = `${child.stage}:${child.verdict ?? child.alert ?? ''}`;
  if (child.outcome === 'close' || child.outcome === 'abandon') {
    return { state: 'dropped', at: `${child.outcome}@${at}`, ...detail };
  }
  const moving =
    child.verdict === undefined && (child.alert === undefined || child.alert === SATURATION_ALERT);
  return moving ? { state: 'moving', at, ...detail } : { state: 'parked', at, ...detail };
}

interface LandingExtra {
  key: 'headSha' | 'url' | 'mergedBy';
  read: (raw: { headSha?: unknown; url?: unknown; mergedBy?: unknown }) => unknown;
  write: (landing: SliceLanding, value: string) => void;
}

const LANDING_EXTRAS: readonly LandingExtra[] = [
  {
    key: 'headSha',
    read: raw => raw.headSha,
    write: (landing, value) => {
      landing.headSha = value;
    },
  },
  {
    key: 'url',
    read: raw => raw.url,
    write: (landing, value) => {
      landing.url = value;
    },
  },
  {
    key: 'mergedBy',
    read: raw => raw.mergedBy,
    write: (landing, value) => {
      landing.mergedBy = value;
    },
  },
];

function landingExtraIssue(raw: Record<string, unknown>, extra: LandingExtra): string | undefined {
  const value = extra.read(raw);
  return value !== undefined && typeof value !== 'string'
    ? `landing ${extra.key} must be a string`
    : undefined;
}

function landingIssue(raw: unknown): string | undefined {
  if (!isRecord(raw)) return 'landing must be a record';
  if (!isActGatePrRef(raw.pr)) return 'landing pr is malformed';
  if (!nonEmpty(raw.mergeSha)) return 'landing mergeSha must be a non-empty string';
  return LANDING_EXTRAS.map(extra => landingExtraIssue(raw, extra)).find(
    issue => issue !== undefined
  );
}

/** Copy only the validated optional provenance keys — never arbitrary
 *  drive-seam extras. */
function copyLandingExtras(raw: SliceLanding, landing: SliceLanding): void {
  for (const extra of LANDING_EXTRAS) {
    const value = extra.read(raw);
    if (typeof value === 'string') extra.write(landing, value);
  }
}

/** The validated landing fact a completed child carried, copied field
 *  by field so no drive-seam extras launder into the parent journal. An
 *  ended child without it is a contract break, not an unverifiable
 *  slice: the merge happened or it did not, and fanout must never
 *  invent the identity either way. */
function landingOf(child: ChildOutcome): SliceLanding | undefined {
  if (child.outcome !== 'end') return undefined;
  const raw = child.landing;
  if (raw === undefined) {
    throw new FanoutError(`child ${child.runId} ended without its merge landing identity`);
  }
  const issue = landingIssue(raw);
  if (issue !== undefined) throw new FanoutError(`child ${child.runId}: ${issue}`);
  const landing: SliceLanding = { pr: raw.pr, mergeSha: raw.mergeSha };
  copyLandingExtras(raw, landing);
  return landing;
}

interface Pass {
  deps: FanoutDeps;
  call: StageCall;
  store: Pick<TaskStore, 'get'>;
  state: State;
}

const isClosed = (row: TaskRow | undefined): boolean => row?.status === 'closed';

/** The blockers `slice` still waits on — an in-run slice that has not
 *  landed, or a foreign bead not yet closed. A foreign bead the store
 *  does not know fails loud. */
function waitingOn(p: Pass, slice: InceptSlice, done: ReadonlyMap<string, SliceRun>): string[] {
  return slice.blocked_by.filter(b => {
    const mine = done.get(b);
    if (mine !== undefined) return mine.state !== 'landed';
    const row = p.store.get(b);
    if (row === undefined) throw new FanoutError(`blocker ${b} is not a known bead`);
    return !isClosed(row);
  });
}

async function sliceRun(
  p: Pass,
  slice: InceptSlice,
  done: ReadonlyMap<string, SliceRun>
): Promise<SliceRun> {
  const run = childRunId(p.call.runId, slice.key, p.state.generations[slice.key] ?? 0);
  const base = { key: slice.key, id: slice.id, run };
  if (p.state.abandoned.includes(slice.key)) return { ...base, state: 'abandoned' };
  const blockers = waitingOn(p, slice, done);
  if (blockers.length > 0) {
    const dead = blockers.some(b => done.get(b)?.state === 'abandoned');
    return dead
      ? { ...base, state: 'parked', at: `blocked:${blockers.join(',')}`, waiting_on: blockers }
      : { ...base, state: 'blocked', waiting_on: blockers };
  }
  const workOrder = await p.deps.workOrder(p.call, slice);
  const child = await p.deps.drive(p.call, { slice, run, workOrder });
  const landing = landingOf(child);
  return { ...base, run: child.runId, ...classify(child), ...(landing ? { landing } : {}) };
}

/** Drive every slice in dependency order — one child at a time. */
async function pass(p: Pass, slices: readonly InceptSlice[]): Promise<SliceRun[]> {
  const done = new Map<string, SliceRun>();
  await depOrder(slices).reduce(async (previous, slice) => {
    await previous;
    done.set(slice.id, await sliceRun(p, slice, done));
  }, Promise.resolve());
  return slices.map(s => done.get(s.id)).filter((r): r is SliceRun => r !== undefined);
}

// --- verdict ---------------------------------------------------------------------------

const ASK_STATES: ReadonlySet<SliceState> = new Set(['parked', 'dropped']);

function sliceQuestion(call: StageCall, r: SliceRun): Question {
  const where = r.at === undefined ? '' : ` at ${r.at}`;
  const why = r.detail === undefined ? '' : ` — ${r.detail}`;
  return askQuestion({
    id: sliceQuestionId(r.key),
    stage: call.stage.name,
    prompt: `Slice ${r.key} (${r.id}) stopped${where}${why}. Independent slices continue.`,
    options: [
      {
        id: WAIT,
        label: 'wait',
        consequence: 'the slice stays parked; asked again only if it stops elsewhere',
      },
      {
        id: RESCOPE,
        label: 'rescope',
        consequence: 'edit the slice bead first; a fresh child run starts over it',
      },
      {
        id: ABANDON_SLICE,
        label: 'abandon slice',
        consequence: 'the slice is dropped from this run; its dependents are asked next',
      },
    ],
    default: WAIT,
  });
}

/** Slices that need an ask — stuck, and not already waited on at the
 *  same park point. */
const askable = (state: State, runs: readonly SliceRun[]): SliceRun[] =>
  runs.filter(r => ASK_STATES.has(r.state) && state.waits[r.key] !== r.at);

/** The ask for a currently-stuck slice, carrying forward a judge handback
 *  that settled at this same park point. Without this the regenerated
 *  question would drop `returned`, and the next settle round would delegate
 *  the identical question again — the round-13 loop. A moved park point is
 *  a new question and deliberately starts unmarked. */
function questionAt(
  call: StageCall,
  state: State,
  r: SliceRun,
  previousAt: ReadonlyMap<string, string>
): Question {
  const fresh = sliceQuestion(call, r);
  const prior = state.questions.find(q => q.id === fresh.id);
  return prior?.returned !== undefined && previousAt.get(r.key) === r.at
    ? { ...fresh, returned: prior.returned }
    : fresh;
}

function payloadOf(
  verdict: FanoutVerdict,
  state: State,
  runs: SliceRun[],
  questions: Question[]
): FanoutPayload {
  return {
    verdict,
    slices: runs,
    generations: state.generations,
    waits: state.waits,
    abandoned: state.abandoned,
    decisions: state.decisions,
    ...(questions.length > 0 ? { questions } : {}),
  };
}

interface OutcomeInput {
  call: StageCall;
  state: State;
  runs: SliceRun[];
  decided: boolean;
  previousAt: ReadonlyMap<string, string>;
}

/** The pass's outcome. `'pending'` only when nothing new would be lost
 *  — no decision this round and no slice stuck. */
function outcomeOf(input: OutcomeInput): EngineOutcome {
  const { call, state, runs, decided, previousAt } = input;
  const live = runs.filter(r => r.state !== 'abandoned');
  if (runs.length > 0 && live.length === 0)
    return { verdict: 'abandon', payload: payloadOf('abandon', state, runs, []) };
  if (live.every(r => r.state === 'landed'))
    return { verdict: 'landed', payload: payloadOf('landed', state, runs, []) };
  const questions = askable(state, live).map(r => questionAt(call, state, r, previousAt));
  const quiet = !decided && questions.length === 0;
  if (quiet && !live.some(r => ASK_STATES.has(r.state))) return 'pending';
  return { verdict: 'partial', payload: payloadOf('partial', state, runs, questions) };
}

const isAlert = (v: unknown): v is EngineAlert => isRecord(v) && typeof v.alert === 'string';

/** Close each slice abandoned this round and keep its requirements on
 *  a deferred bead (spec §Failure and compensation — develop, slice
 *  abandoned). The answer that chose it is the reason on record. */
function compensate(
  deps: FanoutDeps,
  call: StageCall,
  slices: readonly InceptSlice[],
  answered: readonly AskedAnswer[]
): AbandonedSlice[] {
  const picks = answered.filter(a => a.option === ABANDON_SLICE);
  if (deps.compensation === undefined || picks.length === 0) return [];
  const store = deps.compensation(call);
  const byKey = new Map(slices.map(s => [s.key, s]));
  return picks.flatMap(a => {
    const slice = byKey.get(a.question.slice(sliceQuestionId('').length));
    if (slice === undefined) return [];
    const reason = `${a.decided_by} chose "${a.label}" for slice ${slice.key}`;
    return [abandonSlice(store, { run: call.runId, slice, reason })];
  });
}

const withCompensation = (out: EngineOutcome, done: AbandonedSlice[]): EngineOutcome =>
  done.length === 0 || typeof out !== 'object' || !('verdict' in out)
    ? out
    : { ...out, payload: { ...(out.payload as FanoutPayload), compensated: done } };

/** Triage's terminal duplicate close can leave no develop input. That is
 *  not a crash and not silent success: journal a terminal abandon verdict
 *  with the reason on the payload. Normal fixed flows close at triage and
 *  never reach this fallback. */
function emptyFanout(call: StageCall): EngineOutcome {
  const state = priorOf(call);
  return {
    verdict: 'abandon',
    payload: {
      ...payloadOf('abandon', state, [], []),
      reason: 'triage supplied no live slices to develop',
    },
  };
}

async function develop(deps: FanoutDeps, call: StageCall): Promise<EngineOutcome> {
  const slices = slicesOf(call);
  if (slices.length === 0) return emptyFanout(call);
  const prior = priorOf(call);
  const round = await settleQuestions(deps, call, prior.questions, {
    slices: slices.map(s => ({ key: s.key, id: s.id, title: s.title })),
  });
  if (isAlert(round)) return round;
  const previousAt = parkPoints(call);
  const state = {
    ...applied(prior, round.answered, previousAt),
    questions: round.open,
  };
  const done = compensate(deps, call, slices, round.answered);
  const runs = await pass({ deps, call, store: deps.tasks(call), state }, slices);
  return withCompensation(
    outcomeOf({
      call,
      state,
      runs,
      decided: round.answered.length > 0,
      previousAt,
    }),
    done
  );
}

/** The fanout engine — `recheck` re-drives (a resumed `'pending'`
 *  re-enters the same children by their derived run ids). */
export function fanoutStage(deps: FanoutDeps): EngineHandler {
  return {
    invoke: call => develop(deps, call),
    recheck: call => develop(deps, call),
  };
}
