import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { dropUnreadEdgeVar } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/**
 * Item 1568: an unread EDGE variable on a QUANTIFIED segment is the same defect as item 1567's path
 * variable, and the same size — **71.9x**, 819.6 ms to 11.4, converging with the spelling that never
 * bound `r`.
 *
 * `dropUnreadGroupBinds` already drops an unread `rel.variable`, but only on a FUSED HOP: it
 * requires `hopFrom !== undefined` and refuses on `nested`/`unitRest`/`innerQ`. A plain quantified
 * hop has `rel.quantifier` and no `hopFrom`, so it falls through. This covers that gap only.
 *
 * The rewrite is answer-equivalent, so the suite cannot see a mutant in it — the transformation
 * is tested directly, plus answers for each refusal.
 */
const clausesOf = (q: string): readonly Clause[] => {
  const stmt = parse(q);
  const [part] = (stmt as unknown as { parts: { clauses?: readonly Clause[] }[] }).parts;
  const clauses = part?.clauses;

  if (clauses === undefined) {
    throw new Error(`no clause list parsed from: ${q}`);
  }

  return clauses;
};

/** The edge variable left on the first segment of the (single) pattern, if any. */
const edgeVarOf = (q: string): string | undefined => {
  const [m] = dropUnreadEdgeVar(clausesOf(q));
  const { patterns } = m as unknown as {
    patterns?: { segments?: { rel?: { variable?: string } }[] }[];
  };

  return patterns?.[0]?.segments?.[0]?.rel?.variable;
};

const g = (): Graph => {
  const graph = new Graph();
  const a = graph.addVertex({ id: 'a', labels: ['P'], properties: { n: 0 } });
  const b = graph.addVertex({ id: 'b', labels: ['P'], properties: { n: 1 } });
  const c = graph.addVertex({ id: 'c', labels: ['P'], properties: { n: 2 } });

  graph.addEdge({ id: 'e1', from: a, to: b, labels: ['E'], properties: { w: 1 } });
  graph.addEdge({ id: 'e2', from: b, to: c, labels: ['E'], properties: { w: 2 } });

  return graph;
};

describe('an unread edge variable on a quantified segment is dropped', () => {
  test('it is dropped', () => {
    expect(edgeVarOf('MATCH (a:P)-[r:E]->{1,2}(b:P) RETURN count(*) AS c')).toBeUndefined();
  });

  test('the answer is unchanged', () => {
    expect(query(g(), 'MATCH (a:P)-[r:E]->{1,2}(b:P) RETURN count(*) AS c')).toEqual([{ c: 3 }]);
    expect(query(g(), 'MATCH (a:P)-[:E]->{1,2}(b:P) RETURN count(*) AS c')).toEqual([{ c: 3 }]);
  });
});

/*
 * A SINGLE HOP IS NOW DROPPED TOO, AND THE EARLIER REFUSAL'S RATIONALE WAS SHAPE-SPECIFIC.
 *
 * This file used to pin "a SINGLE HOP is left alone — no quantifier, and it costs nothing there",
 * citing 0.2 ms either way. That measurement was real but it was taken under `count(*)`, which
 * reads nothing. Once the RETURN reads a FAR-NODE PROPERTY the binding is expensive (items
 * 2495-2497), and the two spellings must cost the same:
 *
 *     MATCH (a:P)-[e:E]->(b) RETURN count(*)    AS c     0.2 ms vs 0.4   nothing to win, as before
 *     MATCH (a:P)-[e:E]->(b) RETURN count(b.k) AS c    116.8 ms vs 16.7  8.1x once dropped
 *
 * The relaxation is NARROW on purpose: a plain hop qualifies only on a SINGLE-SEGMENT pattern.
 * Letting every unquantified segment through turned 18 gql + 1 native tests red — nearly all of
 * them ANSWER tests over multi-segment chains and interior variables (item 2497).
 */
describe('an unread edge variable on a PLAIN HOP is dropped too (item 2498)', () => {
  test('it is dropped on a single-segment pattern', () => {
    expect(edgeVarOf('MATCH (a:P)-[r:E]->(b:P) RETURN count(b.k) AS c')).toBeUndefined();
    expect(edgeVarOf('MATCH (a:P)-[r:E]->(b:P) RETURN count(*) AS c')).toBeUndefined();
  });

  test('the answer is unchanged, and matches the unbound spelling', () => {
    expect(query(g(), 'MATCH (a:P)-[r:E]->(b:P) RETURN count(*) AS c')).toEqual(
      query(g(), 'MATCH (a:P)-[:E]->(b:P) RETURN count(*) AS c'),
    );
  });

  test('item 3245: a MULTI-SEGMENT chain drops it too, but a REPEATED rel variable (a self-join) is kept', () => {
    // Item 2497 refused every unquantified multi-segment rel. Item 3245 read its 21 failures: one column-order bug
    // (fixed at 3244), test oracles that used a named edge as the rung's off-switch, and ONE wrong answer, the
    // repeated-variable self-join, which is now refused on its own.
    expect(
      edgeVarOf('MATCH (a:P)-[r:E]->(b:P)-[:E]->(c:P) RETURN count(c.k) AS c'),
    ).toBeUndefined();
    expect(edgeVarOf('MATCH (a:P)-[r:E]->(b:P)-[r:E]->(c:P) RETURN count(c.k) AS c')).toBe('r');
  });
});

