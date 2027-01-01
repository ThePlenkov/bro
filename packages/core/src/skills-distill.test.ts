import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveBroLock, type ResolutionPlugin } from './resolution.ts';
import {
  APPROVED_DISTILLED_SCHEMA,
  readApprovedDistilledStore,
  observeSkillCandidates,
  dedupeDistillComparisons,
  readDistillReviewBundle,
  runDistillConverge,
  runDistillDocument,
  runDistillObserve,
  runDistillWrap,
  validDistillCandidate,
  writeDistilledApproval,
} from './skills-distill.ts';
import { skillIndexProjectionFromLock } from './skills-lifecycle.ts';
import {
  appendSkillTelemetryEvent,
  emitSkillTelemetryEvent,
  keyedSkillTelemetryRepoKey,
  loadSkillTelemetrySalt,
  readSkillTelemetryEvents,
  SKILL_TELEMETRY_SCHEMA,
  skillTelemetryOutcomeForExit,
  skillTelemetryRepositoryRoot,
  type SkillTelemetryEvent,
  validSkillTelemetryEvent,
} from './skills-telemetry.ts';
import { tmpDir } from './testtmp.ts';
import { comparePathBytes, hashPluginTree } from './tree-manifest.ts';

const NOW = '2026-01-30T12:00:00.000Z';

function writtenTelemetryEvent(
  result: ReturnType<typeof appendSkillTelemetryEvent>
): SkillTelemetryEvent {
  assert.ok('event' in result);
  return result.event;
}

function telemetryPaths() {
  const root = tmpDir('bro69-telemetry-');
  return {
    root,
    telemetryPath: join(root, 'skills', 'telemetry.jsonl'),
    saltPath: join(root, 'telemetry-salt'),
  };
}

test('telemetry appends the exact schema with monotonic sequence and private local state', () => {
  const paths = telemetryPaths();
  const input = {
    event: 'command_observed' as const,
    command: 'bro review act status',
    outcome: 'success' as const,
    durationMs: 12,
    sessionId: 'session-one',
    ts: NOW,
  };
  const first = appendSkillTelemetryEvent(input, paths);
  const second = appendSkillTelemetryEvent(input, paths);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const firstEvent = writtenTelemetryEvent(first);
  const secondEvent = writtenTelemetryEvent(second);
  assert.equal(firstEvent.schema, SKILL_TELEMETRY_SCHEMA);
  assert.equal(firstEvent.seq, 1);
  assert.equal(secondEvent.seq, 2);
  assert.equal(firstEvent.ts, NOW);
  assert.equal(statSync(paths.telemetryPath).mode & 0o777, 0o600);
  assert.equal(statSync(paths.saltPath).mode & 0o777, 0o600);
  assert.equal(loadSkillTelemetrySalt(paths.saltPath).length, 32);
  chmodSync(paths.saltPath, 0o644);
  assert.equal(loadSkillTelemetrySalt(paths.saltPath).length, 32);
  assert.equal(statSync(paths.saltPath).mode & 0o777, 0o600);
  const rows = readSkillTelemetryEvents(paths.telemetryPath);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map(row => row.seq),
    [1, 2]
  );
});

test('telemetry write failures warn once without throwing into the user operation', () => {
  const paths = telemetryPaths();
  mkdirSync(paths.telemetryPath, { recursive: true });
  const priorError = console.error;
  const warnings: string[] = [];
  console.error = (value?: unknown) => {
    warnings.push(String(value));
  };
  try {
    const input = {
      event: 'command_observed' as const,
      command: 'bro plugins',
      outcome: 'success' as const,
    };
    assert.equal(emitSkillTelemetryEvent(input, paths).ok, false);
    assert.equal(emitSkillTelemetryEvent(input, paths).ok, false);
  } finally {
    console.error = priorError;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings.at(0) ?? '', /skills\.telemetry_write_failed/u);
});

test('telemetry reading skips one interrupted utf8 row and keeps later evidence', () => {
  const paths = telemetryPaths();
  mkdirSync(join(paths.telemetryPath, '..'), { recursive: true });
  const row = `${JSON.stringify({
    schema: SKILL_TELEMETRY_SCHEMA,
    seq: 1,
    ts: NOW,
    event: 'command_observed',
    command: 'bro alpha',
    outcome: 'success',
  })}\n`;
  writeFileSync(
    paths.telemetryPath,
    Buffer.concat([Buffer.from(row), Buffer.from([0xff, 0x0a]), Buffer.from(row)])
  );
  assert.equal(readSkillTelemetryEvents(paths.telemetryPath).length, 2);
});

