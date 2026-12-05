/**
 * The incept stage's workspace binding (specs/BRO-21-ship.spec.md
 * slice S4): the spec is read back through the spec-author's spec-root
 * containment and the slice beads are written through the configured
 * `tasks` facade — the store `bro spec check` reads.
 */
import { join, resolve } from 'node:path';
import { facade, loadConfig, type TaskStore } from '@broject/core';
import type { InceptDeps, InceptSpecRef } from '@broject/pipeline';
import { repoRoot, resolveNativeSpec } from '@broject/spec';
import { insideSpecRoot, SpecKeyError } from './spec-engines.ts';
import { readContained } from './spec-io.ts';

/** A repo's spec root: the checkout and its repo-relative `sdd.dir`. */
interface SpecRoot {
  root: string;
  dir: string;
}

/** The spec's repo-relative path — the spec stage's path when the run
 *  carries one, else the KEY-N lookup under the spec root. */
function specPathOf(specs: SpecRoot, ref: InceptSpecRef): string {
  if (ref.path !== undefined) return ref.path;
  const found = resolveNativeSpec(resolve(specs.root, specs.dir), ref.key);
  if (found === undefined || found.kind !== 'spec') {
    throw new SpecKeyError(`no spec ${ref.key} under ${specs.dir}`);
  }
  return join(specs.dir, found.path);
}

/** The incept stage's workspace seams over the repo at `dir`: the
 *  spec read (contained in `sdd.dir`) and the project's tasks facade,
 *  opened on first use. */
export function inceptWorkspace(dir: string): Pick<InceptDeps, 'read' | 'tasks'> {
  const config = loadConfig(dir);
  const specs: SpecRoot = { root: repoRoot(dir), dir: config.sdd.dir };
  let store: TaskStore | undefined;
  return {
    read: (_call, ref) => {
      const path = specPathOf(specs, ref);
      const abs = insideSpecRoot(specs.root, specs.dir, path);
      return { path, text: readContained({ root: resolve(specs.root, specs.dir), path: abs }) };
    },
    tasks: () => {
      store ??= facade('tasks', { dir }, { prefer: config.connectors });
      return store;
    },
  };
}
