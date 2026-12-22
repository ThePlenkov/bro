import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExitGate, GateWaitResult, PrActState } from '@broject/act';
import type { ReviewFacade } from '@broject/core';
import {
  decisionReviewFacade,
  directMergeFailureMode,
  freshGateDecision,
  mergedDecisionState,
} from './merge.ts';
import { hasOpenClassifyBeadForPr, mergeCycleActions } from './merge-cycle.ts';

function greenExitGate(): ExitGate {
  return {
    ok: true,
    blockers: [],
    open_threads: 0,
    ci_pending: 0,
    ci_failing: 0,
    reviewers_pending: 0,
    reviewers_failing: 0,
    sast_pending: 0,
    sast_unknown: 0,
    is_draft: false,
    fix_rounds: 0,
    max_rounds: 0,
    docs_only: false,
    rebase_needed: false,
    reopened_threads: 0,
    alerts: [],
  };
}

test('clean merge cycles do not file a classify-findings chore', () => {
  assert.deepEqual(mergeCycleActions('[#42](https://example.test/pull/42)', 0, 0), []);
});

test('one-off thread findings do not file the classify-findings chore', () => {
  const actions = mergeCycleActions('[#42](https://example.test/pull/42)', 1, 0);
  assert.deepEqual(actions, []);
});

test('one fix round does not file the classify-findings chore', () => {
  const actions = mergeCycleActions('[#42](https://example.test/pull/42)', 0, 1);
  assert.deepEqual(actions, []);
});

test('repeated fix rounds file the classify-findings chore', () => {
  const actions = mergeCycleActions('[#42](https://example.test/pull/42)', 1, 2, false, true);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.sink, 'backlog');
});

test('rounds without a repeated finding class do not file false triage', () => {
  assert.deepEqual(
    mergeCycleActions('[#42](https://example.test/pull/42)', 2, 2, false, false),
    []
  );
});

test('an open classify bead for the PR makes re-entry a no-op', () => {
  const existing = {
    id: 'bro-existing',
    title:
      'classify merge-cycle findings for [#1405](https://example.test/pull/1405) into prevention actions',
    status: 'open',
  };
  assert.equal(hasOpenClassifyBeadForPr([existing], 1405), true);
  assert.deepEqual(
    mergeCycleActions(existing.title, 1, 1, hasOpenClassifyBeadForPr([existing], 1405)),
    []
  );
});

test('a closed classify bead does not suppress a new action', () => {
  const existing = {
    id: 'bro-closed',
    title:
      'classify merge-cycle findings for [#1405](https://example.test/pull/1405) into prevention actions',
    status: 'closed',
  };
  assert.equal(hasOpenClassifyBeadForPr([existing], 1405), false);
});

test('the merge-decision facade strips digest probes without mutating polling', () => {
  const polling = {
    prDigest: () => 'sync-digest',
    prDigestAsync: async () => 'async-digest',
  } as unknown as ReviewFacade;
  const decision = decisionReviewFacade(polling);
  assert.equal(decision.prDigest, undefined);
  assert.equal(decision.prDigestAsync, undefined);
  assert.equal(typeof polling.prDigest, 'function');
  assert.equal(typeof polling.prDigestAsync, 'function');
});

test('the merge-decision facade hides prototype-hosted digest probes', () => {
  class PrototypeConnector {
    prDigest(): string {
      return 'prototype-digest';
    }

    prDigestAsync(): Promise<string> {
      return Promise.resolve('prototype-async-digest');
    }

    ordinaryProbe(): string {
      return 'still-visible';
    }
  }
  const polling = new PrototypeConnector() as unknown as ReviewFacade;
  const decision = decisionReviewFacade(polling);
  assert.equal(decision.prDigest, undefined);
  assert.equal(decision.prDigestAsync, undefined);
  assert.equal(typeof polling.prDigest, 'function');
  assert.equal(typeof polling.prDigestAsync, 'function');
  assert.equal(
    (decision as unknown as { ordinaryProbe(): string }).ordinaryProbe(),
    'still-visible'
  );
});

