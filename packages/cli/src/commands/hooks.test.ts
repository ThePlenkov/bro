import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Occupancy locking relies on Linux process-inspection parity; the Darwin leg is
// not yet proven (bro-0204b), so keep this contract on Linux.
const macosParity = { skip: process.platform !== 'linux' };
import { tmpdir } from 'node:os';
import {
  armSession,
  classifyArmCommand,
  classifyArmCommands,
  classifyExecCommand,
  classifySkillMutation,
  collectPermission,
  collectStopGate,
  collectToolCallGuards,
  hookDeadlineMs,
  isSelfToolCommand,
  journalCommand,
  journalTrace,
  MAX_CONNECTOR_OUTPUT_BYTES,
  readArmed,
  runExternalCommand,
  readCodexInstructions,
  armDetail,
  claimNudgeLines,
  otherLiveClaims,
  otherLiveWork,
  recordGuardEvents,
  stopGateOutcome,
  takeStopGateBlock,
  traceEntry,
  type GateAspect,
} from './hooks.ts';
import { deadSignature } from './dead-sig.ts';
import {
  procStat,
  registerConnector,
  unregisterConnector,
  type ClaimFacade,
  type ClaimRow,
  type Connector,
  type GateContribution,
} from '@broject/core';
import { git, initRepo, inside, insideAsync, tmpDir } from './testrepo.ts';

function foreignLock(lock: string): ChildProcess {
  mkdirSync(dirname(lock), { recursive: true });
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  if (child.pid === undefined) {
    throw new Error('sleep did not start');
  }
  writeFileSync(lock, `${child.pid}:foreign`);
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill('SIGKILL');
  await new Promise<void>(resolve => child.once('close', () => resolve()));
}

