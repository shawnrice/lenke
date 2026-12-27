// The saved copy's file: what goes in, what comes back, and every way it can be unusable. When the engine saves is in
// engine.test.ts.
// Run: bun test packages/sync/src/test/feed/saved.test.ts
// In a browser: packages/sync/src/test/browser/run.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { createStore, type IndexSpec, type RustGraph } from '@lenke/native';

import { createSyncEngine } from '../../feed/engine.js';
import { addChanged, applyChanges, type FeedChange, noChanges } from '../../feed/messages.js';
import { createSavedCopy, type SavedCopyOptions, userDirectory } from '../../feed/saved.js';
import {
  importSnapshotKey,
  memorySnapshotStorage,
  type SnapshotStorage,
} from '../../feed/storage.js';
import { hasLib, newBackend, newStore, shownGraph } from './support.js';

const DATA = [
  '{"type":"node","id":"a","labels":["T","U"],"properties":{"title":"Déjà vu 🙂","n":-0.5,"tags":["x",1,null],"done":false}}',
  '{"type":"node","id":"b","labels":["T"],"properties":{}}',
  '{"type":"edge","id":"e","from":"a","to":"b","labels":["R"],"properties":{"w":3}}',
].join('\n');

const nodes = (graph: RustGraph): unknown => graph.query('MATCH (n) RETURN count(*) AS n')[0].n;

const INDEXES: readonly IndexSpec[] = [
  { on: 'vertex', kind: 'hash', keys: ['s'] },
  { on: 'vertex', kind: 'range', keys: ['s'] },
  { on: 'edge', kind: 'type' },
  { on: 'edge', kind: 'interval', keys: ['lo', 'hi'] },
];

const keyOf = (byte: number): Promise<CryptoKey> =>
  importSnapshotKey(new Uint8Array(32).fill(byte));

