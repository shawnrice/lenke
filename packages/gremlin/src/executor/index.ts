import type { Graph, Vertex } from '@lenke/core';
import { ErrorCode, LenkeError } from '@lenke/errors';

import {
  anyMayFault,
  EDGE_STEP_BITS,
  EFF_CHECKED,
  EFF_PREFIX,
  FILTER_WRAPPER_BITS,
  KIND_BITS,
  maskOfSteps,
  planMutates,
  stepReadsPath,
} from '../ast.js';
import { tagsObservedFrom, withSteps } from '../ast.js';
import type { By, Plan, Predicate, Step } from '../ast.js';
import { normalizeAggregateCapCount } from './aggregate/aggregate-cap-count.js';
import { normalizeAggregateCapUnfold } from './aggregate/aggregate-cap-unfold.js';
import { normalizeDedupeBeforeValueMap } from './aggregate/dedupe-before-projection.js';
import { denseNeighbourExtremum } from './aggregate/dense-neighbour-extremum.js';
import { edgeEndpointsDedupCount } from './aggregate/edge-endpoints-dedup.js';
import { edgeKeyGroupCount } from './aggregate/edge-key-group-count.js';
import { edgeLabelGroupCount } from './aggregate/edge-label-group-count.js';
import { normalizeEdgeSourceDedup } from './aggregate/edge-source-dedup.js';
import {
  edgeSourceReduce,
  edgeSourceTestCount,
  edgeStepReduce,
} from './aggregate/edge-step-reduce.js';
import {
  denseOrderedArrays,
  elementGroupCount,
  hopsOf,
  walkWeights,
} from './aggregate/element-group-count.js';
import { groupEdgeValues } from './aggregate/group-edge-values.js';
import { hopValuesDedupe } from './aggregate/hop-values-dedupe.js';
import { localFirstReduce } from './aggregate/local-first-reduce.js';
import { normalizeLocalSumSum } from './aggregate/local-sum-sum.js';
// Public API of the gremlin executor.
//
// `run(plan, graph)` is the primary entry point — runs a plan and yields the
// final traverser values. `toArray` and `toSet` are eager terminals.
//
// Implementation lives in sibling files: `runtime.ts` for shared types
// and helpers, `dispatch.ts` for the kind-routing switch + recursive
// `applyPlanToStream`, and per-category files (`movement.ts`, `filters.ts`,
// `aggregation.ts`, etc.) for the step-impl generators.
import { localValueExtremum } from './aggregate/local-value-extremum.js';
import { normalizeMapOneToLocal } from './aggregate/map-one-to-local.js';
import { mathValuesReduce } from './aggregate/math-values-reduce.js';
import { reachableDedupCount } from './aggregate/reachable-dedup-count.js';
import { slicedHopDedupCount } from './aggregate/sliced-hop-dedup-count.js';
import { normalizeUniqueStartDedupe } from './aggregate/unique-start-dedupe.js';
import { bare as bareStep, headOf, walkCountReduce } from './aggregate/walk-count-reduce.js';
import {
  barrierProjectedBag,
  barrierProjectedStore,
  countProjectedBag,
  countProjectedWalk,
  dedupeCountProjectedWalk,
  dedupeProjectedWalk,
  filteredProjectedWalk,
  foldProjectedList,
  foldProjectedMinMax,
  foldProjectedNumeric,
  fusableProjectedAggregate,
  fusableProjectedBagCap,
  fusableProjectedBagCount,
  fusableProjectedBarrier,
  fusableProjectedCount,
  fusableProjectedDedupe,
  fusableProjectedDedupeCount,
  fusableProjectedFold,
  fusableProjectedOrder,
  fusableProjectedOrderTail,
  fusableProjectedTail,
  elementTopKProjectedWalk,
  fusableProjectedElementTopK,
  fusableProjectedTopK,
  fusableValuesAggregate,
  fusableValuesTopK,
  fusedProjectedOrder,
  tailProjectedWalk,
  topKProjectedWalk,
  fusedValuesAggregate,
  fusedValuesTopK,
} from './aggregation.js';
import type { GroupReducerKind } from './aggregation.js';
import { branchValueHop } from './branch/branch-value-hop.js';
import { normalizeChooseGateAsUnion } from './branch/choose-gate-union.js';
import { chooseHopValues } from './branch/choose-hop-values.js';
import { chooseTestValues } from './branch/choose-test-values.js';
import { chooseWalkCount } from './branch/choose-walk-count.js';
import { coalesceHopCount } from './branch/coalesce-hop-count.js';
import { coalesceHopValues } from './branch/coalesce-hop-values.js';
import { degreeWhereCount, denseWeights } from './branch/degree-where-count.js';
import { midTagSelect } from './branch/mid-tag-select.js';
import { normalizeOptionalAtMostOneBeforeCount } from './branch/optional-at-most-one.js';
import { optionalHopValues } from './branch/optional-hop-values.js';
import { normalizeOrderBySelectKey } from './branch/order-by-select-key.js';
import { pickedCoalesceReduce } from './branch/picked-coalesce-reduce.js';
import { normalizeProjectSelectValues } from './branch/project-select-values.js';
import { normalizeSelectByKeyCount } from './branch/select-by-key-count.js';
import { normalizeSelectStartReversed } from './branch/select-start-reversed.js';
import { taggedHopValues } from './branch/tagged-hop-values.js';
import { taggedNeqCount } from './branch/tagged-neq-count.js';
import { groupByCountKey, taggedStartGroupCount } from './branch/tagged-start-group-count.js';
import { unionCountSplit, unionSumSplit } from './branch/union-count-split.js';
import { applyStep } from './dispatch.js';
import { hasAnyLabel } from './label-any.js';
import { matchStep } from './match.js';
import { edgeOrderPage } from './order/edge-order-page.js';
import { hopTail } from './order/hop-tail.js';
import { normalizeLocalLimitOneBeforeCount } from './order/local-limit-one.js';
import { localRangeCount } from './order/local-range-count.js';
import { normalizeOrderByKeyThenValues } from './order/order-by-key-values.js';
import { projectOrderPage } from './order/project-order-page.js';
import {
  bothVCountSplit,
  coalesceZeroSumSplit,
  constantSumSplit,
  groupCountTailSplit,
  labelDedupeCountSplit,
  localCountSumSplit,
  reducerIsSplit,
  skipCountSplit,
  orderSumSplit,
  pathCountSumSplit,
} from './order/skip-count.js';
import { vertexOrderPage } from './order/vertex-order-page.js';
import { weightedElementTopK } from './order/weighted-element-top-k.js';
import { weightedProjectedTopK } from './order/weighted-top-k.js';
import {
  fusableProjectedGroupCount,
  groupCountShortcut,
  groupFoldOverWalk,
  groupOverWalk,
  groupOverWeighted,
  tallyProjectedGroupCount,
} from './projection.js';
import { absenceSplit } from './rewrite/absence-split.js';
import { emptyLabelCut } from './rewrite/empty-label-cut.js';
import { normalizeFlatMapInline } from './rewrite/flat-map-inline.js';
import { countShortcut, expandRepeats } from './routes/count-shortcut.js';
import { cyclicPathShortcut } from './routes/cyclic-path-shortcut.js';
import { gatedNodeValues, gatedValuesResidual } from './routes/gated-node-values.js';
import { gatedWalkCount } from './routes/gated-walk-count.js';
import { hopValuesCsr } from './routes/hop-values-csr.js';
import type { NodeValues } from './routes/node-values.js';
import {
  edgeValuesShortcut,
  idSeededValuesShortcut,
  nodeValuesDedupeShortcut,
  nodeValuesShortcut,
  labelSeededValuesFusion,
  nodeValuesWhereShortcut,
  scanValuesResidual,
  scanBagValuesShortcut,
  scanWhereHasKeyCountResidual,
  scanWhereValuesDedupe,
  valuesIsShortcut,
  valuesTailShortcut,
  scanWhereValuesResidual,
  seededNodeCountShortcut,
  seededNodeValuesShortcut,
  unindexedHasValuesShortcut,
} from './routes/node-values.js';
import { CURSOR_CHUNK } from './routes/walk-cursor.js';
import type { RunContext } from './runtime.js';
import {
  evalBy,
  keyToBy,
  newContext,
  normalizeBys,
  planReadsPath,
  startTraverser,
  type Traverser,
  unwrap,
} from './runtime.js';
import { seedFromIndex, tailIsOrderFree } from './seek/index-seed.js';
import { applySource } from './sources.js';
import {
  edgeFilteredChainCount,
  optionalChainReduce,
} from './traverse/edge-filtered-chain-count.js';
import { edgeFilteredHopValues } from './traverse/edge-filtered-hop-values.js';
import { hopChainValuesShortcut } from './traverse/hop-chain-values.js';
import type { HopValues, HopWalk } from './traverse/hop-values.js';
import { hopValuesShortcut } from './traverse/hop-values.js';
import {
  labelAccessorShortcut,
  labelHasValuesResidual,
  labelHasValuesShortcut,
  unindexedHasValuesResidual,
} from './traverse/label-has-values.js';
import { normalizePathByKeyCount } from './traverse/path-by-key-count.js';
import { pathHopValues } from './traverse/path-hop-values.js';
import { normalizePropertiesValue } from './traverse/properties-value.js';
import { normalizePureSideEffect } from './traverse/pure-side-effect.js';
import { repeatEmitCount } from './traverse/repeat-emit-count.js';
import { startFilteredHopValues } from './traverse/start-filtered-hop-values.js';
import { twoHopPathCount } from './traverse/two-hop-path-count.js';
import { normalizeValuesIsToHas } from './traverse/values-is-has.js';

/**
 * Fault on a plan that is invalid whatever the data.
 *
 * `path().id()` cannot succeed on any graph: a path is not an Element, so it has
 * no id and no label. TinkerPop types `IdStep<S extends Element>` and does
 * `traverser.get().id()`, which on a path is a bare `ClassCastException` once
 * the generic is erased ("ImmutablePath cannot be cast to ...Element"). Both
 * engines used to return null instead — agreeing with each other, and with
 * nothing else.
 *
 * Checked on the STEP LIST rather than per traverser, so it costs one scan and
 * no walk. That is also what makes it expressible here at all: at RUNTIME a path
 * is a plain array, indistinguishable from what `fold()` produces, but the
 * `path` STEP is not.
 *
 * `DataException` — an ISO data exception covers "a type mismatch in an
 * operation", which is what this is. Not a syntax error: the traversal parses
 * fine. Not `InvalidValue`: that means a value outside the LPG property-value
 * model, and a path is a perfectly good value that simply has no id. The Rust
 * engine raises the same code from the same check.
 *
 * Only through steps that pass the traverser's value on UNCHANGED — `unfold()`
 * turns a path into its elements, and `id()` on those is fine, so a scan that
 * merely looked for a later `id()` would reject working traversals.
 */
/**
 * Fault, statically, on an aggregate/sort/vertex-move applied to the WRONG frontier
 * KIND — mirroring the native engine, whose parser rejects these at parse time.
 *
 * The engine is a static planner (it faults at parse); pure-TS is a streaming executor
 * that would otherwise fault only at RUNTIME when a bad value flows through — so the two
 * diverge on an EMPTY frontier (`g.V().out('NOPE').sum()` never sees a vertex, so a
 * runtime check gives null while the engine still faults). This pass restores symmetry by
 * classifying the frontier kind from the step chain (exactly what the engine's parser
 * does) and faulting up front, regardless of data:
 *
 *  - `sum`/`min`/`max`/`mean` (global) and a bare `order()` / direction-only `order().by(desc)`
 *    over a graph ELEMENT (vertex/edge): a Vertex/Edge is not a number and has no natural
 *    order — TinkerPop faults; project with `values('<key>')` / `order().by('<key>')`.
 *  - `inV`/`outV`/`bothV`/`otherV` on a NON-edge frontier: these move to an edge's endpoint,
 *    so they require an edge traverser (`g.V().otherV()` is invalid; use `outE().otherV()`).
 *
 * Conservative: the frontier is only 'vertex'/'edge'/'scalar' when KNOWN; branch/collection/
 * map producers reset it to 'unknown', where nothing faults — a missed fault is safe, a false
 * one would break a valid query. Code is `E_SYNTAX`, matching the engine's parse-time fault.
 */
type Frontier = 'vertex' | 'edge' | 'scalar' | 'path' | 'map' | 'unknown';

// path()/tree() produce a Path/Tree — not an Element. An element step applied to one throws
// in TinkerPop (an ImmutablePath is not a Vertex/Edge), verified against gremlin-console:
// `path().out()`, `path().values('x')`, `path().sum()` all ClassCastException. `unfold()`
// turns the path into its elements and `count`/`fold`/`limit`/`order`/… consume/preserve it.
const PATH_PRODUCERS = new Set(['path', 'tree']);
const PATH_INCOMPATIBLE = new Set([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'inV',
  'outV',
  'bothV',
  'otherV',
  'values',
  'value',
  'valueMap',
  'propertyMap',
  'properties',
  'property',
  'key',
  'id',
  'label',
  'has',
  'hasNot',
  'hasLabel',
  'hasId',
  'hasKey',
  'hasValue',
  'sum',
  'min',
  'max',
  'mean',
]);

const VERTEX_STEPS = new Set(['V', 'out', 'in', 'both', 'inV', 'outV', 'bothV', 'otherV', 'addV']);
const EDGE_STEPS = new Set(['E', 'outE', 'inE', 'bothE', 'addE']);
const SCALAR_STEPS = new Set([
  'values',
  'value',
  'id',
  'label',
  'count',
  'sum',
  'min',
  'max',
  'mean',
  'math',
  'loops',
  // inject() prepends literal values (strings/numbers) to the stream, so the frontier is
  // no longer purely elements — a following navigation/projection faults, exactly as native
  // rejects `inject('x').outV()` and TinkerPop throws (the literal is not an element).
  'inject',
]);

// Element-type algebra (rejected statically, matching native's parse-time rejection and
// TinkerPop's runtime ClassCastException — verified against gremlin-console):
//  - out/in/both (adjacency) + outE/inE/bothE (edge hops) navigate FROM a vertex.
//  - inV/outV/bothV/otherV (endpoints) move to an edge's endpoint, so need an edge.
//  - values/value/id/label/properties/… read off an ELEMENT.
// count/fold/sum/… are stream reducers, valid on ANY frontier (`V().count().count()` → [1]).
const ADJ_OR_HOP = new Set(['out', 'in', 'both', 'outE', 'inE', 'bothE']);
const PROJECTION = new Set([
  'values',
  'value',
  'id',
  'label',
  'properties',
  'propertyMap',
  'valueMap',
  'elementMap',
  'key',
]);
// Steps whose output is DEFINITELY a Map, the same five the native engine marks (`current_is_map` set in its
// `elementmap` / `valuemap` / `propertymap` / `project` / `groupcount` arms). An element projection after one
// faults (owner ruling 2026-12-09, item 3171), as TinkerPop 3.7.3 throws (`ClassCastException` to `Element`).
// `group` and a multi-label `select` also yield Maps but are left `unknown`: a missed fault is safe, and native
// does not mark them definite either.
const MAP_STEPS = new Set(['elementMap', 'valueMap', 'propertyMap', 'project', 'groupCount']);
// Frontier-PRESERVING filters / barriers / side-effects / writes-that-pass-through.
const PRESERVE_STEPS = new Set([
  'has',
  'hasLabel',
  'hasId',
  'hasKey',
  'hasNot',
  'hasValue',
  'hasLabelAnd',
  'where',
  'and',
  'or',
  'not',
  'is',
  'dedupe',
  'take',
  'skip',
  'range',
  'tail',
  'order',
  'as',
  'simplePath',
  'cyclicPath',
  'aggregate',
  'store',
  'barrier',
  'sample',
  'sideEffect',
  'sideEffectFn',
  'filter',
  'filterFn',
  'identity',
  'none',
  'withSack',
  'drop',
  'property',
  'repeat',
]);

// Everything not classified (maps/collections/branches/OLAP/ambiguous) resets to 'unknown',
// where nothing faults — a missed fault is safe; a false positive would break a valid query.
const nextFrontier = (kind: Step['kind'], prev: Frontier): Frontier => {
  if (VERTEX_STEPS.has(kind)) {
    return 'vertex';
  }

  if (EDGE_STEPS.has(kind)) {
    return 'edge';
  }

  if (PATH_PRODUCERS.has(kind)) {
    return 'path';
  }

  if (SCALAR_STEPS.has(kind)) {
    return 'scalar';
  }

  if (MAP_STEPS.has(kind)) {
    return 'map';
  }

  return PRESERVE_STEPS.has(kind) ? prev : 'unknown';
};

const isElement = (f: Frontier): boolean => f === 'vertex' || f === 'edge';

// An optional()/branch body ALWAYS produces one output per element when it ends in `count`
// or `fold` (an empty group → 0 / []) or is a bare id()/label()/path() projection — the
// identity fallback is then dead and the branch takes the body's frontier. (A leading hop
// can drop rows, so `out().id()` is NOT always-producing.) NOT `sum` / `mean` / `min` / `max`:
// over nothing they emit NO row (owner ruling Q1, item 3727), so the fallback is live.
const AGG_TERMINAL = new Set(['count', 'fold']);
const bodyAlwaysProduces = (steps: readonly Step[]): boolean => {
  if (steps.length === 0) {
    return false;
  }

  const last = steps[steps.length - 1].kind;

  if (AGG_TERMINAL.has(last)) {
    return true;
  }

  return steps.length === 1 && (last === 'id' || last === 'label' || last === 'path');
};

const EDGE_HOPS = new Set(['outE', 'inE', 'bothE']);

// Whether an EDGE is in scope for `inV`/`outV`/`otherV`, which move to an edge's endpoint
// and so require one. `true` = an edge is reachable, `false` = definitely none, `undefined`
// = unknown (a branch/collection producer — never fault). An edge step establishes it; a
// vertex step or vertex-move (out/inV/…) clears it (the edge, if any, was consumed reaching
// the vertex); a scalar projection (values/label/count) also CLEARS it — a scalar is not an
// edge, so `E().count().inV()` and `E().label().inV()` fault (TinkerPop throws), matching the
// frontier-based checks below. Preserving filters/barriers keep it.
type HasEdge = boolean | undefined;

const EDGE_SOURCE = new Set(['E', 'outE', 'inE', 'bothE', 'addE']);
const VERTEX_MOVE = new Set(['V', 'out', 'in', 'both', 'addV', 'inV', 'outV', 'bothV', 'otherV']);

const nextHasEdge = (kind: Step['kind'], prev: HasEdge): HasEdge => {
  if (EDGE_SOURCE.has(kind)) {
    return true;
  }

  if (VERTEX_MOVE.has(kind)) {
    return false;
  }

  // A scalar producer clears the edge scope (a number/string/id is not an edge).
  if (SCALAR_STEPS.has(kind)) {
    return false;
  }

  return PRESERVE_STEPS.has(kind) ? prev : undefined;
};

// Combine the ending edge-scope of a branch's arms: any arm that DEFINITELY yields a
// non-edge (`false`) makes a following `inV`/`outV` faultable; all-edge arms keep it in
// scope; anything unknown stays unknown (conservative — never fault).
const combineHasEdge = (arms: readonly HasEdge[]): HasEdge => {
  if (arms.some((a) => a === false)) {
    return false;
  }

  if (arms.length > 0 && arms.every((a) => a === true)) {
    return true;
  }

  return undefined;
};

const checkStep = (step: Step, f: Frontier, hasEdge: HasEdge, edgeHasOrigin: boolean): void => {
  const k = step.kind;

  // An element step (navigation / projection / has-filter / numeric reduce) on a PATH
  // frontier — `path().out()`, `path().values('x')`, `path().sum()`, and the same inside or
  // after a branch (`path().union(…, out())`, `coalesce(…, path().out())`). TinkerPop throws
  // (a Path is not an Element) and the native engine rejects it at parse; fault to match.
  if (f === 'path' && PATH_INCOMPATIBLE.has(k)) {
    throw new LenkeError(
      `${k}() is not defined on a path — a path is not an element; unfold() it into its ` +
        `elements first`,
      { code: ErrorCode.Syntax },
    );
  }

  // Adjacency (out/in/both) and edge hops (outE/inE/bothE) navigate FROM a vertex. On a
  // KNOWN edge or scalar frontier the value is not a vertex, so TinkerPop throws and native
  // rejects — fault to match. `unknown` (a branch output that MIGHT be a vertex) never faults.
  if (ADJ_OR_HOP.has(k) && (f === 'edge' || f === 'scalar')) {
    throw new LenkeError(
      `${k}() moves from a vertex, but the frontier is ${f === 'edge' ? 'an edge' : 'a scalar'} — ` +
        `${f === 'edge' ? 'use an endpoint step (inV()/outV()/otherV())' : 'project to a vertex'} ` +
        `before ${k}()`,
      { code: ErrorCode.Syntax },
    );
  }

  // Projections (values/id/label/properties/…) read off an ELEMENT. On a scalar frontier
  // (`V().id().values('x')`, `E().count().label()`) there is no element — TinkerPop throws.
  // ... and on a Map (`elementMap().values('k')`, `project('a').by(n).values('a')`): a Map entry is read with
  // `select(key)`. This used to crash with a raw TypeError (an elementMap row is vertex-SHAPED) or answer nothing.
  if (PROJECTION.has(k) && f === 'map') {
    throw new LenkeError(
      `${k}() reads from a graph element, but the frontier is a map ` +
        `(elementMap()/valueMap()/propertyMap()/project()/groupCount()); read a map entry with select(key)`,
      { code: ErrorCode.Syntax },
    );
  }

  if (PROJECTION.has(k) && f === 'scalar') {
    throw new LenkeError(
      `${k}() reads from a graph element, but the frontier is a projected scalar ` +
        `(values()/id()/label()/count()/inject()); it has no ${k === 'id' || k === 'label' ? k : 'properties'}`,
      { code: ErrorCode.Syntax },
    );
  }

  if (
    (k === 'sum' || k === 'min' || k === 'max' || k === 'mean') &&
    (step as { scope?: string }).scope !== 'local' &&
    isElement(f)
  ) {
    throw new LenkeError(
      `${k}() over graph elements is not supported — a vertex/edge is not a number; ` +
        `project with values('<key>') first`,
      { code: ErrorCode.Syntax },
    );
  }

  if (k === 'order' && isElement(f)) {
    const o = step as { key?: string; bys?: readonly { kind: string }[]; scope?: string };
    // Sorts the RAW element when there is no key projection and either no `by` or a
    // direction-only `by(desc)` (an `identity` By). A `by('<key>')`/`by(<traversal>)`/
    // `by(T.id)` projects a comparable value, so it is fine.
    const sortsRawElement =
      o.scope !== 'local' &&
      !o.key &&
      (!o.bys || o.bys.length === 0 || o.bys.some((b) => b.kind === 'identity'));

    if (sortsRawElement) {
      throw new LenkeError(
        `order() over graph elements is not supported — elements have no natural order; ` +
          `use order().by('<key>')`,
        { code: ErrorCode.Syntax },
      );
    }
  }

  // `inV`/`outV`/`bothV`/`otherV` move to an edge's endpoint, so they require an edge in
  // scope. Fault iff there is DEFINITELY none (`g.V().otherV()`, `g.V().values('x').inV()`);
  // an edge frontier or an edge-derived scalar (`E().label().inV()`) is valid, and an
  // unknown frontier (a branch that might yield edges) never faults. Matches the native
  // engine's parse-time rejection.
  if ((k === 'inV' || k === 'outV' || k === 'bothV' || k === 'otherV') && hasEdge === false) {
    throw new LenkeError(
      `${k}() requires an edge — a vertex has no incident edge to move across; ` +
        `use an edge step (outE()/inE()/bothE()) before ${k}()`,
      { code: ErrorCode.Syntax },
    );
  }

  // `otherV()` is "the endpoint I did NOT arrive from" — it reads the path's reference
  // vertex. Off a BARE edge frontier (`g.E().otherV()`) there is no prior vertex, so it
  // is undefined; TinkerPop throws and the native engine rejects it. `inV`/`outV`/`bothV`
  // name a specific endpoint and stay valid off a bare edge.
  if (k === 'otherV' && f === 'edge' && !edgeHasOrigin) {
    throw new LenkeError(
      `otherV() has no reference vertex off a bare edge frontier — it returns the endpoint ` +
        `not arrived from, but E() provides no origin; reach the edge via a vertex ` +
        `(outE()/inE()/bothE()) first`,
      { code: ErrorCode.Syntax },
    );
  }
};

// Recurse into a step list, tracking the frontier kind. A branch step's sub-traversals
// (union/coalesce arms, an optional/choose body, a choose condition) each START from the
// frontier at the branch — so `V().union(inV(), …)` faults on the vertex-move exactly as
// the native engine's parser does, not just at the top level.
const checkSteps = (
  steps: readonly Step[],
  start: Frontier,
  startHasEdge: HasEdge,
  startEdgeHasOrigin: boolean,
): { f: Frontier; hasEdge: HasEdge } => {
  let f = start;
  let hasEdge = startHasEdge;
  // Whether the current edge frontier was reached THROUGH a vertex (so the path holds a
  // reference vertex for `otherV()`). An edge hop (`outE`/…) sets it; a bare `E()` source
  // clears it. A branch arm inherits it from the frontier at the branch.
  let edgeHasOrigin = startEdgeHasOrigin;

  for (const step of steps) {
    checkStep(step, f, hasEdge, edgeHasOrigin);

    const k = step.kind;

    // A branch's arms each START from the frontier at the branch; the branch's OUTPUT
    // edge-scope is the combination of the arms' endings (so `V().union(outE(), out()).inV()`
    // faults — one arm yields a non-edge — exactly as the native parser rejects it).
    if (k === 'union' || k === 'coalesce') {
      const ends = (step as { plans: readonly Plan[] }).plans.map((p) =>
        checkSteps(p.steps, f, hasEdge, edgeHasOrigin),
      );

      f = 'unknown';
      hasEdge = combineHasEdge(ends.map((e) => e.hasEdge));

      continue;
    }

    if (k === 'optional') {
      // The output is the matched (body) traversers AND the unmatched (pre-body) ones,
      // so combine the body's ending edge-scope with the pre-body scope — UNLESS the body
      // ALWAYS produces (an aggregate reducer, or a bare id()/label()/path()), in which case
      // the identity fallback is dead and optional(<always>) ≡ <always>: the frontier is the
      // body's, matching the native engine (`optional(count()).values('x')` faults on the
      // scalar in both, not just native).
      const bodySteps = (step as { plan: Plan }).plan.steps;
      const body = checkSteps(bodySteps, f, hasEdge, edgeHasOrigin);

      if (bodyAlwaysProduces(bodySteps)) {
        ({ f, hasEdge } = body);
      } else {
        f = 'unknown';
        hasEdge = combineHasEdge([hasEdge, body.hasEdge]);
      }

      continue;
    }

    if (k === 'choose') {
      const c = step as { test: Plan; thenPlan: Plan; elsePlan?: Plan };
      checkSteps(c.test.steps, f, hasEdge, edgeHasOrigin);
      const thenEnd = checkSteps(c.thenPlan.steps, f, hasEdge, edgeHasOrigin);
      const elseEnd = c.elsePlan
        ? checkSteps(c.elsePlan.steps, f, hasEdge, edgeHasOrigin)
        : { f, hasEdge };

      f = 'unknown';
      hasEdge = combineHasEdge([thenEnd.hasEdge, elseEnd.hasEdge]);

      continue;
    }

    if (EDGE_HOPS.has(k)) {
      edgeHasOrigin = true;
    } else if (k === 'E') {
      edgeHasOrigin = false;
    }

    f = nextFrontier(k, f);
    hasEdge = nextHasEdge(k, hasEdge);
  }

  return { f, hasEdge };
};

const assertFrontierTypes = (plan: Plan): void => {
  // THE GATE (item 1507). `checkSteps`' entire frontier walk exists to decide which frontier
  // each step sees, and `checkStep` is the only thing that raises — so a plan with no step that
  // CAN raise cannot fault, and the walk is pure overhead. It was the largest group left after
  // items 1504-1506 at **27.5%** of a 123 ns reused-plan call.
  //
  // `mayFault` PROPAGATES INTO SUB-PLANS, which is load-bearing here and not in the `kinds`
  // mask: this function recurses into union/choose arms, so `V().union(inV())` must still be
  // checked. See {@link stepMayFault}.
  if (!plan.mayFault) {
    return;
  }

  checkSteps(plan.steps, 'unknown', false, false);
};

// Steps that PASS A PATH THROUGH unchanged — the scan keeps looking past them for an
// element step. (KINDS, not names — `limit()` builds a `take`, `dedup()` a `dedupe`.)
const PATH_PASSTHROUGH = new Set([
  'take',
  'skip',
  'range',
  'tail',
  'sample',
  'dedupe',
  'order',
  'barrier',
  'as',
  'identity',
  'simplePath',
  'cyclicPath',
]);

// Steps that require an ELEMENT (a vertex/edge). Applied straight to a PATH they throw in
// TinkerPop (`ImmutablePath cannot be cast to Element/Edge/Vertex`) — a path is not an
// element. Verified on gremlin-console: `path().values(...)`, `.hasLabel(...)`, `.inV()`,
// `.out(...)`, `.id()`/`.label()` all ClassCastException. `unfold()` (turns a path into
// its elements), `count`/`fold`/etc CONSUME the path and end the scan.
const ELEMENT_STEP_ON_PATH = new Set([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'inV',
  'outV',
  'bothV',
  'otherV',
  'values',
  'value',
  'valueMap',
  'propertyMap',
  'properties',
  'property',
  'key',
  'id',
  'label',
  'has',
  'hasNot',
  'hasLabel',
  'hasId',
  'hasKey',
  'hasValue',
]);

/**
 * Drop a single-label `hasLabel(L)` that keeps EVERY element — the plan-level form of the
 * tautology short-circuit the native engine's `IsLabeled` evaluator has (item E78).
 *
 * WHY HERE, AND WHY IT MATTERS SO MUCH. Every shortcut in `run` matches a plan PREFIX that starts
 * at the source: `countShortcut` wants `V()` plus one or two steps, `hopValuesShortcut` wants
 * exactly `V().out(T).values(k)`, `groupCountShortcut` wants `V().groupCount()`. A leading
 * `hasLabel` is one step too many for all of them, so it does not merely cost its own
 * per-element test — it drops the whole query onto the traverser pipeline. Measured at 100,000
 * vertices / 500,000 edges, one case per process (item 540):
 *
 * ```text
 *   V().out('KNOWS').values('age')                         65.24 ms
 *   V().hasLabel('Person').out('KNOWS').values('age')     134.40      2.1x
 *   V().out('KNOWS').dedupe().count()                       3.39
 *   V().hasLabel('Person').out('KNOWS').dedupe().count()  102.63     30.3x
 * ```
 *
 * Every vertex carries `Person`, so each pair asks the SAME question. Item 538's index seed does
 * remove the step, but only AFTER the shortcuts have already declined — which is why removing it
 * from the plan FIRST is the fix rather than another arm per shortcut.
 *
 * SOUNDNESS. `hasLabel(L)` keeps an element iff it carries `L`, so when the label's bucket holds
 * every live element the step keeps everything and removing it changes no answer. The bucket
 * holds only live elements (`deIndexEdgeLabel` removes an emptied entry), and `vertexCount` /
 * `edgeCount` are the live counts — the same pair `buildNodeCount` uses for its unconstrained
 * answer. A MULTI-label `hasLabel` is not considered: it is already a union and a vacuous one
 * would need every element to carry at least one of the names, which is a different test for a
 * rarer shape.
 *
 * GATED ON `tracksPath`, like `hopValuesShortcut`: with `path()` in the plan a step's output is
 * recorded, so removing one could change what a path contains. Nothing here is worth that.
 *
 * An EMPTY graph is left alone (`count === 0` would make every label vacuous, which is true but
 * means the plan is empty anyway) so the rule reads as "the bucket IS the whole set" rather than
 * as an accident of zero.
 *
 * WHAT MUTATION SAYS ABOUT THESE CONDITIONS, recorded because five of six mutants survived and a
 * survivor nobody explains is indistinguishable from a missing test. Exactly ONE is load-bearing:
 *
 *   - `bucket.size === total` — CAUGHT, and loudly (15 failures): without it every label is
 *     dropped and the filters stop filtering.
 *   - the single-label restriction — survives, and is conservatism. If `labels[0]`'s bucket is
 *     the whole set then so is the UNION, so dropping a multi-label whose first name is vacuous
 *     is sound; if it is not, the size test declines anyway. Kept because "a vacuous union" is a
 *     different test and this one would read as if it had performed it.
 *   - the LEADING-run restriction (`cut`) — survives. A vacuous VERTEX label is in fact droppable
 *     after a hop too, because the hop's endpoints are a subset of the vertices and a label every
 *     vertex carries keeps all of them. Kept because the reasoning depends on the stream still
 *     holding vertices, which this function does not check.
 *   - the `tracksPath` gate — survives. A filter step appends nothing to a path in either engine,
 *     so removing one is invisible there. Kept as the cheaper assumption.
 *   - using the EDGE bucket for an `E()` source — survives, because the vertex map simply misses
 *     on an edge-type name and the step is kept. Correct by accident rather than by the lookup,
 *     so the branch stays.
 *   - skipping the empty graph — survives, since every query over one answers empty anyway.
 */
