// Item 3600: chains of existence filters under a count, NEGATED and mixed (`want: false` checks), on the FIRST ask of a
// fresh graph (the dense slot route of items 3599 / 1983 needs a warm CSR, so a first ask takes the per-vertex
// `everyCheckHolds` / `allEqual` route) and again on the repeat ask. ORACLE: an `identity()` before the count's filters,
// which no rung admits. The fixture has isolated vertices, sinks, sources, a self-loop and two edge types.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  and,
  count,
  has,
  identity,
  in_,
  not,
  or,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % 4 } });
  }

  // Vertices 30-39 are isolated; 20-29 only receive; 0-9 only send (plus a self-loop on 5).
  for (let e = 0; e < 60; e += 1) {
    const from = e % 20;
    const to = e === 7 ? 5 : 10 + ((e * 7) % 20);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e === 7 ? 5 : from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [e % 5 === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

type Step = Parameters<typeof traversal>[number];

const CASES: [string, Step[]][] = [
  ['not(out()).not(in())', [not(traversal(out('E'))), not(traversal(in_('E')))]],
  ['where(out()).not(in())', [where(traversal(out('E'))), not(traversal(in_('E')))]],
  ['not(out()).where(in(F))', [not(traversal(out('E'))), where(traversal(in_('F')))]],
  [
    'not(out(E)).not(out(F)).not(in())',
    [not(traversal(out('E'))), not(traversal(out('F'))), not(traversal(in_('E')))],
  ],
  [
    'not(and(out(), in())).not(in(F))',
    [not(traversal(and(traversal(out('E')), traversal(in_('E'))))), not(traversal(in_('F')))],
  ],
  [
    'or(has(k,1), has(k,2), out()).not(in())',
    [
      or(traversal(has('k', 1)), traversal(has('k', 2)), traversal(out('E'))),
      not(traversal(in_('E'))),
    ],
  ],
];

describe('negated existence chains under count, first and repeat ask (item 3600)', () => {
  for (const [name, filters] of CASES) {
    for (const tail of [[count()], [out('E'), count()]] as Step[][]) {
      test(`${name}${tail.length > 1 ? '.out()' : ''}.count()`, () => {
        const g = build();
        const expected = toArray(traversal(V(), identity(), ...filters, ...tail), g);

        for (let rep = 0; rep < 3; rep += 1) {
          expect(toArray(traversal(V(), ...filters, ...tail), g)).toEqual(expected);
        }
      });
    }
  }
});
