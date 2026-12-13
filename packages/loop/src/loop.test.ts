import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loopSection } from './config.ts';
import { planItem } from './item.ts';
import {
  buildFixPrompt,
  buildRebasePrompt,
  buildWorkPrompt,
  expandAgentCmd,
  LEARN_RETRO_CLOSEOUT,
} from './prompt.ts';
import { DEFAULT_LOOP_CONFIG, type LoopBead } from './types.ts';

const bead: LoopBead = {
  id: 'bro-x1',
  title: 'add the thing',
  description: 'because reasons\nsecond line',
  priority: 2,
  issue_type: 'task',
};

describe('loopSection', () => {
  test('defaults when absent or garbage', () => {
    assert.deepEqual(loopSection(undefined), DEFAULT_LOOP_CONFIG);
    assert.deepEqual(loopSection('junk'), DEFAULT_LOOP_CONFIG);
    assert.deepEqual(loopSection(42), DEFAULT_LOOP_CONFIG);
  });

  test('blank strings and bad numbers fall back', () => {
    const cfg = loopSection({ agent: '  ', stallMin: -5, maxItems: 'two' });
    assert.equal(cfg.agent, '');
    assert.equal(cfg.stallMin, DEFAULT_LOOP_CONFIG.stallMin);
    assert.equal(cfg.maxItems, 0);
  });

  test('everySec — the supervised re-scan cadence; a sub-second busy loop falls back', () => {
    assert.equal(loopSection({ everySec: 120 }).everySec, 120);
    assert.equal(loopSection({ everySec: 0.5 }).everySec, DEFAULT_LOOP_CONFIG.everySec);
    assert.equal(loopSection({ everySec: -1 }).everySec, DEFAULT_LOOP_CONFIG.everySec);
    assert.equal(loopSection({ everySec: 'fast' }).everySec, DEFAULT_LOOP_CONFIG.everySec);
  });

  test('zero timeouts fall back — 0 would park every gate instantly', () => {
    const cfg = loopSection({ stallMin: 0, mergeTimeoutMin: 0, maxItems: 0 });
    assert.equal(cfg.stallMin, DEFAULT_LOOP_CONFIG.stallMin);
    assert.equal(cfg.mergeTimeoutMin, DEFAULT_LOOP_CONFIG.mergeTimeoutMin);
    assert.equal(cfg.maxItems, 0); // 0 is valid for maxItems — means unlimited
  });

  test('string values are trimmed — padded keys still hit exact lookups', () => {
    const cfg = loopSection({ provider: '  kilo-cli  ', model: ' m-1 ' });
    assert.equal(cfg.provider, 'kilo-cli');
    assert.equal(cfg.model, 'm-1');
  });

  test('valid values pass through', () => {
    const cfg = loopSection({
      agent: 'devin -p',
      provider: 'kilo-cli',
      profile: 'cheap',
      model: 'm-1',
      bootstrap: 'npm ci',
      everySec: 120,
      stallMin: 30,
      crashExitMs: 5_000,
      mergeTimeoutMin: 60,
      fixRounds: 2,
      autoMerge: true,
      maxItems: 5,
      maxOpen: 2,
      worktreeMb: 350,
      diskMinSlots: 3,
      batch: 6,
      parallel: 4,
      batchMinPriority: 2,
      parkedKeep: 5,
      parkedTtlDays: 30,
      parkedWakeMin: 45,
    });
    assert.deepEqual(cfg, {
      agent: 'devin -p',
      provider: 'kilo-cli',
      profile: 'cheap',
      model: 'm-1',
      bootstrap: 'npm ci',
      everySec: 120,
      stallMin: 30,
      crashExitMs: 5_000,
      mergeTimeoutMin: 60,
      fixRounds: 2,
      autoMerge: true,
      maxItems: 5,
      maxOpen: 2,
      maxOpenTotal: 10,
      worktreeWarn: 40,
      worktreeMb: 350,
      diskMinSlots: 3,
      batch: 6,
      parallel: 4,
      batchMinPriority: 2,
      parkedKeep: 5,
      parkedTtlDays: 30,
      parkedWakeMin: 45,
    });
  });

  test('parallel — non-integer and sub-1 widths fall back to serial', () => {
    assert.equal(loopSection({ parallel: 4 }).parallel, 4);
    assert.equal(loopSection({ parallel: 0 }).parallel, DEFAULT_LOOP_CONFIG.parallel);
    assert.equal(loopSection({ parallel: 2.5 }).parallel, DEFAULT_LOOP_CONFIG.parallel);
    assert.equal(loopSection({ parallel: '4' }).parallel, DEFAULT_LOOP_CONFIG.parallel);
  });

  test('parked pool knobs — 0 means off/uncapped, negatives and junk fall back', () => {
    assert.equal(loopSection({ parkedKeep: 0 }).parkedKeep, 0);
    assert.equal(loopSection({ parkedTtlDays: 0 }).parkedTtlDays, 0);
    assert.equal(loopSection({ parkedKeep: -1 }).parkedKeep, DEFAULT_LOOP_CONFIG.parkedKeep);
    assert.equal(
      loopSection({ parkedTtlDays: 'week' }).parkedTtlDays,
      DEFAULT_LOOP_CONFIG.parkedTtlDays
    );
  });

  test('parkedWakeMin — the snooze TTL; 0 = indefinite icebox, negatives/junk fall back', () => {
    assert.equal(loopSection({ parkedWakeMin: 0 }).parkedWakeMin, 0);
    assert.equal(loopSection({ parkedWakeMin: 90 }).parkedWakeMin, 90);
    assert.equal(
      loopSection({ parkedWakeMin: -5 }).parkedWakeMin,
      DEFAULT_LOOP_CONFIG.parkedWakeMin
    );
    assert.equal(
      loopSection({ parkedWakeMin: 'soon' }).parkedWakeMin,
      DEFAULT_LOOP_CONFIG.parkedWakeMin
    );
  });

  test('disk floor keys — worktreeMb floors at 1, diskMinSlots 0 is the valid disable', () => {
    // a 0-priced slot would silently turn the watermark off — refuse
    assert.equal(loopSection({ worktreeMb: 0 }).worktreeMb, DEFAULT_LOOP_CONFIG.worktreeMb);
    assert.equal(loopSection({ worktreeMb: -1 }).worktreeMb, DEFAULT_LOOP_CONFIG.worktreeMb);
    assert.equal(loopSection({ diskMinSlots: 0 }).diskMinSlots, 0);
    assert.equal(loopSection({ diskMinSlots: -1 }).diskMinSlots, DEFAULT_LOOP_CONFIG.diskMinSlots);
  });

  test('batch floors — 0 would claim solo even when configured on', () => {
    assert.equal(loopSection({ batch: 0 }).batch, DEFAULT_LOOP_CONFIG.batch);
    assert.equal(loopSection({ batch: -1 }).batch, DEFAULT_LOOP_CONFIG.batch);
    assert.equal(loopSection({ batch: 'lots' }).batch, DEFAULT_LOOP_CONFIG.batch);
  });

  test('crashExitMs: 0 is valid (legacy reopen), negatives/junk fall back', () => {
    assert.equal(loopSection({ crashExitMs: 0 }).crashExitMs, 0);
    assert.equal(loopSection({ crashExitMs: -1 }).crashExitMs, DEFAULT_LOOP_CONFIG.crashExitMs);
    assert.equal(loopSection({ crashExitMs: 'fast' }).crashExitMs, DEFAULT_LOOP_CONFIG.crashExitMs);
  });

  test('maxOpen has a floor of 1 — 0 would cap the stack at nothing', () => {
    assert.equal(loopSection({ maxOpen: 0 }).maxOpen, DEFAULT_LOOP_CONFIG.maxOpen);
    assert.equal(loopSection({ maxOpen: -2 }).maxOpen, DEFAULT_LOOP_CONFIG.maxOpen);
  });
});

