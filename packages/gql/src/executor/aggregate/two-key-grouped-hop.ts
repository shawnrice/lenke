/**
 * Item 3304: `MATCH (a[:L])-[:T]->(b[:M]) RETURN <a.p>, <b.q>, <aggregates over a or b…>` (any item order) — a grouping
 * on one key from EACH end, which every grouped-hop rung refuses (they take one key) — as one walk: the start's key read
 * once, each passing edge's far key read once, the row stepped into a two-level `Map` group with the engine's own
 * accumulators (`groupedAccs`, item 3286's `stepAccs`). `MATCH (a:Q)-[:E]->(b) RETURN a.k, b.k, avg(b.n)` read 476 ms
 * at 200,000 vertices / fanout 8 (5239 groups).
 *
 * GROUP EQUALITY IS NOT RE-DERIVED: a key that is not a plain primitive — an object, a list, a temporal — or that is
 * `NaN` or `-0` (whose grouping representative is item 3162's open note) makes the whole run DECLINE to the general
 * path (the `chainStarCount` slot takes `undefined`). On strings, booleans, null and finite non-negative-zero numbers a
 * `Map` and the general grouping agree. `collect` is refused (its element order), and an aggregate must read one end.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import { twoClauseReturn } from '../clause-shape.js';
import { aggregateOverValues, compilePredicate } from '../core.js';
import type { CClause, Params, Row } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { predicateCannotRaise } from '../predicate-raise.js';
import { inlineHolds, predFor, type InlinePred } from '../routes/inline-gate.js';
import { groupedAccs, hopSeek, refsOnlyVar } from '../shortcuts.js';
import { propOf } from '../values.js';
import { accInit, stepAccs, type Acc } from './edge-filtered-grouped-count.js';

const DECLINE = Symbol('decline');

/** A key safe to group in a `Map`, or DECLINE. A missing property groups as null, as the general path's does. */
const plainKey = (x: unknown): unknown => {
  const v = x ?? null;

  if (v === null || typeof v === 'string' || typeof v === 'boolean') {
    return v;
  }

  return typeof v === 'number' && !Number.isNaN(v) && !Object.is(v, -0) ? v : DECLINE;
};

/** No star, DISTINCT, GROUP BY, HAVING, sort or page. */
const plainProjection = (rp: Extract<Clause, { kind: 'return' }>['projection']): boolean =>
  !rp.star &&
  !rp.distinct &&
  rp.groupBy === undefined &&
  rp.having === undefined &&
  (rp.orderBy?.length ?? 0) === 0 &&
  rp.skip === undefined &&
  rp.limit === undefined;

type Slot = { readonly x: unknown; readonly y: unknown; n: number; readonly state: unknown[] };

/** Item 3427: a WHERE as a LIFTED start gate — `undefined` for none, `null` when it reads more than the start or can raise. */
const startGateOf = (where: Expr | undefined, a: string): InlinePred | undefined | null => {
  if (where === undefined) {
    return undefined;
  }

  return [...freePredicateVars(where)].every((n) => n === a) && predicateCannotRaise(where)
    ? predFor(compilePredicate(undefined, where, a), a, true)
    : null;
};

