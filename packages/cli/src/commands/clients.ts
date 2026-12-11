/**
 * `bro clients` — the agents that use bro (spec: specs/bro-cl1.md,
 * moving the client half of specs/bro-1qpk.1.md out of `bro plugins`):
 *
 *   bro clients [list [--json]]                client × scope install matrix
 *   bro clients install <client> [--global] [--local] [--dry-run]
 *   bro clients uninstall <client> [--global] [--local] [--dry-run] [--force]
 *
 * The adapter clients (opencode, kilo, pi, omp) are `plugins.ts`'s surface:
 * one CLIENTS table, one artifact-resolution order, one row implementation
 * shared with `bro plugins list` and doctor (bro-kur — a stale duplicate
 * here once shipped a different artifact order, and doctor reported a
 * freshly installed catalog bundle as stale while `bro plugins list` read
 * it installed). This module keeps only what is genuinely its own — the
 * manifest clients: claude, codex, cursor consume the repo-root plugin
 * through their own marketplace machinery, so there is no adapter module
 * to materialize; the list matrix carries a read-only probe per client and
 * the mutate verbs refuse with the client's own install command. devin has
 * no local install surface (cloud sessions) and herdr is this rig's own
 * multiplexer — neither gets a row.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CommandError, EXIT, hasHelpFlag, printUsage } from '@broject/core';
import { positionals } from './args.ts';
import { cliVersion } from './githooks.ts';
import {
  clientNames,
  installClient as installAdapter,
  isBroAdapter,
  pluginRows as adapterRows,
  scopesOf,
  uninstallClient as uninstallAdapter,
  type InstallState,
  type MutateOpts,
  type Outcome,
  type PluginRow,
  type PluginScope,
} from './plugins.ts';

export type { InstallState, MutateOpts, Outcome, PluginRow, PluginScope };
export { clientNames, isBroAdapter, scopesOf };

/** Manifest-based clients — claude, codex, cursor — plus the version
 *  arithmetic their probes share. */
interface ManifestClientSpec {
  /** how the client's own marketplace installs bro — printed by the
   *  mutate verbs instead of a silent unknown-client error */
  readonly installHint: string;
  probes(cwd: string, env: NodeJS.ProcessEnv): Array<Omit<PluginRow, 'client'>>;
}

/** Numeric triple compare — '0.10.0' must not sort below '0.9.0'. */
function semverKey(v: string): number[] {
  return v.split('.').map(n => parseInt(n, 10) || 0);
}

function newerThan(a: string, b: string): boolean {
  const ka = semverKey(a);
  const kb = semverKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const x = ka.at(i) ?? 0;
    const y = kb.at(i) ?? 0;
    if (x !== y) {
      return x > y;
    }
  }
  return false;
}

/** This bro's own version — the bar a cached plugin copy is measured
 *  against. `cliVersion`'s unresolvable fallback ('0') is never newer
 *  than a cache, so an unresolvable version reads installed, the same
 *  "no staleness verdict" the null version used to encode. */
function broVersion(): string {
  return cliVersion();
}

/** The newest `x.y.z` directory holding a plugin manifest — the cache
 *  layout claude (plugins/cache/<name>/<name>/<ver>) and codex
 *  (plugins/cache/bro/bro/<ver>) both use. */
function newestCachedVersion(cacheDir: string): string | null {
  let best: string | null = null;
  let entries: string[] = [];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- cacheDir is the client's own plugin-cache path under its config home (env-seamed in tests); listing it is the probe
    entries = readdirSync(cacheDir);
  } catch {
    return null;
  }
  // full SemVer only — a prerelease tag (release.yml cuts 0.3.5-beta.0)
  // must still count as a cached version, while 1.2.3.4 / 1.2.3_rc1
  // suffixes that would mislead the segment compare must not. The core
  // match plus a bounded suffix check avoids the combined-quantifier
  // shape detect-unsafe-regex flags in one pattern.
  const isFullSemver = (e: string): boolean => {
    const core = /^\d+\.\d+\.\d+/.exec(e);
    if (core === null || core.index !== 0) {
      return false;
    }
    const suffix = e.slice(core[0].length);
    if (suffix === '') {
      return true;
    }
    return (suffix[0] === '-' || suffix[0] === '+') && /^[0-9A-Za-z.-]+$/.test(suffix.slice(1));
  };
  for (const e of entries) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- e is an entry of the client's own cache dir; the manifest probe reads only
    if (!isFullSemver(e) || !existsSync(join(cacheDir, e, 'plugin.json'))) {
      continue;
    }
    if (best === null || newerThan(e, best)) {
      best = e;
    }
  }
  return best;
}

