/** Surface inventory extraction — pure edge cases behind gen:surface. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activatedHookName,
  buildSurfaceInventory,
  frontmatterDescription,
  generatedSkillSource,
  invocationFromCommandMarkdown,
  renderSurfaceMarkdown,
  type SurfaceInput,
} from './surface-inventory-lib.ts';

function input(overrides: Partial<SurfaceInput> = {}): SurfaceInput {
  return {
    contract: {
      groups: {
        self: { summary: 'self-correction', members: ['retrospect', 'wtf'] },
      },
      commands: {
        retrospect: {
          name: 'retrospect',
          group: 'self',
          summary: 'Self-correction',
          hidden: false,
          contract: {
            flags: { '--json': 'machine output' },
            subs: { capture: {}, status: {} },
          },
        },
        wtf: {
          name: 'wtf',
          group: 'self',
          summary: 'Alias for retrospect capture',
          aliasOf: 'retrospect capture',
          facade: true,
          hidden: false,
          skill: 'wtf',
        },
      },
    },
    localSkills: [{ name: 'wtf', path: 'skills/wtf', hasSkillMd: true }],
    lockedSkills: [],
    manifests: [],
    commandFiles: [],
    hookFiles: [],
    moduleHooks: [],
    ...overrides,
  };
}

test('command entries carry owner, facade, group, and subcommand edges', () => {
  const inventory = buildSurfaceInventory(input());
  assert.equal(inventory.commands.count, 2);
  const wtf = inventory.commands.entries.find(entry => entry.name === 'wtf');
  assert.equal(wtf?.facade, true);
  assert.equal(wtf?.aliasOf, 'retrospect capture');
  assert.equal(wtf?.ownerPlugin, 'wtf');
  const retrospect = inventory.commands.entries.find(entry => entry.name === 'retrospect');
  assert.deepEqual(
    retrospect?.subcommands.map(sub => sub.name),
    ['capture', 'status']
  );
  assert.deepEqual(retrospect?.flags, ['--json']);
  assert.equal(retrospect?.layer, 'implementation-plugin');
});

test('group edges identify facade aliases that modify a group namespace', () => {
  const inventory = buildSurfaceInventory(input());
  const self = inventory.groups.find(group => group.name === 'self');
  const wtf = self?.members.find(member => member.plugin === 'wtf');
  assert.equal(wtf?.edge, 'facade-alias');
  assert.equal(wtf?.contributesTo, 'self');
  assert.equal(wtf?.modifiesGroupNamespace, true);
  assert.equal(wtf?.modifiesHostNamespace, false);
  assert.equal(inventory.facades.length, 1);
  assert.equal(inventory.facades[0]?.name, 'wtf');
});

function hookFixtureInput(): SurfaceInput {
  return input({
    hookFiles: [
      {
        host: 'claude',
        plugin: 'bro',
        path: 'plugins/claude/bro/hooks/hooks.json',
        json: {
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: '"${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" session-start || true',
                    timeout: 20,
                  },
                ],
              },
            ],
          },
        },
      },
      {
        host: 'cursor',
        plugin: 'bro',
        path: 'plugins/cursor/bro/hooks/hooks.json',
        json: {
          version: 1,
          hooks: {
            beforeShellExecution: [
              {
                command: '"${CURSOR_PLUGIN_ROOT}/hooks/run.sh" permission || true',
                matcher: '^\\s*(bro|bd)(\\s|$)',
              },
            ],
          },
        },
      },
    ],
  });
}

test('facade implementation edges use hosted group namespaces and skip aliases', () => {
  const fixture = input();
  fixture.contract.groups = { work: { members: ['work', 'drill', 'unwind'] } };
  fixture.contract.commands = {
    work: { name: 'work', group: 'work', summary: 'work host', hidden: false },
    drill: { name: 'drill', group: 'work', summary: 'drill facade', hidden: false },
    unwind: {
      name: 'unwind',
      group: 'work',
      summary: 'exact alias',
      aliasOf: 'drill up',
      hidden: false,
    },
  };
  const inventory = buildSurfaceInventory(fixture);
  assert.deepEqual(
    inventory.facadeEdges.map(edge => `${edge.facadePlugin}->${edge.implementationPlugin}`),
    ['work->drill']
  );
  const drill = inventory.commands.entries.find(entry => entry.name === 'drill');
  assert.equal(drill?.layer, 'facade-plugin');
  assert.equal(drill?.layerBasis, "facade example in Petr's refined vision");
});

test('hook extraction normalizes nested host shapes and launcher targets', () => {
  const inventory = buildSurfaceInventory(hookFixtureInput());
  assert.equal(inventory.hooks.length, 2);
  const claude = inventory.hooks.find(hook => hook.host === 'claude');
  assert.equal(claude?.event, 'SessionStart');
  assert.equal(claude?.activates, 'session-start');
  const cursor = inventory.hooks.find(hook => hook.host === 'cursor');
  assert.equal(cursor?.activates, 'permission');
  assert.equal(cursor?.matcher, '^\\s*(bro|bd)(\\s|$)');
});

test('agent command extraction reads manifest sections and conventional markdown files', () => {
  const inventory = buildSurfaceInventory(
    input({
      manifests: [
        {
          host: 'omp',
          plugin: 'bro',
          path: 'plugins/omp/bro/package.json',
          role: 'host-package',
          json: {
            commands: {
              board: { path: './bro.ts', description: 'live board' },
            },
            agents: [{ name: 'watchdog', path: './WATCHDOG.md' }],
          },
        },
      ],
      commandFiles: [
        {
          host: 'claude',
          plugin: 'bro',
          path: 'commands/ship.md',
          text: '---\ndescription: ship it\n---\n\n<!-- GENERATED from skills/ship/SKILL.md — edit the skill, then `npm run gen:plugins` -->\n\n# /bro:ship (bro)\n',
        },
      ],
    })
  );
  assert.deepEqual(
    inventory.agentCommands.entries.map(entry => `${entry.host}:${entry.invocation}`),
    ['claude:/bro:ship', 'omp:/board', 'omp:/watchdog']
  );
  const ship = inventory.agentCommands.entries.find(entry => entry.invocation === '/bro:ship');
  assert.equal(ship?.sourceSkill, 'skills/ship/SKILL.md');
  assert.equal(ship?.description, 'ship it');
  const manifest = inventory.agentCommands.manifests[0];
  assert.equal(manifest?.declaredCommandCount, 1);
  assert.equal(manifest?.declaredAgentCount, 1);
});

test('small extraction helpers are deterministic', () => {
  assert.equal(activatedHookName('"x/hooks/run.sh" stop || true'), 'stop');
  assert.equal(activatedHookName('echo nope'), null);
  assert.equal(
    generatedSkillSource('<!-- GENERATED from skills/bro/SKILL.md — x -->'),
    'skills/bro/SKILL.md'
  );
  assert.equal(
    invocationFromCommandMarkdown('commands/models.md', '---\n---\n\n!`bro providers models`'),
    '/models'
  );
  assert.equal(frontmatterDescription('---\ndescription: "quoted use"\n---\n'), 'quoted use');
});

test('markdown rendering includes the six inventory sections', () => {
  const markdown = renderSurfaceMarkdown(buildSurfaceInventory(input()));
  for (const section of [
    '## 1. Commands and subcommands',
    '## 2. Facades',
    '## 3. Groups and member edges',
    '## 4. Skills',
    '## 5. Agent-host commands',
    '## 6. Hook activation edges',
  ]) {
    assert.match(markdown, new RegExp(section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});
