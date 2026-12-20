/**
 * Item 3153: the PAIR `bothE(T).otherV()` is normalized to `both(T)`. ORACLE: `bothE(T).as('e').otherV()`, where the
 * tag separates the pair, so neither this fold nor item 1921's directed mapping applies and the PATH-TRACKED generic
 * pipeline answers. Compared POSITIONALLY (the rows and their order), over self-loops, a two-type edge and every type
 * set, plus `dedup().count()` / `values(n).sum()` tails and a `hasLabel` start.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  as_,
  bothE,
  count,
  dedupe,
  hasLabel,
  id,
  otherV,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 14; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i * 5 - 20 },
    });
  }

  const edge = (eid: string, a: number, b: number, labels: string[]): void => {
    g.addEdge({
      id: eid,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 14; i += 1) {
    edge(`a${i}`, i, (i * 5 + 3) % 14, ['E']);

    if (i % 4 === 0) {
      edge(`s${i}`, i, i, ['E']);
    }

    if (i % 3 === 1) {
      edge(`f${i}`, (i + 2) % 14, i, ['F']);
    }
  }

  edge('ef', 2, 9, ['E', 'F']);

  return g;
};

type Mk = (oracle: boolean) => ReturnType<typeof traversal>;

const pair = (labels: string[], oracle: boolean): unknown[] =>
  oracle ? [bothE(...labels), as_('e'), otherV()] : [bothE(...labels), otherV()];

describe('bothE(T).otherV() is both(T) (item 3153)', () => {
  const g = build();

  for (const labels of [['E'], ['F'], ['E', 'F'], []] as string[][]) {
    const shapes: [string, Mk][] = [
      ['id()', (o) => traversal(V(), ...(pair(labels, o) as never[]), id())],
      [
        'dedup().count()',
        (o) => traversal(V(), ...(pair(labels, o) as never[]), dedupe(), count()),
      ],
      [
        'values(n).sum()',
        (o) => traversal(V(), ...(pair(labels, o) as never[]), values('n'), sum()),
      ],
      [
        'hasLabel(Q) … id()',
        (o) => traversal(V(), hasLabel('Q'), ...(pair(labels, o) as never[]), id()),
      ],
    ];

    for (const [name, mk] of shapes) {
      test(`bothE(${labels.join(',')}).otherV() ${name}`, () => {
        expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
      });
    }
  }
});

describe('NOT folded when the plan reads the PATH (item 3229)', () => {
  const g = build();
  // Ids, not objects: `toStrictEqual` calls every Vertex equal, so it could not see a dropped edge's place in a path.
  const ids = (rows: unknown[]): string[][] =>
    rows.map((p) => (p as { id: string }[]).map((el) => String(el.id)));

  test('bothE(E).otherV().dedup().path() keeps the edges, as the tagged oracle does', () => {
    const plan = traversal(V(), bothE('E'), otherV(), dedupe(), path());
    const oracle = traversal(V(), bothE('E'), as_('e'), otherV(), dedupe(), path());
    const got = ids(toArray(plan, g));

    expect(got).toEqual(ids(toArray(oracle, g)));
    expect(got.every((p) => p.length === 3)).toBe(true);
  });
});
