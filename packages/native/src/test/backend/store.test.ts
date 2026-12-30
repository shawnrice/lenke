// Proves the reactive store satisfies the useSyncExternalStore contract:
// getSnapshot is referentially stable until a *relevant* mutation, version-gated
// caching works, finer (per-token) invalidation skips unaffected queries, and
// subscribers fire on mutate. Run: bun test packages/native/src/test/backend/store.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson } from '../../graph.js';
import { createStore, inferDeps } from '../../store.js';

// Host-specific shared-library extension (macOS `.dylib`, Linux `.so`, Windows
// `.dll`); `build:rust` emits the one for this platform.
const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;

// Built by `bun run build:rust`, not the test — skip cleanly when it's absent.
const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(`[store.test] skipping: ${LIB} not found — run \`bun run build:rust\` first.`);
}

const suite = hasLib ? describe : describe.skip;

const NDJSON = [
  '{"type":"node","id":"a","labels":["P"],"properties":{"name":"marko","age":29}}',
  '{"type":"node","id":"b","labels":["P"],"properties":{"name":"vadas","age":27}}',
].join('\n');

const newStore = () => {
  const backend = createFfiEngineBackend(LIB);
  const g = graphFromNdjson(backend, new TextEncoder().encode(NDJSON));

  return createStore(g);
};