/**
 * `or(has(k, a), has(k, b), …)` as the single step `has(k, within(a, b, …))`, or `undefined`
 * (item 1312).
 *
 * THIS IS ONE OF THE FOUR CANONICAL INDEX-SEEDING BUGS CLAUDE.md NAMES BY EXAMPLE —
 * "`k = $a OR k = $b` vs `k IN [$a, $b]`" — and it is the cross-surface asymmetry this repo keeps
 * paying for: ISO-GQL has folded it since item 1269 (`membershipFromEqChain`) and the Gremlin
 * surface never did. A user picks one language, so the gap cost half of them, exactly as items
 * 1035/1038 then 1043/1044 did for their lever.
 *
 * Item 1305's probe measured the pair at 7.15x net of its null control: the `or` runs a sub-plan
 * per branch per element where the membership form is one step the filter rungs recognise.
 *
 * EVERY BRANCH must be exactly one `has` on the SAME key with an `eq` predicate. Each condition
 * refuses a real non-equivalence rather than an unusual spelling: a branch on a different key is a
 * disjunction across keys and not a membership; a non-`eq` predicate (`gt`, `within`, a regex) does
 * not reduce to a value list; and a branch of two steps is a conjunction inside the disjunction.
 *
 * Equivalence verified against the or-chain on a fixture covering the cases that usually break a
 * value list — `null`, `NaN`, `0` against `false` (no coercion), mixed string/number, a
 * single-value `or`, and under `count()`. All nine agreed, which also confirms `within` and `eq`
 * share one equality: `has(k, v)` routes a bare value through `eq()` itself, so the step's
 * predicate is always a predicate object and never a raw value.
 */
/**
 * `or(hasLabel(a), hasLabel(b))` is `hasLabel(a, b)` — and the same for `hasId` and `hasKey`.
 *
 * Item 1332, the same mechanism as item 1331 one step along: `or` applies a sub-plan PER TRAVERSER
 * PER BRANCH, so the spread spelling pays that machinery where the merged one runs a single
 * element-local filter. Measured at 1,000,000 vertices, the group alone, three runs:
 * `hasLabel(a,b)` ~86 ms against `or(hasLabel, hasLabel)` ~158-163 — **~1.85x**. In the full sweep
 * it reads 2.02x, and at 200,000 it sat under the probe's 1 ms floor and was never compared at all.
 *
 * ALL THREE ARE ANY-OF, which is what makes merging them a concatenation:
 *
 *     hasLabel   labels.some(l => v.labels.has(l))
 *     hasId      ids.includes(v.id)
 *     hasKey     keys.some(k => k in bag)
 *
 * so "matches a, or matches b" IS "matches one of [a, b]". `hasLabelAnd` is a DIFFERENT step kind
 * and is not eligible; nor is `has`, whose own `or`-chain fold is {@link membershipFromOrChain}
 * beside this one.
 *
 * AND UNLIKE ITEM 1331, THIS NEEDS NO ELEMENT-STREAM GATE — measured, not assumed. All three
 * filters return FALSE for a non-element, and `or` does not INVERT that false the way `not` does,
 * so both spellings reject a non-element identically. `notfold-soundness-check.ts` carries the
 * reading: element 2 and 2, after `properties()` 0 and 0, after `values()` 0 and 0. The fold that
 * DID need a gate inverted; this one does not, and that is the whole difference.
 */
const ANY_OF_FIELD = {
  hasLabel: 'labels',
  hasId: 'ids',
  hasKey: 'keys',
} as const;

type AnyOfKind = keyof typeof ANY_OF_FIELD;

const isAnyOfKind = (kind: Step['kind']): kind is AnyOfKind => kind in ANY_OF_FIELD;

const anyOfFoldFromOr = (step: Step): Step | undefined => {
  if (step.kind !== 'or' || step.plans.length < 2) {
    return undefined;
  }

  let kind: AnyOfKind | undefined;
  const merged: unknown[] = [];
  const seen = new Set<unknown>();

  for (const branch of step.plans) {
    if (branch.steps.length !== 1) {
      return undefined;
    }

    const [only] = branch.steps;

    if (!isAnyOfKind(only.kind)) {
      return undefined;
    }

    // Every branch must be the SAME kind: `or(hasLabel(a), hasId(x))` is not a merge of either
    // list, and mixing them would silently answer a different question.
    const { kind: branchKind } = only;

    if (kind === undefined) {
      kind = branchKind;
    } else if (kind !== branchKind) {
      return undefined;
    }

    const values = (only as unknown as Record<string, readonly unknown[]>)[ANY_OF_FIELD[only.kind]];

    for (const value of values) {
      // Duplicates are harmless to `some`/`includes` but cost a comparison each, and dropping
      // them keeps the merged list the size the spelling implies.
      if (!seen.has(value)) {
        seen.add(value);
        merged.push(value);
      }
    }
  }

  if (kind === undefined) {
    return undefined;
  }

  return { kind, [ANY_OF_FIELD[kind]]: merged } as unknown as Step;
};

const membershipFromOrChain = (step: Step): Step | undefined => {
  if (step.kind !== 'or' || step.plans.length < 2) {
    return undefined;
  }

  let key: string | undefined;
  const values: unknown[] = [];

  for (const branch of step.plans) {
    if (branch.steps.length !== 1) {
      return undefined;
    }

    const [only] = branch.steps;

    if (only.kind !== 'has' || only.pred?.op !== 'eq') {
      return undefined;
    }

    const { key: branchKey, pred } = only;

    if (key === undefined) {
      key = branchKey;
    } else if (key !== branchKey) {
      return undefined;
    }

    values.push(pred.value);
  }

  return key === undefined ? undefined : { kind: 'has', key, pred: { op: 'within', values } };
};

/**
 * Steps that keep or drop an element and NEVER replace it, add to the path, or run a sub-plan.
 *
 * This is deliberately narrower than `PRESERVE_STEPS` above, which also admits `where`, `and`,
 * `or`, `not`, barriers and pass-through writes. Splicing is only sound for steps whose entire
 * effect is "keep this element or do not", because a spliced step operates on the OUTER traverser
 * rather than inside a sub-traversal.
 */
const PURE_ELEMENT_FILTERS = new Set<Step['kind']>([
  'has',
  'hasLabel',
  'hasLabelAnd',
  'hasId',
  'hasKey',
  'hasNot',
  'hasValue',
]);

/**
 * A wrapper branch's steps after the other two rewrites have been applied to them, or `null` when
 * what comes out is not filter-only.
 *
 * It also owns the EMPTY-BODY guard that `pureFilterSteps` used to carry (`plan.steps.length === 0`
 * declines). That guard's mutant survives and is kept anyway: `filter()` with no body faults at run
 * time so it is not a usable plan, and `and()` with no branches is declined by the separate
 * `parts.length > 0` test — but if the surface ever admits an empty body, splicing nothing would
 * silently DELETE the step.
 *
 * THIS EXISTS BECAUSE A COMMENT OF MINE WAS FALSE. The `or`-to-membership fold was added to the
 * same loop as the wrapper flattening, with a comment claiming that an `or` nested inside an `and`
 * would therefore fold too. It would not have: the `and` arm tested branch PURITY first, and an
 * `or` is not a pure element filter, so such a branch was rejected before anything folded. Its own
 * test said so. Composing the rewrites per branch here is what makes the claim true — a branch is
 * normalised, THEN judged.
 */
const normalizedBranch = (plan: Plan): readonly Step[] | null => {
  if (plan.steps.length === 0) {
    return null;
  }

  const out: Step[] = [];

  for (const step of plan.steps) {
    pushSplit(out, membershipFromOrChain(step) ?? step);
  }

  return out.every((s) => PURE_ELEMENT_FILTERS.has(s.kind)) ? out : null;
};

/**
 * `filter(has(…))` becomes `has(…)`, and `and(has(…), hasLabel(…))` becomes the two steps chained
 * (item 1308).
 *
 * ONE CAUSE BEHIND SEVERAL FLAGS. Item 1305's probe flagged six small groups, and the per-arm
 * numbers at 200,000 vertices show they are the same defect wearing different spellings — every
 * WRAPPED filter is slower than the flat chain that means the same thing, because wrapping puts the
 * filters in a SUB-PLAN and the flat rungs (`filterChainCount` and the rest) stop matching, so the
 * whole query drops to the traverser pipeline:
 *
 * ```text
 *   has('age', gte(45))                 2.904 ms   vs  filter(has('age', gte(45)))  36.675 ms  12.6x
 *   has('k', gte(2)).hasLabel('Q')      6.364      vs  and(has(…), hasLabel(…))     58.731      9.2x
 * ```
 *
 * WHY SPLICING IS SOUND, and it rests on `PURE_ELEMENT_FILTERS` rather than on `filter`'s
 * semantics in general. `filter(body)` keeps a traverser when `body` yields at least one result.
 * If every step in `body` only keeps-or-drops the element, then `body` yields the element itself or
 * nothing, so "keeps a traverser when body yields something" IS "the element passed every filter"
 * — which is what the spliced chain computes, in the same order. `and(plans)` is the same argument
 * once per branch, and chaining the branches preserves the written order.
 *
 * A body that is NOT filter-only must decline, and `filter(out('T'))` is the case that shows why:
 * it keeps vertices that HAVE an outgoing `T` edge, where splicing `out('T')` would REPLACE each
 * vertex with its neighbours. Verified: `filter(out('T'))` answers `["v0"]` on a fixture where the
 * spliced form would answer the neighbour.
 *
 * `or` is NOT flattened and cannot be: a disjunction is not a chain. Its probe group (`within`
 * against an `or`-chain of equalities, 4.0x) needs a different mechanism — recognising the
 * disjunction as a membership — and is left open.
 *
 * RAISE PARITY was checked rather than assumed, because a splice that short-circuits where the
 * wrapper did not would change a fault into a row. On this surface a cross-type comparison returns
 * FALSE rather than raising — `has('s', gte(5))` on a string property answers empty, and the
 * chained, `and`-wrapped and `filter`-wrapped spellings all agree — so there is no fault to
 * reorder. (That differs from the GQL side's cross-type policy, which is why it was measured here
 * instead of carried over.)
 */
// EXPORTED for its own assertion, like `fuseEdgeHop` and `effectivePlan` beside it, and not
// from the package barrel.
/**
 * Append `step`, SPLITTING `has(label, key, pred)` into `hasLabel(label).has(key, pred)` (item
 * 1309). Returns whether it split.
 *
 * The three-argument `has` exists to say "this label AND this property" in one step, and it is
 * SLOWER than writing the two steps it fuses — 8.981 ms against 2.199 at 200,000 vertices, 4.1x,
 * both answering 33330. It builds a single `hasLabelAnd` step, and the rungs that answer a filter
 * CHAIN do not recognise it, so the shorthand drops the query to the traverser pipeline while the
 * longhand is served.
 *
 * Splitting rather than teaching the rungs a third shape is the choice items 1303, 1307 and 1308
 * made, and it is sound by construction: the step's whole meaning is the conjunction of a
 * single-label test and one property predicate, which is exactly those two steps. Verified at the
 * boundaries as well as the middle — a label no element carries, an absent key, and a projection
 * off the end all agree between the spellings.
 *
 * A FUNCTION rather than a branch in the loop below, because the splice paths must use it too. The
 * first cut put the split inline and CLAIMED in a comment that a `hasLabelAnd` coming out of an
 * `and(…)` branch would be split as well. It would not have been: the splice pushes branch steps
 * straight into the list without re-examining them, so the claim was false and its own test caught
 * it. Routing every push through here is what makes the claim true.
 */
const pushSplit = (steps: Step[], step: Step): boolean => {
  if (step.kind !== 'hasLabelAnd') {
    steps.push(step);

    return false;
  }

  steps.push(
    { kind: 'hasLabel', labels: [step.label] },
    { kind: 'has', key: step.key, pred: step.pred },
  );

  return true;
};

/**
 * Step kinds that leave an ELEMENT stream an element stream: the two sources, every hop, and the
 * element-local filters and windows. ANYTHING ELSE ends the element stream by default, which is
 * the entire safety argument for {@link presenceFoldOf} — a deny-list would silently admit a new
 * step kind, and the cost of being wrong here is a WRONG ANSWER, not a slow plan.
 *
 * `values`, `properties`, `valueMap`, `id`, `label`, `select`, `project`, `path`, `fold`, `group`
 * and the branch steps are all absent on purpose.
 */
const ELEMENT_SOURCES: ReadonlySet<Step['kind']> = new Set<Step['kind']>(['V', 'E']);

const ELEMENT_PRESERVING: ReadonlySet<Step['kind']> = new Set<Step['kind']>([
  // hops — every one lands on a vertex or an edge
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'outV',
  'inV',
  'otherV',
  'bothV',
  // element-local filters — they drop traversers, never change what one carries
  'has',
  'hasId',
  'hasKey',
  'hasLabel',
  'hasLabelAnd',
  'hasNot',
  'hasValue',
  'simplePath',
  'cyclicPath',
  'dedupe',
  'identity',
  'not',
  'and',
  'or',
  'where',
  'filter',
  // windows and ordering — a subset, or a permutation, of the same traversers
  'order',
  'range',
  'skip',
  'take',
  'tail',
  'sample',
  'barrier',
  // labelling only
  'as',
]);

/**
 * `not(hasNot(k))` is `hasKey(k)`, and `not(hasKey(k))` is `hasNot(k)` — ON AN ELEMENT STREAM.
 *
 * Item 1331. The `not` step applies a whole sub-plan PER TRAVERSER
 * (`!hasAny(applyPlanToStream(step.plan, [t], …))`), so this spelling paid 200,000 sub-plan
 * applications where its twins read a property bag. Measured at 200,000 vertices, the group alone,
 * three runs: `has(k)` 2.529 / `hasKey(k)` 2.505 / `not(hasNot(k))` **42.5 ms** — 16.96x, 17.21x,
 * 17.05x. In the full sweep the same group reads only 4.95x, because the sweep's dispatch
 * pollution slows the fast arms and compresses the ratio.
 *
 * WHY IT IS EXACTLY DUAL, AND ONLY ON ELEMENTS. `hasKey` is `keys.some(k => k in bag)` and
 * `hasNot` is `keys.every(k => !(k in bag))`, so "not all absent" IS "at least one present" at any
 * key count — no single-key restriction is needed. But `hasNot` returns FALSE for a non-element,
 * so `not(hasNot(k))` PASSES what `hasKey(k)` filters. That is not theoretical; it is measured:
 *
 *     stream          hasKey(k)   not(hasNot(k))
 *     element                 1                1   agree
 *     properties()            1                3   DIFFER
 *     values()                0                2   DIFFER
 *
 * So the fold is gated on the stream carrying elements, and the gate is a measured requirement
 * rather than caution. `notfold-soundness-check.ts` is that measurement.
 */
/**
 * Does the stream still carry ELEMENTS after `step`? A source makes it so, an element-preserving
 * step leaves it as it was, and anything else ends it — the allow-list default that makes
 * {@link presenceFoldOf} safe.
 */
const streamStaysElements = (step: Step, elements: boolean): boolean => {
  if (ELEMENT_SOURCES.has(step.kind)) {
    return true;
  }

  return ELEMENT_PRESERVING.has(step.kind) ? elements : false;
};

export const presenceFoldOf = (step: Step): Step | undefined => {
  if (step.kind !== 'not') {
    return undefined;
  }

  const inner = step.plan.steps;

  // Exactly one step: `not(hasNot(k).something())` is a different question and declines.
  if (inner.length !== 1) {
    return undefined;
  }

  const [only] = inner;

  if (only.kind === 'hasNot') {
    return { kind: 'hasKey', keys: only.keys };
  }

  if (only.kind === 'hasKey') {
    return { kind: 'hasNot', keys: only.keys };
  }

  return undefined;
};

/**
 * A `where(…)` / `filter(…)` over a `values` body, ON ELEMENTS, as the element filter it is: one of the two folds below,
 * or `undefined`. Its own function so `flattenFilterWrappers` stays under the complexity gate.
 */
const valuesWrapperFold = (step: Step): Step[] | undefined => {
  if ((step.kind !== 'where' && step.kind !== 'filter') || !('plan' in step)) {
    return undefined;
  }

  const body = step.plan.steps;

  // `where(values(k…))` / `filter(values(k…))` ON ELEMENTS IS `hasKey(k…)` (item 2915). The sub-plan yields
  // exactly when one of the keys is in the element's bag (`projectValues`' `key in props`), and
  // `hasKey` keeps an element exactly when `keys.some((k) => k in bag)`: the same test, ANY-of for
  // several keys on both sides. ONLY ON ELEMENTS: on the `{key, value}` objects `properties()` yields,
  // `hasKey` matches by key while `values(k)` yields nothing, so the two differ there. Bare `values()`
  // ("has any property") has no `hasKey` form and declines. Measured `out()x3.where(values(k)).count()`
  // at 1438 ms, against `has(k)`'s presence count at ~4.
  if (body.length === 1 && body[0].kind === 'values' && body[0].keys.length > 0) {
    return [{ kind: 'hasKey', keys: body[0].keys }];
  }

  // `where(values(k).is(p))` / `filter(…)` ON ELEMENTS IS `has(k, p)` (item 3058): `values(k)` emits AT MOST ONE value
  // per element (item 1314 established it: an array is one value, a stored null is a value, a missing key emits
  // nothing), so the sub-plan yields exactly when that one value passes `p`, which is `has`'s own test on the same
  // value. As a FILTER the tail rules of item 1314 do not arise: `where` keeps or drops the element and emits nothing
  // of its own. ONE key only: `values(k, j).is(p)` passes when EITHER value does, which `has` cannot say.
  // `out()x2.where(values(k).is(gt(50))).count()` read 6785 ms against `has(k, …)`'s ~11.
  if (
    body.length === 2 &&
    body[0].kind === 'values' &&
    body[0].keys.length === 1 &&
    body[1].kind === 'is'
  ) {
    return valueTestSteps(body[0].keys[0], body[1].pred);
  }

  return undefined;
};

export const flattenFilterWrappers = (plan: Plan): Plan => {
  // THE GATE (item 1506): see {@link KIND_BITS} for why these are the only kinds that can make
  // this pass change a plan.
  if ((plan.kinds & FILTER_WRAPPER_BITS) === 0) {
    return plan;
  }

  const steps: Step[] = [];
  let changed = false;
  // Whether the stream carries ELEMENTS at this position. Read BEFORE the step is applied, since
  // a fold replaces the step whose own input it depends on.
  let elements = false;

  for (const step of plan.steps) {
    const atElements = elements;

    elements = streamStaysElements(step, elements);

    if (atElements) {
      const presence = presenceFoldOf(step);

      if (presence !== undefined) {
        steps.push(presence);
        changed = true;
        continue;
      }
    }

    const valuesFold = atElements ? valuesWrapperFold(step) : undefined;

    if (valuesFold !== undefined) {
      steps.push(...valuesFold);
      changed = true;
      continue;
    }

    // Item 3223: the sub-plan `where(body)` is the SAME step as `filter(body)` (`dispatch.ts` runs both through
    // `whereSubPlanStep`, with the same fusions), so a body of pure element filters splices in the same way.
    // `out().where(has(k, 1)).count()` read 578 ms against `out().filter(has(k, 1)).count()`'s 4.5.
    if (step.kind === 'filter' || (step.kind === 'where' && 'plan' in step)) {
      const inner = normalizedBranch(step.plan);

      if (inner !== null) {
        steps.push(...inner);
        changed = true;
        continue;
      }
    }

    /*
     * `where(and(…))` BECOMES `and(…)` — ONE WRAPPER REMOVED, NOT A BODY SPLICED (item 2047).
     *
     * **WHY THIS IS A DIFFERENT ARGUMENT FROM THE SPLICE ABOVE.** That one inlines a body's steps
     * into the chain, which is sound only for `PURE_ELEMENT_FILTERS` — `filter(out('T'))` must
     * decline because splicing `out('T')` would REPLACE each vertex with its neighbours. This removes
     * a redundant WRAPPER while leaving the inner step exactly where it was: `where(body)` keeps the
     * element when `body` yields at least one result, and `and`/`or`/`not` each yield the element
     * unchanged or nothing, so `where(S)` and `S` keep precisely the same elements in the same order.
     *
     * `where(out('T'))` MUST NOT BE TOUCHED, which is why the set is three kinds and not "any
     * filter-ish step": `out` replaces the element, and that spelling is already fused by
     * `singleHopExistence`.
     *
     * STATEFUL STEPS ARE EXCLUDED BY CONSTRUCTION, and `dedupe` is why the gate is a allowlist
     * rather than "anything that keeps-or-drops". `where(dedupe())` runs `dedupe` in a SUB-PLAN per
     * traverser, so each traverser sees its own empty dedupe state and NOTHING is filtered; a bare
     * `dedupe()` dedupes across the stream. The two are not equivalent, and a keeps-or-drops test
     * would have admitted it.
     *
     * ONLY THE SUB-PLAN FORM. `{ kind: 'where'; startKey; pred; bys? }` and
     * `{ kind: 'where'; pred }` are separate members of the step union, so the label-scoped and
     * bare-predicate spellings cannot reach this branch at all — the `'plan' in step` test is what
     * selects the right member.
     *
     * WHAT IT IS WORTH: the census read `where(and(out, out))` at **2002 `applyStep` calls** against
     * the direct `and(out, out)`'s **2** — the sub-plan re-dispatched once per traverser — and 23.19
     * against 16.24 ms at 100,000 vertices (item 2046). Both spellings answer 300.
     */
    if (step.kind === 'where' && 'plan' in step && step.plan.steps.length === 1) {
      const [only] = step.plan.steps;

      if (only.kind === 'and' || only.kind === 'or' || only.kind === 'not') {
        steps.push(only);
        changed = true;
        continue;
      }
    }

    // `or(has(k,a), has(k,b))` is not a chain — it is a MEMBERSHIP (item 1312). Handled here
    // rather than in its own pass so that an `or` nested inside an `and` is folded too: the `and`
    // arm below splices its branches through `pushSplit`, and a folded membership is a plain `has`
    // by then.
    if (step.kind === 'or') {
      const membership = membershipFromOrChain(step);

      if (membership !== undefined) {
        steps.push(membership);
        changed = true;
        continue;
      }

      // Item 1332. Tried AFTER the `has`/`eq` membership above, because that fold is the narrower
      // claim on the same step kind and the two cannot both apply: `has` is not an ANY-of kind.
      const anyOf = anyOfFoldFromOr(step);

      if (anyOf !== undefined) {
        steps.push(anyOf);
        changed = true;
        continue;
      }
    }

    if (step.kind === 'and') {
      const parts = step.plans.map(normalizedBranch);

      // EVERY branch must be filter-only: splicing some and leaving others would conjoin a chain
      // with a residual `and`, which is still correct but is not what this rewrite claims, and the
      // partial form has not been measured.
      if (parts.length > 0 && parts.every((p) => p !== null)) {
        for (const part of parts) {
          steps.push(...part);
        }

        changed = true;
        continue;
      }
    }

    changed = pushSplit(steps, step) || changed;
  }

  return changed ? rewritten(plan, steps) : plan;
};

/**
 * The `both`-family step an ordered `(out, in)` or `(outE, inE)` pair collapses to, or `undefined`.
 *
 * MODULE SCOPE because it captures nothing — the linter asks for that, and it is right: this was a
 * closure rebuilt on every call inside {@link bothFromUnion}, which runs once per union step.
 */
const pairedBoth = (x: Step, y: Step): 'both' | 'bothE' | undefined => {
  if (x.kind === 'out' && y.kind === 'in') {
    return 'both';
  }

  if (x.kind === 'outE' && y.kind === 'inE') {
    return 'bothE';
  }

  return undefined;
};

/**
 * The step `union(out(L), in(L))` collapses to, or `undefined` — `both` for the vertex pair,
 * `bothE` for the edge pair (item 1311).
 *
 * Both branches must be EXACTLY one step, one `out`/`outE` and one `in`/`inE` in either written
 * order, carrying the IDENTICAL label list. Each condition refuses a real non-equivalence:
 * `union(out(T), in(S))` is not a `both` of anything, `union(out(T), out(T))` doubles one side, and
 * a branch with a second step is a different walk. Label order is compared positionally, which
 * declines a reordered pair — conservative, and cheaper than proving set equality.
 */
const bothFromUnion = (step: Step): Step | undefined => {
  if (step.kind !== 'union' || step.plans.length !== 2) {
    return undefined;
  }

  const [first, second] = step.plans;

  if (first.steps.length !== 1 || second.steps.length !== 1) {
    return undefined;
  }

  const [a] = first.steps;
  const [b] = second.steps;
  const kind = pairedBoth(a, b) ?? pairedBoth(b, a);

  if (kind === undefined) {
    return undefined;
  }

  const la = (a as Extract<Step, { labels: readonly string[] }>).labels;
  const lb = (b as Extract<Step, { labels: readonly string[] }>).labels;

  if (la.length !== lb.length || la.some((l, i) => l !== lb[i])) {
    return undefined;
  }

  return { kind, labels: la };
};

/**
 * Tails after which the union's EMISSION ORDER cannot be observed, so `union(out, in)` may become
 * `both` (item 1311).
 *
 * THIS LIST IS THE WHOLE SOUNDNESS ARGUMENT, and it is short on purpose. `both` and
 * `union(out, in)` are NOT sequence-equal — item 1308 measured it: on one fixture `both` emits
 * `["b","a","a","c","a","b"]` where the union emits `["b","a","c","a","a","b"]`, because `both`
 * finishes each vertex before moving on and the union does not. They ARE multiset-equal, so only a
 * tail that reads the multiset and not the sequence may ride this.
 *
 * `count` reads the multiset. `dedupe` then `count` reads the SET, which is coarser still — and
 * both were verified on a fixture carrying PARALLEL edges, a MULTI-LABEL edge and a SELF-LOOP,
 * where the pair agrees at 8 and 3 respectively, typed, untyped and multi-type.
 *
 * `sum` and `mean` are deliberately ABSENT even though they look order-free: this repo records
 * them as order-sensitive in the last ulp (`foldFor`'s own note), so a reordering is observable in
 * floating point. `min`/`max` would be safe but are not in the measured shape, so they are not
 * admitted on a guess.
 */
// MOVED to `index-seed.ts` at item 1317, which needs the same question answered for a different
// reason — see {@link tailIsOrderFree} there. One list, because two copies of "which tails are
// order-free" would drift apart and each would look authoritative.

/**
 * `union(out(T), in(T)).count()` becomes `both(T).count()` (item 1311).
 *
 * Item 1305's Gremlin spelling probe measured the pair at 128659x net of its null control — the
 * largest gap it found — because `both(T).count()` is answered from degree sums while the union
 * materialises one traverser per branch per vertex.
 *
 * IT IS NOT A GENERAL NORMALISATION, and item 1308 is why: the two spellings are multiset-equal
 * but NOT sequence-equal, so rewriting a row-returning traversal would change observable output
 * order. The win was measured on a `count()` terminal, where order is not observable at all, so
 * that is exactly what is admitted — see {@link ORDER_FREE_TAILS}.
 *
 * Only the TOP-LEVEL step list is rewritten, like `fuseEdgeHop` beside it; a `repeat()` body is
 * left for its own item.
 */
// EXPORTED for its own assertion, like `fuseEdgeHop` and `flattenFilterWrappers` beside it.
/**
 * Item 3069: besides the `count` tails `tailIsOrderFree` admits, `values(k).min()` / `.max()` — the shape the note above
 * left out "on a guess", now measured (`union(out(), in()).values(n).max()` ~930 ms against `both()`'s ~8 since item
 * 3069 gave a one-hop `both` the walk-count fold). The extremum of a multiset does not depend on its order, which is
 * why this repo keeps `min` / `max` bit-exact across engines (CLAUDE.md). `sum` / `mean` stay out, for the reason above.
 */
const unionBothTailOk = (tail: readonly Step[]): boolean => {
  if (tailIsOrderFree(tail)) {
    return true;
  }

  const [vals, reduce] = tail;

  return (
    tail.length === 2 &&
    vals.kind === 'values' &&
    vals.keys.length === 1 &&
    (reduce.kind === 'min' || reduce.kind === 'max') &&
    reduce.scope !== 'local'
  );
};

export const fuseUnionBoth = (plan: Plan): Plan => {
  // THE GATE (item 1505): this pass can only fire on a plan that CONTAINS the kind it fuses, and
  // the mask answers that in one test instead of a walk. `effectivePlan`'s six passes were 32.2% of
  // a 208 ns reused-plan call, almost all of it spent looking for steps that were not there.
  if ((plan.kinds & KIND_BITS.union) === 0) {
    return plan;
  }

  for (let i = 0; i < plan.steps.length; i += 1) {
    const fused = bothFromUnion(plan.steps[i]);

    if (fused !== undefined && unionBothTailOk(plan.steps.slice(i + 1))) {
      const steps = [...plan.steps];

      steps[i] = fused;

      return rewritten(plan, steps);
    }
  }

  return plan;
};

/**
 * `values(k).is(p).count()` becomes `has(k, p).count()` (item 1314).
 *
 * Item 1305's probe measured the pair at ~3.8x net of its null control: `values` materialises one
 * value per element and `is` filters the value stream, where `has` is a filter the count rungs
 * recognise.
 *
 * THE TWO SPELLINGS RETURN DIFFERENT THINGS, which is the whole reason the tail is `count` and
 * nothing else. `values(k).is(p)` emits VALUES; `has(k, p)` emits ELEMENTS. They agree on HOW MANY
 * only, and only because this surface's properties are single-valued — verified rather than
 * assumed: `values('k')` over four vertices (one holding `5`, one an ARRAY `[1,2,3]`, one with the
 * key absent, one holding `null`) emits exactly `[5, [1,2,3], null]`, so an array is ONE value, a
 * null IS a value, and a missing key emits nothing. `values(k).count()` and `has(k).count()` both
 * read 3.
 *
 * Three conditions, each refusing a measured non-equivalence rather than an unusual spelling:
 *
 *   * **ONE key.** `values(k, j)` emits one row PER KEY per element, so the pair reads 4 against 2.
 *   * **The tail is exactly `count`.** A `dedupe` before it is observable: distinct VALUES is 1
 *     where distinct ELEMENTS is 2 on a fixture where two elements share a value. That is the
 *     difference from item 1311, where `dedupe, count` IS admitted — there both spellings emit the
 *     same elements, so a coarser view stays equal; here the rewrite changes WHAT FLOWS.
 *   * **`count` is LAST.** Anything after it reads the count, not the stream, but a `count` that is
 *     not the terminal means the plan does something else with it and is not this shape.
 *
 * The predicate carries over unchanged because it means the same thing in both positions: `has(k,
 * p)` applies `p` to the property value and `is(p)` applies it to the value that `values` just
 * emitted, which IS the property value.
 */
