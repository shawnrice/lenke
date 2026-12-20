/**
 * Cross-engine benchmark harness: pure-TS vs native (ffi) vs wasm.
 *
 * Two reasons this exists rather than another Rust example.
 *
 * The Rust benchmarks in `crates/lenke-engine/examples` measure the NATIVE build
 * and only the native build. They compile for `wasm32-unknown-unknown` but
 * cannot run there — `Instant::now()` panics (that target has no clock), there
 * is no stdout, and there is no runner. A green `cargo build --target
 * wasm32-unknown-unknown --example …` proves nothing.
 *
 * And the pure-TS engine is a separate implementation that no Rust benchmark can
 * reach at all. It is what runs wherever a native artifact cannot ship, so a
 * regression there is invisible to every other measurement in this repo.
 *
 * Both are reachable from here, through one set of workloads:
 *
 *   bun run bench                       # every engine that is available
 *   BENCH_ENGINES=ts,wasm bun run bench
 *   BENCH_N=1000000 bun run bench       # bigger workload (default 200k)
 *   BENCH_REPS=7 bun run bench          # more samples
 *   BENCH_ONLY='3-hop + end' bun run bench   # ONE case, isolated in its own process
 *
 * Reports the MINIMUM of N runs, not the mean: it is the sample least polluted
 * by whatever else the machine was doing. A cache-resident workload answers a
 * different question than one that spills, so vary BENCH_N before drawing a
 * conclusion.
 *
 * READING THE RATIOS. They are against the first engine listed. Decode is
 * single-threaded on every build (the graph algorithms are the only opt-in
 * multicore path), so the decode rows are codegen/allocation differences, not a
 * threading asymmetry.
 */
import { existsSync } from 'node:fs';

import { Graph as TsGraph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import {
  deserialize as tsDeserialize,
  serialize as tsSerialize,
  type FormatName,
} from '@lenke/serialization';

import { createFfiEngineBackend } from '../src/backend-ffi-engine.js';
import { createWasmEngineBackend } from '../src/backend-wasm-engine.js';
import type { Backend } from '../src/backend.js';
import { graphFromFormat, graphFromNdjson, type GraphFormat } from '../src/graph.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB = new URL(
  `../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXTENSIONS[process.platform] ?? 'so'}`,
  import.meta.url,
).pathname;
const WASM = new URL(
  '../../../crates/lenke-engine/target-wasm/wasm32-unknown-unknown/release/lenke_engine.wasm',
  import.meta.url,
).pathname;

const N = Number(process.env.BENCH_N ?? 200_000);
const REPS = Number(process.env.BENCH_REPS ?? 5);
const WANTED = new Set(
  (process.env.BENCH_ENGINES ?? 'ts,ffi,wasm').split(',').map((s) => s.trim()),
);

/**
 * What a workload needs from an engine.
 *
 * The two implementations have genuinely different shapes — the Rust engine is a
 * handle behind a backend and must be freed, the TS core is an ordinary
 * GC-managed object — so workloads are written against this rather than against
 * either one.
 */
type Engine = {
  name: string;
  load: (doc: string) => unknown;
  loadFormat: (doc: string, format: string) => unknown;
  serialize: (g: unknown, format: string) => string;
  query: (g: unknown, text: string) => unknown;
  /** A no-op where the runtime collects for you. */
  free: (g: unknown) => void;
};

type NativeGraph = {
  serialize: (f: GraphFormat) => string;
  query: (t: string) => unknown;
  free: () => void;
};

const nativeEngine = (name: string, backend: Backend): Engine => ({
  name,
  load: (doc) => graphFromNdjson(backend, doc),
  loadFormat: (doc, format) => graphFromFormat(backend, doc, { format: format as GraphFormat }),
  serialize: (g, format) => (g as NativeGraph).serialize(format as GraphFormat),
  query: (g, text) => (g as NativeGraph).query(text),
  free: (g) => (g as NativeGraph).free(),
});

const tsEngine: Engine = {
  name: 'ts',
  load: (doc) => tsDeserialize(doc, 'ndjson', new TsGraph()),
  loadFormat: (doc, format) => tsDeserialize(doc, format as FormatName, new TsGraph()),
  serialize: (g, format) => tsSerialize(g as TsGraph, format as FormatName),
  query: (g, text) => tsQuery(g as TsGraph, text),
  free: () => {},
};

/**
 * Force every element in a result to its MAP form, so the two engines are doing the same work.
 *
 * The pure-TS engine returns live `Vertex` / `Edge` instances and defers building the
 * `{id, labels, properties}` map to whoever serializes them; the native engine has already
 * built it. `toJSON()` is that map on a live element and absent on the native engine's plain
 * object, so applying it to both sides levels them without special-casing either (item 341).
 */
const materializeRows = (rows: unknown): number => {
  let n = 0;

  for (const row of rows as Array<Record<string, unknown>>) {
    for (const v of Object.values(row)) {
      const j = (v as { toJSON?: () => unknown })?.toJSON;

      n += j === undefined ? 1 : Object.keys(j.call(v) as object).length;
    }
  }

  return n;
};

/** The workload documents, built once and shared by every engine. */
const nodesDoc = Array.from(
  { length: N },
  (_, i) =>
    `{"type":"node","id":"v${i}","labels":["Person"],"properties":{"name":"person${i}","city":"Springfield","age":${i % 90}}}`,
).join('\n');
/**
 * A BOOLEAN property, in its own document (items 1172/1175).
 *
 * NOT added to `nodesDoc`, deliberately: that document is shared by a dozen rows, and widening a
 * fixture several benches share is how item 1130's comparisons went bad — every row's per-node
 * property count would move and their recorded numbers with it. `graphDoc` below is the precedent
 * for a fixture of its own.
 *
 * `flag` alternates, so BOTH values are present early and the short-circuiting arms these rows
 * guard reach their early exit the way a real query would. A fixture with one value throughout
 * would still exercise the arm but could not distinguish "stopped at the first `false`" from
 * "scanned everything".
 */
const boolDoc = Array.from(
  { length: N },
  (_, i) =>
    `{"type":"node","id":"v${i}","labels":["Person"],"properties":{"age":${i % 90},"flag":${i % 2 === 0}}}`,
).join('\n');
/**
 * A hop fixture with a STRING and a DICTIONARY property on the far endpoint (item 1184).
 *
 * In its own document for the reason `boolDoc` above records: `graphDoc` is shared by a dozen
 * rows, and widening a shared fixture moves every one of their recorded numbers (item 1130).
 *
 * `name` is unique per node, so it stays a plain string column; `city` takes eight values, which
 * clears the dictionary encoder's "distinct at most half the rows" cap. The two differ ONLY in
 * cardinality, which is what makes them separate rows worth having — the dictionary arm folds over
 * the dictionary rather than the frontier, so it is the faster of the two and a regression in just
 * one of them is a real possibility.
 *
 * Five edges per node with ids, matching `graphDoc`: a sparse or id-less fixture understates
 * everything on the edge path.
 */
const hopPairDoc = (() => {
  const lines = Array.from(
    { length: N },
    (_, i) =>
      `{"type":"node","id":"v${i}","labels":["Person"],"properties":{"age":${i % 90},"name":"person${i}","city":"city${i % 8}"}}`,
  );

  // THE REPEAT-INDEX SPLIT, ADDED AT ITEM 1633. Item 1516 fixed `graphDoc` above and left
  // THIS generator — also five edges per node — invariant under `k -> k + N`, so every one of a
  // vertex's five out-edges landed on the same target. Same defect, same file, one fixture over.
  for (let k = 0; k < N * 5; k++) {
    const to = ((k % N) * 104_729 + Math.floor(k / N) * 977) % N;

    lines.push(
      `{"type":"edge","id":"e${k}","labels":["KNOWS"],"from":"v${(k * 7919) % N}","to":"v${to}","properties":{}}`,
    );
  }

  return lines.join('\n');
})();

/**
 * THE OPTIONAL-MATCH FIXTURE: HALF THE VERTICES HAVE NO OUT-EDGE (item 2145).
 *
 * **`graphDoc` AND `sparseDoc` CANNOT MEASURE `OPTIONAL MATCH` AT ALL, AND THAT IS WHY THIS EXISTS.**
 * Both give every node at least one out-edge, and the whole difference between `OPTIONAL MATCH` and a
 * plain `MATCH` is the null-filled row an UNMATCHED anchor contributes. With no unmatched anchor the two
 * are the same question, so a row on either fixture would watch nothing.
 *
 * Item 2123 learned this the hard way: its first measurement fixture gave every vertex degree 3, the
 * OPTIONAL and plain forms agreed, and `378 -> 20.8 ms` "matched its non-OPTIONAL twin" while proving
 * nothing about correctness. Every anchor index here is EVEN, so the odd half contributes null rows.
 *
 * The repeat index is the second term in `to`, for items 1516/1518's reason — a flat `(a*k + b) % N`
 * sends one vertex's whole fan-out to the same target and every degree check still looks perfect.
 */
const optionalDoc = (() => {
  const lines = Array.from(
    { length: N },
    (_, i) =>
      `{"type":"node","id":"v${i}","labels":["Person"],"properties":{"age":${i % 90},"k":${i % 97}}}`,
  );
  let id = 0;

  for (let d = 0; d < 3; d++) {
    for (let i = 0; i < N; i += 2) {
      lines.push(
        `{"type":"edge","id":"o${id++}","labels":["KNOWS"],"from":"v${i}","to":"v${(i * 7 + 3 + d * 104_729) % N}","properties":{}}`,
      );
    }
  }

  return lines.join('\n');
})();

