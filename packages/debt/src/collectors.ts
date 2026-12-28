/**
 * Multi-source debt collectors — pluggable feeds into the same ledger as
 * merged-PR review threads. Alert-style sources produce one record per
 * open finding with a stable `thread_id` (`<source>:<number>`) so repeated
 * collects dedup via the ledger's thread_id upsert. `source` tags the row
 * so `bro debt sync` labels beads `debt:<source>`.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghJson } from '@broject/core';
import {
  baseDebtRecord,
  dedupeByThreads as dedupeByThreadsCore,
  fingerprint,
  resolvedThreadIds as resolvedThreadIdsCore,
  type DebtCollectorContext,
  type DedupeDupe,
} from '@broject/debt-core';
import type { DebtPriority, DebtRecord } from './types.ts';
import { collectCodacy, dedupeCodacyThreads } from './codacy.ts';
import { collectCodescene, dedupeCodesceneThreads } from './codescene.ts';
import { collectSonarcloud, dedupeReviewThreads } from './sonarcloud.ts';

export const DEBT_SOURCES = [
  'dependabot',
  'code-scanning',
  'secret-scanning',
  'stale-prs',
  'failed-ci',
  'sonarcloud',
  'codacy',
  'codescene',
  'sverka',
] as const;
export type DebtSource = (typeof DEBT_SOURCES)[number];

/** A configured source whose prerequisites are missing (token, project
 *  key) — collect skips it with a remediation line, never "failed", and
 *  never runs the upstream-resolve pass on an empty fetch. */
export class SourceSkipped extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceSkipped';
  }
}

export const ALL_SOURCES = ['review-threads', ...DEBT_SOURCES] as const;
export type DebtSourceName = (typeof ALL_SOURCES)[number];

export function parseSources(raw: unknown): DebtSourceName[] {
  if (!Array.isArray(raw)) return ['review-threads'];
  const valid = new Set<string>(ALL_SOURCES);
  const out = raw.filter((s): s is DebtSourceName => typeof s === 'string' && valid.has(s));
  return out.length > 0 ? out : ['review-threads'];
}

/** Collector context — the transport-neutral contract lives in
 *  @broject/debt-core; bro's config loader is what populates it. */
export type CollectCtx = DebtCollectorContext;
export type { DedupeDupe } from '@broject/debt-core';

/** `gh api --paginate --slurp` — all pages of a list endpoint as one flat
 *  array. Truncating at page 1 would drop real findings and falsely
 *  resolve ledger rows that still exist upstream. */
function ghJsonAll<T>(endpoint: string): T[] {
  return ghJson<T[][]>(['api', '--paginate', '--slurp', endpoint]).flat();
}

// --- shared HTTP-source helpers (sonarcloud, codacy, codescene) ---------------

const CURL_TIMEOUT_MS = 30_000;

/** Trailing slashes, no regex — `/\/+$/` on uncontrolled input trips
 *  CodeQL's polynomial-regex rule; a backward scan is linear anyway. */
export function stripSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') {
    end--;
  }
  return s.slice(0, end);
}

/** A token may only cross the wire over https — or cleartext to loopback
 *  (self-hosted dev rigs). Any other scheme/host refuses the request. */
export function assertTokenSafeHost(host: string, source: string): URL {
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    throw new SourceSkipped(`${source} host "${host}" is not a valid URL`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:') {
    if (!loopback) {
      throw new SourceSkipped(
        `${source} host ${host} is plain http — the token would cross the wire cleartext; use https`
      );
    }
  } else if (url.protocol !== 'https:') {
    throw new SourceSkipped(`${source} host "${host}" — only http(s) URLs can carry a token`);
  }
  return url;
}

/** curl transport shared by the HTTP API sources — the collectors are
 *  synchronous and no official CLIs exist. Credential headers ride a
 *  0600 file (`-H @file`) in a private tmpdir that lives only for the
 *  spawn — never argv, every local user can `ps`. `body` is sent via
 *  `-d` (filter JSON carries no secrets, argv is fine). */