describe('planItem', () => {
  test('sibling dir + loop branch derived from the repo root', () => {
    const item = planItem(bead, '/home/u/projects/bro');
    assert.equal(item.branch, 'loop/bro-x1');
    assert.equal(item.worktreeDir, '/home/u/projects/bro--bro-x1');
    // outside the worktree — `git add -A` must never sweep it into the PR
    assert.equal(item.promptFile, join(tmpdir(), 'bro-loop', 'bro-x1', 'prompt.md'));
  });

  test('ids that sanitize to the same slug get distinct names', () => {
    const a = planItem({ ...bead, id: 'mol/a-b' }, '/repo');
    const b = planItem({ ...bead, id: 'mol-a-b' }, '/repo');
    assert.notEqual(a.branch, b.branch);
    assert.notEqual(a.worktreeDir, b.worktreeDir);
  });
});

describe('prompts', () => {
  test('work prompt carries the bead and the rules', () => {
    const p = buildWorkPrompt(bead, 'loop/bro-x1');
    assert.match(p, /bro-x1/);
    assert.match(p, /add the thing/);
    assert.match(p, /because reasons/);
    assert.match(p, /`loop\/bro-x1`/);
    assert.match(p, /gh pr create/);
    assert.match(p, /Do NOT merge/);
    // the verdict channel: an agent close reaches the shared store
    assert.match(p, /bd close "\$BRO_BEAD_ID"/);
    assert.match(p, /BEADS_DIR/);
  });

  test('work prompt orders the commit+push checkpoint before deep verification', () => {
    // bro-rbqgf: a worker killed mid-verify left commits unpushed in the
    // worktree — the checkpoint rule must precede the expensive step
    const p = buildWorkPrompt(bead, 'loop/bro-x1');
    const checkpoint = p.indexOf('Checkpoint BEFORE deep verification');
    const verify = p.indexOf('Verify like CI');
    assert.ok(checkpoint !== -1, 'checkpoint rule present');
    assert.ok(verify !== -1, 'verify rule present');
    assert.ok(checkpoint < verify);
    // fresh loop/<id> branches have no upstream — the checkpoint names
    // the explicit first-push form so `git push` can't no-op under
    // push.default=simple (codeant-ai review on #392)
    assert.match(p, /git push -u origin HEAD/);
    // the PR step keeps its own push so post-verify fixes reach the branch
    assert.match(p, /- Push, then `gh pr create`/);
  });

  test('work prompt orders a litter close-out and forbids sibling respawns', () => {
    const p = buildWorkPrompt(bead, 'loop/bro-x1');
    assert.match(p, /bro work prune --loop/);
    assert.match(p, /respawns are the supervisor's job/);
    const batch = buildWorkPrompt([bead, { ...bead, id: 'bro-x2' }], 'loop/bro-x1');
    assert.match(batch, /bro work prune --loop/);
    assert.match(batch, /respawns are the supervisor's job/);
  });

  test('work prompt arms GitHub auto-merge when loop.autoMerge is set', () => {
    const p = buildWorkPrompt(bead, 'loop/bro-x1', undefined, undefined, 'beads', true);
    assert.match(p, /gh pr merge --auto --squash/);
    assert.doesNotMatch(p, /gh pr merge --auto --squash --delete-branch/);
    assert.match(p, /delete-branch-on-merge setting/);
    assert.doesNotMatch(p, /Do NOT merge/);
    // mergeRule() ends in a literal newline — the next bullet stays on
    // its own line (kilo review on #881 claimed a glued concat)
    assert.match(p, /on reviewers\.\n- Report verdicts/);
    const batch = buildWorkPrompt(
      [bead, { ...bead, id: 'bro-x2' }],
      'loop/bro-x1',
      undefined,
      undefined,
      'beads',
      true
    );
    assert.match(batch, /gh pr merge --auto --squash/);
    assert.doesNotMatch(batch, /gh pr merge --auto --squash --delete-branch/);
    assert.doesNotMatch(batch, /Do NOT merge/);
    assert.match(batch, /on reviewers\.\n- Beads you cannot finish/);
  });

  test("work prompt uses the backend's own close verb", () => {
    // a github-tasks rig may have no bd at all — the verdict must ride
    // the transport the connector guarantees
    const p = buildWorkPrompt(bead, 'loop/bro-x1', undefined, undefined, 'github');
    assert.match(p, /gh issue close "\$BRO_BEAD_ID"/);
    assert.doesNotMatch(p, /bd close/);
  });

  test('fix prompt carries the threads verbatim', () => {
    const p = buildFixPrompt(bead, 42, 'tid-1\t reviewer says fix foo');
    assert.match(p, /#42/);
    assert.match(p, /reviewer says fix foo/);
    assert.match(p, /Do NOT merge/);
  });

  test('batch work prompt renders every bead + the coverage contract', () => {
    const clump: LoopBead[] = [
      bead,
      { id: 'bro-x2', title: 'fix the lint', priority: 3, issue_type: 'task' },
      { id: 'bro-x3', title: 'drop the dead code', priority: 4, issue_type: 'task' },
    ];
    const p = buildWorkPrompt(clump, 'loop/bro-x1');
    // every member's id + title is in the order
    assert.match(p, /bro-x1/);
    assert.match(p, /bro-x2/);
    assert.match(p, /bro-x3/);
    assert.match(p, /fix the lint/);
    assert.match(p, /drop the dead code/);
    // the batch frame — one worker, one PR
    assert.match(p, /# Batch — 3 beads, one worker, one PR/);
    // the coverage contract: per-bead commits naming the id are the
    // only evidence the gate counts
    assert.match(p, /NAMING ITS ID/);
    assert.match(p, /Closes <id>/);
    // per-bead verdicts close by id, not the shared env var
    assert.match(p, /bd close <id>/);
    assert.match(p, /\$BRO_BEAD_IDS/);
    // push order still checkpoints first
    const checkpoint = p.indexOf('Per-bead checkpoints');
    const verify = p.indexOf('Verify like CI');
    assert.ok(checkpoint !== -1 && verify !== -1 && checkpoint < verify);
    assert.match(p, /Do NOT merge/);
  });

  test('batch prompt uses the backend close verb per id', () => {
    const clump: LoopBead[] = [
      bead,
      { id: 'bro-x2', title: 'fix the lint', priority: 3, issue_type: 'task' },
    ];
    const p = buildWorkPrompt(clump, 'loop/bro-x1', undefined, undefined, 'github');
    assert.match(p, /gh issue close <id>/);
    assert.doesNotMatch(p, /bd close/);
  });

  test('a one-element array renders the solo order', () => {
    assert.equal(buildWorkPrompt([bead], 'loop/bro-x1'), buildWorkPrompt(bead, 'loop/bro-x1'));
  });

  test('batch fix/rebase prompts name every member', () => {
    const clump: LoopBead[] = [
      bead,
      { id: 'bro-x2', title: 'fix the lint', priority: 3, issue_type: 'task' },
    ];
    assert.match(buildFixPrompt(clump, 42, 't'), /beads bro-x1, bro-x2/);
    assert.match(buildFixPrompt(bead, 42, 't'), /work on bead bro-x1/);
    // a fix round that lands uncovered member work must still name the
    // id in its commit — solo prompts carry no coverage contract
    assert.match(buildFixPrompt(clump, 42, 't'), /Batch coverage/);
    assert.doesNotMatch(buildFixPrompt(bead, 42, 't'), /Batch coverage/);
  });

  test('fix/rebase prompts name the session truth — resumed or cold (bro-5qsnr)', () => {
    const resumed = buildFixPrompt(bead, 42, 't', 'sess-abc');
    assert.match(resumed, /resuming on your own recorded session \(sess-abc\)/);
    // the note hedges the fallback — a gone session means a fresh
    // worker on the same worktree, and the prompt says so
    assert.match(resumed, /session was gone, you are fresh/);

    const cold = buildFixPrompt(bead, 42, 't');
    assert.match(cold, /No live session.*could be resumed/);
    assert.match(cold, /fresh agent/);

    assert.match(buildRebasePrompt(bead, 42, 'main', 'sess-abc'), /sess-abc/);
    assert.match(buildRebasePrompt(bead, 42, 'main'), /fresh agent/);
  });

  test('every work order ends with the shared learn+retro closeout (bro-xkv42.1)', () => {
    // one wording, exported — solo, batch, fix, and rebase rounds all
    // carry it verbatim so no lane can drift
    const clump: LoopBead[] = [bead, { ...bead, id: 'bro-x2' }];
    const orders = [
      buildWorkPrompt(bead, 'loop/bro-x1'),
      buildWorkPrompt(clump, 'loop/bro-x1'),
      buildFixPrompt(bead, 42, 't'),
      buildFixPrompt(clump, 42, 't'),
      buildRebasePrompt(bead, 42, 'main'),
      buildRebasePrompt(clump, 42, 'main'),
    ];
    for (const p of orders) {
      assert.ok(p.includes(LEARN_RETRO_CLOSEOUT), 'closeout verbatim');
      assert.ok(p.trimEnd().endsWith(LEARN_RETRO_CLOSEOUT), 'closeout is the last word');
    }
    // the contract's four moves: mol-capture flag, lesson store,
    // retro checklist, capture preview — plus the foreign-rig degrade
    assert.match(LEARN_RETRO_CLOSEOUT, /`learn:`\/`learning:`/);
    assert.match(LEARN_RETRO_CLOSEOUT, /bro self learn add/);
    assert.match(LEARN_RETRO_CLOSEOUT, /bro learn probe/);
    assert.match(LEARN_RETRO_CLOSEOUT, /skills\/retro\/SKILL\.md/);
    assert.match(LEARN_RETRO_CLOSEOUT, /bro self learn capture --dry-run/);
    assert.match(LEARN_RETRO_CLOSEOUT, /if `bro` and `bd` are on PATH/);
  });
});

describe('expandAgentCmd', () => {
  test('placeholder is replaced with the env reference', () => {
    assert.equal(
      expandAgentCmd('devin --prompt-file {promptFile} -p'),
      'devin --prompt-file "$BRO_PROMPT_FILE" -p'
    );
  });

  test('no placeholder → the env reference appends as the last arg', () => {
    assert.equal(expandAgentCmd('myagent run'), 'myagent run "$BRO_PROMPT_FILE"');
  });

  test('an empty template still names only the env reference', () => {
    // the prompt path never enters the line — injection by filename is
    // impossible no matter what the artifact is called
    assert.equal(expandAgentCmd(''), '"$BRO_PROMPT_FILE"');
    assert.equal(
      expandAgentCmd('a {promptFile} b {promptFile}'),
      'a "$BRO_PROMPT_FILE" b "$BRO_PROMPT_FILE"'
    );
  });

  test('the path never enters the line — BRO_PROMPT_FILE carries it', () => {
    assert.equal(expandAgentCmd('a {promptFile}'), 'a "$BRO_PROMPT_FILE"');
  });
});