// THE SPARSE TWIN of `hopPairDoc` — same columns, ONE edge per node instead of five.
//
// It exists for item 1345's degree gate. The per-endpoint extremum fold (1246/1247) costs
// O(candidate endpoints) and the row walk it replaces costs O(edges), so the fold needs
// multiplicity to collapse before it pays. On THIS fixture there is none, and before the gate the
// rung took the fold anyway and lost 1.32x. Unwiring that gate is ANSWER-EQUIVALENT and survived
// all 3,486 tests (item 1345's M5), so a number is the only instrument that can see it - item
// 1177's lesson, the same one the `[wide multi-agg]` rows above were added for.
const hopSparseDoc = (() => {
  const lines = Array.from(
    { length: N },
    (_, i) =>
      `{"type":"node","id":"v${i}","labels":["Person"],"properties":{"age":${i % 90},"name":"person${i}","city":"city${i % 8}"}}`,
  );

  for (let k = 0; k < N; k++) {
    lines.push(
      `{"type":"edge","id":"e${k}","labels":["KNOWS"],"from":"v${(k * 7919) % N}","to":"v${(k * 104_729) % N}","properties":{}}`,
    );
  }

  return lines.join('\n');
})();
const graphDoc = (() => {
  const lines = Array.from(
    { length: N },
    (_, i) => `{"type":"node","id":"v${i}","labels":["Person"],"properties":{"age":${i % 90}}}`,
  );

  // Five edges per node, endpoints scattered, every edge carrying an id — the
  // shape a reloaded snapshot actually has. A sparse or id-less fixture
  // understates everything on the edge path.
  //
  // THE `to` INDEX USES THE REPEAT COUNTER, AND IT HAS TO (item 1516). This loop runs k from 0
  // to 5N, so the five edges leaving one vertex are exactly k0, k0+N, k0+2N, k0+3N, k0+4N — and
  // ANY linear `(a*k + b) % N` is invariant under `k -> k + N`. The old spelling was
  // `to = (k * 104729) % N`, so all five of a vertex's out-edges pointed at the SAME target:
  // out-degree 5, in-degree 5, every degree statistic perfect, and **one distinct out-neighbour
  // per vertex**. 1,000,000 edges spanned 200,000 distinct pairs over a FUNCTIONAL graph that
  // never branches, which makes a k-hop count 5^k * N by construction — invariant to the topology
  // it is supposed to be measuring (item 702's trap, and the reason its rule is "count the
  // DISTINCT endpoints, not the degrees").
  //
  // Splitting on `Math.floor(k / N)` — the repeat index, 0..4 — breaks that invariance, which no
  // choice of multiplier can. Both terms stay far inside 2^53 (199,999 * 104,729 is ~2.1e10), so
  // this does not repeat item 702's f64 overflow either.
  for (let k = 0; k < N * 5; k++) {
    const to = ((k % N) * 104_729 + Math.floor(k / N) * 977) % N;

    lines.push(
      `{"type":"edge","id":"e${k}","labels":["KNOWS"],"from":"v${(k * 7919) % N}","to":"v${to}","properties":{"w":${k % 7}}}`,
    );
  }

  return lines.join('\n');
})();

/**
 * THE FIXTURE CHECKS ITS OWN TOPOLOGY, because every degree statistic was already perfect while
 * the graph was degenerate (item 1516). CLAUDE.md's rule after item 702 is that one line counting
 * the distinct endpoints would have caught it — this is that line, run once at startup so the
 * corpus cannot silently go back to measuring a functional graph.
 *
 * It asserts the PROPERTY that matters (every vertex branches) rather than an exact count, so a
 * deliberate future change to the generator is free to alter the fan-out without tripping it.
 */
const assertGraphDocBranches = (): void => {
  const nbrs = new Map<number, Set<number>>();

  for (let k = 0; k < N * 5; k++) {
    const from = (k * 7919) % N;
    const to = ((k % N) * 104_729 + Math.floor(k / N) * 977) % N;
    let set = nbrs.get(from);

    if (set === undefined) {
      set = new Set();
      nbrs.set(from, set);
    }

    set.add(to);
  }

  let worst = Number.POSITIVE_INFINITY;

  for (const set of nbrs.values()) {
    worst = Math.min(worst, set.size);
  }

  if (nbrs.size !== N || worst < 2) {
    throw new Error(
      `graphDoc is DEGENERATE: ${nbrs.size} of ${N} vertices have an out-edge and the least ` +
        `branching one has ${worst} distinct out-neighbour(s). A k-hop row over this measures a ` +
        `chain, not a graph — see item 1516.`,
    );
  }
};

assertGraphDocBranches();

const FORMATS = ['ndjson', 'pg-json', 'graphson', 'pg-text', 'csv'];
// `ndjson` has its own two dedicated decode rows above, so it is not repeated here. `csv` was
// absent with no reason recorded, which left the only format still on the engine's `GraphData`
// bridge in BOTH directions completely unmeasured.
const DECODABLE = ['pg-json', 'graphson', 'pg-text', 'csv'];

/**
 * One row. `setup` runs ONCE outside the timed region and its result is handed to `run`;
 * only `run` is timed; `teardown` releases afterwards.
 *
 * THE SETUP SPLIT IS THE WHOLE POINT. Every row here except the two `decode ndjson` ones
 * used to load a graph INSIDE the timed body, so each one measured a decode plus the thing
 * it was named for — and the decode dominated. `query: 1-hop traversal` read ts 3894.7 /
 * ffi 764.3, a 5.1x ratio, while `decode ndjson (5 edges/node)` on its own was ts 2863.3 /
 * ffi 755.8: about three quarters of the ts row and essentially ALL of the ffi row was the
 * load they shared. The traversal underneath was ~1031ms against ~8.5ms. An `encode` row was
 * ~76% decode, and a `decode <fmt>` row timed an ndjson decode AND an encode AND the decode
 * it was named for, two of which are separate rows already.
 *
 * So the ratios this file printed were decode ratios wearing other rows' names, and they are
 * where the "Rust is 1.5-4x pure-TS" range in CLAUDE.md came from. Numbers from before this
 * change are not comparable with numbers after it.
 */
type Case = {
  name: string;
  setup?: (e: Engine) => unknown;
  run: (e: Engine, ctx: unknown) => void;
  teardown?: (e: Engine, ctx: unknown) => void;
};

/** A row that loads `doc` once, then times `fn` against that one warm graph. */
const onGraph = (doc: () => string, fn: (e: Engine, g: unknown) => void): Omit<Case, 'name'> => ({
  setup: (e) => e.load(doc()),
  run: (e, g) => fn(e, g),
  teardown: (e, g) => e.free(g),
});

/** The 10k-id literal list, built ONCE: ~90 KB of query text, parsed once and then parse-cached. */
const ID_IN_10K = `MATCH (n:Person) WHERE element_id(n) IN [${Array.from(
  { length: 10_000 },
  (_, i) => `'v${(i * 97) % 200_000}'`,
).join(',')}] RETURN count(*) AS c`;

