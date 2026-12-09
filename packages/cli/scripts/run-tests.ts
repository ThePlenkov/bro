#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function isE2eTest(name: string): boolean {
  return name.endsWith('.e2e.test.ts') || name.endsWith('.e2e.test.tsx');
}

function shouldInclude(name: string, wantE2e: boolean): boolean {
  if (!/\.test\.tsx?$/.test(name)) return false;
  const isE2e = isE2eTest(name);
  if (wantE2e) return isE2e;
  return !isE2e;
}

function walk(dir: string, pattern: string): string[] {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  const wantE2e = pattern.includes('.e2e');
  for (const entry of entries) {
    const full = join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      results.push(...walk(full, pattern));
      continue;
    }
    if (shouldInclude(entry, wantE2e)) results.push(full);
  }
  return results;
}

/** Newest mtime anywhere under src — the staleness clock for dist. */
function newestSourceMtime(dir: string): number {
  let newest = 0;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the package's own src tree, anchored at a constant by the caller
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtime(full));
    } else if (/\.ts$/.test(entry.name)) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- full is a path inside the package's own src tree discovered by readdir
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

const pattern = process.argv[2] || 'src/**/*.test.ts';

if (pattern.includes('.e2e')) {
  const pkgDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(pkgDir, '..', '..');
  // Under `nx run-many`, dependsOn already built dist — an eager rebuild
  // here wipes dist/ while sibling e2e consumers race it. Build when the
  // entry point is missing OR older than the newest source file — a bare
  // `npm run test:e2e` must never pass on stale bytes (macroscope #1038).
  const distEntry = join(pkgDir, '..', 'dist', 'index.js');
  const needsBuild =
    !existsSync(distEntry) ||
    newestSourceMtime(join(pkgDir, '..', 'src')) > statSync(distEntry).mtimeMs;
  if (needsBuild) {
    let build: ReturnType<typeof spawnSync>;
    try {
      build = spawnSync(process.execPath, [require.resolve('nx'), 'run', '@broject/bro:build'], {
        stdio: 'inherit',
        cwd: repoRoot,
      });
    } catch {
      build = {
        status: 1,
        pid: 0,
        output: [],
        stdout: null,
        stderr: null,
        signal: null,
      } as ReturnType<typeof spawnSync>;
    }
    if (build.status !== 0) {
      // Fallback: try building from package dir if nx not available in expected form.
      // No positional entry — tsdown.config.ts owns the entry list (index,
      // plugin, config-schema, hooks); passing src/index.ts here would override
      // it and emit a single-entry dist missing dist/hooks.js (bro-36sx7.7).
      let build2: ReturnType<typeof spawnSync>;
      try {
        const tsdownEntry = join(
          dirname(require.resolve('tsdown/package.json')),
          'dist',
          'run.mjs'
        );
        build2 = spawnSync(process.execPath, [tsdownEntry], {
          stdio: 'inherit',
          cwd: join(pkgDir, '..'),
        });
      } catch {
        build2 = {
          status: 1,
          pid: 0,
          output: [],
          stdout: null,
          stderr: null,
          signal: null,
        } as ReturnType<typeof spawnSync>;
      }
      if (build2.status !== 0 && build.status !== null) {
        // continue anyway; tests will fail clearly if dist missing
      }
    }
  }
}

const files = walk('src', pattern).sort((a, b) => a.localeCompare(b));

if (files.length === 0 && pattern.includes('.e2e')) {
  console.error('No E2E test files found');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
