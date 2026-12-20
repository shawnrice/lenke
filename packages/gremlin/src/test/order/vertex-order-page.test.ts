// Item 3632: `V()[.hasLabel(L)].order().by(k1)…{cap}[.limit(n)].values(j)` pages the vertex source through
// `orderStep`'s own capped heap with no traverser per vertex. ORACLE: an `identity()` before the `order`, which this
// rung refuses, so the generic capped `orderStep` runs. The fixture has heavy ties on the first key (the arrival
// tie-break decides), missing keys (dropped), stored nulls (kept, ordered), mixed strings and numbers, -0 / 0, vertices
// without the projected key, and a vertex given its label late (the label index's order is not the id order).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { vertexOrderPageRunsForTest } from '../../executor/order/vertex-order-page.js';
import {
  V,
  hasLabel,
  identity,
  limit,
  order,
  Order,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 80; i += 1) {
  const properties: Record<string, unknown> = {};

  if (i % 9 !== 4) {
    properties.k = i % 11 === 0 ? null : i % 3;
  }

  if (i % 7 !== 2) {
    let n: unknown = (i * 37) % 17;

    if (i % 13 === 0) {
      n = `s${i % 5}`;
    } else if (i % 6 === 0) {
      n = i % 4 === 0 ? -0 : 0;
    }

    properties.n = n;
  }

  if (i % 5 === 0) {
    properties.m = i;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);
g.setVertexLabels(g.getVertexById('v3')!, ['P', 'Q']);

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
];
const ORDERS: [string, () => Step][] = [
  ['by(k).by(n, desc)', () => order().by('k').by('n', Order.desc)],
  ['by(k, desc).by(n)', () => order().by('k', Order.desc).by('n')],
  ['by(k).by(m)', () => order().by('k').by('m')],
  ['by(k) desc step', () => order(Order.desc).by('k')],
  ['by(n, desc)', () => order().by('n', Order.desc)],
];
const PAGES = [0, 1, 5, 30, 200];
const READS = ['n', 'm'];

const json = (rows: unknown[]): string =>
  JSON.stringify(rows.map((x) => (Object.is(x, -0) ? '-0' : x)));

describe('a capped multi-key order page over the vertex source (item 3632)', () => {
  for (const [sn, start] of STARTS) {
    for (const [on, ord] of ORDERS) {
      for (const n of PAGES) {
        for (const read of READS) {
          test(`${sn}.order().${on}.limit(${n}).values(${read})`, () => {
            const expected = json(
              toArray(traversal(V(), ...start, identity(), ord(), limit(n), values(read)), g),
            );
            const before = vertexOrderPageRunsForTest();
            const got = json(toArray(traversal(V(), ...start, ord(), limit(n), values(read)), g));

            expect(got).toBe(expected);
            // A one-key page projecting its OWN key is normalized to a values page first (answer-checked only).
            const normalized = on === 'by(n, desc)' && read === 'n';

            expect(vertexOrderPageRunsForTest() - before).toBe(normalized ? 0 : 1);
          });
        }
      }
    }
  }
});
