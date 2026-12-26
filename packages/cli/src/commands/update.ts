/**
 * `bro update` — self-update (spec: specs/bro-update.spec.md): the
 * source checkout's fresh build becomes the pinned global install, then
 * every installed/stale host client refreshes its bro plugin/adapter.
 *
 *   bro update [--full] [--dry-run] [--skip-clients] [--clients <a,b>]
 *
 * Steps: pull --ff-only the source checkout → npm install (or ci with
 * --full) → build → npm pack → global tarball install → per-client
 * refresh through the NEW on-disk build. Fail-closed where it matters:
 * every step before the global install leaves the pinned install
 * working — a red npm install (the JFrog 403 class) fails loudly and
 * touches nothing. The global install is the point of no return by
 * design: after it, the on-disk dist is the new build and the client
 * refresh spawns it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  EXIT,
  CommandError,
  flag,
  gitTry,
  hasHelpFlag,
  loadConfig,
  positionals,
  updateSection,
} from '@broject/core';
import { SELF_ENTRY } from './self-entry.ts';
import { installClient } from './plugins.ts';

// eslint-disable-next-line xss/no-mixed-html -- <a,b> is a CLI usage placeholder, not HTML
const UPDATE_USAGE = 'usage: bro update [--full] [--dry-run] [--skip-clients] [--clients <a,b>]';

export interface UpdateDeps {
  sourceRepo(): string;
  pull(dir: string): void;
  installDeps(dir: string, full: boolean): void;
  build(dir: string): void;
  pack(dir: string): string;
  installGlobal(tarball: string): void;
  globalEntry(): string;
  refreshableClients(): string[];
  /** Returns the per-scope outcomes so the caller can fail on refusals
   *  (JAzmk: a blocked refresh must not report success). */
  refreshClient(
    entry: string,
    client: string
  ): Array<{
    client: string;
    scope: string;
    action: string;
    path: string;
  }>;
}

export interface UpdatePlan {
  repo: string;
  full: boolean;
  dryRun: boolean;
  skipClients: boolean;
  clients: string[];
  /** The refresh set discovers at run time — a dry run or
   *  --skip-clients never spawns the discovery (kilo/codeant on #1865). */
  clientsDeferred: boolean;
}

function sh(cmd: string, args: string[], cwd: string): void {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    const tail = (res.stderr || res.stdout || '').split('\n').filter(Boolean).slice(-3).join(' | ');
    throw new CommandError(
      `${cmd} ${args.join(' ')} failed in ${cwd} — ${tail || `exit ${res.status}`}`,
      EXIT.error
    );
  }
}

/** The repo root of the caller's checkout — the sibling fallback anchors
 *  here, not the cwd: a nested directory would otherwise look for
 *  bro-stable in the wrong parent (kilo on #1865). */
function callerRepoRoot(): string {
  const root = gitTry(['rev-parse', '--show-toplevel']);
  if (root.code === 0 && root.out.trim() !== '') {
    return root.out.trim();
  }
  return process.cwd();
}

/** The source checkout the fresh build comes from — config `update.repo`
 *  wins; the default is the sibling `bro-stable` of the caller's repo
 *  root (the rig layout: dev and stable checkouts side by side). */
export function resolveSourceRepo(cwd: string, configured: string | undefined): string {
  if (configured !== undefined && configured.trim() !== '') {
    const dir = resolve(configured.trim());
    if (!existsSync(dir)) {
      throw new CommandError(`update.repo ${dir} does not exist — fix the config`, EXIT.error);
    }
    return dir;
  }
  const sibling = resolve(dirname(callerRepoRoot()), 'bro-stable');
  if (existsSync(sibling)) {
    return sibling;
  }
  throw new CommandError(
    'no source checkout — set update.repo in bro.config.json (the stable checkout the fresh build comes from)',
    EXIT.error
  );
}

/** The installed/stale global host clients — the clients surface's own
 *  verdict; absent clients never refresh (installing a new host is
 *  `bro clients install`, a separate decision). The rows carry `state`
 *  (`installed | stale | absent`); `status` is the legacy spelling. */
export function refreshableClientsFrom(
  list: Array<{ client: string; scope: string; state?: string; status?: string }>
): string[] {
  const out: string[] = [];
  for (const row of list) {
    if (row.scope !== 'global') {
      continue;
    }
    const state = row.state ?? row.status;
    if (state !== 'installed' && state !== 'stale') {
      continue;
    }
    if (!out.includes(row.client)) {
      out.push(row.client);
    }
  }
  return out;
}

/** Every step, printed before anything runs. `clientsDeferred` marks the
 *  refresh set as discoverable only at run time (a dry run or
 *  --skip-clients never spawns the discovery). */
export function buildPlan(plan: UpdatePlan): string[] {
  const steps: string[] = [];
  steps.push(`pull --ff-only ${plan.repo}`);
  steps.push(`npm ${plan.full ? 'ci' : 'install'} ${plan.repo}`);
  steps.push(`build ${plan.repo}`);
  steps.push(`pack + global install ${plan.repo}`);
  let clientSteps: string[] = plan.clients.map(c => `refresh client ${c}`);
  if (plan.clientsDeferred) {
    clientSteps = ['refresh clients (discovered at run time)'];
  }
  if (plan.skipClients) {
    clientSteps = [];
  }
  steps.push(...clientSteps);
  return steps;
}

