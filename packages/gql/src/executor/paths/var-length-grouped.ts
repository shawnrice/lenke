/**
 * Item 2984: `MATCH (a[:L])-[:T]->{min,max}(z[:M]) RETURN <key on z>, count(*)` — a quantified hop of depth at most
 * THREE (item 3009; two at item 2984), grouped by the far node, from per-length walk counts.
 *
 * WALK COUNTS ARE EXACT AT DEPTH 1 AND 2 UP TO ONE CORRECTION. A depth-1 walk is a trail. A depth-2 walk under the
 * default `trail` mode must not use one edge twice, and the only way two consecutive steps of a DIRECTED hop can be
 * the same edge is a SELF-LOOP taken twice (`x -[e]-> x -[e]-> x`). So the depth-2 trail count into `x` is the walk
 * count less, for a start `x`, its number of self-loops of the type. Under `walk` mode nothing is subtracted.
 * `simple` / `acyclic`, an undirected hop (where `x -[e]- y -[e]- x` reuses `e` too), and depth 4 or more decline:
 * their corrections are `var-length-count.ts`'s (items 600 / 692), not this one. Depth 3 under `trail` is
 * `subtractReusedAt3`'s per-END form of item 601's four-term correction (item 3009); depth 4 or more declines.
 *
 * A zero-length walk (`min = 0`) binds `z` to `a`, so each start counts once at itself when it also carries `z`'s
 * label. Intermediate nodes of a quantified hop carry no label, so only the FAR label masks, and only where a length
 * is summed. The ungrouped `count(*)` is `varLengthCount`'s (3.1 ms); the grouped form had no rung (198 ms).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Segment } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { elementColumn, outputColumnSorts, sortableColumn, sortedRows } from '../ordered-rows.js';
import { indexedPage, rankKeysOf } from '../paging/indexed-page.js';
import { objectKeyInterner } from '../rows.js';

type Hop = {
  readonly type: string;
  readonly forward: boolean;
  readonly min: number;
  readonly max: number;
  readonly trail: boolean;
  readonly startLabel: string | undefined;
  readonly farLabel: string | undefined;
  readonly farVar: string;
};

/** A one-edge quantified unit with no variable, properties, inline `WHERE`, or undirected hop. */
const plainQuantifiedRel = (segment: Segment): boolean => {
  const { rel, unitRest, hopFrom, hopTo } = segment;

  return (
    (unitRest?.length ?? 0) === 0 &&
    hopFrom === undefined &&
    hopTo === undefined &&
    rel.variable === undefined &&
    (rel.properties?.length ?? 0) === 0 &&
    rel.where === undefined &&
    (rel.direction === 'out' || rel.direction === 'in')
  );
};

/** Depth 2 under `trail`: each start's self-loop taken twice is one walk that is not a trail. */
const subtractSelfLoops = (
  total: Float64Array,
  start: Float64Array,
  off: ArrayLike<number>,
  nbr: ArrayLike<number>,
): void => {
  for (let s = 0; s < start.length; s += 1) {
    if (start[s] === 0) {
      continue;
    }

    for (let k = off[s], end = off[s + 1]; k < end; k += 1) {
      if (nbr[k] === s) {
        total[s] -= 1;
      }
    }
  }
};

/**
 * Item 3009: depth 3 under `trail` — per END vertex, the length-3 walks from an admitted start that reuse an edge.
 * `reusedTrailsAt3` (`var-length-count.ts`, item 601) has the same four terms keyed by the SOURCE; grouping by the far
 * node needs them keyed by where each bad walk ENDS. For a start `s` and each edge `s -> b`:
 *
 *   e0 == e1   a self-loop at `s` taken twice, then the edge `s -> b`        ends at b   -selfLoops(s)
 *   e1 == e2   the edge `s -> b`, then a self-loop at `b` taken twice        ends at b   -selfLoops(b)
 *   e0 == e2   the edge `s -> b`, an edge `b -> s`, the edge `s -> b` again  ends at b   -m(b, s)   (COUNTED: parallel
 *                                                                                         reverse edges are each a walk)
 *
 * and all three equal (one self-loop at `s` three times, ending at `s`) sits in every pairwise intersection, so by
 * inclusion-exclusion it comes back `+2·selfLoops(s)` at `s`. Directed hops only: an undirected one reuses edges in
 * more ways, and is declined before this.
 */
const subtractReusedAt3 = (
  total: Float64Array,
  start: Float64Array,
  off: ArrayLike<number>,
  nbr: ArrayLike<number>,
): void => {
  const n = start.length;
  const selfLoops = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
      if (nbr[k] === v) {
        selfLoops[v] += 1;
      }
    }
  }

  for (let s = 0; s < n; s += 1) {
    if (start[s] === 0) {
      continue;
    }

    for (let k = off[s], end = off[s + 1]; k < end; k += 1) {
      const b = nbr[k];
      let back = 0;

      for (let j = off[b], bEnd = off[b + 1]; j < bEnd; j += 1) {
        if (nbr[j] === s) {
          back += 1;
        }
      }

      total[b] -= selfLoops[s] + selfLoops[b] + back;
    }

    total[s] += 2 * selfLoops[s];
  }
};

