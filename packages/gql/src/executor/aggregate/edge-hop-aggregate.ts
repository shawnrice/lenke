/**
 * Item 3418: `MATCH (a[:L])-[r:T]->(b[:M]) RETURN <aggregates over r / a / b properties>` — an UNGROUPED one-hop
 * aggregate with NO `WHERE` whose every argument is a bare property of the relationship or an end, folded in the walk.
 *
 * `hopAggregate` answers it through a projection walk that writes the binding and builds a one-column row per edge,
 * then folds the rows: `MATCH (a:Q)-[e:E]->(b) RETURN sum(e.w)` read 74 ms (200,000 vertices / fanout 8) against a
 * hand loop's 27. A ladder priced the terms: binding writes +14 ms, a row per edge +15, the rest of the route +19.
 * This rung reads each argument straight off its element (`propOf`, as the compiled `prop` reads it) into one slot.
 *
 * NARROW ON PURPOSE. Items 3412 and 3417 refuted folding an edge-FILTERED one-hop aggregate in the walk: there the
 * filter and the far label test were the cost, not the rows. This takes no `WHERE` at all.
 *
 * The accumulators are `groupedAccs`' behind a synthetic key item, so the folds, the null skip and the empty answer
 * (one row of empty aggregates, the single slot existing before the walk) are the grouped rungs'. The walk is the
 * general path's order (`candidateVertexSource`, then the type's bucket), so an order-sensitive fold sees the same
 * sequence; `collect` is refused anyway.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { candidateVertexSource, matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import { compilePredicate } from '../core.js';
import type { CClause, CPredicate, Params, Row } from '../core.js';
import { flattenAnd, freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import { predicateCannotRaise } from '../predicate-raise.js';
import { inlineHolds, predFor } from '../routes/inline-gate.js';
import { edgeSeek, groupedAccs, hopSeek } from '../shortcuts.js';
import { isNullish } from '../values.js';
import { accInit, finishRow, type Acc } from './edge-filtered-grouped-count.js';
import { plainOneHop } from './grouped-hop.js';

/** Item 3419: the per-edge filter, the relationship and far predicates combined. */
type Keep = (edge: Edge, node: Vertex) => boolean;

type Arg = { readonly on: 'start' | 'far' | 'rel'; readonly key: string } | undefined;

export const detectEdgeHopAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | null) | null => {
  const [m, ret] = clauses;
  const [, cret] = compiled;

  if (
    clauses.length !== 2 ||
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret.kind !== 'return' ||
    cret?.kind !== 'return'
  ) {
    return null;
  }

  const proj = cret.projection;
  const hop = plainOneHop(m.patterns[0]);

  if (
    hop === null ||
    !proj.aggregating ||
    proj.star ||
    proj.distinct ||
    proj.having !== undefined ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    (ret.projection.orderBy?.length ?? 0) > 0 ||
    ret.projection.groupBy !== undefined
  ) {
    return null;
  }

  const { start, rel, far } = hop;
  const types = relTypeNames(rel.label);

  if (types === null || !hopOk(hop) || rel.variable === undefined || start.variable === undefined) {
    return null;
  }

  const keyName = '\u0000k';
  const picked = groupedAccs(
    [{ expr: { kind: 'prop', variable: start.variable, key: keyName } }, ...ret.projection.items],
    [{ name: keyName, fn: () => null, isAgg: false }, ...proj.items],
    null,
    true,
  );

  if (picked === null) {
    return null;
  }

  const { accs } = picked;
  const args = argsOf(accs, rel.variable, start.variable, far.variable);

  if (args.includes(null)) {
    return null;
  }

  // Item 3419: a WHERE of conjuncts each reading ONLY the relationship or ONLY the far node, none able to raise (the
  // split changes evaluation order, the AND-order class item 2980 left to the owner), tested through LIFTED predicates.
  const filters = whereFilters(m.where, rel.variable, far.variable);

  if (filters === null) {
    return null;
  }

  const fold = walkFold(accs, args as Arg[], {
    startLabel: start.label,
    farLabel: far.label,
    types,
    out: rel.direction === 'out',
    keyName,
  });

  if (filters.rel === undefined && filters.far === undefined) {
    return (graph) => fold(graph, undefined);
  }

  const [cm] = compiled;

  return filteredFold(fold, filters, {
    relVar: rel.variable,
    farVar: far.variable,
    farLabel: far.label,
    cfar: cm?.kind === 'match' ? cm.patterns[0]?.segments[0]?.node : undefined,
    types,
  });
};

