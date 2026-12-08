// packages/cli pack helper — runs from packages/cli cwd on `npm pack`/`publish`.
// pre: copies README+LICENSE into the tarball and strips workspace-only
//      @broject/* devDeps plus every @broject/* runtime dep that resolves
//      to a workspace package — tsdown bundles them all into dist, and
//      published metadata must not reference them: private ones cannot
//      resolve at all (bro-msah5: mesh/query leaked into bro@0.3.1) and
//      public ones cannot resolve inside their own release window
//      (v0.3.2 ETARGET on @broject/act@^0.3.2).
// post: restores package.json verbatim and removes the staged files.
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripUnresolvableBrojectDeps } from './pack-cli-core.ts';

const STASH = '.pack-stash.json';
const EXTRAS = ['README.md', 'LICENSE'];

function isWorkspacePackage(name: string): boolean {
  const short = name.split('/')[1] ?? '';
  // Only plain package-name segments reach the filesystem — anything else
  // resolves nowhere and yields "not a workspace package" below.
  if (!/^[a-z0-9-]+$/.test(short)) return false;
  // Unknown is never a workspace package: an unreadable or malformed
  // manifest fails the pack loudly rather than silently leaking a dependency
  // into the published manifest. (.codacy.yml excludes this file's
  // literal-path finding — the segment is regex-pinned above.)
  // Resolve through the workspace symlink farm: layout-agnostic (packages/*,
  // packages/acp/*, packages/agent-plugins/*) and present in any checkout
  // npm ci'ed — prepack never runs outside the workspace.
  readFileSync(join('..', '..', 'node_modules', '@broject', short, 'package.json'), 'utf8');
  return true;
}

if (process.argv[2] === 'pre') {
  for (const f of EXTRAS) copyFileSync(`../../${f}`, f);
  const orig = readFileSync('package.json', 'utf8');
  const pkg = JSON.parse(orig);
  stripUnresolvableBrojectDeps(pkg, isWorkspacePackage);
  // Re-entrant: publish.yml strips BEFORE `npm publish` (npm builds the
  // registry packument from the manifest it read at startup, so a prepack
  // mutation never reaches metadata — v0.3.2 shipped a clean tarball with
  // a leaking packument). The prepack hook then fires a second time inside
  // npm publish; only the FIRST run may stash, or the true original is
  // overwritten by the already-stripped copy and post restores nothing.
  if (!existsSync(STASH)) writeFileSync(STASH, orig);
  writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
} else {
  for (const f of EXTRAS) rmSync(f, { force: true });
  if (existsSync(STASH)) {
    writeFileSync('package.json', readFileSync(STASH));
    rmSync(STASH);
  }
}
