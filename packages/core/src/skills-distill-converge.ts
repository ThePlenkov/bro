/** Stage 4 converge: compare a quarantined exact artifact with trusted local
 *  baselines, choose one outcome, and write review evidence. */
import { join } from 'node:path';
import {
  ioEnsurePrivateDirectory,
  ioReadDirRaw,
  ioReadRegularFileBytes,
  ioWritePrivateTextAtomic,
} from './io.ts';
import {
  approvalPathForState,
  readApprovedDistilledStore,
} from './skills-distill-approval-store.ts';
import type { DistillStageOptions } from './skills-distill-document.ts';
import type { DistillConvergeOutcome, DistillReview } from './skills-distill-review.ts';
import {
  byteSorted,
  canonicalRecord,
  distillRoot,
  DISTILL_REVIEW_SCHEMA,
  fail,
  SHA256_HEX,
  UTF8,
} from './skills-distill-shared.ts';
import { type DistillArtifactProvenance, validArtifactProvenance } from './skills-distill-wrap.ts';
import { parseSkillCatalogBytes, type SkillDescriptor } from './skills-lifecycle.ts';
import { validRfc3339Timestamp } from './skills-telemetry.ts';
import { comparePathBytes, hashPluginTree } from './tree-manifest.ts';

export interface DistillComparisonArtifact {
  path: string;
  state: 'active' | 'dormant' | 'prior-distilled';
}

interface ArtifactRecord {
  path: string;
  state: 'active' | 'dormant' | 'prior-distilled' | 'new';
  trustedBaseline: boolean;
  treeHash: string;
  descriptor: SkillDescriptor;
  files: Map<string, Buffer>;
}

interface RootedArtifactPaths {
  root: string;
  paths: string[];
}

function filePath(input: { root: string; path: string }): string {
  return join(input.root, ...input.path.split('/'));
}

function readArtifactFiles(input: RootedArtifactPaths): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const path of byteSorted(input.paths))
    files.set(path, ioReadRegularFileBytes(filePath({ root: input.root, path })).bytes);
  return files;
}

