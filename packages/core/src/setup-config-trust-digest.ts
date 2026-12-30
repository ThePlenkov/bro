/** Shared project-trust digest rule. One project-trust-class file stores its
 *  exact BRO-64 configHash; multiple such files (the project file plus a
 *  demoted local file) are committed to as one layer-tagged digest so an edit
 *  to either invalidates the repository's single TOFU entry. */
import { createHash } from 'node:crypto';
import { comparePathBytes } from './tree-manifest.ts';

export interface SetupConfigTrustHashRow {
  layer: string;
  hash: string;
}

export function setupConfigTrustDigest(rows: SetupConfigTrustHashRow[]): string {
  const first = rows.at(0);
  if (rows.length === 1 && first !== undefined) return first.hash;
  const canonical = rows
    .map(row => `${row.layer}\0${row.hash}\0`)
    .sort(comparePathBytes)
    .join('');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
