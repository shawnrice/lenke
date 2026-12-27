/**
 * The copy of one user's confirmed data that is kept in the browser, so that a start does not need a full copy.
 *
 * It is a cache. It never holds a guess, and losing it costs a slower start and no data. So whatever is wrong with the
 * file, the answer is to start empty.
 *
 * The main file has all of the data, and writing it takes long. So most saves write only a second, small file: every
 * element that changed since the main one was written, as it is now. When that is no longer small, the main file is
 * written again.
 *
 * The main file can have two parts, so that the most important labels are there before the rest is read:
 *
 * ```
 * main:    "LNKC" | format u8 | IV (12 bytes) | length of the first part u32 LE | first part | rest
 * changes: "LNKC" | format u8 | IV (12 bytes) | IV of its main file (12 bytes) | part
 * a part = AES-GCM( ... )
 * ```
 *
 * The first part begins with a line `{"position", "first"?}`, and after it come the engine's own blocks of elements, which
 * are all that the rest is. `first` is the labels that the first part holds, and without it there is no rest. The rest is
 * sealed with the same IV but for the last bit, so it opens only together with the first part it was written with.
 *
 * Nothing is compressed: that would make a file half as large, and a start take about half as long again.
 *
 * The first line of the changes is `{"position", "nodes", "edges", "gone", "nodeBytes"}`, the ids of what changed as in
 * `Changed`. Every other line is one of those elements that exists, as NDJSON: `nodeBytes` of nodes, and then the edges.
 * Changes to another main file are ignored, so it does not matter if the browser ends between the two writes.
 *
 * The app's version and the user's id are authenticated with the data but not stored, so a file from another version or
 * user does not decrypt, and the file names nobody.
 */
import { ErrorCode, LenkeError } from '@lenke/errors';
import {
  type Backend,
  createStackedGraph,
  type IndexSpec,
  type StackedGraph,
  type StackedStore,
  type Without,
} from '@lenke/native';

import { addChanged, type Changed, type Changes, isPosition, noChanges } from './messages.js';
import { joined, type SnapshotStorage } from './storage.js';
import { realTimers } from './stream.js';

const MAGIC = [0x4c, 0x4e, 0x4b, 0x43]; // "LNKC"
const FORMAT = 3;
const IV_AT = MAGIC.length + 1;
const LENGTH_AT = IV_AT + 12;
const DATA_AT = LENGTH_AT + 4;
/** Where the changes begin in their file, after two IVs. */
const CHANGES_AT = LENGTH_AT + 12;
/** Bytes written to a file at a time. Each is copied first, which takes about a millisecond. */
const WRITE = 1 << 22;
/** Bytes of NDJSON put at a time, about a millisecond each. */
const PIECE = 1 << 15;
/**
 * With more changed elements than this, the main file is written again. Each start applies them before it can show
 * anything, and each save writes all of them.
 */
const MAX_CHANGED = 10_000;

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
  /**
   * The indexes that `load` gives the graph, also when there is no file. They are filled a block at a time as the data comes
   * in. One created after `load` is filled in one go.
   */
  indexes?: readonly IndexSpec[] | undefined;
  /** Where the files are. Defaults to OPFS, in the user's directory. For tests. */
  files?: { main: SnapshotStorage; changes: SnapshotStorage };
};

