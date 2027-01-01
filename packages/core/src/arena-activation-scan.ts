/** arena-activation-scan — bounded post-activation filesystem and git-control
 *  audits. These helpers return evidence issues only; treatment trust,
 *  activation orchestration, and error taxonomy remain in arena-isolation. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ARENA_OUTPUT_SCAN_MAX_BYTES } from './arena-adapter.ts';
import { sortedArenaWireIssues, type ArenaWireIssue } from './arena-wire.ts';
import { ioLstatKind, ioReadDirRawBounded, ioReadRegularFileBytes } from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';

const ACTIVATION_TREE_SCAN_MAX_ENTRIES = 20_000;
const ACTIVATION_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function scanIssue(input: { path: string; message: string }): ArenaWireIssue {
  return input;
}

function activationEntryName(raw: Buffer): string | undefined {
  try {
    return ACTIVATION_UTF8.decode(raw);
  } catch {
    return undefined;
  }
}

export interface ArenaActivationTreeScan {
  files: string[];
  issues: ArenaWireIssue[];
}

export interface ArenaActivationScanBudget {
  entriesSeen: number;
  overflowed: boolean;
}

type ArenaRawDirectoryEntries = ReturnType<typeof ioReadDirRawBounded>['entries'];

interface ActivationScanState {
  files: string[];
  issues: ArenaWireIssue[];
  pending: string[];
  budget: ArenaActivationScanBudget;
}

function consumeActivationScanEntry(budget: ArenaActivationScanBudget): boolean {
  if (budget.overflowed) return false;
  budget.entriesSeen += 1;
  if (budget.entriesSeen <= ACTIVATION_TREE_SCAN_MAX_ENTRIES) return true;
  budget.overflowed = true;
  return false;
}

function scanActivationEntry(input: {
  state: ActivationScanState;
  label: string;
  current: string;
  currentPath: string;
  entry: ArenaRawDirectoryEntries[number];
}): void {
  const name = activationEntryName(input.entry.name);
  if (name === undefined) {
    input.state.issues.push(
      scanIssue({
        path: input.label,
        message: 'activation write-tree names must be valid UTF-8',
      })
    );
    return;
  }
  const child = input.current === '' ? name : `${input.current}/${name}`;
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(join(input.currentPath, name));
  } catch {
    input.state.issues.push(
      scanIssue({
        path: `${input.label}/${child}`,
        message: 'activation write-tree entry changed during audit',
      })
    );
    return;
  }
  if (kind.directory) {
    input.state.pending.push(child);
  } else if (kind.regularFile) {
    input.state.files.push(child);
  } else {
    input.state.issues.push(
      scanIssue({
        path: `${input.label}/${child}`,
        message: 'activation writes must be regular files, never links or devices',
      })
    );
  }
}

function scanActivationDirectory(input: {
  state: ActivationScanState;
  root: string;
  label: string;
  current: string;
}): void {
  const currentPath =
    input.current === '' ? input.root : join(input.root, ...input.current.split('/'));
  let entries: ArenaRawDirectoryEntries;
  try {
    const part = ioReadDirRawBounded(
      currentPath,
      ACTIVATION_TREE_SCAN_MAX_ENTRIES - input.state.budget.entriesSeen
    );
    if (part.overflowed) {
      input.state.budget.overflowed = true;
      return;
    }
    entries = part.entries;
    entries.sort((left, right) => Buffer.compare(left.name, right.name));
  } catch {
    input.state.issues.push(
      scanIssue({
        path: input.label,
        message: 'activation write root must remain readable',
      })
    );
    return;
  }
  for (const entry of entries) {
    if (!consumeActivationScanEntry(input.state.budget)) return;
    scanActivationEntry({ ...input, currentPath, entry });
  }
}

function activationScanRootIssues(input: { root: string; label: string }): ArenaWireIssue[] {
  let rootKind: ReturnType<typeof ioLstatKind>;
  try {
    rootKind = ioLstatKind(input.root);
  } catch {
    return [
      scanIssue({
        path: input.label,
        message: 'activation write root must remain inspectable without following links',
      }),
    ];
  }
  return rootKind.directory
    ? []
    : [
        scanIssue({
          path: input.label,
          message: 'activation write root must be a real directory, never a link or replacement',
        }),
      ];
}

function scanPendingActivationDirectories(input: {
  state: ActivationScanState;
  root: string;
  label: string;
}): void {
  while ([input.state.pending.length > 0, !input.state.budget.overflowed].every(Boolean)) {
    scanActivationDirectory({
      state: input.state,
      root: input.root,
      label: input.label,
      current: input.state.pending.shift() ?? '',
    });
  }
}

function activationScanResult(input: {
  state: ActivationScanState;
  label: string;
  ownsBudget: boolean;
}): ArenaActivationTreeScan {
  const overflowIssues =
    input.ownsBudget && input.state.budget.overflowed
      ? [
          scanIssue({
            path: input.label,
            message: 'activation write tree exceeds the audit bound',
          }),
        ]
      : [];
  const files = input.state.files;
  files.sort(comparePathBytes);
  return {
    files,
    issues: [...input.state.issues, ...overflowIssues],
  };
}

/** Enumerate a treatment write tree without following links. The scan is
 *  bounded by entry count and byte-order deterministic so repeated runs audit
 *  the same evidence in the same order. */
export function scanArenaActivationFiles(input: {
  root: string;
  label: string;
  scanBudget?: ArenaActivationScanBudget;
}): ArenaActivationTreeScan {
  const rootIssues = activationScanRootIssues(input);
  if (rootIssues.length > 0) return { files: [], issues: rootIssues };
  const budget = input.scanBudget ?? { entriesSeen: 0, overflowed: false };
  const state: ActivationScanState = {
    files: [],
    issues: [],
    pending: [''],
    budget,
  };
  scanPendingActivationDirectories({ state, root: input.root, label: input.label });
  return activationScanResult({
    state,
    label: input.label,
    ownsBudget: input.scanBudget === undefined,
  });
}

