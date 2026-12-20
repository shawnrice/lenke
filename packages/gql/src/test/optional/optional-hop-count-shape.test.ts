import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2622: the two OPTIONAL-hop count rungs, and the FOUR wrong answers behind one cost gate.
 *
 * Item 2615's census held `detectOptionalHopCount` and `detectOptionalGroupedHopCount` at TWO rows
 * of 5736 each, and a body-disable of either fails exactly those two. What they guard is large:
 * the ungrouped rung answers the whole count from THREE O(1) reads, and the grouped one is 18.3x
 * the grouped MATCH and 44x the plain OPTIONAL count (378.3 ms against 20.7 and 8.6 at 200,000
 * vertices / 600,000 edges).
 *
 * **AN OPTIONAL HOP COUNTS DIFFERENTLY, AND THAT IS THE WHOLE RUNG.** Each anchor contributes
 * `max(1, degree)`, so the count is the edge count PLUS one per anchor with no qualifying edge.
 *
 * **THE INSTRUMENT: THIS RUNG HAS TWO IMPLEMENTATIONS OF THE SAME COUNT**, a closed form and a
 * per-anchor walk, chosen by `closedFormFits`. Forcing that gate either way makes each check the
 * other, and every one of its conditions turns out to guard a WRONG ANSWER:
 *
 * ```text
 *   condition forced TRUE                         fixture / query              truth  closed form
 *   ------------------------------------------------------------------------------------------
 *   the VACUOUS-anchor-label test                 label :L on 3 of 5 vertices    4         6
 *   anchorGate === undefined                      + WHERE a.g = 0                3         4
 *   far === undefined                             + a FAR label (b:F)            3         4
 *   types.length === 1 AND edgesByLabel.size == 1 two rel types, skewed degrees  4         3
 * ```
 *
 * Where the gate PERMITS the closed form the two implementations agree exactly, which is the
 * equivalence the rung needs and is now measured rather than assumed.
 *
 * **THE LAST ROW IS A PAIR BECAUSE NEITHER HALF CAN BE ISOLATED, and the reason is structural: a
 * second EXISTING rel type implies a second edge label in the graph**, so `types.length === 1` and
 * `edgesByLabel.size === 1` fail together on every fixture that can tell them apart. Forced one at a
 * time, each is masked by the other (rule cx's two-gates-one-shape shape). The witness needs a
 * fixture where the numbers cannot coincide: `c` carries TWO `U` edges and no `T`, so the truth adds
 * 2 for it where a one-type closed form adds 1.
 */
const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

/** Three `:L` anchors with degrees 2, 1 and 0, in two groups, plus two non-anchor far vertices. */
const selective = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['L'], properties: { g: 0 } });
  const b = g.addVertex({ id: 'b', labels: ['L'], properties: { g: 1 } });

  g.addVertex({ id: 'c', labels: ['L'], properties: { g: 0 } });

  const t1 = g.addVertex({ id: 't1', labels: ['F'], properties: { n: 1 } });
  const t2 = g.addVertex({ id: 't2', labels: ['F'], properties: { n: 2 } });

  g.addEdge({ id: 'e1', from: a, to: t1, labels: ['T'], properties: {} });
  g.addEdge({ id: 'e2', from: a, to: t2, labels: ['T'], properties: {} });
  g.addEdge({ id: 'e3', from: b, to: t1, labels: ['T'], properties: {} });

  return g;
};

/** Every vertex carries `:L`, so the closed form fits; `c` also carries `:F` for a far-label row. */
const vacuous = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['L'], properties: { g: 0 } });
  const b = g.addVertex({ id: 'b', labels: ['L'], properties: { g: 1 } });
  const c = g.addVertex({ id: 'c', labels: ['L', 'F'], properties: { g: 0 } });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['T'], properties: {} });
  g.addEdge({ id: 'e2', from: a, to: c, labels: ['T'], properties: {} });
  g.addEdge({ id: 'e3', from: b, to: c, labels: ['T'], properties: {} });

  return g;
};

