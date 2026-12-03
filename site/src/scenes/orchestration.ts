import { type AgentScene, agent, cmd, ELLIPSIS, out, repoLink, think, user } from './model.ts';

// Orchestration: one session hands work to others and supervises them —
// delegate, the fleet board, the watch pulse, the review driver, the
// backlog loop, and convoy molecules. Every cmd/out line is from
// site/captures/orchestration.txt — bro built from ThePlenkov/bro main in
// one scratch repo. No agent provider is configured there and none is
// spawned, so the captures show what bro honestly prints without one:
// delegate refuses, loop runs --dry-run, watch/drive install run --print.
const source =
  'Real commands, real output: bro fleet, watch, drive, loop and convoy from ThePlenkov/bro main in a scratch repo with no agent provider configured — nothing is spawned: delegate refuses without a provider, loop runs --dry-run, watch/drive install run --print. Your prompts and the agent’s thinking and replies are dramatized; long lines are trimmed with …';
const base = { capture: 'orchestration', cwd: '~/relay', source };

const delegate: AgentScene = {
  ...base,
  id: 'delegate',
  label: '/delegate',
  blurb: 'hand work to another agent, see the fleet',
  title: 'bro fleet delegate + bro fleet — ask another agent, read the board',
  links: [
    repoLink('skills/delegate/SKILL.md', 'skills/delegate'),
    repoLink('packages/cli/src/commands/fleet.ts', 'fleet.ts'),
  ],
  steps: [
    user('/delegate review the relay retry diff'),
    cmd("bro fleet delegate 'review the relay retry diff'"),
    ...out(`error: delegate --wait needs a provider — pass --provider <name> ${ELLIPSIS}`, 'bad'),
    think('no provider wired here — read the fleet board instead'),
    cmd('bro fleet'),
    ...out('fleet: 0/3 agent slots occupied'),
    ...out(`bro-mol-1gh  bro-mol-0kv  ready ${ELLIPSIS}`, 'ok'),
    agent('No provider here, so delegate refuses instead of faking a reply.'),
  ],
};

const watch: AgentScene = {
  ...base,
  id: 'watch',
  label: '/watch',
  blurb: 'a bounded supervision heartbeat',
  title: 'bro watch — one snapshot, then a pulse',
  links: [
    repoLink('skills/watch/SKILL.md', 'skills/watch'),
    repoLink('packages/cli/src/commands/watch.ts', 'watch.ts'),
  ],
  steps: [
    user('/watch keep an eye on things while I’m away'),
    cmd('bro watch'),
    ...out('attention\n  (quiet)'),
    ...out(`  bro-mol-1gh  step   bro-mol-0kv ${ELLIPSIS}`, 'ok'),
    cmd('bro watch install --print'),
    ...out(`bro watch --every 60 --for 900 --notify   # bounded window; ${ELLIPSIS}`, 'ok'),
    agent('A snapshot every 60s for 15 minutes; each window ends in a bro drive pass.'),
  ],
};

const drive: AgentScene = {
  ...base,
  id: 'drive',
  label: '/drive',
  blurb: 'the review driver that lands PRs',
  title: 'bro drive — one supervisor drives every fleet PR',
  links: [
    repoLink('skills/drive/SKILL.md', 'skills/drive'),
    repoLink('packages/cli/src/commands/drive.ts', 'drive.ts'),
  ],
  steps: [
    user('/drive land the green PRs without me'),
    think('arm the driver — preview it first'),
    cmd('bro drive install --print'),
    ...out(`# /tmp/s13orch/.git/bro/drive.json — the want-marker; ${ELLIPSIS}`, 'dim'),
    ...out('# the supervisor itself:'),
    ...out('bro daemon run --every 300   # detached; drive.lock one-per-repo', 'ok'),
    agent(
      'One supervisor per repo, every 5 minutes: fixers for orphaned threads, a merge for green.'
    ),
  ],
};

const loop: AgentScene = {
  ...base,
  id: 'loop',
  label: '/loop',
  blurb: 'work the backlog, bead by bead',
  title: 'bro loop --dry-run — the next bead, its worktree, its agent',
  links: [
    repoLink('skills/loop/SKILL.md', 'skills/loop'),
    repoLink('packages/cli/src/commands/loop.ts', 'loop.ts'),
  ],
  steps: [
    user('/loop work the backlog while I sleep'),
    cmd('bd ready'),
    ...out('○ bro-28b P1 rate-limit the webhook relay\n○ bro-b7h P2 [bug] deflake notify.test.ts'),
    cmd("bro loop --dry-run --agent 'devin --prompt-file {promptFile} -p'"),
    ...out('would claim bro-28b — rate-limit the webhook relay', 'ok'),
    ...out('  worktree /tmp/s13orch--bro-28b on loop/bro-28b'),
    agent('Top ready bead, its own worktree and branch. Drop --dry-run and it loops.'),
  ],
};

const convoy: AgentScene = {
  ...base,
  id: 'convoy',
  label: '/convoy',
  blurb: 'a bead becomes a DAG of steps',
  title: 'bro convoy — pour a molecule, walk its DAG',
  links: [
    repoLink('skills/convoy/SKILL.md', 'skills/convoy'),
    repoLink('formulas/ship-bead.formula.toml', 'ship-bead.formula.toml'),
  ],
  steps: [
    user('/convoy ship bro-28b'),
    cmd('bro convoy pour ship-bead --var bead=bro-28b'),
    ...out('bro-mol-1gh', 'ok'),
    cmd('bro convoy status'),
    ...out('bro-mol-1gh ship-bead'),
    ...out('  · bro-mol-vc9  Verify — bro act status until exit 0  ⟵ bro-mol-0kv', 'dim'),
    ...out('  ▸ bro-mol-0kv  Implement bro-28b per its spec', 'ok'),
    ...out('  · bro-mol-0xd  Merge — bro act wait --merge  ⟵ bro-mol-vc9', 'dim'),
    agent('Four steps, one ready: implement. Verify and merge wait their turn.'),
  ],
};

export const orchestration: AgentScene[] = [delegate, watch, drive, loop, convoy];
export { convoy, delegate, drive, loop, watch };
