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
import { otelSpan, setAmbient } from '@broject/providers';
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

function configFreeStartup(argv: string[]): boolean {
  const cmd = argv.at(0);
  return (
    CONFIG_FREE_STARTUP_COMMANDS.has(cmd) ||
    (cmd === 'fleet' && argv.at(1) === 'server') ||
    (cmd === 'self' && argv.at(1) === 'skills') ||
    (cmd === 'setup' && argv.includes('--facade-lock'))
  );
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

    // command telemetry: plugins end via process.exit() — the exit event
    // is the only site that sees every path and its code. Meta commands
    // and BRO_TELEMETRY=0 skip; see journalCommand for the cheap contract
    const cmd = argv[0];
    const t0 = Date.now();
    const META_CMDS = new Set([undefined, '--version', '-v', '--help', '-h']);
    if (!META_CMDS.has(cmd)) {
      // bro.cmd span: ambient parent for everything the command opens
      // (hook probes, acp turns, spawned workers); endDetached on exit —
      // plugins terminate via process.exit() where in-flight fetch dies,
      // so the completed span rides out on a detached node child.
      const cmdSpan = otelSpan(`bro.cmd ${cmd}`, { cmd: cmd as string }, { startMs: t0 });
      setAmbient(cmdSpan.ctx);
      process.on('exit', code => {
        // only an alphabetic second token is a subcommand — a positional
        // (a PR number, a bead id, free text) is noise, not latency shape
        const sub = typeof argv[1] === 'string' && /^[a-z-]+$/.test(argv[1]) ? argv[1] : undefined;
        journalCommand(cmd as string, Date.now() - t0, code, sub);
        cmdSpan.endDetached(
          { 'cmd.exit_code': code, 'cmd.duration_ms': Date.now() - t0 },
          code === 0 ? 'ok' : 'error'
        );
      });
    }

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
    // before it can mount `bro.lock`. The facade-lock setup path is the same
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
