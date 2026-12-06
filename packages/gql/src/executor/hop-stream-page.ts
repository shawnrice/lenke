/**
 * Item 3406: a one-hop `RETURN <items> ORDER BY <keys> [SKIP s] LIMIT k` over a GATED start (a node `WHERE`, or a clause
 * `WHERE` reading the start) as a STREAMING top-k: each edge's sort keys go into one reused buffer and are compared
 * against the window's worst, and only the window's survivors carry their two endpoints to the re-projection.
 *
 * WHERE THIS SITS. Item 3105's level page (`hop1-level-page.ts`) declines a gated start (`gatedStart`: the level walk is
 * O(|V| + |E|) whatever the start admits), and item 3307's page (`hop-page-topk.ts`) takes only a page keyed FIRST on the
 * start, over plain nodes. The rest fell to `hopProjection`'s deferred arm (item 1063), which builds a keyed row per
 * EDGE and ranks them after: census P5 `MATCH (a:Q WHERE a.k < 50)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 5` read
 * 57-59 ms against a hand-rolled fused loop's 21-26 (200,000 vertices / fanout 8, same five rows).
 *
 * ITEM 2210'S REFUTATION DOES NOT APPLY, and why: it priced a far-DRIVEN walk, unsound then because it reordered ties
 * that were observable between the engines. This walk is START-driven in the general path's own order (`hopSeek`, else
 * the start label's bucket), and ties break on ARRIVAL as `boundedTopRows` does; since 2026-11-22 an equal-key group is
 * a multiset anyway (item 3310 relies on the same contract).
 *
 * FAULT PARITY, by construction: the general path evaluates every row's filter and every row's KEYS before it ranks,
 * and projects only the survivors' ITEMS (item 1063's deferred arm does the same). This rung evaluates the keys of every
 * row that passes, and the items only for the survivors. Every filter must be fault-free (`filterCannotFault`), so
 * evaluating a start-only clause conjunct once per START rather than once per row cannot raise where the general path
 * does not.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, LabelExpr, NodePattern, PathPattern } from '../ast.js';
import { candidateVertexSource, matchesLabel } from '../graph-queries.js';
import { relTypeNames } from './adjacency.js';
import { twoClauseReturn } from './clause-shape.js';
import { compileExpr, compilePredicate } from './core.js';
import type { CClause, CompiledExpr, CProjection, Params, Row } from './core.js';
import { filterCannotFault, flattenAnd, freePredicateVars } from './expr-analysis.js';
import { inlineHolds, predFor, type InlinePred } from './inline-gate.js';
import { projectRow } from './rows.js';
import { asTruth } from './scalars.js';
import { hopSeek } from './shortcuts.js';
import { compareSort, propOf } from './values.js';

const MAX_WINDOW = 256;

type Entry = { readonly keys: unknown[]; readonly start: Vertex; readonly far: Vertex };

/** A node with no inline properties and at most a SIMPLE label (the bucket is then exactly the label's vertices). */
const simpleNode = (n: NodePattern): boolean =>
  n.variable !== undefined &&
  (n.properties?.length ?? 0) === 0 &&
  (n.label === undefined || n.label.kind === 'label');

/** One plain directed single-type hop between two distinct simple nodes, no path variable, the default selector. */
const patternOk = (pattern: PathPattern): boolean => {
  const [seg] = pattern.segments;

  return (
    pattern.segments.length === 1 &&
    pattern.pathVar === undefined &&
    // The parser stamps `selector: 'walk'` / `mode: 'trail'` as DEFAULTS, and a mode is irrelevant without a quantifier
    // (`chain-shape.ts`, item 2010), which `seg.rel.quantifier` declines below.
    (pattern.selector ?? 'walk') === 'walk' &&
    seg.rel.variable === undefined &&
    seg.rel.direction !== 'both' &&
    (seg.rel.properties?.length ?? 0) === 0 &&
    seg.rel.where === undefined &&
    seg.rel.quantifier === undefined &&
    seg.hopFrom === undefined &&
    seg.hopTo === undefined &&
    simpleNode(pattern.start) &&
    simpleNode(seg.node) &&
    seg.node.where === undefined &&
    pattern.start.variable !== seg.node.variable
  );
};

/** A plain page: sort keys over the input binding, a literal `LIMIT k > 0`, a literal skip, a window of at most 256. */
const projectionOk = (proj: CProjection): boolean =>
  !proj.aggregating &&
  !proj.distinct &&
  !proj.star &&
  proj.orderBy.length > 0 &&
  !proj.orderNeedsOutput &&
  typeof proj.limit === 'number' &&
  proj.limit > 0 &&
  (proj.skip === undefined || typeof proj.skip === 'number') &&
  (proj.skip ?? 0) + proj.limit <= MAX_WINDOW;

const andOf = (items: readonly Expr[]): Expr =>
  items.length === 1 ? items[0] : { kind: 'and', items: [...items] };

