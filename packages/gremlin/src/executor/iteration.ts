import type { Graph, Vertex } from '@lenke/core';
import { ErrorCode, LenkeError } from '@lenke/errors';

import type { Plan, Step } from '../ast.js';
import {
  finishGroupReducer,
  type GroupReducerAcc,
  type GroupReducerKind,
  newGroupReducerAcc,
  stepGroupReducer,
} from './aggregation.js';
import { applyPlanToStream } from './dispatch.js';
import { adjacentEdges, otherEndpoint, soleTypeBucket } from './movement.js';
import { optionalSingleHop } from './optional-hop.js';
import {
  extend,
  hasAny,
  incLoops,
  isEdge,
  isEmptyPlan,
  isVertex,
  type RunContext,
  startTraverser,
  type Traverser,
  tupleKey,
  vertexDegreeOf,
} from './runtime.js';

/**
 * Per-`repeat()` cap on the total traversers its body produces. A
 * `repeat(both())` with no `until`/`times` on a cyclic or dense graph grows the
 * frontier multiplicatively each level (bounded only by the 100-iteration cap,
 * which bounds depth, not work), so it can exhaust memory long before it stops.
 * Past this budget we raise `ResourceExhausted` rather than hang/OOM.
 */
const REPEAT_BUDGET = 1_000_000;

export const unionStep = function* (
  stream: Iterable<Traverser<unknown>>,
  plans: readonly Plan[],
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  // union() runs each branch over the WHOLE incoming stream and concatenates the results
  // arm-by-arm — NOT per element. A reducing barrier in an arm (`count()`, `limit(1)`,
  // `fold()`) therefore reduces the whole stream: `V().union(limit(1), count())` yields one
  // vertex then the total count, matching TinkerPop and the native branch. (coalesce/choose/
  // optional below stay PER-ELEMENT — they route each traverser individually.)
  const all = [...stream];

  for (const plan of plans) {
    yield* applyPlanToStream(plan, all, graph, ctx);
  }
};

/**
 * `coalesce`'s FIRST arm, when it is a single vertex step — the fused half (item 1629).
 *
 * WHY ONLY THE FIRST. `coalesce` emits the output of the first arm that produces anything, so
 * only arm 0 runs for every incoming traverser; the rest run just for the rows arm 0 missed. On the
 * shape that matters — `coalesce(out(T), identity())`, the "hop or keep what you had" spelling — arm
 * 0 succeeds for every vertex with an out-edge, so fusing it reaches almost every row while fusing
 * the others would reach almost none.
 *
 * Item 1480 measured `V().coalesce(out(T), identity()).values(k)` at **20.2x** the unwrapped hop
 * (item 1628 re-measured it at 12.4x) and identified the cause: the sub-plan runs the generic
 * traverser pipeline, and the fused walks are source-anchored so they structurally cannot reach it.
 * `optionalSingleHop` + `soleTypeBucket` are the composable form items 1627/1628 built.
 *
 * `plans[0]` IS LOAD-BEARING AND WAS NOT TESTED UNTIL THE MUTANT SAID SO. Reading the LAST arm
 * instead survived the whole file, because in every shape there the last arm is `identity()`, which
 * this refuses — so the fast arm never engaged and the two readings agreed. The separating shape has
 * a first arm the fusion refuses and a last arm it would accept
 * (`coalesce(out(E).out(E), out(F))`), where the mutant runs arm 1's hop as if it were arm 0 and the
 * two-hop arm never runs. Pinned now.
 */
const coalesceFirstHop = (
  plans: readonly Plan[],
): { kind: 'out' | 'in' | 'both'; labels: readonly string[] } | undefined =>
  plans.length === 0 ? undefined : optionalSingleHop(plans[0]);

/**
 * Item 3595: a `coalesce` whose every option is ONE step, a single-key `values(k)` or a `constant(c)`, picked per
 * traverser without running a sub-plan. Each is a one-to-one map: `projectValues` yields `extend(t, props[k])` exactly
 * when the traverser is an element and `k in props` (a stored `undefined` included), and `constant` always yields
 * `extend(t, c)`. So the first option that yields is the first present key, or the first constant, and the general
 * loop's eager sub-plan per option (a generator chain, a one-element source array and a spread per traverser) is pure
 * overhead. `V().coalesce(values(k), constant(-1)).groupCount()` allocated 2.7M objects at 200,000 vertices.
 */
export type PickOption = { key: string; value?: undefined } | { key?: undefined; value: unknown };

export const pickOptionsOf = (plans: readonly Plan[]): readonly PickOption[] | undefined => {
  const options: PickOption[] = [];

  for (const plan of plans) {
    const [only] = plan.steps;

    if (plan.steps.length !== 1) {
      return undefined;
    }

    if (only.kind === 'values' && only.keys.length === 1) {
      options.push({ key: only.keys[0] });
    } else if (only.kind === 'constant') {
      options.push({ value: only.value });
    } else {
      return undefined;
    }
  }

  return options;
};