const CASES: Case[] = [
  { name: 'decode ndjson (nodes)', run: (e) => e.free(e.load(nodesDoc)) },
  { name: 'decode ndjson (5 edges/node)', run: (e) => e.free(e.load(graphDoc)) },
  ...FORMATS.map((fmt) => ({
    name: `encode ${fmt}`,
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.serialize(g, fmt),
    ),
  })),
  ...DECODABLE.map((fmt) => ({
    name: `decode ${fmt}`,
    // The source text is produced in SETUP — timing it would make this row an ndjson decode
    // plus an encode plus the decode it is named for, which is what it used to be.
    //
    // NOTE THE FIXTURE: `nodesDoc` is 200,000 NODES AND NO EDGES, where the
    // `decode ndjson (5 edges/node)` row above decodes 1,200,000 elements. These rows are
    // therefore NOT comparable with it, and they carry no edge-path cost at all — see the
    // `(5 edges/node)` variants below, added at audit item 356, which are. Kept as-is rather
    // than repointed at `graphDoc`, so every figure recorded against this row name stays
    // comparable.
    setup: (e: Engine) => {
      const src = e.load(nodesDoc);
      const text = e.serialize(src, fmt);

      e.free(src);

      return text;
    },
    run: (e: Engine, text: unknown) => e.free(e.loadFormat(text as string, fmt)),
  })),
  // THE EDGE-BEARING TWIN of each decode row (item 356). The four rows above decode a NODES-ONLY
  // document, so each codec's edge path — endpoint resolution, edge-label indexing, the edge
  // property bag — was completely unmeasured, for every one of the three engines. That is
  // CLAUDE.md's "match the fixture to the claim" at its limit: not "one edge per node is sparse"
  // but ZERO edges per node, on the rows named for a whole-graph decode.
  //
  // It also removes a reading trap. `decode graphson` (nodes only) sits next to
  // `decode ndjson (5 edges/node)` in the output and invites the comparison, which is 200,000
  // elements against 1,200,000. Normalized per byte the two formats are within 1.2x; the apparent
  // 4.2x was 3.5x document verbosity (410 B/element against 117) and nothing else.
  ...DECODABLE.map((fmt) => ({
    name: `decode ${fmt} (5 edges/node)`,
    setup: (e: Engine) => {
      const src = e.load(graphDoc);
      const text = e.serialize(src, fmt);

      e.free(src);

      return text;
    },
    run: (e: Engine, text: unknown) => e.free(e.loadFormat(text as string, fmt)),
  })),
  {
    name: 'query: count',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN count(*) AS c'),
    ),
  },
  {
    // THE BARE PROPERTY-FILTERED NODE COUNT, which had NO ROW IN EITHER CORPUS until item 1221 -
    // every other filtered-count case here is a HOP count with a filter, a different cost class.
    // It is about as common as a query gets, and it is the shape items 1219 and 1220 made 3.19x
    // faster on the Rust side, so without this row that win is invisible to the sweep.
    //
    // `> 45` against `age = i % 90` selects ~49%, which is deliberate: a branchy filter's
    // misprediction cost is MAXIMAL near 50/50 and vanishes at the extremes, so a selective
    // threshold would measure the best case and call it the cost.
    //
    // THE FIXTURE IS PERIODIC (`i % 90`) AND THAT FLATTERS A BRANCHY FILTER. Item 1206 found a
    // periodic generator hiding a 6.7x because the branch predictor learns the cycle; the twin row
    // below varies the same question's selectivity so a reading that depends on periodicity is
    // visible here rather than inferred later.
    name: 'count + prop filter ~49%',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) WHERE n.age > 45 RETURN count(*) AS c'),
    ),
  },
  {
    // The same shape at ~2% selectivity (ages 88 and 89 of 90). Together with the row above this is a two-point
    // selectivity curve: a count that scales with MATCHES moves between them, one that scales with
    // NODES does not, and that distinction is what items 1219 and 1220 turned on.
    name: 'count + prop filter ~2%',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) WHERE n.age > 87 RETURN count(*) AS c'),
    ),
  },
  {
    // A FILTERED COUNT WITH EXCLUSIONS, which had no row in either corpus until item 1232 — and
    // that absence is how an 11.9x cliff in the Rust engine went unmeasured until item 1229 went
    // looking for it (items 1213, 1229 and 1231 are the arc).
    //
    // ONE exclusion AND TWO, because the one-exclusion case has had a vectorized two-pass answer
    // since item 1213 while everything beyond it fell to a per-row dispatch arm until item 1231. A
    // single row at k=1 would have measured the fast case and called it the shape's cost.
    //
    // `age` is `i % 90`, so `> 45` keeps 44 of 90 values and each `<>` removes one more: the
    // selectivity barely moves across these three rows, which is what makes their times
    // comparable to each other and to the plain `~49%` row above.
    name: 'count + filter, 1 exclusion',
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(g, 'MATCH (n:Person) WHERE n.age > 45 AND n.age <> 60 RETURN count(*) AS c'),
    ),
  },
  {
    name: 'count + filter, 2 exclusions',
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (n:Person) WHERE n.age > 45 AND n.age <> 60 AND n.age <> 61 RETURN count(*) AS c',
        ),
    ),
  },
  {
    // FOUR, so the row shows whether the cost grows per exclusion or steps once.
    name: 'count + filter, 4 exclusions',
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (n:Person) WHERE n.age > 45 AND n.age <> 60 AND n.age <> 61 AND n.age <> 62 AND n.age <> 63 RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'query: project 3 columns',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN n.name AS n, n.city AS c, n.age AS a'),
    ),
  },
  {
    // THE SHAPE THAT DOMINATES THE NATIVE CORPUS, and this harness had no row for it at all
    // (audit item 341). `query/perrow` prices `RETURN p` as the most expensive row in
    // `bench_all` — ~250-520 ns/row against 1.7 for a scalar — and the only place the two
    // engines are compared had never asked what it costs in TypeScript.
    //
    // READ THIS ROW WITH THE NEXT ONE OR NOT AT ALL. The two engines do not do the same work
    // here: the TS engine returns a LIVE `Vertex` instance (zero own keys, a `toJSON`), so it
    // materializes nothing and the cost lands on whoever serializes it later; the native engine
    // builds the whole `{id, labels, properties}` map eagerly and, across FFI/wasm, ships it
    // over the boundary. Both ultimately produce byte-identical output — checked — but at
    // different times. So this row answers "how long until the host HAS the rows", where the
    // laziness is a genuine advantage, and the `+ materialize` row below answers "what does
    // producing the maps cost", which is the comparable one.
    //
    // AND NEITHER RATIO IS ABOUT THE ENGINES' RENDERERS. Item 289 settled that the ts-vs-ffi
    // gap on any row-returning query is the JSON CARRIER: the same fixture with the same work
    // and ONE row out runs 30.8x the OTHER way. Anyone reading these four rows as a renderer
    // comparison should read `queryArrowIpc` and item 289 first. What they are good for is the
    // LAZINESS asymmetry — the difference between each pair — which is per-engine and so
    // carrier-free.
    name: 'query: project the element [ts lazy]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN n'),
    ),
  },
  {
    // The same query with BOTH sides forced to materialize, which is the apples-to-apples
    // version: `toJSON()` on a live `Vertex` builds the same map the native engine already
    // built, and is a no-op on the plain object the native engine returns.
    name: 'query: project the element + materialize',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void materializeRows(e.query(g, 'MATCH (n:Person) RETURN n')),
    ),
  },
  {
    // The edge twin, lazy and forced. Native got a batch renderer for this at item 340.
    name: 'query: project the edge [ts lazy]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (:Person)-[r:KNOWS]->() RETURN r'),
    ),
  },
  {
    name: 'query: project the edge + materialize',
    ...onGraph(
      () => graphDoc,
      (e, g) => void materializeRows(e.query(g, 'MATCH (:Person)-[r:KNOWS]->() RETURN r')),
    ),
  },
  {
    name: 'query: group + aggregate',
    // `GROUP BY` takes a BOUND NAME, not a RETURN alias, so this needs the `LET`. Written
    // with the alias it raised `variable \`a\` is not defined` on BOTH engines and the harness
    // printed a bare `n/a`, so this workload measured nothing at all.
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(g, 'MATCH (n:Person) LET a = n.age RETURN a, count(*) AS c GROUP BY a'),
    ),
  },
  {
    // ISO's SELECT spelling of the row above, which is the same question written the way the
    // standard writes it: the PROPERTY in `GROUP BY`, with no `LET` to name. It reached the tally
    // only after item 199 — 69.5ms against the `LET` form's 4.1 — and `HAVING` is here because
    // it is the clause the SELECT form exists to carry, and because it is the half of item 199
    // that was measured first and turned out not to be the gap.
    name: 'query: select group + having',
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(
          g,
          'SELECT n.age AS a, count(*) AS c FROM MATCH (n:Person) GROUP BY n.age HAVING count(*) > 2',
        ),
    ),
  },
  {
    // The `LET` row above measures the grouped-count SHORTCUT, not the general grouping path: a
    // property key plus `count(*)` is exactly the shape the tally answers, so it never
    // reached the code that groups bindings, and item 186's 1.7-2.9x there was invisible to
    // the whole corpus. Dropping the aggregate is enough to decline the tally (it wants two
    // projection items, one of them a count) while asking the same grouping question — so
    // this is the general path, and the pair of rows now covers both.
    name: 'query: group, no aggregate',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) LET a = n.age RETURN a GROUP BY a'),
    ),
  },
  {
    // `count(DISTINCT e)` is the SIZE of the dedup the walk already builds, and it went through
    // the general pipeline: 65.8ms against the rows walk's 5.1ms. The cost was the pipeline and
    // not the aggregate — `count(*)` forced down the same path is 84.3ms with no map, filter or
    // dedup in it at all — so item 196 gave it the walk.
    name: 'query: count distinct',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN count(DISTINCT n.age) AS c'),
    ),
  },
  {
    // The distinct far-end values over a HOP, with a sort. Item 194 made the start-keyed version
    // 2.86x by resolving the far vertex only when read; this shape still needs it, so item 195
    // asks the question from the FAR end instead — one adjacency lookup per far vertex rather
    // than an endpoint resolution per edge, 293.7ms to 90.4ms. The sort is load-bearing: it is
    // what makes the two walks' first-seen orders indistinguishable.
    name: 'query: distinct over a hop',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(f) RETURN DISTINCT f.age AS x ORDER BY x'),
    ),
  },
  {
    // The REVERSE spelling of the row above — one question, two arrows. It keys the dedup on the
    // pattern's START, which `farDrivenFits` refuses by design, so it takes the start-driven walk;
    // that walk resolved the far endpoint for EVERY edge (~190ns, item 194) only to test the other
    // end's label. 304 -> 92ns an edge via a break at the first qualifying edge plus a runtime
    // vacuous-label check, closing a 4.6x spelling gap to 1.33x (audit item 215).
    name: 'query: distinct over a reversed hop',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (f)<-[:KNOWS]-(a:Person) RETURN DISTINCT f.age AS x ORDER BY x'),
    ),
  },
  {
    // The same dedup with a WINDOW on it. Item 189 sorted the walk's output but left paging
    // with the general path, so adding `LIMIT 5` to the row below took it from 14.1ms back to
    // 142.1ms — a cheap addition undoing the fix. Item 191 takes the window too, applied AFTER
    // the sort. The pair of rows guards both halves.
    name: 'query: top distinct values',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN DISTINCT n.age AS a ORDER BY a LIMIT 10'),
    ),
  },
  {
    // Item 581. A plain `ORDER BY <col> LIMIT k` over a node scan had no row here, and no
    // shortcut either: it runs the general pipeline, which builds a binding per row and then
    // takes the sort key from it. The top-k itself is sound — it keeps only the top-k INPUT
    // bindings and projects just those (`orderNeedsOutput`), and the full sort is 294ms against
    // its 31 — but the per-row cost is 3.4x its own floor.
    //
    // THE ROW BELOW IS NOT A FLOOR — it is a PLAN comparison, and item 426 states the rule:
    // "a floor measured on a different PLAN is not a floor". `min(n.age)` runs on
    // `detectNodeProjection`'s FUSED SCAN (since item 420), a different row-production path from
    // `applyProjection`'s general binding stream, so the gap between these two rows prices that
    // plan difference and NOT the top-k. Item 426 attributed it with a constant sort key (all
    // ties, the heap never evicts): 25.6 of 35.5ms is the general stream plus the loop, which is
    // item 377's per-row `Binding`.
    //
    // The pair is still worth having — it is the cheapest way to see either side move — but read
    // it as "general stream against fused scan", not as "target against floor". At 200,000
    // vertices, one case per process, three interleaved rounds:
    //
    //   ORDER BY a LIMIT 1   ts 30.84-31.92ms   nv 0.70-0.71     FLAT in k (1, 5 and 100 alike)
    //   min(n.age)           ts  7.82-9.32      nv 0.41-0.44
    //   RETURN n.age (proj)  ts  9.33           nv 14.56         the 200,000-row projection
    //
    // Read the PAIR: a top-k that regresses toward the unbounded sort shows as this gap widening,
    // and the lower row moving tells you the fused scan changed rather than the top-k. The
    // single-key bounded heap itself shipped at item 425 (1.34-1.50x over six shapes) and item
    // 424 established the rung is NOT missing — 50.1ms against 485.1 unlimited.
    name: 'query: top-k by property',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN n.age AS a ORDER BY a LIMIT 5'),
    ),
  },
  {
    // THE SAME SORT WITHOUT THE WINDOW, which nothing watched until item 605. The row above has
    // a `LIMIT`, so it runs the top-k heap (item 425) and `detectNodeProjection` must decline it:
    // with a window the general path keeps bindings and projects only survivors, so projecting
    // everything first would raise on rows the query never emits (item 604 measured that on both
    // engines). Without the window every row is emitted, the projection shortcut can take the
    // sort, and this row is the watcher for that route.
    //
    // It is also the control FOR the row above: a change admitting the sort must move this one
    // and leave the top-k row alone.
    // THE WINDOWED TWIN (item 610). `top-k by property` above is the same sort with a `LIMIT` and
    // used to be the DECLINED case; a conservative cannot-fault check now lets it ride the
    // shortcut, so this row and that one move together while a FAULTING projection still
    // declines. Kept beside the unwindowed row so the two can be read against each other.
    name: 'query: ordered projection + limit',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN n.age AS a ORDER BY a LIMIT 5'),
    ),
  },
  {
    name: 'query: ordered projection [no window]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN n.age AS a ORDER BY a'),
    ),
  },
  {
    // The ORDERED-SET aggregates, added once BOTH engines answered them with one order statistic
    // instead of a sort (native 9.5x at item 1162, TS 17.9x on the fold at item 1163). The corpus
    // had no percentile row at all, so the sweep that was supposed to catch a regression in them
    // could not see them — and a win with no row is a win that quietly comes undone.
    //
    // `disc` and `cont` BOTH, because they take different paths: `disc` is one selection, `cont`
    // is a selection plus a tail-minimum scan for the adjacent statistic, and a change can break
    // the interpolation while leaving the selection correct.
    name: 'query: percentile_disc [one order statistic]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN percentile_disc(n.age, 0.5) AS a'),
    ),
  },
  {
    name: 'query: percentile_cont [interpolates two]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN percentile_cont(n.age, 0.5) AS a'),
    ),
  },
  {
    name: 'query: min property [fused-scan aggregate]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN min(n.age) AS a'),
    ),
  },
  {
    // THE BOOLEAN TWINS of this row and of `top-k by property` (items 1172 and 1175). Both arms
    // SHORT-CIRCUIT — `false < true`, so `min` settles on the first present `false` and the
    // windowed sort on the first `limit` of them — which took the native engine from 932 us to
    // 0.3 (~3107x) and from 1755 us to 0.3 (~5851x).
    //
    // They are here because neither win had a corpus row, which is the gap item 1167 found for
    // the percentiles: the sweep that is supposed to catch a regression in them could not see
    // them, and a win with no row is a win that quietly comes undone. Separate rows rather than
    // one, because they are different code — an aggregate fold and a streaming top-K — and a
    // change can break either alone.
    name: 'query: min boolean [short-circuits]',
    ...onGraph(
      () => boolDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN min(n.flag) AS a'),
    ),
  },
  {
    name: 'query: top-k by boolean [short-circuits]',
    ...onGraph(
      () => boolDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN n.flag AS a ORDER BY a LIMIT 5'),
    ),
  },
  {
    // THE TWO-AGGREGATE FRONTIER EXTREMUM over a non-numeric column (item 1184).
    //
    // `try_frontier_multi_agg` admitted `count`/`min`/`max` over a hop but its `MinMax` spec
    // destructured `Column::Num` alone, so these shapes fell to the general fold at 11.66x
    // (dict) / 7.71x (str) their own count-pair control. The fix is a separate
    // `try_frontier_multi_agg_wide` AFTER it in the chain, because widening the numeric entry in
    // place cost that control 1.10x over three alternated rounds.
    //
    // THESE ROWS EXIST FOR A SPECIFIC MUTANT. Deleting the chain's `or_else` call for the wide
    // function is ANSWER-EQUIVALENT — the general fold returns identical rows, only slower — so it
    // SURVIVED every unit test and every fuzzer (item 1184's W6). The oracle asserts the two
    // functions hand off correctly by calling them directly, which cannot see a missing chain
    // entry. A number that moves is the only instrument that can, which is item 1177's lesson:
    // a win with no row is a win that quietly comes undone.
    name: 'query: hop min+max over a string [wide multi-agg]',
    ...onGraph(
      () => hopPairDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(x) RETURN min(x.name) AS lo, max(x.name) AS hi',
        ),
    ),
  },
  {
    // The DICTIONARY twin. Separate because it is different code — the arm marks which codes the
    // frontier reaches and then folds over the dictionary, comparing no string per node — and it
    // measured the faster of the two, so a regression in one need not show in the other.
    name: 'query: hop min+max over a dict [wide multi-agg]',
    ...onGraph(
      () => hopPairDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(x) RETURN min(x.city) AS lo, max(x.city) AS hi',
        ),
    ),
  },
  {
    // THE DEGREE-1 TWIN, and it watches item 1345's gate rather than a column type.
    //
    // Identical query to the string row above, on a fixture with ONE edge per node. The gate must
    // DECLINE the per-endpoint fold here and take the row walk: 87.49 -> 66.37 ms, 1.32x, with the
    // five-edge rows above as the controls it must not move (they measured 0.97x, flat).
    //
    // TWO WAYS TO MISREAD THIS ROW, BOTH FOUND BY MISREADING IT (item 1351).
    //
    // 1. ITS ABSOLUTE VALUE IS ONLY COMPARABLE WITHIN THE SAME `BENCH_ONLY` SELECTION. The same
    //    binary reads 74.0 among these four rows, 89.2 in the full sweep and 97.0 run ALONE — it
    //    gets SLOWER with fewer rows, because the siblings above exercise the same `min`/`max` hop
    //    code at degree 5 and warm it first. That is the opposite direction from the in-sweep
    //    inflation item 737 records, so neither correction applies to the other. Compare like
    //    selection with like, or the row reports a regression that is not there.
    //
    // 2. "CONVERGING ON THE FIVE-EDGE ROWS" IS NOT THE DISCRIMINATOR, though an earlier version of
    //    this comment said it was. The fold is nearly flat in degree (87.7 at degree 1 against
    //    110.3 at degree 5), so if the gate stopped declining this row would read ~87-89 — still
    //    well BELOW the five-edge rows' ~105-115. Being below them proves nothing.
    //
    //    THE CHECK THAT DISCRIMINATES is `hop-multi-agg-floor-probe` at `DEG=1`, comparing
    //    `ARM=single-str` (the accepted spelling) against `ARM=refused-edgevar` (which the gate's
    //    own admission rules force onto the row walk). Declining means the two agree, ~66-75 ms;
    //    a gate that stopped declining puts the accepted arm at the fold's ~87-89 instead.
    name: 'query: hop min+max at degree 1 [gate declines fold]',
    ...onGraph(
      () => hopSparseDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(x) RETURN min(x.name) AS lo, max(x.name) AS hi',
        ),
    ),
  },
  {
    // THE REFERENCE the change cannot reach: the same shape over a NUMERIC column, which the
    // byte-identical numeric entry still serves. If this row moves while the two above do not,
    // the cause is not item 1184.
    name: 'query: hop min+max over a number [ctl numeric multi-agg]',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) RETURN min(x.age) AS lo, max(x.age) AS hi'),
    ),
  },
  {
    // `ORDER BY c DESC LIMIT n` over a grouped count is the top-categories-by-count shape, and
    // the tally declined every `ORDER BY` until item 190 — 65.0ms through the general path
    // against 8.6ms tallied, because the sort reorders the groups BEFORE the window and the
    // tally did not sort. Its output is one row per GROUP, so this row guards that the sort
    // stays over the groups rather than over the input.
    name: 'query: top groups by count',
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (n:Person) LET a = n.age RETURN a, count(*) AS c GROUP BY a ORDER BY c DESC LIMIT 5',
        ),
    ),
  },
  {
    // Adding `ORDER BY` to a dedup cost 12.6x until item 189 — 146.8ms to sort the NINETY rows
    // the query returns, because every dedup fast path declined on `orderBy.length > 0` and the
    // general path then materialized and sorted all 200,000 input rows. Sorting a dedup by its
    // own projected value is a sort of the ANSWER, so this row guards that it stays one.
    name: 'query: distinct + order by',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (n:Person) RETURN DISTINCT n.age AS a ORDER BY a'),
    ),
  },
  {
    // NOT a traversal measurement any more, and the name said otherwise for a while. Both
    // engines now answer this from the edge bucket's size without walking anything (the 1-hop
    // count shortcut), so it reads ~0ms on both. Kept, renamed, as the GUARD for that shortcut:
    // if it ever returns to hundreds of ms the shortcut has stopped firing.
    name: 'count 1-hop [shortcut]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) RETURN count(*) AS c'),
    ),
  },
  {
    // THE UNDIRECTED SPELLING of the row above, which NOTHING in this corpus measured (item 743).
    // `-[:KNOWS]-` is not `-[:KNOWS]->`: it is a third variant of the direction enum, and the two
    // engines treat it completely differently.
    //
    // TS has a dedicated `undirectedHopCount` shortcut with an O(1) route — per-type bucket sizes
    // and a self-loop tally, `2*|E_t| - loops(t)` — which a prior item took from 1352 ms to 0.0 at
    // this size. NATIVE's degree fast path gates on `matches!(dir, Dir::Out | Dir::In)` and so
    // declines `Dir::Both` outright.
    //
    // A direction enum with three variants, a fast path covering two of them, and no bench row on
    // the third is exactly the shape item 736 found for row-returning var-length: the uncovered
    // variant is where the unpriced cost lives.
    name: 'count 1-hop UNDIRECTED',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]-(x) RETURN count(*) AS c'),
    ),
  },
  {
    // THE MIRROR of `count 3-hop quantified [TRAIL]`, and the row that found item 744.
    //
    // `<-[:KNOWS]-{3}` is the same traversal read backwards and NOTHING measured it. TS's
    // var-length count detector refused `rel.direction !== 'out'`, so the mirror took no fast
    // path at all while its forward twin used the level recurrence: at 20,000 vertices it read
    // 682.2 ms against 14.4, a 47.4x penalty for the spelling, while native — whose gate accepts
    // `Dir::Out | Dir::In` — was 1.4 ms either way. Three alternated rounds after the fix: clean
    // 682.2/708.2/692.5 against 12.0/13.0/13.7, ~53x, disjoint, with the forward row and the whole
    // ffi column flat.
    //
    // KEPT as the guard for that route. It is the repo's named bug class — "the planner recognized
    // one spelling and scanned for another that meant exactly the same thing" — and the answers
    // were correct the whole time, so only a timing row can see it come back.
    name: 'count 3-hop quantified MIRROR [TRAIL]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)<-[:KNOWS]-{3}(y) RETURN count(*) AS c'),
    ),
  },
  // AND THERE IS NO QUANTIFIED UNDIRECTED ROW, because the number is why (item 743).
  //
  // `MATCH (a:Person)-[:KNOWS]-{3}(y) RETURN count(*)` at 20,000 vertices: ts 4828.1 ms, ffi 99.0
  // — 48.78x — against the DIRECTED twin at the same N and depth, ts 14.4 and ffi 1.4 (item 732).
  // An undirected walk has twice the degree, so depth 3 visits 8x the paths; per PATH the
  // undirected spelling costs TS 41x more (5.8 -> 241 ns) and native 8.8x (0.56 -> 4.95).
  //
  // Native's refusal is DELIBERATE and reasoned: "from one node an undirected edge is traversable
  // two ways, so one edge-indexed traversal mask cannot represent both, and a self-loop sits in
  // both adjacency lists". What was never priced is what that refusal COSTS, and now it is.
  //
  // At the default N this row would be ~48 SECONDS on ts, so it stays out of the sweep for item
  // 732's reason: a regression sweep nobody runs catches nothing. Add it back temporarily to
  // re-price.
  {
    // A REAL adjacency walk: a predicate on the far endpoint defeats the bucket-size shortcut,
    // so every edge is visited, and the result is one row — so this measures traversal rather
    // than row materialization.
    //
    // The threshold was `> 500` until audit item 163, which matched NOTHING (ages are `i % 90`,
    // so 0..89) on the stated grounds that an empty result "does not reduce the work: the walk
    // and the predicate still happen for every edge". That is true of the TS engine and NOT of
    // native, and the ratio is this table's whole output. Measured across selectivities:
    //
    //            matches        ts   native    ratio
    //   > 500          0      95.3     1.47      65x
    //   > 85      44,440      94.4     1.51      63x
    //   > 45     488,840      92.6     1.51      61x
    //   >= 0     988,885     103.9     1.60      65x
    //
    // This row survives the correction — native is flat because it scans the `age` column once
    // either way — but its TWIN below did not, so both move to `> 45` to keep them comparable.
    //
    // PART OF THE TS NUMBER IS THIS FIXTURE'S INGEST ORDER, not engine overhead (item 1263).
    // `graphDoc` scatters BOTH endpoints, so neither adjacency index is in vertex creation order
    // and both per-vertex walks chase a scattered `Set` per survivor. Re-ingesting the SAME graph
    // — same degrees, same answers, only the edge order changed — moves the filtered side 3.9x:
    //
    //            edges in SOURCE order    edges scattered (this fixture)
    //   far        39.8 ms                  42.4
    //   start       9.8                      38.5
    //
    // Keep the scatter: it is the shape a reloaded snapshot has, and it prices both ends alike.
    // But do not read the TS column as pure interpreter cost — a source-grouped ingest, which is
    // what a CSV or an export sorted by subject produces, is four times cheaper on the side being
    // filtered. The ~40 ms is a real number for THIS layout and an overstatement of the floor.
    name: 'traverse 1-hop + filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) WHERE x.age > 45 RETURN count(*) AS c'),
    ),
  },
  {
    // The same question with the predicate on the START node instead of the far one. The table
    // had no row of this shape, which is why the TS engine evaluated it per edge unnoticed (item
    // 114). Keep both: a change can help one and not the other.
    //
    // THIS IS NO LONGER A DIFFERENT COST CLASS, and the line that said so was stale for ~1100
    // items (item 1263). It read: "a start-only predicate can be decided once per vertex and
    // multiplied by that vertex's degree, so it scales with the vertex count where the row above
    // scales with the edge count." True when item 114 wrote it; item 137 then gave the FAR side
    // the same per-vertex walk (`farOnlyHopCount`), so both rows are O(V + survivor degree) now.
    //
    // Measured rather than reasoned, on a predicate that keeps NOTHING — which costs a vertex
    // walk its 200k visits and an edge scan its 800k: far 4.1 ms, start 4.6 ms. Both are the
    // vertex walk. What still separates the two rows in `graphDoc` is adjacency LOCALITY, and it
    // FLIPS when the edges are ingested in target order, so it is a property of the fixture and
    // not of either side. See the note on the row above.
    //
    // THIS is the row the `> 500` threshold was misreporting (audit item 163). Deciding a
    // start-only predicate per vertex and multiplying by degree means native's cost scales with
    // how many starts MATCH — so an empty predicate measured the cost of expanding nothing:
    //
    //            matches        ts   native    ratio
    //   > 500          0      81.8     0.20     409x
    //   > 85      44,440      82.6     0.41     201x
    //   > 45     488,840      73.7     2.39      31x
    //   >= 0     988,885    ~103.9     4.73     ~22x
    //
    // A 13x spread in the headline ratio from the threshold alone, and the empty end of it was
    // quoted as "the single widest gap in the cross-engine bench" (item 129). `> 45` keeps
    // roughly half the edges, so both engines do real work and the ratio means something.
    name: 'traverse 1-hop + start filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) WHERE a.age > 45 RETURN count(*) AS c'),
    ),
  },
  {
    // The TWO-hop form of the row below. A correlated `COUNT{}` ran the general matcher per outer
    // row — 4943ns against 891 after item 212 answered it as a degree-of-degrees via `twoHopSide`,
    // the same helper item 206's two-hop walk uses for its far leg. Three or more segments still
    // decline, so this is the deepest shape the shortcut takes.
    name: 'query: 2-hop subquery item',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (n:Person) WHERE n.age > 60 RETURN COUNT { MATCH (n)-[:KNOWS]->(m)-[:KNOWS]->(f) } AS c',
        ),
    ),
  },
  {
    // A filtered node scan projecting a SUBQUERY. Item 204 applied one guard to both the
    // predicate and the items, so a subquery ITEM declined the node-scan path and took the
    // general pipeline — a whole-label scan to serve the surviving rows. The predicate must stay
    // strict (item 175 orders its conjuncts so a faulting subquery is never reached), but an item
    // is evaluated once per SURVIVING row on either path. 94.3ns a scanned vertex to 35.0, of
    // which a one-hop COUNT{} item showed only ~4ns was the subquery itself (audit item 208).
    name: 'query: subquery item',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (n:Person) WHERE n.age > 60 RETURN COUNT { MATCH (n)-[:KNOWS]->(x) } AS c',
        ),
    ),
  },
  {
    // A START-FILTERED one-hop PROJECTION. `carriedWhere` refused a clause `WHERE` that did not
    // read the far end, so this declined the fused walk entirely and went to the general path —
    // correct while the walk did not seed (item 177 measured the walk at 3966us against the
    // general path's 49.6 on an indexed graph), and wrong once it does. Item 207 seeds instead of
    // declining and gates per START VERTEX: 51.8ms to 17.0 on 20,000 users, with the indexed case
    // unchanged at 0.6ms.
    name: 'traverse 1-hop project + start filter',
    ...onGraph(
      () => hopPairDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) WHERE a.age > 60 RETURN x.name AS n'),
    ),
  },
  {
    // A START-FILTERED two-hop count. `patternCountOf` declined any predicate on a two-segment
    // pattern, so this fell to the general pipeline while the one-hop form had had a per-vertex
    // walk since item 129: 52.6ms against 14.0 on 20,000 users (audit item 206). The filter is
    // selective on purpose — that is what the walk exploits, rejecting a start before it expands
    // the start's adjacency at all.
    // THE UNGATED CONTROL, which did not exist until item 749 and is the row this family most
    // needed. `try_nhop_sweep_count` must NOT take an ungated shallow chain — item 301 measured
    // the sweep LOSING 1.50x to the three-segment product when there is nothing to filter, and
    // the code says so: "the tuned degree-product arms own the ungated shallow chains and this
    // must not steal them". There was no row for it, so a condition that admitted the ungated
    // case would have stolen it invisibly — which is exactly what item 749's first probe
    // (`2 => true`) did before this row caught it.
    // THE `_ => true` ARM'S FIRST COVERAGE (item 750). `try_nhop_sweep_count` takes FOUR or
    // more hops unconditionally — gated or not — and no row exercised a fixed 4-chain at all; the
    // only 4-hop row in the corpus is the QUANTIFIED `->{4}`, which is different machinery.
    //
    // Unlike two and three hops, where the tuned degree-product arms own the ungated chain (items
    // 301/306, guarded by `count 2-hop`), at four the sweep SHOULD own it: routing this row to the
    // product arms instead costs **55.5 ms against 7.0 — a 7.9x loss** — while the gated row below
    // is unchanged at 4.9/5.0. So the arm is verified rather than assumed, and the two rows are
    // what would notice if that ownership ever flipped.
    name: 'count 4-hop',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c)-[:KNOWS]->(d)-[:KNOWS]->(x) RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'count 4-hop + start filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c)-[:KNOWS]->(d)-[:KNOWS]->(x) WHERE a.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'count 2-hop',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c) RETURN count(*) AS c'),
    ),
  },
  {
    name: 'count 2-hop + start filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c) WHERE a.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    // The MIDDLE-filtered sibling of the row above, and the cheaper question of the two: the
    // degree product already iterates middles, so this gates each one ONCE and multiplies the two
    // degrees of the survivors, where a start filter costs the product its start factor. It was
    // refused for the start case's reason and fell to the row pipeline — 2331.7ms, 1447ns a
    // counted path, the worst shape in the corpus (audit item 219).
    name: 'count 2-hop + mid filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c) WHERE b.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    // The third position, and the one with no walk of its own: counting `a->b->c` is counting
    // `c<-b<-a`, so an END-filtered count is the START-filtered question written backwards and
    // the existing walk answers it once the planner reverses the pattern. The forward spelling was
    // 2363.5ms against the hand-reversed spelling's 118.1 — 20x for the same question and the same
    // answer (audit item 220).
    // THREE segments, which the count ladder stopped short of entirely — so this fell to the row
    // pipeline at 13.2 SECONDS, the slowest shape in the corpus, 529ns a counted path against the
    // two-segment tally's 21. The two-segment product iterates the middle VERTEX; one position
    // along the interior is an EDGE, and the count is the sum over middle edges of
    // indeg(b) x outdeg(c) (audit item 221).
    // The interior-filtered sibling, and the cheapest of the four filtered three-hop positions:
    // the product's walk ITERATES the second position, so a constraint there is gated once per
    // vertex and prunes before either degree is read. It fell to the row pipeline at 9360.5ms,
    // where the inline spelling of the same question took 3945.9 and the inline EQUALITY 560.7 —
    // three readings of one query, 13.3x apart (audit item 222).
    name: 'count 3-hop + interior filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c)-[:KNOWS]->(d) WHERE b.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    // The START of the same three-hop chain. Item 306 routed the END and left this ENUMERATING —
    // 141.3ms against 16.3 for the same chain unfiltered at 20,000 vertices, where native
    // answered it in 0.34, a 415x cross-engine gap on one position of one depth that no bench row
    // was looking at. Item 307 routes it (7.4x). An INTERIOR gate at this depth is deliberately
    // not routed: it makes the degree product faster than its own unfiltered self, which
    // `count 3-hop + interior filter` above is the row for.
    name: 'count 3-hop + start filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c)-[:KNOWS]->(d) WHERE a.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    // The END of the same three-hop chain, which NO degree product can carry: a product answers
    // its last hop as a weighted sum of DEGREES, and a degree cannot say which of a vertex's
    // edges land somewhere that passes. So this shape declined every count arm and ENUMERATED in
    // both engines — the cliff items 303 and 305 moved rather than closed, and the row that was
    // missing while they moved it. At 20,000 vertices of degree 3 it was ts 668.3ms against 19.5
    // for the same chain unfiltered, and native 4.21 against 0.32; item 306 routes it to the
    // way-count sweep instead (ts 14.6x, native 5.2x).
    name: 'count 3-hop + end filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c)-[:KNOWS]->(d) WHERE d.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'count 3-hop',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c)-[:KNOWS]->(d) RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'count 2-hop + end filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c) WHERE c.age > 60 RETURN count(*) AS c',
        ),
    ),
  },
  {
    // VAR-LENGTH, the pair. Item 573 gave TS a degree-arithmetic rung for a bounded `{m,n}`
    // count and item 583 taught it to carry an endpoint PREDICATE; neither shipped a watcher, so
    // a regression on either would have shown up nowhere. The two rows are a PAIR for the reason
    // item 581's was: a filtered row alone cannot say whether a regression is the predicate or
    // the walk underneath it, and the GAP between them is the number that matters. They should
    // sit within ~2x of each other — the filtered one pays one predicate per reached endpoint
    // over the same degree product, and measured 429.35 against 200.25 here. Before 583 it was
    // 2446.99, because it declined the rung and enumerated all 6,000,000 paths: 5.7x, two
    // alternated rounds, with the unfiltered row as the control that stayed flat.
    //
    // Both rows are FLAT IN PATH COUNT, which is how you can tell from the table alone that the
    // rung is being taken: at 200,000 vertices they read 189 and 397 with 3 edges/node against
    // 187 and 379 with 5, where the path count went 2.4M to 6.0M. Enumeration would have tracked
    // the paths. THE ~2x BELOW IS HISTORY, AND SO IS THE LEVER IT NAMED (item 1083).
    //
    // Written at items 583/584, it said: the filtered row is ~2x the plain one because the LAST
    // hop can no longer be a degree — a degree cannot say which of a vertex's edges land
    // somewhere that passes — so it enumerates that hop; native pays 4.3 against 4.0 because it
    // precomputes a per-node passing out-degree (item 570's `node_pass_mask`), and doing the same
    // in TS was "the open lever this pair exists to watch".
    //
    // ITEM 585 LANDED IT AND ITEM 1788 DELETED IT AS UNREACHABLE — the numbers below are a
    // RECORD, not the behaviour of today's engine. `takesTheLevelRecurrence` sends every
    // `max >= 2` spec to `walkLevelCount` before the inversion's gate (which itself required
    // `max >= 2`) could be read, so it was orphaned by items 588/699 and never fired again. It was
    // SUPERSEDED rather than lost: the selectivity ratio item 584 measured (1.26x) is unchanged on
    // `walkLevelCount`, but in milliseconds rather than hundreds of them.
    //
    // ITEM 585 LANDED IT. `varLengthDegreeCount` now accumulates the second hop BACKWARDS when
    // that is cheaper — for each passing `z`, every in-edge of `z` adds one to its source's
    // count, costing one visit per edge INTO a passing vertex, which scales with selectivity:
    // the property the forward walk lacks. Measured isolated, ONE ROW PER PROCESS, three rounds:
    //
    //   plain      144.3 / 145.0 / 149.1 ms
    //   + filter   146.9 / 151.1 / 148.3      ->  1.02-1.06x, NOT ~2x
    //
    // against the 189/397 and 187/379 recorded above. The PAIR still earns its place as a
    // regression watcher — a reopened 2x would mean the inversion stopped being chosen — but the
    // ratio to watch is ~1.0x, and reading ~2x as healthy would HIDE that regression.
    //
    // AND DO NOT READ THESE TWO FROM A FULL SWEEP — AND NOT THE RATIO EITHER (corrected at item
    // 1100). Item 1083 wrote that "the ratio survives it because both rows pay it", and the next
    // full sweep refuted that in one line: the two rows pay DIFFERENT inflation.
    //
    //                      isolated (3 rounds)   in-sweep   inflation
    //   plain                 144.2 143.8 142.4     225.9      1.58x
    //   + end filter          148.8 148.5 148.5     274.1      1.85x
    //   ratio                        1.04x           1.21x
    //
    // So a sweep reading of ~1.2x is this pair's HEALTHY value and ~1.0x is its isolated one. Read
    // it the wrong way round and a sweep's 1.21x looks like a regression that is not there, or a
    // real 1.2x regression looks like inflation. The filtered row pays more inflation because it
    // does strictly more work per rep (a predicate per reached endpoint), so it is the more
    // sensitive of the two to whatever the preceding rows did to the machine.
    //
    // THE RULE IS THE ONE CLAUDE.md ALREADY GIVES FOR THESE ROWS: isolate them. `BENCH_ONLY` is
    // one flag, and a ratio measured across two differently-inflated rows is not a ratio.
    name: 'count var-length 1-2 hops',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->{1,2}(y) RETURN count(*) AS c'),
    ),
  },
  {
    name: 'count var-length 1-2 hops + end filter',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->{1,2}(y WHERE y.age > 60) RETURN count(*) AS c',
        ),
    ),
  },
  {
    // DEPTH, and the WALK mode that unlocks it (item 587). The degree algebra was bounded at
    // `max <= 2` by the trail correction; a WALK forbids nothing, so its count obeys a level
    // recurrence at any depth. This row is the watcher for that route — and WALK is the GREMLIN
    // mode, since `repeat()` lowers to `PathMode::Walk`, so a regression here would show up as
    // `g.V().repeat(out()).times(3)` getting slow rather than as an ISO-spelling curiosity.
    //
    // THE 38.87 -> 3.97 TABLE BELOW IS NATIVE BEFORE -> NATIVE AFTER, NOT ts-vs-native.
    // Item 1084 read it as a cross-engine pair because 38.87/3.97 = 9.79 matches the stated ratio
    // — but so does a before/after, the arithmetic cannot tell them apart, and item 587 is a RUST
    // change (`exec/fastpath.rs`). Its commit says what TS was on this row: **8362.9 ms**, "the TS
    // engine has no depth-3 rung at all, so it enumerates", against ffi 5.6 and wasm 11.7.
    //
    // So TS's history on this row is 8362.9 ms at item 587 -> ~141 ms isolated today (item 588 gave
    // it the level recurrence): a 59x IMPROVEMENT, and there is no regression here. Anyone comparing
    // a TS reading against 38.87 is comparing it to an old NATIVE number.
    //
    // Measured at 200,000 vertices / 600,000 edges, three alternated rounds, NATIVE before -> after:
    // WALK `{1,3}` 38.87ms -> 3.97 (9.8x), `{1,4}` 104.44 -> 5.01 (20.9x),
    // `repeat(out()).times(4).count()` 103.40 -> 4.39 (23.6x). Its PAIR is the depth-2 row above:
    // the two should stay within ~2x of each other, because the recurrence costs one pass per level,
    // and a gap that grows means the route stopped being taken. Isolated today that pair reads
    // 140.4/140.9/142.1 against 144.3/145.0/149.1 — 0.96x, so the route is being taken.
    name: 'count var-length 1-3 hops [WALK]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH WALK (a:Person)-[:KNOWS]->{1,3}(y) RETURN count(*) AS c'),
    ),
  },
  {
    // THE ONLY VAR-LENGTH ROW HERE THAT ENUMERATES. Every `count(*)` var-length row above
    // takes a shortcut and never enters `trailEnds`'s flat walk — verified by throwing at its
    // entry (item 736): `{1,2}`, `{1,3}`, the end-filtered form and the WALK form all ANSWER.
    // A ROW-RETURNING var-length query enumerates at EVERY depth, which is the shape this row
    // covers and the one the whole corpus was missing.
    //
    // That absence cost something concrete: item 733 read its change as "neutral on the shallow
    // standing rows" when those rows cannot reach the code it changed — the unreachability null
    // of items 721-723, drawn in the very entry that cited them.
    //
    // START-FILTERED so it stays a bench row rather than a bulk dump: `age` is `i % 90`, so
    // `a.age = 7` takes ~N/90 sources, and `{1,3}` over degree 5 is 155 paths each — ~344k rows
    // at the default N. `y.age` is PRESENT on every node (unlike `name`, item 726), so this
    // prices a real property read and not an absent one.
    name: 'project var-length 1-3 hops + start filter [ENUMERATES]',
    ...onGraph(
      () => graphDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person WHERE a.age = 7)-[:KNOWS]->{1,3}(y) RETURN y.age AS c'),
    ),
  },
  {
    // THE DEFAULT SPELLING, which nothing watched until item 601. `parsePathMode` returns `trail`
    // when no mode keyword is given, so `-[:KNOWS]->{3}` — the natural way to write this — is a
    // TRAIL, and the row above is the only one the harness carried. The two are not the same
    // query: the trail forbids reusing an edge, so it answers FEWER paths, and at this depth it
    // had no rung at all in either engine (ts 1071.55ms against native 15.81 on a 20,000-vertex
    // degree-5 fixture, item 600).
    //
    // Kept at a FIXED depth rather than `{1,3}` so the row prices the depth-3 correction itself
    // rather than averaging it with two levels that were already fast.
    name: 'count 3-hop quantified [TRAIL, the default]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->{3}(y) RETURN count(*) AS c'),
    ),
  },
  {
    // DEPTH 4, the boundary of items 600-602's correction. Item 600 said plainly that "depth 4 is
    // measurement only; its terms are not derived"; items 687-689 derived them by reducing depth 4
    // to the depth-3 count plus one correction, item 692 built that in TYPESCRIPT and item 693
    // built it in RUST AND WASM.
    //
    // BOTH ENGINES NOW TAKE THE CLOSED FORM HERE. This row's comment claimed for a while that
    // "ffi still enumerates at ~82ms" and that "native is the open half", and the row was NAMED
    // "TS only" — all three outlived item 693 by describing the state item 692 left behind. At
    // 20,000 vertices the recorded figures are ts 3365.6 -> 18.3 (190x, item 692) and ffi
    // 82.4 -> 10.5 (7.8x, item 693), both reproduced at item 732 as ts 18.2-18.6 and ffi 10.6.
    //
    // AND THOSE FIGURES ARE AT 20,000 VERTICES, WHICH IS NOT WHAT THIS ROW RUNS. The bench
    // default is `BENCH_N=200000`, where the same two rows read ts 264.6 and ffi 122.7 (item 732).
    // A figure quoted in a row's comment is only comparable to a run at the N it was measured at;
    // pass `BENCH_N=20000` to compare against the numbers above.
    name: 'count 4-hop quantified [TRAIL]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->{4}(y) RETURN count(*) AS c'),
    ),
  },
  // THERE IS DELIBERATELY NO DEPTH-5 ROW, and the reason is the measurement itself.
  //
  // Depth 5 is the first depth neither engine has a closed form for — native refuses it in the
  // `deep_trail` gate (`fastpath.rs`) and says why: `u4` is four disjoint cases and what they
  // need from the adjacency is unpriced, which is item 686's rule. So its cost is the prize for
  // deriving `u4`, and item 732 priced it by adding this row, measuring, and taking it back out:
  //
  //   20,000 vertices    depth 4 (closed form)    depth 5 (enumerated)
  //   ts                 18.6 ms                  16,325.9     878x
  //   ffi                10.6 ms                  402.9         38x
  //
  // I carried the row for one measurement on item 692's precedent — its depth-4 row was carried
  // as "unbuilt" before the formula existed, which is what made 692/693 measurable the moment it
  // landed. That precedent does NOT transfer. Unbuilt depth 4 cost 82 ms on ffi; unbuilt depth 5
  // costs 16.3 SECONDS on ts at a tenth of this bench's default N, so at `BENCH_N=200000` over
  // five reps it would add something like a quarter-hour to a routine sweep. The corpus's slowest
  // row today is 13.2 s TOTAL. A regression sweep nobody runs because it takes a quarter-hour
  // catches nothing, so the number lives here and in item 732 instead of in the sweep.
  //
  // To re-price it, add the row back temporarily rather than reaching for `BENCH_N=200000`.
  {
    // The other half: the same walk, but PROJECTING an endpoint property, so 1,000,000 rows are
    // built. Traversal plus the row pipeline, which is the shape a user actually runs.
    // `x.name` IS ABSENT ON EVERY NODE OF `graphDoc` — its nodes carry only `age` (item 726).
    // So this row and the two below project a million NULLS, not a million strings: they price the
    // hop, the row plumbing and an absent-property read, NOT a property read.
    //
    // It matters most for `+ order by`, which therefore sorts a million IDENTICAL keys. Native
    // does that in ~1.4 ms (69.3 against 70.7 in an isolated probe) while TS pays ~155 — and the
    // 155 is NOT the comparisons: an all-equal short-circuit was built and measured 1.05x against
    // controls at 1.06-1.18x, because the real cost is being forced to MATERIALIZE a million rows
    // that the unordered row streams lazily. Read `+ order by` as "materialize + sort", and know
    // that its sort term is near zero on this fixture.
    //
    // Left pointing at `name` rather than repointed at `age`, so every figure recorded against
    // these row names stays comparable — the same call item 356 made about `decode ndjson`.
    // THESE THREE ROWS PROJECTED AN ABSENT PROPERTY AND SO MEASURED NOTHING (item 1716).
    // They read `x.name`, and `graphDoc`'s nodes carry ONLY `age` — `propOf` is
    // `bound?.properties?.[key] ?? null`, so every one of 1,000,000 rows was `null`: no property
    // read, no string, no dictionary, and in the `order by` row a sort of a million NULLS. Verified
    // directly: 10,000 of 10,000 rows null on a graphDoc-shaped fixture, 0 of 10,000 for `x.age`.
    //
    // EVERY NUMBER RECORDED FOR THESE THREE ROWS BEFORE ITEM 1716 IS VOID, the same way item 94
    // voided every row that was secretly timing a decode. Nothing can be compared across the change.
    //
    // The fix is `hopPairDoc`, whose topology is IDENTICAL — same `from`/`to` formulas, same five
    // edges per node, so row counts and walk shape do not move — and which adds a UNIQUE `name`
    // plus an eight-value `city` to each node. Its edges drop `w`, which none of these three reads.
    //
    // HOW IT WAS FOUND: item 1711's string-sort specialization measured 1.17x-1.69x on five
    // fixtures and moved the `order by` row 1.01x-1.03x. Four hypotheses died first (a different
    // sort site, the sort's share, the string shape, dispatch pollution from a sibling sorted row),
    // and what found it was replicating this fixture EXACTLY and getting the win — which proved
    // the replica was not a replica. A specialization that declines an all-null column is correct;
    // the row was wrong.
    name: 'traverse 1-hop project',
    ...onGraph(
      () => hopPairDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) RETURN x.name AS n'),
    ),
  },
  {
    // THE SAME HOP PROJECTION, SORTED (item 607). The row above is its unordered reference and
    // the control for it: a change admitting the sort must move this row and leave that one
    // alone. Sorting also forces the START-DRIVEN walk, because the far-driven one reorders rows
    // deliberately and tie order under `ORDER BY` is observable between the engines — so this row
    // additionally watches that the locality win is given up only where order matters.
    name: 'traverse 1-hop project + order by',
    ...onGraph(
      () => hopPairDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(x) RETURN x.name AS n ORDER BY n'),
    ),
  },
  {
    /*
     * **TWO RUNGS SHIPPED THIS SESSION WITH NO ROW TO GUARD THEM** (item 2145): item 2123 took
     * `OPTIONAL MATCH` + `GROUP BY` from 307.8 to 29.0 ms (10.6x) and item 2124 the FAR-keyed variant from
     * 358.3 to 111.3 (3.22x). `tools/bench.ts` already quotes the rule that makes this a defect — item 1177's
     * *"a win with no row is a win that quietly comes undone"* — and item 1184's rows exist for exactly
     * this reason: deleting a chain entry is ANSWER-EQUIVALENT and survives every test and every fuzzer.
     *
     * ON `optionalDoc`, NOT `graphDoc`: half the anchors must have NO out-edge or the OPTIONAL and
     * plain forms are the same question. See that fixture's note.
     */
    name: 'query: OPTIONAL + GROUP BY [item 2123]',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(b) RETURN a.k AS g, count(*) AS c',
        ),
    ),
  },
  {
    // The FAR-keyed twin (item 2124): each EDGE lands in the group its own far end names, and an
    // unmatched anchor contributes one row to the NULL group. A different walk, so a separate row.
    name: 'query: OPTIONAL + GROUP BY, far key [2124]',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(b) RETURN b.k AS g, count(*) AS c',
        ),
    ),
  },
  {
    // The UNGROUPED sibling (`optionalHopCount`), and the control for the two above: a change admitting
    // the grouped forms must move them and leave this one alone.
    name: 'query: OPTIONAL plain count',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(g, 'MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(b) RETURN count(*) AS c'),
    ),
  },
  {
    /*
     * `UNION ALL` HAS NO ROW ANYWHERE EITHER, and item 2145 measured it as FREE — 43.97 ms for both
     * arms against 49.6 for the two run separately, so the concatenation costs less than nothing (the
     * arms share work). The row exists to keep it that way, not because it is slow.
     */
    /*
     * THE DEDUPING TWIN, added at item 2147 to guard its own 5.55x. That item pushed the DISTINCT into
     * each arm of a non-`ALL` set operator — `DISTINCT(A ∪ B) = DISTINCT(DISTINCT(A) ∪ DISTINCT(B))` — so
     * each arm yields its distinct values instead of its whole row set. The `UNION ALL` row below is
     * its control: the rewrite must NOT touch it, and a row count there is the only thing that can see a
     * violation (deduping an `ALL` operator is a WRONG ANSWER the deduping forms would hide).
     */
    /*
     * DEEP PAGING, added at item 2148 — the last of item 2145's five unbenched features. That item
     * CLOSED it by measurement rather than building: `ORDER BY k LIMIT 10` costs 4.97 ms against a
     * scan-all-rows floor of 9.93, so the bounded path genuinely avoids materializing, and a deep `SKIP`
     * is a near-full sort BECAUSE IT MUST BE. The row exists to catch a regression in that routing, not
     * because a win is expected.
     */
    /*
     * `ANY SHORTEST`, the last of item 2145's five unbenched features. Item 2149 took it 1.32x at
     * depth 12 by walking the typed adjacency bucket directly in the BFS instead of through `expand`'s
     * `{ edge, node }` generator — the saving is the WRAPPER OBJECT, not the lookup, which `expand`
     * already did the same way.
     */
    /*
     * THE NO-`WHERE` TWIN, added at item 2151 with its own rung — `ANY SHORTEST` + `count(*)` answered
     * from the BFS's reachable set rather than the general matcher, 3.11x at depth 1. The row below
     * keeps a `WHERE`, which that rung DECLINES, so the two rows together guard both arms.
     */
    /*
     * `sum()` OVER A HOP — and `sum`/`avg` had NO bench row at all before item 2157, found by
     * screening 40 features for coverage (the method that produced items 2146 at 33x and 2147 at 5.5x).
     *
     * **IT COSTS MORE THAN MATERIALIZING EVERY ROW IT AGGREGATES.** Over this fixture's hop:
     *
     * ```text
     *     count(*)  [a counter rung]      0.00 ms
     *     PROJECT b.k (300,000 rows)     19.82
     *     max(b.k)                       19.43-29.9     <- sane
     *     sum(b.k)                      108.4-110.0     <- 3.6x max
     *     sum(1)   [no property read]     48.25         <- the PATH alone is 3.7x max(1)'s 12.88
     * ```
     *
     * `sum`/`avg`/`collect`/`stddev_*` are `ORDER_SENSITIVE_AGGREGATES`, which forces the
     * start-driven walk — and that is REQUIRED, not an oversight: float addition is not associative, so
     * summation order is load-bearing for byte-identity with the Rust engine. What is NOT required is
     * materializing 300,000 `Row`s before aggregating them, which is where item 2157 left the lever.
     * The `max` row below is the control: same clause, same rows, a sane cost.
     */
    /*
     * THE PATH ACCESSORS, which had no bench row before item 2160 — found by the same
     * unbenched-feature screen that produced items 2146, 2147 and 2157.
     *
     * **BINDING A PATH IS FREE; READING IT COSTS 24-28x PROJECTING A PROPERTY** over the same
     * 300,000 rows:
     *
     * ```text
     *     p bound, accessor UNUSED       0.00 ms   <- elided entirely
     *     p bound, projecting b.k       13.97      <- the fast hop-projection rung
     *     p bound, nodes(p)            332.25      <- ~1.1 us PER ROW
     *     p bound, edges(p)            386.43
     * ```
     *
     * A profile says why: the property arm shows `projectRow`/`walkRows` (the rung), and the
     * `nodes(p)` arm shows `walkSegments` 30.5%, `withBinding` 14.8%, `matchPattern` 8.4% — **the
     * GENERAL MATCHER**. Reading the path drops the query off the rung, the same shape item 2151
     * fixed for `ANY SHORTEST`. For a SINGLE-segment path, `nodes(p)` is `[a, b]` and `edges(p)` is
     * `[edge]`, all three already in hand during the walk — so 1.1 us/row is overhead, not allocation.
     *
     * The ratio against a plain hop COUNT is meaningless (that is a counter rung at 0.00 ms); the
     * property-projection row below is the reference that isolates the accessor.
     */
    name: 'query: nodes(p) on a 1-hop path [2160]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH p = (a:Person)-[:KNOWS]->(b) RETURN count(nodes(p)) AS c'),
    ),
  },
  {
    // `b.age`, NOT `b.k` (item 2882): `graphDoc` has no `k`, so this control measured the ABSENT-key
    // path (ffi 9.24 ms) instead of "path bound but unread" (1.88, identical to the pathless spelling)
    // — item 2402's mistake on its siblings, missed here. The absent-key path has its own row.
    name: 'query: path bound, project a prop [2160 ctl]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH p = (a:Person)-[:KNOWS]->(b) RETURN count(b.age) AS c'),
    ),
  },
  {
    name: 'query: labels(a) over a scan [2160]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person) RETURN count(labels(a)) AS c'),
    ),
  },
  /*
   * **THESE FOUR ROWS QUERIED `b.k`, WHICH `graphDoc` DOES NOT HAVE (item 2402).** Its nodes
   * carry ONLY `age` (see its builder above), so `sum(b.k)` answered **0** and `max(b.k)` answered
   * **null** — verified directly on a graphDoc-shaped fixture. Every value was discarded by
   * `nonNull`, so the rows measured the ABSENT-KEY path under names that read as the aggregate path,
   * and three items priced work against them: item 2157's 3.6x nomination, item 2159's 1.09x ship,
   * and item 2401's headline, which read 11.5x here against **4.0-4.9x** on a column that exists.
   *
   * So the aggregate rows now use `age`, and the absent-key shape keeps a row OF ITS OWN rather
   * than masquerading as the other. Both are real questions; only one was being asked.
   */
  {
    name: 'query: sum over a hop [2157, real column since 2402]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(b) RETURN sum(b.age) AS c'),
    ),
  },
  {
    name: 'query: max over a hop [2157 control, real column since 2402]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(b) RETURN max(b.age) AS c'),
    ),
  },
  {
    // The shape the four rows were accidentally measuring, kept deliberately: an aggregate whose
    // column is absent on every element still walks every row to discover that.
    name: 'query: sum over a hop, ABSENT key [item 2402]',
    ...onGraph(
      () => graphDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person)-[:KNOWS]->(b) RETURN sum(b.k) AS c'),
    ),
  },
  {
    name: 'query: sum over a scan [2157, real column since 2402]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person) RETURN sum(a.age) AS c'),
    ),
  },
  /*
   * LITERALS, NOT PARAMS, and not by preference: this bench's `e.query(g, text)` takes TWO arguments —
   * there is no params channel — so a `$id` row reads `n/a` on every engine because the name is unbound.
   * The literal list is also the shape item 1315 actually shipped and measured (`element_id(n) IN
   * [...]`), so it is the more faithful guard. The 10k list makes a ~90 KB query text, parsed ONCE and
   * then served by the parse cache (item 2271 raised its cap to 512).
   */
  /*
   * THE GQL ID SEED, WHICH NO INSTRUMENT IN THIS REPO COVERED (item 2377).
   *
   * `element_id` appears 49 times in `CLOSED.md` and ZERO times in `tools/bench.ts`, `tools/spelling-probe.ts` and
   * `tools/bench-usage.ts` — so item 1315's seeding ship (**614x** for the `=`-chain and **1276x** for
   * `element_id(n) IN [...]`) had nothing guarding it, and a regression in `seedHints` would have been
   * invisible to every bench and probe here. That is the third coverage hole found in three items; items
   * 2375 and 2376 closed the Gremlin ones.
   *
   * MULTI-ID for the measurable row, for the reason item 2375 gives: one seek answers 0 or 1 rows in
   * ~200 ns and prints as `0.0`. The single-id row is kept anyway because it is the shape the mandate's
   * "O(1) access to get a vertex or edge by id" names, and a route that stops seeding shows up there as a
   * jump from ~0 to a full scan.
   */
  {
    name: 'query: element_id = one id [seed, 2377]',
    ...onGraph(
      () => nodesDoc,
      (e, g) =>
        void e.query(g, "MATCH (n:Person) WHERE element_id(n) = 'v12345' RETURN n.age AS a"),
    ),
  },
  {
    name: 'query: element_id IN [10k ids] [seed, 2377]',
    ...onGraph(
      () => nodesDoc,
      (e, g) => void e.query(g, ID_IN_10K),
    ),
  },
  {
    name: 'query: ANY SHORTEST count, no WHERE [2151]',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH ANY SHORTEST (a:Person)-[:KNOWS]->{1,2}(b:Person) RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'query: ANY SHORTEST 1-6 hops [item 2149]',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH ANY SHORTEST (a:Person)-[:KNOWS]->{1,6}(b:Person) WHERE a.k = 1 RETURN count(*) AS c',
        ),
    ),
  },
  {
    name: 'query: ORDER BY + deep SKIP [item 2148]',
    ...onGraph(
      () => optionalDoc,
      (e, g) => void e.query(g, 'MATCH (a:Person) RETURN a.k AS k ORDER BY k SKIP 50000 LIMIT 10'),
    ),
  },
  {
    name: 'query: UNION of two hops [item 2147]',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b) RETURN b.k AS k UNION MATCH (a:Person)-[:KNOWS]->(b) RETURN b.k AS k',
        ),
    ),
  },
  {
    name: 'query: UNION ALL of two hops',
    ...onGraph(
      () => optionalDoc,
      (e, g) =>
        void e.query(
          g,
          'MATCH (a:Person)-[:KNOWS]->(b) RETURN b.k AS k UNION ALL MATCH (a:Person)-[:KNOWS]->(b) RETURN b.k AS k',
        ),
    ),
  },
];

