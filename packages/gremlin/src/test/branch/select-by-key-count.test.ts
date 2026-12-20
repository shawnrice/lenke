/**
 * Item 3291: `<element prefix with as(l…)>.select(l…).by(k).count()` is normalized to `hasKey(k)` at each selected tag.
 * ORACLE: the same plan with `identity()` before the `count` (the pass declines). The fixture has the key missing, a
 * stored null (kept by `by`), parallel edges and a self-loop, so the filter changes the count at every tag position.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeSelectByKeyCount } from '../../executor/branch/select-by-key-count.js';
import {
  Pop,
  V,
  as_,
  count,
  hasLabel,
  identity,
  in_,
  out,
  outE,
  select,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 3 !== 2) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: e % 4 === 0 ? {} : { n: e },
    });
  };

  for (let i = 0; i < 24; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      edge(i, (i * 7 + j * 5 + 1) % 24);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const end = (o: boolean): never[] => (o ? [identity(), count()] : [count()]) as never[];

const SHAPES: [string, Mk][] = [
  [
    'as(a).out().as(b) select(a, b)',
    (o) => t(V(), as_('a'), out('E'), as_('b'), select('a', 'b').by('n'), ...end(o)),
  ],
  [
    'out().as(a).out().as(b) select(a, b)',
    (o) => t(V(), out('E'), as_('a'), out('E'), as_('b'), select('a', 'b').by('n'), ...end(o)),
  ],
  ['select(a) alone', (o) => t(V(), as_('a'), out('E'), out('E'), select('a').by('n'), ...end(o))],
  [
    'select(b, a) reversed, an unselected tag',
    (o) =>
      t(
        V(),
        as_('a'),
        hasLabel('Q'),
        out('E'),
        as_('c'),
        in_('E'),
        as_('b'),
        select('b', 'a').by('n'),
        ...end(o),
      ),
  ],
  ['an edge tagged', (o) => t(V(), outE('E'), as_('r'), select('r').by('n'), ...end(o))],
];

describe('select(…).by(k).count() as hasKey(k) at each tag (item 3291)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const want = toArray(oracle, g);
      const rewritten = normalizeSelectByKeyCount(plan);

      expect(rewritten).not.toBe(plan);
      expect(rewritten.steps.some((s) => s.kind === 'select' || s.kind === 'as')).toBe(false);
      expect(normalizeSelectByKeyCount(oracle)).toBe(oracle);
      expect(toArray(rewritten, g)).toEqual(want);
      expect(toArray(plan, g)).toEqual(want);
    });
  }

  test('not vacuous: the key filter drops walks, and a stored null is kept', () => {
    const [all] = toArray(t(V(), as_('a'), out('E'), as_('b'), count()), g) as number[];
    const [kept] = toArray(SHAPES[0][1](true), g) as number[];
    const rows = toArray(
      t(V(), as_('a'), out('E'), as_('b'), select('a', 'b').by('n')),
      g,
    ) as Record<string, unknown>[];

    expect(kept).toBeLessThan(all);
    expect(rows.some((r) => r.a === null || r.b === null)).toBe(true);
  });

  test('declines: a label tagged twice, a values prefix, two bys, pop all, a prototype key, a by-less select', () => {
    for (const plan of [
      t(V(), as_('a'), out('E'), as_('a'), select('a').by('n'), count()),
      t(V(), values('n'), as_('a'), select('a').by('n'), count()),
      t(V(), as_('a'), out('E'), as_('b'), select('a', 'b').by('n').by('n'), count()),
      t(V(), as_('a'), out('E'), select(Pop.all, 'a').by('n'), count()),
      t(V(), as_('a'), out('E'), select('a').by('toString'), count()),
      t(V(), as_('a'), out('E'), as_('b'), select('a', 'b'), count()),
    ]) {
      expect(normalizeSelectByKeyCount(plan)).toBe(plan);
    }
  });
});
