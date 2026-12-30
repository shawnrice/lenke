// Live queries on a real engine, under random writes of every kind. The store does not rerun a query that a change cannot
// affect, so each answer is compared with that of a fresh run: between writes, and inside transactions that may be undone.
// Run: bun test packages/native/src/test/backend/live-random.test.ts
// LENKE_LIVE_SEEDS is how many to run and LENKE_LIVE_FROM the first, so FROM=7 SEEDS=1 replays seed 7.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson, type RustGraph } from '../../graph.js';
import {
  createStackedGraph,
  type ElementData,
  type OpenTransaction,
  type StackedGraph,
} from '../../stacked.js';
import { createStore, inferDeps, type LiveQuery, type Store } from '../../store.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXTENSIONS[process.platform] ?? 'so'}`,
  import.meta.url,
).pathname;
const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(`[live queries] skipping: ${LIB} not found — run \`bun run build:rust\` first.`);
}

const NODES = 12;

const QUERIES = [
  'MATCH (a:A {id: $id}) RETURN a',
  'MATCH (a:A {id: $id}) RETURN a.id AS id, a.k AS k, labels(a) AS l',
  'MATCH (a:A {id: $id})-[e:R]->(b) RETURN b.id AS id, b.k AS k, e',
  'MATCH (b:B)-[:R]->(a:A {id: $id}) WHERE b.k <> 1 RETURN b.id AS id',
  'MATCH (a {id: $id})-[:R]->(b)-[:S]->(c) RETURN b.id AS b, c.id AS c, c.k AS k',
  'MATCH (a:A {id: $id}) OPTIONAL MATCH (a)-[:S]->(b:B) RETURN a.id AS a, b.id AS b, b.k AS k',
  'MATCH (a:A) WHERE a.k = 2 RETURN a.id AS id, COUNT { (a)-[:R]->(:B) } AS n',
  'MATCH (a:A) WHERE a.k >= 1 AND NOT EXISTS { (a)<-[:S]-() } RETURN a.id AS id',
  'MATCH (a:A) RETURN a.k AS k, count(*) AS n GROUP BY a.k',
  'MATCH (a:A)-[e:R]-(b:B) RETURN sum(e.w) AS w, count(*) AS n',
  'MATCH (b:B) RETURN b.id AS id, b.k AS k ORDER BY b.k DESC, b.id LIMIT 3',
  'MATCH (a:A {id: $id}) RETURN a.id AS id UNION ALL MATCH (c:C) RETURN c.id AS id',
  'MATCH (a:A {id: $id}), (b:B) WHERE a.k = b.k RETURN b.id AS id',
  'MATCH (a:A {id: $id})-[:R]->{1,3}(b) RETURN count(*) AS n',
  'MATCH (a:A) WHERE a.k > $k RETURN a.id AS id',
];
const TRAVERSALS = [
  "g.V('$id')",
  "g.V('$id').out('R').values('k')",
  "g.V('$id').outE()",
  "g.V().hasLabel('A').has('k', 2).in('S').values('id')",
  "g.V().hasLabel('B').count()",
  "g.V('$id').both().dedup().values('id')",
];

/** Rows as a set: without an order asked for, they come in any. */
const asSet = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(row)).sort();

type Watched = { text: string; live: LiveQuery<unknown>; fresh: () => unknown[]; stop: () => void };

class Session {
  private state: number;
  readonly graph: RustGraph | StackedGraph;
  readonly stores: Store[];
  watched: Watched[] = [];
  open: OpenTransaction[] = [];
  readonly counts: Map<string, number>;
  readonly trail: string[] = [];
  /** Not thrown where it is found, because a callback of the graph would undo its writes and go on. */
  wrong: object[] = [];

  constructor(seed: number, counts: Map<string, number>) {
    this.state = Math.imul(seed + 1, 2654435761) >>> 0 || 1;
    this.counts = counts;
    const backend = createFfiEngineBackend(LIB);
    const lines = Array.from({ length: NODES }, (_, i) => JSON.stringify(this.node(i)));
    const start = `${lines.join('\n')}\n`;
    this.graph =
      seed % 2 === 0 ? createStackedGraph(backend, start) : graphFromNdjson(backend, start);
    const { watch } = this.graph;
    this.graph.watch = (...args) => {
      const w = watch(...args);
      const count = (what: string): void => this.count(what);

      return (
        w && {
          get current() {
            count(w.current ? 'skipped' : 'affected');

            return w.current;
          },
          stop: w.stop,
        }
      );
    };
    // Two stores over one graph must not take each other's news.
    this.stores = [createStore(this.graph), createStore(this.graph)];
  }

