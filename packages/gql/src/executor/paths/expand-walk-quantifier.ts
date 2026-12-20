/**
 * Item 3453: under an explicit WALK, a fixed quantifier `-[:T]->{k}` is exactly `k` written hops: `MATCH WALK
 * (a)-[:E]->{2}(b)` is `(a)-[:E]->()-[:E]->(b)`, the same walks (WALK restricts nothing), so the fixed-chain rungs
 * answer it. `MATCH WALK (a:Q)-[:E]->{2}(b) RETURN count(DISTINCT b)` read 2,154 ms against the written chain's 6.9
 * (census bU10's WALK twin, 200,000 vertices / fanout 8).
 *
 * ONLY WALK. Under the default TRAIL a quantified walk may not repeat an edge while a written fixed chain does not
 * enforce that (the open TRAIL-on-fixed-length owner decision), so the two differ: `{2}` counted 2,399,998 against the
 * written chain's 2,400,000. Also declined: `k` outside 2-4 (`{1}` is `dropVacuousQuantifier`'s), a relationship
 * variable (a quantified one binds a LIST), a path variable, and any hop endpoint, unit, nested group or subpath WHERE.
 */
import type { Clause, PathPattern, Segment } from '../../ast.js';

const expandable = (pattern: PathPattern, seg: Segment): boolean => {
  const q = seg.rel.quantifier;

  return (
    q !== undefined &&
    q.min === q.max &&
    q.min >= 2 &&
    q.min <= 4 &&
    pattern.mode === 'walk' &&
    (pattern.selector === undefined || pattern.selector === 'walk') &&
    pattern.pathVar === undefined &&
    seg.rel.variable === undefined &&
    seg.hopFrom === undefined &&
    seg.hopTo === undefined &&
    (seg.unitRest === undefined || seg.unitRest.length === 0) &&
    seg.innerQ === undefined &&
    seg.nested === undefined &&
    seg.subpathWhere === undefined
  );
};

const expanded = (seg: Segment): Segment[] => {
  const { quantifier, ...rel } = seg.rel;
  const k = quantifier!.min;
  const out: Segment[] = [];

  for (let i = 0; i < k; i += 1) {
    // A fresh relationship object per hop, so nothing keyed on object identity sees one rel standing for k hops.
    out.push({ rel: { ...rel }, node: i === k - 1 ? seg.node : {} });
  }

  return out;
};

export const expandWalkQuantifier = (clauses: readonly Clause[]): readonly Clause[] => {
  const touches = (c: Clause): boolean =>
    c?.kind === 'match' && c.patterns.some((p) => p.segments.some((s) => expandable(p, s)));

  if (!clauses.some(touches)) {
    return clauses;
  }

  return clauses.map((clause) =>
    clause?.kind !== 'match' || !touches(clause)
      ? clause
      : {
          ...clause,
          patterns: clause.patterns.map((pattern) => ({
            ...pattern,
            segments: pattern.segments.flatMap((seg) =>
              expandable(pattern, seg) ? expanded(seg) : [seg],
            ),
          })),
        },
  );
};
