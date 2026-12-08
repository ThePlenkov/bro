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
import type { StopReason } from '@agentclientprotocol/sdk';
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

/** One facade turn with the migration brain around it. The first attempt
 *  runs on the lane as given; a wall-shaped failure triggers classify →
 *  record → decide → act. Non-wall failures rethrow untouched — the brain
 *  only owns walls. */
/** Wall bookkeeping + verdict — journaling, the best-effort ledger record,
 *  the health snapshot, and the pure decision. Extracted from the turn loop:
 *  every piece is wall bookkeeping, none of it is the prompt act. */
async function judgeWall(
  args: {
    policy: MigrationPolicyInput | undefined;
    journal: FacadeJournal;
    seams: MigrationSeams;
    now?: number;
  },
  lane: Lane,
  wall: Extract<ReturnType<typeof classifyWall>, { wall: true }>,
  wallErr: unknown,
  deadline: number
) {
  const { journal, seams } = args;
  journal.write({
    kind: 'error',
    ts: new Date(args.now ?? Date.now()).toISOString(),
    error: errorText(wallErr),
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
  const chain = args.policy?.chains?.[lane.provider] ?? [];
  const verdict = decideMigration({
    retryAfterMs: wall.retryAfterMs,
    survivingLanes: survivingLanes(chain, health),
    policy: {
      auto: args.policy?.auto ?? false,
      maxWaitMs: args.policy?.maxWaitMs ?? 300_000,
      chains: args.policy?.chains ?? {},
    },
    provider: lane.provider,
    remainingBudgetMs: Math.max(0, deadline - (args.now ?? Date.now())),
  });
  journal.write({
    kind: 'migration',
    ts: new Date(args.now ?? Date.now()).toISOString(),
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
  args: { journal: FacadeJournal; seams: MigrationSeams; now?: number },
  lane: Lane,
  target: string,
  wallErr: unknown
): Promise<Lane> {
  try {
    return await args.seams.openLane(target);
  } catch (openErr) {
    args.journal.write({
      kind: 'migration',
      ts: new Date(args.now ?? Date.now()).toISOString(),
      lane: lane.provider,
      action: 'fail',
      reason: `migration target '${target}' failed to open: ${errorText(openErr)}`,
    });
    throw wallErr;
  }
}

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
  const { text, deadline, journal, onUpdate, seams } = args;
  let lane = args.lane;
  let attemptText = text;
  let migratedTo: string | undefined;
  // chain lanes are finite, so migration attempts are too — a flapping
  // fleet re-walling every lane must not spin the loop until the deadline
  let migrationsLeft = Math.max(1, Object.values(args.policy?.chains ?? {}).flat().length);
  for (;;) {
    try {
      const result = await lane.prompt(attemptText, deadline, { onUpdate });
      return {
        stopReason: result.stopReason,
        lane,
        ...(migratedTo === undefined ? {} : { migratedTo }),
      };
    } catch (err) {
      const wall = classifyWall(errorText(err));
      if (!wall.wall) throw err;
      const verdict = await judgeWall(args, lane, wall, err, deadline);
      if (verdict.action === 'fail') throw err;
      if (verdict.action === 'wait') {
        await sleep(Math.min(verdict.waitMs, Math.max(0, deadline - Date.now())));
        // the wait may have consumed the whole budget — a retry past the
        // deadline is a failure, not another prompt
        if (Date.now() >= deadline) throw err;
        continue; // same lane, same prompt — the wall should have lifted
      }
      // migrate — the act itself
      if (migrationsLeft <= 0) throw err;
      migrationsLeft -= 1;
      const seed = await args.seams.renderSeed(args.journal.path);
      const next = await openMigrationTarget(args, lane, verdict.lane, err);
      try {
        lane.close();
      } catch {
        // a walled lane may not close cleanly — best-effort, never blocking
      }
      lane = next;
      args.onLaneChange?.(next);
      migratedTo = verdict.lane;
      attemptText = `${seed}\n\n---\n\n${text}`; // re-issued wholesale, seed prepended
      // fall through to the retry — the loop's next iteration turns on the new lane
    }
  }
}
