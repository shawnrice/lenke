import { describe, expect, test } from 'bun:test';

/**
 * Item 3108: a one-hop grouped count under `WHERE a.p = z.q` compares interned key ids off the CSR. ORACLE, IN ORDER:
 * `WHERE a.p = z.q AND a.p = a.p`. It means the same thing (a NULL or NaN start key makes both not TRUE), but it is not
 * a bare equality, so it keeps the SAME tally (same anchor, same start order) on the per-edge pair test and rows
 * compare POSITIONALLY. Keys mix numbers, numeric strings, booleans, `0` / `-0`, NaN, stored NULLs and absent keys; a
 * second graph holds a LIST, which declines the id scan at run time.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const KEYS: readonly unknown[] = [1, '1', true, 0, -0, Number.NaN, null, 2, 'x', false, 1.5];

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['Q'];
  }

  return i % 3 === 0 ? ['P', 'Q'] : ['P'];
};

const build = (withList = false): Graph => {
  const g = new Graph();

  for (let i = 0; i < 44; i += 1) {
    const props: Record<string, unknown> =
      i % 13 === 7 ? {} : { k: KEYS[i % KEYS.length], m: KEYS[(i * 3) % KEYS.length] };

    // Two EQUAL lists, joined by edges below: structural `=` is TRUE between them, identity is not.
    if (withList && (i === 9 || i === 20)) {
      props.k = [1, 2];
    }

    g.addVertex({ id: `v${i}`, labels: labelsOf(i), properties: props });
  }

  let e = 0;
  const edge = (from: number, to: number, label = 'E'): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: {},
    });
  };

  // LCG targets: an arithmetic `(i + 11j) % 44` kept every edge inside one key class (44 = 4 x 11), so a.k = z.k held
  // on every edge in BOTH directions and a direction mutant survived.
  let seed = 7;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };

  for (let i = 0; i < 44; i += 1) {
    for (let j = 1; j <= 6; j += 1) {
      edge(i, next() % 44, j === 6 ? 'F' : 'E');
    }
  }

  // Same-key pairs in ONE direction only, so a reversed scan counts different matches.
  for (let i = 0; i + 11 < 44; i += 1) {
    edge(i, i + 11);
  }

  edge(9, 20);
  edge(20, 9);
  edge(4, 4);
  edge(6, 17);
  edge(6, 17);

  return g;
};

const rows = (g: Graph, text: string): string => JSON.stringify(query(g, text));
const oracle = (text: string): string => {
  const m = /WHERE (\w+)\.(\w+) = (\w+)\.(\w+)/.exec(text);

  return m === null ? text : text.replace(m[0], `${m[0]} AND ${m[1]}.${m[2]} = ${m[1]}.${m[2]}`);
};

describe('a key-equality grouped count on interned ids (item 3108)', () => {
  for (const withList of [false, true]) {
    for (const text of [
      'MATCH (a:P)-[:E]->(z:P) WHERE a.k = z.k RETURN z.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E]->(z) WHERE z.k = a.k RETURN a.k AS k, count(*) AS c',
      'MATCH (a)-[:E]->(z:Q) WHERE a.k = z.m RETURN z AS z, count(*) AS c',
      'MATCH (a:P)-[:E]->(z) WHERE a.k = z.k RETURN a AS a, count(*) AS c',
      'MATCH (a)-[:E]->(z) WHERE a.k = z.k RETURN z AS z, count(*) AS c',
      'MATCH (a:P)<-[:E]-(z:P) WHERE a.m = z.k RETURN count(*) AS c, a.m AS m',
      'MATCH (a:P)-[:F]->(z) WHERE a.k = z.k RETURN z.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E]->(z:P) WHERE a.k = z.k RETURN z.k AS k, count(*) AS c ORDER BY c DESC, k LIMIT 2',
    ]) {
      test(`${withList ? '[list] ' : ''}${text}`, () => {
        const g = build(withList);
        const fast = rows(g, text);

        expect(oracle(text)).not.toBe(text);
        expect(fast).toBe(rows(g, oracle(text)));
        expect(rows(g, text)).toBe(fast);
      });
    }
  }

  test('the fixture matches across types only where = is TRUE', () => {
    // 0 and -0 meet, 1 and '1' do not, NaN and NULL never do: some groups must exist, and none for NULL or NaN.
    const out = query(
      build(),
      'MATCH (a)-[:E]->(z) WHERE a.k = z.k RETURN z.k AS k, count(*) AS c',
    ) as {
      k: unknown;
    }[];

    expect(out.length).toBeGreaterThan(2);
    expect(out.some((r) => r.k === null || Number.isNaN(r.k))).toBe(false);
  });
});

describe('an ORDER comparison on interned doubles (item 3109)', () => {
  // `n` mixes integers, floats, 0 / -0, +-Infinity, stored NULLs and absent values; two variants store a NaN and a
  // string, which DECLINE the scan to the per-edge walk. ORACLE, IN ORDER: `(<comparison>) = TRUE`, the same truth table
  // (NULL stays NULL), not a property-to-property compare, so the same tally walks it per edge.
  const NS: readonly unknown[] = [
    3,
    -1,
    0,
    -0,
    2.5,
    Number.POSITIVE_INFINITY,
    null,
    7,
    Number.NEGATIVE_INFINITY,
    1,
  ];
  const numeric = (poison?: unknown): Graph => {
    const g = build();

    for (let i = 0; i < 44; i += 1) {
      const v = g.getVertexById(`v${i}`)!;

      if (i % 13 !== 7) {
        v.setProperty('n', NS[(i * 7) % NS.length]);
      }
    }

    if (poison !== undefined) {
      g.getVertexById('v3')!.setProperty('n', poison);
    }

    return g;
  };
  const truthy = (text: string): string => {
    const m = /WHERE (\w+\.\w+ (?:<=|>=|<|>|=) \w+\.\w+)/.exec(text);

    return m === null ? text : text.replace(m[1], `(${m[1]}) = TRUE`);
  };

  for (const poison of [undefined, Number.NaN, '5']) {
    for (const text of [
      'MATCH (a:P)-[:E]->(z:P) WHERE a.n > z.n RETURN a.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E]->(z) WHERE z.n < a.n RETURN a AS a, count(*) AS c',
      'MATCH (a)-[:E]->(z:P) WHERE a.n <= z.n RETURN z.k AS k, count(*) AS c',
      'MATCH (a:P)<-[:E]-(z:P) WHERE z.n >= a.n RETURN count(*) AS c, a.k AS k',
      'MATCH (a:P)-[:F]->(z) WHERE a.n >= z.n RETURN z AS z, count(*) AS c',
    ]) {
      test(`[${String(poison)}] ${text}`, () => {
        const g = numeric(poison);
        const fast = rows(g, text);

        expect(truthy(text)).not.toBe(text);
        expect(fast).not.toBe('[]');
        expect(fast).toBe(rows(g, truthy(text)));
        expect(rows(g, text)).toBe(fast);
      });
    }
  }
});
