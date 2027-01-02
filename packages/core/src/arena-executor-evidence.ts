/** arena-executor-evidence — bounded publication of attempt sidecar evidence.
 *
 *  Raw attempt output remains inside the run root for incident analysis, but
 *  the exportable sidecar namespace is fail-closed: symlinked ancestry,
 *  malformed evidence, copy failure, or exact declared-credential exposure
 *  produces scoring diagnostics instead of propagating unsafe bytes. */
import { join } from 'node:path';
import {
  ARENA_EVENTS_FILE,
  ARENA_EVENTS_MAX_BYTES,
  ARENA_RESULT_FILE,
  ARENA_RESULT_MAX_BYTES,
  type ArenaAdapterInvocationResult,
  scanArenaBytesForSecrets,
} from './arena-adapter.ts';
import { lstatKindOrNull } from './arena-bundle.ts';
import {
  ARENA_ACTIVATION_FILE,
  ARENA_ACTIVATION_MAX_BYTES,
  type ArenaRunLayout,
  parseArenaTreatmentActivation,
} from './arena-isolation.ts';
import {
  ioCreateExclusiveDirectory,
  ioLstatKind,
  ioReadRegularFileBytes,
  ioWriteArtifactBytes,
} from './io.ts';

export interface ArenaEvidenceCopyIssue {
  readonly path: string;
  readonly message: string;
  readonly credentialExposure?: boolean;
}

export interface ArenaAdapterEvidenceCopy {
  readonly issues: readonly ArenaEvidenceCopyIssue[];
  readonly credentialExposure: boolean;
}

function realDirectoryChain(paths: readonly string[]): boolean {
  try {
    return paths.every(path => {
      const kind = ioLstatKind(path);
      return kind.directory && !kind.symbolicLink;
    });
  } catch {
    return false;
  }
}

function realDirectoryKind(input: { path: string }): boolean {
  const kind = ioLstatKind(input.path);
  return kind.directory && !kind.symbolicLink;
}

function evidenceDirectoryError(input: { path: string }): Error {
  return new Error(`evidence target ancestry is not a real directory chain: ${input.path}`);
}

function assertRealEvidenceDirectory(input: { path: string }): void {
  if (!realDirectoryKind(input)) throw evidenceDirectoryError(input);
}

function createMissingEvidenceDirectory(input: { path: string }): void {
  try {
    ioCreateExclusiveDirectory(input.path);
  } catch (error) {
    if (lstatKindOrNull(input.path) === null) throw error;
  }
}

function ensureEvidenceDirectoryChild(input: { path: string }): void {
  if (lstatKindOrNull(input.path) === null) createMissingEvidenceDirectory(input);
  assertRealEvidenceDirectory(input);
}

function ensureTargetDirectoryChain(paths: readonly string[]): void {
  const root = paths.at(0);
  if (root === undefined) throw evidenceDirectoryError({ path: '' });
  assertRealEvidenceDirectory({ path: root });
  for (const path of paths.slice(1)) ensureEvidenceDirectoryChild({ path });
}

function copyEvidenceFile(input: {
  source: string;
  target: string;
  maxBytes: number;
  ancestors: readonly string[];
  targetAncestors: readonly string[];
}): boolean {
  if (!realDirectoryChain(input.ancestors)) {
    throw new Error(`evidence source ancestry is not a real directory chain: ${input.source}`);
  }
  const kind = lstatKindOrNull(input.source);
  if (kind === null) return false;
  if (!kind.regularFile || kind.symbolicLink) {
    throw new Error(`evidence source is not a real regular file: ${input.source}`);
  }
  const bytes = ioReadRegularFileBytes(input.source, { maxBytes: input.maxBytes }).bytes;
  ensureTargetDirectoryChain(input.targetAncestors);
  ioWriteArtifactBytes(input.target, bytes, 0o644);
  return true;
}

function activationIssue(input: {
  message: string;
  credentialExposure?: boolean;
}): ArenaEvidenceCopyIssue[] {
  return [
    {
      path: 'sidecars.activation',
      message: input.message,
      credentialExposure: input.credentialExposure ?? false,
    },
  ];
}

