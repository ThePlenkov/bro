/**
 * Entry seam for `bro skills`: the BRO-69 locked lifecycle surface and the
 * legacy vendor commands share one command name without sharing resolution
 * machinery. Bare invocations and `show` are lockfile-only; explicit legacy
 * subcommands delegate unchanged to the pre-existing implementation.
 */
import { resolve } from 'node:path';
import { type ExitCode, hasHelpFlag, positionals, printUsage } from '@broject/core';
import { flag, flagZone } from './args.ts';
import { runSkillsCommand as runLegacySkillsCommand } from './skills.ts';
import {
  activeSkills,
  dormantLine,
  dormantSkills,
  lifecycleDiagnosticLines,
  loadSkillLifecycleLock,
  readLockedSkillInstructions,
  type SkillLifecycleLock,
  skillsJson,
} from './skills-lifecycle.ts';

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `Usage: bro skills [command] [options]

Read the BRO-69 locked skill catalog, or materialise legacy
config-declared agent-skill deps into .agents/skills/.

Lifecycle commands (lockfile-only; no network or plugin resolution):
  bro skills       active locked skills as <id>@<version> — <summary>
  bro skills --dormant
                   dormant locked skills with machine-readable reason codes
  bro skills show <id>
                   verify the artifact tree and write exact instructions
                   to stdout; refuses unknown, dormant, or tampered ids

Legacy vendor commands:
  add <source>    add an external source to the project vendor tree
  update <source> update locked skills from an external source
  remove <source> remove all locked skills from an external source
  sync    install the skills.install sources — npx skills add per
          github/URL source, a bro-managed symlink per local: dir or
          per skill under a local collection,
          experimental_install for lock gaps, then verify the lock
  list    the declared ↔ locked ↔ installed reconcile, read-only

Options:
  --root <dir>   run root (default: cwd)
  --json         machine-readable output for catalog, sync, and list
  --help         this text

Config (bro.config.json "skills"):
  install  source strings — marketplace:<owner>/<repo>#<entry>,
           github:<owner>/<repo>[/<path>],
           <owner>/<repo>, https://…, or local:<relpath>. A local path
           may be a collection: recursively, each directory directly
           containing SKILL.md becomes one install entry (sorted); a
           collection with no such directories is an error.
  agents   'skills add -a' link targets (default: universal —
           the .agents/skills plane only)
  bin      explicit skills CLI (path or command)`,
    exitCode
  );
}

function usageError(message: string): never {
  console.error(`error: ${message} — see \`bro skills --help\``);
  process.exit(2);
}

/** Validate lifecycle-only argv through the shared strict parser. Returns
 *  positional tokens while honoring the parser's `--` end-of-options rule. */
function scanOptions(args: string[], allowCatalogFlags: boolean): string[] {
  const boolFlags = new Set(allowCatalogFlags ? ['--json', '--dormant'] : []);
  try {
    return positionals(args, new Set(['--root']), { boolFlags, strict: true });
  } catch (err) {
    usageError(err instanceof Error ? err.message.replace(/^error: /u, '') : 'invalid options');
  }
}

function rootOf(args: string[]): string {
  return resolve(flag(args, '--root') ?? process.cwd());
}

interface CatalogInvocation {
  kind: 'catalog';
  root: string;
  json: boolean;
  dormant: boolean;
}

interface ShowInvocation {
  kind: 'show';
  root: string;
  id: string;
}

type LifecycleInvocation = CatalogInvocation | ShowInvocation | null;

function parseLifecycle(argv: string[]): LifecycleInvocation {
  if (argv.length === 0 || argv[0]?.startsWith('-') === true) {
    const positional = scanOptions(argv, true);
    if (positional.length > 0) usageError(`unexpected argument ${JSON.stringify(positional[0])}`);
    const zone = flagZone(argv);
    return {
      kind: 'catalog',
      root: rootOf(argv),
      json: zone.includes('--json'),
      dormant: zone.includes('--dormant'),
    };
  }
  if (argv[0] !== 'show') return null;
  const rest = argv.slice(1);
  const positional = scanOptions(rest, false);
  const id = positional.at(0);
  if (id === undefined || positional.length !== 1) usageError('show needs exactly one skill id');
  return { kind: 'show', id, root: rootOf(rest) };
}

function lockOrReport(root: string): SkillLifecycleLock | null {
  const loaded = loadSkillLifecycleLock(root);
  if (loaded.ok) return loaded.value;
  for (const line of lifecycleDiagnosticLines(loaded.diagnostics)) console.error(line);
  process.exitCode = 1;
  return null;
}

function writeCatalogLines(input: CatalogInvocation, loaded: SkillLifecycleLock): void {
  if (input.dormant) {
    for (const line of dormantSkills(loaded.projection).map(dormantLine)) console.log(line);
    return;
  }
  for (const line of loaded.projection.index) console.log(line);
}

function catalogCommand(input: CatalogInvocation): void {
  const loaded = lockOrReport(input.root);
  if (loaded === null) return;
  const rows = input.dormant ? dormantSkills(loaded.projection) : activeSkills(loaded.projection);
  if (input.json) {
    console.log(skillsJson(rows));
  } else {
    writeCatalogLines(input, loaded);
  }
  process.exitCode = 0;
}

function showCommand(input: ShowInvocation): void {
  const loaded = lockOrReport(input.root);
  if (loaded === null) return;
  const read = readLockedSkillInstructions({
    lock: loaded.lock,
    projection: loaded.projection,
    id: input.id,
  });
  if (!read.ok) {
    console.error(`error: ${read.message}`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(read.contents);
  process.exitCode = 0;
}

export function runSkillsCommand(argv: string[]): void {
  if (hasHelpFlag(argv)) usage(0);
  const lifecycle = parseLifecycle(argv);
  if (lifecycle === null) {
    runLegacySkillsCommand(argv);
    return;
  }
  if (lifecycle.kind === 'catalog') catalogCommand(lifecycle);
  else showCommand(lifecycle);
}
