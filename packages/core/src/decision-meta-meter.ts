/**
 * decision-meta-meter — BRO-68's mechanical decision-model budget wall.
 *
 * The meter is deliberately small and synchronous in its accounting: callers
 * report provider-measured routed working-model usage, decision invocations
 * pass through one seam, and the seam refuses later arbiter/advisor/router
 * invocations once their cumulative provider-reported spend reaches the
 * configured ratio of session working spend. It cannot know future provider
 * usage before a model returns, so enforcement is preflight plus exact
 * post-invocation accounting — never a character-estimated reservation. The
 * scorer remains inside arena cost accounting and is explicitly exempt here.
 */
import type { DecisionFallback, DecisionRole } from './decision-roles.ts';

export const DECISION_META_BUDGET_DEFAULT_RATIO = 0.05;
export const DECISION_META_BUDGET_EXHAUSTED = 'decide.meta_budget_exhausted';

/** BRO-20's provider-reported token accounting fields. Every field is
 *  explicit after provider-specific normalization; character estimates and
 *  client-side guesses are not representable. */
export interface ProviderReportedTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface DecisionModelInvocation<T> {
  value: T;
  usage: ProviderReportedTokenUsage;
}

export interface DecisionMetaBudgetSnapshot {
  capRatio: number;
  routedWorkingTokens: number;
  decisionTokens: number;
  /** Exact integer exhaustion threshold: ceil(capRatio × routedWorkingTokens).
   *  Because token counts are integers, decisionTokens >= capTokens is exactly
   *  the rational cap comparison without rounding a display approximation. */
  capTokens: number;
  exhausted: boolean;
}

export interface DecisionMetaBudgetRefusal {
  status: 'refused';
  code: typeof DECISION_META_BUDGET_EXHAUSTED;
  role: DecisionRole;
  message: string;
  fallback: DecisionFallback;
  fix: string;
  budget: DecisionMetaBudgetSnapshot;
}

export interface DecisionMetaBudgetCompletion<T> {
  status: 'completed';
  role: DecisionRole;
  value: T;
  invocationTokens: number;
  budget: DecisionMetaBudgetSnapshot;
}

export type DecisionMetaBudgetOutcome<T> =
  DecisionMetaBudgetCompletion<T> | DecisionMetaBudgetRefusal;

const USAGE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const MAX_TOKEN_COUNT = BigInt(Number.MAX_SAFE_INTEGER);

function addTokenCount(current: bigint, addition: number, label: string): bigint {
  const next = current + BigInt(addition);
  if (next > MAX_TOKEN_COUNT) {
    throw new TypeError(`${label} exceeds safe integer token accounting`);
  }
  return next;
}

interface DecimalRatioParts {
  numerator: bigint;
  denominator: bigint;
}

/** Interpret the decimal literal the operator wrote, rather than the nearest
 *  binary floating-point approximation JavaScript happens to store. Cap
 *  enforcement cross-multiplies these integers, so hitting exactly 7% of 100
 *  is exhaustion even when `100 * 0.07` is not exactly 7 as a double. */
function decimalRatioParts(value: number): DecimalRatioParts {
  const text = String(value).toLowerCase();
  const exponentMarker = text.indexOf('e');
  const mantissa = exponentMarker < 0 ? text : text.slice(0, exponentMarker);
  const exponent = exponentMarker < 0 ? 0 : Number(text.slice(exponentMarker + 1));
  const decimalMarker = mantissa.indexOf('.');
  const whole = decimalMarker < 0 ? mantissa : mantissa.slice(0, decimalMarker);
  const fraction = decimalMarker < 0 ? '' : mantissa.slice(decimalMarker + 1);
  let numerator = BigInt(`${whole}${fraction}`);
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
  else denominator *= 10n ** BigInt(-exponent);
  return { numerator, denominator };
}

function assertNoUnknownUsageKeys(usage: ProviderReportedTokenUsage): void {
  for (const key of Object.keys(usage)) {
    if (!(USAGE_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`provider token usage contains non-BRO-20 field ${key}`);
    }
  }
}

