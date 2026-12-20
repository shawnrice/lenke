/**
 * Item 3177: item 3016's zero-hop filtered count takes a CHAIN of filters (`and(a, b)`, `where(a).where(b)`,
 * `filter(a).not(b)`), and a chain of plain hop existences reads the cached CSR once the tables are warm (item 3134's
 * second-ask policy: the first run declines to the per-vertex path, the second builds, later runs read the tables).
 * Each case runs THREE times so all three routes are compared. ORACLE: an `identity()` appended inside every sub-plan,
 * which is no longer a plain existence, so the generic pipeline answers.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  and,
  both,
  count,
  filter,
  hasLabel,
  identity,
  in_,
  not,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 400; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;

  for (let i = 0; i < 400; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 ? `v${i}` : `v${(i * 7 + j * 13 + 5) % 400}`)!,
        labels: [i % 5 === 0 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

/** A sub-plan: the hop alone, or (for the oracle) the hop then `identity()`. */
const sub =
  (o: boolean) =>
  (step: unknown): ReturnType<typeof traversal> =>
    o ? traversal(step as never, identity()) : traversal(step as never);

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const SHAPES: [string, Mk][] = [
  [
    'and(out(E), in(E)).count()',
    (o) => traversal(V(), and(sub(o)(out('E')), sub(o)(in_('E'))), count()),
  ],
  [
    'and(out(E), in(E), out(F)).count()',
    (o) => traversal(V(), and(sub(o)(out('E')), sub(o)(in_('E')), sub(o)(out('F'))), count()),
  ],
  [
    'where(out(E)).where(in(E)).count()',
    (o) => traversal(V(), where(sub(o)(out('E'))), where(sub(o)(in_('E'))), count()),
  ],
  [
    'filter(out()).not(in(F)).count()',
    (o) => traversal(V(), filter(sub(o)(out())), not(sub(o)(in_('F'))), count()),
  ],
  [
    'hasLabel(Q).where(both(E)).where(out(F)).count()',
    (o) =>
      traversal(V(), hasLabel('Q'), where(sub(o)(both('E'))), where(sub(o)(out('F'))), count()),
  ],
  [
    'and(out(F), in(F)).not(out(E)).count()',
    (o) => traversal(V(), and(sub(o)(out('F')), sub(o)(in_('F'))), not(sub(o)(out('E'))), count()),
  ],
];

describe('a chain of existence filters under count (item 3177)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const g = build();
      const want = toArray(mk(true), g);

      for (let run = 0; run < 3; run += 1) {
        expect(toArray(mk(false), g)).toEqual(want);
      }
    });
  }
});
