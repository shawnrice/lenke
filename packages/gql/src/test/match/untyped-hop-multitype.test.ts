import { describe, expect, test } from 'bun:test';

/**
 * Item 2987: an UNTYPED undirected hop count (`MATCH (a:P)-[]-(b) RETURN count(*)`) read every `edgesByLabel` bucket
 * with no dedup, so a TWO-TYPE edge was counted once per type: 10 where the walk answers 7 on the fixture below. The
 * sibling of the gremlin start-filtered hop counts' same defect (`…hasLabel(PERSON).in().count()`, 4 against 3).
 *
 * ORACLE: a vacuous two-variable `WHERE`, which `countShortcut` does not take.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 8; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P'] : ['S'], properties: { n: i } });
  }

  const edge = (id: string, from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  edge('a', 0, 1, ['K']);
  edge('b', 2, 0, ['K']);
  edge('c', 3, 0, ['C']);
  // TWO-TYPE edges: one into a P from an S, one between two Ps.
  edge('d', 5, 2, ['K', 'C']);
  edge('e', 4, 6, ['K', 'C']);
  // A self-loop carrying both types (an undirected hop meets a loop once).
  edge('f', 6, 6, ['K', 'C']);

  return g;
};

const VACUOUS = '(a.n IS NULL OR b.n IS NOT NULL OR a.n = b.n)';

describe('an untyped hop over a two-type edge, counted (item 2987)', () => {
  const g = build();

  for (const pattern of [
    '(a:P)-[]-(b)',
    '(a:P)-[]-(b:S)',
    '(a)-[]-(b)',
    '(a:S)-[]-(b:P)',
    '(a:P)<-[]-(b)',
    '(a:P)-[]->(b)',
    '(a:P)-[:K|C]-(b)',
  ]) {
    const text = `MATCH ${pattern} RETURN count(*) AS c`;

    test(text, () => {
      expect([...query(g, text)]).toEqual([
        ...query(g, `MATCH ${pattern} WHERE ${VACUOUS} RETURN count(*) AS c`),
      ]);
    });
  }

  test('the walk counts each two-type edge once per fitting endpoint', () => {
    // a:1, b:2 (both ends P), c:1, d:1, e:2, f (a P self-loop):1 = 8.
    expect([...query(g, 'MATCH (a:P)-[]-(b) RETURN count(*) AS c')]).toEqual([{ c: 8 }]);
  });
});