export function curlJson(
  url: string,
  headers: string[],
  opts: { label: string; method?: 'POST'; body?: string }
): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'bro-curl-hdr-'));
  try {
    const hdr = join(dir, 'headers');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- hdr is the fixed `headers` leaf inside the fresh mkdtemp-private curl header dir
    writeFileSync(hdr, headers.map(h => `${h}\n`).join(''), { mode: 0o600 });
    const args = [
      '-sS',
      '--fail-with-body',
      '--max-time',
      String(Math.ceil(CURL_TIMEOUT_MS / 1000)),
      '-H',
      `@${hdr}`,
    ];
    if (opts.method === 'POST') {
      args.push('-X', 'POST');
    }
    if (opts.body !== undefined) {
      args.push('-d', opts.body);
    }
    args.push(url);
    const res = spawnSync(
      'curl', // NOSONAR — PATH lookup is the contract (curl like gh/glab/bd)
      args,
      { encoding: 'utf8', timeout: CURL_TIMEOUT_MS + 15_000, maxBuffer: 64 * 1024 * 1024 }
    );
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      throw new Error(
        code === 'ENOENT'
          ? `${opts.label}: curl not found — the sync transport needs curl on PATH`
          : `${opts.label}: curl failed — ${res.error.message}`
      );
    }
    if (res.status !== 0) {
      const detail = res.stderr.trim() !== '' ? res.stderr.trim() : res.stdout.trim().slice(0, 300);
      const reason = detail !== '' ? detail : `curl exited ${res.status}`;
      throw new Error(`${opts.label}: request failed — ${reason}`);
    }
    try {
      return JSON.parse(res.stdout);
    } catch {
      throw new Error(`${opts.label}: non-JSON response — ${res.stdout.slice(0, 200)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Review-thread dedupe shared by the sources whose services decorate
 *  PRs (specs: bro-huy5o.4 sonarcloud, bro-huy5o.5 codacy + codescene).
 *  The implementation is the consumable core helper; this wrapper keeps
 *  @broject/debt's established export stable. */
export function dedupeByThreads(
  records: DebtRecord[],
  existing: DebtRecord[],
  covers: (rec: DebtRecord, thread: DebtRecord) => boolean
): { kept: DebtRecord[]; duped: DedupeDupe[] } {
  return dedupeByThreadsCore(records, existing, covers);
}

/** Sources whose findings a PR-decorating bot may have already landed
 *  via the review-threads sweep — dedupe before landing, then ride the
 *  shared duplicate/reopen overlay bookkeeping in the CLI. A Map keeps
 *  the lookup off dynamic object indexing — a runtime-keyed
 *  `table[source]` retrieval-then-call trips object-injection rules. */
export const SOURCE_DEDUPES: ReadonlyMap<
  DebtSource,
  (records: DebtRecord[], existing: DebtRecord[]) => { kept: DebtRecord[]; duped: DedupeDupe[] }
> = new Map([
  ['sonarcloud', dedupeReviewThreads],
  ['codacy', dedupeCodacyThreads],
  ['codescene', dedupeCodesceneThreads],
]);

export function baseRecord(
  ctx: CollectCtx,
  opts: {
    threadId: string;
    url: string;
    priority: DebtPriority;
    path: string;
    line?: number | null;
    author: string;
    body: string;
    createdAt: string;
    source: DebtSource;
  }
): DebtRecord {
  return baseDebtRecord(ctx, opts);
}

// --- sverka ------------------------------------------------------------------

interface SarifResult {
  ruleId?: string;
  level?: string;
  message?: { text?: string };
  fingerprints?: Record<string, string>;
  partialFingerprints?: Record<string, string>;
  locations?: Array<{
    physicalLocation?: {
      artifactLocation?: { uri?: string };
      region?: { startLine?: number };
    };
  }>;
}

interface SarifRun {
  tool?: { driver?: { name?: string } };
  results?: SarifResult[];
}

interface SarifLog {
  runs?: SarifRun[];
}

function sarifLevelToPriority(level?: string): DebtPriority {
  switch ((level ?? '').toLowerCase()) {
    case 'error':
      return 'blocking';
    case 'warning':
      return 'scan';
    case 'note':
    case 'none':
      return 'nit';
    default:
      return 'scan';
  }
}

/** Directories the dir-scan sweeps for artifacts, plus sverka's own
 *  default `--format sarif` output. */
const SVERKA_SCAN_DIRS = [join('.sverka', 'artifacts'), join('.sverka', 'sarif')];
const SVERKA_SCAN_FILES = [join('.sverka', 'findings.sarif')];

/** Artifact paths are stored `/`-normalized — the scope predicates below
 *  compare on forward-slash forms. */
const SVERKA_SCAN_DIR_PREFIXES = SVERKA_SCAN_DIRS.map(d => `${d.split(sep).join('/')}/`);
const SVERKA_SCAN_FILE_SET = new Set(SVERKA_SCAN_FILES.map(f => f.split(sep).join('/')));

/** The resolve-scope key for a sverka row: which SARIF artifact produced
 *  it. Inside the checkout the path is repo-relative; outside it stays
 *  absolute — two spellings of one file must normalize identically. */
export function sarifArtifactPath(root: string, file: string): string {
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  const p = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : abs;
  return p.split(sep).join('/');
}

/** `.sarif` files directly inside one directory — readdir failures
 *  propagate so the caller can fail the snapshot as incomplete. */
function sarifFilesIn(dir: string): string[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the SARIF scan location selected by the collector's fixed sweep table
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.sarif'))
    .map(entry => join(dir, entry.name));
}

/** One scan location's read result. `present` marks that the location
 *  exists at all (an existing-but-empty dir still counts as a source);
 *  `reason` carries a read failure — a location that cannot be read is
 *  a snapshot that cannot be trusted complete. */
interface SarifScan {
  files: string[];
  present: boolean;
  reason?: string;
}

function scanArtifactDir(dir: string): SarifScan {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the SARIF scan location selected by the collector's fixed sweep table
  if (!existsSync(dir)) {
    return { files: [], present: false };
  }
  try {
    return { files: sarifFilesIn(dir), present: true };
  } catch (err) {
    return {
      files: [],
      present: true,
      reason: `cannot read SARIF directory ${dir} — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function scanArtifactFile(file: string): SarifScan {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is the explicit SARIF artifact path the import/scan is asked to inspect
    return existsSync(file) && statSync(file).isFile()
      ? { files: [file], present: true }
      : { files: [], present: false };
  } catch (err) {
    return {
      files: [],
      present: true,
      reason: `cannot stat SARIF file ${file} — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** The sweep table — one reader per scan location; adding a location is
 *  a row here, not another loop. Dir order is preserved so identical
 *  checkouts produce identical file lists. */
const SARIF_SCANNERS: ReadonlyArray<{ at: string; scan: (path: string) => SarifScan }> = [
  ...SVERKA_SCAN_DIRS.map(at => ({ at, scan: scanArtifactDir })),
  ...SVERKA_SCAN_FILES.map(at => ({ at, scan: scanArtifactFile })),
];

function findSarifFiles(root: string): { files: string[]; complete: boolean; reason?: string } {
  const scans = SARIF_SCANNERS.map(({ at, scan }) => scan(join(root, at)));
  const failures = scans.flatMap(s => s.reason ?? []);
  if (failures.length > 0) {
    return { files: [], complete: false, reason: failures[0] };
  }
  if (!scans.some(s => s.present)) {
    return {
      files: [],
      complete: false,
      reason:
        'no .sverka/artifacts or .sverka/sarif directory and no .sverka/findings.sarif found — import a completed sverka run first (bro debt import <file.sarif>, or drop artifacts in .sverka/artifacts)',
    };
  }
  const files = scans.flatMap(s => s.files);
  if (files.length === 0) {
    return {
      files: [],
      complete: false,
      reason:
        'no .sarif files found in .sverka/artifacts or .sverka/sarif — import a completed sverka run first',
    };
  }
  return { files: [...new Set(files)], complete: true };
}

export function collectSverka(ctx: CollectCtx): DebtRecord[] {
  const root = ctx.dir ?? process.cwd();
  const found = findSarifFiles(root);
  if (!found.complete) {
    throw new SourceSkipped(found.reason ?? 'incomplete sverka SARIF snapshot');
  }
  return importSarifFiles(ctx, root, found.files);
}

/** A file-set → records. Every file parses before any record returns —
 *  callers (`debt import`, the dir-scan) write nothing on a partial
 *  snapshot, so a failed read can never reach the resolve sweep looking
 *  like "all findings fixed upstream". */
export function importSarifFiles(ctx: CollectCtx, root: string, files: string[]): DebtRecord[] {
  return files.flatMap(file => collectSarifFile(ctx, root, file));
}

/** One SARIF file → records. Anything unreadable or malformed throws
 *  SourceSkipped: a partial snapshot must never reach the resolve sweep
 *  looking like "all sverka findings fixed upstream". */
function collectSarifFile(ctx: CollectCtx, root: string, file: string): DebtRecord[] {
  let raw: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is the explicit SARIF artifact path the import/scan is asked to read
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    throw new SourceSkipped(
      `failed reading SARIF ${file} — ${err instanceof Error ? err.message : String(err)}; refusing partial snapshot`
    );
  }
  const log = parseSarif(file, raw);
  const artifact = sarifArtifactPath(root, file);
  return log.runs.flatMap(run => sarifRunRecords(ctx, run, artifact, root));
}

/** JSON.parse can yield null/primitives too — validate before touching
 *  `.runs` so a bad snapshot always lands as SourceSkipped, not TypeError. */
function parseSarif(file: string, raw: string): { runs: SarifRun[] } {
  let log: unknown;
  try {
    log = JSON.parse(raw);
  } catch (err) {
    throw new SourceSkipped(
      `invalid SARIF JSON in ${file} — ${err instanceof Error ? err.message : String(err)}; refusing partial snapshot`
    );
  }
  if (log === null || typeof log !== 'object' || !Array.isArray((log as SarifLog).runs)) {
    throw new SourceSkipped(`SARIF in ${file} has no runs array — refusing partial snapshot`);
  }
  return log as { runs: SarifRun[] };
}

/** SARIF artifact URIs are URIs, not repo paths — `file:///abs/x.ts` and
 *  percent-encoded `a%20b.ts` both land here. Normalize to a
 *  checkout-relative path so area labels and bead metadata see the real
 *  source path; a URI outside the root keeps its decoded filesystem path. */
function sarifUriToPath(uri: string, root: string): string {
  if (uri === '') return '';
  if (uri.startsWith('file://')) {
    try {
      const abs = fileURLToPath(uri);
      const rel = relative(root, abs);
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : abs;
    } catch {
      return uri;
    }
  }
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri; // malformed percent-encoding — keep the raw reference
  }
}

/** Deterministic pick from a SARIF fingerprint map: `primary` wins
 *  (sverka's serialization), else the lexicographically first key — a
 *  sorted pick keeps identity stable when upstream adds fingerprint
 *  kinds over time. */
function pickFingerprint(map: unknown): string | undefined {
  if (map === null) {
    return undefined;
  }
  if (typeof map !== 'object') {
    return undefined;
  }
  const entries = Object.entries(map).filter(([, v]) => typeof v === 'string' && v !== '');
  if (entries.length === 0) {
    return undefined;
  }
  const primary = entries.find(([k]) => k === 'primary');
  if (primary !== undefined) {
    return primary[1];
  }
  const sorted = [...entries];
  sorted.sort(([a], [b]) => a.localeCompare(b));
  return sorted[0]?.[1];
}

/** The finding identity the artifact itself declares (SARIF
 *  `fingerprints`, then `partialFingerprints`). Sverka emits
 *  `fingerprints.primary` = sha256(checkId|rule|file|lines) — stable
 *  across message-wording drift, which is exactly what "a known
 *  fingerprint survives a re-run" asks of the ledger. */
function declaredFingerprint(res: SarifResult): string | undefined {
  return pickFingerprint(res.fingerprints) ?? pickFingerprint(res.partialFingerprints);
}

/** SARIF rows are upstream-controlled JSON: null/primitives are malformed,
 *  not empty evidence. Centralizing that shape gate keeps both SARIF
 *  readers small while preserving the fail-loud resolve-sweep contract. */
function assertSarifObject(
  value: unknown,
  artifact: string,
  kind: 'run' | 'result'
): asserts value is Record<string, unknown> {
  if (value === null) {
    throw new SourceSkipped(
      `SARIF ${kind} in ${artifact} is not an object — refusing partial snapshot`
    );
  }
  if (typeof value !== 'object') {
    throw new SourceSkipped(
      `SARIF ${kind} in ${artifact} is not an object — refusing partial snapshot`
    );
  }
}

function sarifRunRecords(
  ctx: CollectCtx,
  rawRun: unknown,
  artifact: string,
  root: string
): DebtRecord[] {
  // a null/primitive run element is malformed, not a clean run — `[]`
  // here would read as "findings fixed upstream" to the resolve sweep,
  // the exact lie SourceSkipped exists to refuse
  assertSarifObject(rawRun, artifact, 'run');
  const run = rawRun as SarifRun;
  const tool = run.tool?.driver?.name ?? 'sverka';
  // `results` may be absent (a clean run legitimately reports nothing) but a
  // present non-array value is malformed — silently dropping it would read
  // as "findings fixed upstream" to the resolve sweep.
  if (run.results !== undefined && !Array.isArray(run.results)) {
    throw new SourceSkipped(
      `SARIF run in ${artifact} has a non-array results value — refusing partial snapshot`
    );
  }
  const results = run.results ?? [];
  return results.map(res => sarifResultRecord(ctx, tool, res, artifact, root));
}

function sarifResultRecord(
  ctx: CollectCtx,
  tool: string,
  rawRes: unknown,
  artifact: string,
  root: string
): DebtRecord {
  // a null/primitive result element is malformed like the run/results
  // guards above — dropping it would read as "finding fixed upstream"
  // to the resolve sweep and could retire its ledger row
  assertSarifObject(rawRes, artifact, 'result');
  const res = rawRes as SarifResult;
  const ruleId = typeof res.ruleId === 'string' ? res.ruleId : 'unknown';
  const loc = res.locations?.[0]?.physicalLocation;
  const uri = sarifUriToPath(loc?.artifactLocation?.uri ?? '', root);
  const line = typeof loc?.region?.startLine === 'number' ? loc.region.startLine : null;
  const msg =
    typeof res.message?.text === 'string' && res.message.text !== '' ? res.message.text : ruleId;
  // Stable identity (spec bro-l8c4f.15): repo + tool + rule + artifact +
  // fingerprint — the artifact's own declared fingerprint wins, else a
  // hash over the canonical JSON [uri, line, message] (composite keys get
  // a canonical encoding, never bare concat). Segments are
  // percent-encoded so `:` inside fields can't delimit. `artifact` also
  // scopes identity per source file: identical findings reported by two
  // snapshots stay distinct rows. external_ref in beads = thread_id.
  const fp =
    declaredFingerprint(res) ??
    fingerprint({ body: JSON.stringify([uri, line ?? 0, msg]), path: '' });
  const seg = (s: string): string => encodeURIComponent(s);
  const threadId = `sverka:${seg(ctx.repo)}:${seg(tool)}:${seg(ruleId)}:${seg(artifact)}:${seg(fp)}`;
  return {
    ...baseRecord(ctx, {
      threadId,
      // No navigable URL exists for a local artifact — the machine-local
      // path would be a dead link everywhere else, so the field stays
      // empty and the SARIF file rides in the body + `artifact` field
      // for provenance instead.
      url: '',
      priority: sarifLevelToPriority(res.level),
      path: uri,
      line,
      author: tool,
      body: `[${res.level ?? 'warning'}] ${ruleId}: ${msg} (${artifact})`,
      createdAt: ctx.harvestedAt,
      source: 'sverka',
    }),
    artifact,
  };
}

/** The producing artifact of a sverka row — the `artifact` field, or the
 *  `relFile` segment of a pre-artifact thread_id
 *  (`sverka:tool:rule:uri:line:relFile:fp`, 7 fields vs the current 6). */
export function sverkaArtifactOf(row: DebtRecord): string | undefined {
  if (row.artifact !== undefined) {
    return row.artifact;
  }
  const segs = row.thread_id.split(':');
  if (segs.length !== 7 || segs[0] !== 'sverka') {
    return undefined;
  }
  const enc = segs.at(5);
  if (enc === undefined) {
    return undefined;
  }
  try {
    return decodeURIComponent(enc);
  } catch {
    return enc;
  }
}

/** Scan-scope membership by artifact path: a direct `.sarif` child of
 *  a tracked dir or the well-known findings file — by PATH, not
 *  existence, so a deleted artifact's rows still resolve on the next
 *  complete sweep. The dir reader is non-recursive and `*.sarif`-only:
 *  a nested or non-.sarif path under a tracked prefix can never be
 *  re-read, so admitting it would resolve live rows as gone. Provenance
 *  that can't be named is assumed scan-born: the dir-scan was the only
 *  producer before `debt import` existed. */
export function sverkaArtifactInScanScope(artifact: string | undefined): boolean {
  if (artifact === undefined) {
    return true;
  }
  if (SVERKA_SCAN_FILE_SET.has(artifact)) {
    return true;
  }
  return SVERKA_SCAN_DIR_PREFIXES.some(prefix => {
    if (!artifact.startsWith(prefix)) {
      return false;
    }
    const rest = artifact.slice(prefix.length);
    return !rest.includes('/') && rest.endsWith('.sarif');
  });
}

/** Resolve-scope predicate for the dir-scan: rows whose artifacts live
 *  under the tracked paths. An artifact imported from elsewhere is
 *  outside this scope — a directory sweep must never close it. */
export function sverkaScanScope(): (row: DebtRecord) => boolean {
  return row => sverkaArtifactInScanScope(sverkaArtifactOf(row));
}

/** Resolve-scope predicate for an explicit import: exactly the
 *  normalized artifact paths passed on the command line. Importing file
 *  B can never close rows scoped to file A. */
export function sverkaFileScope(artifacts: string[]): (row: DebtRecord) => boolean {
  const owned = new Set(artifacts);
  return row => {
    const artifact = sverkaArtifactOf(row);
    return artifact !== undefined && owned.has(artifact);
  };
}

// --- dependabot -------------------------------------------------------------

interface DependabotAlert {
  number: number;
  html_url: string;
  created_at: string;
  dependency?: { manifest_path?: string };
  security_vulnerability?: {
    severity?: string;
    package?: { name?: string };
    summary?: string;
  };
}

/** Open dependabot PRs — an alert with a fix PR in flight isn't debt, the
 *  PR is the work item. Matched by head ref `dependabot/.../<pkg>-<ver>` —
 *  the `/` before the name pins the segment start and the dash must open
 *  the VERSION (`-v?\d`), so `ember` can't eat `ember-cli-1.0`'s own
 *  name dash. Dependabot refs drop the `@` from scoped packages.
 *  Failure propagates: an empty list here would mark every covered alert
 *  as debt, so the caller skips the whole source on error. */
function dependabotOpenPrs(
  repo: string
): Array<{ number: number; headRefName: string; url: string }> {
  return ghJson([
    'pr',
    'list',
    '--repo',
    repo,
    '--author',
    'app/dependabot',
    '--state',
    'open',
    '--json',
    'number,headRefName,url',
    '--limit',
    '200',
  ]);
}

/** `<pkg>-<ver>` inside a `dependabot/.../` head ref needs BOTH
 *  boundaries AND a real version tail: `/` before the name (segment
 *  start) and the whole remainder parses as `v?\d+\.\d+…`. A bare
 *  `ember-` substring eats `ember-cli-1.0`'s own name dash; a digit-
 *  opening name segment (`lodash-2fa-…`, `eslint-8-…`) eats the
 *  version check when only the first char is inspected — the dotted
 *  stem refuses both. Scoped pkgs keep their `/` (`babel/core` matches
 *  `.../babel/core-1.0`). Bias: a false keep lists debt noise, a false
 *  suppression hides a security alert. */
const DIGITS = '0123456789';
const DEPENDABOT_SUFFIX_CHARS = `${DIGITS}abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-.`;

function scanDigits(text: string, start: number): number {
  let end = start;
  while (end < text.length) {
    if (!DIGITS.includes(text.charAt(end))) {
      break;
    }
    end += 1;
  }
  return end;
}

/** End offset of the `v?\d+\.\d+` stem, or null when the tail does not
 *  open with one. */
function scanDependabotVersionStem(tail: string): number | null {
  const majorStart = tail.startsWith('v') ? 1 : 0;
  const majorEnd = scanDigits(tail, majorStart);
  if (majorEnd === majorStart) {
    return null;
  }
  if (tail.charAt(majorEnd) !== '.') {
    return null;
  }
  const minorStart = majorEnd + 1;
  const minorEnd = scanDigits(tail, minorStart);
  return minorEnd === minorStart ? null : minorEnd;
}

function validDependabotSuffix(tail: string, start: number): boolean {
  if (start === tail.length) {
    return true;
  }
  if (!'-+.'.includes(tail.charAt(start))) {
    return false;
  }
  for (let i = start + 1; i < tail.length; i += 1) {
    if (!DEPENDABOT_SUFFIX_CHARS.includes(tail.charAt(i))) {
      return false;
    }
  }
  return true;
}

/** Linear equivalent of /^v?\d+\.\d+([-+.][0-9A-Za-z.-]*)?$/ — the
 *  package-manager version tail is short, but dependabot refs are still
 *  upstream-controlled text, so the validator does not use a regex. */
function isDependabotVersionTail(tail: string): boolean {
  const stemEnd = scanDependabotVersionStem(tail);
  if (stemEnd === null) {
    return false;
  }
  return validDependabotSuffix(tail, stemEnd);
}

function dependabotRefMatchesPkg(headRef: string, pkg: string): boolean {
  const needle = `/${pkg}-`;
  let i = headRef.indexOf(needle);
  while (i !== -1) {
    if (isDependabotVersionTail(headRef.slice(i + needle.length))) {
      return true;
    }
    i = headRef.indexOf(needle, i + 1);
  }
  return false;
}

export function collectDependabot(ctx: CollectCtx): DebtRecord[] {
  const alerts = ghJsonAll<DependabotAlert>(
    `repos/${ctx.repo}/dependabot/alerts?state=open&per_page=100`
  );
  const prs = dependabotOpenPrs(ctx.repo);
  const out: DebtRecord[] = [];
  for (const a of alerts) {
    const pkg = a.security_vulnerability?.package?.name?.replace(/^@/, '') ?? '';
    const fixPr = pkg ? prs.find(p => dependabotRefMatchesPkg(p.headRefName, pkg)) : undefined;
    if (fixPr) continue; // linked PR is the work item — see bead bro-8gk
    const severity = a.security_vulnerability?.severity ?? 'medium';
    const body =
      a.security_vulnerability?.summary ??
      `Dependabot alert #${a.number} (${pkg || 'unknown package'}, ${severity})`;
    out.push(
      baseRecord(ctx, {
        threadId: `dependabot:${a.number}`,
        url: a.html_url,
        priority: severity === 'critical' || severity === 'high' ? 'blocking' : 'scan',
        path: a.dependency?.manifest_path ?? '',
        author: 'dependabot[bot]',
        body: `[${severity}] ${pkg}: ${body}`,
        createdAt: a.created_at,
        source: 'dependabot',
      })
    );
  }
  return out;
}

// --- code-scanning ----------------------------------------------------------

interface ScanAlert {
  number: number;
  html_url: string;
  created_at: string;
  rule?: { id?: string; description?: string; severity?: string };
  most_recent_instance?: { location?: { path?: string; start_line?: number } };
}

export function collectCodeScanning(ctx: CollectCtx): DebtRecord[] {
  const alerts = ghJsonAll<ScanAlert>(
    `repos/${ctx.repo}/code-scanning/alerts?state=open&per_page=100`
  );
  return alerts.map(a =>
    baseRecord(ctx, {
      threadId: `code-scanning:${a.number}`,
      url: a.html_url,
      priority: a.rule?.severity === 'error' ? 'blocking' : 'scan',
      path: a.most_recent_instance?.location?.path ?? '',
      author: 'github-code-scanning',
      body: `${a.rule?.id ?? 'unknown rule'}: ${a.rule?.description ?? 'code scanning alert'}`,
      createdAt: a.created_at,
      source: 'code-scanning',
    })
  );
}

// --- secret-scanning --------------------------------------------------------

interface SecretAlert {
  number: number;
  html_url: string;
  created_at: string;
  secret_type?: string;
  secret_type_display_name?: string;
}

export function collectSecretScanning(ctx: CollectCtx): DebtRecord[] {
  const alerts = ghJsonAll<SecretAlert>(
    `repos/${ctx.repo}/secret-scanning/alerts?state=open&per_page=100`
  );
  return alerts.map(a =>
    baseRecord(ctx, {
      threadId: `secret-scanning:${a.number}`,
      url: a.html_url,
      priority: 'blocking',
      path: '',
      author: 'github-secret-scanning',
      body: `Secret scanning alert: ${a.secret_type_display_name ?? a.secret_type ?? 'unknown type'}`,
      createdAt: a.created_at,
      source: 'secret-scanning',
    })
  );
}

// --- stale-prs --------------------------------------------------------------

interface OpenPr {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  isDraft: boolean;
  author?: { login?: string };
  statusCheckRollup?: Array<{ conclusion?: string; status?: string }>;
}

/** Open PRs idle > staleDays or failing checks. Drafts are flagged only when
 *  they fail checks — a quiet WIP draft is work in progress, not debt. */
export function collectStalePrs(ctx: CollectCtx, staleDays: number): DebtRecord[] {
  const prs = ghJson<OpenPr[]>([
    'pr',
    'list',
    '--repo',
    ctx.repo,
    '--state',
    'open',
    '--json',
    'number,title,url,updatedAt,isDraft,author,statusCheckRollup',
    '--limit',
    '200',
  ]);
  const cutoff = Date.now() - staleDays * 24 * 60 * 60 * 1000;
  const out: DebtRecord[] = [];
  for (const pr of prs) {
    const failing = (pr.statusCheckRollup ?? []).some(c => c.conclusion === 'FAILURE');
    const updated = Date.parse(pr.updatedAt);
    if (Number.isNaN(updated)) continue; // malformed timestamp — can't judge staleness
    const idleDays = Math.floor((Date.now() - updated) / 86_400_000);
    const stale = updated < cutoff;
    if (pr.isDraft && !failing) continue;
    if (!stale && !failing) continue;
    const reasons = [stale ? `idle ${idleDays}d` : null, failing ? 'failing checks' : null].filter(
      Boolean
    );
    out.push(
      baseRecord(ctx, {
        threadId: `stale-pr:${pr.number}`,
        url: pr.url,
        priority: failing ? 'blocking' : 'nit',
        path: '',
        author: pr.author?.login ?? 'unknown',
        body: `PR #${pr.number} "${pr.title}" — ${reasons.join(', ')}`,
        createdAt: pr.updatedAt,
        source: 'stale-prs',
      })
    );
  }
  return out;
}

// --- failed-ci ---------------------------------------------------------------

interface WorkflowRun {
  id: number;
  name?: string;
  html_url: string;
  conclusion?: string;
  created_at: string;
  head_branch?: string;
}

/** Latest completed run on the default branch — a single stable row
 *  (`failed-ci:<branch>`) instead of one row per failed run. */
export function collectFailedCi(ctx: CollectCtx): DebtRecord[] {
  const repoInfo = ghJson<{ default_branch?: string }>(['api', `repos/${ctx.repo}`]);
  const branch = repoInfo.default_branch ?? 'main';
  const res = ghJson<{ workflow_runs?: WorkflowRun[] }>([
    'api',
    `repos/${ctx.repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=1`,
  ]);
  const latest = res.workflow_runs?.[0];
  if (latest?.conclusion !== 'failure') return [];
  return [
    baseRecord(ctx, {
      threadId: `failed-ci:${branch}`,
      url: latest.html_url,
      priority: 'blocking',
      path: '',
      author: 'ci',
      body: `Default-branch CI failing: "${latest.name ?? 'workflow'}" on ${branch} (run ${latest.id})`,
      createdAt: latest.created_at,
      source: 'failed-ci',
    }),
  ];
}

export const COLLECTORS: Record<DebtSource, (ctx: CollectCtx, staleDays: number) => DebtRecord[]> =
  {
    dependabot: ctx => collectDependabot(ctx),
    'code-scanning': ctx => collectCodeScanning(ctx),
    'secret-scanning': ctx => collectSecretScanning(ctx),
    'stale-prs': (ctx, staleDays) => collectStalePrs(ctx, staleDays),
    'failed-ci': ctx => collectFailedCi(ctx),
    sonarcloud: ctx =>
      collectSonarcloud(ctx, { dir: ctx.dir, cfg: ctx.sourceConfig?.['sonarcloud'] }),
    codacy: ctx => collectCodacy(ctx, { cfg: ctx.sourceConfig?.['codacy'] }),
    codescene: ctx => collectCodescene(ctx, { cfg: ctx.sourceConfig?.['codescene'] }),
    sverka: ctx => collectSverka(ctx),
  };

/** Static dispatch — avoids dynamic property access on a record of
 *  functions, which Codacy flags as object injection. */
export function collectForSource(
  source: DebtSource,
  ctx: CollectCtx,
  staleDays: number
): DebtRecord[] {
  switch (source) {
    case 'dependabot':
      return collectDependabot(ctx);
    case 'code-scanning':
      return collectCodeScanning(ctx);
    case 'secret-scanning':
      return collectSecretScanning(ctx);
    case 'stale-prs':
      return collectStalePrs(ctx, staleDays);
    case 'failed-ci':
      return collectFailedCi(ctx);
    case 'sonarcloud':
      return collectSonarcloud(ctx, { dir: ctx.dir, cfg: ctx.sourceConfig?.['sonarcloud'] });
    case 'codacy':
      return collectCodacy(ctx, { cfg: ctx.sourceConfig?.['codacy'] });
    case 'codescene':
      return collectCodescene(ctx, { cfg: ctx.sourceConfig?.['codescene'] });
    case 'sverka':
      return collectSverka(ctx);
  }
}

/** Static lookup for a source's dedupe function, if any. */
export function dedupeForSource(
  source: DebtSource
):
  | ((records: DebtRecord[], existing: DebtRecord[]) => { kept: DebtRecord[]; duped: DedupeDupe[] })
  | undefined {
  switch (source) {
    case 'sonarcloud':
      return dedupeReviewThreads;
    case 'codacy':
      return dedupeCodacyThreads;
    case 'codescene':
      return dedupeCodesceneThreads;
    default:
      return undefined;
  }
}

/**
 * Alerts/CI are server-side truth: an open ledger row for a source whose
 * finding is absent from the fresh fetch resolved upstream — return its
 * thread_ids so collect can overlay them `done`. `inScope` narrows which
 * rows the sweep may touch: an import/sweep closes only rows inside the
 * snapshot it completely re-read (spec bro-l8c4f.15).
 */
export function resolvedThreadIds(
  existing: DebtRecord[],
  source: DebtSource,
  fresh: DebtRecord[],
  inScope?: (row: DebtRecord) => boolean
): string[] {
  return resolvedThreadIdsCore(existing, source, fresh, inScope);
}
