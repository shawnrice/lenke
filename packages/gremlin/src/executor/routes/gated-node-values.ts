// Item 3603: `V().<vertex gates>.values(k)` where the gates include an existence filter (`where` / `and` / `not`), as a
// scan with ONE prebuilt gate per vertex — `nodeValuesWhereShortcut`'s scan (item 2025) for any chain `vertexGateOf`
// reads (items 3372 / 3481 / 3601), not only a lone `where(<one hop>)`. `V().and(out(), in()).values(n).sum()` and
// `V().where(out()).where(in()).values(n).sum()` ran the traverser pipeline (94-102 ms, ~485k objects at 200,000
// vertices / fanout 8) where `V().where(out()).values(n).sum()` read 24 on the scan.
//
// A NEW FILE, for `node-values.ts`'s stated reason: edits to the hot values files have moved unrelated rows.
//
// REFUSED, each for its own reason:
// - A `hasLabel` gate: `nodeValuesShortcut`'s note — `seedFromIndex` visits only the labelled vertices where a scan
//   visits all, and the scan never wins there.
// - An index-seekable `has`: the seek is the better route, and this would preempt it (item 1603's rule).
// - A chain with no existence filter: plain `has` chains have their own rungs, and this must not take their plans.
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { allPass } from '../all-pass.js';
import { vertexGateOf } from '../branch/vertex-gate.js';
import { vertexDegreeTestOf } from '../runtime.js';
import { seekWorthTaking } from '../seek/index-seed.js';
import type { NodeValues } from './node-values.js';

/**
 * Item 3620: `where(<hop>.count().is(pred))` as a gate: item 2989's degree test, which the generic `where` step already
 * applies per traverser (`whereSubPlanStep`: a vertex is kept exactly when the test is `true`). `vertexGateOf` cannot
 * build it because the test needs the graph. Census AZ4 `V().where(out().count().is(gt(5))).values(n).sum()` ran the
 * traverser pipeline: 25 ms, ~500k objects at 200,000 vertices.
 */
const degreeGateOf = (step: Step, graph: Graph): ((v: Vertex) => boolean) | undefined => {
  if (step.kind !== 'where' || !('plan' in step) || step.plan === undefined) {
    return undefined;
  }

  const test = vertexDegreeTestOf(step.plan, graph);

  return test === undefined ? undefined : (v) => test(v) === true;
};

let gatedScans = 0;

/** How many value scans ran under a gate chain (item 3603): a test's evidence of the route. */
export const gatedNodeValuesForTest = (): number => gatedScans;

export const gatedNodeValues = (plan: Plan, graph: Graph): NodeValues | undefined => {
  const { steps } = plan;
  const [source] = steps;
  const proj = steps.at(-1);

  if (
    steps.length < 3 ||
    source.kind !== 'V' ||
    (source.ids?.length ?? 0) > 0 ||
    proj?.kind !== 'values' ||
    proj.keys.length !== 1
  ) {
    return undefined;
  }

  const mid = steps.slice(1, -1);

  if (!mid.some((s) => s.kind === 'where' || s.kind === 'and' || s.kind === 'not')) {
    return undefined;
  }

  const gates: ((v: Vertex) => boolean)[] = [];

  for (const step of mid) {
    if (step.kind === 'hasLabel') {
      return undefined;
    }

    if (
      step.kind === 'has' &&
      seekWorthTaking(step, graph.vertexPropertyIndex, graph.verticesById.size)
    ) {
      return undefined;
    }

    const gate = vertexGateOf(step) ?? degreeGateOf(step, graph);

    if (gate === undefined) {
      return undefined;
    }

    gates.push(gate);
  }

  const [only] = gates;
  const pass = gates.length === 1 ? only : (v: Vertex): boolean => allPass(gates, v);
  const [key] = proj.keys;

  gatedScans += 1;

  // `forEach` with one visitor: a calling `for…of` over the Map view materializes `{ value, done }` per vertex in a
  // mixed process (items 3560 / 3587). `values(k)` emits a vertex's value exactly when `k in props`.
  const drain = (): unknown[] => {
    const out: unknown[] = [];

    graph.verticesById.forEach((v) => {
      if (pass(v)) {
        const props = v.properties;

        if (key in props) {
          out.push(props[key]);
        }
      }
    });

    return out;
  };

  return {
    [Symbol.iterator]: () => drain()[Symbol.iterator](),
    drain,
    count: (): number => {
      let n = 0;

      graph.verticesById.forEach((v) => {
        if (pass(v) && key in v.properties) {
          n += 1;
        }
      });

      return n;
    },
  };
};

/**
 * The same scan with a RESIDUAL after `values(k)` (a reducer, `count`, …), handed to `fusedProjectedResidual` as
 * `scanWhereValuesResidual` (item 2026) hands its prefix. `undefined` when there is no residual (the rows rung above
 * owns that plan).
 */
export const gatedValuesResidual = (
  plan: Plan,
  graph: Graph,
): { values: NodeValues; rest: readonly Step[] } | undefined => {
  const { steps } = plan;
  const at = steps.findIndex((s) => s.kind === 'values');

  if (at < 2 || at === steps.length - 1) {
    return undefined;
  }

  const values = gatedNodeValues(withSteps(plan, steps.slice(0, at + 1)), graph);

  return values === undefined ? undefined : { values, rest: steps.slice(at + 1) };
};
