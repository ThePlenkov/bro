import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSignal as createSolidSignal } from 'solid-js';
import plugin, { beadMetadata, formatBeadAge } from './tui.tsx';

const dir = mkdtempSync(join(tmpdir(), 'bro-octui-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Toast {
  title?: string;
  message: string;
  variant?: string;
}

interface Attention {
  title?: string;
  message: string;
  sound?: { name?: string; volume?: number };
}

/** A TUI context with just the surfaces the plugin touches. The RPC
 *  client is a stub — the contract is what matters, not the wire. */
function harness(
  options: {
    board?: unknown;
    boardFails?: boolean;
    boardFailsOnce?: boolean;
    location?: string | null;
    serverPlugin?: 'active' | 'absent' | 'no-api';
  } = {}
) {
  const toasts: Toast[] = [];
  const attention: Attention[] = [];
  const layers: {
    commands?: {
      id?: string;
      slash?: { name?: string };
      run?: (input?: string) => void | false | Promise<void>;
    }[];
  }[] = [];
  const slots: { claim: { append?: string }; rendered: unknown }[] = [];
  const panelOpens: string[] = [];
  const boardCalls: { input: unknown; options: unknown }[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const board =
    options.board === undefined
      ? {
          dirty: 0,
          inWork: [{ id: 'bro-a', title: 'in flight' }],
          ready: [{ id: 'bro-b', title: 'next up' }],
          readyTotal: 3,
          agents: [],
          fleetMax: 2,
          runs: [],
          worktrees: [],
          attention: 0,
        }
      : options.board;

  // the host's plugin inventory — the server plugin defaults to active
  // because the harness board stub simulates a working server; the
  // readiness tests override it to 'absent' (still loading)
  const pluginEntries: unknown[] =
    options.serverPlugin === 'absent' ? [] : [{ id: 'bro', state: { status: 'active' } }];
  const dataListeners = new Set<(event: unknown) => void>();

  const [hostLocation, setHostLocation] = createSolidSignal<{ directory: string } | undefined>(
    options.location === null ? undefined : { directory: options.location ?? dir }
  );
  const ctx = {
    get location() {
      return hostLocation();
    },
    options: {},
    app: { version: '2.2.5', channel: 'latest' },
    theme: {
      text: {
        base: '#fff',
        muted: '#888',
        feedback: {
          info: { base: '#0af' },
          warning: { base: '#fa0' },
          error: { base: '#f00' },
          success: { base: '#0f0' },
        },
      },
    },
    client: {
      ...(options.serverPlugin === 'no-api'
        ? {}
        : {
            plugin: {
              list: async () => ({ data: [...pluginEntries] }),
            },
          }),
      rpc: () => ({
        board: async (input: unknown, callOptions: unknown) => {
          boardCalls.push({ input, options: callOptions });
          // the server half registers its RPC a moment after the TUI
          // starts — the first read can land before that
          if (options.boardFails || (options.boardFailsOnce && boardCalls.length === 1)) {
            throw new Error('server unreachable');
          }
          return board;
        },
        events: {
          on: (name: string, handler: (event: unknown) => void) => {
            listeners.set(name, handler);
            return () => listeners.delete(name);
          },
        },
      }),
    },
    keymap: { layer: (f: () => unknown) => layers.push(f() as never) },
    data: {
      listen: (handler: (event: unknown) => void) => {
        dataListeners.add(handler);
        return () => dataListeners.delete(handler);
      },
    },
    ui: {
      toast: { show: (t: Toast) => toasts.push(t) },
      slot: (claim: { append?: string; render: (input: unknown) => unknown }) => {
        slots.push({ claim, rendered: null });
        return () => {};
      },
      panel: { open: (name: string) => panelOpens.push(name) },
    },
    attention: {
      notify: async (a: Attention) => {
        attention.push(a);
        return { ok: true, notification: true, sound: true };
      },
    },
    storage: {
      store: (_k: string, o: { initial: { open: boolean } }) => [o.initial, async () => {}],
    },
  };

  return {
    ctx,
    toasts,
    attention,
    layers,
    slots,
    panelOpens,
    listeners,
    boardCalls: () => boardCalls.length,
    boardCallDetails: () => [...boardCalls],
    setLocation: (directory?: string) => {
      setHostLocation(directory === undefined ? undefined : { directory });
    },
    setServerPlugins: (entries: unknown[]) => {
      pluginEntries.length = 0;
      pluginEntries.push(...entries);
    },
    emitData: (event: unknown) => {
      for (const listener of [...dataListeners]) listener(event);
    },
  };
}

/** The SDK types `setup`'s result as `void | Cleanup` — our plugin always
 *  hands back a teardown, and a void one is a no-op. */
async function setup(h: ReturnType<typeof harness>): Promise<() => Promise<void>> {
  const teardown = await plugin.setup(h.ctx as never);
  return typeof teardown === 'function' ? async () => void (await teardown()) : async () => {};
}

/** Test rows are expected by construction; a missing one is a broken
 *  harness, so fail through an explicit throw rather than a non-null
 *  assertion the scanner cannot distinguish from production code. */
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected test value is missing');
  return value;
}

describe('tui loader shape', () => {
  test('the TUI part declares its own id and setup', () => {
    assert.equal(plugin.id, 'bro.cli');
    assert.equal(typeof plugin.setup, 'function');
  });
});

void describe('bead metadata', () => {
  void test('age buckets are deterministic', () => {
    const now = Date.parse('2026-02-01T00:00:00Z');
    assert.equal(formatBeadAge(now - 2 * 60_000, now), 'just now');
    assert.equal(formatBeadAge(now - 5 * 60 * 60_000, now), '5h');
    assert.equal(formatBeadAge(now - 3 * 24 * 60 * 60_000, now), '3d');
    assert.equal(formatBeadAge(Date.parse('2025-12-20T00:00:00Z'), now), '2025-12-20');
    assert.equal(formatBeadAge(undefined, now), undefined);
  });

  void test('priority and age compose only when present', () => {
    const now = Date.parse('2026-02-01T00:00:00Z');
    assert.equal(
      beadMetadata({ priority: 1, createdAt: now - 3 * 24 * 60 * 60_000 }, now),
      'P1 · 3d'
    );
    assert.equal(beadMetadata({ priority: 2 }, now), 'P2');
    assert.equal(beadMetadata({ createdAt: now - 60_000 }, now), 'just now');
    assert.equal(beadMetadata({}, now), '');
  });
});

describe('tui setup', () => {
  test('registers the /bro slash command and the board panel command', async () => {
    const h = harness();
    const teardown = await setup(h);
    const layer = required(h.layers[0]);
    const ids = (layer.commands ?? []).map(c => c.id);
    assert.ok(ids.includes('bro.status'));
    assert.ok(ids.includes('bro.board'));
    assert.equal(required((layer.commands ?? [])[0]).slash?.name, 'bro');
    await teardown();
  });

  test('claims the sidebar slot and the session panel', async () => {
    const h = harness();
    const teardown = await setup(h);
    const claimed = h.slots.map(s => s.claim.append);
    assert.ok(claimed.includes('sidebar.content'));
    assert.ok(claimed.includes('session.panel'));
    await teardown();
  });

  test('reads the board over the RPC contract', async () => {
    const h = harness();
    const teardown = await setup(h);
    // the refresh runs on setup — the board RPC was called and the
    // widget has a board to render
    assert.ok(h.slots.length >= 2);
    await teardown();
  });

  test('an unreachable server degrades to no board, never a throw', async () => {
    const h = harness({ boardFails: true });
    const teardown = await setup(h);
    assert.ok(h.slots.length >= 2);
    await teardown();
  });

  test('a failed first read retries — the server half registers a moment later', async () => {
    const h = harness({ boardFailsOnce: true });
    const teardown = await setup(h);
    assert.equal(h.boardCalls(), 1);
    // the retry ladder fills the window between the TUI's first read and
    // the server's RPC registration
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.equal(h.boardCalls(), 2);
    await teardown();
  });

  void test('a still-loading server plugin holds the first read — no premature board call (bro-oa7)', async () => {
    const h = harness({ serverPlugin: 'absent' });
    const teardown = await setup(h);
    await new Promise(resolve => setTimeout(resolve, 100));
    // the inventory says bro is not yet active — firing the board RPC
    // here is the boot-time 400 the gate exists to prevent
    assert.equal(h.boardCalls(), 0);
    await teardown();
  });

  void test('the first read fires once plugin.updated reports the server plugin active', async () => {
    const h = harness({ serverPlugin: 'absent' });
    const teardown = await setup(h);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(h.boardCalls(), 0);
    // registration completes host-side: the inventory flips and the
    // plugin.updated ping prompts the re-probe
    h.setServerPlugins([{ id: 'bro', state: { status: 'active' } }]);
    h.emitData({ details: { type: 'plugin.updated' } });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(h.boardCalls(), 1);
    await teardown();
  });

  void test('the readiness probe re-fires on its own cadence while the inventory stays absent', async () => {
    const h = harness({ serverPlugin: 'absent' });
    const teardown = await setup(h);
    // the gate re-probes every 500ms without ever touching the board
    // RPC — and the activation is picked up even when plugin.updated
    // is missed
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(h.boardCalls(), 0);
    h.setServerPlugins([{ id: 'bro', state: { status: 'active' } }]);
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(h.boardCalls(), 1);
    await teardown();
  });

  void test('an unreadable bro state degrades to an immediate read — never proof of absence', async () => {
    const h = harness({ serverPlugin: 'absent' });
    // bro IS in the inventory but the state tag is unrecognizable —
    // shape drift must fall back to reading, not hold the board back
    h.setServerPlugins([{ id: 'bro', state: {} }]);
    const teardown = await setup(h);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(h.boardCalls(), 1);
    await teardown();
  });

  void test('a host without the plugin API reads immediately — pre-fix behavior preserved', async () => {
    const h = harness({ serverPlugin: 'no-api' });
    const teardown = await setup(h);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(h.boardCalls(), 1);
    await teardown();
  });

  test('an attention event becomes a toast and a sound', async () => {
    const h = harness();
    const teardown = await setup(h);
    h.listeners.get('attention')?.({
      location: { directory: dir },
      data: { title: 'bro', message: 'PR #42 needs a fix', severity: 'error' },
    });
    assert.equal(h.toasts.length, 1);
    assert.equal(required(h.toasts[0]).variant, 'error');
    assert.match(required(h.toasts[0]).message, /PR #42/);
    assert.equal(h.attention.length, 1);
    assert.equal(required(h.attention[0]).sound?.name, 'error');
    await teardown();
  });

  test('a changed event refreshes the board', async () => {
    const h = harness();
    const teardown = await setup(h);
    assert.ok(h.listeners.has('changed'));
    await new Promise(resolve => setTimeout(resolve, 0));
    const initial = h.boardCalls();
    h.listeners.get('changed')?.({
      location: { directory: dir },
      data: { inWork: 1, ready: 1, agents: 0 },
    });
    assert.equal(h.boardCalls(), initial + 1);
    await teardown();
  });

  void test('board RPC calls keep the input empty and route through the current location', async () => {
    const h = harness();
    const teardown = await setup(h);
    assert.deepEqual(h.boardCallDetails()[0], {
      input: {},
      options: { location: { directory: dir } },
    });
    await teardown();
  });

  void test('an absent host location performs no default-location fallback fetch', async () => {
    const h = harness({ location: null });
    const teardown = await setup(h);
    assert.equal(h.boardCalls(), 0);
    await teardown();
  });

  void test('a cross-location attention event neither toasts nor notifies', async () => {
    const h = harness();
    const teardown = await setup(h);
    h.listeners.get('attention')?.({
      location: { directory: '/tmp/other-project' },
      data: { title: 'bro', message: 'foreign', severity: 'error' },
    });
    assert.equal(h.toasts.length, 0);
    assert.equal(h.attention.length, 0);
    await teardown();
  });

  void test('switching locations clears and refetches without relying on a board event', async () => {
    const h = harness();
    const teardown = await setup(h);
    await new Promise(resolve => setTimeout(resolve, 0));
    const initial = h.boardCalls();
    h.listeners.get('changed')?.({
      location: { directory: '/tmp/other-project' },
      data: { inWork: 1, ready: 1, agents: 0 },
    });
    assert.equal(h.boardCalls(), initial);

    const other = join(dir, 'other');
    h.setLocation(other);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    assert.equal(h.boardCalls(), initial + 1);
    assert.deepEqual(h.boardCallDetails().at(-1)?.options, { location: { directory: other } });
    await teardown();
  });

  test('the board command opens the panel', async () => {
    const h = harness();
    const teardown = await setup(h);
    const layer = required(h.layers[0]);
    const command = (layer.commands ?? []).find(c => c.id === 'bro.board');
    await command?.run?.();
    assert.deepEqual(h.panelOpens, ['bro.board']);
    await teardown();
  });

  test('the status command reports the board through a toast', async () => {
    const h = harness();
    const teardown = await setup(h);
    const layer = required(h.layers[0]);
    const command = (layer.commands ?? []).find(c => c.id === 'bro.status');
    await command?.run?.('status');
    assert.equal(h.toasts.length, 1);
    assert.match(required(h.toasts[0]).message, /in work: 1/);
    assert.match(required(h.toasts[0]).message, /ready: 3/);
    await teardown();
  });

  void test('a status response landing after a location switch is discarded', async () => {
    const h = harness();
    const teardown = await setup(h);
    const layer = required(h.layers[0]);
    const command = (layer.commands ?? []).find(c => c.id === 'bro.status');
    const pending = command?.run?.('status');
    h.setLocation(join(dir, 'other'));
    await pending;
    assert.equal(h.toasts.length, 0);
    await teardown();
  });

  test('teardown releases the subscriptions', async () => {
    const h = harness();
    const teardown = await setup(h);
    assert.ok(h.listeners.size >= 2);
    await teardown();
    assert.equal(h.listeners.size, 0);
  });
});