/** The admitted quantified hop, or `null`. */
const quantifiedHopOf = (m: Clause): Hop | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;
  const mode = pattern.mode ?? 'trail';

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    (mode !== 'trail' && mode !== 'walk')
  ) {
    return null;
  }

  const { start } = pattern;
  const [segment] = pattern.segments;
  const { rel, node: far } = segment;
  const q = rel.quantifier;

  if (
    q?.max === undefined ||
    q.max === null ||
    q.max > 3 ||
    q.min > q.max ||
    rel.label?.kind !== 'label' ||
    !plainQuantifiedRel(segment) ||
    !plainNode(start) ||
    !plainNode(far) ||
    far.variable === undefined ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    (far.label !== undefined && far.label.kind !== 'label')
  ) {
    return null;
  }

  return {
    type: rel.label.name,
    forward: rel.direction === 'out',
    min: q.min,
    max: q.max,
    trail: mode === 'trail',
    startLabel: start.label?.name,
    farLabel: far.label?.name,
    farVar: far.variable,
  };
};

/** Per vertex, the number of admitted walks (trails) of the hop ending there; slot order is `order`'s. */
const endCounts = (graph: Graph, hop: Hop): { total: Float64Array; order: readonly Vertex[] } => {
  const { off, nbr, order } = csrFor(graph, !hop.forward, [hop.type]);
  const n = order.length;
  const total = new Float64Array(n);
  let u = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    u[v] = hop.startLabel === undefined || order[v].labelSet.has(hop.startLabel) ? 1 : 0;
  }

  const start = u;

  if (hop.min === 0) {
    total.set(u);
  }

  for (let len = 1; len <= hop.max; len += 1) {
    const next = new Float64Array(n);

    for (let v = 0; v < n; v += 1) {
      const w = u[v];

      if (w !== 0) {
        for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
          next[nbr[k]] += w;
        }
      }
    }

    if (len >= hop.min) {
      for (let v = 0; v < n; v += 1) {
        total[v] += next[v];
      }

      if (len === 2 && hop.trail) {
        subtractSelfLoops(total, start, off, nbr);
      }

      if (len === 3 && hop.trail) {
        subtractReusedAt3(total, start, off, nbr);
      }
    }

    u = next;
  }

  if (hop.farLabel !== undefined) {
    for (let v = 0; v < n; v += 1) {
      if (total[v] !== 0 && !order[v].labelSet.has(hop.farLabel)) {
        total[v] = 0;
      }
    }
  }

  return { total, order };
};

export const detectVarLengthGroupedCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const hop = quantifiedHopOf(m);
  const { projection } = ret;

  if (
    hop === null ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const countAt = projection.items.findIndex(
    ({ expr }) => expr.kind === 'func' && expr.name === 'count' && expr.star && !expr.distinct,
  );
  const keyAt = 1 - countAt;

  if (countAt === -1) {
    return null;
  }

  const reads = freePredicateVars(projection.items[keyAt].expr);

  if (cret.projection.items[keyAt].isAgg || reads.size !== 1 || !reads.has(hop.farVar)) {
    return null;
  }

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const { total, order } = endCounts(graph, hop);
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; n: number }>();

    for (let v = 0; v < order.length; v += 1) {
      if (total[v] === 0) {
        continue;
      }

      binding.set(hop.farVar, order[v]);

      const key = keyFn(env);
      const id = groupId(key);
      const group = groups.get(id);

      if (group === undefined) {
        groups.set(id, { key, n: total[v] });
      } else {
        group.n += total[v];
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return [...groups.values()].map(({ key, n }): Row => {
      const row: Row = {};

      for (const [i, name] of names.entries()) {
        row[name] = i === keyAt ? key : n;
      }

      return row;
    });
  };
};

/**
 * Item 3537: `MATCH (a[:L])-[:T]->{lo,hi}(b) RETURN <far only> ORDER BY … LIMIT n`, a PAGE over a quantified hop of
 * depth <= 3, from `endCounts`' exact per-far-vertex path multiplicities (TRAIL corrections included), ranked by item
 * 3526's `indexedPage`: each sort key read once per reached far vertex, only the winners projected, each repeated up
 * to its multiplicity. `sortedRows` then applies the window, as item 2920's level page does. It had no rung: census cA13
 * `MATCH (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 5` read 1,681 ms (16M objects) in EITHER direction.
 * Declines unless the projection cannot fault (so skipping a loser's projection is unobservable) and every sort key is
 * an output column or a far property.
 */
export const detectVarLengthFarPage = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const hop = quantifiedHopOf(m);
  const { projection } = ret;
  const proj = cret.projection;

  if (
    hop === null ||
    projection.distinct ||
    projection.star ||
    proj.aggregating ||
    !proj.cannotFault ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) === 0 ||
    projection.items.some(({ expr }) => [...freePredicateVars(expr)].some((v) => v !== hop.farVar))
  ) {
    return null;
  }

  const plan = outputColumnSorts(ret, projection.items.map(sortableColumn));

  if (plan === null || plan?.limit === undefined || plan.page !== undefined) {
    return null;
  }

  const keyFns = rankKeysOf(proj, plan.sorts, elementColumn(hop.farVar));

  if (keyFns === null) {
    return null;
  }

  const cap = plan.skip + plan.limit;

  return sortedRows((graph: Graph, params: Params) => {
    const { total, order } = endCounts(graph, hop);
    const binding = new Map<string, unknown>();

    return indexedPage({
      u: total,
      order,
      binding,
      env: { binding, params, graph },
      farVar: hop.farVar,
      gate: undefined,
      keyFns,
      sorts: plan.sorts,
      cap,
      proj,
    });
  }, plan);
};
