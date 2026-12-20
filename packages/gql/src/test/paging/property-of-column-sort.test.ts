import { describe, expect, test } from 'bun:test';

/**
 * Item 3005: a grouped `RETURN a, … ORDER BY …, a.n` — a sort key that is a PROPERTY of a projected NODE column —
 * rides the grouped rung with a hidden sort column. Compared IN ORDER (every tie is broken by a unique `n`, so the
 * order is fully specified), against ONE conjunct reading both ends, vacuous under nulls — the gate split refuses
 * it, so the general path answers. (Two single-end conjuncts would be ADMITTED by the fold's gate split, so the oracle
 * would ride the rung under test: the first version did, and a constant hidden sort value survived.)
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const c = compileLinear(
    (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear,
  ) as unknown as Record<string, unknown>;

  return Object.keys(c).filter(
    (k) => !['clauses', 'writes', 'withPrefix'].includes(k) && c[k] !== null,
  );
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    // `n` UNIQUE where present (a total tie-break), absent on a few (null sorts), `k` a small repeated key.
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 11 !== 4) {
      properties.n = (i * 7) % 31;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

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

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26);

    if (i % 3 !== 0) {
      edge(i, (i * i + 5) % 26);
    }
  }

  edge(6, 9);
  edge(6, 9);

  return g;
};

const ids = (rows: readonly unknown[]): string =>
  JSON.stringify(
    rows.map((r) =>
      Object.fromEntries(
        Object.entries(r as Record<string, unknown>).map(([k, v]) => [
          k,
          typeof v === 'object' && v !== null && 'id' in v ? (v as { id: string }).id : v,
        ]),
      ),
    ),
  );

describe('a sort key that is a property of a node column (item 3005)', () => {
  const g = build();
  // TWO hops: the grouped chain folds sort through `groupedSortedOrPaged`, which this item extends. (The ONE-hop
  // grouped count, `groupHopShortcut`, sorts through its own `groupedProjection` and is not covered: open.)
  const H1 = 'MATCH (a:P)-[:E]->(b)-[:E]->(x)';
  const tails = [
    'RETURN x, count(*) AS d ORDER BY d DESC, x.n LIMIT 5',
    'RETURN x, count(*) AS d ORDER BY d, x.n DESC LIMIT 7',
    'RETURN x, count(*) AS d ORDER BY x.n NULLS FIRST, d LIMIT 6',
    'RETURN count(*) AS d, x ORDER BY d DESC, x.n SKIP 3 LIMIT 4',
    'RETURN x, count(*) AS d ORDER BY x.k, x.n DESC',
    'RETURN a, count(*) AS d ORDER BY d DESC, a.n LIMIT 5',
    'RETURN a, sum(x.k) AS d ORDER BY d DESC, a.n LIMIT 5',
  ];

  for (const tail of tails) {
    const text = `${H1} ${tail}`;

    test(text, () => {
      expect(ids([...query(g, text)])).toBe(
        ids([...query(g, `${H1} WHERE a.n IS NULL OR a.n IS NOT NULL OR x.n IS NULL ${tail}`)]),
      );
    });
  }

  // Item 3006: the ONE-hop grouped count (`groupHopShortcut`) and the node-scan tally sort through `sortGroupRows`.
  for (const text of [
    'MATCH (a:P)<-[:E]-(x) RETURN a, count(x) AS d ORDER BY d DESC, a.n LIMIT 5',
    'MATCH (a:P)<-[:E]-(x) RETURN a, count(*) AS d ORDER BY a.n NULLS FIRST, d LIMIT 6',
    'MATCH (a:P)-[:E]->(x) RETURN count(*) AS d, x ORDER BY d DESC, x.n SKIP 2 LIMIT 4',
    'MATCH (a:P)-[:E]->(x) RETURN x, count(*) AS d ORDER BY x.k, x.n DESC',
    'MATCH (a:P)<-[:E]-(x) WITH a, count(x) AS d ORDER BY d DESC, a.n LIMIT 5 MATCH (a)-[:E]->(z) RETURN count(*) AS c',
  ]) {
    test(text, () => {
      const oracle = text.replace(
        /^MATCH \(a:P\)(<-\[:E\]-|-\[:E\]->)\(x\)/,
        (m) => `${m} WHERE a.n IS NULL OR a.n IS NOT NULL OR x.n IS NULL`,
      );

      expect(oracle).not.toBe(text);
      expect(ids([...query(g, text)])).toBe(ids([...query(g, oracle)]));
    });
  }

  test('the route: a one-hop property sort takes groupHopShortcut', () => {
    expect(
      routes('MATCH (a:P)<-[:E]-(x) RETURN a, count(x) AS d ORDER BY d DESC, a.n LIMIT 5'),
    ).toContain('groupHopShortcut');
  });

  test('the projected columns are exactly the RETURN items, in order (the hidden sort column is gone)', () => {
    const [row] = [...query(g, `${H1} RETURN x, count(*) AS d ORDER BY d DESC, x.n LIMIT 1`)];

    expect(Object.keys(row as object)).toEqual(['x', 'd']);
  });

  test('the route: a property-of-node-column sort takes the grouped rung', () => {
    expect(
      routes(`${H1} RETURN x, count(*) AS d ORDER BY d DESC, x.n LIMIT 5`).length,
    ).toBeGreaterThan(0);
  });
});
