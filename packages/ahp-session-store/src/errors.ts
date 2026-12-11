/** Base class for AHP session-store failures — callers can distinguish
 *  storage-contract defects from arbitrary filesystem errors by cause. */
export class AhpSessionStoreError extends Error {
  override readonly name: string = 'AhpSessionStoreError';
}

/** A journal row or ACP payload has no architected AHP projection. These
 *  are contract failures and must never degrade into a dropped transcript. */
export class SessionStoreMappingError extends AhpSessionStoreError {
  override readonly name: string = 'SessionStoreMappingError';
}

/** A stored document is missing, malformed, or an unsupported envelope
 *  version. Reads fail loudly rather than returning an empty session. */
export class SessionStoreDocumentError extends AhpSessionStoreError {
  override readonly name: string = 'SessionStoreDocumentError';
}
