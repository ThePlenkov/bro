import semver from 'semver';

export interface ReleaseVersionFacts {
  candidate: string;
  disk: string;
  gitTags: readonly string[];
  npmVersions: readonly string[];
  allowEqualExternal?: boolean;
}

interface VersionSource {
  source: string;
  versions: readonly string[];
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

function sourceViolation(
  candidate: string,
  { source, versions }: VersionSource,
  allowEqual: boolean
): string[] {
  const highest = highestVersion(versions);
  if (!highest) return [];
  const comparison = compareSemverVersions(candidate, highest);
  if (comparison > 0) return [];
  if (allowEqual) {
    if (comparison === 0) return [];
  }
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
  return sources.flatMap(source =>
    sourceViolation(facts.candidate, source, facts.allowEqualExternal === true)
  );
}

export function assertReleaseVersion(facts: ReleaseVersionFacts): void {
  const violations = releaseVersionViolations(facts);
  if (violations.length > 0) {
    throw new Error(`refusing non-monotonic release version:\n${violations.join('\n')}`);
  }
}
