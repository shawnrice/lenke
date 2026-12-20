import { describe, expect, test } from 'bun:test';

/**
 * Item 3521: item 3418's one-hop edge aggregate reads an EDGE-only argument between unlabelled ends from the type's
 * edge bucket (`bucketLone`), when the values make the fold order-free; anything else is the ordered walk's. ORACLE:
 * a `WITH e, abs(1) AS one` before the `RETURN` (three clauses: neither rung takes it). The fixtures carry two-label
 * edges, self-loops, missing and null values, and, for the declines, fractions, -0, strings and a huge magnitude.
 */
import { Graph } from '@lenke/core';

import { bucketLone } from '../../executor/aggregate/edge-hop-aggregate.js';
import { query } from '../../index.js';

const build = (w: (e: number) => unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let e = 0; e < 70; e += 1) {
    const value = w(e);
    const from = e % 20;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e % 13 === 0 ? from : (e * 7 + 3) % 20}`)!,
      labels: e % 9 === 0 ? ['E', 'F'] : [e % 3 === 0 ? 'F' : 'E'],
      properties: value === undefined ? {} : { w: value },
    });
  }

  return g;
};

/** Integers, with every fourth-ish edge missing `w` or holding null. */
const intOf = (e: number): unknown => {
  if (e % 7 === 3) {
    return undefined;
  }

  return e % 11 === 5 ? null : (e * 13) % 17;
};

/** Huge values of both signs beside fractions, so a sum's order changes its last bits. */
const floatOf = (e: number): number => {
  if (e % 5 === 0) {
    return 1e16;
  }

  return e % 5 === 1 ? -1e16 : 0.1 * e;
};

const ints = build(intOf);
const floats = build(floatOf);
const signed = build((e) => (e % 2 === 0 ? -0 : 0));
const strings = build((e) => (e % 4 === 0 ? 'x' : e));

const one = (g: Graph, text: string): unknown => Object.values([...query(g, text)][0])[0];
// The WITH carries every named variable, so the RETURN can still read an end.
const oracleOf = (text: string): string =>
  text.replace(
    ' RETURN ',
    text.includes('(a)')
      ? ' WITH a, e, b, abs(1) AS one RETURN '
      : ' WITH e, abs(1) AS one RETURN ',
  );

const SHAPES = [
  'MATCH (a)-[e:E]->(b) RETURN sum(e.w) AS s',
  'MATCH ()-[e:E]->() RETURN avg(e.w) AS s',
  'MATCH ()<-[e:F]-() RETURN max(e.w) AS s',
  'MATCH (a)-[e:E]->(b) RETURN min(e.w) AS s',
  'MATCH (a)-[e:F]->(b) RETURN count(e.w) AS s',
  // An END's property must not be read off the edge (the vertices carry no `w`).
  'MATCH (a)-[e:E]->(b) RETURN sum(b.w) AS s',
];

describe('an edge-only hop aggregate from the type bucket (item 3521)', () => {
  for (const text of SHAPES) {
    for (const [name, g] of [
      ['integers', ints],
      ['floats', floats],
      ['-0 / 0', signed],
      ['strings', strings],
    ] as const) {
      test(`${text} over ${name}`, () => {
        const outcome = (q: string): unknown => {
          try {
            return one(g, q);
          } catch (error) {
            return `raised ${(error as Error).message}`;
          }
        };
        const got = outcome(text);
        const want = outcome(oracleOf(text));

        // `Object.is`, so a -0 against a 0 is a difference.
        expect(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want)).toBe(true);
        expect(Object.is(got, -0)).toBe(Object.is(want, -0));
      });
    }
  }

  test('the gate: only safe integers other than -0, within 2^53 in total, are folded from the bucket', () => {
    const edges = (values: unknown[]) =>
      new Set(values.map((w) => ({ properties: w === undefined ? {} : { w } }))) as never;
    const sum = (values: unknown[]): [number, unknown] => {
      const state: unknown[] = [[]];

      return [bucketLone({ kind: 'values' } as never, 'w', state, 0, edges(values)), state[0]];
    };

    expect(sum([1, null, undefined, 3])).toEqual([4, [1, 3]]);
    expect(sum([1, 0.5])).toEqual([-1, []]);
    expect(sum([1, -0])).toEqual([-1, []]);
    expect(sum([1, 'x'])).toEqual([-1, []]);
    expect(sum([2 ** 52, 2 ** 52, 1])).toEqual([-1, []]);
  });

  test('item 3522: a plain sum / avg pushes ONE summary value, and nothing for an all-null bucket', () => {
    const edges = (values: unknown[]) =>
      new Set(values.map((w) => ({ properties: w === undefined ? {} : { w } }))) as never;
    const run = (name: string, values: unknown[]): [number, unknown] => {
      const state: unknown[] = [[]];

      return [
        bucketLone({ kind: 'values', name } as never, 'w', state, 0, edges(values)),
        state[0],
      ];
    };

    expect(run('sum', [1, null, 3, undefined, 5])).toEqual([5, [9]]);
    expect(run('avg', [1, null, 2])).toEqual([3, [1.5]]);
    expect(run('avg', [null, undefined])).toEqual([2, []]);
    expect(run('sum', [1, 0.5])).toEqual([-1, []]);
    // Any other values aggregate keeps every value.
    expect(run('stddev_pop', [1, 2])).toEqual([2, [1, 2]]);
  });

  test('item 3522: an all-null avg is null and an all-null sum is 0, as the general path answers', () => {
    const nulls = build(() => null);

    for (const text of [
      'MATCH ()-[e:E]->() RETURN avg(e.w) AS s',
      'MATCH ()-[e:E]->() RETURN sum(e.w) AS s',
    ]) {
      expect(one(nulls, text)).toEqual(one(nulls, oracleOf(text)));
    }
  });

  test('a decline leaves a fold state untouched', () => {
    const state: unknown[] = ['before'];
    const fold = { kind: 'fold', fold: { step: () => 'stepped' } } as never;
    const edges = new Set([{ properties: { w: 1 } }, { properties: { w: 0.5 } }]) as never;

    expect(bucketLone(fold, 'w', state, 0, edges)).toBe(-1);
    expect(state[0]).toBe('before');
  });

  test('not vacuous: the fixtures reach both sides of the gate', () => {
    expect(one(ints, 'MATCH (a)-[e:E]->(b) RETURN sum(e.w) AS s')).toBeGreaterThan(0);
    expect(Number.isInteger(one(floats, 'MATCH (a)-[e:E]->(b) RETURN avg(e.w) AS s'))).toBe(false);
  });
});
