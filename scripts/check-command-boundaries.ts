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
const ALLOWLIST: ReadonlyArray<{
  path: string;
  owner: string;
  reason: string;
}> = [
  {
    path: 'packages/cli/src/commands/',
    owner: 'cli',
    reason: 'legacy command migration',
  },
  {
    path: 'packages/cli/src/',
    owner: 'cli',
    reason: 'legacy mounted host migration',
  },
  {
    path: 'packages/core/src/',
    owner: 'core',
    reason: 'legacy library migration',
  },
  {
    path: 'packages/command/src/',
    owner: 'command',
    reason: 'secondary host; S4',
  },
  {
    path: 'packages/providers/src/',
    owner: 'providers',
    reason: 'secondary host; S4',
  },
  {
    path: 'packages/herdr-kit/src/',
    owner: 'herdr',
    reason: 'secondary host; S4',
  },
  {
    path: 'packages/debt/src/',
    owner: 'debt',
    reason: 'legacy command migration',
  },
  {
    path: 'packages/brouter/src/',
    owner: 'brouter',
    reason: 'secondary host; S4',
  },
  {
    path: 'packages/brose/src/bin.ts',
    owner: 'cli',
    reason: 'standalone entrypoint; S4',
  },
  {
    path: 'packages/client-adapters/src/cli.ts',
    owner: 'cli',
    reason: 'standalone entrypoint; S4',
  },
  {
    path: 'packages/agent-e2e/src/mocks/',
    owner: 'test',
    reason: 'fixture subprocess',
  },
  {
    path: 'packages/providers/src/acp-worker.ts',
    owner: 'providers',
    reason: 'worker watchdog',
  },
  {
    path: 'packages/cli/src/hooks.ts',
    owner: 'cli',
    reason: 'hook entrypoint',
  },
];

function allowed(file: string): boolean {
  return ALLOWLIST.some(entry => file === entry.path || file.startsWith(entry.path));
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readDirectoryOrEmpty(dir);
  const nested = await Promise.all(entries.map(entry => sourceEntry({ dir, entry })));
  return nested.flat();
}

async function readDirectoryOrEmpty(dir: string): Promise<Dirent[]> {
  try {
    return await /* NOSONAR — dir is rooted at the repository */ readdir(dir, {
      withFileTypes: true,
    });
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

function processExitFinding(context: ScanContext, node: ts.Node): Finding[] {
  const isExit = ts.isCallExpression(node) && isProcessProperty(node.expression, 'exit');
  return isExit ? [finding(context, node, 'process.exit is not allowed')] : [];
}

function processExitCodeFinding(context: ScanContext, node: ts.Node): Finding[] {
  const isExitCode = ts.isBinaryExpression(node) && isProcessProperty(node.left, 'exitCode');
  return isExitCode ? [finding(context, node, 'process.exitCode is not allowed')] : [];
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
    (node: ts.Node) => processExitFinding(context, node),
    (node: ts.Node) => processExitCodeFinding(context, node),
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
      return scan(file, await readFile(file, 'utf8')); // NOSONAR -- sourceFiles validates repository path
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
