/** askers plane — the descriptor contract: the `ask` verb fans out
 *  through the same askFanout core `bro ask` runs, the registry read
 *  exposes askers + roles, and the MCP tool surface (bro_askers_ask,
 *  bro_askers_list, bro_askers_registry) falls out of the descriptor
 *  fields with no special-casing. Bad args are client bugs
 *  (PlaneVerbError → 400); the loud empty-selection refusal maps to the
 *  same vocabulary. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PlaneVerbError } from '@broject/core';
import type { AskPlanResult } from '@broject/ask';
import { tmpDir } from '../commands/testrepo.ts';
import { askFixtures } from '../commands/ask-testkit.ts';
import { askersPlane, type AskerRow } from './askers.ts';

const { calls, fixture: askersFixture } = askFixtures();

function plane(dir = askersFixture()) {
  return askersPlane({ dir, connectors: {} });
}

describe('askers plane descriptor', () => {
  test('shape — name, one read, one wired verb, allowlists, cli twins', () => {
    const p = plane();
    assert.equal(p.name, 'askers');
    assert.deepEqual(p.reads, ['registry']);
    assert.deepEqual(p.verbs, ['ask']);
    assert.deepEqual(p.mcpVerbs, ['ask']);
    assert.deepEqual(p.restVerbs, ['ask']);
    // the transport surface is generated from these fields — the MCP
    // tools are bro_askers_ask (verb), bro_askers_registry (read) and
    // bro_askers_list (implicit list), no per-plane special-casing
    const ops = [...p.reads, ...(p.mcpVerbs ?? []), ...(p.restVerbs ?? [])];
    assert.deepEqual([...new Set(ops)].sort(), ['ask', 'registry']);
    assert.deepEqual(p.cli, { ask: 'ask', registry: 'ask' });
  });

  test('verbArgs.ask requires prompt via anyOf and types the selectors', () => {
    const schema = plane().verbArgs?.['ask'] as Record<string, unknown>;
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.anyOf, [{ required: ['prompt'] }]);
    const props = schema.properties as Record<string, { type: string }>;
    assert.equal(props.prompt?.type, 'string');
    assert.equal(props.role?.type, 'string');
    assert.equal(props.agents?.type, 'array');
    assert.equal(props.timeoutSec?.type, 'number');
  });

  test('capabilities — read always, ask only when askers are configured', async () => {
    const withAskers = await plane().capabilities();
    assert.equal(withAskers.read, true);
    assert.equal(withAskers.ask, true);
    const emptyDir = tmpDir('bro-askers-plane-');
    const without = await plane(emptyDir).capabilities();
    assert.equal(without.ask, false);
  });
});

describe('askers plane registry', () => {
  test('list rows are { id, role, transport } in config order', async () => {
    const rows = await plane().list();
    assert.deepEqual(rows, [
      { id: 'g1', role: 'advisor', transport: 'cli' },
      { id: 'g2', role: 'advisor', transport: 'cli' },
    ] satisfies AskerRow[]);
  });

  test('get resolves one row by asker name, unknown is undefined', async () => {
    const p = plane();
    assert.deepEqual(await p.get('g2'), { id: 'g2', role: 'advisor', transport: 'cli' });
    assert.equal(await p.get('nope'), undefined);
  });

  test('the registry read returns askers + roles, config read fresh per call', async () => {
    const dir = askersFixture();
    const p = plane(dir);
    assert.deepEqual(await p.read('registry'), {
      askers: [
        { id: 'g1', role: 'advisor', transport: 'cli' },
        { id: 'g2', role: 'advisor', transport: 'cli' },
      ],
    });
    // config can change between calls — a later asker shows up without
    // re-creating the plane
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({
        ask: {
          askers: {
            g1: { role: 'advisor', transport: 'cli', command: ['cat'] },
            g3: { role: 'scout', transport: 'cli', command: ['cat'] },
          },
        },
      })
    );
    assert.deepEqual(await p.read('registry'), {
      askers: [
        { id: 'g1', role: 'advisor', transport: 'cli' },
        { id: 'g3', role: 'scout', transport: 'cli' },
      ],
    });
  });
});

describe('askers plane exec — ask', () => {
  test('exec fans out through askFanout — role selection, merged answers', async () => {
    const res = (await plane().exec('ask', { prompt: 'hello', role: 'advisor' })) as AskPlanResult;
    assert.equal(res.ok, true);
    assert.deepEqual(Object.keys(res.asks), ['g1', 'g2']);
    assert.equal(res.asks.g1?.answer, 'hello');
    assert.equal(res.asks.g2?.answer, 'hello');
    assert.deepEqual(
      calls.map(event => event.kind),
      ['ask.fanout', 'ask.step', 'ask.step']
    );
    assert.doesNotMatch(JSON.stringify(calls), /hello/);
  });

  test('timeoutSec bounds the real transport even when the configured limit is longer', async () => {
    const dir = askersFixture({
      slow: {
        role: 'advisor',
        transport: 'cli',
        timeoutSec: 5,
        command: [process.execPath, '-e', 'setTimeout(() => console.log("too late"), 1200)'],
      },
    });
    const res = (await plane(dir).exec('ask', {
      prompt: 'q',
      agents: ['slow'],
      timeoutSec: 0.15,
    })) as AskPlanResult;
    assert.equal(res.ok, false);
    assert.match(res.asks.slow.error ?? '', /slow.*timed out/);
    assert.deepEqual(calls[1].payload, {
      asker: 'slow',
      ok: false,
      error: { errorClass: 'Timeout' },
    });
  });

  for (const [field, bad] of [
    ['prompt', { prompt: ' \t' }],
    ['plan', { plan: 'a.toml' }],
    ['source', { source: 'not-the-caller' }],
    ['agents', { agents: ['g1', '  '] }],
    ['absent', { agents: ['g1', 'absent'] }],
    ['timeoutSec', { timeoutSec: Number.MAX_VALUE }],
  ] as const) {
    test(`refuses invalid ${field} before dispatch`, async () => {
      const p = plane();
      await assert.rejects(
        () => p.exec('ask', { prompt: 'question', role: 'advisor', ...bad }),
        (error: unknown) => {
          assert.ok(error instanceof PlaneVerbError);
          assert.ok(error.message.includes(field), error.message);
          return true;
        }
      );
      assert.deepEqual(calls, []);
    });
  }

  test('bad args are client bugs — PlaneVerbError, never a silent cast', async () => {
    const p = plane();
    await assert.rejects(() => p.exec('ask', {}), PlaneVerbError);
    await assert.rejects(() => p.exec('ask', { prompt: 42 }), PlaneVerbError);
    await assert.rejects(() => p.exec('ask', { prompt: 'x', agents: 'g1' }), PlaneVerbError);
    await assert.rejects(() => p.exec('ask', { prompt: 'x', agents: [42] }), PlaneVerbError);
    await assert.rejects(() => p.exec('ask', { prompt: 'x', timeoutSec: '10' }), PlaneVerbError);
    await assert.rejects(() => p.exec('__bogus__', { prompt: 'x' }), PlaneVerbError);
  });

  test('an empty selection is the loud refusal mapped to PlaneVerbError', async () => {
    const p = plane();
    await assert.rejects(
      () => p.exec('ask', { prompt: 'x' }),
      (err: unknown) => {
        assert.ok(err instanceof PlaneVerbError, String(err));
        assert.match(err.message, /no askers match/);
        assert.match(err.message, /g1\(advisor\), g2\(advisor\)/);
        return true;
      }
    );
  });
});
