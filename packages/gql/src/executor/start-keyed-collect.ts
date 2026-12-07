import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Projection } from '../ast.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, CompiledExpr, Params, Row } from './core.js';
import { compileExpr } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import type { RowsFn } from './hop-projection.js';
import { plainNode, plainRel } from './hop-sides.js';
import { objectKeyInterner } from './rows.js';

let startKeyedCollectRuns = 0;

/** How many times the start-keyed collect ran: a test's machine-independent evidence of the route (item 3546). */
export const startKeyedCollectRunsForTest = (): number => startKeyedCollectRuns;

type Hop = {
  readonly startVar: string;
  readonly farVar: string;
  readonly type: string;
  readonly out: boolean;
  readonly startLabel: string | undefined;
};

/** One directed, plain hop of one type from a plain (optionally labelled) start to a plain UNLABELLED far end. */
const hopOf = (m: Clause): Hop | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;
  const [segment] = pattern.segments;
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
  const { rel, node: far } = segment;
  const startVar = start.variable;
  const farVar = far.variable;

  if (
    !plainNode(start) ||
    !plainNode(far) ||
    !plainRel(rel) ||
    (segment.unitRest?.length ?? 0) !== 0 ||
    segment.hopFrom !== undefined ||
    segment.hopTo !== undefined ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    rel.label?.kind !== 'label' ||
    far.label !== undefined ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    startVar === undefined ||
    farVar === undefined ||
    startVar === farVar ||
    rel.variable === startVar ||
    rel.variable === farVar
  ) {
    return null;
  }

  return {
    startVar,
    farVar,
    type: rel.label.name,
    out: rel.direction === 'out',
    startLabel: start.label?.name,
  };
};

const windowless = (p: Projection): boolean =>
  !p.distinct &&
  !p.star &&
  p.groupBy === undefined &&
  p.having === undefined &&
  (p.orderBy?.length ?? 0) === 0 &&
  p.skip === undefined &&
  p.limit === undefined;

/** The key item (reading only the start) and one compiled argument per non-DISTINCT `collect` of the far end. */
const itemsOf = (
  items: Projection['items'],
  isAgg: readonly boolean[],
  hop: Hop,
): { keyAt: number; argFns: (CompiledExpr | undefined)[] } | null => {
  let keyAt = -1;
  const argFns: (CompiledExpr | undefined)[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const { expr } = items[i];

    if (expr.kind === 'func' && expr.name === 'collect') {
      const [arg] = expr.args;
      const reads = arg === undefined ? undefined : freePredicateVars(arg);

      if (Boolean(expr.distinct) || expr.star || reads?.size !== 1 || !reads.has(hop.farVar)) {
        return null;
      }

      argFns.push(compileExpr(arg));
      continue;
    }

    const reads = freePredicateVars(expr);

    if (keyAt !== -1 || isAgg[i] || reads.size !== 1 || !reads.has(hop.startVar)) {
      return null;
    }

    keyAt = i;
    argFns.push(undefined);
  }

  return keyAt === -1 || argFns.length < 2 ? null : { keyAt, argFns };
};

/**
 * Item 3546: `MATCH (a[:L])-[:T]->(b) RETURN <key reading only a>, collect(<expr reading only b>)…` (or `<-`), one
 * directed hop of one type, GROUPED by the start, from a walk over each start's typed adjacency. No rung took it: the
 * start-keyed fold (item 2928) works from per-vertex seed vectors and cannot build a list, and `groupedHopAggregate`
 * needs the argument to read the KEYED end. Census cA17 `MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, collect(b.n) AS f`
 * read 155 ms and 4.5M objects on the general path.
 *
 * THE ORDER. Item 2404 made a `collect` list's element order unspecified, but the cross-engine fuzzers still compare
 * lists positionally (`canonValue`), so this walk reproduces the general path's own order: the starts in their label
 * bucket's order (every vertex's order with no label), and each start's typed adjacency in insertion order. The far end
 * must be UNLABELLED, so the general path has no label to drive from instead. A `null` value is dropped, as
 * `collect` drops it; the argument is evaluated once per edge, as the general path evaluates it per row.
 *
 * Declined: a `WHERE`, inline properties, a far label, a quantifier, a type alternation, an undirected hop, a path
 * variable, a mode other than WALK / TRAIL (ACYCLIC and SIMPLE refuse a self-loop), DISTINCT, and any item but the
 * key and non-DISTINCT `collect`s.
 */
export const detectStartKeyedCollect = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const hop = hopOf(m);

  if (hop === null || !windowless(ret.projection)) {
    return null;
  }

  const picked = itemsOf(
    ret.projection.items,
    cret.projection.items.map((it) => it.isAgg),
    hop,
  );

  if (picked === null) {
    return null;
  }

  const { keyAt, argFns } = picked;
  const keyFn = compileExpr(ret.projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    startKeyedCollectRuns += 1;

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; lists: unknown[][] }>();
    const starts: Iterable<Vertex> =
      hop.startLabel === undefined
        ? graph.verticesById.values()
        : (graph.verticesByLabel.get(hop.startLabel) ?? []);

    for (const a of starts) {
      const bucket = (hop.out ? a.adjFrom : a.adjTo)?.get(hop.type);

      if (bucket === undefined || bucket.size === 0) {
        continue;
      }

      binding.set(hop.startVar, a);

      const key = keyFn(env);
      const id = groupId(key);
      let group = groups.get(id);

      if (group === undefined) {
        group = { key, lists: argFns.map(() => []) };
        groups.set(id, group);
      }

      const { lists } = group;

      for (const edge of bucket) {
        binding.set(hop.farVar, hop.out ? edge.to : edge.from);

        for (let i = 0; i < argFns.length; i += 1) {
          const fn = argFns[i];
          const value = fn === undefined ? undefined : fn(env);

          if (value !== null && value !== undefined) {
            lists[i].push(value);
          }
        }
      }
    }

    const rows: Row[] = [];

    for (const { key, lists } of groups.values()) {
      const row: Row = {};

      for (let i = 0; i < names.length; i += 1) {
        row[names[i]] = i === keyAt ? key : lists[i];
      }

      rows.push(row);
    }

    return rows;
  };
};
