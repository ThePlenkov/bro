/** Shared hermetic-ledger test plumbing — a real sqlite store under a
 *  throwaway dir with the spool drain disabled, so the host's live spool
 *  can never leak rows into a fixture. The row builders keep the
 *  read/write shapes straight (nulls on SessionRow, optionals on the
 *  append row). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerFacade, type LedgerFacade, type LedgerSessionRow } from '@broject/core';

export function ledgerFixture(): {
  dir: string;
  ledger: LedgerFacade;
  dbPath: string;
  cleanup(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sessions-'));
  return {
    dir,
    dbPath: join(dir, 'ledger.db'),
    ledger: ledgerFacade({
      dbPath: join(dir, 'ledger.db'),
      env: { BRO_HOOK_SPOOL: '0' } as NodeJS.ProcessEnv,
    }),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** An append row — mode/state/lastSeen defaulted, everything else the
 *  caller's. */
export function sessRow(
  partial: Partial<LedgerSessionRow> & { host: string; sid: string }
): LedgerSessionRow {
  return {
    kind: 'session',
    mode: 'observe',
    state: 'live',
    lastSeen: Date.now() - 60_000,
    ...partial,
  };
}