/** The real steps — git/npm/spawn against the source checkout and the
 *  running global install. The clients refresh spawns the NEW on-disk
 *  dist entry: after the global install the package files are the fresh
 *  build, so the spawned children run the new code with new adapters. */
function realDeps(ctx: { repo: string; globalEntry(): string }): UpdateDeps {
  return {
    sourceRepo() {
      return resolveSourceRepo(process.cwd(), ctx.repo);
    },
    pull(dir) {
      sh('git', ['pull', '--ff-only'], dir);
    },
    installDeps(dir, full) {
      sh(
        'npm',
        full ? ['ci', '--no-audit', '--no-fund'] : ['install', '--no-audit', '--no-fund'],
        dir
      );
    },
    build(dir) {
      sh('npm', ['run', 'build', '--silent'], dir);
    },
    pack(dir) {
      const cliDir = join(dir, 'packages/cli');
      const stale = readdirSync(cliDir).filter(
        f => f.startsWith('broject-bro-') && f.endsWith('.tgz')
      );
      for (const f of stale) {
        rmSync(join(cliDir, f));
      }
      sh('npm', ['pack', '--pack-destination', '.'], cliDir);
      // single pass: the fresh tarball is the newest broject tarball the
      // pack step just produced (kody on #1865: no second directory scan)
      const tarball = readdirSync(cliDir)
        .filter(f => f.startsWith('broject-bro-') && f.endsWith('.tgz'))
        .sort()
        .at(-1);
      if (tarball === undefined) {
        throw new CommandError('npm pack produced no tarball', EXIT.error);
      }
      // the tarball stamps the SOURCE checkout's commit — the caller's
      // repo is a different repository (kilo/greptile on #1865)
      const sha = gitTry(['-C', dir, 'rev-parse', '--short', 'HEAD']).out.trim();
      const stamped = join(cliDir, tarball.replace('.tgz', `-${sha}.tgz`));
      renameSync(join(cliDir, tarball), stamped);
      return stamped;
    },
    installGlobal(tarball) {
      sh('npm', ['i', '-g', tarball], dirname(tarball));
    },
    globalEntry() {
      return ctx.globalEntry();
    },
    refreshableClients() {
      const entry = ctx.globalEntry();
      const res = spawnSync(process.execPath, [entry, 'clients', 'list', '--json'], {
        encoding: 'utf8',
      });
      if (res.status !== 0) {
        throw new CommandError(
          `clients list failed — ${(res.stderr || '').slice(0, 200)}`,
          EXIT.error
        );
      }
      const rows = parseClientsList(res.stdout);
      return refreshableClientsFrom(Array.isArray(rows) ? rows : []);
    },
    refreshClient(entry, client) {
      // plugins.ts's installClient is the full-matrix facade: manifest
      // clients (claude/codex/cursor) re-copy the cache and re-register
      // through their own planes; adapter clients overwrite the files.
      // The bare `bro clients install` refuses manifest clients — the
      // exact gap greptile flagged on #1865. A refused outcome fails the
      // refresh loudly: a silent success while the adapter stayed stale
      // is the exact failure class greptile flagged (JAzmk).
      const outcomes = installClient(client, ['global'], {
        cwd: process.cwd(),
        env: process.env,
        dryRun: false,
        force: false,
      });
      for (const o of outcomes) {
        console.log(`update: ${client} ${o.scope} ${o.action} — ${o.path}`);
      }
      if (outcomes.some(o => o.action === 'refused')) {
        throw new CommandError(
          `client ${client} refresh refused — see the outcomes above`,
          EXIT.error
        );
      }
      return outcomes.map(o => ({
        client: o.client,
        scope: o.scope,
        action: o.action,
        path: o.path,
      }));
    },
  };
}

/** The clients-list decode — a malformed list is a degraded refresh, not
 *  a raw SyntaxError escaping the CommandError contract (amazon-q on
 *  #1865). */
