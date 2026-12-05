import type { Temporal } from '@lenke/core';

/**
 * The traversal AST. A `Plan` is a sequence of `Step`s. The DSL constructors
 * build these declaratively; strategies rewrite them; an executor runs them
 * against a backend graph.
 *
 * Two design rules:
 *   1. Every node is plain data — no closures, no generators. This makes the
 *      AST serializable and reorderable.
 *   2. Predicates are also data, not functions. Same reason.
 */

export type ID = string | number;

export type Direction = 'out' | 'in' | 'both';

/** Runtime `Direction` enum (TinkerPop `Direction.OUT`/`IN`/`BOTH`), e.g.
 *  `shortestPath().with(ShortestPath.edges, Direction.OUT)`. */
export const Direction = { OUT: 'out', IN: 'in', BOTH: 'both' } as const;

/** What an ordering predicate can be compared against. Temporals are admitted
 *  alongside numbers and strings: a stored DATE/DATETIME orders chronologically,
 *  and the predicate constructors lift a tagged literal (`{"@date": …}`) to an
 *  instance so `lt(D('2021-01-01'))` reaches the temporal comparator instead of
 *  falling through to the incomparable-types throw. */
export type Orderable = number | string | Temporal;

export type Predicate =
  // Item 1140. PRESENCE, and the only variant that does not read a value: true iff the element
  // carries the key at all, counting a STORED PRESENT-NULL. It is never produced by surface
  // syntax — `has('k')` builds a `hasKey` step, which is what a user writes — and exists so the
  // count shortcut's `hasChain` can carry a single-key `hasKey` through machinery that is keyed
  // on `has`. See `count-shortcut.ts`: admitting the step without this was impossible because
  // every OTHER predicate reads the value, and synthesising e.g. `neq(sentinel)` would drop a
  // present-null through `predCmp`'s NaN path — the `present_at` vs `has_value_at` distinction
  // that cost a mutant verdict in the Rust engine at item 1136.
  | { op: 'present' }
  | { op: 'eq'; value: unknown }
  | { op: 'neq'; value: unknown }
  | { op: 'gt'; value: Orderable }
  | { op: 'gte'; value: Orderable }
  | { op: 'lt'; value: Orderable }
  | { op: 'lte'; value: Orderable }
  // Gremlin semantics: half-open [first, second). To match, our `between`
  // is inclusive on `min` and exclusive on `max`.
  | { op: 'between'; min: Orderable; max: Orderable }
  // Strict open (first, second) — exclusive on both ends.
  | { op: 'inside'; min: Orderable; max: Orderable }
  // Strict complement: value < min || value > max.
  | { op: 'outside'; min: Orderable; max: Orderable }
  | { op: 'within'; values: readonly unknown[] }
  | { op: 'without'; values: readonly unknown[] }
  | { op: 'startsWith'; value: string }
  // TextP-style string predicates.
  | { op: 'endingWith'; value: string }
  | { op: 'containing'; value: string }
  | { op: 'notContaining'; value: string }
  | { op: 'regex'; value: string }
  // Negation: `has('name', not(within('a','b')))` — built via the
  // polymorphic `not(...)` step constructor when called with a predicate.
  | { op: 'not'; predicate: Predicate };

/**
 * The `by()` modulator. Attached to a parent step (path, order, dedupe,
 * group, groupCount, project, select, tree) to specify how to project each
 * value before the parent step uses it.
 *
 * Forms:
 *   - `identity`: `by()` — use the value as-is
 *   - `key`:      `by('name')` — read a property by name (vertex/edge only;
 *                  primitives pass through unchanged)
 *   - `traversal`: `by(outE().count())` — run a sub-plan with the value as
 *                  the starting traverser; project to the first result
 *
 * Comparator forms (`by(Order.asc)`, `by('age', Order.desc)`) carry an optional
 * `direction`; token forms (`by(T.id)`, `by(T.label)`) use the `token` kind.
 */
// A single `by()` call produces one of these. `direction` is meaningful only
// for `order()` (Gremlin's `by(asc)` / `by(key, desc)` / etc.); other steps
// ignore it. We attach it to every variant so the AST stays a single union.
// A `sack(op)` merge operator: `newSack = op(currentSack, projectedValue)`.
export type SackOp = 'assign' | 'sum' | 'mult' | 'min' | 'max';

export type By =
  | { kind: 'identity'; direction?: 'asc' | 'desc' }
  | { kind: 'key'; key: string; direction?: 'asc' | 'desc' }
  | { kind: 'traversal'; plan: Plan; direction?: 'asc' | 'desc' }
  // Tokens project to well-known facets of an element rather than a property.
  // Mirrors Gremlin's `T.id`, `T.label`, `T.key`, `T.value`.
  | { kind: 'token'; token: 'id' | 'label' | 'key' | 'value'; direction?: 'asc' | 'desc' }
  // `Column.keys` / `Column.values` — in `order(local)` selects whether a Map's
  // entries sort by their key or value.
  | { kind: 'column'; column: 'keys' | 'values'; direction?: 'asc' | 'desc' };

// --- Closure types passed to user-supplied steps ---
// These functions are opaque to the optimizer and break plan serialization.
type CTraverser = {
  readonly value: unknown;
  readonly path: readonly unknown[];
  readonly loopCount: number;
  /**
   * Per-traverser tags assigned via `as(label)`. A label can carry multiple
   * values inside iterative steps (e.g. `repeat(out().as('a'))`).
   */
  readonly tags: ReadonlyMap<string, unknown>;
  /**
   * Per-run side-effect bags (the same Map that backs `aggregate(key)` /
   * `store(key)` / `cap(key)`). Closures can read but should not mutate;
   * the runtime hands out a read-only view of the live map.
   */
  readonly sideEffects: ReadonlyMap<string, readonly unknown[]>;
};
export type MapClosure = (value: unknown, t: CTraverser) => unknown;
export type FlatMapClosure = (value: unknown, t: CTraverser) => Iterable<unknown>;
export type FilterClosure = (value: unknown, t: CTraverser) => boolean;
export type SideEffectClosure = (value: unknown, t: CTraverser) => void;
export type ReducerClosure = (acc: unknown, value: unknown, t: CTraverser) => unknown;

/**
 * Steps that produce, transform, or consume traversers. Each variant is a
 * pure data description — no execution semantics live here.
 */
