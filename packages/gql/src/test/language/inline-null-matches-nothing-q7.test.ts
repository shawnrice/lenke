import { describe, expect, test } from 'bun:test';

import { Graph, type Vertex } from '@lenke/core';

import { compilePredicate, specializeNarrowPred } from '../../executor/core.js';
import { satisfies } from '../../executor/predicates.js';
import { query } from '../../index.js';

/**
 * OWNER RULING Q7 (item 3711): an inline `{k: null}` matches NOTHING, exactly like `WHERE n.k = null`.
 *
 * It used to be an IS NULL test and matched a stored null AND an absent key, the one place a pattern
 * erased the stored-null/absent distinction that the null-as-value policy keeps everywhere else. ISO
 * names `{k: v}` an `<element pattern predicate>` whose value side is a `<value expression>`, so it is
 * equality under three-valued logic: `k = null` is UNKNOWN and a pattern keeps only TRUE.
 *
 * The old reading is still one spelling away: `WHERE n.k IS NULL` (both), `property_exists(n, k) AND
 * n.k IS NULL` (the stored null alone), `NOT property_exists(n, k)` (the absent key alone).
 *
 * Each shape runs unindexed and indexed, because the index seek was where item 1605 found the old
 * reading's wrong answer, and many shapes have their own specialised route (the single-prop arm, the
 * pair arm, the ordering pair, the count shortcuts, the hop projection, the edge seek).
 */
const build = (indexed: boolean): Graph => {
  const g = new Graph();
  const vs: Vertex[] = [];

  for (let i = 0; i < 12; i += 1) {
    const properties: Record<string, unknown> = { k: i % 3, n: i };

    if (i % 3 === 0) {
      properties.note = null; // stored null
    } else if (i % 3 === 1) {
      properties.note = `x${i}`; // a value
    } // i % 3 === 2: `note` absent

    vs.push(g.addVertex({ id: `u${i}`, labels: ['P'], properties }));
  }

  for (let i = 0; i < 12; i += 1) {
    const properties: Record<string, unknown> = { w: i };

    if (i % 3 === 0) {
      properties.note = null;
    } else if (i % 3 === 1) {
      properties.note = `e${i}`;
    }

    const from = vs[i];
    const to = vs[(i + 1) % 12];

    if (from === undefined || to === undefined) {
      throw new Error('fixture');
    }

    g.addEdge({ id: `e${i}`, from, to, labels: ['R'], properties });
  }

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['note'] });
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });
    g.createIndex({ on: 'edge', kind: 'hash', keys: ['note'] });
  }

  return g;
};

const graphs = [
  ['unindexed', build(false)],
  ['indexed', build(true)],
] as const;

const NOTHING: readonly [string, string, Record<string, unknown>][] = [
  ['literal, count', 'MATCH (u:P {note: null}) RETURN count(*) AS c', {}],
  ['param, count', 'MATCH (u:P {note: $v}) RETURN count(*) AS c', { v: null }],
  ['literal, rows', 'MATCH (u:P {note: null}) RETURN u.n AS n', {}],
  ['param, rows', 'MATCH (u:P {note: $v}) RETURN u.n AS n', { v: null }],
  ['unlabelled', 'MATCH (u {note: null}) RETURN count(*) AS c', {}],
  ['beside a second key', 'MATCH (u:P {k: 0, note: null}) RETURN count(*) AS c', {}],
  ['second key, rows', 'MATCH (u:P {k: 0, note: null}) RETURN u.n AS n', {}],
  ['beside a clause equality', 'MATCH (u:P {note: null}) WHERE u.k = 0 RETURN u.n AS n', {}],
  ['beside a clause ordering', 'MATCH (u:P {note: null}) WHERE u.n > 2 RETURN u.n AS n', {}],
  ['beside an inline WHERE', 'MATCH (u:P {note: null} WHERE u.k = 0) RETURN u.n AS n', {}],
  ['far end of a hop', 'MATCH (a:P)-[:R]->(b:P {note: null}) RETURN count(*) AS c', {}],
  ['far end, rows', 'MATCH (a:P)-[:R]->(b:P {note: null}) RETURN a.n AS n', {}],
  ['near end of a hop', 'MATCH (a:P {note: null})-[:R]->(b) RETURN count(*) AS c', {}],
  ['near end, far rows', 'MATCH (a:P {note: $v})-[:R]->(b) RETURN b.n AS n', { v: null }],
  ['edge literal', 'MATCH ()-[e:R {note: null}]->() RETURN count(*) AS c', {}],
  ['edge param', 'MATCH ()-[e:R {note: $v}]->() RETURN e.w AS w', { v: null }],
  ['edge, from a label', 'MATCH (a:P)-[e:R {note: null}]->(b) RETURN b.n AS n', {}],
  ['product', 'MATCH (a:P {k: 1}), (b:P {note: null}) RETURN count(*) AS c', {}],
  ['var-length far end', 'MATCH (a:P)-[:R]->{1,2}(b:P {note: null}) RETURN count(*) AS c', {}],
  ['EXISTS', 'MATCH (a:P) WHERE EXISTS { (a)-[:R]->(:P {note: null}) } RETURN count(*) AS c', {}],
  ['grouped', 'MATCH (u:P {note: null}) RETURN u.k AS k, count(*) AS c', {}],
  ['DISTINCT', 'MATCH (u:P {note: null}) RETURN DISTINCT u.k AS k', {}],
  ['aggregate', 'MATCH (u:P {note: null}) RETURN collect(u.n) AS ns', {}],
];

