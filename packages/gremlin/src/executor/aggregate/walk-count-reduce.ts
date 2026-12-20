import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { compareTotal, matches, specializePredicate } from '../../predicates.js';
import { assertMutuallyComparable } from '../aggregation.js';
import { allPass } from '../all-pass.js';
import { bare, vertexGateOf } from '../branch/vertex-gate.js';
import { evalMath, mathNumber, mathVars } from '../misc.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { seekWorthTaking } from '../seek/index-seed.js';

export { bare, gateChainOf, vertexGateOf } from '../branch/vertex-gate.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;
type EdgeHopStep = Extract<Step, { kind: 'outE' | 'inE' | 'bothE' }>;
export type Reducer = 'sum' | 'mean' | 'min' | 'max';

/**
 * `V()[.hasLabel(L)].<hops>.values(k).<sum|mean|min|max>()` from FORWARD WALK COUNTS (item 2951), for the chains
 * no fused walk takes: two hops or more with any `both` hop or a multi-label hop. Item 2954 adds an EDGE hop last
 * (`…out().outE().values(w).sum()`), after any vertex hops. `both().both().values(n).sum()`
 * was 859 ms through the generic pipeline while `both().both().count()` answered from degrees in 0.0.
 *
 * `C_0(v) = 1` for each start; `C_j(w) = Σ C_{j-1}(v)` over the hop's edges `v -> w` (`both` adds the out bucket and
 * the in bucket, so a self-loop counts twice, as `both()` emits it twice). The far vertex `z` then stands for `C(z)`
 * traversers, and the reducer folds `x(z)` with that weight.
 *
 * `hop-chain-values.ts` declines `both` for EMISSION ORDER ("four interleaved orders rather than one"). Under a
 * global reducer the order is only observable through the reducer, and this rung admits only where it is not:
 *
 * - `sum` / `mean`: every value a SAFE INTEGER and `Σ |x|·C ≤ 2^53`, so every partial sum in any order is exact
 *   (item 2948's gate). A fraction, a non-number (the generic `sum` RAISES) or a larger total declines.
 * - `min` / `max`: primitives only, and no `-0`, the one value that ties (`0`) yet is a different answer; the
 *   first-seen tie rule is then unobservable.
 *
 * An absent key and a stored null contribute nothing; no value at all answers NO ROW and only nulls answer `null`
 * (`aggregateNumber` / `aggregateComparable`, owner ruling Q1, item 3727). EXPORTED for its gate test: a route choice is answer-equivalent.
 */