// EXPORTED for its own assertion, like the other rewrites in this file.
/**
 * `V().hasId(x)` becomes the SEEDED source `V(x)`, and the same for `E()` — ONE id only (item 1643).
 *
 * AN EQUIVALENT-SPELLING GAP, which is the class CLAUDE.md says returns the right answer and costs
 * 100-300x elsewhere. Measured in a single-purpose instrument at 200,000 vertices, plan reused,
 * 60,000 reps, min of 5:
 *
 * ```text
 *    spelling              values     count
 *    V().hasId(id)         821.8      646.7   ns/call
 *    V(id)   (seeded)      348.5      228.6
 *                          2.36x      2.83x
 *    hand floor              9.3        9.3   getVertexById + a property read
 * ```
 *
 * `gremlin-spelling-probe.ts` HAS a group for this pair ("id lookup: seeded V(id) vs hasId") and
 * reports it as "under 1ms, not compared" at its default size — so the gap has been invisible to the
 * instrument built to catch exactly it.
 *
 * EXACTLY ONE ID, AND THE TWO REASONS ARE MEASURED NOT ARGUED. The spellings diverge above one:
 *
 * ```text
 *    V().hasId(v3, v1).id()   ->  ["v1", "v3"]        GRAPH order, filtered
 *    V(v3, v1).id()           ->  ["v3", "v1"]        the order the IDS were given
 *    V().hasId(v1, v1).id()   ->  ["v1"]              a filter matches a vertex once
 *    V(v1, v1).id()           ->  ["v1", "v1"]        a seed emits per id
 * ```
 *
 * Gremlin stream order is a TinkerPop contract the differential fuzzer compares ORDERED, and the
 * multiplicity difference is a wrong answer outright. One id has neither problem: one element, or
 * none when the id is absent (both spellings give `[]`).
 *
 * IMMEDIATELY AFTER THE SOURCE, deliberately. Filters commute, so `V().hasLabel(P).hasId(x)` is
 * equally seedable — but that widens the gate to reasoning about which intervening steps preserve
 * the property, and the shape worth 2.36x is the point lookup. Kept narrow.
 */
export const seedSingleHasId = (plan: Plan): Plan => {
  if ((plan.kinds & KIND_BITS.hasId) === 0) {
    return plan;
  }

  const { steps } = plan;

  if (steps.length < 2) {
    return plan;
  }

  const [src, filter] = steps;

  // An ALREADY-SEEDED source is left alone: `V(a).hasId(b)` is an intersection, not a seed.
  if ((src.kind !== 'V' && src.kind !== 'E') || src.ids !== undefined) {
    return plan;
  }

  if (filter.kind !== 'hasId' || filter.ids.length !== 1) {
    return plan;
  }

  // A STRING ID ONLY, and a PRE-EXISTING TEST caught this. `V().hasId(5)` answers EMPTY — a
  // number cannot match a string id — while `V(5)` RAISES "a vertex/edge id must be a string".
  // Seeding a non-string would turn an empty answer into a throw, which is the wrong-answer half of
  // `id-seed.test.ts`'s contract ("a non-string id must not raise"). The other two cases that file
  // names — duplicates must not double, a multi-id `hasId` must keep the source's order — are
  // already excluded by the single-id gate above.
  if (typeof filter.ids[0] !== 'string') {
    return plan;
  }

  return rewritten(plan, [{ kind: src.kind, ids: filter.ids }, ...steps.slice(2)]);
};

/**
 * `values(k).is(p)` as element FILTER steps (items 1314 / 3058). `values(k)` emits nothing for a MISSING key, so the
 * value form never passes an element that lacks `k`, and since item 3697 neither does `has(k, p)` for ANY predicate
 * (owner ruling 2026-12-09, as TinkerPop): the defensive `hasKey(k)` item 3058 put in front of `neq` / `without` /
 * `not(…)` / `present` is gone.
 */
const valueTestSteps = (key: string, pred: Predicate): Step[] => [{ kind: 'has', key, pred }];

/**
 * Item 3059: a TRAILING edge step under `count()` counts the same as its vertex step. `outE(L)` / `inE(L)` / `bothE(L)`
 * emits one element per qualifying edge and `out(L)` / `in(L)` / `both(L)` one per qualifying edge's far vertex, so
 * the two counts agree edge for edge, including parallel edges and self-loops (a self-loop counts twice under
 * `bothE` and `both` alike, checked). The vertex form reaches the chain count rungs: `out().inE().count()` read 1682
 * ms against `in().out().count()`'s ~0 at 200,000 vertices / fanout 8. ONLY directly before a final `count`: any step
 * between could read the EDGE (`values('w')`, `has` on an edge property, `otherV`).
 */
const EDGE_TO_VERTEX = { outE: 'out', inE: 'in', bothE: 'both' } as const;

/**
 * Item 3060: `V().outE(L)` / `V().inE(L)` visits every `L` edge EXACTLY ONCE (each edge has one tail and one head), so
 * as a MULTISET it is `E().hasLabel(L)`, which scans the edge store instead of every vertex's adjacency. Only the
 * ORDER differs, so the tail must not observe order.
 *
 * ADMITTED: exactly `values(k)` then `sum` / `mean` (`V().outE(E).values(w).sum()` 241 -> 60 ms at 200,000 vertices /
 * fanout 8). NARROWED within item 3060 after a wider first version: a `groupCount` tail changes the map's FIRST-SEEN
 * key order, which items 2958 / 2996 pin (and 2996 has its own histogram rung), and a `has(...)` filter before `max`
 * REGRESSED (51 -> 82 ms) because a vertex-side rung already answered it. `count` is item 3059's. `bothE` visits each
 * edge twice and is not admitted; a `V(ids)` source is a different set.
 */
const EDGE_SCAN_REDUCERS = new Set(['sum', 'mean']);

/**
 * Item 3701: the order-free tails `vertexEdgeScanAsEdgeScan` admits. Since the owner ruled `groupCount()`'s key order
 * UNSPECIFIED (2026-12-09), a `groupCount` tail is order-free too: `values(k).groupCount()` and `groupCount().by(k)`
 * (one key) count the same multiset of values from either walk. Census BEz2 `inE().values(w).groupCount()`. NOT for a
 * ONE-label `outE`: the start-adjacency rung already answers that spelling, and the edge scan measured SLOWER
 * (19.5 -> 32 ms), the same reason item 3515 targets `V().outE(L)` for a count.
 */
const edgeScanTail = (
  hop: Step & { labels: readonly string[] },
  tail: readonly Step[],
): boolean => {
  const [a, b] = tail;

  if (
    tail.length === 2 &&
    a.kind === 'values' &&
    a.keys.length === 1 &&
    EDGE_SCAN_REDUCERS.has(b.kind)
  ) {
    return true;
  }

  if (hop.kind === 'outE' && hop.labels.length === 1) {
    return false;
  }

  if (tail.length === 2 && a.kind === 'values' && a.keys.length === 1) {
    return b.kind === 'groupCount' && bareStep(b);
  }

  return (
    tail.length === 1 &&
    a.kind === 'groupCount' &&
    bareStep(a, ['bys']) &&
    a.bys?.length === 1 &&
    a.bys[0].kind === 'key' &&
    a.bys[0].direction === undefined
  );
};

/** Item 3515: an edge-filter step `edgeTestCountAsOutE` keeps (`edgeTestOf`'s three kinds, bare). */
const isEdgeTest = (step: Step): boolean =>
  (step.kind === 'has' && bareStep(step, ['key', 'pred'])) ||
  ((step.kind === 'hasKey' || step.kind === 'hasNot') && bareStep(step, ['keys']));

/**
 * Item 3515: an edge-filtered count over EVERY edge of the step's labels has one number however it is spelled. Over a
 * bare `V()` each edge has exactly one tail and one head, and `E()` lists each edge once, so `V().outE(L)`, `V().inE(L)`
 * and `E()[.hasLabel(L)]` followed by `has` / `hasKey` / `hasNot` edge tests and a bare `count()` all count the same
 * edges (`outE` / `inE` / `hasLabel` with several labels each take an edge carrying two of them once).
 *
 * THE TARGET IS WHICHEVER SPELLING HAS A FAST RUNG, measured at 200,000 vertices / fanout 8 with `has(w, eq(0))`:
 *
 *   ONE label: `V().outE(L)` 45 ms (the start-adjacency rung); `inE(L)` 73; `E().hasLabel(L)` 64.
 *   NO label:  `E()` 65; `V().outE()` 353; `V().inE()` 442.
 *
 * So one label becomes `V().outE(L)`, and none or several become `E()[.hasLabel(…)]`. Census BA16
 * `inE().has(w, eq(0)).count()` read 73-108.
 */
export const edgeTestCountAsOutE = (plan: Plan): Plan => {
  const { steps } = plan;
  const [source, second] = steps;
  const last = steps.at(-1);

  if (
    (source?.kind !== 'V' && source?.kind !== 'E') ||
    !bareStep(source) ||
    last?.kind !== 'count' ||
    !bareStep(last)
  ) {
    return plan;
  }

  let labels: readonly string[];
  let at: number;

  if (source.kind === 'V') {
    if ((second?.kind !== 'inE' && second?.kind !== 'outE') || !bareStep(second, ['labels'])) {
      return plan;
    }

    ({ labels } = second);
    at = 2;
  } else if (second?.kind === 'hasLabel' && bareStep(second, ['labels'])) {
    ({ labels } = second);
    at = 2;
  } else {
    labels = [];
    at = 1;
  }

  const tests = steps.slice(at, -1);

  if (tests.length === 0 || !tests.every(isEdgeTest)) {
    return plan;
  }

  const outOne = labels.length === 1;

  // Already in the target spelling: return the plan itself, so a rewrite never churns.
  if (outOne ? source.kind === 'V' && second?.kind === 'outE' : source.kind === 'E') {
    return plan;
  }

  const head: Step[] = outOne
    ? [{ kind: 'V' }, { kind: 'outE', labels }]
    : [{ kind: 'E' }, ...(labels.length === 0 ? [] : [{ kind: 'hasLabel', labels } as Step])];

  return rewritten(plan, [...head, ...tests, last]);
};

export const vertexEdgeScanAsEdgeScan = (plan: Plan): Plan => {
  if ((plan.kinds & (KIND_BITS.outE | KIND_BITS.inE)) === 0) {
    return plan;
  }

  const { steps } = plan;
  const [source, hop] = steps;

  if (
    source?.kind !== 'V' ||
    (source.ids?.length ?? 0) > 0 ||
    (hop?.kind !== 'outE' && hop?.kind !== 'inE')
  ) {
    return plan;
  }

  const scan: Step[] =
    hop.labels.length === 0
      ? [{ kind: 'E' }]
      : [{ kind: 'E' }, { kind: 'hasLabel', labels: hop.labels }];
  const tail = steps.slice(2);

  return edgeScanTail(hop, tail) ? rewritten(plan, [...scan, ...tail]) : plan;
};

/**
 * Item 3071: mark each top-level `local` that a HOP precedes, so `localStep` memoizes its per-vertex reduction (the
 * stream can repeat a vertex there: 1.6M traversers over 200,000 vertices after one hop at fanout 8). A `local` fed
 * by the source alone is left unmarked, where a memo would only cost.
 */
const HOP_KINDS = new Set([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'outV',
  'inV',
  'otherV',
  'bothV',
]);

export const markLocalMemo = (plan: Plan): Plan => {
  if ((plan.kinds & KIND_BITS.local) === 0) {
    return plan;
  }

  let hopSeen = false;
  let changed = false;
  const steps = plan.steps.map((step) => {
    if (step.kind === 'local' && hopSeen && step.memo !== true) {
      changed = true;

      return { ...step, memo: true };
    }

    hopSeen ||= HOP_KINDS.has(step.kind);

    return step;
  });

  return changed ? rewritten(plan, steps) : plan;
};

export const fuseEdgeTailCount = (plan: Plan): Plan => {
  if ((plan.kinds & (KIND_BITS.outE | KIND_BITS.inE | KIND_BITS.bothE)) === 0) {
    return plan;
  }

  const { steps } = plan;
  const n = steps.length;
  const edge = steps[n - 2];

  if (
    n < 2 ||
    steps[n - 1].kind !== 'count' ||
    (edge?.kind !== 'outE' && edge?.kind !== 'inE' && edge?.kind !== 'bothE')
  ) {
    return plan;
  }

  const next = [...steps];

  next[n - 2] = { kind: EDGE_TO_VERTEX[edge.kind], labels: edge.labels };

  return rewritten(plan, next);
};

export const fuseValuesIsCount = (plan: Plan): Plan => {
  // THE GATE (item 1505): this pass can only fire on a plan that CONTAINS the kind it fuses, and
  // the mask answers that in one test instead of a walk. `effectivePlan`'s six passes were 32.2% of
  // a 208 ns reused-plan call, almost all of it spent looking for steps that were not there.
  if ((plan.kinds & KIND_BITS.values) === 0) {
    return plan;
  }

  const { steps } = plan;

  for (let i = 0; i + 1 < steps.length; i += 1) {
    const vals = steps[i];

    if (vals.kind !== 'values' || vals.keys.length !== 1) {
      continue;
    }

    // THE `is` IS OPTIONAL (item 1585). The rewrite was written for `values(k).is(p).count()`
    // and required the `is`, so the PLAIN `values(k).count()` kept materialising one value per
    // element — and the equivalence argument above never needed a predicate. With single-valued
    // properties `values(k)` emits exactly one value per element that HAS `k`, so
    // `values(k).count()` is `has(k).count()` by the same reasoning, with `p` simply absent.
    //
    // Measured at 50,000 vertices, answers identical at 50,000:
    //
    //     values('k').count()              2.43 ms      has('k').count()          1.18   2.06x
    //     values('k').is(gt 44).count()    0.235        has('k', gt 44).count()   0.235  1.00x
    //
    // The predicate pair converging EXACTLY is what says the mechanism was already right and only
    // its gate was too narrow — and the plain pair being 2.06x apart is the bug class this engine
    // is named after, found because the Gremlin spelling probe had no values/aggregate group at
    // all (item 1585 adds one).
    const test = steps[i + 1];
    const hasPred = test.kind === 'is';
    const tail = hasPred ? steps[i + 2] : test;
    const after = hasPred ? i + 3 : i + 2;

    if (tail?.kind !== 'count' || after !== steps.length) {
      continue;
    }

    const next = [...steps];

    // WITHOUT A PREDICATE THE STEP IS `hasKey`, NOT `has`. `has` carries a required `pred`, and
    // the presence-only filter a user writes as `has('k')` parses to `{ kind: 'hasKey', keys }` —
    // which is exactly "the property is present", i.e. what `values(k)` emitting nothing for a
    // missing key already means. Checked against what `G.has('k')` actually builds rather than
    // assumed from the surface spelling.
    next.splice(
      i,
      hasPred ? 2 : 1,
      ...(hasPred
        ? valueTestSteps(vals.keys[0], test.pred)
        : [{ kind: 'hasKey', keys: [vals.keys[0]] } as Step]),
    );

    return rewritten(plan, next);
  }

  return plan;
};

/**
 * The plan the rungs actually see.
 *
 * Both rewrites here exist for the same reason — every shortcut matches a plan PREFIX beginning at
 * the source, so one extra step in front of a hop makes all of them decline — and they compose in
 * this order deliberately: `flattenFilterWrappers` is innermost so the filters it splices are
 * visible to everything after it, then `fuseEdgeHop`, so the label drop sees a ONE-step hop. A shortcut wanting `[V, hasLabel, out]` would still decline if the hop were two
 * steps at the moment the vacuous label was removed.
 *
 * ONE GUARD FOR BOTH, and it is why this is a function rather than two calls at the use site: a
 * plan that reads the traverser PATH must keep the spelling it was given, because the long hop puts
 * the EDGE in the path and the fused one does not. Had the guard been spelled out at the call site
 * it could be remembered for one rewrite and forgotten for the next.
 *
 * EXPORTED so the WIRING is assertable and not just the rewrites. Asserting `fuseEdgeHop` alone
 * leaves the mutant that simply stops CALLING it alive — the suite then answers identically by the
 * slow walk, which is the shape item 1303 measured.
 */
/**
 * `union(out(T), out(U))` becomes `out(T, U)` — same DIRECTION, different TYPES (item 1460).
 *
 * The sibling of {@link fuseUnionBoth}, which handles the same TYPE in opposite directions. Item
 * 1459's spelling probe measured this pair at **172,061x** once the probe's fixture gained a second
 * edge label: `out(T, U).count()` is 0.001 ms on item 1379's union-of-buckets count while
 * `union(out(T), out(U)).count()` materialises one traverser per branch per vertex at 251.210 ms,
 * on identical answers. The probe could not see it before because every edge in its graph carried
 * one label.
 *
 * UNLIKE `fuseUnionBoth`, THIS NEEDS THE GRAPH, and that is the whole soundness argument.
 * `union(out(T), out(U))` CONCATENATES, so an edge carrying BOTH `T` and `U` is emitted **twice**;
 * `out(T, U)` dedupes across buckets and emits it **once**. The two are multiset-equal only when no
 * edge carries both types — exactly `graph.multiTypeEdgeCount === 0`, the same O(1) counter the GQL
 * side gates its degree sums on (`bucketSumsAreSound`), maintained by `Graph` at all four
 * transitions (add/remove an edge, add/remove one of its types).
 *
 * Four more conditions, each refusing a real non-equivalence rather than an unusual spelling:
 *
 *   * **Same `kind`**, and one of `out`/`in`/`outE`/`inE`. `both` is excluded: it has no two-type
 *     hand walk (item 1442's `pairTypes` excludes it and `bothOneType` is single-type), so fusing
 *     into it would not reach a faster route anyway.
 *   * **DISJOINT type lists.** `union(out(T), out(T))` emits every edge twice and `out(T, T)` emits
 *     it once — the same dedupe asymmetry as the multi-type edge, reached through the spelling
 *     instead of the graph.
 *   * **Neither side untyped.** `out()` means every type, so `union(out(), out())` is every edge
 *     twice and `out()` is every edge once.
 *   * **An order-free tail**, via the same {@link tailIsOrderFree} list item 1311 reasons about:
 *     the fused form finishes a vertex's buckets together where the union interleaves branches, so
 *     the two are multiset-equal and NOT sequence-equal.
 */
const sameDirFromUnion = (step: Step): Step | undefined => {
  if (step.kind !== 'union' || step.plans.length !== 2) {
    return undefined;
  }

  const [first, second] = step.plans;

  if (first.steps.length !== 1 || second.steps.length !== 1) {
    return undefined;
  }

  const [a] = first.steps;
  const [b] = second.steps;

  if (a === undefined || b === undefined || a.kind !== b.kind) {
    return undefined;
  }

  if (a.kind !== 'out' && a.kind !== 'in' && a.kind !== 'outE' && a.kind !== 'inE') {
    return undefined;
  }

  const la = (a as Extract<Step, { labels: readonly string[] }>).labels;
  const lb = (b as Extract<Step, { labels: readonly string[] }>).labels;

  // Untyped means EVERY type, so a union of two untyped hops is every edge twice.
  if (la.length === 0 || lb.length === 0) {
    return undefined;
  }

  // A shared type name is the dedupe asymmetry reached through the spelling.
  if (la.some((l) => lb.includes(l))) {
    return undefined;
  }

  return { kind: a.kind, labels: [...la, ...lb] };
};

/**
 * {@link sameDirFromUnion} over the top-level step list, gated on the graph (item 1460).
 *
 * EXPORTED so the WIRING is assertable and not only the rewrite — the mutant that stops CALLING a
 * rewrite answers identically by the slow route, which is the shape item 1303 measured and item
 * 1447 paid for.
 */
export const fuseUnionSameDir = (plan: Plan, graph: Graph): Plan => {
  // THE GATE (item 1505): this pass can only fire on a plan that CONTAINS the kind it fuses, and
  // the mask answers that in one test instead of a walk. `effectivePlan`'s six passes were 32.2% of
  // a 208 ns reused-plan call, almost all of it spent looking for steps that were not there.
  if ((plan.kinds & KIND_BITS.union) === 0) {
    return plan;
  }

  // THE GRAPH GATE, checked once before any step is examined: with any multi-type edge present the
  // rewrite changes the answer, not just the order.
  if (graph.multiTypeEdgeCount !== 0) {
    return plan;
  }

  for (let i = 0; i < plan.steps.length; i += 1) {
    const fused = sameDirFromUnion(plan.steps[i]);

    if (fused !== undefined && tailIsOrderFree(plan.steps.slice(i + 1))) {
      const steps = [...plan.steps];

      steps[i] = fused;

      return rewritten(plan, steps);
    }
  }

  return plan;
};

/**
 * Step kinds that map each traverser INDEPENDENTLY — a flatMap with no cross-traverser state, no
 * barrier, and no dependence on how many traversers precede it. For a sub-plan built only of these,
 * `local(plan)` and `plan` produce the same stream in the same order, so the wrapper is pure cost.
 *
 * AN ALLOWLIST, DELIBERATELY, and a short one. The denylist version of this question — "which
 * steps are barriers?" — fails OPEN: a step kind nobody classified would be fused and silently give
 * a wrong answer. `count`, `fold`, `order`, `limit`, `dedupe`, `group`, `sample`, `tail`, `range`,
 * `aggregate` and `barrier` all depend on the scope they run in, and `local(order().limit(1))`
 * picking the top PER TRAVERSER is the whole reason the step exists. Mirrors `ORDER_FREE_STEPS`,
 * which is four kinds for the same reason.
 */
const LOCAL_TRANSPARENT_STEPS: ReadonlySet<Step['kind']> = new Set<Step['kind']>([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'inV',
  'outV',
  'otherV',
  'bothV',
  'values',
  'has',
  'hasLabel',
  'identity',
]);

/**
 * A plan with a new step list and its gate mask RECOMPUTED (item 1505).
 *
 * `{ ...plan, steps }` would carry the OLD `kinds` mask, and that is unsafe in the one direction
 * that matters: `fuseLocal` runs first and INLINES a sub-plan's steps into the top level, so it can
 * introduce a `union`, a `values` or an edge step that the original mask does not record — and a
 * later pass gated on that mask would skip a fusion it should have made. Recomputing costs one walk
 * of the new list, paid only when a pass actually changed something; a pass that fuses nothing
 * returns the plan it was given and pays nothing.
 *
 * `readsPath` is NOT recomputed, and that is sound in the other direction: a rewrite can merge or
 * remove steps but never introduce a path-dependent one that was not already inside the step it
 * replaced, so a carried-over `true` is at worst stale and only declines an optimisation.
 */
const rewritten = (plan: Plan, steps: readonly Step[]): Plan => ({
  // An explicit literal, not `...plan` (item 2869): see `withSteps`. Keys in `appendStep`'s order, so every plan
  // shares one hidden class and one JSON key order.
  steps,
  readsPath: plan.readsPath,
  kinds: maskOfSteps(steps),
  // Recomputed for the same reason as `kinds`: `fuseLocal` inlines sub-plan steps into the top
  // level, so a rewrite can introduce a kind that CAN fault where the original plan had none.
  mayFault: anyMayFault(steps),
  // INHERITED, and an absent flag stays ABSENT: a legacy plan's missing `mutates` must still read as "not stable".
  mutates: plan.mutates,
  // RESET, NOT INHERITED (items 1647/1648). Object spread COPIES enumerable own symbol
  // properties, so `...plan` would hand this new plan the normalised form — and the static-check
  // verdict — of a DIFFERENT step list. The verdict is the dangerous one: a rewrite can INTRODUCE a
  // faulting kind (`fuseLocal` inlines a sub-plan's steps into the top level, which is why
  // `mayFault` is recomputed two lines up), so an inherited pass would skip a check that should
  // raise. Every other field here is recomputed for the same reason.
  [EFF_PREFIX]: undefined,
  [EFF_CHECKED]: undefined,
});

/**
 * `local(plan)` where every step of `plan` is per-traverser-transparent becomes `plan` inlined.
 *
 * `localStep` re-dispatches its sub-plan once per incoming traverser — `applyPlanToStream(plan, [t],
 * …)` — which rebuilds the generator chain for every row. Item 1479 measured
 * `V().local(outE().inV()).values('k').count()` at **5.02 ms against 0.77 ms** for the same chain
 * unwrapped: **6.5x**, on a tail chosen so the count shortcut cannot answer either arm.
 *
 * THE 377x FIRST READING WAS THE COUNT SHORTCUT, NOT THIS. `V().outE().inV().count()` answers in
 * 0.07 ms because a chain count needs no walk, while the `local` wrapper blocks that route — so the
 * unwrapped form was not doing the same work. Two rows doing different work give a ratio, not a
 * budget (item 1465). 6.5x is the honest figure; a count-shortcuttable shape gains more because the
 * fusion also unblocks the shortcut.
 *
 * EXPORTED so the WIRING is assertable and not only the rewrite.
 */
export const fuseLocal = (plan: Plan): Plan => {
  // THE GATE (item 1505): this pass can only fire on a plan that CONTAINS the kind it fuses, and
  // the mask answers that in one test instead of a walk. `effectivePlan`'s six passes were 32.2% of
  // a 208 ns reused-plan call, almost all of it spent looking for steps that were not there.
  if ((plan.kinds & KIND_BITS.local) === 0) {
    return plan;
  }

  let changed = false;
  const steps: Step[] = [];

  for (const step of plan.steps) {
    if (step.kind === 'local') {
      const { plan: inner } = step;

      if (inner.steps.every((s) => LOCAL_TRANSPARENT_STEPS.has(s.kind))) {
        steps.push(...inner.steps);
        changed = true;
        continue;
      }
    }

    steps.push(step);
  }

  return changed ? rewritten(plan, steps) : plan;
};

/**
 * The six rewrite passes that read ONLY the plan, memoised on the plan (item 1647).
 *
 * THE MEMO IS THE POINT. `run` calls `effectivePlan` on EVERY invocation, so a spelling that
 * needs a rewrite to become the fast one paid for the rewrite per call — 117.5 ns of the 225.2 ns
 * gap between `union(out(T), in(T)).count()` and `both(T).count()` (item 1645), of which
 * `fuseUnionBoth` alone was 94.5 ns. That pass is in here.
 *
 * THE CACHE HAS NO KEY, AND THAT IS WHY IT IS THIS PREFIX. A plan is immutable and these six
 * passes read nothing else, so an entry can never be stale. The whole-chain cache item 1646 priced
 * would have to be keyed on the graph's mutation state, and `Graph` has none that is SYNCHRONOUS:
 * `version` and `epoch(name)` advance on a microtask drain, so the first read after a write sees
 * the old value and `dropVacuousLabels` would serve a filter it dropped as vacuous against a graph
 * where it no longer is. See {@link Plan[EFF_PREFIX]}.
 */
const graphFreePrefix = (plan: Plan): Plan => {
  const cached = plan[EFF_PREFIX];

  if (cached !== undefined) {
    return cached;
  }

  const prefix = fuseUnionBoth(
    fuseEdgeHop(
      edgeTestCountAsOutE(
        flattenFilterWrappers(
          vertexEdgeScanAsEdgeScan(
            fuseEdgeTailCount(fuseValuesIsCount(seedSingleHasId(markLocalMemo(fuseLocal(plan))))),
          ),
        ),
      ),
    ),
  );

  plan[EFF_PREFIX] = prefix;

  return prefix;
};

/**
 * `match(as(a).out(T).as(b), as(b).out(T).as(c))` + `count()` becomes `out(T).out(T).count()`
 * (item 1797), which is the difference between the solver's depth-first join and a closed-form
 * degree product.
 *
 * ```text
 *   V().match(a-E->b, b-E->c).count()    4719.7 ms      (20 reps, item 1797's measurement)
 *   V().out('E').out('E').count()          55.9
 * ```
 *
 * **ITEM 1655 BUILT THIS AND REVERTED IT AS A WRONG ANSWER, AND ITS REASON WAS A BUG RATHER THAN
 * A SEMANTIC DIFFERENCE.** It concluded "`match()` counts distinct variable BINDINGS; a hop chain
 * counts PATHS", from a fixture where one parallel edge made the two disagree. TinkerPop 3.7.3,
 * asked directly at item 1793, answers the CHAIN's number for both — the TS solver was deduping
 * solutions, which items 1793 and 1794 fixed in its two arms. So the spellings do agree, and this
 * is the same normalise-to-the-spelling-with-rungs move as item 1307's `outE(T).inV()` -> `out(T)`.
 *
 * **ITEM 1655's OTHER OBJECTION IS WHY THE TAIL MUST BE `count()` AND NOTHING ELSE**: a `match`
 * step emits a TAG MAP as its value, while the chain emits the end ELEMENT. They are not
 * interchangeable mid-plan, so this refuses anything that could observe the difference. `count()`
 * as the final step observes only how many.
 *
 * THE CONDITIONS, each refusing a real non-equivalence rather than an unusual spelling:
 *
 *   * **Every pattern is `as(x).<one movement>.as(y)`.** A longer inner plan is an arbitrary
 *     traversal — it can filter, branch or emit values — and nothing about it is a hop.
 *   * **The patterns form a LINEAR chain in written order**, each starting where the previous one
 *     ended. The solver is free to reorder patterns, but a chain cannot; requiring written order
 *     makes the two agree by construction instead of by argument.
 *   * **Every tag is distinct.** A repeated tag is a JOIN the chain cannot express: `match(a->b,
 *     b->a)` constrains the walk to return to its start, while `out(T).out(T)` does not.
 *   * **`count()` is the step immediately after, and the last.** See above.
 *
 * A `both` LEG IS ADMITTED and that is deliberate — `as(a).both(T).as(b)` and `both(T)` are the
 * same walk, including the vertex reached twice by a self loop. `match.ts`'s own `bucketEnds`
 * refuses `both`, but that is an internal fast path choosing an index, not a statement about
 * semantics.
 *
 * EQUIVALENCE IS MEASURED, NOT ASSUMED — item 1307's rule, and item 1655 is the cautionary tale for
 * exactly this rewrite. `match-flatten.test.ts` checks the rewritten and unrewritten plans on a
 * fixture carrying PARALLEL edges, a SELF LOOP, a MULTI-LABEL edge and a sink, and the differential
 * suite in `gremlin-fuzz.test.ts` checks both against the Rust engine.
 */
/**
 * The steps after a `match` that `flattenLinearMatch` may look through, and the ONE reason the list
 * is this short: a `match` step's value is a TAG MAP where the chain's is the end ELEMENT, so
 * anything that can read either the value or a tag sees the difference (item 1655's standing
 * objection, which items 1793/1794 did NOT retire).
 *
 * Two tails qualify:
 *
 *   `count()`                  — observes only HOW MANY, which the two spellings agree on.
 *   `select(<the last tag>)`   — rewrites the VALUE to that binding, which is exactly the element
 *                                the chain ends on. Anything after it would then be identical in
 *                                both plans, but only `count()` is admitted for now: a later step
 *                                could still read ANOTHER tag (`select('a')`), which the chain
 *                                never bound. Widening this means scanning the rest for tag reads.
 *
 * `count(Scope.local)` counts INSIDE each value — a different question about a different value —
 * so it is refused along with everything else.
 */
const tailIsBlindToTags = (tail: readonly Step[]): boolean => {
  const [head] = tail;
  const steps = head?.kind === 'select' ? tail.slice(1) : tail;

  if (
    head?.kind === 'select' &&
    (head.labels.length !== 1 || head.bys !== undefined || head.pop === 'all')
  ) {
    return false;
  }

  if (steps.length === 0) {
    return head?.kind === 'select';
  }

  return steps.length === 1 && steps[0].kind === 'count' && steps[0].scope !== 'local';
};

