/**
 * The write journal — the durable home of the pending-write queue.
 *
 * The snapshot is warmth: any failure, a version bump or a different user throws
 * it away and the client cold-syncs. Writes made locally that have not reached
 * upstream yet are not warmth. They exist nowhere else, so they live here, in
 * their own small file that none of those events touch. This is a write-ahead
 * log in the usual sense: the engine records each write as it queues it and
 * removes it once upstream settles it, and a reload resumes from what is left.
 *
 * ## Sequence numbers
 *
 * Every queued write gets the next sequence number, and the queue is FIFO, so
 * the journal only stores `headSeq` (the oldest entry's number) and the writes
 * in order. A snapshot records the journal's `nextSeq` at the moment its graph
 * was read (`SnapshotHeader.journalSeq`). On boot that splits the journal:
 *
 * - entries below `journalSeq` are already in the snapshot's graph → re-queue
 *   them without applying (`initialWrites`);
 * - entries at or above it were made after the snapshot → apply them to the
 *   restored graph, then queue them (`replayWrites`);
 * - with no usable snapshot (cold boot) every entry is queued without applying.
 *   The local graph is about to be filled from upstream, and these writes are
 *   on their way there; applying them to an empty graph would match nothing or
 *   duplicate what the load brings.
 *
 * Sequence numbers never restart, even when the queue empties: a snapshot's
 * `journalSeq` is only meaningful against a counter that only moves forward.
 *
 * ## Format (`LNKJ` v1)
 *
 * The snapshot's framing under its own magic, uncompressed (it is small):
 *
 * ```
 * [magic "LNKJ" | version u8] [u32 headerLen LE] [header JSON] [flag u8] [payload]
 * header  = { formatVersion, userId, headSeq }
 * payload = JSON array of SyncWrite, optionally [12-byte IV][AES-GCM ciphertext]
 *           with the header bound as additionalData
 * ```
 *
 * ## Persistence
 *
 * The OPFS async writer replaces a file atomically on close, so a crash mid-save
 * leaves the previous journal, never a torn one. Saves are coalesced: at most
 * one in flight, and changes made meanwhile go out in the next one. The window
 * between a local write and its journal landing on disk is one OPFS write; a
 * crash inside it loses that write, which no async browser storage can avoid.
 *
 * Each user gets their own journal file (the name carries a hash of the user
 * id), so a second login on the same machine neither replays nor overwrites the
 * first user's unsynced writes; they wait for that user to come back.
 */

import { ErrorCode, LenkeError } from '@lenke/errors';
import type { QueryParams } from '@lenke/native';

import type { SyncWrite } from './engine.js';
import {
  concat,
  ENCRYPTED_FLAG,
  HEADER_OFFSET,
  memorySnapshotStorage,
  opfsStorage,
  PLAINTEXT_FLAG,
  resolveKey,
  u32le,
  type Snapshot,
  type SnapshotCrypto,
  type SnapshotStorage,
} from './snapshot.js';

const MAGIC = [0x4c, 0x4e, 0x4b, 0x4a] as const; // "LNKJ"
const FORMAT_VERSION = 1;
const IV_BYTES = 12;

type JournalHeader = { formatVersion: number; userId: string; headSeq: number };

/** The journal as the engine and the snapshot store see it. */
export type WriteJournal = {
  /** A write joined the tail of the queue. Called by the engine. */
  append: (write: SyncWrite) => void;
  /** The queue's head settled (acked, or dropped after its retries). Called by the engine. */
  settle: () => void;
  /** The number the next appended write will get. Snapshots record it. */
  readonly nextSeq: number;
  /** The writes still pending, oldest first. */
  readonly writes: readonly SyncWrite[];
  /**
   * Resolve once everything appended or settled so far is on disk. Rejects if
   * the latest save failed (and one retry here fails too), so a snapshot save
   * waiting on it does not go ahead of a journal that is not there.
   */
  flush: () => Promise<void>;
};

