import type { Vertex } from '@lenke/core';

import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes } from '../adjacency.js';
import { hasPredicate, matchNode } from '../bindings.js';
import type { CNode, CompiledExpr, EvalEnv } from '../core.js';
import { asTruth } from '../scalars.js';

type HopShape = { readonly out: boolean; readonly types: string[] | undefined };

/**
 * `oneHopExists`'s last arm: a one-hop `EXISTS` whose far node carries a sub-`WHERE` or an inline predicate. Moved out
 * of core.ts (its line cap) at item 3651.
 *
 * Item 3651: for an UNBOUND far variable with no inline predicate (`EXISTS { (a)-[:E]->(b) WHERE b.n > $p }`),
 * `matchNode` copied the row's binding into a fresh `Map` and the arm built an env object, BOTH per EDGE. There, one
 * scratch copy and one env serve the whole row: the far variable is re-pointed per edge, and nothing retains either
 * past the synchronous `asTruth` read. The label test and the stop at the first TRUE are unchanged. An unbound variable
 * always passes `consistent`, and with no inline predicate `matchNode` does nothing else.
 */
export const whereHopExists = (
  env: EvalEnv,
  shape: HopShape,
  byType: NonNullable<Vertex['adjFrom']>,
  far: CNode,
  where: CompiledExpr | undefined,
): boolean => {
  const { binding, params, graph } = env;
  const farVar = far.variable;

  if (
    where !== undefined &&
    farVar !== undefined &&
    !hasPredicate(far.pred) &&
    !binding.has(farVar)
  ) {
    return scratchHopExists(env, shape, byType, far, farVar, where);
  }

  for (const e of edgesOfTypes(byType, shape.types)) {
    const landed = shape.out ? e.to : e.from;
    const bound = matchNode(binding, far, landed, params, graph);

    if (
      bound !== null &&
      (where === undefined || asTruth(where({ binding: bound, params, graph })) === true)
    ) {
      return true;
    }
  }

  return false;
};

const scratchHopExists = (
  env: EvalEnv,
  shape: HopShape,
  byType: NonNullable<Vertex['adjFrom']>,
  far: CNode,
  farVar: string,
  where: CompiledExpr,
): boolean => {
  const { label } = far;
  let scratch: Map<string, unknown> | undefined;
  let inner: EvalEnv | undefined;

  for (const e of edgesOfTypes(byType, shape.types)) {
    const landed = shape.out ? e.to : e.from;

    if (matchesLabel(landed, label)) {
      scratch ??= new Map(env.binding);
      inner ??= { binding: scratch, params: env.params, graph: env.graph };
      scratch.set(farVar, landed);

      if (asTruth(where(inner)) === true) {
        return true;
      }
    }
  }

  return false;
};
