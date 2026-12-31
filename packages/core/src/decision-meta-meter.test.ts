import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DECISION_META_BUDGET_EXHAUSTED,
  DecisionMetaMeter,
  decisionMetaFallback,
  providerReportedTokenTotal,
  type DecisionMetaBudgetRefusal,
} from './decision-meta-meter.ts';

function usage(
  input: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>
) {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...input };
}

function invocation(tokens: number, value = 'decision') {
  return {
    value,
    usage: usage({ input: tokens }),
  };
}

test('provider token accounting sums exactly the BRO-20 provider-reported fields', () => {
  assert.equal(
    providerReportedTokenTotal({ input: 2, output: 3, cacheRead: 5, cacheWrite: 7 }),
    17
  );
  assert.equal(providerReportedTokenTotal(usage({})), 0);
  assert.throws(
    () => providerReportedTokenTotal({ input: 1 } as never),
    /missing BRO-20 field/,
    'unknown cache accounting is never silently zeroed'
  );
  assert.throws(
    () => providerReportedTokenTotal(usage({ input: Number.MAX_SAFE_INTEGER, output: 1 })),
    /exceeds safe integer/,
    'a token total that cannot be represented exactly is never rounded into the budget'
  );
  for (const usage of [{ input: 1, promptEvalEstimate: 2 }, { input: 1.5 }, { output: -1 }]) {
    assert.throws(
      () => providerReportedTokenTotal(usage as never),
      TypeError,
      'estimates, fractional tokens, and negative counts are not provider accounting'
    );
  }
});

test('meta-meter refuses once role spend reaches the configured cumulative cap', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.05 });
  meter.recordRoutedWorkingUsage(usage({ input: 900, output: 100 }));
  const first = await meter.invoke({ role: 'arbiter', invoke: () => invocation(40, 'first') });
  assert.equal(first.status, 'completed');
  assert.equal(first.budget.decisionTokens, 40);
  assert.equal(first.budget.capTokens, 50);
  assert.equal(first.budget.exhausted, false);

  const second = await meter.invoke({ role: 'arbiter', invoke: () => invocation(10, 'second') });
  assert.equal(second.status, 'completed');
  assert.equal(second.budget.decisionTokens, 50);
  assert.equal(second.budget.exhausted, true);

  const third = await meter.invoke({ role: 'arbiter', invoke: () => invocation(1, 'third') });
  assert.equal(third.status, 'refused');
  const refusal = third as DecisionMetaBudgetRefusal;
  assert.equal(refusal.code, DECISION_META_BUDGET_EXHAUSTED);
  assert.equal(refusal.fallback, 'static-priority-table');
  assert.equal(refusal.budget.decisionTokens, 50);
  assert.match(refusal.message, /meta-budget exhausted/);
});

test('cap equality is decimal-exact rather than binary floating-point lenient', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.07 });
  meter.recordRoutedWorkingUsage(usage({ input: 100 }));
  const boundary = await meter.invoke({ role: 'arbiter', invoke: () => invocation(7) });
  assert.equal(boundary.status, 'completed');
  assert.equal(boundary.budget.capTokens, 7);
  assert.equal(boundary.budget.exhausted, true);
  const next = await meter.invoke({ role: 'arbiter', invoke: () => invocation(1) });
  assert.equal(next.status, 'refused');
});

test('the cap denominator is cumulative and can grow after exhaustion', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.1 });
  meter.recordRoutedWorkingUsage(usage({ input: 100 }));
  await meter.invoke({ role: 'router', invoke: () => invocation(10) });
  const refused = await meter.invoke({ role: 'router', invoke: () => invocation(1) });
  assert.equal(refused.status, 'refused');
  meter.recordRoutedWorkingUsage(usage({ cacheRead: 100, cacheWrite: 100 }));
  const allowed = await meter.invoke({
    role: 'router',
    invoke: () => invocation(1, 'after-growth'),
  });
  assert.equal(allowed.status, 'completed');
  if (allowed.status === 'completed') assert.equal(allowed.value, 'after-growth');
});

test('advisor and router refusals carry their specced mechanical outcomes', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.05 });
  meter.recordRoutedWorkingUsage(usage({ input: 20 }));
  await meter.invoke({ role: 'router', invoke: () => invocation(1) });
  const router = await meter.invoke({ role: 'router', invoke: () => invocation(1) });
  assert.equal(router.status, 'refused');
  if (router.status === 'refused') assert.equal(router.fallback, 'mechanical-router-default');

  const advisorMeter = new DecisionMetaMeter({ capRatio: 0.05 });
  advisorMeter.recordRoutedWorkingUsage(usage({ input: 20 }));
  await advisorMeter.invoke({ role: 'advisor', invoke: () => invocation(1) });
  const advisor = await advisorMeter.invoke({ role: 'advisor', invoke: () => invocation(1) });
  assert.equal(advisor.status, 'refused');
  if (advisor.status === 'refused') {
    assert.equal(advisor.fallback, 'unavailable');
    assert.match(advisor.fix, /fresh session|metaBudgetRatio/);
  }
  assert.equal(decisionMetaFallback('arbiter').fallback, 'static-priority-table');
});

