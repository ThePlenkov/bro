import { execFileSync } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';

import { parseFrontmatter } from '@broject/brose';

import { ioExists, ioRead, ioReadDir } from './io.ts';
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

type LoadedSpec = { path: string; spec: NativeSpec; body: string };

/** Validate the native spec tree and its ownership contract. */
export function lintNativeSpecs(root: string, options: SpecLintOptions = {}): SpecLintResult {
  const findings: SpecLintFinding[] = [];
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
      const declared = typeof document.data.id === 'string' ? document.data.id : '';
      if (!path.endsWith('.spec.md') && !KEY_ID.test(declared)) continue;
      const spec = parseNativeSpec(body, options);
      result.push({ path: relativePath, spec, body: document.body });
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
  for (const item of specs) {
    const previous = seen.get(item.spec.id);
    if (previous !== undefined) {
      findings.push({
        code: 'duplicate-id',
        message: `${item.spec.id} is also declared by ${previous}`,
        path: item.path,
        field: 'id',
      });
    } else {
      seen.set(item.spec.id, item.path);
    }
    for (const alias of item.spec.aliases) {
      const owner = seen.get(alias);
      if (owner !== undefined && owner !== item.spec.id) {
        findings.push({
          code: 'alias-collision',
          message: `${alias} is used by ${owner} and ${item.spec.id}`,
          path: item.path,
          field: 'aliases',
        });
      } else {
        seen.set(alias, item.spec.id);
      }
    }
  }
}

function checkReferences(specs: readonly LoadedSpec[], findings: SpecLintFinding[]): void {
  const live = new Set(
    specs.filter(item => item.spec.status !== 'removed').map(item => item.spec.id)
  );
  const removed = new Set(
    specs.filter(item => item.spec.status === 'removed').map(item => item.spec.id)
  );
  for (const item of specs) {
    for (const field of ['parent', 'superseded-by'] as const) {
      const value = item.spec[field];
      if (value === undefined) continue;
      if (removed.has(value))
        findings.push({
          code: 'removed-reference',
          message: `${field} references removed ${value}`,
          path: item.path,
          field,
        });
      else if (!live.has(value))
        findings.push({
          code: 'dangling-reference',
          message: `${field} references unknown ${value}`,
          path: item.path,
          field,
        });
    }
    for (const reference of keyReferences(item.body)) {
      const target = reference.split('/', 1)[0] ?? reference;
      if (removed.has(target))
        findings.push({
          code: 'removed-reference',
          message: `body references removed ${reference}`,
          path: item.path,
        });
      else if (!live.has(target))
        findings.push({
          code: 'dangling-reference',
          message: `body references unknown ${reference}`,
          path: item.path,
        });
    }
  }
  checkCycles(specs, 'parent', findings);
  checkCycles(specs, 'superseded-by', findings);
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
  for (let index = 0; index < text.length; index += 1) {
    if (!isUpper(text[index] ?? '')) continue;
    let end = index;
    while (end < text.length && isKeyChar(text[end] ?? '')) end += 1;
    if (text[end] !== '-') continue;
    let number = end + 1;
    while (number < text.length && isDigit(text[number] ?? '')) number += 1;
    if (number === end + 1) continue;
    const value = text.slice(index, number);
    if (KEY_ID.test(value)) {
      const slash = text[number] === '/' ? partEnd(text, number + 1) : number;
      found.push(text.slice(index, slash));
    }
    index = number;
  }
  return found;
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
  const files = options.sourceFiles ?? gitFiles(root);
  for (const file of files) {
    const matches = specs.filter(item => item.spec.owns.some(pattern => globMatch(file, pattern)));
    if (matches.length === 0)
      findings.push({
        code: 'unowned-path',
        message: `no spec owns ${file}`,
        path: file,
        field: 'owns',
      });
    if (matches.length > 1)
      findings.push({
        code: 'overlapping-ownership',
        message: `${file} is owned by ${matches.map(item => item.spec.id).join(', ')}`,
        path: file,
        field: 'owns',
      });
  }
}

function gitFiles(root: string): string[] {
  try {
    return execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
}

function globMatch(path: string, pattern: string): boolean {
  const pathParts = path.split('/');
  const patternParts = pattern.split('/');
  return matchParts(pathParts, patternParts, 0, 0);
}

function matchParts(
  path: readonly string[],
  pattern: readonly string[],
  pi: number,
  si: number
): boolean {
  if (pi === pattern.length) return si === path.length;
  const part = pattern[pi];
  if (part === '**')
    return (
      matchParts(path, pattern, pi + 1, si) ||
      (si < path.length && matchParts(path, pattern, pi, si + 1))
    );
  return (
    si < path.length &&
    segmentMatch(path[si] ?? '', part ?? '') &&
    matchParts(path, pattern, pi + 1, si + 1)
  );
}

function segmentMatch(value: string, pattern: string): boolean {
  const memo = new Map<string, boolean>();
  const go = (vi: number, pi: number): boolean => {
    const key = `${vi}:${pi}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const result =
      pi === pattern.length
        ? vi === value.length
        : pattern[pi] === '*'
          ? go(vi, pi + 1) || (vi < value.length && go(vi + 1, pi))
          : pattern[pi] === '?'
            ? vi < value.length && go(vi + 1, pi + 1)
            : vi < value.length && value[vi] === pattern[pi] && go(vi + 1, pi + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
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
  let diffText = options.diffText ?? '';
  try {
    changed = execFileSync('git', ['-C', root, 'diff', '--name-only', '-M', `${base}...${head}`], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
    if (diffText === '') {
      diffText = execFileSync('git', ['-C', root, 'diff', `${base}...${head}`], {
        encoding: 'utf8',
      });
    }
  } catch {
    findings.push({ code: 'diff-unavailable', message: `cannot inspect diff ${base}...${head}` });
    return;
  }
  const touched = new Set(changed.filter(path => specs.some(spec => path === spec.path)));
  const exception = diffText.toLowerCase().includes('spec unchanged:');
  for (const file of changed.filter(path => !touched.has(path))) {
    const owner = specs.find(spec => spec.spec.owns.some(pattern => globMatch(file, pattern)));
    if (owner !== undefined && !exception)
      findings.push({
        code: 'missing-spec-touch',
        message: `${file} changed without touching ${owner.spec.id}`,
        path: file,
      });
  }
}

export const lintSpecs = lintNativeSpecs;
