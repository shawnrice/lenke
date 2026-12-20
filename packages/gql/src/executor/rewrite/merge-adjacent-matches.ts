/**
 * Item 3274: two ADJACENT non-optional `MATCH` clauses with no `WHERE` are ONE `MATCH` of their patterns, comma-joined:
 * `MATCH p1 MATCH p2` is `MATCH p1, p2`.
 *
 * WHY IT IS THE SAME ANSWER: the second clause joins its matches to every row of the first on their shared variables,
 * which is what a multi-pattern `MATCH` does. This engine applies NO cross-pattern uniqueness (the `DIFFERENT EDGES`
 * match mode is not implemented; `()-[:E]->(), ()-[:E]->()` over 4 edges answers 16, measured in both engines and
 * recorded in `docs/reviews/technique/product-of-counts-shortcut.md`), so neither spelling removes rows the other keeps.
 * A `WHERE` on either clause declines (it filters at its own clause; the pass stays out of that), as does OPTIONAL.
 *
 * WHY: the merged clause reaches `spliceChainedPatterns`, so `MATCH (a)-[:E]->(b)-[:E]->(c) MATCH (a)-[:F]->(c)` becomes
 * item 3273's closed path (1753 ms against the comma spelling's 43, at 200,000 nodes / fanout 8).
 */
import type { Clause, MatchClause } from '../../ast.js';

const plainMatch = (c: Clause | undefined): c is MatchClause =>
  c?.kind === 'match' && !c.optional && c.where === undefined;

export const mergeAdjacentMatches = (clauses: readonly Clause[]): readonly Clause[] => {
  if (!clauses.some((c, i) => plainMatch(c) && plainMatch(clauses[i + 1]))) {
    return clauses;
  }

  const out: Clause[] = [];

  for (const c of clauses) {
    const prev = out.at(-1);

    if (plainMatch(c) && plainMatch(prev)) {
      out[out.length - 1] = { ...prev, patterns: [...prev.patterns, ...c.patterns] };
      continue;
    }

    out.push(c);
  }

  return out;
};
