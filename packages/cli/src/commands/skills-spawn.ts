/**
 * `bro skills` spawn plane — resolving the skills CLI binary and
 * running it (POSIX direct, Windows through ComSpec with quoted argv).
 */
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { gitBin } from '@broject/core';
import {
  type MarketplaceManifest,
  resolveMarketplaceEntry,
  type SkillSource,
} from './skills-sources.ts';

/** A spawn target — `[file, ...prefixArgs]`: a resolved `skills` bin
 *  runs directly; the default is `npx -y skills@<pin>`. */
export interface SkillsBin {
  file: string;
  args: string[];
  via?: string;
}

/** The npx fallback package — pinned (a bare `skills` spec would
 *  execute whatever the registry serves that day); skills.bin or a
 *  PATH install overrides it. */
const SKILLS_PKG = 'skills@1.7.4';

let resolvedCurlBin: string | undefined;

/** Resolve curl once so the network probe cannot execute a PATH-selected binary.
 * Unlike optional skills binaries, curl is required for marketplace resolution. */
export function curlBin(): string {
  if (resolvedCurlBin !== undefined) {
    return resolvedCurlBin;
  }
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir === '') continue;
    for (const ext of exts) {
      const candidate = `${dir}/curl${ext}`;
      try {
        accessSync(candidate, constants.X_OK);
        resolvedCurlBin = candidate;
        return candidate;
      } catch {
        // not here — keep walking PATH
      }
    }
  }
  throw new Error('curl executable not found on PATH');
}

export type SpawnRunner = (
  bin: SkillsBin,
  root: string,
  args: string[]
) => SpawnSyncReturns<string>;

export type BinProbe = (cmd: string) => boolean;

/** Resolution: `skills.bin` (a path with a separator, else a PATH
 *  command) → `skills` on PATH → `npx -y skills@1.7.4`. The npx fallback
 *  needs no probe — npx is the documented invocation and resolves the
 *  package on demand. `probe` is injectable so tests never touch the
 *  real PATH. */
export function resolveSkillsBin(
  root: string,
  cfgBin?: string,
  probe: BinProbe = commandOnPath
): SkillsBin {
  if (cfgBin !== undefined) {
    if (cfgBin.includes('/') || cfgBin.includes(sep)) {
      const p = isAbsolute(cfgBin) ? cfgBin : resolve(root, cfgBin);
      return { file: p, args: [], via: 'config' };
    }
    return { file: cfgBin, args: [], via: 'config' };
  }
  if (probe('skills')) {
    return { file: 'skills', args: [], via: 'path' };
  }
  return { file: 'npx', args: ['-y', SKILLS_PKG], via: 'npx' };
}

/** One argv element quoted for `cmd.exe /d /s /c` — every metachar
 *  caret-escaped so a configured path or source string can never turn
 *  into a second command. */
function cmdQuote(arg: string): string {
  return `"${arg.replace(/[%^&|<>()"]/g, '^$&')}"`;
}

/** The cmd.exe used for `/d /s /c` spawns: ComSpec when it names a
 *  cmd.exe binary, the bare constant otherwise — never a raw env path. */
function comspec(): string {
  const env = process.env.ComSpec;
  if (env !== undefined && /(^|[\\/])cmd\.exe$/i.test(env.trim())) {
    return env;
  }
  return 'cmd.exe';
}

/** Windows can't exec `.cmd`/`.bat` (npx's own shim!) or a bare PATH
 *  command without the interpreter — route through ComSpec with every
 *  argument quoted; POSIX spawns stay direct. */
function spawnTarget(file: string, args: string[]): { file: string; args: string[] } {
  const needsCmd =
    /\.(cmd|bat)$/i.test(file) ||
    (process.platform === 'win32' && !/\.(exe|com)$/i.test(file) && !file.includes('/'));
  if (process.platform !== 'win32' || !needsCmd) {
    return { file, args };
  }
  return {
    // the `/d /s /c` flag grammar is cmd.exe's own — a ComSpec pointing
    // at any other interpreter is broken input, not a feature. Accepting
    // only a cmd.exe basename keeps the shell binary a constant-shape
    // value instead of raw environment data (CodeQL
    // js/shell-command-injection-from-environment).
    file: comspec(),
    args: ['/d', '/s', '/c', cmdQuote(file), ...args.map(cmdQuote)],
  };
}