function providerUsageField(
  usage: ProviderReportedTokenUsage,
  key: (typeof USAGE_KEYS)[number]
): number {
  const field = Object.getOwnPropertyDescriptor(usage, key);
  if (field === undefined) {
    throw new TypeError(`provider token usage is missing BRO-20 field ${key}`);
  }
  if (!nonNegativeInteger(field.value)) {
    throw new TypeError(`provider token usage ${key} must be a non-negative integer`);
  }
  return field.value;
}

/** Sum only provider-reported accounting fields. Unknown keys are rejected
 *  rather than coerced: a caller trying to pass an estimate must fail at the
 *  seam instead of silently entering the budget denominator or numerator. */
export function providerReportedTokenTotal(usage: ProviderReportedTokenUsage): number {
  if (!isObject(usage)) throw new TypeError('provider token usage must be an object');
  assertNoUnknownUsageKeys(usage);
  let total = 0;
  for (const key of USAGE_KEYS) total += providerUsageField(usage, key);
  if (!Number.isSafeInteger(total)) {
    throw new TypeError('provider token usage total exceeds safe integer accounting');
  }
  return total;
}

function invalidCapRatio(value: unknown): boolean {
  if (typeof value !== 'number') return true;
  if (!Number.isFinite(value)) return true;
  if (value <= 0) return true;
  return value > 1;
}

function validCapRatio(value: number): number {
  if (invalidCapRatio(value)) {
    throw new TypeError('decision meta-budget ratio must be a finite number in (0, 1]');
  }
  return value;
}

interface ExhaustionAction {
  fallback: DecisionFallback;
  fix: string;
}

/** The mechanical fallback is role law, not a decision made by the model or
 *  plugin being refused. Advisor has no silent substitute: its directed fix
 *  is the fallback spelled out by BRO-68. */
const EXHAUSTION_ACTIONS: Readonly<Record<DecisionRole, Readonly<ExhaustionAction>>> =
  Object.freeze({
    arbiter: Object.freeze({
      fallback: 'static-priority-table',
      fix: 'use the locked static priority table for this attention decision',
    }),
    advisor: Object.freeze({
      fallback: 'unavailable',
      fix: 'start a fresh session or explicitly legislate a higher decide.metaBudgetRatio before invoking the advisor again',
    }),
    scorer: Object.freeze({
      fallback: 'deterministic-scoring',
      fix: 'scorer spend is arena cost and is exempt from the session meta-meter',
    }),
    router: Object.freeze({
      fallback: 'mechanical-router-default',
      fix: 'use bootstrap-core’s hardcoded mechanical router default',
    }),
  });

export function decisionMetaFallback(role: DecisionRole): Readonly<ExhaustionAction> {
  const action = Object.getOwnPropertyDescriptor(EXHAUSTION_ACTIONS, role)?.value;
  if (action === undefined) throw new TypeError(`unknown decision role ${String(role)}`);
  return action;
}

/** Per-session metering counter. One instance is one session; cross-session
 *  reuse would make the cumulative denominator and numerator meaningless. */
export class DecisionMetaMeter {
  private readonly capRatio: number;
  private readonly capRatioParts: DecimalRatioParts;
  private routedWorkingTokens = 0n;
  private decisionTokens = 0n;
  private accountingFailure: Error | undefined;
  private meteredTail: Promise<void> = Promise.resolve();

  constructor(options: { capRatio?: number } = {}) {
    this.capRatio = validCapRatio(options.capRatio ?? DECISION_META_BUDGET_DEFAULT_RATIO);
    this.capRatioParts = decimalRatioParts(this.capRatio);
  }

  /** Add provider-reported routed working-model usage. Decision-model usage
   *  must never be passed here; it belongs only to `invoke`'s return usage. */
  recordRoutedWorkingUsage(usage: ProviderReportedTokenUsage): DecisionMetaBudgetSnapshot {
    this.routedWorkingTokens = addTokenCount(
      this.routedWorkingTokens,
      providerReportedTokenTotal(usage),
      'routed working token total'
    );
    return this.snapshot();
  }

  private capTokenThreshold(): bigint {
    const numerator = this.routedWorkingTokens * this.capRatioParts.numerator;
    const denominator = this.capRatioParts.denominator;
    return (numerator + denominator - 1n) / denominator;
  }