  below(n: number): number {
    this.state ^= this.state << 13;
    this.state ^= this.state >>> 17;
    this.state ^= this.state << 5;
    this.state >>>= 0;

    return Math.floor((this.state / 2 ** 32) * n);
  }

  pick<T>(from: readonly T[]): T {
    return from[this.below(from.length)];
  }

  count(what: string): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1);
  }

  id(): string {
    return `n${this.below(NODES)}`;
  }

  node(i = this.below(NODES)): ElementData {
    const labels = this.pick([['A'], ['A'], ['B'], ['A', 'B'], ['C'], []]);

    return { type: 'node', id: `n${i}`, labels, properties: { id: `n${i}`, k: this.below(4) } };
  }

  edge(): ElementData {
    const labels = this.pick([['R'], ['S'], ['R', 'S']]);
    const id = `e${this.below(20)}`;

    return {
      type: 'edge',
      id,
      from: this.id(),
      to: this.id(),
      labels,
      properties: { id, w: this.below(5) },
    };
  }

  watch(): void {
    const store = this.pick(this.stores);
    const gremlin = this.below(4) === 0;
    const text = gremlin ? this.pick(TRAVERSALS).replace('$id', this.id()) : this.pick(QUERIES);
    const deps = this.below(2) === 0 ? null : inferDeps(text);
    const params = {
      ...(text.includes('$id') ? { id: this.id() } : {}),
      ...(text.includes('$k') ? { k: this.below(3) } : {}),
    };
    const whole = /RETURN a$|, e$|labels|^g\./.test(text); // what is read of an element is not in the text
    const live: LiveQuery<unknown> = gremlin
      ? store.liveGremlin(text, { deps: null })
      : store.liveQuery(text, { deps: whole ? null : deps, params });
    const fresh = (): unknown[] =>
      gremlin ? this.graph.gremlin(text) : this.graph.query(text, params);

    if (this.below(2) === 0) {
      live.getSnapshot(); // React reads before it subscribes
    }

    this.watched.push({ text, live, fresh, stop: live.subscribe(() => {}) });
  }

  /** Each live query gives what its text gives now. Sometimes only a few are read, as by a tab that is slow. */
  check(all = this.below(3) > 0): void {
    for (const w of this.watched) {
      if (all || this.below(3) === 0) {
        const now = asSet(w.live.getSnapshot());
        const right = asSet(w.fresh());

        if (!Bun.deepEquals(now, right)) {
          this.wrong.push({ text: w.text, now, right, trail: [...this.trail] });
        }
      }
    }
  }

  text(): string {
    const [a, b, k] = [this.id(), this.id(), this.below(4)];
    const label = this.pick(['A', 'B', 'C']);

    return this.pick([
      `INSERT (:${label} {id: '${a}', k: ${k}})`,
      `MATCH (a {id: '${a}'}) SET a.k = ${k}`,
      `MATCH (a {id: '${a}'}) SET a.k = ${k}`,
      `MATCH (a {id: '${a}'}) REMOVE a.k`,
      `MATCH (a {id: '${a}'}) SET a:${label}`,
      `MATCH (a {id: '${a}'}) REMOVE a:${label}`,
      `MATCH (a {id: '${a}'}) DETACH DELETE a`,
      `MATCH (a {id: '${a}'}), (b {id: '${b}'}) INSERT (a)-[:${this.pick(['R', 'S'])} {w: ${k}}]->(b)`,
      `MATCH (a {id: '${a}'})-[e]->() SET e.w = ${k}`,
      `MATCH (a {id: '${a}'})-[e]->() DELETE e`,
    ]);
  }

  /** Several writes to a graph that takes them, with a look in between now and then. */
  writes(graph: RustGraph): void {
    for (let n = 1 + this.below(3); n > 0; n -= 1) {
      switch (this.below(8)) {
        case 0:
          this.trail.push('  merge');
          graph.mergeNdjson(
            new TextEncoder().encode(
              [this.node(), this.edge()].map((e) => JSON.stringify(e)).join('\n'),
            ),
          );
          break;
        case 1:
          this.trail.push('  gremlin drop');
          graph.gremlin(`g.V('${this.id()}').drop()`);
          break;
        case 2:
          this.trail.push('  gremlin property');
          graph.gremlin(`g.V('${this.id()}').property('k', ${this.below(4)})`);
          break;
        default: {
          const text = this.text();
          this.trail.push(`  ${text}`);
          graph.query(text);
        }
      }

      if (this.below(3) === 0) {
        this.count('looked inside');
        this.trail.push('  look');
        this.check();
      }
    }
  }

  writePlain(graph: RustGraph): void {
    switch (this.below(5)) {
      case 0:
        this.trail.push('transaction, undone');
        graph.beginTransaction();
        this.writes(graph);
        graph.rollbackTransaction();
        break;
      case 1:
        this.trail.push('transaction');
        graph.transaction((g) => this.writes(g));
        break;
      case 2:
        this.trail.push('mutate');
        this.stores[0].mutate((g) => this.writes(g));
        break;
      case 3:
        this.trail.push('index');
        graph.createIndex({ on: 'vertex', kind: this.pick(['hash', 'range']), keys: ['k'] });
        break;
      default:
        this.trail.push('write');
        this.writes(graph);
    }
  }

  writeStacked(graph: StackedGraph): void {
    const kind = this.below(10);

    try {
      if (kind < 3) {
        this.trail.push('begin');
        this.open.push(
          graph.begin((tx) => {
            for (let n = 1 + this.below(2); n > 0; n -= 1) {
              const text = this.text();
              this.trail.push(`  ${text}`);
              tx.query(text);
            }

            if (this.below(4) === 0) {
              throw new Error('undone');
            }
          }),
        );
      } else if (kind === 3) {
        this.trail.push('rollback');
        this.open.splice(this.below(this.open.length || 1), 1)[0]?.rollback();
      } else if (kind === 4) {
        this.trail.push('replaced');
        const next = graph.nextBase();
        next.put(Array.from({ length: NODES }, () => this.node()));
        next.put(
          Array.from({ length: 8 }, () => this.edge()),
          { skipDangling: true },
        );

        while (!next.sweep(3)) {
          this.count('swept');
        }

        next.swap();
        next.free();
      } else {
        const settles = this.open.splice(0, this.below(2));
        this.trail.push('base');
        graph.base(
          (base) => {
            if (this.below(2) === 0) {
              const elements = [this.node(), this.edge(), this.edge()];
              this.trail.push(`  put ${JSON.stringify(elements)}`);
              base.put(elements, { skipDangling: true });
              const { id } = this.edge();
              base.merge([{ type: 'node', id: this.id(), labels: this.pick([['A'], ['C']]) }]);
              base.delete({ type: 'edge', id });
            } else {
              this.writes(base);
            }

            if (this.below(5) === 0) {
              throw new Error('undone');
            }
          },
          { settles },
        );
      }
    } catch {
      this.count('failed or undone');
    }
  }

  step(): void {
    if (this.watched.length < 12 && this.below(3) === 0) {
      this.watch();
    } else if (this.below(8) === 0) {
      this.watched.splice(this.below(this.watched.length || 1), 1)[0]?.stop();
    }

    if ('base' in this.graph) {
      this.writeStacked(this.graph);
    } else {
      try {
        this.writePlain(this.graph);
      } catch {
        this.count('failed or undone');
      }
    }

    this.check();
    expect(this.wrong).toEqual([]);
  }
}

