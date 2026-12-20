/**
 * Item 3150: `<hops>.groupCount().by(T.label)`, `.groupCount().by(label())` and `.label().groupCount()` take item 3011 /
 * 3077's element tally (`elementGroupCount`) with the reached vertex's LABEL as the key. ORACLE: an `identity()` after
 * the hops, which `hopsOf` refuses, so the generic pipeline answers. Compared as the Map's ENTRIES IN ORDER (first-seen
 * key order is pinned). The fixture has MULTI-label vertices (the FIRST label in insertion order is the key), an
 * UNLABELLED vertex (a `null` key), self-loops, and a second edge type; each admitted case asserts the rung ANSWERS.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { elementGroupCount } from '../../executor/aggregate/element-group-count.js';
import { normalizePlanForRun } from '../../executor/index.js';
import {
  T,
  V,
  both,
  effectivePlan,
  groupCount,
  hasLabel,
  identity,
  in_,
  label,
  out,
  toArray,
  traversal,
} from '../../index.js';

const N = 30;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    let labels: string[] = i % 4 === 0 ? ['Q', 'P'] : ['P'];

    if (i % 7 === 3) {
      labels = ['R'];
    }

    if (i === 11) {
      labels = [];
    }

    g.addVertex({ id: `v${i}`, labels, properties: {} });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 && i % 5 === 0 ? `v${i}` : `v${(i * 7 + j * 13 + 4) % N}`)!,
        labels: [j === 1 && i % 2 === 0 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

const entries = (rows: unknown[]): unknown[] =>
  rows.map((r) => (r instanceof Map ? [...r.entries()] : r));

type Mk = (oracle: boolean) => ReturnType<typeof traversal>;

const HOPS: [string, (o: boolean) => unknown[]][] = [
  ['out(E)', (o) => [out('E'), ...(o ? [identity()] : [])]],
  ['in(E)', (o) => [in_('E'), ...(o ? [identity()] : [])]],
  ['both(E)', (o) => [both('E'), ...(o ? [identity()] : [])]],
  ['out(E).out(F)', (o) => [out('E'), out('F'), ...(o ? [identity()] : [])]],
  ['hasLabel(Q).out(E)', (o) => [hasLabel('Q'), out('E'), ...(o ? [identity()] : [])]],
];

describe('groupCount by the reached vertex label (item 3150)', () => {
  const g = build();

  for (const [hn, hops] of HOPS) {
    const shapes: [string, Mk][] = [
      [
        `${hn}.groupCount().by(T.label)`,
        (o) => traversal(V(), ...(hops(o) as never[]), groupCount().by(T.label)),
      ],
      [
        `${hn}.groupCount().by(label())`,
        (o) => traversal(V(), ...(hops(o) as never[]), groupCount().by(traversal(label()))),
      ],
      [
        `${hn}.label().groupCount()`,
        (o) => traversal(V(), ...(hops(o) as never[]), label(), groupCount()),
      ],
    ];

    for (const [name, mk] of shapes) {
      test(name, () => {
        // The run path's normalization first: it turns `by(traversal(label()))` into the `T.label` token (item 2968).
        expect(
          elementGroupCount(effectivePlan(normalizePlanForRun(mk(false)), g, false), g),
        ).toBeDefined();
        expect(entries(toArray(mk(false), g))).toEqual(entries(toArray(mk(true), g)));
      });
    }
  }
});
