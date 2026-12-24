/**
 * Snapshot persistence — the warm-boot layer under the sync loop.
 *
 * The load-bearing rule: the local snapshot is **warmth, never truth**. Losing
 * it (eviction, corruption, tampering, a version bump, a different user) must
 * degrade to a cold boot, never to data loss or a lie — so `readSnapshot`
 * answers `null` for *every* failure mode and the caller cold-syncs. The one
 * thing on the client that IS truth — the **pending-write queue**, unsynced
 * until acked — therefore does NOT ride in here: it lives in its own write
 * journal (`journal.ts`), which a version bump, a corrupt snapshot or a
 * cleared snapshot leave alone. The header's `journalSeq` says which journal
 * entries this snapshot's graph already contains.
 *
 * ## Format (`LNKS` v4)
 *
 * ```
 * [magic "LNKS" | version u8] [u32 headerLen LE] [header JSON] [flag u8] [payload]
 * flag    = 0x01 encrypted | 0x00 plaintext — a WRITE-TIME guard so a durable
 *           sink can refuse plaintext without a key; not a decrypt signal.
 * payload = gzip( [u32 ndjsonLen LE] [graph NDJSON] [schema-ops JSON] )
 *         …optionally wrapped as [12-byte IV][AES-GCM ciphertext]
 * The trailing schema-ops section (v3) carries the graph's constraints /
 * validators / invariants / indexes — data NDJSON can't — so a cold boot restores
 * them via `applySchemaOp`. NDJSON stays pure data (node/edge records only).
 * v4 dropped the pending-writes section (now the journal's) and added
 * `journalSeq` to the header.
 * ```
 *
 * The **header is plaintext by design** — it is the invalidation tier, checked
 * before any decryption: `{ formatVersion, schemaVersion, userId,
 * serverCursor, collections, journalSeq }`. A mismatch on any expectation → dump and
 * cold-sync (this is also the different-user-same-machine check, which the
 * per-user key already fails cryptographically). `collections` names the
 * scopes the snapshot covers — feed it to the engine's `initiallyComplete`.
 * `serverCursor` is the opaque resume point for the app's sync stream; a
 * cursor-too-old answer from the server means: delete the snapshot, cold boot.
 * Plaintext, but not unauthenticated: when encrypted, the header is bound to
 * the ciphertext as AEAD `additionalData` (below), so an edit to it fails the
 * tag and the snapshot reads as absent.
 *
 * ## Encryption
 *
 * Compress-then-encrypt with AES-GCM (authenticated: any tamper — payload OR
 * the plaintext header, which is passed as `additionalData` — fails the decrypt
 * and reads as absent). The key is delivered at authentication and lives in
 * worker memory only — never persisted; revocation = drop the key and the
 * ciphertext is garbage (crypto-shredding). A fresh random 96-bit IV per save.
 *
 * Encryption is **secure-by-default**: every encode/decode/read takes an
 * explicit {@link SnapshotCrypto} — `{ key }` to seal, or `{ unencrypted: true }`
 * to persist plaintext *on purpose*. There is no silent keyless path, because
 * an unencrypted snapshot carries no authentication at all (the header binding
 * is an encrypted-mode property), so writing one must be a deliberate,
 * greppable choice rather than a forgotten argument.
 *
 * ## Storage
 *
 * {@link SnapshotStorage} is the seam: {@link opfsStorage} for the browser
 * (origin-private file system — the owning worker is the only thing that can
 * touch it), {@link memorySnapshotStorage} for tests/servers. Design for
 * eviction as a normal event; `navigator.storage.persist()` is an upgrade,
 * not a guarantee.
 */

import { ErrorCode, LenkeError } from '@lenke/errors';
import {
  applySchemaOp,
  graphFromNdjson,
  type Backend,
  type RustGraph,
  type SchemaOp,
  type Store,
} from '@lenke/native';