export const walkCountReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const shape = shapeOf(plan);

  if (shape === undefined) {
    return undefined;
  }

  const {
    label,
    startGates,
    startGateSteps,
    hops,
    edgeHop,
    distinct,
    key,
    reducer,
    counted,
    gates,
    math,
  } = shape;

  // Item 3374: a start gate an INDEX can seek stays with the generic path, which seeks it (item 3340's rule: a seekable
  // source must stay seekable; this rung would scan every vertex).
  if (
    startGateSteps.some((step) =>
      seekWorthTaking(step, graph.vertexPropertyIndex, graph.verticesById.size),
    )
  ) {
    return undefined;
  }

  // Item 3514: ONE lookup reading a cell, not an arrow per value capturing it (census BA11 `out().values(n).math(_ * 2)
  // .sum()` made 200,000 scopes a query). `evalMath` is synchronous, so the cell holds the value being mapped.
  let current: unknown;
  const lookup = (name: string): number | undefined =>
    name === '_' ? mathNumber('_', current) : undefined;
  const map =
    math === undefined
      ? undefined
      : (x: unknown): number => {
          current = x;

          return evalMath(math, lookup);
        };

  // THE MULTI-TYPE GUARD (`hopChainShape`'s): a hop naming other than one label reads several buckets, and an edge
  // carrying two of them would be walked twice where the generic pipeline walks it once.
  if (
    graph.multiTypeEdgeCount !== 0 &&
    (hops.some((h) => h.labels.length !== 1) ||
      (edgeHop !== undefined && edgeHop.labels.length !== 1))
  ) {
    return undefined;
  }

  // Item 3341: no vertex hop — the edge tail runs on the label's own vertices, each reached once.
  if (hops.length === 0) {
    const starts =
      label === undefined
        ? []
        : [...(graph.verticesByLabel.get(label) ?? [])].filter((v) => allPass(startGates, v));

    return edgeHop === undefined
      ? undefined
      : edgeFold(starts, new Float64Array(starts.length).fill(1), edgeHop, key, reducer, map);
  }

  const first = chainCsrFor(graph, true, hops[0].labels);
  const { vtx } = first;
  const n = vtx.length;
  let c = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    c[v] =
      (label === undefined || vtx[v].labelSet.has(label)) && allPass(startGates, vtx[v]) ? 1 : 0;
  }

  for (const hop of hops) {
    const next = new Float64Array(n);
    const directions = hop.kind === 'both' ? [true, false] : [hop.kind === 'out'];

    for (const forward of directions) {
      const { flat, off, len } = chainCsrFor(graph, forward, hop.labels).memo;

      for (let v = 0; v < n; v += 1) {
        const w = c[v];

        if (w !== 0) {
          for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
            next[flat[j]] += w;
          }
        }
      }
    }

    c = next;
  }

  if (counted !== undefined) {
    const total = filteredTotal(vtx, c, counted);

    // Past 2^53 the f64 walk counts stop being exact; the generic pipeline answers there.
    return Number.isSafeInteger(total) ? [total] : undefined;
  }

  if (distinct) {
    for (let v = 0; v < n; v += 1) {
      c[v] = c[v] === 0 ? 0 : 1;
    }
  }

  // Item 3155: a reached vertex failing a gate carries no walks into the fold.
  if (gates !== undefined) {
    for (let v = 0; v < n; v += 1) {
      if (c[v] !== 0 && !allPass(gates, vtx[v])) {
        c[v] = 0;
      }
    }
  }

  return edgeHop === undefined
    ? fold(vtx, c, key, reducer, map)
    : edgeFold(vtx, c, edgeHop, key, reducer, map);
};

/**
 * Item 3530: a vertex's edge buckets for the hop's labels (every bucket when there are none), written into ONE scratch
 * array per fold and returned. `labels.map(get).filter(…)` built two arrays per vertex, and the unlabelled spread one:
 * census BB11 `hasLabel(Q).inE().values(w).sum()` made 133,000 a query.
 */
const bucketsInto = <B>(
  scratch: B[],
  byType: ReadonlyMap<string, B>,
  labels: readonly string[],
): B[] => {
  scratch.length = 0;

  if (labels.length === 0) {
    for (const bucket of byType.values()) {
      scratch.push(bucket);
    }
  } else {
    for (const t of labels) {
      const bucket = byType.get(t);

      if (bucket !== undefined) {
        scratch.push(bucket);
      }
    }
  }

  return scratch;
};

/**
 * The edge tail (item 2954): every edge leaving (`outE`), entering (`inE`) or touching (`bothE`: both buckets, so a
 * self-loop twice, as `bothE()` emits it) a vertex `v` is reached `C(v)` times, so its `values(k)` folds with that
 * weight. Each wanted bucket is read once per vertex; the multi-type guard has cleared, so no edge is in two of them.
 */
const edgeFold = (
  vtx: readonly {
    adjFrom?: ReadonlyMap<string, ReadonlySet<{ properties: Readonly<Record<string, unknown>> }>>;
    adjTo?: ReadonlyMap<string, ReadonlySet<{ properties: Readonly<Record<string, unknown>> }>>;
  }[],
  c: Float64Array,
  edgeHop: EdgeHopStep,
  key: string,
  reducer: Reducer,
  map?: (x: unknown) => number,
): unknown[] | undefined => {
  if (map === undefined && (reducer === 'sum' || reducer === 'mean')) {
    return edgeSumFold(vtx, c, edgeHop, key, reducer);
  }

  const f = folder(key, reducer, map);
  const sides = edgeHop.kind === 'bothE' ? [true, false] : [edgeHop.kind === 'outE'];
  const scratch: ReadonlySet<{ properties: Readonly<Record<string, unknown>> }>[] = [];

  for (let v = 0; v < vtx.length; v += 1) {
    const w = c[v];

    if (w === 0) {
      continue;
    }

    for (const forward of sides) {
      const byType = forward ? vtx[v].adjFrom : vtx[v].adjTo;

      if (byType === undefined) {
        continue;
      }

      const buckets = bucketsInto(scratch, byType, edgeHop.labels);

      for (const bucket of buckets) {
        for (const e of bucket) {
          if (!f.add(e.properties, w)) {
            return undefined;
          }
        }
      }
    }
  }

  return f.result();
};