/** Shared shape for the marketplace+cache clients (claude, codex):
 *  registered in the client's own marketplace config AND a cached plugin
 *  copy at or above this bro's version = installed; a cache older than
 *  this bro = stale; a cache without the registration — or either half
 *  alone — is a half install, and a half install is present, never
 *  stale (stale means "an update is pending", present means "not fully
 *  wired"). */
function marketplaceCacheProbe(registered: boolean, cacheDir: string): Omit<PluginRow, 'client'> {
  const ver = newestCachedVersion(cacheDir);
  let state: InstallState = 'absent';
  if (ver !== null) {
    if (!registered) {
      state = 'present';
    } else {
      state = !newerThan(broVersion(), ver) ? 'installed' : 'stale';
    }
  } else if (registered) {
    state = 'present';
  }
  return { scope: 'global', state, path: ver === null ? cacheDir : join(cacheDir, ver) };
}

function claudeProbes(_cwd: string, env: NodeJS.ProcessEnv): Array<Omit<PluginRow, 'client'>> {
  const home = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let registered = false;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- home is the CLAUDE_CONFIG_DIR seam (fixture in tests); the marketplace manifest is the probe's whole subject
    const m = JSON.parse(readFileSync(join(home, 'plugins', 'known_marketplaces.json'), 'utf8'));
    registered = m !== null && typeof m === 'object' && 'bro' in m;
  } catch {
    // no marketplaces file or unreadable — treat as unregistered
  }
  return [marketplaceCacheProbe(registered, join(home, 'plugins', 'cache', 'bro', 'bro'))];
}

function codexProbes(_cwd: string, env: NodeJS.ProcessEnv): Array<Omit<PluginRow, 'client'>> {
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  let registered = false;
  try {
    registered = /^\[marketplaces\.bro\]\s*$/m.test(
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- home is the CODEX_HOME seam (fixture in tests); config.toml is the registration probe
      readFileSync(join(home, 'config.toml'), 'utf8')
    );
  } catch {
    // no config.toml — treat as unregistered
  }
  return [marketplaceCacheProbe(registered, join(home, 'plugins', 'cache', 'bro', 'bro'))];
}

/** The cursor plugin manifest's identity — the "is this slot ours"
 *  test plus the version the staleness verdict compares, the role
 *  isBroAdapter plays for emitted adapters. */
function cursorManifest(dir: string): { name: string | null; version: string | null } {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the cursor plugin slot under CURSOR_CONFIG_DIR (fixture in tests); the manifest is the identity probe
    const parsed = JSON.parse(readFileSync(join(dir, '.cursor-plugin', 'plugin.json'), 'utf8')) as {
      name?: string;
      version?: string;
    };
    return {
      name: typeof parsed.name === 'string' ? parsed.name : null,
      version: typeof parsed.version === 'string' ? parsed.version : null,
    };
  } catch {
    return { name: null, version: null };
  }
}

function cursorPluginStateAt(dir: string): { state: InstallState; path: string } {
  // lstat, not existsSync — a dangling symlink (the checkout it pointed
  // at moved) is stale, not absent, and existsSync follows links
  let entry: Stats;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the cursor plugin slot under CURSOR_CONFIG_DIR (fixture in tests); lstat distinguishes a dangling symlink from absence
    entry = lstatSync(dir);
  } catch {
    return { state: 'absent', path: dir };
  }
  if (entry.isSymbolicLink()) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- resolves the slot's own symlink; failure is the stale verdict
      statSync(dir);
    } catch {
      return { state: 'stale', path: dir };
    }
  }
  const manifest = cursorManifest(dir);
  if (manifest.name !== 'bro') {
    return { state: 'present', path: dir };
  }
  // an older manifest at the slot — an update this bro ships is pending
  if (manifest.version !== null && newerThan(broVersion(), manifest.version)) {
    return { state: 'stale', path: dir };
  }
  return { state: 'installed', path: dir };
}