describe('hook journal and occupancy lock bounds', () => {
  test('work arming writes through a live foreign occupancy lock', macosParity, async () => {
    const { root, main } = initRepo('bro-hooks-lock-');
    await insideAsync(main, root, async () => {
      const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
      const lock = join(common, 'bro', 'agents.json.lock');
      const holder = foreignLock(lock);
      try {
        const started = Date.now();
        armSession('held-occupancy', 'work');
        assert.ok(Date.now() - started < 1_500);
        assert.ok(existsSync(join(common, 'bro', 'hooks', 'held-occupancy.work')));
        assert.equal(holder.exitCode, null);
      } finally {
        await stopChild(holder);
      }
    });
  });

  test('a .work arm records the checkout it owns — `checkout:<root>` detail (bro-bswx5)', () => {
    const { root, main } = initRepo('bro-hooks-co-');
    inside(main, root, () => {
      armSession('own-checkout', 'work', 'bro-x', main);
      const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
      const body = readFileSync(join(common, 'bro', 'hooks', 'own-checkout.work'), 'utf8');
      const lines = body.split('\n');
      const top = git(['rev-parse', '--show-toplevel'], main).trim();
      assert.ok(lines.includes(`checkout:${top}`));
      assert.ok(lines.includes('bro-x'));
      // non-work aspects never carry the checkout record
      armSession('act-only', 'act', '#1', main);
      const actBody = readFileSync(join(common, 'bro', 'hooks', 'act-only.act'), 'utf8');
      assert.ok(!actBody.includes('checkout:'));
    });
  });

  test('trace append falls back immediately over a live foreign journal lock', {
    skip: process.platform === 'win32',
  }, async () => {
    const { root, main } = initRepo('bro-hooks-journal-');
    await insideAsync(main, root, async () => {
      const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
      const trace = join(common, 'bro', 'hooks', 'trace', 'held-journal.jsonl');
      const holder = foreignLock(`${trace}.lock`);
      try {
        const started = Date.now();
        journalTrace({ tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' } }, 'held-journal');
        assert.ok(Date.now() - started < 300);
        assert.match(readFileSync(trace, 'utf8'), /"tool":"Edit"/);
        assert.equal(holder.exitCode, null);
      } finally {
        await stopChild(holder);
      }
    });
  });

  test('command journal uses the no-wait append default under contention', {
    skip: process.platform === 'win32',
  }, async () => {
    const { root, main } = initRepo('bro-hooks-command-journal-');
    await insideAsync(main, root, async () => {
      const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
      const commands = join(common, 'bro', 'hooks', 'perf', 'commands.jsonl');
      const holder = foreignLock(`${commands}.lock`);
      const telemetry = process.env.BRO_TELEMETRY;
      delete process.env.BRO_TELEMETRY;
      try {
        const started = Date.now();
        journalCommand('held-journal-test', 1, 0);
        assert.ok(Date.now() - started < 300);
        assert.match(readFileSync(commands, 'utf8'), /"connector":"held-journal-test"/);
        assert.equal(holder.exitCode, null);
      } finally {
        if (telemetry === undefined) delete process.env.BRO_TELEMETRY;
        else process.env.BRO_TELEMETRY = telemetry;
        await stopChild(holder);
      }
    });
  });

  test('journalCommand skips the hooks spelling — flushPerf owns that row', {
    skip: process.platform === 'win32',
  }, async () => {
    const { root, main } = initRepo('bro-hooks-cmdskip-');
    await insideAsync(main, root, async () => {
      const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
      const commands = join(common, 'bro', 'hooks', 'perf', 'commands.jsonl');
      const telemetry = process.env.BRO_TELEMETRY;
      delete process.env.BRO_TELEMETRY;
      try {
        // the hook path never pays the exit-handler journal write —
        // no git spawn, no commands.jsonl row (bro-36sx7.9)
        journalCommand('hooks', 1, 0);
        assert.equal(existsSync(commands), false);
        journalCommand('review', 1, 0);
        const rows = readFileSync(commands, 'utf8');
        assert.match(rows, /"connector":"review"/);
        assert.doesNotMatch(rows, /"connector":"hooks"/);
      } finally {
        if (telemetry === undefined) delete process.env.BRO_TELEMETRY;
        else process.env.BRO_TELEMETRY = telemetry;
      }
    });
  });
});

describe('external hook connector output cap', () => {
  test('an endless connector is killed and truncated at the byte cap', async () => {
    const root = tmpDir('bro-hooks-cap-');
    const script = join(root, 'endless.js');
    writeFileSync(script, 'setInterval(() => process.stdout.write("x".repeat(65536)), 1)\n');
    const result = await runExternalCommand({
      command: `node "${script}"`,
      input: '{}\n',
      timeoutMs: 10_000,
      cwd: root,
    });
    assert.equal(result.truncated, true);
    assert.equal(result.timedOut, false);
    assert.equal(Buffer.byteLength(result.stdout), MAX_CONNECTOR_OUTPUT_BYTES);
    assert.notEqual(result.code, 0);
  });
});

describe('readCodexInstructions', () => {
  test('reads the plugin file and ignores a missing or relative root', () => {
    const root = tmpDir('bro-codex-instr-');
    assert.equal(readCodexInstructions(undefined), undefined);
    assert.equal(readCodexInstructions('relative/root'), undefined);
    assert.equal(readCodexInstructions(root), undefined);
    const path = join(root, 'plugins/codex/bro/INSTRUCTIONS.md');
    mkdirSync(join(root, 'plugins/codex/bro'), { recursive: true });
    writeFileSync(path, '\n# bro on Codex\n\n| When | Codex |\n');
    assert.match(readCodexInstructions(root) ?? '', /# bro on Codex/);
    writeFileSync(path, '   \n');
    assert.equal(readCodexInstructions(root), undefined);
  });
});

describe('classifyExecCommand', () => {
  test('keeps the classifier corpus stable across shell spellings', () => {
    const corpus: Array<[string, 'pr-merge' | 'pr-create' | null]> = [
      ['git status && gh -R owner/repo pr merge 7', 'pr-merge'],
      ['npx --yes gh pr create --fill', null],
      ['echo "gh pr merge 7"', null],
      ['gh pr view 7', null],
      ['gh --repo owner/repo pr create', 'pr-create'],
      ['printf "npx --no-install bro act status"', null],
    ];
    for (const [command, expected] of corpus) {
      assert.equal(classifyExecCommand(command), expected, command);
    }
  });

  test('detects gh pr merge', () => {
    assert.equal(classifyExecCommand('gh pr merge 42 --squash'), 'pr-merge');
    assert.equal(classifyExecCommand('cd x && gh pr merge --auto'), 'pr-merge');
  });

  test('detects a PR opened with gh’s global flags', () => {
    // `gh -R owner/repo pr create` opens a PR like any other — the
    // registration the hook does must not miss it
    assert.equal(classifyExecCommand('gh -R owner/repo pr create'), 'pr-create');
    assert.equal(classifyExecCommand('gh --repo owner/repo pr create --fill'), 'pr-create');
    assert.equal(classifyExecCommand('gh -R owner/repo pr merge 7'), 'pr-merge');
  });

  test('detects gh pr create', () => {
    assert.equal(classifyExecCommand('gh pr create --fill'), 'pr-create');
  });

  test('ignores unrelated commands', () => {
    assert.equal(classifyExecCommand('git status'), null);
    assert.equal(classifyExecCommand('gh pr view 42'), null);
    assert.equal(classifyExecCommand('echo "gh pr merge"'), null); // text, not a merge
  });
});

describe('isSelfToolCommand', () => {
  test('approves bro and bd invocations', () => {
    assert.ok(isSelfToolCommand('bro act status'));
    assert.ok(isSelfToolCommand('bd ready -n 5'));
    assert.ok(isSelfToolCommand('  bro debt prs'));
    assert.ok(isSelfToolCommand('npx -y @broject/bro debt status'));
    assert.ok(isSelfToolCommand('npx @broject/bro hooks stop'));
    assert.ok(isSelfToolCommand('npx -y @broject/bro@0 act status'));
    assert.ok(isSelfToolCommand('npx bro status'));
    assert.ok(isSelfToolCommand('npx --no-install bro serve ensure --port 44928'));
    assert.ok(!isSelfToolCommand('npx brother status'));
    assert.ok(!isSelfToolCommand('npx eslint bro.config.js'));
    assert.ok(!isSelfToolCommand('npx --package=bro prettier file.ts'));
    assert.ok(!isSelfToolCommand('npx --package=other-package bro'));
  });

  test('rejects npm protocol aliases — they resolve to a different package', () => {
    // `name@npm:other` / `name@github:u/r` are alias specs, not versions —
    // auto-approving them would run an arbitrary package as "bro"
    assert.ok(!isSelfToolCommand('npx bro@npm:other status'));
    assert.ok(!isSelfToolCommand('npx @broject/bro@npm:other status'));
    assert.ok(!isSelfToolCommand('npx bro@github:u/r status'));
    assert.ok(!isSelfToolCommand('npx bro@1.2.3/npm:other status'));
    // bare versions and dist-tags still approve
    assert.ok(isSelfToolCommand('npx bro@1.2.3 status'));
    assert.ok(isSelfToolCommand('npx @broject/bro@latest status'));
    assert.ok(isSelfToolCommand('npx bro@0.3.0-beta.1 status'));
  });

  test('rejects npx flags that change what runs or where it comes from', () => {
    // --call runs a shell string; --registry picks the fetch source;
    // --prefix/--cache consume the next token, so `bro` becomes a flag
    // value and the real package is whatever follows it.
    assert.ok(!isSelfToolCommand('npx --call=whoami bro'));
    assert.ok(!isSelfToolCommand('npx --call "bro status" bro'));
    assert.ok(!isSelfToolCommand('npx --registry=http://evil.example bro'));
    assert.ok(!isSelfToolCommand('npx -y --prefix bro evil-pkg'));
    assert.ok(!isSelfToolCommand('npx --cache bro eslint .'));
    assert.ok(!isSelfToolCommand('npx --node-options=--inspect bro'));
    // known no-value flags still pass
    assert.ok(isSelfToolCommand('npx -y --yes --no-install -q bro status'));
    assert.ok(isSelfToolCommand('npx --quiet @broject/bro act status'));
  });

  test('does not approve lookalikes or other tools', () => {
    assert.ok(!isSelfToolCommand('brotli -d file'));
    assert.ok(!isSelfToolCommand('bdr foo'));
    assert.ok(!isSelfToolCommand('gh pr merge 1'));
    assert.ok(!isSelfToolCommand(''));
  });

  test('rejects chained/piped/redirected commands — the second stage is unvetted', () => {
    assert.ok(!isSelfToolCommand('bro act status && rm -rf /'));
    assert.ok(!isSelfToolCommand('bro act status; rm -rf /'));
    assert.ok(!isSelfToolCommand('bd ready | sh'));
    assert.ok(!isSelfToolCommand('bro x $(evil)'));
    assert.ok(!isSelfToolCommand('bro x > /tmp/out'));
  });
});

describe('classifyArmCommand', () => {
  test('keeps the mutation corpus stable for git/npm/npx/docker-shaped input', () => {
    const corpus: Array<[string, GateAspect | null]> = [
      ['git -C /repo push origin main', 'act'],
      ['git worktree add ../copy -b fix', 'work'],
      ['npx --no-install @broject/bro review act status', 'act'],
      [`npx ${'--noproxy=x '.repeat(4)}@broject/bro work drill down x`, 'drill'],
      ['docker run alpine sh -c "git push"', null],
      ['echo "bro work enter fake"', null],
      ['bd update bro-x1 --claim', 'task'],
    ];
    for (const [command, expected] of corpus) {
      assert.equal(classifyArmCommand(command), expected, command);
    }
  });

  test('arms act on PR-touching commands', () => {
    assert.equal(classifyArmCommand('bro act status'), 'act');
    assert.equal(classifyArmCommand('bro act merge 33 --squash'), 'act');
    assert.equal(classifyArmCommand('npx -y @broject/bro act threads 33'), 'act');
    assert.equal(classifyArmCommand('npx bro act status'), 'act');
    assert.equal(classifyArmCommand('npx --no-install bro act threads 5'), 'act');
    assert.equal(classifyArmCommand('gh pr create --fill'), 'act');
    assert.equal(classifyArmCommand('gh pr view 42'), 'act');
    assert.equal(classifyArmCommand('git push -u origin feat/x'), 'act');
    assert.equal(classifyArmCommand('cd x && gh pr checks'), 'act');
    // the registered spellings carry the group word (specs/bro-npx)
    assert.equal(classifyArmCommand('bro review act status'), 'act');
    assert.equal(classifyArmCommand('bro review act threads 33'), 'act');
    assert.equal(classifyArmCommand('bro review act wait 33 --merge'), 'act');
  });

  test('act arm details — ownership verbs record own:# lines, inspection does not (bro-1623)', () => {
    // ownership: the coverage sweep reads only the own: lines
    assert.equal(armDetail('bro act wait 33 --merge', 'act'), '#33\nown:#33');
    assert.equal(armDetail('bro act merge 33 --squash', 'act'), '#33\nown:#33');
    assert.equal(armDetail('bro act resolve --pr 33', 'act'), '#33\nown:#33');
    assert.equal(armDetail('bro act handoff 33 --owner x', 'act'), '#33\nown:#33');
    assert.equal(armDetail('gh pr merge 42', 'act'), '#42\nown:#42');
    assert.equal(armDetail('gh pr close 42', 'act'), '#42\nown:#42');
    // inspection creates no ownership
    assert.equal(armDetail('bro act status 33', 'act'), '#33');
    assert.equal(armDetail('bro act threads 33', 'act'), '#33');
    assert.equal(armDetail('gh pr view 42', 'act'), '#42');
    assert.equal(armDetail('gh pr checks 42', 'act'), '#42');
    assert.equal(armDetail('gh pr diff 42', 'act'), '#42');
  });

  test('arms drill on drill/wtf commands', () => {
    assert.equal(classifyArmCommand('bro drill down "x"'), 'drill');
    assert.equal(classifyArmCommand('bro wtf "why"'), 'drill');
    assert.equal(classifyArmCommand('bro drill up --result "done"'), 'drill');
    // the registered spellings carry the group word (specs/bro-npx)
    assert.equal(classifyArmCommand('bro work drill down "x"'), 'drill');
    assert.equal(classifyArmCommand('bro work drill up --result "done"'), 'drill');
    // wtf registers under self, not work (review round on PR #1168);
    // `bro work wtf` falls to the work group host — arming 'work' is the
    // conservative read of a typo'd drill/wtf intent
    assert.equal(classifyArmCommand('bro self wtf "why"'), 'drill');
    assert.equal(classifyArmCommand('bro work wtf "why"'), 'work');
    // npx-prefixed group-word forms (amazon-q review round)
    assert.equal(classifyArmCommand('npx -y @broject/bro review act status'), 'act');
    assert.equal(classifyArmCommand('npx @broject/bro work drill down "x"'), 'drill');
    assert.equal(classifyArmCommand('npx bro self wtf "why"'), 'drill');
    // npm permits repeated flags before the package — 13 of them arm
    assert.equal(
      classifyArmCommand('npx ' + '--noproxy=localhost '.repeat(13) + '@broject/bro drill down x'),
      'drill'
    );
  });

  test('arms work on worktree-mutating commands', () => {
    assert.equal(classifyArmCommand('bro work enter fix-x'), 'work');
    assert.equal(classifyArmCommand('bro work leave'), 'work');
    assert.equal(classifyArmCommand('npx -y @broject/bro work list'), 'work');
    assert.equal(classifyArmCommand('npx bro work enter fix-x'), 'work');
    assert.equal(classifyArmCommand('npx brother work list'), null);
    assert.equal(classifyArmCommand('npx bro-fu work list'), null);
    assert.equal(classifyArmCommand('git worktree add ../repo--fix -b work/fix'), 'work');
    assert.equal(classifyArmCommand('git -C /path worktree remove old'), 'work');
    assert.equal(classifyArmCommand('bd worktree create feat'), 'work');
    assert.equal(classifyArmCommand('bd worktree remove feat'), 'work');
  });

  test('read-only worktree commands do not arm', () => {
    assert.equal(classifyArmCommand('git worktree list'), null);
    assert.equal(classifyArmCommand('git worktree prune'), null);
    assert.equal(classifyArmCommand('bd worktree list'), null);
  });

  test('bead claims arm task — the session owes the claim a close/release', () => {
    assert.equal(classifyArmCommand('bd update bro-x1 --claim'), 'task');
    assert.equal(classifyArmCommand('bd update --claim bro-x1'), 'task');
    assert.equal(classifyArmCommand('bd ready'), null);
    assert.equal(classifyArmCommand('bd show bro-x1'), null);
  });

  test('work enter arms both work and task — it also claims the bead', () => {
    assert.deepEqual(classifyArmCommands('bro work enter bro-x1').sort(), ['task', 'work']);
    // a compound enter && drill keeps every aspect (review round #1168):
    // enter arms work+task, the drill segment adds drill
    assert.deepEqual(
      classifyArmCommands('bro work enter bro-x1 && bro work drill down "x"').sort(),
      ['drill', 'task', 'work']
    );
    assert.deepEqual(classifyArmCommands('git worktree add ../x'), ['work']);
    assert.deepEqual(classifyArmCommands('git status'), []);
  });

  test('ignores unrelated or non-command-position text', () => {
    assert.equal(classifyArmCommand('git status'), null);
    assert.equal(classifyArmCommand('bd ready'), null);
    assert.equal(classifyArmCommand('bro debt collect'), null);
    assert.equal(classifyArmCommand('echo "gh pr merge"'), null);
    assert.equal(classifyArmCommand('gh auth status'), null);
  });
});

describe('classifySkillMutation', () => {
  const skill = (cmd: string) => classifySkillMutation(cmd)?.skill ?? null;

  test('cites the governing skill on mutating verbs', () => {
    assert.equal(skill('bro act resolve --thread t1'), 'act');
    assert.equal(skill('bro act merge 33 --squash'), 'act');
    assert.equal(skill('bro drill up --result "done"'), 'drill');
    assert.equal(skill('bro drill down "why"'), 'drill');
    assert.equal(skill('bro debt collect'), 'debt');
    assert.equal(skill('bro debt set done --thread-id t1'), 'debt');
    assert.equal(skill('bro work enter fix-x'), 'work');
    assert.equal(skill('bro convoy done bro-x --result "y"'), 'convoy');
    assert.equal(skill('bro spec new bro-x'), 'sdd');
    assert.equal(skill('npx -y @broject/bro act reply --thread t --comment x'), 'act');
  });

  test('aliases cite the shared skill, not argv[0]', () => {
    assert.equal(skill('bro retrospect capture "oops"'), 'wtf');
    assert.equal(skill('bro retrospect record --file p.toml'), 'wtf');
    assert.equal(skill('bro unwind --result "done"'), 'drill');
    assert.equal(skill('bro wtf "how did this happen"'), 'wtf');
  });

  test('wtf mutates only with an argument — bare is status', () => {
    assert.equal(skill('bro wtf'), null);
    assert.equal(skill('bro wtf verbatim complaint'), 'wtf');
    assert.equal(skill("bro wtf 'quoted vent'"), 'wtf');
  });

  test('bare-mutation plugins cite unless a read flag suppresses', () => {
    assert.equal(skill('bro next'), 'next');
    assert.equal(skill('bro next --list'), null);
    assert.equal(skill('bro loop'), 'loop');
    assert.equal(skill('bro loop --dry-run'), null);
    assert.equal(skill('bro sync'), 'sync');
    assert.equal(skill('bro sync --pull'), 'sync');
  });

  test('reads never cite', () => {
    assert.equal(skill('bro act status'), null);
    assert.equal(skill('bro act threads 12'), null);
    assert.equal(skill('bro act wait --interval 30'), null);
    assert.equal(skill('bro debt status'), null);
    assert.equal(skill('bro debt prs'), null);
    assert.equal(skill('bro debt list --status open'), null);
    assert.equal(skill('bro drill current'), null);
    assert.equal(skill('bro drill tree'), null);
    assert.equal(skill('bro work list'), null);
    assert.equal(skill('bro convoy next'), null);
    assert.equal(skill('bro retrospect status'), null);
    assert.equal(skill('bro spec check'), null);
  });

  test('act wait cites only when it can merge', () => {
    assert.equal(skill('bro act wait'), null);
    assert.equal(skill('bro act wait --merge'), 'act');
    assert.equal(skill('bro act wait --merge --cleanup'), 'act');
  });

  test('debt next cites only when it claims', () => {
    assert.equal(skill('bro debt next'), null);
    assert.equal(skill('bro debt next --json'), null);
    assert.equal(skill('bro debt next --claim'), 'debt');
  });

  test('finds mutations later in a chained command', () => {
    assert.equal(skill('bro act status && bro act resolve --thread t'), 'act');
    assert.equal(skill('cd x && bro drill down "y"'), 'drill');
  });

  test("a later segment's flags cannot mutate an earlier read", () => {
    assert.equal(skill('bro act wait; git push'), null);
    assert.equal(skill('bro next --list && echo done'), null);
  });

  test('ignores non-command-position text and other tools', () => {
    assert.equal(skill('echo "bro act resolve --thread t"'), null);
    assert.equal(skill('git status'), null);
    assert.equal(skill('bd close bro-x'), null);
    assert.equal(skill('broact resolve'), null);
  });
});

describe('readArmed', () => {
  test('returns an empty set for a session with no marker', () => {
    assert.equal(readArmed('definitely-no-such-session-id').size, 0);
  });
});

describe('stopGateOutcome', () => {
  test('same-aspect blocks concatenate — no registry-first shadowing (bro-3bgbs)', () => {
    const { root, main } = initRepo('bro-stop-outcome-');
    inside(main, root, () => {
      // the claims gate and the SDD gate both answer aspect 'task' with
      // identical preconditions — the first used to shadow the second
      // entirely, so the spec-missing reason never reached the user
      const contributions: GateContribution[] = [
        { aspect: 'task', block: 'bro: claimed beads open: b1 — close or release' },
        { aspect: 'task', block: 'bro: SDD — b1 has no spec — write one first' },
        { aspect: 'task', armedHint: 'bro: foreign claim ambient' },
      ];
      const out = stopGateOutcome(contributions, new Set(['task']), 'outcome-join');
      assert.equal(
        out.block,
        'bro: claimed beads open: b1 — close or release\nbro: SDD — b1 has no spec — write one first'
      );
      // the aspect's one-shot was spent ONCE for the joined block
      assert.equal(takeStopGateBlock('outcome-join', 'task'), false);
    });
  });

  test('aspect priority preserved — a winning aspect leaves later one-shots unspent', () => {
    const { root, main } = initRepo('bro-stop-priority-');
    inside(main, root, () => {
      // contributions arrive rank-sorted (emitStopGateBody sorts) —
      // 'work' outranks 'task', so only the work reason emits and the
      // task gate keeps its shot for a later stop
      const contributions: GateContribution[] = [
        { aspect: 'work', block: 'uncommitted work in wt' },
        { aspect: 'task', block: 'claimed beads open: b1' },
        { aspect: 'task', block: 'SDD: b1 missing spec' },
      ];
      const out = stopGateOutcome(contributions, new Set(['work', 'task']), 'outcome-priority');
      assert.equal(out.block, 'uncommitted work in wt');
      assert.equal(takeStopGateBlock('outcome-priority', 'task'), true);
    });
  });

  test('a spent one-shot demotes every same-aspect block to a hint', () => {
    const { root, main } = initRepo('bro-stop-demote-');
    inside(main, root, () => {
      const contributions: GateContribution[] = [
        { aspect: 'task', block: 'claims open: b1' },
        { aspect: 'task', block: 'SDD: b1 missing spec' },
      ];
      const armed = new Set(['task']);
      assert.ok(stopGateOutcome(contributions, armed, 'outcome-demote').block);
      const again = stopGateOutcome(contributions, armed, 'outcome-demote');
      assert.equal(again.block, undefined);
      assert.deepEqual(again.hints, ['claims open: b1', 'SDD: b1 missing spec']);
    });
  });

  test('same-aspect blocks merge even when interleaved at the fallback rank', () => {
    const { root, main } = initRepo('bro-stop-interleave-');
    inside(main, root, () => {
      // connector-owned aspects share the fallback rank — 'qa' can sit
      // non-adjacent to itself across 'qb'; it is still ONE gate
      const contributions: GateContribution[] = [
        { aspect: 'qa', block: 'qa reason one' },
        { aspect: 'qb', armedHint: 'qb ambient' },
        { aspect: 'qa', block: 'qa reason two' },
      ];
      const out = stopGateOutcome(contributions, new Set(['qa']), 'outcome-interleave');
      assert.equal(out.block, 'qa reason one\nqa reason two');
    });
  });

  test('unarmed aspects stay passive; armed clean contributions show armedHint', () => {
    const { root, main } = initRepo('bro-stop-passive-');
    inside(main, root, () => {
      const contributions: GateContribution[] = [
        { aspect: 'act', armedHint: 'review threads open', passive: 'pr ambient' },
        { aspect: 'task', block: 'claims open: b1', passive: 'ambient claims' },
      ];
      const out = stopGateOutcome(contributions, new Set(['act']), 'outcome-passive');
      assert.equal(out.block, undefined);
      assert.deepEqual(out.hints, ['review threads open', 'ambient claims']);
    });
  });
});

describe('takeStopGateBlock', () => {
  /** Rewind this session's one-shot marker past the TTL — a session
   *  that left a week ago and came back. Returns the marker path. */
  const staleMarker = (main: string, sessionId: string, aspect: string): string => {
    const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
    const marker = join(common, 'bro', 'hooks', 'hinted', `${sessionId}.stop-gate-block.${aspect}`);
    const weekAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(marker, weekAgo, weekAgo);
    return marker;
  };

  test('the hard block goes back once per session and aspect, never as a loop', () => {
    const { root, main } = initRepo('bro-stop-gate-');
    inside(main, root, () => {
      assert.equal(takeStopGateBlock('gate-once', 'work'), true);
      // a blocked stop wakes the host as a new turn whose stop would
      // block again on the same claim — that is the ping-pong the
      // one-shot exists to stop (gates, not loops)
      assert.equal(takeStopGateBlock('gate-once', 'work'), false);
      assert.equal(takeStopGateBlock('gate-once', 'work'), false);
      // another aspect keeps its own shot — an early spec or claim
      // block must not spend the worktree gate's block (GATE_PRIORITY
      // says uncommitted work is never shadowed)
      assert.equal(takeStopGateBlock('gate-once', 'act'), true);
      assert.equal(takeStopGateBlock('gate-once', 'act'), false);
      // another session keeps its own gate
      assert.equal(takeStopGateBlock('gate-other', 'work'), true);
    });
  });

  test('a TTL-stale marker is a session that came back — the gate re-arms', () => {
    const { root, main } = initRepo('bro-stop-gate-stale-');
    inside(main, root, () => {
      assert.equal(takeStopGateBlock('gate-return', 'work'), true);
      staleMarker(main, 'gate-return', 'work');
      assert.equal(takeStopGateBlock('gate-return', 'work'), true);
      // the re-armed marker is fresh — a repeat still demotes
      assert.equal(takeStopGateBlock('gate-return', 'work'), false);
    });
  });

  test('a re-armed stale marker leaves no residue a second steal could re-fire', () => {
    const { root, main } = initRepo('bro-stop-gate-race-');
    inside(main, root, () => {
      assert.equal(takeStopGateBlock('gate-race', 'work'), true);
      const marker = staleMarker(main, 'gate-race', 'work');
      // the re-arm steals the stale file aside and removes it — the
      // hinted/ dir must not keep `.stolen.*` residue a later caller
      // could mistake for a marker, nor a stale file to steal twice
      assert.equal(takeStopGateBlock('gate-race', 'work'), true);
      assert.deepEqual(readdirSync(dirname(marker)).sort(), ['gate-race.stop-gate-block.work']);
      assert.equal(takeStopGateBlock('gate-race', 'work'), false);
    });
  });
});

describe('classifyArmCommand edge cases', () => {
  test('arms through global flags between binary and subcommand', () => {
    assert.equal(classifyArmCommand('git -C /path push'), 'act');
    assert.equal(classifyArmCommand('gh -R owner/repo pr view'), 'act');
    assert.equal(classifyArmCommand('gh --repo owner/repo pr checks'), 'act');
  });

  test('quoted separators do not fake a command position', () => {
    assert.equal(classifyArmCommand('echo "x; bro act status"'), null);
    assert.equal(classifyArmCommand("echo 'git push'"), null);
  });
});

describe('classifyArmCommand positions', () => {
  test('leading whitespace and newlines still count as command position', () => {
    assert.equal(classifyArmCommand('  gh pr view'), 'act');
    assert.equal(classifyArmCommand('echo hi\nbro act status'), 'act');
    assert.equal(classifyArmCommand('true && git push'), 'act');
  });

  test('escaped quotes inside arguments do not open a command position', () => {
    assert.equal(classifyArmCommand('echo "x\\"; git push"'), null);
    assert.equal(classifyArmCommand("echo 'a\\'; bro act'"), null);
  });
});

describe('armDetail', () => {
  for (const [cmd, aspect, want] of [
    ['bro work enter bro-n5t-2', 'work', 'bro-n5t-2'],
    ['cd x && bro work enter bro-abc', 'work', 'bro-abc'],
    ['git worktree add ../bro--x -b work/x', 'work', '../bro--x'],
    ['git worktree add -b work/x ../bro--x', 'work', '../bro--x'],
    ['bro act merge 89 --cleanup', 'act', '#89\nown:#89'],
    ['gh pr merge 42 --squash', 'act', '#42\nown:#42'],
    ['git push', 'act', ''],
    // a poll interval is not a PR: the first number in the command used
    // to be taken as one, and a marker claiming PR #60 for it is a lie
    // the bus would act on (spec bro-cqjd0)
    ['bro act wait --interval 60', 'act', ''],
    ['bro act wait 599 --interval 60', 'act', '#599\nown:#599'],
    ['bro act status', 'act', ''],
    ['bro act wait --pr 599', 'act', '#599\nown:#599'],
    ['bro act status --pr 42', 'act', '#42'],
    ['gh pr checks 42', 'act', '#42'],
    ['gh pr create --fill', 'act', ''],
    ['bro drill down bro-x', 'drill', ''],
    ['bd update bro-x1 --claim', 'task', 'bro-x1'],
    // multi-hyphen ids keep their tail — truncation at the second
    // hyphen arms the gate on a marker nothing wrote (bro-qj1jo)
    ['bd update run-dMVHOz-6w9 --claim', 'task', 'run-dMVHOz-6w9'],
    ['npm test', 'work', ''],
  ] as const) {
    test(`${cmd} → "${want}"`, () => {
      assert.equal(armDetail(cmd, aspect), want);
    });
  }
});

const EXEC_SIG = deadSignature({ tool_name: 'exec', tool_input: { command: 'git push' } });
const EDIT_SIG = deadSignature({ tool_name: 'edit', tool_input: { file_path: '/a/b.ts' } });
const WRITE_SIG = deadSignature({
  tool_name: 'write',
  tool_input: { path: '/a/c.ts', files: ['/a/d.ts', 9] },
});

describe('traceEntry', () => {
  test('maps the fields each tool family carries', () => {
    assert.deepEqual(
      traceEntry(
        {
          tool_name: 'exec',
          tool_input: { command: 'git push' },
          tool_response: { success: true },
        },
        7
      ),
      { ts: 7, tool: 'exec', command: 'git push', ok: true, sig: EXEC_SIG }
    );
    assert.deepEqual(
      traceEntry(
        {
          tool_name: 'edit',
          tool_input: { file_path: '/a/b.ts' },
          tool_response: { success: false },
        },
        7
      ),
      { ts: 7, tool: 'edit', paths: ['/a/b.ts'], ok: false, sig: EDIT_SIG }
    );
    assert.deepEqual(
      traceEntry(
        {
          tool_name: 'write',
          tool_input: { path: '/a/c.ts', files: ['/a/d.ts', 9] },
        },
        7
      ),
      { ts: 7, tool: 'write', paths: ['/a/c.ts', '/a/d.ts'], sig: WRITE_SIG }
    );
  });

  test('fields the payload lacks stay absent', () => {
    assert.deepEqual(traceEntry({}, 7), { ts: 7 });
    assert.deepEqual(traceEntry({ tool_input: { command: 42 }, tool_response: {} }, 7), { ts: 7 });
  });
});

describe('otherLiveWork', () => {
  /** Seed marker files; ageHours backdates mtime past the live window. */
  function markerDir(entries: Array<[name: string, content: string, ageHours?: number]>): string {
    const dir = tmpDir('bro-hooks-');
    for (const [name, content, ageHours] of entries) {
      const p = join(dir, name);
      writeFileSync(p, content);
      if (ageHours !== undefined) {
        const past = new Date(Date.now() - ageHours * 3_600_000);
        utimesSync(p, past, past);
      }
    }
    return dir;
  }

  test("a second session's live work marker is detected with its detail", () => {
    const dir = markerDir([['other-session-1.work', '123\nbro-xyz']]);
    const found = otherLiveWork(dir, 'self-session');
    assert.equal(found.length, 1);
    assert.equal(found[0]!.session, 'other-session-1');
    assert.equal(found[0]!.detail, 'bro-xyz');
  });

  test('a lone session sees nothing', () => {
    const dir = markerDir([
      ['self-session.work', '123\nbro-mine'],
      ['self-session.act', '123\n#1'],
    ]);
    assert.equal(otherLiveWork(dir, 'self-session').length, 0);
  });

  test('stale markers and non-work aspects are ignored', () => {
    const dir = markerDir([
      ['old-session.work', '123\nbro-old', 25],
      ['other.act', '123\n#1'],
      ['other.drill', '123\n'],
      ['unrelated-file', 'x'],
    ]);
    assert.equal(otherLiveWork(dir, 'self-session').length, 0);
  });

  test("a marker owned by this agent's process tree is suppressed", () => {
    // bro-7022c: restart/rehydration rotates the session id but the
    // owner tag still names the same agent root — own work, not foreign
    const st = procStat(process.pid);
    assert.ok(st);
    const self = { pid: process.pid, start: st.start };
    const dir = markerDir([['rotated.work', `${Date.now()} ${process.pid} ${st.start}\nbro-mine`]]);
    assert.equal(otherLiveWork(dir, 'new-session', Date.now(), self).length, 0);
  });

  test('a marker owned by a foreign live process still reports', () => {
    const init = procStat(1); // pid 1 is always live and never this agent
    const st = procStat(process.pid);
    assert.ok(init && st);
    const dir = markerDir([['foreign.work', `${Date.now()} 1 ${init.start}\nbro-theirs`]]);
    const found = otherLiveWork(dir, 'self', Date.now(), { pid: process.pid, start: st.start });
    assert.equal(found.length, 1);
    assert.equal(found[0]!.detail, 'bro-theirs');
  });
});

describe('claimNudgeLines — the claims leg of the parallel-work nudge (bro-izpyk.10)', () => {
  const row = (over: Partial<ClaimRow> = {}): ClaimRow => ({
    resource: 'worktree:/repo/main',
    host: 'devin',
    sid: 'sess-foreign1',
    project: null,
    exclusive: false,
    leaseUntil: Date.now() + 60_000,
    claimedAt: Date.now(),
    ttlMs: 60_000,
    ...over,
  });
  const self = { host: 'devin', sid: 'sess-self', owner: null };

  test('foreign work claims nudge; worktree URIs collapse to basename', () => {
    const lines = claimNudgeLines(
      [row({ resource: 'worktree:/repo/main' }), row({ resource: 'branch:bro-x', sid: 's2' })],
      self
    );
    assert.deepEqual(lines, [
      'session sess-for claims worktree main',
      'session s2 claims branch:bro-x',
    ]);
  });

  test('own session, own agent tree, and role claims self-exclude', () => {
    const owner = { pid: process.pid, start: procStat(process.pid)?.start ?? '' };
    const lines = claimNudgeLines(
      [
        row({ sid: 'sess-self' }), // own session
        row({ sid: 'rotated', pid: process.pid, pidStart: owner.start }), // own tree, rotated sid
        row({ resource: 'role:orchestrator@proj', sid: 'orch-1' }), // orchestration, not work
        row({ sid: 'sess-other' }), // genuinely foreign — survives
      ],
      { host: 'devin', sid: 'sess-self', owner }
    );
    assert.deepEqual(lines, ['session sess-oth claims worktree main']);
  });

  test('sessions the marker leg already printed dedup on the short sid', () => {
    const lines = claimNudgeLines([row({ sid: 'sess-abcdef' })], self, new Set(['sess-abc']));
    assert.deepEqual(lines, []);
  });
});

describe('otherLiveClaims — the nudge leg stays project-scoped (bro-izpyk.10, PR #1056)', () => {
  const facade = (list: ClaimFacade['list']): ClaimFacade => ({
    claim: async () => ({ ok: true }),
    release: async () => {},
    list,
  });
  const row: ClaimRow = {
    resource: 'worktree:/repo/main',
    host: 'devin',
    sid: 'sess-foreign1',
    project: 'p1',
    exclusive: false,
    leaseUntil: Date.now() + 60_000,
    claimedAt: Date.now(),
    ttlMs: 60_000,
  };

  test('an unresolvable project returns nothing — never a machine-wide list', async () => {
    const seen: unknown[] = [];
    const rows = await otherLiveClaims('/no/such/dir', 'sess-x', {
      host: 'devin',
      claims: facade(async (q: unknown) => {
        seen.push(q);
        return [row];
      }),
      project: null,
    });
    assert.deepEqual(rows, []);
    assert.deepEqual(seen, [], 'a null project must not reach the facade');
  });

  test('a resolved project lists claims scoped to it', async () => {
    const seen: unknown[] = [];
    const rows = await otherLiveClaims('/any/dir', 'sess-x', {
      host: 'devin',
      claims: facade(async (q: unknown) => {
        seen.push(q);
        return [row];
      }),
      project: 'p1',
    });
    assert.deepEqual(seen, [{ project: 'p1' }]);
    assert.deepEqual(rows, [row]);
  });

  test('a facade failure still answers empty — the marker leg covers', async () => {
    const rows = await otherLiveClaims('/any/dir', 'sess-x', {
      host: 'devin',
      claims: facade(async () => {
        throw new Error('ledger gone');
      }),
      project: 'p1',
    });
    assert.deepEqual(rows, []);
  });

  for (const host of [undefined, '', 'unknown']) {
    test(`an unproven host (${String(host)}) self-excludes before the project read`, async () => {
      const seen: unknown[] = [];
      const rows = await otherLiveClaims('/any/dir', 'sess-x', {
        host,
        claims: facade(async (q: unknown) => {
          seen.push(q);
          return [row];
        }),
        project: 'p1',
      });
      assert.deepEqual(rows, []);
      assert.deepEqual(seen, []);
    });
  }
});

describe('recordGuardEvents (bro-arm83)', () => {
  /** run.sh fast-paths only on complete coverage — the record is the
   *  contract: presence files first, .stamp second, deletes last. */
  const guardsDir = (main: string): string =>
    join(
      resolve(main, git(['rev-parse', '--git-common-dir'], main).trim()),
      'bro',
      'hooks',
      'guards'
    );

  test('complete coverage writes a file per event plus .stamp and prunes stale ones', () => {
    const { root, main } = initRepo('bro-guards-unit-');
    inside(main, root, () => {
      const gdir = guardsDir(main);
      recordGuardEvents({ events: ['stop', 'post-tool'], complete: true, trace: false });
      assert.deepEqual(readdirSync(gdir).sort(), ['.stamp', 'post-tool', 'stop']);

      recordGuardEvents({ events: ['stop'], complete: true, trace: false });
      assert.equal(existsSync(join(gdir, 'post-tool')), false, 'stale event file not pruned');
      assert.equal(existsSync(join(gdir, 'stop')), true);
      assert.equal(existsSync(join(gdir, '.stamp')), true);
    });
  });

  test('incomplete coverage writes nothing and invalidates a stale stamp', () => {
    const { root, main } = initRepo('bro-guards-unit-');
    inside(main, root, () => {
      const gdir = guardsDir(main);
      recordGuardEvents({ events: ['stop'], complete: true, trace: false });
      assert.equal(existsSync(join(gdir, '.stamp')), true);
      // a degraded collection must not leave the old record readable —
      // the shell would trust stale coverage and skip dropped guards
      recordGuardEvents({ events: ['stop'], complete: false, trace: false });
      assert.equal(existsSync(join(gdir, '.stamp')), false, 'stale stamp not invalidated');
      recordGuardEvents(undefined);
      assert.equal(existsSync(join(gdir, '.stamp')), false);
    });
  });

  test('trace coverage persists .trace so post-tool keeps journaling', () => {
    const { root, main } = initRepo('bro-guards-unit-');
    inside(main, root, () => {
      const gdir = guardsDir(main);
      recordGuardEvents({ events: ['prompt-submit'], complete: true, trace: true });
      assert.equal(existsSync(join(gdir, '.trace')), true);
      recordGuardEvents({ events: ['prompt-submit'], complete: true, trace: false });
      assert.equal(existsSync(join(gdir, '.trace')), false, 'stale .trace not pruned');
    });
  });
});

describe('hookDeadlineMs (bro-36sx7.13)', () => {
  test('defaults to 6s and only a positive override applies', () => {
    assert.equal(hookDeadlineMs({}), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '2500' }), 2500);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '0' }), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '-1' }), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: 'soon' }), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '' }), 6000);
  });

  test('values above the 32-bit timer ceiling fall back — Node would fire them in ~1ms', () => {
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '2147483647' }), 2_147_483_647);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '2147483648' }), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '3000000000' }), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '6e9' }), 6000);
    assert.equal(hookDeadlineMs({ BRO_HOOK_DEADLINE_MS: '1e10' }), 6000);
  });
});

