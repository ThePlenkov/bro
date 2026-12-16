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
import { isBroFastPath } from './core.ts';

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

interface SentMessage {
  message: { customType?: string; content?: string; display?: boolean };
  options: { deliverAs?: string; triggerTurn?: boolean };
}

function recordingApi(capture: CommandCapture & { sent: SentMessage[] }): BroHostApi<TestCtx> {
  return {
    ...api,
    registerCommand(name, options) {
      capture.commands.set(name, options.handler);
    },
    sendMessage(message, options) {
      capture.sent.push({
        message: message as SentMessage['message'],
        options: (options ?? {}) as SentMessage['options'],
      });
    },
  };
}

test('/bro with a non-family prompt routes to the model — never execs the CLI', async () => {
  const capture: CommandCapture & { sent: SentMessage[] } = {
    handlers: new Map(),
    commands: new Map(),
    intercepted: [],
    sent: [],
  };
  createBroDriver(makeBinding(capture.handlers), recordingApi(capture));
  const handler = capture.commands.get('bro');
  assert.ok(handler);
  const ctx = interactiveCtx();
  await handler('why is CI red', ctx);
  // no CLI exec — the proof is the observable channel, not `intercepted`:
  // the binding's `run` is not injectable, but an exec always surfaces
  // through sendMessage as a `bro-output` message (dispatchArgs sends it
  // unconditionally). Exactly one message, typed `bro-prompt`, means the
  // CLI never ran — a regression that execs and then routes emits the
  // output message too and fails the count. (coderabbit on #1824: the
  // old `intercepted` deepEqual was vacuous — makeBinding never records)
  // the error path is covered too: a failed exec notifies instead of
  // sending, and nothing notified (kody on #1824)
  assert.deepEqual(ctx.notes, []);
  assert.equal(capture.sent.length, 1);
  assert.equal(capture.sent[0]!.message.customType, 'bro-prompt');
  assert.equal(capture.sent[0]!.options.triggerTurn, true);
  assert.match(capture.sent[0]!.message.content ?? '', /why is CI red/);
  assert.match(capture.sent[0]!.message.content ?? '', /skill/);
});

test('fast-path decision — table families and curated verbs exec, prose routes', () => {
  for (const family of [
    'act',
    'debt',
    'work',
    'loop',
    'next',
    'fleet',
    'watch',
    'drive',
    'status',
    'ship',
    'profile',
    'help',
    '--help',
    '-h',
  ]) {
    assert.equal(isBroFastPath(family), true, family);
  }
  // wtf/drill/learn/retrospect are host-native slash commands, but as
  // `/bro <head>` prose they are intent-routed — the documented fast
  // path is exactly the dispatch table (coderabbit on #1824)
  for (const prose of [
    'explain',
    'why',
    'how',
    'stack',
    'convoy',
    'wtf',
    'drill',
    'learn',
    'retrospect',
    '',
  ]) {
    assert.equal(isBroFastPath(prose), false, prose);
  }
  assert.equal(isBroFastPath(undefined), false);
});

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
