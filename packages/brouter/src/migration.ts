/**
 * The migration act — the transparent lane swap behind the acp facade.
 *
 * A wall hit the live lane mid-turn. The act: classify, record the wall in
 * the ledger, decide wait-vs-migrate, and on migrate — transcode the facade
 * journal into a seed, open the first surviving chain lane, re-issue the
 * interrupted prompt wholesale with the seed prepended. The client never
 * sees a discontinuity: the facade session id is constant, the turn merely
 * took long (spec bro-5gl6g.2).
 *
 * Every seam is injected — the module itself is zero-IO beyond what the
 * injections carry, so the whole act is testable without spawning a thing.
 */
import type { StopReason } from '@agentclientprotocol/sdk/unstable';
import type { HealthSnapshot } from '@broject/core';
import { healthStatus } from '@broject/core';
import { healthKey } from '@broject/core';
import type { FacadeJournal } from './facade-journal.ts';
import { classifyWall } from './wall-classify.ts';
import { decideMigration } from './migration-decide.ts';

/** One lane behind the facade — the pieces the act swaps atomically. */
export interface Lane {
  provider: string;
  /** prompt-through — the retained session's turn method, already bound */
  prompt: (
    text: string,
    deadline: number,
    opts: { onUpdate: (update: unknown) => void }
  ) => Promise<{ stopReason: StopReason }>;
  /** best-effort teardown — a walled lane may not close cleanly */
  close: () => void;
}

export interface MigrationSeams {
  /** open a fresh lane behind the given provider — spawn+handshake+session */
  openLane: (provider: string) => Promise<Lane>;
  /** the ledger's walls — fail-open when unreadable (empty snapshot) */
  loadHealth: () => Promise<HealthSnapshot>;
  /** record the wall — best-effort, the ledger is advisory */
  recordWall: (row: {
    provider: string;
    reason: string;
    retryAfterMs: number | null;
  }) => Promise<void>;
  /** journal rows → the rendered seed briefing */
  renderSeed: (journalPath: string) => Promise<string>;
}

/** The operator policy as the config carries it — every field optional;
 *  defaults apply at decision time (auto off, 5-minute wait bound). */
export interface MigrationPolicyInput {
  auto?: boolean;
  maxWaitMs?: number;
  chains?: Record<string, string[]>;
}

export interface TurnOutcome {
  stopReason: StopReason;
  /** the lane the turn finished on — swapped when migration happened */
  lane: Lane;
  /** the migration lane when the act swapped — undefined for same-lane turns */
  migratedTo?: string;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function errorText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return typeof err === 'string' ? err : JSON.stringify(err);
}

/** Chain lanes that survive the current health snapshot, in chain order —
 *  the operator-declared failover list minus the lanes the ledger knows
 *  are walled right now. */
export function survivingLanes(chain: string[], health: HealthSnapshot): string[] {
  return chain.filter(provider => {
    const verdict = health[healthKey(provider, undefined)];
    return healthStatus(verdict) !== 'down' && healthStatus(verdict) !== 'degraded';
  });
}

/** The turn context — everything the recovery phases need that is not
 *  turn-loop state. One object, so helpers stay within the arity budget. */
interface TurnCtx {
  text: string;
  deadline: number;
  policy: MigrationPolicyInput | undefined;
  journal: FacadeJournal;
  seams: MigrationSeams;
  onLaneChange?: (lane: Lane) => void;
  now?: number;
}

/** Mutable loop state the recovery phases advance. */
interface TurnState {
  lane: Lane;
  attemptText: string;
  migratedTo: string | undefined;
  migrationsLeft: number;
}

/** Wall bookkeeping + verdict — journaling, the best-effort ledger record,
 *  the health snapshot, and the pure decision. Every piece is wall
 *  bookkeeping, none of it is the prompt act. */
async function judgeWall(
  ctx: TurnCtx,
  lane: Lane,
  failure: { wall: Extract<ReturnType<typeof classifyWall>, { wall: true }>; err: unknown }
) {
  const { journal, seams } = ctx;
  const { wall, err } = failure;
  journal.write({
    kind: 'error',
    ts: new Date(ctx.now ?? Date.now()).toISOString(),
    error: errorText(err),
    lane: lane.provider,
  });
  // ledger I/O is bookkeeping, not the product — a failing store must
  // never swallow the wall error or abort the migration decision
  try {
    await seams.recordWall({
      provider: lane.provider,
      reason: wall.reason,
      retryAfterMs: wall.retryAfterMs,
    });
  } catch {
    // best-effort — the wall itself is already journaled above
  }
  let health;
  try {
    health = await seams.loadHealth();
  } catch {
    health = {}; // empty snapshot — every lane unknown, the fail-open default
  }
  const chain = ctx.policy?.chains?.[lane.provider] ?? [];
  const verdict = decideMigration({
    retryAfterMs: wall.retryAfterMs,
    survivingLanes: survivingLanes(chain, health),
    policy: {
      auto: ctx.policy?.auto ?? false,
      maxWaitMs: ctx.policy?.maxWaitMs ?? 300_000,
      chains: ctx.policy?.chains ?? {},
    },
    provider: lane.provider,
    remainingBudgetMs: Math.max(0, ctx.deadline - (ctx.now ?? Date.now())),
  });
  journal.write({
    kind: 'migration',
    ts: new Date(ctx.now ?? Date.now()).toISOString(),
    lane: lane.provider,
    action: verdict.action,
    reason: verdict.reason,
    ...(verdict.action === 'migrate' ? { target: verdict.lane } : {}),
  });
  return verdict;
}

