import type { Graph, Vertex } from '@lenke/core';

import type { LabelExpr } from '../../ast.js';
import { candidateVertexSource, matchesLabel } from '../../graph-queries.js';
import type { CompiledExpr, CProjection, EvalEnv, Params, Row } from '../core.js';
import { vacuousLabel } from '../labels.js';
import { projectRow } from '../rows.js';

/** `hop-projection.ts`' `RowsFn`, restated here: importing it would make an import cycle. */
type RowsFn = (graph: Graph, params: Params) => Row[] | null;

/**
 * Item 3653: arrays a walk filled with the single projected item's bare VALUES rather than one-column rows. Only a
 * caller that reads `row[<that column>]` and nothing else asks for one (`hopAggregate`'s `walkRows`, through
 * `shareRows`), and it checks membership here before reading. `projectRow` built a row AND an env per edge:
 * census Q15 `sum(CASE WHEN e.w > 2 THEN b.n ELSE 0 END)` made 800,177 objects a run.
 */
export const rawValueRows = new WeakSet<readonly unknown[]>();

/**
 * `relBoundHopWalk`'s values-only loop (item 3653): the same walk, label test and binding writes, with one env for the
 * whole call and the item's value pushed bare. `item.fn` is called per edge in the same order, so a raising item raises
 * on the same edge.
 */
export const relBoundHopValues = (
  graph: Graph,
  params: Params,
  spec: {
    startLabel: LabelExpr | undefined;
    typeName: string;
    out: boolean;
    farVar: string;
    relVar: string;
    fl: LabelExpr | undefined;
    fn: CompiledExpr;
  },
): Row[] => {
  const { startLabel, typeName, out, farVar, relVar, fl, fn } = spec;
  const values: unknown[] = [];
  const binding = new Map<string, unknown>();
  const env: EvalEnv = { binding, params, graph };

  for (const v of candidateVertexSource(graph, startLabel)) {
    const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

    if (bucket === undefined) {
      continue;
    }

    for (const edge of bucket) {
      const far: Vertex = out ? edge.to : edge.from;

      if (fl !== undefined && !matchesLabel(far, fl)) {
        continue;
      }

      binding.set(farVar, far);
      binding.set(relVar, edge);
      values.push(fn(env));
    }
  }

  rawValueRows.add(values);

  return values as Row[];
};

/**
 * The REL-BOUND unfiltered hop projection (item 446), moved here from `hop-projection.ts` at item 3653 (that file's
 * line cap) together with its values-only twin above.
 */
