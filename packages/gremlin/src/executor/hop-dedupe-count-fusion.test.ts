/**
 * `… out(E)… values(k).dedupe().count()` over a hop chain, fused (item 2895).
 *
 * The oracle is the UNFUSED spelling `values(k).dedupe().fold()`, whose `[dedupe, fold]` residual no
 * fused rung claims, so it runs the generic `dedupe` step. Its LENGTH must equal the fused count at
 * every depth, on a fixture whose values exercise each key space `valueDedupeFilter` distinguishes:
 * a number and its string twin, an explicit `null`, equal-content lists, equal `Date`s, booleans, and
 * an absent key, which emits nothing.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { count, dedupe, fold, out, toArray, traversal, unfold, V, values } from '../index.js';
import {
  dedupeCountProjectedWalk,
  fusableProjectedDedupe,
  fusableProjectedDedupeCount,
} from './aggregation.js';

const KS: readonly unknown[] = [
  1,
  1,
  '1',
  null,
  [1, 2],
  [1, 2],
  new Date(0),
  new Date(0),
  true,
  'absent',
  2.5,
  [2, 1],
];

const fixture = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < KS.length; i += 1) {
    const k = KS[i];

    g.addVertex({
      id: `v${i}`,
      labels: ['T'],
      properties: k === 'absent' ? { other: i } : { k },
    });
  }

  let e = 0;

  for (let i = 0; i < KS.length; i += 1) {
    // Two out-edges each, to vertices that differ, so a chain BRANCHES and reaches repeated values.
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

const hops = (depth: number) => Array.from({ length: depth }, () => out('E'));

describe('hop-chain values(k).dedupe().count() fusion (item 2895)', () => {
  for (const depth of [1, 2, 3]) {
    test(`${depth} hop(s): the fused count equals the unfused dedupe's length`, () => {
      const g = fixture();
      const [fused] = toArray(traversal(V(), ...hops(depth), values('k'), dedupe(), count()), g);
      const [list] = toArray(traversal(V(), ...hops(depth), values('k'), dedupe(), fold()), g);

      expect(Array.isArray(list)).toBe(true);
      expect(fused).toBe((list as unknown[]).length);
      // Not vacuous: 1, '1', null, [1,2], true, 2.5, [2,1], and the TWO `Date(0)` objects, which the
      // GENERIC dedupe keeps apart (it keys a `Date` by identity, observed here, not decided here; the
      // fused path must match it). A plain `Set` of raw values would also count the equal lists twice.
      expect(fused).toBe(9);
    });
  }

  test('the fold counts what the dedupe filter keeps, from a `cursor` when offered', () => {
    const walk = {
      [Symbol.iterator]: (): Iterator<unknown> => {
        throw new Error('iterated');
      },
      drain: (): unknown[] => {
        throw new Error('drained');
      },
      // A CURSOR (item 2900) that splits the values across TWO calls and leaves stale entries past `n`:
      // a consumer must read only the count returned, and carry its state across calls.
      cursor: (): ((buf: unknown[]) => number) => {
        const all: unknown[] = [1, 1, null, null, [3], [3], 'a'];
        const cut = Math.ceil(all.length / 2);
        const parts = [all.slice(0, cut), all.slice(cut), []];
        let call = 0;

        return (buf: unknown[]): number => {
          const part = parts[Math.min(call, 2)];

          call += 1;
          buf.fill('STALE');
          part.forEach((v, i) => {
            buf[i] = v;
          });

          return part.length;
        };
      },
    };

    expect(dedupeCountProjectedWalk(walk)).toStrictEqual([4]);
    expect(dedupeCountProjectedWalk([2, 2, 3, undefined, null])).toStrictEqual([4]);
  });

  for (const depth of [1, 2, 3]) {
    test(`${depth} hop(s), bare dedupe (item 2901): the same values in the same first-seen order`, () => {
      const g = fixture();
      const fused = toArray(traversal(V(), ...hops(depth), values('k'), dedupe()), g);
      const generic = toArray(
        traversal(V(), ...hops(depth), values('k'), fold(), unfold(), dedupe()),
        g,
      );

      // JSON, so equal-content lists and the Dates compare by content and position.
      expect(JSON.stringify(fused)).toBe(JSON.stringify(generic));
      expect(fused).toHaveLength(9);
    });
  }

  test('THE BARE GATE: a lone plain dedupe only', () => {
    expect(fusableProjectedDedupe([{ kind: 'dedupe' }] as never)).toBe(true);
    expect(fusableProjectedDedupe([{ kind: 'dedupe', labels: ['a'] }] as never)).toBe(false);
    expect(fusableProjectedDedupe([{ kind: 'dedupe', bys: [{ kind: 'identity' }] }] as never)).toBe(
      false,
    );
    expect(fusableProjectedDedupe([{ kind: 'dedupe' }, { kind: 'count' }] as never)).toBe(false);
    expect(fusableProjectedDedupe([{ kind: 'count' }] as never)).toBe(false);
  });

  test('THE GATE: a plain dedupe then a global count only', () => {
    expect(fusableProjectedDedupeCount([{ kind: 'dedupe' }, { kind: 'count' }] as never)).toBe(
      true,
    );
    expect(
      fusableProjectedDedupeCount([{ kind: 'dedupe', labels: ['a'] }, { kind: 'count' }] as never),
    ).toBe(false);
    expect(
      fusableProjectedDedupeCount([
        { kind: 'dedupe', bys: [{ kind: 'identity' }] },
        { kind: 'count' },
      ] as never),
    ).toBe(false);
    expect(
      fusableProjectedDedupeCount([{ kind: 'dedupe' }, { kind: 'count', scope: 'local' }] as never),
    ).toBe(false);
    expect(fusableProjectedDedupeCount([{ kind: 'dedupe' }, { kind: 'fold' }] as never)).toBe(
      false,
    );
    expect(fusableProjectedDedupeCount([{ kind: 'count' }] as never)).toBe(false);
  });
});
