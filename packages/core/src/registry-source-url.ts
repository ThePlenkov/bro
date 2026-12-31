/** Pure BRO-65 source-url spelling rules shared by config shape validation
 *  and registry-source resolution. This module must stay free of filesystem,
 *  git, and manifest-parser imports: setup config uses it before any trust or
 *  transport machinery runs. */
import { isAbsolute } from 'node:path';

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const WINDOWS_DRIVE = /^[a-z]:/i;

function firstPathSeparator(url: string): number {
  const separators = [url.indexOf('/'), url.indexOf('\\')].filter(index => index >= 0);
  return separators.length === 0 ? -1 : Math.min(...separators);
}

/** Git's scp-like SSH spelling is `[user@]host:path`. The colon must come
 *  before the first path separator; otherwise the string is a filesystem
 *  spelling or a URL already handled by the scheme branch. */
function scpLikeGitRemote(url: string): boolean {
  const colon = url.indexOf(':');
  const separator = firstPathSeparator(url);
  return colon > 0 && (separator < 0 || colon < separator);
}

/** A password is a credential in every URL scheme. Username-only SSH user
 *  spelling remains valid; HTTP userinfo is rejected independently by the
 *  transport layer because even a token-as-username is a credential there. */
export function gitRegistryUrlHasPassword(url: string): boolean {
  if (!URL_SCHEME.test(url)) return false;
  try {
    return new URL(url).password !== '';
  } catch {
    return false;
  }
}

type UrlSpellingRule = (url: string) => boolean;

const LOCAL_TRANSPORT_RULES: readonly UrlSpellingRule[] = [
  url => WINDOWS_DRIVE.test(url),
  url => url.toLowerCase().startsWith('file:'),
];

const FILESYSTEM_SPELLING_RULES: readonly UrlSpellingRule[] = [
  isAbsolute,
  url => url.startsWith('.'),
  url => url.startsWith('~'),
];

function matchesUrlRule(url: string, rules: readonly UrlSpellingRule[]): boolean {
  return rules.some(rule => rule(url));
}

/** `url` is the remote transport in BRO-65; `path` owns local filesystem
 *  registries. Rejecting relative and filesystem spellings keeps one layered
 *  config independent of setup's invocation directory and prevents local
 *  transport state from receiving the org tier. */
export function remoteGitRegistryUrlSpelling(url: string): boolean {
  if (matchesUrlRule(url, LOCAL_TRANSPORT_RULES)) return false;
  if (URL_SCHEME.test(url)) return true;
  if (matchesUrlRule(url, FILESYSTEM_SPELLING_RULES)) return false;
  return scpLikeGitRemote(url);
}
