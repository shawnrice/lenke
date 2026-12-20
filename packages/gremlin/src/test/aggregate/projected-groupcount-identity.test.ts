/**
 * Item 2898 — `… values(k).groupCount()` (an IDENTITY-keyed groupCount after a projected walk) tallies
 * the walk's values directly instead of wrapping each in a traverser.
 *
 * The oracle is `values(k).fold().unfold().groupCount()`: the `fold` barrier leaves a residual no fused
 * rung claims, so the generic `groupCountStep` tallies the SAME values in the SAME order. Compared as
 * ordered entry lists, so both the counts and the first-seen key order must agree, on values that
 * exercise `groupKey`'s key spaces: a number and its string twin, `null`, equal-content lists, `Date`s,
 * a boolean, and an absent key (which emits nothing).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { fusableProjectedGroupCount } from '../../executor/projection.js';
import { V, groupCount, out, toArray, traversal, values, identity } from '../../index.js';

const KS: readonly unknown[] = [
  1,
  1,
  '1',
  null,
  [1, 2],
  [1, 2],
  new Date(0),
  true,
  'absent',
  2.5,
  [2, 1],
  1,
];

const fixture = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < KS.length; i += 1) {
    const k = KS[i];

    g.addVertex({ id: `v${i}`, labels: ['T'], properties: k === 'absent' ? {} : { k } });
  }

  let e = 0;

  for (let i = 0; i < KS.length; i += 1) {
    for (const step of [1, 5]) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i + step) % KS.length}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

const entries = (result: unknown[]): string => {
  const [m] = result;

  expect(m).toBeInstanceOf(Map);

  return JSON.stringify([...(m as Map<unknown, number>).entries()]);
};

const hops = (n: number) => Array.from({ length: n }, () => out('E'));

describe('identity groupCount over a projected walk (item 2898)', () => {
  for (const n of [0, 1, 2, 3]) {
    test(`${n} hop(s): fused entries equal the generic groupCount's, in order`, () => {
      const g = fixture();
      const fused = toArray(traversal(V(), ...hops(n), values('k'), groupCount()), g);
      const generic = toArray(traversal(V(), ...hops(n), values('k'), identity(), groupCount()), g);

      expect(entries(fused)).toBe(entries(generic));
    });
  }

  test('not vacuous: equal lists share a bucket and a number is not its string twin', () => {
    const g = fixture();
    const [m] = toArray(traversal(V(), values('k'), groupCount()), g) as [Map<unknown, number>];
    const byJson = new Map([...m.entries()].map(([k, c]) => [JSON.stringify(k), c]));

    expect(byJson.get('1')).toBe(3);
    expect(byJson.get('"1"')).toBe(1);
    expect(byJson.get('[1,2]')).toBe(2);
    expect(byJson.get('null')).toBe(1);
  });

  test('a KEYED groupCount after values() is a different question: it RAISES on both routes', () => {
    // `by(k)` on a scalar value: TinkerPop raises (owner ruling 2026-12-13, Q3), where this used to skip every value
    // and answer an EMPTY map. Fusing it as identity would tally the values themselves — a wrong answer where the
    // right one is an error — so the fused spelling must raise exactly as the generic one does.
    const g = fixture();

    expect(() =>
      toArray(traversal(V(), out('E'), values('k'), groupCount({ by: 'k' })), g),
    ).toThrow(/can only be applied to a traverser that is an Element or a Map/);
    expect(() =>
      toArray(traversal(V(), out('E'), values('k'), identity(), groupCount({ by: 'k' })), g),
    ).toThrow(/can only be applied to a traverser that is an Element or a Map/);
  });

  test('THE GATE: identity only — a keyed groupCount keeps its own route', () => {
    expect(fusableProjectedGroupCount([{ kind: 'groupCount' }] as never)).toBe(true);
    expect(
      fusableProjectedGroupCount([{ kind: 'groupCount', bys: [{ kind: 'identity' }] }] as never),
    ).toBe(true);
    expect(fusableProjectedGroupCount([{ kind: 'groupCount', by: 'k' }] as never)).toBe(false);
    expect(
      fusableProjectedGroupCount([
        { kind: 'groupCount', bys: [{ kind: 'key', key: 'k' }] },
      ] as never),
    ).toBe(false);
    expect(fusableProjectedGroupCount([{ kind: 'count' }] as never)).toBe(false);
    expect(fusableProjectedGroupCount([{ kind: 'groupCount' }, { kind: 'count' }] as never)).toBe(
      false,
    );
  });
});
