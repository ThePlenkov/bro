import { type AgentScene, cmd, ELLIPSIS, out, repoLink, say, turn } from './model.ts';

// Routing: brouter, one feature per scene. Every cmd/out line is from
// site/captures/brouter.txt — bro built from ThePlenkov/bro main in a scratch
// dir (routes.toml + formula.md wired in bro.config.json, no decision model
// configured, so the code rules decide). Decision ids are real UUIDs from the
// run; long lines are cut with "…".
const base = {
  capture: 'brouter',
  cwd: '~/fleet',
  source:
    'Real commands, real output: bro router from ThePlenkov/bro main against a scratch route table + routing formula; no decision model configured, so code rules decide. Agent turns are dramatized; long lines are trimmed with …',
  links: [
    repoLink('packages/brouter', 'packages/brouter', 'tree'),
    repoLink('packages/router-routes', 'router-routes', 'tree'),
  ],
};

const lanes: AgentScene = {
  ...base,
  id: 'routes',
  label: 'route table',
  blurb: 'lanes as data, validated',
  title: 'bro router routes — the lanes, as data',
  steps: [
    turn('orchestrator', 'which lanes does this fleet run?'),
    cmd('bro router routes list'),
    ...out('review-fix\ttype=fix labels=review\tdevin-acp/swe-2-max'),
    ...out('site-ui\tpaths=site/**\tclaude-acp/claude-opus-5'),
    ...out('quick-edit\tcomplexity=low\tkilo-free'),
    cmd('bro router routes validate'),
    ...out(
      'the table is valid — 4 route(s), schema v1, formula "features" — 1 question(s), 1 filter(s)',
      'ok'
    ),
    say(
      'A route is a match and a chain of agents. The table is checked before it routes anything.'
    ),
  ],
};

const route: AgentScene = {
  ...base,
  id: 'route',
  label: 'route + why',
  blurb: 'the pick, and why every other lane lost',
  title: 'bro router route — a decision with reasons',
  steps: [
    turn('orchestrator', 'who takes the review threads?'),
    cmd('bro router route "fix the 14 review threads on #1558" --type fix --labels review'),
    ...out('route: review-fix\nchain: devin-acp/swe-2-max', 'ok'),
    ...out("picked: static — the table's own order — review-fix (type=fix, label=review)"),
    ...out('rejected: site-ui — the task carries no paths', 'dim'),
    ...out('rejected: deep-plan — the task carries no complexity', 'dim'),
    say('The winner says why it fits; every loser says why not.'),
  ],
};

const explain: AgentScene = {
  ...base,
  id: 'explain',
  label: '--explain',
  blurb: 'each answer, with the layer that gave it',
  title: 'bro router route --explain — the reasoning, traced',
  steps: [
    turn('orchestrator', 'a site task — show the reasoning'),
    cmd(
      'bro router route "redesign the case gallery sidebar" --paths site/src/components/AgentTerminal.tsx --explain=route,model'
    ),
    ...out(`  route: site-ui — the table's own order — site-ui (path~site/** ${ELLIPSIS}`, 'ok'),
    ...out(`  chain: claude-acp/claude-opus-5 — the chain the route names ${ELLIPSIS}`),
    ...out('  model: claude-opus-5 — the route "site-ui" pins it (the table)'),
    say('Every line ends with its source: the table, the cascade, or the formula.'),
  ],
};

const filter: AgentScene = {
  ...base,
  id: 'hard-filter',
  label: 'hard filter',
  blurb: 'high-risk work never reaches the free lane',
  title: 'brouter formula — a filter no model can argue past',
  steps: [
    turn('orchestrator', 'risky work, tagged low complexity'),
    cmd('cat formula.md'),
    ...out('filters:\n  - route: quick-edit\n    unless: { risk: [high] }', 'warn'),
    cmd(
      `bro router route "harden the webhook signature check" --complexity low --features '{"risk":"high"}'`
    ),
    ...out('route: (none)\nchain: (empty)', 'bad'),
    ...out('  filtered: quick-edit — hard filter — unless matched (risk=high)', 'warn'),
    say('The filter is code: no lane fits, so nothing dispatches.'),
  ],
};

export const routing: AgentScene[] = [lanes, route, explain, filter];
