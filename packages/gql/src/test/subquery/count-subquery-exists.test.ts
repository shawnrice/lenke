import { describe, expect, test } from 'bun:test';

/**
 * Item 3164: `COUNT { p } <op> 0|1` is normalized to `EXISTS { p }` / `NOT EXISTS { p }` (`normalizeCountSubqueryTest`),
 * and auto-parameterization no longer lifts a literal compared against a subquery (it hid the 0). ORACLE: the same
 * comparison against a USER parameter (`COUNT { p } > $z`, `{ z: 0 }`), which neither the pass nor auto-param touches,
 * so the count is evaluated as written. The fixture has dead ends, self loops, two labels, two edge types.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { normalizeLiterals } from '../../auto-param.js';
import { normalizeCountSubqueryTest } from '../../executor/subquery/count-subquery-exists.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${i % 7 === 0 ? i : (i * 11 + j * 5 + 1) % 40}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const SUB = 'COUNT { (a)-[:E]->(:Q) }';
const SUB_WHERE = 'COUNT { (a)-[:E]->(b) WHERE b.n > 10 }';

/** `[the literal comparison, the same with the bound as $z]`, over both operand orders and every admitted op. */
const COMPARISONS: [string, string, number][] = [
  [`${SUB} > 0`, `${SUB} > $z`, 0],
  [`${SUB} >= 1`, `${SUB} >= $z`, 1],
  [`${SUB} <> 0`, `${SUB} <> $z`, 0],
  [`${SUB} = 0`, `${SUB} = $z`, 0],
  [`${SUB} <= 0`, `${SUB} <= $z`, 0],
  [`${SUB} < 1`, `${SUB} < $z`, 1],
  [`0 < ${SUB}`, `$z < ${SUB}`, 0],
  [`1 <= ${SUB}`, `$z <= ${SUB}`, 1],
  [`0 = ${SUB}`, `$z = ${SUB}`, 0],
  [`1 > ${SUB}`, `$z > ${SUB}`, 1],
  [`${SUB_WHERE} > 0`, `${SUB_WHERE} > $z`, 0],
  [`${SUB_WHERE} = 0`, `${SUB_WHERE} = $z`, 0],
];

const normalizes = (text: string): boolean => {
  const { parts } = parse(text) as unknown as { parts: { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parts;

  return normalizeCountSubqueryTest(clauses) !== clauses;
};

describe('COUNT { p } against 0 or 1 is EXISTS (item 3164)', () => {
  const g = build();

  for (const [lit, par, z] of COMPARISONS) {
    for (const shape of [
      (c: string) => `MATCH (a:P) WHERE ${c} RETURN count(*) AS c`,
      (c: string) => `MATCH (a:P) WHERE NOT (${c}) RETURN a.n AS n ORDER BY n`,
      (c: string) => `MATCH (a:P) WHERE a.n > 30 OR ${c} RETURN count(*) AS c`,
      (c: string) => `MATCH (a:P WHERE ${c}) RETURN count(*) AS c`,
    ]) {
      const text = shape(lit);

      test(text, () => {
        expect(normalizes(text)).toBe(true);
        expect(normalizes(shape(par))).toBe(false);
        expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, shape(par), { z })));
      });
    }
  }

  test('NOT normalized: any other bound, and a count in a projection', () => {
    for (const text of [
      `MATCH (a:P) WHERE ${SUB} > 1 RETURN count(*) AS c`,
      `MATCH (a:P) WHERE ${SUB} >= 0 RETURN count(*) AS c`,
      `MATCH (a:P) WHERE ${SUB} < 0 RETURN count(*) AS c`,
      `MATCH (a:P) WHERE ${SUB} > 0.5 RETURN count(*) AS c`,
      `MATCH (a:P) WHERE ${SUB} = 1 RETURN count(*) AS c`,
      `MATCH (a:P) RETURN ${SUB} > 0 AS b`,
    ]) {
      expect(normalizes(text)).toBe(false);
    }
  });

  test('auto-param keeps a literal compared against a subquery, and still lifts the others', () => {
    expect(normalizeLiterals(`MATCH (a:P) WHERE ${SUB} > 0 RETURN count(*) AS c`)).toBeUndefined();
    expect(normalizeLiterals(`MATCH (a:P) WHERE 0 < ${SUB} RETURN count(*) AS c`)).toBeUndefined();
    expect(
      normalizeLiterals('MATCH (a:P) WHERE EXISTS { (a)-[:E]->() } = 1 RETURN 1 AS x'),
    ).toBeUndefined();

    const lifted = normalizeLiterals(
      `MATCH (a:P) WHERE a.n = 7 AND ${SUB} > 0 RETURN count(*) AS c`,
    );

    expect(lifted?.params).toEqual({ __ap0: 7 });
    expect(lifted?.text).toContain(`${SUB} > 0`);
  });
});