// EXPORTED for its own assertion, like `fuseEdgeHop` and `fuseUnionBoth` beside it.
export const flattenLinearMatch = (plan: Plan): Plan => {
  // The item 1505 gate: a plan with no `match` cannot be changed by this pass.
  if ((plan.kinds & KIND_BITS.match) === 0) {
    return plan;
  }

  const n = plan.steps.length;

  for (let i = 0; i < n; i += 1) {
    const step = plan.steps[i];

    if (step.kind !== 'match') {
      continue;
    }

    const tail = plan.steps.slice(i + 1);

    if (!tailIsBlindToTags(tail)) {
      return plan;
    }

    const hops: Step[] = [];
    let expected: string | undefined;
    const seen = new Set<string>();

    for (const pattern of step.patterns) {
      if (pattern.steps.length !== 3) {
        return plan;
      }

      const [head, mid, last] = pattern.steps;

      if (
        head.kind !== 'as' ||
        last.kind !== 'as' ||
        (mid.kind !== 'out' && mid.kind !== 'in' && mid.kind !== 'both')
      ) {
        return plan;
      }

      if (expected === undefined) {
        seen.add(head.label);
      } else if (head.label !== expected) {
        return plan; // not a chain in written order
      }

      if (seen.has(last.label)) {
        return plan; // a repeated tag is a join, not a chain
      }

      seen.add(last.label);
      expected = last.label;
      hops.push(mid);
    }

    if (hops.length === 0) {
      return plan;
    }

    // The `select(<last tag>)` form drops the select itself: once the chain's current element IS
    // that binding, the two plans are identical from there on.
    const rest = tail[0]?.kind === 'select' ? tail.slice(1) : tail;

    if (tail[0]?.kind === 'select' && tail[0].labels[0] !== expected) {
      return plan; // selecting a tag the chain does not end on
    }

    return rewritten(plan, [...plan.steps.slice(0, i), ...hops, ...rest]);
  }

  return plan;
};

/**
 * Steps between an `as(x)` and a `select(x)` that cannot produce a traverser WITHOUT that tag:
 * each one derives its output from its input and carries the tag map through `extend`.
 *
 * THE LIST IS A WHITELIST BECAUSE THE DANGEROUS CASES ARE THE INTERESTING ONES. `inject(1)`
 * starts a traverser with no tags at all, `union(…)` can contain an arm that does, and a second
 * `V()` re-sources the stream — after any of those a `select('a')` legitimately DROPS rows, and
 * dropping the select would count them. Anything not named here declines.
 */
const TAG_PRESERVING = new Set([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'inV',
  'outV',
  'otherV',
  'has',
  'hasLabel',
  'hasId',
  'hasNot',
  'hasKey',
  'hasLabelAnd',
  'dedupe',
  'take',
  'skip',
  'order',
  'as',
  'identity',
  'simplePath',
  'cyclicPath',
]);

/**
 * `as(x) … select(x).count()` drops the `select` (item 1800), which lets `dropUnreadAs` drop the
 * `as` and the count rungs see a plain walk again.
 *
 * ```text
 *   V().as('a').out('E').select('a').count()    932 ms engine over 40 reps, profiled
 *   V().out('E').count()                        a closed-form degree sum
 * ```
 *
 * `select` is a PROJECTION, not a filter, for a traverser that HAS the tag: it rewrites the value
 * and yields. A `count()` tail observes only how many, so the projection is dead — and the `as`
 * then has no reader, which is exactly what `dropUnreadAs` (item 1572) already removes. This pass
 * runs INSIDE it for that reason.
 *
 * IT IS A FILTER FOR A TRAVERSER THAT LACKS THE TAG — `selectStep` does `continue` when
 * `recallTag` misses — so the whole question is whether every traverser reaching the select is
 * guaranteed to carry it. That is what `TAG_PRESERVING` answers, conservatively: an unconditional
 * top-level `as(x)` earlier, and nothing between the two that could introduce a traverser from
 * elsewhere.
 *
 * AND `select` WITH A `by()` CAN FILTER EVEN WHEN THE TAG RESOLVES — `select('a').by('age')`
 * drops a selected element with no `age` — so a modulated select is refused outright.
 */
// EXPORTED for its own assertion, like `fuseEdgeHop` and `fuseUnionBoth` beside it.
/**
 * `… id().count()` and `… label().count()` lose the projection (item 2170).
 *
 * **BOTH STEPS EMIT EXACTLY ONE VALUE PER ELEMENT** — never dropping one, never multiplying — so a
 * `count()` tail cannot tell them from the elements themselves. Verified on a 5-vertex, 4-edge graph:
 *
 * ```text
 *     V().count()  = V().id().count()           5 = 5
 *     E().count()  = E().id().count()           4 = 4
 *     V().out().count() = V().out().id().count() 4 = 4
 * ```
 *
 * Dropping the projection matters far more than it saves directly: it hands the plan back to the
 * COUNT RUNGS. `V().id().count()` measured **5.98 ms against `V().count()`'s 0.00** (a counter read), and
 * `V().out().id().count()` **7.71** against the same. The floor-subtracted screen at item 2168 put
 * `V().id().count()` at +3.54 ms over its floor where native pays +1.42.
 *
 * This is `dropCountedSelect`'s reasoning (item 1800) with FEWER caveats. That pass has to prove the
 * select cannot FILTER — it `continue`s on a missing tag, and a `by()` drops an element lacking the
 * property — which is what its `TAG_PRESERVING` analysis is for. `id` and `label` have no such case:
 * every element has both.
 *
 * **`count(local)` IS REFUSED.** Local scope counts WITHIN each value rather than the stream, so
 * `id().count(local)` asks a different question entirely and the projection is not dead.
 */
const COUNT_PRESERVING: ReadonlySet<string> = new Set(['id', 'label']);

export const dropCountedProjection = (plan: Plan): Plan => {
  const { steps } = plan;

  if (steps.length < 3) {
    return plan;
  }

  // Item 3152: `<element step>.id().dedup().count()` is `<element step>.dedup().count()`. An element's id is unique
  // to it (within vertices, and within edges; one step emits only one kind), so `id()` is INJECTIVE over an element
  // stream and the dedup keeps exactly as many values. Gated on `ELEMENT_STEPS` right before `id()`: over a
  // non-element `id()` yields `undefined`, and the dedup would collapse every such value into one.
  // `out().id().dedup().count()` read 255 ms at 200,000 vertices / fanout 8; its `dedup().count()` twin ~9.
  const [before, idStep, dedup, end] = steps.slice(-4);

  if (
    steps.length >= 4 &&
    ELEMENT_STEPS.has(before.kind) &&
    idStep.kind === 'id' &&
    ((idStep as { labels?: readonly string[] }).labels?.length ?? 0) === 0 &&
    dedup.kind === 'dedupe' &&
    bareStep(dedup) &&
    end.kind === 'count' &&
    end.scope !== 'local'
  ) {
    return withSteps(plan, [...steps.slice(0, -3), dedup, end]);
  }

  const last = steps[steps.length - 1];
  const prev = steps[steps.length - 2];

  if (last.kind !== 'count' || last.scope === 'local') {
    return plan;
  }

  /*
   * `labels` on the projection would be read by a later `select`, and there is no later step here —
   * but a tagged projection is refused anyway rather than reasoned about, matching how the sibling
   * passes treat a modulated step.
   */
  if (!COUNT_PRESERVING.has(prev.kind)) {
    return plan;
  }

  /*
   * A TAGGED projection is refused rather than reasoned about, matching how the sibling passes treat a
   * modulated step. `labels` is not on every `Step` variant, so the read goes through a narrowed view
   * rather than an optional chain the type does not allow.
   */
  if (((prev as { labels?: readonly string[] }).labels?.length ?? 0) > 0) {
    return plan;
  }

  return withSteps(plan, [...steps.slice(0, -2), last]);
};

export const dropCountedSelect = (plan: Plan): Plan => {
  const n = plan.steps.length;
  const last = plan.steps[n - 1];
  const sel = plan.steps[n - 2];

  if (
    last?.kind !== 'count' ||
    last.scope === 'local' ||
    sel?.kind !== 'select' ||
    sel.labels.length !== 1 ||
    sel.bys !== undefined ||
    sel.pop === 'all'
  ) {
    return plan;
  }

  const [label] = sel.labels;
  let bound = false;

  for (let i = 0; i < n - 2; i += 1) {
    const step = plan.steps[i];

    if (step.kind === 'as' && step.label === label) {
      bound = true;
      continue;
    }

    if (bound && !TAG_PRESERVING.has(step.kind)) {
      return plan;
    }
  }

  return bound ? rewritten(plan, [...plan.steps.slice(0, n - 2), last]) : plan;
};

/**
 * `outE(T).otherV()` becomes `outE(T).inV()`, and `inE(T).otherV()` becomes `inE(T).outV()`
 * (item 1921).
 *
 * THIS IS A PATH-DEPENDENCE REMOVAL, NOT A SPEED REWRITE, and that is why it earns its own pass
 * ahead of everything else. `otherV` is in `PATH_DEPENDENT_KINDS` because in general it needs to
 * know which end the traverser ARRIVED from — true after `bothE`, and false after a DIRECTED edge
 * step, where the far end is fixed by the direction alone. So the long spelling made
 * `planReadsPath` true, `effectivePlan` is skipped entirely when `tracksPath` is set, and the shape
 * reached no rung at all — including item 1307's `outE(T).inV()` -> `out(T)`, the very rewrite that
 * would have fixed it.
 *
 * The measured gap, at 200,000 vertices / 800,000 edges on the workload screen:
 *
 * ```text
 *   V().outE(E).otherV().values(n)   328.12 ms     600,000 rows
 *   V().outE(E).inV().values(n)       46.21        the IDENTICAL answer, 7.1x
 * ```
 *
 * `bothE(T).otherV()` IS REFUSED and must stay so: there the arrival end is not determined by
 * the step, which is the whole reason `otherV` exists. `V().otherV()` with no edge step before it is
 * refused too.
 *
 * `readsPath` IS RECOMPUTED HERE, which `rewritten` deliberately does NOT do. Its note explains
 * why that is normally sound — "a rewrite can merge or remove steps but never introduce a
 * path-dependent one … so a carried-over `true` is at worst stale and only declines an
 * optimisation" — and this pass is the exception that proves it: REMOVING the path-dependent step is
 * the entire point, so a carried-over `true` would decline the optimisation it just enabled.
 *
 * AND THE COMPOSED SHAPE IS WHAT MATTERS, NOT THIS PASS'S OUTPUT. This only gets the plan to
 * `outE(T).inV()`; item 1307's rewrite then takes it to `out(T)`, and the fused walks serve that.
 * [[rewrite-composition-is-not-free]] records three cases where a comment claimed a rewrite composed
 * with its neighbours and it did not, so `other-v-normalize.test.ts` asserts the FINAL shape rather
 * than this one.
 */
const EDGE_TO_FAR: Readonly<Record<string, 'inV' | 'outV'>> = { outE: 'inV', inE: 'outV' };

/**
 * `V().out(T).simplePath()` becomes `V().as_(t).out(T).where(neq(t))` — a DEPTH-ONE rewrite into a
 * shape item 1912 already fuses (item 1923).
 *
 * WHY A REWRITE AND NOT A RUNG. On a plan whose path is exactly `[near, far]`, `simplePath()` is
 * "near !== far" — the hop MINUS its self-loops — which is precisely what `tagged-hop-values.ts`
 * computes for `where(neq(tag))`. Read off the engine rather than assumed
 * (`pathfam-shape-1923.mjs`): `V().out(E).simplePath()` yields the FAR VERTICES `b, c` where
 * `V().out(E)` yields `b, c, d` and `d` is the self-loop. So the step is a pure filter and the row
 * shape is the plain hop's.
 *
 * And the path dependence is the whole cost, measured:
 *
 * ```text
 *   V().out(E).simplePath()               readsPath = TRUE     -> no rung at all
 *   V().as_(t).out(E).where(neq(t))       readsPath = false    -> item 1912's rung
 * ```
 *
 * DEPTH TWO IS A DIFFERENT TEST AND IS REFUSED. `V().out(E).out(E).simplePath()` requires all
 * THREE elements distinct, not just the ends — the probe returned one row where the one-hop form
 * returns two, so a rewrite admitting it would answer a different question.
 *
 * `cyclicPath()` IS **NOT** REWRITTEN, and that is a refusal with a reason rather than an
 * oversight: it is the complement, so it needs `where(eq(t))`, and item 1912's rung explicitly
 * declines `eq` — "a shape nobody has measured and not what this rung computes". Rewriting into a
 * shape that then declines would add a step for nothing. ~~It stays at 161.82 ms for its 2 rows.~~
 *
 * **AND IT DOES NOT STAY THERE: item 1986 ANSWERS IT WITHOUT A REWRITE.** The refusal above is
 * about the rewrite route and is still correct; what it did not consider is that a ONE-HOP cyclic
 * path is exactly the SELF-LOOP edges, so it needs no path tracking and no `where(eq(t))` at all.
 * See `cyclicPathShortcut`, which answers the plan before the path decision: **169.39 -> 43.99 ms**
 * on the workload screen with five sibling controls flat. (The 161.82 quoted above was also stale —
 * the screen had moved to 200.91 by item 1954.)
 *
 * THE TRAILING `values(k)` FORM IS ADMITTED BECAUSE THAT IS WHAT THE SCREEN MEASURES — item
 * 1912's own lesson, where a four-step rung won 17.6x in isolation and left the screen's rows
 * untouched because the screen's spellings carry a fifth step. `tagged-hop-values` admits five steps
 * when the last is a single-key `values`, so the rewrite passes it through.
 *
 * THE SYNTHETIC TAG CANNOT COLLIDE, and the gate is why: the plan is exactly three or four steps,
 * so there is no other step that could bind or read a tag. Nothing downstream observes it.
 */
/**
 * The steps that may come BEFORE a removed `fold().unfold()` (item 2953): pure reads with no side effect, so taking
 * the barrier away cannot reorder or skip anything observable. `drop` (a write) and `fail` (a raise a lazy
 * `limit(0)` after the pair would never reach) are deliberately absent, as is every side-effect step.
 */
const PURE_BEFORE_FOLD: ReadonlySet<string> = new Set([
  'V',
  'E',
  'as',
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'outV',
  'inV',
  'bothV',
  'has',
  'hasId',
  'hasKey',
  'hasLabel',
  'hasLabelAnd',
  'hasNot',
  'hasValue',
  'is',
  'values',
  'value',
  'id',
  'label',
  'identity',
  'dedupe',
  'range',
  'skip',
  'tail',
  'take',
]);

/** Does this step hold a nested plan (a sub-traversal, or a traversal `by`)? Its contents are not checked here. */
const holdsPlan = (step: Step): boolean =>
  Object.values(step as unknown as Record<string, unknown>).some(
    (v) =>
      (typeof v === 'object' && v !== null && 'steps' in v) ||
      (Array.isArray(v) &&
        v.some(
          (x: unknown) =>
            typeof x === 'object' &&
            x !== null &&
            ('steps' in x || (x as { kind?: unknown }).kind === 'traversal'),
        )),
  );

/**
 * `fold().unfold()` IS THE IDENTITY on the stream (item 2953): `fold` gathers every traverser's value into one list
 * in stream order, `unfold` yields them back one level deep, and an empty stream folds to `[]` and unfolds to
 * nothing. So `out()x3.fold().unfold().count()` (997 ms through the pipeline) is `out()x3.count()` (a closed form),
 * and every rung behind the pair becomes reachable.
 *
 * WHAT THE PAIR DOES THAT THE IDENTITY DOES NOT, and why each is excluded:
 * - it is a BARRIER, so every step before it runs to completion. That is observable only through a side effect or
 *   a raise before it, met by a lazy slice after; `PURE_BEFORE_FOLD` admits neither, and `planMutates` refuses any
 *   write anywhere.
 * - `fold` starts a NEW traverser, so tags and path history do not survive it. Removing it would let a later
 *   `select` / `path()` see them; `tagsObservedFrom` (conservative: an unlisted kind answers yes) and
 *   refuses any such step after the pair (a path reader is never tag-blind).
 *
 * Several tests used `fold().unfold()` as their generic ORACLE, to keep a residual off the fused route. They use
 * `identity()` now, which no fused residual admits.
 */
export const normalizeFoldUnfold = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex(
    (s, i) => s.kind === 'fold' && steps[i + 1]?.kind === 'unfold' && i > 0,
  );

  if (
    at < 0 ||
    planMutates(plan) ||
    !steps.slice(0, at).every((s) => PURE_BEFORE_FOLD.has(s.kind) && !holdsPlan(s)) ||
    // Also refuses every PATH reader: no path-dependent kind is tag-blind (a separate `stepReadsPath` check here
    // was a surviving mutant, i.e. redundant).
    tagsObservedFrom(steps, at + 2)
  ) {
    return plan;
  }

  return withSteps(plan, [...steps.slice(0, at), ...steps.slice(at + 2)]);
};

/** Steps that keep every traverser's tags: hops, value-blind filters, and `as` itself (item 2967). */
const TAG_KEEPING_STEPS: ReadonlySet<string> = new Set([
  'V',
  'as',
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
  'identity',
]);

/**
 * A `select(<tags>)` RIGHT BEFORE a global `count()` is removed when every traverser carries every selected tag
 * (item 2967): `select` then emits exactly one row per traverser, so the count of rows IS the count of traversers.
 * `as(a).out().out().as(b).select(a, b).count()` built 800,000 row objects to return one number (407 ms).
 *
 * EVERY TRAVERSER HAS THE TAG when each selected label is bound by a TOP-LEVEL `as` earlier in the plan and every
 * step from there to the `select` keeps tags (`TAG_KEEPING_STEPS`: a barrier such as `fold` starts new traversers
 * that carry none, and `select` would then DROP them). A `by` modulator projects, and could filter, so it keeps its
 * step.
 */
export const normalizeSelectBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s, i) => {
    const next = steps[i + 1];

    return (
      s.kind === 'select' &&
      'labels' in s &&
      (s.bys ?? []).length === 0 &&
      next?.kind === 'count' &&
      next.scope !== 'local'
    );
  });

  if (at < 1 || !steps.slice(0, at).every((s) => TAG_KEEPING_STEPS.has(s.kind))) {
    return plan;
  }

  const select = steps[at] as Extract<Step, { kind: 'select'; labels: readonly string[] }>;
  const bound = new Set(steps.slice(0, at).flatMap((s) => (s.kind === 'as' ? [s.label] : [])));

  if (select.labels.length === 0 || !select.labels.every((l) => bound.has(l))) {
    return plan;
  }

  const rewrittenSteps = [...steps.slice(0, at), ...steps.slice(at + 1)];

  // `rewritten` inherits `readsPath`, and that is right here: neither `select` nor `as` sets it (a recompute was a
  // surviving mutant, i.e. redundant — unlike `normalizePathBeforeCount`, whose `path()` does set it).
  return rewritten(plan, rewrittenSteps);
};

/**
 * Item 3078: a `local(P)` RIGHT BEFORE a global `count()` is removed when `P` emits EXACTLY ONE result per traverser
 * and cannot fault: `P` ends in a bare global `fold()` or `count()` (each emits one value, an empty input included),
 * and every step before that is a vertex hop, a `has*` filter, `values` or `is`. The count of the `local`'s output is
 * then the count of its input. `out().local(out().values(n).fold()).count()` built 1.6M lists to return one number
 * (5,296 ms).
 *
 * THE FRONTIER MUST BE VERTICES, because a vertex hop on an EDGE faults and removing the `local` would remove the
 * fault. So the prefix is `V()` followed only by vertex hops and vertex filters. Nothing here reads a path or a sack,
 * so `readsPath` is inherited.
 */
const ONE_TO_ONE_PREFIX = new Set([
  'out',
  'in',
  'both',
  'hasLabel',
  'has',
  'hasKey',
  'hasNot',
  'hasId',
]);
const FILTERS = new Set(['hasLabel', 'has', 'hasKey', 'hasNot', 'hasId']);

/**
 * Item 3183: the body's steps as a FRONTIER walk from a vertex, so EDGE steps are admitted where they cannot fault:
 * vertex hops on vertices, `outE` / `inE` / `bothE` from vertices to edges, `inV` / `outV` / `otherV` from edges back,
 * `has*` filters on either, `values` from either to plain values, and only `is` after that. Item 3078 admitted vertex
 * hops, `has*`, `values` and `is` in any order, so `local(outE().values(w).fold()).count()` declined (369 ms at 200,000
 * vertices / fanout 8). Anything outside these transitions declines, so a step that could fault is never removed.
 */
/** Item 3254: the frontier `steps` end on from `start` (item 3183's transitions), or `undefined` when any step leaves them. */
const frontierOf = (
  steps: readonly Step[],
  start: 'vertex' | 'edge' = 'vertex',
): 'vertex' | 'edge' | 'value' | undefined => {
  let at: 'vertex' | 'edge' | 'value' = start;

  for (const s of steps) {
    if (at === 'value') {
      if (s.kind !== 'is') {
        return undefined;
      }
    } else if (FILTERS.has(s.kind)) {
      // A filter keeps the frontier.
    } else if (s.kind === 'values') {
      at = 'value';
    } else if (at === 'vertex' && (s.kind === 'out' || s.kind === 'in' || s.kind === 'both')) {
      at = 'vertex';
    } else if (at === 'vertex' && (s.kind === 'outE' || s.kind === 'inE' || s.kind === 'bothE')) {
      at = 'edge';
    } else if (at === 'edge' && (s.kind === 'inV' || s.kind === 'outV' || s.kind === 'otherV')) {
      at = 'vertex';
    } else {
      return undefined;
    }
  }

  return at;
};

const oneToOneBody = (steps: readonly Step[], start: 'vertex' | 'edge' = 'vertex'): boolean =>
  frontierOf(steps, start) !== undefined;

export const normalizeOneToOneLocalBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s, i) => {
    const next = steps[i + 1];

    return s.kind === 'local' && next?.kind === 'count' && next.scope !== 'local';
  });
  const local = steps[at];

  if (at < 1 || local?.kind !== 'local' || steps[0].kind !== 'V' || !bareStep(steps[0])) {
    return plan;
  }

  if (!steps.slice(1, at).every((s) => ONE_TO_ONE_PREFIX.has(s.kind))) {
    return plan;
  }

  const body = local.plan.steps;
  const last = body.at(-1);

  if (
    last === undefined ||
    (last.kind !== 'fold' && last.kind !== 'count') ||
    !bareStep(last) ||
    !oneToOneBody(body.slice(0, -1))
  ) {
    return plan;
  }

  return rewritten(plan, [...steps.slice(0, at), ...steps.slice(at + 1)]);
};

/**
 * Item 3594: `E()[.has*…].inV()|outV().count()` drops the move: every edge has exactly one source and one target, and
 * `edgeToVertex` emits exactly one vertex per edge for `inV` / `outV`, so the count of the move's output is the count of
 * its input. The frontier is the bare `E()` followed only by `has*` filters, so every traverser reaching the move IS an
 * edge (a vertex there would be SKIPPED, which dropping the move would not). `bothV` (two per edge) and `otherV` (reads
 * the path) are not admitted. `E().has(w, within(1, 2)).inV().count()` walked 1.6M traversers (105 ms, 2.2M objects at
 * 200,000 vertices / 1.6M edges) where `E().has(w, within(1, 2)).count()` reads ~60 ms and allocates nothing per edge.
 */
export const normalizeEdgeMoveBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s, i) => {
    const next = steps[i + 1];

    return (
      (s.kind === 'inV' || s.kind === 'outV') && next?.kind === 'count' && next.scope !== 'local'
    );
  });

  if (at < 1 || steps[0].kind !== 'E' || !bareStep(steps[0]) || !bareStep(steps[at])) {
    return plan;
  }

  if (!steps.slice(1, at).every((s) => FILTERS.has(s.kind))) {
    return plan;
  }

  return rewritten(plan, [...steps.slice(0, at), ...steps.slice(at + 1)]);
};

/**
 * Item 3220: a bare `valueMap` / `elementMap` / `propertyMap` RIGHT BEFORE a global `count()` is removed when every
 * traverser reaching it is an ELEMENT: each of the three emits exactly one map per vertex or edge (`projection.ts`;
 * `copyProps` only reads), and skips anything else, so over an element frontier the count is unchanged. The frontier
 * is `V()` then item 3183's walk (`oneToOneBody`) with no `values`, so it ends on vertices or edges. A `by` modulator
 * or a path-reading plan declines. `out().elementMap().count()` built 1.6M maps to return one number (693 ms at
 * 200,000 vertices / fanout 8), `out().valueMap(n).count()` 481.
 *
 * Item 3222: and a `project(…)` whose every `by` is a property key, an `id` / `label` token or identity. `projectStep`
 * emits exactly ONE map per traverser (a `by` with no value OMITS its key and keeps the traverser), and none of those
 * `by`s can raise on an element. A traversal `by`, or a `T.key` / `T.value` token (property-object facets), declines.
 * `out().project(a).by(n).count()` read 512 ms.
 */
const ELEMENT_MAPS = new Set(['valueMap', 'elementMap', 'propertyMap']);

const plainBy = (by: By): boolean =>
  by.kind === 'identity' ||
  by.kind === 'key' ||
  (by.kind === 'token' && (by.token === 'id' || by.token === 'label'));

/**
 * Item 3254: on a VERTEX frontier, a `by(<vertex hops>.count())` too. It is one number per vertex (a degree count is
 * never empty) and cannot raise there. On an EDGE frontier it is refused conservatively (probed: a vertex hop on an edge
 * inside a `by` yields nothing rather than raising, so it is probably exact too, but unpinned).
 * `out().project(d).by(out().count()).count()` read 979 ms.
 */
const degreeBy = (by: By): boolean => {
  if (by.kind !== 'traversal' || by.direction !== undefined) {
    return false;
  }

  const { steps } = by.plan;
  const last = steps.at(-1);

  return (
    steps.length >= 2 &&
    last?.kind === 'count' &&
    bareStep(last) &&
    steps
      .slice(0, -1)
      .every(
        (s) =>
          (s.kind === 'out' || s.kind === 'in' || s.kind === 'both') && bareStep(s, ['labels']),
      )
  );
};

/**
 * Item 3342: on a VERTEX frontier, a `by(<vertex hops>.values(k).max())` (or `min()`) too. It is ONE value per vertex
 * (an empty reach yields null and keeps the key; probed) and cannot raise: the extremum compares with `compareTotal`
 * and a property read never faults. `sum` / `mean` are NOT admitted (a string raises there).
 * `hasLabel(Q).project(d, m).by(out().count()).by(out().values(n).max()).count()` read 52 ms.
 */
const extremumBy = (by: By): boolean => {
  if (by.kind !== 'traversal' || by.direction !== undefined) {
    return false;
  }

  const { steps } = by.plan;
  const [reduce, read] = [steps.at(-1), steps.at(-2)];

  return (
    steps.length >= 3 &&
    (reduce?.kind === 'max' || reduce?.kind === 'min') &&
    bareStep(reduce) &&
    read?.kind === 'values' &&
    read.keys.length === 1 &&
    bareStep(read, ['keys']) &&
    steps
      .slice(0, -2)
      .every(
        (s) =>
          (s.kind === 'out' || s.kind === 'in' || s.kind === 'both') && bareStep(s, ['labels']),
      )
  );
};

const oneMapPerElement = (
  step: Step,
  frontier: 'vertex' | 'edge' | 'value' | undefined,
): boolean =>
  ELEMENT_MAPS.has(step.kind)
    ? bareStep(step, ['keys', 'includeTokens'])
    : step.kind === 'project' &&
      bareStep(step, ['keys', 'bys']) &&
      (step.bys ?? []).every(
        (by) => plainBy(by) || (frontier === 'vertex' && (degreeBy(by) || extremumBy(by))),
      );

/**
 * Owner direction Q15 (item 3715): the map is also dropped behind steps that hand on the traverser's own object and
 * CANNOT RAISE: the `has*` filters, `is`, a bare `dedup`, `range`/`limit`/`skip`/`tail`, `sample`, `simplePath`/
 * `cyclicPath`, `identity`, `as`, `barrier` and a bare `aggregate`/`store`. Item 3220's `frontierOf` admitted only
 * `has*` and hops, which left `V().out().as('a').valueMap().count()` at 183 ms against `V().out().count()`'s 0.03,
 * and `out().dedup().valueMap().count()` at 182 (200,000 vertices / fanout 4).
 *
 * "CANNOT RAISE" IS LOAD-BEARING, and the first version of this pass got it wrong. Removing the map does not change
 * what an earlier step does in the GENERIC walk, but it can make the rest of the plan a shape a COUNT RUNG answers
 * without running that step at all, so a step that would have raised no longer runs. Item 3220's own test caught it:
 * `E().out().valueMap().count()` faults (a vertex hop on an edge) and folded to `E().out().count()` it did not. So
 * a hop must be type-correct for the frontier, and a step carrying a sub-traversal (`where`, `filter`, `not`, `and`,
 * `or`), a `by` modulator, or `order` (which raises on an incomparable key) ends the analysis, and the map stays.
 *
 * NOT `PRESERVE_STEPS` (the static fault check's list) for the same reason: it admits `repeat`, `where`, `order` and
 * more, which is right where an unknown frontier only forgoes a fault and wrong here.
 */
const RAISE_FREE_PRESERVING = new Set([
  'has',
  'hasId',
  'hasKey',
  'hasLabel',
  'hasLabelAnd',
  'hasNot',
  'is',
  'dedupe',
  'range',
  'skip',
  'take',
  'tail',
  'sample',
  'simplePath',
  'cyclicPath',
  'identity',
  'as',
  'barrier',
  'aggregate',
  'store',
]);

const elementFrontierOf = (
  steps: readonly Step[],
  start: 'vertex' | 'edge',
): 'vertex' | 'edge' | undefined => {
  let at: 'vertex' | 'edge' = start;

  for (const s of steps) {
    if (RAISE_FREE_PRESERVING.has(s.kind)) {
      if (((s as { bys?: readonly unknown[] }).bys?.length ?? 0) > 0) {
        return undefined;
      }

      continue;
    }

    if (at === 'vertex' && (s.kind === 'out' || s.kind === 'in' || s.kind === 'both')) {
      at = 'vertex';
    } else if (at === 'vertex' && (s.kind === 'outE' || s.kind === 'inE' || s.kind === 'bothE')) {
      at = 'edge';
    } else if (
      at === 'edge' &&
      (s.kind === 'inV' || s.kind === 'outV' || s.kind === 'otherV' || s.kind === 'bothV')
    ) {
      at = 'vertex';
    } else {
      return undefined;
    }
  }

  return at;
};

export const normalizeElementMapBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s, i) => {
    const next = steps[i + 1];

    return (
      (ELEMENT_MAPS.has(s.kind) || s.kind === 'project') && next?.kind === 'count' && bareStep(next)
    );
  });
  const map = steps[at];

  if (
    at < 1 ||
    plan.readsPath ||
    map === undefined ||
    (steps[0].kind !== 'V' && steps[0].kind !== 'E') ||
    !bareStep(steps[0])
  ) {
    return plan;
  }

  const prefix = steps.slice(1, at);
  // Item 3224: an `E()` start too, whose frontier begins on EDGES (`E().elementMap().count()` read 460 ms,
  // `E().project(a).by(w).count()` 111).
  const frontier = elementFrontierOf(prefix, steps[0].kind === 'E' ? 'edge' : 'vertex');

  if (frontier === undefined || !oneMapPerElement(map, frontier)) {
    return plan;
  }

  return rewritten(plan, [...steps.slice(0, at), ...steps.slice(at + 1)]);
};

