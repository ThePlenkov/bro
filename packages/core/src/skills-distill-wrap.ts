/** Stage 3 wrap: validate a reviewed draft, stage it content-addressed, and
 *  quarantine the exact artifact tree without activating or configuring it. */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  ioEnsurePrivateDirectory,
  ioReadRegularFileBytes,
  ioPathKind,
  ioRemoveArtifactTree,
  ioRename,
  ioWriteArtifactBytes,
} from './io.ts';
import { readDraft, type DistillStageOptions, type DraftInput } from './skills-distill-document.ts';
import {
  canonicalRecord,
  DISTILL_ARTIFACT_PROVENANCE_SCHEMA,
  DISTILL_GENERATOR_VERSION,
  distillRoot,
  ensureDistillDirs,
  fail,
  isObject,
  keysExactly,
  nonEmptyStringValue,
  own,
  SHA256_HEX,
  sha256Bytes,
  sha256HexValue,
  stringArray,
} from './skills-distill-shared.ts';
import { validRfc3339Timestamp } from './skills-telemetry.ts';
import { SKILL_CATALOG_SCHEMA, type SkillDescriptor } from './skills-lifecycle.ts';
import {
  comparePathBytes,
  hashPluginTree,
  treeHashOf,
  type ManifestEntry,
} from './tree-manifest.ts';

function fileManifestEntry(input: { path: string; content: Buffer }): ManifestEntry {
  return { path: input.path, sha256: sha256Bytes(input.content), mode: '644' };
}

function memoryTreeHash(files: Record<string, Buffer>): string {
  const entries = Object.entries(files).map(([path, content]) =>
    fileManifestEntry({ path, content })
  );
  return treeHashOf(entries);
}

export interface DistillArtifactProvenance {
  schema: typeof DISTILL_ARTIFACT_PROVENANCE_SCHEMA;
  candidateId: string;
  evidenceRefs: string[];
  generationInputs: { draftInputs: Record<string, string> };
  generatorVersion: string;
  createdAt: string;
  trustTier: 'distilled';
}

function validDraftInputEntries(value: unknown): boolean {
  if (!isObject(value)) return false;
  const entries = Object.entries(value);
  return [
    entries.length > 0,
    entries.every(([path, sha256]) =>
      [path !== '', typeof sha256 === 'string', SHA256_HEX.test(String(sha256))].every(Boolean)
    ),
  ].every(Boolean);
}

function validGenerationInputs(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (!keysExactly(value, ['draftInputs'])) return false;
  return validDraftInputEntries(own(value, 'draftInputs'));
}

export function validArtifactProvenance(value: unknown): value is DistillArtifactProvenance {
  if (!isObject(value)) return false;
  const keys = [
    'schema',
    'candidateId',
    'evidenceRefs',
    'generationInputs',
    'generatorVersion',
    'createdAt',
    'trustTier',
  ];
  if (!keysExactly(value, keys)) return false;
  return [
    own(value, 'schema') === DISTILL_ARTIFACT_PROVENANCE_SCHEMA,
    sha256HexValue(own(value, 'candidateId')),
    stringArray(own(value, 'evidenceRefs')),
    validGenerationInputs(own(value, 'generationInputs')),
    nonEmptyStringValue(own(value, 'generatorVersion')),
    validRfc3339Timestamp(own(value, 'createdAt')),
    own(value, 'trustTier') === 'distilled',
  ].every(Boolean);
}

interface ArtifactBuildInput {
  draft: DraftInput;
  candidateId: string;
  createdAt: string;
}

function artifactProvenance(build: ArtifactBuildInput) {
  const input = build.draft;
  const draftInputs: Record<string, string> = {
    'descriptor.json': sha256Bytes(
      ioReadRegularFileBytes(join(input.directory, 'descriptor.json')).bytes
    ),
    'draft.provenance.json': sha256Bytes(
      ioReadRegularFileBytes(join(input.directory, 'draft.provenance.json')).bytes
    ),
  };
  draftInputs[input.descriptor.instructions] = sha256Bytes(input.instructions);
  return {
    schema: DISTILL_ARTIFACT_PROVENANCE_SCHEMA,
    candidateId: build.candidateId,
    evidenceRefs: own(input.provenance, 'evidenceRefs'),
    generationInputs: { draftInputs },
    generatorVersion: DISTILL_GENERATOR_VERSION,
    createdAt: build.createdAt,
    trustTier: 'distilled' as const,
  };
}

function artifactFiles(build: ArtifactBuildInput): Record<string, Buffer> {
  const input = build.draft;
  const catalog = canonicalRecord({ schema: SKILL_CATALOG_SCHEMA, skills: [input.descriptor] });
  const base: Record<string, Buffer> = {
    'skills.catalog.json': Buffer.from(catalog, 'utf8'),
    [input.descriptor.instructions]: input.instructions,
  };
  const provenanceWithoutFiles = artifactProvenance(build);
  return {
    ...base,
    'provenance.json': Buffer.from(canonicalRecord(provenanceWithoutFiles), 'utf8'),
  };
}

interface ArtifactWriteInput {
  root: string;
  files: Record<string, Buffer>;
  expectedHash: string;
}

function writeArtifactTree(write: ArtifactWriteInput): string {
  const root = write.root;
  const expectedHash = write.expectedHash;
  const temporary = join(root, 'tmp', `wrap-${process.pid}-${randomBytes(6).toString('hex')}`);
  ioEnsurePrivateDirectory(join(root, 'tmp'));
  ioEnsurePrivateDirectory(temporary);
  try {
    for (const [path, content] of Object.entries(write.files).sort(([left], [right]) =>
      comparePathBytes(left, right)
    )) {
      ioWriteArtifactBytes(join(temporary, ...path.split('/')), content, 0o644);
    }
    const actual = hashPluginTree(temporary).treeHash;
    if (actual !== expectedHash) {
      fail(
        'skills.distill_wrap_failed',
        'staged artifact hash differed from the in-memory canonical hash'
      );
    }
    const target = join(root, 'quarantine', expectedHash);
    const existing = ioPathKind(target);
    if (existing === 'directory') {
      if (hashPluginTree(target).treeHash !== expectedHash) {
        fail('skills.distill_hash_collision', 'quarantine path exists with different content');
      }
    } else if (existing === null) {
      ioRename(temporary, target);
    } else {
      fail('skills.distill_wrap_failed', 'quarantine target exists and is not a directory');
    }
    return target;
  } finally {
    ioRemoveArtifactTree(temporary);
  }
}

export interface WrappedDistilledArtifact {
  artifactSha256: string;
  path: string;
  descriptor: SkillDescriptor;
}

/** Stage 3: validate one draft and write an installable local catalog
 *  contribution below quarantine/<exact-tree-hash>/. It does not mutate config
 *  and does not activate the artifact. */
export interface DistillWrapInvocation extends DistillStageOptions {
  candidateId: string;
}

export function runDistillWrap(invocation: DistillWrapInvocation): WrappedDistilledArtifact {
  const root = distillRoot(invocation.stateDir);
  ensureDistillDirs(root, ['quarantine']);
  const input = readDraft({ root, candidateId: invocation.candidateId });
  const createdAt = invocation.now ?? new Date().toISOString();
  if (!validRfc3339Timestamp(createdAt))
    fail('skills.distill_invalid_clock', 'now must be RFC 3339');
  const files = artifactFiles({ draft: input, candidateId: invocation.candidateId, createdAt });
  const artifactSha256 = memoryTreeHash(files);
  const path = writeArtifactTree({ root, files, expectedHash: artifactSha256 });
  return { artifactSha256, path, descriptor: input.descriptor };
}
