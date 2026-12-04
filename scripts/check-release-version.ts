#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export interface ReleaseVersionFacts {
  candidate: string;
  disk: string;
  gitTags: readonly string[];
  npmVersions: readonly string[];
}

interface SemverParts {
  major: bigint;
  minor: bigint;
  patch: bigint;
  prerelease?: string;
}

const IDENTIFIER_PATTERN = /^[0-9A-Za-z-]+$/;
const NUMERIC_IDENTIFIER_PATTERN = /^\d+$/;

function validCoreIdentifier(identifier: string): boolean {
  return identifier === '0' || !identifier.startsWith('0');
}

function validIdentifiers(value: string, enforceNumericLeadingZeros: boolean): boolean {
  return value.split('.').every(identifier => {
    if (!IDENTIFIER_PATTERN.test(identifier)) return false;
    if (!enforceNumericLeadingZeros || !NUMERIC_IDENTIFIER_PATTERN.test(identifier)) return true;
    return validCoreIdentifier(identifier);
  });
}

function parseSemver(version: string): SemverParts | null {
  const trimmed = version.trim();
  const plusIndex = trimmed.indexOf('+');
  if (plusIndex !== -1 && plusIndex !== trimmed.lastIndexOf('+')) return null;
  const coreAndPrerelease = plusIndex === -1 ? trimmed : trimmed.slice(0, plusIndex);
  const build = plusIndex === -1 ? undefined : trimmed.slice(plusIndex + 1);
  const hyphenIndex = coreAndPrerelease.indexOf('-');
  const core = hyphenIndex === -1 ? coreAndPrerelease : coreAndPrerelease.slice(0, hyphenIndex);
  const prerelease = hyphenIndex === -1 ? undefined : coreAndPrerelease.slice(hyphenIndex + 1);
  const coreParts = core.split('.');
  if (coreParts.length !== 3 || !coreParts.every(part => NUMERIC_IDENTIFIER_PATTERN.test(part)))
    return null;
  if (!coreParts.every(validCoreIdentifier)) return null;
  if (prerelease !== undefined && !validIdentifiers(prerelease, true)) return null;
  if (build !== undefined && !validIdentifiers(build, false)) return null;
  const [majorText = '', minorText = '', patchText = ''] = coreParts;
  return {
    major: BigInt(majorText),
    minor: BigInt(minorText),
    patch: BigInt(patchText),
    prerelease,
  };
}

function compareNumbers(left: bigint, right: bigint): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function comparePrereleaseIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return compareNumbers(BigInt(left), BigInt(right));
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function comparePrerelease(left?: string, right?: string): number {
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  const leftParts = left.split('.');
  const rightParts = right.split('.');
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts.at(index);
    const rightPart = rightParts.at(index);
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const compared = comparePrereleaseIdentifier(leftPart, rightPart);
    if (compared !== 0) return compared;
  }
  return 0;
}

export function compareSemverVersions(left: string, right: string): number {
  const leftVersion = parseSemver(left);
  const rightVersion = parseSemver(right);
  if (!leftVersion || !rightVersion) {
    throw new Error(`invalid semver comparison: ${left} <> ${right}`);
  }
  const major = compareNumbers(leftVersion.major, rightVersion.major);
  if (major !== 0) return major;
  const minor = compareNumbers(leftVersion.minor, rightVersion.minor);
  if (minor !== 0) return minor;
  const patch = compareNumbers(leftVersion.patch, rightVersion.patch);
  if (patch !== 0) return patch;
  return comparePrerelease(leftVersion.prerelease, rightVersion.prerelease);
}

function versionsFromGitTags(tags: readonly string[]): string[] {
  return tags.flatMap(tag => {
    const version = tag.startsWith('v') ? tag.slice(1) : tag;
    return parseSemver(version) ? [version] : [];
  });
}

export function releaseVersionViolations(facts: ReleaseVersionFacts): string[] {
  if (!parseSemver(facts.candidate))
    return [`candidate version ${facts.candidate} is not valid semver`];
  if (!parseSemver(facts.disk)) return [`working-tree version ${facts.disk} is not valid semver`];
  const existing = [
    { source: 'working-tree packages/cli/package.json', versions: [facts.disk] },
    { source: 'existing git tags', versions: versionsFromGitTags(facts.gitTags) },
    { source: 'published npm versions', versions: [...facts.npmVersions] },
  ];
  return existing.flatMap(({ source, versions }) =>
    versions.flatMap(version => {
      if (!parseSemver(version)) return [];
      return compareSemverVersions(facts.candidate, version) <= 0
        ? [`candidate v${facts.candidate} is not greater than ${source} v${version}`]
        : [];
    })
  );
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
