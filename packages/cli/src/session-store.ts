/** CLI composition seam for session storage. Consumers see only the
 *  `@broject/session-store` facade types; this module is the one place in
 *  the CLI allowed to name the AHP implementation. The missing historical
 *  `bro archive` command is the intended caller — keeping construction here
 *  prevents storage mechanics from leaking into core or command code. */
import { resolve } from 'node:path';
import { createAhpSessionStore, defaultAhpSessionStoreDir } from '@broject/ahp-session-store';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitCommonDir } from '@broject/core';
import {
  DEFAULT_SESSION_STORE_CONFIG,
  type SessionStore,
  type SessionStoreConfig,
} from '@broject/session-store';

export interface SessionStoreComposition {
  backend: SessionStoreConfig['backend'];
  /** Undefined for the legacy JSONL path: existing writers keep owning their
   *  current journal locations byte-for-byte. */
  store?: SessionStore;
  dir?: string;
}

const configuredDir = (dir: string, cwd: string): string =>
  dir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(dir) ? dir : resolve(cwd, dir);

function defaultStoreDir(cwd: string): string {
  const common = gitCommonDir(cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    throw new Error(
      'sessionStore.backend "ahp" without sessionStore.dir requires a git worktree — could not resolve the shared archive dir'
    );
  }
  return defaultAhpSessionStoreDir(common);
}

/** Resolve the configured backend. `jsonl` deliberately composes to no
 *  facade implementation — that preserves exact current behavior instead of
 *  reimplementing the append-only journal under a storage abstraction. */
export function composeSessionStore(
  section: SessionStoreConfig = DEFAULT_SESSION_STORE_CONFIG,
  cwd: string = process.cwd()
): SessionStoreComposition {
  if (section.backend === 'jsonl') return { backend: 'jsonl' };
  const dir = section.dir === undefined ? defaultStoreDir(cwd) : configuredDir(section.dir, cwd);
  return { backend: 'ahp', dir, store: createAhpSessionStore({ dir }) };
}
