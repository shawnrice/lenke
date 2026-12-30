// The store's live-query pool: identical standing queries share ONE recompute
// and ONE cached array; distinct ones don't; a fully-unsubscribed cell is
// evicted (so the pool never accumulates). A counting fake backend makes the
// sharing observable without a native artifact.
import { describe, expect, test } from 'bun:test';

import type { Backend, GraphHandle } from '../../backend.js';
import { attachGraph } from '../../graph.js';
import { createStore } from '../../store.js';

const rows = (cols: string[], data: unknown[][]): Uint8Array =>
  new TextEncoder().encode(JSON.stringify({ columns: cols, rows: data }));

/** A fake graph whose `version`/`epoch` we drive, counting query + gremlin runs. */
const fakeStore = () => {
  let version = 0;
  let answer: string | undefined;
  const counts = { query: 0, gremlin: 0, asked: 0, watched: 0 };
  const refuse = { now: false };
  const watched = new Set<number>();
  let affected: number[] = [];
  const backend: Backend = {
    abiVersion: 10,
    graphFromNdjson: () => 1,
    graphClone: () => 1,
    graphFree: () => {},
    vertexCount: () => 0,
    edgeCount: () => 0,
    version: () => version,
    epoch: () => version, // every dep's epoch tracks version → any dep fires on a bump
    createIndex: () => {},
    setConfig: () => true,
    createUniqueConstraint: () => {},
    createRequiredConstraint: () => {},
    createTypeConstraint: () => {},
    createEdgeUniqueConstraint: () => {},
    createEdgeRequiredConstraint: () => {},
    createEdgeTypeConstraint: () => {},
    createCardinalityConstraint: () => {},
    createValidator: () => {},
    createInvariant: () => {},
    dropVertexIndex: () => {},
    dropEdgeIndex: () => {},
    beginTransaction: () => {},
    commitTransaction: () => {},
    rollbackTransaction: () => {},
    stack: () => new Uint8Array(),
    nextBlocks: () => {},
    readsOnly: () => false,
    watch: (_, op) => {
      const { op: what, id } = JSON.parse(op) as { op: string; id: number };

      if (what === 'add') {
        counts.asked += 1;

        if (refuse.now) {
          return new TextEncoder().encode('{"id":null}');
        }

        counts.watched += 1;
        watched.add(counts.watched);
      } else if (what === 'remove') {
        watched.delete(id);
      }

      const ids = what === 'affected' ? affected.splice(0) : [];
      ids.forEach((gone) => watched.delete(gone));

      return new TextEncoder().encode(JSON.stringify({ id: counts.watched, ids }));
    },
    vertexIndexes: () => [],
    edgeIndexes: () => [],
    dumpSchema: () => [],
    mergeNdjson: () => ({
      nodesAdded: 0,
      edgesAdded: 0,
      nodesSkipped: [],
      edgesSkipped: [],
      phantomVertices: [],
    }),
    prepare: () => 1,
    preparedFree: () => {},
    preparedQueryArrow: () => new Uint8Array(),
    preparedQueryRows: () => rows(['n'], [[counts.query]]),
    // The COUNTERS live on the text forms, because that is what `graph.ts` calls (item 597); the
    // byte forms delegate so either entry point counts exactly once and these assertions keep
    // meaning "computed once, not per handle".
    queryJson: () => {
      counts.query += 1;

      return answer ?? JSON.stringify({ columns: ['n'], rows: [[counts.query]] });
    },
    queryRows: (h, q, p) => new TextEncoder().encode(backend.queryJson(h, q, p)),
    queryArrow: () => new Uint8Array(),
    queryArrowIpc: () => new Uint8Array(),
    gremlinText: () => {
      counts.gremlin += 1;

      return `[${counts.gremlin}]`;
    },
    gremlinJson: (h, q) => new TextEncoder().encode(backend.gremlinText(h, q)),
    algo: () => rows(['node', 'degree'], []),
    encodeNdjson: () => new Uint8Array(),
    encodeBlock: () => ({ bytes: new Uint8Array(), next: undefined }),
    serialize: () => new Uint8Array(),
    deserialize: (): GraphHandle => 1,
    lastWriteScope: () => ({ scopes: [], open: false }),
  };
  const store = createStore(attachGraph(backend, 1));

  return {
    store,
    counts,
    /** Something changed. It affects every watched query, or those given. */
    bump: (ids = [...watched]) => {
      version += 1;
      affected = ids;
    },
    watched,
    refuse,
    /** What every query gives from now on. */
    give: (columns: string[], data: unknown[][]) => {
      version += 1;
      affected = [...watched];
      answer = JSON.stringify({ columns, rows: data });
    },
  };
};

