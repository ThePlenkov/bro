/** Resolve the hook client at the CLI/connector boundary.
 *
 * This is intentionally kept in lockstep with hooks/run.sh. Core remains
 * vendor-neutral; only the integration edge knows client environment markers
 * and payload fingerprints.
 */
import { SESSION_ENV_VARS, sessionEnvNames } from '@broject/core';

const HOOK_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

function configuredHostOf(env: NodeJS.ProcessEnv): string | undefined {
  const host = env.BRO_HOOK_HOST;
  return host !== undefined && HOOK_HOST_RE.test(host) ? host : undefined;
}

function markerHostOf(env: NodeJS.ProcessEnv): string | undefined {
  const envHosts: Array<[string | undefined, string]> = [
    [env.CURSOR_PLUGIN_ROOT, 'cursor'],
    [env.DEVIN_PLUGIN_ROOT, 'devin'],
    [env.CLAUDE_PLUGIN_ROOT, 'claude'],
    [env.CURSOR_PROJECT_DIR, 'cursor'],
    [env.DEVIN_PROJECT_DIR, 'devin'],
    [env.PLUGIN_ROOT, 'codex'],
  ];
  const marker = envHosts.find(([value]) => value !== undefined && value !== '');
  return marker?.[1];
}

function payloadHostOf(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const serialized = JSON.stringify(raw);
  return serialized.includes('"cursor_version"') || serialized.includes('"workspace_roots"')
    ? 'cursor'
    : serialized.includes('"turn_id"')
      ? 'codex'
      : undefined;
}

export function hookHostOf(env: NodeJS.ProcessEnv, raw?: unknown): string {
  return configuredHostOf(env) ?? markerHostOf(env) ?? payloadHostOf(raw) ?? 'unknown';
}

/** The host a session-env variable names — the sid's own variable is
 *  the provenance, NOT hookHostOf's independent marker precedence
 *  (a stale CURSOR marker beside CLAUDE_SESSION_ID must not fabricate a
 *  (cursor, <claude sid>) parent). BRO_SESSION_ID names no client; its
 *  host falls back to the markers. */
function hostOfSessionEnvKey(key: string, env: NodeJS.ProcessEnv): string | undefined {
  if (key === 'BRO_SESSION_ID') {
    const host = hookHostOf(env);
    return host === 'unknown' ? undefined : host;
  }
  switch (key) {
    case 'CLAUDE_CODE_SESSION_ID':
    case 'CLAUDE_SESSION_ID':
      return 'claude';
    case 'CODEX_SESSION_ID':
      return 'codex';
    case 'OPENCODE_SESSION_ID':
      return 'opencode';
  }
  // a provider-registered name — DEVIN_SESSION_ID → devin, and the
  // shape is validated by registerSessionEnv itself. The final TWO
  // segments decide, not a substring: FOO_SESSION_ID_X is not a session
  // variable, and a multi-segment provider name (DEVIN_SESSION_ID) is.
  const segments = key.split('_');
  if (
    segments.length > 1 &&
    segments[segments.length - 2] === 'SESSION' &&
    segments[segments.length - 1] === 'ID'
  ) {
    const name = segments.slice(0, -2).join('_').toLowerCase();
    return HOOK_HOST_RE.test(name) ? name : undefined;
  }
  return undefined;
}

/** The spawn site's own parent identity (spec bro-w1i) — the session
 *  the running bro process belongs to, read from the env chain the
 *  host CLI (or the spawning worker's pins) provides. Three honesty
 *  rules keep the edge provable:
 *
 *  - the resolution order is the shared session-env chain, but a value
 *    equal to BRO_AGENT_ID is the worker's own spawn badge (the
 *    connector pins BRO_SESSION_ID=agentId), not a session key — its
 *    ledger row is keyed by the hook payload's native sid, so the
 *    badge would point the child at a parent that never exists;
 *  - the host comes from the sid's own variable, so the (host, sid)
 *    pair is internally consistent even when unrelated client markers
 *    linger in the env;
 *  - parent_host NULL means same-host (the read path stands in the
 *    row's own host), so an unprovable host must not ride a sid-only
 *    edge — a site that resolves no proven (host, sid) pair writes no
 *    edge at all, and the child roots as an unknown parent. */
export function sessionParentOf(env: NodeJS.ProcessEnv): {
  parentSid?: string;
  parentHost?: string;
} {
  const badge = env.BRO_AGENT_ID?.trim();
  let matchedKey: string | undefined;
  let parentSid: string | undefined;
  for (const key of [...SESSION_ENV_VARS, ...sessionEnvNames()]) {
    // eslint-disable-next-line security/detect-object-injection -- the key set is the connector-owned session-env allowlist (SESSION_ENV_VARS + names registered via registerSessionEnv), never caller input
    const v = env[key]?.trim();
    if (v !== undefined && v !== '' && v !== badge) {
      matchedKey = key;
      parentSid = v;
      break;
    }
  }
  if (matchedKey === undefined || parentSid === undefined) {
    return {};
  }
  const host = hostOfSessionEnvKey(matchedKey, env);
  // an unprovable host must not become a same-host edge pointing at
  // the wrong plane
  return host === undefined ? {} : { parentSid, parentHost: host };
}
