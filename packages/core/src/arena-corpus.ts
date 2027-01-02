/** arena-corpus — the frozen corpus layout consumed by the executor.
 *
 *  BRO-70 freezes the corpus as an artifact but deliberately leaves detailed
 *  corpus selection/metric semantics to BRO-20. Execution still needs one
 *  machine-readable binding from task identity to pinned revision, exact
 *  prompt/criteria bytes, verification mode, and the repository carrying the
 *  pinned object. This schema 1 layout is that narrow binding: it adds no
 *  metric meaning and cannot redefine BRO-20 rows. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { isArenaArtifactRelativePath } from './arena-adapter.ts';
import { isRealDirectoryKind } from './arena-bundle.ts';
import {
  ARENA_TASK_CRITERIA_FILE,
  ARENA_TASK_MAX_BYTES,
  ARENA_TASK_PROMPT_FILE,
} from './arena-isolation.ts';
import {
  type ArenaExperimentManifest,
  type ArenaIssue,
  canonicalRfc8785Json,
  isArenaSlug,
} from './arena-manifest.ts';
import type { ArenaRepetitionTask } from './arena-repetition.ts';
import {
  arenaTextSchema,
  duplicateArenaValues,
  readArenaJsonFile,
  sortedArenaWireIssues,
  zodArenaIssues,
} from './arena-wire.ts';
import { ioLstatKind, ioReadDirRawBounded, ioReadRegularFileBytes } from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const ARENA_CORPUS_FILE = 'arena-corpus.json';
export const ARENA_CORPUS_MAX_BYTES = 1024 * 1024;

export type ArenaCorpusErrorCode = 'arena.corpus_invalid';

export class ArenaCorpusError extends Error {
  readonly code: ArenaCorpusErrorCode;
  readonly issues: readonly ArenaIssue[];

  constructor(code: ArenaCorpusErrorCode, message: string, issues: readonly ArenaIssue[]) {
    super(message);
    this.name = 'ArenaCorpusError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

function issue(path: string, message: string): ArenaIssue {
  return { path, message };
}

function invalid(issues: readonly ArenaIssue[]): never {
  const first = sortedArenaWireIssues(issues).at(0);
  throw new ArenaCorpusError(
    'arena.corpus_invalid',
    `arena corpus is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    sortedArenaWireIssues(issues)
  );
}

function isFullCommitSha(value: string): boolean {
  const hex = new Set('0123456789abcdef');
  return [40, 64].includes(value.length) && [...value].every(character => hex.has(character));
}

const artifactRelativePathSchema = z
  .string()
  .refine(isArenaArtifactRelativePath, 'must be a corpus-relative POSIX path without dot segments');
const slugSchema = z
  .string()
  .refine(isArenaSlug, 'must be lowercase letters, digits, and hyphens, starting alphanumeric');

const deterministicVerificationSchema = z.strictObject({
  mode: z.literal('deterministic'),
  verifierId: slugSchema,
});
const judgeVerificationSchema = z.strictObject({ mode: z.literal('judge') });

/** Executor corpus schema 1. `package` names a directory containing exactly
 *  the runner-owned filenames `prompt.md` and `criteria.json`; `repository`
 *  names a git repository inside the frozen corpus artifact. Paths are
 *  artifact-relative POSIX spellings, never host paths. */
export const arenaCorpusSchema = z.strictObject({
  schemaVersion: z.literal(1),
  repository: artifactRelativePathSchema,
  tasks: z
    .array(
      z.strictObject({
        taskId: arenaTextSchema,
        revision: z.string().refine(isFullCommitSha, 'must be a pinned full lowercase commit SHA'),
        package: artifactRelativePathSchema,
        verification: z.discriminatedUnion('mode', [
          deterministicVerificationSchema,
          judgeVerificationSchema,
        ]),
      })
    )
    .min(1),
});

export type ArenaCorpus = z.output<typeof arenaCorpusSchema>;
export type ArenaCorpusVerification = z.output<
  typeof deterministicVerificationSchema | typeof judgeVerificationSchema
>;

export interface ArenaCorpusTask extends ArenaRepetitionTask {
  packagePath: string;
  prompt: Buffer;
  criteria: Buffer;
  verification: ArenaCorpusVerification;
}

export interface ArenaExecutorCorpus {
  root: string;
  repositoryDir: string;
  tasks: ArenaCorpusTask[];
}

function duplicateTaskPins(rows: readonly { taskId: string; revision: string }[]): string[] {
  const keys = rows.map(row => `${row.taskId}\0${row.revision}`);
  const displays = new Map(
    rows.map(row => [`${row.taskId}\0${row.revision}`, `${row.taskId}@${row.revision}`])
  );
  return duplicateArenaValues(keys)
    .map(key => displays.get(key) ?? key)
    .sort(comparePathBytes);
}