const setup = async () => {
  const file = memorySnapshotStorage();
  const changes = memorySnapshotStorage();
  const files = { main: file, changes };
  const options: SavedCopyOptions = { userId: 'user-1', key: await keyOf(1), version: '1', files };

  return { file, changes, options, saved: createSavedCopy(options) };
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
    // One element is larger than a block, and there are many small ones.
    const text = Array.from({ length: 200_000 }, (_, i) => (i * 7919).toString(36)).join(' ');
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

      for await (const block of rest?.read() ?? []) {
        next.add(block);
        pieces += 1;
      }

      expect(pieces).toBeGreaterThan(2);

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
        for await (const _block of damaged.rest?.read() ?? []) {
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
          *blocks() {
            yield* copy.blocks();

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

  test('the graph has the indexes from the start, whatever there is to load', async () => {
    const { file, options } = await setup();
    const saved = createSavedCopy({ ...options, first: ['U'], indexes: INDEXES });
    const load = async () => {
      const { graph, rest, position } = await saved.load(newBackend());

      if (rest) {
        const next = graph.nextBase({ keep: true });

        for await (const block of rest.read()) {
          next.add(block);
        }

        next.swap();
        next.free();
      }

      return { graph, position: position ?? rest?.position };
    };
    const { graph: empty, position: none } = await load();
    using _empty = empty;
    using store = newStore(DATA);
    store.graph.base((base) => INDEXES.forEach((index) => base.createIndex(index)));
    const want = store.graph.dumpSchema();
    expect(want.length).toBeGreaterThanOrEqual(INDEXES.length);
    expect([none, empty.dumpSchema()]).toEqual([undefined, want]);

    await saved.save(store, 41);
    const { graph, position } = await load();
    using _graph = graph;
    expect([position, graph.dumpSchema()]).toEqual([41, want]);
    expect(shownGraph(graph)).toBe(shownGraph(store.graph));

    await file.write(new Uint8Array(100));
    const { graph: damaged } = await load();
    using _damaged = damaged;
    expect([nodes(damaged), damaged.dumpSchema()]).toEqual([0, want]);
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

  test('only the first part is read before the first labels are there', async () => {
    const { file, options } = await setup();
    using store = newStore(DATA);
    const asked: (number | undefined)[] = [];
    const main: SnapshotStorage = {
      ...file,
      read: (from, to) => {
        asked.push(to);

        return file.read(from, to);
      },
    };
    const saved = createSavedCopy({
      ...options,
      first: ['T'],
      files: { main, changes: memorySnapshotStorage() },
    });
    await saved.save(store, 41);
    const { length } = (await file.read()) as Uint8Array;
    const { graph, rest } = await saved.load(newBackend());
    using _ = graph;
    expect(asked.length).toBe(2);
    expect(asked.every((to) => to !== undefined && to < length)).toBe(true);

    for await (const _block of rest?.read() ?? []) {
      // reading is all that is asked
    }

    expect(asked.slice(2)).toEqual([undefined]);
  });

  test('a file that is replaced between two reads: the new one is loaded, but not without end', async () => {
    const { file, options, saved } = await setup();
    using store = newStore(DATA);
    await saved.save(store, 41);
    const older = (await file.read()) as Uint8Array;
    store.base((base) => base.put({ type: 'node', id: 'new', labels: [] }));
    await saved.save(store, 42);
    const newer = (await file.read()) as Uint8Array;
    const load = (files: Uint8Array[]) => {
      let at = 0;
      // Every read of a header is followed by a replacement.
      const read: SnapshotStorage['read'] = async (from, to) => {
        const bytes = files[Math.min(at, files.length - 1)].slice(from, to);
        at += Number(from === 0);

        return bytes;
      };

      return createSavedCopy({
        ...options,
        files: { main: { ...file, read }, changes: memorySnapshotStorage() },
      }).load(newBackend());
    };
    const once = await load([older, newer]);
    using _once = once.graph;
    expect([once.position, once.error, nodes(once.graph)]).toEqual([
      42,
      undefined,
      nodes(store.graph),
    ]);
    const always = await load([older, newer, older, newer]);
    using _always = always.graph;
    expect([always.position, always.error]).toMatchObject([undefined, { code: 'E_INVALID_SHAPE' }]);
  });

  test('a disk that cannot be read is not the end either', async () => {
    const { options } = await setup();
    const read = () => Promise.reject(new Error('no storage here'));
    const { graph, error } = await createSavedCopy({
      ...options,
      files: { main: { ...memorySnapshotStorage(), read }, changes: memorySnapshotStorage() },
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
          slice: (from?: number, to?: number) => ({
            arrayBuffer: async () => {
              state.reads += 1;

              if (state.broken > 0) {
                state.broken -= 1;

                throw missing();
              }

              return (files.get(file) as Uint8Array).slice(from, to).buffer;
            },
          }),
        }),
        createWritable: async () => {
          let written = new Uint8Array();

          return {
            write: async (bytes: Uint8Array<ArrayBuffer>) => {
              if (state.full) {
                throw new Error('no space');
              }

              // The whole buffer, also of a view of a part of it, as WebKit does.
              written = Uint8Array.from(Buffer.concat([written, new Uint8Array(bytes.buffer)]));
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

const T = (id: string, n = 0, labels = ['T']) =>
  ({ op: 'put', type: 'node', id, labels, properties: { id, n } }) as const;

/** Reads only the first labels, so it must be right before the rest is in. */
const FIRST =
  'MATCH (a:T) OPTIONAL MATCH (a)-[r]->(b:T) RETURN a.id AS a, a.n AS n, r.id AS r, b.id AS b ORDER BY a, r';

(hasLib ? describe : describe.skip)('saving only what changed', () => {
  /** Applies changes and saves them, as the engine does. */
  const writer =
    (store: ReturnType<typeof newStore>, saved: ReturnType<typeof createSavedCopy>) =>
    async (position: number, changes: FeedChange[]): Promise<void> => {
      const changed = store.base((base) => applyChanges(base, changes));
      await saved.save(store, position, changed);
    };

  /** Load, let an engine add the rest, and return what is shown before and after. */
  const loaded = async (saved: ReturnType<typeof createSavedCopy>, interrupt = false) => {
    const { graph, position, rest, error } = await saved.load(newBackend());
    using _ = graph;
    const early = graph.query(FIRST);
    const never = new Promise<never>(() => {});
    const engine = createSyncEngine({
      store: createStore(graph),
      position,
      rest,
      feed: async function* () {
        yield await never;
      },
      fullCopy: () => {
        throw new Error('no full copy is needed');
      },
      retry: { baseMs: 1 },
    });

    if (rest && interrupt) {
      await Promise.resolve();
      // The rest is then read a second time.
      graph.base((base) => base.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] }));
    }

    for (let i = 0; rest && engine.position === undefined && i < 500; i += 1) {
      await Bun.sleep(1);
    }

    const at = engine.position;
    engine.close();

    return { all: shownGraph(graph), early, position: at, error };
  };

  test('the main file is written once, and then only the changes', async () => {
    const { file, changes, options, saved } = await setup();
    using store = newStore(DATA);
    const write = writer(store, saved);
    await write(1, []);
    const once = await file.read();
    expect(await changes.read()).toBe(null);
    store.begin((tx) => tx.query("INSERT (:T {id: 'guess'})"));
    await write(2, [T('c', 1)]);
    await write(3, [{ op: 'merge', type: 'node', id: 'c', properties: { n: 2 } }]);
    await write(4, []); // only the position
    expect(await file.read()).toEqual(once);
    const text = new TextDecoder('latin1').decode((await changes.read()) as Uint8Array);
    expect(text).not.toMatch(/user-1|position|"id"/);
    using now = store.graph.copyBase();
    const again = createSavedCopy(options);
    expect(await loaded(again)).toMatchObject({ all: shownGraph(now), position: 4 });

    // What was loaded is not forgotten by the next save.
    await writer(store, again)(5, [T('d')]);
    expect(await file.read()).toEqual(once);
    using later = store.graph.copyBase();
    expect(await loaded(createSavedCopy(options))).toMatchObject({
      all: shownGraph(later),
      position: 5,
    });
  });

  test('all of it is written when anything may have changed, when much did, and when no file is known', async () => {
    const { file, changes, options, saved } = await setup();
    using store = newStore(DATA);
    const write = writer(store, saved);
    const whole = async (act: () => Promise<void>): Promise<boolean> => {
      const before = await file.read();
      await act();

      return !Bun.deepEquals(before, await file.read());
    };
    expect(await whole(() => write(1, []))).toBe(true);
    expect(await whole(() => write(2, [T('c')]))).toBe(false);
    expect(await whole(() => saved.save(store, 3))).toBe(true);
    expect(await changes.read()).toBe(null);
    const many = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => T(`m${from + i}`));
    expect(await whole(() => write(4, many(0, 10_000)))).toBe(false);
    expect(await whole(() => write(5, many(0, 10_000)))).toBe(false); // the same ones
    expect(await whole(() => write(6, many(10_000, 1)))).toBe(true);
    expect(await whole(() => write(7, many(0, 5)))).toBe(false); // counted from there
    expect(await whole(() => writer(store, createSavedCopy(options))(8, []))).toBe(true);
    await saved.save(store, 9, noChanges());
    await write(10, [T('last')]);
    expect(await changes.read()).not.toBe(null);
    await saved.delete();
    expect([await file.read(), await changes.read()]).toEqual([null, null]);
    expect(await whole(() => write(11, []))).toBe(true);
  });

  test('a save that fails loses nothing', async () => {
    const { file, changes, options, saved } = await setup();
    using store = newStore(DATA);
    const write = writer(store, saved);
    const failing = async (storage: typeof file, act: () => Promise<void>): Promise<void> => {
      const { write: works } = storage;
      storage.write = () => Promise.reject(new Error('disk full'));
      expect(await act().catch(String)).toBe('Error: disk full');
      storage.write = works;
    };
    const check = async (position: number): Promise<void> => {
      using now = store.graph.copyBase();
      expect(await loaded(createSavedCopy(options))).toEqual({
        all: shownGraph(now),
        early: expect.anything(),
        position,
        error: undefined,
      });
    };
    await failing(file, () => write(1, [T('c')]));
    await write(2, []);
    await check(2);
    await failing(changes, () => write(3, [T('d')]));
    await write(4, [T('e')]);
    await check(4);
    // The main file is replaced, and the browser ends before the old changes are deleted.
    const old = (await changes.read()) as Uint8Array;
    store.base((base) => base.delete({ type: 'node', id: 'e' }));
    await saved.save(store, 5);
    await changes.write(old);
    await check(5);
    await write(6, [T('f')]);
    await check(6);
    // Even if the old changes say that they belong to it.
    const newest = (await changes.read()) as Uint8Array;
    const forged = old.slice();
    forged.set(((await file.read()) as Uint8Array).subarray(5, 17), 17);
    await changes.write(forged);
    expect((await loaded(createSavedCopy(options))).error).toMatchObject({
      code: 'E_INVALID_SHAPE',
    });
    await changes.write(newest);
    // And one that fails to be replaced goes on with the old one.
    const many = Array.from({ length: 10_001 }, (_, i) => T(`m${i}`));
    await failing(file, () => write(7, many));
    expect((await loaded(createSavedCopy(options))).position).toBe(6);
    await write(8, []);
    await check(8);
  });

  test('changes that cannot be used: the main file alone, with the reason', async () => {
    const { changes, options, saved } = await setup();
    using store = newStore(DATA);
    const write = writer(store, saved);
    await write(1, []);
    const main = shownGraph(store.graph);
    await write(2, [T('c')]);
    const good = (await changes.read()) as Uint8Array;

    for (const first of [undefined, ['T']]) {
      for (const [bytes, code] of [
        [good.map((byte, i) => (i === good.length - 1 ? byte ^ 1 : byte)), 'E_INVALID_SHAPE'],
        [good.map((byte, i) => (i === 5 ? byte ^ 1 : byte)), 'E_INVALID_SHAPE'],
        [good.slice(0, 40), 'E_INVALID_SHAPE'],
        [good.map((byte, i) => (i === 17 ? byte ^ 1 : byte)), undefined], // of another main file
        [good.slice(0, 10), undefined],
        [new Uint8Array(), undefined],
      ] as const) {
        await changes.write(bytes);
        const { all, position, error } = await loaded(createSavedCopy({ ...options, first }));
        expect([all, position, (error as { code?: string })?.code]).toEqual([main, 1, code]);
      }
    }
  });

  test('random changes, saves and starts', async () => {
    const seeds = Number(process.env.LENKE_SAVED_SEEDS ?? 60);
    const from = Number(process.env.LENKE_SAVED_FROM ?? 0);
    const seen = { main: 0, changes: 0, relabeled: 0, back: 0 };

    for (let seed = from; seed < from + seeds; seed += 1) {
      let state = Math.imul(seed + 1, 2654435761) >>> 0 || 1;
      const below = (n: number): number => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;

        return Math.floor((state / 2 ** 32) * n);
      };
      const { file, options } = await setup();
      let saved = createSavedCopy({ ...options, first: ['T'] });
      let store = newStore();
      const change = (): FeedChange[] => {
        const id = `n${below(8)}`;
        const labels = [['T'], ['V'], ['T', 'V'], []][below(4)];
        const has = (node: string) =>
          store.graph.query('MATCH (n {id: $id}) RETURN n.id', { id: node }).length > 0;
        const ends = { from: `n${below(8)}`, to: `n${below(8)}` };

        switch (below(8)) {
          case 0:
            return [{ op: 'delete', type: 'node', id }];
          case 1:
            seen.back += Number(has(id));

            return [{ op: 'delete', type: 'node', id }, T(id, below(9), labels)];
          case 2:
            return [T(id, below(9), labels)];
          case 3:
            seen.relabeled += Number(has(id));

            return [{ op: 'merge', type: 'node', id, labels }];
          case 4:
            return [{ op: 'merge', type: 'node', id, properties: { s: below(9) } }];
          case 5:
            return [{ op: 'delete', type: 'edge', id: `e${below(8)}` }];
          default:
            return has(ends.from) && has(ends.to)
              ? [
                  {
                    op: 'put',
                    type: 'edge',
                    id: `e${below(8)}`,
                    ...ends,
                    labels: [['R', 'Q'][below(2)]],
                    properties: {},
                  },
                ]
              : [];
        }
      };

      for (let position = 1; position <= 25; position += 1) {
        const changed = noChanges();

        for (let i = below(8); i > 0; i -= 1) {
          const changes = change(); // made before the write, because it looks at the graph
          addChanged(
            changed,
            store.base((base) => applyChanges(base, changes)),
          );
        }

        const before = await file.read();
        await saved.save(store, position, below(8) === 0 ? undefined : changed);
        seen[Bun.deepEquals(before, await file.read()) ? 'changes' : 'main'] += 1;
        const start = createSavedCopy({ ...options, first: ['T'], indexes: INDEXES });
        const { all, early, position: at } = await loaded(start, below(4) === 0);
        const where = `seed ${seed} position ${position}`;
        expect(`${where}\n${all}`).toBe(`${where}\n${shownGraph(store.graph)}`);
        // What reads only the first labels is right before the rest is in.
        const now = store.graph.query(FIRST);
        expect([where, at, early]).toEqual([where, position, now]);

        if (below(4) === 0) {
          using next = store.graph.copyBase();
          const text = next.toNdjson();
          store.free();
          store = newStore(text);
          saved = start;
        }
      }

      store.free();
    }

    expect(Object.values(seen).every((n) => n > seeds)).toBe(true);
  }, 60_000);
});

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

  test('a file larger than what is written at a time', async () => {
    const text = Array.from({ length: 1_000_000 }, (_, i) => i).join(' ');
    using store = newStore(
      [{ type: 'node', id: 'a', labels: ['T'], properties: { text } }]
        .map((n) => JSON.stringify(n))
        .join(),
    );
    await (await copyOf('ann')).save(store, 5);
    const [file] = [...opfs.files.values()];
    expect(file.length).toBe(21 + new DataView(file.buffer).getUint32(17, true));
    const { graph, position } = await (await copyOf('ann')).load(newBackend());
    using _ = graph;
    expect([position, graph.query('MATCH (t:T) RETURN t.text AS text')[0]?.text === text]).toEqual([
      5,
      true,
    ]);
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
