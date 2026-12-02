/**
 * mesh peers — the transport seam (specs/mesh). A peer binding is
 * `{ rig, remote }`; the transport is derived from the remote shape:
 *
 *   local         remote is a same-machine checkout path — the peer's
 *                 live beads store is queried via `bd -C` (no pull, no
 *                 publish requirement; 5nnj's bilateral case)
 *   beads-remote  remote is a git URL — the peer's store is pulled
 *                 read-only from refs/dolt/data into a local dolt
 *                 replica (the mesh default)
 *   github        remote is a github.com URL — the issue is the
 *                 thread, a comment carries the record; the binding's
 *                 `login` is the account that speaks for the rig
 *   wasteland     remote is a wl:// (or wasteland://) commons address
 *                 — reads hit the board, never the rig's own fork
 *   nats          remote is a NATS URL; the binding carries mesh/1 over
 *                 the rig's inbox/reply subjects with JetStream replay
 *
 * An explicit `transport` field on the entry overrides the derivation
 * — a github-hosted remote that IS a dolt replica source pins
 * `beads-remote` back explicitly.
 */
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseGithubRemote } from './github.ts';
import { formatRigUri, parseRigUri } from './identity.ts';

export const TRANSPORTS = ['local', 'beads-remote', 'github', 'wasteland', 'nats'] as const;
/** Peer aliases become path components under the git common dir. Keep the
 *  charset to the bead-id-like token alphabet so config cannot traverse out
 *  of the replica root or smuggle separators into shell/display paths. */
export const PEER_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
export type MeshTransport = (typeof TRANSPORTS)[number];

export interface MeshPeer {
  alias: string;
  rig: string;
  remote: string;
  transport: MeshTransport;
  /** the account that speaks for this rig on account-authenticated
   *  planes (github) — absent ⇒ that plane admits nothing and says so */
  login?: string;
  /** NATS endpoint and credential reference are peer-owned, not envelope data. */
  url?: string;
  credentialsRef?: string;
}

/** remote → transport. A filesystem path (or file:// URL) naming a
 *  live checkout — `.beads` present — is the `local` binding; a path
 *  naming a bare git remote is `beads-remote` (its refs/dolt/data is
 *  what gets cloned). A github.com URL is the `github` issue plane;
 *  `wl://`/`wasteland://` names a commons board. Everything else
 *  URL-shaped is beads-remote. */
export function transportOf(remote: string, explicit?: string): MeshTransport | null {
  if (explicit !== undefined) {
    return (TRANSPORTS as readonly string[]).includes(explicit)
      ? (explicit as MeshTransport)
      : null;
  }
  if (isAbsolute(remote) || remote.startsWith('file://') || remote.startsWith('.')) {
    const path = remote.startsWith('file://') ? remote.slice('file://'.length) : remote;
    return existsSync(path) && existsSync(`${path}/.beads`) ? 'local' : 'beads-remote';
  }
  if (parseGithubRemote({ remote }) !== null) {
    return 'github';
  }
  if (/^(?:wl|wasteland):\/\//.test(remote)) {
    return 'wasteland';
  }
  if (/^(?:nats|tls):\/\//.test(remote)) {
    return 'nats';
  }
  return 'beads-remote';
}

/** The local checkout path a `local` peer's remote names — file:// is
 *  unwrapped; anything that doesn't resolve to a directory is a config
 *  error the caller reports, not a silent skip. */
export function localCheckout(remote: string): string | null {
  const path = remote.startsWith('file://') ? remote.slice('file://'.length) : remote;
  return existsSync(path) ? path : null;
}

export function parsePeer(alias: string, raw: unknown): MeshPeer | null {
  if (!PEER_ALIAS_RE.test(alias)) {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const e = raw as {
    rig?: unknown;
    remote?: unknown;
    transport?: unknown;
    login?: unknown;
    url?: unknown;
    credentials?: unknown;
    credentialsRef?: unknown;
  };
  if (typeof e.rig !== 'string') {
    return null;
  }
  const rig = parseRigUri(e.rig);
  if (rig === null) return null;
  const remote = typeof e.remote === 'string' && e.remote !== '' ? e.remote : e.url;
  if (typeof remote !== 'string' || remote === '') return null;
  const explicit = typeof e.transport === 'string' ? e.transport : undefined;
  const transport = transportOf(remote, explicit);
  if (transport === null) {
    return null;
  }
  const login = typeof e.login === 'string' && e.login !== '' ? e.login : undefined;
  const url = typeof e.url === 'string' && e.url !== '' ? e.url : undefined;
  const credentialsRef =
    typeof e.credentialsRef === 'string' && e.credentialsRef !== ''
      ? e.credentialsRef
      : typeof e.credentials === 'string' && e.credentials !== ''
        ? e.credentials
        : undefined;
  return {
    alias,
    rig: formatRigUri(rig),
    remote,
    transport,
    ...(login === undefined ? {} : { login }),
    ...(url === undefined ? {} : { url }),
    ...(credentialsRef === undefined ? {} : { credentialsRef }),
  };
}
