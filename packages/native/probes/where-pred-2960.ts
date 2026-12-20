// Item 2960 probe: does the native parser accept `where(neq('a'))` / `where(eq('a'))`, and agree with TS?
import { Graph } from '@lenke/core';
import { V, as_, both, count, eq, in_, neq, out, toArray, traversal, where } from '@lenke/gremlin';
import { deserialize } from '@lenke/serialization';

import { nativeBackend } from '../src/conformance-harness.js';
import { graphFromNdjson } from '../src/graph.js';

const L: string[] = [];

for (let i = 0; i < 12; i++) {
  L.push(JSON.stringify({ type: 'node', id: `v${i}`, labels: ['P'], properties: {} }));
}

let e = 0;

for (const [a, b] of [
  [0, 1],
  [1, 0],
  [1, 2],
  [2, 3],
  [3, 1],
  [4, 4],
  [5, 6],
  [5, 6],
  [6, 5],
  [7, 8],
  [8, 9],
  [9, 7],
  [10, 11],
]) {
  L.push(
    JSON.stringify({ type: 'edge', id: `e${(e += 1)}`, labels: ['E'], from: `v${a}`, to: `v${b}` }),
  );
}

const nd = L.join('\n');
const ts = deserialize(nd, 'ndjson', new Graph());
const nat = graphFromNdjson(nativeBackend(), nd);

for (const [text, plan] of [
  [
    "g.V().as('a').out('E').out('E').where(neq('a')).count()",
    traversal(V(), as_('a'), out('E'), out('E'), where(neq('a')), count()),
  ],
  [
    "g.V().as('a').out('E').out('E').where(eq('a')).count()",
    traversal(V(), as_('a'), out('E'), out('E'), where(eq('a')), count()),
  ],
  [
    "g.V().as('a').both('E').both('E').where(neq('a')).count()",
    traversal(V(), as_('a'), both('E'), both('E'), where(neq('a')), count()),
  ],
  [
    "g.V().as('a').out('E').in('E').where(eq('a')).count()",
    traversal(V(), as_('a'), out('E'), in_('E'), where(eq('a')), count()),
  ],
  [
    "g.V().as('a').out('E').where(neq('a')).count()",
    traversal(V(), as_('a'), out('E'), where(neq('a')), count()),
  ],
] as const) {
  let native: string;

  try {
    native = JSON.stringify(nat.gremlin(text));
  } catch (error) {
    native = `RAISES ${String(error).slice(0, 80)}`;
  }

  console.log(text.padEnd(62), 'ts', JSON.stringify(toArray(plan, ts)), 'native', native);
}