test('telemetry append terminates an interrupted partial row before the next event', () => {
  const paths = telemetryPaths();
  const input = {
    event: 'command_observed' as const,
    command: 'bro alpha',
    outcome: 'success' as const,
    ts: NOW,
  };
  assert.equal(appendSkillTelemetryEvent(input, paths).ok, true);
  writeFileSync(paths.telemetryPath, '{"interrupted"', { flag: 'a' });
  assert.equal(appendSkillTelemetryEvent({ ...input, command: 'bro beta' }, paths).ok, true);
  const rows = readSkillTelemetryEvents(paths.telemetryPath);
  assert.deepEqual(
    rows.map(row => row.command),
    ['bro alpha', 'bro beta']
  );
});

test('BRO_TELEMETRY=0 skips local command telemetry before touching state', () => {
  const paths = telemetryPaths();
  const previous = process.env.BRO_TELEMETRY;
  process.env.BRO_TELEMETRY = '0';
  try {
    const result = emitSkillTelemetryEvent(
      {
        event: 'command_observed',
        command: 'bro review act status',
        outcome: 'success',
        ts: NOW,
      },
      paths
    );
    assert.deepEqual(result, { ok: true, skipped: true });
    assert.equal(existsSync(paths.telemetryPath), false);
    assert.equal(existsSync(paths.saltPath), false);
  } finally {
    if (previous === undefined) delete process.env.BRO_TELEMETRY;
    else process.env.BRO_TELEMETRY = previous;
  }
});

test('telemetry validation closes the envelope and repo keys are keyed hashes', () => {
  const paths = telemetryPaths();
  const salt = loadSkillTelemetrySalt(paths.saltPath);
  const repoKey = keyedSkillTelemetryRepoKey('/tmp/example-repo', salt);
  assert.match(repoKey, /^[0-9a-f]{64}$/u);
  assert.equal(repoKey.includes('/tmp/example-repo'), false);
  assert.notEqual(keyedSkillTelemetryRepoKey('/tmp/other-repo', salt), repoKey);
  const repository = tmpDir('bro69-repo-root-');
  mkdirSync(join(repository, '.git'));
  mkdirSync(join(repository, 'nested'));
  assert.equal(skillTelemetryRepositoryRoot(join(repository, 'nested')), repository);
  assert.equal(skillTelemetryRepositoryRoot(tmpDir('bro69-not-repo-')), null);

  const valid = {
    schema: SKILL_TELEMETRY_SCHEMA,
    seq: 1,
    ts: NOW,
    event: 'command_observed',
    command: 'bro skills distill observe',
  };
  assert.equal(validSkillTelemetryEvent(valid), true);
  assert.equal(validSkillTelemetryEvent({ ...valid, argv: ['secret'] }), false);
  assert.equal(validSkillTelemetryEvent({ ...valid, command: 'bro x\nsecret' }), false);
  assert.equal(validSkillTelemetryEvent({ ...valid, outcome: 'crashed' }), false);
  assert.equal(skillTelemetryOutcomeForExit({ exitCode: 0 }), 'success');
  assert.equal(skillTelemetryOutcomeForExit({ exitCode: 124 }), 'failure');
  assert.equal(skillTelemetryOutcomeForExit({ exitCode: 124, timedOut: true }), 'abandoned');
  assert.equal(skillTelemetryOutcomeForExit({}), 'unknown');
});

function observedEvents(): SkillTelemetryEvent[] {
  const rows: SkillTelemetryEvent[] = [];
  let seq = 0;
  for (const session of ['s1', 's2', 's3']) {
    for (const [command, outcome] of [
      ['bro alpha', 'success'],
      ['bro beta', 'success'],
    ] as const) {
      seq += 1;
      rows.push({
        schema: SKILL_TELEMETRY_SCHEMA,
        seq,
        ts: `2026-01-${session === 's1' ? '28' : '29'}T10:00:0${seq % 10}Z`,
        event: 'command_observed',
        sessionId: session,
        command,
        outcome,
        durationMs: 5,
      });
    }
  }
  return rows;
}

function pipelineFixture() {
  const root = tmpDir('bro69-distill-');
  const stateDir = join(root, 'distill');
  const events = observedEvents();
  const observed = runDistillObserve({ stateDir, events, now: NOW });
  assert.equal(observed.candidates.length, 1);
  const candidate = observed.candidates[0];
  assert.ok(candidate !== undefined);
  return { root, stateDir, events, candidate };
}

