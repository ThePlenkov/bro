/** `bro sessions --tree` — the session-tree read path (spec bro-w1i):
 *  rows carry parent (host:sid), origin and trace; the forest nests
 *  children under their (parent_host, parent_sid) key, unknown parents
 *  root with —, and a cross-plane child renders under its parent
 *  wherever the parent sits. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerFacade } from '@broject/core';
import { capture } from './testrepo.ts';
import { ledgerFixture, sessRow } from './ledger-testkit.ts';
import {
  collectSessionViews,
  runSessionsCommand,
  sessionTableLines,
  sessionTreeOrder,
} from './sessions.ts';

const T0 = Date.parse('2026-11-20T12:00:00.000Z');
const BOOT = T0 - 60 * 60 * 1000;

const views = async (ledger: LedgerFacade) =>
  collectSessionViews(ledger, { now: T0, bootTimeMs: BOOT });

/** The mixed-client fixture — a claude parent with a codex child and an
 *  acp child, both keyed to the parent across planes. */
const seedMixedTree = async (ledger: LedgerFacade): Promise<void> => {
  await ledger.append([
    sessRow({ host: 'claude', sid: 'p-1', lastSeen: T0 }),
    sessRow({
      host: 'codex',
      sid: 'c-1',
      parentSid: 'p-1',
      parentHost: 'claude',
      origin: 'subagent',
      traceId: 'a'.repeat(32),
      lastSeen: T0 - 1000,
    }),
    sessRow({
      host: 'acp',
      sid: 'c-2',
      parentSid: 'p-1',
      parentHost: 'claude',
      origin: 'acp-child',
      traceId: 'b'.repeat(32),
      lastSeen: T0 - 2000,
    }),
  ]);
};

describe('bro sessions — the session-tree columns and --tree forest (spec bro-w1i)', () => {
  test('mixed-client tree: both children nest under the claude parent — no unknown-parent roots', async () => {
    const f = ledgerFixture();
    try {
      await seedMixedTree(f.ledger);
      const order = sessionTreeOrder((await views(f.ledger)).rows);
      assert.deepEqual(
        order.map(p => `${p.row.host}:${p.row.sid}@${p.depth}`),
        ['claude:p-1@0', 'codex:c-1@1', 'acp:c-2@1']
      );
    } finally {
      f.cleanup();
    }
  });

  test('the tree table indents children inside the padded columns', async () => {
    const f = ledgerFixture();
    try {
      await seedMixedTree(f.ledger);
      const order = sessionTreeOrder((await views(f.ledger)).rows);
      const lines = sessionTableLines(
        order.map(p => p.row),
        T0,
        order.map(p => p.depth)
      );
      const [header, parent, codex, acp] = lines;
      assert.ok(
        header!.includes('PARENT') && header!.includes('ORIGIN') && header!.includes('TRACE')
      );
      assert.ok(parent!.includes('—'), 'the parent itself records no parent');
      assert.ok(codex!.includes('claude:p-1'));
      assert.ok(codex!.startsWith('  '), 'the child is indented under its parent');
      assert.ok(
        acp!.startsWith('  ') && !acp!.startsWith('    '),
        'the sibling child is indented too'
      );
    } finally {
      f.cleanup();
    }
  });

  test('a same-host subagent (parent_host NULL) nests under its own host row', async () => {
    const f = ledgerFixture();
    try {
      await f.ledger.append([
        sessRow({ host: 'claude', sid: 'p-1', lastSeen: T0 }),
        // no parentHost — the same-host rule (the row's own host stands in)
        sessRow({
          host: 'claude',
          sid: 'sub-1',
          parentSid: 'p-1',
          origin: 'subagent',
          lastSeen: T0 - 1000,
        }),
      ]);
      const order = sessionTreeOrder((await views(f.ledger)).rows);
      assert.deepEqual(
        order.map(p => `${p.row.host}:${p.row.sid}@${p.depth}`),
        ['claude:p-1@0', 'claude:sub-1@1']
      );
      assert.equal(order[1]!.row.parent, 'claude:p-1');
    } finally {
      f.cleanup();
    }
  });

  test('an unknown-parent root still renders — at the top level, PARENT shows the dangling key', async () => {
    const f = ledgerFixture();
    try {
      await f.ledger.append([
        sessRow({ host: 'claude', sid: 'solo-1', lastSeen: T0 }),
        sessRow({
          host: 'codex',
          sid: 'orphan-1',
          parentSid: 'ghost-sess',
          parentHost: 'claude',
          origin: 'subagent',
          lastSeen: T0 - 1000,
        }),
      ]);
      const v = await views(f.ledger);
      const order = sessionTreeOrder(v.rows);
      // the spawn→hook forest: the hook-fed child's parent key names a
      // session the listing does not carry — it roots, never vanishes
      assert.deepEqual(
        order.map(p => `${p.row.host}:${p.row.sid}@${p.depth}`),
        ['claude:solo-1@0', 'codex:orphan-1@0']
      );
      assert.equal(order[1]!.row.parent, 'claude:ghost-sess');
    } finally {
      f.cleanup();
    }
  });

  test('--json carries parent, origin and trace; the command renders the tree', async () => {
    const f = ledgerFixture();
    try {
      await f.ledger.append([
        sessRow({ host: 'claude', sid: 'p-1', lastSeen: T0 }),
        sessRow({
          host: 'codex',
          sid: 'c-1',
          parentSid: 'p-1',
          parentHost: 'claude',
          origin: 'subagent',
          traceId: 'c'.repeat(32),
          lastSeen: T0 - 1000,
        }),
      ]);
      const json = await capture(() =>
        runSessionsCommand(['--json'], { ledger: f.ledger, now: T0, bootTimeMs: BOOT })
      );
      const payload = JSON.parse(json.out.join('\n')) as {
        sessions: Array<{
          sid: string;
          parent: string | null;
          origin: string | null;
          trace: string | null;
        }>;
      };
      const child = payload.sessions.find(s => s.sid === 'c-1')!;
      assert.equal(child.parent, 'claude:p-1');
      assert.equal(child.origin, 'subagent');
      assert.equal(child.trace, 'c'.repeat(32));
      const tree = await capture(() =>
        runSessionsCommand(['--tree'], { ledger: f.ledger, now: T0, bootTimeMs: BOOT })
      );
      const [header, parentLine, childLine] = tree.out;
      assert.ok(header!.includes('PARENT'));
      assert.ok(childLine!.startsWith('  '));
      assert.ok(parentLine!.includes('claude'));
    } finally {
      f.cleanup();
    }
  });
});