function cursorProbes(_cwd: string, env: NodeJS.ProcessEnv): Array<Omit<PluginRow, 'client'>> {
  // CURSOR_CONFIG_DIR is honored by Cursor's CLI where set; the tests
  // use it as their seam
  const home = env.CURSOR_CONFIG_DIR || join(homedir(), '.cursor');
  // the documented local install — the symlink Cursor's plugin README
  // prescribes (integrations/cursor → plugins/local/bro)
  const local = cursorPluginStateAt(join(home, 'plugins', 'local', 'bro'));
  if (local.state !== 'absent') {
    return [{ scope: 'global', ...local }];
  }
  // the marketplace path — a cloned marketplace repo holding the
  // manifest; look one owner deep under github.com/, the layout
  // Cursor's marketplace clones use
  const marketplaces = join(home, 'plugins', 'marketplaces');
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- home is the CURSOR_CONFIG_DIR seam; the marketplace clone layout is the probe's subject
    for (const owner of readdirSync(join(marketplaces, 'github.com'))) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- owner is a directory entry of the marketplace root; one owner deep is the documented clone layout
      for (const repo of readdirSync(join(marketplaces, 'github.com', owner))) {
        const dir = join(marketplaces, 'github.com', owner, repo);
        try {
          const parsed = JSON.parse(
            // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is a marketplace clone being probed for bro's manifest; unreadable clones are skipped
            readFileSync(join(dir, '.cursor-plugin', 'marketplace.json'), 'utf8')
          ) as { name?: string };
          if (parsed.name === 'bro') {
            return [{ scope: 'global', state: 'installed', path: dir }];
          }
        } catch {
          // not a bro marketplace clone — keep scanning
        }
      }
    }
  } catch {
    // no marketplaces dir — fall through to absent
  }
  return [{ scope: 'global', ...local }];
}

const MANIFEST_CLIENTS: Record<string, ManifestClientSpec> = {
  claude: {
    installHint: 'claude plugin marketplace add <path-or-repo> && claude plugin install bro@bro',
    probes: claudeProbes,
  },
  codex: {
    installHint: 'codex plugin marketplace add <path-or-repo>, then codex plugin install bro@bro',
    probes: codexProbes,
  },
  cursor: {
    installHint:
      '/add-plugin https://github.com/ThePlenkov/bro in Cursor (Customize → bro), or symlink integrations/cursor to ~/.cursor/plugins/local/bro',
    probes: cursorProbes,
  },
};

/** The manifest clients — listed and doctor-visible, but their install
 *  belongs to their own marketplace machinery. */
export function manifestClientNames(): string[] {
  return Object.keys(MANIFEST_CLIENTS);
}

/** The client × scope matrix — `bro clients list` and doctor's row. The
 *  adapter rows come from `plugins.ts`'s single implementation (bro-kur);
 *  the manifest clients append their read-only probes. */
export function pluginRows(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): PluginRow[] {
  return [...adapterRows(cwd, env), ...manifestRows(cwd, env)];
}

function manifestRows(cwd: string, env: NodeJS.ProcessEnv): PluginRow[] {
  const rows: PluginRow[] = [];
  for (const [name, client] of Object.entries(MANIFEST_CLIENTS)) {
    for (const probe of client.probes(cwd, env)) {
      rows.push({ client: name, ...probe });
    }
  }
  return rows;
}

/** The mutate verbs refuse a manifest client with its own install
 *  command — the adapter mutation itself lives in `plugins.ts`. */
