import { describe, expect, test } from 'bun:test';

/**
 * Item 3540: `detectGroupedNodeAggregate` admits a SKIP / LIMIT (literal or `$param`), applied to the finished group
 * rows after its sort. ORACLE: the same query through a `WITH n, abs(1) AS one` (the general path), compared by
 * `validPage`. The fixture has a null group, a missing key, and tied aggregates.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 120; i += 1) {
    const props: Record<string, unknown> = { n: (i * 7) % 31 };

    if (i % 17 === 3) {
      props.k = null;
    } else if (i % 19 !== 5) {
      props.k = i % 9;
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH n, abs(1) AS one RETURN ');

const CASES: readonly [string, Record<string, unknown>][] = [
  ['MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY m DESC LIMIT 3', {}],
  ['MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k LIMIT 4', {}],
  [
    'MATCH (n:P) RETURN n.k AS k, sum(n.n) AS s, count(*) AS c ORDER BY c DESC, k SKIP 2 LIMIT 3',
    {},
  ],
  ['MATCH (n:Q) RETURN n.k AS k, max(n.n) AS m ORDER BY m, k SKIP 1', {}],
  ['MATCH (n:P) WHERE n.n > 4 RETURN n.k AS k, avg(n.n) AS a ORDER BY a DESC LIMIT 2', {}],
  ['MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k LIMIT 100', {}],
  ['MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k SKIP 50', {}],
  ['MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k LIMIT 0', {}],
];

const slot = (text: string): unknown =>
  (
    compileLinear((parse(text) as never as { parts: readonly never[] }).parts[0]) as unknown as {
      groupedNodeAggregate: unknown;
    }
  ).groupedNodeAggregate;

describe('a windowed grouped node aggregate (item 3540)', () => {
  for (const [text, params] of CASES) {
    test(text, () => {
      expect(validPage((q) => query(g, q, params), text, oracleOf(text))).toBe('ok');
    });
  }

  test('EXACT: a LIMIT on a key-sorted page is the sorted groups, cut', () => {
    const page = [...query(g, 'MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k LIMIT 4')];
    const all = [...query(g, 'MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k')];

    expect(page).toStrictEqual(all.slice(0, 4));
    expect(page).toHaveLength(4);
  });

  test('THE ROUTE: a windowed page takes the rung; its oracle does not', () => {
    expect(slot('MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY m DESC LIMIT 3')).toBeTypeOf(
      'function',
    );
    expect(
      slot(oracleOf('MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY m DESC LIMIT 3')),
    ).toBeFalsy();
  });

  test('a $param LIMIT answers like its literal twin', () => {
    expect([
      ...query(g, 'MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k SKIP 1 LIMIT $l', {
        l: 4,
      }),
    ]).toStrictEqual([
      ...query(g, 'MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k SKIP 1 LIMIT 4'),
    ]);
  });

  test('a bad $param count still raises', () => {
    expect(() => [
      ...query(g, 'MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY k LIMIT $l', { l: -1 }),
    ]).toThrow();
  });
});
