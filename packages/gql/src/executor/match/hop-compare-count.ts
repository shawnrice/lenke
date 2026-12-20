/**
 * Item 3138: `MATCH (a[:L])-[:T]->(z[:M]) WHERE a.k1 <op> z.k2 RETURN count(*)` (op one of `<` `<=` `>` `>=`, either
 * side order) from per-vertex NUMBER columns over the cached CSR, instead of `countShortcut`'s per-edge tally, which
 * bound both ends and ran the interpreted predicate for every edge (169 ms at 200,000 nodes / fanout 8).
 *
 * SEMANTICS KEPT BY DECLINING, not re-derived: a NULL or absent value makes the comparison UNKNOWN, which `count(*)`
 * under `WHERE` drops, so such a vertex simply never counts. Any other non-number (a string, a boolean, a temporal, a
 * list) or a NaN DECLINES the whole query at run time, so the general path's own comparison rules answer it.
 *
 * Item 3194: `=` and `<>` too. This header refused them as "item 3013's / 2972's ground, and NaN equality is a policy
 * question", but item 3013's rung is TWO hops (one hop fell to `countShortcut`'s interpreted tally: `WHERE a.k = z.k`
 * 104-111 ms), and NaN never reaches the compare, because a NaN anywhere in either column declines the query. Over two
 * non-NaN numbers GQL `=` is `===` (probed: `0 = -0` holds; item 3191 recorded the same) and `<>` its negation, with
 * a null / absent side UNKNOWN (never counted) exactly as for the orderings.
 *
 * BUILDS A CSR, so it runs behind `csrIfWarm`'s second-ask policy (item 3127): a first ask in a topology generation
 * declines to the tally unchanged (bench-methodology: a rung that builds a cached index is A/B'd cold too).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, CompareOp, Expr } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, CProjection, CompiledExpr, EvalEnv, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { csrIfWarm } from '../csr-cache.js';
import { freePredicateVars, truthCannotRaise } from '../expr-analysis.js';
import { plainNode, plainRel } from '../hop-sides.js';

type Op = '<' | '<=' | '>' | '>=' | '=' | '<>';

const FLIP: Readonly<Record<Op, Op>> = {
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
  '=': '=',
  '<>': '<>',
};

const isOp = (op: CompareOp): op is Op => Object.hasOwn(FLIP, op);

/** A column of `key` over `order`: `ok[v]` when the value is a non-NaN number; `null` to DECLINE. */
export const column = (
  order: readonly Vertex[],
  key: string,
  label: string | undefined,
): { val: Float64Array; ok: Uint8Array } | null => {
  const val = new Float64Array(order.length);
  const ok = new Uint8Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    const vertex = order[v];

    if (label !== undefined && !vertex.labelSet.has(label)) {
      continue;
    }

    const x = vertex.properties[key];

    if (x === undefined || x === null) {
      continue;
    }

    if (typeof x !== 'number' || Number.isNaN(x)) {
      return null;
    }

    val[v] = x;
    ok[v] = 1;
  }

  return { val, ok };
};

export const holds = (op: Op, x: number, y: number): boolean => {
  switch (op) {
    case '<': {
      return x < y;
    }
    case '<=': {
      return x <= y;
    }
    case '>': {
      return x > y;
    }
    case '=': {
      return x === y;
    }
    case '<>': {
      return x !== y;
    }
    default: {
      return x >= y;
    }
  }
};

type Cmp = {
  op: Op;
  startKey: string;
  farKey: string;
  /** Item 3650: an ARITHMETIC cross compare's whole test over the two column values (`arithCompareOf`). */
  readonly test?: (x: number, y: number) => boolean;
  /**
   * Item 3650: binds the run's parameters for `test`; `false` DECLINES the run (a referenced parameter is not a finite
   * number). A literal reaches the compiled WHERE as a `$param` (the plan cache lifts it), so a side reads it here.
   */
  readonly bind?: (params: Params) => boolean;
};

