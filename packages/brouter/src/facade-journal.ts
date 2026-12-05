/**
 * The facade journal — the transcript as the facade's passive side effect.
 *
 * Migration consumes this transcript (via @broject/acp-handoff); journals
 * are truth (epic invariant). One journal per facade session, named by the
 * facade's own session id — never the target's, the target is replaceable.
 * Writes are append-only and best-effort: a journaling failure is dropped,
 * never thrown — the relay is the product, the journal its shadow
 * (spec bro-5gl6g.2).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** `${XDG_STATE_HOME:-~/.local/state}/brouter/sessions/<id>.events.jsonl` —
 *  same state-root discipline as the router ledger: the facade runs
 *  without a repo, so the journals live in the router's own state dir. */
export function facadeJournalPath(
  sessionId: string,
  env: Record<string, string | undefined> = process.env
): string {
  const state = env['XDG_STATE_HOME'];
  const home = env['HOME'] !== undefined && env['HOME'] !== '' ? env['HOME'] : homedir();
  const base = state !== undefined && state.trim() !== '' ? state : join(home, '.local', 'state');
  // the session id is client input — whitelist-sanitize it before it names a
  // path, so traversal is impossible by construction, not by discipline
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(base, 'brouter', 'sessions', `${safe}.events.jsonl`);
}

export interface FacadeJournal {
  /** where the journal lives — rides the migration seed as archivePath */
  readonly path: string;
  /** append one row — failures drop silently */
  write(row: Record<string, unknown>): void;
}

export function createFacadeJournal(
  sessionId: string,
  env: Record<string, string | undefined> = process.env
): FacadeJournal {
  const path = facadeJournalPath(sessionId, env);
  return {
    path,
    write(row) {
      try {
        // prompts and transcripts are operator-private content — the journal
        // never inherits a permissive umask
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      } catch {
        // advisory, not a gate — a journaling failure never breaks the relay
      }
    },
  };
}
