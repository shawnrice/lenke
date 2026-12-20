import { describe, expect, test } from 'bun:test';

/**
 * Item 3462: `sum(<far>.k)` over a bounded WALK is the level recurrence seeded with each endpoint's value
 * (`detectVarLengthCount`'s `weight`). ANSWERS against the same query with a READ path variable (`p = …`,
 * `path_length(p) >= 0`, true of every row), which the rung refuses, so the general path answers. Both arms are reached: an ungated or
 * broad start runs the recurrence, a selective start gate the per-source frontier. The fixture has self-loops, a
 * 2-cycle, parallel edges, and null, absent and negative values.
 */
import { Graph } from '@lenke/core';

import { varLengthDegreeCount } from '../../executor/paths/var-length-count.js';
import { query } from '../../index.js';

/** `n` on most vertices; null on every ninth, absent on every eleventh, negative on every fifth, `bad` on one. */
const nOf = (i: number, bad: unknown): Record<string, unknown> => {
  if (bad !== undefined && i === 6) {
    return { k: i % 4, n: bad };
  }

  if (i % 9 === 4) {
    return { k: i % 4, n: null };
  }

  if (i % 11 === 7) {
    return { k: i % 4 };
  }

  return { k: i % 4, n: i % 5 === 0 ? -i : i };
};

const build = (bad?: unknown, size = 40): Graph => {
  const g = new Graph();

  for (let i = 0; i < size; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: nOf(i, bad) });
  }

  let e = 0;
  const edge = (a: number, b: number, label: string): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels: [label],
      properties: {},
    });
  };

  for (let i = 0; i < size; i += 1) {
    edge(i, (i * 7 + 3) % size, 'E');
    edge(i, (i * i + 5) % size, i % 4 === 0 ? 'F' : 'E');
  }

  edge(4, 4, 'E');
  edge(6, 9, 'E');
  edge(6, 9, 'E');
  edge(9, 6, 'E');

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text
    .replace('MATCH ', 'MATCH p = ')
    .replace(
      ' RETURN',
      text.includes(') WHERE ')
        ? ' AND path_length(p) >= 0 RETURN'
        : ' WHERE path_length(p) >= 0 RETURN',
    );

const CASES = [
  // The recurrence (no start gate, or a broad one).
  'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN sum(b.n) AS s',
  'MATCH WALK (a)-[:E]->{2,3}(b) RETURN sum(b.n) AS s',
  'MATCH WALK (a:Q)<-[:E]-{1,4}(b:Q) RETURN sum(b.n) AS s',
  'MATCH WALK (a)-[:E]->{1,2}(b WHERE b.k = 1) RETURN sum(b.n) AS s',
  'MATCH WALK (a:P WHERE a.k < 3)-[:E|F]->{1,3}(b) RETURN sum(b.n) AS s',
  // The per-source frontier (a selective start gate), in both spellings.
  'MATCH WALK (a:Q WHERE a.k = 1)-[:E]->{1,3}(b) RETURN sum(b.n) AS s',
  'MATCH WALK (a:Q)-[:E]->{1,3}(b) WHERE a.k = 1 RETURN sum(b.n) AS s',
  'MATCH WALK (a {k: 2})-[:E]->{2,4}(b:Q) RETURN sum(b.n) AS s',
];

