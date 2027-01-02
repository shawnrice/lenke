import { describe, expect, test } from 'bun:test';

/**
 * Item 3778: a condition INSIDE a pattern that reads another element of it — `(a)-[:E]->(b {k: a.k})` — must answer as
 * the same condition in the clause `WHERE` does. The fast routes and the walk direction took it for a test of its own
 * element, read before the other variable was bound, and lost the rows. Every shape here runs against its `WHERE`
 * spelling, over every projection that has its own route, with and without an index to start from.
 */
import { Graph } from '@lenke/core';

import type { Clause, Query } from '../../ast.js';
import { noFastRoute } from '../../executor/core.js';
import { dropUnreadGroupBinds } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const NODES = 24;

const build = (indexed: boolean): Graph => {
  const g = new Graph();
  const nodes = Array.from({ length: NODES }, (_, i) =>
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { id: i, k: i % 4, m: i % 3 },
    }),
  );

  for (let i = 0; i < NODES * 3; i += 1) {
    g.addEdge({
      from: nodes[i % NODES],
      to: nodes[(i * 7 + Math.floor(i / NODES) * 5 + 1) % NODES],
      labels: [i % 5 === 0 ? 'F' : 'E'],
      properties: { w: i % 4 },
    });
  }

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['id'] });
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });
  }

  return g;
};

/** `[pattern with the condition inside, the bare pattern, the condition]`. */
const SHAPES: [inline: string, bare: string, where: string][] = [];

for (const [key, value] of [
  ['k', 'a.k'],
  ['m', 'a.k + 1'],
]) {
  for (const [own, ownWhere] of [
    ['', ''],
    ['id: 8, ', 'b.id = 8 AND '],
    ['k: 1, ', 'b.k = 1 AND '],
  ]) {
    const inline = `(b:P {${own}${key}: ${value}})`;
    const where = `${ownWhere}b.${key} = ${value}`;

    for (const before of [
      '(a:P)-[:E]->',
      '(a:P)<-[:E]-',
      '(a:P)-[:E]-',
      '(a:P)-[]->',
      '(a:P)-[:E]->(c:P)-[:E]->',
      '(a:P)-[:E]->(c:P)-[:E]->(d)-[:E]->',
      '(a:P)-[:E]->{1,2}',
      '(a:P), ',
      '(a:P) MATCH ',
    ]) {
      SHAPES.push([`${before}${inline}`, `${before}(b:P)`, where]);
    }

    SHAPES.push([
      `(a:P)-[:E]->${inline}-[:E]->(c:P)`,
      '(a:P)-[:E]->(b:P)-[:E]->(c:P)',
      `${ownWhere}b.${key} = ${value}`,
    ]);
  }

  SHAPES.push([
    `(b:P) MATCH (a:P)-[:E]->(b {${key}: ${value}})`,
    '(b:P) MATCH (a:P)-[:E]->(b)',
    `b.${key} = ${value}`,
  ]);
}

for (const [l, r] of [
  ['-', '->'],
  ['<-', '-'],
  ['-', '-'],
]) {
  const bare = `(a:P)${l}[r:E]${r}(b:P)`;
  SHAPES.push(
    [`(a:P)${l}[r:E]${r}(b:P {m: r.w})`, bare, 'b.m = r.w'],
    [`(a:P)${l}[r:E WHERE b.m = r.w]${r}(b:P)`, bare, 'b.m = r.w'],
    [`(a:P)${l}[r:E {w: a.m}]${r}(b:P {k: 1})`, bare, 'r.w = a.m AND b.k = 1'],
    [`(a:P WHERE a.k >= b.k)${l}[r:E]${r}(b:P)`, bare, 'a.k >= b.k'],
  );
}

SHAPES.push(
  ['(a:P)-[r:E]->(c)-[:E]->(b:P {m: r.w})', '(a:P)-[r:E]->(c)-[:E]->(b:P)', 'b.m = r.w'],
  ['(a:P {k: b.k})-[:E]->(c)-[:E]->(b:P)', '(a:P)-[:E]->(c)-[:E]->(b:P)', 'a.k = b.k'],
);

// Two hops and more, each element reading each other one that the walk can already see.
for (const [inline, where] of [
  ['(a:P)-[r:E]->(c WHERE c.m = r.w)-[s:E]->(b:P)', 'c.m = r.w'],
  ['(a:P)-[r:E]->(c)-[s:E WHERE s.w = r.w]->(b:P)', 's.w = r.w'],
  ['(a:P)-[r:E]->(c)-[s:E {w: c.k}]->(b:P)', 's.w = c.k'],
  ['(a:P)-[r:E]->(c)-[s:E WHERE s.w > a.k]->(b:P {id: 8})', 's.w > a.k AND b.id = 8'],
  ['(a:P)-[r:E]->(c WHERE c.k = a.k)-[s:E]->(b:P WHERE b.k = c.k)', 'c.k = a.k AND b.k = c.k'],
  ['(a:P)-[r:E]->(c {k: a.k})-[s:E]->(b:P {id: 8})', 'c.k = a.k AND b.id = 8'],
  ['(a:P)-[r:E]->(c)-[s:E]->(b:P WHERE b.k > c.k)', 'b.k > c.k'],
  ['(a:P)-[r:E]->(c)-[s:E]->(b:P WHERE b.id <> a.id)', 'b.id <> a.id'],
]) {
  SHAPES.push([inline, '(a:P)-[r:E]->(c)-[s:E]->(b:P)', where]);
}

