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
import { capture, inside, tmpDir } from './testrepo.ts';
import { PLUGINS } from '../plugins.ts';
import { askFanout, runAskCommand } from './ask.ts';

const CONFIG = {
  ask: {
    askers: {
      g1: { role: 'advisor', transport: 'cli', command: ['echo', '{prompt}'], promptIn: 'argv' },
      g2: { role: 'advisor', transport: 'cli', command: ['cat'] },
    },
  },
};

/** tmp dir with two cli-transport askers — g1 echoes (argv prompt),
 *  g2 cats (stdin prompt); both answer the prompt verbatim. */
function askFixture(): string {
  const dir = tmpDir('bro-ask-cmd-');
  writeFileSync(join(dir, 'bro.config.json'), JSON.stringify(CONFIG));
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
    await inside(dir, dir, async () => {
      const { code, out } = await capture(() =>
        runAskCommand(['--role', 'advisor', 'hello'], PLUGINS)
      );
      assert.equal(code, 0, out.join('\n'));
      const parsed = JSON.parse(out.join('\n')) as { ok: boolean; asks: Record<string, unknown> };
      assert.equal(parsed.ok, true);
      assert.deepEqual(Object.keys(parsed.asks), ['g1', 'g2']);
    });
  });

  test('--agents × --role via the command narrows to one', async () => {
    const dir = askFixture();
    await inside(dir, dir, async () => {
      const { code, out } = await capture(() =>
        runAskCommand(['--agents', 'g1', '--role', 'advisor', 'q'], PLUGINS)
      );
      assert.equal(code, 0, out.join('\n'));
      const parsed = JSON.parse(out.join('\n')) as { asks: Record<string, unknown> };
      assert.deepEqual(Object.keys(parsed.asks), ['g1']);
    });
  });

  test('no selector and no plan → the loud refusal, exit 1', async () => {
    const dir = askFixture();
    await inside(dir, dir, async () => {
      const { code, err } = await capture(() => runAskCommand(['q'], PLUGINS));
      assert.equal(code, 1);
      assert.match(err.join('\n'), /no askers match/);
      assert.match(err.join('\n'), /g1\(advisor\), g2\(advisor\)/);
    });
  });

  test('--plan runs a kind = "ask" file and prints the merged JSON', async () => {
    const dir = askFixture();
    writeFileSync(
      join(dir, 'a.toml'),
      `kind = "ask"
version = 1

[[steps]]
id = "one"
asker = "g1"
prompt = "plan q"
`
    );
    await inside(dir, dir, async () => {
      const { code, out } = await capture(() => runAskCommand(['--plan', 'a.toml'], PLUGINS));
      assert.equal(code, 0, out.join('\n'));
      const parsed = JSON.parse(out.join('\n')) as {
        ok: boolean;
        asks: Record<string, { asker: string; answer?: string }>;
      };
      assert.equal(parsed.ok, true);
      assert.deepEqual(Object.keys(parsed.asks), ['one']);
      assert.equal(parsed.asks.one?.answer, 'plan q');
    });
  });

  test('--plan with a foreign kind refuses loud', async () => {
    const dir = askFixture();
    writeFileSync(join(dir, 'q.toml'), 'kind = "query"\n[[steps]]\nid = "s"\ngraphql = "{ a }"\n');
    await inside(dir, dir, async () => {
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
});
