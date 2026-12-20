// Randomized differential for the in-engine graph ALGORITHMS: the same random
// graph into both engines, the same config, byte-identical JSON out.
//
// `algo-conformance.test.ts` covers the algorithms against hand-picked fixtures.
// That leaves the shapes nobody thinks to write down — self-loops, parallel
// edges, isolated vertices, several components, and weights that are zero,
// negative, huge or absent — which is where traversal code actually breaks. This
// generates them.
//
// It earned its keep immediately: a negative `weightProperty` made `shortestPath`
// spin forever on BOTH engines (Dijkstra's non-negative precondition was
// documented and unenforced), and a negative self-loop — one node, one edge —
// was enough. Both engines now reject it; see the `shortestPath rejects negative
// weights` tests.
//
// Errors count as results: an engine that faults must fault on the other too,
// with the same code.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import {
  betweenness,
  closeness,
  connectedComponents,
  degree,
  Graph,
  labelPropagation,
  neighborAggregate,
  pagerank,
  peerPressure,
  shortestPath,
  type AlgorithmConfig,
} from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson } from '../../graph.js';

const LIB = new URL(
  '../../../../../crates/lenke-engine/target/release/liblenke_engine.so',
  import.meta.url,
).pathname;
const hasLib = existsSync(LIB);
const suite = hasLib ? describe : describe.skip;
const ffi = hasLib ? createFfiEngineBackend(LIB) : null;

const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;

  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

// Distinct `FUZZ_SEED`s must explore DISJOINT cases. `SEED + i` did not: seeds 1
// and 2 differ in one case out of four hundred, so running eight seeds was ~1.02x
// the coverage of running one, not 8x. Multiplying by a large odd constant gives
// each base seed its own region while keeping a reported seed reproducible.
const caseSeed = (base: number, i: number): number => base * 1_000_003 + i;
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
const int = (r: () => number, n: number): number => Math.floor(r() * n);

const ETYPES = ['KNOWS', 'CREATED', 'LIKES'];
const WEIGHTS = ['1', '0', '-1', '2.5', '0.1', '-0.5', '1e10', 'null'];

/**
 * A graph built to break traversal code: self-loops, parallel edges, isolated
 * vertices, several components, a hub, and a chain — plus weights that are zero,
 * negative, fractional, huge, null and absent.
 */
const randomGraph = (r: () => number): { ndjson: string; ids: string[] } => {
  const n = 3 + int(r, 14);
  const ids = Array.from({ length: n }, (_, i) => `v${i}`);
  const lines = ids.map((id, i) => {
    const props: string[] = [`idx: ${i}`];

    if (r() < 0.7) {
      props.push(`vec: [1, 2]`);
      props.push(`seed: ${pick(r, ['1', '2', 'null', '"a"'])}`);
    }

    return `{"type":"node","id":"${id}","labels":["${pick(r, ['P', 'Q'])}"],"properties":{${props
      .join(', ')
      .replace(/(\w+):/g, '"$1":')}}}`;
  });

  const edges: string[] = [];
  const addEdge = (a: string, b: string): void => {
    const w = pick(r, WEIGHTS);
    const props = r() < 0.85 ? `,"properties":{"w":${w}}` : '';
    // Sometimes a SECOND label, drawn from the same set the `edgeLabel` configs pick
    // from — so a config asking for `LIKES` really can hit an edge whose PRIMARY type is
    // `KNOWS`. That is the exact shape of a fixed bug: the native algorithms filtered
    // `edgeLabel` against an edge's primary type only, while queries and the TS engine
    // consult the whole set, so one edge was visible to a query and invisible to
    // `degree()`. Nothing here could generate a multi-label edge, so the generative side
    // could not have caught it — the conformance suite got a hand-written fixture at the
    // time, and this closes the gap behind it.
    const primary = pick(r, ETYPES);
    const labels =
      r() < 0.25
        ? `["${primary}","${pick(
            r,
            ETYPES.filter((t) => t !== primary),
          )}"]`
        : `["${primary}"]`;

    edges.push(
      `{"type":"edge","id":"e${edges.length}","labels":${labels},"from":"${a}","to":"${b}"${props}}`,
    );
  };

  // A chain, so there are real paths.
  for (let i = 0; i + 1 < n && r() < 0.8; i++) {
    addEdge(ids[i], ids[i + 1]);
  }

  // A hub.
  if (r() < 0.6) {
    for (let i = 1; i < n; i++) {
      if (r() < 0.5) {
        addEdge(ids[0], ids[i]);
      }
    }
  }

  // Random extras, self-loops and parallel edges included.
  const extra = int(r, n * 2);

  for (let i = 0; i < extra; i++) {
    addEdge(ids[int(r, n)], ids[int(r, n)]);
  }

  return { ndjson: [...lines, ...edges].join('\n'), ids };
};

