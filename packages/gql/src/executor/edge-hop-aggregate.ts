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

import type { Clause } from '../ast.js';
import { candidateVertexSource, matchesLabel } from '../graph-queries.js';
import { edgesOfTypes, relTypeNames } from './adjacency.js';
import type { CClause, Params, Row } from './core.js';
import { accInit, finishRow, type Acc } from './edge-filtered-grouped-count.js';
import { plainOneHop } from './grouped-hop.js';
import { plainNode } from './hop-sides.js';
import { groupedAccs } from './shortcuts.js';
import { isNullish } from './values.js';

type Arg = { readonly on: 'start' | 'far' | 'rel'; readonly key: string } | undefined;

export const detectEdgeHopAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  const [m, ret] = clauses;
  const [, cret] = compiled;

  if (
    clauses.length !== 2 ||
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    m.where !== undefined ||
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

  if (
    types === null ||
    rel.direction === 'both' ||
    rel.variable === undefined ||
    !plainNode(start) ||
    !plainNode(far) ||
    start.variable === undefined ||
    (start.label !== undefined && start.label.kind !== 'label')
  ) {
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
  const args = accs.map((acc): Arg | null => {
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

    if (e.variable === rel.variable) {
      return { on: 'rel', key: e.key };
    }

    if (e.variable === start.variable) {
      return { on: 'start', key: e.key };
    }

    return e.variable === far.variable ? { on: 'far', key: e.key } : null;
  });

  if (args.includes(null)) {
    return null;
  }

  return walkFold(accs, args as Arg[], {
    startLabel: start.label,
    farLabel: far.label,
    types,
    out: rel.direction === 'out',
    keyName,
  });
};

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
  (graph: Graph): Row[] => {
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
      slot.n = loneWalk(accs[lone], args[lone]!, slot.state, lone, {
        starts: startsOf(graph, startLabel),
        type: types![0],
        out,
        farLabel,
      });
    } else {
      for (const v of candidateVertexSource(graph, startLabel)) {
        for (const edge of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
          const node = out ? edge.to : edge.from;

          if (farLabel !== undefined && !matchesLabel(node, farLabel)) {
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
