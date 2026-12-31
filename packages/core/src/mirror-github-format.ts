/**
 * mirror-github-format — the byte-exact body, marker, and type/status mapping
 * rules owned by BRO-72's GitHub projection. This module is pure: it performs
 * no network, filesystem, token, or clock access and is therefore safe to use
 * in hermetic projection tests.
 */

export const MIRROR_GENERATED_MARKER_PREFIX = '<!-- bro:mirror:v1:backend=';
export const MIRROR_GENERATED_MARKER_SUFFIX = ' -->';
export const MIRROR_BACKEND_MARKER_TEXT = '<!-- bro:mirror:';
export const MIRROR_BACKEND_MARKER_REPLACEMENT = '&lt;!-- bro:mirror:';

export interface MirrorBodyMarkerV1 {
  backend: string;
  id: string;
}

/** RFC 3986 unreserved characters are the only bytes emitted literally. */
const UNRESERVED = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~-');

/** RFC 3986 percent-encoding with uppercase hex, exactly as BRO-72 requires
 *  for backend and item identity embedded in generated mirror text. */
export interface MirrorTextInput {
  value: string;
}

export function percentEncodeMirrorComponent(input: MirrorTextInput): string {
  const bytes = new TextEncoder().encode(input.value);
  let encoded = '';
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    encoded += UNRESERVED.has(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return encoded;
}

interface HexByteInput {
  text: string;
  offset: number;
}

function hexByte(input: HexByteInput): number | undefined {
  if (input.offset + 2 > input.text.length) return undefined;
  const text = input.text.slice(input.offset, input.offset + 2);
  const value = Number.parseInt(text, 16);
  const canonical = value.toString(16).padStart(2, '0');
  const valid = [
    Number.isInteger(value),
    value >= 0,
    value <= 255,
    text.toLowerCase() === canonical,
  ];
  return valid.every(Boolean) ? value : undefined;
}

const MARKER_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function percentDecodeMirrorComponent(input: MirrorTextInput): string | undefined {
  const encoded = input.value;
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length; index += 1) {
    const char = encoded.charAt(index);
    if (char !== '%') {
      if (!UNRESERVED.has(char)) return undefined;
      bytes.push(char.charCodeAt(0));
      continue;
    }
    const byte = hexByte({ text: encoded, offset: index + 1 });
    if (byte === undefined) return undefined;
    bytes.push(byte);
    index += 2;
  }
  try {
    return MARKER_UTF8.decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

interface MarkerParseInput {
  body: string;
  start: number;
}

function parseMarkerAt(input: MarkerParseInput): MirrorBodyMarkerV1 | undefined {
  const body = input.body;
  const payloadStart = input.start + MIRROR_GENERATED_MARKER_PREFIX.length;
  const idSeparator = body.indexOf(':id=', payloadStart);
  if (idSeparator < 0) return undefined;
  const end = body.indexOf(MIRROR_GENERATED_MARKER_SUFFIX, idSeparator + 4);
  if (end < 0) return undefined;
  const encodedBackend = body.slice(payloadStart, idSeparator);
  const encodedId = body.slice(idSeparator + 4, end);
  if (encodedBackend.length === 0 || encodedId.length === 0) return undefined;
  const backend = percentDecodeMirrorComponent({ value: encodedBackend });
  const id = percentDecodeMirrorComponent({ value: encodedId });
  if (backend === undefined || id === undefined) return undefined;
  return { backend, id };
}

/** Extract every syntactically valid generated marker. Recovery never uses a
 *  lone marker count as proof of uniqueness: callers must treat more than one
 *  marker for the same backend id, whether in one body or across issues, as a
 *  duplicate-marker conflict. Invalid lookalikes are ignored rather than
 *  matched because BRO-72 forbids title-like fuzzy recovery. */
export function extractMirrorBodyMarkers(input: MirrorTextInput): MirrorBodyMarkerV1[] {
  const body = input.value;
  const markers: MirrorBodyMarkerV1[] = [];
  let cursor = 0;
  while (cursor <= body.length) {
    const start = body.indexOf(MIRROR_GENERATED_MARKER_PREFIX, cursor);
    if (start < 0) break;
    const marker = parseMarkerAt({ body, start });
    if (marker !== undefined) markers.push(marker);
    cursor = start + MIRROR_GENERATED_MARKER_PREFIX.length;
  }
  return markers;
}

/** Backend content is mirror input, not marker authority. Neutralize every
 *  marker-looking prefix inside it so the generated footer remains the only
 *  readable recovery marker in the remote issue body. */
export function neutralizeMirrorBackendMarkers(input: MirrorTextInput): string {
  return input.value.split(MIRROR_BACKEND_MARKER_TEXT).join(MIRROR_BACKEND_MARKER_REPLACEMENT);
}

export interface MirrorBodyInput {
  backend: string;
  id: string;
  backendBody: string;
}

export function renderMirrorIssueBody(input: MirrorBodyInput): string {
  const pctBackend = percentEncodeMirrorComponent({ value: input.backend });
  const pctId = percentEncodeMirrorComponent({ value: input.id });
  return `${neutralizeMirrorBackendMarkers({ value: input.backendBody })}\n\n---\nMirrored from \`${pctBackend}\` item \`${pctId}\` by bro. Edit the backend item, not this issue.\n${MIRROR_GENERATED_MARKER_PREFIX}${pctBackend}:id=${pctId}${MIRROR_GENERATED_MARKER_SUFFIX}`;
}

export function renderMirrorTombstoneBody(input: MirrorBodyMarkerV1): string {
  const pctBackend = percentEncodeMirrorComponent({ value: input.backend });
  const pctId = percentEncodeMirrorComponent({ value: input.id });
  return `Mirrored backend item ${pctId} was deleted; this issue is retained as a tombstone.\n${MIRROR_GENERATED_MARKER_PREFIX}${pctBackend}:id=${pctId}${MIRROR_GENERATED_MARKER_SUFFIX}`;
}

export const DEFAULT_MIRROR_ISSUE_TYPE_MAP: Readonly<Record<string, string | null>> = Object.freeze(
  {
    epic: 'Epic',
    task: 'Task',
    bug: 'Bug',
    feature: 'Feature',
    chore: 'Task',
  }
);

export type MirrorIssueTypeResolution =
  { kind: 'type'; name: string | null } | { kind: 'unmapped' };

/** Resolve the native GitHub issue type. A present `issueTypeMap` replaces
 *  the whole default map by contract; undefined in that map means the backend
 *  type is unmapped (a runtime dead letter), while explicit null means no
 *  native type should be written. */
export interface MirrorIssueTypeInput {
  backendType: string;
  issueTypeMap?: Record<string, string | null>;
}

export function resolveMirrorIssueType(input: MirrorIssueTypeInput): MirrorIssueTypeResolution {
  const map = input.issueTypeMap ?? DEFAULT_MIRROR_ISSUE_TYPE_MAP;
  const descriptor = Object.getOwnPropertyDescriptor(map, input.backendType);
  if (descriptor === undefined) return { kind: 'unmapped' };
  return { kind: 'type', name: descriptor.value ?? null };
}

export const BD_REQUIRED_PROJECT_STATUSES = Object.freeze([
  'open',
  'in_progress',
  'blocked',
  'deferred',
  'closed',
  'pinned',
  'hooked',
] as const);

/** The exact open/closed projection rule. All non-`closed` backend states —
 *  including backend-specific states such as hooked or pinned — are open on
 *  GitHub; Project status carries their finer-grained meaning. */
export function mirrorIssueState(input: MirrorTextInput): 'open' | 'closed' {
  return input.value === 'closed' ? 'closed' : 'open';
}