function refuseManifestMutation(name: string): void {
  const manifest = manifestClient(name);
  if (manifest !== undefined) {
    throw new CommandError(
      `clients: "${name}" installs through its own marketplace — ${manifest.installHint}`,
      EXIT.usage
    );
  }
  if (!clientNames().includes(name)) {
    throw new CommandError(
      `clients: unknown client "${name}" — known: ${[...clientNames(), ...manifestClientNames()].join(', ')}`,
      EXIT.usage
    );
  }
}

/** The declared union survives the lookup — a Record<string, T> index
 *  narrows away undefined on direct assignment, which would make the
 *  caller's check a type error. */
function manifestClient(name: string): ManifestClientSpec | undefined {
  // the own-property test IS the known-client check — inherited members
  // like `constructor` must not pass as manifest clients (their hint
  // would print as undefined); name is user argv. Reflect.get keeps the
  // read out of Codacy's generic object-injection pattern (the same
  // idiom spawn-decide-cmd.ts uses for its providers record).
  return Object.hasOwn(MANIFEST_CLIENTS, name) ? Reflect.get(MANIFEST_CLIENTS, name) : undefined;
}

export function installClient(name: string, scopes: PluginScope[], opts: MutateOpts): Outcome[] {
  refuseManifestMutation(name);
  return installAdapter(name, scopes, opts);
}

export function uninstallClient(name: string, scopes: PluginScope[], opts: MutateOpts): Outcome[] {
  refuseManifestMutation(name);
  return uninstallAdapter(name, scopes, opts);
}

/** The flags `bro clients install|uninstall` accepts — a mistyped flag
 *  must not be silently dropped: dropping it hides both the typo and
 *  whatever value it was supposed to carry. */
const CLIENT_FLAGS = new Set(['--global', '--local', '--dry-run', '--force']);

function clientArg(rest: string[]): string {
  const pos = positionals(rest, new Set(), { boolFlags: CLIENT_FLAGS, strict: true });
  const name = pos.at(0);
  if (pos.length !== 1 || name === undefined) {
    throw new CommandError(
      `usage: bro clients install|uninstall <${[...clientNames(), ...manifestClientNames()].join('|')}> [--global] [--local] [--dry-run] [--force]`,
      EXIT.usage
    );
  }
  return name;
}

const CLIENTS_USAGE =
  'usage: bro clients [list [--json] | install <client> [--global] [--local] [--dry-run] | uninstall <client> [--global] [--local] [--dry-run] [--force]]';

export function runClientsCommand(argv: string[]): void {
  const [sub, ...rest] = argv;
  if (hasHelpFlag(argv)) {
    printUsage(CLIENTS_USAGE, 0);
  }
  runClientSubcommand(sub, rest);
}

/** `sub` is typed possibly-undefined so the no-argv dispatch stays
 *  expressible as a switch case (the registry passes a plain string). */
function runClientSubcommand(sub: string | undefined, rest: string[]): void {
  switch (sub) {
    case undefined:
    case 'list': {
      const rows = pluginRows();
      if (rest.includes('--json')) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      for (const r of rows) {
        console.log(`${r.client.padEnd(10)} ${r.scope.padEnd(7)} ${r.state.padEnd(10)} ${r.path}`);
      }
      return;
    }
    case 'install':
    case 'uninstall': {
      const name = clientArg(rest);
      const opts: MutateOpts = {
        dryRun: rest.includes('--dry-run'),
        force: rest.includes('--force'),
        cwd: process.cwd(),
        env: process.env,
      };
      const mutate = sub === 'install' ? installClient : uninstallClient;
      const outcomes = mutate(name, scopesOf(rest), opts);
      printOutcomes(outcomes);
      if (outcomes.some(o => o.action === 'refused')) {
        throw new CommandError('clients: refused', EXIT.error);
      }
      return;
    }
    default:
      throw new CommandError(CLIENTS_USAGE, EXIT.usage);
  }
}

function printOutcomes(outcomes: Outcome[]): void {
  for (const o of outcomes) {
    console.log(`${o.client} ${o.scope}: ${o.action} — ${o.path}${o.note ? ` (${o.note})` : ''}`);
  }
}
