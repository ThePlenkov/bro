/** Exact-hash approval writes. This module deliberately has no prompting or
 *  installation behavior: the interactive CLI proves the human gate first. */
import { join } from 'node:path';
import { acquireFileLock } from './filelock.ts';
import { ioPathKind, ioReadRegularFileBytes, ioWritePrivateTextAtomic } from './io.ts';
import {
  approvalPathForState,
  readApprovedDistilledStore,
  type ApprovedDistilledStore,
  type DistilledApprovalRecord,
} from './skills-distill-approval-store.ts';
import { readReview } from './skills-distill-review.ts';
import {
  APPROVED_DISTILLED_SCHEMA,
  canonicalRecord,
  distillRoot,
  fail,
  SHA256_HEX,
  UTF8,
} from './skills-distill-shared.ts';
import { validArtifactProvenance } from './skills-distill-wrap.ts';
import { validRfc3339Timestamp } from './skills-telemetry.ts';
import { hashPluginTree } from './tree-manifest.ts';

interface ArtifactLocator {
  root: string;
  artifactSha256: string;
}

function provenanceSource(locator: ArtifactLocator): string {
  const path = join(locator.root, 'quarantine', locator.artifactSha256, 'provenance.json');
  try {
    const parsed: unknown = JSON.parse(UTF8.decode(ioReadRegularFileBytes(path).bytes));
    if (validArtifactProvenance(parsed)) return `distill:${parsed.candidateId}`;
  } catch {
    // Handled by the loud schema failure below.
  }
  fail('skills.distill_artifact_invalid', 'artifact provenance is missing or invalid');
}

export interface WriteDistilledApprovalOptions {
  artifactSha256: string;
  stateDir?: string;
  approvalStorePath?: string;
  approvedBy: string;
  approvedAt?: string;
}

function validatedApprovalTime(options: WriteDistilledApprovalOptions): string {
  if (options.approvedBy === '')
    fail('skills.distill_approval_invalid', 'approvedBy must be non-empty');
  const approvedAt = options.approvedAt ?? new Date().toISOString();
  if (!validRfc3339Timestamp(approvedAt))
    fail('skills.distill_invalid_clock', 'approvedAt must be RFC 3339');
  return approvedAt;
}

function exactArtifactTree(input: { artifactPath: string; artifactSha256: string }): boolean {
  if (ioPathKind(input.artifactPath) !== 'directory') return false;
  return hashPluginTree(input.artifactPath).treeHash === input.artifactSha256;
}

function requireExactArtifact(locator: ArtifactLocator): void {
  const artifactPath = join(locator.root, 'quarantine', locator.artifactSha256);
  if (!exactArtifactTree({ artifactPath, artifactSha256: locator.artifactSha256 })) {
    fail('skills.distill_artifact_invalid', 'approval requires the exact wrapped artifact tree');
  }
}

function malformedApprovalStore(input: {
  path: string;
  existing: ApprovedDistilledStore | null;
}): boolean {
  if (input.existing !== null) return false;
  return ioPathKind(input.path) !== null;
}

function writeLockedApproval(input: {
  path: string;
  root: string;
  artifactSha256: string;
  approvedAt: string;
  approvedBy: string;
}): { path: string; record: DistilledApprovalRecord } {
  const release = acquireFileLock(`${input.path}.lock`, {
    waitMs: 1000,
    label: 'distilled approval lock',
  });
  try {
    const existing = readApprovedDistilledStore(input.path);
    if (malformedApprovalStore({ path: input.path, existing })) {
      fail('skills.distill_approval_invalid', 'approved-distilled.json is malformed');
    }
    const record: DistilledApprovalRecord = {
      approvedAt: input.approvedAt,
      approvedBy: input.approvedBy,
      source: provenanceSource({ root: input.root, artifactSha256: input.artifactSha256 }),
    };
    const store: ApprovedDistilledStore = {
      ...(existing ?? { schema: APPROVED_DISTILLED_SCHEMA, approvals: {} }),
      schema: APPROVED_DISTILLED_SCHEMA,
      approvals: { ...(existing?.approvals ?? {}), [input.artifactSha256]: record },
    };
    ioWritePrivateTextAtomic({ path: input.path, content: canonicalRecord(store) });
    return { path: input.path, record };
  } finally {
    release();
  }
}

/** Write one exact-hash approval after the CLI has displayed the converge
 *  bundle and received affirmative interactive confirmation. This helper is
 *  deliberately non-prompting: non-interactive callers cannot accidentally
 *  satisfy the human-review gate by invoking it. */
export function writeDistilledApproval(options: WriteDistilledApprovalOptions): {
  path: string;
  record: DistilledApprovalRecord;
} {
  if (!SHA256_HEX.test(options.artifactSha256))
    fail('skills.distill_artifact_invalid', 'artifact hash must be sha256 hex');
  const approvedAt = validatedApprovalTime(options);
  const root = distillRoot(options.stateDir);
  readReview(root, options.artifactSha256);
  requireExactArtifact({ root, artifactSha256: options.artifactSha256 });
  const path = approvalPathForState(root, options.stateDir, options.approvalStorePath);
  if (path === null)
    fail('skills.distill_state_unavailable', 'no local state directory is available');
  return writeLockedApproval({
    path,
    root,
    artifactSha256: options.artifactSha256,
    approvedAt,
    approvedBy: options.approvedBy,
  });
}
