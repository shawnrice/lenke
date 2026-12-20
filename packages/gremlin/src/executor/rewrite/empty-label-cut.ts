import type { Graph } from '@lenke/core';

import type { Step } from '../../ast.js';

/**
 * A `hasLabel` that NO element in the graph carries empties the stream at that point, whatever
 * produced the stream. When everything before it is a pure traversal (hops and filters that cannot
 * fault, mutate or observe a path), the steps between the source and that label do no observable
 * work, so the plan is the source, the empty label, and the rest: `V().out(E).hasLabel(R).values(k)`
 * becomes `V().hasLabel(R).values(k)`. A LEADING empty label is already free on every route (each
 * seeds from the label bucket), so this hands the far-side spelling to those routes (item 3732).
 *
 * Measured at 200,000 vertices, 400,000 `E` edges, `R` on nobody, before -> after:
 *
 *     V().out(E).hasLabel(R).count()            5.4 ms  -> floor
 *     V().both(E).hasLabel(R).count()          11.3     -> floor
 *     V().out(E).hasLabel(R).values(n)         70.2     -> floor
 *     V().out(E).hasLabel(R).dedup().count()   46.0     -> floor
 *
 * The complement of `dropVacuousLabels` (a label EVERY element carries), and graph-dependent the
 * same way, so it runs per call beside it and is never memoized on the plan (`effective-plan-cache`
 * says why: the graph's counters advance on a microtask, so a cached verdict goes stale).
 *
 * A pure prefix only. A step that can mutate (`property`, `drop`, `addE`), observe (`sideEffect`,
 * `aggregate`, `store`, `path`, an `as` something reads) or fault must still run on every element
 * the walk reaches, so any step outside the list below stops the scan and the plan is kept whole.
 * A hop is admitted only on the frontier type it needs, so the type faults the hop kinds carry in
 * `MAY_FAULT_KINDS` cannot arise in the prefix (the source fixes the first frontier).
 *
 * Returns the new step list, or `undefined` when nothing is cut.
 */
export const emptyLabelCut = (
  steps: readonly Step[],
  graph: Graph,
): readonly Step[] | undefined => {
  const source = steps[0]?.kind;
  let vertex: boolean;

  if (source === 'V') {
    vertex = true;
  } else if (source === 'E') {
    vertex = false;
  } else {
    return undefined;
  }

  for (let i = 1; i < steps.length; i += 1) {
    const step = steps[i];

    switch (step.kind) {
      case 'out':
      case 'in':
      case 'both':
        if (!vertex) {
          return undefined;
        }

        break;
      case 'outE':
      case 'inE':
      case 'bothE':
        if (!vertex) {
          return undefined;
        }

        vertex = false;
        break;
      case 'outV':
      case 'inV':
      case 'bothV':
      case 'otherV':
        if (vertex) {
          return undefined;
        }

        vertex = true;
        break;
      case 'has':
      case 'hasId':
      case 'hasKey':
      case 'hasNot':
        break;
      // NOT `identity`, though it is as pure as these: this suite's oracle idiom forces the general
      // route with an `identity()` no rung absorbs (item 930), and a pass that saw through it would
      // turn those oracles into comparisons of one route with itself.
      case 'hasLabel':
      case 'hasLabelAnd': {
        const byLabel = vertex ? graph.verticesByLabel : graph.edgesByLabel;
        // `hasLabel` is ANY of its labels; `hasLabelAnd` is ONE label AND a property test.
        const labels = step.kind === 'hasLabel' ? step.labels : [step.label];
        const empty = labels.every((l) => (byLabel.get(l)?.size ?? 0) === 0);

        if (!empty) {
          break;
        }

        // Already leading: nothing to cut.
        if (i === 1) {
          return undefined;
        }

        return [vertex ? { kind: 'V' } : { kind: 'E' }, ...steps.slice(i)];
      }
      default:
        return undefined;
    }
  }

  return undefined;
};