(hasLib ? describe : describe.skip)('live queries on a real engine', () => {
  test('a query first read in a transaction is read again when that is undone', () => {
    const node = JSON.stringify({ type: 'node', id: 'a', labels: ['A'], properties: { k: 1 } });
    using store = createStore(graphFromNdjson(createFfiEngineBackend(LIB), node));
    const read = (text: string): (() => unknown[]) => {
      const live = store.liveQuery(text, { deps: null });
      live.subscribe(() => {});

      return live.getSnapshot;
    };
    const other = read('MATCH (b:B) RETURN count(*) AS n');
    other();
    store.graph.query('INSERT (:B)');
    other(); // so the version from before the transaction has been compared
    store.graph.beginTransaction();
    store.graph.query('MATCH (a:A) SET a.k = 2');
    const k = read('MATCH (a:A) RETURN a.k AS k');
    expect(k()).toEqual([{ k: 2 }]);
    store.graph.rollbackTransaction();
    expect(k()).toEqual([{ k: 1 }]);
  });

  test('give what a fresh run gives, after any change', () => {
    const { LENKE_LIVE_FROM: from, LENKE_LIVE_SEEDS: many } = process.env;
    const counts = new Map<string, number>();
    const seeds = Number(many ?? 150);

    for (let seed = Number(from ?? 0); seed < Number(from ?? 0) + seeds; seed += 1) {
      const session = new Session(seed, counts);
      session.trail.push(`seed ${seed}`);

      for (let i = 0; i < 40; i += 1) {
        session.step();
      }

      session.graph.free();
    }

    if (many) {
      console.log(Object.fromEntries(counts));
    }

    for (const what of ['skipped', 'affected', 'looked inside', 'failed or undone']) {
      expect([what, (counts.get(what) ?? 0) >= seeds]).toEqual([what, true]);
    }
  }, 120_000);
});
