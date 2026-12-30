/**
 * runtime-lock-shape — structural validation of the BRO-63 lockVersion 1
 * object. This is validation only: no alias expansion, policy evaluation,
 * or resolution. Runtime uses it before trusting the embedded manifests;
 * unknown projection values remain opaque by design.
 */
import {
  comparePathBytes,
  isManifestRelativePath,
  type ManifestEntry,
  treeHashOf,
} from './tree-manifest.ts';

export interface BroLockValidationIssue {
  path: string;
  message: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function issue(path: string, message: string): BroLockValidationIssue {
  return { path, message };
}

function unknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): BroLockValidationIssue[] {
  const known = new Set(allowed);
  return Object.keys(value)
    .filter(key => !known.has(key))
    .map(key => issue(`${path}.${key}`, 'field is not part of lockVersion 1'));
}

function isHexSha256(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 64 &&
    [...value].every(ch => (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function field(value: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function validateStringFields(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  issues: BroLockValidationIssue[]
): void {
  for (const key of keys) {
    if (typeof field(value, key) !== 'string') {
      issues.push(issue(`${path}.${key}`, 'must be a string'));
    }
  }
}

function validManifestEntryShape(value: unknown): value is ManifestEntry {
  if (!isObject(value)) return false;
  return (
    typeof field(value, 'path') === 'string' &&
    isManifestRelativePath(field(value, 'path') as string) &&
    isHexSha256(field(value, 'sha256')) &&
    ['644', '755'].includes(field(value, 'mode') as string)
  );
}

function validateManifest(value: unknown, path: string, issues: BroLockValidationIssue[]): void {
  if (!Array.isArray(value)) {
    issues.push(issue(path, 'must be an array'));
    return;
  }
  let previous: string | undefined;
  for (const [index, entry] of value.entries()) {
    const entryPath = `${path}[${index}]`;
    if (isObject(entry)) {
      issues.push(...unknownKeys(entry, ['path', 'sha256', 'mode'], entryPath));
    }
    if (!validManifestEntryShape(entry)) {
      issues.push(issue(entryPath, 'must be a valid manifest entry'));
      continue;
    }
    if (previous !== undefined && comparePathBytes(previous, entry.path) >= 0) {
      issues.push(issue(entryPath, 'manifest entries must be unique and sorted by path bytes'));
    }
    previous = entry.path;
  }
}

function validManifestEntries(value: unknown): value is ManifestEntry[] {
  return Array.isArray(value) && value.every(entry => validManifestEntryShape(entry));
}

function treeHashMatchesManifest(treeHash: unknown, manifest: unknown): boolean {
  if (!isHexSha256(treeHash) || !validManifestEntries(manifest)) return true;
  return treeHashOf(manifest) === treeHash;
}

function validatePlugin(plugin: unknown, path: string, issues: BroLockValidationIssue[]): void {
  if (!isObject(plugin)) {
    issues.push(issue(path, 'must be an object'));
    return;
  }
  issues.push(
    ...unknownKeys(plugin, ['version', 'origin', 'trustTier', 'treeHash', 'manifest'], path)
  );
  validateStringFields(plugin, ['version', 'origin'], path, issues);
  if (
    !['core', 'verified', 'org', 'local', 'untrusted', 'distilled'].includes(
      field(plugin, 'trustTier') as string
    )
  ) {
    issues.push(issue(`${path}.trustTier`, 'must be a BRO-66 trust tier'));
  }
  const treeHash = field(plugin, 'treeHash');
  if (!isHexSha256(treeHash)) {
    issues.push(issue(`${path}.treeHash`, 'must be a sha256 hex digest'));
  }
  const manifest = field(plugin, 'manifest');
  validateManifest(manifest, `${path}.manifest`, issues);
  if (!treeHashMatchesManifest(treeHash, manifest)) {
    issues.push(issue(`${path}.treeHash`, 'must be the tree hash of the embedded manifest'));
  }
}

function validatePlugins(value: unknown, issues: BroLockValidationIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue('plugins', 'must be an object'));
    return;
  }
  for (const [ref, plugin] of Object.entries(value)) {
    validatePlugin(plugin, `plugins.${ref}`, issues);
  }
}

function validateDisabledRows(
  value: unknown,
  path: string,
  issues: BroLockValidationIssue[]
): void {
  if (!Array.isArray(value)) {
    issues.push(issue(path, 'must be an array'));
    return;
  }
  for (const [index, row] of value.entries()) {
    const rowPath = `${path}[${index}]`;
    if (!isObject(row)) {
      issues.push(issue(rowPath, 'must be an object'));
      continue;
    }
    issues.push(...unknownKeys(row, ['plugin', 'code', 'reason'], rowPath));
    validateStringFields(row, ['plugin', 'code', 'reason'], rowPath, issues);
  }
}

function validateSlots(value: unknown, issues: BroLockValidationIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue('slots', 'must be an object'));
    return;
  }
  for (const [id, slot] of Object.entries(value)) {
    const path = `slots.${id}`;
    if (!isObject(slot)) {
      issues.push(issue(path, 'must be an object'));
      continue;
    }
    issues.push(...unknownKeys(slot, ['mode', 'active', 'disabled'], path));
    if (!['single', 'multi'].includes(field(slot, 'mode') as string)) {
      issues.push(issue(`${path}.mode`, 'must be single or multi'));
    }
    if (!isStringArray(field(slot, 'active')))
      issues.push(issue(`${path}.active`, 'must be a string array'));
    validateDisabledRows(field(slot, 'disabled'), `${path}.disabled`, issues);
  }
}