/** `a-T->b`, `c-U->a`, `c-U->b`: `c` has TWO `U` edges and no `T`. All three vacuously `:L`. */
const skew = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['L'], properties: { g: 0 } });
  const b = g.addVertex({ id: 'b', labels: ['L'], properties: { g: 1 } });
  const c = g.addVertex({ id: 'c', labels: ['L'], properties: { g: 0 } });

  g.addEdge({ id: 's1', from: a, to: b, labels: ['T'], properties: {} });
  g.addEdge({ id: 's2', from: c, to: a, labels: ['U'], properties: {} });
  g.addEdge({ id: 's3', from: c, to: b, labels: ['U'], properties: {} });

  return g;
};

const OPT = 'MATCH (a:L) OPTIONAL MATCH (a)-[:T]->(b) ';

describe('item 2622: the OPTIONAL-hop count rungs', () => {
  test('the ungrouped rung counts max(1, degree), not the edge count', () => {
    // Degrees 2, 1, 0 over three anchors: 3 edges + 1 unmatched anchor = 4, where the plain hop
    // answers the 3 edges. THE PAIR is the witness; the OPTIONAL number alone proves nothing.
    expect(routes(`${OPT}RETURN count(*) AS c`)).toContain('optionalHopCount');
    expect(query(selective(), `${OPT}RETURN count(*) AS c`)).toEqual([{ c: 4 }]);
    expect(query(selective(), 'MATCH (a:L) MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toEqual([
      { c: 3 },
    ]);

    // `count(b)` EXCLUDES the null-filled row, so it is the plain count's arithmetic and belongs
    // to the other rung — which is where it routes.
    expect(routes(`${OPT}RETURN count(b) AS c`)).not.toContain('optionalHopCount');
    expect(query(selective(), `${OPT}RETURN count(b) AS c`)).toEqual([{ c: 3 }]);
  });

  test('THE CLOSED FORM AND THE WALK AGREE where the gate permits the closed form', () => {
    // `vacuous` meets every condition, so this answer comes from three O(1) reads; `selective`
    // fails the vacuous-label test and walks. Both are 4 by construction of the fixtures.
    expect(query(vacuous(), `${OPT}RETURN count(*) AS c`)).toEqual([{ c: 4 }]);
    expect(query(selective(), `${OPT}RETURN count(*) AS c`)).toEqual([{ c: 4 }]);
  });

  test('EACH closedFormFits CONDITION guards a wrong answer', () => {
    // Forced TRUE, each of these answers the number in the comment instead. The rows below are the
    // CORRECT answers, which is what a regression would have to break.
    expect(query(selective(), `${OPT}RETURN count(*) AS c`)).toEqual([{ c: 4 }]); // vs 6
    expect(
      query(
        vacuous(),
        `MATCH (a:L) WHERE a.g = 0 OPTIONAL MATCH (a)-[:T]->(b) RETURN count(*) AS c`,
      ),
    ).toEqual([{ c: 3 }]); // vs 4
    expect(
      query(vacuous(), 'MATCH (a:L) OPTIONAL MATCH (a)-[:T]->(b:F) RETURN count(*) AS c'),
    ).toEqual([{ c: 3 }]); // vs 4
    expect(
      query(skew(), 'MATCH (a:L) OPTIONAL MATCH (a)-[:T|U]->(b) RETURN count(*) AS c'),
    ).toEqual([{ c: 4 }]); // vs 3, and only when BOTH type conditions are forced
  });

  test('an absent rel type still counts every anchor as unmatched', () => {
    // `edgesByLabel.get(type)?.size ?? 0` makes the closed form answer `|anchors|` here, which is
    // right: three anchors, none with a `:ZZ` edge.
    expect(query(skew(), 'MATCH (a:L) OPTIONAL MATCH (a)-[:ZZ]->(b) RETURN count(*) AS c')).toEqual(
      [{ c: 3 }],
    );
  });

  test('a REVERSED hop and a NAMED rel variable: one fires, the other declines', () => {
    expect(routes('MATCH (a:L) OPTIONAL MATCH (a)<-[:T]-(b) RETURN count(*) AS c')).toContain(
      'optionalHopCount',
    );
    expect(
      query(selective(), 'MATCH (a:L) OPTIONAL MATCH (a)<-[:T]-(b) RETURN count(*) AS c'),
    ).toEqual([{ c: 3 }]);

    // A named edge variable is not a plain rel, so the rung declines and the general path answers.
    expect(routes(`MATCH (a:L) OPTIONAL MATCH (a)-[e:T]->(b) RETURN count(*) AS c`)).not.toContain(
      'optionalHopCount',
    );
    expect(
      query(selective(), `MATCH (a:L) OPTIONAL MATCH (a)-[e:T]->(b) RETURN count(*) AS c`),
    ).toEqual([{ c: 4 }]);
  });

  test('THE GROUPED RUNG wants the shape WITHOUT an ORDER BY', () => {
    // The docstring names `MATCH (a:L) OPTIONAL MATCH (a)-[:T]->(b) RETURN a.k, count(*)`, and that
    // is the spelling that routes. An `ORDER BY` declines it to the general path — answer-equivalent,
    // so this is a ROUTE assertion, and without it nothing says which spelling gets the 18.3x.
    const grouped = `${OPT}RETURN a.g AS g, count(*) AS c`;

    expect(routes(grouped)).toContain('optionalGroupedHopCount');
    expect(routes(`${grouped} ORDER BY g`)).not.toContain('optionalGroupedHopCount');

    // Same arithmetic per group: g 0 holds degrees 2 and 0 (= 3), g 1 holds degree 1 (= 1).
    expect(query(selective(), `${grouped} ORDER BY g`)).toEqual([
      { g: 0, c: 3 },
      { g: 1, c: 1 },
    ]);
    // The non-OPTIONAL twin drops the unmatched anchor, and `count(b)` does the same.
    expect(
      query(
        selective(),
        'MATCH (a:L) MATCH (a)-[:T]->(b) RETURN a.g AS g, count(*) AS c ORDER BY g',
      ),
    ).toEqual([
      { g: 0, c: 2 },
      { g: 1, c: 1 },
    ]);
    expect(query(selective(), `${OPT}RETURN a.g AS g, count(b) AS c ORDER BY g`)).toEqual([
      { g: 0, c: 2 },
      { g: 1, c: 1 },
    ]);
  });

  test('THE FAR-END KEY COMPILES THE RUNG, which its docstring says is refused', () => {
    /*
     * The docstring states "THE KEY MUST READ ONLY THE ANCHOR … A key reading anything else is
     * REFUSED rather than guessed at". The refusal is NOT at compile time: the rung is WILLING for a
     * far-end key, and `routes` cannot tell willing from firing — item 2087's hazard exactly.
     *
     * So this row asserts both halves of what is actually true: the rung COMPILES, and the ANSWER is
     * the correct far-keyed grouping. **Body-disabling `detectOptionalGroupedHopCount` changes
     * NEITHER this answer nor the anchor-keyed one, with or without an `ORDER BY`** — so on these
     * fixtures the rung never answers, and the two rows its body-disable fails are elsewhere. A
     * future change that makes it answer a far key has to keep these numbers.
     */
    const far = `${OPT}RETURN b.n AS g, count(*) AS c`;

    expect(routes(far)).toContain('optionalGroupedHopCount');
    expect(query(selective(), `${far} ORDER BY g`)).toEqual([
      { g: 1, c: 2 },
      { g: 2, c: 1 },
      { g: null, c: 1 },
    ]);
  });
});
