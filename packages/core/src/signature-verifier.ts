/** signature-verifier — BRO-66 Ed25519 verified-tier mechanics.
 *
 *  The signed payload is exactly
 *  `"<plugin-id>@<version>\n<artifact-file-tree-sha256>\n"` as UTF-8. The
 *  registry signature is canonical padded base64 of the 64-byte Ed25519
 *  signature. Verification is offline: callers provide the registry public
 *  key shipped with bootstrap-core; this module never performs key discovery
 *  or network access.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import type { VerifiedSignaturePayload, VerifiedSignatureVerifier } from './resolution.ts';

const ED25519_SIGNATURE_BYTES = 64;
const BASE64_SIGNATURE_LENGTH = 88;
const BASE64_BODY_LENGTH = 86;
const BASE64_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/');

/** Canonical payload bytes — concatenation order and trailing newline are
 *  part of the signature contract, not presentation detail. */
export function verifiedSignaturePayloadBytes(payload: VerifiedSignaturePayload): Buffer {
  return Buffer.from(`${payload.pluginRef}@${payload.version}\n${payload.treeHash}\n`, 'utf8');
}

function base64CharsOnly(text: string): boolean {
  for (const ch of text) {
    if (!BASE64_CHARS.has(ch)) return false;
  }
  return true;
}

function strictBase64Signature(signature: string): Buffer | null {
  const shape = [
    signature.length === BASE64_SIGNATURE_LENGTH,
    signature.endsWith('=='),
    base64CharsOnly(signature.slice(0, BASE64_BODY_LENGTH)),
  ];
  if (shape.some(part => !part)) return null;
  const bytes = Buffer.from(signature, 'base64');
  const canonical = bytes.toString('base64') === signature;
  return bytes.length === ED25519_SIGNATURE_BYTES && canonical ? bytes : null;
}

function registryKey(publicKey: string | KeyObject): KeyObject {
  const key = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('verified registry key must be an Ed25519 public key');
  }
  return key;
}

function ed25519SignatureMatches(
  payload: VerifiedSignaturePayload,
  key: KeyObject,
  signature: Buffer
): boolean {
  return verify(null, verifiedSignaturePayloadBytes(payload), key, signature);
}

/** Construct the offline verifier behind resolution's seam. A missing,
 *  malformed, or mismatched signature is a verification failure value; the
 *  resolution pipeline owns turning that value into the fatal structured
 *  `fetch.signature_invalid` diagnostic. */
export function createEd25519VerifiedSignatureVerifier(
  publicKey: string | KeyObject
): VerifiedSignatureVerifier {
  const key = registryKey(publicKey);
  return {
    verifyVerifiedSignature(payload) {
      if (payload.signature === undefined) return { ok: false, reason: 'missing' };
      const signature = strictBase64Signature(payload.signature);
      if (signature === null) return { ok: false, reason: 'malformed' };
      if (!ed25519SignatureMatches(payload, key, signature))
        return { ok: false, reason: 'mismatch' };
      return { ok: true };
    },
  };
}