const MAGIC = [0x4c, 0x4e, 0x4b, 0x53] as const; // "LNKS"
// v2 = crypto-flag byte; v3 = schema section; v4 = pending writes moved out to
// the journal, `journalSeq` in the header.
const FORMAT_VERSION = 4;
const IV_BYTES = 12;

// Byte offset where the header JSON begins: MAGIC(4) + version(1) + headerLen u32(4).
export const HEADER_OFFSET = 9;
// One byte between the header and the payload records how the payload is
// protected, so a durable sink (opfsStorage) can refuse plaintext WITHOUT a key.
// It rides outside the AEAD binding — purely a write-time guard, not a decrypt
// signal (decode still keys off the caller's crypto choice).
export const PLAINTEXT_FLAG = 0x00;
export const ENCRYPTED_FLAG = 0x01;
// The write journal (journal.ts) uses the same framing under its own magic,
// LNKJ, so the durable sink's plaintext guard covers it too.
const JOURNAL_MAGIC_LAST = 0x4a; // the J of LNKJ

/** The plaintext invalidation header, written ahead of the payload. */
export type SnapshotHeader = {
  formatVersion: number;
  /** App schema version — bump it to invalidate every existing snapshot. */
  schemaVersion: string;
  /** Whose data this is; a different login must never warm-boot from it. */
  userId: string;
  /** Opaque resume point for the app's sync stream ('' = none). */
  serverCursor: string;
  /** Collections this snapshot covers → the engine's `initiallyComplete`. */
  collections: readonly string[];
  /**
   * The write journal's `nextSeq` when this snapshot was taken: every journal
   * entry below it is already in this graph, every entry at or above it is not.
   * 0 when no journal was passed to the save.
   */
  journalSeq: number;
};

/** What the app asserts about a snapshot before trusting it. */
export type SnapshotExpectation = {
  schemaVersion: string;
  userId: string;
};

/** The app-supplied metadata that rides a saved snapshot. */
export type SnapshotSaveMeta = {
  schemaVersion: string;
  userId: string;
  serverCursor?: string;
  collections?: readonly string[];
  /**
   * The write journal (from `openWriteJournal`). Pass it on every save once you
   * use one: its position is stamped into the header, and the store's `save`
   * waits for the journal to be on disk before writing the snapshot, so a
   * snapshot can never contain a write its journal does not.
   */
  journal?: { readonly nextSeq: number; flush: () => Promise<void> };
  /**
   * Labels marking **ephemeral** nodes (presence, cursors, session-scoped state)
   * to exclude from the snapshot — a durable warm-boot must not resurrect a peer
   * who has since disconnected. Nodes carrying any of these labels, and the edges
   * incident to them, are stripped before encoding.
   */
  ephemeralLabels?: readonly string[];
};

/**
 * How a snapshot is protected at rest — a *required, explicit* choice so
 * plaintext is never an accidental omission:
 *
 * - `{ key }` seals the payload with AES-GCM (authenticated: tamper reads as
 *   absent, and the plaintext header is bound in as `additionalData`).
 * - `{ unencrypted: true }` persists a plaintext, **unauthenticated** payload —
 *   legitimate for non-sensitive or local-demo data, but you have to ask for it
 *   by name.
 *
 * There is deliberately no "pass nothing" form: an unencrypted snapshot has no
 * integrity protection at all, so writing one is a decision, not a default.
 */
export type SnapshotCrypto =
  | { key: CryptoKey; unencrypted?: false }
  | { key?: undefined; unencrypted: true };

// Narrow the crypto choice to an optional key, refusing the ambiguous middle
// (neither a key nor an explicit plaintext opt-out) at runtime — the union bars
// it for TS callers, this bars it for JS ones. `undefined` means "write
// plaintext, on purpose."
export const resolveKey = (crypto: SnapshotCrypto): CryptoKey | undefined => {
  // Optional chaining so a JS caller passing nothing/undefined lands on the
  // coded error below, not a raw "cannot read 'key' of undefined" TypeError.
  if (crypto?.key) {
    return crypto.key;
  }

  if (crypto?.unencrypted) {
    return undefined;
  }

  throw new LenkeError(
    'lenke: snapshot crypto must be { key } to encrypt or { unencrypted: true } to persist ' +
      'plaintext — refusing to silently write an unauthenticated snapshot',
    { code: ErrorCode.InvalidGraphOp },
  );
};