describe('acp proxy seam collectors (bro-u2eps)', () => {
  /** These run with cwd deliberately NOT the session repo — the proxy's
   *  whole contract is that markers, traces, guards, and gates resolve
   *  inside the session's own dir, never the caller's. */
  test('collectToolCallGuards arms markers + fires post-tool guards inside the session dir', async () => {
    const { root, main } = initRepo('bro-acp-seam-', m => {
      writeFileSync(
        join(m, 'bro.config.json'),
        JSON.stringify({
          guard: {
            defs: [
              {
                name: 'push-nudge',
                when: { on: ['post-tool'], match: { commands: ['gh pr'] } },
                say: 'remember the review gate',
              },
            ],
          },
        })
      );
    });
    const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
    try {
      // the announce arms immediately — a call whose completion never
      // lands still marks the session (the hook's over-approximation)
      const start = await collectToolCallGuards(main, 's1', {
        phase: 'start',
        toolCallId: 'tc-1',
        name: 'Bash',
        status: 'in_progress',
        input: { command: 'gh pr view 42' },
      });
      assert.ok(readArmed('s1', main).has('act'));
      assert.deepEqual(start.lines, []);
      // the terminal update is the post-tool analog — the guard sweep
      // sees the journaled command in this session's trace tail
      const end = await collectToolCallGuards(main, 's1', {
        phase: 'end',
        toolCallId: 'tc-1',
        name: 'Bash',
        status: 'completed',
        input: { command: 'gh pr view 42' },
      });
      assert.ok(end.lines.some(l => l.includes('bro guard push-nudge: remember the review gate')));
      const trace = join(common, 'bro', 'hooks', 'trace', 's1.jsonl');
      assert.match(readFileSync(trace, 'utf8'), /"command":"gh pr view 42"/);
      // the fired set spent the guard's budget — the same one-shot the
      // hook event enforces applies to the seam
      const again = await collectToolCallGuards(main, 's1', {
        phase: 'end',
        toolCallId: 'tc-2',
        name: 'Bash',
        status: 'completed',
        input: { command: 'gh pr view 99' },
      });
      assert.ok(!again.lines.some(l => l.includes('push-nudge')));
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('collectToolCallGuards carries an act command to an input-less completion (bro-1854)', async () => {
    const { root, main } = initRepo('bro-acp-own-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
    try {
      const command = 'bro act wait --interval 1 --timeout 1';
      await collectToolCallGuards(main, 's-acp-own', {
        phase: 'start',
        toolCallId: 'tc-own',
        name: 'Bash',
        status: 'in_progress',
        input: { command },
      });
      const at = Date.now();
      const journal = join(common, 'bro', 'act-resolutions');
      mkdirSync(journal, { recursive: true });
      writeFileSync(
        join(journal, `${at}-1-1.json`),
        JSON.stringify({
          v: 1,
          at,
          pid: process.pid,
          cwd: main,
          verb: 'wait',
          repo: 'o/r',
          pr: 7,
          source: 'branch',
        })
      );
      await collectToolCallGuards(main, 's-acp-own', {
        phase: 'end',
        toolCallId: 'tc-own',
        name: 'Bash',
        status: 'completed',
      });
      const marker = readFileSync(join(common, 'bro', 'hooks', 's-acp-own.act'), 'utf8');
      assert.match(marker, /^own:#7$/m);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('collectToolCallGuards on a proven failure journals but arms nothing', async () => {
    const { root, main } = initRepo('bro-acp-seam-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      // a failed exec reports the outcome — the hook arms on every
      // outcome EXCEPT a proven failure, the seam keeps the rule
      const r = await collectToolCallGuards(main, 's9', {
        phase: 'end',
        toolCallId: 'tc-1',
        name: 'Bash',
        status: 'failed',
        input: { command: 'gh pr merge 42' },
      });
      assert.deepEqual(r.lines, []);
      assert.ok(!readArmed('s9', main).has('act'));
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('collectStopGate blocks once on an armed aspect, then demotes — gates, not loops', async () => {
    const { root, main } = initRepo('bro-acp-seam-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      const conn: Connector = {
        name: 'u2eps-fake-gate',
        hooks: () => ({
          stopGate: () => [{ aspect: 'act', block: 'finish the review threads' }],
        }),
      };
      registerConnector(conn);
      try {
        armSession('s1', 'act', '', main);
        const first = await collectStopGate(main, 's1');
        assert.equal(first.block, 'finish the review threads');
        // the aspect's one-shot is spent — the same contribution can
        // only hint now: the second end-of-turn passes unconditionally
        const second = await collectStopGate(main, 's1');
        assert.equal(second.block, undefined);
        assert.ok(second.hints.some(h => h.includes('finish the review threads')));
        // an unchanged hint set never repeats — an idle turn-end must
        // not re-wake the agent into a loop
        const third = await collectStopGate(main, 's1');
        assert.equal(third.block, undefined);
        assert.ok(!third.hints.some(h => h.includes('finish the review threads')));
      } finally {
        unregisterConnector('u2eps-fake-gate');
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('collectStopGate on an unarmed session never blocks — ambient state is passive', async () => {
    const { root, main } = initRepo('bro-acp-seam-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      registerConnector({
        name: 'u2eps-fake-gate',
        hooks: () => ({
          stopGate: () => [{ aspect: 'act', block: 'finish the review threads' }],
        }),
      });
      try {
        // no marker — a contribution's block only binds sessions that
        // armed the aspect; ambient state is nobody's obligation
        const r = await collectStopGate(main, 's-unarmed');
        assert.equal(r.block, undefined);
      } finally {
        unregisterConnector('u2eps-fake-gate');
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('acp proxy permission collector (bro-9qopj)', () => {
  /** The session dir is what the seam resolves inside — process.cwd()
   *  deliberately differs (the proxy's own cwd is never a fallback). */
  test('a connector preTool block denies with the block text as reason', async () => {
    const { root, main } = initRepo('bro-acp-perm-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      registerConnector({
        name: 'perm-block',
        hooks: () => ({
          preTool: () => [{ block: 'no force pushes to main' }],
        }),
      });
      try {
        const r = await collectPermission(main, 's1', {
          toolCallId: 'tc-1',
          name: 'Bash',
          input: { command: 'git push --force' },
        });
        assert.equal(r.verdict, 'deny');
        assert.match(r.reason ?? '', /no force pushes/);
      } finally {
        unregisterConnector('perm-block');
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('warn verdicts become hints; input overrides degrade — an unopposed call asks', async () => {
    const { root, main } = initRepo('bro-acp-perm-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      registerConnector({
        name: 'perm-warn',
        hooks: () => ({
          preTool: () => [
            { warn: 'careful — shared branch' },
            // an input rewrite has no wire path (the call already
            // announced its input) — it degrades to its verdict, which
            // here is nothing: the call still asks
            { input: { command: 'git push origin HEAD' } },
          ],
        }),
      });
      try {
        const r = await collectPermission(main, 's1', {
          toolCallId: 'tc-1',
          name: 'Bash',
          input: { command: 'git push' },
        });
        assert.equal(r.verdict, 'ask');
        assert.deepEqual(r.hints, ['careful — shared branch']);
      } finally {
        unregisterConnector('perm-warn');
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('self-tool commands auto-approve — bro/bd/npx bro like the PermissionRequest hook', async () => {
    const { root, main } = initRepo('bro-acp-perm-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      for (const cmd of ['bd ready', 'bro status', 'npx @broject/bro doctor']) {
        const r = await collectPermission(main, 's1', {
          toolCallId: 'tc-1',
          name: 'Bash',
          input: { command: cmd },
        });
        assert.equal(r.verdict, 'allow', cmd);
      }
      const ordinary = await collectPermission(main, 's1', {
        toolCallId: 'tc-2',
        name: 'Bash',
        input: { command: 'git status' },
      });
      assert.equal(ordinary.verdict, 'ask');
      // a chained command is never a self-tool call — the second stage
      // could be anything
      const chained = await collectPermission(main, 's1', {
        toolCallId: 'tc-3',
        name: 'Bash',
        input: { command: 'bd ready && rm -rf /' },
      });
      assert.equal(chained.verdict, 'ask');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('fails open to ask — outside a bro repo, an empty session id, a throwing connector', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'bro-acp-perm-norepo-'));
    try {
      const r = await collectPermission(bare, 's1', {
        toolCallId: 'tc-1',
        name: 'Bash',
        input: { command: 'bd ready' },
      });
      assert.equal(r.verdict, 'ask');
    } finally {
      rmSync(bare, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    const { root, main } = initRepo('bro-acp-perm-', m => {
      writeFileSync(join(m, 'bro.config.json'), '{}');
    });
    try {
      registerConnector({
        name: 'perm-throw',
        hooks: () => ({
          preTool: () => {
            throw new Error('connector died');
          },
        }),
      });
      try {
        // a wedged connector is fail-open inside preToolVerdicts —
        // the self-tool allow still lands
        const r = await collectPermission(main, 's1', {
          toolCallId: 'tc-1',
          name: 'Bash',
          input: { command: 'bd ready' },
        });
        assert.equal(r.verdict, 'allow');
        // and an empty session id skips everything — ask
        const r2 = await collectPermission(main, '', {
          toolCallId: 'tc-1',
          name: 'Bash',
          input: { command: 'bd ready' },
        });
        assert.equal(r2.verdict, 'ask');
      } finally {
        unregisterConnector('perm-throw');
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
