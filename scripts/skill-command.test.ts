/** skill-command — the plugin commands gen-plugins derives from a
 *  skill body (commands/<name>.md). The renderer is pure; the committed
 *  outputs are checked against it so a hand edit or a stale regen
 *  fails here as well as in `check:plugins`. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderSkillCommand, SkillCommandError, skillCommands } from './skill-command.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const LINE = '0.3';

function command(name: string) {
  const cmd = skillCommands(LINE).find(c => c.name === name);
  assert.ok(cmd, `no generated command ${name}`);
  return cmd;
}

const SKILL = '---\nname: demo\ndescription: "d"\n---\n\n# /demo\n\nBody line.\n';

test('every generated command names an existing skill and a commands/ output', () => {
  for (const cmd of skillCommands(LINE)) {
    assert.ok(existsSync(join(ROOT, cmd.skill)), `${cmd.name}: ${cmd.skill} missing`);
    assert.equal(cmd.out, `commands/${cmd.name}.md`);
  }
});

test('/bro renders byte-identical to the committed commands/bro.md', () => {
  const cmd = command('bro');
  assert.equal(renderSkillCommand(cmd, read(cmd.skill)), read(cmd.out));
});

test('ship is namespaced /bro:ship — Claude Code owns the bare /ship', () => {
  const cmd = command('ship');
  assert.equal(cmd.skill, 'skills/ship/SKILL.md');
  assert.equal(cmd.invocation, '/bro:ship');
  const out = renderSkillCommand(cmd, read(cmd.skill));
  assert.match(out, /The user invoked `\/bro:ship` with arguments: `\$ARGUMENTS`/);
  assert.doesNotMatch(out, /The user invoked `\/ship`/);
});

test('ship command allows only the ship and pipeline families, never the whole CLI', () => {
  const cmd = command('ship');
  assert.ok(cmd.allowedTools.length > 0);
  for (const tool of cmd.allowedTools) {
    assert.match(
      tool,
      /^Bash\((?:bro|npx -y @broject\/bro@0\.3) (?:ship|pipeline|review act) \*\)$/
    );
  }
});

test('the committed commands/ship.md is fresh', () => {
  const cmd = command('ship');
  assert.equal(renderSkillCommand(cmd, read(cmd.skill)), read(cmd.out));
});

test('the rendered command keeps the H1 first and carries the generated marker', () => {
  const out = renderSkillCommand(
    {
      name: 'demo',
      skill: 'skills/demo/SKILL.md',
      out: 'commands/demo.md',
      invocation: '/bro:demo',
      description: 'demo "quoted"',
      argumentHint: '<x> | y',
      allowedTools: ['Bash(bro demo *)'],
    },
    SKILL
  );
  assert.equal(
    out,
    '---\ndescription: demo "quoted"\nargument-hint: "<x> | y"\nallowed-tools: Bash(bro demo *)\n---\n\n' +
      '<!-- GENERATED from skills/demo/SKILL.md — edit the skill, then `npm run gen:plugins` -->\n\n' +
      '# /demo\n\nThe user invoked `/bro:demo` with arguments: `$ARGUMENTS`\n\nBody line.\n'
  );
});

test('a skill without frontmatter fails loud', () => {
  assert.throws(
    () => renderSkillCommand(command('ship'), '# /ship\n\nno frontmatter\n'),
    (err: unknown) => err instanceof SkillCommandError && /no YAML frontmatter/.test(err.message)
  );
});

test('a skill body that does not open with an H1 fails loud', () => {
  assert.throws(
    () => renderSkillCommand(command('ship'), '---\nname: x\n---\n\nprose first\n\n# late\n'),
    (err: unknown) => err instanceof SkillCommandError && /level-one heading/.test(err.message)
  );
});

test('a description with YAML-unsafe plain scalar content fails loud', () => {
  for (const description of [
    '- starts with indicator',
    'contains: mapping',
    'contains # comment',
    'has\nnewline',
  ]) {
    assert.throws(
      () =>
        renderSkillCommand(
          {
            name: 'demo',
            skill: 'skills/demo/SKILL.md',
            out: 'commands/demo.md',
            invocation: '/bro:demo',
            description,
            allowedTools: [],
          },
          SKILL
        ),
      (err: unknown) =>
        err instanceof SkillCommandError &&
        /description is not a plain YAML scalar/.test(err.message)
    );
  }
});