export type Step =
  // Sources
  | { kind: 'V'; ids?: readonly ID[] }
  | { kind: 'E'; ids?: readonly ID[] }
  // Movement (vertex → vertex via edges)
  | { kind: 'out'; labels: readonly string[] }
  | { kind: 'in'; labels: readonly string[] }
  | { kind: 'both'; labels: readonly string[] }
  // Movement (vertex → edge)
  | { kind: 'outE'; labels: readonly string[] }
  | { kind: 'inE'; labels: readonly string[] }
  | { kind: 'bothE'; labels: readonly string[] }
  // Movement (edge → vertex)
  | { kind: 'outV' }
  | { kind: 'inV' }
  | { kind: 'bothV' }
  | { kind: 'otherV' }
  // Filters
  | { kind: 'has'; key: string; pred: Predicate }
  | { kind: 'hasLabel'; labels: readonly string[] }
  | { kind: 'hasId'; ids: readonly ID[] }
  | { kind: 'hasKey'; keys: readonly string[] }
  | { kind: 'simplePath' }
  | { kind: 'cyclicPath' }
  // `labels` dedupes on the tuple of values tagged at those `as_` labels;
  // `bys` is the projection modulator (e.g. `dedupe().by('name')` dedupes on the
  // `name` property). With neither, dedupes on the value itself.
  | { kind: 'dedupe'; labels?: readonly string[]; bys?: readonly By[] }
  // Cardinality. With `scope: 'local'`, the operation slices each
  // traverser's iterable value in place (typical use: after `fold()` or on
  // list-shaped values from `valueMap`/`select(...all)`). With `scope:
  // 'global'` (default, omitted), the operation slices the stream of
  // traversers itself.
  | { kind: 'take'; n: number; scope?: 'global' | 'local' }
  | { kind: 'skip'; n: number; scope?: 'global' | 'local' }
  | { kind: 'range'; start: number; end: number; scope?: 'global' | 'local' } // end < 0 means open-ended
  | { kind: 'tail'; n: number; scope?: 'global' | 'local' }
  // Iteration
  | {
      kind: 'repeat';
      body: Plan;
      until?: Plan;
      emit?: Plan;
      // TinkerPop placement: `repeat(body).emit(...)` (post-form) emits AFTER
      // each body application; `emit(...).repeat(body)` (pre-form, our
      // `.emitBefore()`) emits BEFORE each body application, including the
      // input traverser at level 0.
      emitBefore?: boolean;
      // TinkerPop `until` placement: `repeat(body).until(cond)` (post-form, the
      // default `.until()`) checks the condition AFTER the body — do-while, the
      // body runs at least once. `until(cond).repeat(body)` (pre-form, our
      // `.untilBefore()`) checks BEFORE the body — while-do, a satisfier never
      // enters the body.
      untilBefore?: boolean;
      times?: number;
    }
  // Predicates on the current value
  | { kind: 'is'; pred: Predicate }
  // Identity / no-op
  | { kind: 'identity' }
  // Filter every traverser out, ending the stream with no results.
  //
  // This step has narrow direct uses: in classic TinkerPop it's primarily a
  // signal to a remote server that `iterate()` was called and downstream
  // results are not wanted. Locally it's mostly an explicit "drop everything"
  // marker. If you find yourself reaching for it elsewhere, the traversal
  // probably wants to be rewritten — e.g. an upstream `filter`/`where` that
  // simply yields no traversers.
  //
  // Anything chained after `none()` will see an empty stream.
  //
  // With a `pred` (TinkerPop 3.8): list-predicate filter — keep the traverser
  // iff no element of its iterable value satisfies the predicate.
  | { kind: 'none'; pred?: Predicate }
  // Inject literals into the stream (source or mid-stream)
  | { kind: 'inject'; values: readonly unknown[] }
  // Unfold one level of an iterable (excluding strings)
  | { kind: 'unfold' }
  // Projection
  | { kind: 'values'; keys: readonly string[] }
  // `includeTokens` (from `valueMap(true)`) prepends `id` and `label` to the map,
  // like a token-bearing `elementMap()` but without an edge's IN/OUT submaps.
  | { kind: 'valueMap'; keys?: readonly string[]; includeTokens?: boolean }
  | { kind: 'properties'; keys: readonly string[] }
  | { kind: 'id' }
  | { kind: 'label' }
  // `bys` cycles across path elements: `path().by('name').by('age')` projects
  // the 1st, 3rd, 5th... element via 'name' and the 2nd, 4th... via 'age'.
  | { kind: 'path'; bys?: readonly By[] }
  // Terminals (executor produces a scalar). With `scope: 'local'` (Gremlin's
  // `Scope.local`), the aggregate is computed over each traverser's iterable
  // VALUE rather than across the stream — useful after `fold()` or on
  // list-shaped projections. Default is `'global'` (across the stream).
  | { kind: 'count'; scope?: 'global' | 'local' }
  | { kind: 'fold' }
  | { kind: 'toList' }
  // Numeric/comparable aggregates — return a one-element stream (Gremlin semantics)
  | { kind: 'sum'; scope?: 'global' | 'local' }
  | { kind: 'min'; scope?: 'global' | 'local' }
  | { kind: 'max'; scope?: 'global' | 'local' }
  | { kind: 'mean'; scope?: 'global' | 'local' }
  // Sort. Legacy `key` projects each element to a comparable property; `bys`
  // is the modulator form (`order().by('age')`). The first `by` projects;
  // additional `by`s are tie-breakers (Gremlin semantics). `desc` flips order
  // (applies to all `by`s for now — comparator-per-by would need closures).
  // `cap` is set only by `fuseOrderTake` (item 1574): a fused `take(n)` bound that lets the sort
  // take a bounded top-k instead of sorting everything and slicing. Never set by a step builder.
  | {
      kind: 'order';
      key?: string;
      desc?: boolean;
      bys?: readonly By[];
      scope?: 'local' | 'global';
      cap?: number;
      // Item 3131: set only by `fuseOrderTake`, from a global `tail(n)` right after the order: the LAST `n` of the
      // stable sort. A separate field so nothing that reads `cap` as a head bound can misread it.
      tailCap?: number;
    }
  // Stop the stream with an error.
  | { kind: 'fail'; message?: string }
  // Sub-traversal filters: keep traverser if the sub-plan produces ≥1 result.
  // `where` has two shapes that share the same `kind`. TS narrows on the
  // presence of `plan` vs `startKey` so the executor can dispatch without
  // nullable fields.
  //
  //  - `where(subPlan)`: filter traversers whose sub-plan emits anything.
  //  - `where(startKey, predicate)`: compare the value tagged at `startKey`
  //    to the value tagged at `pred.value` (treated as another `as_` label
  //    name), via the predicate's op. Optional `bys` apply round-robin to
  //    the start- and end-tag values.
  | { kind: 'where'; plan: Plan }
  | { kind: 'where'; startKey: string; pred: Predicate; bys?: readonly By[] }
  //  - `where(predicate)`: compare the CURRENT traverser value to the value tagged
  //    at `pred.value` (a step label), via the predicate's op — e.g.
  //    `where(neq('me'))`. Narrowed by having `pred` but no `startKey`/`plan`.
  | { kind: 'where'; pred: Predicate }
  // Logical combinators over sub-plans (each plan starts from the current traverser).
  | { kind: 'and'; plans: readonly Plan[] }
  | { kind: 'or'; plans: readonly Plan[] }
  | { kind: 'not'; plan: Plan }
  // Run each sub-plan starting from the current traverser; merge outputs in order.
  | { kind: 'union'; plans: readonly Plan[] }
  // Try plans in order; yield the first non-empty plan's results per traverser.
  | { kind: 'coalesce'; plans: readonly Plan[] }
  // Run sub-plan; if it yields nothing, fall back to yielding the input traverser.
  | { kind: 'optional'; plan: Plan }
  // If the test plan yields ≥1 result, run thenPlan; else elsePlan (if present).
  | { kind: 'choose'; test: Plan; thenPlan: Plan; elsePlan?: Plan }
  // Filter: same shape as `where`. Distinct name for self-documenting traversals.
  | { kind: 'filter'; plan: Plan }
  // Inverse of `has`: keep elements WITHOUT any of the given property keys.
  // Accepts variadic keys: matches if NONE of the listed keys exist.
  | { kind: 'hasNot'; keys: readonly string[] }
  // 3-arg `has`: filter by both label and key/pred. Common shorthand.
  | { kind: 'hasLabelAnd'; label: string; key: string; pred: Predicate }
  // Like `valueMap` but also includes id and label as `T.id` / `T.label` keys.
  | { kind: 'elementMap'; keys?: readonly string[] }
  // Like `properties` but yields a single map of {key: [values]} rather than per-property.
  | { kind: 'propertyMap'; keys?: readonly string[] }
  // Replace each traverser's value with a constant.
  | { kind: 'constant'; value: unknown }
  // Inside a `repeat` body, the current loop count (number of iterations so far).
  | { kind: 'loops' }
  // Tag the current traverser's value with `label` so a downstream `select`
  // can recall it. Stored on the traverser itself; not a side effect.
  | { kind: 'as'; label: string }
  // Pull labeled positions back out. With one label, replaces the traverser
  // value with the tagged value. With multiple labels, yields an object
  // `{[label]: value}`. Traversers missing any selected label are dropped.
  // `pop` selects which tag to recall when a label was tagged multiple times
  // (e.g. inside `repeat(out().as('a'))`). Defaults to `'last'`.
  | {
      kind: 'select';
      labels: readonly string[];
      pop?: 'first' | 'last' | 'all';
      // Modulator: project each labeled position via `bys[i]`. If `bys` has
      // fewer entries than labels, the extra labels project as identity.
      bys?: readonly By[];
    }
  // `select(Column.keys)` / `select(Column.values)`: extract a Map's keys or values
  // as a list, preserving entry order (the observable reader for `order(local)`).
  | { kind: 'selectColumn'; column: 'keys' | 'values' }
  // Aggregation: collect the entire stream into one Map<key, value[]>.
  // `keyBy` / `valueBy` are property names for now; full sub-traversal `by()`
  // lands later. Without `keyBy`, group by the value itself; without
  // `valueBy`, the lists hold the elements themselves.
  // Legacy `keyBy`/`valueBy` are property names. `bys[0]` overrides keyBy and
  // `bys[1]` overrides valueBy via the modulator form (`group().by(k).by(v)`).
  | { kind: 'group'; keyBy?: string; valueBy?: string; bys?: readonly By[] }
  // Aggregation: like `group`, but values are counts. Legacy `by` is a
  // property name; `bys[0]` is the modulator form.
  | { kind: 'groupCount'; by?: string; bys?: readonly By[] }
  // Per-traverser: yield a `{ [key]: value }` object. `bys[i]` corresponds to
  // `keys[i]` and is a property name; an undefined `by` projects the traverser
  // value itself for that key.
  // `bys[i]` projects the value for `keys[i]`. A missing entry projects the
  // traverser value itself.
  | { kind: 'project'; keys: readonly string[]; bys?: readonly By[] }
  // --- Closure-bearing variants ---
  // These are NOT JSON-serializable. Use `serialize(plan)` to detect this
  // at the boundary if you need to ship a plan over the wire.
  // Each has a sibling sub-plan form (above); the DSL's `map`/`filter`/etc.
  // dispatch on whether the user passed a `StepFn` or a raw closure.
  | { kind: 'mapFn'; fn: MapClosure }
  | { kind: 'flatMapFn'; fn: FlatMapClosure }
  | { kind: 'filterFn'; fn: FilterClosure }
  | { kind: 'sideEffectFn'; fn: SideEffectClosure }
  | { kind: 'foldFn'; seed: unknown; fn: ReducerClosure }
  // Run a sub-plan for its effect and pass the original traverser through unchanged.
  | { kind: 'sideEffect'; plan: Plan }
  // Run a sub-plan as a "barrier": the body sees only the current traverser,
  // not the whole stream. Useful for `local(out().count())` semantics.
  // `memo` (item 3071): set by `markLocalMemo` when a hop precedes this step, so the stream may repeat a vertex.
  | { kind: 'local'; plan: Plan; memo?: boolean }
  // Side-effect: collect each traverser into a named bag in the run's
  // sideEffects map. Pass the traverser through unchanged.
  | { kind: 'aggregate'; key: string }
  // Like `aggregate`, but lazy/eager-agnostic alias name. In TinkerPop,
  // `store` is the lazy form (no barrier); `aggregate` collects with a
  // barrier. In v2 our `aggregate` is already lazy (per-traverser yield), so
  // `store` is a semantic alias today. Kept distinct in the AST so a future
  // optimizer pass can introduce the barrier on `aggregate` without breaking
  // `store` semantics.
  | { kind: 'store'; key: string }
  // Read back from the sideEffects map. Replaces the stream with the bag.
  | { kind: 'cap'; key: string }
  // Materialization point: drain the upstream into a list, then re-emit. With
  // bulk traversers this would also collapse duplicates; v2 has no bulk, so
  // `barrier()` is a forced eager-evaluation marker. Useful before steps that
  // depend on full upstream availability (e.g. before a sub-plan that closes
  // over side-effects populated upstream).
  | { kind: 'barrier' }
  // Terminal: collect all traversers' paths into a nested map. Each path
  // becomes a chain of map keys (path[0] -> path[1] -> ... -> {}). `bys` project
  // each path element before it becomes a key (cycling, as in `path().by(...)`).
  | { kind: 'tree'; bys?: readonly By[] }
  // Switch over a sub-plan's first result. Per traverser, run `test`; route
  // to the first option whose `match` equals that result, else `default`.
  | {
      kind: 'branch';
      test: Plan;
      options: readonly { match: unknown; plan: Plan }[];
      default?: Plan;
    }
  // Replace each traverser's value with all outputs of the sub-plan
  // (zero or more per traverser).
  | { kind: 'flatMap'; plan: Plan }
  // Replace each traverser's value with the first output of the sub-plan.
  // Drops the traverser if the sub-plan yields nothing.
  | { kind: 'map'; plan: Plan }
  // Random subset of N traversers. Materializes the stream.
  | { kind: 'sample'; n: number }
  // Yield the value of a property/edge as if already projected. For Vertex/Edge
  // this is the value as-is; for `{key, value}` property objects (from
  // `properties()`), unwrap to the value field.
  | { kind: 'value' }
  // Annotate stream with positional indexes: each traverser becomes
  // `[value, index]`.
  | { kind: 'index' }
  // Evaluate an arithmetic expression on traverser values. `_` references the
  // current traverser value; other identifiers reference `as_`-bound labels.
  // `bys` project each operand (by first-appearance order, cycling) — e.g.
  // `math('a + b').by('age')` sums the `age` of the values tagged `a` and `b`.
  | { kind: 'math'; expr: string; bys?: readonly By[] }
  // Filter property objects (`{key, value}`) by their `value` field.
  | { kind: 'hasValue'; values: readonly unknown[] }
  // Declarative pattern match across labeled positions.
  | { kind: 'match'; patterns: readonly Plan[] }
  // Side-effect: accumulate matching edges into a named subgraph.
  | { kind: 'subgraph'; key: string }
  // Emit the shortest vertex path(s) from each source vertex. `target` (set via
  // `.with(ShortestPath.target, …)`) filters which vertices are destinations;
  // absent ⇒ every reachable vertex. `direction` (set via `.with(ShortestPath.edges,
  // Direction.OUT|IN|BOTH)`) picks which incident edges the BFS follows — `'both'`
  // (default, TinkerPop-conformant undirected), `'out'`, or `'in'`.
  | { kind: 'shortestPath'; target?: Plan; direction?: Direction }
  // --- OLAP graph algorithms (computed locally) -------------------------
  //
  // Each step runs a whole-graph algorithm and writes a per-vertex result to a
  // property, then passes the incoming traversers through so a downstream step
  // reads it (`g.V().pageRank().order().by('gremlin.pageRankVertexProgram.pageRank')`).
  // `property` overrides the default TinkerPop column name (via
  // `.with(<Algo>.propertyName, …)`); `times` sets the iteration count
  // (`.with(<Algo>.times, …)`); PageRank's `alpha` is the damping factor.
  // `withComputer()` is accepted upstream as a no-op — lenke always computes
  // in-process — so it leaves no step.
  | { kind: 'pageRank'; property?: string; times?: number; alpha?: number; edgeLabel?: string }
  | { kind: 'connectedComponent'; property?: string; edgeLabel?: string }
  | { kind: 'peerPressure'; property?: string; times?: number; edgeLabel?: string }
  // --- Mutation (graph-write) -------------------------------------------
  //
  // `addV(label?)` inserts a fresh vertex into the graph. The output stream
  // contains the new vertex. Subsequent `property(...)` calls bind values to
  // it. With no label, the vertex is created label-less.
  | { kind: 'addV'; label?: string }
  // `addE(label).from(X).to(Y)` inserts an edge between two vertex endpoints.
  // Each endpoint is one of:
  //   - undefined   → fall back to the current traverser value
  //   - tag string  → recall a previously `as(label)`-tagged vertex
  //   - sub-plan    → run a sub-plan and use its first emitted vertex
  // If both `from` and `to` are undefined the current traverser is treated as
  // the OUT (from) endpoint and the executor throws — IN must be specified.
  // The output stream contains the new edge.
  | {
      kind: 'addE';
      label: string;
      from?: AddEEndpoint;
      to?: AddEEndpoint;
    }
  // `property(key, value)` overwrites a single property on the current
  // vertex/edge. Output stream contains the (mutated) element.
  // `cardinality` is recorded for spec parity but v2 stores properties as
  // `Record<string, unknown>` (single-valued); `'list'` and `'set'` currently
  // behave the same as `'single'`. Once multi-cardinality lands, this is the
  // hook the executor will read.
  | {
      kind: 'property';
      key: string;
      value: unknown;
      cardinality?: 'single' | 'list' | 'set';
    }
  // `drop()` removes the current vertex/edge from the graph and emits nothing
  // for that traverser. Dropping a vertex cascades through any edges
  // attached to it (per `Graph.removeVertex`).
  | { kind: 'drop' }
  // `withSack(init)` enables the per-traverser sack (default `init`).
  | { kind: 'withSack'; init: unknown }
  // `sack()` emits the current sack; `sack(op).by(proj)` merges the projected
  // value into the sack via `op` and passes the traverser through.
  | { kind: 'sack'; op?: SackOp; bys?: readonly By[] };

