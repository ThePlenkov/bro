import { type AgentScene, cmd, ELLIPSIS, out, pause, say, turn } from './model.ts';

// Flagship: task → agent → PR → gate → debt. Every cmd/out line below is
// from site/captures/flagship.txt — @broject/bro 0.3.0 + bd 1.3.1 in a
// scratch repo (origin = ThePlenkov/bro, stealth bd store) against live
// ThePlenkov/bro PRs. Trims: the connector-ambiguity warning line, long
// lines cut with "…", and elided runs marked by a bare "…".
const pr = (n: number) => ({ label: `#${n}`, href: `https://github.com/ThePlenkov/bro/pull/${n}` });

export const flagship: AgentScene = {
  id: 'flagship',
  label: 'The loop',
  blurb: 'task → agent → PR → gate → debt',
  title: 'task → agent → PR → gate → debt',
  cwd: '~/bro',
  source:
    'Real commands, real output: @broject/bro 0.3.0 + bd 1.3.1 in a scratch repo, gated against live ThePlenkov/bro PRs. The agents are dramatized; long output is trimmed with …',
  links: [pr(1558), pr(1587), pr(1573)],
  steps: [
    turn('orchestrator', 'triage — what is ready?'),
    cmd('bd ready'),
    ...out('○ bro-dts P1 add sweep open staleness leg'),
    ...out('○ bro-uxj P2 [bug] deflake notify.test.ts'),
    ...out('○ bro-894 P3 doctor diagnostics for nats bridge'),
    ...out('Ready: 3 issues with no active blockers', 'dim'),
    say('Three ready beads. Claiming the top one.'),
    cmd('bro next'),
    ...out('→ bro-dts (claimed) P1 feature', 'ok'),
    ...out('  add sweep open staleness leg'),
    ...out('  loop: implement → PR → bro act merge → bd close → bro next', 'dim'),
    say('bro-dts goes to a worker. The loop line is the contract.'),

    turn('worker', 'implements bro-dts'),
    cmd('git switch -c feat/sweep-open-staleness'),
    ...out("Switched to a new branch 'feat/sweep-open-staleness'", 'dim'),
    say('Pushed as #1558. Not calling it done — asking the gate.'),
    cmd('bro act status 1558'),
    ...out('pr=[#1558](https://github.com/ThePlenkov/bro/pull/1558) feat/sweep-open-staleness'),
    ...out('mergeable=CONFLICTING merge_state=DIRTY draft=false'),
    ...out(`open_threads=14 ci_pending=0 ci_failing=1 reviewers_pending=0 ${ELLIPSIS}`, 'dim'),
    ...out('exit_gate=BLOCKED', 'bad'),
    ...out(
      '  blocker: 14 unresolved review thread(s)\n  blocker: 1 failing check(s)\n  blocker: merge conflicts',
      'warn'
    ),
    say('Blocked: threads, a red check, conflicts. Reading the threads.'),
    cmd('bro act threads 1558'),
    ...out(
      `PRRT_kwDOUamqtM69uBUx\tsourcery-ai\tpackages/cli/src/commands/sweep.ts:267\t**🟠 High · Claimed beads still close**${ELLIPSIS}`
    ),
    ...out(
      `PRRT_kwDOUamqtM69uBU8\tsourcery-ai\tpackages/cli/src/commands/sweep.ts:122\t**🟠 High · Foreign project beads close**${ELLIPSIS}`
    ),
    ...out(
      `PRRT_kwDOUamqtM69uBVF\tsourcery-ai\tpackages/cli/src/commands/sweep.ts:180\t**🟡 Medium · Escaping paths get probed**${ELLIPSIS}`
    ),
    ...out(ELLIPSIS, 'dim'),
    ...out('act threads: 14 unresolved', 'warn'),
    say('Each one: fix + bro act resolve, or reply with a reason. Then re-ask the gate.'),
    pause(500),

    turn('orchestrator', 'merge gate'),
    say('Gate before merge, every time. #1587, from another worker:'),
    cmd('bro act status 1587'),
    ...out('pr=[#1587](https://github.com/ThePlenkov/bro/pull/1587) devin/site-s5-scenario-ux'),
    ...out(`open_threads=0 ci_pending=0 ci_failing=0 reviewers_pending=0 ${ELLIPSIS}`, 'dim'),
    ...out('exit_gate=OK', 'ok'),
    say('Green. Landed:'),
    cmd('git log --oneline -1 origin/main'),
    ...out('e384d588 feat(site): structure scenario walkthrough steps (#1587)', 'ok'),
    pause(500),

    turn('orchestrator', 'debt sweep — merged ≠ done'),
    say('Merged PRs still carry open threads. Sweeping them into the ledger.'),
    cmd('bro debt collect --pr-ids 1573 --no-label'),
    ...out(
      [
        'debt collect: 1 PR(s) matched (merged/closed), 0 already processed (debt:* label), scanning 1',
        'debt collect: probed 1/1 merged PR(s)',
        'debt: [1/1] PR [#1573](https://github.com/ThePlenkov/bro/pull/1573) — 2 thread(s)',
        'debt collect: wrote 2 row(s), labels disabled',
      ].join('\n')
    ),
    ...out('debt sync: 2 created, 0 closed, 0 reopened, 0 linked', 'ok'),
    cmd('bro debt status'),
    ...out('rows: 2 total\n  open: 2'),
    cmd('bro debt next'),
    ...out('PRRT_kwDOUamqtM6-BlS-\t#1573\tnit\tspecs/sdd\tsourcery-ai'),
    ...out('specs/sdd/spec.md:2\n**🟡 Medium · SDD index stays outside tree**', 'warn'),
    ...out(ELLIPSIS, 'dim'),
    cmd('bd ready'),
    ...out(
      '○ bro-uxj P2 [bug] deflake notify.test.ts\n○ bro-894 P3 doctor diagnostics for nats bridge'
    ),
    ...out(
      `○ bro-eeg P3 specs/sdd: **🟡 Medium · SDD index stays outside tree**${ELLIPSIS}`,
      'warn'
    ),
    ...out(
      `○ bro-7yu P3 specs/sdd: **🟡 Medium · Index reports missing metadata**${ELLIPSIS}`,
      'warn'
    ),
    ...out('Ready: 4 issues with no active blockers', 'dim'),
    say('Review debt is beads now. Back to the top of the loop.'),
    cmd('bro next --list'),
    ...out('→ bro-uxj P2 bug', 'ok'),
    ...out('  deflake notify.test.ts'),
    ...out('  loop: implement → PR → bro act merge → bd close → bro next', 'dim'),
  ],
};
