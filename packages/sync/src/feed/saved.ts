/**
 * The copy of one user's confirmed data that is kept in the browser, so that a start does not need a full copy.
 *
 * It is a cache. It never holds a guess, and losing it costs a slower start and no data. So whatever is wrong with the
 * file, the answer is to start empty.
 *
 * ```
 * "LNKC" | format u8 | IV (12 bytes) | AES-GCM( gzip( position f64 LE | graph NDJSON ) )
 * ```
 *
 * The app's version and the user's id are authenticated with the data but not stored, so a file from another version or
 * user does not decrypt, and the file names nobody.
 */
import { ErrorCode, LenkeError } from '@lenke/errors';
import {
  type Backend,
  createStackedGraph,
  type StackedGraph,
  type StackedStore,
} from '@lenke/native';

import type { SnapshotStorage } from '../snapshot.js';
import { isPosition } from './messages.js';
import { realTimers } from './stream.js';

const MAGIC = [0x4c, 0x4e, 0x4b, 0x43]; // "LNKC"
const FORMAT = 1;
const IV_AT = MAGIC.length + 1;
const DATA_AT = IV_AT + 12;
const FILE = 'data.lnkc';

export type SavedCopyOptions = {
  /** Whose data it is. Each user has their own directory. */
  userId: string;
  /** This user's key, from `importSnapshotKey`. Hold it in the worker's memory only. */
  key: CryptoKey;
  /**
   * Change this when a new build cannot use the data an old one saved, for example because the server now sends another
   * field on every element. The next start then takes a full copy.
   */
  version: string;
  /** Where the file is. Defaults to OPFS, in the user's directory. For tests. */
  file?: SnapshotStorage;
};

export type SavedCopy = {
  /**
   * Build the graph to start with. If there is no usable file the graph is empty, `position` is undefined, and `error`
   * says what was wrong, unless there was simply no file.
   */
  load: (
    backend: Backend,
    opts?: Parameters<typeof createStackedGraph>[2],
  ) => Promise<{ graph: StackedGraph; position: number | undefined; error?: unknown }>;
  /**
   * Save the base, which must be at `position` now. It is copied before this returns, so later writes do not mix in. The engine calls it.
   */
  save: (store: StackedStore, position: number) => Promise<void>;
  /** Delete the file. The next start takes a full copy. */
  delete: () => Promise<void>;
};

/** The directory of a user's files, and a good name for their SharedWorker, so that no two users share either. */
export const userDirectory = async (userId: string): Promise<string> => {
  // `String(undefined)` would give everyone without an id the same directory.
  if (typeof userId !== 'string' || userId === '') {
    throw new LenkeError('lenke: a saved copy needs the id of the user it belongs to', {
      code: ErrorCode.InvalidGraphOp,
    });
  }

  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId));

  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const isNotFound = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === 'NotFoundError';

/** One user's file in OPFS. Each write replaces it whole: until the new one is finished, the old one stays. */
const userFile = (userId: string): SnapshotStorage => {
  const directory = async (create: boolean): Promise<FileSystemDirectoryHandle> => {
    const root = await navigator.storage.getDirectory();
    const all = await root.getDirectoryHandle('lenke', { create });

    return all.getDirectoryHandle(await userDirectory(userId), { create });
  };

  return {
    read: async () => {
      let handle: FileSystemFileHandle;

      try {
        handle = await (await directory(false)).getFileHandle(FILE);
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }

        throw error;
      }

      // The file exists. If another worker replaces it at this moment, for example the one that a reload just ended,
      // reading it fails in Chromium, even with `NotFoundError`. The new file is there right after.
      for (let attempt = 1; ; attempt += 1) {
        try {
          return new Uint8Array(await (await handle.getFile()).arrayBuffer());
        } catch (error) {
          if (attempt === 10) {
            throw error;
          }

          await new Promise((resolve) => {
            setTimeout(resolve, 5 * attempt);
          });
        }
      }
    },
    write: async (bytes) => {
      const handle = await (await directory(true)).getFileHandle(FILE, { create: true });
      const writable = await handle.createWritable();

      try {
        await writable.write(bytes as Uint8Array<ArrayBuffer>);
      } catch (error) {
        await writable.abort().catch(() => {}); // most likely out of space, so give back what this took

        throw error;
      }

      await writable.close();
    },
    delete: async () => {
      try {
        await (await directory(false)).removeEntry(FILE);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    },
  };
};

