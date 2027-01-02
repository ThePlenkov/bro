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
} from './arena-isolation.ts';
import { ioLstatKind, ioReadRegularFileBytes, ioWriteArtifactBytes } from './io.ts';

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

function copyEvidenceFile(input: {
  source: string;
  target: string;
  maxBytes: number;
  ancestors: readonly string[];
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
  ioWriteArtifactBytes(input.target, bytes, 0o644);
  return true;
}

function activationIssue(message: string, credentialExposure = false): ArenaEvidenceCopyIssue[] {
  return [{ path: 'sidecars.activation', message, credentialExposure }];
}

function copyActivationEvidence(input: {
  layout: ArenaRunLayout;
  secrets: readonly { name: string; value: string }[];
}): ArenaEvidenceCopyIssue[] {
  const source = join(input.layout.activationDir, ARENA_ACTIVATION_FILE);
  if (!realDirectoryChain([input.layout.activationDir, input.layout.root])) {
    return activationIssue(
      'activation evidence ancestry is not executor-owned real directories and was not copied'
    );
  }
  const kind = lstatKindOrNull(source);
  if (kind === null) return [];
  if (!kind.regularFile || kind.symbolicLink) {
    return activationIssue('activation evidence is not a real regular file and was not copied');
  }
  try {
    const bytes = ioReadRegularFileBytes(source, { maxBytes: ARENA_ACTIVATION_MAX_BYTES }).bytes;
    const exposedNames = scanArenaBytesForSecrets({ bytes, secrets: input.secrets });
    if (exposedNames.length > 0) {
      return activationIssue(
        `activation evidence exposed declared credential(s) ${exposedNames.join(', ')} and was not copied`,
        true
      );
    }
    ioWriteArtifactBytes(
      join(input.layout.root, 'sidecars', 'activation', ARENA_ACTIVATION_FILE),
      bytes,
      0o644
    );
    return [];
  } catch (error) {
    return activationIssue(
      `activation evidence could not be scanned or copied intact: ${(error as Error).message}`
    );
  }
}

export function copyArenaAdapterEvidence(input: {
  layout: ArenaRunLayout;
  invocation: ArenaAdapterInvocationResult;
  secrets: readonly { name: string; value: string }[];
}): ArenaAdapterEvidenceCopy {
  const { layout, invocation, secrets } = input;
  const outputExposure = invocation.secretScan.exposedNames.length > 0;
  if (!outputExposure && invocation.secretScan.issues.length === 0) {
    copyEvidenceFile({
      source: join(layout.outputDir, ARENA_RESULT_FILE),
      target: join(layout.root, 'sidecars', 'adapter', ARENA_RESULT_FILE),
      maxBytes: ARENA_RESULT_MAX_BYTES,
      ancestors: [layout.outputDir, layout.root],
    });
    copyEvidenceFile({
      source: join(layout.outputDir, ARENA_EVENTS_FILE),
      target: join(layout.root, 'sidecars', 'adapter', ARENA_EVENTS_FILE),
      maxBytes: ARENA_EVENTS_MAX_BYTES,
      ancestors: [layout.outputDir, layout.root],
    });
  }
  const issues = copyActivationEvidence({ layout, secrets });
  return {
    issues: Object.freeze(issues),
    credentialExposure: outputExposure || issues.some(issue => issue.credentialExposure === true),
  };
}

function verifierOutputDir(runRoot: string): string {
  return join(runRoot, 'verification', 'output');
}

function copyVerdictEvidence(runRoot: string): void {
  copyEvidenceFile({
    source: join(verifierOutputDir(runRoot), 'verdict.json'),
    target: join(runRoot, 'sidecars', 'verification', 'verdict.json'),
    maxBytes: 1024 * 1024,
    ancestors: [verifierOutputDir(runRoot), join(runRoot, 'verification'), runRoot],
  });
}

export function verdictCopyIssues(runRoot: string): ArenaEvidenceCopyIssue[] {
  try {
    copyVerdictEvidence(runRoot);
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
