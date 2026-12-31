/** artifact-tar — bounded, extraction-safe tar reader for BRO-66 plugin
 *  artifacts.
 *
 *  The reader accepts exactly the tree-shaped subset setup can verify:
 *  regular files and directories. Links, devices, sparse files, and every
 *  other tar type are structural errors. Paths are normalized only in the
 *  POSIX lexical sense (`.` and empty segments vanish); parent traversal,
 *  absolute paths, duplicate entries, and line-format delimiter bytes are
 *  rejected before any filesystem write. All writes stay below the caller's
 *  fresh staging root through the guarded io seam.
 */
import { join } from 'node:path';
import { ioEnsureDirectory, ioWriteArtifactBytes } from './io.ts';

const TAR_BLOCK_BYTES = 512;
const CHECKSUM_START = 148;
const CHECKSUM_END = 156;
const MAX_TAR_FIELD_VALUE = 2 ** 32;
const MAX_TAR_PATH_BYTES = 4096;
const MAX_TAR_PATH_SEGMENTS = 256;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class ArtifactTarError extends Error {
  readonly entryPath: string | undefined;
  constructor(message: string, entryPath?: string) {
    super(message);
    this.name = 'ArtifactTarError';
    this.entryPath = entryPath;
  }
}

function fail(message: string, entryPath?: string): never {
  throw new ArtifactTarError(message, entryPath);
}

interface TarHeader {
  path: string;
  mode: number;
  size: number;
  type: string;
}

interface TarPath {
  text: string;
  segments: string[];
}

interface TarEntryData {
  header: TarHeader;
  data: Buffer;
}

type ClaimedEntryKind = 'file' | 'directory' | 'implicit-directory';

interface ExtractionState {
  root: string;
  archive: Buffer;
  offset: number;
  kinds: Map<string, ClaimedEntryKind>;
  longPath?: string;
  closed: boolean;
}

function zeroBlock(block: Buffer): boolean {
  return block.every(byte => byte === 0);
}

interface TarTextInput {
  bytes: Buffer;
  entryPath?: string;
}

function tarText(input: TarTextInput): string {
  const end = input.bytes.indexOf(0);
  const content = end < 0 ? input.bytes : input.bytes.subarray(0, end);
  try {
    return UTF8_FATAL.decode(content);
  } catch {
    fail('tar path or metadata is not valid UTF-8', input.entryPath);
  }
}

function parseOctal(bytes: Buffer): number | null {
  const text = bytes.toString('latin1').replaceAll('\0', ' ').trim();
  if (text === '') return 0;
  if (![...text].every(ch => ch >= '0' && ch <= '7')) return null;
  let value = 0;
  for (const ch of text) {
    value = value * 8 + ch.charCodeAt(0) - '0'.charCodeAt(0);
    if (value > MAX_TAR_FIELD_VALUE) return null;
  }
  return value;
}

function validChecksum(block: Buffer): boolean {
  const stored = parseOctal(block.subarray(CHECKSUM_START, CHECKSUM_END));
  if (stored === null) return false;
  let actual = 0;
  for (const [index, byte] of block.entries()) {
    actual += index >= CHECKSUM_START && index < CHECKSUM_END ? 0x20 : byte;
  }
  return actual === stored;
}

function posixUstar(block: Buffer): boolean {
  if (block.subarray(257, 263).toString('latin1') !== 'ustar\0') return false;
  return block.subarray(263, 265).toString('latin1') === '00';
}

function headerPath(block: Buffer): string {
  const name = tarText({ bytes: block.subarray(0, 100) });
  const magic = block.subarray(257, 263).toString('latin1');
  if (magic.startsWith('ustar') && !posixUstar(block)) {
    fail('tar header format is not POSIX ustar');
  }
  const prefix = posixUstar(block) ? tarText({ bytes: block.subarray(345, 500) }) : '';
  return prefix === '' ? name : `${prefix}/${name}`;
}

function parseHeader(block: Buffer): TarHeader {
  if (!validChecksum(block)) fail('tar entry checksum is invalid');
  const mode = parseOctal(block.subarray(100, 108));
  const size = parseOctal(block.subarray(124, 136));
  if (mode === null) fail('tar entry mode or size is malformed');
  if (size === null) fail('tar entry mode or size is malformed');
  return {
    path: headerPath(block),
    mode,
    size,
    type: String.fromCharCode(block[156]),
  };
}

function paddedSize(size: number): number {
  return Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
}

