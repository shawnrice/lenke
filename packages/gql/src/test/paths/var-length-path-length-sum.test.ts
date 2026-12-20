import { describe, expect, test } from 'bun:test';

/**
 * Item 3435: `MATCH p = (a)-[:T]->{m,n}(b) RETURN sum(path_length(p))` from `varLengthCount`'s level arms, each depth's
 * walk count weighted by its length. ORACLE: the same query with `WHERE path_length(p) >= 1` — vacuous (every case has
 * `m >= 1`), but it reads `p`, so the rung declines and the general path answers. Ungated starts take the full level
 * recurrence; gated ones the per-source walk / trail arms. Trail mode up to depth 4 exercises the trail correction,
 * which the fixture's self-loops and parallel edges make non-zero.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();
  const N = 26;

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 5 },
    });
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

  for (let i = 0; i < N; i += 1) {
    edge(i, (i * 7 + 3) % N, 'E');
    edge(i, (i * i + 5) % N, i % 4 === 0 ? 'F' : 'E');
  }

  edge(3, 3, 'E');
  edge(6, 6, 'E');
  edge(9, 12, 'E');
  edge(9, 12, 'E');
  edge(12, 9, 'E');

  return g;
};

const g = build();
const slot = (text: string): unknown => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return (compileLinear(part) as unknown as { varLengthCount: unknown }).varLengthCount;
};
const oracleOf = (text: string): string =>
  text.replace(
    ' RETURN',
    text.includes(') WHERE ')
      ? ' AND path_length(p) >= 1 RETURN'
      : ' WHERE path_length(p) >= 1 RETURN',
  );

const CASES = [
  'MATCH p = (a:Q)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a)-[:E]->{2,4}(b:Q) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a)<-[:E]-{1,2}(b) RETURN sum(path_length(p))',
  'MATCH p = WALK (a:Q)-[:E]->{1,4}(b) RETURN sum(path_length(p)) AS s',
  'MATCH p = WALK (a)-[:E|F]->{3,5}(b:Q) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a:Q WHERE a.k = 1)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s',
  // Two sources of 26 vertices: the per-source WALK arm (`PER_SOURCE_MIN_RATIO`).
  'MATCH p = WALK (a:Q WHERE a.k = 1)-[:E]->{1,4}(b) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a:Q)-[:E]->{1,4}(b) WHERE a.k < 3 RETURN sum(path_length(p)) AS s',
  'MATCH p = WALK (a:P {k: 2})-[:E]->{2,3}(b WHERE b.k > 0) RETURN sum(path_length(p)) AS s',
  'MATCH p = (a:P)-[:E]->{1,2}(b:Q) WHERE b.k <> 4 RETURN sum(path_length(p)) AS s',
];

describe('sum(path_length(p)) as a length-weighted walk count (item 3435)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(slot(text)).not.toBeNull();
      expect(slot(oracleOf(text))).toBeNull();

      const want = query(g, oracleOf(text));

      expect(Object.values(want[0])[0]).toBeGreaterThan(0);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('the far-seeded reversal is skipped: an indexed far gate, asked repeatedly so the reversed tables are warm', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const text = 'MATCH p = (a)-[:E]->{1,3}(b {k: 2}) RETURN sum(path_length(p)) AS s';
    const want = query(indexed, oracleOf(text));

    for (let round = 0; round < 3; round += 1) {
      expect(query(indexed, text)).toEqual(want);
    }
  });

  test('p read inside a node WHERE is not the weighted count', () => {
    const text =
      'MATCH p = (a:Q)-[:E]->{1,3}(b WHERE path_length(p) >= 2) RETURN sum(path_length(p)) AS s';

    expect(slot(text)).toBeNull();
    expect(query(g, text)).toEqual(query(g, oracleOf(text)));
  });

  test('not a count: the weighted sum exceeds the walk count when lengths vary', () => {
    const [text] = CASES;
    const sum = Object.values(query(g, text)[0])[0] as number;
    const count = Object.values(
      query(g, 'MATCH (a:Q)-[:E]->{1,3}(b) RETURN count(*) AS c')[0],
    )[0] as number;

    expect(sum).toBeGreaterThan(count);
  });

  test('declines: a zero-length row, ACYCLIC, one hop, p read elsewhere, DISTINCT, another path, a second item', () => {
    for (const text of [
      'MATCH p = (a:Q)-[:E]->{0,3}(b) RETURN sum(path_length(p)) AS s',
      'MATCH p = ACYCLIC (a:Q)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s',
      'MATCH p = (a:Q)-[:E]->{1,1}(b) RETURN sum(path_length(p)) AS s',
      'MATCH p = (a:Q)-[:E]->{1,3}(b) WHERE size(nodes(p)) > 2 RETURN sum(path_length(p)) AS s',
      'MATCH p = (a:Q)-[:E]->{1,3}(b) RETURN sum(DISTINCT path_length(p)) AS s',
      'MATCH p = (a:Q)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s, count(*) AS c',
      'MATCH p = (a:Q)-[:E]->{1,3}(b) RETURN sum(path_length(p) + 1) AS s',
    ]) {
      expect(`${text} ${slot(text) === null}`).toBe(`${text} true`);
    }
  });
});
