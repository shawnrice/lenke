/**
 * Item 3176: item 2960's tag-compare count takes ONE hop under a `count()` tail
 * (`V()[.hasLabel].as(t).<hop>.where(neq(t) | eq(t)).count()`). ORACLE: an `identity()` after the `as`, which breaks the
 * shape, so the generic pipeline answers. The fixture has SELF loops (which `both` emits twice), PARALLEL edges, two
 * edge types and a labelled start. Each admitted shape asserts the rung ANSWERS.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { taggedNeqCount } from '../../executor/branch/tagged-neq-count.js';
import {
  V,
  as_,
  both,
  count,
  eq,
  hasLabel,
  identity,
  in_,
  neq,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const add = (from: number, to: number, label: string): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      add(i, (i * 7 + j * 11 + 3) % 30, j === 2 ? 'F' : 'E');
    }

    if (i % 5 === 0) {
      add(i, i, 'E');
    }

    if (i % 6 === 1) {
      add(i, (i + 1) % 30, 'E');
      add(i, (i + 1) % 30, 'E');
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [];

for (const [hopName, hop] of [
  ['out', () => out('E')],
  ['in', () => in_('E')],
  ['both', () => both('E')],
] as const) {
  for (const [opName, op] of [
    ['neq', neq],
    ['eq', eq],
  ] as const) {
    SHAPES.push(
      [
        `as(a).${hopName}().where(${opName}(a)).count()`,
        (o) => traversal(V(), as_('a'), ...(id(o) as never[]), hop(), where(op('a')), count()),
      ],
      [
        `hasLabel(Q).as(a).${hopName}().where(${opName}(a)).count()`,
        (o) =>
          traversal(
            V(),
            hasLabel('Q'),
            as_('a'),
            ...(id(o) as never[]),
            hop(),
            where(op('a')),
            count(),
          ),
      ],
    );
  }
}

describe('one-hop tag-compare count (item 3176)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(taggedNeqCount(mk(false), g)).toBeDefined();
      expect(taggedNeqCount(mk(true), g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }
});
