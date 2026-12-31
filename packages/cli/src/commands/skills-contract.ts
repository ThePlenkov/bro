/** Command-contract data for `bro skills`. Kept beside the command instead
 *  of inside the plugin registry so the registry remains an index of plugin
 *  facts rather than a second large command-schema source file. */
export const skillsCommandContract = {
  flags: {
    '--dormant': 'list dormant locked skills with reason codes instead of active skills',
    '--root <dir>': 'run root — its repository lockfile applies',
    '--json': 'selected lockfile skill projection rows as JSON',
  },
  json: 'schemas/cli/skills-catalog.schema.json',
  exits: {
    0: 'selected catalog rows printed; an empty dormant list is success',
    1: 'missing, stale, or integrity-invalid lockfile',
    2: 'usage',
  },
  subs: {
    show: {
      flags: { '--root <dir>': 'run root — its repository lockfile applies' },
      exits: {
        0: 'exact verified instruction bytes written to stdout',
        1: 'unknown, dormant, quarantined, or integrity-mismatched id',
        2: 'usage',
      },
    },
    sync: {
      flags: {
        '--root <dir>': 'run root — its bro.config and .agents/skills apply',
        '--json': 'per-source steps + reconcile rows + drift as JSON',
      },
      json: 'schemas/cli/skills-sync.schema.json',
      exits: {
        0: 'all declared sources installed — lock verifies',
        1: 'a source failed, or drift reported after sync',
        2: 'usage',
      },
    },
    list: {
      flags: {
        '--root <dir>': 'run root',
        '--json': 'the reconcile rows as JSON',
      },
      json: 'schemas/cli/skills-list.schema.json',
      exits: { 0: 'rows printed', 2: 'usage' },
    },
  },
};
