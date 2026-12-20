import { describe, expect, test } from 'bun:test';

/**
 * Item 3116: `MATCH <chain> WITH <end>, count(*) AS c [WHERE <c>] RETURN <fold of c>` is answered from per-vertex walk
 * counts. ORACLE: the first relationship named AND READ (`-[r:E]-> … WHERE r IS NOT NULL` on the MATCH), which the
 * rung refuses (its chain carries no WHERE), so the general path's WITH pipeline answers. The fixture is MIXED, with
 * a self-loop, duplicate edges and branching LCG targets so walk counts vary.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    // Item 3117: `m` is absent on every fifth vertex (so `count(m)` differs from the walks, and a vertex reached only
    // from m-less starts has an all-NULL `sum`, which declines); `f` is a float, which declines a `sum`.
    g.addVertex({
      id: `v${i}`,
      labels: i % 7 === 0 ? ['Q'] : ['P'],
      // `m` absent on every fifth vertex: an all-NULL group sums to 0 on both paths.
      properties: i % 5 === 0 ? { n: i, f: i * 0.1 } : { n: i, m: i * 3 - 70, f: i * 0.1 },
    });
  }

  let seed = 11;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };
  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      edge(i, next() % 60);
    }
  }

  edge(5, 5);
  edge(8, 9);
  edge(8, 9);

  return g;
};

const oracle = (text: string): string =>
  text
    .replace('-[:E]->', '-[r:E]->')
    .replace('<-[:E]-', '<-[r:E]-')
    .replace(' WITH ', ' WHERE r IS NOT NULL WITH ');

describe('a WITH count fold from walk counts (item 3116)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 1 RETURN count(*) AS n',
    'MATCH (a:P)-[:E]->(z) WITH a, count(*) AS d RETURN avg(d) AS m',
    'MATCH (a)-[:E]->(b)-[:E]->(z:P) WITH z, count(*) AS c WHERE c >= 3 RETURN sum(c) AS s',
    'MATCH (a:P)-[:E]->(b)-[:E]->(z) WITH a, count(*) AS c RETURN max(c) AS x',
    'MATCH (a)-[:E]->(b)-[:E]->(z) WITH a, count(*) AS c WHERE c < 4 RETURN min(c) AS x',
    'MATCH (a:P)<-[:E]-(z:P) WITH z, count(*) AS c WHERE c = 1 RETURN count(c) AS n',
    'MATCH (a)-[:E]->(b)-[:E]->(c2)-[:E]->(z:Q) WITH z, count(*) AS c RETURN avg(c) AS m',
    'MATCH (a:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 1000 RETURN count(*) AS n',
    'MATCH (a:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 1000 RETURN sum(c) AS s',
    // Item 3117: sum / count of the OTHER end's property, start and far keys, one to three hops.
    'MATCH (a:P)-[:E]->(z:P) WITH z, sum(a.n) AS s WHERE s > 40 RETURN count(*) AS n',
    'MATCH (a)-[:E]->(z) WITH z, sum(a.m) AS s RETURN sum(s) AS t',
    'MATCH (a)-[:E]->(z) WITH z, count(a.m) AS s WHERE s >= 2 RETURN count(*) AS n',
    'MATCH (a:P)-[:E]->(b)-[:E]->(z) WITH a, sum(z.m) AS s RETURN min(s) AS x',
    'MATCH (a)-[:E]->(b)-[:E]->(z:P) WITH a, count(z.m) AS s RETURN avg(s) AS m',
    'MATCH (a:P)<-[:E]-(z) WITH z, sum(a.n) AS s RETURN max(s) AS x',
    'MATCH (a)-[:E]->(b)-[:E]->(c2)-[:E]->(z) WITH z, sum(a.n) AS s WHERE s % 2 = 0 RETURN count(*) AS n',
    'MATCH (a)-[:E]->(z) WITH z, sum(a.f) AS s RETURN max(s) AS x',
    'MATCH (a)-[:E]->(b)-[:E]->(z) WITH z, sum(a.f) AS s RETURN sum(s) AS x',
    // The keyed end's OWN property is not the seeded walk's (declined at detection).
    'MATCH (a)-[:E]->(z) WITH z, sum(z.n) AS s RETURN max(s) AS x',
    'MATCH (a)-[:E]->(z) WITH a, count(a.m) AS s RETURN sum(s) AS x',
  ]) {
    test(text, () => {
      expect(oracle(text)).not.toBe(text);
      const fast = query(g, text);
      const slow = query(g, oracle(text));

      // A FLOAT `sum` (`a.f`) carries item 2401's PRECISION contract, not bit identity: two paths add in different
      // orders. 1e-9 relative sits far above reassociation noise and far below a dropped or doubled row.
      if (text.includes('.f)')) {
        const [x] = Object.values(fast[0] as Record<string, number>);
        const [y] = Object.values(slow[0] as Record<string, number>);

        expect(Math.abs(x - y)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(y)));
      } else {
        expect(JSON.stringify(fast)).toBe(JSON.stringify(slow));
      }
    });
  }
});