suite('@lenke/native reactive store', () => {
  test('store.free() releases the graph imperatively and is idempotent', () => {
    const store = newStore();
    const live = store.liveQuery('MATCH (n:P) RETURN n.name', { deps: null });
    const before = live.getSnapshot();
    expect(before.length).toBe(2);

    store.free();

    // The native handle is released: a mutate now throws a coded error.
    expect(() => store.mutate((g) => g.query("INSERT (:P {name: 'zoe'})"))).toThrow();
    // A still-mounted live query is severed — its snapshot stays on the last value
    // (stable reference, safe for useSyncExternalStore) instead of hitting the freed graph.
    expect(live.getSnapshot()).toBe(before);
    // Idempotent — a second free (and the dispose symbol) are no-ops.
    expect(() => store.free()).not.toThrow();
    expect(() => store[Symbol.dispose]()).not.toThrow();
  });

  test('getSnapshot is referentially stable with no mutation', () => {
    const store = newStore();
    const names = store.liveQuery('MATCH (n:P) RETURN n.name ORDER BY n.name', { deps: null });
    const s1 = names.getSnapshot();
    const s2 = names.getSnapshot();
    expect(s1).toBe(s2); // same reference → React won't loop
    expect(s1).toEqual([{ 'n.name': 'marko' }, { 'n.name': 'vadas' }]);
    store.graph.free();
  });

  test('mutate bumps version, notifies, and changes the snapshot', () => {
    const store = newStore();
    const ages = store.liveQuery('MATCH (n:P) RETURN n.age ORDER BY n.age', { deps: ['P', 'age'] });
    const before = ages.getSnapshot();
    const v0 = store.version;

    let fired = 0;
    const unsub = ages.subscribe(() => {
      fired += 1;
    });
    store.mutate((g) => g.query("MATCH (n:P) WHERE n.name = 'marko' SET n.age = 99"));

    expect(store.version).toBeGreaterThan(v0);
    expect(fired).toBe(1);
    const after = ages.getSnapshot();
    expect(after).not.toBe(before); // an `age` dep moved → new snapshot
    expect(after).toEqual([{ 'n.age': 27 }, { 'n.age': 99 }]);
    unsub();
    store.graph.free();
  });

  test('finer invalidation: an unaffected query keeps its snapshot reference', () => {
    const store = newStore();
    const names = store.liveQuery('MATCH (n:P) RETURN n.name ORDER BY n.name', {
      deps: ['P', 'name'],
    });
    const before = names.getSnapshot();

    // mutate only `age` — the names query depends on P + name, not age
    store.mutate((g) => g.query("MATCH (n:P) WHERE n.name = 'marko' SET n.age = 99"));

    const after = names.getSnapshot();
    expect(after).toBe(before); // version moved, but our deps didn't → same ref
    store.graph.free();
  });

  test('null deps follow any mutation, and rows that come out the same keep their array', () => {
    const store = newStore();
    const all = store.liveQuery('MATCH (n:P) RETURN n.name ORDER BY n.name', { deps: null });
    const before = all.getSnapshot();
    store.mutate((g) => g.query("MATCH (n:P) WHERE n.name = 'marko' SET n.age = 99"));
    expect(all.getSnapshot()).toBe(before); // the names are unchanged
    store.mutate((g) => g.query("MATCH (n:P) WHERE n.name = 'marko' SET n.name = 'mark'"));
    const after = all.getSnapshot();
    expect(after).not.toBe(before);
    expect(after.length).toBe(before.length);
    expect(after).not.toEqual(before);
    store.graph.free();
  });

  test('[] deps depend on nothing → computed once, never recomputed', () => {
    const store = newStore();
    const constants = store.liveQuery('MATCH (n:P) RETURN n.name ORDER BY n.name', { deps: [] });
    const before = constants.getSnapshot();

    // Even a mutation this query WOULD reflect leaves the snapshot untouched:
    // `[]` is a promise that it depends on nothing, so it never re-runs.
    store.mutate((g) => g.query("INSERT (:P {name: 'zoe'})"));

    expect(constants.getSnapshot()).toBe(before); // same reference — never recomputed
    store.graph.free();
  });

  test('liveGremlin recomputes values under the same deps gating', () => {
    const store = newStore();
    const count = store.liveGremlin('g.V().count()', { deps: ['P'] });
    expect(count.getSnapshot()).toEqual([2]); // marko, vadas
    const stable = count.getSnapshot();
    expect(count.getSnapshot()).toBe(stable); // referentially stable between reads

    // A `P` epoch move recomputes; the values (not rows) reflect it.
    store.mutate((g) => g.query("INSERT (:P {name: 'zoe'})"));
    expect(count.getSnapshot()).toEqual([3]);
    store.graph.free();
  });

  test('a read-only mutate() call does not notify', () => {
    const store = newStore();
    const q = store.liveQuery('MATCH (n:P) RETURN n.name', { deps: null });
    let fired = 0;
    q.subscribe(() => {
      fired += 1;
    });
    const v0 = store.version;
    store.mutate((g) => g.query('MATCH (n:P) RETURN n.name')); // read-only
    expect(store.version).toBe(v0);
    expect(fired).toBe(0);
    store.graph.free();
  });

  test('inferDeps extracts labels and property keys', () => {
    expect(
      inferDeps('MATCH (a:Person)-[:KNOWS]->(b) WHERE a.age > 30 RETURN a.name').sort(),
    ).toEqual(['KNOWS', 'Person', 'age', 'name']);
  });

  test('a live query made invalid by a mutation re-throws on every read, never serves stale', () => {
    using store = newStore();
    // Empty until an :N node exists, so the first read is a clean []. A later insert of
    // non-numeric data makes the CAST throw at exec time.
    const q = store.liveQuery('MATCH (n:N) RETURN CAST(n.x AS INTEGER) AS v', { deps: null });
    expect(q.getSnapshot()).toEqual([]);

    store.mutate((g) => g.query("INSERT (:N {x: 'notanumber'})"));

    // The recompute throws — and CRUCIALLY it throws AGAIN on the next same-version read,
    // rather than silently returning the stale [] (the bookkeeping must not advance past a
    // failed run()).
    expect(() => q.getSnapshot()).toThrow();
    expect(() => q.getSnapshot()).toThrow();
  });

  // Item 2740: an edge-property SET moved neither the version nor the key's epoch, so BOTH a `deps: null` live
  // query and one declaring the key kept serving the old rows after it.
  test('an edge-property SET recomputes live queries over that property', () => {
    const backend = createFfiEngineBackend(LIB);
    const g = graphFromNdjson(
      backend,
      new TextEncoder().encode(
        [
          '{"type":"node","id":"a","labels":["P"],"properties":{}}',
          '{"type":"node","id":"b","labels":["P"],"properties":{}}',
          '{"type":"edge","id":"e1","labels":["E"],"from":"a","to":"b","properties":{"w":1}}',
        ].join('\n'),
      ),
    );
    const store = createStore(g);
    const text = 'MATCH ()-[e:E]->() RETURN e.w AS w';
    const all = store.liveQuery(text, { deps: null });
    const byKey = store.liveQuery(text, { deps: ['w'] });
    const unrelated = store.liveQuery(text, { deps: ['name'] });
    expect(all.getSnapshot()).toEqual([{ w: 1 }]);
    expect(byKey.getSnapshot()).toEqual([{ w: 1 }]);
    const pinned = unrelated.getSnapshot();
    const v0 = store.version;
    store.mutate((graph) => graph.query('MATCH ()-[e:E]->() SET e.w = 2'));
    expect(store.version).not.toBe(v0);
    expect(all.getSnapshot()).toEqual([{ w: 2 }]);
    expect(byKey.getSnapshot()).toEqual([{ w: 2 }]);
    // A key the query did not declare is not this write's: that cell keeps its reference (the deps contract).
    expect(unrelated.getSnapshot()).toBe(pinned);
  });

  // Item 3749. A rollback puts `version` back, and a different write used to land on the number the transaction had
  // used, so a result read inside the transaction was served for the new data.
  test('a live query is not stale after a rollback and a different write', () => {
    const store = newStore();
    const names = 'MATCH (n:P) RETURN n.name AS v ORDER BY v';
    const lives = [null, ['P', 'name', 'age']].map((deps) => store.liveQuery(names, { deps }));
    let fired = 0;
    lives[0].subscribe(() => {
      fired += 1;
    });

    store.graph.beginTransaction();
    store.mutate((g) => g.query("MATCH (n:P {name: 'marko'}) SET n.name = 'inside'"));
    lives.forEach((l) => expect(l.getSnapshot()).toEqual([{ v: 'inside' }, { v: 'vadas' }]));
    const { version } = store;
    fired = 0;
    // The rollback and the write are one mutation: the version must differ from the one before it.
    store.mutate((g) => {
      g.rollbackTransaction();
      g.query("MATCH (n:P {name: 'vadas'}) SET n.name = 'after'");
    });
    expect(store.version).toBeGreaterThan(version);
    expect(fired).toBe(1);
    lives.forEach((l) => expect(l.getSnapshot()).toEqual([{ v: 'after' }, { v: 'marko' }]));
  });

  // The declared-deps gate must not add its epochs up: a rollback lowers one, and a later write can raise another by
  // the same amount. The gap decides which amount, so several are tried.
  test('a rollback cannot make two different dependency states look the same', () => {
    for (let gap = 0; gap < 12; gap += 1) {
      const store = newStore();
      const set = (k: string, v: number) =>
        store.graph.query(`MATCH (n:P {name: 'marko'}) SET n.${k} = ${v}`);
      set('y', 0);

      for (let i = 0; i < gap; i += 1) {
        set('z', i + 1);
      }

      set('x', 0);

      const live = store.liveQuery("MATCH (n:P {name: 'marko'}) RETURN n.x AS x, n.y AS y", {
        deps: ['x', 'y'],
      });
      store.graph.beginTransaction();
      set('y', 1);
      expect(live.getSnapshot()).toEqual([{ x: 0, y: 1 }]);
      store.graph.rollbackTransaction();
      set('x', 1);
      expect(live.getSnapshot()).toEqual([{ x: 1, y: 0 }]);
      store.free();
    }
  });

  test('a rollback with nothing after it returns to the earlier rows and wakes nobody', () => {
    const store = newStore();
    const live = store.liveQuery('MATCH (n:P) RETURN count(*) AS c', { deps: ['P'] });
    let fired = 0;
    live.subscribe(() => {
      fired += 1;
    });
    const rows = live.getSnapshot();
    expect(() =>
      store.mutate((g) =>
        g.transaction(() => {
          g.query('INSERT (:P)');

          throw new Error('undo');
        }),
      ),
    ).toThrow('undo');
    store.mutate(() => undefined);
    expect(fired).toBe(0);
    expect(live.getSnapshot()).toBe(rows);
  });
});