/** Open the migration target lane — a target that will not open fails the
 *  turn with the ORIGINAL wall error (the migration never happened), after
 *  journaling why. */
async function openMigrationTarget(
  ctx: TurnCtx,
  lane: Lane,
  target: string,
  wallErr: unknown
): Promise<Lane> {
  try {
    return await ctx.seams.openLane(target);
  } catch (openErr) {
    ctx.journal.write({
      kind: 'migration',
      ts: new Date(ctx.now ?? Date.now()).toISOString(),
      lane: lane.provider,
      action: 'fail',
      reason: `migration target '${target}' failed to open: ${errorText(openErr)}`,
    });
    throw wallErr;
  }
}

/** The wait act — sleep out the wall window, bounded by the turn budget.
 *  Throws the original error when the wait consumes the whole budget: a
 *  retry past the deadline is a failure, not another prompt. */
async function waitOutWall(ctx: TurnCtx, waitMs: number, err: unknown): Promise<void> {
  await sleep(Math.min(waitMs, Math.max(0, ctx.deadline - Date.now())));
  if (Date.now() >= ctx.deadline) throw err;
}

/** The migration act — transcode the journal into a seed, open the target,
 *  swap the lane in the loop state, re-issue with the seed prepended. */
async function migrateAct(
  ctx: TurnCtx,
  state: TurnState,
  target: string,
  err: unknown
): Promise<void> {
  const seed = await ctx.seams.renderSeed(ctx.journal.path);
  const next = await openMigrationTarget(ctx, state.lane, target, err);
  try {
    state.lane.close();
  } catch {
    // a walled lane may not close cleanly — best-effort, never blocking
  }
  state.lane = next;
  ctx.onLaneChange?.(next);
  state.migratedTo = target;
  state.attemptText = `${seed}\n\n---\n\n${ctx.text}`; // re-issued wholesale, seed prepended
}

/** Wall recovery — classify, judge, act. Returns only when the turn should
 *  be retried (same lane after a wait, fresh lane after a migration);
 *  every other outcome throws the original error untouched. */
async function recoverFromWall(ctx: TurnCtx, state: TurnState, err: unknown): Promise<void> {
  const wall = classifyWall(errorText(err));
  if (!wall.wall) throw err;
  const verdict = await judgeWall(ctx, state.lane, { wall, err });
  if (verdict.action === 'fail') throw err;
  if (verdict.action === 'wait') {
    await waitOutWall(ctx, verdict.waitMs, err);
    return; // same lane, same prompt — the wall should have lifted
  }
  if (state.migrationsLeft <= 0) throw err;
  state.migrationsLeft -= 1;
  await migrateAct(ctx, state, verdict.lane, err);
}

/** One facade turn with the migration brain around it. The first attempt
 *  runs on the lane as given; a wall-shaped failure triggers classify →
 *  record → decide → act. Non-wall failures rethrow untouched — the brain
 *  only owns walls. */
export async function turnWithMigration(args: {
  text: string;
  deadline: number;
  lane: Lane;
  policy: MigrationPolicyInput | undefined;
  journal: FacadeJournal;
  onUpdate: (update: unknown) => void;
  seams: MigrationSeams;
  /** lane swaps propagate the moment they happen — a rethrown failure must
   *  never leave the facade holding the closed lane (nor leaking the open
   *  replacement) */
  onLaneChange?: (lane: Lane) => void;
  now?: number;
}): Promise<TurnOutcome> {
  const { text, deadline, onUpdate } = args;
  const ctx: TurnCtx = args;
  const state: TurnState = {
    lane: args.lane,
    attemptText: text,
    migratedTo: undefined,
    // chain lanes are finite, so migration attempts are too — a flapping
    // fleet re-walling every lane must not spin the loop until the deadline
    migrationsLeft: Math.max(1, Object.values(args.policy?.chains ?? {}).flat().length),
  };
  for (;;) {
    try {
      const result = await state.lane.prompt(state.attemptText, deadline, { onUpdate });
      return {
        stopReason: result.stopReason,
        lane: state.lane,
        ...(state.migratedTo === undefined ? {} : { migratedTo: state.migratedTo }),
      };
    } catch (err) {
      await recoverFromWall(ctx, state, err); // throws unless the turn retries
    }
  }
}
