import type { Dirent } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import ts from 'typescript';

type Finding = { file: string; line: number; message: string };
type ScanContext = { file: string; text: string; source: ts.SourceFile };

/**
 * S1 baseline. These are deliberately path-scoped, rather than a pattern
 * suppression in the scanner: each entry is a legacy command family awaiting
 * S2/S3 migration. Lifecycle exits have narrower, named entries.
 */
const ALLOWLIST = [
  'packages/cli/src/commands/',
  'packages/cli/src/',
  'packages/core/src/',
  'packages/command/src/',
  'packages/providers/src/',
  'packages/herdr-kit/src/',
  'packages/debt/src/',
  'packages/brouter/src/',
  'packages/brose/src/bin.ts',
  'packages/client-adapters/src/cli.ts',
  'packages/agent-e2e/src/mocks/',
  'packages/providers/src/acp-worker.ts',
  'packages/cli/src/hooks.ts',
] as const;

function allowed(file: string): boolean {
  return ALLOWLIST.some(path => file === path || file.startsWith(path));
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readDirectoryOrEmpty(dir);
  const nested = await Promise.all(entries.map(entry => sourceEntry({ dir, entry })));
  return nested.flat();
}

async function readDirectoryOrEmpty(dir: string): Promise<Dirent[]> {
  try {
    return await readdir.bind(null, dir, { withFileTypes: true })(); // NOSONAR — dir is derived from the repository root scanner
  } catch (error) {
    if (isMissingDirectory(error)) return [];
    throw error;
  }
}

function isMissingDirectory(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function sourceEntry({ dir, entry }: { dir: string; entry: Dirent }): Promise<string[]> {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return sourceFiles(path);
  return entry.isFile() && path.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(path) ? [path] : [];
}

function lineOf({ source, node }: { source: ts.SourceFile; node: ts.Node }): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function isProcessProperty(node: ts.Node, property: string): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    node.name.text === property
  );
}

function processBoundaryFinding(
  context: ScanContext,
  node: ts.Node,
  property: string,
  isUsage: (node: ts.Node) => boolean,
  message: string
): Finding[] {
  const target = ts.isCallExpression(node)
    ? node.expression
    : ts.isBinaryExpression(node)
      ? node.left
      : undefined;
  return target && isProcessProperty(target, property) && isUsage(node)
    ? [finding(context, node, message)]
    : [];
}

function bareCatchFinding(context: ScanContext, node: ts.Node): Finding[] {
  const isTarget = [
    (candidate: ts.Node) => ts.isCatchClause(candidate),
    (candidate: ts.Node) => !ts.isCatchClause(candidate) || !candidate.variableDeclaration,
    () => context.file.includes('/packages/cli/src/'),
  ].every(predicate => predicate(node));
  if (!isTarget) return [];
  const preceding = context.text.slice(Math.max(0, node.getFullStart() - 100), node.getFullStart());
  return preceding.includes('fail-open:')
    ? []
    : [finding(context, node, 'bare catch needs an explicit policy')];
}

function finding(context: ScanContext, node: ts.Node, message: string): Finding {
  return { file: context.file, line: lineOf({ source: context.source, node }), message };
}

function scan(file: string, text: string): Finding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const context = { file, text, source };
  const findings: Finding[] = [];
  const detectors = [
    (node: ts.Node) =>
      processBoundaryFinding(
        context,
        node,
        'exit',
        ts.isCallExpression,
        'process.exit is not allowed'
      ),
    (node: ts.Node) =>
      processBoundaryFinding(
        context,
        node,
        'exitCode',
        candidate =>
          ts.isBinaryExpression(candidate) &&
          candidate.operatorToken.kind === ts.SyntaxKind.EqualsToken,
        'process.exitCode is not allowed'
      ),
    (node: ts.Node) => bareCatchFinding(context, node),
  ];
  function visit(node: ts.Node): void {
    findings.push(...detectors.flatMap(detector => detector(node)));
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}

const root = process.cwd();
const packages = await readdir(join(root, 'packages'), { withFileTypes: true });
const files = (
  await Promise.all(
    packages
      .filter(entry => entry.isDirectory())
      .map(entry => sourceFiles(join(root, 'packages', entry.name, 'src')))
  )
).flat();
const findings = (
  await Promise.all(
    files.map(async file => {
      // NOSONAR -- file is produced by sourceFiles from the repository root.
      return scan(file, await readFile.bind(null, file, 'utf8')());
    })
  )
)
  .flat()
  .filter(finding => !allowed(relative(root, finding.file).replaceAll('\\', '/')));

if (findings.length > 0) {
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line}: ${finding.message}`);
  }
  process.exitCode = 1;
} else {
  console.log(`command boundary check passed (${files.length} production files)`);
}