describe('store live-query pool', () => {
  test('a rerun keeps the array if the rows are the same, and only then', () => {
    const { store, give, counts } = fakeStore();
    const live = store.liveQuery('MATCH (a) RETURN a', { deps: null });
    const row = [1, null, { id: 'x', tags: ['a', 'b'] }];
    const abc = ['a', 'b', 'c'];
    give(abc, [row, [2, 'z', {}]]);
    let last = live.getSnapshot();
    give(abc, [row, [2, 'z', {}]]);
    expect(live.getSnapshot()).toBe(last);
    expect(counts.query).toBe(2);

    const others: [string[], unknown[][]][] = [
      [abc, [row]],
      [abc, [row, [2, 'z', {}], [3, 'z', {}]]],
      [abc, [[2, 'z', {}], row]],
      [abc, [row, [2, 'z', []]]],
      [abc, [row, [2, 'z', null]]],
      [abc, [row, ['2', 'z', null]]],
      [abc, [[1, null, { id: 'x', tags: ['a', 'c'] }]]],
      [abc, [[1, null, { id: 'x', tags: ['a'] }]]],
      [abc, [[1, null, { id: 'x', tags: ['a'], more: null }]]],
      [abc, [[1, null, { id: 'x', tags: ['a'], less: null }]]],
      [['a', 'b', 'd'], [[1, null, { id: 'x', tags: ['a'], less: null }]]],
      [['a', 'b', 'd'], [[1, null, { id: 'x', tags: ['a'] }]]],
      [['a', 'b', 'd'], [[1, null, { tags: ['a'], id: 'x' }]]],
      [abc, []],
    ];

    for (const [columns, data] of others) {
      give(columns, data);
      const now = live.getSnapshot();
      expect(now).not.toBe(last);
      const shown = data.map((cells) => cells.map((cell, i) => [columns[i], cell]));
      expect(JSON.stringify(now.map((r) => Object.entries(r)))).toBe(JSON.stringify(shown));
      last = now;
    }
  });

  test('a query that no change affects is not run again', () => {
    const { store, bump, counts } = fakeStore();
    const [a, b] = ['a', 'b'].map((x) => store.liveQuery(`MATCH (${x}) RETURN 1`, { deps: null }));
    a.subscribe(() => {});
    b.subscribe(() => {});
    const first = [a.getSnapshot(), b.getSnapshot()];
    expect(counts).toMatchObject({ query: 2, watched: 2 });
    bump([]);
    expect([a.getSnapshot(), b.getSnapshot()]).toEqual(first);
    expect(counts.query).toBe(2);
    bump([2]);
    expect(a.getSnapshot()).toBe(first[0]);
    expect(b.getSnapshot()).not.toBe(first[1]);
    expect(counts).toMatchObject({ query: 3, watched: 3 });
  });

  test('a query that cannot be watched is asked about less and less often', () => {
    const { store, bump, counts, refuse } = fakeStore();
    const live = store.liveQuery('MATCH (n) RETURN n', { deps: null });
    live.subscribe(() => {});
    refuse.now = true;
    const asked: number[] = [];

    for (let run = 1; run <= 200; run += 1) {
      const before = counts.asked;
      bump();
      live.getSnapshot();
      expect(counts.query).toBe(run);

      if (counts.asked > before) {
        asked.push(run);
      }
    }

    expect(asked).toEqual([1, 3, 7, 15, 31, 63, 127, 191]);
    refuse.now = false;

    while (counts.watched === 0) {
      bump();
      live.getSnapshot();
    }

    const runs = counts.query;
    bump([]);
    live.getSnapshot();
    expect(counts.query).toBe(runs);
  });

  test('a query is watched for as long as someone subscribes to it', () => {
    const { store, bump, counts, watched } = fakeStore();
    const live = store.liveQuery('MATCH (n) RETURN n', { deps: null });
    live.getSnapshot();
    expect(watched.size).toBe(0);
    const stops = [1, 2].map(() => live.subscribe(() => {}));
    bump();
    live.getSnapshot();
    expect(watched.size).toBe(1);
    stops[0]();
    stops[0](); // the second time says nothing about the other subscriber
    expect(watched.size).toBe(1);
    stops[1]();
    expect(watched.size).toBe(0);
    const before = counts.query;
    bump([]);
    live.getSnapshot();
    expect(counts.query).toBe(before + 1); // nobody said that nothing affects it
    const late = live.subscribe(() => {});
    bump([]);
    live.getSnapshot();
    store.free();
    late();
    expect(watched.size).toBe(1); // the graph is gone, and must not be asked for anything
  });

  test('identical live queries share one recompute and one cached array', () => {
    const { store, counts, bump } = fakeStore();
    const opts = { deps: ['Person'] };

    const a = store.liveQuery('MATCH (p:Person) RETURN p', opts);
    const b = store.liveQuery('MATCH (p:Person) RETURN p', opts);
    a.subscribe(() => {});
    b.subscribe(() => {});

    const ra = a.getSnapshot();
    const rb = b.getSnapshot();
    expect(rb).toBe(ra); // same array reference — one cached result, shared
    expect(counts.query).toBe(1); // computed once, not per handle

    bump();
    store.mutate(() => {}); // a version-moving mutation (notify happens via the store)
    const ra2 = a.getSnapshot();
    const rb2 = b.getSnapshot();
    expect(rb2).toBe(ra2);
    expect(counts.query).toBe(2); // recomputed once for both, not twice
  });

  test('distinct signatures do NOT share (text / params / kind / null-vs-empty deps)', () => {
    const { store, counts } = fakeStore();

    store.liveQuery('MATCH (a) RETURN a', { deps: null }).getSnapshot();
    store.liveQuery('MATCH (b) RETURN b', { deps: null }).getSnapshot(); // different text
    store.liveQuery('MATCH (a) RETURN a', { deps: null, params: { x: 1 } }).getSnapshot(); // params
    store.liveQuery('MATCH (a) RETURN a', { deps: [] }).getSnapshot(); // [] ≠ null
    expect(counts.query).toBe(4); // four distinct cells → four computes

    store.liveGremlin('g.V()', { deps: null }).getSnapshot(); // different kind, different runner
    expect(counts.gremlin).toBe(1);
  });

  test('deps are a set — declaration order does not defeat sharing', () => {
    const { store, counts } = fakeStore();

    const a = store.liveQuery('MATCH (p:Person) RETURN p', { deps: ['Person', 'name'] });
    const b = store.liveQuery('MATCH (p:Person) RETURN p', { deps: ['name', 'Person'] });
    a.subscribe(() => {});
    b.subscribe(() => {});

    expect(b.getSnapshot()).toBe(a.getSnapshot());
    expect(counts.query).toBe(1); // shared despite reversed deps order
  });

  test('a fully-unsubscribed cell is evicted (a fresh identical query re-primes)', () => {
    const { store, counts } = fakeStore();
    const q = () => store.liveQuery('MATCH (p:Person) RETURN p', { deps: ['Person'] });

    const a = q();
    const stopA = a.subscribe(() => {});
    const b = q();
    const stopB = b.subscribe(() => {});
    a.getSnapshot();
    b.getSnapshot();
    expect(counts.query).toBe(1); // shared

    stopA();
    stopB(); // refs → 0 → cell evicted from the pool

    // A new identical handle gets a FRESH cell — it primes (recomputes) even
    // though the version never moved. Proof the old cell didn't linger.
    q().getSnapshot();
    expect(counts.query).toBe(2);
  });

  test('the same callback on two live queries is two independent registrations', () => {
    const { store, bump } = fakeStore();
    let calls = 0;
    const cb = (): void => {
      calls += 1;
    };

    // One `onChange` reference wired to two DISTINCT live queries.
    const a = store.liveQuery('MATCH (p:Person) RETURN p', { deps: ['Person'] });
    const b = store.liveQuery('MATCH (t:Team) RETURN t', { deps: ['Team'] });
    const stopA = a.subscribe(cb);
    b.subscribe(cb);

    store.mutate(() => bump());
    expect(calls).toBe(2); // both registrations fire (was 1: identity-collapsed)

    // Dropping A must not delete B's registration of the same callback.
    calls = 0;
    stopA();
    store.mutate(() => bump());
    expect(calls).toBe(1); // B still fires (was 0: the survivor was silently killed)
  });
});