/**
 * Endpoint specification for `addE(...).from(X)` / `.to(X)`.
 *  - `'tag'`  — recall a previously `as(label)`-tagged vertex by name
 *  - `'plan'` — run a sub-plan and use its first emitted vertex
 */
export type AddEEndpoint = { kind: 'tag'; label: string } | { kind: 'plan'; plan: Plan };

/**
 * The key of `effectivePlan`'s per-plan cache (item 1647). See {@link Plan} for the field and
 * `effectivePlan` for the hit/miss.
 *
 * IT IS A SYMBOL BECAUSE A PLAN IS SERIALIZABLE. `serialize.ts` does
 * `JSON.stringify(plan)` as a public API and `traversal.test.ts` round-trips a plan through JSON,
 * so an enumerable own property would change that output — and its value often cannot survive
 * it anyway: a cached result that IS the input plan (the common case, when no pass fires) is a
 * CYCLE, which makes `JSON.stringify` throw. A symbol key is invisible to `JSON.stringify`,
 * `Object.keys` and `for…in`, which is the same argument {@link appendStep} already records for
 * `STEP_FN`. Measured cost of the symbol lookup over a plain string field: **none** — 4.8-5.0 ns
 * against 4.7-4.8.
 */
export const EFF_PREFIX: unique symbol = Symbol('lenke.effPrefix');
/**
 * `run`'s memo of the fact that this plan PASSED its static checks (item 1648). See
 * {@link Plan[EFF_CHECKED]}; symbol-keyed for the same reason as {@link EFF_PREFIX}.
 */