function parseClientsList(stdout: string): Array<{
  client: string;
  scope: string;
  state?: string;
  status?: string;
}> {
  try {
    return JSON.parse(stdout) as Array<{
      client: string;
      scope: string;
      state?: string;
      status?: string;
    }>;
  } catch (err) {
    throw new CommandError(
      `clients list emitted non-JSON output — ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
      EXIT.error
    );
  }
}

/** Run the planned steps — the global install is last before the client
 *  refresh: everything before it leaves the pinned install working (the
 *  JFrog 403 contract). */
function execute(plan: UpdatePlan, deps: UpdateDeps): void {
  deps.pull(plan.repo);
  deps.installDeps(plan.repo, plan.full);
  deps.build(plan.repo);
  const tarball = deps.pack(plan.repo);
  console.log(`update: packed ${tarball}`);
  deps.installGlobal(tarball);
  console.log('update: global install refreshed');
  if (plan.skipClients) {
    console.log('update: client refresh skipped (--skip-clients)');
    return;
  }
  const entry = deps.globalEntry();
  for (const client of plan.clients) {
    deps.refreshClient(entry, client);
    console.log(`update: refreshed client ${client}`);
  }
}

/** The running global bro's dist entry — SELF_ENTRY, the repo's own
 *  facade for the entry script (absolutized at load, hooks.js sibling
 *  resolved). Lazy: only resolved when the real deps actually need it. */
function globalEntryPath(): string {
  if (SELF_ENTRY !== null) {
    return SELF_ENTRY;
  }
  throw new CommandError(
    'cannot locate the running global bro entry (argv is not bro-shaped) — run `bro update` from the installed CLI',
    EXIT.error
  );
}

/** The configured source repo — `update.repo` from the config layers
 *  (empty string when unset; the sibling fallback resolves later). */
function loadUpdateRepo(): string {
  const cfg = loadConfig(process.cwd(), { update: updateSection }).update as { repo: string };
  return cfg.repo;
}

/** The off-leg set — the plan still names the requested hosts when the
 *  caller gave them; otherwise the discovery defers to run time. */
function deferredOrRequestedSet(requested: string[] | undefined): {
  clients: string[];
  clientsDeferred: boolean;
} {
  if (requested !== undefined) {
    return { clients: requested, clientsDeferred: false };
  }
  return { clients: [], clientsDeferred: true };
}

/** The refresh-set selection — the requested names intersect the
 *  installed/stale verdict (naming an absent host must not install it,
 *  greptile/kilo on #1865); discovery is lazy: a dry run or
 *  --skip-clients never spawns the clients list, and the plan marks the
 *  set as deferred. */
function resolveRefreshSet(
  requested: string[] | undefined,
  refreshLeg: boolean,
  impl: UpdateDeps
): { clients: string[]; clientsDeferred: boolean } {
  if (!refreshLeg) {
    return deferredOrRequestedSet(requested);
  }
  const discovered = impl.refreshableClients();
  if (requested === undefined) {
    return { clients: discovered, clientsDeferred: false };
  }
  const clients = requested.filter(c => discovered.includes(c));
  for (const missing of requested.filter(c => !discovered.includes(c))) {
    console.log(`update: client ${missing} not installed — skipped`);
  }
  return { clients, clientsDeferred: false };
}

/** The plan + its log line — the dispatcher's read-only half. */
function planUpdate(argv: string[], deps: UpdateDeps): { plan: UpdatePlan; dryRun: boolean } {
  const dryRun = argv.includes('--dry-run');
  const full = argv.includes('--full');
  const skipClients = argv.includes('--skip-clients');
  const requested = flag(argv, '--clients')
    ?.split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const refreshLeg = !dryRun && !skipClients;
  const { clients, clientsDeferred } = resolveRefreshSet(requested, refreshLeg, deps);
  const plan: UpdatePlan = {
    repo: deps.sourceRepo(),
    full,
    dryRun,
    skipClients,
    clients,
    clientsDeferred,
  };
  console.log(`update: source ${plan.repo}${full ? ' (npm ci)' : ''}${dryRun ? ' — DRY RUN' : ''}`);
  for (const step of buildPlan(plan)) {
    console.log(`update: ${step}`);
  }
  return { plan, dryRun };
}

/** The client refresh — a refused outcome (the host CLI refused the
 *  reinstall) fails the refresh loudly: a silent success report while
 *  the adapter stayed stale is the exact failure class greptile flagged
 *  on #1865 (blocked refresh reported success). */
function refreshOneClient(deps: UpdateDeps, client: string): void {
  const entry = deps.globalEntry();
  const outcomes = deps.refreshClient(entry, client);
  for (const o of outcomes) {
    console.log(`update: ${client} ${o.scope} ${o.action} — ${o.path}`);
  }
  if (outcomes.some(o => o.action === 'refused')) {
    throw new CommandError(`client ${client} refresh refused — see the outcomes above`, EXIT.error);
  }
}

export function runUpdate(argv: string[], deps?: UpdateDeps): void {
  if (hasHelpFlag(argv)) {
    console.log(UPDATE_USAGE);
    return;
  }
  const pos = positionals(argv, new Set(['--clients']), {
    boolFlags: new Set(['--full', '--dry-run', '--skip-clients']),
    strict: true,
  });
  if (pos.length > 0) {
    throw new CommandError(`unexpected args: ${pos.join(' ')}`, EXIT.usage);
  }
  const impl = deps ?? realDeps({ repo: loadUpdateRepo(), globalEntry: globalEntryPath });
  const { plan, dryRun } = planUpdate(argv, impl);
  if (dryRun) {
    console.log('update: dry run — nothing executed');
    return;
  }
  execute(plan, impl);
}

export function runUpdateCommand(argv: string[]): void {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(UPDATE_USAGE);
    return;
  }
  runUpdate(argv);
}