test('observe is deterministic and requires three sessions in the thirty-day window', () => {
  const { candidate, events } = pipelineFixture();
  const again = runDistillObserve({
    stateDir: join(tmpDir('bro69-distill-again-'), 'distill'),
    events,
    now: NOW,
  });
  assert.equal(again.candidates[0]?.id, candidate.id);
  assert.deepEqual(candidate.sequence, ['bro alpha', 'bro beta']);
  assert.deepEqual(candidate.sessions, ['s1', 's2', 's3']);
  assert.equal(candidate.window.days, 30);
  assert.equal(candidate.outcomeCounts.success, 6);
  assert.equal(validDistillCandidate(candidate), true);
  assert.equal(validDistillCandidate({ ...candidate, sequence: ['bro beta', 'bro alpha'] }), false);
  assert.ok(candidate.evidenceRefs.every(ref => ref.startsWith('telemetry.jsonl#seq=')));

  const twoSessions = events.filter(row => row.sessionId !== 's3');
  const none = runDistillObserve({
    stateDir: join(tmpDir('bro69-distill-two-'), 'distill'),
    events: twoSessions,
    now: NOW,
  });
  assert.equal(none.candidates.length, 0);
});

test('observe keeps independent repeated workflows instead of only the longest one', () => {
  const rows = [
    ['bro x', 'bro alpha', 'bro beta', 'bro y', 'bro gamma', 'bro delta'],
    ['bro z', 'bro alpha', 'bro beta', 'bro gamma', 'bro delta'],
    ['bro alpha', 'bro beta', 'bro w', 'bro gamma', 'bro delta'],
  ];
  const events: SkillTelemetryEvent[] = rows.flatMap((commands, sessionIndex) =>
    commands.map((command, commandIndex) => ({
      schema: SKILL_TELEMETRY_SCHEMA,
      seq: sessionIndex * 100 + commandIndex + 1,
      ts: '2026-01-29T10:00:00.000Z',
      event: 'command_observed' as const,
      sessionId: `independent-s${sessionIndex + 1}`,
      command,
      outcome: 'success' as const,
    }))
  );
  const sequences = observeSkillCandidates(events, { now: NOW }).map(
    candidate => candidate.sequence
  );
  assert.ok(sequences.some(sequence => sequence.join(' ') === 'bro alpha bro beta'));
  assert.ok(sequences.some(sequence => sequence.join(' ') === 'bro gamma bro delta'));
});

test('observe does not publish one-command candidates', () => {
  const events: SkillTelemetryEvent[] = ['single-s1', 'single-s2', 'single-s3'].map(
    (sessionId, index) => ({
      schema: SKILL_TELEMETRY_SCHEMA,
      seq: index + 1,
      ts: '2026-01-29T10:00:00.000Z',
      event: 'command_observed',
      sessionId,
      command: 'bro alpha',
      outcome: 'success',
    })
  );
  assert.deepEqual(observeSkillCandidates(events, { now: NOW }), []);
});

test('observe never joins commands across session boundaries', () => {
  const rows = [['bro a'], ['bro b', 'bro a'], ['bro b']];
  const events: SkillTelemetryEvent[] = rows.flatMap((commands, sessionIndex) =>
    commands.map((command, commandIndex) => ({
      schema: SKILL_TELEMETRY_SCHEMA,
      seq: sessionIndex * 100 + commandIndex + 1,
      ts: '2026-01-29T10:00:00.000Z',
      event: 'command_observed' as const,
      sessionId: `boundary-s${sessionIndex + 1}`,
      command,
      outcome: 'success' as const,
    }))
  );
  assert.deepEqual(observeSkillCandidates(events, { now: NOW }), []);
});

test('observe scans long sessions without retaining every contiguous slice', () => {
  const sequence = Array.from({ length: 1000 }, (_, index) => `bro c${index}`);
  const events: SkillTelemetryEvent[] = [];
  let seq = 0;
  for (const sessionId of ['long-s1', 'long-s2', 'long-s3']) {
    for (const command of sequence) {
      seq += 1;
      events.push({
        schema: SKILL_TELEMETRY_SCHEMA,
        seq,
        ts: '2026-01-29T10:00:00.000Z',
        event: 'command_observed',
        sessionId,
        command,
        outcome: 'success',
      });
    }
  }
  const candidates = observeSkillCandidates(events, { now: NOW });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.sequence.length, 1000);
});

