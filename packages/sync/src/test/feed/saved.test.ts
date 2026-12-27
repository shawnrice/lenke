// The saved copy's file: what goes in, what comes back, and every way it can be unusable. When the engine saves is in
// engine.test.ts.
// Run: bun test packages/sync/src/test/feed/saved.test.ts
// In a browser: packages/sync/src/test/browser/run.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { createStore, type RustGraph } from '@lenke/native';

import { createSavedCopy, type SavedCopyOptions, userDirectory } from '../../feed/saved.js';
import { importSnapshotKey, memorySnapshotStorage } from '../../feed/storage.js';
import { hasLib, newBackend, newStore, shownGraph } from './support.js';

const DATA = [
  '{"type":"node","id":"a","labels":["T","U"],"properties":{"title":"Déjà vu 🙂","n":-0.5,"tags":["x",1,null],"done":false}}',
  '{"type":"node","id":"b","labels":["T"],"properties":{}}',
  '{"type":"edge","id":"e","from":"a","to":"b","labels":["R"],"properties":{"w":3}}',
].join('\n');

const nodes = (graph: RustGraph): unknown => graph.query('MATCH (n) RETURN count(*) AS n')[0].n;

const keyOf = (byte: number): Promise<CryptoKey> =>
  importSnapshotKey(new Uint8Array(32).fill(byte));

const setup = async () => {
  const file = memorySnapshotStorage();
  const options: SavedCopyOptions = { userId: 'user-1', key: await keyOf(1), version: '1', file };

  return { file, options, saved: createSavedCopy(options) };
};

