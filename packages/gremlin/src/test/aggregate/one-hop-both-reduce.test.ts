/**
 * Item 3069 — (1) `walkCountReduce` takes ONE `both` hop (`both().values(k).<reducer>()`), which the fused values walk
 * declines; (2) `fuseUnionBoth` admits a `values(k).min()` / `.max()` tail, so `union(out(T), in(T))` reaches it. The
 * ORACLE for (1) is an `identity()` after the hop (the generic pipeline), for (2) a union whose branches end in
 * `identity()`. The values include large floats (which the exactness gate must decline, the generic sum answering),
 * integers, nulls, absent keys and a string (which must raise in `sum` alike).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  effectivePlan,
  hasLabel,
  identity,
  in_,
  max,
  mean,
  min,
  out,
  sum,
  toArray,
  traversal,
  union,
  values,
} from '../../index.js';

const build = (mode: 'int' | 'float' | 'string'): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 7 === 3) {
      properties.k = null;
    } else if (i % 5 !== 2) {
      properties.k = mode === 'float' ? 0.1 * i + 1e15 * ((i % 3) - 1) : i * 3 - 20;
    }

    if (mode === 'string' && i === 9) {
      properties.k = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 24; i += 1) {
    edge(i, (i * 7 + 3) % 24, ['E']);
    edge(i, (i * i + 5) % 24, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const outcome = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
  try {
    return toArray(t, g);
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('one both hop reduced from walk counts, and union(out, in) min / max as both (item 3069)', () => {
  for (const mode of ['int', 'float', 'string'] as const) {
    const g = build(mode);

    for (const [hn, head] of [
      ['V()', () => [V()]],
      ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
    ] as const) {
      for (const [rn, reducer] of [
        ['sum', sum],
        ['mean', mean],
        ['min', min],
        ['max', max],
      ] as const) {
        test(`[${mode}] ${hn}.both(E).values(k).${rn}()`, () => {
          expect(outcome(g, traversal(...head(), both('E'), values('k'), reducer()))).toEqual(
            outcome(g, traversal(...head(), both('E'), identity(), values('k'), reducer())),
          );
        });
      }

      for (const [rn, reducer] of [
        ['min', min],
        ['max', max],
      ] as const) {
        test(`[${mode}] ${hn}.union(out(E), in(E)).values(k).${rn}()`, () => {
          expect(
            outcome(
              g,
              traversal(
                ...head(),
                union(traversal(out('E')), traversal(in_('E'))),
                values('k'),
                reducer(),
              ),
            ),
          ).toEqual(
            outcome(
              g,
              traversal(
                ...head(),
                union(traversal(out('E'), identity()), traversal(in_('E'), identity())),
                values('k'),
                reducer(),
              ),
            ),
          );
        });
      }
    }
  }

  test('the plan: union(out, in) becomes both under min / max, not under sum', () => {
    const g = build('int');
    const kinds = (t: ReturnType<typeof traversal>): string[] =>
      effectivePlan(t, g, false).steps.map((s) => s.kind);
    const u = () => union(traversal(out('E')), traversal(in_('E')));

    expect(kinds(traversal(V(), u(), values('k'), max()))).toContain('both');
    expect(kinds(traversal(V(), u(), values('k'), sum()))).toContain('union');
  });
});
