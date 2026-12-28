import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hasLiveWatch,
  hasRecentBlockedVerdict,
  watchBegin,
  watchEnd,
  watchVerdict,
} from '@broject/act';

import { armGuardFlag, clearGuardFlag, guardFlagPath } from './act-wait.ts';

/** A throwaway git repo — the guard flag's git-facing contracts (the
 *  exclude entry, the verdict markers) need a real checkout to talk to. */
function gitFixture(prefix: string): { dir: string; git: (...args: string[]) => string } {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  return { dir, git };
}

test('the guard flag lists every outstanding pr and clears for its own', () => {
  const dir = join(tmpdir(), `bro-guard-${Date.now()}-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true });
    armGuardFlag(dir, 42);
    const path = guardFlagPath(dir);
    assert.equal(existsSync(path), true);
    assert.equal(readFileSync(path, 'utf8').trim(), '42');

    // a second wait in the same checkout adds its pr — it never
    // replaces the first watch's ownership
    armGuardFlag(dir, 43);
    assert.deepEqual(
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => l.trim() !== '')
        .map(Number),
      [42, 43]
    );

    // another watcher's prs survive a mismatched clear
    clearGuardFlag(dir, 7);
    assert.equal(existsSync(path), true);

    // the settle of one pr removes only its own line
    clearGuardFlag(dir, 43);
    assert.equal(readFileSync(path, 'utf8').trim(), '42');

    // a second wait on the SAME pr is a second owner: its failed-start
    // rollback removes only its own line, never the live watch's (coderabbit #1878)
    armGuardFlag(dir, 42);
    assert.equal(
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => l.trim() === '42').length,
      2
    );
    clearGuardFlag(dir, 42, 'rollback');
    assert.equal(readFileSync(path, 'utf8').trim(), '42');

    // a retry's successful settle retires the earlier blocked attempt's
    // line too — a settled pr is no longer actionable (greptile #1878)
    armGuardFlag(dir, 42); // the retry arms on top of the kept blocked line
    clearGuardFlag(dir, 42); // green settle
    assert.equal(existsSync(path), false);

    // an ownerless flag (empty file) belongs to whoever clears first
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, '\n');
    clearGuardFlag(dir, 42);
    assert.equal(existsSync(path), false);

    // an unreadable flag stays for its owner — ownership unproven
    // means deletion unproven (skipped when the suite runs as root,
    // where no permission bits can make a read fail)
    if (process.getuid?.() !== 0) {
      writeFileSync(path, '42\n');
      chmodSync(path, 0o000);
      clearGuardFlag(dir, 42);
      chmodSync(path, 0o644);
      assert.equal(existsSync(path), true);
    }

    // clearing an absent flag is a no-op
    clearGuardFlag(dir, 42);
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('arming the guard flag keeps it out of git status via the local exclude', () => {
  const { dir, git } = gitFixture('bro-guard-git');
  try {
    // local ignore rules predate the wait — they must survive the append
    const exclude = join(dir, '.git', 'info', 'exclude');
    writeFileSync(exclude, 'bro.config.local.*\n');

    armGuardFlag(dir, 7);
    // the whole point: the wait's own flag never reads as dirt — cleanup
    // keeps a "dirty" worktree, so an untracked flag would block it
    assert.equal(git('status', '--porcelain'), '');

    // re-arming stays idempotent in the exclude
    armGuardFlag(dir, 8);
    const lines = readFileSync(exclude, 'utf8')
      .split('\n')
      .map(l => l.trim());
    assert.equal(lines.filter(l => l === '**/.bro/mr-act-open.flag*').length, 1);
    // the pre-existing local rules are still there
    assert.equal(lines.filter(l => l === 'bro.config.local.*').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh blocked verdict marker proves the child armed and settled', () => {
  const { dir } = gitFixture('bro-guard-verdict');
  try {
    const before = Date.now() - 60_000;
    // no verdict yet — absence is the never-armed answer
    assert.equal(hasRecentBlockedVerdict(dir, 42, before), false);

    watchVerdict(dir, { pr: 42, link: 'http://x/42', timeoutMin: 1 }, ['ci red']);
    assert.equal(hasRecentBlockedVerdict(dir, 42, before), true);

    // the recency bound is the parent's arm moment — an older verdict
    // is a previous watch's history, not this child's settle
    assert.equal(hasRecentBlockedVerdict(dir, 42, Date.now() + 60_000), false);

    // another pr's verdict is not this watch's evidence
    assert.equal(hasRecentBlockedVerdict(dir, 43, before), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a settle keeps one line while another watch on the pr is still running', () => {
  const { dir } = gitFixture('bro-guard-live');
  try {
    armGuardFlag(dir, 42); // the settling watch-only wait's own line
    armGuardFlag(dir, 42); // the still-running --merge wait's line
    const marker = watchBegin(dir, {
      pr: 42,
      link: '[#42](http://x/42)',
      merge: true,
      timeoutMin: 1,
    });

    clearGuardFlag(dir, 42); // the watch-only wait settles green
    // the running wait keeps exactly one line — its own settle retires it
    assert.equal(
      readFileSync(guardFlagPath(dir), 'utf8')
        .split('\n')
        .filter(l => l.trim() === '42').length,
      1
    );

    watchEnd(marker); // the second wait settles too
    clearGuardFlag(dir, 42);
    assert.equal(existsSync(guardFlagPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
