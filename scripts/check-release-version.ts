#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { assertReleaseVersion } from './release-version-core.ts';

function runCapture(command: string, args: readonly string[]) {
  return spawnSync(command, [...args], { encoding: 'utf8', timeout: 15_000 });
}

export function gitReleaseTags(): string[] {
  const result = runCapture('git', ['tag', '--list', 'v*']);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git tag --list failed: ${result.stderr.trim()}`);
  return result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

export function parseNpmVersions(output: string, packageName: string): string[] {
  const parsed: unknown = JSON.parse(output);
  const versions = typeof parsed === 'string' ? [parsed] : parsed;
  if (!Array.isArray(versions)) {
    throw new Error(`npm view ${packageName} versions returned unexpected JSON`);
  }
  if (versions.some(entry => typeof entry !== 'string' || semver.valid(entry) === null)) {
    throw new Error(`npm view ${packageName} versions returned malformed semver entries`);
  }
  return versions as string[];
}

export function npmPublishedVersions(packageName: string): string[] {
  const result = runCapture('npm', ['view', packageName, 'versions', '--json']);
  if (result.error) throw result.error;
  if (result.status === 0) return parseNpmVersions(result.stdout, packageName);
  if (`${result.stdout}\n${result.stderr}`.includes('E404')) return [];
  throw new Error(`npm view ${packageName} versions failed: ${result.stderr.trim()}`);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 3 && args.length !== 4) {
    throw new Error(
      'usage: node scripts/check-release-version.ts <candidate> <disk-version> <package-name> [--allow-equal-external]'
    );
  }
  const [candidate = '', disk = '', packageName = '', mode = ''] = args;
  if (mode !== '' && mode !== '--allow-equal-external') {
    throw new Error(`unknown mode: ${mode}`);
  }
  assertReleaseVersion({
    candidate,
    disk,
    gitTags: gitReleaseTags(),
    npmVersions: npmPublishedVersions(packageName),
    allowEqualExternal: mode === '--allow-equal-external',
  });
  console.log(`release version v${candidate} is greater than disk, git tags, and npm versions`);
}

const invokedAs = process.argv.at(1);
if (invokedAs) {
  if (import.meta.url === pathToFileURL(invokedAs).href) main();
}