/**
 * Item 3300: `edgeFold`'s `sum` / `mean` with no `math` map, inline: each vertex's bucket values and magnitudes are
 * summed locally and weighted ONCE by the vertex's walk count, so the per-edge work is one property read and two adds.
 * The checks are `folder`'s exactly — a non-safe-integer value or a weighted magnitude past 2^53 declines — and
 * integer arithmetic below 2^53 is exact in any grouping, so the total is the per-edge fold's to the bit.
 */
const edgeSumFold = (
  vtx: Parameters<typeof edgeFold>[0],
  c: Float64Array,
  edgeHop: EdgeHopStep,
  key: string,
  reducer: 'sum' | 'mean',
): unknown[] | undefined => {
  const sides = edgeHop.kind === 'bothE' ? [true, false] : [edgeHop.kind === 'outE'];
  const scratch: ReadonlySet<{ properties: Readonly<Record<string, unknown>> }>[] = [];
  let total = 0;
  let magnitude = 0;
  let count = 0;
  // Whether any reached edge CARRIES the key, a null included: none is no row, only nulls is `null` (Q1, item 3727).
  let sawAny = false;

  for (let v = 0; v < vtx.length; v += 1) {
    const w = c[v];

    if (w === 0) {
      continue;
    }

    let s = 0;
    let abs = 0;
    let n = 0;

    for (const forward of sides) {
      const byType = forward ? vtx[v].adjFrom : vtx[v].adjTo;

      if (byType === undefined) {
        continue;
      }

      const buckets = bucketsInto(scratch, byType, edgeHop.labels);

      for (const bucket of buckets) {
        for (const e of bucket) {
          const bag = e.properties;

          if (!Object.hasOwn(bag, key)) {
            continue;
          }

          sawAny = true;
          const x = bag[key];

          if (x === null) {
            continue;
          }

          if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
            return undefined;
          }

          s += x;
          abs += Math.abs(x);
          n += 1;
        }
      }
    }

    magnitude += abs * w;

    // `>=` (item 3521): the float magnitude rounds 2^53 + 1 back to 2^53, so `>` let an inexact sum through.
    if (magnitude >= 2 ** 53) {
      return undefined;
    }

    total += s * w;
    count += n * w;
  }

  if (count === 0) {
    return sawAny ? [null] : [];
  }

  return [reducer === 'sum' ? total : total / count];
};

/** EXPORTED for item 2962's tag-compare tails, which fold far vertices with the same gates. */
/** Item 3066: Σ `C(v)` over the vertices passing every filter. */
const filteredTotal = (
  vtx: readonly Vertex[],
  c: Float64Array,
  { keys, tests }: FilteredCount,
): number => {
  let total = 0;

  for (let v = 0; v < vtx.length; v += 1) {
    if (c[v] === 0) {
      continue;
    }

    const props = vtx[v].properties;
    let ok = true;

    for (let i = 0; i < keys.length && ok; i += 1) {
      ok = tests[i](props[keys[i]]);
    }

    if (ok) {
      total += c[v];
    }
  }

  return total;
};

/**
 * Item 3300: `fold`'s loop body as an ACCUMULATOR, so a caller can feed it elements without first materializing them:
 * `add` returns `false` to DECLINE (the caller returns `undefined` at once), `result` finishes. `fold` drives it over
 * an array exactly as its loop did; `edgeFold` feeds each edge straight from its bucket, where it used to push 1.6M
 * edges and weights into two arrays first (item 3300 measured those arrays as most of `out().inE().values(w).sum()`).
 * Same visit order either way, so the first-seen tie rule of `min` / `max` cannot move.
 */