const RETURNS = [
  'RETURN a.id AS xa, b.id AS xb',
  'RETURN count(*) AS c',
  'RETURN a.id AS xa',
  'RETURN b.id AS xb',
  'RETURN a.k AS k, count(*) AS c',
  'RETURN b.k AS k, count(*) AS c',
  'RETURN DISTINCT a.id AS xa',
  'RETURN count(DISTINCT a) AS c',
  'RETURN count(DISTINCT b) AS c',
  'RETURN sum(b.id) AS s, max(a.id) AS m',
  'RETURN a.id AS xa, b.id AS xb ORDER BY b.id, a.id LIMIT 5',
];

/** The same pattern inside a subquery, free and tied to either end. */
const nested = (pattern: string): string[] => [
  `RETURN COUNT { MATCH ${pattern} } AS c`,
  `MATCH (a:P) RETURN a.id AS xa, COUNT { MATCH ${pattern} } AS c`,
  `MATCH (b:P) WHERE EXISTS { MATCH ${pattern} } RETURN b.id AS xb`,
];

const rows = (g: Graph, text: string): string[] =>
  [...(query(g, text) as Iterable<object>)].map((r) => JSON.stringify(r)).toSorted();

describe('a condition that reads another element of its pattern (item 3778)', () => {
  const plain = build(false);
  const indexed = build(true);
  let some = 0;

  for (const [inline, bare, where] of SHAPES) {
    test(inline, () => {
      const pairs = RETURNS.map((ret) => [
        `MATCH ${inline} ${ret}`,
        `MATCH ${bare} WHERE ${where} ${ret}`,
      ]);

      if (!inline.includes(' MATCH ')) {
        const spelled = nested(`${bare} WHERE ${where}`);
        pairs.push(...nested(inline).map((q, i) => [q, spelled[i]]));
      }

      for (const [q, spelled] of pairs) {
        const expected = rows(plain, spelled);
        some += expected.length > 1 ? 1 : 0;
        expect([q, rows(plain, q), rows(indexed, q)]).toEqual([q, expected, expected]);
      }
    });
  }

  test('not vacuous: the shapes have rows', () => {
    expect(some).toBeGreaterThan(300);
  });

  const clausesOf = (q: string): readonly Clause[] => (parse(q) as Query).parts[0].clauses;

  // Both are backstops: today every route and the pass's callers refuse such a pattern on their own as well.
  test('no route is offered a pattern that keeps one, and its lists are read', () => {
    expect(noFastRoute(clausesOf('MATCH (a)-[:E]->(b {k: a.k})-[:E]->(c) RETURN c'))).toBe(true);
    expect(noFastRoute(clausesOf('MATCH (a)-[:E]->(b {k: 1})-[:E]->(c) RETURN c'))).toBe(false);
    expect(noFastRoute(clausesOf('MATCH (a)-[:E]->(b {k: a.k}) RETURN b'))).toBe(false);

    const read = clausesOf('MATCH (a) ((x)-[e:E]->(y)){1,2} (b {k: size(e)}) RETURN b');
    const unread = clausesOf('MATCH (a) ((x)-[e:E]->(y)){1,2} (b {k: 1}) RETURN b');
    expect(dropUnreadGroupBinds(read)).toBe(read);
    expect(dropUnreadGroupBinds(unread)).not.toBe(unread);
  });

  const inlineParts = (q: string): string => {
    const [clause] = clausesOf(q);

    return JSON.stringify((clause as { patterns: unknown }).patterns);
  };

  test('one hop gives the condition to the clause WHERE; a longer pattern keeps what it can test on the way', () => {
    expect(inlineParts('MATCH (a)-[:E]->(b {k: a.k}) RETURN b')).not.toContain('properties');
    expect(inlineParts('MATCH (a)-[:E]->(b)-[:E]->(c {k: a.k}) RETURN b')).toContain('properties');
    expect(inlineParts('MATCH (a {k: c.k})-[:E]->(b)-[:E]->(c) RETURN b')).not.toContain(
      'properties',
    );
    // A condition on its own element is not touched.
    expect(inlineParts('MATCH (a)-[:E]->(b WHERE b.k = b.m) RETURN b')).toContain('where');
  });

  test('a subquery gives it up at any length, where its own routes read it', () => {
    const q = 'RETURN COUNT { MATCH (a)-[:E]->(b)-[:E]->(c {k: a.k}) } AS c';
    expect(JSON.stringify(parse(q))).not.toContain('properties');
  });

  // `ANY SHORTEST` picks among the paths that pass the conditions. One on the two ends holds for every path between them
  // or for none, so it may move.
  test('under a shortest-path selector a condition on the two ends moves', () => {
    for (const inline of [
      'ANY SHORTEST (a)-[:E]->+(b WHERE b.k = a.k)',
      'ANY SHORTEST (a WHERE a.k = b.k)-[:E]->+(b)',
    ]) {
      const ret = 'RETURN a.id AS x, b.id AS y';
      const expected = rows(plain, `MATCH ANY SHORTEST (a)-[:E]->+(b) WHERE a.k = b.k ${ret}`);
      expect(expected.length).toBeGreaterThan(1);
      expect(rows(plain, `MATCH ${inline} ${ret}`)).toEqual(expected);
      expect(rows(indexed, `MATCH ${inline} ${ret}`)).toEqual(expected);
    }
  });

  test('it joins the WHERE that is written there', () => {
    const inline = 'MATCH (a:P)-[:E]->(b {k: a.k}) WHERE b.id > 9 RETURN a.id AS x, b.id AS y';
    const spelled =
      'MATCH (a:P)-[:E]->(b) WHERE b.k = a.k AND b.id > 9 RETURN a.id AS x, b.id AS y';
    expect(rows(plain, inline)).toEqual(rows(plain, spelled));
    expect(rows(plain, inline)).not.toEqual([]);
  });

  test('an element with no name keeps its condition', () => {
    for (const [inline, spelled] of [
      ['(a:P)-[:E]->({k: a.k})', '(a:P)-[:E]->(b) WHERE b.k = a.k'],
      ['(a:P)-[{w: a.k}]->(b)', '(a:P)-[r]->(b) WHERE r.w = a.k'],
      ['(a:P)-[:E]->()-[:E]->({k: a.k})', '(a:P)-[:E]->()-[:E]->(b) WHERE b.k = a.k'],
    ]) {
      const ret = 'RETURN a.id AS x';
      const expected = rows(plain, `MATCH ${spelled} ${ret}`);
      expect(expected.length).toBeGreaterThan(1);
      expect(rows(plain, `MATCH ${inline} ${ret}`)).toEqual(expected);
      expect(rows(indexed, `MATCH ${inline} ${ret}`)).toEqual(expected);
    }
  });
});