let pickedCoalesces = 0;

/** How many `coalesce` steps took the picked arm (item 3595): a test's evidence of the route. */
export const pickedCoalescesForTest = (): number => pickedCoalesces;

const pickedCoalesce = function* (
  stream: Iterable<Traverser<unknown>>,
  options: readonly PickOption[],
): Iterable<Traverser<unknown>> {
  pickedCoalesces += 1;

  for (const t of stream) {
    const x = t.value;
    const props = isVertex(x) || isEdge(x) ? x.properties : undefined;

    for (const option of options) {
      if (option.key === undefined) {
        yield extend(t, option.value);
        break;
      }

      if (props !== undefined && option.key in props) {
        yield extend(t, props[option.key]);
        break;
      }
    }
  }
};

export const coalesceStep = function* (
  stream: Iterable<Traverser<unknown>>,
  plans: readonly Plan[],
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  const picked = pickOptionsOf(plans);

  if (picked !== undefined) {
    yield* pickedCoalesce(stream, picked);

    return;
  }

  const firstHop = coalesceFirstHop(plans);

  for (const t of stream) {
    /**
     * THE FAST ARM IS LAZY WHERE THE GENERAL LOOP IS EAGER, and that is safe for THIS shape only
     * — `optional-hop.ts`'s argument, which applies verbatim. The eager `[...]` below means the
     * whole arm runs before any row is yielded, so making it lazy reorders side effects relative to
     * downstream consumption; item 1480 declined exactly that for the general case and
     * `sideeffect-in-branch.test.ts` exists because the interaction matters. A single vertex step
     * has no side effects, so for this shape the two orders are indistinguishable.
     *
     * AND AN EMPTY BUCKET FALLS THROUGH TO THE REMAINING ARMS, NOT TO ALL OF THEM. Re-running arm
     * 0 would be answer-equivalent and wasteful; `plans.slice(1)` is what the general loop does after
     * arm 0 produces nothing. The `from` index is the whole correctness question in this branch.
     */
    /**
     * `isVertex` IS A FALLBACK AND IT IS REDUNDANT — the mutant removing it SURVIVED, correctly. A
     * non-vertex has no `adjFrom`/`adjTo`, so the bucket is empty and the fast arm falls through to
     * arm 1; and arm 0 IS that hop, which yields nothing for a non-vertex on the general path too
     * (`traverseToVertex` is lenient). Kept because that agreement rests on `traverseToVertex` being
     * lenient — documented in `optional-hop.ts` and able to change — and item 475's rule is that
     * "redundant" and "untested" have opposite fixes.
     */
    const direct =
      firstHop === undefined || !isVertex(t.value)
        ? undefined
        : soleTypeBucket(t.value, firstHop.kind, firstHop.labels);
    let from = 0;

    if (direct !== undefined) {
      const { set, forward } = direct;
      let any = false;

      for (const e of set) {
        any = true;

        yield extend(t, forward ? e.to : e.from);
      }

      if (any) {
        continue; // arm 0 produced output — `coalesce` takes the first that does
      }

      from = 1; // arm 0 was empty; the general loop would move on to arm 1
    }

    for (let i = from; i < plans.length; i++) {
      const out = [...applyPlanToStream(plans[i], [t], graph, ctx)];

      if (out.length > 0) {
        yield* out;
        break;
      }
    }
  }
};

export const optionalStep = function* (
  stream: Iterable<Traverser<unknown>>,
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  for (const t of stream) {
    const out = [...applyPlanToStream(plan, [t], graph, ctx)];

    if (out.length > 0) {
      yield* out;
    } else {
      yield t;
    }
  }
};

export const chooseStep = function* (
  stream: Iterable<Traverser<unknown>>,
  test: Plan,
  thenPlan: Plan,
  elsePlan: Plan | undefined,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  for (const t of stream) {
    const branch = hasAny(applyPlanToStream(test, [t], graph, ctx)) ? thenPlan : elsePlan;

    if (branch) {
      yield* applyPlanToStream(branch, [t], graph, ctx);
    } else {
      // Per TinkerPop spec: if test fails and no elsePlan, traverser passes
      // through unchanged (identity behavior).
      yield t;
    }
  }
};

// --- Repeat -------------------------------------------------------------

