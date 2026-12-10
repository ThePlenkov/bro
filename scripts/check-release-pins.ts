/**
 * check-release-pins — release-time fail-loud verification. After the
 * version bump and the regen pass, no stale exact `@broject/bro@<x.y.z>`
 * pin and no stale manifest/pack version field may survive in the tree.
 * The release workflow runs this right before committing: a silent
 * generator miss must fail the job, never ship users the previous
 * release (bro-zfkem).
 *
 *   node scripts/check-release-pins.ts <version>
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Exact pins only — major-line pins (`@broject/bro@0` in skills) are a
 *  deliberate doctrine and glob patterns like `@broject/bro@*)` never
 *  start with a digit. */
export const EXACT_PIN_RE = /@broject\/bro@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g;

const SCAN_EXTS = new Set(['.ts', '.tsx', '.js', '.sh', '.json', '.md']);
const SCAN_ROOTS = [
  'hooks.json',
  'hooks',
  'plugins',
  'integrations',
  'packages/agent-plugins',
  'skills',
];
// every "version" field in these manifests is the release version —
// marketplaces carry one entry per plugin slot and all of them are bro
const VERSION_FILES = [
  'plugin.json',
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  '.omp-plugin/marketplace.json',
  'packages/pack/pack.json',
];
const VERSION_FIELD_RE = /"version":\s*"([^"]+)"/g;

function* walkEntry(p, name) {
  // lstat — a symlinked entry is a leaf: plugins/<adapter>/skills links
  // back to the root skills/ tree and must not be scanned twice
  const st = lstatSync(p);
  if (st.isDirectory() && !st.isSymbolicLink()) {
    if (name !== 'node_modules' && name !== 'dist') yield* walkFiles(p);
    return;
  }
  if (st.isFile() && SCAN_EXTS.has(extname(name))) yield p;
}

function* walkFiles(dir) {
  for (const e of readdirSync(dir)) {
    yield* walkEntry(join(dir, e), e);
  }
}

function scanTargetFiles(root, rel) {
  const base = join(root, rel);
  if (!existsSync(base)) return [];
  return lstatSync(base).isDirectory() ? [...walkFiles(base)] : [base];
}

/** The offender line for one file's first stale exact pin, or null. */
function pinOffenderIn(file, root, version) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(EXACT_PIN_RE)) {
    if (m[1] !== version) return `${file.slice(root.length + 1)}: @broject/bro@${m[1]}`;
  }
  return null;
}

/** Relative paths carrying an exact pin other than `version`. */
export function collectPinOffenders(root, version) {
  return SCAN_ROOTS.flatMap(rel => scanTargetFiles(root, rel))
    .map(f => pinOffenderIn(f, root, version))
    .filter(o => o !== null);
}

/** The offender line for one manifest's first stale version field. */
function versionOffenderIn(rel, root, version) {
  const p = join(root, rel);
  if (!existsSync(p)) return `${rel}: missing`;
  const text = readFileSync(p, 'utf8');
  for (const m of text.matchAll(VERSION_FIELD_RE)) {
    if (m[1] !== version) return `${rel}: "version": "${m[1]}"`;
  }
  return null;
}

/** Relative manifests carrying a "version" field other than `version`. */
export function collectVersionOffenders(root, version) {
  return VERSION_FILES.map(rel => versionOffenderIn(rel, root, version)).filter(o => o !== null);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const version = process.argv[2];
  if (!version) {
    console.error('usage: node scripts/check-release-pins.ts <version>');
    process.exit(1);
  }
  const root = join(fileURLToPath(import.meta.url), '..', '..');
  const offenders = [
    ...collectPinOffenders(root, version),
    ...collectVersionOffenders(root, version),
  ];
  if (offenders.length > 0) {
    console.error(
      `stale release pins for v${version} — regen did not stamp the tree:\n  ${offenders.join('\n  ')}`
    );
    process.exit(1);
  }
  console.log(`release pins fresh — every exact pin and version field is ${version}`);
}
