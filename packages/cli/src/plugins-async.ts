import { loadConfigAsync, type ConfigLayerName } from '@broject/core';
import { pluginConfigSections } from './plugins.ts';

/** Async loadBroConfig — the probe-path twin (bro-olc46). Archive and
 *  guard probes resolve per-worktree connector pins inside parallel
 *  async sweeps, where the sync twin's spawnSync/execFileSync layer scan
 *  would freeze unrelated probes on a cold cache. Same merged answer.
 *  Lives outside the registry file because that file is a CodeScene
 *  hotspot on declaration count. */
export function loadBroConfigAsync(cwd: string = process.cwd(), only?: readonly ConfigLayerName[]) {
  return loadConfigAsync(cwd, pluginConfigSections(), only);
}