export interface ArenaGitMetadataSnapshot {
  rows: Map<string, string>;
  issues: ArenaWireIssue[];
}

interface ArenaGitMetadataScanState {
  rows: Map<string, string>;
  issues: ArenaWireIssue[];
  bytesScanned: number;
  scanBudget: ArenaActivationScanBudget;
}

function hashGitControlFile(input: {
  state: ArenaGitMetadataScanState;
  path: string;
  relativePath: string;
}): void {
  const { state, path, relativePath } = input;
  if (state.bytesScanned >= ARENA_OUTPUT_SCAN_MAX_BYTES) {
    state.issues.push(
      scanIssue({
        path: `.git/${relativePath}`,
        message: 'git metadata exceeds the audit byte bound',
      })
    );
    return;
  }
  try {
    const bytes = ioReadRegularFileBytes(path, {
      maxBytes: ARENA_OUTPUT_SCAN_MAX_BYTES - state.bytesScanned,
    }).bytes;
    state.bytesScanned += bytes.length;
    state.rows.set(relativePath, createHash('sha256').update(bytes).digest('hex'));
  } catch {
    state.issues.push(
      scanIssue({
        path: `.git/${relativePath}`,
        message: 'git metadata must remain readable regular files',
      })
    );
  }
}

function scanGitControlDirectory(input: {
  state: ArenaGitMetadataScanState;
  path: string;
  relativePath: string;
}): void {
  const { state, path, relativePath } = input;
  if (state.scanBudget.overflowed) return;
  const scan = scanArenaActivationFiles({
    root: path,
    label: `.git/${relativePath}`,
    scanBudget: state.scanBudget,
  });
  state.issues.push(...scan.issues);
  for (const file of scan.files) {
    hashGitControlFile({
      state,
      path: join(path, ...file.split('/')),
      relativePath: `${relativePath}/${file}`,
    });
  }
}

function scanGitControlEntry(input: {
  state: ArenaGitMetadataScanState;
  gitDir: string;
  name: string;
}): void {
  const { state, gitDir, name } = input;
  if (state.scanBudget.overflowed) return;
  const path = join(gitDir, name);
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(path);
  } catch {
    state.issues.push(
      scanIssue({
        path: `.git/${name}`,
        message: 'git metadata changed during audit',
      })
    );
    return;
  }
  if (kind.directory) {
    if (name !== 'objects') scanGitControlDirectory({ state, path, relativePath: name });
  } else if (kind.regularFile) {
    hashGitControlFile({ state, path, relativePath: name });
  } else {
    state.issues.push(
      scanIssue({
        path: `.git/${name}`,
        message: 'git metadata must be regular files or directories',
      })
    );
  }
}

/** Hash non-object git control files without following links. Object contents
 *  are already content-addressed and pinned tree state is audited separately;
 *  links, devices, unreadable entries, and control-file mutations are evidence
 *  issues rather than silent audit gaps. */
export function arenaGitMetadataSnapshot(input: {
  gitDir: string;
  scanBudget?: ArenaActivationScanBudget;
}): ArenaGitMetadataSnapshot {
  const state: ArenaGitMetadataScanState = {
    rows: new Map(),
    issues: [],
    bytesScanned: 0,
    scanBudget: input.scanBudget ?? { entriesSeen: 0, overflowed: false },
  };
  try {
    const part = ioReadDirRawBounded(
      input.gitDir,
      ACTIVATION_TREE_SCAN_MAX_ENTRIES - state.scanBudget.entriesSeen
    );
    if (part.overflowed) state.scanBudget.overflowed = true;
    const entries = part.entries;
    entries.sort((left, right) => Buffer.compare(left.name, right.name));
    for (const entry of entries) {
      if (!consumeActivationScanEntry(state.scanBudget)) break;
      const name = activationEntryName(entry.name);
      if (name === undefined) {
        state.issues.push(
          scanIssue({
            path: '.git',
            message: 'git metadata names must be valid UTF-8',
          })
        );
      } else {
        scanGitControlEntry({ state, gitDir: input.gitDir, name });
      }
    }
  } catch {
    state.issues.push(
      scanIssue({ path: '.git', message: 'git metadata root must remain readable' })
    );
  }
  const overflowIssues = state.scanBudget.overflowed
    ? [scanIssue({ path: '.git', message: 'git metadata exceeds the audit entry bound' })]
    : [];
  return { rows: state.rows, issues: sortedArenaWireIssues([...state.issues, ...overflowIssues]) };
}

function gitMetadataDifferenceIssues(
  before: ArenaGitMetadataSnapshot,
  after: ArenaGitMetadataSnapshot
): ArenaWireIssue[] {
  const paths = [...new Set([...before.rows.keys(), ...after.rows.keys()])].sort(comparePathBytes);
  return paths.flatMap(path => {
    const beforeHash = before.rows.get(path);
    const afterHash = after.rows.get(path);
    return beforeHash === afterHash
      ? []
      : [
          scanIssue({
            path: `.git/${path}`,
            message: 'activation must not mutate git metadata',
          }),
        ];
  });
}

export function arenaActivationGitMetadataIssues(
  before: ArenaGitMetadataSnapshot,
  after: ArenaGitMetadataSnapshot
): ArenaWireIssue[] {
  return sortedArenaWireIssues([
    ...before.issues,
    ...after.issues,
    ...gitMetadataDifferenceIssues(before, after),
  ]);
}
