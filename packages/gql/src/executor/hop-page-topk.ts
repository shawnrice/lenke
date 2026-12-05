/**
 * Item 3307: a one-hop `RETURN <items> ORDER BY <items> [SKIP s] LIMIT k` where EVERY projected item is a sort key, as a
 * STREAMING top-k: each edge's item values go into one reused buffer and are compared against the window's worst, and a
 * row is allocated only when it enters the window. `hopProjection`'s ordered walk built a keyed row for every edge
 * (~800k at 200,000 vertices / fanout 8) before `boundedTopRows` kept k of them: `RETURN a.k AS x, b.n AS y ORDER BY x
 * DESC, y LIMIT 5` read 122-185 ms and `RETURN a.s || '-' || b.s AS p ORDER BY p LIMIT 3` 267.
 *
 * THE ORDER IS `boundedTopRows`'s: `compareSort` per sort column with its direction and nulls placement, ties broken by
 * ARRIVAL. And because every projected column is a sort key, two rows that tie on every key are IDENTICAL rows, so which
 * of them a window keeps is unobservable — the condition that lets this rung's walk order differ from the general path's.
 * Every item is evaluated for every edge (as the general path's projection does), so a faulting item raises here too.
 * The rung is separate from `hopProjection`'s walk on purpose: that walk's closure size is load-bearing (items 119, 141,
 * 159, 1033). The window is a sorted array, so `skip + limit` is capped at 256.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, PathPattern } from '../ast.js';
import { matchesLabel } from '../graph-queries.js';
import { edgesOfTypes, relTypeNames } from './adjacency.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, Params, Row } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import { plainNode, plainRel } from './hop-sides.js';
import { outputColumnSorts } from './ordered-rows.js';
import { compareSort } from './values.js';

const MAX_WINDOW = 256;

type Entry = { readonly vals: unknown[]; readonly seq: number };

/** One plain directed hop between two distinct named plain ends, the start label simple, no relationship variable. */
const plainHop = (pattern: PathPattern): boolean => {
  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;

  return (
    plainNode(start) &&
    plainNode(far) &&
    plainRel(rel) &&
    rel.variable === undefined &&
    (rel.direction === 'out' || rel.direction === 'in') &&
    start.variable !== far.variable &&
    (start.label === undefined || start.label.kind === 'label')
  );
};

export const detectHopPageTopK = (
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
    m.where !== undefined ||
    m.patterns.length !== 1 ||
    ret?.kind !== 'return'
  ) {
    return null;
  }

  const proj = shape.cret.projection;
  const [pattern] = m.patterns;

  if (
    proj.aggregating ||
    proj.distinct ||
    proj.star ||
    pattern.pathVar !== undefined ||
    pattern.segments.length !== 1
  ) {
    return null;
  }

  const names = proj.items.map((i) => i.name);
  const plan = outputColumnSorts(ret, names, true);

  if (
    plan === null ||
    plan === undefined ||
    plan.page !== undefined ||
    plan.limit === undefined ||
    plan.limit === 0 ||
    plan.skip + plan.limit > MAX_WINDOW ||
    // EVERY projected column is a sort key, so rows tied on every key are identical (the header's condition).
    !names.every((n) => plan.sorts.some((s) => s.col === n))
  ) {
    return null;
  }

  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;
  const types = relTypeNames(rel.label);

  if (
    !plainHop(pattern) ||
    types?.length !== 1 ||
    start.variable === undefined ||
    far.variable === undefined
  ) {
    return null;
  }

  const sortAt = plan.sorts.map((s) => ({ ...s, at: names.indexOf(s.col) }));
  const fns = proj.items.map((i) => i.fn);
  // Items reading only the START are evaluated once per start (item 3307's second half), and when the FIRST sort key is
  // one, a start whose value is strictly worse than a full window's worst cannot place a row and is skipped whole.
  const startOnly = ret.projection.items.map((i) => {
    const reads = freePredicateVars(i.expr);

    return [...reads].every((n) => n === start.variable);
  });
  const [first] = sortAt;

  // ONLY WHERE THE PRUNING APPLIES: the measured win is skipping whole starts. A page keyed first on a FAR (or both-end)
  // value walks every edge either way, and `hopProjection`'s level walk reads each far vertex once — so the rung
  // declines it (measured: a both-end concatenated key gained nothing, 245 against 268 ms; and two route tests pin the
  // far-keyed pages to the level walk).
  if (!startOnly[first.at]) {
    return null;
  }

  const cap = plan.skip + plan.limit;
  const { skip } = plan;
  const a = start.variable;
  const b = far.variable;
  const out = rel.direction === 'out';
  const name = start.label?.kind === 'label' ? start.label.name : undefined;
  const farLabel = far.label;
  const cmp = (x: readonly unknown[], y: readonly unknown[]): number => {
    for (const s of sortAt) {
      const c = compareSort(x[s.at], y[s.at], s.descending, s.nullsFirst);

      if (c !== 0) {
        return c;
      }
    }

    return 0;
  };

  return (graph: Graph, params: Params): Row[] => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const window: Entry[] = [];
    const buf: unknown[] = Array.from({ length: fns.length });
    let seq = 0;
    const starts: Iterable<Vertex> =
      name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(name) ?? []);

    for (const v of starts) {
      binding.set(a, v);

      for (let i = 0; i < fns.length; i += 1) {
        if (startOnly[i]) {
          buf[i] = fns[i](env);
        }
      }

      if (
        window.length === cap &&
        compareSort(
          buf[first.at],
          window[cap - 1].vals[first.at],
          first.descending,
          first.nullsFirst,
        ) > 0
      ) {
        continue;
      }

      for (const e of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
        const w = out ? e.to : e.from;

        if (farLabel !== undefined && !matchesLabel(w, farLabel)) {
          continue;
        }

        binding.set(b, w);

        for (let i = 0; i < fns.length; i += 1) {
          if (!startOnly[i]) {
            buf[i] = fns[i](env);
          }
        }

        seq += 1;

        // A full window keeps the candidate only when it is strictly better than the worst (a tie loses on arrival).
        if (window.length === cap && cmp(buf, window[cap - 1].vals) >= 0) {
          continue;
        }

        insert(window, { vals: [...buf], seq }, cmp);

        if (window.length > cap) {
          window.pop();
        }
      }
    }

    return window.slice(skip).map(({ vals }) => {
      const row: Row = {};

      for (let i = 0; i < names.length; i += 1) {
        row[names[i]] = vals[i];
      }

      return row;
    });
  };
};

/** Insert `entry` into the ascending `window` after every entry that compares <= it (so ties keep arrival order). */
const insert = (
  window: Entry[],
  entry: Entry,
  cmp: (x: readonly unknown[], y: readonly unknown[]) => number,
): void => {
  let lo = 0;
  let hi = window.length;

  while (lo < hi) {
    const mid = (lo + hi) >> 1;

    if (cmp(window[mid].vals, entry.vals) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  window.splice(lo, 0, entry);
};