const engines: Engine[] = [];

if (WANTED.has('ts')) {
  engines.push(tsEngine);
}

if (WANTED.has('ffi')) {
  if (existsSync(LIB)) {
    engines.push(nativeEngine('ffi', createFfiEngineBackend(LIB)));
  } else {
    console.warn(`skipping ffi: ${LIB} not found — run \`bun run build:rust\``);
  }
}

if (WANTED.has('wasm')) {
  if (existsSync(WASM)) {
    engines.push(
      nativeEngine('wasm', await createWasmEngineBackend(await Bun.file(WASM).arrayBuffer())),
    );
  } else {
    console.warn(`skipping wasm: ${WASM} not found — run \`bun run build:wasm\``);
  }
}

if (engines.length === 0) {
  console.error('no engines available');
  process.exit(1);
}

/**
 * Minimum of `REPS` runs, in milliseconds.
 *
 * THE SINGLE WARM CALL IS ADEQUATE HERE, AND IS NOT IN `tools/bench-usage.ts` — do not carry item
 * 752's conclusion across (item 753). There the unit is ONE small operation, so one warm call
 * tiers up almost nothing, two index columns run in one process at different warmth, and
 * best-of-batches cannot absorb it because the bias is BETWEEN the cells being compared: a
 * parse-dominated row read 1.26-1.52x in the warmer column, which made indexing look like it
 * SPEEDS UP a write.
 *
 * Here the unit is a whole query over the fixture, so one call is a substantial warmup, and what
 * it leaves is absorbed by the min. Measured with `BENCH_REPS=1` against the default 5:
 *
 *   count 3-hop                        353.3 -> 312.5   (1.13x)
 *   query: project the element [ts lazy]  7.9 ->   6.6   (1.20x)
 *   traverse 1-hop + filter             44.6 ->  40.9   (1.09x)
 *
 * So the first timed run is 9-20% slow and the MIN discards it. The property that matters is not
 * the size of that residual but that **every column pays it identically** — each engine gets its
 * own warm call and its own min — so an engine-vs-engine ratio is not a warmth comparison. The
 * same holds for an A/B across two BUILDS, which runs each arm in its own process.
 */