export const EFF_CHECKED: unique symbol = Symbol('lenke.effChecked');

export type Plan = {
  readonly steps: readonly Step[];
  /**
   * Does any step anywhere in this plan tree read the traverser path?
   *
   * CARRIED BY CONSTRUCTION, NOT COMPUTED AT EXECUTION (item 1504). `toArray` used to answer
   * this by walking the whole plan tree on EVERY call, which item 1503 measured as part of a
   * 315-456 ns per-call overhead on shapes whose graph work is 2-5 ns. That item also tried the
   * obvious fix — a `WeakMap<Plan, boolean>` memo — and rejected it: 1.52-1.61x for a REUSED plan
   * but **1.07-1.15x WORSE for a REBUILT one**, because a freshly built plan never hits the memo
   * and pays the set. An application that constructs its traversal in the request handler would
   * have paid for a win it never collected.
   *
   * Computing it here wins both arms. Every combinator already allocates a new `Plan`, so the
   * marginal cost is one OR per step — and the recursion disappears: a nested plan was built
   * FIRST, so its own flag is already true or false and the parent just reads it. No walk, no
   * cache, nothing to invalidate.
   *
   * CONSERVATIVE IN THE SAFE DIRECTION. A plan rewritten by `effectivePlan` keeps this flag via
   * `{ ...plan, steps }`, and a rewrite can only MERGE or REMOVE steps — never introduce a
   * path-dependent one that was not already inside the step it replaced. So a carried-over `true`
   * may be stale, which merely declines an optimisation; a stale `false` is unreachable.
   */
  readonly readsPath: boolean;
  /**
   * Which GATE KINDS appear among this plan's OWN top-level steps, as a bitmask.
   *
   * IT EXISTS SO `effectivePlan` CAN SKIP PASSES THAT CANNOT FIRE (item 1505). After item 1504
   * removed the path walk, a profile of a reused plan put `effectivePlan`'s six rewrite passes at
   * **32.2%** of a 208 ns call — and for a plan like `V().count()` every one of them walks the step
   * list looking for a `local`, a `union`, an edge step or a `values` that is not there. The bit
   * says "do not bother" in one test.
   *
   * TOP-LEVEL ONLY, DELIBERATELY. Each gated pass iterates `plan.steps` and never recurses, so a
   * `union` buried in a sub-plan is not something they can fuse — including it would make the mask
   * pessimistic and the gate useless. This is why, unlike {@link Plan.readsPath}, there is no
   * inner-plan propagation here.
   *
   * AND IT MUST BE RECOMPUTED BY ANY PASS THAT CHANGES THE STEPS. `fuseLocal` runs first and
   * INLINES a sub-plan's steps into the top level, so it can introduce a `union` or a `values` that
   * was not there before; a later gate reading the original mask would wrongly skip. Every rewrite
   * that returns a new plan therefore recomputes via {@link maskOfSteps} — which costs nothing in
   * the common case, because a pass that fuses nothing returns the plan it was given.
   */
  readonly kinds: number;
  /**
   * Can `checkStep` raise for any step in this plan's own top-level steps?
   *
   * A BOOLEAN RATHER THAN A BIT, because the gate set is 25 kinds and the mask is already 13
   * bits deep — JS bitwise operators are 32-bit, so there is no room and no reason to crowd it.
   *
   * When false, `checkSteps`' entire frontier walk is skippable: it exists only to decide which
   * frontier each step sees, and nothing downstream of it can fault. That walk was **27.5%** of a
   * 123 ns reused-plan call (`checkStep` 12.8% + `nextHasEdge` 6.9% + `checkSteps` 5.2% +
   * `assertFrontierTypes` 2.6%) — the largest group left after items 1504-1506.
   */
  readonly mayFault: boolean;
  /**
   * Does any step anywhere in this plan tree mutate the graph (`addV`, `addE`, `property`, `drop`, including inside a
   * sub-plan)? CARRIED BY CONSTRUCTION (item 2867), exactly as `readsPath` and `mayFault` are: `toArray` answered it
   * with `planMutates`' recursive walk on EVERY call — 11.5% of a built point lookup's profile. Rewrites inherit it
   * through `...plan`, which is safe: no rewrite introduces a mutation step, and `fuseLocal` inlines a sub-plan whose
   * mutations the enclosing flag already counted. `planMutates` stays as the oracle the tests compare against.
   */
  readonly mutates: boolean;
  /**
   * `effectivePlan`'s memo of the GRAPH-FREE PREFIX of its rewrite chain. MUTABLE, unlike every
   * field above, and symbol-keyed — see {@link EFF_PREFIX} for why.
   *
   * IT EXISTS BECAUSE `run` NORMALISES ON EVERY CALL (items 1645/1646). A spelling that needs a
   * rewrite to become the fast one pays for the rewrite per invocation: `union(out(T), in(T))` is
   * 2.41x `both(T)` for an identical plan, and **117.5 ns of that 225.2 ns gap is `effectivePlan`
   * doing the collapse**. `fuseUnionBoth` alone was 94.5 ns of it, and that pass is inside this
   * prefix.
   *
   * AND IT IS THE PREFIX RATHER THAN THE WHOLE CHAIN BECAUSE `Graph` HAS NO SYNCHRONOUS
   * MUTATION COUNTER. Item 1646 priced a whole-chain cache keyed on `(graph, graph.version)` and
   * recorded that the prerequisite "is already there". It is not: `version` and `epoch(name)` are
   * REACTIVE counters that advance when the mutation queue DRAINS, on a microtask —
   * `addVertex(); graph.version` is unchanged, and the first read after a write therefore hits a
   * stale entry. For `dropVacuousLabels`, which reads the graph's label counts, that is a WRONG
   * ANSWER: a filter dropped as vacuous stays dropped after the write that made it selective. The
   * test that caught it is in `effective-plan-cache.test.ts`.
   *
   * So the key is nothing at all: the six passes cached here read only the plan, which is immutable,
   * so the entry can never be stale. The two passes that take the `graph` run per call, gated as
   * they already were.
   *
   * ITEM 1503 REFUSED THIS TRADE AND WAS RIGHT ABOUT A `WeakMap`. A `WeakMap<Plan, Plan>` is
   * 1.25x WORSE on a rebuilt plan because the `set` allocates; a field on the plan does not. An
   * `{ version, plan }` object here was also measured and rejected for the same reason — it
   * allocates on every MISS (+7 to +77 ns). A scalar slot allocates nothing.
   *
   * INITIALISED AT EVERY CONSTRUCTION SITE so every plan has ONE hidden class from birth. Adding
   * the slot on first use would give plans in the wild two shapes and make every `plan.steps` read
   * polymorphic — item 159 measured 1.29x from exactly that, and `ts-closure-size-is-load-bearing`
   * a 4x slow mode.
   *
   * OPTIONAL ON THE TYPE, REQUIRED IN PRACTICE. `Plan` is exported, so demanding an internal
   * cache slot in every hand-written plan literal would be a breaking change for no benefit — a
   * literal without it is a plan with one missing-slot shape, which is exactly what the four
   * construction sites exist to prevent in the code that builds plans at speed.
   */
  [EFF_PREFIX]?: Plan | undefined;
  /**
   * Has this plan already PASSED `assertPlanIsSatisfiable` and `assertFrontierTypes`? MUTABLE and
   * symbol-keyed, like {@link Plan[EFF_PREFIX]}, and sound for the same reason: both checks are pure
   * functions of a plan, and a plan is immutable, so a verdict can never be stale.
   *
   * IT IS THE LARGEST PER-CALL COST LEFT ON A CHEAP GREMLIN QUERY, measured by ablation rather
   * than inferred from a profile share (item 1648). Stubbing the two checks out took
   * `union(out(T), in(T)).count()` from **303.4 to 82.4 ns** and `both(T).count()` from 158.3 to
   * 77.8 — so the walk is **74% of the union call** and about half of the `both` call, on a plan
   * whose graph work is closed-form.
   *
   * AND IT IS WHAT WAS LEFT OF THE EQUIVALENT-SPELLING GAP. Ablated, the two spellings cost the
   * SAME (77-82 against 78-80 ns). The union plan is dearer only because `assertFrontierTypes`
   * RECURSES into its two union arms, which the `both` plan does not have — so the gap item 1645
   * called conceptual was, in its remaining part, this walk.
   *
   * ONLY A PASS IS RECORDED, NEVER A FAILURE. The flag is written AFTER both checks return, so a
   * plan that raises is never marked and raises again on every call. Writing it before them would
   * make an invalid plan throw once and then silently succeed — which is why
   * `the same invalid plan throws EVERY time` exists in `static-check-cache.test.ts`.
   */
  [EFF_CHECKED]?: boolean | undefined;
};

