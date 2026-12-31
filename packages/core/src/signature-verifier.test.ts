import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  createEd25519VerifiedSignatureVerifier,
  verifiedSignaturePayloadBytes,
} from './signature-verifier.ts';
import { resolveBroLock, type ResolutionPlugin, SetupResolutionError } from './resolution.ts';
import { TEST_QUERY_CONTRACT as QUERY } from './test-contracts.ts';
import { makeTestTree } from './test-tree.ts';

function artifactTree() {
  return makeTestTree('bro-signed-artifact-', 'tree', {
    'index.js': 'export {}\n',
    'lib/sibling.js': 'export const sibling = true\n',
  });
}

function keys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    ...pair,
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function signedPayload(ref: string, version: string, treeHash: string) {
  return verifiedSignaturePayloadBytes({ pluginRef: ref, version, treeHash, signature: undefined });
}

test('Ed25519 verification binds plugin id, version, and tree hash in the canonical payload', () => {
  const key = keys();
  const payload = {
    pluginRef: '@broject/search',
    version: '1.2.0',
    treeHash: 'a'.repeat(64),
    signature: undefined,
  };
  assert.equal(
    verifiedSignaturePayloadBytes(payload).toString('utf8'),
    `@broject/search@1.2.0\n${'a'.repeat(64)}\n`
  );
  const signature = sign(null, verifiedSignaturePayloadBytes(payload), key.privateKey).toString(
    'base64'
  );
  const verifier = createEd25519VerifiedSignatureVerifier(key.publicPem);
  assert.deepEqual(verifier.verifyVerifiedSignature({ ...payload, signature }), { ok: true });

  for (const mutation of [
    { pluginRef: '@broject/other' },
    { version: '1.2.1' },
    { treeHash: 'b'.repeat(64) },
  ]) {
    assert.deepEqual(verifier.verifyVerifiedSignature({ ...payload, ...mutation, signature }), {
      ok: false,
      reason: 'mismatch',
    });
  }
});

test('missing, malformed, wrong-key, and non-canonical signatures fail closed', () => {
  const key = keys();
  const wrong = keys();
  const payload = {
    pluginRef: '@broject/search',
    version: '1.2.0',
    treeHash: 'a'.repeat(64),
    signature: undefined,
  };
  const signatureBytes = sign(null, verifiedSignaturePayloadBytes(payload), key.privateKey);
  const verifier = createEd25519VerifiedSignatureVerifier(key.publicPem);
  const wrongVerifier = createEd25519VerifiedSignatureVerifier(wrong.publicPem);
  const valid = signatureBytes.toString('base64');

  assert.deepEqual(verifier.verifyVerifiedSignature(payload), { ok: false, reason: 'missing' });
  for (const malformed of [
    'not-base64',
    valid.slice(0, -1),
    `!${valid.slice(1)}`,
    signatureBytes.toString('hex'),
  ]) {
    assert.deepEqual(verifier.verifyVerifiedSignature({ ...payload, signature: malformed }), {
      ok: false,
      reason: 'malformed',
    });
  }
  assert.deepEqual(wrongVerifier.verifyVerifiedSignature({ ...payload, signature: valid }), {
    ok: false,
    reason: 'mismatch',
  });
});

test('resolution accepts a verified artifact only when the real Ed25519 signature verifies', () => {
  const key = keys();
  const artifact = artifactTree();
  const ref = '@broject/search';
  const version = '1.2.0';
  const signature = sign(
    null,
    signedPayload(ref, version, artifact.treeHash),
    key.privateKey
  ).toString('base64');
  const plugin: ResolutionPlugin = {
    ref,
    version,
    origin: {
      type: 'registry',
      registry: 'official',
      source: 'official',
      artifactPath: artifact.path,
      treeHash: artifact.treeHash,
      signature,
    },
    implements: [{ slot: QUERY.id, semver: '^2' }],
  };
  const result = resolveBroLock(
    {
      coreVersion: '0.3.4',
      contracts: [QUERY],
      plugins: [plugin],
      slots: { [QUERY.id]: { mode: 'multi', active: [ref] } },
    },
    { signatureVerifier: createEd25519VerifiedSignatureVerifier(key.publicPem) }
  );
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, [ref]);
  assert.equal(result.lock.plugins[ref]?.trustTier, 'verified');

  for (const invalid of [undefined, 'malformed']) {
    const invalidOrigin = { ...plugin.origin, signature: invalid } as ResolutionPlugin['origin'];
    const invalidPlugin = { ...plugin, origin: invalidOrigin };
    assert.throws(
      () =>
        resolveBroLock(
          { coreVersion: '0.3.4', contracts: [QUERY], plugins: [invalidPlugin], slots: {} },
          { signatureVerifier: createEd25519VerifiedSignatureVerifier(key.publicPem) }
        ),
      err =>
        err instanceof SetupResolutionError &&
        err.diagnostics[0]?.code === 'fetch.signature_invalid'
    );
  }
});