/** What `openWriteJournal` restores, ready to hand to `createSyncEngine`. */
export type RestoredJournal = {
  journal: WriteJournal;
  /** Already in the snapshot's graph: queue them, do not apply them. */
  initialWrites: readonly SyncWrite[];
  /** Made after the snapshot: apply them to the restored graph, then queue them. */
  replayWrites: readonly SyncWrite[];
};

export type WriteJournalOptions = {
  /**
   * Base OPFS file name. The real name appends a hash of `userId`, so one base
   * name serves every user of the machine.
   */
  filename: string;
  /** Whose writes these are. */
  userId: string;
  /**
   * At-rest AES-GCM key, the same one the snapshot uses. Omit it and the journal
   * lives in memory only, never on disk, matching `createSnapshotStore`.
   */
  key?: CryptoKey;
  /** The snapshot this boot restored from, or `null` for a cold boot. */
  snapshot: Snapshot | null;
  /** Durable-sink override (tests); defaults to OPFS. Ignored without a key. */
  durable?: SnapshotStorage;
  /**
   * A journal could not be read (wrong key, corruption) or a save failed (quota).
   * An unreadable journal is replaced by an empty one on the next save, so this
   * is the only notice that its writes were lost.
   */
  onError?: (error: unknown) => void;
};

// ---------------------------------------------------------------------------
// codec
// ---------------------------------------------------------------------------

export const encodeJournal = async (
  header: JournalHeader,
  writes: readonly SyncWrite[],
  crypto: SnapshotCrypto,
): Promise<Uint8Array> => {
  const key = resolveKey(crypto);
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(JSON.stringify(header));
  let payload: Uint8Array = encoder.encode(JSON.stringify(writes));

  if (key) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await globalThis.crypto.subtle.encrypt(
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
 * Decode journal bytes. `null` when they are not a journal this user and key can
 * read; the writes are normalized, dropping any entry without a text.
 */
export const decodeJournal = async (
  bytes: Uint8Array,
  userId: string,
  crypto: SnapshotCrypto,
): Promise<{ headSeq: number; writes: SyncWrite[] } | null> => {
  const key = resolveKey(crypto);

  try {
    if (bytes.byteLength < HEADER_OFFSET || MAGIC.some((b, i) => bytes[i] !== b)) {
      return null;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = view.getUint32(5, true);
    const headerBytes = bytes.subarray(HEADER_OFFSET, HEADER_OFFSET + headerLen);
    const header = JSON.parse(new TextDecoder().decode(headerBytes)) as JournalHeader;

    if (
      header.formatVersion !== FORMAT_VERSION ||
      header.userId !== userId ||
      !Number.isSafeInteger(header.headSeq) ||
      header.headSeq < 0
    ) {
      return null;
    }

    let payload = bytes.subarray(HEADER_OFFSET + headerLen + 1);

    if (key) {
      const plaintext = await globalThis.crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: payload.subarray(0, IV_BYTES) as BufferSource,
          additionalData: headerBytes as BufferSource,
        },
        key,
        payload.subarray(IV_BYTES) as BufferSource,
      );
      payload = new Uint8Array(plaintext);
    }

    const raw = JSON.parse(new TextDecoder().decode(payload)) as {
      text?: unknown;
      lang?: unknown;
      params?: QueryParams;
    }[];

    if (!Array.isArray(raw)) {
      return null;
    }

    // A text-less entry would poison the write-back queue (it fails upstream
    // forever under a park-don't-drop retry policy), so it is dropped here.
    const writes: SyncWrite[] = raw
      .filter((w): w is { text: string; lang?: unknown; params?: QueryParams } => {
        return typeof w?.text === 'string';
      })
      .map((w) => ({
        text: w.text,
        ...(w.lang === 'gremlin' ? { lang: 'gremlin' as const } : {}),
        ...(w.params !== undefined ? { params: w.params } : {}),
      }));

    return { headSeq: header.headSeq, writes };
  } catch {
    return null; // wrong key, tamper, truncation
  }
};

// ---------------------------------------------------------------------------
// the journal
// ---------------------------------------------------------------------------

// A filename-safe tag for a user id: 16 bytes of SHA-256, hex.
const userTag = async (userId: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId));

  return Array.from(new Uint8Array(digest).subarray(0, 16), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
};

