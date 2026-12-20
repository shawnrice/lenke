import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { dropUnreadGroupBinds } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2606: `dropUnreadGroupBinds` — TEN of its TWELVE conjuncts were unguarded, and TWO of the ten
 * are wrong answers.
 *
 * It is the real line-for-line twin of `dropUnreadEdgeVar`'s refusal block (item 2605 corrected item
 * 2604's note on that), and one of the six passes item 2601 measured unwiring from `PASSES` with zero
 * failures. It was not exported; item 2606 exports it, the way `dropUnreadPathVar` and
 * `dropUnreadEdgeVar` already are, because a route choice is answer-equivalent and only a direct
 * test can see one.
 *
 * Per-conjunct against the whole 5695-row suite — only TWO moved anything:
 *
 *   the RETURN-items expression source        2 fail
 *   the MENTIONED check (the core)            2
 *   the ORDER BY expression source            0
 *   the GROUP BY expression source            0   <-- WRONG ANSWER (a raise)
 *   the HAVING expression source              0
 *   the clause-WHERE expression source        0   <-- WRONG ANSWER (3 rows become 0)
 *   the two-clause gate                       0
 *   the hasSubquery refusal                   0
 *   plainGroupNode(hopFrom) / (hopTo)         0   0
 *   the pathVar refusal                       0
 *   the single-pattern gate                   0
 *
 * **THE FIVE EXPRESSION SOURCES ARE A LIST, AND THAT IS THE ARITY QUESTION (rule xcvii) IN A NEW
 * PLACE.** The pass gathers everything downstream could read — RETURN items, ORDER BY, GROUP BY,
 * HAVING and the clause `WHERE` — and drops a group binding only if no source mentions it. Forget one
 * source and a variable that IS read looks unread, so the binding goes and the expression references
 * a name that no longer exists. Only the first of the five was covered.
 *
 * **TWO WITNESSES, both through `query`:**
 *
 *   MATCH (a:N)((x)-[e:R]->(y)){1,2} WHERE x IS NOT NULL RETURN count(*) AS c
 *       3 pristine, 0 with the clause-WHERE source dropped
 *   MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN count(*) AS c GROUP BY x
 *       three rows pristine; with the GROUP BY source dropped it RAISES
 *       "GROUP BY references an unbound variable: x"
 *
 * **THE OTHER TWO SOURCES ARE NOT WITNESSED HERE, AND THAT IS RECORDED RATHER THAN GLOSSED.** An
 * ORDER BY that is the only reader of a group variable produced identical rows on every shape tried
 * (`RETURN a AS aa ORDER BY x`), and `HAVING` parses only in the `SELECT … FROM MATCH … HAVING`
 * spelling, whose clause list is not the two-clause shape this pass requires. Both keep their
 * structural rows below; a witness for either is still open.
 */
type Seg = { rel: { variable?: string }; hopFrom?: { variable?: string }; hopTo?: unknown };
type Clause = { kind?: string; patterns?: { segments: Seg[] }[] };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const segmentsOf = (cs: readonly Clause[]): Seg[] =>
  cs
    .filter((c) => c?.kind === 'match')
    .flatMap((c) => c.patterns ?? [])
    .flatMap((p) => p.segments);

const after = (q: string): Seg[] =>
  segmentsOf(dropUnreadGroupBinds(clausesOf(q) as never) as never);

const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['N'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['N'], properties: { n: 2 } });
  const c = g.addVertex({ id: 'c', labels: ['N'], properties: { n: 3 } });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['R'], properties: { w: 1 } });
  g.addEdge({ id: 'e2', from: b, to: c, labels: ['R'], properties: { w: 2 } });

  return g;
};

const UNREAD = 'MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN count(*) AS c';