describe('names and subqueries inside a pattern (item 3778)', () => {
  const g = build(false);

  test('a subquery in an inline WHERE is asked for each row', () => {
    const inline = 'MATCH (b:P WHERE EXISTS { (b)-[:E {w: 2}]->() }) RETURN b.id AS x';
    const spelled = 'MATCH (b:P) WHERE EXISTS { (b)-[:E {w: 2}]->() } RETURN b.id AS x';
    expect(rows(g, inline)).toEqual(rows(g, spelled));
    expect(rows(g, inline).length).toBeLessThan(NODES);
  });

  test('a subquery after a CALL is asked for each row', () => {
    const after =
      'MATCH (b:P) CALL (b) { RETURN 1 AS one } RETURN b.id AS x, COUNT { (b)-[:E]->() } AS c';
    const spelled = 'MATCH (b:P) RETURN b.id AS x, COUNT { (b)-[:E]->() } AS c';
    expect(rows(g, after)).toEqual(rows(g, spelled));
  });

  test('an unknown name is refused, inside a pattern and after a CALL', () => {
    for (const q of [
      'MATCH (a:P {k: zz}) RETURN a',
      'MATCH (a:P)-[r:E WHERE r.w = zz]->(b) RETURN a',
      'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b {k: zz}) } RETURN a',
      'INSERT (:P {k: zz})',
      'MATCH (a:P) CALL (a) { RETURN 1 AS one } RETURN zz',
      'CALL degree() RETURN zz',
    ]) {
      expect(() => [...(query(g, q) as Iterable<object>)]).toThrow('`zz`');
    }
  });

  test('a repeated sub-path reads its own variables', () => {
    const q = 'MATCH (a:P) ((x)-[e:E]->(y) WHERE y.k > x.k){1,2} (b:P) RETURN count(*) AS c';
    expect(rows(g, q)).not.toEqual(['{"c":0}']);
    expect(() => query(g, q.replace('e:E', 'e:E WHERE e.w < y.k'))).not.toThrow();
  });

  test('a later condition keeps the lists of a repeated sub-path', () => {
    const inline =
      'MATCH (a:P) ((x)-[e:E]->(y)){1,2} (b:P WHERE b.m = size(e)) RETURN count(*) AS c';
    const spelled =
      'MATCH (a:P) ((x)-[e:E]->(y)){1,2} (b:P) WHERE b.m = size(e) RETURN count(*) AS c';
    expect(rows(g, inline)).toEqual(rows(g, spelled));
    expect(rows(g, inline)).not.toEqual(['{"c":0}']);
  });
});
