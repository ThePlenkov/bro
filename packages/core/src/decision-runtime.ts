/**
 * decision-runtime — narrow composition helpers that read BRO-68 policy from
 * `bro.lock` and construct the runtime seams. These helpers perform no config
 * evaluation and no plugin resolution; they only connect already-locked law
 * to bootstrap-core mechanisms.
 */
import type { BroLock } from './bro-lock.ts';
import { DecisionMetaMeter } from './decision-meta-meter.ts';
import { decisionPolicyFromLock } from './decision-policy.ts';
import {
  decisionShadowLogPath,
  FileDecisionShadowLog,
  type FileDecisionShadowLogOptions,
} from './decision-shadow-log.ts';

/** Construct the per-session meta-meter with the locked operator ratio. */
export function decisionMetaMeterFromLock(lock: BroLock): DecisionMetaMeter {
  return new DecisionMetaMeter({ capRatio: decisionPolicyFromLock(lock).metaBudgetRatio });
}

/** Construct the repository-local shadow-log sink using the locked rotation
 *  bound. Null means there is no repository state plane; hook-bus composition
 *  must treat that as unavailable infrastructure rather than silently turning
 *  the mandatory evidence log off. */
export function repositoryDecisionShadowLog(
  dir: string,
  lock: BroLock,
  options: Omit<FileDecisionShadowLogOptions, 'path' | 'maxBytes'> = {}
): FileDecisionShadowLog | null {
  const path = decisionShadowLogPath(dir);
  if (path === null) return null;
  return new FileDecisionShadowLog({
    path,
    maxBytes: decisionPolicyFromLock(lock).shadowLogMaxBytes,
    ...options,
  });
}
