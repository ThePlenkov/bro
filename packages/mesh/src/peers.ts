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
import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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

function explicitTransport(explicit: string): MeshTransport | null {
  return (TRANSPORTS as readonly string[]).includes(explicit) ? (explicit as MeshTransport) : null;
}

function filesystemRemote(remote: string): boolean {
  return [isAbsolute(remote), remote.startsWith('file://'), remote.startsWith('.')].some(Boolean);
}

function unwrapFileUrl(remote: string): string {
  return remote.startsWith('file://') ? remote.slice('file://'.length) : remote;
}

function directoryExists(path: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- peer config names the local checkout being probed; this seam checks type/existence only and never reads or writes its contents
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Does `path` name a beads-backed checkout? */
export function isCheckout(path: string): boolean {
  return directoryExists(path) && directoryExists(join(path, '.beads'));
}

function checkoutTransport(remote: string): MeshTransport {
  const path = unwrapFileUrl(remote);
  return isCheckout(path) ? 'local' : 'beads-remote';
}

/** remote → transport. A filesystem path (or file:// URL) naming a
 *  live checkout — `.beads` present — is the `local` binding; a path
 *  naming a bare git remote is `beads-remote` (its refs/dolt/data is
 *  what gets cloned). A github.com URL is the `github` issue plane;
 *  `wl://`/`wasteland://` names a commons board. Everything else
 *  URL-shaped is beads-remote. */
export function transportOf(remote: string, explicit?: string): MeshTransport | null {
  if (explicit !== undefined) {
    return explicitTransport(explicit);
  }
  if (filesystemRemote(remote)) {
    return checkoutTransport(remote);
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
 *  unwrapped. Anything that doesn't resolve to a beads-backed checkout
 *  (a directory with `.beads`) is a config error the caller reports,
 *  not a silent skip. */
export function localCheckout(remote: string): string | null {
  const path = remote.startsWith('file://') ? remote.slice('file://'.length) : remote;
  return isCheckout(path) ? path : null;
}

interface RawPeerEntry {
  rig?: unknown;
  remote?: unknown;
  transport?: unknown;
  login?: unknown;
  url?: unknown;
  credentials?: unknown;
  credentialsRef?: unknown;
}

function rawPeerEntry(raw: unknown): RawPeerEntry | null {
  return typeof raw === 'object' && raw !== null ? (raw as RawPeerEntry) : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function presentString(value: unknown): string | undefined {
  const text = stringValue(value);
  return text === '' ? undefined : text;
}

function firstPresentString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = presentString(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

function peerRig(value: unknown): ReturnType<typeof parseRigUri> {
  const text = stringValue(value);
  return text === undefined ? null : parseRigUri(text);
}

function credentialRefOf(entry: RawPeerEntry): string | undefined {
  return firstPresentString(entry.credentialsRef, entry.credentials);
}

function optionalPeerFields(entry: RawPeerEntry): Partial<MeshPeer> {
  return {
    ...(presentString(entry.login) === undefined ? {} : { login: presentString(entry.login) }),
    ...(presentString(entry.url) === undefined ? {} : { url: presentString(entry.url) }),
    ...(credentialRefOf(entry) === undefined ? {} : { credentialsRef: credentialRefOf(entry) }),
  };
}

export function parsePeer(alias: string, raw: unknown): MeshPeer | null {
  const entry = rawPeerEntry(raw);
  if (!PEER_ALIAS_RE.test(alias) || entry === null) {
    return null;
  }
  const rig = peerRig(entry.rig);
  if (rig === null) return null;
  const remote = firstPresentString(entry.remote, entry.url);
  if (remote === undefined) return null;
  const transport = transportOf(remote, stringValue(entry.transport));
  if (transport === null) {
    return null;
  }
  return {
    alias,
    rig: formatRigUri(rig),
    remote,
    transport,
    ...optionalPeerFields(entry),
  };
}
