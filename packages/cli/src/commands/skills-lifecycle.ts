/** BRO-69 runtime surface for `bro skills`. This module is intentionally
 *  lockfile-only: it performs no network I/O, no plugin resolution, and no
 *  catalog rescan. Dormancy and the lazy index are consumed exactly as setup
 *  projected them into bro.lock. */
import {
  type BroLock,
  type DormantReason,
  defaultBroLockPath,
  hashSetupConfigLayers,
  type LockedSkillProjection,
  PluginIntegrityError,
  type RuntimeIntegrityDiagnostic,
  SKILLS_COMMAND_SCHEMA,
  type SkillIndexProjection,
  skillIndexProjectionFromLock,
  verifyPluginFileIntegrity,
  verifyPluginTreeIntegrity,
  verifyRuntimeLock,
} from '@broject/core';

export interface SkillLifecycleLock {
  lockPath: string;
  lock: BroLock;
  projection: SkillIndexProjection;
}

export type SkillLifecycleLockResult =
  | { ok: true; value: SkillLifecycleLock }
  | { ok: false; diagnostics: RuntimeIntegrityDiagnostic[] };

function invalidProjectionDiagnostic(lockPath: string, reason: string): RuntimeIntegrityDiagnostic {
  return {
    code: 'lockfile.invalid',
    severity: 'error',
    message: `${lockPath} has no valid BRO-69 skill projection: ${reason}`,
    fix: 'bro setup --facade-lock',
  };
}

/** Read one current valid lockfile. Unlike plugin-runtime drift policy, the
 *  BRO-69 selection surface treats drift as staleness and refuses: a skill
 *  list must never describe a resolution newer config would change. */
export function loadSkillLifecycleLock(root: string): SkillLifecycleLockResult {
  const lockPath = defaultBroLockPath(root);
  const verified = verifyRuntimeLock({
    lockPath,
    recomputeConfigHashes: () => hashSetupConfigLayers({ cwd: root }),
  });
  const diagnostics = verified.diagnostics.map(diagnostic =>
    diagnostic.code === 'config.drift'
      ? {
          ...diagnostic,
          severity: 'error' as const,
          message: 'config files changed since bro setup; the locked skill catalog is stale',
          fix: 'bro setup --facade-lock',
        }
      : diagnostic
  );
  if (verified.lock === null || diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }
  const projection = skillIndexProjectionFromLock(verified.lock);
  if (!projection.ok) {
    return {
      ok: false,
      diagnostics: [invalidProjectionDiagnostic(lockPath, projection.reason)],
    };
  }
  return { ok: true, value: { lockPath, lock: verified.lock, projection: projection.projection } };
}

export function lifecycleDiagnosticLines(diagnostics: RuntimeIntegrityDiagnostic[]): string[] {
  return diagnostics.map(diagnostic => JSON.stringify(diagnostic));
}

export function activeSkills(projection: SkillIndexProjection): LockedSkillProjection[] {
  return projection.skills.filter(skill => skill.state === 'active');
}

export function dormantSkills(projection: SkillIndexProjection): LockedSkillProjection[] {
  return projection.skills.filter(skill => skill.state === 'dormant');
}

function reasonDetail(reason: DormantReason): string {
  switch (reason.code) {
    case 'slot_unknown':
    case 'slot_unfilled':
      return reason.slot;
    case 'slot_version_incompatible':
      return `${reason.slot} range ${reason.range} actual ${reason.actual}`;
    case 'implementation_inactive':
      return `${reason.slot} ${reason.detail}`;
    case 'artifact_quarantined':
      return reason.artifactSha256;
  }
}

export function dormantReasonsText(reasons: DormantReason[]): string {
  return reasons.map(reason => `${reason.code}(${reasonDetail(reason)})`).join(', ');
}

export function dormantLine(skill: LockedSkillProjection): string {
  return `${skill.id}@${skill.version} — ${dormantReasonsText(skill.dormantReasons)}`;
}

export function skillsJson(skills: LockedSkillProjection[]): string {
  return JSON.stringify({ schema: SKILLS_COMMAND_SCHEMA, skills });
}

export type LockedSkillReadResult =
  | { ok: true; contents: Buffer }
  | {
      ok: false;
      code: 'skills.unknown' | 'skills.dormant' | 'lockfile.integrity_mismatch';
      message: string;
      details?: Record<string, unknown>;
    };

function refused(
  code: 'skills.unknown' | 'skills.dormant' | 'lockfile.integrity_mismatch',
  message: string,
  details?: Record<string, unknown>
): LockedSkillReadResult {
  return { ok: false, code, message, ...(details === undefined ? {} : { details }) };
}

function inconsistentLock(
  message: string,
  details?: Record<string, unknown>
): LockedSkillReadResult {
  return refused('lockfile.integrity_mismatch', message, details);
}

function lockedPluginForSkill(
  lock: BroLock,
  skill: LockedSkillProjection
): BroLock['plugins'][string] | null {
  const plugin = Object.getOwnPropertyDescriptor(lock.plugins, skill.plugin.ref)?.value;
  return plugin ?? null;
}

function verifySkillArtifact(lock: BroLock, skill: LockedSkillProjection): { contents: Buffer } {
  const plugin = lockedPluginForSkill(lock, skill);
  if (plugin === null) {
    throw new PluginIntegrityError({
      pluginRef: skill.plugin.ref,
      reason: 'missing',
      detail: 'skill projection names a plugin absent from the lockfile',
    });
  }
  if (plugin.treeHash !== skill.artifactTreeHash) {
    throw new PluginIntegrityError({
      pluginRef: skill.plugin.ref,
      reason: 'tree_hash',
      detail: 'skill projection artifact hash does not match the locked plugin tree',
      details: { expected: plugin.treeHash, actual: skill.artifactTreeHash },
    });
  }
  const request = { pluginRef: skill.plugin.ref, locked: plugin, root: skill.artifactLocator };
  verifyPluginTreeIntegrity(request);
  const file = verifyPluginFileIntegrity({ ...request, path: skill.instructions });
  return { contents: file.contents };
}

/** Explicit invocation seam. Dormant and unknown ids are refused before any
 *  instruction-path filesystem access; active ids verify the complete tree
 *  and then emit the exact verified instruction bytes. */
export function readLockedSkillInstructions(input: {
  lock: BroLock;
  projection: SkillIndexProjection;
  id: string;
}): LockedSkillReadResult {
  const skill = input.projection.skills.find(row => row.id === input.id);
  if (skill === undefined) {
    return refused('skills.unknown', `unknown skill ${input.id}`);
  }
  if (skill.state === 'dormant') {
    return refused(
      'skills.dormant',
      `skill ${input.id} is dormant: ${dormantReasonsText(skill.dormantReasons)}`,
      {
        reasons: skill.dormantReasons,
      }
    );
  }
  try {
    const verified = verifySkillArtifact(input.lock, skill);
    return { ok: true, contents: verified.contents };
  } catch (err) {
    if (err instanceof PluginIntegrityError) {
      return inconsistentLock(err.message, { diagnostic: err.diagnostic });
    }
    throw err;
  }
}