function corpusCrossIssues(corpus: ArenaCorpus, manifest: ArenaExperimentManifest): ArenaIssue[] {
  const verifierIds = new Set(manifest.verifiers.map(row => row.id));
  return sortedArenaWireIssues([
    ...duplicateTaskPins(corpus.tasks).map(id => issue('tasks', `duplicate pinned task ${id}`)),
    ...corpus.tasks.flatMap((row, index) =>
      row.verification.mode === 'deterministic' && !verifierIds.has(row.verification.verifierId)
        ? [issue(`tasks.${index}.verification.verifierId`, 'must name a frozen manifest verifier')]
        : []
    ),
  ]);
}

/** Hash the exact two-file task package as one semantic object. Hashing file
 *  digests inside RFC 8785 data avoids concatenation ambiguity and makes the
 *  run-id binding independent of incidental corpus paths. */
export function arenaTaskPackageSha256(input: { prompt: Buffer; criteria: Buffer }): string {
  const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
  return createHash('sha256')
    .update(
      canonicalRfc8785Json({
        shape: 'arena-task-package-v1',
        promptSha256: digest(input.prompt),
        criteriaSha256: digest(input.criteria),
      }),
      'utf8'
    )
    .digest('hex');
}

function corpusPath(input: { root: string; relative: string }): string {
  return join(input.root, ...input.relative.split('/'));
}

function readPackageFile(input: {
  corpusRoot: string;
  packagePath: string;
  name: string;
  taskIndex: number;
}): Buffer {
  const path = join(
    corpusPath({ root: input.corpusRoot, relative: input.packagePath }),
    input.name
  );
  try {
    return ioReadRegularFileBytes(path, { maxBytes: ARENA_TASK_MAX_BYTES }).bytes;
  } catch (error) {
    invalid([
      issue(
        `tasks.${input.taskIndex}.package.${input.name}`,
        `must be a readable bounded regular file: ${(error as Error).message}`
      ),
    ]);
  }
}

const TASK_PACKAGE_NAMES = [
  Buffer.from(ARENA_TASK_CRITERIA_FILE),
  Buffer.from(ARENA_TASK_PROMPT_FILE),
].sort((left, right) => Buffer.compare(left, right));

interface TaskPackageDirectoryRows {
  entries: { name: Buffer; isFile(): boolean }[];
  overflowed: boolean;
}

function packageIssue(taskIndex: number, message: string): ArenaIssue {
  return issue(`tasks.${taskIndex}.package`, message);
}

function assertPackageDirectoryKind(path: string, taskIndex: number): void {
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(path);
  } catch (error) {
    invalid([
      packageIssue(taskIndex, `must be a readable corpus directory: ${(error as Error).message}`),
    ]);
  }
  if (!kind.directory || kind.symbolicLink) {
    invalid([packageIssue(taskIndex, 'must be a real directory inside the corpus')]);
  }
}

function readPackageDirectoryRows(path: string, taskIndex: number): TaskPackageDirectoryRows {
  try {
    return ioReadDirRawBounded(path, 3);
  } catch (error) {
    invalid([
      packageIssue(taskIndex, `must be a readable real directory: ${(error as Error).message}`),
    ]);
  }
}

function packageNamesMatch(actual: readonly Buffer[]): boolean {
  return [
    actual.length === TASK_PACKAGE_NAMES.length,
    Buffer.compare(actual[0] ?? Buffer.alloc(0), TASK_PACKAGE_NAMES[0] ?? Buffer.alloc(0)) === 0,
    Buffer.compare(actual[1] ?? Buffer.alloc(0), TASK_PACKAGE_NAMES[1] ?? Buffer.alloc(0)) === 0,
  ].every(Boolean);
}

function exactPackageEntries(rows: TaskPackageDirectoryRows): boolean {
  const actual = rows.entries
    .map(row => row.name)
    .sort((left, right) => Buffer.compare(left, right));
  return [
    !rows.overflowed,
    packageNamesMatch(actual),
    rows.entries.every(row => row.isFile()),
  ].every(Boolean);
}

function assertExactTaskPackage(input: {
  corpusRoot: string;
  packagePath: string;
  taskIndex: number;
}): void {
  const path = corpusPath({ root: input.corpusRoot, relative: input.packagePath });
  assertPackageDirectoryKind(path, input.taskIndex);
  const rows = readPackageDirectoryRows(path, input.taskIndex);
  if (!exactPackageEntries(rows)) {
    invalid([
      packageIssue(
        input.taskIndex,
        `must contain exactly the regular files ${ARENA_TASK_CRITERIA_FILE} and ${ARENA_TASK_PROMPT_FILE}`
      ),
    ]);
  }
}

