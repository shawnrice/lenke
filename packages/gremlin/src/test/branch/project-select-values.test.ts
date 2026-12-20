/**
 * Item 3262: `<pure element prefix>.project(a).by(k).select(a)` is normalized to `values(k)`. ORACLE: an `identity()`
 * between the `project` and the `select`, which the pass does not fold. The fixture has missing keys, stored nulls,
 * list values and edges with and without the key.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeProjectSelectValues } from '../../executor/branch/project-select-values.js';
import {
  E,
  T,
  V,
  as_,
  count,
  both,
  dedupe,
  gt,
  is,
  identity,
  in_,
  mean,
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
} from '../../index.js';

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

/** Item 3363: the SELECTED column among several, as a key or as a reducing traversal (`local`). */
const settle = (plan: ReturnType<typeof traversal>, g: Graph): string => {
  try {
    return JSON.stringify(toArray(plan, g));
  } catch (error) {
    return String(error);
  }
};

const pick = (o: boolean, proj: unknown, key: string): never[] =>
  (o ? [proj, identity(), select(key)] : [proj, select(key)]) as never[];

const SHAPES_3363: [string, Mk][] = [
  [
    'project(a, b).by(n).by(id).select(a)',
    (o) => t(V(), ...pick(o, project('a', 'b').by('n').by(T.id), 'a')),
  ],
  [
    'project(a, b).by(label).by(n).select(b).count()',
    (o) => t(V(), ...pick(o, project('a', 'b').by(T.label).by('n'), 'b'), count()),
  ],
  [
    'project(a, b).by(n).by(out().count()).select(b).sum()',
    (o) =>
      t(
        V(),
        ...pick(
          o,
          project('a', 'b')
            .by('n')
            .by(t(out('E'), count())),
          'b',
        ),
        sum(),
      ),
  ],
  [
    'project(a, b).by(n).by(out().values(w)... sum).select(b)',
    (o) =>
      t(
        V(),
        ...pick(
          o,
          project('a', 'b')
            .by('n')
            .by(t(outE('E'), values('w'), sum())),
          'b',
        ),
      ),
  ],
  [
    'project(b).by(out().out().values(n).max()).select(b).max()',
    (o) =>
      t(V(), ...pick(o, project('b').by(t(out('E'), out('E'), values('n'), max())), 'b'), max()),
  ],
  [
    'project(a, b).by(id).by(outE().values(w).mean()).select(b)',
    (o) =>
      t(
        V(),
        ...pick(
          o,
          project('a', 'b')
            .by(T.id)
            .by(t(outE('E'), values('w'), mean())),
          'b',
        ),
      ),
  ],
];

describe('the selected column among several, and a reducing traversal column (item 3363)', () => {
  const g = build();

  for (const [name, mk] of SHAPES_3363) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const folded = normalizeProjectSelectValues(plan);

      expect(folded.steps.some((s) => s.kind === 'project')).toBe(false);
      expect(normalizeProjectSelectValues(oracle)).toBe(oracle);
      expect(settle(folded, g)).toBe(settle(oracle, g));
      expect(settle(plan, g)).toBe(settle(oracle, g));
    });
  }

  test('declines: a non-reducing traversal column (first output only), a tag-reading body, a sorted by', () => {
    for (const plan of [
      t(V(), project('b').by(t(out('E'), values('n'))), select('b')),
      // A BARE last step that is not a reducer: many outputs, of which a `by` keeps only the first.
      t(V(), project('b').by(t(out('E'), identity())), select('b')),
      t(V(), project('b').by(t(out('E'), select('x'), count())), select('b')),
      t(V(), project('b').by(t(out('E'), path(), count())), select('b')),
    ]) {
      expect(normalizeProjectSelectValues(plan)).toBe(plan);
    }
  });
});

/** Item 3631: a DISCARDED `by(<vertex hop>.count())` over a vertex frontier cannot raise, so it may go. */
const SHAPES_3631: [string, Mk][] = [
  [
    'V().project(a, b).by(out().count()).by(in().count()).select(a).sum()',
    (o) =>
      t(
        V(),
        ...pick(
          o,
          project('a', 'b')
            .by(t(out('E'), count()))
            .by(t(in_('E'), count())),
          'a',
        ),
        sum(),
      ),
  ],
  [
    'V().out().project(a, b, c).by(both().count()).by(n).by(out(E).count()).select(b)',
    (o) =>
      t(
        V(),
        out('E'),
        ...pick(
          o,
          project('a', 'b', 'c')
            .by(t(both(), count()))
            .by('n')
            .by(t(out('E'), count())),
          'b',
        ),
      ),
  ],
];

describe('a discarded vertex-degree column (item 3631)', () => {
  const g = build();

  for (const [name, mk] of SHAPES_3631) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const folded = normalizeProjectSelectValues(plan);

      expect(folded.steps.some((s) => s.kind === 'project')).toBe(false);
      expect(normalizeProjectSelectValues(oracle)).toBe(oracle);
      expect(settle(folded, g)).toBe(settle(oracle, g));
      expect(settle(plan, g)).toBe(settle(oracle, g));
    });
  }

  test('declines: an edge frontier, a non-count body, an edge hop body', () => {
    for (const plan of [
      // An EDGE frontier: `out()` on an edge is refused statically, which dropping the column would hide.
      t(
        E(),
        project('a', 'b')
          .by('w')
          .by(t(out('E'), count())),
        select('a'),
      ),
      t(
        V(),
        outE('E'),
        project('a', 'b')
          .by('w')
          .by(t(out('E'), count())),
        select('a'),
      ),
      // A discarded body that can RAISE (a sum over a non-number).
      t(
        V(),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), values('n'), sum())),
        select('a'),
      ),
      // Not a bare vertex hop.
      t(
        V(),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), out('E'), count())),
        select('a'),
      ),
      // Not a V() head (a scalar frontier).
      t(
        inject({ n: 1 }),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), count())),
        select('a'),
      ),
      // An EDGE hop body, a third step, a non-count ending.
      t(
        V(),
        project('a', 'b')
          .by('n')
          .by(t(outE('E'), count())),
        select('a'),
      ),
      t(
        V(),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), count(), is(gt(0)))),
        select('a'),
      ),
      t(
        V(),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), dedupe())),
        select('a'),
      ),
    ]) {
      expect(normalizeProjectSelectValues(plan)).toBe(plan);
    }
  });
});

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
      // Item 3363: two keys are admitted when the OTHER column cannot raise; a traversal that CAN raise there
      // declines (item 3631 admits a bare vertex-hop count, which cannot).
      t(
        V(),
        project('a', 'b')
          .by(t(out('E'), values('n'), sum()))
          .by('n'),
        select('b'),
      ),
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