test('document, wrap, and converge are deterministic local stages with quarantined output', () => {
  const { stateDir, candidate } = pipelineFixture();
  const documented = runDistillDocument(candidate.id, { stateDir, now: NOW });
  assert.equal(documented.descriptor.lifecycle.status, 'distilled');
  assert.deepEqual(documented.descriptor.requires, []);
  const instructions = readFileSync(join(documented.directory, 'instructions.md'), 'utf8');
  assert.match(instructions, /evidence: telemetry\.jsonl#seq=/u);
  assert.match(instructions, /human-added/u);

  const input = { stateDir, now: '2026-01-30T12:30:00.000Z' };
  const wrapped = runDistillWrap({ candidateId: candidate.id, ...input });
  const wrappedAgain = runDistillWrap({ candidateId: candidate.id, ...input });
  assert.equal(wrappedAgain.artifactSha256, wrapped.artifactSha256);
  assert.equal(hashPluginTree(wrapped.path).treeHash, wrapped.artifactSha256);
  const provenance = JSON.parse(readFileSync(join(wrapped.path, 'provenance.json'), 'utf8')) as {
    trustTier?: string;
    candidateId?: string;
  };
  assert.equal(provenance.trustTier, 'distilled');
  assert.equal(provenance.candidateId, candidate.id);

  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    now: '2026-01-30T12:45:00.000Z',
  });
  assert.equal(converged.review.outcome, 'create');
  assert.equal(converged.review.target, null);
  assert.equal(converged.review.baseline, null);
  assert.equal(converged.review.artifactSha256, wrapped.artifactSha256);
  assert.equal(['create', 'update', 'merge', 'reject'].includes(converged.review.outcome), true);
  const diff = readFileSync(join(converged.directory, 'diff.patch'), 'utf8');
  assert.match(diff, /--- \/dev\/null/u);
  assert.match(diff, /new file mode 100644/u);
  assert.match(diff, /@@ -0,0 \+1,[1-9][0-9]* @@/u);
});

test('document refuses to overwrite an operator-edited draft', () => {
  const { stateDir, candidate } = pipelineFixture();
  const documented = runDistillDocument(candidate.id, { stateDir, now: NOW });
  const instructionsPath = join(documented.directory, 'instructions.md');
  writeFileSync(instructionsPath, '# operator edit\n');
  assert.throws(
    () => runDistillDocument(candidate.id, { stateDir, now: NOW }),
    /skills\.distill_draft_exists/u
  );
  assert.equal(readFileSync(instructionsPath, 'utf8'), '# operator edit\n');
});

test('wrap rejects unsupported operator-added draft files instead of dropping them', () => {
  const { stateDir, candidate } = pipelineFixture();
  const documented = runDistillDocument(candidate.id, { stateDir, now: NOW });
  writeFileSync(join(documented.directory, 'helper.sh'), '#!/bin/sh\n');
  assert.throws(
    () => runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW }),
    /unsupported draft file\(s\): helper\.sh/u
  );
});

test('wrap rejects undetermined facade use instead of guessing requirements', () => {
  const { stateDir, candidate } = pipelineFixture();
  const documented = runDistillDocument(candidate.id, { stateDir, now: NOW });
  const provenancePath = join(documented.directory, 'draft.provenance.json');
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8')) as Record<string, unknown>;
  provenance.undeterminedFacadeUse = true;
  writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`, 'utf8');
  assert.throws(
    () => runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW }),
    /skills\.distill_draft_invalid/u
  );
});

test('wrap accepts requirements exactly derived from observed facade use', () => {
  const { stateDir, candidate } = pipelineFixture();
  const documented = runDistillDocument(candidate.id, { stateDir, now: NOW });
  const requirement = { slot: 'tasks.read', range: '^1' };
  const descriptorPath = join(documented.directory, 'descriptor.json');
  const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  descriptor.requires = [requirement];
  writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`, 'utf8');
  const provenancePath = join(documented.directory, 'draft.provenance.json');
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8')) as Record<string, unknown>;
  provenance.facadeUse = [requirement];
  writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`, 'utf8');
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  assert.deepEqual(wrapped.descriptor.requires, [requirement]);
});

test('wrap rejects requirement duplicates that do not account for the descriptor multiset', () => {
  const { stateDir, candidate } = pipelineFixture();
  const documented = runDistillDocument(candidate.id, { stateDir, now: NOW });
  const first = { slot: 'tasks.read', range: '^1' };
  const second = { slot: 'task.query', range: '^1' };
  const descriptorPath = join(documented.directory, 'descriptor.json');
  const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  descriptor.requires = [first, second];
  writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`, 'utf8');
  const provenancePath = join(documented.directory, 'draft.provenance.json');
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8')) as Record<string, unknown>;
  provenance.facadeUse = [first, first];
  writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`, 'utf8');
  assert.throws(
    () => runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW }),
    /skills\.distill_draft_invalid/u
  );
});

test('review bundles reject tampered diff paths before approval display', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    now: NOW,
  });
  const reviewPath = join(converged.directory, 'review.json');
  const review = JSON.parse(readFileSync(reviewPath, 'utf8')) as Record<string, unknown>;
  review.diff = '../../outside.txt';
  writeFileSync(reviewPath, `${JSON.stringify(review)}\n`, 'utf8');
  assert.throws(
    () => readDistillReviewBundle(wrapped.artifactSha256, { stateDir }),
    /skills\.distill_review_missing/u
  );
});

function copyWrappedArtifact(input: { source: string; label: string }): string {
  const target = join(tmpDir(`bro69-converge-${input.label}-`), 'artifact');
  cpSync(input.source, target, { recursive: true });
  return target;
}

function rewriteCatalogLifecycle(input: { path: string; status: string }): void {
  const catalogPath = join(input.path, 'skills.catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
    skills: { lifecycle: Record<string, unknown> }[];
  };
  const row = catalog.skills[0];
  assert.ok(row !== undefined);
  row.lifecycle.status = input.status;
  writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`);
}

