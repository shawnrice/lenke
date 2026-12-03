/**
 * Item 2996: `V()[.hasLabel(L)].outE(T)|inE(T).groupCount().by('<k>')` — an EDGE-property histogram — tallied straight
 * off each start's adjacency bucket for the ONE type, in the generic walk's own order (starts in candidate order, each
 * start's bucket in insertion order), so first-seen key order is the generic pipeline's. Each edge is one `[key, 1]`
 * pair for `tallyWeightedGroupCount`, which applies the general rules (an absent key drops, `groupKey` equality, the
 * original key in the output). The generic pipeline built a traverser per edge (34 ms for 200,000 edges).
 *
 * ONE named type only: a per-type bucket holds each of that type's edges once, a two-type edge included. Declined: a
 * `bothE` (an edge meets each fitting end), a side-effect `groupCount('x')`, a non-key `by`, and any step after.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../ast.js';
import { tallyWeightedGroupCount } from './projection.js';
import { NO_VALUE } from './runtime.js';
import { bare, headOf } from './walk-count-reduce.js';

export const edgeKeyGroupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || steps.length !== head.next + 2) {
    return undefined;
  }

  const hop = steps[head.next];
  const group = steps[head.next + 1];
  const [by] = group.kind === 'groupCount' ? (group.bys ?? []) : [];

  if (
    (hop.kind !== 'outE' && hop.kind !== 'inE') ||
    !bare(hop, ['labels']) ||
    hop.labels.length !== 1 ||
    group.kind !== 'groupCount' ||
    !bare(group, ['bys']) ||
    group.bys?.length !== 1 ||
    by?.kind !== 'key' ||
    by.direction !== undefined
  ) {
    return undefined;
  }

  const [type] = hop.labels;
  const { key } = by;
  const out = hop.kind === 'outE';
  const starts: Iterable<Vertex> =
    head.label === undefined ? graph.vertices : (graph.verticesByLabel.get(head.label) ?? []);

  const pairs = function* (): Iterable<readonly [unknown, number]> {
    for (const v of starts) {
      for (const edge of (out ? v.adjFrom : v.adjTo)?.get(type) ?? []) {
        const bag = edge.properties;

        yield [Object.hasOwn(bag, key) ? bag[key] : NO_VALUE, 1];
      }
    }
  };

  return [tallyWeightedGroupCount(pairs())];
};
