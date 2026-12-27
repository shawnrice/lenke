/**
 * The copy of one user's confirmed data that is kept in the browser, so that a start does not need a full copy.
 *
 * It is a cache. It never holds a guess, and losing it costs a slower start and no data. So whatever is wrong with the
 * file, the answer is to start empty.
 *
 * It can have two parts, so that the most important labels are there before the rest is read:
 *
 * ```
 * "LNKC" | format u8 | IV (12 bytes) | length of the first part u32 LE | first part | rest
 * a part = AES-GCM( gzip( lines ) )
 * ```
 *
 * The first line of the first part is `{"position", "first"?}`, and every other line is an element. `first` is the labels
 * that the first part holds, and without it there is no rest. The rest is sealed with the same IV but for the last bit,
 * so it opens only together with the first part it was written with.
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

import { isPosition } from './messages.js';
import type { SnapshotStorage } from './storage.js';
import { realTimers } from './stream.js';

const MAGIC = [0x4c, 0x4e, 0x4b, 0x43]; // "LNKC"
const FORMAT = 2;
const IV_AT = MAGIC.length + 1;
const LENGTH_AT = IV_AT + 12;
const DATA_AT = LENGTH_AT + 4;
/** Compressed bytes given to the decompressor at a time, for a millisecond or two of work. */
const INFLATE = 1 << 13;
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
  /**
   * The labels to load first, for example those of the first page. `load` then returns with only their nodes and the edges
   * among them, and the engine adds the rest. Leave it out to load everything at once.
   */
  first?: readonly string[] | undefined;
  /** Where the file is. Defaults to OPFS, in the user's directory. For tests. */
  file?: SnapshotStorage;
};

/** What a saved copy holds beyond the first labels. */
export type SavedRest = {
  /** The labels that are loaded. */
  labels: readonly string[];
  /** The feed position of the data, once all of it is in. */
  position: number;
  /** NDJSON, some whole lines at a time. Throws if the file is damaged. */
  read: () => AsyncIterable<Uint8Array>;
};

export type SavedCopy = {
  /**
   * Build the graph to start with, and give the engine what comes with it. With `rest` the graph holds only the first
   * labels, so it has no `position` yet. If there is no usable file the graph is empty, neither is there, and `error` says
   * what was wrong, unless there was simply no file.
   */
  load: (
    backend: Backend,
    opts?: Parameters<typeof createStackedGraph>[2],
  ) => Promise<{
    graph: StackedGraph;
    position: number | undefined;
    rest?: SavedRest;
    error?: unknown;
  }>;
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

/** Decompress a little at a time, so that whoever takes the pieces can let other work run in between. */
const inflate = (data: ArrayBuffer): ReadableStream<Uint8Array<ArrayBuffer>> => {
  let at = 0;
  const pieces = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull: (controller) => {
        if (at >= data.byteLength) {
          controller.close();

          return;
        }

        controller.enqueue(new Uint8Array(data, at, Math.min(INFLATE, data.byteLength - at)));
        at += INFLATE;
      },
    },
    { highWaterMark: 0 },
  );

  return pieces.pipeThrough(new DecompressionStream('gzip'));
};

const NEWLINE = 10;

const joined = (parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;

  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }

  return all;
};

/** Cut a stream of text after newlines instead of anywhere. */
// oxlint-disable-next-line func-style -- a generator cannot be an arrow function
async function* wholeLines(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let begun: Uint8Array[] = [];

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break; // the last line ends with a newline too
      }

      const end = value.lastIndexOf(NEWLINE) + 1;

      if (end > 0) {
        yield joined([...begun, value.subarray(0, end)]);
        begun = [];
      }

      begun.push(value.subarray(end));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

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

const unreadable = (cause: unknown): LenkeError =>
  new LenkeError(
    'lenke: the saved copy is from another version or user, has another key, or is damaged',
    { code: ErrorCode.InvalidShape, cause },
  );

