/**
 * Install receipts — the provenance that lets a later bro tell "a stale
 * artifact bro installed" apart from "a bro-looking file the user edited".
 * The sentinel answers whether a module belongs to the bro family; it cannot
 * answer whether these exact bytes are the bytes an install wrote. Receipts
 * can. They live beside the installed surface and carry sha256 digests only —
 * never copies of user content.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface ReceiptEntry {
  name: string;
  content: string;
}

interface InstallReceipt {
  version: 1;
  files: Record<string, string>;
}

/** A file surface's receipt hides beside the module it describes. The
 *  `.json` suffix keeps host plugin scanners (which load `.ts`/`.js`)
 *  from picking it up as an extension. */
export function fileReceiptPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.bro-install.json`);
}

/** A bundle surface carries one receipt inside its own directory. */
export function bundleReceiptPath(dir: string): string {
  return join(dir, '.bro-install.json');
}

function digest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function receiptContent(entries: ReceiptEntry[]): string {
  const digests = new Map<string, string>();
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    digests.set(entry.name, digest(entry.content));
  }
  const receipt: InstallReceipt = { version: 1, files: Object.fromEntries(digests) };
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

function receiptShape(value: unknown): InstallReceipt | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  const candidate = value as { version?: unknown; files?: unknown };
  if (candidate.version !== 1) {
    return null;
  }
  if (candidate.files === null) {
    return null;
  }
  if (typeof candidate.files !== 'object') {
    return null;
  }
  const entries = Object.entries(candidate.files);
  if (entries.some(([, hash]) => typeof hash !== 'string')) {
    return null;
  }
  return { version: 1, files: Object.fromEntries(entries) };
}

function readReceipt(path: string): InstallReceipt | null {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is bro's own receipt sidecar beside a fixed client-surface path; this helper is the filesystem boundary
    return receiptShape(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

/** True when `content` is byte-identical to the artifact this receipt
 *  recorded for `name`. Absent, malformed, or stale receipts all answer
 *  false — provenance fails closed, never open. */
export function receiptMatches(path: string, name: string, content: string): boolean {
  const receipt = readReceipt(path);
  const recorded = Object.entries(receipt?.files ?? {}).find(([key]) => key === name)?.[1];
  return recorded === digest(content);
}

/** write tmp + rename, copying a restrictive existing mode — the same
 *  torn-write discipline as the artifact write path. */
function atomicReceiptWrite(path: string, content: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is bro's own receipt sidecar beside a fixed client-surface path; this helper is the filesystem boundary
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- tmp is the receipt sidecar's own pid-named sibling
  writeFileSync(tmp, content);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- both paths are the same receipt sidecar boundary; mode copying preserves the prior restrictive file
    chmodSync(tmp, statSync(path).mode);
  } catch {
    // no prior receipt — the default mode stands
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- tmp and path are the same receipt sidecar boundary
  renameSync(tmp, path);
}

/** Record the exact artifact bytes an install wrote. Rewrites only when
 *  the canonical receipt differs, so a content-current install stays a
 *  no-op on disk. */
export function ensureReceipt(path: string, entries: ReceiptEntry[]): void {
  const content = receiptContent(entries);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is bro's own receipt sidecar beside a fixed client-surface path; this helper is the filesystem boundary
  if (existsSync(path) && readFileSync(path, 'utf8') === content) {
    return;
  }
  atomicReceiptWrite(path, content);
}

/** The surface is gone, so its provenance goes with it. A missing
 *  receipt is normal for pre-receipt installs. */
export function removeReceipt(path: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is bro's own receipt sidecar beside a fixed client-surface path; this helper is the filesystem boundary
  if (existsSync(path)) {
    rmSync(path);
  }
}
