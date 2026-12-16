import { definePlugin } from '@broject/core';
import { profileSection } from './profile-config.ts';
import { runProfileCommand } from './profile.ts';

/** `bro profile` — the composable bro profile (spec: specs/bro-7yv.spec.md);
 *  core ⊕ config layers. Lives outside the registry file because that
 *  file is a CodeScene hotspot on declaration count — a new command
 *  belongs in its own module, the array only collects. */
export const profilePlugin = definePlugin({
  name: 'profile',
  group: 'self',
  // `/bro` tells the agent to run this and operate under what it prints
  summary: 'Composable bro profile — core ⊕ config layers: personality + behavior [--json]',
  run: runProfileCommand,
  configKey: 'profile',
  configSchema: profileSection,
});