/**
 * The step kinds that gate a rewrite pass in `effectivePlan`, one bit each.
 *
 * Only these kinds get a bit: the mask is a gate, not an index of the plan. `flattenFilterWrappers`
 * and `dropVacuousLabels` are absent on purpose — the first can fold a PRESENCE filter at any
 * element position (item 1141), so its precondition is not a kind set, and the second is already
 * gated cheaply on `steps[0]` being `V`/`E`.
 */
export const KIND_BITS: Readonly<Record<string, number>> = {
  local: 1,
  union: 2,
  values: 4,
  outE: 8,
  inE: 16,
  bothE: 32,
  // Item 1506. `dropVacuousLabels` only ever drops a label from a `hasLabel` step, so a plan
  // without one has nothing for it to do — and that pass was 10.7% of a 175 ns reused-plan call,
  // plus 2.3% more in the `graph.vertexCount` read it does before looking.
  hasLabel: 64,
  // Item 1506. `flattenFilterWrappers` folds exactly FIVE kinds, and the fifth is the one a reading
  // of the function body misses: `pushSplit` runs on EVERY step at the bottom of the loop and
  // splits `hasLabelAnd` into `hasLabel` + `has` (item 1309). My first gate listed four and the
  // suite failed in two places — the kinds below are enumerated from the code, not from a comment:
  //
  //   not          `presenceFoldOf` — `not(hasNot(k))` <-> `hasKey(k)`
  //   filter       a `filter` around a normalisable branch
  //   or           an `or` chain that is really a membership (items 1312/1332)
  //   and          an `and` whose branches all splice
  //   hasLabelAnd  `pushSplit`, unconditionally per step
  //
  // Nothing else can make the pass change a plan, so a plan with none of these five skips it —
  // which also skips the per-step `streamStaysElements` call that tracks element position (6.8% of
  // a 175 ns reused-plan call) and `pushSplit` itself (3.0%).
  not: 128,
  filter: 256,
  or: 512,
  and: 1024,
  hasLabelAnd: 2048,
  // Item 1507. `assertPlanIsSatisfiable` scans for a `path` step and checks what follows it; with
  // no `path` in the plan its outer loop walks every step and does nothing. It was 7.8% of a 123 ns
  // reused-plan call, with ZERO audit mentions — exactly what an untouched frame looks like.
  path: 4096,
  // Item 1572. `dropUnreadAs` only ever removes an `as` step, so a plan without one has nothing for
  // it to do — the same gate reasoning as `hasLabel` above, and for the same measured reason: a pass
  // that runs on every query shows up in a reused-plan call.
  as: 8192,
  /*
   * ADDED AT ITEM 2047, AND ITS ABSENCE MADE A SHIPPED REWRITE DEAD CODE. `KIND_BITS` is typed
   * `Readonly<Record<string, number>>`, so `KIND_BITS.where` TYPE-CHECKED while being `undefined` at
   * runtime — and `x | undefined` is `x`, so adding `where` to {@link FILTER_WRAPPER_BITS} changed
   * the mask by nothing. A `where`-only plan therefore had `kinds === 0`, every kinds-gated pass
   * returned early, and the new `where(and(…))` unwrap never executed. It compiled, reached the dist,
   * and the route census read an unchanged 2002 dispatches with no hint why.
   */
  /*
   * **65_536, AND IT WAS 16_384 FOR ONE ITEM — A COLLISION WITH `hasId` THAT I SHIPPED.** Item
   * 2047 computed "next free bit" with a regex of `name: \d+,`, which SKIPS the separator-formatted
   * entries (`hasId: 16_384`, `match: 32_768`) — so it read the maximum as 8192 and picked a bit
   * already in use. Nothing broke: each pass scans and finds nothing, so answers were unaffected and
   * every gate stayed green. But a `hasId` plan then ran `flattenFilterWrappers` and a `where` plan
   * ran `seedSingleHasId`, which defeats the only thing these masks are for. Found by item 2048's
   * audit, one item later. `plan-kind-mask.test.ts` now asserts DISTINCT POWERS OF TWO.
   */
  where: 65_536,
  // Item 1643. `seedSingleHasId` turns `V().hasId(x)` into the seeded source `V(x)`, so a plan with
  // no `hasId` has nothing for it to do — the same gate reasoning as `as` and `hasLabel` above.
  hasId: 16_384,
  // Item 1797. `flattenLinearMatch` turns a linear `match(...)` + `count()` into the hop chain it
  // is equivalent to, so a plan with no `match` has nothing for it to do — the same gate reasoning
  // as `as`, `hasLabel` and `hasId` above, and the same measured reason (item 1505: the pass chain
  // was 32.2% of a reused-plan call, almost all of it looking for steps that were not there).
  match: 32_768,
};

/** Every bit an edge-hop fusion cares about. */
export const EDGE_STEP_BITS = KIND_BITS.outE | KIND_BITS.inE | KIND_BITS.bothE;

/** Every bit {@link flattenFilterWrappers} can act on — see the four entries above. */
export const FILTER_WRAPPER_BITS =
  KIND_BITS.not |
  KIND_BITS.filter |
  KIND_BITS.or |
  KIND_BITS.and |
  KIND_BITS.hasLabelAnd |
  /*
   * `where` ADDED AT ITEM 2047, AND WITHOUT IT THE PASS'S NEW BRANCH WAS DEAD CODE. This mask
   * is read as `(plan.kinds & FILTER_WRAPPER_BITS) === 0 -> return plan`, over TOP-LEVEL kinds only,
   * so `where(and(…))` — whose top level is just `V` and `where` — never entered
   * `flattenFilterWrappers` at all. The unwrap compiled, shipped into the dist, and changed nothing;
   * the route census read an unchanged 2002 dispatches and gave no hint why.
   *
   * IT WIDENS THE GATE: every plan containing a `where` now runs the pass's per-step loop, which
   * item 1506 built this mask to avoid. The loop is plan-time and its result is cached on
   * `plan[EFF_PREFIX]`, and `where` plans are precisely the ones this pass now has something to say
   * about — but the cost is real and is why the controls for item 2047 include `where` shapes the
   * unwrap CANNOT touch.
   */
  KIND_BITS.where;

