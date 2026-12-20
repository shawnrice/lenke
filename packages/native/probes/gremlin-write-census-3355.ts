// Item 3355 census AS: Gremlin WRITE throughput (property / addE / addV / drop over a frontier), on item 3214's
// fixture. A row may carry an untimed RESET run before each timed rep (create rows delete, delete rows create), so
// every rep does the same work. Warm = median of 3 after one cold run. ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  E,
  V,
  addE,
  addV,
  as_,
  constant,
  count,
  drop,
  has,
  hasLabel,
  limit,
  lt,
  outE,
  properties,
  property,
  run,
  traversal,
  values,
} from '@lenke/gremlin';

const g = new Graph();
const N = 200000;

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
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: ['E'],
    properties: { w: e % 5 },
  });
}

const t = traversal;
const exec = (tr: unknown): number => [...run(tr as never, g)].length;
const mkG = () => t(V(), hasLabel('Q'), has('n', lt(60000)), as_('a'), addE('G').from('a').to('a'));
const dropG = () => t(E(), hasLabel('G'), drop());
const mkT = () => t(V(), hasLabel('Q'), limit(20000), addV('T'));
const dropT = () => t(V(), hasLabel('T'), drop());
const rows: [string, () => unknown, (() => unknown)?][] = [
  ['AS1 hasLabel(Q).property(z, 1)', () => t(V(), hasLabel('Q'), property('z', 1))],
  [
    'AS2 hasLabel(Q).property(z, values(n))',
    () => t(V(), hasLabel('Q'), property('z', t(values('n')))),
  ],
  [
    'AS3 hasLabel(Q).property(z, outE().count())',
    () => t(V(), hasLabel('Q'), property('z', t(outE('E'), count()))),
  ],
  [
    'AS4 hasLabel(Q).outE(E).property(w2, 2) (400k edges)',
    () => t(V(), hasLabel('Q'), outE('E'), property('w2', 2)),
  ],
  [
    'AS5 hasLabel(Q).properties(z).drop()',
    () => t(V(), hasLabel('Q'), properties('z'), drop()),
    () => t(V(), hasLabel('Q'), property('z', 1)),
  ],
  ['AS6 addE(G).from(a).to(a) x20k', mkG, dropG],
  ['AS7 E().hasLabel(G).drop() x20k', dropG, mkG],
  ['AS8 addV(T) x20k', mkT, dropT],
  ['AS9 V().hasLabel(T).drop() x20k', dropT, mkT],
  [
    'AS10 hasLabel(Q).property(z, constant(3)) via traversal',
    () => t(V(), hasLabel('Q'), property('z', t(constant(3)))),
  ],
];
const only = process.env.ONLY;

for (const [name, mk, reset] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  try {
    if (reset) {
      exec(reset());
    }

    const c0 = performance.now();
    const out0 = exec(mk());
    const cold = performance.now() - c0;
    const ts: number[] = [];

    for (let r = 0; r < 3; r++) {
      if (reset) {
        exec(reset());
      }

      const s0 = performance.now();

      exec(mk());
      ts.push(performance.now() - s0);
    }

    ts.sort((x, y) => x - y);
    console.log(
      ts[1].toFixed(1).padStart(9),
      `cold ${cold.toFixed(1).padStart(7)}`,
      String(out0).padStart(7),
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 90), name);
  }
}
