#!/usr/bin/env node
/**
 * bro — agent's sidekick CLI.
 *
 * A THIN HOST over the command bootstrap (@broject/command): the
 * plugin registry (plugins.ts) is the content, this file is the mount.
 * Every capability is a BroPlugin (subcommand + skill + config
 * section); `bro plugins` shows the live registry.
 *
 * The tree: the root command holds the top-level plugins and one
 * command per capability group (`bro review act status` → the review
 * command → the act plugin). A group host (a plugin named like its
 * group) is reachable both ways.
 */
import { type CommandPlugin, defineCommand, runCommand } from '@broject/command';
import {
  canonicalSkillTelemetryRepoKey,
  emitSkillTelemetryEvent,
  skillTelemetryOutcomeForExit,
  skillTelemetryRepositoryRoot,
  sessionIdFromEnv,
} from '@broject/core';
import { otelSpan, setAmbient } from '@broject/providers';
import { broCommandSpelling } from './command-spelling.ts';
import { journalCommand } from './commands/hooks.ts';
import { registerTelegramSink } from './commands/sinks-telegram.ts';
import { dispatchFatal } from './dispatch-error.ts';
import { docUsageLines, reservedWords, runDocVerb } from './docs.ts';
import { installLogTimestamps } from './log-timestamps.ts';
import { GROUP_META, loadExternalPlugins, PLUGINS, pluginGroups } from './plugins.ts';
import { VERSION } from './version.ts';

installLogTimestamps();

const CONFIG_FREE_STARTUP_COMMANDS: ReadonlySet<string | undefined> = new Set([
  'hooks',
  'server',
  'skills',
  'trust',
]);

const nestedCommandIs = (argv: string[], command: string, subcommand: string): boolean =>
  argv.at(0) === command && argv.at(1) === subcommand;

const projectedMcpStartup = (argv: string[]): boolean =>
  (argv.at(0) === 'mcp' || nestedCommandIs(argv, 'fleet', 'mcp')) && argv.includes('--facade');

/** Bootstrap-boundary predicates as data: adding a config-free surface adds
 *  one row rather than compounding one boolean expression. */
const CONFIG_FREE_STARTUP_PREDICATES: readonly ((argv: string[]) => boolean)[] = [
  argv => CONFIG_FREE_STARTUP_COMMANDS.has(argv.at(0)),
  argv => nestedCommandIs(argv, 'fleet', 'server'),
  projectedMcpStartup,
  argv => nestedCommandIs(argv, 'self', 'skills'),
  argv => argv.at(0) === 'setup' && argv.includes('--facade-lock'),
];

function configFreeStartup(argv: string[]): boolean {
  return CONFIG_FREE_STARTUP_PREDICATES.some(predicate => predicate(argv));
}

function commandTelemetryRepoKey(cwd: string): string | undefined {
  const root = skillTelemetryRepositoryRoot(cwd);
  if (root === null) return undefined;
  try {
    return canonicalSkillTelemetryRepoKey(root);
  } catch {
    return undefined;
  }
}

const META_COMMANDS: ReadonlySet<string | undefined> = new Set([
  undefined,
  '--version',
  '-v',
  '--help',
  '-h',
]);

function emitObservedCommand(input: {
  argv: string[];
  startedAt: number;
  exitCode: number;
  repoKey: string | undefined;
}): void {
  const session = sessionIdFromEnv();
  emitSkillTelemetryEvent({
    event: 'command_observed',
    command: broCommandSpelling(input.argv),
    outcome: skillTelemetryOutcomeForExit({ exitCode: input.exitCode }),
    durationMs: Date.now() - input.startedAt,
    ...(input.repoKey === undefined ? {} : { repoKey: input.repoKey }),
    ...(session === undefined ? {} : { sessionId: session }),
  });
}

function positionalNoise(argv: string[]): string | undefined {
  const token = argv.at(1);
  if (typeof token !== 'string') return undefined;
  return /^[a-z-]+$/.test(token) ? token : undefined;
}

