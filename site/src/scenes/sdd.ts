import { type AgentScene, cmd, ELLIPSIS, out, say, turn } from './model.ts';

// SDD: spec before code. Every cmd/out line is from site/captures/sdd.txt —
// bro built from ThePlenkov/bro main in a scratch repo with a stealth bd
// store. Between the two lints the agent edits the spec file; `head` shows
// the frontmatter it wrote.
const gh = (path: string, label: string) => ({
  label,
  href: `https://github.com/ThePlenkov/bro/blob/main/${path}`,
});

export const sdd: AgentScene = {
  id: 'sdd',
  label: 'SDD',
  blurb: 'no code until the bead has a spec',
  title: 'bro spec — spec-driven development, enforced',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro spec from ThePlenkov/bro main in a scratch repo; the spec edit between the two lints is the agent writing the file. Agent turns are dramatized; long lines are trimmed with …',
  links: [gh('packages/cli/src/commands/spec.ts', 'spec.ts')],
  steps: [
    turn('orchestrator', 'new repo, new rule: spec before code'),
    cmd('bro spec init'),
    ...out('spec: wrote /tmp/s7sdd/specs/project.spec.md'),
    ...out(
      `spec init: native — sdd.mode=remind written to /tmp/s7sdd/bro.config.json; ${ELLIPSIS}`,
      'ok'
    ),
    say('One command: a project spec, the remind policy, a review block. Now a feature.'),
    cmd('bd create "rate-limit the webhook relay" -p 1 -t feature'),
    ...out('✓ Created issue: bro-2wl — rate-limit the webhook relay', 'ok'),
    turn('worker', 'claiming bro-2wl'),
    cmd('bd update bro-2wl --claim'),
    ...out('✓ Updated issue: bro-2wl — rate-limit the webhook relay', 'ok'),
    say('Before any code — does this bead have a spec?'),
    cmd('bro spec check'),
    ...out('bro-2wl\tMISSING\trate-limit the webhook relay', 'bad'),
    ...out(`spec check: 1 bead(s) without a spec — spec before code ${ELLIPSIS}`, 'warn'),
    say('Missing — so the first file is the spec, not the code.'),
    cmd('bro spec new bro-2wl'),
    ...out('spec: wrote /tmp/s7sdd/specs/bro-2wl.spec.md'),
    cmd('bro spec lint'),
    ...out(
      `spec lint invalid-spec: specs/bro-2wl.spec.md: native spec: id must be a KEY-N product id; ${ELLIPSIS}`,
      'bad'
    ),
    say('A scaffold is not a spec. Give it an id, an area, what it owns, the bead it serves.'),
    cmd('head -11 specs/bro-2wl.spec.md'),
    ...out(
      'id: WEB-1\ntitle: rate-limit the webhook relay\nstatus: draft\narea: relay\nowns:\n  - src/relay/**\nbeads:\n  - bro-2wl',
      'dim'
    ),
    cmd('bro spec lint'),
    ...out('spec lint: 1 specs valid', 'ok'),
    cmd('bro spec check'),
    ...out('bro-2wl\tspec\trate-limit the webhook relay', 'ok'),
    cmd('bro spec tree'),
    ...out('project  specs/project.spec.md\nWEB-1  specs/bro-2wl.spec.md'),
    say('WEB-1 owns src/relay/** — now the code can start.'),
  ],
};