function provenanceFromFiles(files: Map<string, Buffer>): DistillArtifactProvenance | null {
  const bytes = files.get('provenance.json');
  if (bytes === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(UTF8.decode(bytes));
    return validArtifactProvenance(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface ArtifactReadInput {
  path: string;
  state: ArtifactRecord['state'];
  approvedHashes?: ReadonlySet<string>;
}

function readArtifactRecords(input: ArtifactReadInput): ArtifactRecord[] | null {
  const path = input.path;
  const approvedHashes = input.approvedHashes ?? new Set<string>();
  try {
    const hashed = hashPluginTree(path);
    const catalogBytes = ioReadRegularFileBytes(join(path, 'skills.catalog.json')).bytes;
    const parsed = parseSkillCatalogBytes(catalogBytes, {
      plugin: { ref: '@distilled/local', version: '0' },
      artifactLocator: path,
      artifactTreeHash: hashed.treeHash,
    });
    if (parsed.skills.length === 0) return null;
    const files = readArtifactFiles({
      root: path,
      paths: hashed.entries.map(entry => entry.path),
    });
    if (
      parsed.skills.some(skill => skill.descriptor.lifecycle.status === 'distilled') &&
      provenanceFromFiles(files) === null
    ) {
      return null;
    }
    return parsed.skills.map(skill => ({
      path,
      state: input.state,
      trustedBaseline:
        skill.descriptor.lifecycle.status !== 'distilled' || approvedHashes.has(hashed.treeHash),
      treeHash: hashed.treeHash,
      descriptor: skill.descriptor,
      files,
    }));
  } catch {
    return null;
  }
}

function quarantineArtifactPaths(input: { root: string }): string[] {
  const dir = join(input.root, 'quarantine');
  let entries: ReturnType<typeof ioReadDirRaw>;
  try {
    entries = ioReadDirRaw(dir);
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const name = UTF8.decode(entry.name);
      if (SHA256_HEX.test(name)) paths.push(join(dir, name));
    } catch {
      // Non-UTF-8 names cannot be content-addressed artifact directories.
    }
  }
  return byteSorted(paths);
}

function artifactProvenanceRefs(record: ArtifactRecord): string[] {
  return provenanceFromFiles(record.files)?.evidenceRefs ?? [];
}

function commandNames(descriptor: SkillDescriptor): Set<string> {
  return new Set((descriptor.commands ?? []).map(command => command.name));
}

const BOILERPLATE_SUMMARY_TOKENS = new Set(['distilled', 'workflow', 'candidate']);

function summaryTokens(input: { summary: string }): Set<string> {
  return new Set(
    input.summary
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter(token => token.length >= 4 && !BOILERPLATE_SUMMARY_TOKENS.has(token))
  );
}

function intersection(left: ReadonlySet<string>, right: ReadonlySet<string>): string[] {
  return byteSorted([...left].filter(value => right.has(value)));
}

function collisionOf(next: ArtifactRecord, other: ArtifactRecord) {
  return {
    skillId: next.descriptor.id === other.descriptor.id,
    commandNames: intersection(commandNames(next.descriptor), commandNames(other.descriptor)),
    summaryTokens: intersection(
      summaryTokens({ summary: next.descriptor.summary }),
      summaryTokens({ summary: other.descriptor.summary })
    ),
  };
}

function collisionMatters(collision: ReturnType<typeof collisionOf>): boolean {
  return (
    collision.skillId || collision.commandNames.length > 0 || collision.summaryTokens.length > 0
  );
}

function chooseTarget(next: ArtifactRecord, others: ArtifactRecord[]): ArtifactRecord | null {
  const sorted = [...others].sort((left, right) => comparePathBytes(left.treeHash, right.treeHash));
  const exact = sorted.find(row => row.treeHash === next.treeHash);
  if (exact !== undefined) return exact;
  const sameId = sorted.filter(row => row.descriptor.id === next.descriptor.id);
  const collisions = sorted.filter(row => collisionMatters(collisionOf(next, row)));
  return (
    sameId.find(row => row.trustedBaseline) ??
    sameId.at(0) ??
    collisions.find(row => row.trustedBaseline) ??
    collisions.at(0) ??
    null
  );
}

function outcomeOf(next: ArtifactRecord, target: ArtifactRecord | null): DistillConvergeOutcome {
  if (target === null) return 'create';
  if (target.treeHash === next.treeHash) return 'reject';
  if (target.descriptor.id === next.descriptor.id) return 'update';
  return 'merge';
}

function splitLines(bytes: Buffer | undefined): string[] {
  if (bytes === undefined) return [];
  const lines = UTF8.decode(bytes).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

interface LinePair {
  oldLines: string[];
  newLines: string[];
}

function prefixContinues(input: { pair: LinePair; index: number }): boolean {
  const left = input.pair.oldLines;
  const right = input.pair.newLines;
  const index = input.index;
  return [index < left.length, index < right.length, left.at(index) === right.at(index)].every(
    Boolean
  );
}

function commonPrefix(pair: LinePair): number {
  let index = 0;
  while (prefixContinues({ pair, index })) index += 1;
  return index;
}

function suffixContinues(input: { pair: LinePair; prefix: number; count: number }): boolean {
  const left = input.pair.oldLines;
  const right = input.pair.newLines;
  const count = input.count;
  return [
    count < left.length - input.prefix,
    count < right.length - input.prefix,
    left.at(left.length - 1 - count) === right.at(right.length - 1 - count),
  ].every(Boolean);
}

function commonSuffix(input: { pair: LinePair; prefix: number }): number {
  let count = 0;
  while (suffixContinues({ ...input, count })) count += 1;
  return count;
}

function hunkLines(pair: LinePair): string[] {
  const prefix = commonPrefix(pair);
  const suffix = commonSuffix({ pair, prefix });
  const oldLines = pair.oldLines;
  const newLines = pair.newLines;
  const lines = [
    ...oldLines.slice(0, prefix).map(line => ` ${line}`),
    ...oldLines.slice(prefix, oldLines.length - suffix).map(line => `-${line}`),
    ...newLines.slice(prefix, newLines.length - suffix).map(line => `+${line}`),
    ...oldLines.slice(oldLines.length - suffix).map(line => ` ${line}`),
  ];
  const oldStart = oldLines.length === 0 ? 0 : 1;
  const newStart = newLines.length === 0 ? 0 : 1;
  return [`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`, ...lines];
}

interface FileDiffInput {
  path: string;
  oldBytes: Buffer | undefined;
  newBytes: Buffer | undefined;
}

function fileDiff(input: FileDiffInput): string {
  const pair = { oldLines: splitLines(input.oldBytes), newLines: splitLines(input.newBytes) };
  const oldName = input.oldBytes === undefined ? '/dev/null' : `a/${input.path}`;
  const newName = input.newBytes === undefined ? '/dev/null' : `b/${input.path}`;
  return [`--- ${oldName}`, `+++ ${newName}`, ...hunkLines(pair), ''].join('\n');
}

function sameFileBytes(input: { left: Buffer | undefined; right: Buffer | undefined }): boolean {
  if (input.left === undefined) return false;
  if (input.right === undefined) return false;
  return input.left.equals(input.right);
}

function treeDiff(before: ArtifactRecord | null, after: ArtifactRecord): string {
  const paths = new Set([...after.files.keys(), ...(before?.files.keys() ?? [])]);
  const chunks = byteSorted([...paths]).map(path => {
    const oldBytes = before?.files.get(path);
    const newBytes = after.files.get(path);
    if (sameFileBytes({ left: oldBytes, right: newBytes })) return '';
    return fileDiff({ path, oldBytes, newBytes });
  });
  return chunks.filter(chunk => chunk !== '').join('\n');
}

interface ReviewInput {
  next: ArtifactRecord;
  target: ArtifactRecord | null;
  outcome: DistillConvergeOutcome;
  createdAt: string;
}

function reviewOf(input: ReviewInput): DistillReview {
  const next = input.next;
  const target = input.target;
  const collision =
    target === null
      ? { skillId: false, commandNames: [], summaryTokens: [] }
      : collisionOf(next, target);
  return {
    schema: DISTILL_REVIEW_SCHEMA,
    artifactSha256: next.treeHash,
    outcome: input.outcome,
    target:
      target === null
        ? null
        : { artifactSha256: target.treeHash, skillId: target.descriptor.id, state: target.state },
    evidenceRefs: artifactProvenanceRefs(next),
    vocabularyCollision: collision,
    diff: 'diff.patch',
    createdAt: input.createdAt,
  };
}

interface ComparisonLoadInput {
  root: string;
  comparisons: DistillComparisonArtifact[] | undefined;
  approvedHashes: ReadonlySet<string>;
}

function loadComparisons(load: ComparisonLoadInput): ArtifactRecord[] {
  const prior = quarantineArtifactPaths({ root: load.root }).map(path => ({
    path,
    state: 'prior-distilled' as const,
  }));
  return [...prior, ...(load.comparisons ?? [])].flatMap(row => {
    const records = readArtifactRecords({
      path: row.path,
      state: row.state,
      approvedHashes: load.approvedHashes,
    });
    if (records === null) {
      fail(
        'skills.distill_comparison_invalid',
        `comparison artifact at ${row.path} is missing or invalid`
      );
    }
    return records;
  });
}

export interface DistillConvergeOptions extends DistillStageOptions {
  artifactPath?: string;
  comparisons?: DistillComparisonArtifact[];
  approvalStorePath?: string;
}

function convergeApprovalPath(input: {
  root: string;
  options: DistillConvergeOptions;
}): string | null {
  return approvalPathForState(input.root, input.options.stateDir, input.options.approvalStorePath);
}

function readNewArtifact(input: { artifactPath: string; artifactSha256: string }): ArtifactRecord {
  const records = readArtifactRecords({ path: input.artifactPath, state: 'new' });
  const next = records?.length === 1 ? records[0] : undefined;
  if (next === undefined) {
    fail('skills.distill_artifact_invalid', 'wrapped artifact is missing, invalid, or ambiguous');
  }
  if (next.treeHash !== input.artifactSha256) {
    fail('skills.distill_artifact_invalid', 'wrapped artifact hash does not match its tree');
  }
  return next;
}

function approvedHashSet(input: { approvalPath: string | null }): ReadonlySet<string> {
  if (input.approvalPath === null) return new Set();
  return new Set(Object.keys(readApprovedDistilledStore(input.approvalPath)?.approvals ?? {}));
}

function validatedStageTime(input: { now: string | undefined }): string {
  const createdAt = input.now ?? new Date().toISOString();
  if (!validRfc3339Timestamp(createdAt))
    fail('skills.distill_invalid_clock', 'now must be RFC 3339');
  return createdAt;
}

/** Stage 4: choose exactly one convergence outcome and write an inspectable
 *  review bundle. The stage never writes approval state and never activates a
 *  skill. */
export interface DistillConvergeInvocation extends DistillConvergeOptions {
  artifactSha256: string;
}

export function runDistillConverge(invocation: DistillConvergeInvocation): {
  review: DistillReview;
  directory: string;
} {
  if (!SHA256_HEX.test(invocation.artifactSha256))
    fail('skills.distill_artifact_invalid', 'artifact hash must be sha256 hex');
  const root = distillRoot(invocation.stateDir);
  const artifactPath =
    invocation.artifactPath ?? join(root, 'quarantine', invocation.artifactSha256);
  const next = readNewArtifact({ artifactPath, artifactSha256: invocation.artifactSha256 });
  const approvedHashes = approvedHashSet({
    approvalPath: convergeApprovalPath({ root, options: invocation }),
  });
  const others = loadComparisons({
    root,
    comparisons: invocation.comparisons,
    approvedHashes,
  }).filter(row => row.path !== artifactPath);
  const target = chooseTarget(next, others);
  const outcome = outcomeOf(next, target);
  const createdAt = validatedStageTime({ now: invocation.now });
  const review = reviewOf({ next, target, outcome, createdAt });
  const directory = join(root, 'reviews', invocation.artifactSha256);
  ioEnsurePrivateDirectory(directory);
  ioWritePrivateTextAtomic({
    path: join(directory, 'review.json'),
    content: canonicalRecord(review),
  });
  ioWritePrivateTextAtomic({
    path: join(directory, 'diff.patch'),
    content: treeDiff(target, next),
  });
  return { review, directory };
}