/**
 * Step kinds for which `checkStep` can raise. A plan containing NONE of them cannot fault in
 * `checkSteps`, so the whole frontier walk is skippable — see {@link Plan.mayFault}.
 *
 * DERIVED FROM `checkStep`'s SEVEN THROW SITES, each of which needs BOTH a kind and a frontier
 * state. The kind sets alone would be far wider: the first site tests `PATH_INCOMPATIBLE`, which
 * includes `out`, `has`, `values` and `hasLabel` — but it also requires `f === 'path'`, and the ONLY
 * way the frontier becomes `path` is a `path` step. So `path` covers that whole site, and
 * `PATH_INCOMPATIBLE` does not belong here. The remaining six sites each need their own kind
 * present:
 *
 *   ADJ_OR_HOP at an edge/scalar frontier       out, in, both, outE, inE, bothE
 *   PROJECTION at a scalar frontier             values, value, id, label, properties,
 *                                               propertyMap, valueMap, elementMap, key
 *   a non-local numeric reduce over elements    sum, min, max, mean
 *   order over elements                         order
 *   a vertex move with no edge                  inV, outV, bothV, otherV
 *   otherV off a bare edge frontier             otherV
 *
 * BEING WRONG HERE LOSES A FAULT, not an answer — a plan that should raise would run. That is
 * why this is a list read off the throw sites rather than an inference from the kind sets, and why
 * the fault tests in this package are the real gate on it.
 */
const MAY_FAULT_KINDS: ReadonlySet<string> = new Set([
  'path',
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'values',
  'value',
  'id',
  'label',
  'properties',
  'propertyMap',
  'valueMap',
  'elementMap',
  'key',
  'sum',
  'min',
  'max',
  'mean',
  'order',
  'inV',
  'outV',
  'bothV',
  'otherV',
]);

/**
 * Can this ONE step make `checkStep` raise — counting its nested plans by their own flags?
 *
 * IT MUST PROPAGATE INWARD, unlike {@link Plan.kinds}. `assertFrontierTypes` RECURSES into
 * sub-plans: `V().union(inV())` faults on the vertex-move inside the union arm, exactly as the
 * native engine's parser does. A top-level-only flag would have skipped that check and silently
 * LOST the fault — which is the hole this comment exists to stop being re-opened. Same shape as
 * {@link stepReadsPath}, and for the same reason: a nested plan is built first, so its own flag is
 * already settled.
 */
export const stepMayFault = (step: Step): boolean => {
  if (MAY_FAULT_KINDS.has(step.kind)) {
    return true;
  }

  const fields = step as unknown as Record<string, unknown>;

  for (const name of SUBPLAN_FIELDS) {
    const sub = fields[name] as Plan | undefined;

    if (sub?.mayFault === true) {
      return true;
    }
  }

  if (Array.isArray(fields.plans)) {
    for (const sub of fields.plans as Plan[]) {
      if (sub.mayFault) {
        return true;
      }
    }
  }

  if (Array.isArray(fields.bys)) {
    for (const by of fields.bys as By[]) {
      if (by.kind === 'traversal' && by.plan.mayFault) {
        return true;
      }
    }
  }

  return false;
};

/** Can any step in `steps` make `checkStep` raise? See {@link stepMayFault}. */
export const anyMayFault = (steps: readonly Step[]): boolean => steps.some(stepMayFault);

/** The gate bits present among `steps` — recomputed by any rewrite that changes the step list. */
export const maskOfSteps = (steps: readonly Step[]): number => {
  let mask = 0;

  for (const step of steps) {
    mask |= KIND_BITS[step.kind] ?? 0;
  }

  return mask;
};

export const emptyPlan: Plan = {
  steps: [],
  readsPath: false,
  kinds: 0,
  mayFault: false,
  mutates: false,
  [EFF_PREFIX]: undefined,
  [EFF_CHECKED]: undefined,
};

/**
 * Step kinds that read a traverser's accumulated path. The first five touch `t.path` directly; the
 * closure-bearing kinds hand it to user code via `closureView`, so they are conservatively assumed
 * to read it.
 *
 * MOVED HERE FROM THE EXECUTOR at item 1504, because the flag above is computed at construction
 * and this is AST-level knowledge (which step KINDS are path-dependent), not execution-level. It is
 * exhaustive against every `.path` read in the executor — keep it in sync if a new path-consuming
 * step is added, since a missed entry would silently drop paths.
 */
/**
 * Step kinds that CHANGE the graph, so an element's canonical rendering is not stable while such a
 * plan runs (item 1922).
 *
 * AN ALLOWLIST WOULD BE THE WRONG SHAPE HERE and this is a denylist for the same reason
 * {@link PATH_DEPENDENT_KINDS} is: a MISSED entry must degrade to the slow-but-correct side. A
 * missing kind here means `keysStable` stays... TRUE, which would be a wrong answer — so the
 * CONSUMER defaults to `false` and only turns the memo on when this set says the plan is clean,
 * and the four kinds are taken from `dispatch.ts`'s own mutation cases rather than recalled.
 */
export const MUTATION_KINDS: ReadonlySet<string> = new Set(['addV', 'addE', 'property', 'drop']);

export const PATH_DEPENDENT_KINDS: ReadonlySet<string> = new Set([
  'path',
  'tree',
  'simplePath',
  'cyclicPath',
  'otherV',
  'mapFn',
  'flatMapFn',
  'filterFn',
  'sideEffectFn',
  'foldFn',
]);

/**
 * Step kinds that provably CANNOT observe a traverser's tags: they read the value (or its structure)
 * and nothing else, carry no user closure, and hold no nested plan.
 *
 * THIS IS AN ALLOWLIST AND THE DEFAULT IS "OBSERVED", which is the opposite direction from
 * {@link PATH_DEPENDENT_KINDS}. The path flag can be a denylist because a missed entry degrades to
 * `NO_PATH` and the suite notices; a missed tag reader would instead read a tag map that
 * `match()`'s solver is still rewriting, which is a SILENT WRONG ANSWER. So a kind earns its place
 * here by inspection, and anything unlisted is assumed to read tags.
 *
 * Deliberately absent, each for a reason:
 *
 *   - `select`, `selectColumn`, `where`, `math`, `match`, `addE` — the actual tag readers.
 *   - `as` — it COPIES `t.tags` to extend it, which is a read of the live map.
 *   - every `*Fn` kind — a user closure receives the traverser and can read anything.
 *   - `group`, `groupCount`, `order`, `project`, `dedupe` — these can carry a `by` traversal, and
 *     `by` is NOT in {@link SUBPLAN_FIELDS}, so the nested-plan check below would not catch it.
 *   - `path`, `tree`, `simplePath`, `cyclicPath`, `otherV` — path-dependent, and `cyclicPath`
 *     shares a dispatch case with `dedupe`.
 */
const TAG_BLIND_KINDS: ReadonlySet<string> = new Set([
  // Terminal aggregates.
  'count',
  'sum',
  'max',
  'min',
  'mean',
  'fold',
  'toList',
  // Value and structure reads.
  'id',
  'label',
  'values',
  'value',
  'valueMap',
  'elementMap',
  'propertyMap',
  'properties',
  'unfold',
  'constant',
  // Predicate filters: the predicate receives the VALUE, never the traverser.
  'has',
  'hasId',
  'hasKey',
  'hasLabel',
  'hasLabelAnd',
  'hasNot',
  'hasValue',
  'is',
  // Hops.
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'outV',
  'inV',
  // Slicing and no-ops.
  'range',
  'skip',
  'tail',
  'take',
  'barrier',
  'identity',
  'none',
  'drop',
  'fail',
]);

/**
 * Can any step in `steps` from index `from` onward observe a traverser's tags?
 *
 * `match()` asks this of its own suffix so it can skip the per-solution tag snapshot when nothing
 * downstream could read it (item 1560). Conservative in the safe direction: an unlisted kind, a
 * nested plan, or a labelled `dedupe` all answer `true`.
 */
export const tagsObservedFrom = (steps: readonly Step[], from: number): boolean => {
  for (let i = from; i < steps.length; i++) {
    const step = steps[i];

    if (!TAG_BLIND_KINDS.has(step.kind)) {
      return true;
    }

    const fields = step as unknown as Record<string, unknown>;

    for (const name of SUBPLAN_FIELDS) {
      if (fields[name] !== undefined) {
        return true;
      }
    }

    if (Array.isArray(fields.plans) && fields.plans.length > 0) {
      return true;
    }
  }

  return false;
};

/** The step fields that hold a nested plan. */
const SUBPLAN_FIELDS = ['body', 'until', 'emit', 'plan', 'test', 'thenPlan', 'elsePlan'] as const;

/**
 * Does this ONE step read the path, counting its nested plans by their own already-computed flags?
 *
 * No recursion: a nested plan is built before the step that holds it, so `sub.readsPath` is already
 * settled. That is what turns a tree walk per execution into one OR per construction.
 */
