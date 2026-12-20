import { describe, expect, test } from 'bun:test';

/**
 * Item 3403: `count(DISTINCT <far>)` over a one-hop edge-filtered pattern is answered as the MIRRORED pattern's
 * `count(DISTINCT <start>)` by item 3192 / 3337's edge-exists rung. ORACLE: the general path, through a read path
 * variable (`path_length(p) > 0`; an unread one is dropped, item 3398).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import {
  detectEdgeExistsDistinctFar,
  numericEdgeTest,
} from '../../executor/subquery/edge-exists-distinct.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const linear = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly unknown[] };

  return compileLinear(parsed.parts[0] as never);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? { n: i } : { n: i, k: i % 4 },
    });
  }

  let e = 0;

  for (let i = 0; i < 26; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};

const CASES = [
  'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
  'MATCH (a)-[e:E WHERE e.w IS NULL]->(b) RETURN count(DISTINCT b) AS c',
  'MATCH (a:Q)-[e:E]->(b) WHERE e.w > 1 RETURN count(DISTINCT b) AS c',
  'MATCH (a)<-[e:E]-(b:Q) WHERE e.w <> 3 RETURN count(DISTINCT b) AS c',
  'MATCH (a)-[e:E]->(b) WHERE a.k = 1 RETURN count(DISTINCT b) AS c',
];

describe('count(DISTINCT far) over a one-hop edge filter, mirrored (item 3403)', () => {
  for (const text of CASES) {
    test(text, () => {
      const slot = linear(text).chainFoldLevels;

      expect(slot).not.toBeNull();
      expect(slot?.(g, {})).toEqual(query(g, oracleOf(text)));
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('declines what the mirrored rung declines, and still answers', () => {
    for (const text of [
      // A far node with inline properties is the mirrored START's; it has no rung here.
      'MATCH (a {k: 1})-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
      // count(DISTINCT a) keeps its own (unmirrored) route, and an aggregate over the far's property is not this shape.
      'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b.k) AS c',
    ]) {
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });

  test('not vacuous: the filter changes the far count', () => {
    expect(
      query(g, 'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c'),
    ).not.toEqual(query(g, 'MATCH (a)-[e:E]->(b) RETURN count(DISTINCT b) AS c'));
  });
});

describe('item 3506: EQUALITY on the edge (`=` / `<>`) through compareTruth, not `===`', () => {
  // The edge values `structuralEq` and `===` would split: -0 against 0, NaN, a list, a string, a boolean, null, absent.
  const W: readonly unknown[] = [3, -0, 0, Number.NaN, [3], '3', true, null, undefined, 3, 1];
  const h = new Graph();

  for (let i = 0; i < 20; i += 1) {
    h.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let i = 0; i < 20; i += 1) {
    for (const [j, to] of [(i * 3 + 1) % 20, (i * 7 + 2) % 20].entries()) {
      const w = W[(i * 2 + j) % W.length];

      h.addEdge({
        id: `e${i}-${j}`,
        from: h.getVertexById(`v${i}`)!,
        to: h.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: w === undefined ? {} : { w },
      });
    }
  }

  for (const text of [
    'MATCH (a)-[e:E]->(b) WHERE e.w = 3 RETURN count(DISTINCT b) AS c',
    'MATCH (a)-[e:E]->(b) WHERE e.w = 0 RETURN count(DISTINCT b) AS c',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w <> 3 RETURN count(DISTINCT b) AS c',
    "MATCH (a)-[e:E]->(b) WHERE e.w = '3' RETURN count(DISTINCT b) AS c",
    'MATCH (a)<-[e:E]-(b) WHERE e.w = true RETURN count(DISTINCT b) AS c',
  ]) {
    test(text, () => {
      const slot = linear(text).chainFoldLevels;
      const want = query(h, oracleOf(text));

      expect(slot).not.toBeNull();
      expect(slot?.(h, {})).toEqual(want);
      expect(query(h, text)).toEqual(want);
    });
  }

  test('the hand counts: `= 0` takes the numeric zeros (-0 included), `= 3` the number 3 only', () => {
    const edges = [...h.edges];
    const zeros = edges.filter((e) => e.properties.w === 0).length;
    const threes = edges.filter((e) => e.properties.w === 3).length;

    expect(zeros).toBeGreaterThan(1);
    expect(threes).toBeGreaterThan(0);
    expect(query(h, 'MATCH (a)-[e:E]->(b) WHERE e.w = 0 RETURN count(*) AS c')[0].c).toBe(zeros);
    expect(query(h, 'MATCH (a)-[e:E]->(b) WHERE e.w = 3 RETURN count(*) AS c')[0].c).toBe(threes);
  });

  test('the ROUTE: equality is specialized (a route choice is answer-equivalent, so it is pinned directly)', () => {
    const pred = (op: string, right: unknown) =>
      ({ kind: 'compare', op, left: { kind: 'prop', variable: 'e', key: 'w' }, right }) as never;

    expect(numericEdgeTest(pred('=', { kind: 'lit', value: 3 }), 'e', {})).toBeDefined();
    expect(numericEdgeTest(pred('<>', { kind: 'lit', value: 'x' }), 'e', {})).toBeDefined();
    expect(numericEdgeTest(pred('<', { kind: 'lit', value: 'x' }), 'e', {})).toBeUndefined();
    expect(numericEdgeTest(pred('=', { kind: 'param', name: 'missing' }), 'e', {})).toBeUndefined();
  });
});

describe('item 3507: from a LABELLED start, the far ends are collected walking FORWARD', () => {
  /** The forward arm alone, or `null`: the slot is a `??` chain, so an earlier rung may answer a shape first. */
  const arm = (text: string) => {
    const [part] = (parse(text) as never as { parts: readonly { clauses: readonly never[] }[] })
      .parts;
    const lin = compileLinear(part) as unknown as { clauses: readonly never[] };

    return detectEdgeExistsDistinctFar(part.clauses, lin.clauses);
  };
  const forward = (text: string): boolean => arm(text) !== null;

  for (const text of [
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
    'MATCH (a:Q)-[e:E]->(b) WHERE b.k = 1 RETURN count(DISTINCT b) AS c',
    // An INBOUND hop that must differ from its outbound reading on this fixture.
    'MATCH (a:Q)<-[e:E]-(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
    'MATCH (a:Q)-[e:E WHERE e.w IS NULL]->(b) RETURN count(DISTINCT b) AS c',
    'MATCH (a:P)-[e:F]->(b) WHERE e.w = 1 RETURN count(DISTINCT b) AS c',
  ]) {
    test(text, () => {
      expect(forward(text)).toBe(true);

      const want = query(g, oracleOf(text));

      expect(Number(want[0].c)).toBeGreaterThan(0);
      expect(arm(text)?.(g, {})).toEqual(want);
      expect(linear(text).chainFoldLevels?.(g, {})).toEqual(want);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('declines (the mirror keeps them): an unlabelled start, a labelled far node, an inline-property start, a start-node WHERE', () => {
    for (const text of [
      'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
      // A LABELLED far node: the mirror's start is then that bucket, which measured faster.
      'MATCH (a:Q)<-[e:E]-(b:Q) WHERE e.w <> 3 RETURN count(DISTINCT b) AS c',
      'MATCH (a:Q {k: 1})-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
      'MATCH (a:Q WHERE a.k = 1)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
    ]) {
      expect(`${text} ${forward(text)}`).toBe(`${text} false`);
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });
});