/** A user's saved copy. Give it to `createSyncEngine`, which saves to it, and start from its `load()`. */
export const createSavedCopy = ({
  userId,
  key,
  version,
  first,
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

  /** How a part is sealed. An IV must never be used twice with a key, so the two parts differ in its last bit. */
  const sealed = (iv: Uint8Array, isRest: boolean): AesGcmParams => {
    const own = Uint8Array.from(iv);
    own[own.length - 1] = (own[own.length - 1] & ~1) | Number(isRest);

    return { name: 'AES-GCM', iv: own, additionalData };
  };

  const open = async (bytes: Uint8Array, isRest: boolean): Promise<ArrayBuffer> => {
    const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(LENGTH_AT, true);
    const part = isRest
      ? bytes.subarray(DATA_AT + length)
      : bytes.subarray(DATA_AT, DATA_AT + length);

    return crypto.subtle.decrypt(
      sealed(bytes.subarray(IV_AT, LENGTH_AT), isRest),
      key,
      part as Uint8Array<ArrayBuffer>,
    );
  };

  const decode = async (
    bytes: Uint8Array,
  ): Promise<{ position: number; first?: string[]; ndjson: Uint8Array }> => {
    if (MAGIC.some((byte, i) => bytes[i] !== byte) || bytes[MAGIC.length] !== FORMAT) {
      throw new LenkeError('lenke: the saved copy is in another format', {
        code: ErrorCode.InvalidShape,
      });
    }

    const data = await open(bytes, false).catch((cause: unknown) => {
      throw unreadable(cause);
    });
    const plain = new Uint8Array(await new Response(inflate(data)).arrayBuffer());
    const end = plain.indexOf(NEWLINE) + 1;
    const about = JSON.parse(new TextDecoder().decode(plain.subarray(0, end))) as {
      position: number;
      first?: string[];
    };

    return { ...about, ndjson: plain.subarray(end) };
  };

  return {
    load: async (backend, opts) => {
      let error: unknown;

      try {
        const bytes = await file.read();

        if (bytes) {
          const { position, first: labels, ndjson } = await decode(bytes);
          const graph = createStackedGraph(backend, ndjson, opts);

          if (!labels) {
            return { graph, position };
          }

          // oxlint-disable-next-line func-style -- a generator cannot be an arrow function
          const read = async function* (): AsyncGenerator<Uint8Array> {
            const data = await open(bytes, true).catch((cause: unknown) => {
              throw unreadable(cause);
            });

            yield* wholeLines(inflate(data));
          };

          return { graph, position: undefined, rest: { labels, position, read } };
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

      // No `await` before it is copied. Copying the graph is quick. Writing it out is not, so that is done in parts.
      const base = store.graph.copyBase();
      const labels = first?.length ? first : undefined;
      // oxlint-disable-next-line func-style -- a generator cannot be an arrow function
      const parts = function* (isRest: boolean): Generator<Uint8Array<ArrayBuffer>> {
        if (!isRest) {
          yield new TextEncoder().encode(`${JSON.stringify({ position, first: labels })}\n`);
        }

        yield* base.ndjsonParts(undefined, labels && { labels, rest: isRest }) as Generator<
          Uint8Array<ArrayBuffer>
        >;
      };
      const iv = crypto.getRandomValues(new Uint8Array(LENGTH_AT - IV_AT));
      const seal = async (isRest: boolean): Promise<Uint8Array> =>
        new Uint8Array(
          await crypto.subtle.encrypt(sealed(iv, isRest), key, await gzip(parts(isRest))),
        );
      let main: Uint8Array;
      let rest: Uint8Array;

      try {
        main = await seal(false);
        rest = labels ? await seal(true) : new Uint8Array();
      } finally {
        base.free();
      }

      const head = new Uint8Array([...MAGIC, FORMAT, ...iv, 0, 0, 0, 0]);
      new DataView(head.buffer).setUint32(LENGTH_AT, main.length, true);
      await file.write(joined([head, main, rest]));
    },
    delete: () => file.delete(),
  };
};
