// Item 2946 probe: does `repeat(out()).times(k)` raise in TS Gremlin where native answers (and vice versa)?
// TS Gremlin's REPEAT_BUDGET counts traversers GLOBALLY; native's var-length counts hops PER SOURCE.
import { Graph } from '@lenke/core';
import {
  V,
  count,
  hasLabel,
  out,
  planToGremlin,
  repeat,
  sum,
  toArray,
  traversal,
  values,
} from '@lenke/gremlin';
import { deserialize } from '@lenke/serialization';

import { nativeBackend } from '../src/conformance-harness.js';
import { graphFromNdjson } from '../src/graph.js';

const N = Number(process.env.N ?? 50_000);
const F = Number(process.env.F ?? 4);
const L: string[] = [];

for (let i = 0; i < N; i++) {
  L.push(JSON.stringify({ type: 'node', id: `v${i}`, labels: ['P'], properties: { n: i % 101 } }));
}

for (let e = 0; e < N * F; e++) {
  const i = e % N;
  const to = (i * 7 + 3 + Math.floor(e / N) * 2654435761) % N;

  L.push(JSON.stringify({ type: 'edge', id: `e${e}`, labels: ['E'], from: `v${i}`, to: `v${to}` }));
}

const outcome = (f: () => unknown): string => {
  try {
    const r = f() as unknown[];

    return r.length > 1 ? `${r.length} rows` : JSON.stringify(r).slice(0, 60);
  } catch (error) {
    return `RAISES ${String(error).slice(0, 70)}`;
  }
};

// HUB=1 adds one vertex with 120 out-edges to vertices that also have degree ~120 (a 1.7M-walk source at k=3).
if (process.env.HUB === '1') {
  for (let h = 0; h < 120; h++) {
    for (let j = 0; j < 120; j++) {
      L.push(
        JSON.stringify({
          type: 'edge',
          id: `h${h}-${j}`,
          labels: ['E'],
          from: `v${h}`,
          to: `v${(h + j + 1) % 120}`,
        }),
      );
    }
  }
}

const nd = L.join('\n');
const ts = deserialize(nd, 'ndjson', new Graph());
const nat = graphFromNdjson(nativeBackend(), nd);

for (const k of [2, 3]) {
  for (const [name, plan] of [
    [
      `times(${k}).count()`,
      traversal(V(), hasLabel('P'), repeat(traversal(out('E'))).times(k), count()),
    ],
    [
      `times(${k}).values(n).sum()`,
      traversal(V(), hasLabel('P'), repeat(traversal(out('E'))).times(k), values('n'), sum()),
    ],
    [
      `times(${k}).values(n) ROWS`,
      traversal(V(), hasLabel('P'), repeat(traversal(out('E'))).times(k), values('n')),
    ],
    [
      `out x${k} values(n).sum()`,
      traversal(
        V(),
        hasLabel('P'),
        ...Array.from({ length: k }, () => out('E')),
        values('n'),
        sum(),
      ),
    ],
  ] as const) {
    console.log(
      name.padEnd(30),
      'ts:',
      outcome(() => toArray(plan, ts)).padEnd(40),
      'native:',
      outcome(() => nat.gremlin(planToGremlin(plan))),
    );
  }
}
