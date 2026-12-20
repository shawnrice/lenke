/**
 * Item 3154: `X.hasNot(k).count()` / `X.not(has(k)).count()` = `X.count() - X.hasKey(k).count()` for a pure prefix `X`.
 * ORACLE: an `identity()` in the prefix, which `pure()` refuses, so the generic pipeline answers. The fixture has ABSENT
 * keys and STORED NULLS (the complement holds only if `hasNot(k)` is exactly "not `hasKey(k)`" for a stored null too),
 * self-loops and a second edge type; each admitted case asserts the split ANSWERS.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { absenceSplit } from '../../executor/rewrite/absence-split.js';
import {
  V,
  both,
  count,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  not,
  out,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 26;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 === 1) {
      properties.k = null;
    } else if (i % 3 !== 2) {
      properties.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 && i % 4 === 0 ? `v${i}` : `v${(i * 5 + j * 7 + 2) % N}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const CASES: [string, Mk][] = [
  [
    'out().hasNot(k).count()',
    (o) => traversal(V(), out('E'), ...(id(o) as never[]), hasNot('k'), count()),
  ],
  [
    'out().not(has(k)).count()',
    (o) => traversal(V(), out('E'), ...(id(o) as never[]), not(traversal(has('k'))), count()),
  ],
  [
    'in().hasNot(k).count()',
    (o) => traversal(V(), in_('E'), ...(id(o) as never[]), hasNot('k'), count()),
  ],
  [
    'both().hasNot(k).count()',
    (o) => traversal(V(), both('F'), ...(id(o) as never[]), hasNot('k'), count()),
  ],
  [
    'hasLabel(Q).out().out().hasNot(k).count()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        out('E'),
        out('E'),
        ...(id(o) as never[]),
        hasNot('k'),
        count(),
      ),
  ],
  ['V().hasNot(k).count()', (o) => traversal(V(), ...(id(o) as never[]), hasNot('k'), count())],
];

describe('a key-absence count as the complement of its presence twin (item 3154)', () => {
  const g = build();

  for (const [name, mk] of CASES) {
    test(name, () => {
      expect(absenceSplit(mk(false) as never, run, g)).toBeDefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('declined: a value tail (the presence half is generic, measured), two keys, a non-pure prefix', () => {
    for (const t of [
      traversal(V(), out('E'), hasNot('k'), values('n')),
      traversal(V(), out('E'), hasNot('k', 'n'), count()),
      traversal(V(), out('E'), identity(), hasNot('k'), count()),
    ]) {
      expect(absenceSplit(t as never, run, g)).toBeUndefined();
    }
  });
});