export const folder = (key: string, reducer: Reducer, map?: (x: unknown) => number) => {
  let total = 0;
  let magnitude = 0;
  let count = 0;
  let best: unknown = null;
  let seen = false;
  // Whether any weighted element CARRIES the key, a null included: none is no row, only nulls is `null` (Q1, item 3727).
  let sawAny = false;

  const add = (bag: Readonly<Record<string, unknown>>, w: number): boolean => {
    if (w === 0 || !Object.hasOwn(bag, key)) {
      return true;
    }

    sawAny = true;
    let x = bag[key];

    if (map !== undefined) {
      // A raise DECLINES, so the generic `math` step raises the same fault in its own order.
      try {
        x = map(x);
      } catch {
        return false;
      }
    } else if (x === null) {
      return true;
    }

    if (reducer === 'sum' || reducer === 'mean') {
      if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
        return false;
      }

      magnitude += Math.abs(x) * w;

      // `>=`, not `>` (item 3521): the running magnitude is itself a float, so `2^52 + 2^52 + 1` rounds back to exactly
      // 2^53 and passed a `>` while the true sum needs a 54th bit. Below 2^53 every partial sum is exact.
      if (magnitude >= 2 ** 53) {
        return false;
      }

      total += x * w;
      count += w;
    } else if (
      x === undefined ||
      typeof x === 'object' ||
      typeof x === 'function' ||
      Object.is(x, -0)
    ) {
      return false;
    } else if (!seen) {
      best = x;
      seen = true;
    } else {
      assertMutuallyComparable(x, best);
      const cmp = compareTotal(x, best);

      if (reducer === 'min' ? cmp < 0 : cmp > 0) {
        best = x;
      }
    }

    return true;
  };

  const result = (): unknown[] => {
    if (!sawAny) {
      return [];
    }

    if (reducer === 'min' || reducer === 'max') {
      return [best];
    }

    if (count === 0) {
      return [null];
    }

    return [reducer === 'sum' ? total : total / count];
  };

  return { add, result };
};

export const fold = (
  vtx: readonly { properties: Readonly<Record<string, unknown>> }[],
  c: Float64Array,
  key: string,
  reducer: Reducer,
  map?: (x: unknown) => number,
): unknown[] | undefined => {
  const f = folder(key, reducer, map);

  for (let v = 0; v < vtx.length; v += 1) {
    if (!f.add(vtx[v].properties, c[v])) {
      return undefined;
    }
  }

  return f.result();
};

/** A bare `V()` and an optional single-label `hasLabel`: the start label and the index after them. */
export const headOf = (
  steps: readonly Step[],
): { label: string | undefined; next: number } | undefined => {
  const [source, maybeLabel] = steps;

  if (source?.kind !== 'V' || !bare(source)) {
    return undefined;
  }

  if (maybeLabel?.kind !== 'hasLabel') {
    return { label: undefined, next: 1 };
  }

  return maybeLabel.labels.length === 1 ? { label: maybeLabel.labels[0], next: 2 } : undefined;
};

/**
 * What follows the vertex hops: a bare `dedup()` (item 2957), an edge hop (item 2954), or nothing, in which case the
 * vertex chain must be one the fused values walk declines. `consumed` is how many steps it took.
 */
