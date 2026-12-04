/** `engines(dir)` production-map tests (specs/bro-qjji2.10.md §engine
 *  map): the factory binds all seven slots the contract formula uses,
 *  the judge slot is a stageDispatch (invoke + the safe recheck), the
 *  accept/fleet/act-gate/learn seams are the stage factories over their
 *  production deps, and building the map in a bare checkout does not
 *  require a configured judge or review connector (both resolve lazily
 *  on first use). */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { JudgeUnavailable, UnknownProviderError } from '@broject/core';
import { type EngineHandler, type EngineMap, memoryJournal } from '@broject/pipeline';
import { initRepo, inside, insideAsync } from './commands/testrepo.ts';
import { delegatedJudge, engines } from './pipeline-engines.ts';

const SLOTS = ['judge', 'intake', 'fleet', 'e2e', 'accept', 'act-gate', 'learn'] as const;

/** An EngineMap value is an invoke-only EngineFn or an EngineHandler —
 *  normalize to the handler shape for assertions. */
function asHandler(v: EngineMap[keyof EngineMap]): EngineHandler {
  if (typeof v === 'function') {
    return { invoke: v };
  }
  assert.ok(v !== undefined && typeof v === 'object', 'engine slot must be bound');
  return v as EngineHandler;
}

describe('production engines(dir)', () => {
  test('binds all seven slots the contract formula uses', () => {
    const { root, main } = initRepo('bro-engines-map-');
    inside(main, root, () => {
      const map = engines(main);
      for (const slot of SLOTS) {
        assert.ok(map[slot] !== undefined, `engine slot "${slot}" must be bound`);
        const h = asHandler(map[slot]);
        assert.equal(typeof h.invoke, 'function', `${slot}.invoke must be a function`);
      }
    });
  });

  test('the judge slot is a stageDispatch — invoke AND the safe recheck', () => {
    const { root, main } = initRepo('bro-engines-judge-');
    inside(main, root, () => {
      const map = engines(main);
      const judge = asHandler(map.judge);
      // stageDispatch always binds recheck — the conservative park for
      // spawn-like intents and bounded re-fire for read intents
      assert.equal(typeof judge.recheck, 'function', 'judge.recheck must be bound');
    });
  });

  test('the single-stage slots are EngineHandlers over their factories', () => {
    const { root, main } = initRepo('bro-engines-slots-');
    inside(main, root, () => {
      const map = engines(main);
      // intake/verify/accept/act-gate/capture stage factories return
      // EngineHandler — invoke present on each
      for (const slot of ['intake', 'e2e', 'accept', 'act-gate', 'learn', 'fleet'] as const) {
        const h = asHandler(map[slot]);
        assert.equal(typeof h.invoke, 'function', `${slot}.invoke must be a function`);
      }
    });
  });

  test('S7: the evidence slot is bound so the drive-tick wake pass resumes ship runs', async () => {
    const { root, main } = initRepo('bro-engines-evidence-');
    await insideAsync(main, root, async () => {
      const h = asHandler(engines(main).evidence);
      assert.equal(typeof h.recheck, 'function', 'evidence.recheck must be bound');
      // no landed PR on the ctx → unverifiable, never green (R9) — and
      // the review host is never resolved for it
      const out = await h.invoke({
        runId: 'r1',
        item: 'bro-1',
        stage: { name: 'evidence', engine: 'evidence', verdicts: ['proven'] } as never,
        attempt: 1,
        ctx: {},
        journal: memoryJournal('r1'),
      });
      assert.deepEqual(
        typeof out === 'object' && 'verdict' in out ? out.verdict : out,
        'unverifiable'
      );
    });
  });

  test('building the map needs no judge or review connector configured', () => {
    const { root, main } = initRepo('bro-engines-lazy-');
    inside(main, root, () => {
      // a bare checkout has no connectors.judge/reviews — the lazy seams
      // must not resolve them at map-build time
      assert.doesNotThrow(() => engines(main));
    });
  });

  test('admitIntents and formula provenance options are accepted', () => {
    const { root, main } = initRepo('bro-engines-opts-');
    inside(main, root, () => {
      const map = engines(main, {
        formula: 'test-formula',
        formulaSha: 'abc123',
        admitIntents: ['spawn', 'gate'],
      });
      assert.ok(map.judge !== undefined);
    });
  });
});

describe('delegatedJudge — a misconfigured judge fails loud (BRO-21 R3)', () => {
  test('an unknown provider is a config error — it propagates, never a hand-back', () => {
    const { root, main } = initRepo('bro-engines-deleg-bad-');
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ judge: { provider: 'nope' } }));
    // the global layer reads $XDG_CONFIG_HOME/bro — pin it to an empty
    // tmp so an operator's global `providers.nope` cannot resolve it
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'bro-engines-xdg-'));
    try {
      inside(main, root, () => {
        assert.throws(
          () => delegatedJudge(main),
          (e: unknown) => e instanceof UnknownProviderError && !(e instanceof JudgeUnavailable)
        );
      });
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});