export type Snapshot = {
  header: SnapshotHeader;
  /** Graph NDJSON — feed to `graphFromNdjson` (or use {@link graphFromSnapshot},
   *  which also replays `schema`). */
  ndjson: Uint8Array;
  /**
   * The graph's active schema (constraints / validators / invariants / indexes) at
   * save time. Data NDJSON can't carry these, so a warm boot must replay them —
   * {@link graphFromSnapshot} does it for you (via `applySchemaOp`). Empty for a
   * schema-less graph (or a pre-v3 snapshot, which is rejected by version anyway).
   */
  schema: SchemaOp[];
};

/**
 * Rebuild a graph from a {@link Snapshot} the complete way: load its NDJSON data
 * AND replay its `schema` (constraints / validators / invariants / indexes) via
 * {@link applySchemaOp}. Use this instead of a bare `graphFromNdjson(backend,
 * snap.ndjson)` on warm boot — otherwise the restored graph is missing its
 * constraints and, e.g., a queued `_MERGE` would throw for want of the unique
 * constraint it keys on.
 *
 * Schema is replayed AFTER the data loads; each declaration re-validates against
 * the restored data, which necessarily satisfies it (it did at save time), so the
 * scan is a cheap consistency check rather than a risk. Wrap the result in
 * `createStore` exactly as you would `graphFromNdjson`'s.
 */
export const graphFromSnapshot = (backend: Backend, snapshot: Snapshot): RustGraph => {
  const graph = graphFromNdjson(backend, snapshot.ndjson);

  for (const op of snapshot.schema) {
    applySchemaOp(graph, op);
  }

  return graph;
};

/** Where snapshot bytes live. All-or-nothing semantics per call. */
export type SnapshotStorage = {
  read: () => Promise<Uint8Array | null>;
  write: (bytes: Uint8Array) => Promise<void>;
  delete: () => Promise<void>;
};

// ---------------------------------------------------------------------------
// storage adapters
// ---------------------------------------------------------------------------

// Read the crypto flag that sits just after the header (see the Format doc):
// `null` when the bytes are too short/malformed to locate it. Used by the
// durable sink to reject plaintext before it can reach disk.
const cryptoFlagOf = (bytes: Uint8Array): number | null => {
  // LNKS (snapshot) or LNKJ (journal): same framing, same guard.
  const magicOk = MAGIC.every(
    (b, i) => bytes[i] === b || (i === 3 && bytes[i] === JOURNAL_MAGIC_LAST),
  );

  if (bytes.byteLength < HEADER_OFFSET || !magicOk) {
    return null;
  }

  const headerLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    5,
    true,
  );
  const at = HEADER_OFFSET + headerLen;

  return at < bytes.byteLength ? bytes[at] : null;
};

/**
 * OPFS-backed storage (browser / worker). Uses the async `createWritable`
 * path, which works in windows and workers alike; sync access handles are a
 * dedicated-worker-only optimization for later.
 *
 * Durable persistence is **encrypted-only**: `write` refuses an unencrypted (or
 * malformed) snapshot — the storage-level backstop behind `createSnapshotStore`'s
 * key routing, so plaintext can't reach disk even through the raw primitives.
 */
const dir = (): Promise<FileSystemDirectoryHandle> => navigator.storage.getDirectory();