const best = (f: () => void): number => {
  f(); // warm — see above for why one call is enough at this unit size

  let ms = Infinity;

  for (let i = 0; i < REPS; i++) {
    const t = Bun.nanoseconds();

    f();
    ms = Math.min(ms, (Bun.nanoseconds() - t) / 1e6);
  }

  return ms;
};

const base = engines[0].name;

console.log(
  `\n${N} nodes, ${REPS} reps, best of each. Engines: ${engines.map((e) => e.name).join(', ')}`,
);
console.log(`Ratios are how many times faster each engine is than ${base}.\n`);

// `ts/<engine>` — how many times FASTER that engine is than ts. The other direction
// (`<engine>/ts`) printed `0.00x` for every row where the gap is large, which is exactly
// where the number matters: once the shared decode came out of the timed region, the count
// and traversal rows went to 0.0-1.1ms against ts's 94-633ms and the ratio column said
// nothing at all.
const ratioHeads = engines
  .slice(1)
  .map((e) => `${base}/${e.name}`.padStart(12))
  .join('');
const header = `${['workload'.padEnd(30), ...engines.map((e) => e.name.padStart(11))].join('')}  ${ratioHeads}`;

console.log(header);
console.log('-'.repeat(header.length));

// ONE CASE PER PROCESS, which is what the repo's own rule asks for: "anything under ~10% needs
// its own isolated harness". Three separate items met that by hand before this existed, and item
// 307 needed it to attribute a 22% move on ONE row — a neighbour that runs first can warm the
// exact path the next case uses, so a multi-case probe cannot separate a regression from its
// neighbour's speedup (the `3 hop, count(d.k)` reading item 290 recorded).
// A trailing `$` makes it an EXACT match, which some rows need: `count 3-hop` is a substring of
// `count 3-hop + end filter` and two others, so there is no substring that selects it alone.
const ONLY = process.env.BENCH_ONLY;
const selectCases = (): typeof CASES => {
  if (ONLY === undefined) {
    return CASES;
  }

  if (ONLY.endsWith('$')) {
    const exact = ONLY.slice(0, -1);

    return CASES.filter((c) => c.name === exact);
  }

  return CASES.filter((c) => c.name.includes(ONLY));
};
const SELECTED = selectCases();