function tarPathTextValid(path: string): boolean {
  if (path.startsWith('/')) return false;
  if (Buffer.byteLength(path, 'utf8') > MAX_TAR_PATH_BYTES) return false;
  return !['\n', '\r', '\0', '\\'].some(mark => path.includes(mark));
}

function canonicalTarSegments(rawSegments: string[]): string[] | null {
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '..') return null;
    if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return segments;
}

function normalizeTarPath(path: string): TarPath | null {
  if (!tarPathTextValid(path)) return null;
  const rawSegments = path.split('/');
  if (rawSegments.length > MAX_TAR_PATH_SEGMENTS) return null;
  const segments = canonicalTarSegments(rawSegments);
  if (segments === null) return null;
  return { text: segments.join('/'), segments };
}

interface PaxState {
  path?: string;
  keys: Set<string>;
}

interface PaxCursor {
  bytes: Buffer;
  position: number;
}

interface PaxLength {
  end: number;
  valueStart: number;
}

function decimalDigits(text: string): boolean {
  if (text === '') return false;
  return [...text].every(ch => ch >= '0' && ch <= '9');
}

function paxLength(cursor: PaxCursor): PaxLength {
  const space = cursor.bytes.indexOf(0x20, cursor.position);
  if (space <= cursor.position) fail('pax record length is malformed');
  const text = cursor.bytes.subarray(cursor.position, space).toString('latin1');
  if (!decimalDigits(text)) fail('pax record length is malformed');
  if (text.length > 15) fail('pax record length is malformed');
  const bytes = Number.parseInt(text, 10);
  // Minimum shape is `<digits> <one-byte-key>=\n`; anything shorter cannot
  // carry a key/value pair and, crucially, can never leave the cursor stationary.
  if (bytes < text.length + 4) fail('pax record length is malformed');
  const end = cursor.position + bytes;
  if (end > cursor.bytes.length) fail('pax record length is malformed');
  if (cursor.bytes[end - 1] !== 0x0a) fail('pax record length is malformed');
  return { end, valueStart: space + 1 };
}

function applyPaxRecord(key: string, value: string, state: PaxState): void {
  if (state.keys.has(key)) fail('pax record key is duplicated');
  state.keys.add(key);
  if (key.startsWith('GNU.sparse')) fail('sparse tar entries are forbidden');
  if (key === 'size') fail('pax size overrides are forbidden in bounded artifacts');
  if (key === 'path') state.path = value;
}

function paxRecordText(bytes: Buffer): string {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    fail('pax record is not valid UTF-8');
  }
}

function parsePaxRecord(cursor: PaxCursor, state: PaxState): void {
  const length = paxLength(cursor);
  const record = paxRecordText(cursor.bytes.subarray(length.valueStart, length.end - 1));
  const equals = record.indexOf('=');
  if (equals <= 0) fail('pax record is malformed');
  applyPaxRecord(record.slice(0, equals), record.slice(equals + 1), state);
  cursor.position = length.end;
}

function parsePaxRecords(bytes: Buffer): PaxState {
  const state: PaxState = { keys: new Set() };
  const cursor: PaxCursor = { bytes, position: 0 };
  while (cursor.position < cursor.bytes.length) parsePaxRecord(cursor, state);
  return state;
}

function metadataPath(entry: TarEntryData): string | undefined {
  if (entry.header.type === 'L') return tarText({ bytes: entry.data });
  if (entry.header.type === 'x') return parsePaxRecords(entry.data).path;
  return undefined;
}

interface WriteInput {
  root: string;
  path: TarPath;
  mode: number;
  data: Buffer;
}

function writeDirectory(root: string, path: TarPath): void {
  ioEnsureDirectory(join(root, ...path.segments));
}

function writeFile(input: WriteInput): void {
  const normalized = (input.mode & 0o111) !== 0 ? 0o755 : 0o644;
  ioWriteArtifactBytes(join(input.root, ...input.path.segments), input.data, normalized);
}

function entryKind(type: string): 'file' | 'directory' | null {
  if (type === '5') return 'directory';
  if (['0', '\0', '7'].includes(type)) return 'file';
  return null;
}

function claimParentDirectories(path: TarPath, kinds: Map<string, ClaimedEntryKind>): void {
  for (let length = 1; length < path.segments.length; length += 1) {
    const prefix = path.segments.slice(0, length).join('/');
    const existing = kinds.get(prefix);
    if (existing === 'file') fail(`tar entry is below regular file ${prefix}`, path.text);
    if (existing === undefined) kinds.set(prefix, 'implicit-directory');
  }
}

function explicitClaim(kind: ClaimedEntryKind | undefined): boolean {
  if (kind === 'file') return true;
  return kind === 'directory';
}