export const opfsStorage = (filename: string): SnapshotStorage => {
  return {
    read: async () => {
      try {
        const handle = await (await dir()).getFileHandle(filename);
        const file = await handle.getFile();

        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return null; // absent or unreadable — both mean "cold boot"
      }
    },
    write: async (bytes) => {
      if (cryptoFlagOf(bytes) !== ENCRYPTED_FLAG) {
        throw new LenkeError(
          'lenke: refusing to write an unencrypted snapshot to OPFS — seal it with a key ' +
            '(createSnapshotStore({ key })), or keep plaintext in an in-memory sink',
          { code: ErrorCode.InvalidGraphOp },
        );
      }

      const handle = await (await dir()).getFileHandle(filename, { create: true });
      const writable = await handle.createWritable();
      // Snapshot bytes are always heap-backed; the assertion narrows the
      // ArrayBufferLike view type to what the DOM sink accepts.
      await writable.write(bytes as Uint8Array<ArrayBuffer>);
      await writable.close();
    },
    delete: async () => {
      try {
        await (await dir()).removeEntry(filename);
      } catch {
        // already gone — deleting is idempotent
      }
    },
  };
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

// ---------------------------------------------------------------------------
// key handling
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// codec
// ---------------------------------------------------------------------------

const pipeThrough = async (
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
): Promise<Uint8Array> => {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(transform);

  return new Uint8Array(await new Response(stream).arrayBuffer());
};

export const u32le = (n: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, true);

  return out;
};

export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;

  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }

  return out;
};

/**
 * Drop ephemeral nodes (any carrying a label in `labels`) and the edges incident
 * to them from a graph NDJSON — so presence / session-scoped data never lands in
 * a durable snapshot. NDJSON emits nodes before edges, so one pass suffices.
 * A no-op when `labels` is empty.
 */
const stripEphemeral = (ndjson: Uint8Array, labels: readonly string[] = []): Uint8Array => {
  if (labels.length === 0) {
    return ndjson;
  }

  const ephemeral = new Set(labels);
  const dropped = new Set<string>(); // ids of dropped nodes → also drop their edges
  const kept: string[] = [];

  for (const line of new TextDecoder().decode(ndjson).split('\n')) {
    if (line.length === 0) {
      continue;
    }

    const rec = JSON.parse(line) as {
      type?: string;
      id?: string;
      labels?: string[];
      from?: string;
      to?: string;
    };

    if (rec.type === 'node' && rec.labels?.some((l) => ephemeral.has(l))) {
      if (rec.id !== undefined) {
        dropped.add(rec.id);
      }

      continue; // drop the ephemeral node
    }

    if (
      rec.type === 'edge' &&
      ((rec.from !== undefined && dropped.has(rec.from)) ||
        (rec.to !== undefined && dropped.has(rec.to)))
    ) {
      continue; // drop edges incident to a dropped node
    }

    kept.push(line);
  }

  return new TextEncoder().encode(kept.join('\n'));
};

/**
 * Serialize a store (graph + schema) into snapshot bytes. `crypto`
 * chooses the at-rest posture: `{ key }` to encrypt (compress-then-encrypt) or
 * `{ unencrypted: true }` to persist plaintext deliberately. Ephemeral nodes
 * (`meta.ephemeralLabels`) are stripped so presence never persists.
 */
