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
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const allowlist = new Set(
  readFileSync(resolve(root, 'scripts/provider-neutral-allowlist.txt'), 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
);

let output = '';
try {
  output = String(
    execFileSync('grep', ['-ril', 'devin', '--include=*.ts', '--exclude-dir=dist', 'packages'], {
      cwd: root,
      encoding: 'utf8',
    })
  ).trim();
} catch {
  // grep exits 1 when there are no matches, which is a valid clean result.
}
const found = (output === '' ? [] : output.split('\n'))
  .map(path => path.replaceAll('\\', '/'))
  .filter(path => !path.startsWith('packages/devin/'));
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