/**
 * Item 3508: a step-level `desc` (`order({ desc: true }).by(n)`) written into each `by` WITHOUT its own direction, and
 * dropped: every sort reads a by's direction as `by.direction ?? (desc ? 'desc' : 'asc')` (`sortByBys`, the multi-key
 * `dirs`, the local order, the tail order), so the two spellings sort identically. The fast rungs read only a `by`'s
 * direction: census AZ10 `out().order({ desc: true }).by(n).limit(10).values(n)` read 344 ms against 19 for
 * `order().by(n, Order.desc)` (200,000 vertices / fanout 8), the same rows. A KEYLESS `order({ desc: true })` keeps its
 * flag: an identity sort is what some fused paths read `desc` on directly.
 */
const hasDescAndKeys = (s: Step): s is Extract<Step, { kind: 'order' }> =>
  s.kind === 'order' && s.desc !== undefined && ((s.bys?.length ?? 0) > 0 || s.key !== undefined);

export const normalizeOrderDescIntoBys = (plan: Plan): Plan => {
  if (!plan.steps.some(hasDescAndKeys)) {
    return plan;
  }

  return rewritten(
    plan,
    plan.steps.map((s): Step => {
      if (!hasDescAndKeys(s)) {
        return s;
      }

      const direction: 'asc' | 'desc' = s.desc === true ? 'desc' : 'asc';
      const bys = normalizeBys(s.bys, s.key).map((b) =>
        b.direction === undefined ? { ...b, direction } : b,
      );

      return { kind: 'order', scope: s.scope, cap: s.cap, tailCap: s.tailCap, bys };
    }),
  );
};

/**
 * Item 3233: a global `order()` right before a bare `count`, `min` or `max` is dropped where that is exact.
 *
 * (A) A bare `order()` straight after `values(…)` sorts plain VALUES by the total order, which never raises (probed:
 * mixed numbers, strings and nulls sort). `count` ignores the order; `min` / `max` keep the FIRST of equal values, and a
 * stable sort keeps equal values in arrival order, so the same one wins. Over ELEMENTS a bare `order()` RAISES ("elements
 * have no natural order"), which is why only a `values` frontier is admitted.
 *
 * (B) `order().by(k)` before a `count` keeps exactly the elements OWNING `k` (probed: a missing key is dropped, a stored
 * null kept), which is `hasKey(k)`. `by(k)` tests `Object.hasOwn` and `hasKey` tests `k in props`, so a key inherited
 * from `Object.prototype` (`toString`, …) declines.
 *
 * `sum` / `mean` are NOT admitted: the sort changes the order a float sum is added in. `out().values(n).order().count()`
 * read 642 ms, `.max()` 599, `out().order().by(n).count()` 509 (200,000 vertices / fanout 8).
 */
const ORDER_FREE_REDUCERS = new Set(['count', 'min', 'max']);

const globalOrder = (step: Step, allowed: readonly string[] = []): boolean =>
  step.kind === 'order' &&
  (step.scope === undefined || step.scope === 'global') &&
  bareStep(step, ['scope', ...allowed]);

const ownKeyBy = (step: Step): string | undefined => {
  if (step.kind !== 'order' || !globalOrder(step, ['bys']) || step.bys?.length !== 1) {
    return undefined;
  }

  const [by] = step.bys;

  return by.kind === 'key' && !(by.key in Object.prototype) ? by.key : undefined;
};

export const normalizeOrderBeforeReducer = (plan: Plan): Plan => {
  const { steps } = plan;

  if (!steps.some((s) => s.kind === 'order')) {
    return plan;
  }

  const next: Step[] = [];
  let changed = false;

  for (const [i, step] of steps.entries()) {
    const after = steps[i + 1];
    const reduced = after !== undefined && ORDER_FREE_REDUCERS.has(after.kind) && bareStep(after);

    if (reduced && globalOrder(step) && steps[i - 1]?.kind === 'values') {
      changed = true;
      continue;
    }

    const key = reduced && after.kind === 'count' ? ownKeyBy(step) : undefined;

    if (key !== undefined) {
      next.push({ kind: 'hasKey', keys: [key] });
      changed = true;
      continue;
    }

    next.push(step);
  }

  return changed ? rewritten(plan, next) : plan;
};

/**
 * Item 3232: a bare `fold()` followed by a LOCAL `sum` / `min` / `max` / `mean` is the GLOBAL reducer. `fold` emits
 * exactly one list of the stream in order (`[]` for an empty one), and `aggregation.ts`'s local reducers apply the
 * global ones' rules to that list: nulls skipped, `asNumber` in the same order (so the same first error), `compareTotal`
 * keeping the first best, and `null` for an empty or all-null input. `out().values(n).fold().sum(local)` read 288 ms
 * against `out().values(n).sum()`'s 5 at 200,000 vertices / fanout 8.
 */
const LOCAL_REDUCERS = new Set(['sum', 'min', 'max', 'mean']);

export const normalizeFoldLocalReducer = (plan: Plan): Plan => {
  const { steps } = plan;

  if (!steps.some((s) => s.kind === 'fold')) {
    return plan;
  }

  const next: Step[] = [];
  let changed = false;

  for (const step of steps) {
    const prev = next.at(-1);

    if (
      prev?.kind === 'fold' &&
      bareStep(prev) &&
      LOCAL_REDUCERS.has(step.kind) &&
      'scope' in step &&
      step.scope === 'local' &&
      bareStep(step, ['scope'])
    ) {
      next[next.length - 1] = { kind: step.kind } as Step;
      changed = true;
      continue;
    }

    next.push(step);
  }

  return changed ? rewritten(plan, next) : plan;
};

/**
 * Item 3231: a bare `barrier()` RIGHT BEFORE a bare global reducer (`count`, `sum`, `min`, `max`, `mean`, `fold`) is
 * removed. `barrierStep` collects the stream and replays it UNCHANGED, and the reducer after it is itself a barrier that
 * drains everything, so neither the values nor the order upstream work happens in can differ. The barrier hid every
 * reducer rung: `out().barrier().count()` read 193 ms against `out().count()`'s ~0 at 200,000 vertices / fanout 8. It
 * runs FIRST in `normalizePlanForRun`, so every later pass sees the plan without it.
 */
const BARRIER_REDUCERS = new Set(['count', 'sum', 'min', 'max', 'mean', 'fold']);

export const normalizeBarrierBeforeReducer = (plan: Plan): Plan => {
  const { steps } = plan;

  if (!steps.some((s) => s.kind === 'barrier')) {
    return plan;
  }

  const next = steps.filter((s, i) => {
    const after = steps[i + 1];

    return !(
      s.kind === 'barrier' &&
      after !== undefined &&
      BARRIER_REDUCERS.has(after.kind) &&
      bareStep(after)
    );
  });

  return next.length === steps.length ? plan : rewritten(plan, next);
};

/**
 * A bare `path()` RIGHT BEFORE a global `count()` is removed (item 2955): `path()` maps each traverser to exactly one
 * path, so the count of paths IS the count of traversers. `out()x3.path().count()` built 3.2M path objects to
 * return one number (1108 ms); without them it is the count shortcut's closed form. Native did this at item 2659.
 *
 * ONLY A BARE `path()`: a `by` modulator projects each element, and that projection is what a later step would
 * see, so a `path().by(k)` keeps its step. `count(local)` counts WITHIN each path (its length), so only a global
 * count admits. `readsPath` is RECOMPUTED, the one direction `rewritten` does not cover (as
 * `normalizeDepth1SimplePath` does): a plan whose only path reader was this step no longer tracks paths at all,
 * which is what lets the count rungs take it.
 */
export const normalizePathBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s, i) => {
    const next = steps[i + 1];

    return (
      s.kind === 'path' &&
      (s.bys ?? []).length === 0 &&
      next?.kind === 'count' &&
      next.scope !== 'local'
    );
  });

  if (at < 1) {
    return plan;
  }

  const rewrittenSteps = [...steps.slice(0, at), ...steps.slice(at + 1)];

  return {
    ...rewritten(plan, rewrittenSteps),
    readsPath: rewrittenSteps.some(stepReadsPath),
  };
};

/** Steps whose output is always an ELEMENT (a vertex or an edge): what `values(k)` and `by(k)` agree on. */
const ELEMENT_STEPS: ReadonlySet<string> = new Set([
  'V',
  'E',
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
]);

/** The key of a `by(traversal(values(k)))` with exactly that one step and one key, else `undefined`. */
const valuesTraversalKey = (by: By | undefined): string | undefined => {
  if (by?.kind !== 'traversal' || by.plan.steps.length !== 1) {
    return undefined;
  }

  const [only] = by.plan.steps;

  // A name on `Object.prototype` (`toString`): `values` tests `k in props`, `by(k)` tests `hasOwn`, so they differ.
  return only.kind === 'values' && only.keys.length === 1 && !(only.keys[0] in Object.prototype)
    ? only.keys[0]
    : undefined;
};

/**
 * The token of a `by(traversal(label()))` / `by(traversal(id()))` with exactly that one step, else `undefined`
 * (item 2968). Over an ELEMENT the `label` step answers `labelOf(v) ?? null` — the cached sole label, else the first
 * in insertion order — and the token `by(T.label)` answers `firstLabel(labels) ?? null`; the cache exists only for a
 * single-label element, where the two are the same label. `id` is `v.id` either way. Over a NON-element they differ
 * (`label()` of a property object is its key), which `ELEMENT_STEPS` excludes as for item 2958.
 */
const tokenTraversal = (by: By | undefined): 'label' | 'id' | undefined => {
  if (by?.kind !== 'traversal' || by.plan.steps.length !== 1) {
    return undefined;
  }

  const [only] = by.plan.steps;

  return only.kind === 'label' || only.kind === 'id' ? only.kind : undefined;
};

/** The plain `by` a single-step key-position traversal `by` is over elements, else `undefined` (items 2958, 2968). */
const keyPositionBy = (by: By | undefined): By | undefined => {
  const key = valuesTraversalKey(by);

  if (key !== undefined) {
    return { kind: 'key', key };
  }

  const token = tokenTraversal(by);

  return token === undefined ? undefined : { kind: 'token', token };
};

/**
 * `by(traversal(values(k)))` IN A KEY POSITION IS `by(k)` OVER ELEMENTS (item 2958): `groupCount().by(...)` and
 * `group().by(...)`'s first `by`. Both go through `evalBy`: a traversal `by` takes the FIRST output of `values(k)`,
 * which over an element is the stored value whole (a list is NOT unfolded, a stored null IS emitted) or nothing
 * (NO_VALUE); a key `by` reads `hasOwn(bag, k) ? bag[k] : NO_VALUE`. The same value, so every consumer agrees.
 * `x3.groupCount().by(traversal(values(k)))` paid a sub-traversal per element (1550 ms) where the key spelling
 * rides the fused groupCount rungs (38 ms).
 *
 * WHERE THEY DIFFER, each excluded: over a NON-element `values` yields nothing while `by(k)` reads a Map / object
 * entry, so the step right before must produce elements (`ELEMENT_STEPS`); and a prototype name differs (see
 * `valuesTraversalKey`). `group`'s VALUE `by` is a barrier over the members, a different thing, and is untouched.
 */
export const normalizeValuesKeyBy = (plan: Plan): Plan =>
  foldGroupByCount(foldValuesGroupCount(valuesKeyBy(plan)));

/**
 * Item 3171: `<element step>.values(k).groupCount()` IS `<element step>.groupCount().by(k)` — item 2958's identity in
 * the other direction. Over an element, `values(k)` emits the stored value whole (a list is not unfolded, a stored
 * null IS emitted) or nothing; `by(k)` reads `hasOwn(bag, k) ? bag[k] : NO_VALUE` and `groupCount` skips NO_VALUE. A
 * probe over a list, `null`, `'1'` / `1` / `true`, `±0`, a float and a missing key gave the identical map with the
 * same key order. The `by` spelling rides item 3150's CSR rung (`elementGroupCount`, 33 ms) where this one took item
 * 2898's adjacency tally (111 ms) at 200,000 vertices / fanout 8. Same exclusions as 2958: the step before must
 * produce ELEMENTS, and a key on `Object.prototype` differs (`in` against `hasOwn`).
 */
/**
 * Item 3175: `group().by(<key>).by(count())` IS `groupCount().by(<key>)`: each group's value is the number of its
 * members, which is what `groupCount` tallies, under the same key `by`. A probe over `T.label` and a property key (a
 * list, null, `'1'` / `1` / `true`, `±0`, a missing key) gave the identical map in the same key order. The
 * `groupCount` spelling rides item 3150's rungs: `out().group().by(T.label).by(count())` read 683 ms against
 * `groupCount().by(T.label)`'s 37 at 200,000 vertices / fanout 8. Only a PROPERTY or TOKEN key `by` and a value `by`
 * that is exactly a bare `count()`; the legacy `keyBy` / `valueBy` fields must be absent.
 */
const foldGroupByCount = (plan: Plan): Plan => {
  const { steps } = plan;
  let changed = false;
  const next = steps.map((step): Step => {
    if (step.kind !== 'group' || !bareStep(step, ['bys'])) {
      return step;
    }

    const [key, value, ...more] = step.bys ?? [];
    const [only, ...others] = value?.kind === 'traversal' ? value.plan.steps : [];

    if (
      (key?.kind !== 'key' && key?.kind !== 'token') ||
      more.length > 0 ||
      others.length > 0 ||
      only?.kind !== 'count' ||
      !bareStep(only)
    ) {
      return step;
    }

    changed = true;

    return { kind: 'groupCount', bys: [key] };
  });

  return changed ? withSteps(plan, next) : plan;
};

const foldValuesGroupCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex(
    (s, i) =>
      i > 0 &&
      s.kind === 'values' &&
      s.keys.length === 1 &&
      !(s.keys[0] in Object.prototype) &&
      bareStep(s, ['keys']) &&
      ELEMENT_STEPS.has(steps[i - 1].kind) &&
      steps[i + 1]?.kind === 'groupCount' &&
      bareStep(steps[i + 1]),
  );
  const values = steps[at];

  if (at === -1 || values.kind !== 'values') {
    return plan;
  }

  return withSteps(plan, [
    ...steps.slice(0, at),
    { kind: 'groupCount', bys: [{ kind: 'key', key: values.keys[0] }] },
    ...steps.slice(at + 2),
  ]);
};

const valuesKeyBy = (plan: Plan): Plan => {
  const { steps } = plan;
  let changed = false;
  const next = steps.map((step, i): Step => {
    if (i === 0 || !ELEMENT_STEPS.has(steps[i - 1].kind)) {
      return step;
    }

    if (step.kind !== 'groupCount' && step.kind !== 'group') {
      return step;
    }

    const bys = step.bys ?? [];
    const by = keyPositionBy(bys[0]);

    if (by === undefined || (step.kind === 'groupCount' && bys.length !== 1)) {
      return step;
    }

    changed = true;

    return { ...step, bys: [by, ...bys.slice(1)] };
  });

  return changed ? withSteps(plan, next) : plan;
};

/** A global reducer: its answer is one value however many traversers reach it. */
const isGlobalReducer = (step: Step): boolean => {
  if (step.kind === 'groupCount') {
    // A key-spelled `by` only. A traversal `by` could read traverser state the expansion changes.
    return (step.bys ?? []).every((b) => b.kind === 'key');
  }

  return (
    (step.kind === 'sum' || step.kind === 'mean' || step.kind === 'min' || step.kind === 'max') &&
    step.scope !== 'local'
  );
};

/**
 * `repeat(<one hop>).times(k)` UNDER A REDUCER IS ITS `k` WRITTEN-OUT HOPS (item 2946), which item 574's
 * `expandRepeats` already established for `count()`: TinkerPop's `repeat` applies no uniqueness, so it IS the
 * k-fold chain. The same eligibility rules apply (one `out`/`in` body, `times` 1-16, no `emit`/`until`).
 *
 * WHY: it was a CROSS-ENGINE DIVERGENCE, error against answer. `REPEAT_BUDGET` counts traversers GLOBALLY across
 * all sources, so at 50,000 vertices of out-degree 4 `repeat(out()).times(3).values(n).sum()` RAISED here while
 * native answered 159,984,640 (its var-length guard is per SOURCE), and `out().out().out()` answered the same in
 * both. Measured with a 1.7M-walk hub too (`packages/native/probes/repeat-budget-2946.ts`): native answers every
 * reducer tail, so this converges the engines and opens no reverse divergence (item 2698's concern).
 *
 * ONLY UNDER A REDUCER, with at most a `values(k)` between. A ROW tail stays on the budget: on the hub, native
 * refuses 225M rows at its row cap, and the expansion would trade that clean raise for an out-of-memory crash.
 */
/** A bare `dedup()`: no labels, no `by` (item 3332). */
const bareDedupe = (s: Step | undefined): boolean =>
  s?.kind === 'dedupe' && (s.labels?.length ?? 0) === 0 && (s.bys?.length ?? 0) === 0;

/**
 * Item 3332: what may sit between the last `repeat` and the reducer. Item 2946 admitted at most one `values(k)`; a bare
 * `dedup()` may precede it too, and `dedup().count()` is a reducer tail of its own (a `count()` WITHOUT the dedup keeps
 * item 574's closed form). `repeat(out()).times(2).dedup().count()` RAISED the traversal budget (4.27M traversers
 * materialized from 66,667 starts at fanout 8) where `out().out().dedup().count()` answered 181,404. `expandRepeats`
 * passes every other step through, so this is the only place the rule is enforced.
 */
const reducerTailAdmits = (between: readonly Step[], last: Step): boolean => {
  const [first, second] = between;

  if (last.kind === 'count') {
    // Item 3370: a bare `count()` too, so a GATED body's expansion reaches the gated walk counts (a plain-hop body's
    // count was already item 574's closed form, and its expansion takes the same chain rung).
    return (
      last.scope !== 'local' &&
      (between.length === 0 || (between.length === 1 && bareDedupe(first)))
    );
  }

  if (!isGlobalReducer(last)) {
    return false;
  }

  if (between.length === 0) {
    return true;
  }

  if (between.length === 1) {
    return first.kind === 'values' || bareDedupe(first);
  }

  return between.length === 2 && bareDedupe(first) && second.kind === 'values';
};

export const normalizeRepeatUnderReducer = (plan: Plan): Plan => {
  const { steps } = plan;
  const last = steps.at(-1);

  if (last === undefined || !steps.some((s) => s.kind === 'repeat')) {
    return plan;
  }

  const lastRepeat = steps.findLastIndex((s) => s.kind === 'repeat');
  const between = steps.slice(lastRepeat + 1, -1);

  if (lastRepeat < 1 || !reducerTailAdmits(between, last)) {
    return plan;
  }

  const expanded = expandRepeats(steps.slice(0, lastRepeat + 1));

  return expanded === undefined
    ? plan
    : withSteps(plan, [...expanded, ...steps.slice(lastRepeat + 1)]);
};

// Item 3715: the unique-start `dedup` cut runs FIRST, so `normalizeEdgeSourceDedup` and every outer pass see its result.
const normalizeEdgeSourceDedupAfterUniqueStart = (plan: Plan): Plan =>
  normalizeEdgeSourceDedup(normalizeUniqueStartDedupe(plan));