function materializeTask(input: {
  corpusRoot: string;
  row: ArenaCorpus['tasks'][number];
  index: number;
}): ArenaCorpusTask {
  assertExactTaskPackage({
    corpusRoot: input.corpusRoot,
    packagePath: input.row.package,
    taskIndex: input.index,
  });
  const prompt = readPackageFile({
    corpusRoot: input.corpusRoot,
    packagePath: input.row.package,
    name: ARENA_TASK_PROMPT_FILE,
    taskIndex: input.index,
  });
  const criteria = readPackageFile({
    corpusRoot: input.corpusRoot,
    packagePath: input.row.package,
    name: ARENA_TASK_CRITERIA_FILE,
    taskIndex: input.index,
  });
  return {
    taskId: input.row.taskId,
    revision: input.row.revision,
    taskSha256: arenaTaskPackageSha256({ prompt, criteria }),
    packagePath: corpusPath({ root: input.corpusRoot, relative: input.row.package }),
    prompt,
    criteria,
    verification: input.row.verification,
  };
}

function assertRealCorpusDirectory(input: { path: string; pathLabel: string }): void {
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(input.path);
  } catch (error) {
    invalid([
      issue(input.pathLabel, `must be a readable corpus directory: ${(error as Error).message}`),
    ]);
  }
  if (!isRealDirectoryKind(kind)) {
    invalid([issue(input.pathLabel, 'must be a real directory inside the frozen corpus artifact')]);
  }
}

function pathKindOrNull(input: { path: string }): ReturnType<typeof ioLstatKind> | null {
  try {
    return ioLstatKind(input.path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    invalid([
      issue(input.path, `must be a readable corpus control path: ${(error as Error).message}`),
    ]);
  }
}

function assertSelfContainedGitRepository(input: { repositoryDir: string }): void {
  const gitDir = join(input.repositoryDir, '.git');
  assertRealCorpusDirectory({ path: gitDir, pathLabel: 'repository/.git' });
  if (pathKindOrNull({ path: join(gitDir, 'commondir') }) !== null) {
    invalid([issue('repository/.git/commondir', 'linked worktree gitdirs are not self-contained')]);
  }
  const objectsDir = join(gitDir, 'objects');
  assertRealCorpusDirectory({ path: objectsDir, pathLabel: 'repository/.git/objects' });
  const infoDir = join(objectsDir, 'info');
  const infoKind = pathKindOrNull({ path: infoDir });
  if (infoKind !== null && !isRealDirectoryKind(infoKind)) {
    invalid([issue('repository/.git/objects/info', 'must be a real directory when present')]);
  }
  if (pathKindOrNull({ path: join(infoDir, 'alternates') }) !== null) {
    invalid([
      issue(
        'repository/.git/objects/info/alternates',
        'object alternates make the frozen corpus depend on objects outside the artifact'
      ),
    ]);
  }
}

function assertRepository(input: { root: string; relative: string }): string {
  const repositoryDir = corpusPath(input);
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(repositoryDir);
  } catch (error) {
    invalid([
      issue('repository', `must be a readable corpus directory: ${(error as Error).message}`),
    ]);
  }
  if (!kind.directory || kind.symbolicLink) {
    invalid([issue('repository', 'must be a real directory inside the frozen corpus artifact')]);
  }
  assertSelfContainedGitRepository({ repositoryDir });
  return repositoryDir;
}

/** Read, validate, and materialize exact task bytes from the immutable
 *  corpus tree. The frozen bundle hash has already authenticated these bytes;
 *  this boundary establishes their executable meaning and never falls back to
 *  mutable operator checkouts. */
export function readArenaExecutorCorpus(input: {
  corpusRoot: string;
  manifest: ArenaExperimentManifest;
}): ArenaExecutorCorpus {
  const value = readArenaJsonFile({
    path: join(input.corpusRoot, ARENA_CORPUS_FILE),
    maxBytes: ARENA_CORPUS_MAX_BYTES,
    makeIssue: issue,
    invalid,
  });
  const parsed = arenaCorpusSchema.safeParse(value);
  if (!parsed.success) invalid(zodArenaIssues(parsed.error, issue));
  const cross = corpusCrossIssues(parsed.data, input.manifest);
  if (cross.length > 0) invalid(cross);
  return {
    root: input.corpusRoot,
    repositoryDir: assertRepository({ root: input.corpusRoot, relative: parsed.data.repository }),
    tasks: parsed.data.tasks.map((row, index) =>
      materializeTask({ corpusRoot: input.corpusRoot, row, index })
    ),
  };
}
