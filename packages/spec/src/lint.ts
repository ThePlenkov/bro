import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { parseFrontmatter } from '@broject/brose';

import { ioExists, ioRead, ioReadDir, ioRealPath } from './io.ts';
import { type NativeSpec, type NativeSpecConfig, parseNativeSpec } from './native-schema.ts';
import { KEY_ID } from './schema.ts';

export type SpecLintFinding = {
  code: string;
  message: string;
  path?: string;
  field?: string;
};

export type SpecLintOptions = NativeSpecConfig & {
  /** Paths are relative to root. When omitted, git's tracked files are used. */
  sourceFiles?: readonly string[];
  base?: string;
  head?: string;
  /** A documented reason in the diff exempts code-only changes. */
  diffText?: string;
};

export type SpecLintResult = {
  findings: SpecLintFinding[];
  specs: readonly { path: string; spec: NativeSpec }[];
};

type LoadedSpec = { path: string; spec: NativeSpec; body: string; parts: string[] };

/** Validate the native spec tree and its ownership contract. */
export function lintNativeSpecs(root: string, options: SpecLintOptions = {}): SpecLintResult {
  const findings: SpecLintFinding[] = [];
  const configuredRoot = resolve(root, options.root ?? 'specs');
  if (!isInside(root, configuredRoot)) {
    findings.push({
      code: 'invalid-spec-root',
      message: 'sdd.dir must remain inside the repository',
    });
    return { findings, specs: [] };
  }
  const specs = readSpecs(root, options, findings);
  checkUniqueIds(specs, findings);
  checkReferences(specs, findings);
  checkOwnership(root, specs, options, findings);
  if (options.base !== undefined || options.head !== undefined) {
    checkDiff(root, specs, options, findings);
  }
  return { findings, specs: specs.map(({ path, spec }) => ({ path, spec })) };
}

function readSpecs(
  root: string,
  options: SpecLintOptions,
  findings: SpecLintFinding[]
): LoadedSpec[] {
  const dir = resolve(root, options.root ?? 'specs');
  const paths: string[] = [];
  collectMarkdown(dir, dir, paths);
  const result: LoadedSpec[] = [];
  for (const path of paths) {
    const relativePath = relative(root, path).split(sep).join('/');
    try {
      const body = ioRead(path);
      const document = parseFrontmatter(body);
      if (!isNativeCandidate(path, document.data)) continue;
      const spec = parseNativeSpec(body, options);
      result.push({ path: relativePath, spec, body: document.body, parts: partsFor(path) });
    } catch (error: unknown) {
      findings.push({
        code: 'invalid-spec',
        message: error instanceof Error ? error.message : String(error),
        path: relativePath,
      });
    }
  }
  return result;
}

function isInside(root: string, child: string): boolean {
  const rootReal = ioRealPath(resolve(root));
  const childReal = ioExists(child) ? ioRealPath(child) : resolve(child);
  return childReal === rootReal || childReal.startsWith(`${rootReal}${sep}`);
}

function isNativeCandidate(path: string, data: Record<string, unknown>): boolean {
  const template = data.template;
  if (typeof template === 'string' && template.startsWith('brotocol/spec@')) return true;
  if (path.endsWith(`${sep}spec.md`)) return true;
  const name = path.slice(path.lastIndexOf(sep) + 1);
  if (!name.endsWith('.md')) return false;
  const stem = name.slice(0, -3);
  const firstDash = stem.indexOf('-');
  const secondDash = firstDash < 0 ? -1 : stem.indexOf('-', firstDash + 1);
  const id = secondDash < 0 ? stem : stem.slice(0, secondDash);
  return KEY_ID.test(id);
}

function partsFor(path: string): string[] {
  const directory = dirname(path);
  if (path.endsWith(`${sep}spec.md`)) {
    return ioReadDir(directory)
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'spec.md')
      .map(entry => entry.name.replace(/\.spec\.md$|\.md$/u, ''));
  }
  return [];
}

function collectMarkdown(dir: string, root: string, paths: string[]): void {
  if (!ioExists(dir)) return;
  for (const entry of ioReadDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdown(path, root, paths);
    else if (entry.isFile() && entry.name.endsWith('.md')) paths.push(path);
  }
}

function checkUniqueIds(specs: readonly LoadedSpec[], findings: SpecLintFinding[]): void {
  const seen = new Map<string, string>();
  specs.forEach(item => {
    registerKey(item.spec.id, item, seen, findings, 'duplicate-id');
    item.spec.aliases.forEach(alias => {
      registerKey(alias, item, seen, findings, 'alias-collision');
    });
  });
}

function registerKey(
  key: string,
  item: LoadedSpec,
  seen: Map<string, string>,
  findings: SpecLintFinding[],
  code: string
): void {
  const previous = seen.get(key);
  if (previous !== undefined && previous !== item.spec.id) {
    findings.push({
      code,
      message:
        code === 'duplicate-id'
          ? `${key} is also declared by ${previous}`
          : `${key} is used by ${previous} and ${item.spec.id}`,
      path: item.path,
      field: code === 'duplicate-id' ? 'id' : 'aliases',
    });
    return;
  }
  seen.set(key, item.spec.id);
}