type Side = (x: number, y: number) => number;

const ORDERING: ReadonlySet<string> = new Set(['<', '<=', '>', '>=']);

const combine = (op: '+' | '-' | '*', l: Side, r: Side): Side => {
  if (op === '+') {
    return (x, y) => l(x, y) + r(x, y);
  }

  return op === '-' ? (x, y) => l(x, y) - r(x, y) : (x, y) => l(x, y) * r(x, y);
};

/**
 * Item 3650: one side of an arithmetic cross compare as a function of the start column `x` and the far column `y`:
 * `<startVar>.<k>`, `<farVar>.<k>`, a finite number literal, `+` / `-` / `*` chains, unary minus, `abs(…)`. Every end
 * property read must name ONE key per end (`keys`), so a vertex's single column value stands for it. `null` otherwise.
 */
const sideOf = (
  e: Expr,
  startVar: string,
  farVar: string,
  keys: { start?: string; far?: string; params: string[]; bound: Record<string, number> },
): Side | null => {
  switch (e.kind) {
    case 'param': {
      const { name } = e;
      const { bound } = keys;

      keys.params.push(name);

      return () => bound[name];
    }
    case 'prop': {
      let end: 'start' | 'far' | null = null;

      if (e.variable === startVar) {
        end = 'start';
      } else if (e.variable === farVar) {
        end = 'far';
      }

      if (end === null || (keys[end] !== undefined && keys[end] !== e.key)) {
        return null;
      }

      keys[end] = e.key;

      return end === 'start' ? (x) => x : (_x, y) => y;
    }
    case 'lit': {
      const c = e.value;

      return typeof c === 'number' && Number.isFinite(c) ? () => c : null;
    }
    case 'neg': {
      const inner = sideOf(e.expr, startVar, farVar, keys);

      return inner === null ? null : (x, y) => -inner(x, y);
    }
    case 'func': {
      const [arg] = e.args;
      const inner =
        e.name === 'abs' && e.args.length === 1 && !e.distinct && !e.star && arg !== undefined
          ? sideOf(arg, startVar, farVar, keys)
          : null;

      return inner === null ? null : (x, y) => Math.abs(inner(x, y));
    }
    case 'arith': {
      let acc = sideOf(e.head, startVar, farVar, keys);

      for (const [op, operand] of e.tail) {
        const next = sideOf(operand, startVar, farVar, keys);

        if (acc === null || next === null || (op !== '+' && op !== '-' && op !== '*')) {
          return null;
        }

        const l = acc;

        acc = combine(op, l, next);
      }

      return acc;
    }
    default:
      return null;
  }
};

/**
 * Item 3650: `<arithmetic over a.k1 and b.k2> <ordering op> <arithmetic>` — census I8 `WHERE abs(b.n - a.n) < 1000`,
 * which item 3307 priced as "a cross-end ARITHMETIC test" `compareOf` cannot read. Both columns must be read (else it is
 * a one-end gate). Over the run-time column contract (`column`: a null / absent value clears the vertex, any
 * non-number or NaN DECLINES the query), the general `arithStep` is plain float arithmetic: null propagates to an
 * UNKNOWN comparison (not counted), and no string or temporal operand can reach it. ORDERING ops only: `=` / `<>`
 * against a NaN that `Infinity - Infinity` can make is a policy question this does not decide (both ordering
 * comparisons with NaN are false on either path).
 */
const arithCompareOf = (where: Expr, startVar: string, farVar: string): Cmp | null => {
  if (where.kind !== 'compare' || !ORDERING.has(where.op)) {
    return null;
  }

  const keys: { start?: string; far?: string; params: string[]; bound: Record<string, number> } = {
    params: [],
    bound: {},
  };
  const lhs = sideOf(where.left, startVar, farVar, keys);
  const rhs = lhs === null ? null : sideOf(where.right, startVar, farVar, keys);

  if (lhs === null || rhs === null || keys.start === undefined || keys.far === undefined) {
    return null;
  }

  const { op } = where;

  const { params: names, bound } = keys;

  return {
    op,
    startKey: keys.start,
    farKey: keys.far,
    test: (x, y) => holds(op, lhs(x, y), rhs(x, y)),
    bind: (params) => {
      for (const name of names) {
        const v = params[name];

        if (typeof v !== 'number' || !Number.isFinite(v)) {
          return false;
        }

        bound[name] = v;
      }

      return true;
    },
  };
};