function rewriteCatalogVersion(input: { path: string; version: string }): void {
  const catalogPath = join(input.path, 'skills.catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
    skills: Record<string, unknown>[];
  };
  const row = catalog.skills[0];
  assert.ok(row !== undefined);
  row.version = input.version;
  writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`);
}

function approvalStoreForHashes(input: { label: string; hashes: string[] }): string {
  const approvalStorePath = join(
    tmpDir(`bro69-approvals-${input.label}-`),
    'approved-distilled.json'
  );
  const approvals = Object.fromEntries(
    input.hashes.map(hash => [
      hash,
      { approvedAt: NOW, approvedBy: 'operator-test', source: 'distill:test' },
    ])
  );
  writeFileSync(
    approvalStorePath,
    `${JSON.stringify({ schema: APPROVED_DISTILLED_SCHEMA, approvals })}\n`
  );
  return approvalStorePath;
}

function approvedComparisonStore(path: string): string {
  const approvalStorePath = join(tmpDir('bro69-comparison-approval-'), 'approved-distilled.json');
  writeFileSync(
    approvalStorePath,
    `${JSON.stringify({
      schema: APPROVED_DISTILLED_SCHEMA,
      approvals: {
        [hashPluginTree(path).treeHash]: {
          approvedAt: NOW,
          approvedBy: 'operator-test',
          source: 'distill:test',
        },
      },
    })}\n`
  );
  return approvalStorePath;
}

function convergeAgainst(input: {
  stateDir: string;
  artifactSha256: string;
  path: string;
}): ReturnType<typeof runDistillConverge> {
  return runDistillConverge({
    artifactSha256: input.artifactSha256,
    stateDir: input.stateDir,
    comparisons: [{ path: input.path, state: 'prior-distilled' }],
    approvalStorePath: approvedComparisonStore(input.path),
    now: NOW,
  });
}

function updatedArtifactCopy(input: { source: string }): string {
  const updated = copyWrappedArtifact({ source: input.source, label: 'update' });
  writeFileSync(
    join(updated, 'instructions.md'),
    '# updated instructions\n1. Run `bro alpha` (evidence: x)\n'
  );
  return updated;
}

function overlappingArtifactCopy(input: { source: string }): string {
  const overlapping = copyWrappedArtifact({ source: input.source, label: 'merge' });
  const catalogPath = join(overlapping, 'skills.catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
    skills: Record<string, unknown>[];
  };
  const row = catalog.skills[0];
  assert.ok(row !== undefined);
  row.id = '@distilled/other-workflow';
  writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`);
  return overlapping;
}