describe('a bounded WALK sum over the far endpoint, as a weighted level count (item 3462)', () => {
  for (const text of CASES) {
    test(text, () => {
      const want = query(g, oracleOf(text));

      expect(want[0].s).not.toBe(0);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('count(<far>.k) and avg(<far>.k) in both arms (item 3469)', () => {
    const close = (x: unknown, y: unknown): boolean =>
      typeof x === 'number' && typeof y === 'number'
        ? Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y))
        : x === y;

    for (const text of [
      'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN count(b.n) AS s',
      'MATCH WALK (a:Q WHERE a.k = 1)-[:E]->{1,3}(b) RETURN count(b.n) AS s',
      'MATCH WALK (a)-[:E]->{2,3}(b:Q) RETURN avg(b.n) AS s',
      'MATCH WALK (a:Q WHERE a.k = 1)-[:E]->{1,3}(b) RETURN avg(b.n) AS s',
      // A key no vertex has: count 0, avg null.
      'MATCH WALK (a:Q)-[:E]->{1,2}(b) RETURN avg(b.none) AS s',
      'MATCH WALK (a:Q)-[:E]->{1,2}(b) RETURN count(b.none) AS s',
    ]) {
      const got = query(g, text)[0].s;
      const want = query(g, oracleOf(text))[0].s;

      expect(`${text} ${close(got, want)}`).toBe(`${text} true`);
    }

    expect(query(g, 'MATCH WALK (a:Q)-[:E]->{1,2}(b) RETURN avg(b.none) AS s')).toEqual([
      { s: null },
    ]);
  });

  test('a string COUNTS under count (no decline needed) and raises under avg, as on the general path', () => {
    const odd = build('x');

    for (const text of [
      'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN count(b.n) AS s',
      'MATCH WALK (a:Q WHERE a.k = 1)-[:E]->{1,3}(b) RETURN count(b.n) AS s',
    ]) {
      expect(query(odd, text)).toEqual(query(odd, oracleOf(text)));
    }

    expect(() =>
      query(odd, oracleOf('MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN avg(b.n) AS s')),
    ).toThrow();
    expect(() => query(odd, 'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN avg(b.n) AS s')).toThrow();
  });

  test('the per-source frontier FILLS the avg divisor in the same pass (item 3470), equal to the plain count', () => {
    // A ROUTE claim the answers cannot make: an unfilled holder costs a second pass and answers the same. Two seeds over
    // 40 vertices is selective enough for the per-source arm.
    const seed = (v: { id: unknown }): boolean => v.id === 'v9' || v.id === 'v21';
    const spec = {
      types: ['E'],
      min: 1,
      max: 3,
      isTrail: false,
      inward: false,
      startName: undefined,
      passes: (): boolean => true,
      passesIsVacuous: true,
      seedPasses: seed,
    };
    const walks = varLengthDegreeCount(g, spec);
    const held = { weight: (): number => 1, total: 0, filled: false };

    varLengthDegreeCount(g, { ...spec, weight: (): number => 2, divisor: held });

    expect(walks).toBeGreaterThan(0);
    expect(held).toEqual({ weight: held.weight, total: walks, filled: true });
  });

  test('fractional values agree to the precision contract (item 2401)', () => {
    const frac = build(0.1);

    for (const text of [CASES[0], CASES[5]]) {
      const got = query(frac, text)[0].s as number;
      const want = query(frac, oracleOf(text))[0].s as number;

      expect(Math.abs(got - want)).toBeLessThan(1e-9 * Math.max(1, Math.abs(want)));
    }
  });

  test('a string value declines at run time to the general path, in both arms', () => {
    const odd = build('x');
    const outcome = (text: string): string => {
      try {
        return JSON.stringify(query(odd, text));
      } catch (error) {
        return `throws ${String(error)}`;
      }
    };
    const thrown = CASES.filter((text) => {
      const want = outcome(oracleOf(text));

      expect(outcome(text)).toBe(want);

      return want.startsWith('throws');
    });

    // Both arms must actually meet the string: the recurrence (no gate) and the per-source frontier (a gate).
    expect(thrown).toContain(CASES[0]);
    expect(thrown.some((text) => text.includes(' = '))).toBe(true);
  });

  test('an INDEXED far gate with a free start keeps the weight (the far-seeded reversal counts unweighted)', () => {
    const indexed = build();

    for (let i = 0; i < 40; i += 1) {
      indexed.getVertexById(`v${i}`)!.setProperty('uid', i);
    }

    // A UNIQUE key, so the seek is selective enough to be taken (`seekIsWorthIt`, break-even ~18%).
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['uid'] });

    for (const text of [
      'MATCH WALK (a)-[:E]->{1,3}(b:P) WHERE b.uid = 6 RETURN sum(b.n) AS s',
      'MATCH WALK (a)-[:E]->{2,3}(b:P {uid: 26}) RETURN sum(b.n) AS s',
    ]) {
      const want = query(indexed, oracleOf(text));

      expect(want[0].s).not.toBe(0);
      // TWICE: the reversal walks the other direction's tables only once they are warm or asked for (item 2824).
      expect(query(indexed, text)).toEqual(want);
      expect(query(indexed, text)).toEqual(want);
    }
  });

  test('a string the walk never reaches does not decline', () => {
    const lone = build();

    lone.addVertex({ id: 'stray', labels: ['P'], properties: { n: 'x' } });

    expect(query(lone, CASES[0])).toEqual(query(lone, oracleOf(CASES[0])));
  });

  test('the TRAIL default, a zero-length range, DISTINCT, and the start variable are not this rung (answers agree)', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->{1,3}(b) RETURN sum(b.n) AS s',
      'MATCH WALK (a:Q)-[:E]->{0,2}(b) RETURN sum(b.n) AS s',
      'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN sum(DISTINCT b.n) AS s',
      'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN sum(a.n) AS s',
    ]) {
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });
});