describe('the two refusals the widening required (item 2498)', () => {
  test('a name COLLIDING with a node is NOT inert and must be kept', () => {
    // `(x:P)-[x:T]->(b)` binds one name to both a node and an edge, so it matches NOTHING.
    // Dropping the variable would remove that constraint and INVENT ROWS — the wrong answer
    // `grouped-hop.ts` records as item 487's, and `grouped-hop-rel-variable.test.ts` had already
    // PRE-REGISTERED it against this very widening.
    expect(edgeVarOf('MATCH (x:P)-[x:E]->(b:P) RETURN count(b.k) AS c')).toBe('x');
    expect(query(g(), 'MATCH (x:P)-[x:E]->(b:P) RETURN count(b.k) AS c')).toEqual([{ c: 0 }]);
  });

  test('a NODE-level WHERE that reads it is seen, though `nameIsUnread` cannot see it', () => {
    // A parenthesized subpath predicate lives on a NODE (`segments[0].node.where`), not on the
    // clause and not on `seg.subpathWhere`, so the readability check is given it explicitly.
    // Without this the drop left the predicate referencing an unbound name and the answer went
    // empty.
    expect(edgeVarOf('MATCH ((a:P)-[r:E]->(b:P) WHERE r.w > 0) RETURN count(b.k) AS c')).toBe('r');
  });
});

describe('the refusals, each of which a mutant removes', () => {
  test('the projection READS it', () => {
    expect(edgeVarOf('MATCH (a:P)-[r:E]->{1,2}(b:P) RETURN count(r) AS c')).toBe('r');
  });

  test('the clause WHERE reads it', () => {
    expect(edgeVarOf('MATCH (a:P)-[r:E]->{1,2}(b:P) WHERE size(r) > 1 RETURN count(*) AS c')).toBe(
      'r',
    );
  });

  test('a rel carrying an inline WHERE is left alone', () => {
    // The predicate is evaluated against the bound edge, so the binding is load-bearing even
    // though no later clause names it.
    expect(edgeVarOf('MATCH (a:P)-[r:E WHERE r.w > 0]->{1,2}(b:P) RETURN count(*) AS c')).toBe('r');
  });

  test('a rel carrying inline PROPERTIES is left alone', () => {
    expect(edgeVarOf('MATCH (a:P)-[r:E {w: 1}]->{1,2}(b:P) RETURN count(*) AS c')).toBe('r');
  });

  test('RETURN * binds it', () => {
    expect(edgeVarOf('MATCH (a:P)-[r:E]->{1,2}(b:P) RETURN *')).toBe('r');
  });

  test('a QUANTIFIED SUBPATH is left alone — it carries `hopFrom`', () => {
    // `MATCH (x:P)((a)-[r:E]->(b)){1,2}(y:P)` sets `hopFrom` on the segment, which is
    // `dropUnreadGroupBinds`' territory rather than this pass's. Inspecting the parsed AST is how
    // I learned the two shapes differ: a PLAIN quantified hop has `rel.quantifier` and no
    // `hopFrom`, a quantified SUBPATH has both.
    expect(edgeVarOf('MATCH (x:P)((a)-[r:E]->(b)){1,2}(y:P) RETURN count(*) AS c')).toBe('r');
  });

  test('a NESTED subpath cannot reach this pass at all, and that is why a mutant survives', () => {
    // Removing the `nested !== undefined` guard SURVIVES the suite, and checking why is the point:
    // on a nested segment the OUTER `rel` carries no `variable` — `r` lives on `nested.rel` —
    // so `rel.variable === undefined` already refuses. The guard is belt-and-braces, kept for
    // consistency with `dropUnreadGroupBinds`' identical list, and it is NOT a coverage gap.
    //
    // This pins the shape the reasoning rests on, so a parser change that started putting a
    // variable on the outer rel would fail here rather than silently making the guard load-bearing.
    const [m] = dropUnreadEdgeVar(
      clausesOf('MATCH (x:P)(((a)-[r:E]->(b)){1,2}){1,3}(y:P) RETURN count(*) AS c'),
    );
    const { patterns } = m as unknown as {
      patterns?: { segments?: { rel?: { variable?: string }; nested?: unknown }[] }[];
    };
    const [seg] = patterns?.[0]?.segments ?? [];

    expect(seg?.nested).toBeDefined();
    expect(seg?.rel?.variable).toBeUndefined();
  });

  test('a subquery downstream refuses', () => {
    expect(
      edgeVarOf(
        'MATCH (a:P)-[r:E]->{1,2}(b:P) RETURN count(*) AS c, COUNT { MATCH (a)-[:E]->(z) } AS q',
      ),
    ).toBe('r');
  });
});

describe('answers for the shapes that keep the edge variable', () => {
  test('reading the edge list still works', () => {
    const rows = query(g(), 'MATCH (a:P)-[r:E]->{1,2}(b:P) RETURN size(r) AS len ORDER BY len');

    // Two 1-hop paths (1 edge) and one 2-hop path (2 edges).
    expect(rows.map((row) => row.len)).toEqual([1, 1, 2]);
  });

  test('an inline rel WHERE still filters', () => {
    expect(query(g(), 'MATCH (a:P)-[r:E WHERE r.w > 1]->{1,2}(b:P) RETURN count(*) AS c')).toEqual([
      { c: 1 },
    ]);
  });
});