/*
 * DEPTH-FIRST `repeat()` (owner ruling 2026-12-13, item 2476's question).
 *
 * The breadth-first loop below collects one WHOLE level before running the next, so its live set is the widest
 * level — b^depth traversers, exactly what holding every output row costs (item 2476). Nothing in `repeat`'s
 * semantics needs the level whole: `until`, `emit`, `times`, `loops()` and the work budget are all per traverser
 * or a running total. The only thing level order buys is EMIT ORDER, and walk order is not contracted
 * (decided 2026-11-22).
 *
 * BATCHED, so the body's generator chain is built once per `DFS_BATCH` traversers rather than once per
 * traverser. The stack holds one suspended body generator per level, each fed at most `DFS_BATCH` inputs, so
 * the live set is O(depth x DFS_BATCH) whatever the branching.
 *
 * ONLY WHEN IT CANNOT CHANGE THE ANSWER. A body that holds state ACROSS its input stream sees a whole level
 * breadth-first and a batch depth-first: `repeat(out().dedup())` dedups per level today and would dedup per
 * batch, and `repeat(out().where(without('x')).store('x'))` prunes by what has been visited, which depends on
 * visit order. So the body must be per-traverser at stream level (no barrier, no global-scope slice or
 * reducer), and nothing anywhere in body, `until` or `emit` may touch side-effect state, run a host lambda,
 * mutate, or sample. `depthFirstSafe` decides that once per step; anything it refuses keeps the
 * breadth-first loop.
 */
const DFS_BATCH = 256;

/** The A/B switch. Off reproduces the breadth-first loop exactly; kept so a regression can be bisected. */
const REPEAT_DEPTH_FIRST = true;

/** Per-traverser at STREAM level: each input's outputs depend on that input alone. */
const STREAM_SAFE: ReadonlySet<string> = new Set([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'outV',
  'inV',
  'bothV',
  'otherV',
  'has',
  'hasLabel',
  'hasId',
  'hasKey',
  'hasNot',
  'hasLabelAnd',
  'hasValue',
  'simplePath',
  'cyclicPath',
  'is',
  'identity',
  'none',
  'values',
  'valueMap',
  'elementMap',
  'propertyMap',
  'properties',
  'value',
  'id',
  'label',
  'path',
  'constant',
  'loops',
  'as',
  'select',
  'selectColumn',
  'project',
  'math',
  'where',
  'and',
  'or',
  'not',
  'filter',
  'optional',
  'coalesce',
  'choose',
  'local',
  'map',
  'flatMap',
  'branch',
  'unfold',
  'fail',
]);

/** Reducers and slices that are per-traverser ONLY in local scope. */
const LOCAL_SCOPE_SAFE: ReadonlySet<string> = new Set([
  'take',
  'skip',
  'range',
  'tail',
  'count',
  'sum',
  'min',
  'max',
  'mean',
  'order',
]);

/** Order-sensitive anywhere, even inside a per-element sub-plan: shared state, host code, writes, randomness. */
const NEVER_DEPTH_FIRST: ReadonlySet<string> = new Set([
  'store',
  'aggregate',
  'sideEffect',
  'sideEffectFn',
  'mapFn',
  'flatMapFn',
  'filterFn',
  'foldFn',
  'cap',
  'subgraph',
  'sack',
  'withSack',
  'addV',
  'addE',
  'property',
  'drop',
  'sample',
  'inject',
  'match',
  'shortestPath',
  'pageRank',
  'connectedComponent',
  'peerPressure',
]);

const isPlanLike = (v: unknown): v is Plan =>
  typeof v === 'object' && v !== null && Array.isArray((v as { steps?: unknown }).steps);

/** Every sub-plan a step carries, read from the AST fields that hold one (never a generic walk: a `constant` can hold a Vertex). */
const subPlans = (step: Step): Plan[] => {
  const s = step as Record<string, unknown>;
  const out: Plan[] = [];

  for (const f of [
    'plan',
    'body',
    'until',
    'emit',
    'test',
    'thenPlan',
    'elsePlan',
    'default',
    'target',
  ]) {
    if (isPlanLike(s[f])) {
      out.push(s[f]);
    }
  }

  for (const f of ['plans', 'patterns']) {
    const arr = s[f];

    if (Array.isArray(arr)) {
      for (const p of arr) {
        if (isPlanLike(p)) {
          out.push(p);
        }
      }
    }
  }

  for (const f of ['bys', 'options']) {
    const arr = s[f];

    if (Array.isArray(arr)) {
      for (const b of arr) {
        const p = (b as { plan?: unknown } | null)?.plan;

        if (isPlanLike(p)) {
          out.push(p);
        }
      }
    }
  }

  return out;
};

/** Safe inside a PER-ELEMENT scope (a `where`/`local`/`by()` sub-plan, `until`, `emit`): no order-sensitive step anywhere. */
const perElementSafe = (plan: Plan): boolean =>
  plan.steps.every((st) => !NEVER_DEPTH_FIRST.has(st.kind) && subPlans(st).every(perElementSafe));

