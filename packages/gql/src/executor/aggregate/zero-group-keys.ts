/**
 * A merged `-0` / `0` group key is ALWAYS `+0` (owner ruling 2026-12-09, item 3698).
 *
 * `-0` and `0` are equal keys, so a grouping or `DISTINCT` merges them into one group, labelled until now with
 * whichever the walk met FIRST. Walk order is unspecified and differs between routes, so the same query could print
 * `-0` on one route and `0` on another, and the native engine (whose JSON output cannot carry `-0`) always printed
 * `0`. The owner chose the canonical `0`: the same bits on every route and in both engines.
 *
 * Applied where grouped rows LEAVE the engine, not at each of the many grouping rungs: the fast-path ladder's output
 * (every rung, and the rung-answered `WITH` prefix) and the general projection (`WITH` and `RETURN`). Only a
 * grouping (`aggregating`) or `DISTINCT` projection is touched, only its KEY columns (every column under `DISTINCT`;
 * the non-aggregate items under a grouping), and only a top-level `-0`: one `Object.is` per group key, never per
 * input row. A non-grouped `RETURN n.k` keeps its `-0`, which is a stored value.
 */
import type { Binding, CProjection, Row } from '../core.js';

const keyColumns = new WeakMap<CProjection, readonly string[]>();

/** The projection's group-key column names, or `undefined` when it neither groups nor dedupes. */
const groupKeyColumns = (proj: CProjection): readonly string[] | undefined => {
  if (!proj.aggregating && !proj.distinct) {
    return undefined;
  }

  let names = keyColumns.get(proj);

  if (names === undefined) {
    names = proj.items.filter((item) => proj.distinct || !item.isAgg).map((item) => item.name);
    keyColumns.set(proj, names);
  }

  return names;
};

/** Rows: each group-key column holding `-0` becomes `0`, in place. `*` projections are not keyed by name, so a
 * `RETURN DISTINCT *` row is normalized over all of its own columns. */
export const zeroGroupKeyRows = (proj: CProjection | undefined, rows: Row[]): Row[] => {
  const names = proj === undefined ? undefined : groupKeyColumns(proj);

  if (names === undefined || proj === undefined) {
    return rows;
  }

  for (const row of rows) {
    const cols = proj.star ? Object.keys(row) : names;

    for (const name of cols) {
      if (Object.is(row[name], -0)) {
        row[name] = 0;
      }
    }
  }

  return rows;
};

/** The copy of `b` with its `-0` group keys made `+0`, or `b` itself when it has none (the common case). A binding is
 * read-only and may be shared, so it is never written in place. */
const zeroed = (b: Binding, cols: readonly string[]): Binding => {
  let out: Map<string, unknown> | undefined;

  for (const name of cols) {
    if (Object.is(b.get(name), -0)) {
      out ??= new Map(b);
      out.set(name, 0);
    }
  }

  return out ?? b;
};

/**
 * Bindings: the same rule over a projection's output `Binding`s (the general `WITH` / `RETURN` path). An ARRAY (what a
 * grouping builds) is rewritten in place, so a query with many groups pays one `Object.is` per key and no iterator
 * result per group; any other iterable is wrapped.
 */
export const zeroGroupKeyBindings = (
  proj: CProjection,
  bindings: Iterable<Binding>,
): Iterable<Binding> => {
  const names = groupKeyColumns(proj) ?? [];

  if (Array.isArray(bindings)) {
    const arr = bindings as Binding[];

    for (let i = 0; i < arr.length; i += 1) {
      arr[i] = zeroed(arr[i], proj.star ? [...arr[i].keys()] : names);
    }

    return arr;
  }

  return (function* () {
    for (const b of bindings) {
      yield zeroed(b, proj.star ? [...b.keys()] : names);
    }
  })();
};

/** Whether `applyProjection`'s output needs the pass at all. */
export const groupsOrDedupes = (proj: CProjection): boolean => proj.aggregating || proj.distinct;