export const detectHopStreamPage = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  const shape = twoClauseReturn(clauses, compiled);
  const m = shape?.first;

  if (
    shape === null ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    shape.cfirst.kind !== 'match'
  ) {
    return null;
  }

  const [pattern] = m.patterns;
  const [seg] = pattern.segments;
  const { start } = pattern;
  const proj = shape.cret.projection;
  const types = seg === undefined ? null : relTypeNames(seg.rel.label);

  if (
    seg === undefined ||
    types === null ||
    types?.length !== 1 ||
    !patternOk(pattern) ||
    !projectionOk(proj) ||
    (start.where !== undefined && !filterCannotFault(start.where)) ||
    (m.where !== undefined && !filterCannotFault(m.where))
  ) {
    return null;
  }

  const a = start.variable!;
  const b = seg.node.variable!;
  // The clause WHERE SPLIT: start-only conjuncts gate each START once (with the node WHERE), the rest each row. Every
  // conjunct is fault-free (checked above), so where each one is evaluated cannot change what raises.
  const conjuncts: Expr[] = [];

  if (m.where !== undefined) {
    flattenAnd(m.where, conjuncts);
  }

  const startOnly = (e: Expr): boolean => [...freePredicateVars(e)].every((n) => n === a);
  const startConj = [
    ...(start.where === undefined ? [] : [start.where]),
    ...conjuncts.filter(startOnly),
  ];
  const rowConj = conjuncts.filter((e) => !startOnly(e));

  // ONLY A GATED START (`hop1-level-page.ts`'s `gatedStart`): an ungated one is the level page's (item 3105) when it is
  // broad, and the bucket walk's when not.
  if (start.where === undefined && !(m.where !== undefined && freePredicateVars(m.where).has(a))) {
    return null;
  }

  return streamPage({
    a,
    b,
    type: types[0],
    out: seg.rel.direction === 'out',
    startLabel: start.label,
    farLabel: seg.node.label,
    // LIFTED (`compilePredicate`, read off the vertex), as item 3404 reads an edge filter.
    startGate:
      startConj.length === 0
        ? undefined
        : predFor(compilePredicate(undefined, andOf(startConj), a), a, true),
    perRow: rowConj.length === 0 ? undefined : compileExpr(andOf(rowConj)),
    cstart: shape.cfirst.patterns[0].start,
    proj,
    keyFns: proj.orderBy.map((k) => k.fn),
    // A bare property of the FAR node is read off it directly (`propOf`), skipping the closure and the binding read.
    farKeys: (shape.ret.projection.orderBy ?? []).map((k) =>
      k.expr.kind === 'prop' && k.expr.variable === b ? k.expr.key : undefined,
    ),
    sorts: proj.orderBy,
    cap: ((proj.skip as number | undefined) ?? 0) + (proj.limit as number),
    skip: (proj.skip as number | undefined) ?? 0,
  });
};

const streamPage =
  (q: {
    readonly a: string;
    readonly b: string;
    readonly type: string;
    readonly out: boolean;
    readonly startLabel: LabelExpr | undefined;
    readonly farLabel: LabelExpr | undefined;
    readonly startGate: InlinePred | undefined;
    readonly perRow: CompiledExpr | undefined;
    readonly cstart: Parameters<typeof hopSeek>[1];
    readonly proj: Parameters<typeof projectRow>[0];
    readonly keyFns: readonly CompiledExpr[];
    readonly farKeys: readonly (string | undefined)[];
    readonly sorts: readonly { descending: boolean; nullsFirst?: boolean }[];
    readonly cap: number;
    readonly skip: number;
  }) =>
  (graph: Graph, params: Params): Row[] => {
    const {
      a,
      b,
      type,
      out,
      startLabel,
      farLabel,
      startGate,
      perRow,
      keyFns,
      farKeys,
      sorts,
      cap,
    } = q;
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const width = keyFns.length;
    const buf: unknown[] = Array.from({ length: width });
    const window: Entry[] = [];
    // `cmp(x, y) > 0` when `x` sorts after `y`; equal keys keep ARRIVAL order (the later one loses).
    const cmp = (x: readonly unknown[], y: readonly unknown[]): number => {
      for (let i = 0; i < width; i += 1) {
        const c = compareSort(x[i], y[i], sorts[i].descending, sorts[i].nullsFirst);

        if (c !== 0) {
          return c;
        }
      }

      return 0;
    };
    const seeded = hopSeek(graph, q.cstart, startLabel, env);

    for (const v of seeded ?? candidateVertexSource(graph, startLabel)) {
      // A seeded set is a SUPERSET (an index hint is necessary, not sufficient), as `hopProjection` re-checks it.
      if (seeded !== undefined && !matchesLabel(v, startLabel)) {
        continue;
      }

      if (startGate !== undefined && !inlineHolds(startGate, v, binding, params, graph)) {
        continue;
      }

      binding.set(a, v);

      const bucket = (out ? v.adjFrom : v.adjTo)?.get(type);

      if (bucket === undefined) {
        continue;
      }

      for (const e of bucket) {
        const w = out ? e.to : e.from;

        if (farLabel !== undefined && !matchesLabel(w, farLabel)) {
          continue;
        }

        binding.set(b, w);

        if (perRow !== undefined && asTruth(perRow(env)) !== true) {
          continue;
        }

        for (let i = 0; i < width; i += 1) {
          const key = farKeys[i];

          buf[i] = key === undefined ? keyFns[i](env) : propOf(w, key);
        }

        // A full window keeps the candidate only when it is STRICTLY better than the worst (a tie loses on arrival).
        if (window.length === cap && cmp(buf, window[cap - 1].keys) >= 0) {
          continue;
        }

        let lo = 0;
        let hi = window.length;

        while (lo < hi) {
          const mid = (lo + hi) >> 1;

          if (cmp(window[mid].keys, buf) <= 0) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }

        window.splice(lo, 0, { keys: [...buf], start: v, far: w });

        if (window.length > cap) {
          window.pop();
        }
      }
    }

    const rows: Row[] = [];

    for (let i = q.skip; i < window.length; i += 1) {
      binding.set(a, window[i].start);
      binding.set(b, window[i].far);
      rows.push(projectRow(q.proj, binding, params, graph));
    }

    return rows;
  };
