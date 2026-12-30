/**
 * setup-config-eval — BRO-64 setup-time transpile-and-execute evaluation.
 *
 * The evaluator is intentionally synchronous and in-memory: TypeScript is
 * transpiled by the pinned compiler dependency, relative modules are loaded
 * from the statically scanned closure through one per-evaluation module
 * cache, and no compiled output is written or reused across setup runs.
 * Restricted (project-trust-class) config is mechanically unable to require
 * or import outside its scanned repository closure; BRO-65/66's future
 * artifact-verified preset loader is an injected seam, never a hardcoded
 * package list.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { runInThisContext } from 'node:vm';
import type * as ts from 'typescript';
import { ioPathKind, ioReadRegularFileBytes, ioRealpath } from './io.ts';
import { SetupResolutionError } from './setup-error.ts';
import {
  composeConfig,
  defineConfig,
  validateSetupConfigShape,
  type BroSetupConfig,
} from './setup-config.ts';
import { comparePathBytes } from './tree-manifest.ts';

type TypeScriptApi = typeof import('typescript');

let cachedTypescript: TypeScriptApi | undefined;

/** The transpiler is pinned in package.json and loaded only on the setup
 *  path. Lazy loading keeps runtime bootstraps and host adapters from
 *  paying the compiler's startup/bundle cost when they never evaluate
 *  config. */
function typescript(): TypeScriptApi {
  if (cachedTypescript === undefined) {
    cachedTypescript = createRequire(import.meta.url)('typescript') as TypeScriptApi;
  }
  return cachedTypescript;
}

/** BRO-65/66 artifact-verification seam. A resolver may answer true only
 *  for packages whose trust tier is verified/core and whose pinned artifact
 *  integrity has already been established; `load` must return that verified
 *  artifact's module exports, not a mutable node_modules lookup. */
export interface VerifiedPresetResolver {
  isVerified(specifier: string): boolean;
  load(specifier: string): unknown;
}

export interface SetupConfigEvalOptions {
  /** Root used for repository-relative canonical hashing and, when
   *  restricted, the boundary no closure member may escape. Defaults to
   *  the config file's directory. */
  root?: string;
  /** Project-trust-class config is restricted. This defaults true so a
   *  caller must explicitly choose the operator-trusted unrestricted path. */
  restricted?: boolean;
  /** When set, the exact transitive content hash that approved this scan.
   *  Comparison happens after graph scan and before execution against the
   *  same in-memory bytes, closing the approve/hash→execute race. */
  expectedHash?: string;
  verifiedPresets?: VerifiedPresetResolver;
}

export interface SetupConfigHash {
  hash: string;
  /** normalized root-relative paths in canonical byte order. */
  closure: string[];
}

export interface SetupConfigEvaluation extends SetupConfigHash {
  path: string;
  config: BroSetupConfig;
}

interface ConfigGraph {
  entry: string;
  root: string;
  restricted: boolean;
  files: Map<string, Buffer>;
  edges: Map<string, string>;
  hasDynamicImport: boolean;
  verifiedPresets?: VerifiedPresetResolver;
}

interface ConfigFailure {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

function configError(failure: ConfigFailure): never {
  throw new SetupResolutionError({
    code: failure.code,
    severity: 'error',
    message: failure.message,
    details: failure.details,
  });
}

interface ModuleReference {
  parent: string;
  specifier: string;
}

interface ImportViolation extends ModuleReference {
  reason: string;
}

function forbiddenImport(violation: ImportViolation): never {
  configError({
    code: 'config.forbidden_import',
    message: `${violation.parent} may not import ${violation.specifier}: ${violation.reason}`,
    details: {
      path: violation.parent,
      specifier: violation.specifier,
      reason: violation.reason,
    },
  });
}

interface DynamicImportViolation {
  path: string;
  reason: string;
}

function dynamicImport(violation: DynamicImportViolation): never {
  configError({
    code: 'config.dynamic_import',
    message: `${violation.path} is not statically scannable: ${violation.reason}`,
    details: {
      path: violation.path,
      reason: violation.reason,
    },
  });
}

interface ScanContext {
  path: string;
  imports: string[];
  restricted: boolean;
  dynamic: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier === '.\\' ||
    specifier === '..\\' ||
    specifier.startsWith('.\\') ||
    specifier.startsWith('..\\')
  );
}