export const detectTwoKeyGroupedHop = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const shape = twoClauseReturn(clauses, compiled);
  const m = shape?.first;
  const [, ret] = clauses;

  if (
    shape === null ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret?.kind !== 'return'
  ) {
    return null;
  }

  const proj = shape.cret.projection;
  const rp = ret.projection;
  const [pattern] = m.patterns;

  // AT LEAST ONE AGGREGATE (items >= 3: two keys and an aggregate). `groupedAccs` accepts a lone key, and
  // `RETURN a.n, b.n` is a PROJECTION, not a grouping — item 3286's lesson, re-learned here when five suite tests caught
  // this rung collapsing duplicate rows.
  if (
    !plainProjection(rp) ||
    rp.items.length < 3 ||
    pattern.pathVar !== undefined ||
    pattern.segments.length !== 1
  ) {
    return null;
  }

  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;
  const types = relTypeNames(rel.label);
  const a = start.variable;
  const b = far.variable;

  if (
    !plainNode(start) ||
    !plainNode(far) ||
    !plainRel(rel) ||
    rel.variable !== undefined ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    types?.length !== 1 ||
    a === undefined ||
    b === undefined ||
    a === b ||
    (start.label !== undefined && start.label.kind !== 'label')
  ) {
    return null;
  }

  // The FAR key: the one non-aggregate item reading `b`. The rest (one start key + aggregates) is `groupedAccs`'s shape.
  const farAt = rp.items.findIndex((i) => i.expr.kind === 'prop' && i.expr.variable === b);

  if (farAt < 0) {
    return null;
  }

  const farExpr = rp.items[farAt].expr as Extract<Expr, { kind: 'prop' }>;
  const rest = rp.items.filter((_, i) => i !== farAt);
  const restCompiled = proj.items.filter((_, i) => i !== farAt);
  const picked = groupedAccs(rest, restCompiled, a, true);

  if (
    picked === null ||
    picked.accs.some(
      (acc) =>
        acc.kind !== 'rows' &&
        ((!refsOnlyVar(acc.argExpr, a) && !refsOnlyVar(acc.argExpr, b)) ||
          (acc.kind === 'values' && acc.name.startsWith('collect'))),
    )
  ) {
    return null;
  }

  // Item 3427: a WHERE reading only the START that cannot raise, LIFTED and tested once per start; a start an INDEX can
  // seek declines at run time to the general path (item 3415's rule).
  const gate = startGateOf(m.where, a);

  if (gate === null) {
    return null;
  }

  const cstart = shape.cfirst.kind === 'match' ? shape.cfirst.patterns[0]?.start : undefined;
  const { accs, keyExpr } = picked;
  const keyAt = rest.findIndex((i) => i.expr === keyExpr);
  const names = proj.items.map((i) => i.name);
  const out = rel.direction === 'out';
  const name = start.label?.name;
  const farLabel = far.label;
  const countOnly = accs.every((acc) => acc.kind === 'rows');

  return (graph: Graph, params: Params): Row[] | undefined => {
    const byX = new Map<unknown, Map<unknown, Slot>>();
    const slots: Slot[] = [];
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const starts: Iterable<Vertex> =
      name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(name) ?? []);

    if (gate !== undefined && hopSeek(graph, cstart, start.label, env) !== undefined) {
      return undefined;
    }

    for (const v of starts) {
      if (gate !== undefined && !inlineHolds(gate, v, binding, params, graph)) {
        continue;
      }

      const x = plainKey(propOf(v, keyExpr.key));

      if (x === DECLINE) {
        return undefined;
      }

      binding.set(a, v);

      // Item 3428: `x` is this START's, so its per-`y` map is resolved once per start (lazily, at the first passing
      // edge, so a start with none still makes no entry), not once per edge.
      let byY: Map<unknown, Slot> | undefined;

      for (const e of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
        const w = out ? e.to : e.from;

        if (farLabel !== undefined && !matchesLabel(w, farLabel)) {
          continue;
        }

        const y = plainKey(propOf(w, farExpr.key));

        if (y === DECLINE) {
          return undefined;
        }

        if (byY === undefined) {
          byY = byX.get(x);

          if (byY === undefined) {
            byY = new Map();
            byX.set(x, byY);
          }
        }

        let slot = byY.get(y);

        if (slot === undefined) {
          slot = { x, y, n: 0, state: accs.map(accInit) };
          byY.set(y, slot);
          slots.push(slot);
        }

        slot.n += 1;

        // Item 3428: only `count(*)` tallies (`rows`) need no binding and no step.
        if (!countOnly) {
          binding.set(b, w);
          stepAccs(accs, slot.state, env);
        }
      }
    }

    return slots.map((slot) => rowOf(slot, accs, keyAt, farAt, names));
  };
};

/** One output row in the PROJECTION's column order: the far key at `farAt`, the rest through `accs`. */
const rowOf = (
  slot: Slot,
  accs: readonly Acc[],
  keyAt: number,
  farAt: number,
  names: readonly string[],
): Row => {
  const row: Row = {};

  for (let i = 0, r = 0; i < names.length; i += 1) {
    if (i === farAt) {
      row[names[i]] = slot.y;
      continue;
    }

    const acc = accs[r];

    if (r === keyAt) {
      row[names[i]] = slot.x;
    } else if (acc.kind === 'rows') {
      row[names[i]] = slot.n;
    } else if (acc.kind === 'values') {
      row[names[i]] = aggregateOverValues(acc.name, slot.state[r] as unknown[], acc.frac);
    } else {
      row[names[i]] = acc.fold.finish(slot.state[r]);
    }

    r += 1;
  }

  return row;
};