  snapshot(): DecisionMetaBudgetSnapshot {
    const capTokenThreshold = this.capTokenThreshold();
    return Object.freeze({
      capRatio: this.capRatio,
      routedWorkingTokens: Number(this.routedWorkingTokens),
      decisionTokens: Number(this.decisionTokens),
      capTokens: Number(capTokenThreshold),
      exhausted: this.decisionTokens >= capTokenThreshold,
    });
  }

  private refusal(role: DecisionRole): DecisionMetaBudgetRefusal {
    const action = decisionMetaFallback(role);
    return {
      status: 'refused',
      code: DECISION_META_BUDGET_EXHAUSTED,
      role,
      message: `decision meta-budget exhausted for ${role}`,
      fallback: action.fallback,
      fix: action.fix,
      budget: this.snapshot(),
    };
  }

  private async invokeNow<T>(input: {
    role: DecisionRole;
    invoke: () => DecisionModelInvocation<T> | Promise<DecisionModelInvocation<T>>;
  }): Promise<DecisionMetaBudgetOutcome<T>> {
    const { role } = input;
    if (role !== 'scorer') {
      if (this.accountingFailure !== undefined) throw this.accountingFailure;
      if (this.snapshot().exhausted) return this.refusal(role);
    }
    const invoked = await input.invoke();
    const invocationTokens = this.accountTokens(role, invoked.usage);
    return {
      status: 'completed',
      role,
      value: invoked.value,
      invocationTokens,
      budget: this.snapshot(),
    };
  }

  /** Completed provider work that cannot be accounted exactly poisons the
   *  meter: the tokens are spent but invisible to the cap, so every later
   *  capped call would budget against a lie. Fail closed until the session
   *  ends — one instance is one session, so there is no recovery path inside
   *  this meter. Scorer spend is arena cost and never poisons. */
  private poisonOnAccountingFailure(role: DecisionRole, error: unknown): void {
    if (role === 'scorer' || this.accountingFailure !== undefined) return;
    this.accountingFailure = error instanceof Error ? error : new Error(String(error));
  }

  private accountTokens(role: DecisionRole, usage: ProviderReportedTokenUsage): number {
    try {
      const invocationTokens = providerReportedTokenTotal(usage);
      if (role !== 'scorer') {
        this.decisionTokens = addTokenCount(
          this.decisionTokens,
          invocationTokens,
          'decision token total'
        );
      }
      return invocationTokens;
    } catch (error) {
      this.poisonOnAccountingFailure(role, error);
      throw error;
    }
  }

  /** Serialize capped invocations across preflight, provider execution, and
   *  accounting. Without this queue, overlapping calls could all observe the
   *  same unspent budget before any provider usage exists to report. */
  private enqueueMetered<T>(input: {
    role: DecisionRole;
    invoke: () => DecisionModelInvocation<T> | Promise<DecisionModelInvocation<T>>;
  }): Promise<DecisionMetaBudgetOutcome<T>> {
    const outcome = this.meteredTail.then(() => this.invokeNow(input));
    this.meteredTail = outcome.then(
      () => undefined,
      () => undefined
    );
    return outcome;
  }

  /** Run one decision-model invocation through the only metering path. The
   *  callback must return the provider-reported usage alongside its value and
   *  must not recursively enter this meter. Scorer invocations are pass-through
   *  for arena harnesses and are neither capped nor added to session decision
   *  spend; capped roles are serialized so concurrent callers cannot share the
   *  same unspent budget. */
  async invoke<T>(input: {
    role: DecisionRole;
    invoke: () => DecisionModelInvocation<T> | Promise<DecisionModelInvocation<T>>;
  }): Promise<DecisionMetaBudgetOutcome<T>> {
    // Snapshot caller-owned input before any await or callback. A mutation
    // during the model call must never relabel metered spend as scorer spend.
    const admitted = { role: input.role, invoke: input.invoke };
    if (admitted.role === 'scorer') return this.invokeNow(admitted);
    return this.enqueueMetered(admitted);
  }
}