/** `<startVar>.k1 op <farVar>.k2`, normalised to start-on-the-left, or `null`. */
export const compareOf = (
  where: Expr | undefined,
  startVar: string,
  farVar: string,
): { op: Op; startKey: string; farKey: string } | null => {
  if (where?.kind !== 'compare' || !isOp(where.op)) {
    return null;
  }

  const { left, right, op } = where;

  if (left.kind !== 'prop' || right.kind !== 'prop') {
    return null;
  }

  if (left.variable === startVar && right.variable === farVar) {
    return { op, startKey: left.key, farKey: right.key };
  }

  if (left.variable === farVar && right.variable === startVar) {
    return { op: FLIP[op], startKey: right.key, farKey: left.key };
  }

  return null;
};

/**
 * Item 3206: the WHERE as ONE cross compare (`compareOf`) AND any number of conjuncts reading ONLY the start or ONLY the
 * far variable, each unable to raise (`truthCannotRaise`). A one-variable conjunct is a per-VERTEX gate, evaluated once
 * per vertex instead of once per edge. The cannot-raise gate is what makes evaluating it out of the general path's
 * order sound: with a raising conjunct the order would decide WHETHER the query raises (the open AND evaluation-order
 * question). `MATCH (a:P)-[:E]->(b) WHERE a.n < b.n AND b.k = 1 RETURN count(*)` fell to `countShortcut`'s per-edge
 * tally (205 ms at 200,000 nodes / fanout 8).
 */
const gatedCompareOf = (
  where: Expr | undefined,
  startVar: string,
  farVar: string,
): { cmp: Cmp; startGates: CompiledExpr[]; farGates: CompiledExpr[] } | null => {
  if (where === undefined) {
    return null;
  }

  const conjuncts = where.kind === 'and' ? where.items : [where];
  let cmp: Cmp | null = null;
  const startGates: CompiledExpr[] = [];
  const farGates: CompiledExpr[] = [];

  for (const c of conjuncts) {
    const asCompare: Cmp | null =
      cmp === null ? (compareOf(c, startVar, farVar) ?? arithCompareOf(c, startVar, farVar)) : null;

    if (asCompare !== null) {
      cmp = asCompare;
      continue;
    }

    const reads = freePredicateVars(c);

    if (reads.size !== 1 || !truthCannotRaise(c)) {
      return null;
    }

    if (reads.has(startVar)) {
      startGates.push(compileExpr(c));
    } else if (reads.has(farVar)) {
      farGates.push(compileExpr(c));
    } else {
      return null;
    }
  }

  return cmp === null ? null : { cmp, startGates, farGates };
};

/** Clear `ok[v]` for every vertex some gate does not hold TRUE for (the general filter rule: UNKNOWN drops too). */
const applyGates = (
  ok: Uint8Array,
  order: readonly Vertex[],
  variable: string,
  gates: readonly CompiledExpr[],
  graph: Graph,
  params: Params,
): void => {
  if (gates.length === 0) {
    return;
  }

  const binding = new Map<string, unknown>();
  const env: EvalEnv = { binding, params, graph };

  for (let v = 0; v < order.length; v += 1) {
    if (ok[v] === 1) {
      binding.set(variable, order[v]);

      if (!gates.every((g) => g(env) === true)) {
        ok[v] = 0;
      }
    }
  }
};