function checkReferences(specs: readonly LoadedSpec[], findings: SpecLintFinding[]): void {
  const live = referenceKeys(specs, false);
  const removed = referenceKeys(specs, true);
  findings.push(...specs.flatMap(item => referenceFindings(item, live, removed, specs)));
  checkCycles(specs, 'parent', findings);
  checkCycles(specs, 'superseded-by', findings);
}

function referenceFindings(
  item: LoadedSpec,
  live: ReadonlySet<string>,
  removed: ReadonlySet<string>,
  specs: readonly LoadedSpec[]
): SpecLintFinding[] {
  return [
    ...(['parent', 'superseded-by'] as const).flatMap(field => {
      const value = item.spec[field];
      if (value === undefined) return [];
      if (live.has(value) && !removed.has(value)) return [];
      const code = removed.has(value) ? 'removed-reference' : 'dangling-reference';
      const kind = removed.has(value) ? 'removed' : 'unknown';
      return [
        {
          code,
          message: `${field} references ${kind} ${value}`,
          path: item.path,
          field,
        },
      ];
    }),
    ...bodyReferenceFindings(item, live, removed, specs),
  ];
}

function bodyReferenceFindings(
  item: LoadedSpec,
  live: ReadonlySet<string>,
  removed: ReadonlySet<string>,
  specs: readonly LoadedSpec[]
): SpecLintFinding[] {
  return keyReferences(item.body).flatMap(reference => {
    const target = reference.split('/', 1)[0] ?? reference;
    if (target === item.spec.id) return [];
    const valid = live.has(target) && validPart(target, reference, specs);
    if (valid) return [];
    return [
      {
        code: removed.has(target) ? 'removed-reference' : 'dangling-reference',
        message: `body references ${removed.has(target) ? 'removed' : 'unknown'} ${reference}`,
        path: item.path,
      },
    ];
  });
}

function referenceKeys(specs: readonly LoadedSpec[], removed: boolean): Set<string> {
  return new Set(
    specs
      .filter(item => (item.spec.status === 'removed') === removed)
      .flatMap(item => [item.spec.id, ...item.spec.aliases])
  );
}

function validPart(target: string, reference: string, specs: readonly LoadedSpec[]): boolean {
  const part = reference.slice(target.length + 1);
  if (!reference.includes('/') || part.length === 0) return true;
  const owner = specs.find(item => item.spec.id === target || item.spec.aliases.includes(target));
  return owner?.parts.includes(part) ?? false;
}

function checkCycles(
  specs: readonly LoadedSpec[],
  field: 'parent' | 'superseded-by',
  findings: SpecLintFinding[]
): void {
  const links = new Map(specs.map(item => [item.spec.id, item.spec[field]]));
  for (const item of specs) {
    const visited = new Set<string>();
    let cursor: string | undefined = item.spec.id;
    while (cursor !== undefined) {
      if (visited.has(cursor)) {
        findings.push({
          code: 'cycle',
          message: `${field} cycle includes ${cursor}`,
          path: item.path,
          field,
        });
        break;
      }
      visited.add(cursor);
      cursor = links.get(cursor);
    }
  }
}

function keyReferences(text: string): string[] {
  const found: string[] = [];
  let index = 0;
  while (index < text.length) {
    const reference = readReference(text, index);
    if (reference !== undefined) {
      found.push(reference.value);
      index = reference.end + 1;
      continue;
    }
    index += 1;
  }
  return found;
}

function readReference(text: string, index: number): { value: string; end: number } | undefined {
  if (!isUpper(text[index] ?? '')) return undefined;
  const end = scanKey(text, index);
  if (text[end] !== '-') return undefined;
  const number = scanDigits(text, end + 1);
  const value = text.slice(index, number);
  if (number === end + 1 || !KEY_ID.test(value)) return undefined;
  const slash = text[number] === '/' ? partEnd(text, number + 1) : number;
  return { value: text.slice(index, slash), end: number };
}

function scanKey(text: string, start: number): number {
  let end = start;
  while (end < text.length && isKeyChar(text[end] ?? '')) end += 1;
  return end;
}

function scanDigits(text: string, start: number): number {
  let end = start;
  while (end < text.length && isDigit(text[end] ?? '')) end += 1;
  return end;
}

function partEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && isPartChar(text[end] ?? '')) end += 1;
  return end;
}
const isUpper = (value: string): boolean => value >= 'A' && value <= 'Z';
const isDigit = (value: string): boolean => value >= '0' && value <= '9';
const isKeyChar = (value: string): boolean => isUpper(value) || isDigit(value);
const isPartChar = (value: string): boolean =>
  isUpper(value) || isDigit(value) || value === '-' || value === '.' || value === '_';

