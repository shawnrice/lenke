/**
 * Item 3090: `MATCH <plain chain with an UNDIRECTED segment> RETURN count(DISTINCT z)`, `z` the far node — the size
 * of the SET of vertices the chain reaches, by level-wise set expansion over the CSR tables. The level rungs decline
 * any `-[:T]-` segment (`levelOf` takes `out` / `in` only; a `both` level would touch 58 readers of `Level.forward`),
 * so this read 39,710 ms at two hops over 200,000 nodes / fanout 8 on the general path.
 *
 * WHY A SET IS EXACT WHERE A COUNT WOULD NOT BE. An undirected segment matches an edge in either orientation, and the
 * engine's fixed chains are WALKS: an edge may repeat (`(a)-[:E]-(b)-[:E]-(z)` over one edge `a-b` matches
 * `a-b-a`; item 2010's walk-count evidence), and an undirected SELF-LOOP matches ONCE. A count over "out table plus
 * in table" would count that self-loop twice; a SET reached through both tables adds its vertex once either way, and
 * `count(DISTINCT z)` counts the set. A node is never null, so no value is skipped.
 *
 * Admitted: one `MATCH`, not optional, no `WHERE`, one path with no path variable and the default `walk` selector, at
 * least one undirected segment (all-directed chains keep their rungs), one named edge type per segment and no edge
 * variable, plain nodes with at most one label name, every named node DISTINCT (a repeated variable constrains the
 * walk), and a `RETURN` of exactly `count(DISTINCT <far variable>)`.
 */
import type { Graph } from '@lenke/core';

import type { Clause, NodePattern } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { plainNode, plainRel } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';

export type Step = {
  readonly type: string;
  readonly direction: 'out' | 'in' | 'both';
  readonly label: string | undefined;
};

const singleLabel = (node: NodePattern): string | undefined | null => {
  const { label } = node;

  if (label === undefined) {
    return undefined;
  }

  return label.kind === 'label' ? label.name : null;
};

const stepsOf = (
  m: Clause,
  // Item 3441: `'any'` admits every plain chain, one hop and all-directed included (the reached set is exact for all).
  directed: boolean | 'any',
): { steps: Step[]; startLabel: string | undefined; far: string } | null => {
  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1 || m.where !== undefined) {
    return null;
  }

  const [pattern] = m.patterns;
  const startLabel = singleLabel(pattern.start);
  const names = new Set<string>();
  const steps: Step[] = [];

  if (
    pattern.segments.length === 0 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    !plainNode(pattern.start) ||
    startLabel === null
  ) {
    return null;
  }

  for (const node of [pattern.start, ...pattern.segments.map((s) => s.node)]) {
    if (node.variable !== undefined) {
      if (names.has(node.variable)) {
        return null;
      }

      names.add(node.variable);
    }
  }

  for (const { rel, node } of pattern.segments) {
    const label = singleLabel(node);

    if (
      !plainRel(rel) ||
      rel.variable !== undefined ||
      !plainNode(node) ||
      label === null ||
      rel.label?.kind !== 'label'
    ) {
      return null;
    }

    steps.push({ type: rel.label.name, direction: rel.direction, label });
  }

  const far = pattern.segments[pattern.segments.length - 1].node.variable;

  // Item 3329: the DIRECTED variant takes chains with no undirected segment, two segments or more (one hop keeps its own
  // distinct-end rung); the original takes the chains with one.
  const undirected = steps.some((s) => s.direction === 'both');

  if (far === undefined) {
    return null;
  }

  if (directed !== 'any' && (directed ? undirected || steps.length < 2 : !undirected)) {
    return null;
  }

  return { steps, startLabel, far };
};

/** Item 3441: any plain chain's steps, start label and far variable (`stepsOf` without the direction gate). */
export const chainStepsOf = (
  m: Clause,
): { steps: Step[]; startLabel: string | undefined; far: string } | null => stepsOf(m, 'any');

/** The far level's reached SET as a 0/1 mask over the CSR vertex order (item 3441 reads it; `reachedSetSize` counts it). */
export const reachedSet = (
  graph: Graph,
  steps: readonly Step[],
  startLabel: string | undefined,
): Uint8Array => {
  const { order } = csrFor(graph, false, [steps[0].type]);
  const n = order.length;
  let frontier = new Uint8Array(n);

  for (let v = 0; v < n; v += 1) {
    frontier[v] = startLabel === undefined || order[v].labelSet.has(startLabel) ? 1 : 0;
  }

  for (const { type, direction, label } of steps) {
    const next = new Uint8Array(n);
    // An `out` hop reads OUT-neighbours (`inward = false`), an `in` hop IN-neighbours, `both` either.
    const tables =
      direction === 'both'
        ? [csrFor(graph, false, [type]), csrFor(graph, true, [type])]
        : [csrFor(graph, direction === 'in', [type])];

    for (const { off, nbr } of tables) {
      for (let v = 0; v < n; v += 1) {
        if (frontier[v] === 1) {
          for (let i = off[v]; i < off[v + 1]; i += 1) {
            next[nbr[i]] = 1;
          }
        }
      }
    }

    if (label !== undefined) {
      for (let v = 0; v < n; v += 1) {
        if (next[v] === 1 && !order[v].labelSet.has(label)) {
          next[v] = 0;
        }
      }
    }

    frontier = next;
  }

  return frontier;
};

const reachedSetSize = (
  graph: Graph,
  steps: readonly Step[],
  startLabel: string | undefined,
): number => {
  const frontier = reachedSet(graph, steps, startLabel);
  const n = frontier.length;
  let size = 0;

  for (let v = 0; v < n; v += 1) {
    size += frontier[v];
  }

  return size;
};

export const detectUndirectedDistinctCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  directed = false,
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = stepsOf(m, directed);
  const [item] = ret.projection.items;
  const agg = item?.expr;

  if (
    shape === null ||
    ret.projection.items.length !== 1 ||
    !cret.projection.aggregating ||
    (ret.projection.orderBy?.length ?? 0) > 0 ||
    ret.projection.groupBy !== undefined ||
    agg?.kind !== 'func' ||
    agg.name !== 'count' ||
    !agg.distinct ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const [arg] = agg.args;

  if (arg.kind !== 'var' || arg.name !== shape.far) {
    return null;
  }

  const outName = cret.projection.items[0].name;
  const { steps, startLabel } = shape;

  return (graph) => [{ [outName]: reachedSetSize(graph, steps, startLabel) }];
};

/**
 * Item 3329: a DIRECTED chain's `count(DISTINCT z)` (two segments or more) by the same reached-set expansion, placed at
 * the FRONT of the `chainFoldLevels` slot: that fold answered it by carrying per-vertex walk WEIGHTS to the far level and
 * counting the non-zero entries (`MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN count(DISTINCT c)` 65-69 ms). A set only needs a
 * mark per vertex; the count is the same, because a far vertex has a non-zero walk weight exactly when it is reached.
 */
export const detectDirectedChainDistinctCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => detectUndirectedDistinctCount(clauses, compiled, true);