/** Item 3419: the fold behind the split filters, declining to an index that can seek either one. */
const filteredFold = (
  fold: (graph: Graph, keep: Keep | undefined) => Row[],
  filters: { rel?: CPredicate; far?: CPredicate },
  q: {
    readonly relVar: string;
    readonly farVar: string | undefined;
    readonly farLabel: Parameters<typeof hopSeek>[2];
    readonly cfar: Parameters<typeof hopSeek>[1];
    readonly types: string[] | undefined;
  },
): ((graph: Graph, params: Params) => Row[] | null) => {
  const { rel: relCp, far: farCp } = filters;
  const relPred = relCp === undefined ? undefined : predFor(relCp, q.relVar, true);
  const farPred = farCp === undefined ? undefined : predFor(farCp, q.farVar, true);

  return (graph, params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };

    // An INDEX that can seek either filter is the general path's (the hop walks' far-seek decline, item 177, and the
    // edge seek, `relSeekedHopWalk`): decline at run time.
    if (
      (relCp !== undefined && edgeSeek(graph, undefined, relCp, q.types, env) !== undefined) ||
      (farCp !== undefined && hopSeek(graph, q.cfar, q.farLabel, env) !== undefined)
    ) {
      return null;
    }

    return fold(
      graph,
      (edge, node) =>
        (relPred === undefined || inlineHolds(relPred, edge, binding, params, graph)) &&
        (farPred === undefined || inlineHolds(farPred, node, binding, params, graph)),
    );
  };
};

const andOf = (items: readonly Expr[]): Expr =>
  items.length === 1 ? items[0] : { kind: 'and', items: [...items] };

/** The WHERE split into one compiled predicate per variable it may read, or `null` when any conjunct does not fit. */
const whereFilters = (
  where: Expr | undefined,
  relVar: string,
  farVar: string | undefined,
): { rel?: CPredicate; far?: CPredicate } | null => {
  if (where === undefined) {
    return {};
  }

  const conjuncts: Expr[] = [];

  flattenAnd(where, conjuncts);

  const onRel: Expr[] = [];
  const onFar: Expr[] = [];

  for (const c of conjuncts) {
    const vars = [...freePredicateVars(c)];

    if (vars.length !== 1 || !predicateCannotRaise(c)) {
      return null;
    }

    if (vars[0] === relVar) {
      onRel.push(c);
    } else if (vars[0] === farVar) {
      onFar.push(c);
    } else {
      return null;
    }
  }

  return {
    ...(onRel.length === 0 ? {} : { rel: compilePredicate(undefined, andOf(onRel), relVar) }),
    ...(onFar.length === 0 ? {} : { far: compilePredicate(undefined, andOf(onFar), farVar) }),
  };
};

/** A directed hop between plain nodes, the start label simple or absent. */
const hopOk = ({ start, rel, far }: NonNullable<ReturnType<typeof plainOneHop>>): boolean =>
  rel.direction !== 'both' &&
  plainNode(start) &&
  plainNode(far) &&
  (start.label === undefined || start.label.kind === 'label');

/** Per accumulator: the element and key its bare-property argument reads; `null` for anything else. */
const argsOf = (
  accs: readonly Acc[],
  relVar: string,
  startVar: string,
  farVar: string | undefined,
): (Arg | null)[] =>
  accs.map((acc): Arg | null => {
    if (acc.kind === 'rows') {
      return undefined;
    }

    // A `values` aggregate (no streaming fold: `sum`, `avg`, the percentiles) collects per slot and finishes through
    // `aggregateOverValues`, as the grouped rungs do; `collect` is refused, its element order being its answer.
    if (acc.kind === 'values' && acc.name.startsWith('collect')) {
      return null;
    }

    const e = acc.argExpr;

    if (e.kind !== 'prop') {
      return null;
    }

    if (e.variable === relVar) {
      return { on: 'rel', key: e.key };
    }

    if (e.variable === startVar) {
      return { on: 'start', key: e.key };
    }

    return e.variable === farVar ? { on: 'far', key: e.key } : null;
  });

