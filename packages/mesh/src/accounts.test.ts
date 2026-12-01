import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onboardingPlan, permissionsForRig, validateAccountConfig } from './accounts.ts';

test('leaf permissions are scoped to peer inboxes and own subjects', () => {
  assert.deepEqual(permissionsForRig('mesh://acme/worker', ['mesh://acme/hub']), {
    publish: ['mesh.acme~hub.inbox', 'mesh.acme~worker.reply'],
    subscribe: ['mesh.acme~worker.inbox', 'mesh.acme~worker.reply'],
  });
});

test('account validation rejects empty credential references', () => {
  assert.deepEqual(
    validateAccountConfig({ hubAccount: 'HUB', leafAccount: 'LEAF', credentialsRef: ' ' }),
    ['credentialsRef must be an environment or credential-helper key']
  );
});

test('onboarding plan contains no credential value', () => {
  const plan = onboardingPlan('mesh://acme/worker', {
    leafAccount: 'ACME_WORKER',
    credentialsRef: 'BRO_WORKER_CREDS',
  });
  assert.equal(plan.account, 'ACME_WORKER');
  assert.equal(plan.credentialsRef, 'BRO_WORKER_CREDS');
  assert.equal(JSON.stringify(plan).includes('secret'), false);
});
