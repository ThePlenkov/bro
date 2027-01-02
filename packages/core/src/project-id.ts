import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { gitCommonDir, gitTryAsync } from './git.ts';

interface RemoteParts {
  host: string;
  path: string[];
}

const SYNC_PROJECT_ID_PROBE_TIMEOUT_MS = 3_000;

/** Bounded sync origin probe. `gitTry` folds a timeout into its generic
 *  failure code, which is correct for advisory probes but wrong here: a slow
 *  remote probe must mean "identity unavailable", never a fallback to the
 *  common-dir identity while another process successfully reads the origin. */
interface SyncOriginProbeInput {
  dir: string;
}

function syncOriginProbe(input: SyncOriginProbeInput): string | undefined {
  const { dir } = input;
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  // user-installed CLI — PATH lookup is the same git contract as the shared
  // helper; the NOSONAR must share the callee's line because biome reflows {}
  const proc = /* NOSONAR */ spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'utf8',
    env,
    timeout: SYNC_PROJECT_ID_PROBE_TIMEOUT_MS,
  });
  if (proc.status === null) {
    throw new Error(`project identity remote probe timed out or git did not start in ${dir}`);
  }
  if (proc.status !== 0) return undefined;
  const remote = proc.stdout.trim();
  return remote === '' ? undefined : remote;
}

function stripSuffix(value: string): string {
  return value.split(/[?#]/, 1)[0] ?? '';
}

function parseScpAddress(remote: string): RemoteParts | undefined {
  const at = remote.indexOf('@');
  const userSeparator = at < 0 ? -1 : remote.indexOf(':', at + 1);
  const hostStart = userSeparator < 0 ? 0 : at + 1;
  const separator = userSeparator < 0 ? remote.indexOf(':') : userSeparator;
  if (separator < 0) {
    return undefined;
  }
  const authority = remote.slice(0, separator);
  const host = authority.slice(hostStart);
  const path = remote.slice(separator + 1);
  if (authority.includes('/')) {
    return undefined;
  }
  if (host === '') {
    return undefined;
  }
  if (path === '') {
    return undefined;
  }
  return {
    host: host.toLowerCase(),
    path: path.split('/').filter(part => part !== ''),
  };
}

function scpRemote(value: string): RemoteParts | undefined {
  if (value.includes('://')) {
    return undefined;
  }
  return parseScpAddress(stripSuffix(value));
}

function urlRemote(value: string): RemoteParts {
  const parsed = new URL(value.includes('://') ? value : `https://${value}`);
  return {
    host: parsed.hostname.toLowerCase(),
    path: parsed.pathname.split('/').filter(part => part !== ''),
  };
}

function proxyTargetHost(path: string[]): string | undefined {
  if (path[0] !== 'proxy') {
    return undefined;
  }
  if (path.length < 4) {
    return undefined;
  }
  const host = path.at(1);
  if (host === undefined) {
    return undefined;
  }
  if (!host.includes('.')) {
    return undefined;
  }
  return host.toLowerCase();
}

function dropProxyPrefix(parts: RemoteParts): RemoteParts {
  if (!parts.host.includes('git-manager')) {
    return parts;
  }
  const host = proxyTargetHost(parts.path);
  if (host === undefined) {
    return parts;
  }
  return {
    host,
    path: parts.path.slice(2),
  };
}

function canonicalRemote(parts: RemoteParts): string {
  const path = parts.path.join('/').replace(/\.git$/i, '');
  return path === '' ? parts.host : `${parts.host}/${path}`;
}

export function normalizeRemote(url: string): string {
  const value = url.trim();
  const scp = scpRemote(value);
  const parts = dropProxyPrefix(scp ?? urlRemote(value));
  return canonicalRemote(parts);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function projectId(dir: string): string {
  const remote = syncOriginProbe({ dir });
  if (remote !== undefined) {
    return digest(normalizeRemote(remote));
  }
  const common = gitCommonDir(dir, SYNC_PROJECT_ID_PROBE_TIMEOUT_MS);
  if (common === null) {
    throw new Error(`cannot identify project in ${dir} — no origin or git common dir`);
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path comes from the repository's git common dir
  return digest(realpathSync(common));
}

/** The bounded remote probe's outcome — a slow git is NOT "no origin":
 *  the caller keeps the project unset rather than saving an identity
 *  the synchronous path will never agree with (spec bro-w1i review — a
 *  timeout-resolved folder hash would hide the session from
 *  `--project` listings once git responds). */
export type ProjectProbe = { kind: 'remote'; id: string } | { kind: 'no-git' } | { kind: 'slow' };

/** The conventional timeout exit code gitTryAsync reports on its bound
 *  (git's own 124), distinct from a confirmed answer. */
const GIT_TIMEOUT_CODE = 124;

export async function projectProbeAsync(dir: string): Promise<ProjectProbe> {
  const remoteProbe = await gitTryAsync(['-C', dir, 'remote', 'get-url', 'origin']);
  if (remoteProbe.code === GIT_TIMEOUT_CODE) {
    return { kind: 'slow' };
  }
  if (remoteProbe.code === 0 && remoteProbe.out.trim() !== '') {
    // an origin that resists parsing (a local path with spaces, say) is
    // the sync twin's throw-and-folder-fallback case — never a reason
    // to reject the registration
    try {
      return { kind: 'remote', id: digest(normalizeRemote(remoteProbe.out.trim())) };
    } catch {
      return { kind: 'no-git' };
    }
  }
  // confirmed no origin — the common dir decides, probed DIRECTLY so a
  // timeout (code 124) stays distinguishable from a confirmed absence
  // (the cached async twin folds both into null).
  // --path-format=absolute matches the sync twin's identity exactly — no
  // relative-path join to get wrong across symlinked aliases. The
  // pre-2.31 fallback canonicalizes `dir` before joining, because a
  // relative `../.git` must resolve against the PHYSICAL cwd, not the
  // alias.
  const primary = await gitTryAsync([
    '-C',
    dir,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  if (primary.code === GIT_TIMEOUT_CODE) {
    return { kind: 'slow' };
  }
  let commonDir = primary.code === 0 ? primary.out.trim() : '';
  if (commonDir === '') {
    // a failure here is ambiguous — not a repository, or git < 2.31
    // rejecting --path-format. The plain probe distinguishes.
    const fallback = await gitTryAsync(['-C', dir, 'rev-parse', '--git-common-dir']);
    if (fallback.code === GIT_TIMEOUT_CODE) {
      return { kind: 'slow' };
    }
    const raw = fallback.out.trim();
    if (fallback.code !== 0 || raw === '') {
      return { kind: 'no-git' };
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the caller-supplied checkout path; canonicalizing it is the fallback's purpose, same boundary as the sync twin
    const base = await realpath(dir);
    commonDir = isAbsolute(raw) ? raw : join(base, raw);
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path comes from the repository's own rev-parse output, same trust boundary as the sync twin
    return { kind: 'remote', id: digest(await realpath(commonDir)) };
  } catch {
    // the common dir vanished mid-probe — folder fallback, like the sync
    return { kind: 'no-git' };
  }
}

/** Bounded async twin of projectId — throws when the probes time out
 *  (the caller may retry) and on confirmed no-git. */
export async function projectIdAsync(dir: string): Promise<string> {
  const probe = await projectProbeAsync(dir);
  if (probe.kind === 'no-git') {
    throw new Error(`cannot identify project in ${dir} — no origin or git common dir`);
  }
  if (probe.kind === 'slow') {
    throw new Error(`project identity probe timed out in ${dir}`);
  }
  return probe.id;
}
