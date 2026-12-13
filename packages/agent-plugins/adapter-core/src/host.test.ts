import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  createBroDriver,
  sharedBinding,
  type BroContext,
  type BroHostApi,
  type BroHostBinding,
  type BroHostShape,
} from './host.ts';

interface TestCtx extends BroContext {
  notes: string[];
}

type Handlers = Map<string, (event: unknown, ctx: TestCtx) => unknown>;

function makeBinding(handlers: Handlers): BroHostBinding<TestCtx> {
  const shape: BroHostShape<TestCtx> = {
    kind: 'test',
    stop: 'session_stop',
    on(event, handler) {
      handlers.set(event, handler as (event: unknown, ctx: TestCtx) => unknown);
    },
    paint() {},
    notify(ctx, text) {
      ctx.notes.push(text);
    },
    refuseStop(reason) {
      return { blocked: reason };
    },
    stopAlreadyRefused: () => false,
  };
  return sharedBinding(shape);
}

const api: BroHostApi<TestCtx> = {
  registerCommand() {},
  registerTool() {},
  sendMessage() {},
};

test('the driver registers the host stop event', () => {
  const handlers: Handlers = new Map();
  createBroDriver(makeBinding(handlers), api);
  assert.ok(handlers.has('session_stop'));
});

type CommandHandler = (args: string, ctx: TestCtx) => Promise<void> | void;

interface CommandCapture {
  handlers: Handlers;
  commands: Map<string, CommandHandler>;
  intercepted: string[][];
}

function capturingBinding(capture: CommandCapture): BroHostBinding<TestCtx> {
  return {
    ...makeBinding(capture.handlers),
    broCommand(argv) {
      capture.intercepted.push(argv);
      return true;
    },
  };
}

function capturingApi(capture: CommandCapture): BroHostApi<TestCtx> {
  return {
    ...api,
    registerCommand(name, options) {
      capture.commands.set(name, options.handler);
    },
  };
}

function interactiveCtx(): TestCtx {
  return {
    cwd: '/repo',
    mode: 'tui',
    hasUI: true,
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
    },
    sessionManager: { getSessionId: () => 'session' },
    notes: [],
  };
}

async function assertBoardCommandIntercepted(): Promise<void> {
  const capture: CommandCapture = {
    handlers: new Map(),
    commands: new Map(),
    intercepted: [],
  };
  createBroDriver(capturingBinding(capture), capturingApi(capture));
  const handler = capture.commands.get('bro');
  assert.ok(handler);
  await handler('board', interactiveCtx());
  assert.deepEqual(capture.intercepted, [['board']]);
}

test(
  'a host broCommand intercepts /bro argv before the CLI passthrough',
  assertBoardCommandIntercepted
);

test('the shared /bro command completes arguments from the CLI contract', () => {
  const handlers: Handlers = new Map();
  const commands = new Map<string, Parameters<BroHostApi<TestCtx>['registerCommand']>[1]>();
  createBroDriver(makeBinding(handlers), {
    ...api,
    registerCommand(name, options) {
      commands.set(name, options);
    },
  });

  const complete = commands.get('bro')?.getArgumentCompletions;
  assert.ok(complete !== undefined, '/bro registers an argument completer');
  const groupItems = complete('review ');
  assert.ok(Array.isArray(groupItems), 'the contract completer is synchronous');
  assert.ok(
    groupItems.some(i => i.value === 'review act'),
    'group-member completion comes from the contract'
  );
  const verbItems = complete('act st');
  assert.ok(Array.isArray(verbItems), 'the contract completer is synchronous');
  assert.deepEqual(
    verbItems.map(i => i.value),
    ['act status'],
    'verb-sub completion comes from the contract'
  );
});
