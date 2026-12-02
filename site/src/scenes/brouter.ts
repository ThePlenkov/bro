import { type AgentScene, cmd, ELLIPSIS, out, pause, say, turn } from './model.ts';

// brouter: one route table, one Markdown formula, four tasks. Every
// cmd/out line is from site/captures/brouter.txt — bro built from
// ThePlenkov/bro main in a scratch dir (routes.toml + formula.md wired in
// bro.config.json, no decision model configured, so the rules decide).
// Decision ids are real UUIDs from the run; long lines cut with "…".
const gh = (path: string, label: string) => ({
  label,
  href: `https://github.com/ThePlenkov/bro/tree/main/${path}`,
});

export const brouter: AgentScene = {
  id: 'brouter',
  label: 'brouter',
  blurb: 'route the task — formula in, the why out',
  title: 'brouter — route the task, not the request',
  cwd: '~/fleet',
  source:
    'Real commands, real output: bro router from ThePlenkov/bro main against a scratch route table + routing formula; no decision model configured, so code rules decide. The agents are dramatized; long lines are trimmed with …',
  links: [
    gh('packages/brouter', 'packages/brouter'),
    gh('packages/router-routes', 'router-routes'),
  ],
  steps: [
    turn('orchestrator', 'four tasks in — which agent takes each?'),
    say('First, the lanes this fleet runs.'),
    cmd('bro router routes list'),
    ...out('review-fix\ttype=fix labels=review\tdevin-acp/swe-2-max'),
    ...out('site-ui\tpaths=site/**\tclaude-acp/claude-opus-5'),
    ...out(
      'deep-plan\tcomplexity=high\tclaude-acp/claude-opus-5 → devin-acp/swe-2-max\tfallthrough'
    ),
    ...out('quick-edit\tcomplexity=low\tkilo-free'),
    cmd('bro router routes validate'),
    ...out(
      'the table is valid — 4 route(s), schema v1, formula "features" — 1 question(s), 1 filter(s)',
      'ok'
    ),
    say('The formula is plain Markdown — and its filters are law.'),
    cmd('cat formula.md'),
    ...out('filters:\n  - route: quick-edit\n    unless: { risk: [high] }', 'warn'),
    ...out('Free lanes never take high-risk work.', 'dim'),
    say('Task one: the review threads on #1558.'),
    cmd('bro router route "fix the 14 review threads on #1558" --type fix --labels review'),
    ...out('decision: a2cc24b3-392a-451e-973c-e22697d27e43', 'dim'),
    ...out('route: review-fix\nchain: devin-acp/swe-2-max', 'ok'),
    ...out("picked: static — the table's own order — review-fix (type=fix, label=review)"),
    ...out(`  T0: 1 in, 1 out ${ELLIPSIS}`, 'dim'),
    ...out('rejected: site-ui — the task carries no paths', 'dim'),
    ...out('rejected: deep-plan — the task carries no complexity', 'dim'),
    say('Every lane that lost says why. Task two touches the site — explain it.'),
    cmd(
      'bro router route "redesign the case gallery sidebar" --paths site/src/components/AgentTerminal.tsx --explain=route,model'
    ),
    ...out(`  route: site-ui — the table's own order — site-ui (path~site/** ${ELLIPSIS}`, 'ok'),
    ...out(`  chain: claude-acp/claude-opus-5 — the chain the route names ${ELLIPSIS}`),
    ...out(
      `  filtered: quick-edit: hard filter — risk unanswered, the route cannot dispatch ${ELLIPSIS}`,
      'warn'
    ),
    ...out(`  rejected: review-fix: the task carries no type ${ELLIPSIS}`, 'dim'),
    ...out('  model: claude-opus-5 — the route "site-ui" pins it (the table)'),
    pause(300),
    say('Task three: security work, tagged low complexity. Will it slip onto the free lane?'),
    cmd(
      `bro router route "harden the webhook signature check" --complexity low --features '{"risk":"high"}'`
    ),
    ...out('route: (none)\nchain: (empty)', 'bad'),
    ...out('  filtered: quick-edit — hard filter — unless matched (risk=high)', 'warn'),
    say('No. The filter is code — no model can argue past it. Same shape, low risk:'),
    cmd(`bro router route "fix a typo in the README" --complexity low --features '{"risk":"low"}'`),
    ...out('route: quick-edit\nchain: kilo-free/', 'ok'),
    ...out('candidate: quick-edit (1)'),
    turn('worker', 'devin-acp/swe-2-max — review-fix lane'),
    say('Picked up with a decision id; the outcome reports back against it.'),
  ],
};
