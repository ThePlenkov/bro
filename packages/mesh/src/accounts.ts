import { parseRigUri } from './identity.ts';
import { rigSubjectToken } from './subject.ts';

export interface MeshAccountConfig {
  /** NATS account containing the hub. */
  hubAccount: string;
  /** Account assigned to this leaf rig. */
  leafAccount: string;
  /** Environment/credential-helper key, never the credential itself. */
  credentialsRef: string;
  /** Optional operator-visible name for the account provisioning record. */
  accountRef?: string;
}

export interface MeshPermissions {
  publish: string[];
  subscribe: string[];
}

export interface OnboardingPlan {
  rig: string;
  account: string;
  credentialsRef: string;
  steps: readonly string[];
}

export function validateAccountConfig(config: MeshAccountConfig): string[] {
  const errors: string[] = [];
  if (config.hubAccount.trim() === '') errors.push('hubAccount is required');
  if (config.leafAccount.trim() === '') errors.push('leafAccount is required');
  if (config.credentialsRef.trim() === '' || config.credentialsRef.includes(' '))
    errors.push('credentialsRef must be an environment or credential-helper key');
  if (config.accountRef?.trim() === '') errors.push('accountRef must not be empty');
  return errors;
}

/**
 * Least-privilege permissions for a leaf. A leaf may send to peer inboxes,
 * answer on its own reply subject, and consume only its own inbox/reply.
 * The hub provisions these subjects; clients never get an operator JWT.
 */
export function permissionsForRig(rig: string, peerRigs: readonly string[]): MeshPermissions {
  if (parseRigUri(rig) === null) throw new Error('invalid rig identity');
  const own = rigSubjectToken(rig);
  const peers = peerRigs.map(peer => {
    if (parseRigUri(peer) === null) throw new Error('invalid peer rig identity');
    return `mesh.${rigSubjectToken(peer)}.inbox`;
  });
  peers.sort((left, right) => left.localeCompare(right));
  return {
    publish: [...peers, `mesh.${own}.reply`],
    subscribe: [`mesh.${own}.inbox`, `mesh.${own}.reply`],
  };
}

/** Operator-driven onboarding record. The credential value is intentionally absent. */
export function onboardingPlan(
  rig: string,
  config: Pick<MeshAccountConfig, 'leafAccount' | 'credentialsRef'>
): OnboardingPlan {
  if (parseRigUri(rig) === null) throw new Error('invalid rig identity');
  if (config.leafAccount.trim() === '' || config.credentialsRef.trim() === '')
    throw new Error('leafAccount and credentialsRef are required');
  return {
    rig,
    account: config.leafAccount,
    credentialsRef: config.credentialsRef,
    steps: [
      'Create a leaf account under the hub operator account',
      'Issue a scoped NATS credential for the leaf account',
      'Store the credential in the configured environment or credential helper',
      'Add mesh.nats account and credentialsRef to the rig configuration',
      'Run bro doctor, then connect the leaf and verify the ACL probe',
    ],
  };
}
