import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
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
 * test) and NOTHING otherwise, so a vertex without `k` adds no term. An empty sum (no term at all) is `[null]`, as the
 * generic `sum` answers.
 *
 * EXACT ONLY OVER SAFE INTEGERS: every contributed value, every `value · ways` product and the running total must be a
 * safe integer, and no value may be `-0`. Then the weighted sum equals the left fold bit for bit in any order. Anything
 * else (a float, a string, a null, a huge value) DECLINES to the generic path, which also keeps its errors. A missing
 * `else` arm (the traverser passes through) declines.
 */
import { testAsGates } from './choose-arm-count.js';
import { denseWeights } from './dense-weights.js';
import { hopsOf, orderedWalkWeights, startGatesOf } from './element-group-count.js';
import { adjacentEdges, otherEndpoint } from './movement.js';
import type { VertexHop } from './suffix-walk-counts.js';
import { bare, headOf, vertexGateOf } from './walk-count-reduce.js';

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
 * DECLINE (a non-safe-integer value or partial sum). Only "any term at all" is read (an empty sum is `[null]`), so a
 * term COUNT is unobservable: one survived its mutant (item 1016).
 *
 * Item 3498: a one-hop arm emits `props[k]` of each neighbour `adjacentEdges` reaches (the iterator the hop itself
 * walks), skipping a neighbour without `k`. `out().choose(has(k), out().values(n), constant(1)).sum()` ran the arm's
 * sub-plan per traverser (~3 s at 200,000 vertices / fanout 8).
 */
const termOf = (arm: Arm, v: Vertex, graph: Graph): { value: number; some: boolean } | null => {
  if ('constant' in arm) {
    return { value: arm.constant, some: true };
  }

  if (!('hop' in arm)) {
    const x = valueOf(v.properties, arm.key);

    if (x === null) {
      return null;
    }

    return x === undefined ? { value: 0, some: false } : { value: x, some: true };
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
        return null;
      }

      if (x !== undefined) {
        value += x;
        some = true;

        if (!Number.isSafeInteger(value)) {
          return null;
        }
      }
    }

    for (const e of ins ?? []) {
      const x = valueOf(e.from.properties, arm.key);

      if (x === null) {
        return null;
      }

      if (x !== undefined) {
        value += x;
        some = true;

        if (!Number.isSafeInteger(value)) {
          return null;
        }
      }
    }

    return { value, some };
  }

  for (const edge of adjacentEdges(kind, graph, v, labels)) {
    const x = valueOf(otherEndpoint(kind, edge, v).properties, arm.key);

    if (x === null) {
      return null;
    }

    if (x !== undefined) {
      value += x;
      some = true;

      if (!Number.isSafeInteger(value)) {
        return null;
      }
    }
  }

  return { value, some };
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
  // `false` once a term declines (a non-safe-integer value, product or running total).
  const add = (v: Vertex, ways: number): boolean => {
    const term = termOf(passesAll(gates, v) ? yes : no, v, graph);

    if (term === null) {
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
  } else {
    const starts =
      head.label === undefined ? graph.vertices : (graph.verticesByLabel.get(head.label) ?? []);
    const weights: Iterable<readonly [Vertex, number]> =
      hops.length === 0
        ? (function* () {
            for (const v of starts) {
              if (startTest === undefined || startTest(v)) {
                yield [v, 1] as const;
              }
            }
          })()
        : orderedWalkWeights(graph, head.label, hops, startTest);

    for (const [v, ways] of weights) {
      if (!add(v, ways)) {
        return undefined;
      }
    }
  }

  return acc.terms === 0 ? [null] : [acc.total];
};