test('scorer invocations pass through the seam but are exempt from session metering', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.05 });
  const scored = await meter.invoke({ role: 'scorer', invoke: () => invocation(1_000, 'arena') });
  assert.equal(scored.status, 'completed');
  assert.equal(scored.budget.decisionTokens, 0);
  assert.equal(scored.budget.exhausted, true, 'zero working spend means no session budget');
  const second = await meter.invoke({ role: 'scorer', invoke: () => invocation(1_000, 'again') });
  assert.equal(second.status, 'completed', 'the arena scorer is never session-cap refused');
});

test('meter construction and invocation are deterministic for fixed provider usage', async () => {
  const run = async (): Promise<unknown[]> => {
    const meter = new DecisionMetaMeter({ capRatio: 0.05 });
    meter.recordRoutedWorkingUsage(usage({ input: 200 }));
    const one = await meter.invoke({ role: 'arbiter', invoke: () => invocation(10, 'same') });
    const two = await meter.invoke({ role: 'arbiter', invoke: () => invocation(1, 'same') });
    return [one, two];
  };
  assert.deepEqual(await run(), await run());
});

test('metered invocations serialize preflight and accounting across overlapping callers', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.5 });
  meter.recordRoutedWorkingUsage(usage({ input: 100 }));
  let releaseFirst!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  let secondAttempts = 0;
  const first = meter.invoke({
    role: 'arbiter',
    invoke: async () => {
      await gate;
      return invocation(50, 'first');
    },
  });
  const second = meter.invoke({
    role: 'arbiter',
    invoke: () => {
      secondAttempts += 1;
      return invocation(1, 'second');
    },
  });
  releaseFirst();
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  assert.equal(firstOutcome.status, 'completed');
  assert.equal(secondOutcome.status, 'refused');
  assert.equal(secondAttempts, 0, 'the overlapping caller preflights after prior usage is exact');
  assert.equal(secondOutcome.budget.decisionTokens, 50);
});

test('capTokens is the exact integer exhaustion threshold even for fractional and tiny ratios', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.05 });
  meter.recordRoutedWorkingUsage(usage({ input: 101 }));
  assert.equal(meter.snapshot().capTokens, 6, '5% of 101 rounds up to the integer token wall');
  const five = await meter.invoke({ role: 'arbiter', invoke: () => invocation(5) });
  assert.equal(five.budget.exhausted, false);
  const sixth = await meter.invoke({ role: 'arbiter', invoke: () => invocation(1) });
  assert.equal(sixth.budget.exhausted, true);

  const tiny = new DecisionMetaMeter({ capRatio: 5e-324 });
  tiny.recordRoutedWorkingUsage(usage({ input: 1 }));
  assert.equal(tiny.snapshot().capTokens, 1);
  assert.equal(tiny.snapshot().exhausted, false);
});

test('fallback actions are immutable and admission snapshots the role', async () => {
  assert.equal(Object.isFrozen(decisionMetaFallback('arbiter')), true);
  const meter = new DecisionMetaMeter({ capRatio: 0.5 });
  meter.recordRoutedWorkingUsage(usage({ input: 100 }));
  const input = {
    role: 'arbiter' as 'arbiter' | 'scorer',
    invoke: () => {
      input.role = 'scorer';
      return invocation(10);
    },
  };
  const outcome = await meter.invoke(input);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.role, 'arbiter');
  assert.equal(outcome.budget.decisionTokens, 10, 'callback mutation cannot reclassify spend');
});

test('unaccountable completed spend poisons the meter and blocks further capped calls', async () => {
  const meter = new DecisionMetaMeter({ capRatio: 0.5 });
  meter.recordRoutedWorkingUsage(usage({ input: 1000 }));
  let laterAttempts = 0;
  await assert.rejects(
    meter.invoke({
      role: 'arbiter',
      invoke: () => ({ value: 'spent-but-unaccountable', usage: { input: 5 } as never }),
    }),
    /missing BRO-20 field/,
    'the accounting failure itself reaches the caller'
  );
  await assert.rejects(
    meter.invoke({
      role: 'arbiter',
      invoke: () => {
        laterAttempts += 1;
        return invocation(1);
      },
    }),
    /missing BRO-20 field/,
    'later capped calls fail closed instead of budgeting against invisible spend'
  );
  assert.equal(laterAttempts, 0, 'the provider is never invoked again after poisoning');

  const scorer = await meter.invoke({ role: 'scorer', invoke: () => invocation(3, 'arena') });
  assert.equal(scorer.status, 'completed', 'uncapped arena scorer pass-through is unaffected');
});
