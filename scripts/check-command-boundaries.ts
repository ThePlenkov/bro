import type { Dirent } from 'node:fs';
import { opendir, readFile, readdir } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import ts from 'typescript';

type Finding = { file: string; line: number; message: string };
type ScanContext = { file: string; text: string; source: ts.SourceFile };
type Rule = (context: ScanContext, node: ts.Node) => Finding | undefined;

/**
 * S1 baseline. These are deliberately path-scoped, rather than a pattern
 * suppression in the scanner: each entry is a legacy command family awaiting
 * S2/S3 migration. Lifecycle exits have narrower, named entries.
 */
const ALLOWLIST = [
  'packages/cli/src/commands/',
  'packages/cli/src/',
  'packages/core/src/',
  'packages/providers/src/otel.ts',
  'packages/herdr-kit/src/',
  'packages/debt/src/',
  'packages/brouter/src/cli.ts',
  'packages/brose/src/bin.ts',
  'packages/client-adapters/src/cli.ts',
  'packages/agent-e2e/src/mocks/',
  'packages/command/src/fixtures/cli.ts',
  'packages/providers/src/acp-worker.ts',
  'packages/cli/src/hooks.ts',
] as const;

const root = process.cwd();

function allowed(file: string): boolean {
  return ALLOWLIST.some(path => file === path || file.startsWith(path));
}

async function sourceFiles(segments: string[]): Promise<string[]> {
  const entries: Dirent[] = [];
  try {
    // The repository root and source-tree anchor stay visible at this fs call
    // site. Remaining segments come only from this anchored directory walk.
    const directory = await opendir(resolve(root, 'packages', ...segments));
    for await (const entry of directory) entries.push(entry);
  } catch (error) {
    if (isMissingDirectory(error)) return [];
    throw error;
  }
  const nested = await Promise.all(entries.map(entry => sourceEntry(segments, entry)));
  return nested.flat();
}

async function sourceEntry(segments: string[], entry: Dirent): Promise<string[]> {
  const nextSegments = [...segments, entry.name];
  const path = resolve(root, 'packages', ...nextSegments);
  if (entry.isDirectory()) return sourceFiles(nextSegments);
  return entry.isFile() && path.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(path) ? [path] : [];
}

function isMissingDirectory(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function finding(context: ScanContext, node: ts.Node, message: string): Finding {
  return {
    file: context.file,
    line: context.source.getLineAndCharacterOfPosition(node.getStart(context.source)).line + 1,
    message,
  };
}

function isProcessProperty(node: ts.Node, property: string): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    node.name.text === property
  );
}

type ProcessRule = {
  property: string;
  target: (node: ts.Node) => ts.Node | undefined;
  matches: (node: ts.Node) => boolean;
  message: string;
};

const processRules = {
  exit: {
    property: 'exit',
    target: node => (ts.isCallExpression(node) ? node.expression : undefined),
    matches: ts.isCallExpression,
    message: 'process.exit is not allowed',
  },
  exitCode: {
    property: 'exitCode',
    target: node => (ts.isBinaryExpression(node) ? node.left : undefined),
    matches: node =>
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken,
    message: 'process.exitCode is not allowed',
  },
} satisfies Record<string, ProcessRule>;

function processBoundaryRule(rule: ProcessRule): Rule {
  return (context, node) => {
    const target = rule.target(node);
    return target && isProcessProperty(target, rule.property) && rule.matches(node)
      ? finding(context, node, rule.message)
      : undefined;
  };
}

function isCliBareCatch(context: ScanContext, node: ts.Node): node is ts.CatchClause {
  return (
    ts.isCatchClause(node) &&
    !node.variableDeclaration &&
    context.file.includes('/packages/cli/src/')
  );
}

function hasFailOpenPolicy(context: ScanContext, node: ts.CatchClause): boolean {
  const preceding = context.text.slice(Math.max(0, node.getFullStart() - 100), node.getFullStart());
  return preceding.includes('fail-open:');
}

function bareCatchRule(context: ScanContext, node: ts.Node): Finding | undefined {
  if (!isCliBareCatch(context, node) || hasFailOpenPolicy(context, node)) return undefined;
  return finding(context, node, 'bare catch needs an explicit policy');
}

const rulesByKind: Partial<Record<ts.SyntaxKind, Rule[]>> = {
  [ts.SyntaxKind.CallExpression]: [processBoundaryRule(processRules.exit)],
  [ts.SyntaxKind.BinaryExpression]: [processBoundaryRule(processRules.exitCode)],
  [ts.SyntaxKind.CatchClause]: [bareCatchRule],
};

function scan(file: string, text: string): Finding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const context = { file, text, source };
  const findings: Finding[] = [];
  function visit(node: ts.Node): void {
    for (const rule of rulesByKind[node.kind] ?? []) {
      const result = rule(context, node);
      if (result) findings.push(result);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}

const packageEntries = await readdir(resolve(root, 'packages'), { withFileTypes: true });
const files = (
  await Promise.all(
    packageEntries
      .filter(entry => entry.isDirectory())
      .map(entry => sourceFiles([entry.name, 'src']))
  )
).flat();
const findings = (
  await Promise.all(
    files.map(async file =>
      scan(
        file,
        // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
        await readFile(resolve(root, 'packages', relative(resolve(root, 'packages'), file)), 'utf8')
      )
    )
  )
)
  .flat()
  .filter(result => !allowed(relative(root, result.file).replaceAll('\\', '/')));

if (findings.length > 0) {
  for (const result of findings) {
    console.error(`${result.file}:${result.line}: ${result.message}`);
  }
  process.exitCode = 1;
} else {
  console.log(`command boundary check passed (${files.length} production files)`);
}