function registerCommandTelemetry(argv: string[]): void {
  // command telemetry: plugins end via process.exit() — the exit event is
  // the only site that sees every path and its code. Meta commands skip.
  const cmd = argv[0];
  if (META_COMMANDS.has(cmd)) return;
  const startedAt = Date.now();
  // bro.cmd span: ambient parent for everything the command opens (hook
  // probes, acp turns, spawned workers); endDetached on exit because plugins
  // terminate via process.exit() where in-flight fetch dies.
  const cmdSpan = otelSpan(`bro.cmd ${cmd}`, { cmd: cmd as string }, { startMs: startedAt });
  setAmbient(cmdSpan.ctx);
  const repoKey = commandTelemetryRepoKey(process.cwd());
  process.on('exit', code => {
    journalCommand(cmd as string, Date.now() - startedAt, code, positionalNoise(argv));
    emitObservedCommand({ argv, startedAt, exitCode: code, repoKey });
    cmdSpan.endDetached(
      { 'cmd.exit_code': code, 'cmd.duration_ms': Date.now() - startedAt },
      code === 0 ? 'ok' : 'error'
    );
  });
}

const EXAMPLES = [
  'bro review debt collect             # harvest merged-PR findings → ledger + labels',
  'bro review debt prs                 # merged PRs still unprocessed',
  'bro review debt sync                # project the ledger into beads',
  'bro review act status --json        # exit gate for the current PR',
  'bro plugins                         # the registry — subcommand+skill+config',
  'bro setup',
];

/** The capability groups as COMMANDS — the tree the root mounts. Each
 *  group command holds its members; the members stay plugins, so the
 *  flat spelling (`bro act status`) keeps working through the root.
 *
 *  The member list is a RESOLVER, not a snapshot: `prepare` loads the
 *  config's external plugins AFTER the tree is built, and an external
 *  plugin that claims a group must be reachable through it
 *  (`bro review <external>`). */
function groupCommands() {
  return GROUP_META.map(([name, summary]) => ({
    name,
    summary,
    plugins: () => (pluginGroups().get(name) ?? []) as CommandPlugin[],
  }));
}

const cli = defineCommand({
  name: 'bro',
  summary: "agent's sidekick CLI",
  version: VERSION,
  plugins: () => PLUGINS as CommandPlugin[],
  commands: groupCommands(),
  usageLines: docUsageLines(),
  examples: EXAMPLES,
  prepare: async argv => {
    // sink delivery policies — the plugin layer owns each type's wire
    // shape; core dispatches to whoever registered (bro-mq1t2)
    registerTelegramSink();

    registerCommandTelemetry(argv);

    // config `plugins` join the registry before help/dispatch — a listed
    // external command must be dispatchable, and it should show in --help.
    // Group names are reserved too — an external 'review' would shadow
    // the namespace's members without ever being reachable itself.
    // Hook events resolve their project from stdin after prepare runs. Let
    // runHooksCommand load external connectors against that resolved root;
    // loading here would bind them to the host cwd before the payload exists.
    // Trust maintenance is likewise bootstrap-core: it must recover from a
    // hostile config, so startup must not execute config to reach it.
    // `bro skills` and `bro server` are lockfile-only runtime surfaces;
    // server startup in particular must not execute unrelated config plugins
    // before it can mount `bro.lock`. `bro mcp --facade` is the same MCP
    // projection boundary; omitting `--facade` keeps legacy config behavior.
    // The facade-lock setup path is the same
    // bootstrap boundary; legacy setup keeps its existing config behavior
    // during migration.
    if (!configFreeStartup(argv)) {
      await loadExternalPlugins(
        undefined,
        undefined,
        new Set([...reservedWords(), ...pluginGroups().keys()])
      );
    }
  },
  fallback: async (cmd, rest) => runDocVerb(cmd, rest),
});

runCommand(cli, process.argv.slice(2), { mounted: true }).catch(dispatchFatal);
