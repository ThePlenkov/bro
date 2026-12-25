/** `bro sessions --tree` — the session-tree read path (spec bro-w1i):
 *  rows carry parent (host:sid), origin and trace; the forest nests
 *  children under their (parent_host, parent_sid) key, unknown parents
 *  root with —, and a cross-plane child renders under its parent
 *  wherever the parent sits. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerFacade, type LedgerFacade, type LedgerSessionRow } from '@broject/core';
import { capture } from './testrepo.ts';
import {
  collectSessionViews,
  runSessionsCommand,
  sessionTableLines,
  sessionTreeOrder,
} from './sessions.ts';

const T0 = Date.parse('2026-11-20T12:00:00.000Z');
const BOOT = T0 - 60 * 60 * 1000;

function ledgerFixture(): { ledger: LedgerFacade; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sessions-tree-'));
  return {
    ledger: ledgerFacade({
      dbPath: join(dir, 'ledger.db'),
      env: { BRO_HOOK_SPOOL: '0' } as NodeJS.ProcessEnv,
    }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function sess(
  partial: Partial<LedgerSessionRow> & { host: string; sid: string }
): LedgerSessionRow {
  return {
    kind: 'session',
    mode: 'observe',
    state: 'live',
    lastSeen: T0 - 60_000,
    ...partial,
  };
}

const views = async (ledger: LedgerFacade) =>
  collectSessionViews(ledger, { now: T0, bootTimeMs: BOOT });

describe('bro sessions — the session-tree columns and --tree forest (spec bro-w1i)', () => {
  test('mixed-client tree: a claude parent with a codex child and an acp child all render under it', async () => {
    const f = ledgerFixture();
    try {
      await f.ledger.append([
        // claude parent, two children on other planes — cross-plane keys
        sess({ host: 'claude', sid: 'p-1', lastSeen: T0 }),
        sess({
          host: 'codex',
          sid: 'c-1',
          parentSid: 'p-1',
          parentHost: 'claude',
          origin: 'subagent',
          traceId: 'a'.repeat(32),
          lastSeen: T0 - 1000,
        }),
        sess({
          host: 'acp',
          sid: 'c-2',
          parentSid: 'p-1',
          parentHost: 'claude',
          origin: 'acp-child',
          traceId: 'b'.repeat(32),
          lastSeen: T0 - 2000,
        }),
      ]);
      const v = await views(f.ledger);
      // no unknown-parent roots: every child's (parent_host, parent_sid)
      // resolves to the parent row
      const order = sessionTreeOrder(v.rows);
      assert.deepEqual(
        order.map(p => `${p.row.host}:${p.row.sid}@${p.depth}`),
        ['claude:p-1@0', 'codex:c-1@1', 'acp:c-2@1']
      );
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
        sess({ host: 'claude', sid: 'p-1', lastSeen: T0 }),
        sess({
          host: 'claude',
          sid: 'sub-1',
          parentSid: 'p-1',
          parentHost: null,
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
        sess({ host: 'claude', sid: 'solo-1', lastSeen: T0 }),
        sess({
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
        sess({ host: 'claude', sid: 'p-1', lastSeen: T0 }),
        sess({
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