export const relBoundHopWalk = (spec: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  relVar: string | undefined;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  /** No far predicate, no carried clause `WHERE`, and no item reading the start. */
  unfiltered: boolean;
  /** Item 3653: return the single item's VALUES, marked in `rawValueRows` (see there). */
  valuesOnly: boolean;
}): RowsFn | null => {
  const { startLabel, typeName, out, farVar, relVar, farLabel, proj, unfiltered } = spec;

  // The DECLINE lives here rather than at the call site, which keeps `detectHopProjection` under
  // the complexity gate — the inline form put it at 39 against a limit of 35. `filteredHopWalk`
  // binds no edge, so a far predicate, a carried clause `WHERE` or a start-reading item must
  // decline rather than be served by a walk that applies none of them; the mutant dropping this
  // is caught by one test. An anonymous rel cannot have been read in the first place.
  if (relVar === undefined || !unfiltered) {
    return null;
  }

  const valuesFn =
    spec.valuesOnly && !proj.star && proj.items.length === 1 ? proj.items[0].fn : undefined;

  return (graph, params) => {
    const rows: Row[] = [];
    // ONE binding, mutated per edge, now holding TWO entries instead of one.
    const binding = new Map<string, unknown>();
    // The vacuous-far-label drop, per call (item 1409). See `undirectedHopWalk` for the full
    // argument; here it is worth more, because this walk tests PER EDGE rather than per far
    // vertex: a windowed profile of `MATCH (a:P)-[r:E]->(b:P) RETURN r.w` put `evalLabelExpr` at
    // 29.2%, `matchesLabel` 7.9% and `get labels` 7.3% — **44.4% on a label that rejects nothing**.
    const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

    if (valuesFn !== undefined) {
      return relBoundHopValues(graph, params, {
        startLabel,
        typeName,
        out,
        farVar,
        relVar,
        fl,
        fn: valuesFn,
      });
    }

    for (const v of candidateVertexSource(graph, startLabel)) {
      const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

      if (bucket === undefined) {
        continue;
      }

      // REJECTED, WITH ITS NUMBERS (item 1522): skipping the far resolve and the `binding.set`
      // when the far end is ANONYMOUS and unlabelled. `farVar` is `node.variable ?? ANON_FAR_VAR`,
      // NUL-prefixed and unspellable by the parser, so for `-[r:E]->()` nothing can read the far
      // binding — item 803's "the binding is never read, so writing it is dead work", which
      // `shortcuts.ts` applies at two sites. The `RETURN *` hazard was cleared first by MEASUREMENT
      // (`mapToRow` copies every binding with no NUL filter, but star runs 780.6 ns/row against
      // this walk's 236.4, so it is on the general path and cannot reach here).
      //
      // The guard works and does not pay. 1,000,000 edges at FANOUT=5, three processes per arm,
      // alternated, medians — and both spellings are THIS walk, so neither is an unrelated row:
      //
      //             RETURN r          RETURN r.w
      //   PRE        236.4 ns/row      346.2 ns/row
      //   one loop   209.5  (1.13x)    402.0  (-16%)
      //   two loops  228.4  (1.03x)    395.5  (-14%)
      //
      // The REGRESSION is robust to the implementation and the GAIN is not: hoisting the test into
      // two separately-selected loops removed the branch from the skipping body, lost most of the
      // win, and kept the loss. `RETURN r.w` is at least as common a shape as `RETURN r`, so the
      // trade is negative either way.
      //
      // This is `pull`'s toll in a new place (`pull-alignment-is-load-bearing`, items 1413-1466): a
      // memory-bound loop charges more for an added test than the skipped work returns. The ~65% of
      // `RETURN r.w` that is `propOf` + `get properties` is the reason it is this sensitive, and
      // item 1392 already closed that read as a cold-object dereference with no lever in it.
      //
      // AND THE OTHER CURE — giving this shape the FAR-DRIVEN route — IS STRUCTURALLY
      // UNREACHABLE (item 1523). The gap is bigger than item 1521 measured: one property per row,
      // far-driven against start-driven, is `RETURN x.k` 132.0 ns/row against `RETURN r.w` 339.2,
      // **2.57x**, so the ROUTE dominates rather than the thing being read. But `farDrivenHopWalk`
      // is fast for a reason that excludes an edge: it takes `n = unionCount(buckets)` from bucket
      // SIZES, calls `projectRow` ONCE per far vertex, and pushes the template plus `n - 1` spread
      // copies — it never iterates the edges at all, which is why a far-side property read is
      // nearly free (`RETURN x` 129.5 against `RETURN x.k` 132.0, a 2.5 ns difference amortized
      // over the degree).
      //
      // A projection that reads `r` needs a DISTINCT edge in each of those `n` rows, so the
      // template-and-copy collapses and the walk must iterate the bucket — which is exactly the
      // work this start-driven walk already does. The two routes are not two implementations of one
      // traversal; the fast one answers a question that does not mention the edge.
      //
      // So the 1.86x (`RETURN r` against `RETURN x`) and the 2.57x (`RETURN r.w` against
      // `RETURN x.k`) are both EXPLAINED and both without a cure on either route: trimming this
      // walk is refuted above, and fusing into the other one is impossible by construction.
      for (const edge of bucket) {
        const far: Vertex = out ? edge.to : edge.from;

        if (fl !== undefined && !matchesLabel(far, fl)) {
          continue;
        }

        binding.set(farVar, far);
        binding.set(relVar, edge);
        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};
