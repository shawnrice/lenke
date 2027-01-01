// The stacked-transaction surface over both builds. The engine's own rules are fuzzed in Rust
// (crates/lenke-engine/src/stack/tests.rs); this covers what the TypeScript layer adds: handles, callbacks that throw or
// return promises, joining `transaction()` inside `base`, copies, and telling a store's subscribers.
// Run: bun test packages/native/src/test/backend/stacked.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { createWasmEngineBackend } from '../../backend-wasm-engine.js';
import type { Backend } from '../../backend.js';
import { graphFromNdjson, type RustGraph } from '../../graph.js';
import { createStackedGraph, type OpenTransaction, type StackedTx } from '../../stacked.js';
import { createStore } from '../../store.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const CRATE = '../../../../../crates/lenke-engine';
const LIB = new URL(`${CRATE}/target/release/liblenke_engine.${LIB_EXT}`, import.meta.url).pathname;
const WASM = new URL('../../../lenke_engine.wasm', import.meta.url).pathname;

const builds: [string, () => Backend | Promise<Backend>][] = [
  ...(existsSync(LIB)
    ? [['ffi', () => createFfiEngineBackend(LIB)] as [string, () => Backend]]
    : []),
  ...(existsSync(WASM)
    ? [
        ['wasm', () => createWasmEngineBackend(readFileSync(WASM))] as [
          string,
          () => Promise<Backend>,
        ],
      ]
    : []),
];

const SEED = [
  '{"type":"node","id":"t1","labels":["Task"],"properties":{"id":"t1","status":"todo","n":1}}',
  '{"type":"node","id":"t2","labels":["Task"],"properties":{"id":"t2","status":"todo","n":1}}',
].join('\n');

const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }

  return 'ok';
};