const createJournal = (
  storage: SnapshotStorage,
  crypto: SnapshotCrypto,
  userId: string,
  startSeq: number,
  restored: readonly SyncWrite[],
  onError: (error: unknown) => void,
): WriteJournal => {
  let headSeq = startSeq;
  const entries: SyncWrite[] = [...restored];
  let dirty = false;
  let running: Promise<void> | null = null;
  let failure: { error: unknown } | null = null;

  const drain = async (): Promise<void> => {
    try {
      while (dirty) {
        dirty = false;
        // The header and entries are copied before the first await, so the
        // bytes describe one consistent moment of the queue.
        const bytes = await encodeJournal(
          { formatVersion: FORMAT_VERSION, userId, headSeq },
          [...entries],
          crypto,
        );
        await storage.write(bytes);
        failure = null;
      }
    } catch (error) {
      failure = { error };

      try {
        onError(error);
      } catch {
        // a reporter fault must not wedge persistence
      }
    } finally {
      running = null;
    }
  };

  const persist = (): void => {
    dirty = true;
    running ??= drain();
  };

  return {
    append: (write) => {
      entries.push(write);
      persist();
    },
    settle: () => {
      // Called from the engine's drain loop, where a throw would stop
      // replication; a settle with nothing pending means the journal was not
      // the one the engine's queue was restored from, and there is nothing to
      // remove.
      if (entries.length === 0) {
        return;
      }

      entries.shift();
      headSeq += 1;
      persist();
    },
    get nextSeq() {
      return headSeq + entries.length;
    },
    get writes() {
      return [...entries];
    },
    flush: async () => {
      if (failure !== null) {
        persist(); // one retry of the save that failed
      }

      while (running !== null) {
        await running;
      }

      if (failure !== null) {
        throw failure.error;
      }
    },
  };
};

/**
 * Open (or start) this user's write journal and split it against the snapshot
 * this boot restored from. Hand the result straight to `createSyncEngine`
 * (`journal`, `initialWrites`, `replayWrites`), and pass `journal` to every
 * snapshot save.
 */
export const openWriteJournal = async (options: WriteJournalOptions): Promise<RestoredJournal> => {
  const { key, userId, snapshot } = options;
  const crypto: SnapshotCrypto = key ? { key } : { unencrypted: true };
  const onError = options.onError ?? (() => {});
  const storage = key
    ? (options.durable ?? opfsStorage(`${options.filename}-${await userTag(userId)}`))
    : memorySnapshotStorage();

  const bytes = await storage.read();
  let decoded = bytes === null ? null : await decodeJournal(bytes, userId, crypto);

  if (bytes !== null && decoded === null) {
    onError(
      new LenkeError('lenke: the write journal could not be read; its pending writes are lost', {
        code: ErrorCode.InvalidGraphOp,
      }),
    );
  }

  const journalSeq = snapshot?.header.journalSeq ?? 0;
  decoded ??= { headSeq: journalSeq, writes: [] };
  let { headSeq } = decoded;
  const { writes } = decoded;

  // A journal that ends before the snapshot's mark (it was lost or replaced
  // after the snapshot was taken) is renumbered to end there, so the next write
  // is not mistaken for one the snapshot already holds. Its entries stay below
  // the mark: they predate the snapshot.
  if (headSeq + writes.length < journalSeq) {
    headSeq = journalSeq - writes.length;
  }

  const split = snapshot === null ? writes.length : Math.max(0, journalSeq - headSeq);

  return {
    journal: createJournal(storage, crypto, userId, headSeq, writes, onError),
    initialWrites: writes.slice(0, split),
    replayWrites: writes.slice(split),
  };
};
