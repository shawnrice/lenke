/**
 * Item 3497: `MATCH (a[:L]) OPTIONAL MATCH (a)-[:T]->(b[:F]) RETURN b.k, sum|count|avg(a.p)` — a FAR-keyed grouping of
 * a START value over an optional hop. Census B2 `… RETURN b.k AS k, sum(a.n) AS s` took the general path (358-365 ms at
 * 200,000 nodes / fanout 8, 7.8M objects); its plain-hop twin reads 46 and the far-keyed `count(*)` 80
 * (`detectOptionalGroupedHopCount`, item 2124).
 *
 * THE SAME ROWS AS THAT RUNG'S FAR-KEYED WALK: each qualifying edge (`edgesOfTypes`, the far label tested per edge)
 * lands in the group its far end's key names, and an anchor with NO qualifying edge contributes ONE row to the NULL
 * group (`b` is null, so `b.k` is). A far vertex whose key is null merges with that group, keyed exactly as `Groups`
 * keys it there. Every row carries its anchor's `a.p`: `sum` adds the numbers, skipping null / absent; `count` counts
 * the non-null values (a string counts); `avg` is the sum over that count, null at 0. A non-number under `sum` / `avg`
 * DECLINES (`undefined`) so the general path raises it: every anchor yields at least one row, so it always would.
 *
 * Rows come in first-seen group order (an unordered result is a multiset); columns in the written item order. Float
 * sums add in the general path's own walk order.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, LabelExpr } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import type { CClause, Params, Row } from '../core.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { columnName, valueKey } from '../rows.js';

const FOLDS: ReadonlySet<string> = new Set(['sum', 'count', 'avg']);

type Bucket = { key: unknown; sum: number; count: number };

/** `Groups`' keying (`optional-hop.ts`): a primitive by value (SameValueZero), anything else by `valueKey`. */
const bucketOf = (
  byValue: Map<unknown, Bucket>,
  byKey: Map<string, Bucket>,
  order: Bucket[],
  key: unknown,
): Bucket => {
  const primitive = key === null || typeof key !== 'object';
  const seen = primitive ? byValue.get(key) : byKey.get(valueKey(key));

  if (seen !== undefined) {
    return seen;
  }

  const bucket = { key, sum: 0, count: 0 };

  order.push(bucket);

  if (primitive) {
    byValue.set(key, bucket);
  } else {
    byKey.set(valueKey(key), bucket);
  }

  return bucket;
};

/** The two items: a far-end property key and one fold of a start property, in either order; or `null`. */
const itemsOf = (
  ret: Extract<Clause, { kind: 'return' }>,
  a: string,
  b: string,
): {
  keyAt: number;
  keyProp: string;
  fold: string;
  valueProp: string;
  columns: [string, string];
} | null => {
  const proj = ret.projection;

  if (
    proj.star ||
    proj.distinct ||
    proj.groupBy !== undefined ||
    proj.having !== undefined ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    (proj.orderBy?.length ?? 0) > 0 ||
    proj.items.length !== 2
  ) {
    return null;
  }

  const keyAt = proj.items.findIndex((it) => it.expr.kind === 'prop' && it.expr.variable === b);
  const key: Expr | undefined = proj.items[keyAt]?.expr;
  const agg: Expr | undefined = proj.items[1 - keyAt]?.expr;
  const arg = agg?.kind === 'func' ? agg.args[0] : undefined;

  if (
    key?.kind !== 'prop' ||
    agg?.kind !== 'func' ||
    !FOLDS.has(agg.name) ||
    agg.distinct ||
    agg.args.length !== 1 ||
    arg?.kind !== 'prop' ||
    arg.variable !== a
  ) {
    return null;
  }

  const [i0, i1] = proj.items;

  return {
    keyAt,
    keyProp: key.key,
    fold: agg.name,
    valueProp: arg.key,
    columns: [i0.alias ?? columnName(i0.expr), i1.alias ?? columnName(i1.expr)],
  };
};

/** A bare `(a[:L])` first clause and a bare optional one-hop `(a)-[:T]->(b[:F])`: the walk's parts, or `null`. */
const shapeOf = (
  m: Clause,
  om: Clause,
): {
  a: string;
  b: string;
  label: string | undefined;
  out: boolean;
  types: string[] | undefined;
  far: LabelExpr | undefined;
} | null => {
  if (
    m.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1 ||
    om.kind !== 'match' ||
    !om.optional ||
    om.where !== undefined ||
    om.patterns.length !== 1
  ) {
    return null;
  }

  const [anchor] = m.patterns;
  const [hop] = om.patterns;
  const a = anchor.start.variable;
  const [seg] = hop.segments;
  const b = seg?.node.variable;
  const { label } = anchor.start;

  if (
    anchor.segments.length !== 0 ||
    anchor.pathVar !== undefined ||
    a === undefined ||
    !plainNode(anchor.start) ||
    (label !== undefined && label.kind !== 'label') ||
    hop.pathVar !== undefined ||
    hop.segments.length !== 1 ||
    hop.start.variable !== a ||
    hop.start.label !== undefined ||
    !plainNode(hop.start) ||
    !plainRel(seg.rel) ||
    seg.rel.variable !== undefined ||
    seg.rel.direction === 'both' ||
    !plainNode(seg.node) ||
    b === undefined ||
    b === a
  ) {
    return null;
  }

  const types = relTypeNames(seg.rel.label);

  return types === null
    ? null
    : { a, b, label: label?.name, out: seg.rel.direction === 'out', types, far: seg.node.label };
};

export const detectOptionalFarStartFold = (
  clauses: readonly Clause[],
  _compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  if (clauses.length !== 3 || clauses[2].kind !== 'return') {
    return null;
  }

  const shape = shapeOf(clauses[0], clauses[1]);
  const items = shape === null ? null : itemsOf(clauses[2], shape.a, shape.b);

  if (shape === null || items === null) {
    return null;
  }

  const { label, out, types, far } = shape;
  const { keyAt, keyProp, fold, valueProp, columns } = items;
  const counts = fold === 'count';

  return (graph) => {
    const vertices: Iterable<Vertex> =
      label === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(label) ?? []);
    const byValue = new Map<unknown, Bucket>();
    const byKey = new Map<string, Bucket>();
    const order: Bucket[] = [];

    for (const vertex of vertices) {
      const x = vertex.properties[valueProp];
      const present = x === undefined || x === null ? 0 : 1;

      if (!counts && present === 1 && typeof x !== 'number') {
        return undefined;
      }

      const value = present === 1 && !counts ? (x as number) : 0;
      let matched = false;

      for (const edge of edgesOfTypes(out ? vertex.adjFrom : vertex.adjTo, types)) {
        const other = out ? edge.to : edge.from;

        if (far !== undefined && !matchesLabel(other, far)) {
          continue;
        }

        matched = true;

        const bucket = bucketOf(byValue, byKey, order, other.properties[keyProp] ?? null);

        bucket.sum += value;
        bucket.count += present;
      }

      if (!matched) {
        const bucket = bucketOf(byValue, byKey, order, null);

        bucket.sum += value;
        bucket.count += present;
      }
    }

    const resultOf = (sum: number, count: number): number | null => {
      if (fold === 'avg') {
        return count === 0 ? null : sum / count;
      }

      return counts ? count : sum;
    };

    return order.map(({ key, sum, count }) => {
      const result = resultOf(sum, count);
      const cells: [unknown, unknown] = keyAt === 0 ? [key, result] : [result, key];

      return { [columns[0]]: cells[0], [columns[1]]: cells[1] };
    });
  };
};