const walkFold =
  (
    accs: readonly Acc[],
    args: readonly Arg[],
    q: {
      readonly startLabel: Parameters<typeof candidateVertexSource>[1];
      readonly farLabel: Parameters<typeof matchesLabel>[1];
      readonly types: string[] | undefined;
      readonly out: boolean;
      readonly keyName: string;
    },
  ) =>
  (graph: Graph, keep: Keep | undefined): Row[] => {
    const { startLabel, farLabel, types, out, keyName } = q;
    const slot = { key: null, n: 0, state: accs.map((acc) => accInit(acc)) };
    // The ladder (item 3418): `candidateVertexSource` + `edgesOfTypes` cost +16 ms over direct `Map` reads, and the
    // generic per-aggregate `step` loop ~25; one SIMPLE label, one type and one aggregate take the direct path.
    const single = types?.length === 1 && (startLabel === undefined || startLabel.kind === 'label');
    const only = accs.findIndex((acc, i) => i > 0 && acc.kind !== 'rows');
    const lone =
      single && only > 0 && accs.every((acc, i) => i === 0 || i === only || acc.kind === 'rows')
        ? only
        : -1;

    if (lone > 0) {
      const walk = {
        starts: startsOf(graph, startLabel),
        type: types![0],
        out,
        farLabel,
      };

      // Item 3521: an EDGE-only argument with both ends unlabelled and no filter visits exactly the type's edges once
      // each: read them from the type's bucket in insertion order, when the values make the fold order-free.
      const bucketed =
        keep === undefined &&
        startLabel === undefined &&
        farLabel === undefined &&
        args[lone]!.on === 'rel'
          ? bucketLone(
              accs[lone],
              args[lone]!.key,
              slot.state,
              lone,
              graph.edgesByLabel.get(types![0]),
            )
          : -1;

      if (bucketed >= 0) {
        slot.n = bucketed;
      } else if (keep === undefined) {
        slot.n = loneWalk(accs[lone], args[lone]!, slot.state, lone, walk);
      } else {
        slot.n = loneWalkKept(accs[lone], args[lone]!, slot.state, lone, { ...walk, keep });
      }
    } else {
      for (const v of candidateVertexSource(graph, startLabel)) {
        for (const edge of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
          const node = out ? edge.to : edge.from;

          if (
            (farLabel !== undefined && !matchesLabel(node, farLabel)) ||
            (keep !== undefined && !keep(edge, node))
          ) {
            continue;
          }

          slot.n += 1;
          step(accs, args, slot.state, v, edge, node);
        }
      }
    }

    const row = finishRow(accs, slot, 0, keyName);

    delete row[keyName];

    return [row];
  };

/**
 * Item 3521: `loneWalk` over the type's EDGE BUCKET, for an edge-only argument between unlabelled ends with no filter.
 * The walk visits exactly these edges, each once, but in START order: a vertex's edges sit far apart in insertion order,
 * so its property reads were random (91 ms for `MATCH (a)-[e:E]->(b) RETURN sum(e.w)` at 1.2M edges, against 23 for a
 * bucket pass). The bucket's order differs from the walk's, so the values must make the fold ORDER-FREE: safe integers
 * other than -0 (min / max then have no distinct ties), with `Σ|x|` BELOW 2^53 (an integer sum is then exact in any
 * order; `>=`, because the running magnitude is itself a float and 2^53 + 1 rounds back to 2^53). Anything else returns -1 and leaves `state` untouched, and the ordered walk answers. Returns the edge count.
 */
export const bucketLone = (
  acc: Acc,
  key: string,
  state: unknown[],
  at: number,
  bucket: ReadonlySet<Edge> | undefined,
): number => {
  // Straight into the slot's own array (a copy doubled the pass), truncated back to `from` on a decline.
  const values = acc.kind === 'values' ? (state[at] as unknown[]) : undefined;
  const from = values?.length ?? 0;
  // Item 3522: a plain `sum` / `avg` into an EMPTY slot keeps a running integer total and pushes ONE summary value at
  // the end. `aggregateOverValues` finishes `sum` as `0 + Σ` and `avg` as `Σ / n`, so with Σ exact (the gate below)
  // `[Σ]` and `[Σ / n]` finish to the same bits as the full list, without a million-entry array.
  const summed =
    values !== undefined &&
    from === 0 &&
    acc.kind === 'values' &&
    (acc.name === 'sum' || acc.name === 'avg')
      ? acc.name
      : undefined;
  let local = acc.kind === 'fold' ? state[at] : undefined;
  let magnitude = 0;
  let total = 0;
  let counted = 0;
  let n = 0;

  for (const edge of bucket ?? []) {
    n += 1;

    const value = edge.properties[key] ?? null;

    if (isNullish(value)) {
      continue;
    }

    magnitude += typeof value === 'number' ? Math.abs(value) : Infinity;

    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      Object.is(value, -0) ||
      magnitude >= 2 ** 53
    ) {
      if (values !== undefined) {
        values.length = from;
      }

      return -1;
    }

    if (summed !== undefined) {
      total += value;
      counted += 1;
    } else if (values !== undefined) {
      values.push(value);
    } else if (acc.kind === 'fold') {
      local = acc.fold.step(local, value);
    }
  }

  if (acc.kind === 'fold') {
    state[at] = local;
  } else if (summed !== undefined && counted > 0) {
    values!.push(summed === 'sum' ? total : total / counted);
  }

  return n;
};