/** A lone `count(*)`: no grouping, DISTINCT, paging or ordering (`LIMIT 0` must yield no row, so it is refused). */
export const loneCountStar = (proj: CProjection): boolean =>
  proj.aggregating &&
  // Item 3238: the item must BE `count(*)`, not an expression over it.
  proj.countsAreBare === true &&
  proj.items.length === 1 &&
  !proj.star &&
  !proj.distinct &&
  (proj.groupKeys?.length ?? 0) === 0 &&
  proj.skip === undefined &&
  proj.limit === undefined &&
  (proj.orderBy?.length ?? 0) === 0;

export const detectHopCompareCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  /**
   * Item 3650: only an ARITHMETIC cross compare. That entry sits AHEAD of `detectChainStarCount`, whose per-pair rung
   * (item 2991) otherwise claims `abs(b.n - a.n) < c` and evaluates it per distinct value pair (census I8: 175 ms,
   * ~533k distinct pairs) — this arm was starved there, never called. The plain compare keeps its old slot.
   */
  arithOnly = false,
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, cret } = twoClause;
  const proj = cret.projection;

  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1 || !loneCountStar(proj)) {
    return null;
  }

  const [pattern] = m.patterns;
  const [segment] = pattern.segments;
  const { start } = pattern;

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    !plainNode(start) ||
    !plainNode(segment.node) ||
    !plainRel(segment.rel) ||
    segment.rel.variable !== undefined ||
    segment.rel.label?.kind !== 'label' ||
    (segment.rel.direction !== 'out' && segment.rel.direction !== 'in') ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    (segment.node.label !== undefined && segment.node.label.kind !== 'label') ||
    start.variable === undefined ||
    segment.node.variable === undefined ||
    start.variable === segment.node.variable
  ) {
    return null;
  }

  const split = gatedCompareOf(m.where, start.variable, segment.node.variable);

  if (split === null) {
    return null;
  }

  const { cmp, startGates, farGates } = split;

  if (arithOnly && cmp.test === undefined) {
    return null;
  }

  const { op, startKey, farKey } = cmp;
  const types = [segment.rel.label.name];
  // `csrFor(graph, inward, …)`: inward = false reads each vertex's OUT-edges (`walksFromStart`'s convention).
  const inward = segment.rel.direction === 'in';
  const startLabel = start.label?.name;
  const farLabel = segment.node.label?.name;
  const outName = proj.items[0].name;

  const startVar = start.variable;
  const farVar = segment.node.variable;

  return (graph: Graph, params: Params) => {
    const csr = csrIfWarm(graph, inward, types);

    if (csr === null) {
      return undefined;
    }

    const { order, off, nbr } = csr;
    const a = column(order, startKey, startLabel);
    const z = a === null ? null : column(order, farKey, farLabel);

    if (a === null || z === null) {
      return undefined;
    }

    // Item 3206: each side's one-variable conjuncts, once per vertex, clear its `ok` bit.
    applyGates(a.ok, order, startVar, startGates, graph, params);
    applyGates(z.ok, order, farVar, farGates, graph, params);

    let n = 0;
    const { test, bind } = cmp;

    if (bind !== undefined && !bind(params)) {
      return undefined;
    }

    // Item 3650: the arithmetic test in its OWN loop, so the plain compare's loop is unchanged.
    if (test !== undefined) {
      for (let v = 0; v < order.length; v += 1) {
        if (a.ok[v] === 0) {
          continue;
        }

        const x = a.val[v];

        for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
          const u = nbr[k];

          if (z.ok[u] === 1 && test(x, z.val[u])) {
            n += 1;
          }
        }
      }

      return [{ [outName]: n }];
    }

    for (let v = 0; v < order.length; v += 1) {
      if (a.ok[v] === 0) {
        continue;
      }

      const x = a.val[v];

      for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
        const u = nbr[k];

        if (z.ok[u] === 1 && holds(op, x, z.val[u])) {
          n += 1;
        }
      }
    }

    return [{ [outName]: n }];
  };
};