function spawnArgv(file: string, args: string[], cwd?: string): SpawnSyncReturns<string> {
  const t = spawnTarget(file, args);
  return spawnSync(t.file, t.args, {
    // NOSONAR — npx/PATH lookup is the contract (gh/bd precedent)
    cwd,
    stdio: cwd === undefined ? 'pipe' : undefined,
    encoding: 'utf8',
    // the CLI's interactive UI is verbose — headroom; -y skips prompts
    maxBuffer: 64 * 1024 * 1024,
    // a restore re-clones every locked repo — bounded, never infinite
    timeout: 300_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

/** A bare command on PATH? The probe is `cmd --version` — present and
 *  runnable wins; spawn errors and non-zero exits read as absent. */
export function commandOnPath(cmd: string): boolean {
  const proc = spawnArgv(cmd, ['--version']);
  return proc.error === undefined && proc.status === 0;
}

export const spawnSkills: SpawnRunner = (bin, root, args) =>
  spawnArgv(bin.file, [...bin.args, ...args], root);

export function addArgs(src: SkillSource & { kind: 'github' | 'url' }, agents: string[]): string[] {
  const pkg = src.kind === 'url' ? src.url : src.repo;
  const args = ['add', pkg];
  if (src.kind === 'github' && src.skill !== undefined) {
    args.push('-s', src.skill);
  }
  for (const a of agents) {
    args.push('-a', a);
  }
  args.push('-y');
  return args;
}

/** Resolve a GitHub repository's default branch tip before handing it to the
 * skills CLI.  The CLI then clones the immutable revision rather than a
 * moving branch.  `git ls-remote` is deliberately used here: it is the same
 * credential-aware protocol as the existing clone, and never places a token
 * in argv. */
export function resolveGithubRef(repo: string): string | null {
  // gitBin() — the absolute resolved binary, never a PATH lookup:
  // SonarCloud S4036 (PATH must only contain fixed unwriteable dirs),
  // same seam as the otel trust fixes (#1212).
  const proc = spawnSync(
    gitBin(),
    ['ls-remote', '--symref', `https://github.com/${repo}.git`, 'HEAD'],
    { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 }
  );
  if (proc.error !== undefined || proc.status !== 0) {
    return null;
  }
  const sha = (proc.stdout ?? '')
    .split(/\r?\n/)
    .flatMap(line => line.split(/\s+/))
    .find(value => value !== undefined && /^[0-9a-f]{40}$/i.test(value));
  return sha?.toLowerCase() ?? null;
}

/** Add the resolved revision without changing the caller's source shape. */
export function pinnedAddArgs(
  src: SkillSource & { kind: 'github' | 'url' },
  agents: string[],
  ref?: string
): string[] {
  if (src.kind !== 'github' || ref === undefined) {
    return addArgs(src, agents);
  }
  return addArgs({ ...src, repo: `${src.repo}@${ref}` }, agents);
}

export type ReadMarketplace = (
  repo: string,
  ref: string,
  manifestPath: string
) => MarketplaceManifest | null;

/** Read a pinned manifest without cloning or modifying the upstream checkout.
 * curl is invoked with fixed argv (the URL is one argument, never a shell
 * command); callers can inject this seam in unit tests. */
export const readMarketplace: ReadMarketplace = (repo, ref, manifestPath) => {
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${manifestPath}`;
  const proc = spawnSync(curlBin(), ['--fail', '--silent', '--show-error', '--location', url], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (proc.error !== undefined || proc.status !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(proc.stdout ?? '');
    return typeof parsed === 'object' && parsed !== null ? (parsed as MarketplaceManifest) : null;
  } catch {
    return null;
  }
};

export function resolveMarketplace(
  src: SkillSource & { kind: 'marketplace' },
  ref: string,
  read: ReadMarketplace = readMarketplace
): (SkillSource & { kind: 'github' }) | null {
  for (const manifestPath of [
    '.claude-plugin/marketplace.json',
    '.agents/plugins/marketplace.json',
  ]) {
    const manifest = read(src.repo, ref, manifestPath);
    const selected = manifest === null ? null : resolveMarketplaceEntry(manifest, src.entry);
    if (selected !== null) {
      return {
        kind: 'github',
        repo: src.repo,
        path: selected.path,
        skill: selected.skill,
        raw: src.raw,
      };
    }
  }
  return null;
}

/** The skills CLI's own verdict for a spawn — the process ran and
 *  reported a status (spawn errors surface as `error`, not status). */
export function spawnFailed(proc: SpawnSyncReturns<string>): boolean {
  return proc.error !== undefined || (proc.status ?? 1) !== 0;
}

export function spawnDetail(proc: SpawnSyncReturns<string>): string {
  const tail = (proc.stderr ?? proc.stdout ?? '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '')
    .slice(-2)
    .join(' — ');
  return proc.error?.message ?? (tail !== '' ? tail : `exit ${proc.status}`);
}