if (SELECTED.length === 0) {
  console.log(`BENCH_ONLY=${ONLY} matched no case`);
}

for (const c of SELECTED) {
  // REPORT the reason, do not just blank the cell. `n/a` on its own cannot tell an engine
  // that does not support a workload from a workload that is simply BROKEN — the group +
  // aggregate row sat at `n/a` on every engine because its query was invalid, which looked
  // exactly like "not supported here" and so measured nothing for as long as it was there.
  const failures: string[] = [];
  const times = engines.map((e) => {
    let ctx: unknown;

    try {
      ctx = c.setup?.(e);

      return best(() => c.run(e, ctx));
    } catch (err) {
      failures.push(`${e.name}: ${(err as Error).message.trim().split('\n')[0]}`);

      return Number.NaN;
    } finally {
      try {
        c.teardown?.(e, ctx);
      } catch {
        // a teardown failure must not be reported as a measurement failure
      }
    }
  });
  const cells = times.map((t) => (Number.isNaN(t) ? 'n/a' : t.toFixed(1)).padStart(11));
  const ratios = times.slice(1).map((t) =>
    Number.isNaN(t) || Number.isNaN(times[0])
      ? ''.padStart(12)
      : // A floored divisor: a row that lands under the clock's resolution would otherwise
        // divide by zero and print `Infinityx`.
        `${(times[0] / Math.max(t, 0.001)).toFixed(2)}x`.padStart(12),
  );

  console.log(`${c.name.padEnd(30)}${cells.join('')}  ${ratios.join('')}`);

  for (const f of failures) {
    console.log(`${' '.repeat(30)}  ! ${f}`);
  }
}
