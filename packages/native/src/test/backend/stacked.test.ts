// The stacked-transaction surface over both builds. The engine's own rules are fuzzed in Rust
// (crates/lenke-engine/src/stack/tests.rs); this covers what the TypeScript layer adds: handles, callbacks that throw or
// return promises, joining `transaction()` inside `base`, copies, and telling a store's subscribers.
// Run: bun test packages/native/src/test/backend/stacked.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { createWasmEngineBackend } from '../../backend-wasm-engine.js';
import type { Backend } from '../../backend.js';
import { graphFromNdjson } from '../../graph.js';
import { createStackedGraph, type OpenTransaction, type StackedTx } from '../../stacked.js';
import { createStore } from '../../store.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const CRATE = '../../../../../crates/lenke-engine';
const LIB = new URL(`${CRATE}/target/release/liblenke_engine.${LIB_EXT}`, import.meta.url).pathname;
const WASM = new URL(
  `${CRATE}/target-wasm/wasm32-unknown-unknown/release/lenke_engine.wasm`,
  import.meta.url,
).pathname;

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
    const at = () => g.query("MATCH (t:Task {id: 't2'}) RETURN t.at AS at");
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
    expect(g.query('MATCH (v:V) RETURN v.id AS id, v.list AS list, v.none AS none')).toEqual([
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