const configs = (r: () => number, ids: string[]): AlgorithmConfig[] => {
  const base: AlgorithmConfig[] = [
    {},
    { direction: 'out' },
    { direction: 'in' },
    { direction: 'both' },
    { edgeLabel: pick(r, ETYPES) },
    { weightProperty: 'w' },
    { weightProperty: 'missing' },
    { direction: 'both', weightProperty: 'w' },
    { iterations: int(r, 5) },
    { iterations: 30 },
    { dampingFactor: pick(r, [0, 0.5, 0.85, 1]) },
    { pivots: 1 + int(r, ids.length + 2) },
    { seedProperty: 'seed' },
    { source: pick(r, ids) },
    { source: pick(r, ids), weightProperty: 'w' },
    { sourceNodes: [pick(r, ids)] },
  ];

  return base;
};

type Algo = {
  name: string;
  ts: (c: AlgorithmConfig, g: Graph) => unknown;
  nat: (g: ReturnType<typeof graphFromNdjson>, c: AlgorithmConfig) => unknown;
  needsSource?: boolean;
};

const ALGOS: Algo[] = [
  { name: 'degree', ts: (c, g) => degree(c, g), nat: (g, c) => g.degree(c) },
  {
    name: 'connectedComponents',
    ts: (c, g) => connectedComponents(c, g),
    nat: (g, c) => g.connectedComponents(c),
  },
  {
    name: 'labelPropagation',
    ts: (c, g) => labelPropagation(c, g),
    nat: (g, c) => g.labelPropagation(c),
  },
  { name: 'peerPressure', ts: (c, g) => peerPressure(c, g), nat: (g, c) => g.peerPressure(c) },
  { name: 'pagerank', ts: (c, g) => pagerank(c, g), nat: (g, c) => g.pagerank(c) },
  { name: 'betweenness', ts: (c, g) => betweenness(c, g), nat: (g, c) => g.betweenness(c) },
  { name: 'closeness', ts: (c, g) => closeness(c, g), nat: (g, c) => g.closeness(c) },
  {
    name: 'shortestPath',
    ts: (c, g) => shortestPath(c, g),
    nat: (g, c) => g.shortestPath(c),
    needsSource: true,
  },
  {
    name: 'neighborAggregate',
    ts: (c, g) => neighborAggregate({ ...c, feature: 'vec' }, g),
    nat: (g, c) => g.neighborAggregate({ ...c, feature: 'vec' }),
  },
];

suite('algorithm differential: random graphs agree across engines', () => {
  const SEED_BASE =
    process.env.FUZZ_SEED === undefined
      ? Math.floor(Math.random() * 0x1_0000_0000)
      : Number(process.env.FUZZ_SEED) >>> 0;
  const ITERATIONS = 25;

  test(`${ITERATIONS} random graphs x every algorithm x every config`, async () => {
    const findings: string[] = [];
    let checks = 0;
    let multiLabelEdges = 0;

    for (let i = 0; i < ITERATIONS && findings.length === 0; i++) {
      const r = mulberry32(caseSeed(SEED_BASE, i));
      const { ndjson, ids } = randomGraph(r);
      multiLabelEdges += (ndjson.match(/"labels":\["[^"]+","[^"]+"\]/g) ?? []).length;

      const tsG = tsDeserialize(ndjson, 'ndjson', new Graph());
      const natG = graphFromNdjson(ffi!, ndjson);

      try {
        for (const algo of ALGOS) {
          for (const c of configs(r, ids)) {
            if (algo.needsSource && c.source === undefined) {
              continue;
            }

            checks++;

            const run = async (f: () => unknown): Promise<string> => {
              try {
                return JSON.stringify(await f()) ?? 'undefined';
              } catch (e) {
                return `ERR ${(e as { code?: string }).code ?? 'UNCODED'}`;
              }
            };
            const a = await run(() => algo.ts(c, tsG));
            const b = await run(() => algo.nat(natG, c));

            if (a !== b && findings.length < 3) {
              findings.push(
                `${algo.name} ${JSON.stringify(c)}\n  ts:     ${a.slice(0, 200)}\n  native: ${b.slice(0, 200)}\n  graph:\n${ndjson}`,
              );
            }
          }
        }
      } finally {
        natG.free();
      }
    }

    expect(checks).toBeGreaterThan(0);
    // A FLOOR on the shape, not decoration. The whole reason this fuzzer generates a
    // second edge label is that the fixed `algo.rs` bug — filtering `edgeLabel` against an
    // edge's primary type only — is invisible without one, and reintroducing that bug does
    // turn this test red. If a future change to `addEdge` drops the shape, the fuzzer goes
    // back to passing over the bug it exists to catch, silently. At a quarter of edges over
    // 25 graphs this is dozens per run, so requiring a handful cannot flake.
    expect(multiLabelEdges).toBeGreaterThan(5);

    const report = findings.length
      ? `FUZZ_SEED=${SEED_BASE} bun test <this file> to reproduce:\n\n${findings.join('\n\n')}`
      : 'no divergences';

    expect(report).toBe('no divergences');
  });
});

