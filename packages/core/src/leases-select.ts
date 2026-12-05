/**
 * The lease-store seam — one place that answers "which store backs
 * this project's leases". `fleet.leases.store` in bro.config.json
 * decides: absent or 'local' keeps the per-host store (today's
 * behavior everywhere), 'git' pins every op to the origin ref store
 * so a claim on one host is visible to every other host sharing the
 * remote. The git store is network-bound per op — the config is
 * opt-in, never defaulted.
 */
import { loadConfig } from './config.ts';
import { gitLeaseStore } from './leases-git.ts';
import { type LeaseStore, localLeaseStore } from './leases.ts';
import { projectId } from './project-id.ts';

export function leaseStoreFor(dir: string, opts: { stateHome?: string } = {}): LeaseStore {
  let store: string | undefined;
  try {
    store = loadConfig(dir).fleet.leases.store;
  } catch {
    // unreadable config degrades to the local default — lease reads
    // are advisory everywhere they are consumed
  }
  if (store === 'git') {
    return gitLeaseStore(dir);
  }
  return localLeaseStore(projectId(dir), opts.stateHome === undefined ? {} : { stateHome: opts.stateHome });
}
