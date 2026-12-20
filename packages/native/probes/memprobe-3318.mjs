import { createInterface } from 'node:readline';

// Item 3318: an ALLOCATION probe. JS runtimes expose no cumulative allocated-bytes counter, so this counts young-
// generation collections: run under
//   node --trace-gc --min-semi-space-size=16 --max-semi-space-size=16 probes/memprobe-3318.mjs | node probes/memprobe-3318.mjs --read
// Each Scavenge empties a fixed 16 MB nursery, so (scavenges x 16 MB) / runs is the allocation per query, to about one
// nursery of slack. Census fixture (item 3214's) at N=20,000 / fanout 8. ONLY=<substring> selects shapes.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';
import {
  Order,
  V,
  limit,
  order,
  outE,
  as_,
  count,
  elementMap,
  fold,
  group,
  hasLabel,
  out,
  path,
  project,
  select,
  toArray,
  traversal,
  valueMap,
  values,
} from '@lenke/gremlin';

const NURSERY_MB = 16;

if (process.argv.includes('--read')) {
  // Summarize a --trace-gc stream: count Scavenge / Mark-Compact lines between BEGIN and END markers.
  const rows = [];
  let cur;

  for await (const line of createInterface({ input: process.stdin })) {
    if (line.startsWith('BEGIN ')) {
      cur = { name: line.slice(6), sc: 0, mc: 0 };
    } else if (line.startsWith('END ')) {
      const [, ms, runs, emitted] = line.split(' ');

      rows.push({ ...cur, ms: Number(ms), runs: Number(runs), out: Number(emitted) });
      cur = undefined;
    } else if (cur && line.includes('Scavenge')) {
      cur.sc += 1;
    } else if (cur && line.includes('Mark-Compact')) {
      cur.mc += 1;
    }
  }

  console.log('   ms/run   MB/run  B/out-row  scav  m-c   out-rows  shape');

  for (const r of rows) {
    const mb = (r.sc * NURSERY_MB) / r.runs;
    const per = r.out > 0 ? ((mb * 1024 * 1024) / r.out).toFixed(0) : '-';

    console.log(
      `${r.ms.toFixed(1).padStart(9)} ${mb.toFixed(1).padStart(8)} ${per.padStart(10)} ${String(r.sc).padStart(5)} ${String(r.mc).padStart(4)} ${String(r.out).padStart(10)}  ${r.name}`,
    );
  }

  process.exit(0);
}

const g = new Graph();
const N = Number(process.env.N ?? 20000);

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? { n: i } : { k: i % 97, n: i },
  });
}

for (let e = 0; e < N * 8; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`),
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`),
    labels: ['E'],
    properties: { w: e % 5 },
  });
}

const t = traversal;
const gr = (f) => () => toArray(f(), g);
const gq = (text) => () => query(g, text);
const SHAPES = [
  ['M1 gremlin hasLabel(Q).out().path()', gr(() => t(V(), hasLabel('Q'), out('E'), path()))],
  ['M2 gremlin valueMap(n,k)', gr(() => t(V(), valueMap('n', 'k')))],
  ['M3 gremlin elementMap()', gr(() => t(V(), elementMap()))],
  [
    'M4 gremlin project(a,b).by(n).by(out().count())',
    gr(() =>
      t(
        V(),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), count())),
      ),
    ),
  ],
  [
    'M5 gremlin as(a).out().as(b).select(a,b).by(n)',
    gr(() => t(V(), as_('a'), out('E'), as_('b'), select('a', 'b').by('n'))),
  ],
  // Item 3345: a capped order over EDGES (streamTopByBys); a candidate losing to the heap root allocates nothing.
  [
    'M16 gremlin outE().order().by(w, desc).limit(5)',
    gr(() => t(V(), hasLabel('Q'), outE('E'), order().by('w', Order.desc), limit(5))),
  ],
  ['M6 gremlin out().values(n).fold()', gr(() => t(V(), out('E'), values('n'), fold()))],
  ['M7 gremlin group().by(k).by(count())', gr(() => t(V(), group().by('k').by(t(count()))))],
  ['M8 gremlin out().values(n)', gr(() => t(V(), out('E'), values('n')))],
  ['M9 gql a.n, b.n per edge', gq('MATCH (a)-[:E]->(b) RETURN a.n AS x, b.n AS y')],
  ['M10 gql path per edge', gq('MATCH p = (a:Q)-[:E]->(b) RETURN p')],
  ['M11 gql collect per start', gq('MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, collect(b.n) AS c')],
  ['M12 gql element return per edge', gq('MATCH (a:Q)-[:E]->(b) RETURN b')],
  ['M15 gql start-keyed grouped max', gq('MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, max(b.n) AS m')],
  ['M13 gql var-length path {1,2}', gq('MATCH p = (a:Q)-[:E]->{1,2}(b) RETURN p')],
  [
    'M14 gremlin repeat(out()).times(2).path()',
    gr(() => t(V(), hasLabel('Q'), out('E'), out('E'), path())),
  ],
];
// PROFILE=1: sample allocations (COLLECTED ones included) over the timed runs only, and print the top allocating
// frames (self bytes, then the nearest frame inside the engine's dist for each sample).
let session;

if (process.env.PROFILE === '1') {
  const { Session } = await import('node:inspector/promises');

  session = new Session();
  session.connect();
}

/** A sampled frame's label: its function, the last three segments of its file, and its line. */
const frameOf = (n) =>
  `${n.callFrame.functionName === '' ? '(anon)' : n.callFrame.functionName} ${n.callFrame.url.split('/').slice(-3).join('/')}:${String(n.callFrame.lineNumber)}`;
const only = process.env.ONLY;
const RUNS = 5;

for (const [name, run] of SHAPES) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  const outRows = run().length; // warm-up; output size
  const ms = [];

  console.log(`BEGIN ${String(name)}`);

  if (session !== undefined) {
    await session.post('HeapProfiler.startSampling', {
      samplingInterval: 1024,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
  }

  for (let r = 0; r < RUNS; r++) {
    const t0 = performance.now();

    run();
    ms.push(performance.now() - t0);
  }

  ms.sort((a, b) => a - b);
  console.log(`END ${ms[2].toFixed(1)} ${RUNS} ${outRows}`);

  if (session !== undefined) {
    const { profile } = await session.post('HeapProfiler.stopSampling');
    const self = new Map();
    const walk = (n) => {
      self.set(frameOf(n), (self.get(frameOf(n)) ?? 0) + n.selfSize);

      for (const c of n.children) {
        walk(c);
      }
    };

    walk(profile.head);

    const tot = [...self.values()].reduce((x, y) => x + y, 0);

    console.log(`  sampled ${(tot / RUNS / 1048576).toFixed(1)} MB/run`);

    for (const [k, v] of [...self].sort((x, y) => y[1] - x[1]).slice(0, 14)) {
      console.log(`  ${((100 * v) / tot).toFixed(1).padStart(5)}%  ${k}`);
    }
  }
}
