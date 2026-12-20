// Item 3616: the EDGE value scan (`E()[.hasLabel(L)].values(k)`, `edgeValuesShortcut`) offers item 3532's cursor, which
// the residual folds read first. ORACLE: an `identity()` after `E()`, which the scan rung does not admit, compared IN
// ORDER (fold, dedup and groupCount's first-seen key order all expose the scan order). The fixture has two edge types,
// edges missing the key, a stored null, and edges REMOVED after insertion (the snapshot must follow `graph.edges`).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  E,
  count,
  dedupe,
  fold,
  groupCount,
  hasLabel,
  identity,
  limit,
  max,
  order,
  Order,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 20; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
}

const removed = [];

for (let e = 0; e < 120; e += 1) {
  const edge = g.addEdge({
    id: `e${(e * 37) % 120}`,
    from: g.getVertexById(`v${e % 20}`)!,
    to: g.getVertexById(`v${(e * 7) % 20}`)!,
    labels: [e % 3 === 0 ? 'F' : 'E'],
    properties: e % 8 === 0 ? {} : { w: e % 13 === 5 ? null : (e * 11) % 17 },
  });

  if (e % 9 === 4) {
    removed.push(edge);
  }
}

for (const edge of removed) {
  g.removeEdge(edge);
}

type Step = Parameters<typeof traversal>[number];

const json = (rows: unknown[]): string =>
  JSON.stringify(rows, (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

const CASES: [string, Step[], Step[]][] = [
  ['E().values(w).fold()', [], [values('w'), fold()]],
  ['E().values(w).order().limit(5)', [], [values('w'), order(), limit(5)]],
  ['E().values(w).order().by(desc).limit(3)', [], [values('w'), order().by(Order.desc), limit(3)]],
  ['E().values(w).dedup()', [], [values('w'), dedupe()]],
  ['E().values(w).groupCount()', [], [values('w'), groupCount()]],
  ['E().values(w).count()', [], [values('w'), count()]],
  ['E().hasLabel(F).values(w).fold()', [hasLabel('F')], [values('w'), fold()]],
  ['E().hasLabel(E).values(w).groupCount()', [hasLabel('E')], [values('w'), groupCount()]],
  ['E().values(w).max()', [], [values('w'), max()]],
  ['E().values(w).sum()', [], [values('w'), sum()]],
];

describe('the edge value scan cursor (item 3616)', () => {
  for (const [name, filters, tail] of CASES) {
    test(name, () => {
      const expected = json(toArray(traversal(E(), identity(), ...filters, ...tail), g));

      expect(json(toArray(traversal(E(), ...filters, ...tail), g))).toBe(expected);
    });
  }
});
