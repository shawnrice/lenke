/** Where a saved copy's bytes go, and the key that seals them. */

/** Where snapshot bytes live. All-or-nothing semantics per call. */
export type SnapshotStorage = {
  read: () => Promise<Uint8Array | null>;
  write: (bytes: Uint8Array) => Promise<void>;
  delete: () => Promise<void>;
};

/** In-memory storage — tests, SSR, and anywhere OPFS doesn't exist. */
export const memorySnapshotStorage = (): SnapshotStorage => {
  let bytes: Uint8Array | null = null;

  return {
    read: () => Promise.resolve(bytes),
    write: (b) => {
      bytes = b.slice();

      return Promise.resolve();
    },
    delete: () => {
      bytes = null;

      return Promise.resolve();
    },
  };
};

/**
 * Import raw AES-256 key bytes (delivered at authentication) as a WebCrypto
 * key for this module. Keep the result in worker memory only — a
 * non-extractable CryptoKey parked in IndexedDB weakens the story to
 * casual-inspection-only.
 */
export const importSnapshotKey = (raw: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
