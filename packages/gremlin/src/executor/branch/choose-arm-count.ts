/**
 * Item 3258: `V()[.hasLabel(L)]<vertex hops>.choose(<vertex filters>, A[, B]).count()` as a WEIGHTED count over the
 * reached vertices: each reached vertex contributes, once per walk reaching it, how many results its arm yields.
 * `out().choose(has(k), out(), constant(0)).count()` ran `chooseStep`'s sub-plans per traverser (3189 ms at 200,000
 * vertices / fanout 8).
 *
 * THE TEST is item 3225's chain of vertex GATES (`has`, `hasKey`, `hasNot`, `hasLabel`): `choose` takes `then` exactly
 * when the test sub-plan yields, and a chain of element filters yields the vertex or nothing.
 *
 * THE ARMS, as a per-vertex result count:
 * - `constant(c)`: 1, whatever `c` is (a count never reads it);
 * - `values(k)` (one key): 1 when `k in props` (`projectValues`' own test), else 0;
 * - one bare vertex hop: its degree, item 2989's `vertexDegreeOf` (with item 2987's multi-type guard; parallel edges
 *   count, as they yield);
 * - a MISSING `else`: the traverser passes through, 1.
 * Anything else declines. A count is order-free and the total is a sum of non-negative integers, checked safe.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { hopsOf, startGatesOf, walkWeights } from '../aggregate/element-group-count.js';
import { bare, headOf, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { allPass } from '../all-pass.js';
import { vertexDegreeOf } from '../runtime.js';

const COUNT: Step = { kind: 'count' };

/** An arm's per-vertex result count, or `undefined` when the arm is not one of the shapes above. */
const armCountOf = (plan: Plan | undefined, graph: Graph): ((v: Vertex) => number) | undefined => {
  if (plan === undefined) {
    return () => 1;
  }

  const [only] = plan.steps;

  if (plan.steps.length !== 1) {
    return undefined;
  }

  if (only.kind === 'constant') {
    return () => 1;
  }

  if (only.kind === 'values' && only.keys.length === 1 && bare(only, ['keys'])) {
    const [key] = only.keys;

    return (v) => (key in v.properties ? 1 : 0);
  }

  const degree = vertexDegreeOf({ ...plan, steps: [only, COUNT] }, graph);

  return degree === undefined ? undefined : (v) => degree(v) ?? Number.NaN;
};

/**
 * Item 3289: a `values(k).is(P)[.is(Q)…]` test as vertex gates. `choose` only asks whether the test YIELDS, and it
 * yields exactly when the vertex owns `k` (`values`' own `k in props`) and `props[k]` matches every predicate — the
 * `has(k, P)` of item 3255's argument, plus `hasKey(k)` because `has` may keep a vertex MISSING `k` (a `neq` matches
 * `undefined`) where `values(k)` yields nothing. A key `Object.prototype` carries is left alone (the settled
 * prototype-key class: `in` sees it, `hasKey` may not). Any other test is returned as written.
 */
export const testAsGates = (steps: readonly Step[]): readonly Step[] => {
  const [first, ...rest] = steps;

  if (
    first?.kind !== 'values' ||
    first.keys.length !== 1 ||
    !bare(first, ['keys']) ||
    first.keys[0] in Object.prototype ||
    rest.length === 0 ||
    !rest.every((s) => s.kind === 'is' && bare(s, ['pred']))
  ) {
    return steps;
  }

  const [key] = first.keys;

  return [
    { kind: 'hasKey', keys: [key] },
    ...rest.map((s): Step => ({
      kind: 'has',
      key,
      pred: (s as Extract<Step, { kind: 'is' }>).pred,
    })),
  ];
};

/** `degree-where-count.ts`'s `denseWeights`, passed in (as `chooseConstantSum` takes `vertexTestOf`): no import cycle. */
type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
  gates?: undefined,
  startTest?: (v: Vertex) => boolean,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

export const chooseArmCount = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const choose: Step | undefined = steps.at(-2);
  const count = steps.at(-1);

  if (
    head === undefined ||
    choose?.kind !== 'choose' ||
    !bare(choose, ['test', 'thenPlan', 'elsePlan']) ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return undefined;
  }

  const hopEnd = steps.length - 2;
  // Item 3384: vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one).
  // `hasLabel(Q).has(k, lt(50)).out(E).choose(has(k), out(E), in(E)).count()` read 457 ms at 200,000 vertices /
  // fanout 8, against the ungated 37.
  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined) {
    return undefined;
  }

  const { from, startTest } = start;
  const hops = from === hopEnd ? [] : hopsOf(plan, from, hopEnd);
  const yes = armCountOf(choose.thenPlan, graph);
  const no = armCountOf(choose.elsePlan, graph);
  const gates = testAsGates(choose.test.steps).map(vertexGateOf);

  if (
    hops === undefined ||
    yes === undefined ||
    no === undefined ||
    gates.length === 0 ||
    !gates.every((g) => g !== undefined)
  ) {
    return undefined;
  }

  const tests = gates as ((v: Vertex) => boolean)[];
  const starts =
    head.label === undefined ? graph.vertices : (graph.verticesByLabel.get(head.label) ?? []);
  let total = 0;
  const dense =
    hops.length === 0 ? undefined : denseWeights(graph, head.label, hops, undefined, startTest);

  // The dense CSR weights when the tables are there (as `degreeWhereCount`), the per-vertex `Map` walk otherwise.
  if (dense !== undefined) {
    const { vtx, ways } = dense;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      const w = ways[slot];

      if (w !== 0) {
        const v = vtx[slot];

        total += w * (allPass(tests, v) ? yes(v) : no(v));
      }
    }

    return Number.isSafeInteger(total) ? [total] : undefined;
  }

  // Built only here: `walkWeights` is EAGER, and computing it before the dense check cost ~250 ms on every run.
  const weights: Iterable<readonly [Vertex, number]> =
    hops.length === 0
      ? (function* () {
          for (const v of starts) {
            if (startTest === undefined || startTest(v)) {
              yield [v, 1] as const;
            }
          }
        })()
      : walkWeights(graph, head.label, hops, startTest);

  for (const [v, ways] of weights) {
    total += ways * (allPass(tests, v) ? yes(v) : no(v));
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