export const encodeSnapshot = async (
  store: Store,
  meta: SnapshotSaveMeta,
  crypto: SnapshotCrypto,
): Promise<Uint8Array> => {
  const key = resolveKey(crypto);
  // Everything up to the first `await` runs synchronously, so the journal
  // position and the graph below are read in the same tick: no write can land
  // between them and be counted in one but not the other.
  const header: SnapshotHeader = {
    formatVersion: FORMAT_VERSION,
    schemaVersion: meta.schemaVersion,
    userId: meta.userId,
    serverCursor: meta.serverCursor ?? '',
    collections: meta.collections ?? [],
    journalSeq: meta.journal?.nextSeq ?? 0,
  };
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(JSON.stringify(header));

  const ndjson = stripEphemeral(store.graph.toNdjson(), meta.ephemeralLabels);
  // The active schema (constraints/validators/invariants/indexes) — read straight
  // from the engine, the single source of truth, so it can never drift from the
  // data it constrains. NDJSON stays data-only; schema rides its own section.
  const schemaBytes = encoder.encode(JSON.stringify(store.graph.dumpSchema()));
  let payload = await pipeThrough(
    concat(u32le(ndjson.byteLength), ndjson, schemaBytes),
    new CompressionStream('gzip'),
  );

  if (key) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await globalThis.crypto.subtle.encrypt(
      // Bind the plaintext header to the ciphertext: it rides in the clear (the
      // invalidation tier, read without the key), but as AEAD `additionalData`
      // any edit to it — e.g. flipping `collections` to mark unloaded scopes
      // complete — fails the auth tag on decrypt, so the snapshot reads as
      // absent rather than as tampered-but-valid.
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: headerBytes as BufferSource },
      key,
      payload as BufferSource,
    );
    payload = concat(iv, new Uint8Array(ciphertext));
  }

  return concat(
    new Uint8Array([...MAGIC, FORMAT_VERSION]),
    u32le(headerBytes.byteLength),
    headerBytes,
    new Uint8Array([key ? ENCRYPTED_FLAG : PLAINTEXT_FLAG]),
    payload,
  );
};

/**
 * Read the plaintext header without touching the payload (no key needed).
 * `null` for anything that isn't a well-formed snapshot.
 */
export const peekHeader = (bytes: Uint8Array): SnapshotHeader | null => {
  try {
    if (bytes.byteLength < 9 || MAGIC.some((b, i) => bytes[i] !== b)) {
      return null;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = view.getUint32(5, true);
    const headerBytes = bytes.subarray(9, 9 + headerLen);

    if (headerBytes.byteLength !== headerLen) {
      return null;
    }

    const header = JSON.parse(new TextDecoder().decode(headerBytes)) as SnapshotHeader;

    return typeof header.formatVersion === 'number' &&
      typeof header.schemaVersion === 'string' &&
      typeof header.userId === 'string' &&
      typeof header.journalSeq === 'number'
      ? header
      : null;
  } catch {
    return null;
  }
};

/**
 * Decode snapshot bytes into a warm-boot bundle. **Every** failure mode —
 * malformed bytes, a format/schema/user mismatch, a missing or wrong key, a
 * tampered or truncated payload — answers `null`: dump it and cold-boot.
 */
export const decodeSnapshot = async (
  bytes: Uint8Array,
  expect: SnapshotExpectation,
  crypto: SnapshotCrypto,
): Promise<Snapshot | null> => {
  // Resolve BEFORE the try/catch: a misused crypto arg is a programmer error to
  // surface loudly, not a corrupt-snapshot signal to swallow as a cold boot.
  const key = resolveKey(crypto);
  const header = peekHeader(bytes);

  if (
    header === null ||
    header.formatVersion !== FORMAT_VERSION ||
    header.schemaVersion !== expect.schemaVersion ||
    header.userId !== expect.userId
  ) {
    return null;
  }

  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = view.getUint32(5, true);
    // +1 skips the crypto-flag byte between the header and the payload.
    let payload = bytes.subarray(HEADER_OFFSET + headerLen + 1);

    if (key) {
      // The exact header bytes that were sealed (offset 9, length `headerLen`) —
      // authenticated as AES-GCM `additionalData`, so a header edit fails the
      // tag here and we cold-boot. Byte-identical to encode's `headerBytes`.
      const headerBytes = bytes.subarray(9, 9 + headerLen);
      const iv = payload.subarray(0, IV_BYTES);
      const plaintext = await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, additionalData: headerBytes as BufferSource },
        key,
        payload.subarray(IV_BYTES) as BufferSource,
      );
      payload = new Uint8Array(plaintext);
    }

    const inner = await pipeThrough(payload, new DecompressionStream('gzip'));
    const innerView = new DataView(inner.buffer, inner.byteOffset, inner.byteLength);
    const ndjsonLen = innerView.getUint32(0, true);
    const ndjson = inner.subarray(4, 4 + ndjsonLen);
    // v4 layout: the schema-ops section runs from the end of the NDJSON to the end.
    const schema = JSON.parse(
      new TextDecoder().decode(inner.subarray(4 + ndjsonLen)),
    ) as SchemaOp[];

    return {
      header,
      ndjson: ndjson.slice(),
      schema: Array.isArray(schema) ? schema : [],
    };
  } catch {
    // Wrong key, tamper, truncation, gzip corruption: all read as absent.
    return null;
  }
};