// CHURN (item 3725, owner ruling Q11). Native reuses a deleted node's slot, so after deletes and
// inserts slot order is no longer insertion order — and several algorithm VALUES are defined by
// insertion order: a component's representative is its first-inserted member, Dijkstra breaks
// ties by it, PageRank and betweenness pin their f64 sum order to it and betweenness samples its
// pivots by it. The same random graph goes into both engines, then the same churn runs through
// GQL on each: deletes, inserts that land in the freed slots, new edges, and rounds that roll back
// (so a reused slot is handed back, and a deleted node and its edges come back). Then every algorithm,
// every config: the same values, floats to the precision contract (`sameValues`).
type Churn = { live: Map<number, string>; next: number; queries: string[] };

/**
 * One churn round from state `live`/`next`: its queries and the state it leaves. A round that is
 * ROLLED BACK deletes too (owner ruling 2026-12-17, item 3729). Undoing a delete restores the node
 * and its edges, and the two engines restore incident edges in different ADJACENCY orders — TS
 * re-adds each at the end of the edge order in reverse removal order, native restores the node's
 * own lists whole. The owner ruled that this order is free, but the VALUES that depend on it are
 * not. A float sum re-associated by it (PageRank's last bits) is within the precision contract
 * (item 2401), so `sameValues` compares floats to that. Zero-weight betweenness was a VALUE that
 * depended on it, through a self-loop counted as a shortest path; both engines now skip self-loops.
 */
const churnRound = (r: () => number, live: Map<number, string>, next: number): Churn => {
  const l = new Map(live);
  let n = next;
  const queries: string[] = [];

  for (let k = int(r, 3); k >= 0 && l.size > 1; k--) {
    const idx = pick(r, [...l.keys()]);
    queries.push(`MATCH (n) WHERE n.idx = ${idx} DETACH DELETE n`);
    l.delete(idx);
  }

  for (let k = 1 + int(r, 3); k > 0; k--) {
    const idx = n++;
    const label = pick(r, ['P', 'Q']);
    queries.push(
      `INSERT (:${label} {id: 'w${idx}', idx: ${idx}, vec: [1, 2], seed: ${pick(r, ['1', '2'])}})`,
    );
    l.set(idx, `w${idx}`);
  }

  for (let k = int(r, 5); k > 0; k--) {
    const [a, b] = [pick(r, [...l.keys()]), pick(r, [...l.keys()])];
    const w = pick(r, ['1', '0', '2.5', '0.1', '1e10']);
    queries.push(
      `MATCH (a), (b) WHERE a.idx = ${a} AND b.idx = ${b} INSERT (a)-[:${pick(r, ETYPES)} {w: ${w}}]->(b)`,
    );
  }

  return { live: l, next: n, queries };
};

type Engine = { g: { transaction: (fn: () => void) => void }; run: (q: string) => unknown };

/**
 * The same VALUES, floats within the precision contract (item 2401, `closeEnough` in
 * `hop-order-sensitive-aggregates.test.ts`): a relative 1e-9 sits ~3 orders above reassociation noise and ~4 below
 * a dropped term. Everything else, including every integer, a component name and an error code, exactly. Row
 * POSITION still counts: both engines list a restored node where its re-insertion put it.
 */
