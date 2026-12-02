import { type AgentScene, cmd, ELLIPSIS, out, repoLink, say, turn } from './model.ts';

// SDD: spec before code, one rule per scene. Every cmd/out line is from
// site/captures/sdd.txt — bro built from ThePlenkov/bro main in a scratch
// repo with a stealth bd store. Between the two lints the agent edits the
// spec file; `head` shows the frontmatter it wrote.
const base = {
  capture: 'sdd',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro spec from ThePlenkov/bro main in a scratch repo; the spec edit between the two lints is the agent writing the file. Agent turns are dramatized; long lines are trimmed with …',
  links: [repoLink('packages/cli/src/commands/spec.ts', 'spec.ts')],
};

const init: AgentScene = {
  ...base,
  id: 'spec-init',
  label: 'spec init',
  blurb: 'one command opts the repo in',
  title: 'bro spec init — the policy, written down',
  steps: [
    turn('orchestrator', 'new repo, new rule: spec before code'),
    cmd('bro spec init'),
    ...out('spec: wrote /tmp/s7sdd/specs/project.spec.md'),
    ...out(
      `spec init: native — sdd.mode=remind written to /tmp/s7sdd/bro.config.json; ${ELLIPSIS}`,
      'ok'
    ),
    say('A project spec, the remind policy in config, a review block — the rule is now data.'),
  ],
};

const check: AgentScene = {
  ...base,
  id: 'spec-check',
  label: 'spec check',
  blurb: 'no code until the bead has a spec',
  title: 'bro spec check — the claimed bead, without a spec',
  steps: [
    turn('worker', 'claimed bro-2wl — can I code?'),
    cmd('bro spec check'),
    ...out('bro-2wl\tMISSING\trate-limit the webhook relay', 'bad'),
    ...out(`spec check: 1 bead(s) without a spec — spec before code ${ELLIPSIS}`, 'warn'),
    say('Not yet. The first file this bead gets is its spec.'),
  ],
};

const lint: AgentScene = {
  ...base,
  id: 'spec-lint',
  label: 'spec lint',
  blurb: 'a scaffold is not a spec',
  title: 'bro spec lint — the spec has to say something',
  steps: [
    turn('worker', 'scaffolded the spec'),
    cmd('bro spec lint'),
    ...out(
      `spec lint invalid-spec: specs/bro-2wl.spec.md: native spec: id must be a KEY-N product id; ${ELLIPSIS}`,
      'bad'
    ),
    say('An id, an area, the paths it owns, the bead it serves — then lint again.'),
    cmd('bro spec lint'),
    ...out('spec lint: 1 specs valid', 'ok'),
  ],
};

export const sdd: AgentScene[] = [init, check, lint];