const normalizePlanChain = (plan: Plan): Plan =>
  // Item 3371: OUTERMOST, so the union's two filtered branches are what every rung sees.
  normalizeChooseGateAsUnion(
    normalizeDepth1SimplePath(
      normalizeDirectedOtherV(
        normalizeCoalesceIdentity(
          normalizeKeyedOrderAndDedupe(
            normalizeRepeatUnderReducer(
              normalizePathBeforeCount(
                normalizeElementMapBeforeCount(
                  normalizeSelectBeforeCount(
                    normalizeOneToOneLocalBeforeCount(
                      normalizeFoldUnfold(
                        normalizeValuesKeyBy(
                          normalizePropertiesValue(
                            normalizeMapOneToLocal(
                              normalizeAggregateCapCount(
                                normalizeEdgeSourceDedupAfterUniqueStart(
                                  normalizeFlatMapInline(
                                    normalizePureSideEffect(
                                      normalizeBarrierBeforeReducer(
                                        normalizeFoldLocalReducer(
                                          normalizeOrderBeforeReducer(
                                            normalizeValuesIsToHas(
                                              normalizeAggregateCapUnfold(
                                                normalizeLocalLimitOneBeforeCount(
                                                  normalizeOptionalAtMostOneBeforeCount(
                                                    normalizeLocalSumSum(
                                                      // Item 3556: `map(P)` -> `local(P)` ALSO here, so a `map(…sum()).sum()` reaches
                                                      // `normalizeLocalSumSum` as the `local` it already folds (37 -> ~15 ms). The
                                                      // outer application stays: idempotent, it keeps every later pass's view.
                                                      normalizeMapOneToLocal(
                                                        // Item 3363: INSIDE `normalizeLocalSumSum`, so a selected traversal
                                                        // column it turns into `local(…)` reaches that pass.
                                                        normalizeProjectSelectValues(
                                                          normalizeOrderByKeyThenValues(
                                                            normalizeSelectByKeyCount(
                                                              normalizePathByKeyCount(
                                                                normalizeDedupeBeforeValueMap(
                                                                  normalizeSelectStartReversed(
                                                                    // Item 3563: `project(…).order().by(select(k))` -> `by(k)`.
                                                                    normalizeOrderBySelectKey(
                                                                      normalizeOrderDescIntoBys(
                                                                        plan,
                                                                      ),
                                                                    ),
                                                                  ),
                                                                ),
                                                              ),
                                                            ),
                                                          ),
                                                        ),
                                                      ),
                                                    ),
                                                  ),
                                                ),
                                              ),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

/**
 * THE PLAN-NORMALIZATION CHAIN `run` APPLIES, in order, exported so a test can see what `run` will route on (item
 * 2945). Item 2942 first pinned its own pass's wiring with a WALL-CLOCK budget, which failed CI twice: the shared
 * runners took 545-1244 ms for what a workstation does in ~150. A route choice is answer-equivalent, so its wiring
 * needs evidence that does not depend on the machine; reading the plan `run` routes on is that evidence.
 */
export const normalizePlanForRun = (plan: Plan): Plan =>
  // Item 3594: applied LAST, so it sees every pass's output; it reads only a top-level `E()` plan.
  normalizeEdgeMoveBeforeCount(normalizePlanChain(plan));

/**
 * Does `step` carry exactly these fields (and `kind`)? A scope, a legacy config or labels make it another step. A
 * field holding `undefined` says nothing: builders spread optional config in (`order` always carries `scope`), and
 * the first version of this check read those as present, so the rewrite never fired.
 */
const onlyFields = (step: object, fields: readonly string[]): boolean =>
  Object.entries(step).every(([f, v]) => v === undefined || f === 'kind' || fields.includes(f));

/**
 * Two element-keyed spellings rewritten to the VALUE spellings the fused walks already serve (item 2942):
 *
 * ```text
 *   order().by(k[, dir]).limit(n).values(k)   ->   values(k).order()[.by(dir)].limit(n)   1349 -> ~60 ms (3 hops)
 *   dedupe().by(k).count()                    ->   values(k).dedupe().count()             1170 -> ~40 ms
 * ```
 *
 * EXACT, and MEASURED before it was written, on a fixture with ABSENT values, a stored null, a string among
 * numbers, ties, a list and its look-alike string: identical answers in both directions and at a limit inside and
 * beyond the stream. An element whose key is absent is dropped by `order().by(k)` / `dedupe().by(k)` exactly as
 * `values(k)` drops it (`evalBy`'s NO_VALUE); a stored null is kept by both. The ORDER of the sort is
 * `compareTotal` either way. Ties between ELEMENTS cannot show, because the answer is their equal VALUES, and
 * `dedupe().by(k)` keeps one element per `valueKey` class, which is one value per class.
 *
 * Only when each step carries nothing else: no scope, no legacy config, no dedupe labels, the same key on both
 * sides, and the order's single `by` a property key.
 */
export const normalizeKeyedOrderAndDedupe = (plan: Plan): Plan => {
  const out: Step[] = [];
  const { steps } = plan;
  let changed = false;

  for (let i = 0; i < steps.length; i += 1) {
    const [a, b, c] = [steps[i], steps[i + 1], steps[i + 2]];
    const bys = a.kind === 'order' || a.kind === 'dedupe' ? (a.bys ?? []) : [];
    const [keyBy] = bys;
    const key = bys.length === 1 && keyBy.kind === 'key' ? keyBy.key : undefined;

    if (
      a.kind === 'order' &&
      key !== undefined &&
      onlyFields(a, ['bys']) &&
      // Item 2970: a global `range(a, b)` pages the same sorted stream a `take` does.
      ((b?.kind === 'take' && onlyFields(b, ['n'])) ||
        (b?.kind === 'range' &&
          onlyFields(b, ['start', 'end']) &&
          b.start >= 0 &&
          b.end >= b.start)) &&
      c?.kind === 'values' &&
      onlyFields(c, ['keys']) &&
      c.keys.length === 1 &&
      c.keys[0] === key
    ) {
      const direction = keyBy?.kind === 'key' ? keyBy.direction : undefined;

      out.push(
        c,
        direction === undefined
          ? { kind: 'order' }
          : { kind: 'order', bys: [{ kind: 'identity', direction }] },
        b,
      );
      i += 2;
      changed = true;
      continue;
    }

    if (
      a.kind === 'dedupe' &&
      key !== undefined &&
      onlyFields(a, ['bys']) &&
      b?.kind === 'count' &&
      onlyFields(b, [])
    ) {
      out.push({ kind: 'values', keys: [key] }, { kind: 'dedupe' }, b);
      i += 1;
      changed = true;
      continue;
    }

    out.push(a);
  }

  return changed ? rewritten(plan, out) : plan;
};

/**
 * `coalesce(X, identity())` IS `optional(X)` — the same rows in the same order (item 1990).
 *
 * The AST's own comments say so: `coalesce` "yields the first non-empty plan's results per
 * traverser", and an `identity` plan yields the input traverser — which is exactly what `optional`
 * does "if it yields nothing". Verified empirically before this was written, not just read:
 * `V().coalesce(out(E), identity()).values(n)` and `V().optional(out(E)).values(n)` agree on row
 * COUNT and POSITIONALLY on a 200,001-vertex fixture carrying a vertex with no `E` edges — the only
 * rows on which either differs from a bare hop.
 *
 * **AND THE PRICES DIFFER BY 4.99x, WHICH IS WHY THIS EXISTS.** `optional` has two dedicated
 * fused modules (`optional-hop.ts`, `optional-hop-values.ts`, the latter riding item 1889's CSR
 * behind the second-ask policy); `coalesce` has none — item 1629 gave `coalesceStep` a direct
 * adjacency-bucket read worth 1.26x and that is all. Measured, one shape per process:
 *
 * ```text
 *     bare hop                            40.80 ms   800,000 rows    51 ns/row
 *     optional(out(E))                    43.72      800,001         55       1.07x of the hop
 *     coalesce(out(E), identity())       218.23      800,001        273       5.35x of the hop
 * ```
 *
 * **ITEM 1480 PRICED THIS FAMILY AT ~4.7x AND CALLED THE BLOCKER STRUCTURAL** — "the fused walks
 * are SOURCE-ANCHORED, so no sub-plan can reach them". That was true of both spellings when written.
 * `optional` was then given its own rungs and `coalesce` was not, so the structural claim stopped
 * covering the gap and nothing re-checked it. [[check-the-blocker-still-holds]].
 *
 * TOP-LEVEL STEPS ONLY, deliberately: this maps the plan's own step list, so a `coalesce` nested
 * inside a `union` arm or a `local` keeps the general loop. Widening it needs a recursive walk over
 * sub-plans, which is a different change with its own risk, and `applyPlanToStream` is where nested
 * plans are handled.
 *
 * EXACTLY TWO ARMS, and the second exactly one `identity` step. Three arms are not `optional`,
 * and an `identity` with anything after it inside arm 1 is a different question — the test file
 * `coalesce-bucket-hop.test.ts` records that appending `identity()` INSIDE arm 0 is how its own
 * oracle reaches the general loop, so these shapes are genuinely distinguishable.
 */
export const normalizeCoalesceIdentity = (plan: Plan): Plan => {
  let changed = false;

  const steps = plan.steps.map((step, i): Step => {
    if (step.kind !== 'coalesce' || step.plans.length !== 2) {
      return step;
    }

    const [first, second] = step.plans;
    const next = plan.steps[i + 1];
    // Item 3085: before a bare global `count()`, ANY second arm emitting exactly one result per traverser counts as
    // `identity()` does: a `constant` (any value, an `undefined` included: the generic path emits it as a row), a bare
    // `fold()` or a bare `count()`. So `coalesce(out().has(k, 1), constant(0)).count()` reaches item 3068's
    // `optional(<hop>.has(...)).count()` rung.
    const counted = next?.kind === 'count' && bareStep(next);
    const [only] = second.steps;
    const oneToOne =
      only !== undefined &&
      second.steps.length === 1 &&
      (only.kind === 'identity' ||
        (counted &&
          (only.kind === 'constant' ||
            ((only.kind === 'fold' || only.kind === 'count') && bareStep(only)))));

    if (!oneToOne) {
      return step;
    }

    changed = true;

    return { kind: 'optional', plan: first };
  });

  return changed ? rewritten(plan, steps) : plan;
};

const SIMPLE_PATH_TAG = '~simplePath';

export const normalizeDepth1SimplePath = (plan: Plan): Plan => {
  const { steps } = plan;

  if (steps.length !== 3 && steps.length !== 4) {
    return plan;
  }

  const [source, hop, tail, proj] = steps;

  if (source.kind !== 'V' || (source.ids?.length ?? 0) > 0) {
    return plan;
  }

  if ((hop.kind !== 'out' && hop.kind !== 'in') || hop.labels.length !== 1) {
    return plan;
  }

  if (tail.kind !== 'simplePath') {
    return plan;
  }

  // Only a single-key `values` may trail, which is the bound `tagged-hop-values` itself has. Item 3226: or a bare
  // global `count()`: the rewrite keeps exactly the non-self-loop hops, whatever follows.
  if (
    proj !== undefined &&
    (proj.kind !== 'values' || proj.keys.length !== 1) &&
    !(proj.kind === 'count' && bareStep(proj))
  ) {
    return plan;
  }

  const rewrittenSteps: Step[] = [
    source,
    { kind: 'as', label: SIMPLE_PATH_TAG },
    hop,
    { kind: 'where', pred: { op: 'neq', value: SIMPLE_PATH_TAG } },
  ];

  if (proj !== undefined) {
    rewrittenSteps.push(proj);
  }

  return {
    ...rewritten(plan, rewrittenSteps),
    // See `normalizeDirectedOtherV`: this pass REMOVES the path-dependent step, which is the one
    // direction `rewritten` does not recompute for.
    readsPath: rewrittenSteps.some(stepReadsPath),
  };
};

export const normalizeDirectedOtherV = (plan: Plan): Plan => {
  const { steps } = plan;

  if (!steps.some((s) => s.kind === 'otherV')) {
    return plan;
  }

  let changed = false;
  const next: Step[] = [];
  const otherReadsPath = steps.some((s) => s.kind !== 'otherV' && stepReadsPath(s));

  for (const [i, step] of steps.entries()) {
    const prev = i === 0 ? undefined : steps[i - 1];

    /*
     * Item 3153: the PAIR `bothE(T).otherV()` is `both(T)`. For a traverser at `v`, every incident edge's other end is
     * the end that is not `v` (a self-loop's is `v` itself), which is what `both` yields — and in the same order: a
     * probe compared the two positionally over self-loops, a two-type edge and every type set (`[]`, one, two) and
     * found them identical. This is not item 1921's refusal: THAT mapped `otherV` alone to `inV` / `outV`, which
     * `bothE` cannot fix; folding the pair needs no fixed end. `hasLabel(Q).bothE(E).otherV().dedup().count()` read
     * 436 ms, against the `both` rungs' ~4.
     */
    //
    // Item 3229: NOT when the plan reads the PATH. `bothE().otherV()` puts the EDGE into each path and `both()` does
    // not, so the fold dropped it: `V().bothE(…).otherV().dedup().path()` lost every edge (a wrong answer the Gremlin
    // differential fuzz found at seed 309401639). The `inV` / `outV` mapping below keeps the edge step, so it stays.
    // `otherV` ITSELF sets `readsPath` (it reads the arrival edge), so the guard asks about every OTHER step: a first
    // cut tested `plan.readsPath` and switched the fold off everywhere.
    if (
      !otherReadsPath &&
      step.kind === 'otherV' &&
      prev?.kind === 'bothE' &&
      bareStep(prev, ['labels']) &&
      bareStep(step)
    ) {
      next.pop();
      next.push({ kind: 'both', labels: prev.labels });
      changed = true;
      continue;
    }

    const far = step.kind === 'otherV' && prev !== undefined ? EDGE_TO_FAR[prev.kind] : undefined;

    if (far === undefined) {
      next.push(step);
      continue;
    }

    changed = true;
    next.push({ kind: far });
  }

  if (!changed) {
    return plan;
  }

  const steps2 = next;

  return {
    ...rewritten(plan, steps2),
    // See the note above: this is the one pass that REMOVES path dependence.
    readsPath: steps2.some(stepReadsPath),
  };
};

export const effectivePlan = (plan: Plan, graph: Graph, tracksPath: boolean): Plan =>
  tracksPath
    ? plan
    : fuseOrderTake(
        dropUnreadAs(
          cutAtEmptyLabel(
            dropVacuousLabels(
              fuseUnionSameDir(
                /*
                 * OUTSIDE `dropCountedSelect`, so a plan that loses its `select` can then lose an
                 * `id`/`label` too — `as(x) … select(x).id().count()` needs both passes to reach a counter.
                 */
                dropCountedProjection(dropCountedSelect(flattenLinearMatch(graphFreePrefix(plan)))),
                graph,
              ),
              graph,
            ),
            graph,
          ),
        ),
      );

/** `emptyLabelCut` (item 3732), gated on the plan holding a `hasLabel` at all, as `dropVacuousLabels` is. */
const cutAtEmptyLabel = (plan: Plan, graph: Graph): Plan => {
  if ((plan.kinds & (KIND_BITS.hasLabel | KIND_BITS.hasLabelAnd)) === 0) {
    return plan;
  }

  const steps = emptyLabelCut(plan.steps, graph);

  return steps === undefined ? plan : rewritten(plan, steps);
};

/**
 * `outE(T).inV()` becomes `out(T)`, and `inE(T).outV()` becomes `in(T)` (item 1307).
 *
 * The long spelling is what a user writes when the edge is interesting on the way through, and it
 * is the same walk: for each vertex, for each incident edge of those types, the edge's far end.
 * Written the long way it had no rung at all, so the cost was not a constant factor:
 *
 * ```text
 *   V().out('T').count()               0.009 ms   <- a closed-form degree sum
 *   V().outE('T').inV().count()      ~204 ms      <- 400,000 materialised traversers
 * ```
 *
 * 18936-24433x on three isolated runs of item 1305's Gremlin spelling probe, and the twin
 * `union(out, in)` against `both` reads 228822x. Normalising rather than teaching the rungs about
 * the pair is the same choice item 1303 made on the GQL side: every rung already built for `out` —
 * the count shortcut, `hopValuesShortcut`, the seeded walks — reaches the long spelling at once.
 *
 * EQUIVALENCE IS MEASURED, NOT ASSUMED, because item 1306 is the cautionary tale: there the
 * analogous-looking rewrite of `V() + hasId(ids)` into `V(ids)` was unsound twice over (it raised
 * where the filter did not, and it did not dedupe). Checked on a fixture carrying PARALLEL edges
 * `a->b` twice, a MULTI-LABEL edge `['T','S']`, and a SELF-LOOP `a->a`, the two spellings agree on
 * the same multiset AND the same order for `count()`, for the elements themselves, for
 * `values(k)`, for the untyped `outE()`/`out()` pair, and for the incoming mirror.
 *
 * THEY DO NOT AGREE ON `path()`, and that is why this runs only when nothing reads the path.
 * The long spelling puts the EDGE in the traverser's path and `out` does not, so a plan that can
 * observe the path must keep the spelling it was given. `planReadsPath` is the test, and it is
 * conservative in the right direction: it recurses through every plan-bearing field and covers
 * `path`, `tree`, `simplePath`, `cyclicPath`, `otherV` and the closure steps, returning true when
 * in doubt. The caller applies this in the same `ctx.tracksPath` slot `dropVacuousLabels` uses, so
 * the guard cannot be forgotten at one call site and not the other.
 *
 * ADJACENCY is the second half of the guard, and it does more work than it looks. Any step between
 * the two — `as_('e')`, `aggregate`, `sack`, a filter on the edge — stops the match, which is
 * exactly right: those are the plans where the EDGE is observable for a reason other than the
 * path, and a fused hop would no longer have an edge to give them.
 *
 * `bothE(T).otherV()` is deliberately NOT fused, even though it looks like the third member of the
 * family: `otherV` is itself path-dependent (it reads the path to know which end it came from), so
 * it is already excluded by the guard above, and folding it to `both(T)` would need its own
 * argument rather than this one.
 *
 * Only the TOP-LEVEL step list is rewritten. A `repeat(outE(T).inV())` body is the same question
 * and is left for its own item: the body is reached through `subPlansOf`, and the win there is the
 * per-repetition walk rather than a shortcut this rewrite would unlock.
 */
// EXPORTED for its own assertion, the way `compileLinear` and `seedFromIndex` are on their
// sides, and not from the package barrel — the public surface is unchanged. It needs one
// because the fusion is answer-equivalent where it applies: with it disabled the suite
// returns identical rows by the slow walk, so only an assertion on the REWRITTEN PLAN can
// tell "it fused" from "it answered anyway" (item 1303 measured that distinction).
export const fuseEdgeHop = (plan: Plan): Plan => {
  // THE GATE (item 1505): this pass can only fire on a plan that CONTAINS the kind it fuses, and
  // the mask answers that in one test instead of a walk. `effectivePlan`'s six passes were 32.2% of
  // a 208 ns reused-plan call, almost all of it spent looking for steps that were not there.
  if ((plan.kinds & EDGE_STEP_BITS) === 0) {
    return plan;
  }

  const steps: Step[] = [];
  let fused = false;

  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    const next = plan.steps[i + 1];

    if (next !== undefined && step.kind === 'outE' && next.kind === 'inV') {
      steps.push({ kind: 'out', labels: step.labels });
      fused = true;
      i += 1;
      continue;
    }

    if (next !== undefined && step.kind === 'inE' && next.kind === 'outV') {
      steps.push({ kind: 'in', labels: step.labels });
      fused = true;
      i += 1;
      continue;
    }

    steps.push(step);
  }

  return fused ? rewritten(plan, steps) : plan;
};

/** The top-k bound the step after an `order` licenses: a global `take(n)` caps at `n`, a global `range(a, b)` at `b`. */
const capAfterOrder = (next: Step | undefined): number | undefined => {
  if (next?.kind === 'take' && next.scope !== 'local' && next.n >= 0) {
    return next.n;
  }

  // An open-ended range (`end < 0`) has no bound; a negative start is not a page.
  if (
    next?.kind === 'range' &&
    next.scope !== 'local' &&
    next.start >= 0 &&
    next.end >= next.start
  ) {
    return next.end;
  }

  return undefined;
};

/**
 * `order()` immediately followed by `take(n)` becomes a BOUNDED top-k (item 1574).
 *
 * GREMLIN SORTED EVERYTHING AND SLICED, where GQL already took a top-k. The same question, the
 * same graph, 200,000 vertices, medians of 5:
 *
 *     GREMLIN  V().values(k).order().limit(10)      55.2 ms    its own full sort: 66.2 (1.2x)
 *     GQL      RETURN n.k AS k ORDER BY k LIMIT 10   5.5       its own full sort: 47.7 (8.7x)
 *
 * **10.0x apart on paging**, with `boundedTopK` sitting in the GQL executor since item 1064 and no
 * counterpart here.
 *
 * NOT COVERED BY THE `order()` REFUTATIONS. Items 878/879/890/891/892 closed this function hard —
 * the sort runs at 1.13x its own floor, "no change to `sortByBys` can reach that" — but all of that
 * is about the full sort's CONSTANT FACTORS. A top-k is an ALGORITHMIC change, O(n log n) to
 * O(n log k), which is item 573's recorded distinction.
 *
 * DELIBERATELY NARROW: only a `take` IMMEDIATELY after the order, both global scope. A
 * `skip(a).take(b)` between them would need `cap = a + b` and an `order().range(a, b)` likewise;
 * neither fires here rather than risk an off-by-one in a bound that silently drops rows.
 *
 * ~~and an `order().range(a, b)` likewise~~ ITEM 2970 TAKES `range`, with the off-by-one PINNED by a test rather
 * than argued: rows `[a, b)` of the full order are among its first `b`, so `cap = b` (`capAfterOrder`). The range
 * stays, and the boundary test checks `range(a, b)` against the full sort at `b`, `b - 1` and `b + 1` around ties.
 * `x2.order().by(n, desc).range(10, 20)` measured 460 ms sorting 800,000 rows for ten.
 */
export const fuseOrderTake = (plan: Plan): Plan => {
  const { steps } = plan;
  let changed = false;
  const out: Step[] = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const next = steps[i + 1];

    const cap = capAfterOrder(next);

    if (
      step.kind === 'order' &&
      step.scope !== 'local' &&
      step.cap === undefined &&
      cap !== undefined
    ) {
      changed = true;
      out.push({ ...step, cap });
      continue;
    }

    // Item 3131: a global `tail(n)` right after the order. The `tail` is kept, as the `take` is.
    if (
      step.kind === 'order' &&
      step.scope !== 'local' &&
      step.cap === undefined &&
      step.tailCap === undefined &&
      next?.kind === 'tail' &&
      next.scope !== 'local' &&
      next.n >= 0
    ) {
      changed = true;
      out.push({ ...step, tailCap: next.n });
      continue;
    }

    out.push(step);
  }

  // The `take` is KEPT. It is already satisfied by a capped order, so it costs one pass over at
  // most `n` traversers — and leaving it in place means this pass cannot change what the plan
  // RETURNS even if the cap were computed wrongly, which is the property worth more than the pass.
  return changed ? rewritten(plan, out) : plan;
};

/**
 * `as(l)` whose label NOTHING downstream can read is removed (item 1572).
 *
 * TWO COSTS, AND THE BIGGER ONE IS NOT THE TAG COPY. `as` writes its label by COPYING the whole
 * tag map per traverser (`projection.ts`: `new Map(t.tags)` then a spread), which is a real
 * per-element cost — but it is also just another step in front of the hop, and every count/values
 * rung matches a plan PREFIX from the source. So an unread `as` makes them all DECLINE, exactly the
 * mechanism {@link dropVacuousLabels} exists for:
 *
 *     V().as(x).out(E).count()        24.1 ms  ->  0.0   the shortcut answers it again
 *     V().out(E).count()               0.0           the spelling that never bound it
 *     V().as(x).out(E).values(k)      30.1     ->  7.7   3.9x, this one IS the tag copy
 *
 * IT REUSES `tagsObservedFrom` RATHER THAN ASKING PER LABEL. The precise question is "does
 * anything read THIS label", which would mean enumerating every reader's label fields
 * (`select`, `where` keys, `dedupe` labels, `math` names, `addE` tag endpoints) and getting a wrong
 * answer means a `select` finding its tag missing. The coarse question — does anything read tags AT
 * ALL — is already answered by item 1560's allowlist, which is mutation-tested and defaults to
 * "observed". It covers both measured shapes and cannot be wrong about a label it never inspects.
 *
 * TESTED AGAINST THE KEPT SUFFIX, WALKING BACKWARDS. `as` is not tag-blind (it reads `t.tags` to
 * copy it), so checking each `as` against the ORIGINAL suffix would let a second unread `as` keep
 * the first one alive — `V().as(x).out(E).as(y).count()` would drop only `y`. Walking from the end
 * and testing what SURVIVES drops both.
 */
/**
 * EXPORTED so the KIND GATE can be asserted by IDENTITY. Removing the gate is answer-equivalent —
 * the pass simply runs, finds no `as`, and returns the same plan — so no differential test can see
 * it, and item 1506 added these gates for a measured reason (`dropVacuousLabels` was 10.7% of a
 * 175 ns reused-plan call). `dropUnreadAs(plan) === plan` is the observable.
 */
export const dropUnreadAs = (plan: Plan): Plan => {
  if ((plan.kinds & KIND_BITS.as) === 0) {
    return plan;
  }

  const { steps } = plan;
  const rev: Step[] = [];
  let changed = false;

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];

    // `rev` holds the kept suffix (in reverse); the question is existential, so order is irrelevant.
    if (step.kind === 'as' && !tagsObservedFrom(rev, 0)) {
      changed = true;
      continue;
    }

    rev.push(step);
  }

  return changed ? rewritten(plan, rev.reverse()) : plan;
};

const dropVacuousLabels = (plan: Plan, graph: Graph): Plan => {
  // THE GATE (item 1506): see {@link KIND_BITS} for why these are the only kinds that can make
  // this pass change a plan.
  if ((plan.kinds & KIND_BITS.hasLabel) === 0) {
    return plan;
  }

  const vertexSource = plan.steps[0]?.kind === 'V';
  const edgeSource = plan.steps[0]?.kind === 'E';

  if (!vertexSource && !edgeSource) {
    return plan;
  }

  const total = vertexSource ? graph.vertexCount : graph.edgeCount;

  if (total === 0) {
    return plan;
  }

  const vacuous = (step: Step): boolean => {
    if (step.kind !== 'hasLabel') {
      return false;
    }

    // MULTIPLE LABELS COUNT TOO, and this used to require exactly one (item 1547). `hasLabel`
    // is ANY-match, so if ONE of the named labels is on every element the whole disjunction is
    // vacuous — `hasLabel(P, Q)` on a graph where every vertex carries `P` removes nothing.
    // Requiring `labels.length === 1` left that filter in the plan, and the plan then takes the
    // general route where the dropped form is closed-form. Measured at 200,000 vertices, one arm
    // per process:
    //
    //     V().hasLabel(P, Q).count()            1.287 -> 0.007 ms    184x
    //     V().hasLabel(P, Q).out(E).count()     9.075 -> 0.010       908x
    //
    // both answering exactly what the single-label spelling answers.
    //
    // THE TEST IS SUFFICIENT, NOT COMPLETE, and deliberately. Two labels each on half the
    // vertices could UNION to everything while neither bucket covers it alone; deciding that needs
    // a real union and this pass runs on every query. `hasLabel(Q, R)` — half and none — is
    // correctly judged non-vacuous and measured 0.006 against 0.009 ms, so the incomplete case is
    // not where the cost is.
    const byLabel = vertexSource ? graph.verticesByLabel : graph.edgesByLabel;

    for (const label of step.labels) {
      if (byLabel.get(label)?.size === total) {
        return true;
      }
    }

    return false;
  };

  // Only a LEADING run of them: a `hasLabel` after a hop tests the hop's endpoints, which are a
  // different set from the source and not what `vertexCount` counts.
  let cut = 1;

  while (cut < plan.steps.length && COMMUTING_SOURCE_FILTERS.has(plan.steps[cut].kind)) {
    cut += 1;
  }

  const kept = plan.steps.filter((step, i) => i === 0 || i >= cut || !vacuous(step));

  return kept.length === plan.steps.length ? plan : rewritten(plan, kept);
};

/**
 * The leading filters a vacuous label may sit among — the same set `index-seed.ts` calls
 * COMMUTING_FILTERS, because the question is the same one: which steps only narrow the SOURCE
 * set, so that a label among them is still a label on the source.
 */
const COMMUTING_SOURCE_FILTERS = new Set<Step['kind']>([
  'has',
  'hasLabel',
  'hasLabelAnd',
  'hasId',
  'hasKey',
  'hasNot',
]);

const assertPlanIsSatisfiable = (plan: Plan): void => {
  // THE GATE (item 1507). Every fault this can raise requires a `path` step to scan FROM, so a
  // plan without one cannot fault here — and the loop below would otherwise walk every step to
  // discover that. Pure, single-kind precondition; the mask answers it in one test.
  if ((plan.kinds & KIND_BITS.path) === 0) {
    return;
  }

  for (let i = 0; i < plan.steps.length; i++) {
    if (plan.steps[i].kind !== 'path') {
      continue;
    }

    for (const later of plan.steps.slice(i + 1)) {
      if (ELEMENT_STEP_ON_PATH.has(later.kind)) {
        throw new LenkeError(
          `${later.kind}() is not defined on a path: a path is not an element ` +
            `(unfold() it into its elements first)`,
          { code: ErrorCode.DataException },
        );
      }

      if (!PATH_PASSTHROUGH.has(later.kind)) {
        break;
      }
    }
  }
};

/**
 * Run a plan against a graph. Always returns an `Iterable<unknown>` —
 * terminal steps (`count`, `fold`, `toList`) yield exactly one value; other
 * steps yield zero or more. This matches Gremlin's "every step is a stream"
 * model and keeps `pipe(count(), is(gt(5)))` composable.
 */
/**
 * `[… , groupCount({ by: k })]` rewritten as `[… , values(k)]`, or `undefined` — item 1834.
 *
 * ONE PROPERTY KEY ONLY. `groupCount` carries either a legacy `by` string or a `bys` modulator
 * list; only the single-key PROPERTY form is a plain `values(k)` projection. A modulator that is
 * not a bare property (or more than one of them) groups by something this swap would not reproduce,
 * so it declines rather than guessing.
 */

/**
 * EXPORTED FOR ITS OWN TEST, like `dropUnreadPathVar` on the GQL side — a route choice is
 * ANSWER-EQUIVALENT, so no value test can see it. Item 1856's four gate mutants all SURVIVED the
 * answer tests for exactly that reason: rejecting the modulator spelling, admitting a non-`key`
 * by, admitting an ambiguous plan and admitting a multi-`by` all leave the answers alone and
 * change only which route runs. The gate is therefore tested as a FUNCTION, on the plans it is
 * meant to claim and refuse.
 */
export const asGroupCountByKey = (plan: Plan): { plan: Plan } | undefined => {
  const last = plan.steps[plan.steps.length - 1];
  const groupKey = last?.kind === 'group' ? groupByCountKey(last) : undefined;

  // `group().by(k).by(count())` IS `groupCount().by(k)` (item 2939): measured identical on the generic and fused
  // paths alike — every value, the stored-null bucket, the absent-key omission, the Map's first-seen order and
  // the count's type — and it cost 1460 ms against 38 at three hops, because only the `groupCount` spelling was
  // recognised here. CLAUDE.md's equivalent-spelling class, on the Gremlin side.
  if (groupKey !== undefined) {
    return {
      plan: withSteps(plan, [...plan.steps.slice(0, -1), { kind: 'values', keys: [groupKey] }]),
    };
  }

  if (last?.kind !== 'groupCount') {
    return undefined;
  }

  const bys = last.bys ?? [];

  // An ambiguous plan carrying BOTH spellings, or more than one `by`, is refused outright rather
  // than reasoned about.
  if ((last.by !== undefined && bys.length > 0) || bys.length > 1) {
    return undefined;
  }

  /**
   * THE SAME DERIVATION `dispatch` AND `groupCountShortcut` USE — and it was NOT, until item
   * 1856. This read `typeof bys[0] === 'string'`, but `.by('k')` builds `{ kind: 'key', key: 'k' }`
   * while `groupCount({ by: 'k' })` sets the legacy `by` field, so the modulator spelling never
   * matched and the whole fused hop chain declined for it:
   *
   *     V().out(E).groupCount({by:k})          13.96 ms      V().out(E).groupCount().by(k)    41.15
   *     V().out(E).out(E).groupCount({by:k})   14.69 ms      …out(E).out(E).groupCount().by(k) 281.59
   *
   * **2.9x at one hop and 19.2x at two, for the SAME SEVEN GROUPS** — the defect class CLAUDE.md
   * opens with, where the planner recognises one spelling of a predicate and scans for another
   * that means exactly the same thing. `keyToBy` is the shared derivation, so the two spellings
   * cannot drift apart again.
   *
   * THE MAP ORDER WAS CHECKED FIRST, because a `groupCount` returns a Map and its iteration
   * order IS part of the answer (item 1834). Both spellings already produced the same order at
   * every width, so routing the modulator through the fused walk preserves its answer exactly
   * rather than merely producing the same groups.
   */
  const by = bys[0] ?? keyToBy(last.by);
  const key = by.kind === 'key' ? by.key : undefined;

  /*
   * A TOKEN `by(T.label)` / `by(T.id)` (item 2968) rides the same fused walk with a `label()` / `id()` projection:
   * over an element the step and the token give the same value (`labelOf` is the cached sole label, else the first;
   * `v.id` either way), and neither yields NO_VALUE, so the tally matches. Item 2968's rewrite turns
   * `by(traversal(label()))` into this token, which alone left `x2.groupCount().by(traversal(label()))` at ~400 ms.
   */
  if (key === undefined && by.kind === 'token' && (by.token === 'label' || by.token === 'id')) {
    return {
      plan: withSteps(plan, [...plan.steps.slice(0, -1), { kind: by.token }]),
    };
  }

  if (key === undefined) {
    return undefined;
  }

  return {
    plan: withSteps(plan, [...plan.steps.slice(0, -1), { kind: 'values', keys: [key] }]),
  };
};

/**
 * `<hop chain>.groupCount().by(k)` answered by the FUSED values walk plus a tally — item 1834.
 *
 * EXTRACTED BECAUSE LINT SAID SO, exactly as `deepWidthReductions` was on the GQL side at item
 * 1832: this branch took `run`'s loop to a cyclomatic complexity of **40 against a limit of 35**.
 * Raising the limit would hide the accumulation one branch at a time; this keeps the budget
 * meaningful for whoever adds the next fusion.
 *
 * `undefined` means "not this shape, carry on" — distinct from a traversal that legitimately
 * answers with an empty Map, which comes back as a one-element array holding it.
 */
/**
 * `V(id, …)` answered as a closed-form count — extracted at item 1834 only to keep `run`'s loop
 * inside its complexity budget, with its branch structure and its position unchanged. The comment
 * that stood above it in the loop still applies and lives at `seededNodeCountShortcut`.
 */
const seededNodeCount = (plan: Plan, graph: Graph, ctx: RunContext): unknown[] | undefined => {
  const n = ctx.tracksPath ? undefined : seededNodeCountShortcut(plan, graph);

  return n === undefined ? undefined : [n];
};

const GROUP_REDUCERS: ReadonlySet<string> = new Set(['sum', 'max', 'min', 'mean', 'count']);

/**
 * `<hop chain>.group().by(<key>).by(values(<v>).<reducer>())` from the fused hop walk (item 2940): 1.5 s at three
 * hops through the generic pipeline, against ~35 ms for the ungrouped `values(<v>).<reducer>()`. Admitted: exactly
 * two modulators (no legacy `keyBy` / `valueBy`), the value-by a traversal of `values` with ONE key then ONE
 * reducer from `GROUP_REDUCERS` with no scope. The walk must take the whole prefix (`rest` empty), so it yields the
 * far ELEMENTS. `groupOverWalk` keeps `groupStep`'s rules.
 */
/** EXPORTED FOR ITS OWN TEST: a route choice is answer-equivalent, so only a gate test can see a mutant in it. */
/**
 * Item 3281: the key item 3087's weighted fold reads: a property name, or for a `T.label` / `T.id` key (a token by,
 * or a by of one bare `label()` / `id()` step) the element's own `evalBy`, so the key is the generic step's to the
 * bit. Anything else is `undefined` (the fused walk keeps it).
 */
/** EXPORTED FOR ITS OWN TEST: a route choice is answer-equivalent (the fused walk answers a declined key too). */
export const weightedKeyOf = (
  keyBy: By,
  graph: Graph,
  ctx: RunContext,
): string | ((element: unknown) => unknown) | undefined => {
  if (keyBy.kind === 'key') {
    return keyBy.key;
  }

  const [only] = keyBy.kind === 'traversal' ? keyBy.plan.steps : [];
  const tokenLike =
    (keyBy.kind === 'token' && (keyBy.token === 'label' || keyBy.token === 'id')) ||
    (keyBy.kind === 'traversal' &&
      keyBy.plan.steps.length === 1 &&
      (only.kind === 'label' || only.kind === 'id') &&
      bareStep(only));

  return tokenLike ? (element) => evalBy(keyBy, element, graph, ctx) : undefined;
};

/**
 * Item 3558: `V().group().by(<key>).by(values(<v>).<sum|mean|min|max|count|fold>())` over the plain vertex scan. It took
 * the generic `groupStep`, which keeps every member traverser and runs the value sub-traversal per group: census BC6
 * `V().group().by(k).by(values(n).sum())` made 689k objects (3.4 per vertex) and read 33 ms at 200,000 vertices,
 * against 3 for `by(count())`. `V(ids)` enumerates a given set and is declined.
 */
/**
 * Item 3559: the vertex scan as a CURSOR (item 2900's protocol), filled from `verticesById` in a tight loop with no calls,
 * in `graph.vertices`' own order. Iterating `graph.vertices` with `for…of` inside `groupOverWalk` made ONE object per
 * vertex whenever the loop body called out of line (`evalBy`, `stepGroupReducer`, `compareTotal`): bisected, each
 * call alone was enough, and writing the same work inline removed it. The `{ value, done }` iterator result is the
 * object that is scalar-replaced only when nothing in the loop body escapes it; here the fill loop has no call.
 */
/** Item 3587: the vertices carrying ANY of `labels`, in scan order, gathered with `forEach` (no iterator result each). */
const labelledScan = (graph: Graph, labels: readonly string[]): Vertex[] => {
  const kept: Vertex[] = [];

  graph.verticesById.forEach((v) => {
    if (hasAnyLabel(v.labelSet, labels)) {
      kept.push(v);
    }
  });

  return kept;
};

const vertexScanWalk = (
  graph: Graph,
  /** Item 3587: keep only vertices carrying ANY of these labels (a leading `hasLabel`), in the same scan order. */
  labels?: readonly string[],
): Iterable<unknown> & { cursor: () => (buf: unknown[]) => number } => ({
  [Symbol.iterator]: () =>
    labels === undefined
      ? graph.verticesById.values()
      : labelledScan(graph, labels)[Symbol.iterator](),
  cursor: () => {
    if (labels !== undefined) {
      // A filtering test inside the `Map` iterator's loop let each `next()` result escape (200k objects on census BEx2):
      // the kept vertices are gathered once and served by index instead.
      const kept = labelledScan(graph, labels);
      let at = 0;

      return (buf) => {
        let m = 0;

        while (m < CURSOR_CHUNK && at < kept.length) {
          buf[m] = kept[at];
          m += 1;
          at += 1;
        }

        return m;
      };
    }

    const it = graph.verticesById.values();

    return (buf) => {
      let m = 0;

      while (m < CURSOR_CHUNK) {
        const r = it.next();

        if (r.done === true) {
          break;
        }

        buf[m] = r.value;
        m += 1;
      }

      return m;
    };
  },
});

let scanGroupRuns = 0;

/** How many times the bare-scan group ran: a test's evidence of the route (item 3558). */
export const scanGroupRunsForTest = (): number => scanGroupRuns;

const scanGroup = (
  /** `[V]`, or item 3587's `[V, hasLabel(…)]`: the scan's source and its optional label filter. */
  head: readonly Step[],
  keyBy: By,
  read: Step,
  reduce: Step,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const [source, filter] = head;
  const labels = filter?.kind === 'hasLabel' ? filter.labels : undefined;

  if (
    source.kind !== 'V' ||
    (source.ids?.length ?? 0) > 0 ||
    read.kind !== 'values' ||
    read.keys.length !== 1
  ) {
    return undefined;
  }

  scanGroupRuns += 1;

  if (reduce.kind === 'fold' && bareStep(reduce)) {
    return [groupFoldOverWalk(vertexScanWalk(graph, labels), keyBy, read.keys[0], graph, ctx)];
  }

  if (!GROUP_REDUCERS.has(reduce.kind) || (reduce as { scope?: unknown }).scope !== undefined) {
    return undefined;
  }

  return [
    groupOverWalk(
      vertexScanWalk(graph, labels),
      keyBy,
      read.keys[0],
      reduce.kind as GroupReducerKind,
      graph,
      ctx,
    ),
  ];
};

export const fusedHopChainGroup = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const last = plan.steps.at(-1);

  if (ctx.tracksPath || plan.steps.length < 2 || last?.kind !== 'group') {
    return undefined;
  }

  const bys = last.bys ?? [];

  if (last.keyBy !== undefined || last.valueBy !== undefined || bys.length !== 2) {
    return undefined;
  }

  const [keyBy, valueBy] = bys;

  if (valueBy.kind !== 'traversal' || valueBy.plan.steps.length !== 2) {
    return undefined;
  }

  const [read, reduce] = valueBy.plan.steps;

  // Item 3558: a bare `V().group()…` (no hop) folds `graph.vertices` directly, the same elements in the same order the
  // generic `groupStep` sees, through the same `groupOverWalk` / `groupFoldOverWalk` the hop chains use.
  if (plan.steps.length === 2) {
    return scanGroup(plan.steps.slice(0, 1), keyBy, read, reduce, graph, ctx);
  }

  // Item 3587: the same scan behind a leading `hasLabel(…)`, filtered in scan order. Census BE9
  // `V().hasLabel(Q).group().by(k).by(values(n).max())` ran the generic `groupStep` (191k objects per run), where the
  // unlabelled spelling rode this scan (998).
  const [, filter] = plan.steps;

  if (
    plan.steps.length === 3 &&
    filter.kind === 'hasLabel' &&
    bareStep(filter, ['labels']) &&
    filter.labels.length > 0
  ) {
    return scanGroup(plan.steps.slice(0, 2), keyBy, read, reduce, graph, ctx);
  }

  // Item 3264: `values(<v>).fold()` per group, in walk order, over the fused walk (no weighted fold: a list keeps order).
  if (
    read.kind === 'values' &&
    read.keys.length === 1 &&
    reduce.kind === 'fold' &&
    bareStep(reduce)
  ) {
    const folded = fusedProjectedValues(
      withSteps(plan, plan.steps.slice(0, -1)),
      graph,
      false,
      ctx,
    );

    return folded === undefined || folded.rest.length > 0
      ? undefined
      : [groupFoldOverWalk(folded.values, keyBy, read.keys[0], graph, ctx)];
  }

  if (
    read.kind !== 'values' ||
    read.keys.length !== 1 ||
    !GROUP_REDUCERS.has(reduce.kind) ||
    (reduce as { scope?: unknown }).scope !== undefined
  ) {
    return undefined;
  }

  // Item 3087: a PROPERTY key over a plain vertex-hop chain folds each reached vertex ONCE with its walk count
  // (item 2950's `groupOverWeighted`, exact or `undefined`), in generic first-seen order; the walk answers otherwise.
  // Item 3281: a `T.label` / `T.id` key too (token or bare `label()` / `id()` traversal), read through `evalBy` itself.
  const weightedKey = weightedKeyOf(keyBy, graph, ctx);
  const head = weightedKey === undefined ? undefined : headOf(plan.steps);
  const hops = head === undefined ? undefined : hopsOf(plan, head.next);
  const weighted =
    head === undefined || hops === undefined || weightedKey === undefined
      ? undefined
      : groupOverWeighted(
          // Item 3588: the dense arrays themselves when they exist (no `[vertex, ways]` pair per reached vertex, census
          // BEx3 `out().group().by(k).by(values(n).max())` 401k objects), else the sparse walk: `orderedWalkWeights`' own
          // choice, made once.
          denseOrderedArrays(graph, head.label, hops) ?? walkWeights(graph, head.label, hops),
          weightedKey,
          read.keys[0],
          reduce.kind as GroupReducerKind,
        );

  if (weighted !== undefined) {
    return [weighted];
  }

  const walked = fusedProjectedValues(withSteps(plan, plan.steps.slice(0, -1)), graph, false, ctx);

  if (walked === undefined || walked.rest.length > 0) {
    return undefined;
  }

  return [
    groupOverWalk(walked.values, keyBy, read.keys[0], reduce.kind as GroupReducerKind, graph, ctx),
  ];
};

const fusedHopChainGroupCount = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  /**
   * `tracksPath` disqualifies every fused walk here for `hopValuesShortcut`'s stated reason: the
   * walk emits bare values and builds no traverser, so it has no path to carry.
   *
   * AND THREE STEPS IS A MEASURED FLOOR, NOT A TIDY GUARD. `V().groupCount().by(k)` is TWO steps
   * and is served by `groupCountShortcut` well above this; without this line it still reached here
   * and paid three shortcut probes that can never admit it, which showed up as the node-level
   * `grouped` row moving **0.83x at the median** in the control A/B. Dropping out early returns it.
   */
  // Item 2943: the start-keyed `as(a)…select(a).groupCount().by(k)` from walk counts. BEFORE the path guard:
  // that shape always tracks a path (it selects a tag back), and it answers the WHOLE plan, so no later step
  // can ask for one.
  const tagged = taggedStartGroupCount(plan, graph);

  if (tagged !== undefined) {
    return tagged;
  }

  // Item 2960: `as(t).<hop>.<hop>.where(neq(t) | eq(t)).count()` from the adjacency, without walking.
  const neqCount = taggedNeqCount(plan, graph);

  if (neqCount !== undefined) {
    return neqCount;
  }

  // Item 2964: `<hops or unions of hops>.dedup().count()` from a reachable set.
  const reachable = reachableDedupCount(plan, graph);

  if (reachable !== undefined) {
    return reachable;
  }

  // Item 2963: a chain whose edges are FILTERED (`outE(T).has(k, p).inV()`, two segments or more) under `count()`.
  const filteredCount = edgeFilteredChainCount(plan, graph);

  if (filteredCount !== undefined) {
    return filteredCount;
  }

  // Item 2951: a hop chain the fused values walk DECLINES (a `both`, or a multi-label hop) under a global
  // `values(k)` reducer, from forward walk counts. Its shape admits only those chains, so it takes nothing the
  // walk answers; handed on from here because `run`'s loop is at its complexity budget.
  // Item 3130: an edge step with no vertex hop (`V().bothE(E).values(w).mean()`), from one pass over the edge bucket.
  // Item 3133: `optional(<hop>)` segments under a `values(k)` reducer, from item 2969's forward counts.
  const reduced =
    walkCountReduce(plan, graph) ??
    edgeStepReduce(plan, graph) ??
    // Item 3511: an `E()` source, one fold over the edges.
    edgeSourceReduce(plan, graph) ??
    // Item 3516: an `E()` source with edge tests, counted in one pass.
    edgeSourceTestCount(plan, graph) ??
    optionalChainReduce(plan, graph) ??
    localFirstReduce(plan, graph);

  if (reduced !== undefined) {
    return reduced;
  }

  // Item 2990: `coalesce(<hops>, …).count()` from per-branch walk counts.
  const coalesced = coalesceHopCount(plan, graph);

  if (coalesced !== undefined) {
    return coalesced;
  }

  // Item 2994: `repeat(<hop>).times(k).emit().count()` from per-length walk totals.
  const emitted = repeatEmitCount(plan, graph);

  if (emitted !== undefined) {
    return emitted;
  }

  // Item 2995: `local(<hop>.range(a, b)).count()` as Σ clamp(degree − a, 0, b − a).
  const sliced = localRangeCount(plan, graph);

  if (sliced !== undefined) {
    return sliced;
  }

  // Item 2996: `outE(T)|inE(T).groupCount().by(k)` tallied off the adjacency buckets.
  const edgeKeyed = edgeKeyGroupCount(plan, graph);

  if (edgeKeyed !== undefined) {
    return edgeKeyed;
  }

  // Item 3011: `<vertex hops>.groupCount()` keyed by the reached vertex, from per-level walk weights.
  const elementKeyed = elementGroupCount(plan, graph);

  if (elementKeyed !== undefined) {
    return elementKeyed;
  }

  // Item 3015: `group().by(<key>).by(<edge step>.values(w).<reducer>())` over the starts, from their adjacency.
  const edgeValued = groupEdgeValues(plan, graph, ctx);

  if (edgeValued !== undefined) {
    return edgeValued;
  }

  // Item 3016: `<vertex hops>.where(<hop>.count().is(pred)).count()` from walk weights and a degree test.
  // Item 3626: and `local(<hop>.values(k).<reducer>()).max|min()` over the starts, folded without traversers.
  const degreeFiltered =
    degreeWhereCount(plan, graph) ??
    localValueExtremum(plan, graph, ctx) ??
    // Item 3627: `coalesce(<one-step options>).sum|mean|min|max()` over the starts, picked and folded directly.
    pickedCoalesceReduce(plan, graph) ??
    // Item 3632: a capped multi-key `order()` page over the vertex source, then `values(j)`.
    vertexOrderPage(plan, graph, ctx) ??
    // Item 3670: its edge twin, a capped `order().by(k)` page over a bare `E()` with an optional far-end tail.
    edgeOrderPage(plan, graph, ctx) ??
    // Item 3671: a capped `project(…).order().by(<key>)` page over the vertex source, keyed before any row is built.
    projectOrderPage(plan, graph, ctx) ??
    // Item 3637: `values(k).math(expr).sum|mean|min|max()` over the starts, evaluated per value.
    mathValuesReduce(plan, graph) ??
    // Item 3638: `<one-label hop>.range(a, b)|limit(n).dedup().count()` over the starts, in walk order.
    slicedHopDedupCount(plan, graph);

  if (degreeFiltered !== undefined) {
    return degreeFiltered;
  }

  // Item 3558: a bare `V().group()…` is handed to `fusedHopChainGroup` (which declines what it does not take) BEFORE
  // the three-step floor; a two-step `groupCount` still stops here, so its route is unchanged.
  if (plan.steps.length === 2 && plan.steps[1].kind === 'group') {
    return fusedHopChainGroup(plan, graph, ctx);
  }

  if (ctx.tracksPath || plan.steps.length < 3) {
    return undefined;
  }

  const byKey = asGroupCountByKey(plan);

  // Not a group COUNT: item 2940's grouped reducer over the same fused walk, if it is one. Handed on from here
  // rather than given its own branch in `run`'s loop, which is at its complexity budget.
  if (byKey === undefined) {
    return fusedHopChainGroup(plan, graph, ctx);
  }

  /**
   * ALL THREE VALUES WALKS, IN THE SAME `??` ORDER THE `projected` PATH USES — and the one-hop
   * two of them are here because fixing the deeper widths alone CREATED an inversion. With only
   * `hopChainValuesShortcut` (which requires two or more hops) the grid read:
   *
   * ```text
   *   grouped   depth1  depth2  depth3  depth4  depth5
   *               6.3     0.8     0.9     1.2     1.3     <- a SHORTER chain costing 7.7x
   * ```
   *
   * That is item 1824's lesson repeating a third time: a fix applied at one width turns the unfixed
   * neighbour into the anomaly. The order is item 1535's — no plan an earlier rung already admits
   * can change route — so it is copied rather than re-chosen.
   */
  /**
   * THE SHARED CHAIN, NOT A SECOND COPY OF IT (item 1892) — and the second copy is why this
   * shape was the Gremlin screen's slowest at scale. It listed `hopValuesShortcut`,
   * `startFilteredHopValues` and `hopChainValuesShortcut` by hand, so when item 1889 put the CSR
   * walk at the TOP of `fusedProjectedValues` and items 1883/1884 added two more rungs below it,
   * none of the three reached this call site: `V().out(E).groupCount().by(k)` kept the per-vertex
   * bucket walk and read **142.58 ms** on the 200,000-vertex screen where its own `values` twin read
   * 71.24.
   *
   * `fusedProjectedValues` is the one chain, with the `tracksPath` guard folded in — already
   * checked above, and passing `false` here would be a second opinion about it. Two copies of one
   * route list is the hazard `detectDistinctCount`'s note names on the GQL side, and this is the
   * Gremlin instance of it.
   */
  const walked = fusedProjectedValues(byKey.plan, graph, ctx.tracksPath, ctx);

  return walked?.rest.length === 0 ? [tallyProjectedGroupCount(walked.values)] : undefined;
};

/**
 * A residual the FUSED VALUES WALK can absorb, instead of wrapping each value in a traverser.
 *
 * EXTRACTED BECAUSE LINT SAID SO, exactly as `asGroupCountByKey` and `fusedHopChainGroupCount`
 * were at item 1834: the second residual arm took `run` to a cyclomatic complexity of **36 against
 * a limit of 35**. Raising the limit would hide the accumulation one branch at a time.
 *
 * ORDER IS LOAD-BEARING. The AGGREGATE is tried before the SORT, and they are disjoint — one takes
 * a `min`/`max` terminal and the other an `order` — so the order is for reading rather than for
 * correctness. Both must stay ahead of the generic residual route below, which is what they
 * replace: placed after it, neither would ever be reached.
 */
/**
 * EXTRACTED FOR THE COMPLEXITY GATE, as `scanValuesShortcut`, `fusedProjectedResidual` and
 * `scanResidualWalk` were before it — `run` reached 37 against a limit of 35 when the label-seeded
 * fusion was wired inline (item 2037). It decides nothing the call site did not: a null seed has no
 * stream to fuse.
 */
const labelSeededFusionFor = (
  residual: Iterable<unknown> | undefined,
  seeded: { stream: Iterable<{ value: unknown }>; steps: readonly Step[] } | null,
  // `ctx` RATHER THAN `tracksPath` (item 2069) — same reason as `valuesFromIndexOrScan`: the
  // residual needs the side-effect bag, and two parameters carrying one context drift apart.
  ctx: RunContext,
  effective: Plan,
): Iterable<unknown> | undefined => {
  /*
   * THE RESIDUAL KEEPS ITS PRECEDENCE, and the choice lives HERE rather than at the call site so
   * `run` carries one `if` and no `??`: each of those counts against the complexity gate, and `run`
   * sits at the limit (item 2037 hit 37, then 36, before this shape).
   *
   * The seeded call is never wasted: `residual` is non-undefined only when `projected !== undefined`,
   * and `seeded` is `null` in exactly that case.
   */
  if (residual !== undefined) {
    return residual;
  }

  const fused =
    seeded === null
      ? undefined
      : labelSeededValuesFusion(seeded.stream, seeded.steps, ctx.tracksPath);

  if (fused === undefined) {
    return undefined;
  }

  /*
   * **A TRAILING TERMINAL RIDES `fusedProjectedResidual` (item 2042).** An empty `rest` means the
   * walk answered the whole plan, which is item 2037's case. A non-empty one is offered to the same
   * fusion every other values walk uses — it takes `order`/`count`/`fold`/`min`/`max`/`aggregate().cap()`
   * and declines the rest, and declining returns `undefined`, leaving the plan exactly where it was
   * before this rung existed.
   *
   * THE CHOICE LIVES HERE, NOT AT THE CALL SITE: `run` sits at the complexity limit, and item
   * 2037 already spent three attempts discovering that an extra `if` or even a `??` out there costs
   * one point each.
   */
  return fused.rest.length === 0 ? fused.values : fusedProjectedResidual(fused, effective, ctx);
};

/** Item 3065: the tagged hop rung, else the weighted top-K page. A helper only for `run`'s complexity gate. */
const taggedOrWeightedValues = (
  effective: Plan,
  graph: Graph,
  tracksPath: boolean,
): Iterable<unknown> | undefined =>
  taggedHopValues(effective, graph)?.values ??
  // Item 3687: a tag on the MIDDLE vertex read back after one more hop, `a` repeated by its second-hop degree.
  midTagSelect(effective, graph) ??
  weightedProjectedTopK(effective, graph, tracksPath) ??
  // Item 3073: the same page over the far VERTICES ordered by a key.
  weightedElementTopK(effective, graph, tracksPath, run);

/**
 * Item 2970's top-k page (the top `b` less its first `a`), and item 3682's one reducer over it: the reducer runs as the
 * GENERIC step over the page's traversers, so its semantics (an empty page, a non-number's raise, the result type) are
 * the generic fold's, over at most `b` values. A reducer needs the graph; a caller without one declines.
 */
const topKPage = (
  values: HopWalk,
  topK: NonNullable<ReturnType<typeof fusableProjectedTopK>>,
  graph: Graph | undefined,
  ctx: RunContext,
): unknown[] | undefined => {
  if (topK.tail !== undefined && graph === undefined) {
    return undefined;
  }

  const top = topKProjectedWalk(values, topK);
  const page = topK.skip === undefined ? top : top.slice(topK.skip);

  if (topK.tail === undefined || graph === undefined) {
    return page;
  }

  const reduced: unknown[] = [];

  for (const t of applyStep(
    topK.tail,
    page.map((v) => startTraverser(v, false)),
    graph,
    ctx,
  )) {
    reduced.push(t.value);
  }

  return reduced;
};

const fusedProjectedResidual = (
  projected: HopValues,
  effective: Plan,
  /*
   * `ctx` IS HERE ONLY FOR THE SIDE-EFFECT BAG (item 2069). The `aggregate`/`store` + `count` arm
   * must populate the bag identically to the generic path — `ast.ts` exposes `sideEffects` to
   * expression evaluation, so a bag is observable in general and this fusion is not licensed to skip
   * it. Threading one parameter was the cost of not weakening that.
   */
  ctx: RunContext,
  /** Item 3568: the element top-k arm needs it; a caller without one (the label-seeded fusion) skips that arm. */
  graph?: Graph,
): Iterable<unknown> | undefined => {
  /**
   * ONE ORDER-INVARIANT AGGREGATE, FOLDED IN PLACE — item 1857. Measured at 50,000 vertices x
   * fanout 4, against the same walk with no aggregate at **9.48 ms**:
   *
   *     V().out(E).values(k)            9.48 ms
   *     V().out(E).values(k).min()     21.93 ms      ->  12.36   1.77x
   *     V().out(E).values(k).max()     28.74 ms      ->  11.62   2.47x
   *
   * — the reduce was costing more than the walk it reduces, which is the same shape item 1630
   * found for a residual `order()` below.
   *
   * **`sum`/`mean` ARE NOW HERE TOO (item 2408), AND THEY WERE THE LARGEST OF THE FOUR.** The
   * same walk at 200,000 vertices / 1,000,000 edges, one shape per process, median of 9:
   *
   *     V().out(E).values(k)            91.94 ms   <- the FLOOR: it MATERIALIZES all 800,000 values
   *     V().out(E).values(k).sum()     226.66      <- 2.47x the arm that allocates 800,000 slots
   *     V().out(E).values(k).mean()    224.62
   *     V().out(E).values(k).min()     103.54      <- already folded here since item 1857
   *
   * THEY WERE REFUSED FOR AN INVARIANT THAT NO LONGER BINDS, not forgotten. This read: "an f64
   * addition is order-sensitive in its last ulp … and byte-identity with the Rust engine is a hard
   * invariant." Item **2401** replaced that with a PRECISION contract (`n·ε·Σ|xᵢ|`, explicitly not
   * bit-identical across engines) and item **2400** freed the walk-order premise underneath it, so
   * a re-association is the contract rather than a different answer. `fusableProjectedAggregate`
   * carries the full argument, and item 1918's 12/12 bit-identical FFI measurement is why taking it
   * costs nothing.
   *
   * TWO FOLDS, NOT ONE WIDENED LOOP: `min`/`max` reduce over `compareTotal`'s total order and
   * `sum`/`mean` add through `asNumber`, so a single accumulator would have to branch per element on
   * a decision the gate already made per plan.
   */
  // A LEADING `is(pred)` filters the walk and hands the rest back to this same dispatch (item 2905), so
  // every residual below can sit behind one. A shape no arm claims after it still returns `undefined`
  // and runs the generic pipeline from the unfiltered walk, exactly as before.
  const [lead] = projected.rest;

  if (lead?.kind === 'is') {
    const values = filteredProjectedWalk(projected.values, lead.pred);
    const rest = projected.rest.slice(1);

    return rest.length === 0
      ? values
      : fusedProjectedResidual({ values, rest }, effective, ctx, graph);
  }

  const folded = fusableProjectedAggregate(projected.rest);

  if (folded !== undefined) {
    return folded === 'sum' || folded === 'mean'
      ? foldProjectedNumeric(projected.values, folded)
      : foldProjectedMinMax(projected.values, folded);
  }

  /*
   * A RESIDUAL THAT IS ONLY A GLOBAL `count()` IS COUNTED ON THE DRAIN (item 2020) — the cheapest
   * reduce in the language was the only one still on the generic route, and it measured 2.1x the
   * cost of the sibling that MATERIALIZES 85,713 rows. See `fusableProjectedCount`.
   */
  if (fusableProjectedCount(projected.rest)) {
    return countProjectedWalk(projected.values);
  }

  /**
   * A RESIDUAL THAT IS ONLY A GLOBAL `fold()` BECOMES ONE DRAINED LIST (item 1909), instead of
   * wrapping all 800,000 elements in traversers for `foldStep` to push one at a time.
   *
   *     200,000 vertices / 1,000,000 edges, one shape per process, median of 7:
   *       V().out(E)                      4.48 ms    (the walk's drain, item 1889/1893)
   *       V().out(E).fold()              99.47       <- the same walk, ITERATED
   *       V().out(E).values(k)           42.99
   *       V().out(E).values(k).fold()   137.77       <- +95 ms, the same delta
   *
   * BOTH DELTAS ARE ~95 ms OVER 800,000 ELEMENTS, which is what identifies the cost: it is not
   * accumulating a list (an array push is ~2 ns) but ITERATING a walk that can be DRAINED —
   * item 1412's rule, and the profile agrees (73% in `generatorResume` plus the adjacency
   * generator, nothing in the push).
   *
   * AND `aggregate('x').cap('x')` / `store('x').cap('x')` ARE DELIBERATELY NOT HERE. They
   * measure 1.09x and 1.03x of `fold` so they would ride the same win, but a side effect that
   * also PASSES THE STREAM THROUGH is a different emit contract from a barrier that replaces it,
   * and `aggregate` and `store` differ from each other on eagerness in TinkerPop. One question at
   * a time; the numbers are recorded at item 1909 for whoever takes it.
   */
  if (fusableProjectedFold(projected.rest)) {
    return foldProjectedList(projected.values);
  }

  if (fusableProjectedDedupeCount(projected.rest)) {
    return dedupeCountProjectedWalk(projected.values);
  }

  if (fusableProjectedDedupe(projected.rest)) {
    return dedupeProjectedWalk(projected.values);
  }

  const tailN = fusableProjectedTail(projected.rest);

  if (tailN !== undefined) {
    return tailProjectedWalk(projected.values, tailN);
  }

  if (fusableProjectedGroupCount(projected.rest)) {
    return [tallyProjectedGroupCount(projected.values)];
  }

  /**
   * `aggregate(k).cap(k)` AND `store(k).cap(k)` ARE THE SAME LIST (item 1911), so they take the
   * same drain. Item 1909 measured them at 1.09x and 1.03x of `fold` and declined them on a
   * contract argument that `fusableProjectedBagCap` shows does not bind with `cap` terminal.
   *
   *     V().out(E).aggregate(x).cap(x)   107.61 ms   ->  the fold's 4.13
   *     V().out(E).store(x).cap(x)       101.83
   */
  if (fusableProjectedBagCap(projected.rest)) {
    return foldProjectedList(projected.values);
  }

  /*
   * `aggregate(k).count()` / `store(k).count()` (item 2069). ITEM 1909's REFUSAL OF THE
   * PASS-THROUGH FORM DOES NOT BIND UNDER `count`, because `count` is a NON-CANCELLING full consumer
   * and the eagerness difference it names is observable only when something stops the stream early.
   * `fusableProjectedBagCount` carries the argument; `projected-fold.test.ts` pins the shape where it
   * WOULD bind (`aggregate(x).limit(0).cap(x)` = 6 against `store(y).limit(0).cap(y)` = 1).
   *
   * Item 2068 measured the gap: 22.4 ms against the `cap` sibling's 3.0 for the same enumeration and
   * the same bag — 7.3x, with a traverser per element as the whole difference.
   */
  /*
   * A BARE TRAILING `aggregate(k)` (item 2070) — the barrier with nothing after it. `store` is NOT
   * admitted: the stream passes through to a caller who may stop early, and `store` is lazy by
   * contract where `aggregate` already materializes the upstream. `fusableProjectedBarrier` carries
   * the argument. 47.14 ms fused against 165.64 generic, same 600,000 rows.
   */
  if (fusableProjectedBarrier(projected.rest)) {
    const [barrier] = projected.rest;

    // Narrowed, not cast — the gate's boolean does not carry the kind to the type system.
    if (barrier.kind === 'aggregate') {
      return barrierProjectedBag(projected.values, barrier.key, ctx);
    }

    /*
     * `store` TAKES A DIFFERENT ARM, NOT THE SAME ONE (item 2112). `barrierProjectedBag` returns the
     * drained array, which would make the result eager for every consumer — and `run` is the lazy public
     * API. `barrierProjectedStore` is lazy as an iterator and eager via `drain`, over ONE generator, so a
     * caller that `break`s out bags only what it pulled. 1.50x over the generic path (item 2111).
     */
    if (barrier.kind === 'store') {
      return barrierProjectedStore(projected.values, barrier.key, ctx);
    }
  }

  if (fusableProjectedBagCount(projected.rest)) {
    const [bag] = projected.rest;

    /*
     * NARROWED, NOT CAST. `fusableProjectedBagCount` has already established that this step is an
     * `aggregate` or a `store`, both of which carry a `key` — but the gate's boolean return does not
     * carry that to the type system, and a cast here would survive the gate being widened later.
     */
    if (bag.kind === 'aggregate' || bag.kind === 'store') {
      return countProjectedBag(projected.values, bag.key, ctx);
    }
  }

  // A RESIDUAL THAT IS ONLY A GLOBAL `order()` IS SORTED IN PLACE (item 1630), instead of wrapping
  // every value in a traverser for `orderStep` to spread back into an array. `V().out(T).values(k)`
  // rides the fused walk at 96.81 ms over 1M edges and `.order()` took it to **471.56 against a
  // hand floor of 146.27 — 3.22x**; the capped spelling returned TEN ROWS in 272.00.
  const consumed = effective.steps.length - projected.rest.length;
  const topK = fusableProjectedTopK(projected.rest, effective.steps[consumed - 1]);
  const orderTail = fusableProjectedOrderTail(projected.rest, effective.steps[consumed - 1]);

  if (orderTail !== undefined) {
    // The n GREATEST, latest-first among ties, reversed into the generic sort's ascending tail order.
    return topKProjectedWalk(projected.values, { ...orderTail, lateTies: true }).toReversed();
  }

  const paged = topK === undefined ? undefined : topKPage(projected.values, topK, graph, ctx);

  if (paged !== undefined) {
    return paged;
  }

  // Item 3568: a capped `order().by(k)` over an ELEMENT stream (the step before the residual moves to or filters
  // elements), with an optional `id()` / `values(j)` page projection.
  const elementTopK = ELEMENT_STEPS.has(effective.steps[consumed - 1]?.kind ?? '')
    ? fusableProjectedElementTopK(projected.rest)
    : undefined;

  // Item 3622: a far-end tail only over a walk with a CURSOR. Without one the heap reads `drain` and pays per element,
  // which for census BJ2 `E().order().by(w, desc).limit(5).inV().values(n)` cost MORE than the pipeline (3.33M objects
  // against 1.75M); the start-filtered walks that offer a cursor are where it wins (AQ12 147 -> 64 ms).
  if (
    elementTopK !== undefined &&
    graph !== undefined &&
    (elementTopK.tail.kind !== 'far' || projected.values.cursor !== undefined)
  ) {
    return elementTopKProjectedWalk(projected.values, elementTopK, graph, ctx);
  }

  const sortable = fusableProjectedOrder(projected.rest, effective.steps[consumed - 1]);

  return sortable === undefined ? undefined : fusedProjectedOrder(projected.values, sortable);
};

/**
 * `V()`/`E()` + an optional `hasLabel` + a single-key `values`, answered by a scan that builds no
 * traverser — the vertex rung (item 1481) and its EDGE twin (item 1858).
 *
 * EXTRACTED FOR THE COMPLEXITY GATE, as `fusedProjectedResidual` was at item 1857 and
 * `asGroupCountByKey` at item 1834: adding the edge twin took `run` to **36 against a limit of
 * 35**, even written as a `??`.
 *
 * The two are DISJOINT BY SOURCE — one matches a `V` source and the other an `E` — so the order
 * cannot change which shapes are answered.
 *
 * ONE `tracksPath` GUARD COVERS BOTH, and for the same reason: each walk emits bare values and
 * builds no path, so a plan that reads the path must not take either. The vertex rung's own note
 * records that its guard is UNREACHABLE for today's shape list and kept because it belongs to the
 * shortcut's contract; the edge twin inherits exactly that argument.
 */
const scanValuesShortcut = (
  effective: Plan,
  graph: Graph,
  tracksPath: boolean,
): NodeValues | undefined =>
  tracksPath
    ? undefined
    : (nodeValuesShortcut(effective, graph) ??
      edgeValuesShortcut(effective, graph) ??
      // The DEDUPED scan (item 1869), below its two undeduped siblings: each of those requires
      // NOTHING after `values`, so all three are disjoint by shape and the order cannot change
      // which plans they answer. It reads last only because it is the narrowest.
      nodeValuesDedupeShortcut(effective, graph) ??
      /*
       * The EXISTENCE-FILTERED scan (item 2025): `V().where(<one hop>).values(k)`. ADDED LAST on
       * item 1535's rule — its gate requires exactly three steps with a `where` in the middle, which
       * none of the three above can match (each requires `values` immediately after the source or a
       * trailing `dedupe`), so the order is a fact about precedence rather than about these four.
       */
      nodeValuesWhereShortcut(effective, graph) ??
      /*
       * The same prefix with a FUSED `dedupe` (item 2079) — the one priced row item 2026 left open,
       * measured at 1.29x with an exact pair. ADDED LAST, and it cannot shadow any sibling: each of
       * them requires `values` immediately after the source or a trailing `dedupe` on a BARE scan,
       * while this needs a `where` in the middle AND a `dedupe` at the end — four steps, which none
       * of the four above admits. Item 1535's rule, stated rather than relied upon.
       */
      scanWhereValuesDedupe(effective, graph) ??
      /*
       * `V().values(k).is(pred)` (item 2081) — a value filter on the fused scan, measured at 2.81x
       * with EQUAL emissions. It cannot shadow a sibling: each of those needs `values` immediately
       * after the source with NOTHING after it, a trailing `dedupe`, or a `where` in the middle, and
       * this needs a trailing `is`. Item 1535's rule, stated rather than relied upon.
       */
      valuesIsShortcut(effective, graph) ??
      // `V().values(k).tail(n)` (item 2082) — the fused scan with a ring buffer.
      valuesTailShortcut(effective, graph) ??
      // Item 3603: a gate chain with an existence filter before `values(k)`. LAST: every sibling above needs `values`
      // right after the source, a lone `where(<one hop>)`, or a trailing step, so it cannot take their plans.
      gatedNodeValues(effective, graph));

/**
 * The fused VALUES walks, consulted in `??` order.
 *
 * EXTRACTED FOR THE COMPLEXITY GATE, as `scanValuesShortcut` and `fusedProjectedResidual` were
 * before it: adding the fifth rung took `run` to **36 against a limit of 35**, even written as a
 * `??` chain. Nothing else changed — the order, the guard and the comments are the ones that were
 * inline.
 *
 * THE ORDER IS LOAD-BEARING (item 1535): `??` in this order means no plan an earlier rung already
 * admits can change route. The five are in fact disjoint by their position-1 step — a vertex hop, a
 * filter run, an `outE`/`inE`, an `optional`, a second hop — but the ordering rule is what keeps
 * that true if any gate is ever widened.
 *
 * ONE `tracksPath` GUARD COVERS ALL FIVE, for `hopValuesShortcut`'s stated reason: each emits
 * bare values and builds no traverser, so it has no path to carry and a plan that reads one must
 * not ride any of them.
 */
const fusedProjectedValues = (
  effective: Plan,
  graph: Graph,
  tracksPath: boolean,
  /* Threaded for `hopValuesCsr`'s `[bag, values]` tail only (item 2116). */
  ctx: RunContext,
): HopValues | undefined =>
  tracksPath
    ? undefined
    : // THE CSR WALK IS FIRST, AND IT IS THE ONLY DELIBERATE PRECEDENCE CHANGE IN THIS CHAIN
      // (item 1889). Every other rung was added BELOW on item 1535's rule — `??` in this order
      // means no plan an earlier rung already admits can change route. This one is added ABOVE
      // because it is FASTER on the narrow shape it claims: at 200,000 vertices / 1,000,000 edges
      // the two-hop rung's CSR walk costs 16 ns a row against the one-hop bucket walk's 102, while
      // doing four times the rows. Its gate is as narrow as that claim (`V()`, ONE `out`/`in` with
      // ONE label, a single-key `values`/`id`/nothing), so everything it declines lands on exactly
      // the rung it lands on today.
      // THE DEDUPE WALK IS FIRST (item 1899), and it is narrow by construction: FOUR steps, with
      // a `values`+`dedupe` pair in positions 2-3 in either order. Every rung below it requires the
      // projection to be the LAST step, so none of them can claim this shape — the ordering is for
      // reading, and item 1535's rule keeps it true if a gate is ever widened.
      (hopValuesDedupe(effective, graph) ??
      // `ctx` is for the `[bag, values]` tail (item 2116); without it that arm declines.
      hopValuesCsr(effective, graph, ctx) ??
      hopValuesShortcut(effective, graph) ??
      startFilteredHopValues(effective, graph) ??
      // The EDGE-PREDICATE rung (items 1882/1883): `outE(T).has(k, p).inV()`.
      edgeFilteredHopValues(effective, graph) ??
      // The OPTIONAL rung (item 1884): `optional(<one hop>)`, the left-join idiom.
      optionalHopValues(effective, graph) ??
      // The COALESCE rung (item 1998): `coalesce(<one hop>, <one hop>)` — the form item 1990's
      // normalization cannot reach, because it has no `identity()` arm to rewrite into `optional`.
      // ADDED AT THE END on item 1535's rule, so no plan an earlier rung already admits can
      // change route. Its gate is narrow by construction (`V()`, a two-arm `coalesce` of single
      // vertex steps, a single-key `values`/`id`/nothing), so everything it declines lands on
      // exactly the route it lands on today.
      coalesceHopValues(effective, graph) ??
      // The CHOOSE rung (item 1999): `choose(<vertex filter>, <one hop>, <one hop>)`, and the
      // absent-else pass-through form. ALSO AT THE END on item 1535's rule — and note it must sit
      // AFTER the coalesce rung rather than beside it, because the two gates are disjoint by step
      // kind and the chain's order is then a fact about precedence rather than about these two.
      chooseHopValues(effective, graph) ??
      // The CHOOSE-TEST rung (item 2014): `choose(<one hop>, <value arm>, <value arm>)` — the MIRROR
      // of the rung above, which takes a vertex-filter test with HOP arms and explicitly declines a
      // hop test. BELOW it, so the two cannot contend: their gates are disjoint (a hop test vs a
      // filter test), and the order is then a fact about precedence rather than about these two.
      chooseTestValues(effective, graph) ??
      // The BRANCH rung (item 2015): `branch(values(k)).option(m, <arm>)….none(<arm>)` — the THIRD
      // and last reconverging-branch shape, a VALUE test with HOP-or-identity arms. BELOW the
      // other two on item 1535's rule; its gate is disjoint from both by step kind (`branch`), so
      // the order is a fact about precedence rather than about these three.
      branchValueHop(effective, graph) ??
      hopChainValuesShortcut(effective, graph));

/**
 * THE SAME SCAN WITH A RESIDUAL (item 2021) — `V().values(k)` plus a trailing step the fused
 * residual machinery already knows.
 *
 * EXTRACTED FOR THE COMPLEXITY GATE, as `scanValuesShortcut`, `fusedProjectedResidual` and
 * `fusedValuesWalks` were before it: inlining these five lines took `run` to **38 against a limit of
 * 35**. Nothing else changed.
 *
 * DISJOINT FROM `nodeValuesShortcut` BY CONSTRUCTION — `scanValuesResidual` returns `undefined`
 * when there is no residual, so it cannot shadow that rung's own shape — and disjoint from every hop
 * rung by shape, so it cannot change the route of any plan those answer. `fusedProjectedResidual`
 * has handled a trailing `order`/`count`/`fold`/`min`/`max`/`cap` for the HOP walks since items
 * 1630-2020; the scan simply had no way to reach it.
 */
/**
 * The INDEXED seek, then the UNINDEXED fused scan, for `V().has(k, pred).values(key)` (item 2059).
 *
 * **THE ORDER IS THE POINT:** `seededNodeValuesShortcut` visits only the index bucket, so it wins
 * whenever the key is seekable; `unindexedHasValuesShortcut` is a FULL SCAN and gates itself on
 * `isIndexed(key)` being false, so the two are DISJOINT rather than merely ordered — which matters,
 * because relying on order alone shipped a regression (see that rung's header).
 *
 * IT IS A MODULE-SCOPE HELPER BECAUSE `run`'s COMPLEXITY GATE IS 35 AND THE CALL SITE TOOK IT TO
 * 37 — the same squeeze items 2042 and 2056 hit, where a `??` counts as a branch.
 *
 * `tracksPath` gates both: each yields VALUES and keeps no traverser, so a path-tracking query
 * cannot be served from either. The shapes they admit contain nothing path-dependent, so a mutant
 * deleting this guard survives — it is the SHORTCUTS' CONTRACT, not a statement about today's shapes.
 */
/**
 * `V().aggregate(k).values(key)` (item 2078), hoisted out of `run` for the complexity gate.
 *
 * `run` SITS AT THE LIMIT (35) AND THIS CALL SITE TOOK IT TO 36 — the same squeeze items 2042,
 * 2056 and 2069 each hit, where a `??` or a ternary costs one point. The guard and the call live here
 * so the gate sees one `if` at the call site.
 *
 * `tracksPath` gates it like every values rung: the walk emits bare values and keeps no traverser.
 */
const scanBaggedValues = (
  effective: Plan,
  graph: Graph,
  ctx: RunContext,
): NodeValues | undefined =>
  ctx.tracksPath ? undefined : scanBagValuesShortcut(effective, graph, ctx);

const valuesFromIndexOrScan = (
  effective: Plan,
  graph: Graph,
  // `ctx` RATHER THAN `tracksPath` (item 2069): the residual below needs the side-effect bag, and
  // two parameters carrying the same context is how they drift apart.
  ctx: RunContext,
): NodeValues | undefined =>
  ctx.tracksPath
    ? undefined
    : (seededNodeValuesShortcut(effective, graph) ??
      unindexedHasValuesShortcut(effective, graph) ??
      // Item 3738: the labelled twin, walking one label's bucket. LAST: both above decline a label-led shape.
      labelHasValuesShortcut(effective, graph) ??
      // Item 3741: `V().hasLabel(L).id()` / `.label()` from the bucket, no traverser per vertex.
      labelAccessorShortcut(effective, graph));

const scanResidualWalk = (
  effective: Plan,
  graph: Graph,
  // `ctx` RATHER THAN `tracksPath` (item 2069), same reason as its two siblings.
  ctx: RunContext,
): Iterable<unknown> | undefined => {
  if (ctx.tracksPath) {
    return undefined;
  }

  /*
   * TWO PREFIXES, ONE `??` — the plain scan (item 2021) and the existence-filtered one (2026).
   * They are disjoint by construction: the first needs `values` immediately after the source, the
   * second a `where` between them, and each returns `undefined` unless there IS a residual. Written
   * as a chain rather than two `if`s because the complexity gate on `run` counts branches, which is
   * what shaped item 2021's call site too.
   */
  const scanned =
    scanValuesResidual(effective, graph) ??
    scanWhereValuesResidual(effective, graph) ??
    // THIRD, and reachable only because the `values -> hasKey` count rewrite runs BEFORE this
    // (item 2061). It is gated to a `count` residual alone, so it cannot shadow either sibling.
    scanWhereHasKeyCountResidual(effective, graph) ??
    // Item 3603: a gate chain with an existence filter before `values(k)`, then a residual. LAST: each sibling above
    // needs `values` right after the source, a lone `where(<one hop>)`, or a `count` residual of its own rewrite.
    gatedValuesResidual(effective, graph) ??
    // Item 3739: the labelled has-values walk (item 3738) with a residual. LAST: its four-step prefix (`V`, one label,
    // one `has`, `values`) is one no sibling above admits.
    labelHasValuesResidual(effective, graph) ??
    // Item 3740: its unlabelled twin, item 2059's full-scan rung with a residual. Disjoint: three-step prefix, no label.
    unindexedHasValuesResidual(effective, graph);

  return scanned === undefined ? undefined : fusedProjectedResidual(scanned, effective, ctx, graph);
};

/**
 * The rungs that answer a WHOLE normalized plan before the path decision: item 1986's one-hop `cyclicPath()`, and
 * item 3067's `<pure prefix>.union(<pure branches>).count()` as the branches' counts summed, each its own plan. A
 * helper only to keep `run` under its complexity gate.
 */
const wholePlanShortcut = (planned: Plan, graph: Graph): Iterable<unknown> | undefined =>
  cyclicPathShortcut(planned, graph) ??
  // Item 3702: a two-hop `simplePath()` / `cyclicPath()` under `count()`, in closed form (owner ruling 2026-12-09).
  twoHopPathCount(planned, graph) ??
  unionCountSplit(planned, run, graph) ??
  // Item 3120: the same split for a terminal `sum()`.
  unionSumSplit(planned, run, graph) ??
  // Item 3082: a has-tested `choose` between vertex-hop branches, under count.
  chooseWalkCount(planned, graph) ??
  // Item 3154: a key-ABSENCE filter as the complement of its presence twin.
  absenceSplit(planned, run, graph) ??
  // Item 3170: `skip(n).count()` as the prefix's count less n.
  skipCountSplit(planned, run, graph) ??
  // Item 3214: `constant(c).sum()` as `c` times the prefix's count.
  constantSumSplit(planned, run, graph) ??
  // Item 3488: a vertex-hop path's local count, summed, as the path length times the chain's count.
  pathCountSumSplit(planned, run, graph) ??
  // Item 3503: a global sort right before `sum` / `mean`, dropped (the precision contract), declining on any raise.
  orderSumSplit(planned, run, graph) ??
  // Item 3228: a reducer followed by `is` filters, as the reducer's own route then the filters.
  reducerIsSplit(planned, run, graph) ??
  // Item 3230: distinct labels as the size of the label groupCount.
  labelDedupeCountSplit(planned, run, graph) ??
  // Item 3266: a sum of per-traverser counts, as the counted walk (an empty prefix answers no row).
  localCountSumSplit(planned, run, graph) ??
  // Item 3278: a sum over coalesce(X, constant(0)) is X's sum (a fallback-only prefix answers 0).
  coalesceZeroSumSplit(planned, run, graph) ??
  // Item 3280: bothV() before a count over an edge frontier is twice the edge count.
  bothVCountSplit(planned, run, graph) ??
  // Item 3282: the distinct endpoints of an edge frontier, from one edge scan.
  edgeEndpointsDedupCount(planned, run, graph) ??
  // Item 3253: a groupCount followed by stream-only steps, as the groupCount's route then the tail.
  groupCountTailSplit(planned, run, graph) ??
  // Item 3188: a one-hop walk's last n traversers, read backwards.
  hopTail(planned, graph, runContextFor);

/**
 * Item 3292: vertex gates BETWEEN hops from the dense per-level weights, ahead of `countShortcut`, whose two-hop
 * interleaved rung walks each edge (382 ms against 19). It declines a LEADING gate, so a seekable source is untouched.
 */
const gatedOrCountShortcut = (plan: Plan, graph: Graph): unknown =>
  gatedWalkCount(plan, graph, denseWeights)?.[0] ?? countShortcut(plan, graph);

/** The context `run` builds for a normalized plan (item 3188 shares it with `hopTail`). */
const runContextFor = (planned: Plan): RunContext => ({
  ...newContext(
    planReadsPath(planned),
    (planned as { readonly mutates?: boolean }).mutates === false,
  ),
  // Item 3076: injected here, where the module can be imported without an `import/no-cycle` loop.
  neighbourExtremum: denseNeighbourExtremum,
});

/**
 * `groupCountShortcut`, then item 3485's edges grouped by their label from bucket sizes (`edge-label-group-count.ts`).
 * Composed here rather than in `run`, which sits at the complexity gate.
 */
const groupCountOrEdgeLabels = (plan: Plan, graph: Graph): Map<unknown, number> | undefined =>
  groupCountShortcut(plan, graph) ?? edgeLabelGroupCount(plan, graph);

export const run = (plan: Plan, graph: Graph): Iterable<unknown> => {
  // Before anything runs: static faults the engine raises at parse time — a plan that
  // cannot succeed on any graph, and an aggregate/sort/vertex-move on the wrong frontier.
  //
  // ONCE PER PLAN, NOT ONCE PER CALL (item 1648). Both checks are pure functions of the plan and
  // a plan is immutable, so a PASS can be remembered on it: see {@link Plan[EFF_CHECKED]} for the
  // ablation that priced this walk at **74% of a `union(out, in).count()` call** and for why only a
  // pass is ever recorded. The flag is written AFTER both return, so a plan that raises is never
  // marked and raises again on every call.
  if (plan[EFF_CHECKED] !== true) {
    assertPlanIsSatisfiable(plan);
    assertFrontierTypes(plan);

    plan[EFF_CHECKED] = true;
  }

  /*
   * THE `otherV` NORMALIZATION RUNS BEFORE THE PATH DECISION, and it has to: after a DIRECTED
   * edge step `otherV` is exactly `inV`/`outV`, but it is path-dependent by kind, so leaving it in
   * place sets `tracksPath` and `effectivePlan` is then skipped WHOLESALE — taking item 1307's
   * `outE(T).inV()` -> `out(T)` with it. 328.12 ms against the twin spelling's 46.21 (item 1921).
   */
  // `normalizeCoalesceIdentity` RUNS FIRST so the later passes see an `optional` step rather than
  // a `coalesce` wrapping one — the two-arm form IS `optional` (item 1990), and normalising it early
  // is what lets it reach `optional`'s own fused rungs at all.
  const planned = normalizePlanForRun(plan);

  /*
   * A ONE-HOP `cyclicPath()` ANSWERS THE WHOLE PLAN HERE, BEFORE THE PATH DECISION — and that
   * placement is the point (item 1986). `cyclicPath` is in `PATH_DEPENDENT_KINDS`, so one step below
   * this line `tracksPath` is true, `effectivePlan` is skipped WHOLESALE and every fused walk has
   * already declined. A one-hop cyclic path is exactly the SELF-LOOP edges, so it needs no path
   * bookkeeping to set up at all: 293.32 ms -> 30.25 on the screen's fixture, same rows in the same
   * order. See `cyclicPathShortcut`, which carries the measurement and the refusal it re-opens.
   */
  const cyclic = wholePlanShortcut(planned, graph);

  if (cyclic !== undefined) {
    return cyclic;
  }

  // Decide once whether any step observes the path; if not, traversers skip
  // path bookkeeping for the whole run (see planReadsPath / startTraverser).
  // `mutates` is carried by construction (item 2867); `planMutates` walked the whole tree on every call. `=== false`,
  // NOT `!`: a plan deserialized from JSON written before the flag existed has no `mutates`, and reading that as
  // "stable" would turn on the tree-key memo item 1922 proved is a WRONG ANSWER under mutation. Absent = not stable.
  const ctx = runContextFor(planned);

  // Peel leading source-configuration steps (`withSack`) — like TinkerPop's
  // GraphTraversalSource config they precede the actual source (V()/E()/…), so
  // they set up the context rather than seed a stream.
  let head = 0;

  while (head < planned.steps.length && planned.steps[head].kind === 'withSack') {
    ctx.sackInit = { value: (planned.steps[head] as Extract<Step, { kind: 'withSack' }>).init };
    head++;
  }

  const sliced = head === 0 ? planned : rewritten(planned, planned.steps.slice(head));
  // A VACUOUS `hasLabel` is dropped before anything else looks at the plan. Every shortcut below
  // matches a plan PREFIX that begins at the source, so one extra step in front of the hop makes
  // all of them decline — and a label every element carries is exactly such a step while
  // excluding nothing. See `dropVacuousLabels` (item 540).
  const effective = effectivePlan(sliced, graph, ctx.tracksPath);

  // A `count()` the graph already keeps a counter or bucket for is a READ, not a
  // walk — see `countShortcut`. Checked before seeding because it answers the
  // whole plan rather than narrowing its start.
  const shortcut = gatedOrCountShortcut(effective, graph);

  if (shortcut !== undefined) {
    return [shortcut];
  }

  // `V().groupCount().by(k)` answers the whole plan too — a tally over the vertex set, 34.7ns a
  // vertex down to ~16. The gap it removes is the generator LAYERING and not the per-element
  // traverser, which measures free; see `groupCountShortcut` for the elimination.
  //
  // Unguarded by `tracksPath`, unlike the walk below: this plan is exactly `V()` + `groupCount`, so
  // there is no path-consuming step in it, and the step it replaces would discard any path it was
  // handed — a `groupCount` yields one Map and carries nothing forward.
  const grouped = groupCountOrEdgeLabels(effective, graph);

  if (grouped !== undefined) {
    return [grouped];
  }

  // `V().values(k)` / `V().hasLabel(L).values(k)` answer the whole plan with a scan that builds no
  // traverser — the NO-HOP sibling of `hopValuesShortcut`, which requires a hop and so never
  // covered these. Item 1481 measured the gap to ISO-GQL's `MATCH (n:P) RETURN n.k` at 1.63x and
  // profiled it as traverser construction (~29%). Same `tracksPath` guard and the same reason: the
  // walk emits bare values and carries no path.
  //
  // THAT GUARD IS UNREACHABLE FOR THIS SHAPE, and it is kept deliberately. The shortcut admits
  // only `V`, `hasLabel` and `values`, none of which is in `PATH_DEPENDENT_KINDS`, so
  // `planReadsPath` cannot be true for a plan it matches — a mutant deleting the guard survives the
  // whole suite (item 1482). It stays because the gate belongs to the SHORTCUT'S CONTRACT, not to
  // today's shape list: widen `matchShape` to admit a path-dependent kind and this guard is what
  // stops that becoming a wrong answer.
  // `??` RATHER THAN A SECOND `if`, so the EDGE twin (item 1858) costs this function no
  // complexity: the two are DISJOINT BY SOURCE — one matches a `V` source and the other an `E` —
  // so which is present cannot change which shapes are answered. `run` is already at the
  // complexity gate, and a second branch here is what pushed it over at items 1834 and 1857.
  //
  // The same `tracksPath` guard covers both, and for the same reason: each walk emits bare values
  // and builds no path.
  /*
   * ONE `??`, NOT AN `if` — the complexity gate. Written as a nested `if` this took `run` to 38
   * and then 36 against a limit of 35; the chain adds no branch, which is the same reason every
   * other rung in this function is a `??`. `scanResidualWalk` is item 2021's and is disjoint from
   * `scanValuesShortcut` by construction: it returns `undefined` unless there IS a residual.
   */
  const nodeValues =
    scanValuesShortcut(effective, graph, ctx.tracksPath) ?? scanResidualWalk(effective, graph, ctx);

  if (nodeValues !== undefined) {
    return nodeValues;
  }

  // The ID-SEEDED twin of the shortcut above: `V(id, …)[.hasLabel(L)].values(k)` answered by
  // resolving the ids, with no traverser (item 1650). DISJOINT BY SHAPE from both of its neighbours
  // rather than ordered against them — the unfiltered rung requires a source with NO ids and the
  // index-seeded one below requires a `has`, neither of which this shape has — but it is placed here
  // so the ordering says so instead of relying on it.
  //
  // `tracksPath` gates it for the same reason and with the same caveat as its neighbours: the shapes
  // it admits hold nothing path-dependent, so a mutant deleting the guard survives the suite. It is
  // the SHORTCUT'S CONTRACT, not a statement about today's shape list.
  const idSeededValues = ctx.tracksPath ? undefined : idSeededValuesShortcut(effective, graph);

  if (idSeededValues !== undefined) {
    return idSeededValues;
  }

  // The SEEDED twin of the shortcut above: `V()[.hasLabel(L)].has(k, eq(v)).values(j)` answered off
  // the index bucket, with no traverser (item 1595). `??` and in this order so nothing the
  // unfiltered shortcut already admits can change route — its shapes have no `has` and so cannot
  // reach this at all, but the ordering says so rather than relying on it.
  //
  // `tracksPath` gates it for the same reason, and the same caveat applies: the shape list it
  // admits contains nothing path-dependent, so a mutant deleting the guard survives — it is the
  // SHORTCUT'S CONTRACT, not a statement about today's shapes.
  const seededValues = valuesFromIndexOrScan(effective, graph, ctx);

  if (seededValues !== undefined) {
    return seededValues;
  }

  /*
   * `V().aggregate(k).values(key)` — the barrier BEFORE the projection (item 2078), which no fused
   * walk reached at all: the census had it generic with 2 dispatches and item 2070 noted it and left
   * it. 16.91 ms against the bare scan's 5.76 at 200,000 vertices, same rows out.
   *
   * `tracksPath` GATES IT like every values rung: the walk emits bare values and keeps no
   * traverser, so a path-tracking query cannot be served from it.
   *
   * IT CANNOT SHADOW THE RUNGS ABOVE — each of them requires `values` immediately after the source
   * or a `has`/`hasLabel` there, and this one requires an `aggregate`. Item 1535's rule: the order is
   * a fact about precedence, stated rather than relied upon.
   */
  const scanBagged = scanBaggedValues(effective, graph, ctx);

  if (scanBagged !== undefined) {
    return scanBagged;
  }

  /*
   * The UNINDEXED twin (item 2059), BELOW the seeded rung and reachable only once it declines —
   * which is the whole gate: a seekable key should visit the index bucket, not scan. Item 2058
   * priced the generic route this replaces at ~47 ns a vertex against a 25 ns fused scan, for a
   * filter whose predicate closure costs ~3 ns.
   *
   * `tracksPath` GATES IT for the same reason the seeded rung is gated: the rung yields VALUES
   * and keeps no traverser, so a path-tracking query cannot be served from it. The shapes it admits
   * contain nothing path-dependent, so a mutant deleting this guard survives — it is the SHORTCUT'S
   * CONTRACT, not a statement about today's shapes.
   */

  // The COUNT twin (item 1596). `countShortcut` above declines this shape on purpose —
  // `filterChainCount` refuses a `has` the moment a seek looks better — and the seeding path then
  // runs the pipeline, so it was answered in closed form by neither. With no label it is the
  // bucket's `size`, O(1).
  const seededCountRows = seededNodeCount(effective, graph, ctx);

  if (seededCountRows !== undefined) {
    return seededCountRows;
  }

  // `V().out(T).values(k)` likewise answers the whole plan — one walk instead of the traverser
  // pipeline, 539ns/row down to 251 (see `hopValuesShortcut`). Only when nothing tracks path:
  // the walk emits bare values and builds no traverser, so it has no path to carry.
  // `??` AND IN THIS ORDER, so no plan `hopValuesShortcut` already admits can change route: the
  // start-filtered walk is consulted only where that one returned undefined (item 1535).
  // `hopChainValuesShortcut` (item 1614) is the TWO-hop twin, and it is consulted LAST for item
  // 1535's stated reason: `??` in this order means no plan an earlier rung already admits can change
  // route. It cannot overlap `hopValuesShortcut` anyway — that one takes `[V, hop, proj]` and this
  // one requires a second hop in position 2 — but the ordering rule is what keeps that true if
  // either gate is ever widened.
  /**
   * `<hop chain>.groupCount().by(k)` RIDES THE FUSED VALUES WALK AND TALLIES — item 1834.
   *
   * MEASURED FIRST, AND THE PROFILE REDIRECTED THE FIX (item 1833): `groupCount` after two hops
   * cost **13712 ms against its own `values(k)` floor at 928 — 14.8x** — and the tally was **1.6%**
   * of that profile. The cost was the GENERIC TRAVERSER WALK (`iterLabeled` 24.6%, `otherEndpoint`
   * 20.4%, `traverseToVertex` 11.7%), taken because `hopChainValuesShortcut` requires a trailing
   * `values` step and a `groupCount` is a different terminal. So the fix is not a faster tally; it
   * is letting the tally ride the walk that already exists.
   *
   * A SYNTHETIC PLAN, so the shortcut's gate is reused rather than restated — the same device
   * items 1824/1830/1832 used on the GQL side. The trailing `groupCount` is swapped for the
   * `values(key)` it groups by; everything the shortcut checks about the hops is unchanged.
   *
   * AND THE ORDER QUESTION WAS SETTLED BEFORE THIS WAS WRITTEN, because `groupCount` returns a
   * **Map** whose iteration order is first-occurrence order of the keys — observable, and
   * byte-identity with Rust is a hard invariant. `gremlin-walk-order-probe.mjs` compared the fused
   * walk against the generic one on the IDENTICAL query (the shortcut forced to decline, arms
   * asserted by a marker in the built dist): **12 cases, 4 fixture shapes, identical value
   * sequences every time**. Evidence rather than proof, and named as such.
   */
  const tallied = fusedHopChainGroupCount(effective, graph, ctx);

  if (tallied !== undefined) {
    return tallied;
  }

  /*
   * THE TAGGED HOP RUNG IS CONSULTED BEFORE THE CHAIN AND **WITHOUT THE `tracksPath` GUARD**
   * (item 1912), which no other fusion here does. Its warrant is that it claims the WHOLE plan —
   * exactly four steps, `rest` always empty — so there is no downstream step left to ask for a
   * path. `taggedHopValues` states the argument in full.
   *
   * IT CANNOT STEAL FROM ANY RUNG BELOW. Every member of `fusedProjectedValues` is behind the
   * `!tracksPath` guard and these two shapes make `planReadsPath` TRUE, so each of them reaches no
   * rung at all today — the precedence question `rung-precedence-decides-speed` warns about does not
   * arise, because there is nothing above or below competing for this shape.
   *
   *     200,000 vertices / 1,000,000 edges, isolated, median of 7:
   *       V().as_(a).out(E).select(a)        160.47 ms
   *       V().as_(a).out(E).where(neq(a))    217.06
   *       V().out(E) — the same walk, fused    43.00
   */
  // Item 3065: a projected ordered PAGE over a hop chain, from walk weights instead of the walks (item 2902's
  // projected top-K streams every walk). DISJOINT from the tagged rung (it needs an `as_` where this needs a hop),
  // and sharing its return only to stay under the complexity gate.
  const tagged = taggedOrWeightedValues(effective, graph, ctx.tracksPath);

  if (tagged !== undefined) {
    return tagged;
  }

  /*
   * THE BARE PATH RUNG, ALSO WITHOUT THE `tracksPath` GUARD and on exactly the same warrant
   * (item 1920): `V(), <one directed single-type hop>, path()` is three steps and `rest` is always
   * `[]`, so nothing downstream can ask for a path. `pathHopValues` states the argument and lists
   * every refusal with its reason.
   *
   * It sits AFTER `taggedHopValues` only for reading — the two gates are disjoint, since that one
   * requires an `as_` step as its second and this one requires a hop there. Neither can steal the
   * other's shape.
   *
   *     200,000 vertices / 800,000 edges, the workload screen:
   *       path: hop path   124.55 ms for 600,000 rows   <- the screen's TOP row
   *       hop1: values      50.65     for 600,000       <- the same walk, fused, no path
   */
  const bare = pathHopValues(effective, graph);

  if (bare !== undefined) {
    return bare.values;
  }

  const projected = fusedProjectedValues(effective, graph, ctx.tracksPath, ctx);

  // NOTHING LEFT OVER is the shape this shortcut has always served: the values ARE the answer, so
  // they are returned without ever building a traverser. Unchanged, and it stays the fast path.
  if (projected?.rest.length === 0) {
    return projected.values;
  }

  // A RESIDUAL THAT IS ONLY A GLOBAL `order()` IS SORTED IN PLACE (item 1630), instead of wrapping
  // every value in a traverser for `orderStep` to spread back into an array. `V().out(T).values(k)`
  // rides the fused walk at 96.81 ms over 1M edges and `.order()` took it to **471.56 against a
  // hand floor of 146.27 — 3.22x**; the capped spelling returned TEN ROWS in 272.00.
  //
  // BEFORE the `seedFromIndex` / residual path below, and the ordering matters: the generic
  // residual route is what this replaces, so a later placement would never be reached.
  const residual =
    projected === undefined ? undefined : fusedProjectedResidual(projected, effective, ctx, graph);

  // If the plan opens `V()`/`E()` + a seedable `has` on an indexed key, seed
  // from the index and apply only the residual steps; otherwise scan as usual.
  const seeded = projected === undefined ? seedFromIndex(effective, graph, ctx.tracksPath) : null;
  /*
   * THE LABEL-SEEDED `values` FUSION (item 2037), the moment the seed exists and before its residual
   * runs through the generic pipeline. It can preempt nothing: every values shortcut above has
   * already declined this plan — their gates require `values` IMMEDIATELY after the source, and a
   * surviving `hasLabel` sits between — which is why the shape fell through to the seed at all.
   */
  /*
   * ONE early return for BOTH fusions, which keeps `run` inside the complexity gate — a second
   * `if` put it at 36 against a limit of 35 (item 2037).
   *
   * THE `??` PRESERVES THE RESIDUAL'S PRECEDENCE, which the comment above requires, and the
   * SEEDED CALL IS NOT WASTED: `residual` is non-undefined only when `projected !== undefined`, and
   * `seeded` is `null` in exactly that case — so whenever the residual wins, the label fusion was
   * handed a null seed and declined without work.
   */
  const fused = labelSeededFusionFor(residual, seeded, ctx, effective);

  if (fused !== undefined) {
    return fused;
  }

  // A RESIDUAL RIDES THE SHORTCUT (item 608) rather than defeating it. The walk's values are
  // wrapped as traversers and the leftover steps run over them, exactly as a seeded plan's stream
  // feeds its own residual below. The wrapping is real work — but `V().values(k)` runs the WHOLE
  // pipeline for 200,000 values in 29.4 ms, so it is a few ms against the 114 ms that declining
  // the shortcut cost.
  //
  // `tracksPath` is still the gate: the walk emits bare values and builds no path, so a plan that
  // reads one cannot ride it, residual or not.
  let stream: Iterable<Traverser<unknown>> | null =
    projected !== undefined
      ? (function* () {
          for (const value of projected.values) {
            yield startTraverser(value, false);
          }
        })()
      : (seeded?.stream ?? null);
  const steps = projected !== undefined ? projected.rest : (seeded?.steps ?? effective.steps);

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];

    if (stream === null) {
      stream = applySource(step, graph, ctx.tracksPath);
      continue;
    }

    // `match` is the one step whose cost depends on what comes AFTER it, so it is dispatched
    // here rather than through `applyStep` (item 1560). Its solver snapshots the tag map once per
    // solution to keep an emitted traverser from sharing the map the search is still rewriting, and
    // that snapshot is DEAD when nothing downstream can read tags — `match(…).count()` being the
    // common case, and 82% of that shape's time.
    //
    // THIS LOOP, and not `applyPlanToStream`, because only here is the suffix the WHOLE downstream.
    // `applyPlanToStream` runs for every nested plan too, where a sub-plan's suffix says nothing
    // about what follows the enclosing step: in `union(match(…))` then `select('a')` the inner
    // suffix is empty while the `select` very much reads tags. Steps reached that way keep
    // `matchStep`'s default of "observed", so they stay correct and merely unoptimized.
    // `values(k)` + a terminal aggregate is FUSED into one generator, and it belongs in THIS
    // loop for exactly the reason `match` above does: only here is the next step the whole
    // downstream. In `applyPlanToStream` — which runs for every nested plan — a sub-plan's suffix
    // says nothing about what follows the enclosing step, and the first version of this change put
    // the lookahead there, where the measured shape never reaches it. The tripwire read
    // `fused-hits=0` with the timings unmoved, which is the only reason that was caught rather
    // than published as a flat result.
    //
    // WHY A FUSION AT ALL, measured before it was built (`gremlin-agg-ceiling-probe.mjs`, 50,000
    // vertices): a hand-written loop doing the same work is ~1.0 ms against the traversal's ~2.18,
    // the property getter and the type guards are FREE (0.96 and 0.98), and routing the same work
    // across two generator yields costs ~1.5. So the boundaries and the per-element traverser are
    // the cost, which is what this removes.
    // The capped-order twin of the aggregate fusion below (item 1591). Same lookahead, same
    // reason it lives in THIS loop, and it is tried first only because the two shapes are
    // disjoint — `order` is not one of the aggregate kinds.
    const top = fusableValuesTopK(step, steps[i + 1]);

    if (top !== undefined) {
      stream = fusedValuesTopK(stream, top.key, { desc: top.desc, cap: top.cap }, graph, ctx);
      i += 1;
      continue;
    }

    const fuse = fusableValuesAggregate(step, steps[i + 1]);

    if (fuse !== undefined) {
      stream = fusedValuesAggregate(stream, fuse.key, fuse.kind);
      // Skipping the consumed terminal is NOT observable, and that is worth stating because a
      // mutant that drops this `i += 1` SURVIVED: the terminal would then run a second time over
      // the one-element stream the fusion just produced, and all four of these reduces are
      // IDEMPOTENT there (`sum` of `[sum]` is `sum`, `mean` of `[mean]` is `mean`, `min`/`max`
      // trivially). So the line is a cost fix rather than a correctness one — it stays, but no test
      // can fail on it and none pretends to.
      i += 1;
      continue;
    }

    stream =
      step.kind === 'match'
        ? matchStep(stream, step.patterns, graph, ctx, tagsObservedFrom(steps, i + 1))
        : applyStep(step, stream, graph, ctx);
  }

  return unwrap(stream ?? []);
};

/**
 * Eager terminal: run the plan and collect every emitted value into an array.
 *
 * Equivalent to `[...run(plan, graph)]`. Provided for parity with legacy and
 * because the intent ("I want the answer as an array, not a lazy iterable")
 * is common enough to deserve a name.
 */
export const toArray = (plan: Plan, graph: Graph): unknown[] => {
  const it = run(plan, graph);
  // AN ALREADY-EAGER TERMINAL TAKES AN EAGER WALK (item 1412). `toArray` is defined as draining the
  // whole iterable, so an eager fill is the same answer by a cheaper route rather than a change in
  // behaviour — and `run` is left exactly as lazy as it was, which is what a caller that `break`s
  // out of it depends on. Only the fused hop walk offers `drain`, and only when it consumed the
  // whole plan (`rest.length === 0`), so there is no downstream step to reason about: a trailing
  // `limit` lands in `rest` and this route is never reached.
  const { drain } = it as { drain?: () => unknown[] };

  return typeof drain === 'function' ? drain() : [...it];
};

/**
 * Eager terminal: run the plan and collect emitted values into a Set, dropping
 * duplicates by JS reference/primitive equality.
 *
 * Equivalent to `new Set(run(plan, graph))`. For value-based de-duplication
 * over vertices/edges/objects, prefer the `dedupe()` step inside the plan —
 * a `Set` only de-dupes by `===`, so two distinct vertex objects with the same
 * `id` would both be retained.
 */
export const toSet = (plan: Plan, graph: Graph): Set<unknown> => new Set(run(plan, graph));
