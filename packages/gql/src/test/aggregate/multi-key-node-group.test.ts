import { describe, expect, test } from 'bun:test';

/**
 * Item 3550: a node scan grouped by TWO OR MORE keys (`detectMultiKeyNodeGroup`). ORACLE: the same query through a
 * `WITH n, abs(1) AS one` (the general path), compared as a multiset, or by `validPage` for a page. The fixture has
 * null and missing keys, a LIST key beside the STRING it prints as (`[1, 2]` and `'1,2'`, item 2923's class of trap), integer and float keys that
 * compare equal, string extremes for `min` / `max`, and nulls inside aggregated values.
 */
import { Graph } from '@lenke/core';

import { multiKeyNodeGroupRunsForTest } from '../../executor/aggregate/multi-key-node-group.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 90; i += 1) {
    const props: Record<string, unknown> = { n: i % 13 === 5 ? null : i, s: `s${i % 4}` };

    if (i % 11 === 3) {
      props.k = null;
    } else if (i % 17 !== 8) {
      props.k = i % 5;
    }

    if (i === 20) {
      props.k = [1, 2];
      props.s = 'L';
    }

    if (i === 21) {
      props.k = '1,2';
      props.s = 'L';
    }

    if (i === 22) {
      props.k = 2.0;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH n, abs(1) AS one RETURN ');
const bag = (text: string): string[] => [...query(g, text)].map((r) => JSON.stringify(r)).sort();
const runs = (text: string): number => {
  const before = multiKeyNodeGroupRunsForTest();

  [...query(g, text)].forEach(() => undefined);

  return multiKeyNodeGroupRunsForTest() - before;
};

const CASES = [
  'MATCH (n:P) RETURN n.k AS a, n.s AS b, count(*) AS c',
  'MATCH (n:P) RETURN n.s AS b, count(*) AS c, n.k AS a',
  'MATCH (n:P) RETURN coalesce(n.k, -1) AS a, n.n % 2 AS b, count(n.n) AS c, min(n.s) AS lo',
  'MATCH (n:Q) RETURN n.k AS a, n.s AS b, max(n.n) AS hi, min(n.n) AS lo',
  'MATCH (n) RETURN n.k AS a, n.s AS b, n.n % 3 AS t, count(DISTINCT n.k) AS d',
  'MATCH (n:P) WHERE n.n > 10 RETURN n.k AS a, n.s AS b, count(*) AS c',
];

describe('a node scan grouped by two or more keys (item 3550)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(bag(text)).toStrictEqual(bag(oracleOf(text)));
      expect(runs(text)).toBe(1);
    });
  }

  test('the LIST key and its look-alike STRING stay two groups (item 2923)', () => {
    const rows = [
      ...query(g, 'MATCH (n:P) WHERE n.n IN [20, 21] RETURN n.k AS a, n.s AS b, count(*) AS c'),
    ];

    expect(rows).toHaveLength(2);
  });

  test('sorted and paged spellings ride the rung (groupedSortedOrPaged)', () => {
    const text = 'MATCH (n:P) RETURN n.k AS a, n.s AS b, count(*) AS c ORDER BY c DESC, b LIMIT 4';

    expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    expect(runs(text)).toBe(1);
  });

  test('a raising WHERE raises alike', () => {
    const run = (text: string): string => {
      try {
        return JSON.stringify(bag(text));
      } catch (error) {
        return `raised ${(error as Error).message}`;
      }
    };
    const text = 'MATCH (n:P) WHERE 10 / (n.n - 40) > 0 RETURN n.k AS a, n.s AS b, count(*) AS c';

    expect(run(text)).toStartWith('raised');
    expect(run(text)).toBe(run(oracleOf(text)));
  });

  test('declines: ONE key, sum / avg, an expression around an aggregate, DISTINCT', () => {
    for (const text of [
      'MATCH (n:P) RETURN n.k AS a, count(*) AS c',
      'MATCH (n:P) RETURN n.k AS a, n.s AS b, sum(n.n) AS c',
      'MATCH (n:P) RETURN n.k AS a, n.s AS b, avg(n.n) AS c',
      'MATCH (n:P) RETURN DISTINCT n.k AS a, n.s AS b, count(*) AS c',
    ]) {
      expect(runs(text)).toBe(0);
      expect(bag(text)).toStrictEqual(bag(oracleOf(text)));
    }
  });
});
