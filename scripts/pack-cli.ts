// packages/cli pack helper — runs from packages/cli cwd on `npm pack`/`publish`.
// pre: copies README+LICENSE into the tarball and strips workspace-only
//      @broject/* devDeps plus any @broject/* runtime dep whose workspace
//      package is private — tsdown bundles them into dist, and published
//      metadata must not reference packages npm cannot resolve (bro-msah5:
//      private mesh/query leaked into bro@0.3.1, making it uninstallable).
// post: restores package.json verbatim and removes the staged files.
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripUnresolvableBrojectDeps } from './pack-cli-core.ts';

const STASH = '.pack-stash.json';
const EXTRAS = ['README.md', 'LICENSE'];

function isPrivateWorkspacePackage(name: string): boolean {
  const short = name.split('/')[1] ?? '';
  // Only plain package-name segments reach the filesystem — anything else
  // resolves nowhere and yields "not private" below.
  if (!/^[a-z0-9-]+$/.test(short)) return false;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- short is regex-pinned to [a-z0-9-]+ above; traversal impossible
    const pkg = JSON.parse(
      readFileSync(join('..', '..', 'packages', short, 'package.json'), 'utf8')
    );
    return pkg.private === true;
  } catch {
    return false;
  }
}

if (process.argv[2] === 'pre') {
  for (const f of EXTRAS) copyFileSync(`../../${f}`, f);
  const orig = readFileSync('package.json', 'utf8');
  const pkg = JSON.parse(orig);
  stripUnresolvableBrojectDeps(pkg, isPrivateWorkspacePackage);
  writeFileSync(STASH, orig);
  writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
} else {
  for (const f of EXTRAS) rmSync(f, { force: true });
  if (existsSync(STASH)) {
    writeFileSync('package.json', readFileSync(STASH));
    rmSync(STASH);
  }
}