/** What a row set reduces to when it is empty: `count(*)` gives one 0 row, `collect` one [] row. */
const empty = (text: string): Record<string, unknown>[] => {
  if (text.includes('count(*) AS c') && !text.includes('u.k AS k')) {
    return [{ c: 0 }];
  }

  return text.includes('collect(') ? [{ ns: [] }] : [];
};

describe('an inline null matches nothing (owner ruling Q7)', () => {
  for (const [label, g] of graphs) {
    for (const [name, text, params] of NOTHING) {
      test(`${label}: ${name}`, () => {
        expect(query(g, text, params)).toStrictEqual(empty(text));
      });
    }
  }
});

describe('the inline form IS the clause form, for every value', () => {
  // The pairs the ruling makes equivalent. Values cover a stored null, a valued key and an absent key.
  const VALUES: readonly unknown[] = [null, 'x1', 'x4', 0, 1, 'nope'];

  for (const [label, g] of graphs) {
    for (const v of VALUES) {
      test(`${label}: v = ${JSON.stringify(v)}`, () => {
        const sorted = (rows: unknown[]): string =>
          JSON.stringify(rows.map((r) => JSON.stringify(r)).toSorted());
        const inline = query(g, 'MATCH (u:P {note: $v}) RETURN u.n AS n', { v });
        const clause = query(g, 'MATCH (u:P) WHERE u.note = $v RETURN u.n AS n', { v });

        expect(sorted(inline)).toBe(sorted(clause));

        const eInline = query(g, 'MATCH ()-[e:R {note: $v}]->() RETURN e.w AS w', { v });
        const eClause = query(g, 'MATCH ()-[e:R]->() WHERE e.note = $v RETURN e.w AS w', { v });

        expect(sorted(eInline)).toBe(sorted(eClause));
      });
    }
  }
});

describe('the old reading is still spelled out, and the valued controls still match', () => {
  const count = (g: Graph, text: string, params: Record<string, unknown> = {}): number =>
    Number(query(g, text, params)[0]?.c);

  for (const [label, g] of graphs) {
    test(label, () => {
      expect(count(g, 'MATCH (u:P) WHERE u.note IS NULL RETURN count(*) AS c')).toBe(8);
      expect(
        count(
          g,
          'MATCH (u:P) WHERE property_exists(u, note) AND u.note IS NULL RETURN count(*) AS c',
        ),
      ).toBe(4);
      expect(count(g, 'MATCH (u:P) WHERE NOT property_exists(u, note) RETURN count(*) AS c')).toBe(
        4,
      );
      expect(count(g, "MATCH (u:P {note: 'x4'}) RETURN count(*) AS c")).toBe(1);
      expect(count(g, 'MATCH (u:P {k: 0}) RETURN count(*) AS c')).toBe(4);
      expect(count(g, "MATCH (u:P {k: 1, note: 'x4'}) RETURN count(*) AS c")).toBe(1);
      expect(count(g, "MATCH ()-[e:R {note: 'e4'}]->() RETURN count(*) AS c")).toBe(1);
    });
  }

  test('OPTIONAL MATCH on an inline null null-fills', () => {
    for (const [, g] of graphs) {
      expect(
        query(g, "MATCH (a:P {note: 'x4'}) OPTIONAL MATCH (a)-[:R]->(b:P {note: null}) RETURN b"),
      ).toStrictEqual([{ b: null }]);
    }
  });

  test('INSERT and SET still store a null; only MATCH changed', () => {
    const g = new Graph();

    query(g, 'INSERT (:Q {id: 1, k: null})');
    expect(query(g, 'MATCH (q:Q) RETURN q.id AS id')).toStrictEqual([{ id: 1 }]);
    expect(query(g, 'MATCH (q:Q {k: null}) RETURN q.id AS id')).toStrictEqual([]);
  });
});

describe('the specialised closures reject an inline null directly', () => {
  // The inline + ORDERING pair arm is not reached by any query today (a real query splits the inline
  // and clause constraints into two preds), so a query-level test cannot see it. A mutant that dropped
  // its null rejection survived the suite until this test called the arm directly.
  const g = build(false);
  const env = { binding: new Map(), params: {}, graph: g } as never;
  const pred = compilePredicate(
    [{ key: 'note', value: { kind: 'lit', value: null } }],
    {
      kind: 'compare',
      op: '>',
      left: { kind: 'prop', variable: 'u', key: 'n' },
      right: { kind: 'lit', value: -1 },
    },
    'u',
  );
  const closure = specializeNarrowPred(pred);

  test('the inline + ordering arm exists for this shape', () => {
    expect(closure).toBeDefined();
  });

  test('it rejects every vertex, as satisfies does', () => {
    // u0 stores a null `note`, u1 has a value, u2 lacks the key: every reading of null is covered.
    for (let i = 0; i < 12; i += 1) {
      const v = g.getVertexById(`u${i}`);

      expect(v).toBeDefined();
      expect(closure?.(v as never, env)).toBe(false);
      expect(satisfies(v as never, pred, new Map() as never, {}, g)).toBe(false);
    }
  });
});
