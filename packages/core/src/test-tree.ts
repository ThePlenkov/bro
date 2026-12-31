/** Shared filesystem-tree fixture helpers for resolution-adjacent tests. */
import { dirname, join } from 'node:path';
import { ioEnsureDirectory, ioWriteArtifactBytes } from './io.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';

export function makeTestTree(
  prefix: string,
  name: string,
  files: Record<string, string>
): { path: string; treeHash: string } {
  const path = tmpDir(`${prefix}${name}-`);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(path, rel);
    ioEnsureDirectory(dirname(full));
    ioWriteArtifactBytes(full, Buffer.from(content, 'utf8'), 0o644);
  }
  return { path, treeHash: hashPluginTree(path).treeHash };
}
