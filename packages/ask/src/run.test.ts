import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { scrubEnv } from '@broject/core';
import { parseAskPlan } from './plan.ts';
import { applyAskPlan, runAskPlan, type AskPlanResult } from './run.ts';
import type { AskerTransport, TransportRegistry } from './transports.ts';

after(scrubEnv(['XDG_STATE_HOME']));

async function withConfig<T>(
  askers: Record<string, unknown>,
  fn: (dir: string) => Promise<T>
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'bro-ask-run-'));
  await writeFile(
    join(dir, 'bro.config.json'),
    JSON.stringify({ ask: { concurrency: 2, askers } }, null, 2)
  );
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; output: string }> {
  const original = process.stdout.write;
  let output = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await fn();
    return { code, output };
  } finally {
    process.stdout.write = original;
  }
}

test('merge is declaration-ordered, per-step errors attributed, ok=false on any failure', async () => {
  const plan = parseAskPlan({
    kind: 'ask',
    version: 1,
    steps: [
      { id: 'slow-ok', asker: 'good', prompt: 'p' },
      { id: 'bad', asker: 'broken', prompt: 'p' },
      { id: '__proto__', asker: 'good', prompt: 'p' },
    ],
  });
  const fakeRegistry: TransportRegistry = new Map<string, AskerTransport>([
    [
      'fake',
      async (asker, prompt) => {
        if (asker.name === 'broken') {
          throw new Error(`${asker.name} failed intentionally`);
        }
        if (prompt === 'p') {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return `${asker.name}:${prompt}`;
      },
    ],
  ]);

  await withConfig(
    {
      good: { role: 'search', transport: 'fake' },
      broken: { role: 'search', transport: 'fake' },
    },
    async dir => {
      const { code, output } = await captureStdout(() =>
        applyAskPlan(plan, dir, { transports: fakeRegistry })
      );
      assert.equal(code, 1);
      const printed = JSON.parse(output) as AskPlanResult;
      assert.equal(printed.ok, false);
      assert.deepEqual(Object.keys(printed.asks), ['slow-ok', 'bad', '__proto__']);
      assert.deepEqual(printed.asks['slow-ok'], { id: 'slow-ok', asker: 'good', answer: 'good:p' });
      assert.equal(printed.asks.bad?.asker, 'broken');
      assert.match(printed.asks.bad?.error ?? '', /broken.*failed intentionally/);
      assert.equal(Object.hasOwn(printed.asks, '__proto__'), true);
      assert.deepEqual(printed.asks['__proto__'], {
        id: '__proto__',
        asker: 'good',
        answer: 'good:p',
      });
    }
  );
});

test('a failed MCP tool is an attributed error, not an answer or a lost sibling', async () => {
  const command = [process.execPath, 'src/fixtures/echo-mcp-server.mjs'];
  await withConfig(
    {
      bad: { role: 'search', transport: 'mcp', command, tool: 'failed' },
      good: { role: 'search', transport: 'cli', command: ['cat'] },
    },
    async dir => {
      const result = await runAskPlan(
        {
          steps: [
            { id: 'one', asker: 'bad', prompt: 'p' },
            { id: 'two', asker: 'good', prompt: 'sibling' },
          ],
        },
        dir
      );
      assert.equal(result.ok, false);
      assert.equal(result.asks.one.asker, 'bad');
      assert.equal(result.asks.one.error, 'bad: MCP tool "failed" failed: tool unavailable');
      assert.deepEqual(result.asks.one.errorInfo, { errorClass: 'McpTool' });
      assert.equal(result.asks.one.answer, undefined);
      assert.equal(result.asks.two.answer, 'sibling');
    }
  );
});

test('one discovery per run; concurrent tool results are correlated by id, not arrival', async () => {
  const command = [process.execPath, 'src/fixtures/echo-mcp-server.mjs'];
  const shared = { role: 'search', transport: 'mcp', command, tool: 'pair', timeoutSec: 3 };
  await withConfig({ shared }, async dir => {
    const steps = ['first', 'second'].map(id => ({ id, asker: 'shared', prompt: id }));
    for (let run = 0; run < 2; run++) {
      const result = await runAskPlan({ steps }, dir);
      assert.equal(result.asks.first.answer, 'first');
      assert.equal(result.asks.second.answer, 'second');
    }
  });
});

function runSerialMcp(prompts: string[]) {
  const command = [process.execPath, 'src/fixtures/echo-mcp-server.mjs'];
  const shared = { role: 'search', transport: 'mcp', command, tool: 'serial', timeoutSec: 3 };
  const steps = prompts.map(id => ({ id, asker: 'shared', prompt: id }));
  return withConfig({ shared }, dir => runAskPlan({ concurrency: 1, steps }, dir));
}

test('a stdio timeout rejects only that step and ignores its late reply on the same child', async () => {
  const { asks } = await runSerialMcp(['before', 'stall', 'after']);
  assert.match(asks.before.answer ?? '', /:before$/);
  assert.deepEqual(asks.stall.errorInfo, { errorClass: 'Timeout' });
  assert.match(asks.stall.error ?? '', /shared: .*timed out.*serial/);
  assert.equal(asks.after.answer, asks.before.answer?.replace(':before', ':after'));
});

test('a real stdio exit allows the next step to initialize a fresh child', async () => {
  const { asks } = await runSerialMcp(['exit', 'next']);
  assert.deepEqual(asks.exit.errorInfo, { errorClass: 'ProcessExit', exitCode: 0 });
  assert.match(asks.next.answer ?? '', /:next$/);
});

test('an exited stdio server is evicted even while a descendant holds stderr', async () => {
  const { asks } = await runSerialMcp(['before', 'exit-with-stderr', 'after']);
  assert.match(asks.before.answer ?? '', /:before$/);
  assert.deepEqual(asks['exit-with-stderr'].errorInfo, { errorClass: 'Timeout' });
  assert.equal(asks.after.errorInfo, undefined);
  assert.match(asks.after.answer ?? '', /:after$/);
  assert.notEqual(asks.after.answer, asks.before.answer?.replace(':before', ':after'));
});

const cat = { role: 'search', transport: 'cli', command: ['cat'] };

test('integer-like and escaped ids survive JSON in declaration order without collisions', async () => {
  const ids = ['10', '2', '1', '~1', '01', '__proto__', '0', '~~1'];
  const steps = ids.map(id => ({ id, asker: 'cat', prompt: `question ${id}` }));
  await withConfig({ cat }, async dir => {
    const result = await runAskPlan({ steps }, dir);
    assert.equal(Object.getPrototypeOf(result.asks), null);
    const { code, output } = await captureStdout(() => applyAskPlan({ steps }, dir));
    assert.equal(code, 0);
    const printed = JSON.parse(output) as AskPlanResult;
    assert.deepEqual(Object.keys(printed.asks), [
      '~10',
      '~2',
      '~1',
      '~~1',
      '01',
      '__proto__',
      '~0',
      '~~~1',
    ]);
    assert.deepEqual(
      Object.values(printed.asks),
      ids.map(id => ({
        id,
        asker: 'cat',
        answer: `question ${id}`,
      }))
    );
  });
});

test('validate all plan askers before the first dispatch', async () => {
  let dispatched = false;
  const transports: TransportRegistry = new Map([
    [
      'probe',
      async () => {
        dispatched = true;
        return 'too early';
      },
    ],
  ]);
  const steps = [
    { id: 'first', asker: 'known', prompt: 'p' },
    { id: 'second', asker: 'absent', prompt: 'q' },
  ];
  await withConfig({ known: { role: 'search', transport: 'probe' } }, async dir => {
    await assert.rejects(
      () => runAskPlan({ steps }, dir, { transports }),
      /second.*unknown asker.*absent.*ask\.askers/
    );
    assert.equal(dispatched, false);
  });
});

test('the fan-out deadline caps running steps and prevents queued work starting late', async () => {
  const slow = { ...cat, command: [process.execPath, '-e', 'setTimeout(() => {}, 1800)'] };
  await withConfig({ slow, cat }, async dir => {
    const steps = ['slow', 'cat'].map(asker => ({ id: asker, asker, prompt: 'q' }));
    const result = await runAskPlan({ concurrency: 1, steps }, dir, { timeoutSec: 0.2 });
    assert.equal(result.ok, false);
    assert.match(result.asks.slow.error ?? '', /timed out/);
    assert.match(result.asks.cat.error ?? '', /timed out/);
  });
});

test('a caller budget can shorten but never extend the configured timeout', async () => {
  const probe = { role: 'search', transport: 'probe', timeoutSec: 1 };
  await withConfig({ probe }, async dir => {
    const result = await runAskPlan({ steps: [{ id: 'one', asker: 'probe', prompt: 'p' }] }, dir, {
      timeoutSec: 999,
      transports: new Map([['probe', async ({ entry }) => String(entry.timeoutSec)]]),
    });
    assert.equal(result.asks.one.answer, '1');
  });
});

test('step diagnostics preserve structured exit code and signal apart from stderr', async () => {
  const exit = {
    ...cat,
    command: [process.execPath, '-e', 'console.error("private"); process.exitCode = 7'],
  };
  const signal = {
    ...cat,
    command: [process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'],
  };
  await withConfig({ exit, signal }, async dir => {
    const steps = ['exit', 'signal'].map(asker => ({ id: asker, asker, prompt: 'x' }));
    const result = await runAskPlan({ steps }, dir);
    assert.doesNotMatch(result.asks.exit.error ?? '', /private/);
    assert.match(result.asks.exit.error ?? '', /exit: exited 7/);
    assert.deepEqual(result.asks.exit.errorInfo, { errorClass: 'ProcessExit', exitCode: 7 });
    assert.deepEqual(result.asks.signal.errorInfo, {
      errorClass: 'ProcessExit',
      signal: 'SIGTERM',
    });
  });
});