const afterHops = (
  tailHop: Step | undefined,
  hops: readonly HopStep[],
): { edgeHop: EdgeHopStep | undefined; distinct: boolean; consumed: number } | undefined => {
  // Item 2957: a bare `dedup()` (no `by`, no labels) right after the vertex hops keeps each reached vertex once, so
  // its weight is 1, not `C(v)`. Any chain of one or more vertex hops: no fused walk takes this shape.
  // (A bare `V().dedup()` is refused later by `hops.length === 0`; a check here survived its mutant: redundant.)
  if (tailHop?.kind === 'dedupe' && bare(tailHop)) {
    return { edgeHop: undefined, distinct: true, consumed: 1 };
  }

  if (tailHop?.kind === 'outE' || tailHop?.kind === 'inE' || tailHop?.kind === 'bothE') {
    // A bare `V().outE()` (no vertex hop) is refused later by the `hops.length === 0` test; a check here was a
    // surviving mutant, i.e. redundant.
    return bare(tailHop, ['labels'])
      ? { edgeHop: tailHop, distinct: false, consumed: 1 }
      : undefined;
  }

  // TWO HOPS OR MORE, any vertex chain (item 3030). Until then only the chains the fused values walk DECLINES were
  // admitted, an ownership rule rather than a correctness one: this rung's exactness gate (safe integers, `Σ|x|·C ≤
  // 2^53`; primitives without `-0` for min / max) declines whatever it cannot answer EXACTLY, and the fused walk below
  // it then answers as before. Where it admits, its answer is the walk's. At 200,000 vertices / fanout 8 the fused walk
  // paid per WALK (12.8M at three hops, 831 ms) for what the counts give in O(V + E) per hop.
  // Item 3069: ONE `both` hop too — the fused values walk declines `both` (emission order), so `both().values(n).sum()`
  // took the generic pipeline (401 ms at 200,000 vertices / fanout 8, against `out()`'s 174). The exactness gate
  // below answers only what it can answer exactly, as for longer chains.
  // Item 3121: ONE directed hop too. The fused values walk reads a value per EDGE (`out().values(n).sum()` 175 ms at
  // 200,000 vertices / fanout 8); the counts read each far vertex once. The exactness gate still declines what it
  // cannot answer exactly, and the fused walk answers that, as before.
  if (hops.length === 0) {
    return undefined;
  }

  return { edgeHop: undefined, distinct: false, consumed: 0 };
};

/**
 * Item 3066: a `[has(k, p)…, count()]` tail. `<hops>.has(…).count()` is Σ `C(v)` over the reached vertices passing
 * every filter, exact because each `C(v)` is an integer walk count. The filters are built as item 3010's
 * `hopThenHasExistence` builds them (`specializePredicate`, else `matches`, on the vertex's value for the key), which
 * its tests hold equal to the `has` step. `both().both().has(n, gt(199000)).count()` read 14.8 s at 200,000 vertices /
 * fanout 8 (the generic pipeline, one traverser per walk), against the `out` spelling's ~11 ms.
 */
type FilteredCount = {
  readonly keys: readonly string[];
  readonly tests: readonly ((value: unknown) => boolean)[];
};

const filteredCountOf = (tail: readonly Step[]): FilteredCount | undefined => {
  const last = tail.at(-1);

  if (tail.length < 2 || last?.kind !== 'count' || !bare(last)) {
    return undefined;
  }

  const keys: string[] = [];
  const tests: ((value: unknown) => boolean)[] = [];

  for (const step of tail.slice(0, -1)) {
    if (step.kind !== 'has') {
      return undefined;
    }

    const { pred } = step;

    keys.push(step.key);
    tests.push(specializePredicate(pred) ?? ((x) => matches(pred, x)));
  }

  return { keys, tests };
};