const gunzip = async (data: ArrayBuffer): Promise<Uint8Array<ArrayBuffer>> => {
  const plain = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));

  return new Uint8Array(await new Response(plain).arrayBuffer());
};

/**
 * Compress parts that are made one at a time, letting other work run in between. Browsers compress on the thread that
 * asks, so giving it everything at once would hold the worker for as long as it all takes.
 */
const gzip = async (parts: Iterable<Uint8Array<ArrayBuffer>>): Promise<ArrayBuffer> => {
  const { readable, writable } = new CompressionStream('gzip');
  const writer = writable.getWriter();
  const result = new Response(readable).arrayBuffer();
  result.catch(() => {}); // an error below reaches the caller, and this would be a second one

  try {
    for (const part of parts) {
      await writer.write(part);
      await realTimers.breathe();
    }

    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => {});

    throw error;
  }

  return result;
};

/** A user's saved copy. Give it to `createFeedEngine`, which saves to it, and start from its `load()`. */
export const createSavedCopy = ({
  userId,
  key,
  version,
  file = userFile(userId),
}: SavedCopyOptions): SavedCopy => {
  if (!key) {
    throw new LenkeError(
      'lenke: a saved copy needs a key, because it is never stored in the clear',
      {
        code: ErrorCode.InvalidGraphOp,
      },
    );
  }

  const additionalData = new TextEncoder().encode(JSON.stringify([FORMAT, version, userId]));

  const decode = async (
    bytes: Uint8Array,
  ): Promise<{ position: number; ndjson: Uint8Array<ArrayBuffer> }> => {
    if (MAGIC.some((byte, i) => bytes[i] !== byte) || bytes[MAGIC.length] !== FORMAT) {
      throw new LenkeError('lenke: the saved copy is in another format', {
        code: ErrorCode.InvalidShape,
      });
    }

    const data = await crypto.subtle
      .decrypt(
        { name: 'AES-GCM', iv: bytes.slice(IV_AT, DATA_AT), additionalData },
        key,
        bytes.subarray(DATA_AT) as Uint8Array<ArrayBuffer>,
      )
      .catch((cause: unknown) => {
        throw new LenkeError(
          'lenke: the saved copy is from another version or user, has another key, or is damaged',
          { code: ErrorCode.InvalidShape, cause },
        );
      });
    const plain = await gunzip(data);
    const position = new DataView(plain.buffer).getFloat64(0, true);

    return { position, ndjson: plain.subarray(8) };
  };

  return {
    load: async (backend, opts) => {
      let error: unknown;

      try {
        const bytes = await file.read();

        if (bytes) {
          const { position, ndjson } = await decode(bytes);

          return { graph: createStackedGraph(backend, ndjson, opts), position };
        }
      } catch (thrown) {
        error = thrown;
      }

      const graph = createStackedGraph(backend, '', opts);

      return { graph, position: undefined, ...(error === undefined ? {} : { error }) };
    },
    save: async (store, position) => {
      if (!isPosition(position)) {
        throw new LenkeError('lenke: there is no confirmed data to save yet', {
          code: ErrorCode.InvalidGraphOp,
        });
      }

      // No `await` before both are taken. Copying the graph is quick. Writing it out is not, so that is done in parts.
      const at = new DataView(new ArrayBuffer(8));
      at.setFloat64(0, position, true);
      const base = store.graph.copyBase();
      // oxlint-disable-next-line func-style -- a generator cannot be an arrow function
      const parts = function* (): Generator<Uint8Array<ArrayBuffer>> {
        yield new Uint8Array(at.buffer);

        yield* base.ndjsonParts() as Generator<Uint8Array<ArrayBuffer>>;
      };
      let plain: ArrayBuffer;

      try {
        plain = await gzip(parts());
      } finally {
        base.free();
      }

      const iv = crypto.getRandomValues(new Uint8Array(DATA_AT - IV_AT));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plain);
      const bytes = new Uint8Array(DATA_AT + data.byteLength);
      bytes.set([...MAGIC, FORMAT]);
      bytes.set(iv, IV_AT);
      bytes.set(new Uint8Array(data), DATA_AT);
      await file.write(bytes);
    },
    delete: () => file.delete(),
  };
};