describe('item 2606: dropUnreadGroupBinds', () => {
  test('it drops the group bindings when NOTHING downstream reads them', () => {
    const [before] = segmentsOf(clausesOf(UNREAD));

    expect([before.rel.variable, before.hopFrom?.variable]).toEqual(['e', 'x']);

    const [seg] = after(UNREAD);

    // `hopFrom`/`hopTo` are REMOVED, not set to `undefined` — the same representation claim item
    // 2605 pinned for `pathVar`, and `toEqual` cannot see the difference.
    expect(Object.hasOwn(seg, 'hopFrom')).toBe(false);
    expect(Object.hasOwn(seg, 'hopTo')).toBe(false);
    expect(seg.rel.variable).toBeUndefined();
  });

  test('EVERY expression source is consulted, not just the RETURN items', () => {
    // Each query reads a group variable in exactly ONE source, so a forgotten source shows up as a
    // binding that should have survived and did not.
    const sources = [
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN x AS xs',
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} WHERE x IS NOT NULL RETURN count(*) AS c',
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN count(*) AS c GROUP BY x',
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN a AS aa ORDER BY x',
    ];

    for (const q of sources) {
      const [seg] = after(q);

      expect(seg.hopFrom?.variable).toBe('x');
      expect(seg.rel.variable).toBe('e');
    }
  });

  test('the two WITNESSES: a dropped source is a wrong answer, not a route choice', () => {
    const g = fixture();

    // The clause `WHERE` reads `x`; forget that source and the count collapses from 3 to 0.
    expect(
      query(g, 'MATCH (a:N)((x)-[e:R]->(y)){1,2} WHERE x IS NOT NULL RETURN count(*) AS c'),
    ).toEqual([{ c: 3 }]);

    // `GROUP BY x` reads `x`; forget that source and the query RAISES on an unbound variable.
    expect(query(g, 'MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN count(*) AS c GROUP BY x')).toEqual([
      { c: 1 },
      { c: 1 },
      { c: 1 },
    ]);

    // The control: with nothing reading the group vars, the same question still answers 3.
    expect(query(g, UNREAD)).toEqual([{ c: 3 }]);
  });

  test('a subquery anywhere, and a path variable, refuse the rewrite', () => {
    const sub =
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} WHERE EXISTS { MATCH (z:N) WHERE z.n = 1 } RETURN count(*) AS c';
    const pathVar = 'MATCH p = (a:N)((x)-[e:R]->(y)){1,2} RETURN count(*) AS c';

    for (const q of [sub, pathVar]) {
      const [seg] = after(q);

      expect(seg.hopFrom?.variable).toBe('x');
    }

    // Both still answer, so the refusals are not hiding an error.
    expect(query(fixture(), sub)).toEqual([{ c: 3 }]);
    expect(query(fixture(), pathVar)).toEqual([{ c: 3 }]);
  });

  test('the STRUCTURAL gates: exactly two clauses, exactly one pattern', () => {
    // The pass reads `[match, return]` and rebuilds that pair, so a third clause or a second
    // pattern has to refuse — a rebuild would drop whatever it did not carry.
    const threeClauses =
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} WITH a AS aa MATCH (aa)-[:R]->(w) RETURN count(*) AS c';
    const twoPatterns = 'MATCH (a:N)((x)-[e:R]->(y)){1,2}, (z:N) RETURN count(*) AS c';

    for (const q of [threeClauses, twoPatterns]) {
      const segs = after(q);

      expect(segs.some((s) => s.hopFrom?.variable === 'x')).toBe(true);
    }

    // And both still answer, so neither refusal is masking an error.
    expect(query(fixture(), twoPatterns)).toEqual([{ c: 9 }]);
  });

  test('three gates are PARSER-unreachable or redundant, and each claim is asserted here', () => {
    // `plainGroupNode` guards a group node carrying a label, properties or a `WHERE` — and the
    // PARSER refuses exactly that, which is why both of its calls are mutation-silent. Rule (cv):
    // the claim belongs to the parser, so it is asserted against the parser.
    expect(() => parse('MATCH (a:N)((x:N)-[e:R]->(y)){1,2} RETURN count(*) AS c')).toThrow(
      /quantified-subpath node/,
    );
    expect(() => parse('MATCH (a:N)((x {n: 1})-[e:R]->(y)){1,2} RETURN count(*) AS c')).toThrow(
      /quantified-subpath node/,
    );

    // `HAVING` does not parse in the two-clause `MATCH … RETURN` shape this pass requires; it is
    // the `SELECT … FROM MATCH … HAVING` spelling that carries one, and that is not this clause
    // list. So the HAVING expression source cannot be reached from here.
    expect(() =>
      parse('MATCH (a:N)((x)-[e:R]->(y)){1,2} RETURN count(*) AS c HAVING count(*) > 1'),
    ).toThrow(/HAVING/);

    // And the two-clause gate is REDUNDANT given its neighbour: loosen it to `< 2` and a
    // three-clause list still refuses, because the second clause is then not a `return`.
    const threeClauses = clausesOf(
      'MATCH (a:N)((x)-[e:R]->(y)){1,2} WITH a AS aa MATCH (aa)-[:R]->(w) RETURN count(*) AS c',
    );

    expect(threeClauses.map((c) => c?.kind)).toEqual(['match', 'with', 'match', 'return']);
  });
});
