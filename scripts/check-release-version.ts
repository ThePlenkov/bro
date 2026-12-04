#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { assertReleaseVersion } from './release-version-core.ts';

function runCapture(command: string, args: readonly string[]) {
  return spawnSync(command, [...args], { encoding: 'utf8' });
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

function parseNpmVersions(output: string, packageName: string): string[] {
  const parsed: unknown = JSON.parse(output);
  if (typeof parsed === 'string') return [parsed];
  if (Array.isArray(parsed))
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  throw new Error(`npm view ${packageName} versions returned unexpected JSON`);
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
  if (args.length !== 3) {
    throw new Error(
      'usage: node scripts/check-release-version.ts <candidate> <disk-version> <package-name>'
    );
  }
  const [candidate = '', disk = '', packageName = ''] = args;
  assertReleaseVersion({
    candidate,
    disk,
    gitTags: gitReleaseTags(),
    npmVersions: npmPublishedVersions(packageName),
  });
  console.log(`release version v${candidate} is greater than disk, git tags, and npm versions`);
}

const invokedAs = process.argv.at(1);
if (invokedAs) {
  if (import.meta.url === pathToFileURL(invokedAs).href) main();
}