/**
 * Does this plan contain a mutation step anywhere, including inside a sub-plan? (item 1922)
 *
 * IT RECURSES THROUGH SUB-PLANS, because a mutation inside `union(...)` or `choose(...)` changes
 * elements just as a top-level one does. `stepReadsPath` has the same shape and the same reason.
 */
export const planMutates = (plan: Plan): boolean =>
  plan.steps.some((step) => {
    if (MUTATION_KINDS.has(step.kind)) {
      return true;
    }

    const fields = step as unknown as Record<string, unknown>;

    for (const name of SUBPLAN_FIELDS) {
      const sub = fields[name] as Plan | undefined;

      if (sub !== undefined && planMutates(sub)) {
        return true;
      }
    }

    const list = fields.plans as readonly Plan[] | undefined;

    if (list?.some(planMutates) === true) {
      return true;
    }

    /*
     * `bys` IS CHECKED HERE THOUGH IT IS NOT IN `SUBPLAN_FIELDS`, and that omission is
     * deliberate THERE (its own note says so) — but a `by(traversal(...))` can hold a mutation, and
     * this consumer must err toward "not stable". One scan per query against a wrong answer.
     */
    const bys = fields.bys as readonly { kind: string; plan?: Plan }[] | undefined;

    return (
      bys?.some(
        (by) => by.kind === 'traversal' && by.plan !== undefined && planMutates(by.plan),
      ) === true
    );
  });

export const stepReadsPath = (step: Step): boolean => {
  if (PATH_DEPENDENT_KINDS.has(step.kind)) {
    return true;
  }

  const fields = step as unknown as Record<string, unknown>;

  for (const name of SUBPLAN_FIELDS) {
    const sub = fields[name] as Plan | undefined;

    if (sub?.readsPath === true) {
      return true;
    }
  }

  if (Array.isArray(fields.plans)) {
    for (const sub of fields.plans as Plan[]) {
      if (sub.readsPath) {
        return true;
      }
    }
  }

  if (Array.isArray(fields.bys)) {
    for (const by of fields.bys as By[]) {
      if (by.kind === 'traversal' && by.plan.readsPath) {
        return true;
      }
    }
  }

  return false;
};

/**
 * Brand applied to every DSL-produced `(plan: Plan) => Plan` so the runtime
 * can distinguish a sub-traversal from a user-supplied closure of the same
 * arity. See the dispatch in `steps.ts`'s overloaded constructors (`map`,
 * `filter`, etc.).
 */
export const STEP_FN: unique symbol = Symbol.for('@lenke/gremlin/StepFn');

const STEP_SELF: unique symbol = Symbol('appendStep.self');
const STEP_ONE: unique symbol = Symbol('appendStep.step');
const STEP_BITS: unique symbol = Symbol('appendStep.bits');
const STEP_KIND: unique symbol = Symbol('appendStep.kind');

export type StepFn = ((plan: Plan) => Plan) & { readonly [STEP_FN]: true };

/**
 * Both step flags in ONE walk of the sub-plan fields.
 *
 * IT EXISTS BECAUSE TWO WALKS MEASURED AS A REGRESSION (item 1507). `stepReadsPath` and
 * `stepMayFault` each scan the seven plan-bearing fields plus the two array fields, and calling
 * both per append cost the REBUILT arm 1.12x on a three-step hop (978 → 1094 ns) — handing back a
 * chunk of what the gates had just won on the reused arm. One pass, two booleans, and the rebuilt
 * arm comes back.
 *
 * The two flags keep their own exported functions for callers that need just one (`match.ts` wants
 * `readsPath` over a step SLICE, and the tests assert each independently); this is the hot path's
 * version.
 */
/**
 * Item 2869's re-profile put `analyzeStep` at 12.6% of a built point lookup. It runs once per builder call
 * (`V()`, `has(…)`, `values(…)`), and for a leaf step it paid three `Set.has` calls and five reads of fields the step
 * does not have, across ~100 step shapes, so every read was a megamorphic miss. A leaf KIND's answer depends only on
 * its kind, so it is computed once here (item 2870).
 *
 * THE TABLE IS CHECKED BY THE COMPILER, NOT BY HAND. Its type forces each kind's entry to equal "does any variant of
 * this kind declare a sub-plan field", and every kind must be present. A new step variant that adds a `bys` to an
 * existing kind makes this file fail to compile until the entry flips to `true`.
 */
type SubPlanField =
  | 'body'
  | 'until'
  | 'emit'
  | 'plan'
  | 'plans'
  | 'test'
  | 'thenPlan'
  | 'elsePlan'
  | 'bys';
type SubPlanKeysOf<S> = S extends unknown ? keyof S & SubPlanField : never;
type CarriesSubPlan<K extends Step['kind']> = [SubPlanKeysOf<Extract<Step, { kind: K }>>] extends [
  never,
]
  ? false
  : true;

const CARRIES_SUBPLAN: { readonly [K in Step['kind']]: CarriesSubPlan<K> } = {
  V: false,
  E: false,
  out: false,
  in: false,
  both: false,
  outE: false,
  inE: false,
  bothE: false,
  outV: false,
  inV: false,
  bothV: false,
  otherV: false,
  has: false,
  hasLabel: false,
  hasId: false,
  hasKey: false,
  simplePath: false,
  cyclicPath: false,
  dedupe: true,
  take: false,
  skip: false,
  range: false,
  tail: false,
  repeat: true,
  is: false,
  identity: false,
  none: false,
  inject: false,
  unfold: false,
  values: false,
  valueMap: false,
  properties: false,
  id: false,
  label: false,
  path: true,
  count: false,
  fold: false,
  toList: false,
  sum: false,
  min: false,
  max: false,
  mean: false,
  order: true,
  fail: false,
  where: true,
  and: true,
  or: true,
  not: true,
  union: true,
  coalesce: true,
  optional: true,
  choose: true,
  filter: true,
  hasNot: false,
  hasLabelAnd: false,
  elementMap: false,
  propertyMap: false,
  constant: false,
  loops: false,
  as: false,
  select: true,
  selectColumn: false,
  group: true,
  groupCount: true,
  project: true,
  mapFn: false,
  flatMapFn: false,
  filterFn: false,
  sideEffectFn: false,
  foldFn: false,
  sideEffect: true,
  local: true,
  aggregate: false,
  store: false,
  cap: false,
  barrier: false,
  tree: true,
  branch: true,
  flatMap: true,
  map: true,
  sample: false,
  value: false,
  index: false,
  math: true,
  hasValue: false,
  match: false,
  subgraph: false,
  shortestPath: false,
  pageRank: false,
  connectedComponent: false,
  peerPressure: false,
  addV: false,
  addE: false,
  property: false,
  drop: false,
  withSack: false,
  sack: true,
};

type StepAnalysis = {
  readonly reads: boolean;
  readonly faults: boolean;
  readonly mutates: boolean;
};

/** The eight possible analyses, shared, so the leaf path allocates nothing. Indexed by reads | faults << 1 | mutates << 2. */
const ANALYSES: readonly StepAnalysis[] = Array.from({ length: 8 }, (_, b) =>
  Object.freeze({ reads: (b & 1) !== 0, faults: (b & 2) !== 0, mutates: (b & 4) !== 0 }),
);

/** Leaf kind -> its shared analysis. A kind that CAN carry a sub-plan is absent and takes the field walk. */
const LEAF_ANALYSIS: ReadonlyMap<string, StepAnalysis> = new Map(
  (Object.keys(CARRIES_SUBPLAN) as Step['kind'][])
    .filter((kind) => !CARRIES_SUBPLAN[kind])
    .map((kind) => [
      kind,
      ANALYSES[
        (PATH_DEPENDENT_KINDS.has(kind) ? 1 : 0) |
          (MAY_FAULT_KINDS.has(kind) ? 2 : 0) |
          (MUTATION_KINDS.has(kind) ? 4 : 0)
      ],
    ]),
);

