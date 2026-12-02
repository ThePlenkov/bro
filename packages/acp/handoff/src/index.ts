import { readFileSync } from 'node:fs';
import { transcode } from './transcode.ts';
import type { SeedPackage, TranscodeOpts } from './types.ts';

export { transcode, tailWithin } from './transcode.ts';
export { renderSeed } from './render.ts';
export type { SeedPackage, TranscodeOpts } from './types.ts';
export {
  asRow,
  extractFiles,
  extractCommand,
  contentText,
  isWriteishTool,
  isExecuteTool,
} from './extract.ts';

/** Read a `.events.jsonl` journal and transcode it — the one IO edge
 *  in the package. Malformed lines skip silently, matching transcode's
 *  contract for unknown rows. */
export function transcodeJournalFile(path: string, opts: TranscodeOpts = {}): SeedPackage {
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  const text = readFileSync(path, 'utf8');
  const rows: unknown[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // malformed journal lines skip — crashed sessions write dirty tails
    }
  }
  return transcode(rows, { ...opts, archivePath: opts.archivePath ?? path });
}