test('converge chooses reject, update, merge, or create exactly once from comparison facts', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({
    candidateId: candidate.id,
    stateDir,
    now: '2026-01-30T12:30:00.000Z',
  });

  const duplicate = copyWrappedArtifact({ source: wrapped.path, label: 'duplicate' });
  const rejected = convergeAgainst({
    stateDir,
    artifactSha256: wrapped.artifactSha256,
    path: duplicate,
  });
  assert.equal(rejected.review.outcome, 'reject');

  const updated = updatedArtifactCopy({ source: wrapped.path });
  const update = convergeAgainst({
    stateDir,
    artifactSha256: wrapped.artifactSha256,
    path: updated,
  });
  assert.equal(update.review.outcome, 'update');
  assert.equal(update.review.target?.skillId, wrapped.descriptor.id);

  const overlapping = overlappingArtifactCopy({ source: wrapped.path });
  const merge = convergeAgainst({
    stateDir,
    artifactSha256: wrapped.artifactSha256,
    path: overlapping,
  });
  assert.equal(merge.review.outcome, 'merge');
  assert.equal(merge.review.vocabularyCollision.skillId, false);
  assert.ok(merge.review.vocabularyCollision.summaryTokens.includes('alpha'));
  assert.ok(readFileSync(join(merge.directory, 'diff.patch'), 'utf8').includes('instructions.md'));

  for (const review of [rejected.review, update.review, merge.review]) {
    assert.equal(
      ['create', 'update', 'merge', 'reject'].filter(outcome => outcome === review.outcome).length,
      1
    );
  }
});

test('converge ignores unapproved distilled baselines and represents binary deletion explicitly', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });

  const unapproved = copyWrappedArtifact({ source: wrapped.path, label: 'untrusted' });
  writeFileSync(join(unapproved, 'instructions.md'), '# hidden unreviewed instructions\n');
  const hidden = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    comparisons: [{ path: unapproved, state: 'prior-distilled' }],
    now: NOW,
  });
  assert.equal(hidden.review.outcome, 'update');
  assert.equal(hidden.review.target?.skillId, wrapped.descriptor.id);
  assert.ok(readFileSync(join(hidden.directory, 'diff.patch'), 'utf8').includes('instructions.md'));

  const binaryBase = copyWrappedArtifact({ source: wrapped.path, label: 'binary-base' });
  writeFileSync(join(binaryBase, 'asset.bin'), Buffer.from([0xff, 0x00, 0xfe, 0x01]));
  const binary = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    comparisons: [{ path: binaryBase, state: 'prior-distilled' }],
    approvalStorePath: approvedComparisonStore(binaryBase),
    now: NOW,
  });
  const diff = readFileSync(join(binary.directory, 'diff.patch'), 'utf8');
  assert.ok(diff.includes('Binary files a/asset.bin and /dev/null differ'));
});

test('converge review diff represents executable-bit changes', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  const executableBase = copyWrappedArtifact({ source: wrapped.path, label: 'mode-base' });
  chmodSync(join(executableBase, 'instructions.md'), 0o755);
  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    comparisons: [{ path: executableBase, state: 'prior-distilled' }],
    approvalStorePath: approvedComparisonStore(executableBase),
    now: NOW,
  });
  const diff = readFileSync(join(converged.directory, 'diff.patch'), 'utf8');
  assert.match(diff, /old mode 100755/u);
  assert.match(diff, /new mode 100644/u);
  assert.doesNotMatch(diff, /^[+-]# /mu);
});

test('converge review diff marks a missing final newline explicitly', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  const newlineBase = copyWrappedArtifact({ source: wrapped.path, label: 'newline-base' });
  const catalogPath = join(newlineBase, 'skills.catalog.json');
  const catalog = readFileSync(catalogPath);
  assert.equal(catalog.at(-1), 0x0a);
  writeFileSync(catalogPath, catalog.subarray(0, catalog.length - 1));
  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    comparisons: [{ path: newlineBase, state: 'prior-distilled' }],
    approvalStorePath: approvedComparisonStore(newlineBase),
    now: NOW,
  });
  const diff = readFileSync(join(converged.directory, 'diff.patch'), 'utf8');
  assert.ok(diff.includes('\\ No newline at end of file'));
});

test('comparison artifact locators are deduplicated before tree reads', () => {
  assert.deepEqual(
    dedupeDistillComparisons([
      { path: '/artifact', state: 'active' },
      { path: '/other', state: 'dormant' },
      { path: '/artifact', state: 'active' },
    ]),
    [
      { path: '/artifact', state: 'active' },
      { path: '/other', state: 'dormant' },
    ]
  );
});

function distilledPlugin(input: { path: string; treeHash: string }): ResolutionPlugin {
  return {
    ref: '@distilled/test-skill',
    version: '0.1.0',
    origin: { type: 'distilled', path: input.path, treeHash: input.treeHash },
    implements: [{ slot: 'skills.catalog', semver: '^1' }],
  };
}

