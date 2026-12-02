/** All filesystem access for @broject/spec. Spec paths are inherently
 *  dynamic — `sdd.dir` is config-resolved and containment-checked by
 *  specDirAbs before it reaches a store, doc paths come from the
 *  protocol scan — so every call concentrates here where it can be
 *  audited in one place, the same seam brose/brotocol keep. */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';

export const ioExists = (path: string): boolean => existsSync(path);

// nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
export const ioRead = (path: string): string => readFileSync(path, 'utf8');

export const ioReadDir = (path: string): Dirent[] => readdirSync(path, { withFileTypes: true });

export const ioRealPath = (path: string): string => realpathSync(path);

export const ioStat = (path: string) => statSync(path);

export const ioMkdir = (path: string, recursive = false): void => {
  mkdirSync(path, { recursive });
};

export const ioWrite = (path: string, content: string): void => {
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  writeFileSync(path, content, 'utf8');
};
