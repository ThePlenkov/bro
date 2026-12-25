import { definePlugin } from '@broject/core';
import { sessionStoreSection } from '@broject/session-store';
import { runSessionsCommand } from './sessions.ts';

/** `bro sessions` — the session-ledger view (spec: specs/bro-6ptci.3.md).
 *  Lives outside the registry file because that file is a CodeScene
 *  hotspot on declaration count — a command belongs in its own module,
 *  the array only collects. */
export const sessionsPlugin = definePlugin({
  name: 'sessions',
  group: 'fleet',
  summary:
    'Agent sessions on this machine — the session-ledger view: host, sid, state, mode, agent, bead, claims, resume, worktree, parent/origin/trace, tree [--json]',
  run: argv => runSessionsCommand(argv),
  configKey: 'sessionStore',
  configSchema: sessionStoreSection,
  contract: {
    flags: {
      '--json': '{sessions, warnings} — epoch-ms times, full sids',
      '--project': 'only sessions of the current project — the default is machine-wide',
      '--all': 'every session on the machine — the default',
      '--host <h>': 'only sessions of this host (claude, codex, devin, …)',
      '--live': 'only sessions whose derived state is live',
      '--tree':
        'render the ancestry forest — children under their (parent_host, parent_sid) key (spec bro-w1i)',
    },
    json: 'schemas/cli/sessions.schema.json',
    exits: {
      0: 'sessions printed',
      1: 'ledger unavailable',
      2: 'usage',
    },
    subs: {
      resume: {
        flags: {
          '<id>': 'session key, sid (exact or unique prefix), or agentId',
          '--print': 'render the resume argv without spawning it',
          '--last': 'the most recently seen session',
          '--pick': 'interactive picker — needs a TTY',
        },
        // no `json` ref: resume takes --print|--last|--pick only — it
        // has no --json flag, so there is no schema to pin (the
        // exclusion is documented in specs/bro-6ptci.3.md)
        exits: {
          // an unsupported host is reported, never guessed — the
          // launchResume resumeArgv===null arm returns normally, so
          // it is an exit-0 outcome like --print or a cancelled pick
          0: 'argv printed (--print), picker cancelled, host has no resume command, or the host resume ran',
          1: 'no sessions in the ledger, spawn failed, or the resume exited nonzero',
          2: 'usage — missing/ambiguous target, --pick without a TTY',
        },
      },
    },
  },
});
