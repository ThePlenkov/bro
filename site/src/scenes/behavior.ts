import { type AgentScene, cmd, ELLIPSIS, out, prLink, repoLink, say, turn } from './model.ts';

// Behavior: the agent loop, one move per scene. Every cmd/out line is from
// site/captures/flagship.txt — @broject/bro 0.3.0 + bd 1.3.1 in a scratch
// repo (origin = ThePlenkov/bro, stealth bd store) gated against live
// ThePlenkov/bro PRs. Trims: the connector-ambiguity warning line, long lines
// cut with "…", elided runs marked by a bare "…".
const base = {
  capture: 'flagship',
  cwd: '~/bro',
  source:
    'Real commands, real output: @broject/bro 0.3.0 + bd 1.3.1 in a scratch repo, gated against live ThePlenkov/bro PRs. Agent turns are dramatized; long output is trimmed with …',
};

const next: AgentScene = {
  ...base,
  id: 'next',
  label: 'claim work',
  blurb: 'bro next claims the top ready bead',
  title: 'bro next — claim the next bead',
  links: [repoLink('packages/cli/src/commands/next.ts', 'next.ts')],
  steps: [
    turn('orchestrator', 'what is ready?'),
    cmd('bd ready'),
    ...out('○ bro-dts P1 add sweep open staleness leg\n○ bro-uxj P2 [bug] deflake notify.test.ts'),
    ...out(ELLIPSIS, 'dim'),
    cmd('bro next'),
    ...out('→ bro-dts (claimed) P1 feature', 'ok'),
    ...out('  add sweep open staleness leg'),
    ...out('  loop: implement → PR → bro act merge → bd close → bro next', 'dim'),
    say('Top bead, claimed in one move — and the loop it now owes.'),
  ],
};

const gate: AgentScene = {
  ...base,
  id: 'gate',
  label: 'ask the gate',
  blurb: 'done is the gate’s call, not the agent’s',
  title: 'bro act status — the exit gate',
  links: [repoLink('packages/act', 'packages/act', 'tree'), prLink(1558)],
  steps: [
    turn('worker', 'PR 1558 pushed — am I done?'),
    cmd('bro act status 1558'),
    ...out('pr=[#1558](https://github.com/ThePlenkov/bro/pull/1558) feat/sweep-open-staleness'),
    ...out('exit_gate=BLOCKED', 'bad'),
    ...out(
      '  blocker: 14 unresolved review thread(s)\n  blocker: 1 failing check(s)\n  blocker: merge conflicts',
      'warn'
    ),
    say('Not done. The gate reads threads, checks and conflicts — the agent can’t wave them off.'),
  ],
};

const threads: AgentScene = {
  ...base,
  id: 'threads',
  label: 'review threads',
  blurb: 'every unresolved thread, one row each',
  title: 'bro act threads — what blocks the gate',
  links: [repoLink('packages/act', 'packages/act', 'tree'), prLink(1558)],
  steps: [
    turn('worker', 'what are the 14 threads?'),
    cmd('bro act threads 1558'),
    ...out(
      `PRRT_kwDOUamqtM69uBUx\tsourcery-ai\tpackages/cli/src/commands/sweep.ts:267\t**🟠 High · Claimed beads still close**${ELLIPSIS}`
    ),
    ...out(
      `PRRT_kwDOUamqtM69uBVF\tsourcery-ai\tpackages/cli/src/commands/sweep.ts:180\t**🟡 Medium · Escaping paths get probed**${ELLIPSIS}`
    ),
    ...out(ELLIPSIS, 'dim'),
    ...out('act threads: 14 unresolved', 'warn'),
    say('One row per thread, id first: fix it and resolve, or reply with a reason.'),
  ],
};

const merge: AgentScene = {
  ...base,
  id: 'merge',
  label: 'merge gate',
  blurb: 'a green gate, then it lands',
  title: 'bro act status — green means merge',
  links: [prLink(1587)],
  steps: [
    turn('orchestrator', 'gate before merge, every time'),
    cmd('bro act status 1587'),
    ...out(`open_threads=0 ci_pending=0 ci_failing=0 reviewers_pending=0 ${ELLIPSIS}`, 'dim'),
    ...out('exit_gate=OK', 'ok'),
    cmd('git log --oneline -1 origin/main'),
    ...out('e384d588 feat(site): structure scenario walkthrough steps (#1587)', 'ok'),
    say('Zero threads, zero red checks: OK — and it landed.'),
  ],
};

const debt: AgentScene = {
  ...base,
  id: 'debt',
  label: 'debt sweep',
  blurb: 'merged ≠ done: leftover threads become beads',
  title: 'bro debt collect — merged is not done',
  links: [repoLink('packages/debt', 'packages/debt', 'tree'), prLink(1573)],
  steps: [
    turn('orchestrator', 'merged PRs still carry open threads'),
    cmd('bro debt collect --pr-ids 1573 --no-label'),
    ...out('debt: [1/1] PR [#1573](https://github.com/ThePlenkov/bro/pull/1573) — 2 thread(s)'),
    ...out('debt collect: wrote 2 row(s), labels disabled'),
    ...out('debt sync: 2 created, 0 closed, 0 reopened, 0 linked', 'ok'),
    say('Two threads nobody answered before merge — now two beads in the queue.'),
  ],
};

const debtNext: AgentScene = {
  ...base,
  id: 'debt-next',
  label: 'debt next',
  blurb: 'the next debt item: thread, file, line',
  title: 'bro debt next — one item at a time',
  links: [repoLink('packages/debt', 'packages/debt', 'tree'), prLink(1573)],
  steps: [
    turn('worker', 'what debt is next?'),
    cmd('bro debt next'),
    ...out('PRRT_kwDOUamqtM6-BlS-\t#1573\tnit\tspecs/sdd\tsourcery-ai'),
    ...out('specs/sdd/spec.md:2\n**🟡 Medium · SDD index stays outside tree**', 'warn'),
    ...out(ELLIPSIS, 'dim'),
    ...out('https://github.com/ThePlenkov/bro/pull/1573#PRRT_kwDOUamqtM6-BlS-', 'dim'),
    say('One item, its file and line, a link back to the thread — no backlog dump.'),
  ],
};

export const behavior: AgentScene[] = [next, gate, threads, merge, debt, debtNext];
