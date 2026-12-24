/** The archive plugin definition — extracted from plugins.ts so the
 *  registry file stays inside its declaration budget (the CodeScene
 *  lines-of-declarations finding fires on the registry, not the entry).
 *  The definition itself is verbatim what the registry carried. */
import { CommandError, definePlugin, passthroughExitCode } from '@broject/core';
import { sessionStoreSection } from '@broject/session-store';
import { runArchiveCommand } from './commands/archive.ts';

export const archivePlugin = definePlugin({
  name: 'archive',
  group: 'fleet',
  summary:
    'Git-linked session archival: status|run|prune — verdict legs (dirty/unpushed/pr/active), fail closed; export + git sidecar; prune only with a completed archive',
  run: async argv => {
    const code = await runArchiveCommand(argv);
    if (code !== 0) throw new CommandError('', passthroughExitCode(code));
  },
  configKey: 'sessionStore',
  configSchema: sessionStoreSection,
  contract: {
    subs: {
      status: {
        flags: {
          '[session]': 'one session key/sid prefix — default: every session',
          '--json': '{sessions} — verdict + legs per session',
        },
        json: 'schemas/cli/archive-status.schema.json',
        exits: {
          0: 'every row archivable (or no sessions)',
          1: 'anything blocked — the CI-able verdict',
          2: 'usage',
        },
      },
      run: {
        flags: {
          '--dry-run': 'print the export plan without writing',
          '--session <s>': 'export one session only',
          '--dir <d>': 'archive output dir — default <git-common>/bro/archive',
        },
        exits: {
          0: 'archivable sessions exported (+ sidecar), skipped blocked/unprojectable rows, or nothing to do',
          1: 'an export failed',
          2: 'usage',
        },
      },
      prune: {
        flags: {
          '--dry-run': 'print the prune plan without deleting',
          '--dir <d>': 'archive dir — default <git-common>/bro/archive',
        },
        exits: { 0: 'completed-archive sessions pruned or kept', 1: 'a prune failed', 2: 'usage' },
      },
    },
  },
});