(hasLib ? describe : describe.skip)('the saved copy', () => {
  test('holds the base and its position, and no guess', async () => {
    const { saved } = await setup();
    using store = newStore(DATA);
    using confirmed = store.graph.copyBase();
    store.begin((tx) => tx.query("INSERT (:T {id: 'guess'})"));
    await saved.save(store, 41);
    const { graph, position, error } = await saved.load(newBackend());
    using _ = graph;
    expect([position, error]).toEqual([41, undefined]);
    expect(shownGraph(graph)).toBe(shownGraph(confirmed));
    // It can be used at once as a stacked graph.
    graph.base((base) => base.createIndex({ on: 'vertex', kind: 'hash', keys: ['id'] }));
    createStore(graph).begin((tx) => tx.query("INSERT (:T {id: 'guess'})"));
    expect(graph.query('MATCH (t:T) RETURN count(*) AS n')).toEqual([{ n: 3 }]);
  });

  test('an empty graph is saved as one', async () => {
    const { saved } = await setup();
    using store = newStore();
    await saved.save(store, 7);
    const { graph, position } = await saved.load(newBackend());
    using _ = graph;
    expect([position, nodes(graph)]).toEqual([7, 0]);
  });

  test('what is written during a save is not in it', async () => {
    const { saved } = await setup();
    using store = newStore(DATA);
    const saving = saved.save(store, 1);
    store.base((base) => base.delete({ type: 'node', id: 'a' }));
    await saving;
    const { graph } = await saved.load(newBackend());
    using _ = graph;
    expect(nodes(graph)).toBe(2);
  });

  test('two parts: the first labels, then the rest', async () => {
    const { file, options } = await setup();
    const saved = createSavedCopy({ ...options, first: ['U', 'none'] });
    // One line longer than what the decompressor gives at a time, and many short ones.
    const text = Array.from({ length: 60_000 }, (_, i) => (i * 7919).toString(36)).join(' ');
    const more = Array.from({ length: 3000 }, (_, i) =>
      JSON.stringify({ type: 'node', id: `m${i}`, labels: ['T'], properties: { n: i, text: 'é' } }),
    );
    const long = JSON.stringify({ type: 'node', id: 'l', labels: ['T'], properties: { text } });
    using store = newStore([DATA, long, ...more].join('\n'));
    using whole = store.graph.copyBase();
    await saved.save(store, 41);
    const older = (await file.read()) as Uint8Array;
    const load = () => createSavedCopy(options).load(newBackend()); // the file says what is first
    const { graph, position, rest, error } = await load();
    using _ = graph;
    expect([position, error, rest?.position, rest?.labels]).toEqual([
      undefined,
      undefined,
      41,
      ['U', 'none'],
    ]);
    expect(graph.query('MATCH (n) RETURN n.title AS t')).toEqual([{ t: 'Déjà vu 🙂' }]);
    expect(graph.edgeCount).toBe(0);

    // Twice, because the first time may be cut off.
    for (const _again of [1, 2]) {
      const next = graph.nextBase({ keep: true });
      let pieces = 0;

      for await (const lines of rest?.read() ?? []) {
        next.add(lines);
        pieces += 1;
      }

      expect(pieces).toBeGreaterThan(3);

      if (_again === 2) {
        next.swap();
      }
    }

    expect(shownGraph(graph)).toBe(shownGraph(whole));

    // The two parts belong together, and each is checked.
    await saved.save(store, 41);
    const newer = (await file.read()) as Uint8Array;
    const at = 21 + new DataView(older.buffer).getUint32(17, true);
    expect(new DataView(newer.buffer).getUint32(17, true)).toBe(at - 21);

    // Two parts sealed with one IV would open in each other's place, and would give away what they have in common.
    const swapped = Uint8Array.from([
      ...older.slice(0, 21),
      ...older.slice(at),
      ...older.slice(21, at),
    ]);
    new DataView(swapped.buffer).setUint32(17, older.length - at, true);
    await file.write(swapped);
    const other = await load();
    using _other = other.graph;
    expect([nodes(other.graph), other.error]).toMatchObject([0, { code: 'E_INVALID_SHAPE' }]);

    for (const [what, bytes] of [
      ['mixed', [...older.slice(0, at), ...newer.slice(at)]],
      ['changed', older.map((byte, i) => (i === older.length - 1 ? byte ^ 1 : byte))],
      ['cut off', older.slice(0, at)],
    ] as const) {
      await file.write(Uint8Array.from(bytes));
      const damaged = await load();
      using _damaged = damaged.graph;
      expect([what, nodes(damaged.graph), damaged.error]).toEqual([what, 1, undefined]);
      const read = async (): Promise<void> => {
        for await (const _lines of damaged.rest?.read() ?? []) {
          // reading is all that is asked
        }
      };
      expect([what, await read().catch((e: { code: string }) => e.code)]).toEqual([
        what,
        'E_INVALID_SHAPE',
      ]);
    }
  });

  test('a save that fails halfway says why, writes nothing and frees its copy', async () => {
    const { file, saved } = await setup();
    using store = newStore(DATA);
    const { copyBase } = store.graph;
    let freed = 0;
    Object.defineProperty(store.graph, 'copyBase', {
      value: () => {
        const copy = copyBase();

        return Object.assign(Object.create(copy), {
          *ndjsonParts() {
            yield copy.toNdjson();

            throw new Error('halfway');
          },
          free: () => {
            freed += 1;
            copy.free();
          },
        });
      },
    });
    const failed = await saved.save(store, 1).catch(String);
    expect(failed).toBe('Error: halfway');
    expect([freed, await file.read()]).toEqual([1, null]);
  });

  test('there is no file: empty, and nothing was wrong', async () => {
    const { saved } = await setup();
    const { graph, position, error } = await saved.load(newBackend());
    using _ = graph;
    expect([nodes(graph), position, error]).toEqual([0, undefined, undefined]);
  });

  test('a file that cannot be used: empty, with the reason, and the file is left alone', async () => {
    const { file, options, saved } = await setup();
    using store = newStore(DATA);
    await saved.save(store, 41);
    const good = (await file.read()) as Uint8Array;
    const changed = (at: number): Uint8Array => good.map((byte, i) => (i === at ? byte ^ 1 : byte));
    const cases: [string, Partial<SavedCopyOptions>, Uint8Array][] = [
      ['another user', { userId: 'user-2' }, good],
      ['another version', { version: '2' }, good],
      ['another key', { key: await keyOf(2) }, good],
      ['another kind of file', {}, changed(0)],
      ['another format', {}, changed(4)],
      ['a changed IV', {}, changed(5)],
      ['changed data', {}, changed(good.length >> 1)],
      ['cut off', {}, good.slice(0, -1)],
      ['cut off early', {}, good.slice(0, 9)],
      ['nothing in it', {}, new Uint8Array()],
    ];

    for (const [what, other, bytes] of cases) {
      await file.write(bytes);
      const { graph, position, error } = await createSavedCopy({ ...options, ...other }).load(
        newBackend(),
      );
      using _ = graph;
      expect([what, nodes(graph), position, (error as { code?: string })?.code]).toEqual([
        what,
        0,
        undefined,
        'E_INVALID_SHAPE',
      ]);
      // Another build may still want it, and the next save replaces it anyway.
      expect([what, await file.read()]).toEqual([what, bytes]);
    }
  });

  test('a disk that cannot be read is not the end either', async () => {
    const { options } = await setup();
    const read = () => Promise.reject(new Error('no storage here'));
    const { graph, error } = await createSavedCopy({
      ...options,
      file: { ...memorySnapshotStorage(), read },
    }).load(newBackend());
    using _ = graph;
    expect([nodes(graph), (error as Error).message]).toEqual([0, 'no storage here']);
  });

  test('the file shows neither the data nor the user', async () => {
    const { file, saved } = await setup();
    using store = newStore(DATA);
    await saved.save(store, 1);
    const once = (await file.read()) as Uint8Array;
    expect(new TextDecoder('latin1').decode(once)).not.toMatch(/user-1|title|"id"/);
    await saved.save(store, 1);
    expect(await file.read()).not.toEqual(once); // the IV is new each time
  });

  test('no key, no user and no position are refused', async () => {
    const { options, saved } = await setup();
    using store = newStore();
    const refused = { code: 'E_INVALID_GRAPH_OP' };
    expect(() => createSavedCopy({ ...options, key: undefined as never })).toThrow(/needs a key/);
    expect(await userDirectory('').catch((e: unknown) => e)).toMatchObject(refused);
    expect(await userDirectory(undefined as never).catch((e: unknown) => e)).toMatchObject(refused);
    expect(await saved.save(store, undefined as never).catch((e: unknown) => e)).toMatchObject(
      refused,
    );
  });

  test('each user has a directory of their own', async () => {
    const [one, same, two] = await Promise.all(['a/../b', 'a/../b', 'b'].map(userDirectory));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect([same === one, two === one]).toEqual([true, false]);
  });

  test('delete', async () => {
    const { file, saved } = await setup();
    using store = newStore();
    await saved.save(store, 1);
    await saved.delete();
    expect(await file.read()).toBe(null);
  });
});

