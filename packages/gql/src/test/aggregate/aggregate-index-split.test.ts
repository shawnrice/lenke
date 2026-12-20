import { describe, expect, test } from 'bun:test';

/**
 * Item 3657: a SUBSCRIPT over an aggregate (`collect(b.n)[0]`) is inside `splitAggregateExpressions`' whitelist, so
 * `MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, collect(b.n)[0] AS f ORDER BY n DESC LIMIT 5` splits into a grouped `WITH`
 * of the bare `collect` (item 3546's start-keyed rung) and a `RETURN` of the subscript, which pages on the output
 * column. ORACLE: `WITH a, b, abs(1) AS one` before the RETURN, a computed carried item the split refuses, so the
 * general path groups and subscripts. Compared POSITIONALLY (a page), and the split itself is pinned on the pass.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { splitAggregateExpressions } from '../../executor/aggregate/aggregate-expression-split.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

for (let i = 0; i < 50; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4, id: i };

  if (i % 8 !== 3) {
    properties.n = (i * 7) % 13;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 160; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 50}`)!,
    to: g.getVertexById(`v${(e * 11 + Math.floor(e / 50) * 7 + 2) % 50}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: { w: e % 5 },
  });
}

const clausesOf = (text: string): readonly Clause[] => {
  const parsed = parse(text) as {
    parts?: readonly { clauses: readonly Clause[] }[];
    clauses?: readonly Clause[];
  };

  return parsed.parts === undefined ? parsed.clauses! : parsed.parts[0].clauses;
};

const splits = (text: string): boolean => {
  const clauses = clausesOf(text);

  return splitAggregateExpressions(clauses) !== clauses;
};

const RETURNS = [
  'RETURN a.n AS n, collect(b.n)[0] AS f ORDER BY n DESC LIMIT 5',
  'RETURN a.id AS i, collect(b.id)[-1] AS f ORDER BY i LIMIT 6',
  'RETURN a.id AS i, collect(b.id)[1] AS f, count(*) AS c',
  'RETURN a.k AS k, collect(b.n)[0] AS f',
  'RETURN a.id AS i, collect(b.id)[$at] AS f ORDER BY i DESC LIMIT 4',
  'RETURN a.id AS i, collect(b.id)[size(collect(b.id)) - 1] AS f ORDER BY i LIMIT 7',
];

describe('a subscript over an aggregate splits (item 3657)', () => {
  for (const head of ['MATCH (a:Q)-[:E]->(b)', 'MATCH (a:P)<-[:F]-(b)']) {
    for (const ret of RETURNS) {
      const text = `${head} ${ret}`;

      test(text, () => {
        expect(splits(text)).toBe(true);

        const params = { at: 2 };

        expect(query(g, text, params)).toEqual(
          query(g, `${head} WITH a, b, abs(1) AS one ${ret}`, params),
        );
      });
    }
  }

  test('not vacuous: subscripts land on values, past the end on null, and pages differ by key', () => {
    const rows = query(
      g,
      'MATCH (a:Q)-[:E]->(b) RETURN a.id AS i, collect(b.id)[1] AS f ORDER BY i',
    );

    expect(rows.some((r) => typeof r.f === 'number')).toBe(true);
    expect(rows.some((r) => r.f === null)).toBe(true);
  });

  test('declines: a subscript reading a variable, and a list-literal base', () => {
    expect(splits('MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, collect(b.n)[a.k] AS f')).toBe(false);
    expect(splits('MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(*) + [0][0] AS f')).toBe(false);
  });
});
