import { describe, expect, test } from 'bun:test';

import { dropVacuousQuantifier } from '../../executor/core.js';
import { parse } from '../../parser.js';

/*
 * Item 2600: the STRUCTURE of `dropVacuousQuantifier`'s refusal set, and the parser invariant two
 * of its conjuncts quietly rest on.
 *
 * `vacuous-quantifier.test.ts` asserts the rewrite through `query`, in PAIRS: a `{1,1}` spelling
 * against the plain hop. That cannot distinguish "the rewrite fired" from "both spellings happen to
 * agree" — the repo's own rule that an ANSWER cannot tell a decline from a missing rewrite. So this
 * file reads the clauses instead.
 *
 * A per-conjunct mutation pass over `vacuousQuantifier`'s eight gates, each against 5677 tests:
 *
 *   min === 1 && max === 1 -> min only              62 fail
 *   the non-walk SELECTOR gate                        4
 *   the innerQ/nested gates                           3
 *   the edge-VARIABLE gate                            1
 *   the pattern MODE gate                             1
 *   the hopFrom/hopTo gates (as a pair)               1
 *   the subpathWhere gate                             0   <- documented redundant, CONFIRMED
 *   the unitRest gate                                 0   <- documented LOAD-BEARING, and it is not
 *
 * The last two are the finding, and they are not a defect: the parser builds `unitRest` and
 * `subpathWhere` ONLY in its parenthesized-subpath branch, which always sets `hopFrom` as well — so
 * the group gate has already declined by the time either is read. The docstring said so for
 * `subpathWhere` and listed `unitRest` among the real gates; item 2600 corrected it.
 *
 * **WHAT THIS FILE IS FOR.** "Redundant, kept as defence in depth" is a claim about the PARSER, and
 * nothing was asserting it. If a future change ever produces a segment with a non-empty `unitRest`
 * or a `subpathWhere` but NO `hopFrom`, those two conjuncts become load-bearing — and the rewrite
 * would start dropping a quantifier off a shape it has never seen. That fails HERE rather than as a
 * wrong answer somewhere downstream.
 */
type Seg = {
  rel: { quantifier?: unknown };
  hopFrom?: unknown;
  hopTo?: unknown;
  unitRest?: readonly unknown[];
  innerQ?: unknown;
  nested?: unknown;
  subpathWhere?: unknown;
};
type Clause = { kind?: string; patterns?: { segments: Seg[] }[] };

/** The MATCH segments of a parsed query — clauses live under `parts[].clauses`. */
const segmentsOf = (clauses: readonly Clause[]): Seg[] =>
  clauses
    .filter((c) => c?.kind === 'match')
    .flatMap((c) => c.patterns ?? [])
    .flatMap((p) => p.segments);

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

describe('item 2600: dropVacuousQuantifier, read structurally', () => {
  test('it REMOVES the quantifier from a plain {1,1} hop', () => {
    const before = clausesOf('MATCH (x)-[:T]->{1,1}(y) RETURN count(*) AS c');

    expect(segmentsOf(before).map((s) => s.rel.quantifier)).toEqual([{ min: 1, max: 1 }]);
    expect(segmentsOf(dropVacuousQuantifier(before as never) as never)).toEqual([
      { rel: { label: { kind: 'label', name: 'T' }, direction: 'out' }, node: { variable: 'y' } },
    ] as never);
  });

  test('it REFUSES every subpath form, and the quantifier survives', () => {
    const refused = [
      'MATCH ((x)-[:T]->(m)){1,1} RETURN count(*) AS c',
      'MATCH ((x)-[:T]->(m)-[:T]->(y)){1,1} RETURN count(*) AS c',
      'MATCH ((x)-[:T]->(m) WHERE m.n > 0){1,1} RETURN count(*) AS c',
      'MATCH (x)-[e:T]->{1,1}(y) RETURN count(*) AS c',
    ];

    for (const q of refused) {
      const after = segmentsOf(dropVacuousQuantifier(clausesOf(q) as never) as never);

      expect(after.map((s) => s.rel.quantifier)).toEqual([{ min: 1, max: 1 }]);
    }
  });

  test('the PARSER INVARIANT the two redundant conjuncts rest on', () => {
    // A non-empty `unitRest` or a `subpathWhere` implies `hopFrom` — which is why dropping either
    // of those two conjuncts changes no answer. If this ever fails, both become load-bearing.
    const subpaths = [
      'MATCH ((x)-[:T]->(m)-[:T]->(y)){1,1} RETURN count(*) AS c',
      'MATCH ((x)-[:T]->(m)-[:T]->(y)){2,3} RETURN count(*) AS c',
      'MATCH ((x)-[:T]->(m) WHERE m.n > 0){1,1} RETURN count(*) AS c',
      'MATCH ((x)-[:T]->(m) WHERE m.n > 0){1,4} RETURN count(*) AS c',
    ];
    let sawUnitRest = 0;
    let sawWhere = 0;

    for (const q of subpaths) {
      for (const seg of segmentsOf(clausesOf(q))) {
        if ((seg.unitRest?.length ?? 0) > 0) {
          sawUnitRest += 1;
          expect(seg.hopFrom).toBeDefined();
        }

        if (seg.subpathWhere !== undefined) {
          sawWhere += 1;
          expect(seg.hopFrom).toBeDefined();
        }
      }
    }

    // Anti-vacuity: the loop above passes trivially if no shape carried either field.
    expect([sawUnitRest, sawWhere]).toEqual([2, 2]);
  });
});
