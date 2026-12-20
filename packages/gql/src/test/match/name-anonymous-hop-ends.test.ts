import { describe, expect, test } from 'bun:test';

/**
 * Item 3519: `MATCH ()-[e…]->() RETURN …` names its anonymous endpoints (`nameAnonymousHopEnds`), so the hop rungs that
 * read the named spelling take it. ORACLE: a `WITH e, abs(1) AS one` before the `RETURN` (three clauses: the pass
 * declines, and no hop rung takes it). Rows are compared as a multiset. The fixture has two edge labels, an edge carrying
 * both, self-loops, and a missing and a stored-null `w`.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { compileLinear, nameAnonymousHopEnds } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 70; e += 1) {
    const props: Record<string, unknown> = {};

    if (e % 7 !== 3) {
      props.w = e % 11 === 5 ? null : e % 5;
    }

    const from = e % 25;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e % 13 === 0 ? from : (e * 7 + 3) % 25}`)!,
      labels: e % 9 === 0 ? ['E', 'F'] : [e % 3 === 0 ? 'F' : 'E'],
      properties: props,
    });
  }

  return g;
};

const g = build();

const partOf = (text: string): never =>
  (parse(text) as never as { parts: readonly never[] }).parts[0];
const clausesOf = (text: string): readonly Clause[] =>
  (partOf(text) as unknown as { clauses: readonly Clause[] }).clauses;

const rows = (text: string): string[] =>
  [...query(g, text)].map((r) => JSON.stringify(r)).toSorted();

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH e, abs(1) AS one RETURN ');

const CASES = [
  'MATCH ()-[e:E]->() RETURN sum(e.w) AS s',
  'MATCH ()-[e]->() RETURN sum(e.w) AS s',
  'MATCH ()<-[e:E]-() RETURN sum(e.w) AS s',
  'MATCH ()-[e:F]->() RETURN max(e.w) AS s',
  'MATCH ()-[e]->() RETURN min(e.w) AS lo',
  'MATCH ()-[e:E]->() RETURN avg(e.w) AS m',
  'MATCH ()-[e]-() RETURN sum(e.w) AS s',
  'MATCH ()-[e:E]->() RETURN count(e) AS c',
  'MATCH ()-[e]->() RETURN e.w AS w, count(*) AS c',
  'MATCH (a)-[e:E]->() RETURN sum(e.w) AS s',
  'MATCH ()-[e:E]->(b) RETURN sum(e.w) AS s',
];

describe('anonymous hop endpoints are named (item 3519)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(nameAnonymousHopEnds(clausesOf(text))).not.toBe(clausesOf(text));
      expect(rows(text)).toEqual(rows(oracleOf(text)));
    });
  }

  test('THE ROUTE: the anonymous sum takes the hop aggregate rung', () => {
    const slot = (text: string): unknown =>
      (compileLinear(partOf(text)) as unknown as { hopAggregate: unknown }).hopAggregate;

    expect(slot('MATCH ()-[e:E]->() RETURN sum(e.w) AS s')).not.toBeNull();
    expect(slot(oracleOf('MATCH ()-[e:E]->() RETURN sum(e.w) AS s'))).toBeNull();
  });

  test('the names are unwritable and only the anonymous ends get one', () => {
    type M = {
      patterns: { start: { variable: string }; segments: { node: { variable: string } }[] }[];
    };
    const ends = (text: string): string[] => {
      const [m] = nameAnonymousHopEnds(clausesOf(text)) as never as [M];

      return [m.patterns[0].start.variable, m.patterns[0].segments[0].node.variable];
    };

    expect(ends('MATCH ()-[e]->() RETURN sum(e.w) AS s').every((v) => v.startsWith(' '))).toBe(
      true,
    );
    expect(ends('MATCH (a)-[e:E]->() RETURN sum(e.w) AS s')[0]).toBe('a');
    expect(ends('MATCH ()-[e:E]->(b) RETURN sum(e.w) AS s')[1]).toBe('b');
  });

  test('declines: RETURN *, OPTIONAL, two hops, a quantifier, an unnamed edge, both ends named', () => {
    for (const text of [
      'MATCH ()-[e:E]->() RETURN *',
      'OPTIONAL MATCH ()-[e:E]->() RETURN count(e) AS c',
      'MATCH ()-[e:E]->()-[f:E]->() RETURN sum(e.w) AS s',
      'MATCH ()-[e:E]->{1,2}() RETURN count(*) AS c',
      'MATCH ()-[:E]->() RETURN count(*) AS c',
      'MATCH (a)-[e:E]->(b) RETURN sum(e.w) AS s',
    ]) {
      const clauses = clausesOf(text);

      expect(nameAnonymousHopEnds(clauses)).toBe(clauses);
    }
  });

  test('RETURN * still lists no synthetic name', () => {
    for (const row of query(g, 'MATCH ()-[e:E]->() RETURN *')) {
      expect(Object.keys(row).some((k) => k.startsWith(' '))).toBe(false);
    }
  });
});