/** Safe at STREAM level: per-traverser steps only, and every sub-plan safe in its own scope. */
const streamSafe = (plan: Plan): boolean =>
  plan.steps.every((st) => {
    if (NEVER_DEPTH_FIRST.has(st.kind)) {
      return false;
    }

    if (st.kind === 'union') {
      // union runs each arm over the WHOLE incoming stream, so an arm is at stream level too.
      return st.plans.every(streamSafe);
    }

    if (st.kind === 'repeat') {
      return depthFirstSafe(st);
    }

    const scoped = (st as { scope?: string }).scope === 'local' && LOCAL_SCOPE_SAFE.has(st.kind);

    return (STREAM_SAFE.has(st.kind) || scoped) && subPlans(st).every(perElementSafe);
  });

const depthFirstVerdict = new WeakMap<object, boolean>();

const depthFirstSafe = (step: Extract<Step, { kind: 'repeat' }>): boolean => {
  let v = depthFirstVerdict.get(step);

  if (v === undefined) {
    v =
      streamSafe(step.body) &&
      (step.until === undefined || perElementSafe(step.until)) &&
      (step.emit === undefined || perElementSafe(step.emit));
    depthFirstVerdict.set(step, v);
  }

  return v;
};

type TraverserTest = ((t: Traverser<unknown>) => boolean) | undefined;

/**
 * The breadth-first loop's stopping and emitting rules, as per-traverser tests. MIRRORS `repeatBreadthFirst`'s
 * setup line for line — `times` (default 100), an empty `until` meaning none, an empty `emit` meaning all, and the
 * two placement flags — and the wide-graph tests in `repeat-depth-first.test.ts` hold the two to the same answers.
 */
const depthFirstRules = (
  step: Extract<Step, { kind: 'repeat' }>,
  graph: Graph,
  ctx: RunContext,
): {
  maxIterations: number;
  emitBeforeTest: TraverserTest;
  emitAfterTest: TraverserTest;
  untilBeforeTest: TraverserTest;
  untilAfterTest: TraverserTest;
  yieldFinalFrontier: boolean;
} => {
  const hasUntil = step.until !== undefined && !isEmptyPlan(step.until);
  const hasEmit = step.emit !== undefined;
  const emitAll = hasEmit && step.emit !== undefined && isEmptyPlan(step.emit);
  const emitBefore = step.emitBefore === true;
  const untilBefore = hasUntil && step.untilBefore === true;
  const matchesEmit = (t: Traverser<unknown>): boolean =>
    emitAll || hasAny(applyPlanToStream(step.emit!, [t], graph, ctx));
  const untilMatches = (t: Traverser<unknown>): boolean =>
    hasAny(applyPlanToStream(step.until!, [t], graph, ctx));

  return {
    maxIterations: step.times ?? 100,
    emitBeforeTest: hasEmit && emitBefore ? matchesEmit : undefined,
    emitAfterTest: hasEmit && !emitBefore ? matchesEmit : undefined,
    untilBeforeTest: untilBefore ? untilMatches : undefined,
    untilAfterTest: hasUntil && !untilBefore ? untilMatches : undefined,
    yieldFinalFrontier: !hasUntil && (!hasEmit || emitBefore),
  };
};

type DfsFrame = {
  readonly it: Iterator<Traverser<unknown>>;
  /** The level an item from `it` ENTERS: 0 for the input, i + 1 for the body's output at level i. */
  readonly level: number;
  readonly fromBody: boolean;
};

/**
 * The breadth-first loop's per-traverser rules, applied depth first. An item entering level `i` is, in order:
 * yielded by the final-frontier rule if `i` reached the cap; pre-emitted; stopped by a pre-`until`; else fed to
 * the body. A body output is, in order: counted against the budget; post-emitted; stopped by a post-`until`; else
 * it enters level `i + 1`. These are the same tests the breadth-first loop makes on the same traversers, so the
 * output is the same multiset and only its order differs.
 */
const repeatDepthFirst = function* (
  stream: Iterable<Traverser<unknown>>,
  step: Extract<Step, { kind: 'repeat' }>,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  const {
    emitAfterTest,
    emitBeforeTest,
    maxIterations,
    untilAfterTest,
    untilBeforeTest,
    yieldFinalFrontier,
  } = depthFirstRules(step, graph, ctx);
  const { body } = step;
  // The input is materialized as the breadth-first loop does, so upstream steps run to completion first exactly as
  // before; only the levels below it change walk order.
  const input = [...stream].map(incLoops);
  const stack: DfsFrame[] = [{ it: input[Symbol.iterator](), level: 0, fromBody: false }];
  let work = 0;

  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    const batch: Traverser<unknown>[] = [];
    let exhausted = false;

    while (batch.length < DFS_BATCH) {
      const r = top.it.next();

      if (r.done === true) {
        exhausted = true;
        break;
      }

      let t = r.value;

      if (top.fromBody) {
        work += 1;

        if (work > REPEAT_BUDGET) {
          throw new LenkeError(
            'repeat() exceeded the traversal budget; add a tighter until()/times()',
            { code: ErrorCode.ResourceExhausted },
          );
        }

        t = incLoops(t);

        if (emitAfterTest?.(t) === true) {
          yield t;
        }

        if (untilAfterTest?.(t) === true) {
          yield t;
          continue;
        }
      }

      if (top.level >= maxIterations) {
        if (yieldFinalFrontier) {
          yield t;
        }

        continue;
      }

      if (emitBeforeTest?.(t) === true) {
        yield t;
      }

      if (untilBeforeTest?.(t) === true) {
        yield t;
        continue;
      }

      batch.push(t);
    }

    if (exhausted) {
      stack.pop();
    }

    if (batch.length > 0) {
      stack.push({
        it: applyPlanToStream(body, batch, graph, ctx)[Symbol.iterator](),
        level: top.level + 1,
        fromBody: true,
      });
    }
  }
};

