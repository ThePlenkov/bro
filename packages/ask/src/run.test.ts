import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAskPlan } from './plan.ts';
import { applyAskPlan, type AskPlanResult } from './run.ts';
import type { AskerTransport, TransportRegistry } from './transports.ts';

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
      assert.deepEqual(printed.asks['slow-ok'], { asker: 'good', answer: 'good:p' });
      assert.equal(printed.asks.bad?.asker, 'broken');
      assert.match(printed.asks.bad?.error ?? '', /broken.*failed intentionally/);
      assert.equal(Object.hasOwn(printed.asks, '__proto__'), true);
      assert.deepEqual(printed.asks['__proto__'], { asker: 'good', answer: 'good:p' });
    }
  );
});