function implicitFileCollision(
  prior: ClaimedEntryKind | undefined,
  kind: 'file' | 'directory'
): boolean {
  if (prior !== 'implicit-directory') return false;
  return kind === 'file';
}

function claimEntry(
  path: TarPath,
  kind: 'file' | 'directory',
  kinds: Map<string, ClaimedEntryKind>
): void {
  claimParentDirectories(path, kinds);
  const prior = kinds.get(path.text);
  if (explicitClaim(prior)) {
    fail('tar entry path is duplicated or collides with another entry type', path.text);
  }
  if (implicitFileCollision(prior, kind)) {
    fail('tar entry path is duplicated or collides with another entry type', path.text);
  }
  kinds.set(path.text, kind);
}

function writeEntry(state: ExtractionState, entry: TarEntryData, path: TarPath): void {
  const kind = entryKind(entry.header.type);
  if (kind === null) {
    fail(`tar entry type ${JSON.stringify(entry.header.type)} is forbidden`, path.text);
  }
  claimEntry(path, kind, state.kinds);
  if (kind === 'directory') writeDirectory(state.root, path);
  if (kind === 'file') {
    writeFile({ root: state.root, path, mode: entry.header.mode, data: entry.data });
  }
}

function dataAt(state: ExtractionState, header: TarHeader): Buffer {
  const end = state.offset + TAR_BLOCK_BYTES + paddedSize(header.size);
  if (end > state.archive.length) fail('tar archive is truncated');
  return state.archive.subarray(
    state.offset + TAR_BLOCK_BYTES,
    state.offset + TAR_BLOCK_BYTES + header.size
  );
}

function trailerIsZero(state: ExtractionState): boolean {
  return state.archive.subarray(state.offset).every(byte => byte === 0);
}

function globalPax(entry: TarEntryData): void {
  const path = parsePaxRecords(entry.data).path;
  if (path !== undefined) fail('global pax path metadata is forbidden');
}

function capturePathMetadata(state: ExtractionState, entry: TarEntryData): void {
  if (state.longPath !== undefined)
    fail('tar path metadata has no following entry', state.longPath);
  state.longPath = metadataPath(entry);
}

function pathMetadataType(type: string): boolean {
  return ['x', 'L'].includes(type);
}

function consumeEntryPath(state: ExtractionState, entry: TarEntryData): void {
  const rawPath = state.longPath ?? entry.header.path;
  state.longPath = undefined;
  const path = normalizeTarPath(rawPath);
  if (path === null) fail('tar entry path escapes or is not canonical', rawPath);
  if (path.segments.length === 0) {
    if (entry.header.type === '5') return;
    fail('tar entry path escapes or is not canonical', rawPath);
  }
  writeEntry(state, entry, path);
}

function consumeEntry(state: ExtractionState, entry: TarEntryData): void {
  if (entry.header.type === 'g') {
    globalPax(entry);
    return;
  }
  if (pathMetadataType(entry.header.type)) {
    capturePathMetadata(state, entry);
    return;
  }
  consumeEntryPath(state, entry);
}

function blockAt(state: ExtractionState): Buffer {
  return state.archive.subarray(state.offset, state.offset + TAR_BLOCK_BYTES);
}

function readEntry(state: ExtractionState): void {
  const block = blockAt(state);
  if (zeroBlock(block)) {
    state.closed = true;
    return;
  }
  const header = parseHeader(block);
  const entry = { header, data: dataAt(state, header) };
  state.offset += TAR_BLOCK_BYTES + paddedSize(header.size);
  consumeEntry(state, entry);
}

function hasBlock(state: ExtractionState): boolean {
  return state.offset + TAR_BLOCK_BYTES <= state.archive.length;
}

function extractionState(archive: Buffer, root: string): ExtractionState {
  return { root, archive, offset: 0, kinds: new Map(), closed: false };
}

function validateEnd(state: ExtractionState): void {
  if (!state.closed) fail('tar archive is truncated or has trailing data');
  if (!trailerIsZero(state)) fail('tar archive is truncated or has trailing data');
  if (state.longPath !== undefined)
    fail('tar path metadata has no following entry', state.longPath);
}

/** Extract `archive` below `root`. The archive must end with a zero block
 *  and contain only zero padding after it; trailing garbage is not ignored
 *  because another implementation might interpret it differently. */
export function extractTarTree(archive: Buffer, root: string): void {
  ioEnsureDirectory(root);
  const state = extractionState(archive, root);
  while (hasBlock(state)) {
    readEntry(state);
    if (state.closed) break;
  }
  validateEnd(state);
}