/** `repeat()`: depth first when {@link depthFirstSafe} admits the step, else the breadth-first loop. */
export const repeatStep = (
  stream: Iterable<Traverser<unknown>>,
  step: Extract<Step, { kind: 'repeat' }>,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> =>
  REPEAT_DEPTH_FIRST && depthFirstSafe(step)
    ? repeatDepthFirst(stream, step, graph, ctx)
    : repeatBreadthFirst(stream, step, graph, ctx);

const repeatBreadthFirst = function* (
  stream: Iterable<Traverser<unknown>>,
  step: Extract<Step, { kind: 'repeat' }>,
  graph: Graph,
  // The enclosing run's context — threaded into the body (and until/emit)
  // sub-plans so a side-effect step inside the loop (`subgraph`/`store`/
  // `aggregate`) writes to the OUTER side-effect scope a downstream `cap(key)`
  // reads. Without it the body ran in a fresh context and its side-effects
  // silently vanished (a transitive-`subgraph` blast radius came back empty).
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  // Cap iterations to `times` if given; else 100 to avoid runaway. `times(n)` is a plain
  // count here (a while-do bound), so `times(0)` runs ZERO iterations. This DELIBERATELY
  // differs from TinkerPop, where a `.times()` placed AFTER `repeat(...)` is do-while and
  // `repeat(out()).times(0)` runs ONE iteration (a well-known TinkerPop surprise). lenke
  // keeps the intuitive count semantics; only `times(0)` observes the difference (`times`
  // ≥ 1 agree). Both lenke engines match each other.
  const maxIterations = step.times ?? 100;
  // `until(plan)` empty means "no until" — let `times` be the only stopper.
  // `emit(plan)` empty means "emit every traverser at every level".
  const hasUntil = step.until !== undefined && !isEmptyPlan(step.until);
  const hasEmit = step.emit !== undefined;
  const emitAll = hasEmit && step.emit !== undefined && isEmptyPlan(step.emit);
  const emitBefore = step.emitBefore === true;

  const matchesEmit = (t: Traverser<unknown>): boolean => {
    if (emitAll) {
      return true;
    }

    return hasAny(applyPlanToStream(step.emit!, [t], graph, ctx));
  };

  // `until` placement (TinkerPop): pre-form `until(cond).repeat(body)` checks
  // BEFORE the body (while-do — a satisfier never enters the body); the default
  // post-form `repeat(body).until(cond)` checks AFTER the body (do-while — the
  // body runs at least once). Distinguished by the AST `untilBefore` flag.
  const untilBefore = hasUntil && step.untilBefore === true;
  const untilAfter = hasUntil && !untilBefore;
  const untilMatches = (t: Traverser<unknown>): boolean =>
    hasAny(applyPlanToStream(step.until!, [t], graph, ctx));

  let frontier: Traverser<unknown>[] = [...stream].map(incLoops);
  let work = 0;

  for (let i = 0; i < maxIterations && frontier.length > 0; i++) {
    // Pre-form emit (TinkerPop's `emit(...).repeat(body)`): emit before each
    // body application, including the input traverser at level 0.
    if (hasEmit && emitBefore) {
      for (const t of frontier) {
        if (matchesEmit(t)) {
          yield t;
        }
      }
    }

    // while-do: check `until` BEFORE the body — a satisfier exits without ever
    // running the body.
    let advancing = frontier;

    if (untilBefore) {
      advancing = [];

      for (const t of frontier) {
        if (untilMatches(t)) {
          yield t;
        } else {
          advancing.push(t);
        }
      }
    }

    // Advance the frontier through the body (in the ENCLOSING ctx, so
    // side-effects inside the body reach the outer scope).
    const stepped: Traverser<unknown>[] = [];

    for (const t of applyPlanToStream(step.body, advancing, graph, ctx)) {
      work += 1;

      if (work > REPEAT_BUDGET) {
        throw new LenkeError(
          'repeat() exceeded the traversal budget; add a tighter until()/times()',
          { code: ErrorCode.ResourceExhausted },
        );
      }

      stepped.push(incLoops(t));
    }

    // Post-form emit (TinkerPop's default `repeat(body).emit(...)`): emit every
    // body output. The final iteration's output is emitted here, so with an
    // until stopper no additional post-loop yield is needed.
    if (hasEmit && !emitBefore) {
      for (const t of stepped) {
        if (matchesEmit(t)) {
          yield t;
        }
      }
    }

    // do-while: check `until` AFTER the body — a satisfier exits; the rest loop.
    if (untilAfter) {
      const cont: Traverser<unknown>[] = [];

      for (const t of stepped) {
        if (untilMatches(t)) {
          yield t;
        } else {
          cont.push(t);
        }
      }

      frontier = cont;
    } else {
      frontier = stepped;
    }
  }

  // Post-loop yield rules:
  //   - With `until()` (either placement): traversers exit via the until-yield
  //     above; nothing more.
  //   - With post-form emit: every body output was already emitted; nothing more.
  //   - With pre-form emit: pre-emit caught input + intermediates, but the
  //     final body output never had a "next iteration" to be pre-emitted, so
  //     yield it here.
  //   - With no emit: yield the final frontier (the natural repeat result).
  if (!hasUntil && (!hasEmit || emitBefore)) {
    yield* frontier;
  }
};

// `local` runs the sub-plan against each traverser independently, so steps
// like `count()` or `fold()` operate per-traverser instead of over the whole
// stream.
/**
 * Item 3021: `local(outE|inE|bothE(T…).values(w).<reducer>())` over a vertex — one vertex's own edge reduction — read
 * straight from its adjacency instead of running the sub-plan per traverser (a one-element array, the dispatch walk,
 * a generator per step). The edges are `adjacentEdges`' (the iterator the edge step walks), in its order, and each
 * PRESENT `w` goes through the group reducers (`stepGroupReducer`, kept beside the generic reducers it must match),
 * so a float `sum` is the same sum and a string's raise is theirs.
 *
 * AN EMPTY OR ALL-NULL VERTEX IS ANSWERED HERE TOO, and that was MEASURED rather than assumed: a draft declined
 * there (running the sub-plan), and its mutant SURVIVED because the generic reducers emit exactly what
 * `finishGroupReducer` gives — `null` for `sum` / `mean` / `min` / `max`, `0` / the emitted count for `count`.
 * `local-edge-reduce.test.ts` pins those generic values directly, so a change to either side fails there.
 *
 * REJECTED, WITH ITS NUMBERS (item 3032): a rung for `V().local(<this reduction>).<reducer>()` that skipped the generic
 * `local` stream and fed the per-vertex values straight to `aggregateNumber` / `aggregateComparable` measured 248-257 ->
 * 229-232 ms at 200,000 vertices / fanout 8, ~8%, under the whole-row noise floor. The stream around this reduction
 * is not the cost; THIS reduction is (1.6M edge reads through `adjacentEdges` generators). Do not re-attempt the outer
 * fusion without first making the per-vertex read cheaper.
 *
 * Admitted: one edge step (any labels), ONE `values` key, a `sum` / `mean` / `min` / `max` / `count` reducer with no
 * scope. A non-vertex value declines too.
 */
const LOCAL_REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max', 'count']);

const localEdgeShapes = new WeakMap<
  Plan,
  {
    kind: 'outE' | 'inE' | 'bothE' | 'out' | 'in' | 'both';
    labels: readonly string[];
    key: string;
    reducer: GroupReducerKind;
  } | null
>();

const localEdgeShapeOf = (plan: Plan) => {
  let shape = localEdgeShapes.get(plan);

  if (shape === undefined) {
    const [hop, read, reduce, ...rest] = plan.steps;

    shape =
      rest.length === 0 &&
      // Item 3061: a VERTEX hop too, reading the neighbour's property (`local(out().values(n).max())`).
      (hop?.kind === 'outE' ||
        hop?.kind === 'inE' ||
        hop?.kind === 'bothE' ||
        hop?.kind === 'out' ||
        hop?.kind === 'in' ||
        hop?.kind === 'both') &&
      read?.kind === 'values' &&
      read.keys.length === 1 &&
      reduce !== undefined &&
      LOCAL_REDUCERS.has(reduce.kind) &&
      (reduce as { scope?: unknown }).scope === undefined
        ? {
            kind: hop.kind,
            labels: hop.labels,
            key: read.keys[0],
            reducer: reduce.kind as GroupReducerKind,
          }
        : null;
    localEdgeShapes.set(plan, shape);
  }

  return shape;
};

/** The per-value reduction, or `undefined` when the plan is not the shape; the function declines (`undefined`) on a non-vertex. */
const DENSE_AFTER = 256;

/**
 * What a local reduction answers for a vertex whose neighbourhood held NO value (owner ruling Q1, item 3727): `sum` /
 * `mean` / `min` / `max` over nothing emit no row, so `local(...)` emits nothing for that vertex. Compared by identity.
 */
export const NO_ROW: { value: unknown } = Object.freeze({ value: undefined });

export const localEdgeReduceOf = (
  plan: Plan,
  graph: Graph,
  ctx?: RunContext,
  /*
   * Item 3672: a caller that reads `.value` at once and keeps nothing (item 3626's visitor) gets ONE result box,
   * rewritten per vertex, instead of a fresh `{ value }` per vertex (census BFv1: ~1 object per start, 205k a run).
   * `localStep` keeps the default: its memo map RETAINS each result.
   */
  reuse = false,
): ((value: unknown) => { value: unknown } | undefined) | undefined => {
  const shape = localEdgeShapeOf(plan);

  if (shape === null) {
    return undefined;
  }

  const { kind, labels, key, reducer } = shape;
  const factory = ctx?.neighbourExtremum;
  const box: { value: unknown } = { value: null };
  const result = reuse
    ? (x: unknown): { value: unknown } => {
        box.value = x;

        return box;
      }
    : (x: unknown): { value: unknown } => ({ value: x });
  /*
   * Item 3075's dense read for a vertex-hop min / max (see `dense-neighbour-extremum.ts` for why the order is free and
   * when it declines a vertex), as a SEPARATE closure: every other shape keeps the exact closure it had, since a
   * bigger closure measured ~3% on the untouched `sum` row ([[ts-closure-size-is-load-bearing]]).
   */
  const exact = (value: Vertex, acc: GroupReducerAcc): { value: unknown } => {
    // Item 3061: for a VERTEX hop the value is the NEIGHBOUR's, reached by `otherEndpoint` exactly as
    // `traverseToVertex` reaches it, over the same edges in the same order (so a float `sum` keeps its bits).
    for (const edge of adjacentEdges(kind, graph, value, labels)) {
      const x =
        kind === 'outE' || kind === 'inE' || kind === 'bothE'
          ? edge.properties[key]
          : otherEndpoint(kind, edge, value).properties[key];

      if (x !== undefined) {
        stepGroupReducer(reducer, acc, x);
      }
    }

    // No value at all: no row (Q1). Only nulls: `null`, as `finishGroupReducer` answers.
    return reducer !== 'count' && acc.emitted === 0
      ? NO_ROW
      : result(finishGroupReducer(reducer, acc));
  };

  // Item 3172: a `sum` takes the dense read too, over exactly ONE named label. The tables list an edge carrying two
  // labels once per label it matches, which `min` / `max` ignore and a sum counts twice — for a two-label hop AND for
  // an UNTYPED one (the untyped table holds every label's bucket). Caught by this item's own test before it shipped:
  // `local(out().values(n).sum())` diverged on two-label edges with the first cut's `labels.length <= 1`.
  const denseSum = reducer === 'sum' && labels.length === 1;

  if (
    factory === undefined ||
    (reducer !== 'min' && reducer !== 'max' && !denseSum) ||
    (kind !== 'out' && kind !== 'in' && kind !== 'both')
  ) {
    return (value) => (isVertex(value) ? exact(value, newGroupReducerAcc()) : undefined);
  }

  // Item 3076: the tables cover the whole graph, so they are built only after DENSE_AFTER vertices — `V(id).local(…)`
  // must not pay O(E) for one vertex. Which path a vertex takes never changes its value.
  let dense: ((v: Vertex, take: (x: number) => void) => boolean) | undefined;
  let seen = 0;

  // Item 3607: the per-vertex STATE lives here, reset per vertex, and the two `take` callbacks are built ONCE: `dense`
  // calls `take` synchronously and returns before the next vertex, so nothing outlives the call. Per vertex this read
  // built an accumulator, a callback closure and its scope (`V().local(out(E).values(n).sum()).count()`: 1.69M objects
  // at 200,000 vertices, ~8 per vertex). The `{ value }` result stays fresh: `localStep`'s memo map retains it.
  const shared = newGroupReducerAcc();
  const takeShared = (x: number): void => {
    stepGroupReducer(reducer, shared, x);
  };
  let total = 0;
  let magnitude = 0;
  let n = 0;
  let integral = true;
  const takeSum = (x: number): void => {
    integral &&= Number.isSafeInteger(x);
    total += x;
    magnitude += Math.abs(x);
    n += 1;
  };

  return (value) => {
    if (!isVertex(value)) {
      return undefined;
    }

    if (dense === undefined && (seen += 1) > DENSE_AFTER) {
      dense = factory(graph, kind, labels, key);
    }

    /*
     * Item 3172: the dense `sum` answers only when every value it reaches is a SAFE INTEGER and their absolute sum stays
     * within 2^53, where integer addition is exact and so ORDER-FREE (the tables read neighbours in bucket order, the
     * exact iterator in adjacency order). A probe found the two orders IDENTICAL for every hop tried, so the two gates
     * guard a reorder nothing reaches today; mutating them changes no answer, and they are kept as a guard on a future
     * table order. Otherwise the vertex goes to the exact iterator with a fresh accumulator (the walk fed the locals).
     * No value reached is `null`, as `finishGroupReducer` answers.
     */
    if (denseSum) {
      total = 0;
      magnitude = 0;
      n = 0;
      integral = true;

      const answered = dense?.(value, takeSum);

      // Nothing taken is left to the exact walk (item 3727): the tables carry numbers only, so they cannot tell a
      // neighbourhood with no value (no row) from one holding only nulls (`null`), and the walk can.
      return answered === true && integral && magnitude <= Number.MAX_SAFE_INTEGER && n > 0
        ? result(total)
        : exact(value, newGroupReducerAcc());
    }

    shared.emitted = 0;
    shared.folded = 0;
    shared.sum = 0;
    shared.best = undefined;

    // The fallback reads the SAME accumulator, as before: whatever `dense` stepped before declining stays stepped.
    // As the dense `sum`: a vertex the tables reached no value for is left to the exact walk (item 3727).
    return dense?.(value, takeShared) === true && shared.emitted > 0
      ? result(finishGroupReducer(reducer, shared))
      : exact(value, shared);
  };
};

export const localStep = function* (
  stream: Iterable<Traverser<unknown>>,
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
  memoize = false,
): Iterable<Traverser<unknown>> {
  // Item 2989: `local(<hop>.count())` over a vertex is its DEGREE; `count()` emits a FRESH traverser, as here.
  const degree = vertexDegreeOf(plan, graph);
  // Item 3021: `local(<edge step>.values(w).<reducer>())` from the vertex's own adjacency; it declines per traverser.
  const reduced = degree === undefined ? localEdgeReduceOf(plan, graph, ctx) : undefined;
  /*
   * Item 3071: the reduction is a function of the VERTEX alone (its adjacency and its neighbours' properties), so it is
   * computed once per distinct vertex in this stream. After a hop the stream repeats vertices — 1.6M traversers over
   * 200,000 vertices at fanout 8 — and `out().local(out().values(n).max()).sum()` read 4524 ms doing every one. A
   * raise happens at the first traverser that reaches the faulting vertex, as before.
   */
  //
  // ONLY WHEN THE STREAM CAN REPEAT A VERTEX (`memoize`, set by `markLocalMemo` when a hop precedes this step): a stream
  // fed straight from the source never repeats, and the memo then only costs (+3-26% on `V().local(…)` rows, measured).
  // An adaptive probe was tried first and rejected: on a structured graph the first thousand traversers after a hop
  // can all be distinct, which switched the memo off where it was worth 4.5x.
  const memo = memoize ? new Map<unknown, { value: unknown } | undefined>() : undefined;
  const reduceOnce = (value: unknown): { value: unknown } | undefined => {
    if (memo === undefined) {
      return reduced?.(value);
    }

    if (memo.has(value)) {
      return memo.get(value);
    }

    const r = reduced?.(value);

    memo.set(value, r);

    return r;
  };

  for (const t of stream) {
    const d = degree?.(t.value);
    const r = d === undefined && reduced !== undefined ? reduceOnce(t.value) : undefined;

    if (d !== undefined) {
      yield startTraverser(d);
    } else if (r === undefined) {
      yield* applyPlanToStream(plan, [t], graph, ctx);
    } else if (r !== NO_ROW) {
      yield startTraverser(r.value);
    }
  }
};

// `branch(test).option(v, plan)...none(plan)` — per traverser, run the test
// plan, take its first result, and route to the matching option's plan
// (deep-equality on `match`), else `default` if present.
export const branchStep = function* (
  stream: Iterable<Traverser<unknown>>,
  test: Plan,
  options: readonly { match: unknown; plan: Plan }[],
  defaultPlan: Plan | undefined,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  // Match option keys by VALUE, not identity — TinkerPop keys `.option()` through a
  // Map (Java `.equals`), so a list/map/temporal pick token matches a structurally-equal
  // option key even though it is a distinct object. `tupleKey` is the same value-keying
  // dedup/group use (sorted-key maps, one numeric type), so equal values share a key.
  // Precomputed once per branch, not per traverser.
  const optionKeys = options.map((opt) => tupleKey([opt.match]));

  for (const t of stream) {
    let testResult: unknown = undefined;
    let sawResult = false;

    for (const r of applyPlanToStream(test, [t], graph, ctx)) {
      testResult = r.value;
      sawResult = true;
      break;
    }

    let matched: Plan | undefined;

    if (sawResult) {
      const key = tupleKey([testResult]);
      const i = optionKeys.indexOf(key);

      if (i !== -1) {
        matched = options[i].plan;
      }
    }

    const target = matched ?? defaultPlan;

    if (target) {
      yield* applyPlanToStream(target, [t], graph, ctx);
    }
  }
};
