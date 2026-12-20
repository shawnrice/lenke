/**
 * Item 3078 — `V()<vertex hops / filters>.local(<vertex hops, has*, values, is>…fold() | count()).count()` drops the
 * `local`: it emits exactly one result per traverser. ORACLE: an `identity()` between the `local` and the `count`, which
 * the rewrite does not see. The plan test pins what is and is not rewritten, including the edge frontier, where a
 * vertex hop inside the `local` must keep its outcome.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizePlanForRun } from '../../executor/index.js';
import {
  Scope,
  V,
  aggregate,
  both,
  count,
  fold,
  has,
  hasLabel,
  identity,
  in_,
  local,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? {} : { n: i, k: i % 4 },
    });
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

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);

    if (i % 3 !== 0) {
      edge(i, (i * i + 5) % 26, ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E', 'F']);

  return g;
};

const outcome = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
  try {
    return toArray(t, g);
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

type Step = ReturnType<typeof out>;

const heads: [string, () => Step[]][] = [
  ['V()', () => [V()]],
  ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
  ['V().out(E)', () => [V(), out('E')]],
  ['V().both(E).has(k,1)', () => [V(), both('E'), has('k', 1)]],
];

const bodies: [string, () => Step[]][] = [
  ['out(E).values(n).fold()', () => [out('E'), values('n'), fold()]],
  ['out(E).fold()', () => [out('E'), fold()]],
  ['in(E).has(k,1).count()', () => [in_('E'), has('k', 1), count()]],
  ['values(n).fold()', () => [values('n'), fold()]],
  ['values(nope).fold()', () => [values('nope'), fold()]],
  ['out(E).out(E).fold()', () => [out('E'), out('E'), fold()]],
];

describe('local(<one-to-one body>).count() drops the local (item 3078)', () => {
  const g = build();

  for (const [hn, head] of heads) {
    for (const [bn, body] of bodies) {
      test(`${hn}.local(${bn}).count()`, () => {
        const fast = traversal(...head(), local(traversal(...body())), count());
        const slow = traversal(...head(), local(traversal(...body())), identity(), count());

        expect(outcome(g, fast)).toStrictEqual(outcome(g, slow));
        expect(normalizePlanForRun(fast).steps.some((s) => s.kind === 'local')).toBe(false);
      });
    }
  }

  test('NOT rewritten: an edge frontier, a reducing tail, a side effect, a local count', () => {
    const g2 = build();
    const kept = (t: ReturnType<typeof traversal>) =>
      normalizePlanForRun(t).steps.some((s) => s.kind === 'local');

    // A vertex hop on an EDGE faults; the rewrite must not remove it. Its outcome stays the generic one.
    const onEdges = traversal(V(), outE('E'), local(traversal(out('E'), fold())), count());

    expect(kept(onEdges)).toBe(true);
    expect(outcome(g2, onEdges)).toStrictEqual(
      outcome(
        g2,
        traversal(V(), outE('E'), local(traversal(out('E'), fold())), identity(), count()),
      ),
    );
    // `sum` of an empty input is not one result in every engine path; only fold / count qualify.
    expect(kept(traversal(V(), local(traversal(out('E'), values('n'), sum())), count()))).toBe(
      true,
    );
    expect(kept(traversal(V(), local(traversal(out('E'), aggregate('x'), fold())), count()))).toBe(
      true,
    );
    expect(kept(traversal(V(), local(traversal(out('E'), fold())), count(Scope.local)))).toBe(true);
  });
});