test('converge verifies pinned curated baselines and distrusts self-labels', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  const selfLabelled = copyWrappedArtifact({ source: wrapped.path, label: 'self-curated' });
  rewriteCatalogLifecycle({ path: selfLabelled, status: 'curated' });
  const unpinned = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    comparisons: [{ path: selfLabelled, state: 'active' }],
    now: NOW,
  });
  assert.equal(unpinned.review.target?.artifactSha256, hashPluginTree(selfLabelled).treeHash);
  assert.equal(unpinned.review.baseline, null);

  const pinnedArtifact = copyWrappedArtifact({ source: wrapped.path, label: 'pinned-curated' });
  rewriteCatalogLifecycle({ path: pinnedArtifact, status: 'curated' });
  const pinnedHash = hashPluginTree(pinnedArtifact).treeHash;
  const trusted = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    comparisons: [{ path: pinnedArtifact, state: 'active', expectedTreeHash: pinnedHash }],
    now: NOW,
  });
  assert.equal(trusted.review.baseline?.artifactSha256, pinnedHash);

  writeFileSync(join(pinnedArtifact, 'instructions.md'), '# tampered after setup\n');
  assert.throws(
    () =>
      runDistillConverge({
        artifactSha256: wrapped.artifactSha256,
        stateDir,
        comparisons: [{ path: pinnedArtifact, state: 'active', expectedTreeHash: pinnedHash }],
        now: NOW,
      }),
    /skills\.distill_comparison_invalid/u
  );
});

test('converge uses the newest prior approved version as the patch baseline', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  const older = copyWrappedArtifact({ source: wrapped.path, label: 'version-older' });
  const prior = copyWrappedArtifact({ source: wrapped.path, label: 'version-prior' });
  const future = copyWrappedArtifact({ source: wrapped.path, label: 'version-future' });
  rewriteCatalogVersion({ path: older, version: '0.0.9' });
  rewriteCatalogVersion({ path: prior, version: '0.0.10' });
  rewriteCatalogVersion({ path: future, version: '0.2.0' });
  const olderHash = hashPluginTree(older).treeHash;
  const priorHash = hashPluginTree(prior).treeHash;
  const futureHash = hashPluginTree(future).treeHash;
  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    approvalStorePath: approvalStoreForHashes({
      label: 'versioned',
      hashes: [olderHash, priorHash, futureHash],
    }),
    comparisons: [
      { path: older, state: 'prior-distilled' },
      { path: future, state: 'prior-distilled' },
      { path: prior, state: 'prior-distilled' },
    ],
    now: NOW,
  });
  assert.equal(converged.review.baseline?.artifactSha256, priorHash);
});

test('converge prefers an approved same-skill baseline for the review diff', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });

  const older = join(tmpDir('bro69-approved-base-'), 'artifact');
  const newer = join(tmpDir('bro69-unapproved-tip-'), 'artifact');
  cpSync(wrapped.path, older, { recursive: true });
  cpSync(wrapped.path, newer, { recursive: true });
  writeFileSync(join(older, 'instructions.md'), '# older approved instructions\n');
  writeFileSync(join(newer, 'instructions.md'), '# newer unapproved instructions\n');
  chmodSync(join(older, 'instructions.md'), 0o644);
  chmodSync(join(newer, 'instructions.md'), 0o644);
  const olderHash = hashPluginTree(older).treeHash;
  const approvalStorePath = join(tmpDir('bro69-converge-approvals-'), 'approved-distilled.json');
  writeFileSync(
    approvalStorePath,
    `${JSON.stringify({
      schema: APPROVED_DISTILLED_SCHEMA,
      approvals: {
        [olderHash]: { approvedAt: NOW, approvedBy: 'operator-test', source: 'distill:test' },
      },
    })}\n`
  );

  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    approvalStorePath,
    comparisons: [
      { path: newer, state: 'prior-distilled' },
      { path: older, state: 'prior-distilled' },
    ],
    now: NOW,
  });
  assert.equal(converged.review.target?.artifactSha256, olderHash);
  assert.equal(converged.review.baseline?.artifactSha256, olderHash);
  const diff = readFileSync(join(converged.directory, 'diff.patch'), 'utf8');
  assert.match(diff, /-# older approved instructions/u);
  assert.doesNotMatch(diff, /-# newer unapproved instructions/u);
});

