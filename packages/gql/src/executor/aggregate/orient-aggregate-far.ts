/**
 * Item 3460: an ungrouped aggregating RETURN over ONE plain fixed chain whose aggregates read only the START node is the
 * same query over the REVERSED chain, where they read the FAR node — the end every chain fold is built around. `MATCH
 * (c)<-[:E]-(b)<-[:E]-(a:Q) RETURN count(DISTINCT c)` read 2,290 ms against the forward spelling's 12; `MATCH
 * (a:Q)-[:E]->(b)-[:E]->(c {k: 3}) RETURN sum(a.n)` 760 against 21 (census batch W, 200,000 vertices / fanout 8). A
 * fixed chain and its reversal have the same walks, so the aggregates see the same multiset.
 *
 * Admitted: one non-optional MATCH, one pattern of plain segments (no quantifier, inner hop, unit, nested group or path
 * variable), a RETURN whose every item is an aggregate (no grouping key, HAVING or explicit GROUP BY), every aggregate
 * reading at most the START variable and at least one reading it, and the FAR variable read by no item. And the START
 * must carry no inline property or WHERE and be read by no clause WHERE conjunct: a gated start may be an index seek,
 * which a far gate would lose (item 3415's lesson).
 */
import type { Clause, Expr, PathPattern } from '../../ast.js';
import { readsAcrossPattern } from '../../pattern-conditions.js';
import { freePredicateVars, mentionsName } from '../expr-analysis.js';
import { reverseRawPath } from '../matching.js';
import { hasAggregate } from '../scalars.js';

const plainChain = (p: PathPattern): boolean =>
  p.pathVar === undefined &&
  p.segments.length > 0 &&
  (p.selector === undefined || p.selector === 'walk') &&
  p.segments.every(
    (seg) =>
      seg.rel.quantifier === undefined &&
      seg.hopFrom === undefined &&
      seg.hopTo === undefined &&
      (seg.unitRest?.length ?? 0) === 0 &&
      seg.innerQ === undefined &&
      seg.nested === undefined,
  );

/**
 * ORDER-INSENSITIVE aggregates only. Reversing the chain changes the WALK order, which `collect` and the other
 * order-sensitive aggregates expose: the first build admitted every aggregate and the differential fuzzer caught
 * `collect(a.n)` disagreeing with the Rust engine's element order on six seeds. Items 551 / 552 keep those on the
 * start-driven walk for the same reason. `sum` / `avg` are under item 2401's precision contract.
 */
const ORDER_FREE: ReadonlySet<string> = new Set(['count', 'sum', 'avg', 'min', 'max']);

/**
 * TWO hops or more; ONE hop only from an UNLABELLED start to a LABELLED far node (item 3463). One hop otherwise has its
 * own seed-side choice (item 2107's `reversedHopClauses`), pinned by route, and every such pin has a labelled start. An
 * unlabelled start is a scan of every vertex, so reversing onto the labelled end cannot read more: census bW1 `MATCH
 * (b)<-[:E]-(a:Q) RETURN sum(b.n)` read 255 ms against 15 for the forward spelling.
 */
const depthAdmits = (p: PathPattern): boolean =>
  p.segments.length > 1 || (p.start.label === undefined && p.segments[0].node.label !== undefined);

const isAggregate = (e: Expr): boolean =>
  e.kind === 'func' && ORDER_FREE.has(e.name.toLowerCase()) && hasAggregate(e);

export const orientAggregateFar = (clauses: readonly Clause[]): readonly Clause[] => {
  const [m, ret] = clauses;

  if (
    clauses.length !== 2 ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret?.kind !== 'return' ||
    ret.projection.star ||
    ret.projection.groupBy !== undefined ||
    ret.projection.having !== undefined ||
    ret.projection.items.length === 0
  ) {
    return clauses;
  }

  const [pattern] = m.patterns;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments.at(-1)?.node.variable;
  const { start } = pattern;

  if (
    !plainChain(pattern) ||
    readsAcrossPattern(pattern) ||
    !depthAdmits(pattern) ||
    startVar === undefined ||
    startVar === farVar ||
    (start.properties?.length ?? 0) > 0 ||
    start.where !== undefined ||
    (m.where !== undefined && mentionsName(m.where, startVar))
  ) {
    return clauses;
  }

  let readsStart = false;

  for (const item of ret.projection.items) {
    if (!isAggregate(item.expr)) {
      return clauses;
    }

    const reads = freePredicateVars(item.expr);

    // An item reading the far variable reads a name other than the start, so this test refuses it too (a separate
    // `mentionsName(…, farVar)` check survived its mutant for that reason and came out, item 1016's rule).
    if ([...reads].some((v) => v !== startVar)) {
      return clauses;
    }

    readsStart ||= reads.has(startVar);
  }

  if (!readsStart) {
    return clauses;
  }

  return [{ ...m, patterns: [reverseRawPath(pattern)] }, ret];
};
