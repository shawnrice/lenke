/**
 * Item 3262: `<pure element prefix>.project(a).by(k).select(a)` is normalized to `values(k)`. ORACLE: an `identity()`
 * between the `project` and the `select`, which the pass does not fold. The fixture has missing keys, stored nulls,
 * list values and edges with and without the key.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  E,
  V,
  as_,
  count,
  identity,
  inject,
  max,
  out,
  outE,
  path,
  project,
  select,
  sum,
  toArray,
  traversal,
  values,
} from '../index.js';
import { normalizeProjectSelectValues } from './project-select-values.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 5 === 2) {
      props.n = [i, i + 1];
    } else if (i % 5 !== 0) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 30}`)!,
        labels: ['E'],
        properties: i % 2 === 0 ? { w: i } : {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const ps = (k: string, o: boolean): never[] =>
  (o
    ? [project('a').by(k), identity(), select('a')]
    : [project('a').by(k), select('a')]) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().project(a).by(n).select(a) (nulls, lists, missing)',
    (o) => t(V(), out('E'), ...ps('n', o)),
  ],
  ['V().project(a).by(n).select(a).count()', (o) => t(V(), ...ps('n', o), count())],
  ['outE().project(a).by(w).select(a).sum()', (o) => t(V(), outE('E'), ...ps('w', o), sum())],
  ['E().project(a).by(w).select(a).max()', (o) => t(E(), ...ps('w', o), max())],
];

describe('project(a).by(k).select(a) as values(k) (item 3262)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const folded = normalizeProjectSelectValues(plan);

      expect(folded.steps.some((s) => s.kind === 'project')).toBe(false);
      expect(normalizeProjectSelectValues(oracle)).toBe(oracle);
      expect(JSON.stringify(toArray(folded, g))).toBe(JSON.stringify(toArray(oracle, g)));
      expect(JSON.stringify(toArray(plan, g))).toBe(JSON.stringify(toArray(oracle, g)));
    });
  }

  test('declines: a prototype key, a tag in the plan, two keys, another select key, a scalar frontier, a path', () => {
    for (const plan of [
      t(V(), project('a').by('toString'), select('a')),
      t(V(), as_('a'), out('E'), project('a').by('n'), select('a')),
      t(V(), project('a', 'b').by('n').by('n'), select('a')),
      t(V(), project('a').by('n'), select('b')),
      t(inject({ n: 1 }), project('a').by('n'), select('a')),
      t(V(), values('n'), project('a').by('n'), select('a')),
      t(V(), project('a').by('n'), select('a'), path()),
      // Conservative: a tag AFTER the select cannot change it, but any `as` in the plan declines.
      t(V(), project('a').by('n'), select('a'), as_('b')),
    ]) {
      expect(normalizeProjectSelectValues(plan)).toBe(plan);
    }
  });
});
