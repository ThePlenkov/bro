/** Machine/boot identity for shared ownership records. Hostnames are
 *  not unique across replicas, while raw machine ids are sensitive-ish
 *  correlation tokens; this hash gives ownership records a stable,
 *  non-sensitive machine discriminant. Linux uses boot_id (a reboot
 *  invalidates every old pid); BSD/macOS use the host UUID where sysctl
 *  exposes it. Empty means unverifiable: callers must fail closed. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const SYSCTL_HOSTUUID_PLATFORMS = new Set<NodeJS.Platform>(['darwin', 'freebsd', 'openbsd']);

export function machineToken(host: string): string {
  let material = '';
  try {
    if (process.platform === 'linux') {
      material = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } else if (SYSCTL_HOSTUUID_PLATFORMS.has(process.platform)) {
      material = execFileSync(
        'sysctl', // NOSONAR — PATH lookup is the platform contract
        ['-n', 'kern.hostuuid'],
        { encoding: 'utf8', timeout: 1000 }
      ).trim();
    }
  } catch {
    return '';
  }
  if (material === '') {
    return '';
  }
  return createHash('sha256').update(`${host}\0${material}`).digest('hex').slice(0, 32);
}