/**
 * Convenience: read + validate a snapshot from storage. A `null` means cold
 * boot; a bad-but-present snapshot is deleted on the way out (it will never
 * become valid again).
 */
export const readSnapshot = async (
  storage: SnapshotStorage,
  expect: SnapshotExpectation,
  crypto: SnapshotCrypto,
): Promise<Snapshot | null> => {
  const bytes = await storage.read();

  if (bytes === null) {
    return null;
  }

  const snapshot = await decodeSnapshot(bytes, expect, crypto);

  if (snapshot === null) {
    await storage.delete(); // invalid forever — reclaim the space now
  }

  return snapshot;
};

/** A keyed snapshot store — the enforced persistence path. */
export type SnapshotStore = {
  /** True when snapshots are encrypted and durable (a key was supplied). */
  readonly durable: boolean;
  /** Serialize the store and persist it per the keyed policy below. */
  save: (store: Store, meta: SnapshotSaveMeta) => Promise<void>;
  /** Read + validate the latest snapshot, or `null` to cold-boot. */
  load: (expect: SnapshotExpectation) => Promise<Snapshot | null>;
  /** Drop the persisted snapshot. The write journal is untouched. */
  clear: () => Promise<void>;
};

/**
 * The enforced, ergonomic persistence path — the **key**, not a storage choice,
 * decides where a snapshot lives, so plaintext can never reach disk:
 *
 * - **With a key** → sealed with AES-GCM and written durably to OPFS
 *   (`filename`); survives reloads and full process restarts.
 * - **Without a key** → held in memory only, **never** written to disk. The
 *   buffer lives as long as this store does: created once per **SharedWorker**
 *   it warms every tab that (re)connects across the worker's life, but a
 *   dedicated-worker / main-thread store loses it on unload (there, keyless ≈ no
 *   warm boot — the live graph is already the only copy).
 *
 * This is the structural form of "encrypt at rest or don't persist at all":
 * there is no parameter that writes a plaintext snapshot to OPFS.
 */
export const createSnapshotStore = (config: {
  /** OPFS file name for the durable, encrypted snapshot (used only when keyed). */
  filename: string;
  /** At-rest AES-GCM key. Omit → memory-only, never on disk. */
  key?: CryptoKey;
  /** Durable-sink override (tests/servers); defaults to `opfsStorage(filename)`. */
  durable?: SnapshotStorage;
}): SnapshotStore => {
  const { key } = config;
  const crypto: SnapshotCrypto = key ? { key } : { unencrypted: true };
  // The load-bearing routing: a key buys durable OPFS; its absence pins the
  // snapshot to an in-memory buffer that never reaches disk.
  const storage: SnapshotStorage = key
    ? (config.durable ?? opfsStorage(config.filename))
    : memorySnapshotStorage();

  return {
    durable: key !== undefined,
    save: async (store, meta) => {
      const bytes = await encodeSnapshot(store, meta, crypto);
      // The journal must cover every write this snapshot contains before the
      // snapshot lands; otherwise a crash between the two leaves a write in the
      // graph that no journal will ever send upstream.
      await meta.journal?.flush();
      await storage.write(bytes);
    },
    load: (expect) => readSnapshot(storage, expect, crypto),
    clear: () => storage.delete(),
  };
};
