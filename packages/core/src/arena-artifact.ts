/** Shared artifact/write-tree containment primitive.
 *
 *  Artifact-relative validation is lexical first, but lexical safety is not
 *  enough: every component encountered while descending from the trusted
 *  root must remain a real directory, and the final component must be a
 *  real regular file. Missing roots and racing/unreadable components are
 *  evidence state, not process-crashing filesystem exceptions. */
import { join } from 'node:path';
import { ioLstatKind } from './io.ts';

export interface ArenaContainedPathState {
  missing: boolean;
  symlink: boolean;
  regularFile: boolean;
}

function missingContainedPath(): ArenaContainedPathState {
  return { missing: true, symlink: false, regularFile: false };
}

/** Inspect a validated artifact-relative path without following symlinks.
 *  `missing` means either absence or an inaccessible component; callers use
 *  this only as negative evidence and never as permission to proceed. */
export function inspectArenaContainedPath(
  root: string,
  relativePath: string
): ArenaContainedPathState {
  let rootKind: ReturnType<typeof ioLstatKind>;
  try {
    rootKind = ioLstatKind(root);
  } catch {
    return missingContainedPath();
  }
  const state: ArenaContainedPathState = {
    missing: false,
    symlink: rootKind.symbolicLink,
    regularFile: false,
  };
  const components = relativePath.split('/');
  let cursor = root;
  for (const [index, component] of components.entries()) {
    if (state.missing || state.symlink) break;
    cursor = join(cursor, component);
    let kind: ReturnType<typeof ioLstatKind>;
    try {
      kind = ioLstatKind(cursor);
    } catch {
      state.missing = true;
      break;
    }
    if (kind.symbolicLink) {
      state.symlink = true;
    } else if (index === components.length - 1) {
      state.regularFile = kind.regularFile;
    } else if (!kind.directory) {
      state.missing = true;
    }
  }
  return state;
}
