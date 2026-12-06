import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_FOOTER,
  boardInputAction,
  buildBoardSections,
  createBoardOverlay,
  flattenBoardRows,
  handleBoardCommand,
  moveSelectionIndex,
  openBoardOverlay,
  type OverlayStatus,
} from './omp-board.ts';
import type { OmpContext, OmpCustomFactory, OmpCustomOptions, OmpRowsView } from './omp-api.ts';

function status(): OverlayStatus {
  return {
    dir: '/repo',
    branch: 'main',
    dirty: 0,
    beads: {
      inProgress: [
        { id: 'bro-1', title: 'First bead', priority: 1, issue_type: 'task' },
        { id: 'bro-mol-1', title: 'Molecule root', issue_type: 'molecule' },
      ],
      ready: [{ id: 'bro-gate', title: 'HUMAN GATE approve release', issue_type: 'task' }],
      readyTotal: 1,
    },
    fleet: {
      maxConcurrent: 2,
      agents: [
        { id: 'agent-1', backend: 'tmux', state: 'running', step: 'review' },
        { id: 'agent-2', backend: 'tmux', state: 'exited' },
      ],
    },
  };
}

function context(mode: OmpContext['mode'], hasUI: boolean, notes: string[]): OmpContext {
  return {
    cwd: '/repo',
    mode,
    hasUI,
    ui: {
      notify(message) {
        notes.push(message);
      },
      setStatus() {},
      setWidget() {},
    },
    sessionManager: { getSessionId: () => 'session' },
  };
}

function overlay(initial: OverlayStatus | null, refresh?: () => Promise<OverlayStatus | null>) {
  const renders: number[] = [];
  let done = 0;
  const view = createBoardOverlay({
    status: initial,
    refresh: refresh ?? (() => Promise.resolve(initial)),
    done: () => {
      done++;
    },
    requestRender: () => {
      renders.push(1);
    },
  });
  return { view, renders, done: () => done };
}

