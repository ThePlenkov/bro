/** The `worktree open` argv for one herdr spawn (bro-2dc) — a leaf
 *  module so tests can pin the argv without loading the connector's
 *  full module graph. */

import { basename, resolve } from 'node:path';

/** The workspace is labeled with the robot from the first open — a
 *  bro-spawned workspace is agent-owned whatever its provider, and
 *  must never be mistaken for a human one before the projector
 *  converges. */
export function openArgs(
  main: string,
  repoRoot: string,
  parentWorkspace: string | undefined
): string[] {
  return [
    'worktree',
    'open',
    ...(parentWorkspace === undefined
      ? ['--cwd', resolve(main)]
      : ['--workspace', parentWorkspace]),
    '--path',
    resolve(repoRoot),
    '--no-focus',
    '--label',
    `🤖 ${basename(repoRoot)}`,
  ];
}
