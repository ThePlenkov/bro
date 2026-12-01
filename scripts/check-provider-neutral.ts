/**
 * Enforce the provider-neutrality boundary in shared TypeScript.
 *
 * `packages/devin` owns the concrete provider. The allowlist documents the
 * remaining intentional exceptions: provider integration seams, contract
 * tests, and scanner/manifest fixtures that must mention the provider to
 * exercise discovery. This is path-based deliberately: adding a new shared
 * file containing the provider name fails until it is reviewed and either
 * neutralized or explicitly documented in the allowlist.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const allowlist = new Set(
  readFileSync(resolve(root, 'scripts/provider-neutral-allowlist.txt'), 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
);

const findProviderReferences = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'dist' ? [] : findProviderReferences(path);
    }
    if (!entry.isFile() || !entry.name.endsWith('.ts')) return [];
    return readFileSync(path, 'utf8').toLowerCase().includes('devin')
      ? [path.slice(root.length + 1).replaceAll('\\', '/')]
      : [];
  });

const found = findProviderReferences(resolve(root, 'packages')).filter(
  path => !path.startsWith('packages/devin/')
);
const unexpected = found.filter(path => !allowlist.has(path));
const missing = [...allowlist].filter(path => !found.includes(path));
if (unexpected.length > 0 || missing.length > 0) {
  if (unexpected.length > 0)
    console.error(`Unexpected provider-specific TypeScript files:\n${unexpected.join('\n')}`);
  if (missing.length > 0)
    console.error(`Stale provider-neutral allowlist entries:\n${missing.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`Provider-neutral invariant OK (${found.length} documented exception files).`);
}