/** As much of OPFS as the saved copy uses. `broken` is how many more reads fail as they do during a replacement. */
const fakeOpfs = () => {
  const files = new Map<string, Uint8Array>();
  const state = { broken: 0, reads: 0, full: false, aborted: 0 };
  const missing = (): Error => Object.assign(new Error('gone'), { name: 'NotFoundError' });
  const directories = new Set(['']);
  const directory = (path: string) => ({
    getDirectoryHandle: async (name: string, { create = false } = {}) => {
      const inner = `${path}/${name}`;

      if (create) {
        directories.add(inner);
      } else if (!directories.has(inner)) {
        throw missing();
      }

      return directory(inner);
    },
    getFileHandle: async (name: string, { create = false } = {}) => {
      const file = `${path}/${name}`;

      if (!files.has(file) && !create) {
        throw missing();
      }

      return {
        getFile: async () => ({
          arrayBuffer: async () => {
            state.reads += 1;

            if (state.broken > 0) {
              state.broken -= 1;

              throw missing();
            }

            return (files.get(file) as Uint8Array).slice().buffer;
          },
        }),
        createWritable: async () => {
          let written = new Uint8Array();

          return {
            write: async (bytes: Uint8Array<ArrayBuffer>) => {
              if (state.full) {
                throw new Error('no space');
              }

              written = bytes.slice();
            },
            close: async () => void files.set(file, written),
            abort: async () => {
              state.aborted += 1;
            },
          };
        },
      };
    },
    removeEntry: async (name: string) => {
      if (!files.delete(`${path}/${name}`)) {
        throw missing();
      }
    },
  });

  return { files, state, storage: { getDirectory: async () => directory('') } };
};

(hasLib ? describe : describe.skip)('the saved copy in OPFS', () => {
  let opfs: ReturnType<typeof fakeOpfs>;
  const before = Object.getOwnPropertyDescriptor(navigator, 'storage');

  beforeEach(() => {
    opfs = fakeOpfs();
    Object.defineProperty(navigator, 'storage', { value: opfs.storage, configurable: true });
  });
  afterEach(() => {
    if (before) {
      Object.defineProperty(navigator, 'storage', before);
    } else {
      Reflect.deleteProperty(navigator, 'storage');
    }
  });

  const copyOf = async (userId: string) =>
    createSavedCopy({ userId, key: await keyOf(1), version: '1' });
  const load = async (userId: string) => {
    const { graph, position, error } = await (await copyOf(userId)).load(newBackend());
    graph.free();

    return { position, error };
  };

  test('each user has a file, and deleting one leaves the other', async () => {
    using store = newStore(DATA);
    expect(await load('ann')).toEqual({ position: undefined, error: undefined });
    await (await copyOf('ann')).save(store, 1);
    expect(await load('bob')).toEqual({ position: undefined, error: undefined });
    await (await copyOf('bob')).save(store, 2);
    expect([...opfs.files.keys()]).toEqual([
      `/lenke/${await userDirectory('ann')}/data.lnkc`,
      `/lenke/${await userDirectory('bob')}/data.lnkc`,
    ]);
    await (await copyOf('ann')).delete();
    await (await copyOf('ann')).delete();
    await (await copyOf('never seen')).delete();
    expect([(await load('ann')).position, (await load('bob')).position]).toEqual([undefined, 2]);
  });

  test('a read that meets a replacement is tried again', async () => {
    using store = newStore(DATA);
    await (await copyOf('ann')).save(store, 5);
    opfs.state.broken = 3;
    expect(await load('ann')).toEqual({ position: 5, error: undefined });
    opfs.state.broken = Infinity;
    opfs.state.reads = 0;
    const { position, error } = await load('ann');
    expect([position, (error as Error).message, opfs.state.reads]).toEqual([undefined, 'gone', 10]);
  });

  test('a save that does not fit fails, gives the space back, and leaves the old file', async () => {
    using store = newStore(DATA);
    const saved = await copyOf('ann');
    await saved.save(store, 5);
    opfs.state.full = true;
    expect(await saved.save(store, 6).catch((e: Error) => e.message)).toBe('no space');
    expect([opfs.state.aborted, (await load('ann')).position]).toEqual([1, 5]);
  });
});
