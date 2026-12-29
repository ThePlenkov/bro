/** `bro ask` — the fan-out command and its shared core (askFanout).
 *  Real config file + real cli transports (echo/cat): role selection
 *  returns every matching asker, the agents×role intersection narrows
 *  to one, and an unselector'd ask is the loud empty-selection refusal
 *  that names the configured askers and their roles (spec-critical —
 *  never an all-askers default). --plan runs a `kind = "ask"` file over
 *  the same pipeline `bro run` uses. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AskPlanResult } from '@broject/ask';
import { capture, insideAsync } from './testrepo.ts';
import { PLUGINS, runPlanFile } from '../plugins.ts';
import { askFanout, runAskCommand } from './ask.ts';
import { askFixtures } from './ask-testkit.ts';

const { calls, fixture: askFixture } = askFixtures();

function planFixture(asker = 'g1'): string {
  const dir = askFixture();
  const steps = ['10', '2', '1'].map(
    id => `[[steps]]
id = "${id}"
asker = "${asker}"
prompt = "plan q ${id}"`
  );
  writeFileSync(join(dir, 'a.toml'), ['kind = "ask"', 'version = 1', ...steps].join('\n'));
  return dir;
}

describe('askFanout', () => {
  test('role selection asks every matching asker, answers merged by asker name', async () => {
    const dir = askFixture();
    const res = await askFanout(dir, { prompt: 'hello', role: 'advisor' });
    assert.equal(res.ok, true);
    assert.deepEqual(Object.keys(res.asks), ['g1', 'g2']);
    assert.equal(res.asks.g1?.asker, 'g1');
    assert.equal(res.asks.g1?.answer, 'hello');
    assert.equal(res.asks.g2?.answer, 'hello');
  });

  test('agents × role intersection narrows to the one asker', async () => {
    const dir = askFixture();
    const res = await askFanout(dir, { prompt: 'q', agents: ['g1'], role: 'advisor' });
    assert.equal(res.ok, true);
    assert.deepEqual(Object.keys(res.asks), ['g1']);
  });

  test('no selector is the loud empty-selection refusal — askers and roles named', async () => {
    const dir = askFixture();
    await assert.rejects(
      () => askFanout(dir, { prompt: 'q' }),
      (err: unknown) => {
        assert.ok(err instanceof Error, String(err));
        assert.match(err.message, /no askers match/);
        assert.match(err.message, /g1\(advisor\)/);
        assert.match(err.message, /g2\(advisor\)/);
        return true;
      }
    );
  });

  test('a selector matching nothing refuses loud too', async () => {
    const dir = askFixture();
    await assert.rejects(
      () => askFanout(dir, { prompt: 'q', role: 'no-such-role' }),
      /g1\(advisor\)/
    );
  });
});

describe('bro ask', () => {
  test('prompt mode prints the merged fan-out JSON, exit 0', async () => {
    const dir = askFixture();
    await insideAsync(dir, dir, async () => {
      const { code, out } = await capture(() =>
        runAskCommand(['--role', 'advisor', 'hello'], PLUGINS)
      );
      assert.equal(process.cwd(), dir, 'the async run must keep its fixture');
      assert.equal(code, 0, out.join('\n'));
      const parsed = JSON.parse(out.join('\n')) as AskPlanResult;
      assert.equal(parsed.ok, true);
      assert.deepEqual(Object.keys(parsed.asks), ['g1', 'g2']);
      assert.deepEqual(
        calls.map(e => e.kind),
        ['ask.fanout', 'ask.step', 'ask.step']
      );
      assert.deepEqual(calls[0].payload, { selection: ['g1', 'g2'] });
      assert.doesNotMatch(JSON.stringify(calls), /hello/);
    });
  });

  test('--agents × --role via the command narrows to one', async () => {
    const dir = askFixture();
    await insideAsync(dir, dir, async () => {
      const { code, out } = await capture(() =>
        runAskCommand(['--agents', 'g1', '--role', 'advisor', 'q'], PLUGINS)
      );
      assert.equal(code, 0, out.join('\n'));
      const parsed = JSON.parse(out.join('\n')) as AskPlanResult;
      assert.deepEqual(Object.keys(parsed.asks), ['g1']);
    });
  });

  test('no selector and no plan → the loud refusal, exit 1', async () => {
    const dir = askFixture();
    await insideAsync(dir, dir, async () => {
      const { code, err } = await capture(() => runAskCommand(['q'], PLUGINS));
      assert.equal(code, 1);
      assert.match(err.join('\n'), /no askers match/);
      assert.match(err.join('\n'), /g1\(advisor\), g2\(advisor\)/);
    });
  });

  for (const [name, execute] of [
    ['ask --plan', () => runAskCommand(['--plan', 'a.toml'], PLUGINS)],
    ['run', () => runPlanFile(['a.toml'])],
  ] as const) {
    test(`${name} records one sourced fan-out and ordered steps, even on one asker`, async () => {
      const dir = planFixture();
      await insideAsync(dir, dir, async () => {
        const { code, out, err } = await capture(execute);
        assert.equal(code, 0, err.join('\n'));
        const parsed = JSON.parse(out.join('\n')) as AskPlanResult;
        assert.equal(parsed.ok, true);
        const ids = ['10', '2', '1'];
        assert.deepEqual(
          Object.values(parsed.asks),
          ids.map(id => ({
            id,
            asker: 'g1',
            answer: `plan q ${id}`,
          }))
        );
        assert.deepEqual(
          calls.map(e => e.kind),
          ['ask.fanout', 'ask.step', 'ask.step', 'ask.step']
        );
        assert.deepEqual(calls[0].payload, { selection: ['g1'], planSource: 'a.toml' });
        assert.deepEqual(
          calls.slice(1).map(e => e.key),
          ids.map(id => `${calls[0].key}:${id}`)
        );
        assert.doesNotMatch(JSON.stringify(calls), /plan q/);
      });
    });
  }

  for (const selector of ['--agents', '--role']) {
    test(`--plan refuses ${selector} before asking anyone`, async () => {
      const dir = planFixture();
      await insideAsync(dir, dir, async () => {
        const { code, err, out } = await capture(() =>
          runAskCommand(['--plan', 'a.toml', selector, 'g1'], PLUGINS)
        );
        assert.equal(code, 2);
        assert.match(err.join('\n'), /--plan/);
        assert.ok(err.join('\n').includes(selector));
        assert.deepEqual(out, []);
        assert.deepEqual(calls, []);
      });
    });
  }

  test('an unconfigured plan asker names the binding and never starts the run', async () => {
    const dir = planFixture('missing');
    await insideAsync(dir, dir, async () => {
      const { code, err } = await capture(() => runAskCommand(['--plan', 'a.toml'], PLUGINS));
      assert.equal(code, 1);
      assert.match(err.join('\n'), /10.*unknown asker.*ask\.askers\.missing/);
      assert.deepEqual(calls, []);
    });
  });

  test('a mixed list containing an unknown agent is not silently reduced', async () => {
    const dir = askFixture();
    await insideAsync(dir, dir, async () => {
      const { code, err } = await capture(() =>
        runAskCommand(['--agents=g2,absent', 'q'], PLUGINS)
      );
      assert.equal(code, 1);
      assert.match(err.join('\n'), /--agents.*absent/);
      assert.deepEqual(calls, []);
    });
  });

  test('fullAnswers opts into answer text, never verbatim subprocess diagnostics', async () => {
    const dir = askFixture(
      {
        cat: { role: 'r', transport: 'cli', command: ['cat'] },
        bad: {
          role: 'r',
          transport: 'cli',
          command: [
            process.execPath,
            '-e',
            'console.error("private-stderr"); process.exitCode = 7',
          ],
        },
      },
      true
    );
    await insideAsync(dir, dir, async () => {
      const { code, out } = await capture(() => runAskCommand(['--role', 'r', 'public'], PLUGINS));
      assert.equal(code, 1);
      const result = JSON.parse(out.join('\n')) as AskPlanResult;
      assert.equal(result.ok, false);
      assert.equal(result.asks.cat.answer, 'public');
      assert.match(result.asks.bad.error ?? '', /bad: exited 7/);
      assert.doesNotMatch(result.asks.bad.error ?? '', /private-stderr/);
      assert.deepEqual(calls[1].payload, { asker: 'cat', ok: true, digest: 'public' });
      assert.deepEqual(calls[2].payload, {
        asker: 'bad',
        ok: false,
        error: { errorClass: 'ProcessExit', exitCode: 7 },
      });
      assert.doesNotMatch(JSON.stringify(calls), /private-stderr/);
    });
  });

  test('--plan with a foreign kind refuses loud', async () => {
    const dir = askFixture();
    writeFileSync(join(dir, 'q.toml'), 'kind = "query"\n[[steps]]\nid = "s"\ngraphql = "{ a }"\n');
    await insideAsync(dir, dir, async () => {
      await assert.rejects(
        () => runAskCommand(['--plan', 'q.toml'], PLUGINS),
        /expected a kind = "ask" plan/
      );
    });
  });

  test('no args is a usage error, exit 2', async () => {
    const { code, err } = await capture(() => runAskCommand([], PLUGINS));
    assert.equal(code, 2);
    assert.match(err.join('\n'), /usage: bro ask/);
  });

  test('--help explains both modes on stdout and does not select any asker', async () => {
    const { code, out, err } = await capture(() => runAskCommand(['--help'], PLUGINS));
    assert.equal(code, 0);
    assert.match(out.join('\n'), /bro ask.*--agents.*--role/);
    assert.match(out.join('\n'), /bro ask --plan/);
    assert.deepEqual(err, []);
    assert.deepEqual(calls, []);
  });
});