describe.each(builds)('stacked transactions (%s)', (_name, load) => {
  const make = async () => createStackedGraph(await load(), SEED);
  const T1 = "MATCH (t:Task {id: 't1'}) RETURN t.status AS status, t.n AS n";
  const set = (status: string) => (tx: StackedTx) => {
    tx.query("MATCH (t:Task {id: 't1'}) SET t.status = $status, t.n = t.n + 1", { status });
  };

  test('each call has its own transaction, and they end in any order', async () => {
    using g = await make();
    const a = g.begin(set('review'));
    const b = g.begin(set('done'));
    expect(g.query(T1)).toEqual([{ status: 'done', n: 3 }]);
    expect([a.open, a.hidden, b.open, b.hidden]).toEqual([true, false, true, false]);
    expect(a.changed).toEqual({ nodes: ['t1'], edges: [] });
    expect(a.created).toEqual({ nodes: [], edges: [] });
    expect(a.attached).toEqual([]);

    a.rollback();
    expect(g.query(T1)).toEqual([{ status: 'done', n: 2 }]);
    expect(a.open).toBe(false);

    const result = g.base(
      (base) => {
        expect(base.query(T1)).toEqual([{ status: 'todo', n: 1 }]);
        base.merge({ type: 'node', id: 't1', properties: { status: 'done', n: 9 } });

        return 'returned';
      },
      { settles: [b] },
    );
    expect(result).toBe('returned');
    expect(b.open).toBe(false);
    expect(g.query(T1)).toEqual([{ status: 'done', n: 9 }]);
    // Its call fails late, after the feed settled it.
    b.rollback();
    a.rollback();
    expect(g.query(T1)).toEqual([{ status: 'done', n: 9 }]);
  });

  test('a callback that throws, or returns a promise, leaves nothing', async () => {
    using g = await make();
    const kept = g.begin(set('review'));
    const before = g.query(T1);
    expect(() =>
      g.begin((tx) => {
        set('x')(tx);

        throw new Error('app');
      }),
    ).toThrow('app');
    // The type allows an async callback, because `() => void` accepts any return.
    expect(
      code(() =>
        g.begin(async (tx) => {
          set('x')(tx);
        }),
      ),
    ).toBe('E_INVALID_GRAPH_OP');
    expect(() =>
      g.base(
        (base) => {
          base.delete({ type: 'node', id: 't1' });

          throw new Error('feed');
        },
        { settles: [kept] },
      ),
    ).toThrow('feed');
    expect(
      code(() =>
        g.base(async (base) => {
          base.delete({ type: 'node', id: 't1' });
        }),
      ),
    ).toBe('E_INVALID_GRAPH_OP');
    expect(kept.open).toBe(true);
    expect(g.query(T1)).toEqual(before);
  });

  test('a transaction takes no statement after begin() returns, even while another one does', async () => {
    using g = await make();
    let old: StackedTx | undefined;
    g.begin((tx) => {
      old = tx;
    });
    expect(code(() => set('late')(old as StackedTx))).toBe('E_INVALID_GRAPH_OP');
    g.begin((tx) => {
      expect(code(() => set('late')(old as StackedTx))).toBe('E_INVALID_GRAPH_OP');
      expect(tx.query(T1)).toEqual([{ status: 'todo', n: 1 }]);
    });
  });

  test('everything that would write past the stack is refused', async () => {
    using g = await make();
    const open = g.begin(set('review'));
    const before = g.toNdjson();
    const direct: [string, () => unknown][] = [
      ['query', () => g.query("INSERT (:Task {id: 'x'})")],
      ['gremlin', () => g.gremlin("g.addV('Task').property('id','x')")],
      ['prepare', () => g.prepare("INSERT (:Task {id: 'x'})").query()],
      ['transaction', () => g.transaction(() => undefined)],
      ['tx', () => g.tx()],
      ['beginTransaction', () => g.beginTransaction()],
      ['commitTransaction', () => g.commitTransaction()],
      ['START TRANSACTION', () => g.query('START TRANSACTION')],
      ['COMMIT', () => g.query('COMMIT')],
      ['ROLLBACK', () => g.query('ROLLBACK')],
      ['mergeNdjson', () => g.mergeNdjson(new TextEncoder().encode(SEED))],
      ['createIndex', () => g.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] })],
      ['createUniqueConstraint', () => g.createUniqueConstraint('Task', 'n')],
      ['dropVertexIndex', () => g.dropVertexIndex('id')],
    ];

    for (const [name, run] of direct) {
      expect([name, code(run)]).toEqual([name, 'E_INVALID_GRAPH_OP']);
      g.begin(() => {
        expect([name, 'in begin', code(run)]).toEqual([name, 'in begin', 'E_INVALID_GRAPH_OP']);
      }).rollback();
    }

    g.rollbackTransaction(); // never throws, and has nothing to roll back
    expect(
      await g.degree({ writeProperty: 'd' }).then(
        () => 'ok',
        (error: { code: string }) => error.code,
      ),
    ).toBe('E_INVALID_GRAPH_OP');
    expect(g.toNdjson()).toEqual(before);
    expect(open.open).toBe(true);
    // Nothing nests.
    g.begin(() => {
      const nested = [
        () => g.begin(() => undefined),
        () => g.base(() => undefined),
        () => open.rollback(),
        () => g.copyBase(),
      ];
      expect(nested.map(code)).toEqual(nested.map(() => 'E_INVALID_GRAPH_OP'));
    });
    g.base(() => {
      expect(code(() => g.begin(() => undefined))).toBe('E_INVALID_GRAPH_OP');
      expect(code(() => open.rollback())).toBe('E_INVALID_GRAPH_OP');
    });
    expect(open.open).toBe(true);
  });

  test('the base takes schema, bulk loads and transaction(), which joins', async () => {
    using g = await make();
    const open = g.begin(set('review'));
    g.base((base) => {
      base.createUniqueConstraint('Task', 'id');
      base.createIndex({ on: 'vertex', kind: 'range', keys: ['n'] });
      base.mergeNdjson(new TextEncoder().encode('{"type":"node","id":"t3","labels":["Task"]}'));
      expect(base.transaction((t) => t.query("INSERT (:Task {id: 't4'})"))).toEqual([]);
      const tx = base.tx();
      base.query("INSERT (:Task {id: 't5'})");
      tx.commit();
    });
    expect(g.query('MATCH (t:Task) RETURN count(t) AS c')).toEqual([{ c: 5 }]);
    expect(open.open).toBe(true);
    // Rolling back a joined transaction takes all of base() with it, even when the callback swallows the error.
    expect(
      code(() =>
        g.base((base) => {
          base.query("INSERT (:Task {id: 't6'})");

          try {
            base.transaction(() => {
              throw new Error('inner');
            });
          } catch {
            // swallowed
          }
        }),
      ),
    ).toBe('E_INVALID_GRAPH_OP');
    expect(g.query('MATCH (t:Task) RETURN count(t) AS c')).toEqual([{ c: 5 }]);
  });

  test('a transaction whose rerun fails is hidden until it can run again', async () => {
    using g = await make();
    const mine = g.begin((tx) => tx.query`INSERT (:Task {id: ${'new'}, status: ${'mine'}})`);
    expect(mine.created).toEqual({ nodes: ['new'], edges: [] });
    g.base((base) => base.put({ type: 'node', id: 'new', labels: ['Task'] }));
    expect([mine.open, mine.hidden]).toEqual([true, true]);
    g.base((base) => base.delete([{ type: 'node', id: 'new' }]));
    expect([mine.open, mine.hidden]).toEqual([true, false]);
    expect(code(() => g.begin((tx) => tx.query('INSERT (:Task)')))).toBe('E_INVALID_GRAPH_OP');
    expect(code(() => g.begin((tx) => tx.query('NOT GQL')))).toBe('E_SYNTAX');
  });

  test('a rerun reads the time of the first run', async () => {
    using g = await make();
    let now = 0;
    const { LocalDateTime } = await import('@lenke/core');
    g.setClock(() => {
      now += 1;

      return LocalDateTime.parse(`2026-01-0${now}T00:00:00`);
    });
    const older = g.begin(set('x'));
    g.begin((tx) =>
      tx.query("MATCH (t:Task {id: 't2'}) SET t.at = CAST(current_timestamp AS STRING)"),
    );
    const at = () => g.query("MATCH (t:Task {id: 't2'}) RETURN t.at AS `at`");
    const first = at();
    expect(JSON.stringify(first)).toContain('2026-01-02');
    older.rollback();
    expect(at()).toEqual(first);
  });

  test('copyBase() holds only the base, copy() all of it, and both are ordinary graphs', async () => {
    using g = await make();
    const saved = g.toNdjson();
    g.begin(set('review'));
    using base = g.copyBase();
    using all = g.copy();
    expect(base.toNdjson()).toEqual(saved);
    expect(all.query(T1)).toEqual([{ status: 'review', n: 2 }]);

    for (const copy of [base, all]) {
      copy.transaction((c) => c.query("INSERT (:Task {id: 'z'})"));
    }

    expect(g.query('MATCH (t:Task) RETURN count(t) AS c')).toEqual([{ c: 2 }]);
  });

  test('a light copy has no indexes and answers the same, also with an open transaction', async () => {
    using g = await make();
    g.base((base) => base.createIndex({ on: 'vertex', kind: 'hash', keys: ['status'] }));
    const guess = g.begin(set('review'));
    using light = g.copyBase({ light: true });
    using whole = g.copyBase();
    expect(light.toNdjson()).toEqual(whole.toNdjson());
    expect(light.vertexIndexes()).toEqual([]);
    expect(whole.vertexIndexes().sort()).toEqual(['id', 'status']);
    expect(light.query(T1)).toEqual(whole.query(T1));
    expect(g.query(T1)).toEqual([{ status: 'review', n: 2 }]);
    guess.rollback();
  });

  const node = (id: string, n: number) => ({
    type: 'node' as const,
    id,
    labels: ['Task'],
    properties: { id, status: 'new', n },
  });

  test('another base is prepared out of sight, and shown in one step', async () => {
    const graph = await make();
    using store = createStore(graph);
    const gone = graph.begin(set('gone'));
    const kept = graph.begin(set('kept'));
    let heard = 0;
    store.liveQuery(T1, { deps: null }).subscribe(() => {
      heard += 1;
    });
    const next = graph.nextBase();
    next.put([node('t1', 10)]);
    next.put([node('t3', 1)]);

    while (!next.sweep(1)) {
      expect(graph.query(T1)).toEqual([{ status: 'kept', n: 3 }]);
    }

    expect(heard).toBe(0);
    let before: number | undefined;
    next.swap({
      settles: [gone],
      beforeNotify: () => {
        before = heard;
      },
    });
    expect([before, heard, gone.open, kept.open]).toEqual([0, 1, false, true]);
    expect(graph.query(T1)).toEqual([{ status: 'kept', n: 11 }]);
    expect(graph.query('MATCH (t:Task) RETURN t.id AS id ORDER BY id')).toEqual([
      { id: 't1' },
      { id: 't3' },
    ]);
    next.free();
    next.free();
    kept.rollback();
    expect(graph.query(T1)).toEqual([{ status: 'new', n: 10 }]);
    expect(code(() => next.put([]))).toBe('E_INVALID_GRAPH_OP');
  });

  test('a base being prepared is dropped by an error, by another one, and by a write to the base', async () => {
    using g = await make();
    const first = g.nextBase();
    const second = g.nextBase();
    first.free(); // it is not the one being prepared, so this does nothing
    expect(code(() => first.put([]))).toBe('E_INVALID_GRAPH_OP');
    expect(code(() => first.sweep(1))).toBe('E_INVALID_GRAPH_OP');
    expect(code(() => first.swap())).toBe('E_INVALID_GRAPH_OP');
    second.put([node('t1', 1)]);
    expect(code(() => second.swap())).toBe('E_INVALID_GRAPH_OP'); // before the sweep
    expect(code(() => second.sweep(1))).toBe('E_INVALID_GRAPH_OP');
    const third = g.nextBase();
    g.base((base) => base.createIndex({ on: 'vertex', kind: 'range', keys: ['n'] }));
    expect(code(() => third.put([]))).toBe('E_INVALID_GRAPH_OP');
    const fourth = g.nextBase();
    g.base(() => {});
    g.begin(set('x'));
    fourth.put([]); // neither of these wrote to the base
    expect(g.query(T1)).toEqual([{ status: 'x', n: 2 }]);
  });

  test('blocks() gives the whole graph, a little at a time', async () => {
    using g = await make();
    g.base((base) => {
      base.put(Array.from({ length: 200 }, (_, i) => node(`p${i}`, i)));
      base.put(
        Array.from({ length: 200 }, (_, i) => ({
          type: 'edge' as const,
          id: `r${i}`,
          from: `p${i % 7}`,
          to: `p${i}`,
          labels: ['R'],
          properties: {},
        })),
      );
    });
    using copy = g.copyBase();
    const lines = (graph: RustGraph) =>
      new TextDecoder().decode(graph.toNdjson()).split('\n').sort();

    for (const [max, least] of [
      [1000, 10],
      [undefined, 2],
    ]) {
      const blocks = [...copy.blocks(max)];
      expect(blocks.length).toBeGreaterThanOrEqual(least as number);
      using back = createStackedGraph(await load());
      const next = back.nextBase({ keep: true });
      next.add(Uint8Array.from(Buffer.concat(blocks))); // several at once are fine too

      while (!next.sweep(1)) {
        // nothing else has to run here
      }

      next.swap();
      next.free();
      expect(lines(back)).toEqual(lines(copy));
    }

    using empty = createStackedGraph(await load());
    expect([...empty.blocks()].length).toBe(1);
  });

  test('half of a graph first, and the rest added to it out of sight', async () => {
    using whole = await make();
    whole.base((base) => {
      base.put([node('t3', 1), { type: 'node', id: 'x', labels: ['Log'], properties: {} }]);
      const edge = { type: 'edge' as const, labels: ['R'], properties: {} };
      base.put([
        { ...edge, id: 'in', from: 't1', to: 't3' },
        { ...edge, id: 'out', from: 't1', to: 'x' },
      ]);
    });
    using copy = whole.copyBase();
    const labels = ['Task'];
    using g = createStackedGraph(await load());
    const part = g.nextBase({ keep: true });
    [...copy.blocks(undefined, { labels })].forEach(part.add);
    part.swap();
    part.free();
    const all = 'MATCH (n) RETURN n.id AS id ORDER BY id';
    expect(g.query(all)).toEqual(whole.query('MATCH (n:Task) RETURN n.id AS id ORDER BY id'));
    expect(g.edgeCount).toBe(1);
    const next = g.nextBase({ keep: true });

    for (const block of copy.blocks(20, { labels, rest: true })) {
      next.add(block);
    }

    expect(g.edgeCount).toBe(1);
    next.swap();
    next.free();
    expect([g.query(all), g.edgeCount]).toEqual([whole.query(all), 2]);
    expect(code(() => next.add(new Uint8Array()))).toBe('E_INVALID_GRAPH_OP');
    // What it has already, and what is no block at all. Each drops what was prepared.
    const twice = g.nextBase({ keep: true });
    expect(code(() => [...copy.blocks()].forEach(twice.add))).toBe('E_INVALID_VALUE');
    const none = g.nextBase({ keep: true });
    expect(code(() => none.add(copy.toNdjson()))).toBe('E_INVALID_VALUE');
    expect(code(() => none.add(new Uint8Array()))).toBe('E_INVALID_GRAPH_OP');
  });

  test('elements are read by id, and put over older data as they were read', async () => {
    using g = await make();
    using old = g.copyBase();
    g.begin((tx) => tx.query("MATCH (t:Task {id: 't1'}) SET t.n = 99")); // a guess is not read
    const edge = {
      type: 'edge' as const,
      id: 'e',
      from: 't1',
      to: 't2',
      labels: ['R'],
      properties: { id: 'e' },
    };
    const relabeled = g.base((base) => {
      const text = 'a\n,"é"';
      base.put([edge, { type: 'node', id: 'x', labels: ['Log'], properties: { text } }]);

      return [
        base.merge({ type: 'node', id: 't1', properties: { n: 2 } }),
        base.merge({ type: 'node', id: 't1', labels: ['Done'] }),
        base.put({ type: 'node', id: 't2', labels: ['Task'], properties: { n: 3 } }),
      ];
    });
    expect(relabeled).toEqual([[], ['e'], []]);
    const ids = { nodes: ['x', 't1', 't2', 'none'], edges: ['e', 'none'] };
    const lines = g.base((base) => base.read(ids));
    expect(lines.filter((byte) => byte === 10).length).toBe(4);
    using now = g.copyBase();
    const all = (graph: RustGraph) =>
      new TextDecoder()
        .decode(graph.toNdjson())
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as { id: string })
        .sort((a, b) => (a.id < b.id ? -1 : 1));

    using part = createStackedGraph(await load());
    expect(code(() => part.base((base) => base.put(edge)))).toBe('E_MISSING_VERTEX');
    part.base((base) => {
      base.put(new Uint8Array());
      base.put([{ type: 'node', id: 't1', labels: [] }, edge], { skipDangling: true });
    });
    expect([part.vertexCount, part.edgeCount]).toEqual([1, 0]);
    part.base((base) => base.put(lines));
    expect(all(part)).toEqual(all(now));

    const next = part.nextBase({ keep: true, without: { ...ids, gone: [] } });
    [...old.blocks()].forEach(next.add);
    next.put(lines);
    next.swap();
    expect(all(part)).toEqual(all(now));
  });

  test('watch()', async () => {
    const g = await make();
    const status = 'MATCH (t:Task {id: $id}) RETURN t.status AS s';
    const params = (id: string) => ({ params: { id } });
    const [one, two] = ['t1', 't2'].map((id) => g.watch(status, params(id)));
    const traversal = g.watch("g.V('t2').values('status')", { lang: 'gremlin' });
    const now = (): (boolean | undefined)[] => [one, two, traversal].map((w) => w?.current);
    expect(now()).toEqual([true, true, true]);
    const guess = g.begin((tx) => tx.query("MATCH (t:Task {id: 't1'}) SET t.status = 'done'"));
    expect(now()).toEqual([false, true, true]);
    guess.rollback();
    expect(now()).toEqual([false, true, true]);
    expect(g.watch(status, params('t1'))?.current).toBe(true);
    two?.stop();
    expect(now()).toEqual([false, false, true]);
    expect(g.watch('MATCH (t:Task) WHERE t.due < CURRENT_DATE RETURN t.id')).toBeUndefined();
    expect(code(() => g.watch('MATCH (t:Task'))).toBe('E_INVALID_VALUE');
    // The next graph may get the memory of this one.
    g.free();
    traversal?.stop();
  });

  test('readsOnly()', async () => {
    using g = await make();
    expect([
      g.readsOnly('MATCH (t:Task {id: $id}) RETURN t', ['Task']),
      g.readsOnly('MATCH (t:Task), (n) RETURN n.id', ['Task']),
      g.readsOnly('MATCH (t:Task', ['Task']),
      g.readsOnly("g.V().hasLabel('Task').count()", ['Task'], 'gremlin'),
      g.readsOnly("g.V().hasLabel('Task').out().count()", ['Task'], 'gremlin'),
    ]).toEqual([true, false, false, true, false]);
  });

  test('writes by id refuse what they cannot store', async () => {
    using g = await make();
    const put = (properties: Record<string, unknown>) => () =>
      g.base((base) => base.put({ type: 'node', id: 'v', labels: ['V'], properties }));
    expect(code(put({ big: 1n }))).toBe('E_INVALID_VALUE');
    expect(code(put({ id: 'w' }))).toBe('E_INVALID_VALUE');
    expect(
      code(() =>
        g.base((base) =>
          base.put({ type: 'edge', id: 'e', from: 't1', to: 'nope', labels: ['R'] }),
        ),
      ),
    ).toBe('E_MISSING_VERTEX');
    expect(code(put({ list: [1, 2], flag: true, none: null }))).toBe('ok');
    expect(g.query('MATCH (v:V) RETURN v.id AS id, v.list AS `list`, v.none AS none')).toEqual([
      { id: 'v', list: [1, 2], none: null },
    ]);
  });

  test('a handle from another graph is refused before anything is written', async () => {
    using g = await make();
    using other = await make();
    const foreign = other.begin(set('x'));
    let ran = false;
    expect(
      code(() =>
        g.base(
          () => {
            ran = true;
          },
          { settles: [foreign] },
        ),
      ),
    ).toBe('E_INVALID_GRAPH_OP');
    expect(ran).toBe(false);
  });

  test('a store tells its subscribers once per operation, wherever it was called', async () => {
    const store = createStore(await make());
    const live = store.liveQuery<{ status: string; n: number }>(T1, {
      deps: ['Task', 'id', 'status', 'n'],
    });
    let fired = 0;
    live.subscribe(() => {
      fired += 1;
    });
    const shows = (times: number, status: string, n: number): void => {
      expect([fired, live.getSnapshot()]).toEqual([times, [{ status, n }]]);
    };
    const a = store.begin(set('review'));
    shows(1, 'review', 2);
    const b = store.graph.begin(set('done'));
    shows(2, 'done', 3);
    a.rollback();
    shows(3, 'done', 2);
    let c: OpenTransaction | undefined;
    store.mutate((g) => {
      c = (g as typeof store.graph).begin(set('x'));
      c.rollback();
    });
    shows(4, 'done', 2);
    store.base((base) => base.merge({ type: 'node', id: 't1', properties: { status: 'ok' } }), {
      settles: [b],
    });
    shows(5, 'ok', 1);
    // A failed begin showed its rows to anyone who read inside it, so it is announced too.
    expect(() =>
      store.begin((tx) => {
        set('boom')(tx);
        live.getSnapshot();

        throw new Error('app');
      }),
    ).toThrow('app');
    shows(6, 'ok', 1);
    store.free();
    expect(() => store.begin(set('x'))).toThrow();
  });

  test('base() with `notify: false` tells nobody until notify(), unless it fails', async () => {
    for (const [, make] of builds) {
      using store = createStore(createStackedGraph(await make()));
      let told = 0;
      const all = store.liveQuery('MATCH (n:T) RETURN n.id AS id ORDER BY n.id', { deps: null });
      all.subscribe(() => {
        told += 1;
      });
      const put = (id: string) =>
        store.base((g) => g.put({ type: 'node', id, labels: ['T'], properties: {} }), {
          notify: false,
        });
      put('a');
      put('b');
      expect([told, store.graph.vertexCount]).toEqual([0, 2]);
      store.graph.notify();
      expect([told, all.getSnapshot().length]).toEqual([1, 2]);

      // A guess is told as ever, and brings what was not told before it.
      put('c');
      store.begin((tx) => tx.query("INSERT (:T {id: 'd'})"));
      expect([told, all.getSnapshot().length]).toEqual([2, 4]);

      // One that fails has rerun the guess all the same.
      const before = store.version;
      const bad = () =>
        store.base(
          () => {
            throw new Error('no');
          },
          { notify: false },
        );
      expect(bad).toThrow('no');
      expect([store.version === before, told]).toEqual([false, 3]);
    }
  });

  test('a subscriber that throws does not lose the transaction, or keep others from hearing', async () => {
    using store = createStore(await make());
    const reported: unknown[] = [];
    const original = globalThis.reportError;
    globalThis.reportError = (error) => reported.push(error);

    try {
      let heard = 0;
      const live = store.liveQuery(T1, { deps: null });
      live.subscribe(() => {
        throw new Error('render');
      });
      live.subscribe(() => {
        heard += 1;
      });
      const a = store.begin((tx) => {
        tx.query("MATCH (t:Task {id: 't1'}) INSERT (t)-[:R {id: 'r'}]->(:Task {id: 'x'})");
      });
      expect(a.created).toEqual({ nodes: ['x'], edges: ['r'] });
      expect(a.attached).toEqual(['t1', 'x']);
      a.rollback();
      expect(heard).toBe(2);
      expect(reported.map(String)).toEqual(['Error: render', 'Error: render']);
    } finally {
      globalThis.reportError = original;
    }
  });

  test('an ordinary graph has no stack to use', async () => {
    const backend = await load();
    using g = graphFromNdjson(backend, SEED);
    expect('begin' in g).toBe(false);
    expect('begin' in createStore(g)).toBe(false);
  });
});