function checkOwnership(
  root: string,
  specs: readonly LoadedSpec[],
  options: SpecLintOptions,
  findings: SpecLintFinding[]
): void {
  let files: readonly string[];
  try {
    files = options.sourceFiles ?? gitFiles(root);
  } catch (error: unknown) {
    findings.push({
      code: 'source-files-unavailable',
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  files = files.filter(file => !file.endsWith('.md'));
  findings.push(
    ...files.flatMap(file =>
      ownershipFindings(
        file,
        specs.filter(item => item.spec.status !== 'removed')
      )
    )
  );
}

function gitFiles(root: string): string[] {
  try {
    // NOSONAR typescript:S4036 — git is invoked with a fixed, non-writable PATH.
    return execFileSync('git', ['-C', root, 'ls-files', '-z'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' }, // NOSONAR typescript:S4036 — fixed system directories only.
    })
      .split('\0')
      .filter(Boolean);
  } catch (error: unknown) {
    throw new Error(
      `cannot inspect tracked files: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function globMatch(path: string, pattern: string): boolean {
  const pathParts = path.split('/');
  const normalized = pattern.replace(/\/$/u, '');
  const patternParts = normalized.split('/');
  if (pattern.endsWith('/')) patternParts.push('**');
  return matchParts(pathParts, patternParts, 0, 0);
}

function matchParts(
  path: readonly string[],
  pattern: readonly string[],
  pi: number,
  si: number
): boolean {
  const memo = new Map<string, boolean>();
  return matchMemo(path, pattern, pi, si, memo);
}

function matchMemo(
  path: readonly string[],
  pattern: readonly string[],
  pi: number,
  si: number,
  memo: Map<string, boolean>
): boolean {
  const key = `${pi}:${si}`;
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const result = matchPartsUncached(path, pattern, pi, si, memo);
  memo.set(key, result);
  return result;
}

function matchPartsUncached(
  path: readonly string[],
  pattern: readonly string[],
  pi: number,
  si: number,
  memo: Map<string, boolean>
): boolean {
  if (pi === pattern.length) return si === path.length;
  const part = pattern[pi];
  if (part === '**')
    return (
      matchMemo(path, pattern, pi + 1, si, memo) ||
      (si < path.length && matchMemo(path, pattern, pi, si + 1, memo))
    );
  return (
    si < path.length &&
    segmentMatch(path[si] ?? '', part ?? '') &&
    matchMemo(path, pattern, pi + 1, si + 1, memo)
  );
}

function ownershipFindings(file: string, matches: readonly LoadedSpec[]): SpecLintFinding[] {
  const owners = matches.filter(item => item.spec.owns.some(pattern => globMatch(file, pattern)));
  return [
    ...(owners.length === 0
      ? [{ code: 'unowned-path', message: `no spec owns ${file}`, path: file, field: 'owns' }]
      : []),
    ...(owners.length > 1
      ? [
          {
            code: 'overlapping-ownership',
            message: `${file} is owned by ${owners.map(item => item.spec.id).join(', ')}`,
            path: file,
            field: 'owns',
          },
        ]
      : []),
  ];
}

function segmentMatch(value: string, pattern: string): boolean {
  let valueIndex = 0;
  let patternIndex = 0;
  let star = -1;
  let retry = -1;
  while (valueIndex < value.length) {
    const token = pattern[patternIndex];
    if (token === '?' || token === value[valueIndex]) {
      valueIndex += 1;
      patternIndex += 1;
    } else if (token === '*') {
      star = patternIndex;
      retry = valueIndex;
      patternIndex += 1;
    } else if (star < 0) {
      return false;
    } else {
      patternIndex = star + 1;
      retry += 1;
      valueIndex = retry;
    }
  }
  while (pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

function checkDiff(
  root: string,
  specs: readonly LoadedSpec[],
  options: SpecLintOptions,
  findings: SpecLintFinding[]
): void {
  const base = options.base ?? 'HEAD^';
  const head = options.head ?? 'HEAD';
  let changed: string[] = [];
  try {
    // NOSONAR typescript:S4036 — git is invoked with a fixed, non-writable PATH.
    changed = execFileSync('git', ['-C', root, 'diff', '--name-only', '-M', `${base}...${head}`], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' }, // NOSONAR typescript:S4036 — fixed system directories only.
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    findings.push({ code: 'diff-unavailable', message: `cannot inspect diff ${base}...${head}` });
    return;
  }
  const specPaths = new Set(specs.flatMap(spec => [spec.path, ...partPaths(spec)]));
  const touched = new Set(changed.filter(path => specPaths.has(path)));
  const exception = (options.diffText ?? '').toLowerCase().includes('spec unchanged:');
  findings.push(
    ...changed
      .filter(file => !touched.has(file) && !file.endsWith('.md'))
      .flatMap(file => {
        const owner = specs.find(
          item =>
            item.spec.status !== 'removed' &&
            item.spec.owns.some(pattern => globMatch(file, pattern))
        );
        return owner !== undefined && !exception
          ? [
              {
                code: 'missing-spec-touch',
                message: `${file} changed without touching ${owner.spec.id}`,
                path: file,
              },
            ]
          : [];
      })
  );
}

function partPaths(spec: LoadedSpec): string[] {
  if (!spec.path.endsWith('/spec.md')) return [];
  return spec.parts.map(part => `${spec.path.slice(0, -'spec.md'.length)}${part}.md`);
}

export const lintSpecs = lintNativeSpecs;