test('the fresh gate decision replaces stale landing metadata on an unchanged green head', async () => {
  const gate = greenExitGate();
  const staleState = {
    headSha: 'a'.repeat(40),
    state: 'OPEN',
    labels: ['stale'],
    mergeRoute: { base: 'main', stacked: false, queued: false },
  } as PrActState;
  const freshState = {
    ...staleState,
    labels: ['fresh'],
    mergeRoute: { base: 'main', stacked: true, queued: true },
  } as PrActState;
  const res: GateWaitResult = { state: staleState, gate, timedOut: false, polls: 3 };
  let fetches = 0;
  let invalidations = 0;
  const decision = await freshGateDecision(
    async () => {
      fetches += 1;
      return { state: freshState, gate };
    },
    res,
    () => {
      invalidations += 1;
    }
  );
  assert.equal(fetches, 1);
  assert.equal(invalidations, 1);
  assert.equal(decision?.state, freshState);
  assert.deepEqual(decision?.state.labels, ['fresh']);
  assert.deepEqual(decision?.state.mergeRoute, { base: 'main', stacked: true, queued: true });
  assert.equal(decision?.polls, 3, 'wait bookkeeping is preserved while evidence is refreshed');
});

test('a successful direct merge marks the decision snapshot merged without new evidence', () => {
  const state = {
    headSha: 'a'.repeat(40),
    state: 'OPEN',
    labels: ['fresh'],
    mergeRoute: { base: 'main', stacked: true, queued: true },
  } as PrActState;
  const landed = mergedDecisionState(state);
  assert.equal(landed.state, 'MERGED');
  assert.equal(state.state, 'OPEN', 'the pre-mutation evidence object is not mutated');
  assert.equal(landed.headSha, state.headSha);
  assert.deepEqual(landed.labels, ['fresh']);
  assert.deepEqual(landed.mergeRoute, { base: 'main', stacked: true, queued: true });
});

test('the fresh gate decision re-enters on head drift or a freshly red gate', async () => {
  const state = { headSha: 'a'.repeat(40), state: 'OPEN' } as PrActState;
  const gate = { ok: true, blockers: [] } as unknown as ExitGate;
  const res: GateWaitResult = { state, gate, timedOut: false, polls: 1 };
  assert.equal(
    await freshGateDecision(
      async () => ({ state: { ...state, headSha: 'b'.repeat(40) }, gate }),
      res,
      () => {}
    ),
    null
  );
  assert.equal(
    await freshGateDecision(
      async () => ({ state, gate: { ...gate, ok: false } }),
      res,
      () => {}
    ),
    null
  );
});

test('the fresh gate decision rejects terminal fresh states on an unchanged green head', async () => {
  const state = { headSha: 'a'.repeat(40), state: 'OPEN' } as PrActState;
  const gate = { ok: true, blockers: [] } as unknown as ExitGate;
  const res: GateWaitResult = { state, gate, timedOut: false, polls: 1 };
  for (const terminal of ['MERGED', 'CLOSED']) {
    let invalidations = 0;
    const decision = await freshGateDecision(
      async () => ({ state: { ...state, state: terminal }, gate }),
      res,
      () => {
        invalidations += 1;
      }
    );
    assert.equal(
      decision,
      null,
      `${terminal} with an unchanged head and an ok gate must re-enter the gate, ` +
        'not ride the green decision into a doomed direct merge mutation'
    );
    assert.equal(invalidations, 1, `${terminal}: the shared cache is still invalidated`);
  }
});

test('direct and auto merge failure classification treats wrapper quota as terminal', () => {
  const quota =
    'Error: this Devin session made 10 gh calls in the current minute, its limit. ' +
    'gh was blocked by Devin, not by GitHub. Retry in 12s.';
  // tryDirectLand receives an Error; enableAutoMerge receives ghTry's stderr
  // text. Both shapes must classify identically so neither path cascades.
  assert.equal(directMergeFailureMode(new Error(quota)), 'quota');
  assert.equal(directMergeFailureMode(quota), 'quota');
  assert.equal(
    directMergeFailureMode(new Error('base branch policy prohibits the merge')),
    'refusal'
  );
});
