/** Where a saved copy's bytes go, and the key that seals them. */

/** Where snapshot bytes live. All-or-nothing semantics per call. */
export type SnapshotStorage = {
  /** All bytes, or those from `from` up to `to`, or null if there are none stored. */
  read: (from?: number, to?: number) => Promise<Uint8Array | null>;
  /** Replace what is stored by these bytes, one part after the other. */
  write: (...parts: Uint8Array[]) => Promise<void>;
  delete: () => Promise<void>;
};

/** These bytes as one array. */
export const joined = (parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;

  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }

  return all;
};

/** In-memory storage — tests, SSR, and anywhere OPFS doesn't exist. */
export const memorySnapshotStorage = (): SnapshotStorage => {
  let bytes: Uint8Array | null = null;

  return {
    read: (from, to) => Promise.resolve(bytes?.slice(from, to) ?? null),
    write: (...parts) => {
      bytes = joined(parts);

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