describe('omp board overlay model', () => {
  test('builds the five required sections with derived mol and gate rows', () => {
    const sections = buildBoardSections(status());
    assert.deepEqual(
      sections.map(section => section.title),
      ['summary', 'in-progress beads', 'running fleet agents', 'mols', 'gates/attention']
    );
    assert.equal(sections[1].rows.length, 2);
    assert.equal(sections[2].rows.length, 1);
    assert.equal(sections[3].rows[0].key, 'mol:bro-mol-1');
    assert.equal(sections[4].rows[0].key, 'gate:bro-gate');
  });

  test('decodes raw terminal keys', () => {
    assert.equal(boardInputAction('\x1b[A'), 'up');
    assert.equal(boardInputAction('\x1b[B'), 'down');
    assert.equal(boardInputAction('\r'), 'toggle');
    assert.equal(boardInputAction(' '), 'toggle');
    assert.equal(boardInputAction('r'), 'refresh');
    assert.equal(boardInputAction('q'), 'close');
    assert.equal(boardInputAction('\x1b'), 'close');
    assert.equal(boardInputAction('x'), 'none');
  });

  test('navigation clamps at the first and last selectable rows', () => {
    const count = flattenBoardRows(buildBoardSections(status())).length;
    assert.equal(moveSelectionIndex({ count, current: 0, delta: -1 }), 0);
    assert.equal(moveSelectionIndex({ count, current: 0, delta: 1 }), 1);
    assert.equal(moveSelectionIndex({ count, current: count - 1, delta: 1 }), count - 1);
  });

  test('up/down move the selection marker and Enter toggles row detail', () => {
    const { view } = overlay(status());
    const first = view.render(100).join('\n');
    assert.match(first, /› ▸ branch main/);

    view.handleInput?.('\x1b[B');
    const second = view.render(100).join('\n');
    assert.match(second, /› ▸ ◐ bro-1 {2}First bead/);
    assert.doesNotMatch(second, /priority P1/);

    view.handleInput?.('\r');
    const expanded = view.render(100).join('\n');
    assert.match(expanded, /› ▾ ◐ bro-1 {2}First bead/);
    assert.match(expanded, /priority P1/);

    view.handleInput?.(' ');
    const collapsed = view.render(100).join('\n');
    assert.doesNotMatch(collapsed, /priority P1/);
  });

  test('r re-probes status, repaints asynchronously, and keeps a usable selection', async () => {
    const next = status();
    next.beads = {
      inProgress: [{ id: 'bro-2', title: 'Refreshed bead' }],
      ready: [],
      readyTotal: 0,
    };
    const { view, renders } = overlay(status(), () => Promise.resolve(next));
    view.handleInput?.('\x1b[B');
    view.handleInput?.('r');
    await new Promise(resolve => setImmediate(resolve));

    const rendered = view.render(100).join('\n');
    assert.match(rendered, /bro board — refreshed/);
    assert.match(rendered, /bro-2 {2}Refreshed bead/);
    assert.equal(renders.length, 1);
  });

  test('q and Esc close through done exactly once', () => {
    const { view, done } = overlay(status());
    view.handleInput?.('q');
    view.handleInput?.('\x1b');
    assert.equal(done(), 1);
  });

  test('the footer names the key help', () => {
    const { view } = overlay(status());
    assert.ok(view.render(100).includes(BOARD_FOOTER));
  });

  test('external row text cannot inject terminal control sequences', () => {
    const hostile = status();
    const bead = hostile.beads?.inProgress?.[0];
    assert.ok(bead);
    bead.title = 'bad\x1b[2Jtitle';
    const { view } = overlay(hostile);
    const rendered = view.render(100).join('\n');
    assert.ok(!rendered.includes('\x1b'));
    assert.match(rendered, /bad \[2Jtitle/);
  });
});

describe('omp board command guard', () => {
  test('headless contexts are handled as a notify/no-op and never call custom', async () => {
    const notes: string[] = [];
    const ctx = context('print', false, notes);
    let customCalls = 0;
    ctx.ui.custom = (() => {
      customCalls++;
      return Promise.resolve(undefined);
    }) as OmpContext['ui']['custom'];

    const handled = await handleBoardCommand(['board'], ctx, {
      run: () => Promise.resolve({ code: 0, stdout: '{}' }),
    });

    assert.equal(handled, true);
    assert.equal(customCalls, 0);
    assert.deepEqual(notes, ['bro board requires the interactive TUI']);
  });

  test('non-board argv falls through to the CLI passthrough', async () => {
    const handled = await handleBoardCommand(['status'], context('tui', true, []), {
      run: () => Promise.resolve({ code: 0, stdout: '{}' }),
    });
    assert.equal(handled, false);
  });

  test('interactive TUI mounts through ui.custom with overlay:true and q resolves it', async () => {
    const notes: string[] = [];
    const ctx = context('tui', true, notes);
    let optionsSeen: OmpCustomOptions | undefined;
    let doneCalls = 0;
    const runs: string[][] = [];
    ctx.ui.custom = async <T>(
      factory: OmpCustomFactory<T>,
      options?: OmpCustomOptions
    ): Promise<T> => {
      optionsSeen = options;
      const view = (factory as OmpCustomFactory<void>)(
        {
          requestRender() {},
          size: () => ({ columns: 100, rows: 30 }),
          suspend: run => run(),
        },
        undefined,
        undefined,
        () => {
          doneCalls++;
        }
      ) as OmpRowsView;
      view.handleInput?.('q');
      return undefined as T;
    };

    const opened = await openBoardOverlay(ctx, {
      run: args => {
        runs.push(args);
        return Promise.resolve({ code: 0, stdout: JSON.stringify(status()) });
      },
    });

    assert.equal(opened, true);
    assert.deepEqual(runs, [['status', '--json']]);
    assert.equal(optionsSeen?.overlay, true);
    assert.equal(doneCalls, 1);
    assert.deepEqual(notes, []);
  });
});