const shapeOf = (
  plan: Plan,
):
  | {
      label: string | undefined;
      /** Item 3374: gates on the start vertices (a failing start weighs 0). */
      startGates: readonly ((v: Vertex) => boolean)[];
      startGateSteps: readonly Step[];
      hops: readonly HopStep[];
      edgeHop: EdgeHopStep | undefined;
      /** Item 2957: a bare `dedup()` after the vertex hops — each reached vertex counts ONCE. */
      distinct: boolean;
      /** Item 3066: `has(...)* count()` after the hops — the walks reaching a vertex that passes every filter. */
      counted?: FilteredCount;
      /** Item 3155: vertex filters between the hops and `values(k).<reducer>`: a failing vertex's weight is 0. */
      gates?: readonly ((v: Vertex) => boolean)[];
      /** Item 3173: a `math(expr)` over `_` applied to each value before the fold. */
      math?: string;
      key: string;
      reducer: Reducer;
    }
  | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined) {
    return undefined;
  }

  const { label } = head;
  let { next: i } = head;

  // Item 3374: vertex GATES on the START (between the head and the first hop), applied to the initial walk weights.
  // `hasLabel(Q).has(k, lt(50)).out().values(n).sum()` read 49 ms against the ungated 12.
  const startGates: ((v: Vertex) => boolean)[] = [];
  const startGateSteps: Step[] = [];

  for (let gate = vertexGateOf(steps[i]); gate !== undefined; gate = vertexGateOf(steps[i])) {
    startGates.push(gate);
    startGateSteps.push(steps[i]);
    i += 1;
  }

  const hops: HopStep[] = [];

  for (
    let s = steps[i];
    s?.kind === 'out' || s?.kind === 'in' || s?.kind === 'both';
    s = steps[i]
  ) {
    if (!bare(s, ['labels'])) {
      return undefined;
    }

    hops.push(s);
    i += 1;
  }

  // Item 2954: an EDGE hop last (`outE` / `inE` / `bothE`), whose `values(k)` reads the EDGES, after at least one
  // vertex hop (a bare `V().outE()` is the one-hop edge walks' shape, not this one's).
  const after = afterHops(steps[i], hops);

  if (after === undefined) {
    return undefined;
  }

  const { edgeHop, distinct } = after;

  i += after.consumed;

  const tail = steps.slice(i);
  const counted = edgeHop === undefined && !distinct ? filteredCountOf(tail) : undefined;

  if (counted !== undefined && hops.length > 0) {
    return {
      label,
      startGates,
      startGateSteps,
      hops,
      edgeHop,
      distinct,
      key: '',
      reducer: 'sum',
      counted,
    };
  }

  // Item 3155: `has(k, p)` / `hasKey(k…)` / `hasNot(k…)` between the vertex hops and the reducer, each the generic step's
  // own test on the reached vertex (`has` as item 3066 builds it; `hasKey` / `hasNot` as `dispatch.ts`, `in` and all).
  // `out().hasKey(k).values(n).sum()` read 500 ms at 200,000 vertices / fanout 8, `out().has(k, gte(0))…` 161.
  const gates: ((v: Vertex) => boolean)[] = [];
  let g = 0;

  for (; edgeHop === undefined && g < tail.length; g += 1) {
    const gate = vertexGateOf(tail[g]);

    if (gate === undefined) {
      break;
    }

    gates.push(gate);
  }

  const [values, maybeMath, ...afterMath] = tail.slice(g);
  /*
   * Item 3173: a `math(expr)` over `_` alone between `values(k)` and the reducer is a per-VALUE function, so it maps each
   * reached vertex's value before the weighting. Exactly the generic step's arithmetic: `_` resolves to the value, checked by `mathNumber`
   * (`mathStep`'s identity `by`), so a stored null RAISES, as TinkerPop's does (owner ruling 2026-12-17). Any other variable (a tag, a map entry,
   * a constant name), or a `by`, keeps the generic step.
   */
  const math = mathOf(maybeMath);
  const [reduce, ...rest] = math === undefined ? [maybeMath, ...afterMath] : afterMath;

  if (
    !hopsAdmitted(hops, edgeHop, label) ||
    rest.length > 0 ||
    values?.kind !== 'values' ||
    values.keys.length !== 1 ||
    (reduce?.kind !== 'sum' &&
      reduce?.kind !== 'mean' &&
      reduce?.kind !== 'min' &&
      reduce?.kind !== 'max') ||
    reduce.scope === 'local'
  ) {
    return undefined;
  }

  return {
    label,
    startGates,
    startGateSteps,
    hops,
    edgeHop,
    distinct,
    key: values.keys[0],
    reducer: reduce.kind,
    ...(gates.length === 0 ? {} : { gates }),
    ...(math === undefined ? {} : { math }),
  };
};

/**
 * One vertex hop or more; or, item 3341, ZERO for an edge tail from a LABELLED start (`hasLabel(Q).outE(E).values(w)
 * .sum()` fell to the generic pipeline, 89 ms). An unlabelled `V().outE()…` keeps its own edge-scan rung.
 */
const hopsAdmitted = (
  hops: readonly HopStep[],
  edgeHop: EdgeHopStep | undefined,
  label: string | undefined,
): boolean => hops.length > 0 || (edgeHop !== undefined && label !== undefined);

/** Item 3173: a bare `math(expr)` whose only variable is `_`, as its expression, else `undefined`. */
const mathOf = (step: Step | undefined): string | undefined =>
  step?.kind === 'math' && bare(step, ['expr']) && mathVars(step.expr).every((v) => v === '_')
    ? step.expr
    : undefined;
