#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import semver from 'semver';

export interface ReleaseVersionFacts {
  candidate: string;
  disk: string;
  gitTags: readonly string[];
  npmVersions: readonly string[];
}

function validSemver(version: string): boolean {
  return semver.valid(version) !== null;
}

export function compareSemverVersions(left: string, right: string): number {
  if (!validSemver(left) || !validSemver(right)) {
    throw new Error(`invalid semver comparison: ${left} <> ${right}`);
  }
  return semver.compare(left, right);
}

function versionsFromGitTags(tags: readonly string[]): string[] {
  return tags.map(tag => (tag.startsWith('v') ? tag.slice(1) : tag)).filter(validSemver);
}

function highestVersion(versions: readonly string[]): string | null {
  return versions.filter(validSemver).toSorted(semver.rcompare).at(0) ?? null;
}

interface VersionSource {
  source: string;
  versions: readonly string[];
}

function sourceViolation(candidate: string, { source, versions }: VersionSource): string[] {
  const highest = highestVersion(versions);
  if (!highest || compareSemverVersions(candidate, highest) > 0) return [];
  return [`candidate v${candidate} is not greater than ${source} v${highest}`];
}

export function releaseVersionViolations(facts: ReleaseVersionFacts): string[] {
  if (!validSemver(facts.candidate))
    return [`candidate version ${facts.candidate} is not valid semver`];
  if (!validSemver(facts.disk)) return [`working-tree version ${facts.disk} is not valid semver`];
  const sources = [
    { source: 'working-tree packages/cli/package.json', versions: [facts.disk] },
    { source: 'existing git tags', versions: versionsFromGitTags(facts.gitTags) },
    { source: 'published npm versions', versions: facts.npmVersions },
  ];
  return sources.flatMap(source => sourceViolation(facts.candidate, source));
}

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

export function npmPublishedVersions(packageName: string): string[] {
  const result = runCapture('npm', ['view', packageName, 'versions', '--json']);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout}\n${result.stderr}`;
    if (output.includes('E404')) return [];
    throw new Error(`npm view ${packageName} versions failed: ${result.stderr.trim()}`);
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (typeof parsed === 'string') return [parsed];
  if (Array.isArray(parsed))
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  throw new Error(`npm view ${packageName} versions returned unexpected JSON`);
}

export function assertReleaseVersion(facts: ReleaseVersionFacts): void {
  const violations = releaseVersionViolations(facts);
  if (violations.length > 0) {
    throw new Error(`refusing non-monotonic release version:\n${violations.join('\n')}`);
  }
}

function main(): void {
  const [candidate, disk, packageName] = process.argv.slice(2);
  if (!candidate || !disk || !packageName) {
    throw new Error(
      'usage: node scripts/check-release-version.ts <candidate> <disk-version> <package-name>'
    );
  }
  assertReleaseVersion({
    candidate,
    disk,
    gitTags: gitReleaseTags(),
    npmVersions: npmPublishedVersions(packageName),
  });
  console.log(`release version v${candidate} is greater than disk, git tags, and npm versions`);
}

const invokedAs = process.argv.at(1);
if (invokedAs && import.meta.url === pathToFileURL(invokedAs).href) {
  main();
}