function isAbsoluteSpecifier(specifier: string): boolean {
  return isAbsolute(specifier) || specifier.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(specifier);
}

function edgeKey(reference: ModuleReference): string {
  return JSON.stringify([reference.parent, reference.specifier]);
}

interface PathWithinRoot {
  path: string;
  root: string;
}

function canonicalWithin(input: PathWithinRoot): boolean {
  const rel = relative(input.root, input.path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalPath(path: string, graph: Pick<ConfigGraph, 'root' | 'restricted'>): string {
  let real: string;
  try {
    real = ioRealpath(path);
  } catch (err) {
    configError({
      code: 'config.import_unresolved',
      message: `${path} cannot be resolved: ${(err as Error).message}`,
      details: { path },
    });
  }
  if (graph.restricted && !canonicalWithin({ path: real, root: graph.root })) {
    forbiddenImport({ parent: path, specifier: real, reason: 'path escapes the repository root' });
  }
  return real;
}

const MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];

const EXTENSION_EQUIVALENTS = new Map<string, string[]>([
  ['.js', ['.ts', '.tsx', '.js']],
  ['.mjs', ['.mts', '.mjs']],
  ['.cjs', ['.cts', '.cjs']],
]);

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function fileCandidates(base: string): string[] {
  const ext = extname(base);
  const equivalents = EXTENSION_EQUIVALENTS.get(ext) ?? [];
  const substituted = equivalents.map(candidate => `${base.slice(0, -ext.length)}${candidate}`);
  const suffixed = MODULE_EXTENSIONS.map(candidate => `${base}${candidate}`);
  return unique([base, ...substituted, ...suffixed]);
}

function indexCandidates(base: string): string[] {
  return MODULE_EXTENSIONS.map(ext => resolve(base, `index${ext}`));
}

function firstRegularFile(candidates: string[]): string | null {
  return candidates.find(candidate => ioPathKind(candidate) === 'file') ?? null;
}

function existingModuleFile(base: string): string | null {
  const direct = firstRegularFile(fileCandidates(base));
  if (direct !== null) return direct;
  if (ioPathKind(base) !== 'directory') return null;
  return firstRegularFile(indexCandidates(base));
}

function resolveRelativeModule(reference: ModuleReference, graph: ConfigGraph): string {
  const base = resolve(dirname(reference.parent), reference.specifier);
  if (graph.restricted && !canonicalWithin({ path: base, root: graph.root })) {
    forbiddenImport({ ...reference, reason: 'path escapes the repository root' });
  }
  const found = existingModuleFile(base);
  if (found === null) {
    configError({
      code: 'config.import_unresolved',
      message: `${reference.parent} imports unresolved module ${reference.specifier}`,
      details: {
        path: reference.parent,
        specifier: reference.specifier,
      },
    });
  }
  return canonicalPath(found, graph);
}

function literalSpecifier(node: ts.Expression | undefined): string | null {
  if (node !== undefined && typescript().isStringLiteral(node)) return node.text;
  if (node !== undefined && typescript().isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function addLiteralImport(
  node: ts.Expression | undefined,
  scan: ScanContext,
  context: string
): void {
  const specifier = literalSpecifier(node);
  if (specifier === null) {
    dynamicImport({ path: scan.path, reason: `${context} has a non-literal specifier` });
  }
  scan.imports.push(specifier);
}

function calleeName(expression: ts.Expression): string {
  if (typescript().isIdentifier(expression)) return expression.text;
  if (!typescript().isPropertyAccessExpression(expression)) return '';
  if (!typescript().isIdentifier(expression.expression)) return '';
  if (expression.expression.text !== 'globalThis') return '';
  return expression.name.text;
}

function scanDynamicImport(node: ts.CallExpression, scan: ScanContext): boolean {
  if (node.expression.kind !== typescript().SyntaxKind.ImportKeyword) return false;
  scan.dynamic = true;
  const specifier = literalSpecifier(node.arguments[0]);
  if (specifier !== null) {
    scan.imports.push(specifier);
    return true;
  }
  if (scan.restricted) {
    dynamicImport({ path: scan.path, reason: 'dynamic import has a non-literal specifier' });
  }
  return true;
}

const FORBIDDEN_PROJECT_EVALUATORS = new Set(['require', 'eval']);

function isDirectCallee(expression: ts.Expression, name: string): boolean {
  return typescript().isIdentifier(expression) && expression.text === name;
}

function scanRequireCall(node: ts.CallExpression, scan: ScanContext): boolean {
  if (!isDirectCallee(node.expression, 'require')) return false;
  if (scan.restricted) {
    dynamicImport({ path: scan.path, reason: 'require is forbidden in project config' });
  }
  const specifier = literalSpecifier(node.arguments[0]);
  if (specifier !== null) scan.imports.push(specifier);
  return true;
}

function scanCallExpression(node: ts.CallExpression, scan: ScanContext): void {
  if (scanDynamicImport(node, scan)) return;
  if (scanRequireCall(node, scan)) return;
  if (!scan.restricted) return;
  const callee = calleeName(node.expression);
  if (!FORBIDDEN_PROJECT_EVALUATORS.has(callee)) return;
  dynamicImport({ path: scan.path, reason: `${callee} is forbidden in project config` });
}

function scanImportType(node: ts.ImportTypeNode, scan: ScanContext): void {
  const argument = node.argument;
  const literal = typescript().isLiteralTypeNode(argument) ? argument.literal : undefined;
  const specifier =
    literal !== undefined && typescript().isStringLiteral(literal) ? literal.text : null;
  if (specifier !== null) {
    scan.imports.push(specifier);
    return;
  }
  if (scan.restricted) {
    dynamicImport({ path: scan.path, reason: 'import type has a non-literal specifier' });
  }
}

function scanImportEquals(node: ts.ImportEqualsDeclaration, scan: ScanContext): void {
  if (!typescript().isExternalModuleReference(node.moduleReference)) return;
  const specifier = literalSpecifier(node.moduleReference.expression);
  if (specifier !== null) {
    scan.imports.push(specifier);
    return;
  }
  if (scan.restricted) {
    dynamicImport({ path: scan.path, reason: 'import-equals has a non-literal specifier' });
  }
}

function insideFunction(node: ts.Node): boolean {
  let parent = node.parent as ts.Node | undefined;
  while (parent !== undefined) {
    if (typescript().isSourceFile(parent)) return false;
    if (typescript().isFunctionLike(parent)) return true;
    parent = parent.parent as ts.Node | undefined;
  }
  return false;
}

function isTopLevelAwait(node: ts.Node): boolean {
  if (insideFunction(node)) return false;
  if (typescript().isAwaitExpression(node)) return true;
  if (!typescript().isForOfStatement(node)) return false;
  return node.awaitModifier !== undefined;
}

function scanTopLevelAwait(node: ts.Node, scan: ScanContext): void {
  if (!isTopLevelAwait(node)) return;
  configError({
    code: 'config.transpile_failed',
    message: `${scan.path} uses top-level await, which the synchronous setup evaluator cannot represent`,
    details: { path: scan.path },
  });
}

let cachedNameOnlyKinds: Set<ts.SyntaxKind> | undefined;

function nameOnlyKinds(): Set<ts.SyntaxKind> {
  cachedNameOnlyKinds ??= new Set([
    typescript().SyntaxKind.PropertyAccessExpression,
    typescript().SyntaxKind.PropertyAssignment,
    typescript().SyntaxKind.PropertySignature,
    typescript().SyntaxKind.PropertyDeclaration,
    typescript().SyntaxKind.MethodSignature,
    typescript().SyntaxKind.MethodDeclaration,
    typescript().SyntaxKind.GetAccessor,
    typescript().SyntaxKind.SetAccessor,
    typescript().SyntaxKind.EnumMember,
  ]);
  return cachedNameOnlyKinds;
}

function isNameOnlyIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (typescript().isImportSpecifier(parent)) return true;
  if (typescript().isExportSpecifier(parent)) return true;
  if (!nameOnlyKinds().has(parent.kind)) return false;
  return (parent as ts.NamedDeclaration).name === node;
}

function scanForbiddenIdentifier(node: ts.Node, scan: ScanContext): void {
  if (!scan.restricted) return;
  if (!typescript().isIdentifier(node)) return;
  if (!FORBIDDEN_PROJECT_EVALUATORS.has(node.text)) return;
  if (isNameOnlyIdentifier(node)) return;
  dynamicImport({ path: scan.path, reason: `${node.text} is forbidden in project config` });
}

function scanModuleDeclaration(node: ts.Node, scan: ScanContext): void {
  if (typescript().isImportDeclaration(node)) {
    addLiteralImport(node.moduleSpecifier, scan, 'import declaration');
  }
  if (typescript().isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
    addLiteralImport(node.moduleSpecifier, scan, 're-export declaration');
  }
}

function scanSpecialForm(node: ts.Node, scan: ScanContext): void {
  if (typescript().isImportEqualsDeclaration(node)) scanImportEquals(node, scan);
  if (typescript().isCallExpression(node)) scanCallExpression(node, scan);
  if (typescript().isImportTypeNode(node)) scanImportType(node, scan);
}

function scanNode(node: ts.Node, scan: ScanContext): void {
  scanTopLevelAwait(node, scan);
  scanForbiddenIdentifier(node, scan);
  scanModuleDeclaration(node, scan);
  scanSpecialForm(node, scan);
}

interface SourceFileInput {
  path: string;
  text: string;
  restricted: boolean;
}

interface ScannedImports {
  specifiers: string[];
  dynamic: boolean;
}

function scanImports(input: SourceFileInput): ScannedImports {
  const source = typescript().createSourceFile(
    input.path,
    input.text,
    typescript().ScriptTarget.Latest,
    true,
    typescript().ScriptKind.TS
  );
  const scan: ScanContext = {
    path: input.path,
    imports: [],
    restricted: input.restricted,
    dynamic: false,
  };
  const visit = (node: ts.Node): void => {
    scanNode(node, scan);
    typescript().forEachChild(node, visit);
  };
  visit(source);
  return { specifiers: scan.imports, dynamic: scan.dynamic };
}

/** The config API of the already-executing bootstrap core. This is not a
 *  node_modules lookup: project config receives exactly these host-owned
 *  helpers, so a repository cannot influence what `@broject/core` means. */
const BOOTSTRAP_CORE_SPECIFIER = '@broject/core';
const BOOTSTRAP_CONFIG_EXPORTS = {
  __esModule: true,
  composeConfig,
  defineConfig,
} as const;

function isBootstrapCoreImport(specifier: string): boolean {
  return specifier === BOOTSTRAP_CORE_SPECIFIER;
}

function validatePackageImport(reference: ModuleReference, graph: ConfigGraph): void {
  if (isAbsoluteSpecifier(reference.specifier)) {
    forbiddenImport({ ...reference, reason: 'absolute paths are forbidden in project config' });
  }
  if (isBootstrapCoreImport(reference.specifier)) return;
  if (graph.verifiedPresets?.isVerified(reference.specifier) !== true) {
    forbiddenImport({
      ...reference,
      reason: 'only artifact-verified core/verified presets may be imported',
    });
  }
}

interface ScannedSource {
  path: string;
  bytes: Buffer;
}

function importsInFile(file: ScannedSource, graph: ConfigGraph): ScannedImports {
  if (extname(file.path) === '.json') return { specifiers: [], dynamic: false };
  return scanImports({
    path: file.path,
    text: file.bytes.toString('utf8'),
    restricted: graph.restricted,
  });
}

function registerScannedImport(
  reference: ModuleReference,
  graph: ConfigGraph,
  queue: string[]
): void {
  if (!isRelativeSpecifier(reference.specifier)) {
    if (graph.restricted) validatePackageImport(reference, graph);
    return;
  }
  const target = resolveRelativeModule(reference, graph);
  graph.edges.set(edgeKey(reference), target);
  if (!graph.files.has(target)) queue.push(target);
}

interface GraphScanInput {
  path: string;
  graph: ConfigGraph;
  queue: string[];
}

function scanGraphFile(input: GraphScanInput): void {
  const bytes = ioReadRegularFileBytes(input.path).bytes;
  input.graph.files.set(input.path, bytes);
  const scanned = importsInFile({ path: input.path, bytes }, input.graph);
  input.graph.hasDynamicImport ||= scanned.dynamic;
  for (const specifier of scanned.specifiers) {
    registerScannedImport({ parent: input.path, specifier }, input.graph, input.queue);
  }
}

interface ConfigGraphInput {
  entry: string;
  options: SetupConfigEvalOptions;
}

function scanGraph(input: ConfigGraphInput): ConfigGraph {
  const { entry, options } = input;
  const root = ioRealpath(resolve(options.root ?? dirname(entry)));
  const restricted = options.restricted ?? true;
  const graph: ConfigGraph = {
    entry: '',
    root,
    restricted,
    files: new Map(),
    edges: new Map(),
    hasDynamicImport: false,
    ...(options.verifiedPresets === undefined ? {} : { verifiedPresets: options.verifiedPresets }),
  };
  graph.entry = canonicalPath(resolve(entry), graph);
  const queue = [graph.entry];
  for (const path of queue) {
    if (graph.files.has(path)) continue;
    scanGraphFile({ path, graph, queue });
  }
  return graph;
}

function normalizedRelative(input: PathWithinRoot): string {
  return relative(input.root, input.path).split(sep).join('/');
}

function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hashClosure(graph: ConfigGraph): SetupConfigHash {
  const rows = [...graph.files.entries()]
    .map(([path, bytes]) => ({
      rel: normalizedRelative({ root: graph.root, path }),
      sha: sha256Bytes(bytes),
    }))
    .sort((a, b) => comparePathBytes(a.rel, b.rel));
  const canonical = rows.map(row => `${row.rel}\0${row.sha}\0`).join('');
  return { hash: sha256Bytes(Buffer.from(canonical, 'utf8')), closure: rows.map(row => row.rel) };
}

interface TranspileInput {
  path: string;
  text: string;
}

function transpileFileName(path: string): string {
  if (path.endsWith('.mts')) return `${path.slice(0, -'.mts'.length)}.ts`;
  if (path.endsWith('.mjs')) return `${path.slice(0, -'.mjs'.length)}.js`;
  return path;
}

function transpile(input: TranspileInput): string {
  const output = typescript().transpileModule(input.text, {
    compilerOptions: {
      module: typescript().ModuleKind.CommonJS,
      target: typescript().ScriptTarget.ES2022,
      esModuleInterop: true,
      importHelpers: false,
    },
    fileName: transpileFileName(input.path),
    reportDiagnostics: true,
  });
  const errors = (output.diagnostics ?? []).filter(
    diagnostic => diagnostic.category === typescript().DiagnosticCategory.Error
  );
  if (errors.length > 0) {
    const message = typescript().flattenDiagnosticMessageText(errors[0].messageText, '\n');
    configError({
      code: 'config.transpile_failed',
      message: `${input.path} does not transpile: ${message}`,
      details: {
        path: input.path,
        diagnostic: message,
      },
    });
  }
  return output.outputText;
}

type ModuleRecord = { exports: unknown };
type ModuleFactory = (
  exports: unknown,
  require: (specifier: string) => unknown,
  module: ModuleRecord,
  filename: string,
  dirname: string,
  defineConfigFn: typeof defineConfig,
  composeConfigFn: typeof composeConfig
) => void;

interface RuntimeRequest {
  reference: ModuleReference;
  graph: ConfigGraph;
}

function loadVerifiedPreset(request: RuntimeRequest): unknown {
  const resolver = request.graph.verifiedPresets;
  if (resolver === undefined) {
    forbiddenImport({ ...request.reference, reason: 'preset is not artifact-verified' });
  }
  if (!resolver.isVerified(request.reference.specifier)) {
    forbiddenImport({ ...request.reference, reason: 'preset is not artifact-verified' });
  }
  return resolver.load(request.reference.specifier);
}

function trustedRequire(reference: ModuleReference): unknown {
  return createRequire(reference.parent)(reference.specifier);
}

function requireRestrictedPackage(request: RuntimeRequest): unknown {
  const { reference } = request;
  if (isAbsoluteSpecifier(reference.specifier)) {
    forbiddenImport({ ...reference, reason: 'absolute paths are forbidden in project config' });
  }
  if (isBootstrapCoreImport(reference.specifier)) return BOOTSTRAP_CONFIG_EXPORTS;
  return loadVerifiedPreset(request);
}

function resolveRuntimeRelative(request: RuntimeRequest): string {
  const { reference, graph } = request;
  const scanned = graph.edges.get(edgeKey(reference));
  if (scanned !== undefined) return scanned;
  if (graph.restricted) {
    forbiddenImport({ ...reference, reason: 'module was not in the statically scanned closure' });
  }
  return resolveRelativeModule(reference, graph);
}

interface RequireContext {
  parent: string;
  graph: ConfigGraph;
  evaluateModule: (path: string) => ModuleRecord;
}

function makeRequire(context: RequireContext): (specifier: string) => unknown {
  return specifier => {
    const reference = { parent: context.parent, specifier };
    if (isRelativeSpecifier(specifier)) {
      return context.evaluateModule(resolveRuntimeRelative({ reference, graph: context.graph }))
        .exports;
    }
    if (isBootstrapCoreImport(specifier)) return BOOTSTRAP_CONFIG_EXPORTS;
    if (context.graph.restricted) {
      return requireRestrictedPackage({ reference, graph: context.graph });
    }
    return trustedRequire(reference);
  };
}

interface ExecuteModuleInput {
  path: string;
  source: string;
  moduleRecord: ModuleRecord;
  requireFn: (specifier: string) => unknown;
}

function executeCommonJs(input: ExecuteModuleInput): void {
  const wrapped = `(function (exports, require, module, __filename, __dirname, defineConfig, composeConfig) {\n${input.source}\n})`;
  const factory = runInThisContext(wrapped, { filename: input.path }) as ModuleFactory;
  factory(
    input.moduleRecord.exports,
    input.requireFn,
    input.moduleRecord,
    input.path,
    dirname(input.path),
    defineConfig,
    composeConfig
  );
}

function evaluateModuleFactory(graph: ConfigGraph): (path: string) => ModuleRecord {
  const cache = new Map<string, ModuleRecord>();
  const evaluateModule = (path: string): ModuleRecord => {
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    const moduleRecord: ModuleRecord = { exports: {} };
    cache.set(path, moduleRecord);
    const bytes = graph.files.get(path) ?? ioReadRegularFileBytes(path).bytes;
    if (extname(path) === '.json') {
      moduleRecord.exports = JSON.parse(bytes.toString('utf8'));
      return moduleRecord;
    }
    const source = transpile({ path, text: bytes.toString('utf8') });
    executeCommonJs({
      path,
      source,
      moduleRecord,
      requireFn: makeRequire({ parent: path, graph, evaluateModule }),
    });
    return moduleRecord;
  };
  return evaluateModule;
}

interface DefaultExportInput {
  record: ModuleRecord;
  path: string;
}

function exportDefault(input: DefaultExportInput): unknown {
  if (!isObject(input.record.exports) || !('default' in input.record.exports)) {
    configError({
      code: 'config.invalid_shape',
      message: `${input.path} must have a default export`,
      details: { path: input.path },
    });
  }
  return input.record.exports.default;
}

/** Hash a config file without evaluating it. The scan is still complete:
 *  unscannable project config fails instead of receiving trust. */
export function hashSetupConfigFile(
  path: string,
  options: SetupConfigEvalOptions = {}
): SetupConfigHash {
  return hashClosure(scanGraph({ entry: path, options }));
}

/** Transpile and execute one config layer exactly once in this evaluation.
 *  This is deliberately not a sandbox: BRO-64's trust lifecycle decides
 *  whether project config may reach this function at all. */
export function evaluateSetupConfigFile(
  path: string,
  options: SetupConfigEvalOptions = {}
): SetupConfigEvaluation {
  const graph = scanGraph({ entry: path, options });
  const hashed = hashClosure(graph);
  if (options.expectedHash !== undefined && hashed.hash !== options.expectedHash) {
    configError({
      code: 'config.trust_mismatch',
      message: `${graph.entry} changed after its trust decision; refusing to execute it`,
      details: {
        path: graph.entry,
        expected: options.expectedHash,
        actual: hashed.hash,
      },
    });
  }
  if (graph.hasDynamicImport) {
    configError({
      code: 'config.dynamic_import',
      message: `${graph.entry} uses dynamic import, which the synchronous setup evaluator cannot complete before returning`,
      details: { path: graph.entry },
    });
  }
  const record = evaluateModuleFactory(graph)(graph.entry);
  const config = validateSetupConfigShape(
    exportDefault({ record, path: graph.entry }),
    graph.entry
  );
  return { path: graph.entry, config, ...hashed };
}
