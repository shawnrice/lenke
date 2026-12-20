import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { hopsOf, orderedWalkWeights, startGatesOf } from '../aggregate/element-group-count.js';
import { bare, headOf, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { adjacentEdges, otherEndpoint } from '../movement.js';
import { denseWeights } from '../routes/dense-weights.js';
import type { VertexHop } from '../traverse/suffix-walk-counts.js';
/**
 * Item 3225: `V()[.hasLabel(L)]<vertex hops>.choose(<vertex filters>, A, B).sum()`, where each arm is a safe-integer
 * `constant(c)` or a one-key `values(k)`, as a WEIGHTED sum over the reached vertices: each reached vertex contributes
 * its arm's value once per walk reaching it (item 3011's `orderedWalkWeights`). Item 3186's `chooseConstantSum` took
 * constant arms with no hop; `out().choose(has(k), values(n), constant(0)).sum()` ran `chooseStep`'s two sub-plans
 * per traverser (702 ms at 200,000 vertices / fanout 8).
 *
 * THE TEST is a chain of item 3155's vertex GATES (`has`, `hasKey`, `hasNot`, `hasLabel`): `choose` takes `then`
 * exactly when the test sub-plan yields, and a chain of element filters yields the vertex or nothing.
 *
 * THE ARMS. `constant(c)` contributes `c`; `values(k)` contributes `props[k]` when `k in props` (`projectValues`' own
 * test) and NOTHING otherwise, so a vertex without `k` adds no term. An empty sum (no term at all) is NO ROW, as the
 * generic `sum` answers since owner ruling Q1 (item 3727).
 *
 * EXACT ONLY OVER SAFE INTEGERS: every contributed value, every `value · ways` product and the running total must be a
 * safe integer, and no value may be `-0`. Then the weighted sum equals the left fold bit for bit in any order. Anything
 * else (a float, a string, a null, a huge value) DECLINES to the generic path, which also keeps its errors. A missing
 * `else` arm (the traverser passes through) declines.
 */
import { testAsGates } from './choose-arm-count.js';

type Arm =
  | { readonly constant: number }
  | { readonly key: string }
  | { readonly hop: VertexHop; readonly key: string };

/** A safe-integer property value, `undefined` when the key is absent, or `null` (the DECLINE) for anything else. */
const valueOf = (
  props: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined | null => {
  if (!(key in props)) {
    return undefined;
  }

  const x = props[key];

  return typeof x === 'number' && Number.isSafeInteger(x) && !Object.is(x, -0) ? x : null;
};

/** Item 3498: a ONE-HOP arm `<out|in|both>(…).values(k)`, or `undefined`. */
const hopArmOf = (steps: readonly Step[]): Arm | undefined => {
  const [hop, read] = steps;

  return steps.length === 2 &&
    (hop.kind === 'out' || hop.kind === 'in' || hop.kind === 'both') &&
    bare(hop, ['labels']) &&
    read.kind === 'values' &&
    read.keys.length === 1 &&
    bare(read, ['keys'])
    ? { hop, key: read.keys[0] }
    : undefined;
};

const armOf = (plan: Plan | undefined): Arm | undefined => {
  const [only] = plan?.steps ?? [];

  if (plan?.steps.length === 2) {
    return hopArmOf(plan.steps);
  }

  if (plan?.steps.length !== 1) {
    return undefined;
  }

  if (only.kind === 'constant') {
    const { value } = only;

    return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)
      ? { constant: value }
      : undefined;
  }

  return only.kind === 'values' && only.keys.length === 1 && bare(only, ['keys'])
    ? { key: only.keys[0] }
    : undefined;
};

const gatesOf = (test: Plan): ((v: Vertex) => boolean)[] | undefined => {
  const gates: ((v: Vertex) => boolean)[] = [];

  // Item 3306: a `values(k).is(P)` test reads as `hasKey(k)` + `has(k, P)` gates, as item 3289's arm count reads it.
  for (const step of testAsGates(test.steps)) {
    const gate = vertexGateOf(step);

    if (gate === undefined) {
      return undefined;
    }

    gates.push(gate);
  }

  return gates.length === 0 ? undefined : gates;
};

/**
 * The arm's contribution for `v` as `{ value, some }` (`some`: at least one term, summing to `value`), or `null` to
 * DECLINE (a non-safe-integer value or partial sum). Only "any term at all" is read (an empty sum is no row), so a
 * term COUNT is unobservable: one survived its mutant (item 1016).
 *
 * Item 3498: a one-hop arm emits `props[k]` of each neighbour `adjacentEdges` reaches (the iterator the hop itself
 * walks), skipping a neighbour without `k`. `out().choose(has(k), out().values(n), constant(1)).sum()` ran the arm's
 * sub-plan per traverser (~3 s at 200,000 vertices / fanout 8).
 */
/** Item 3589: one term, written in place: `fillTerm` reuses a scratch object instead of returning a fresh one. */
type Term = { value: number; some: boolean };

const fillTerm = (arm: Arm, v: Vertex, graph: Graph, out: Term): boolean => {
  if ('constant' in arm) {
    out.value = arm.constant;
    out.some = true;

    return true;
  }

  if (!('hop' in arm)) {
    const x = valueOf(v.properties, arm.key);

    if (x === null) {
      return false;
    }

    out.value = x ?? 0;
    out.some = x !== undefined;

    return true;
  }

  const { kind, labels } = arm.hop;
  let value = 0;
  let some = false;

  // ONE label reads the vertex's own buckets, out then in for `both` (item 3489's move: the sequence `adjacentEdges`
  // yields, without its generator chain per reached vertex).
  if (labels.length === 1) {
    const [only] = labels;
    const outs = kind === 'in' ? undefined : v.adjFrom?.get(only);
    const ins = kind === 'out' ? undefined : v.adjTo?.get(only);

    for (const e of outs ?? []) {
      const x = valueOf(e.to.properties, arm.key);

      if (x === null) {
        return false;
      }

      if (x !== undefined) {
        value += x;
        some = true;

        if (!Number.isSafeInteger(value)) {
          return false;
        }
      }
    }

    for (const e of ins ?? []) {
      const x = valueOf(e.from.properties, arm.key);

      if (x === null) {
        return false;
      }

      if (x !== undefined) {
        value += x;
        some = true;

        if (!Number.isSafeInteger(value)) {
          return false;
        }
      }
    }

    out.value = value;
    out.some = some;

    return true;
  }

  for (const edge of adjacentEdges(kind, graph, v, labels)) {
    const x = valueOf(otherEndpoint(kind, edge, v).properties, arm.key);

    if (x === null) {
      return false;
    }

    if (x !== undefined) {
      value += x;
      some = true;

      if (!Number.isSafeInteger(value)) {
        return false;
      }
    }
  }

  out.value = value;
  out.some = some;

  return true;
};

/**
 * Item 3498: does this rung read BOTH of the choose's arms? `normalizeChooseGateAsUnion` (item 3371) asks, so that it
 * does not rewrite a choose this rung answers into a union whose arm branches run generically.
 */
export const armsSummable = (choose: Extract<Step, { kind: 'choose' }>): boolean =>
  armOf(choose.thenPlan) !== undefined && armOf(choose.elsePlan) !== undefined;

/** Item 3498: every gate holds — a loop, not `gates.every((g) => g(v))`, an arrow made per reached vertex. */
const passesAll = (gates: readonly ((v: Vertex) => boolean)[], v: Vertex): boolean => {
  for (const gate of gates) {
    if (!gate(v)) {
      return false;
    }
  }

  return true;
};

export const chooseArmSum = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const choose: Step | undefined = steps.at(-2);
  const sum = steps.at(-1);

  if (
    head === undefined ||
    choose?.kind !== 'choose' ||
    !bare(choose, ['test', 'thenPlan', 'elsePlan']) ||
    sum?.kind !== 'sum' ||
    !bare(sum)
  ) {
    return undefined;
  }

  const hopEnd = steps.length - 2;
  // Item 3387: vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one).
  // `hasLabel(Q).has(k, lt(50)).out(E).choose(has(k), constant(1), constant(2)).sum()` read 138 ms at 200,000
  // vertices / fanout 8, against the ungated 12.
  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined) {
    return undefined;
  }

  const { from, startTest } = start;
  const hops = from === hopEnd ? [] : hopsOf(plan, from, hopEnd);
  const yes = armOf(choose.thenPlan);
  const no = armOf(choose.elsePlan);
  const gates = gatesOf(choose.test);

  if (hops === undefined || yes === undefined || no === undefined || gates === undefined) {
    return undefined;
  }

  const acc = { total: 0, terms: 0 };
  // Item 3589: ONE scratch term per query (`fillTerm` writes it), not a `{ value, some }` per reached vertex: census
  // BEy3 `out().choose(has(k,1), values(n), constant(0)).sum()` made 200k of them.
  const term: Term = { value: 0, some: false };
  // `false` once a term declines (a non-safe-integer value, product or running total).
  const add = (v: Vertex, ways: number): boolean => {
    if (!fillTerm(passesAll(gates, v) ? yes : no, v, graph, term)) {
      return false;
    }

    if (term.some && ways > 0) {
      const product = term.value * ways;

      acc.total += product;
      acc.terms += ways;

      return Number.isSafeInteger(product) && Number.isSafeInteger(acc.total);
    }

    return true;
  };
  // Item 3347: the UNORDERED dense walk weights (`denseWeights`), read straight off the arrays: no first-seen list, no
  // generator and no `[vertex, ways]` pair per reached vertex. The sum is exact over safe integers, so any order gives
  // the same total; a decline anywhere declines the whole sum.
  const dense =
    hops.length === 0 ? undefined : denseWeights(graph, head.label, hops, undefined, startTest);

  if (dense !== undefined) {
    const { vtx, ways } = dense;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      if (ways[slot] !== 0 && !add(vtx[slot], ways[slot])) {
        return undefined;
      }
    }
  } else if (hops.length === 0) {
    // Item 3589: each start at weight 1 through `forEach`, not a generator yielding `[v, 1]` per start (census BEy1
    // `V().choose(has(k,1), values(n), constant(0)).sum()`, ~700k objects). The sum is exact over safe integers, so a
    // decline anywhere declines it whole and the visit order cannot change the total.
    let declined = false;
    const visit = (v: Vertex): void => {
      if (!declined && (startTest === undefined || startTest(v)) && !add(v, 1)) {
        declined = true;
      }
    };

    if (head.label === undefined) {
      graph.verticesById.forEach(visit);
    } else {
      graph.verticesByLabel.get(head.label)?.forEach(visit);
    }

    if (declined) {
      return undefined;
    }
  } else {
    for (const [v, ways] of orderedWalkWeights(graph, head.label, hops, startTest)) {
      if (!add(v, ways)) {
        return undefined;
      }
    }
  }

  // No term at all is an EMPTY stream (a null declines above): no row (owner ruling Q1, item 3727).
  return acc.terms === 0 ? [] : [acc.total];
};
