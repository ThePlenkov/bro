import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveBroLock, type ResolutionPlugin } from './resolution.ts';
import {
  APPROVED_DISTILLED_SCHEMA,
  readApprovedDistilledStore,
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
import { hashPluginTree } from './tree-manifest.ts';

const NOW = '2026-01-30T12:00:00.000Z';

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
  if (first.ok && second.ok) {
    assert.equal(first.event.schema, SKILL_TELEMETRY_SCHEMA);
    assert.equal(first.event.seq, 1);
    assert.equal(second.event.seq, 2);
    assert.equal(first.event.ts, NOW);
  }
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
  assert.equal(converged.review.artifactSha256, wrapped.artifactSha256);
  assert.equal(['create', 'update', 'merge', 'reject'].includes(converged.review.outcome), true);
  const diff = readFileSync(join(converged.directory, 'diff.patch'), 'utf8');
  assert.match(diff, /--- \/dev\/null/u);
  assert.match(diff, /@@ -0,0 \+1,[1-9][0-9]* @@/u);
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

function convergeAgainst(input: {
  stateDir: string;
  artifactSha256: string;
  path: string;
}): ReturnType<typeof runDistillConverge> {
  return runDistillConverge({
    artifactSha256: input.artifactSha256,
    stateDir: input.stateDir,
    comparisons: [{ path: input.path, state: 'prior-distilled' }],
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

  for (const review of [rejected.review, update.review, merge.review]) {
    assert.equal(
      ['create', 'update', 'merge', 'reject'].filter(outcome => outcome === review.outcome).length,
      1
    );
  }
});

function distilledPlugin(input: { path: string; treeHash: string }): ResolutionPlugin {
  return {
    ref: '@distilled/test-skill',
    version: '0.1.0',
    origin: { type: 'distilled', path: input.path, treeHash: input.treeHash },
    implements: [{ slot: 'skills.catalog', semver: '^1' }],
  };
}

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
  const diff = readFileSync(join(converged.directory, 'diff.patch'), 'utf8');
  assert.match(diff, /-# older approved instructions/u);
  assert.doesNotMatch(diff, /-# newer unapproved instructions/u);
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
