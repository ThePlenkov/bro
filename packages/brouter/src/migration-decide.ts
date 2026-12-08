/**
 * The wait-vs-migrate decision — pure policy evaluation.
 *
 * A wall hit the live lane. Waiting is the cheap path (the lane heals, the
 * session keeps its context); migration is the expensive one (a fresh
 * session re-derives context from the seed). The decision weighs the known
 * wall window against the operator's bound, the surviving failover lanes,
 * and the remaining prompt budget. Pure: zero IO, zero clock reads — every
 * branch unit-testable, every verdict carrying its reason for the journal
 * (spec bro-5gl6g.2).
 */

export interface MigrationPolicy {
  /** master switch — absent/false and walls fail through as before */
  auto: boolean;
  /** walls shorter than this are waited out rather than migrated */
  maxWaitMs: number;
  /** operator-declared failover lanes per provider — money is never silent */
  chains: Record<string, string[]>;
}

export interface MigrationInput {
  /** the wall's known window — null when the text carried no delay */
  retryAfterMs: number | null;
  /** chain lanes that survive the current health snapshot, in chain order */
  survivingLanes: string[];
  policy: MigrationPolicy;
  /** the walled lane */
  provider: string;
  /** what is left of the prompt's round-trip budget */
  remainingBudgetMs: number;
}

export type MigrationVerdict =
  | { action: 'wait'; waitMs: number; reason: string }
  | { action: 'migrate'; lane: string; reason: string }
  | { action: 'fail'; reason: string };

/** The decision. Precedence: inert when not auto; a wait that fits both
 *  the operator bound and the prompt budget beats migrating; migration
 *  needs a surviving lane; without one a known window the budget covers is
 *  still worth waiting (wait-vs-fail — maxWaitMs arbitrates wait-vs-migrate
 *  only, a tradeoff that no longer exists); anything else fails through. */
export function decideMigration(input: MigrationInput): MigrationVerdict {
  const { retryAfterMs, survivingLanes, policy, remainingBudgetMs } = input;
  if (!policy.auto) {
    return { action: 'fail', reason: 'migration.auto is off — the wall passes through as before' };
  }
  const windowKnown = retryAfterMs !== null;
  const waitFits =
    windowKnown && retryAfterMs <= policy.maxWaitMs && retryAfterMs <= remainingBudgetMs;
  if (waitFits) {
    return {
      action: 'wait',
      waitMs: retryAfterMs,
      reason: `wall window ${retryAfterMs}ms fits maxWaitMs and the remaining budget — waiting beats migrating`,
    };
  }
  if (survivingLanes.length !== 0) {
    const lane = survivingLanes[0];
    const why = windowKnown
      ? `wall window ${retryAfterMs}ms exceeds the wait bounds`
      : 'wall window unknown';
    return {
      action: 'migrate',
      lane,
      reason: `${why} — migrating to the first surviving chain lane '${lane}'`,
    };
  }
  return waitOrFail(retryAfterMs, remainingBudgetMs);
}

/** The degraded decision once no chain lane survives — migration is
 *  impossible, so the wait-vs-migrate tradeoff maxWaitMs encodes no longer
 *  exists. The question degrades to wait-vs-FAIL, and a wait the turn's own
 *  budget covers is never pointless (spec: fail is for when waiting is
 *  pointless). maxWaitMs does not bind here — it arbitrates waiting against
 *  migration, a choice that is gone. */
function waitOrFail(retryAfterMs: number | null, remainingBudgetMs: number): MigrationVerdict {
  const windowKnown = retryAfterMs !== null;
  if (windowKnown && retryAfterMs <= remainingBudgetMs) {
    return {
      action: 'wait',
      waitMs: retryAfterMs,
      reason: `no lane survives, but the wall lifts in ${retryAfterMs}ms inside the turn budget — waiting beats failing`,
    };
  }
  return {
    action: 'fail',
    reason: windowKnown
      ? `no lane survives and the wall holds ${retryAfterMs}ms — failing through`
      : 'no lane survives and the wall window is unknown — failing through',
  };
}
