/**
 * Item 3276: a `MATCH` conjunct `WHERE x = y` over two NODE variables first bound in that same non-optional `MATCH` is a
 * JOIN, not a filter, and is rewritten as one: every bare occurrence of `y` in the clause's patterns becomes `x` and the
 * conjunct is dropped. `MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d) WHERE b = c` is `MATCH (a:Q)-[:E]->(b), (b)-[:E]->(d)`,
 * which `spliceChainedPatterns` then makes the chain `(a:Q)-[:E]->(b)-[:E]->(d)`.
 *
 * WHY IT IS THE SAME ANSWER: both variables are bound to (non-null) nodes by the match, and node equality is identity,
 * so the conjunct keeps exactly the rows where they are the same node — which is what binding both positions to one
 * variable means. `y` must be named NOWHERE else (another conjunct, a later clause, a projection): the check is a
 * conservative search of the rest of the query for the string `"y"`, so even a property key spelled `y` declines. Every
 * pattern occurrence of `y` must be BARE (no label, properties or node WHERE) so nothing is lost by the rename. Edge
 * variables are left alone (a repeated edge variable is a different join), and so are variables an earlier clause binds.
 *
 * WHY: the conjunct was evaluated over the CROSS PRODUCT of the two patterns — D4 (`… WHERE b = c RETURN count(*)`) did
 * not finish in 600 s at 200,000 nodes / fanout 8, where the chain it means reads ~9 ms.
 */
import type { Clause, Expr, MatchClause, NodePattern, PathPattern } from '../../ast.js';
import { andExprOf, flattenConjuncts } from '../expr-analysis.js';

const nodesOf = (p: PathPattern): NodePattern[] => [p.start, ...p.segments.map((s) => s.node)];

const relVarsOf = (patterns: readonly PathPattern[]): Set<string> =>
  new Set(
    patterns
      .flatMap((p) => p.segments.map((s) => s.rel.variable))
      .filter((v): v is string => v !== undefined),
  );

const bare = (n: NodePattern): boolean =>
  n.label === undefined && (n.properties?.length ?? 0) === 0 && n.where === undefined;

/** `x = y` between two plain variables, as `[x, y]`, else `undefined`. */
const varEquality = (e: Expr): [string, string] | undefined =>
  e.kind === 'compare' && e.op === '=' && e.left.kind === 'var' && e.right.kind === 'var'
    ? [e.left.name, e.right.name]
    : undefined;

const renamed = (patterns: readonly PathPattern[], from: string, to: string): PathPattern[] => {
  const node = (n: NodePattern): NodePattern => (n.variable === from ? { ...n, variable: to } : n);

  return patterns.map((p) => ({
    ...p,
    start: node(p.start),
    segments: p.segments.map((s) => ({ ...s, node: node(s.node) })),
  }));
};

/** One rewrite of the clause at `at`, or `undefined` when no conjunct qualifies. */
const unifyOnce = (clauses: readonly Clause[], at: number): MatchClause | undefined => {
  const m = clauses[at] as MatchClause;
  const conjuncts = flattenConjuncts(m.where!);
  const earlier = JSON.stringify(clauses.slice(0, at));
  const rels = relVarsOf(m.patterns);
  const nodeVars = new Set(m.patterns.flatMap(nodesOf).map((n) => n.variable));

  for (const [i, c] of conjuncts.entries()) {
    const pair = varEquality(c);

    if (pair === undefined || pair[0] === pair[1]) {
      continue;
    }

    for (const [keep, drop] of [pair, [pair[1], pair[0]] as const]) {
      const rest = [...conjuncts.slice(0, i), ...conjuncts.slice(i + 1)];
      const patternsWithoutDrop = m.patterns.map((p) => ({
        ...p,
        start: p.start.variable === drop ? { ...p.start, variable: undefined } : p.start,
        segments: p.segments.map((s) =>
          s.node.variable === drop ? { ...s, node: { ...s.node, variable: undefined } } : s,
        ),
      }));
      const elsewhere = JSON.stringify([clauses.slice(at + 1), rest, patternsWithoutDrop]);
      const quoted = JSON.stringify(drop);

      if (
        !nodeVars.has(keep) ||
        !nodeVars.has(drop) ||
        rels.has(keep) ||
        rels.has(drop) ||
        earlier.includes(quoted) ||
        earlier.includes(JSON.stringify(keep)) ||
        elsewhere.includes(quoted) ||
        !m.patterns.flatMap(nodesOf).every((n) => n.variable !== drop || bare(n))
      ) {
        continue;
      }

      const patterns = renamed(m.patterns, drop, keep);
      const { where: _dropped, ...without } = m;

      return rest.length === 0
        ? { ...without, patterns }
        : { ...without, patterns, where: andExprOf(rest) };
    }
  }

  return undefined;
};

export const unifyEqualNodeVars = (clauses: readonly Clause[]): readonly Clause[] => {
  let out = clauses;

  for (let at = 0; at < out.length; at += 1) {
    const c = out[at];

    if (c.kind !== 'match' || c.optional || c.where === undefined) {
      continue;
    }

    let next = unifyOnce(out, at);

    while (next !== undefined) {
      out = [...out.slice(0, at), next, ...out.slice(at + 1)];
      next = next.where === undefined ? undefined : unifyOnce(out, at);
    }
  }

  return out;
};