const sameValues = (a: unknown, b: unknown): boolean => {
  if (typeof a === 'number' && typeof b === 'number') {
    return Object.is(a, b) || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValues(v, b[i]));
  }

  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);

    return (
      ka.length === kb.length &&
      ka.every((k, i) => k === kb[i]) &&
      ka.every((k) =>
        sameValues((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
      )
    );
  }

  return a === b;
};

/** `sameValues` over two rendered results; an error renders as `ERR <code>`, which is not JSON and compares exactly. */
const sameResult = (a: string, b: string): boolean => {
  if (a === b) {
    return true;
  }

  try {
    return sameValues(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
};

/** Run `queries` inside a transaction that throws, in each engine: the graph must not change. */
const rolledBackInEach = (engines: Engine[], queries: string[]): void => {
  for (const { g, run } of engines) {
    try {
      g.transaction(() => {
        queries.forEach((q) => run(q));

        throw new Error('churn rollback');
      });
    } catch (error) {
      if ((error as Error).message !== 'churn rollback') {
        throw error;
      }
    }
  }
};

suite('algorithm differential: random graphs agree across engines after CHURN', () => {
  const SEED_BASE =
    process.env.FUZZ_SEED === undefined
      ? Math.floor(Math.random() * 0x1_0000_0000)
      : Number(process.env.FUZZ_SEED) >>> 0;
  const ITERATIONS = 25;

  test(`${ITERATIONS} churned graphs x every algorithm x every config`, async () => {
    const findings: string[] = [];
    let checks = 0;
    let rolledBack = 0;
    let inserted = 0;

    for (let i = 0; i < ITERATIONS && findings.length === 0; i++) {
      const r = mulberry32(caseSeed(SEED_BASE ^ 0x5eed, i));
      const { ndjson, ids } = randomGraph(r);
      const tsG = tsDeserialize(ndjson, 'ndjson', new Graph());
      const natG = graphFromNdjson(ffi!, ndjson);
      const engines: Engine[] = [
        { g: tsG, run: (q) => tsQuery(tsG, q) },
        { g: natG, run: (q) => natG.query(q) },
      ];
      let live = new Map(ids.map((id, k) => [k, id]));
      let next = 100;
      const script: string[] = [];

      try {
        for (let k = 0; k < 4; k++) {
          const rollBack = r() < 0.3;
          const c = churnRound(r, live, next);
          inserted += c.queries.filter((q) => q.startsWith('INSERT')).length;

          if (rollBack) {
            rolledBackInEach(engines, c.queries);
            script.push('-- rolled back:', ...c.queries, '-- end');
            rolledBack++;
          } else {
            c.queries.forEach((q) => engines.forEach(({ run }) => run(q)));
            script.push(...c.queries);
            ({ live, next } = c);
          }
        }

        for (const algo of ALGOS) {
          for (const c of configs(r, [...live.values()])) {
            if (algo.needsSource && c.source === undefined) {
              continue;
            }

            checks++;

            const run = async (f: () => unknown): Promise<string> => {
              try {
                return JSON.stringify(await f()) ?? 'undefined';
              } catch (e) {
                return `ERR ${(e as { code?: string }).code ?? 'UNCODED'}`;
              }
            };
            const a = await run(() => algo.ts(c, tsG));
            const b = await run(() => algo.nat(natG, c));

            if (!sameResult(a, b) && findings.length < 3) {
              findings.push(
                `${algo.name} ${JSON.stringify(c)}\n  ts:     ${a.slice(0, 300)}\n  native: ${b.slice(0, 300)}\n  graph:\n${ndjson}\n  churn:\n${script.join('\n')}`,
              );
            }
          }
        }
      } finally {
        natG.free();
      }
    }

    const report = findings.length
      ? `FUZZ_SEED=${SEED_BASE} bun test <this file> to reproduce:\n\n${findings.join('\n\n')}`
      : 'no divergences';

    expect(report).toBe('no divergences');
    expect(checks).toBeGreaterThan(0);
    // Floors on the shape: without inserts after deletes no slot is reused, and without rolled-back
    // rounds the reuse's undo never runs — either way this would pass over the code it exists for.
    expect(inserted).toBeGreaterThan(50);
    expect(rolledBack).toBeGreaterThan(3);
  });
});