/** What a saved copy holds beyond the first labels. */
export type SavedRest = {
  /** The labels that are loaded. */
  labels: readonly string[];
  /** The feed position of the data, once all of it is in. */
  position: number;
  /** Blocks of elements, for `nextBase().add()`. Throws if the file is damaged. */
  read: () => AsyncIterable<Uint8Array>;
  /** Edges that are newer than what `read` gives, as NDJSON, and what must not come back from it. */
  newer?: { without: Without; edges: () => Iterable<Uint8Array> };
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
   * Save the base, which must be at `position` now. It is read before this returns, so later writes do not mix in. The
   * engine calls it, one at a time.
   *
   * `changed` is what changed since the save before, or since `load`. It is remembered even if this save fails. Without it
   * anything may have changed, so everything is written.
   */
  save: (store: StackedStore, position: number, changed?: Changed) => Promise<void>;
  /** Delete the files. The next start takes a full copy. */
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

/** One of a user's files in OPFS. Each write replaces it whole: until the new one is finished, the old one stays. */
const userFile = (userId: string, name: string): SnapshotStorage => {
  const directory = async (create: boolean): Promise<FileSystemDirectoryHandle> => {
    const root = await navigator.storage.getDirectory();
    const all = await root.getDirectoryHandle('lenke', { create });

    return all.getDirectoryHandle(await userDirectory(userId), { create });
  };

  return {
    read: async (from, to) => {
      let handle: FileSystemFileHandle;

      try {
        handle = await (await directory(false)).getFileHandle(name);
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
          return new Uint8Array(await (await handle.getFile()).slice(from, to).arrayBuffer());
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
    write: async (...parts) => {
      const handle = await (await directory(true)).getFileHandle(name, { create: true });
      const writable = await handle.createWritable();

      try {
        for (const part of parts) {
          for (let at = 0; at < part.length; at += WRITE) {
            // A copy, because WebKit writes the whole buffer of a view, not only the bytes in view.
            await writable.write(part.slice(at, at + WRITE));
          }
        }
      } catch (error) {
        await writable.abort().catch(() => {}); // most likely out of space, so give back what this took

        throw error;
      }

      await writable.close();
    },
    delete: async () => {
      try {
        await (await directory(false)).removeEntry(name);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    },
  };
};

const NEWLINE = 10;

/** What the main file holds, up to where the rest begins. */
type FirstPart = {
  position: number;
  first?: string[];
  iv: Uint8Array;
  restAt: number;
  blocks: Uint8Array;
};

/** What the file of changes holds. */
type SavedChanges = Without & { position: number; nodeLines: Uint8Array; edgeLines: Uint8Array };

/** The engine's blocks, one at a time. Each begins with the length of the rest of it. */
// oxlint-disable-next-line func-style -- a generator cannot be an arrow function
function* eachBlock(blocks: Uint8Array): Generator<Uint8Array> {
  const view = new DataView(blocks.buffer, blocks.byteOffset, blocks.byteLength);

  for (let at = 0; at < blocks.length;) {
    const end = at + 4 + view.getUint32(at, true);

    yield blocks.subarray(at, end);
    at = end;
  }
}

/** Whole lines, some at a time. */
// oxlint-disable-next-line func-style -- a generator cannot be an arrow function
function* inPieces(lines: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < lines.length;) {
    const newline = lines.indexOf(NEWLINE, at + PIECE);
    const end = newline < 0 ? lines.length : newline + 1;

    yield lines.subarray(at, end);
    at = end;
  }
}

/** Whether this build knows the format. */
const isKnown = (file: Uint8Array): boolean =>
  MAGIC.every((byte, i) => file[i] === byte) && file[MAGIC.length] === FORMAT;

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
  indexes = [],
  files = { main: userFile(userId, 'data.lnkc'), changes: userFile(userId, 'changes.lnkc') },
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
  /** How the changes to one main file are sealed. They open only as changes to that file. */
  const sealedFor = (mainIv: Uint8Array, iv: Uint8Array<ArrayBuffer>): AesGcmParams => ({
    name: 'AES-GCM',
    iv,
    additionalData: joined([additionalData, mainIv]),
  });
  /** The main file that is on disk, by its IV, and all that changed since. Undefined if there is no usable one. */
  let main: { iv: Uint8Array; changed: Changes } | undefined;

  /** How a part is sealed. An IV must never be used twice with a key, so the two parts differ in its last bit. */
  const sealed = (iv: Uint8Array, isRest: boolean): AesGcmParams => {
    const own = Uint8Array.from(iv);
    own[own.length - 1] = (own[own.length - 1] & ~1) | Number(isRest);

    return { name: 'AES-GCM', iv: own, additionalData };
  };

  const open = (part: Uint8Array, iv: Uint8Array, isRest: boolean): Promise<Uint8Array> =>
    crypto.subtle.decrypt(sealed(iv, isRest), key, part as Uint8Array<ArrayBuffer>).then(
      (plain) => new Uint8Array(plain),
      (cause: unknown) => {
        throw unreadable(cause);
      },
    );

  /** The first part of the main file. The rest can be much larger, so it is not read yet. */
  const readFirst = async (isRetry = false): Promise<FirstPart | undefined> => {
    const head = await files.main.read(0, DATA_AT);

    if (!head) {
      return undefined;
    }

    if (!isKnown(head) || head.length < DATA_AT) {
      throw new LenkeError('lenke: the saved copy is in another format', {
        code: ErrorCode.InvalidShape,
      });
    }

    const iv = head.slice(IV_AT, LENGTH_AT);
    const restAt = DATA_AT + new DataView(head.buffer, head.byteOffset).getUint32(LENGTH_AT, true);
    const part = await files.main.read(DATA_AT, restAt);
    let plain: Uint8Array;

    try {
      plain = await open(part ?? new Uint8Array(), iv, false);
    } catch (error) {
      // Another worker may have replaced the file between the two reads, for example the one that a reload just ended.
      const now = await files.main.read(IV_AT, LENGTH_AT);

      if (!isRetry && now?.some((byte, i) => byte !== iv[i])) {
        return readFirst(true);
      }

      throw error;
    }

    const end = plain.indexOf(NEWLINE) + 1;
    const about = JSON.parse(new TextDecoder().decode(plain.subarray(0, end))) as {
      position: number;
      first?: string[];
    };

    return { ...about, iv, restAt, blocks: plain.subarray(end) };
  };

  /** The changes on disk, if they are changes to this main file. */
  const readChanges = async (mainIv: Uint8Array): Promise<SavedChanges | undefined> => {
    const bytes = await files.changes.read();

    if (!bytes || !isKnown(bytes) || mainIv.some((byte, i) => bytes[LENGTH_AT + i] !== byte)) {
      return undefined;
    }

    const data = await crypto.subtle
      .decrypt(
        sealedFor(mainIv, Uint8Array.from(bytes.subarray(IV_AT, LENGTH_AT))),
        key,
        Uint8Array.from(bytes.subarray(CHANGES_AT)),
      )
      .catch((cause: unknown) => {
        throw unreadable(cause);
      });
    const plain = new Uint8Array(data);
    const end = plain.indexOf(NEWLINE) + 1;

    const { nodeBytes, ...about } = JSON.parse(
      new TextDecoder().decode(plain.subarray(0, end)),
    ) as Without & { position: number; nodeBytes: number };

    return {
      ...about,
      nodeLines: plain.subarray(end, end + nodeBytes),
      edgeLines: plain.subarray(end + nodeBytes),
    };
  };

  /** Write only what changed since the main file. */
  const saveChanges = async (
    store: StackedStore,
    position: number,
    since: NonNullable<typeof main>,
  ): Promise<void> => {
    const nodes = [...since.changed.nodes];
    const edges = [...since.changed.edges];
    // No `await` before this. It leaves out the guesses.
    const elements = store.graph.base((base) => [
      base.read({ nodes, edges: [] }),
      base.read({ nodes: [], edges }),
    ]);
    const gone = [...since.changed.gone];
    const about = { position, nodes, edges, gone, nodeBytes: elements[0].length };
    const lines = joined([new TextEncoder().encode(`${JSON.stringify(about)}\n`), ...elements]);
    const iv = crypto.getRandomValues(new Uint8Array(LENGTH_AT - IV_AT));
    const data = await crypto.subtle.encrypt(sealedFor(since.iv, iv), key, lines);
    await files.changes.write(
      joined([new Uint8Array([...MAGIC, FORMAT]), iv, since.iv, new Uint8Array(data)]),
    );
  };

  /**
   * Fill an empty graph, letting other work run in between. What is newer goes in before the graph is made quick to
   * read, which a write would undo.
   */
  const fill = async (
    graph: StackedGraph,
    blocks: Uint8Array,
    newer?: SavedChanges,
  ): Promise<void> => {
    const next = graph.nextBase({ keep: true, without: newer });

    // The nodes first, because the blocks have edges to them.
    for (const lines of inPieces(newer?.nodeLines ?? new Uint8Array())) {
      next.put(lines);
      await realTimers.breathe();
    }

    for (const block of eachBlock(blocks)) {
      next.add(block);
      await realTimers.breathe();
    }

    for (const lines of inPieces(newer?.edgeLines ?? new Uint8Array())) {
      // Before the rest is there, some edges have nowhere to go.
      next.put(lines, { skipDangling: true });
      await realTimers.breathe();
    }

    while (!next.sweep(1)) {
      await realTimers.breathe();
    }

    next.swap();
    next.free();
  };

  return {
    load: async (backend, opts) => {
      let error: unknown;
      const graph = createStackedGraph(backend, '', opts); // empty until all is in
      graph.base((base) => indexes.forEach((index) => base.createIndex(index)));
      main = undefined;

      try {
        const found = await readFirst();

        if (found) {
          const { position, first: labels, iv, restAt, blocks } = found;
          // The main file alone is older and just as right, so whatever is wrong here only means more to catch up on.
          const newer = await readChanges(iv).catch((thrown: unknown) => {
            error = thrown;

            return undefined;
          });
          await fill(graph, blocks, newer);
          main = {
            iv,
            changed: {
              nodes: new Set(newer?.nodes),
              edges: new Set(newer?.edges),
              gone: new Set(newer?.gone),
            },
          };
          const at = newer?.position ?? position;
          const why = error === undefined ? {} : { error };

          if (!labels) {
            return { graph, position: at, ...why };
          }

          // oxlint-disable-next-line func-style -- a generator cannot be an arrow function
          const read = async function* (): AsyncGenerator<Uint8Array> {
            // If the file was replaced since, this does not open, and the engine takes a full copy.
            const part = await files.main.read(restAt);

            yield* eachBlock(await open(part ?? new Uint8Array(), iv, true));
          };

          const rest: SavedRest = {
            labels,
            position: at,
            read,
            ...(newer && {
              newer: {
                without: { nodes: newer.nodes, edges: newer.edges, gone: newer.gone },
                edges: () => inPieces(newer.edgeLines),
              },
            }),
          };

          return { graph, position: undefined, rest, ...why };
        }
      } catch (thrown) {
        error = thrown;
      }

      return { graph, position: undefined, ...(error === undefined ? {} : { error }) };
    },
    save: async (store, position, changed) => {
      if (!isPosition(position)) {
        throw new LenkeError('lenke: there is no confirmed data to save yet', {
          code: ErrorCode.InvalidGraphOp,
        });
      }

      if (main && changed) {
        addChanged(main.changed, changed);
        const { nodes, edges, gone } = main.changed;

        if (nodes.size + edges.size + gone.size <= MAX_CHANGED) {
          return saveChanges(store, position, main);
        }
      } else {
        main = undefined;
      }

      // No `await` before it is copied. Copying the graph is quick. Writing it out is not, so that is done in parts.
      const base = store.graph.copyBase({ light: true });
      const labels = first?.length ? first : undefined;
      const iv = crypto.getRandomValues(new Uint8Array(LENGTH_AT - IV_AT));
      const seal = async (isRest: boolean): Promise<Uint8Array> => {
        const about = `${JSON.stringify({ position, first: labels })}\n`;
        const parts: Uint8Array[] = isRest ? [] : [new TextEncoder().encode(about)];

        for (const block of base.blocks(undefined, labels && { labels, rest: isRest })) {
          parts.push(block);
          await realTimers.breathe();
        }

        const plain = joined(parts);
        await realTimers.breathe();

        return new Uint8Array(await crypto.subtle.encrypt(sealed(iv, isRest), key, plain));
      };
      let firstPart: Uint8Array;
      let rest: Uint8Array;

      try {
        firstPart = await seal(false);
        rest = labels ? await seal(true) : new Uint8Array();
      } finally {
        base.free();
      }

      const head = new Uint8Array([...MAGIC, FORMAT, ...iv, 0, 0, 0, 0]);
      new DataView(head.buffer).setUint32(LENGTH_AT, firstPart.length, true);
      await files.main.write(head, firstPart, rest);
      main = { iv, changed: noChanges() };
      await files.changes.delete().catch(() => {}); // they are ignored from now on, and this only frees the space
    },
    delete: async () => {
      main = undefined;
      await Promise.all([files.main.delete(), files.changes.delete()]);
    },
  };
};
