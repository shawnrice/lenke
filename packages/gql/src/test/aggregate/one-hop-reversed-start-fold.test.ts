import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 3053: item 2983's reversed start-keyed fold (a FAR-keyed group over START values) takes ONE hop under item
 * 3019's gate, so one-hop `RETURN z.k, <agg>(a.x)` stops taking the general path (`count(DISTINCT a.k)` 1062 ms ->
 * see CLOSED.md, at 200,000 nodes). The ORACLE adds an always-true conjunct over both ends, which the fold declines.
 * Integer values keep every sum exact; the fixture has a self-loop, parallel edges, two edge types, labels on a
 * subset, absent keys and values, and far keys splitting `1` / `'1'` and `0` / `-0`.
 */
const fixture = (): Graph => {
  const g = new Graph();
  const keys: unknown[] = [1, '1', 1, 0, -0, 2, 3, undefined, 'x', 2, 1, 4, 0, 5];
  const n = keys.length;

  keys.forEach((k, i) => {
    const props: Record<string, unknown> = { n: i * 3 - 7 };

    if (k !== undefined) {
      props.k = k;
    }

    if (i % 5 !== 2) {
      props.m = (i * 7) % 11;
    }

    g.addVertex({
      id: `v${String(i)}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: props,
    });
  });

  let e = 0;
  const edge = (from: number, to: number, type: string): void => {
    g.addEdge({
      id: `e${String(e)}`,
      from: g.getVertexById(`v${String(from)}`)!,
      to: g.getVertexById(`v${String(to)}`)!,
      labels: [type],
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < n; i += 1) {
    edge(i, (i * 5 + 1) % n, 'E');
    edge(i, (i * 3 + 2) % n, i % 2 === 0 ? 'E' : 'F');
  }

  edge(4, 4, 'E');
  edge(1, 2, 'E');
  edge(1, 2, 'E');

  return g;
};

const routes = (text: string): string[] => {
  const q = parse(text) as never as { parts: readonly never[] };

  return Object.entries(compileLinear(q.parts[0]) as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const bag = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

const ALWAYS = '(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

describe('one-hop far-keyed group over START values, as the reversed start-keyed fold (item 3053)', () => {
  const g = fixture();

  for (const head of [
    'MATCH (a:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(z)',
    'MATCH (a)<-[:E]-(z:Q)',
    'MATCH (a)-[:F]->(z:P)',
  ]) {
    for (const agg of [
      'sum(a.m)',
      'min(a.m)',
      'max(a.n)',
      'avg(a.m)',
      'count(a.m)',
      'count(DISTINCT a.k)',
      'sum(DISTINCT a.m)',
    ]) {
      const ret = `RETURN z.k AS k, ${agg} AS v`;
      const text = `${head} ${ret}`;

      test(text, () => {
        expect(routes(text)).toContain('chainStartGroupedFold');
        expect(bag(query(g, text))).toStrictEqual(bag(query(g, `${head} WHERE ${ALWAYS} ${ret}`)));
      });
    }
  }

  test('a one-hop shape a one-hop grouped rung answers keeps that rung', () => {
    // A far-keyed count(*) is the level fold's (items 3045 / 3046); a near-keyed aggregate stays groupedHopAggregate.
    expect(routes('MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c')).not.toContain(
      'chainStartGroupedFold',
    );
    expect(routes('MATCH (a:P)-[:E]->(z:P) RETURN a.k AS k, max(a.n) AS m')).toContain(
      'groupedHopAggregate',
    );
  });
});