function activationSchemaProblem(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    parseArenaTreatmentActivation(JSON.parse(text));
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

function publishActivationBytes(input: {
  layout: ArenaRunLayout;
  secrets: readonly { name: string; value: string }[];
  bytes: Buffer;
}): ArenaEvidenceCopyIssue[] {
  const exposedNames = scanArenaBytesForSecrets({ bytes: input.bytes, secrets: input.secrets });
  if (exposedNames.length > 0) {
    return activationIssue({
      message: `activation evidence exposed declared credential(s) ${exposedNames.join(', ')} and was not copied`,
      credentialExposure: true,
    });
  }
  const schemaProblem = activationSchemaProblem(input.bytes);
  if (schemaProblem !== null) {
    return activationIssue({
      message: `activation evidence is malformed and was not copied: ${schemaProblem}`,
    });
  }
  ensureTargetDirectoryChain([
    input.layout.root,
    join(input.layout.root, 'sidecars'),
    join(input.layout.root, 'sidecars', 'activation'),
  ]);
  ioWriteArtifactBytes(
    join(input.layout.root, 'sidecars', 'activation', ARENA_ACTIVATION_FILE),
    input.bytes,
    0o644
  );
  return [];
}

function copyActivationEvidence(input: {
  layout: ArenaRunLayout;
  secrets: readonly { name: string; value: string }[];
}): ArenaEvidenceCopyIssue[] {
  const source = join(input.layout.activationDir, ARENA_ACTIVATION_FILE);
  if (!realDirectoryChain([input.layout.activationDir, input.layout.root])) {
    return activationIssue({
      message:
        'activation evidence ancestry is not executor-owned real directories and was not copied',
    });
  }
  const kind = lstatKindOrNull(source);
  if (kind === null) return [];
  if (!kind.regularFile || kind.symbolicLink) {
    return activationIssue({
      message: 'activation evidence is not a real regular file and was not copied',
    });
  }
  try {
    const bytes = ioReadRegularFileBytes(source, { maxBytes: ARENA_ACTIVATION_MAX_BYTES }).bytes;
    return publishActivationBytes({ layout: input.layout, secrets: input.secrets, bytes });
  } catch (error) {
    return activationIssue({
      message: `activation evidence could not be scanned or copied intact: ${(error as Error).message}`,
    });
  }
}

function copyAdapterOutputEvidence(input: { layout: ArenaRunLayout }): void {
  const targetAncestors = [
    input.layout.root,
    join(input.layout.root, 'sidecars'),
    join(input.layout.root, 'sidecars', 'adapter'),
  ];
  copyEvidenceFile({
    source: join(input.layout.outputDir, ARENA_RESULT_FILE),
    target: join(input.layout.root, 'sidecars', 'adapter', ARENA_RESULT_FILE),
    maxBytes: ARENA_RESULT_MAX_BYTES,
    ancestors: [input.layout.outputDir, input.layout.root],
    targetAncestors,
  });
  copyEvidenceFile({
    source: join(input.layout.outputDir, ARENA_EVENTS_FILE),
    target: join(input.layout.root, 'sidecars', 'adapter', ARENA_EVENTS_FILE),
    maxBytes: ARENA_EVENTS_MAX_BYTES,
    ancestors: [input.layout.outputDir, input.layout.root],
    targetAncestors,
  });
}

function adapterEvidenceCopyable(invocation: ArenaAdapterInvocationResult): boolean {
  return [
    invocation.secretScan.exposedNames.length === 0,
    invocation.secretScan.issues.length === 0,
    invocation.inspection.issues.length === 0,
  ].every(Boolean);
}

function adapterOmissionMessage(invocation: ArenaAdapterInvocationResult): string {
  if (invocation.secretScan.exposedNames.length > 0) {
    return 'adapter evidence could not be copied intact: output evidence exposed declared credential bytes';
  }
  if (invocation.secretScan.issues.length > 0) {
    return 'adapter evidence could not be copied intact: output evidence credential scanning was incomplete';
  }
  return 'adapter evidence could not be copied intact: output evidence failed contract validation';
}

export function copyArenaAdapterEvidence(input: {
  layout: ArenaRunLayout;
  invocation: ArenaAdapterInvocationResult;
  secrets: readonly { name: string; value: string }[];
}): ArenaAdapterEvidenceCopy {
  const { layout, invocation, secrets } = input;
  const copyIssues: ArenaEvidenceCopyIssue[] = [];
  if (adapterEvidenceCopyable(invocation)) copyAdapterOutputEvidence({ layout });
  else {
    copyIssues.push({ path: 'sidecars.adapter', message: adapterOmissionMessage(invocation) });
  }
  const issues = [...copyIssues, ...copyActivationEvidence({ layout, secrets })];
  return {
    issues: Object.freeze(issues),
    credentialExposure:
      invocation.secretScan.exposedNames.length > 0 ||
      issues.some(issue => issue.credentialExposure === true),
  };
}

function verifierOutputDir(input: { runRoot: string }): string {
  return join(input.runRoot, 'verification', 'output');
}

function copyVerdictEvidence(input: { runRoot: string }): void {
  copyEvidenceFile({
    source: join(verifierOutputDir(input), 'verdict.json'),
    target: join(input.runRoot, 'sidecars', 'verification', 'verdict.json'),
    maxBytes: 1024 * 1024,
    ancestors: [verifierOutputDir(input), join(input.runRoot, 'verification'), input.runRoot],
    targetAncestors: [
      input.runRoot,
      join(input.runRoot, 'sidecars'),
      join(input.runRoot, 'sidecars', 'verification'),
    ],
  });
}

export function verdictCopyIssues(input: { runRoot: string }): ArenaEvidenceCopyIssue[] {
  try {
    copyVerdictEvidence(input);
    return [];
  } catch (error) {
    return [
      {
        path: 'sidecars.verification.verdict.json',
        message: `verdict evidence could not be copied intact: ${(error as Error).message}`,
      },
    ];
  }
}
