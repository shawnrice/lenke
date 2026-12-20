import { describe, expect, test } from 'bun:test';

/**
 * Item 3451: `stddev_pop` / `stddev_samp` over the far node fold from weighted `sum(x)`, `sum(x*x)` and `count(x)` in
 * item 3012's multi-aggregate fold. ORACLE: the same RETURN through a READ path variable (the general path). Floats are
 * compared under item 2401's PRECISION contract (relative 1e-9), not bit-for-bit; a raise must raise (the second fixture
 * holds a STRING). Values are integers, halves, nulls and absent keys; one fixture has a single far value under a label
 * (reached by several walks: n copies of one value, deviation 0), and an unreachable label gives zero values (null).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 6 !== 4) {
      properties.n = i % 9 === 2 ? null : ((i * 7) % 13) / 2;
    }

    if (withString && i === 17) {
      properties.n = 'x';
    }

    const labels = i % 3 === 0 ? ['P', 'Q'] : ['P'];

    if (i === 20) {
      labels.push('One');
    }

    g.addVertex({
      id: `v${i}`,
      labels,
      properties: i === 20 ? { ...properties, n: 5 } : properties,
    });
  }

  let e = 0;

  for (let i = 0; i < 26; i += 1) {
    for (const to of [(i * 7 + 3) % 26, (i * i + 5) % 26, 20]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [i % 4 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  // Exactly ONE walk reaches `Solo`: `stddev_samp` is null below two values.
  const solo = g.addVertex({ id: 'solo', labels: ['Solo'], properties: { n: 3 } });

  g.addEdge({
    id: 'e-solo',
    from: g.getVertexById('v0')!,
    to: solo,
    labels: ['E'],
    properties: {},
  });

  return g;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return query(g, text);
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

const closeEnough = (a: unknown, b: unknown): boolean => {
  if (typeof a === 'string' || typeof b === 'string') {
    return a === b;
  }

  const [ra] = a as Record<string, unknown>[];
  const [rb] = b as Record<string, unknown>[];

  return Object.keys(rb).every((k) => {
    const x = ra[k];
    const y = rb[k];

    return (
      x === y ||
      (typeof x === 'number' &&
        typeof y === 'number' &&
        Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(y)))
    );
  });
};

const routes = (text: string) => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return compileLinear(part) as unknown as { chainFoldLevels: unknown };
};

const CASES = [
  'MATCH (a:Q)-[:E]->(z) RETURN stddev_pop(z.n) AS s',
  'MATCH (a:Q)-[:E]->(z) RETURN avg(z.n) AS m, stddev_samp(z.n) AS s',
  'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN stddev_samp(z.n) AS s, count(*) AS c',
  'MATCH (a)<-[:E]-(z:P) RETURN stddev_pop(z.n) AS p, stddev_samp(z.n) AS s',
  'MATCH (a:Q)-[:E]->(z:One) RETURN stddev_samp(z.n) AS s, stddev_pop(z.n) AS p',
  'MATCH (a:Q)-[:E]->(z:Nope) RETURN stddev_pop(z.n) AS p, count(z.n) AS c',
  'MATCH (a:Q)-[:E]->(z:Solo) RETURN stddev_samp(z.n) AS s, stddev_pop(z.n) AS p',
];

describe('stddev over the far node, folded (item 3451)', () => {
  for (const withString of [false, true]) {
    const g = build(withString);

    for (const text of CASES) {
      test(`${withString ? '[string n] ' : ''}${text}`, () => {
        const oracle = text
          .replace('MATCH (', 'MATCH p = (')
          .replace(' RETURN', ' WHERE path_length(p) > 0 RETURN');
        const got = outcome(g, text);
        const want = outcome(g, oracle);

        expect(
          closeEnough(got, want) ? 'agree' : `${JSON.stringify(got)} vs ${JSON.stringify(want)}`,
        ).toBe('agree');
      });
    }
  }

  test('not vacuous: one value repeated over several walks has no spread, none is null, elsewhere a real spread', () => {
    const g = build(false);

    // Several walks reach the one `One` vertex: n >= 2 copies of one value, so both deviations are 0 (multiplicity counts).
    expect(outcome(g, CASES[4])).toEqual([{ s: 0, p: 0 }]);
    expect(outcome(g, CASES[5])).toEqual([{ p: null, c: 0 }]);
    expect(outcome(g, CASES[6])).toEqual([{ s: null, p: 0 }]);
    expect((outcome(g, CASES[0]) as { s: number }[])[0].s).toBeGreaterThan(0);
  });

  test('the route: a lone stddev and a stddev beside others take the fold; DISTINCT declines', () => {
    expect(routes(CASES[0]).chainFoldLevels).not.toBeNull();
    expect(routes(CASES[1]).chainFoldLevels).not.toBeNull();
    expect(
      routes('MATCH (a:Q)-[:E]->(z) RETURN stddev_pop(DISTINCT z.n) AS s, count(*) AS c')
        .chainFoldLevels,
    ).toBeNull();
  });
});