function validateHook(id: string, hook: unknown): BroLockValidationIssue[] {
  const path = `hooks.${id}`;
  if (!isObject(hook)) return [issue(path, 'must be an object')];
  const unknown = unknownKeys(hook, ['validate', 'transform', 'observe'], path);
  const phases = (['validate', 'transform', 'observe'] as const)
    .filter(phase => !isStringArray(field(hook, phase)))
    .map(phase => issue(`${path}.${phase}`, 'must be a string array'));
  return [...unknown, ...phases];
}

function validateHooks(value: unknown, issues: BroLockValidationIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue('hooks', 'must be an object'));
    return;
  }
  issues.push(...Object.entries(value).flatMap(([id, hook]) => validateHook(id, hook)));
}

function validateStringRecord(
  value: unknown,
  path: string,
  issues: BroLockValidationIssue[]
): void {
  if (!isObject(value)) {
    issues.push(issue(path, 'must be an object'));
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') issues.push(issue(`${path}.${key}`, 'must be a string'));
  }
}

function validateConfigHashes(value: unknown, issues: BroLockValidationIssue[]): void {
  if (!isObject(value)) {
    issues.push(issue('configHashes', 'must be an object'));
    return;
  }
  issues.push(...unknownKeys(value, ['global', 'project', 'local'], 'configHashes'));
  for (const layer of ['global', 'project', 'local'] as const) {
    const hash = field(value, layer);
    if (hash !== undefined && !isHexSha256(hash)) {
      issues.push(issue(`configHashes.${layer}`, 'must be a sha256 hex digest'));
    }
  }
}

/** Validate the lockVersion 1 runtime shape. This is structural validation
 *  only: it never expands aliases, recomputes policy, or performs resolution. */
export function validateBroLockShape(value: unknown): BroLockValidationIssue[] {
  if (!isObject(value)) return [issue('$', 'lockfile must be an object')];
  const issues = unknownKeys(
    value,
    [
      'lockVersion',
      'generatedAt',
      'coreVersion',
      'plugins',
      'slots',
      'hooks',
      'aliases',
      'configHashes',
      'projectConfigTrusted',
      'projections',
    ],
    '$'
  );
  if (field(value, 'lockVersion') !== 1) issues.push(issue('$.lockVersion', 'must be 1'));
  validateStringFields(value, ['generatedAt', 'coreVersion'], '$', issues);
  validatePlugins(field(value, 'plugins'), issues);
  validateSlots(field(value, 'slots'), issues);
  validateHooks(field(value, 'hooks'), issues);
  validateStringRecord(field(value, 'aliases'), 'aliases', issues);
  validateConfigHashes(field(value, 'configHashes'), issues);
  if (typeof field(value, 'projectConfigTrusted') !== 'boolean') {
    issues.push(issue('$.projectConfigTrusted', 'must be a boolean'));
  }
  if (!isObject(field(value, 'projections'))) {
    issues.push(issue('$.projections', 'must be an object'));
  }
  return issues;
}
