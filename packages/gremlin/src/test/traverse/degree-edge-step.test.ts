/**
 * Item 3355: a DEGREE sub-plan is answered from adjacency bucket sizes (item 2988's `hopDegree`) when it is
 * `out|in|both(T).count()` AND NOW `outE|inE|bothE(T).count()`, and `property(k, <degree>)` asks it too. Every consumer
 * is checked against an ORACLE whose sub-plan has an `identity()` between the hop and the count, which takes it off the
 * degree shape so the sub-plan really runs.
 *
 * The fixture has self-loops (`bothE()` / `both()` meet one from each side), a second edge type, dead ends, and a
 * two-type-edge variant where an unlabelled or multi-label degree must decline to the sub-plan.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { vertexDegreeOf } from '../../executor/runtime.js';
import {
  V,
  both,
  bothE,
  count,
  gt,
  identity,
  in_,
  inE,
  is,
  out,
  outE,
  project,
  property,
  toArray,
  traversal,
  values,
  where,
} from '../../index.js';

const build = (twoType: boolean): Graph => {
  const g = new Graph();
  const n = 24;

  for (let i = 0; i < n; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < n; i += 1) {
    if (i % 5 !== 4) {
      for (let j = 0; j <= i % 3; j += 1) {
        edge(i, (i * 7 + j * 5 + 1) % n, [j === 2 ? 'F' : 'E']);
      }
    }

    if (i % 6 === 0) {
      edge(i, i, ['E']);
    }
  }

  if (twoType) {
    edge(1, 2, ['E', 'F']);
  }

  return g;
};

const HOPS = [
  ['outE(E)', () => outE('E')],
  ['inE(E)', () => inE('E')],
  ['bothE(E)', () => bothE('E')],
  ['bothE()', () => bothE()],
  ['outE(E,F)', () => outE('E', 'F')],
  ['out(E)', () => out('E')],
  ['in()', () => in_()],
  ['both(F)', () => both('F')],
] as const;

const degreePlan = (hop: () => unknown, oracle: boolean) =>
  oracle ? traversal(hop() as never, identity(), count()) : traversal(hop() as never, count());

describe('degree sub-plans over edge steps (item 3355)', () => {
  for (const twoType of [false, true]) {
    for (const [name, hop] of HOPS) {
      test(`${twoType ? '(two-type edge) ' : ''}property(d, ${name}.count()) writes the oracle's degree`, () => {
        const fused = build(twoType);
        const oracle = build(twoType);

        toArray(traversal(V(), property('d', degreePlan(hop, false))), fused);
        toArray(traversal(V(), property('d', degreePlan(hop, true))), oracle);

        const read = (g: Graph) => toArray(traversal(V(), values('d')), g);

        expect(read(fused)).toEqual(read(oracle));
        expect(read(fused).length).toBe(24);
      });

      test(`${twoType ? '(two-type edge) ' : ''}project(d).by(${name}.count()) and where(${name}.count().is(gt(1))) agree with the oracle`, () => {
        const g = build(twoType);

        expect(toArray(traversal(V(), project('d').by(degreePlan(hop, false))), g)).toEqual(
          toArray(traversal(V(), project('d').by(degreePlan(hop, true))), g),
        );

        const filtered = (oracle: boolean) =>
          toArray(
            traversal(
              V(),
              where(
                oracle
                  ? traversal(hop(), identity(), count(), is(gt(1)))
                  : traversal(hop(), count(), is(gt(1))),
              ),
              values('n'),
            ),
            g,
          );

        expect(filtered(false)).toEqual(filtered(true));
      });
    }
  }

  test('route pin: vertexDegreeOf accepts the edge-step forms (an answer test cannot see a route)', () => {
    const g = build(false);

    for (const [name, hop] of HOPS) {
      expect(`${name} ${vertexDegreeOf(degreePlan(hop, false), g) !== undefined}`).toBe(
        `${name} true`,
      );
      expect(`${name} ${vertexDegreeOf(degreePlan(hop, true), g) === undefined}`).toBe(
        `${name} true`,
      );
    }
  });

  test('not vacuous: the degrees vary, a self-loop counts twice under bothE(), and an edge frontier still runs', () => {
    const g = build(false);

    toArray(traversal(V(), property('d', traversal(bothE('E'), count()))), g);

    const degrees = toArray(traversal(V(), values('d')), g) as number[];

    expect(new Set(degrees).size).toBeGreaterThan(3);

    // v0 has a self-loop: bothE('E') meets it from both sides.
    const [v0] = toArray(traversal(V('v0'), values('d')), g) as number[];
    const [v0Out] = toArray(traversal(V('v0'), outE('E'), count()), g) as number[];
    const [v0In] = toArray(traversal(V('v0'), inE('E'), count()), g) as number[];

    expect(v0).toBe(v0Out + v0In);

    // On an EDGE frontier the degree helper declines and the sub-plan runs (an edge has no out-edges: 0).
    toArray(traversal(V(), outE('E'), property('d', traversal(outE('E'), count()))), g);
    expect(new Set(toArray(traversal(V(), outE('E'), values('d')), g))).toEqual(new Set([0]));
  });
});
