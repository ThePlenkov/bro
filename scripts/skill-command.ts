/**
 * skill-command — derive a plugin command (commands/<name>.md) from a
 * skill body. The skill is the canonical content: every skills/-linked
 * client reads SKILL.md directly, and Claude's native command surface is
 * the derived file, so a hand edit on either side surfaces as
 * `check:plugins` drift. Pure — gen-plugins owns the reads and writes.
 *
 * Plugin commands are namespaced by the plugin (`/bro:<name>`). Where a
 * host owns the bare name natively — Claude Code's built-in `/ship` —
 * the namespaced form is the invocation the body names (BRO-21 §CLI
 * surface).
 */

/** One generated command. */
export interface SkillCommand {
  /** command basename — commands/<name>.md */
  name: string;
  /** canonical skill file, repo-relative */
  skill: string;
  /** generated output, repo-relative */
  out: string;
  /** the slash form the body names */
  invocation: string;
  /** frontmatter description — a plain YAML scalar */
  description: string;
  /** optional frontmatter argument-hint — emitted double-quoted */
  argumentHint?: string;
  /** frontmatter allowed-tools, joined with `, ` */
  allowedTools: readonly string[];
}

/** A skill body that cannot be turned into a command. */
export class SkillCommandError extends Error {
  override name = 'SkillCommandError';
}

/** The commands gen-plugins emits. `releaseLine` is the CLI's
 *  major.minor — the npx fallback pin tracks the release line the
 *  skills advertise. */
export function skillCommands(releaseLine: string): SkillCommand[] {
  const npx = `npx -y @broject/bro@${releaseLine}`;
  return [
    {
      name: 'bro',
      skill: 'skills/bro/SKILL.md',
      out: 'commands/bro.md',
      invocation: '/bro',
      description:
        'bro dispatcher — orient on the board, then hand off to the named bro family and its skill',
      allowedTools: ['Bash(bro *)', `Bash(${npx} *)`],
    },
    {
      name: 'ship',
      skill: 'skills/ship/SKILL.md',
      out: 'commands/ship.md',
      invocation: '/bro:ship',
      description:
        'bro ship — take a PR to proven (act-gated merge, then required checks green on the landed commit)',
      argumentHint: '<PR> | status [<run>] | abandon <run> --reason <text>',
      allowedTools: [
        'Bash(bro ship *)',
        'Bash(bro pipeline *)',
        'Bash(bro review act *)',
        `Bash(${npx} ship *)`,
        `Bash(${npx} pipeline *)`,
        `Bash(${npx} review act *)`,
      ],
    },
  ];
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
// a plain scalar must not open with a YAML indicator nor carry a
// mapping (`: `) or comment (` #`) token — the description is emitted
// unquoted so the committed /bro output stays byte-stable
const UNSAFE_PLAIN = /(?:^[\s\-?:,[\]{}#&*!|>'"%@`])|(?:: | #|\n)/;

/** Split the skill text into its leading H1 and the body after it. */
function splitBody(cmd: SkillCommand, skillText: string): { h1: string; rest: string } {
  const fm = FRONTMATTER.exec(skillText);
  if (fm === null) {
    throw new SkillCommandError(`${cmd.skill}: no YAML frontmatter — cannot derive ${cmd.out}`);
  }
  // the skill's leading H1 must come first — markdownlint MD041 wants a
  // top-level heading before any text, so the `$ARGUMENTS` note follows
  // the title instead of preceding it
  const trimmed = skillText.slice(fm[0].length).replace(/^\s+/, '');
  if (!/^#(?:\s|$)/.test(trimmed)) {
    throw new SkillCommandError(`${cmd.skill}: body must start with a level-one heading`);
  }
  const h1End = trimmed.indexOf('\n');
  if (h1End === -1) return { h1: trimmed, rest: '' };
  // one blank line between the $ARGUMENTS note and the body — the
  // skill's own leading blank run would land as consecutive blanks
  // (MD012); the template already ends the note's line
  return { h1: trimmed.slice(0, h1End), rest: trimmed.slice(h1End).replace(/^[\r\n]+/, '\n') };
}

/** The command file's YAML frontmatter block. */
function frontmatter(cmd: SkillCommand): string {
  if (UNSAFE_PLAIN.test(cmd.description)) {
    throw new SkillCommandError(`${cmd.name}: description is not a plain YAML scalar`);
  }
  const hint =
    cmd.argumentHint === undefined ? '' : `argument-hint: ${JSON.stringify(cmd.argumentHint)}\n`;
  return `---\ndescription: ${cmd.description}\n${hint}allowed-tools: ${cmd.allowedTools.join(', ')}\n---\n\n`;
}

/** Render the command file for `cmd` from the skill text. */
export function renderSkillCommand(cmd: SkillCommand, skillText: string): string {
  const { h1, rest } = splitBody(cmd, skillText);
  return (
    frontmatter(cmd) +
    `<!-- GENERATED from ${cmd.skill} — edit the skill, then \`npm run gen:plugins\` -->\n\n` +
    `${h1}\n\nThe user invoked \`${cmd.invocation}\` with arguments: \`$ARGUMENTS\`\n${rest}`
  );
}