test('converge names a patch baseline separately from an unapproved collision target', () => {
  const { stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({ candidateId: candidate.id, stateDir, now: NOW });
  const left = join(tmpDir('bro69-left-target-'), 'artifact');
  const right = join(tmpDir('bro69-right-target-'), 'artifact');
  cpSync(wrapped.path, left, { recursive: true });
  cpSync(wrapped.path, right, { recursive: true });
  writeFileSync(join(left, 'instructions.md'), '# left prior instructions\n');
  writeFileSync(join(right, 'instructions.md'), '# right prior instructions\n');
  const leftHash = hashPluginTree(left).treeHash;
  const rightHash = hashPluginTree(right).treeHash;
  const [unapproved, approved] = [
    { path: left, hash: leftHash },
    { path: right, hash: rightHash },
  ].sort((leftRow, rightRow) => comparePathBytes(leftRow.hash, rightRow.hash));
  const approvalStorePath = join(
    tmpDir('bro69-split-baseline-approvals-'),
    'approved-distilled.json'
  );
  writeFileSync(
    approvalStorePath,
    `${JSON.stringify({
      schema: APPROVED_DISTILLED_SCHEMA,
      approvals: {
        [approved.hash]: { approvedAt: NOW, approvedBy: 'operator-test', source: 'distill:test' },
      },
    })}\n`
  );

  const converged = runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    approvalStorePath,
    comparisons: [
      { path: unapproved.path, state: 'prior-distilled' },
      { path: approved.path, state: 'prior-distilled' },
    ],
    now: NOW,
  });
  assert.equal(converged.review.target?.artifactSha256, unapproved.hash);
  assert.equal(converged.review.baseline?.artifactSha256, approved.hash);
  assert.notEqual(
    converged.review.target?.artifactSha256,
    converged.review.baseline?.artifactSha256
  );
});

function resolveDistilledSkill(input: {
  path: string;
  treeHash: string;
  approvalStorePath: string;
}): ReturnType<typeof resolveBroLock> {
  return resolveBroLock(
    {
      coreVersion: 'test',
      generatedAt: NOW,
      plugins: [distilledPlugin(input)],
    },
    { approvalStorePath: input.approvalStorePath }
  );
}

function projectedSkillRows(lockResult: ReturnType<typeof resolveBroLock>) {
  const projection = skillIndexProjectionFromLock(lockResult.lock);
  assert.equal(projection.ok, true);
  if (!projection.ok) throw new Error('projection unexpectedly failed');
  return projection.projection.skills;
}

function assertQuarantinedRow(input: {
  rows: ReturnType<typeof projectedSkillRows>;
  artifactSha256: string;
}): void {
  assert.equal(input.rows[0]?.state, 'dormant');
  assert.deepEqual(input.rows[0]?.dormantReasons, [
    { code: 'artifact_quarantined', artifactSha256: input.artifactSha256 },
  ]);
}

function mutateOneByte(input: { path: string }): void {
  writeFileSync(input.path, `${readFileSync(input.path, 'utf8')}one byte\n`, 'utf8');
  chmodSync(input.path, 0o644);
}

test('exact-hash approval transitions quarantine and a one-byte change re-quarantines', () => {
  const { root, stateDir, candidate } = pipelineFixture();
  runDistillDocument(candidate.id, { stateDir, now: NOW });
  const wrapped = runDistillWrap({
    candidateId: candidate.id,
    stateDir,
    now: '2026-01-30T12:30:00.000Z',
  });
  runDistillConverge({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    now: '2026-01-30T12:45:00.000Z',
  });
  const approvalStorePath = join(root, 'approved-distilled.json');

  const resolve = (treeHash: string) =>
    resolveDistilledSkill({ path: wrapped.path, treeHash, approvalStorePath });

  const before = resolve(wrapped.artifactSha256);
  assert.equal(
    before.diagnostics.some(row => row.code === 'trust.distilled_quarantined'),
    true
  );
  assertQuarantinedRow({
    rows: projectedSkillRows(before),
    artifactSha256: wrapped.artifactSha256,
  });

  const approval = writeDistilledApproval({
    artifactSha256: wrapped.artifactSha256,
    stateDir,
    approvalStorePath,
    approvedBy: 'operator-test',
    approvedAt: NOW,
  });
  assert.equal(approval.path, approvalStorePath);
  assert.equal(statSync(approvalStorePath).mode & 0o777, 0o600);
  const store = readApprovedDistilledStore(approvalStorePath);
  assert.equal(store?.schema, APPROVED_DISTILLED_SCHEMA);
  assert.equal(store?.approvals[wrapped.artifactSha256]?.approvedBy, 'operator-test');

  const after = resolve(wrapped.artifactSha256);
  assert.equal(projectedSkillRows(after)[0]?.state, 'active');

  const instructionPath = join(wrapped.path, 'instructions.md');
  mutateOneByte({ path: instructionPath });
  const changedHash = hashPluginTree(wrapped.path).treeHash;
  assert.notEqual(changedHash, wrapped.artifactSha256);
  const changed = resolve(changedHash);
  assertQuarantinedRow({ rows: projectedSkillRows(changed), artifactSha256: changedHash });
});