const analyzeStep = (step: Step): StepAnalysis => {
  const leaf = LEAF_ANALYSIS.get(step.kind);

  if (leaf !== undefined) {
    return leaf;
  }

  let reads = PATH_DEPENDENT_KINDS.has(step.kind);
  let faults = MAY_FAULT_KINDS.has(step.kind);
  // Item 2867: whether the step tree MUTATES, carried by construction like `reads` and `faults`.
  let mutates = MUTATION_KINDS.has(step.kind);

  if (reads && faults && mutates) {
    return { reads, faults, mutates };
  }

  const fields = step as unknown as Record<string, unknown>;

  // EARLY-OUT FOR THE STEPS THAT HAVE NO SUB-PLAN AT ALL, which is almost every step in a real
  // traversal (`out`, `has`, `count`, `values`). Without it the walk below reads nine fields off a
  // step that has none of them, per append — and that cost showed up as a 1.07x regression on the
  // REBUILT arm of a three-step hop, where `out` can fault so the gate cannot pay it back.
  //
  // THE PREMISE IS CHECKED, NOT ASSUMED: every `Step` variant in this file that declares ANY
  // sub-plan field also declares one of these five. Verified by scanning the union — `until`/`emit`
  // only appear on `repeat` (which has `body`), and `thenPlan`/`elsePlan` only on `choose` (which
  // has `test`). A variant that broke that would lose a nested flag, so a new sub-plan-bearing step
  // must carry one of these five or be added here.
  if (
    fields.body === undefined &&
    fields.plan === undefined &&
    fields.plans === undefined &&
    fields.test === undefined &&
    fields.bys === undefined
  ) {
    return { reads, faults, mutates };
  }

  const visit = (sub: Plan | undefined): void => {
    if (sub === undefined) {
      return;
    }

    reads = reads || sub.readsPath;
    faults = faults || sub.mayFault;
    mutates = mutates || sub.mutates;
  };

  for (const name of SUBPLAN_FIELDS) {
    visit(fields[name] as Plan | undefined);
  }

  if (Array.isArray(fields.plans)) {
    for (const sub of fields.plans as Plan[]) {
      visit(sub);
    }
  }

  if (Array.isArray(fields.bys)) {
    for (const by of fields.bys as By[]) {
      if (by.kind === 'traversal') {
        visit(by.plan);
      }
    }
  }

  return { reads, faults, mutates };
};

/**
 * `{ ...plan, steps }`, as an EXPLICIT literal (item 2869). Spreading a plan goes through the engine's generic
 * object clone, because a plan carries two symbol-keyed slots. That clone was 12.8% of a built point lookup, split
 * between `rewritten` and the shortcut probes. A literal also gives every plan `appendStep`'s one hidden class.
 *
 * The four flags are INHERITED, exactly as the spread inherited them. The two cache slots are RESET, NOT copied, for
 * `rewritten`'s reason (items 1647/1648): they describe the parent's step list, not this one.
 */
/**
 * Item 3221: the `kinds` of a rewritten plan are the old plan's PLUS the bits of its new steps. A pass that INTRODUCES a
 * kind (`map` -> `local` at item 3169, `properties` -> `values` at item 3168) kept the old mask, so a later gate on
 * that bit skipped the plan: `out().map(values(n)).sum()` normalized to `out().local(values(n)).sum()` and still read
 * 574 ms against its twin's 5. A superset is the safe direction: a set bit only lets a pass look.
 */
const kindsOf = (plan: Plan, steps: readonly Step[]): number => {
  let { kinds } = plan;

  for (const step of steps) {
    kinds |= KIND_BITS[step.kind] ?? 0;
  }

  return kinds;
};

export const withSteps = (plan: Plan, steps: readonly Step[]): Plan => ({
  steps,
  readsPath: plan.readsPath,
  kinds: kindsOf(plan, steps),
  mayFault: plan.mayFault,
  mutates: plan.mutates,
  [EFF_PREFIX]: undefined,
  [EFF_CHECKED]: undefined,
});

export const appendStep = (step: Step): StepFn => {
  // Computed ONCE per step constructor, not per plan the step is appended to — and in ONE walk.
  const { reads, faults, mutates } = analyzeStep(step);
  const bit = KIND_BITS[step.kind] ?? 0;
  const fn = (plan: Plan): Plan => ({
    steps: [...plan.steps, step],
    readsPath: plan.readsPath || reads,
    kinds: plan.kinds | bit,
    mayFault: plan.mayFault || faults,
    mutates: plan.mutates || mutates,
    // Items 1647/1648's cache slots, present from birth so every plan has one hidden class. NOT
    // copied from `plan`: this is a different step list, so neither its normalised form nor its
    // static-check verdict is this one's.
    [EFF_PREFIX]: undefined,
    [EFF_CHECKED]: undefined,
  });
  // A PLAIN ASSIGNMENT, NOT `Object.defineProperty` — which was **73% of plan construction**
  // (item 1577). Building `traversal(V(id))` went 0.235 -> 0.064 us/op and a three-step plan
  // 0.627 -> 0.137, which is 1.69x on a whole small `V(id)` call since construction is ~30% of it.
  // Gremlin pays this on EVERY call whose value varies, because it has no parameter binding: the id
  // is baked into the step, so there is no plan to reuse the way GQL's `$n` plus its parse/plan
  // cache reuses one.
  //
  // THE `enumerable: false` IT REPLACED BOUGHT NOTHING OBSERVABLE, which is why this is safe:
  // `STEP_FN` is a SYMBOL, and symbols are already excluded from `Object.keys`, `for…in` and
  // `JSON.stringify`. The only way an enumerable symbol escapes is `Object.assign`/spread with the
  // step function as the SOURCE, and every `Object.assign` in this package passes `fn` as the
  // TARGET. `step-fn-marker.test.ts` pins both halves of that claim.
  (fn as unknown as Record<symbol, boolean>)[STEP_FN] = true;
  // Item 2868: the step and its precomputed flags ride on the function, so `buildPlan` can assemble a whole traversal in
  // ONE pass instead of `reduce`-ing through an intermediate plan (a fresh object and a re-spread array) per step.
  // `STEP_SELF` is the guard: a tag copied onto some OTHER function would not point back at it, so it is ignored.
  const tagged = fn as unknown as Record<symbol, unknown>;

  tagged[STEP_SELF] = fn;
  tagged[STEP_ONE] = step;
  tagged[STEP_BITS] = (reads ? 1 : 0) | (faults ? 2 : 0) | (mutates ? 4 : 0);
  tagged[STEP_KIND] = bit;

  return fn as StepFn;
};

export const isStepFn = (x: unknown): x is StepFn =>
  typeof x === 'function' && (x as { [STEP_FN]?: boolean })[STEP_FN] === true;

/**
 * Type-only view of a runtime traverser, exposed to user closures. Closures
 * receive the current value AND a read-only view of the carrying traverser
 * so they can read tags, path, loop count.
 */
export type TraverserView = {
  readonly value: unknown;
  readonly path: readonly unknown[];
  readonly loopCount: number;
  readonly tags: ReadonlyMap<string, unknown>;
  readonly sideEffects: ReadonlyMap<string, readonly unknown[]>;
};

/** Whether a single step (with its sub-plans' own flags) mutates — for builders outside `appendStep` (item 2867). */
export const stepMutates = (step: Step): boolean => analyzeStep(step).mutates;

/**
 * Build a plan from step functions — what `traversal` / `pipe` do — in ONE pass over any run of `appendStep` functions
 * (item 2868). `steps.reduce((p, f) => f(p), emptyPlan)` built an intermediate `Plan` per step: a new object, a new
 * array re-spread from the last, two symbol slots. A function without the tags (a combinator that wraps or replaces
 * the plan) is applied exactly as `reduce` would, after the run before it is flushed into a plan.
 */
export const buildPlan = (fns: readonly ((plan: Plan) => Plan)[]): Plan => {
  let plan: Plan = emptyPlan;
  let run: Step[] = [];
  let flags = 0;
  let kinds = 0;

  const flush = (): void => {
    if (run.length === 0) {
      return;
    }

    plan = {
      steps: plan.steps.length === 0 ? run : [...plan.steps, ...run],
      readsPath: plan.readsPath || (flags & 1) !== 0,
      kinds: plan.kinds | kinds,
      mayFault: plan.mayFault || (flags & 2) !== 0,
      mutates: plan.mutates || (flags & 4) !== 0,
      [EFF_PREFIX]: undefined,
      [EFF_CHECKED]: undefined,
    };
    run = [];
    flags = 0;
    kinds = 0;
  };

  for (const f of fns) {
    const tagged = f as unknown as Record<symbol, unknown>;

    if (tagged[STEP_SELF] === f) {
      run.push(tagged[STEP_ONE] as Step);
      flags |= tagged[STEP_BITS] as number;
      kinds |= tagged[STEP_KIND] as number;
    } else {
      flush();
      plan = f(plan);
    }
  }

  flush();

  return plan;
};