/** The start bucket read directly (no label = every vertex), as the ladder priced it. */
const startsOf = (
  graph: Graph,
  label: Parameters<typeof candidateVertexSource>[1],
): Iterable<Vertex> => {
  if (label === undefined) {
    return graph.verticesById.values();
  }

  return label.kind === 'label'
    ? (graph.verticesByLabel.get(label.name) ?? [])
    : candidateVertexSource(graph, label);
};

/** One aggregate over one type from one label bucket, inline: returns the edge count (the `rows` tally). */
const loneWalk = (
  acc: Acc,
  arg: NonNullable<Arg>,
  state: unknown[],
  at: number,
  q: {
    readonly starts: Iterable<Vertex>;
    readonly type: string;
    readonly out: boolean;
    readonly farLabel: Parameters<typeof matchesLabel>[1];
  },
): number => {
  const { starts, type, out, farLabel } = q;
  const { on, key } = arg;
  const values = acc.kind === 'values' ? (state[at] as unknown[]) : undefined;
  let n = 0;

  for (const v of starts) {
    const bucket = (out ? v.adjFrom : v.adjTo)?.get(type);

    if (bucket === undefined) {
      continue;
    }

    for (const edge of bucket) {
      const node = out ? edge.to : edge.from;

      if (farLabel !== undefined && !matchesLabel(node, farLabel)) {
        continue;
      }

      n += 1;

      const value = elementOf(on, v, edge, node).properties[key] ?? null;

      if (isNullish(value)) {
        continue;
      }

      if (values !== undefined) {
        values.push(value);
      } else if (acc.kind === 'fold') {
        state[at] = acc.fold.step(state[at], value);
      }
    }
  }

  return n;
};

/**
 * Item 3419: `loneWalk` with the split WHERE's per-edge filter. A SIBLING, not a branch in `loneWalk`: one body serving
 * both measured the unfiltered sum at 44 ms alone and 61-66 after a filtered query had run (the walk saw two shapes).
 */
/** One aggregate over one type from one label bucket, inline: returns the edge count (the `rows` tally). */
const loneWalkKept = (
  acc: Acc,
  arg: NonNullable<Arg>,
  state: unknown[],
  at: number,
  q: {
    readonly starts: Iterable<Vertex>;
    readonly type: string;
    readonly out: boolean;
    readonly farLabel: Parameters<typeof matchesLabel>[1];
    readonly keep: Keep;
  },
): number => {
  const { starts, type, out, farLabel, keep } = q;
  const { on, key } = arg;
  const values = acc.kind === 'values' ? (state[at] as unknown[]) : undefined;
  let n = 0;

  for (const v of starts) {
    const bucket = (out ? v.adjFrom : v.adjTo)?.get(type);

    if (bucket === undefined) {
      continue;
    }

    for (const edge of bucket) {
      const node = out ? edge.to : edge.from;

      if ((farLabel !== undefined && !matchesLabel(node, farLabel)) || !keep(edge, node)) {
        continue;
      }

      n += 1;

      const value = elementOf(on, v, edge, node).properties[key] ?? null;

      if (isNullish(value)) {
        continue;
      }

      if (values !== undefined) {
        values.push(value);
      } else if (acc.kind === 'fold') {
        state[at] = acc.fold.step(state[at], value);
      }
    }
  }

  return n;
};

const elementOf = (
  on: 'start' | 'far' | 'rel',
  start: Vertex,
  edge: Edge,
  far: Vertex,
): Vertex | Edge => {
  if (on === 'rel') {
    return edge;
  }

  return on === 'far' ? far : start;
};

const step = (
  accs: readonly Acc[],
  args: readonly Arg[],
  state: unknown[],
  start: Vertex,
  edge: Edge,
  far: Vertex,
): void => {
  for (let i = 0; i < accs.length; i += 1) {
    const acc = accs[i];
    const arg = args[i];

    if (acc.kind === 'rows' || arg === undefined) {
      continue;
    }

    // A LOCAL read site, not the engine-wide `propOf`: that one call site sees every element class and is megamorphic,
    // which the ladder priced as most of the rung's cost (same semantics: an absent key is null).
    const value = elementOf(arg.on, start, edge, far).properties[arg.key] ?? null;

    if (isNullish(value)) {
      continue;
    }

    if (acc.kind === 'values') {
      (state[i] as unknown[]).push(value);
    } else {
      state[i] = acc.fold.step(state[i], value);
    }
  }
};
