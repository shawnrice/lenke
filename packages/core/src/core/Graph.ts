import { Emitter, EmitterEvent } from '@lenke/emitter';
import { ErrorCode, LenkeError } from '@lenke/errors';

import type { Clock } from '../temporal.js';
import { Edge } from './Edge.js';
import type { GraphEvent, GraphEvents, GraphEventType } from './GraphEvents.js';
import {
  internLabelSet,
  internWithLabel,
  internWithoutLabel,
  labelSetOf,
  NO_LABELS,
  ReadOnlySet,
  soleLabelOf,
} from './label-sole.js';
import { isRecord } from './LenkeRecord.js';
import { PropertyIndex, type RangeBound } from './PropertyIndex.js';
import { validateElementNames, validateLabel } from './validate.js';
import { Vertex } from './Vertex.js';

type AddVertexParams = {
  id?: string;
  labels: string[];
  // Optional: a plain labeled vertex needs no properties (defaults to `{}`).
  properties?: Record<string, unknown>;
};

type AddEdgeArgs = {
  id?: string;
  from: Vertex;
  to: Vertex;
  labels: string[];
  // Optional: a plain labeled edge needs no properties (defaults to `{}`).
  properties?: Record<string, unknown>;
};

/**
 * A mutable holder for one element's property bag.
 *
 * `bag` is replaced, never mutated in place — it stays frozen, so a stray
 * `v.properties.x = …` still throws rather than corrupting an index. The box exists only so an
 * element can hold a direct reference to its own property state; see
 * {@link Graph.elementProperties}.
 */
export type PropBox = {
  bag: Record<string, unknown>;
  /**
   * `Object.keys(bag)`, memoized (audit item 336). The reactive token bump needs this element's
   * property KEY NAMES on every add and every remove, and enumerating them is **93% of a
   * width-256 delete** — 6,212 ns/node against 421 with the loop short-circuited — because a
   * wide bag is in the engine's dictionary mode, where `Object.keys` and `for...in` are equally
   * slow (both were measured; neither helps).
   *
   * Safe to memoize because the bag is `Object.freeze`d and every write REPLACES `box.bag`
   * rather than mutating it, so a key list is valid for exactly as long as the bag it came
   * from. Cleared wherever `bag` is assigned — that is the whole invariant, and it is two
   * sites (`Vertex.#commitProperties` and `Edge.#commitProperties`).
   */
  keys?: readonly string[];
};

/**
 * A mutable holder for one element's label set — the {@link PropBox} treatment for labels.
 *
 * `set` is replaced, never mutated in place by the write paths, which is what keeps a reference
 * a caller took earlier behaving exactly as it did when the map entry itself was replaced: it
 * goes stale. The box exists only so an element can hold a direct reference to its own label
 * state; see {@link Graph.elementLabels}.
 */
export type LabelBox = {
  /**
   * The element's labels: an INTERNED {@link ReadOnlySet}, shared by every element with the same labels in the same
   * order (owner ruling Q17, item 3714), so it is a pointer, never a per-element `Set`. `undefined` for a
   * single-label element whose labels nobody has read yet (items 2854/2859); `labelSetOf` resolves it to the interned
   * one-label set on first read. Replaced on a write, never mutated: the set itself throws on `add`/`delete`/`clear`.
   */
  set: ReadOnlySet<string> | undefined;
  /**
   * The element's ONE label when it has exactly one, `undefined` for zero or many (item 2085).
   *
   * **MAINTAINED IN `commitElementLabels` AND NOWHERE ELSE**, which is the only reason this is
   * safe to add: that function's own doc calls it "the single funnel for every label write — the
   * element constructors and the label methods here", and nothing mutates `box.set` in
   * place (checked: the only in-place `Set.add`/`delete` calls on this codebase's label path are
   * `PropertyIndex`'s own buckets). A derived field with more than one writer is how
   * `verticesByLabel` came to disagree with `v.labels`.
   *
   * WHY IT EXISTS. `matchesLabel` is the most-called helper in the hot paths, and `v.labels.has(n)`
   * is a pointer chase — element -> box -> `.set` -> hash bucket. Measured over 200,000 scattered
   * candidates, 200,000 tests either way: **14.52 ns against 7.56** for a compare against this
   * field, a **1.92x** on the test. At 400 candidates the same probe reads 4.73 against 3.89
   * (1.22x) — the saving is a CACHE MISS, so it barely exists cache-resident and is why item 1599,
   * measuring 400 candidates, priced this family as unreachable.
   */
  sole: string | undefined;
};

/** Which element an index covers (see {@link Graph.createIndex}). */
export type IndexTarget = 'vertex' | 'edge';

/**
 * The kind of secondary index (see {@link Graph.createIndex}): `'hash'` is an
 * equality seek over a single key; `'range'` is an ordered seek over a single key
 * for the inequalities. Both engines have both — though here they are one
 * structure (a `PropertyIndex` keeps buckets plus a lazily built ordered view, so
 * either kind serves both seeks), while the native engine keeps them separate and
 * wants whichever it will be asked for.
 *
 * `'interval'` (an RI-tree over an edge `[loKey, hiKey)` temporal pair) and
 * `'type'` (the keyless edge-type index) are native-engine-only and throw here.
 */
export type IndexKind = 'hash' | 'range' | 'interval' | 'type';

/**
 * Resource ceilings (see {@link GraphConfig}). These are ANTI-RUNAWAY bounds, not
 * semantics: a query under the ceiling behaves identically whatever the ceiling
 * is, and tripping one is always a loud `E_RESOURCE_EXHAUSTED` (or `E_SYNTAX`, for
 * the parse-time `operatorChain`), never a truncated result.
 */
export type GraphLimits = {
  /**
   * Max elements `range(start, end [, step])` may materialize. A GQL list is a
   * materialized value in both engines, so this bounds the allocation before the
   * first element is pushed.
   */
  range: number;
  /**
   * The STALL guard (owner ruling Q9, item 3717): max hops a variable-length expansion may take
   * from ONE source vertex. Counted on every path, including a `count(*)` that emits nothing,
   * because a dense cyclic graph can run a count effectively forever with flat memory.
   */
  trailHops: number;
  /**
   * The OOM guard (owner ruling Q9): max rows one variable-length expansion may MATERIALIZE,
   * summed over all its sources. Only paths that hold rows count against it. A
   * non-materializing count holds none.
   */
  trailRows: number;
  /**
   * Max intermediate frontier rows a fixed-length multi-segment scan may
   * materialize. NATIVE-ONLY — the pure-TS engine has no vectorized frontier and
   * ignores this one.
   */
  intermediate: number;
  /**
   * The unified GQL expression-complexity ceiling, applied by the PARSER: it bounds
   * BOTH nesting depth (`((…))`, `NOT`/unary chains) and flat operator-chain length
   * (`a AND b AND …`, `x + y + …`). One knob because the native engine builds a
   * left-nested `Expr` tree that later recursive passes walk, so a long flat chain
   * costs stack depth exactly like nesting; keeping one shared ceiling is what makes
   * the two engines accept/reject the same queries. Defaults to 1024 — set ~2× under
   * the tightest recursive path (the TS parser's own descent faults around ~1900-deep
   * nesting) so the guard always fires as a clean coded error rather than a stack
   * overflow. In the pure-TS engine an over-limit chain is `E_SYNTAX`; in the native
   * engine it is `E_RESOURCE_EXHAUSTED`. Raising it trades safety margin for longer
   * chains and is honored only up to each runtime's recursion ceiling. A `prepare()`
   * call may override it for that statement.
   */
  operatorChain: number;
};

/**
 * Host-configurable settings for one graph — the single place engine knobs live.
 *
 * The point of a config space (rather than a `setX` per knob) is that adding a
 * setting stays additive: no new method, and on the native side no new FFI export
 * and no ABI bump. Sections keep it from becoming a flat pile as it grows.
 *
 * `clock` is host-resident by nature — it is a callback, not a value, so it never
 * crosses the native boundary; the host resolves it once per query into `$__now`.
 */
export type GraphConfig = {
  limits: GraphLimits;
  clock: Clock | null;
  /**
   * Max worker threads the in-engine graph algorithms may use, opt-in multicore.
   * `1` (the default) runs them serially — single-core performance is unchanged and
   * nothing competes with the host. A value > 1 lets the NATIVE engine run
   * betweenness/closeness/PageRank/label-propagation/peer-pressure on a DEDICATED,
   * bounded pool of that many workers (never the global pool, so it will not starve
   * the event loop). Results are byte-identical at any thread count. Ignored by the
   * pure-TS engine and the wasm build (no threads); a per-call `threads` on an
   * algorithm config overrides this default.
   */
  parallelism: number;
};

/**
 * What {@link Graph.configure} accepts: any subset of the settings. Written out
 * rather than a generic deep-partial so each section says exactly what it takes.
 */
export type GraphConfigPatch = {
  limits?: GraphLimitsPatch;
  clock?: Clock | null;
  parallelism?: number;
};

/**
 * What a host may pass for {@link GraphLimits}: any subset, plus `trail`, the pre-Q9 single knob.
 * `trail` is a WRITE-ONLY alias that sets BOTH `trailHops` and `trailRows`; an explicit
 * `trailHops` / `trailRows` alongside it wins, whatever the key order.
 */
export type GraphLimitsPatch = Partial<GraphLimits> & { trail?: number };

/**
 * Expand a limits patch's `trail` alias into `trailHops` + `trailRows`, with the specific keys
 * winning. Shared by both engines' construction paths so the alias means one thing.
 */
export const expandTrailAlias = (limits: GraphLimitsPatch): Partial<GraphLimits> => {
  const { trail, ...rest } = limits;

  if (trail === undefined) {
    return rest;
  }

  // An explicit `trailHops: undefined` must not cancel the alias, so only defined keys win.
  const specific = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));

  return { trailHops: trail, trailRows: trail, ...specific };
};

/**
 * The default settings. Mirrors the Rust `GraphConfig::default()` — both engines
 * must fault on the same inputs, so these are part of the cross-engine contract,
 * not a per-engine tuning choice.
 */
export const DEFAULT_CONFIG: GraphConfig = {
  limits: {
    range: 1_000_000,
    trailHops: 1_000_000,
    trailRows: 1_000_000,
    intermediate: 50_000_000,
    operatorChain: 1_024,
  },
  clock: null,
  parallelism: 1,
};

/**
 * Wire ids for the settings that cross the native boundary, matching the Rust
 * `ConfigId`. Append-only: a new setting takes the next id and needs no ABI bump.
 * Host-only settings (`clock`) have no id — they never cross.
 */
export const CONFIG_IDS: Record<`limits.${keyof GraphLimitsPatch}`, number> = {
  'limits.range': 0,
  // The pre-Q9 knob. Native treats id 1 as the alias: it sets BOTH trail limits.
  'limits.trail': 1,
  'limits.intermediate': 2,
  'limits.operatorChain': 3,
  'limits.trailHops': 7,
  'limits.trailRows': 8,
};

/**
 * Wire id for the non-limit `parallelism` setting (matches Rust `ConfigId::Parallelism`).
 * Like the limit ids, it rides the one keyed FFI setter.
 */
export const PARALLELISM_CONFIG_ID = 5;

/**
 * Wire ids the NATIVE engine has assigned to knobs this engine does not surface. They are listed
 * here for one reason: {@link CONFIG_IDS} is append-only, and "take the next id" is only safe if
 * the reader can see which ids are already gone.
 *
 * ITEM 2527 — the hazard this replaces. The previous note said only that "id 4 is reserved for the
 * native-only `dictMaxDistinct` knob", so a reader looking at ids 0-3 and 5 would take **6** as the
 * next free one. Native has had `ConfigId::LimitsIntermediateCells = 6` since the vectorized
 * frontier landed. A collision would not error: the FFI setter is keyed by id, so a host setting
 * this engine named 6 would silently drive native's `intermediate_cells` instead. The next
 * genuinely free id was **7**; item 3717 (owner ruling Q9) took 7 and 8 for `trailHops` /
 * `trailRows`, so the next free id is **9**.
 *
 *   - 4 — `LimitsDictMaxDistinct` (native dictionary-encoding threshold)
 *   - 6 — `LimitsIntermediateCells` (the width-aware companion to `limits.intermediate`;
 *     pure-TS has no vectorized frontier, so it is native-only)
 */
export const NATIVE_ONLY_CONFIG_IDS: readonly number[] = [4, 6];

/**
 * The spec passed to {@link Graph.createIndex}: which element (`on`), the index
 * `kind`, and the property `keys` (`[k]` for a hash or range index, `[loKey,
 * hiKey]` for an interval index). Required even for the kinds this engine
 * rejects, since every kind it accepts is keyed.
 */
export type IndexSpec = {
  on: IndexTarget;
  kind: IndexKind;
  keys: string[];
};

export type GraphOptions = {
  /**
   * Invoked when a graph-event listener or a `subscribe()` callback throws.
   * Isolation: one failing listener can neither stop the others nor break a
   * deferred `notify()` (which runs from an idle/timeout callback, where an
   * escaping throw would be an unhandled error with no context). Defaults to
   * re-throwing on a microtask — visible to the host's unhandled-error handling
   * without interrupting dispatch. Mirrors the Emitter's `onError`.
   */
  onError?: (error: unknown) => void;

  /**
   * The unified expression-complexity ceiling a GQL query may reach before the
   * parser rejects it — it bounds BOTH nesting depth (`((…))`, `NOT`/unary chains)
   * and flat operator-chain length (`a AND b AND …`, `x + y + …`). The pure-TS
   * engine's operator AST is n-ary, so a flat chain stays shallow here; the native
   * engine builds a left-nested tree that later recursive passes walk, so the same
   * chain costs stack depth there — enforcing one shared ceiling is what keeps the
   * two engines accepting/rejecting the same queries. Defaults to 1024, far beyond
   * any hand- or machine-generated predicate; raise it only if a legitimate
   * generated query needs longer chains, and note that a value above a runtime's
   * recursion ceiling (the TS parser's own descent faults around ~1900-deep nesting;
   * the wasm build around ~3800) is not safely reachable there. Mirrors the native
   * engine's `createEmptyGraph(backend, { maxOperatorChain })`.
   *
   * Shorthand for `limits.operatorChain`; the two are the same setting.
   */
  maxOperatorChain?: number;

  /**
   * Resource ceilings for this graph (see {@link GraphLimits}). Set at
   * construction and fixed for the graph's life — they are host policy, not
   * something a query should be able to move, and pinning them removes any
   * question about what a mid-transaction change would mean.
   */
  limits?: GraphLimitsPatch;

  /**
   * The host {@link Clock} supplying `$__now` for the ISO now-functions. Unlike
   * the limits this one is also settable later via {@link Graph.setClock}: it is
   * a host dependency, not a resource bound, and clearing it with `null` is part
   * of its contract (tests pin and unpin a clock on a live graph).
   */
  clock?: Clock | null;

  /**
   * Max worker threads the graph algorithms may use (opt-in multicore; default `1`
   * = serial). Accepted here so the construction API matches the native engine, but
   * the pure-TS engine has no threads and always runs serially — it stores the value
   * (so `graph.config.parallelism` round-trips) and otherwise ignores it. Multicore
   * runs only on the native build. See {@link GraphConfig.parallelism}.
   */
  parallelism?: number;
};

/**
 * The scalar type a TYPE constraint can require of a property
 * value — every stored non-null value maps to exactly one of these. `list` means
 * "an array" (element types are not constrained); the six temporals match the
 * `LocalDate`/`LocalTime`/`LocalDateTime`/`ZonedTime`/`ZonedDateTime`/`Duration` value
 * classes by their `kind`. The same ten names as native `PropType::from_name` (owner ruling
 * Q5, item 3716: TS had seven and filed a stored time or zoned value under `string`).
 */
export type ScalarTypeName =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'localtime'
  | 'datetime'
  | 'zoned_time'
  | 'zoned_datetime'
  | 'duration'
  | 'list';

/** A declared property type for a constraint: a scalar, or a closed ISO
 *  `RECORD { field :: type, … }` (an exact field set, each field a `TypeSpec`,
 *  so records nest). Mirrors the native `TypeSpec`. */
export type TypeSpec =
  | { kind: 'scalar'; type: ScalarTypeName }
  // Each record field is `[name, type, notNull]`. A field is nullable/optional by
  // default (absent OR null both satisfy it); `NOT NULL` makes it required.
  | { kind: 'record'; fields: ReadonlyArray<readonly [string, TypeSpec, boolean]> }
  // The ISO OPEN record type (`ANY RECORD` / bare `RECORD`): any map, any shape.
  | { kind: 'anyRecord' };

const SCALARS = new Set<ScalarTypeName>([
  'string',
  'number',
  'boolean',
  'date',
  'localtime',
  'datetime',
  'zoned_time',
  'zoned_datetime',
  'duration',
  'list',
]);

/** Lexicographic compare of two field-name strings (the canonical key sort). */
const cmpField = (a: string, b: string): number => {
  if (a < b) {
    return -1;
  }

  return a > b ? 1 : 0;
};

/** Parse a constraint type name: a scalar, or `record { field :: type, … }`
 *  (`:`/`::`, whitespace-tolerant, nesting allowed). `null` if malformed.
 *  Mirrors the native `TypeSpec::parse`. */
/**
 * Parse a constraint type name, also capturing an optional TOP-LEVEL `NOT NULL`
 * (`string NOT NULL`) as `notNull`. A top-level `NOT NULL` makes the property
 * REQUIRED (present + non-null) — the type-surface spelling of a required
 * constraint, mirroring per-field `NOT NULL` inside a record.
 */
export const parseTypeSpecWithNotNull = (
  input: string,
): { spec: TypeSpec; notNull: boolean } | null => {
  let i = 0;
  const s = input;
  const ws = (): void => {
    while (i < s.length && /\s/.test(s[i])) {
      i++;
    }
  };
  const ident = (): string | null => {
    ws();
    const start = i;

    while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) {
      i++;
    }

    return i > start ? s.slice(start, i) : null;
  };
  const eat = (c: string): boolean => {
    ws();

    if (i < s.length && s[i] === c) {
      i++;

      return true;
    }

    return false;
  };
  const eatKw = (word: string): boolean => {
    const save = i;
    const w = ident();

    if (w?.toLowerCase() === word) {
      return true;
    }

    i = save;

    return false;
  };
  const parseType = (): TypeSpec | null => {
    const word = ident();

    if (word === null) {
      return null;
    }

    // ISO `[ANY] RECORD [{…}]`: `any record` / bare `record` → the OPEN type.
    if (word.toLowerCase() === 'any') {
      return eatKw('record') ? { kind: 'anyRecord' } : null;
    }

    if (word.toLowerCase() === 'record') {
      ws();

      if (i >= s.length || s[i] !== '{') {
        return { kind: 'anyRecord' }; // bare `record` → open
      }

      if (!eat('{')) {
        return null;
      }

      const fields: Array<[string, TypeSpec, boolean]> = [];
      ws();

      if (!eat('}')) {
        for (;;) {
          const name = ident();

          if (name === null || !eat(':')) {
            return null;
          }

          eat(':'); // optional second colon
          const ty = parseType();

          if (ty === null) {
            return null;
          }

          // ISO `NOT NULL` → a required (present, non-null) field.
          let notNull = false;

          if (eatKw('not')) {
            if (!eatKw('null')) {
              return null;
            }

            notNull = true;
          }

          // Duplicate field → last wins; keep canonical sorted order.
          const at = fields.findIndex(([k]) => k === name);

          if (at >= 0) {
            fields[at] = [name, ty, notNull];
          } else {
            fields.push([name, ty, notNull]);
          }

          if (eat(',')) {
            continue;
          }

          if (eat('}')) {
            break;
          }

          return null;
        }
      }

      fields.sort((x, y) => cmpField(x[0], y[0]));

      return { kind: 'record', fields };
    }

    return SCALARS.has(word as ScalarTypeName)
      ? { kind: 'scalar', type: word as ScalarTypeName }
      : null;
  };

  const t = parseType();

  if (t === null) {
    return null;
  }

  // Optional TOP-LEVEL `NOT NULL`.
  let notNull = false;

  if (eatKw('not')) {
    if (!eatKw('null')) {
      return null;
    }

    notNull = true;
  }

  ws();

  return i === s.length ? { spec: t, notNull } : null;
};

/** Parse a constraint type name (strict — a trailing `NOT NULL` is rejected; use
 * {@link parseTypeSpecWithNotNull} to accept it). */
export const parseTypeSpec = (input: string): TypeSpec | null => {
  const parsed = parseTypeSpecWithNotNull(input);

  return parsed !== null && !parsed.notNull ? parsed.spec : null;
};

/** The canonical type name for a `TypeSpec` (round-trips through `parseTypeSpec`);
 *  used by the schema dump. */
export const typeSpecName = (spec: TypeSpec): string => {
  if (spec.kind === 'scalar') {
    return spec.type;
  }

  if (spec.kind === 'anyRecord') {
    return 'any record';
  }

  return `record{${spec.fields
    .map(([k, t, notNull]) => `${k}::${typeSpecName(t)}${notNull ? ' NOT NULL' : ''}`)
    .join(',')}}`;
};

/** Does a value satisfy a `TypeSpec`? A null is exempt (REQUIRED is separate); a
 *  scalar constraint exempts a non-scalar (a map — the record path governs those);
 *  a record must match the closed shape exactly. Mirrors native `value_matches`. */
export const valueMatches = (
  v: unknown,
  spec: TypeSpec,
  scalarTypeOf: (x: unknown) => ScalarTypeName | null,
): boolean => {
  if (v === null || v === undefined) {
    return true;
  }

  if (spec.kind === 'scalar') {
    const got = scalarTypeOf(v);

    return got === null || got === spec.type;
  }

  // The OPEN record type — any map value, any shape. A map is a `LenkeRecord` or a
  // bare `{…}` plain object (a class instance like a temporal/element is NOT a map),
  // mirroring both `normalizePropertyValue` and native `matches!(v, Value::Map)`.
  if (spec.kind === 'anyRecord') {
    return (
      isRecord(v) ||
      (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype)
    );
  }

  // Accept the value in any record-like form — the write path checks it BEFORE
  // canonicalizing to a `LenkeRecord`, so a bare `Map` or plain object must match
  // too. Sort entries to align with the (sorted) declared fields.
  let raw: Array<[string, unknown]>;

  if (isRecord(v) || v instanceof Map) {
    raw = [...(v as Map<string, unknown>)];
  } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    raw = Object.entries(v);
  } else {
    return false;
  }

  const present = new Map(raw);
  const declared = new Set(spec.fields.map(([k]) => k));

  // Closed record: any value key that isn't a declared field is a violation.
  for (const k of present.keys()) {
    if (!declared.has(k)) {
      return false;
    }
  }

  // Each field is nullable/optional by default — absent OR null both satisfy it.
  // `NOT NULL` makes the field required (must be present AND non-null).
  return spec.fields.every(([k, ft, notNull]) => {
    if (!present.has(k)) {
      return !notNull;
    }

    const fv = present.get(k);

    if (fv === null || fv === undefined) {
      return !notNull;
    }

    return valueMatches(fv, ft, scalarTypeOf);
  });
};

/**
 * A declared CARDINALITY constraint: every vertex carrying
 * `label` must have `min <= degree <= max` over `edgeType` in `direction`
 * (`out` = the vertex is the edge source, `in` = the target). `max: null` is
 * unbounded. Returned by {@link Graph.cardinalityConstraints} for introspection.
 */
export type CardinalityConstraint = {
  label: string;
  edgeType: string;
  direction: 'out' | 'in';
  min: number;
  max: number | null;
};

/**
 * A declared VALIDATOR (custom constraint): every element carrying
 * `label` — vertex label OR edge type, one namespace — must satisfy the GQL
 * boolean predicate `src`, with the element bound to variable `varName`.
 * SQL-`CHECK` semantics: the element is rejected only when the predicate is a
 * *definite* `false`; a `null`/unknown result PASSES (an absent optional property
 * isn't a violation). The compiled predicate closure is internal — only
 * `@lenke/gql` (which can parse+compile a GQL expression) registers one, via
 * {@link Graph.registerValidator}. Returned by {@link Graph.validators}.
 */
export type ValidatorInfo = {
  label: string;
  varName: string;
  src: string;
};

/** A compiled validator predicate: the element (vertex or edge) → three-valued
 *  result (`true` / `false` / `null` = UNKNOWN). Rejects only on a definite `false`. */
type ValidatorFn = (element: Vertex | Edge) => boolean | null;

/** A registered validator: its bind variable, its GQL source, and the compiled predicate. */
type ValidatorEntry = { varName: string; src: string; fn: ValidatorFn };

/**
 * Introspection shape for a declared graph-level INVARIANT (a cross-write
 * assertion). The compiled query closure is internal — only `@lenke/gql` (which
 * can parse+compile a GQL query) registers one, via
 * {@link Graph.registerInvariant}. Returned by {@link Graph.invariants}.
 */
export type InvariantInfo = {
  name: string;
  src: string;
};

/**
 * A compiled graph-level INVARIANT: a whole-graph GQL query → its result rows.
 * The invariant is VIOLATED iff any returned cell is boolean `false`; everything
 * else (`true`, `null`, a non-boolean value, an empty result) HOLDS. Runs once,
 * against the fully-staged graph, at a write transaction's commit.
 */
type InvariantFn = (graph: Graph) => ReadonlyArray<Record<string, unknown>>;

/** A registered invariant: its GQL query source (for messaging/introspection)
 *  and the compiled query closure. */
type InvariantEntry = { src: string; fn: InvariantFn };

/**
 * Where a buffered transaction event stashes its reactive tokens, captured while
 * the element is still live (see {@link Graph.emit}); `markMutated` reads them at
 * commit-time dispatch instead of re-deriving from a possibly-evicted element.
 */
const TX_TOKENS = Symbol('lenke.txTokens');

/**
 * A Property-Label graph.
 *
 * Vertices and Edges are concrete (non-generic) classes. Property types are
 * `Record<string, unknown>` at this layer; cast at the application boundary
 * if you need typed access (`vertex.properties as Person`), or wrap the
 * graph with a schema-aware layer.
 */
/** Max wall-clock a {@link Graph.copy} run holds the thread before yielding (ms).
 *  Time-based, not element-count-based, so the loop is released at a bounded
 *  interval regardless of how heavy each element is. */
const COPY_YIELD_MS = 5;

/** Release the event loop so a large {@link Graph.copy} doesn't block it. A
 *  `setTimeout(0)` macrotask — the honest yield: it lets pending timers and I/O
 *  run before the copy resumes. NOT `await Promise.resolve()`, which is a
 *  microtask: a self-replenishing microtask loop never reaches the macrotask
 *  phase, so it looks async but starves timers/I/O entirely (measured: 0 turns for
 *  a concurrent timer, vs a fair ~1 per yield here). */
const yieldToLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** Deep-copy a `label → Set<key>` constraint map (used by {@link Graph.clone} /
 *  {@link Graph.copy}). */
const copySetMap = (src: ReadonlyMap<string, Set<string>>, dst: Map<string, Set<string>>): void => {
  for (const [k, v] of src) {
    dst.set(k, new Set(v));
  }
};

/** Deep-copy a `label → Map<key, type>` constraint map. */
const copyTypeMap = (
  src: ReadonlyMap<string, Map<string, ScalarTypeName>>,
  dst: Map<string, Map<string, ScalarTypeName>>,
): void => {
  for (const [k, v] of src) {
    dst.set(k, new Map(v));
  }
};

// Bring a property index to exactly the `want` set of indexed keys against `elems`:
// drop any indexed key not wanted (created inside a rolled-back transaction), and
// (re)build any wanted key that is missing (dropped inside it), from the restored data.
const reconcilePropertyIndex = <E extends { properties: Record<string, unknown> }>(
  index: PropertyIndex<E>,
  want: Set<string>,
  elems: Iterable<E>,
): void => {
  for (const key of index.indexedKeys()) {
    if (!want.has(key)) {
      index.dropIndex(key);
    }
  }

  for (const key of want) {
    if (!index.indexedKeys().includes(key)) {
      index.createIndex(key);

      for (const el of elems) {
        index.addForKey(el, key, el.properties[key]);
      }
    }
  }
};

export class Graph {
  verticesById: Map<string, Vertex>;
  verticesByLabel: Map<string, Set<Vertex>>;

  edgesById: Map<string, Edge>;
  /**
   * How many edges carry more than one type.
   *
   * The label indexes bucket an edge under EVERY type it carries, so summing
   * bucket sizes over several types counts a multi-type edge once per bucket.
   * When this is `0` that can't happen, and a count shortcut may take the O(1)
   * sum instead of walking and deduping.
   *
   * NO NATIVE COUNTERPART was found for this at item 614 — nothing in the crate
   * makes a multi-type-edge emptiness check to arm a count fast path, so this is a
   * TS-side guard, not a mirrored one. (`extra_etypes` xref:gone.)
   *
   * Maintained at the four edge-level mutation points (add/remove an edge,
   * add/remove one of its types) rather than inside the per-type index helper,
   * which runs once per type and could not see the transition.
   */
  multiTypeEdgeCount = 0;

  /**
   * How many edges have the SAME vertex at both ends.
   *
   * Like `multiTypeEdgeCount` this exists for a planner decision, not for users: an UNDIRECTED
   * hop aggregate can be served as two directed walks (out, then in), which is sound only when
   * no edge appears in both — a self-loop sits in `edgesFromByLabel` AND `edgesToByLabel` and
   * would be folded twice, where `expand` yields it once. Both engines answer 1 for
   * `MATCH (:A)-[:E]-(x) RETURN count(*)` over a self-loop, so counting it twice is a WRONG
   * ANSWER, not a style choice (audit item 478).
   *
   * Zero on an ordinary graph, so the common case pays one comparison per call and nothing per
   * edge. Maintained at the two edge-level mutation points, since an edge's endpoints never
   * change after construction.
   */
  selfLoopCount = 0;

  /**
   * Self-loops per edge TYPE — the same tally as `selfLoopCount`, split by label.
   *
   * An UNDIRECTED hop count over vacuous endpoints is `2 * |edges of type T| - loops(T)`: every
   * edge is met from both ends, except a loop, which `expand` yields once. Without the per-type
   * split the O(1) count could only run on a graph with NO loops at all — and the ordinary
   * fixture has 50 (audit item 482).
   *
   * Absent means zero; the entry is deleted when it returns to zero, so an ordinary graph keeps
   * an empty map.
   */
  selfLoopsByLabel: Map<string, number> = new Map();

  edgesByLabel: Map<string, Set<Edge>>;
  edgesFromByLabel: Map<string, Map<string, Set<Edge>>>;
  edgesToByLabel: Map<string, Map<string, Set<Edge>>>;

  /**
   * Per-element label state, held in a BOX rather than as the `Set` itself — the same
   * indirection {@link Graph.elementProperties} carries, for the same reason.
   *
   * An element caches its own box, so `v.labels` is a field load instead of a STRING-KEYED
   * `Map.get` into a map with one entry per element. Measured over 200,000 vertices with
   * 1,000,000 edges resident, testing one label on each — 18.84ms through the map against
   * 2.71ms off a cached reference, with the lookup alone accounting for 12.71ms of it
   * (audit item 162). That is the cost this getter's own rejected-lever note had already
   * named and left unexploited.
   *
   * Every write goes through {@link Graph.commitElementLabels}, which REPLACES `box.set`
   * rather than the map entry. Replacing the set (not mutating it) is load-bearing: a caller
   * that held an earlier `v.labels` keeps seeing the labels as of when it took the reference,
   * which is what replacing the map entry did before.
   */
  elementLabels: Map<string, LabelBox>;
  /**
   * Per-element property state, held in a BOX rather than as the bag itself.
   *
   * The indirection buys the read path everything: an element caches its own box, so
   * `v.properties` is a field load plus one property read instead of a STRING-KEYED `Map.get`
   * into a map with one entry per element. Measured over 200,000 vertices with 1,000,000 edges
   * resident, reading one property from each — 16.17ms through the map against 0.23ms off a
   * dense reference, with the `Map.get` alone accounting for 11.76ms of it (audit item 161).
   * That lookup is what made three Gremlin rows profile as 73-80% "property-bag reads".
   *
   * A box and not a cached bag, because two attached `Vertex`/`Edge` INSTANCES can share one id
   * (`new Vertex({ id, graph })` outside `addVertex` does it, as `Graph.test.ts` itself does) —
   * caching the bag would let one go stale after the other wrote. Both instances take the same
   * box from this map, and a write replaces `box.bag`, so there is still exactly ONE source of
   * truth per id.
   */
  /**
   * KEYED BY THE BARE ID AND SHARED BETWEEN VERTICES AND EDGES, which is the one place the
   * "exactly ONE source of truth per id" invariant above does not hold: vertex ids and edge ids are
   * INDEPENDENT spaces (`verticesById` / `edgesById`), so an edge reusing a vertex's id silently
   * replaces that vertex's box. Same for {@link Graph.elementLabels}. A documented limitation, not
   * a bug — see {@link Graph.addEdge} for the contract and item 1588 for the decision.
   */
  elementProperties: Map<string, PropBox>;

  /** Opt-in secondary indexes over property values (see {@link PropertyIndex}). */
  vertexPropertyIndex: PropertyIndex<Vertex>;
  edgePropertyIndex: PropertyIndex<Edge>;

  private readonly listeners: Set<() => unknown>;

  // Single error sink for graph-event listeners and `subscribe()` callbacks —
  // see {@link GraphOptions.onError}.
  private readonly onError: (error: unknown) => void;

  // A `requestIdleCallback` handle (number) in the browser, or a `setTimeout`
  // handle in Node — the pending debounced subscriber notification, if any.
  private notifyHandle: ReturnType<typeof setTimeout> | number | undefined;

  // Reactive change tracking (mirrors the Rust core, for useSyncExternalStore):
  // `mutationVersion` is an O(1) "did anything change?" signal; `tokenEpochs`
  // are per-token (label / edge-type / property-key) counters for *selective*
  // invalidation — a selector that depends only on `name` recomputes only when
  // `epoch('name')` moved, not on every mutation. Both advance on the same
  // deferred, veto-checked step, so a vetoed mutation bumps nothing.
  private mutationVersion: number;
  private readonly tokenEpochs: Map<string, number>;

  emitter: Emitter<keyof GraphEvents, GraphEvents>;

  // Transaction state. `txDepth > 0` means an open transaction: writes still
  // apply eagerly to the live store (so reads inside see their own writes), but
  // each mutation records an inverse op in `txUndo`, emitted events buffer in
  // `txEvents` (dispatched together on commit, discarded on rollback), and the
  // built-in constraint checks defer to commit — the touched vertex ids collect
  // in `txTouched`. `applyingUndo` is true only while a rollback replays inverse
  // ops, which must neither re-record undo nor re-run constraint checks.
  private txDepth = 0;
  private txUndo: Array<() => void> = [];
  // The declarative schema captured the first time a schema op (createIndex / a
  // constraint / validator / invariant) runs inside a transaction, restored if the
  // transaction rolls back so the schema op reverts with the rest of it. Holds a throwaway
  // graph carrying the pre-op registries (via `#copyRegistriesInto`) plus the indexed-key
  // sets. `null` until a schema op runs in an open transaction — a data-only transaction
  // never allocates it. Mirrors the native engine's `tx_schema` snapshot.
  #txSchema: { registries: Graph; vIdx: Set<string>; eIdx: Set<string> } | null = null;
  // Savepoint marks — one per open frame: the `txUndo` / `txEvents` lengths when
  // that frame opened. An INNER frame's rollback replays only the ops recorded
  // since its own mark and hands control back to the enclosing frame, instead of
  // tearing the whole transaction down. Without this, a statement that faults
  // inside a caller's transaction (a "skip the bad rows" loop swallowing the
  // error) rolled back the caller's earlier writes, left the depth at 0 so every
  // later write escaped the transaction, and made the caller's own commit throw
  // "commit called with no open transaction". The native engine keeps the frame.
  private txMarks: Array<{ undo: number; events: number; tokens: number; skipped: number }> = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private txEvents: Array<EmitterEvent<any, any>> = [];
  // The reactive tokens of every buffered event, FLAT. They used to be an array hung off each
  // event under a symbol key, which cost one array allocation and one hidden-class transition per
  // buffered write — 133.5 bytes a write, the largest part of what a transaction retains (audit
  // item 316). Nothing needs them grouped by event: the drain bumps each occurrence once, in any
  // order. A nested frame's rollback truncates this to its savepoint mark alongside `txEvents`.
  private txTokens: string[] = [];
  /**
   * Mutation events the open transaction did NOT buffer because no host listener would have received them
   * (owner ruling 2026-12-13, Q13). Each still counts as one committed write for `version`, which `markMutated` would
   * have counted at commit; `absorbTokens` adds them. Truncated to a savepoint's mark like the buffers beside it.
   */
  private txSkipped = 0;
  /** Hands a committed transaction's flat token buffer, and its unbuffered write count, to the deferred reactive drain. */
  private readonly absorbTokens: (tokens: readonly string[], unbufferedWrites: number) => void;
  /** The sixteen mutation event types, each carrying exactly the two internal listeners (`markMutated`, `onMutate`). */
  private readonly mutationEventTypes: ReadonlySet<string>;
  private txTouched = new Set<string>();
  // Edge analogue of `txTouched`: edge ids whose built-in edge constraints must be
  // re-checked at commit (deferred for edge writes).
  private txTouchedEdges = new Set<string>();
  private applyingUndo = false;
  // Access mode of the active explicit transaction opened by ISO GQL
  // `START TRANSACTION READ ONLY` (see @lenke/gql's executor). Set true by that
  // statement, cleared on commit/rollback. Only the GQL statement executor reads
  // it — the core mutators are access-mode agnostic; a read-only write is rejected
  // one level up, at the statement boundary, before any mutation applies.
  private txReadOnly = false;

  /**
   * Wire (or clear, with `null`) the host {@link Clock} that supplies `$__now`
   * for the ISO now-functions. `@lenke/gql`'s `query`/`gql` call it once per
   * query — and only when that query didn't pass an explicit `$__now`, so an
   * explicit value still wins (deterministic for tests). The engine never reads
   * a clock itself; this is the host opting into wall time. Returns `this` for
   * chaining: `new Graph().setClock(() => LocalDateTime.fromJSDate(new Date()))`.
   */
  setClock(clock: Clock | null): this {
    return this.applyConfig({ clock });
  }

  /** The wired host {@link Clock}, or null. Read by the GQL query entries. */
  get clock(): Clock | null {
    return this.settings.clock;
  }

  /** The operator-chain ceiling — `config.limits.operatorChain`, which the
   *  construction-time {@link GraphOptions.maxOperatorChain} writes. */
  get maxOperatorChain(): number {
    return this.settings.limits.operatorChain;
  }

  // This graph's settings, wired via `configure`. Held on the host (not in the
  // engine) for the same reason as everything else here: the engine stays a pure
  // function of its inputs, and the host owns the policy.
  private settings: GraphConfig = { ...DEFAULT_CONFIG, limits: { ...DEFAULT_CONFIG.limits } };

  /**
   * Apply a settings patch. PRIVATE: the limits are constructor-only (see
   * {@link GraphOptions.limits}) — they are host policy, fixed for the graph's
   * life — so the only public way in is construction, plus {@link Graph.setClock}
   * for the one setting that is a host dependency rather than a resource bound.
   *
   * Every limit must be a positive integer; zero or negative would fail every
   * query, which is never the intent.
   */
  private applyConfig(config: GraphConfigPatch): this {
    for (const [name, value] of Object.entries(expandTrailAlias(config.limits ?? {})) as [
      keyof GraphLimits,
      number | undefined,
    ][]) {
      if (value === undefined) {
        continue;
      }

      if (!Number.isInteger(value) || value <= 0) {
        throw new LenkeError(`limits.${name} must be a positive integer, got ${value}`, {
          code: ErrorCode.InvalidValue,
        });
      }

      this.settings = {
        ...this.settings,
        limits: { ...this.settings.limits, [name]: value },
      };
    }

    if ('clock' in config) {
      this.settings = { ...this.settings, clock: config.clock ?? null };
    }

    if (config.parallelism !== undefined) {
      if (!Number.isInteger(config.parallelism) || config.parallelism < 1) {
        throw new LenkeError(`parallelism must be a positive integer, got ${config.parallelism}`, {
          code: ErrorCode.InvalidValue,
        });
      }

      // Stored for API symmetry + round-trip; the pure-TS engine runs serially.
      this.settings = { ...this.settings, parallelism: config.parallelism };
    }

    return this;
  }

  /** This graph's settings. The query engine reads its guards from here. */
  get config(): GraphConfig {
    return this.settings;
  }

  /** Shorthand for `config.limits` — what every guard site actually reads. */
  get limits(): GraphLimits {
    return this.settings.limits;
  }

  constructor(options: GraphOptions = {}) {
    this.verticesById = new Map();
    this.edgesById = new Map();
    this.verticesByLabel = new Map();
    this.edgesFromByLabel = new Map();
    this.edgesToByLabel = new Map();
    this.edgesByLabel = new Map();

    this.elementLabels = new Map();
    this.elementProperties = new Map();

    this.vertexPropertyIndex = new PropertyIndex();
    this.edgePropertyIndex = new PropertyIndex();

    // Settings are applied once, here: `maxOperatorChain` is the shorthand, so a
    // `limits.operatorChain` alongside it wins.
    this.applyConfig({
      limits: {
        ...(options.maxOperatorChain === undefined
          ? {}
          : { operatorChain: options.maxOperatorChain }),
        ...options.limits,
      },
      ...('clock' in options ? { clock: options.clock ?? null } : {}),
      ...(options.parallelism === undefined ? {} : { parallelism: options.parallelism }),
    });

    this.mutationVersion = 0;
    this.tokenEpochs = new Map();
    // Default: surface a listener error on a microtask — visible to the host's
    // unhandled-error handling, but it never breaks dispatch or a deferred notify.
    this.onError =
      options.onError ??
      ((error: unknown) => {
        queueMicrotask(() => {
          throw error;
        });
      });
    this.emitter = new Emitter({ enabled: true, onError: (error) => this.onError(error) });

    this.listeners = new Set();

    this.notifyHandle = undefined;

    // Coalesce subscriber notifications: many mutations in a tick collapse into
    // one deferred `notify()`. Idle-scheduled in the browser, a 1ms timer in Node.
    const scheduleNotify = () => {
      // Nothing subscribed means nothing to notify, so there is nothing to schedule. Without
      // this, every write queued a `clearTimeout` + `setTimeout` pair that `notify` would then
      // run against an empty listener set (audit item 171).
      //
      // It is a deferred cost, which is why it hid: the hook runs in a microtask, so a tight
      // write loop never drains it inside its own timing window. Ingesting 1,000,000 edges, the
      // drain after the loop was 256.3ms and is now 31.8ms — 8x — taking the loop-plus-drain
      // total from 2997.9ms to 2684.4ms.
      //
      // SAFE because `subscribe` does not notify on subscribe and `notify` reads the listener
      // set as it is when the timer fires: a listener that subscribes AFTER a write reads its
      // first snapshot then, so a notification about a change it already sees is not owed to
      // it. The reactive counters (`version`, `epoch`) still advance on every write, because
      // both are public and a caller may poll them without ever subscribing.
      if (this.listeners.size === 0) {
        return;
      }

      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        window.cancelIdleCallback(this.notifyHandle as number);
        this.notifyHandle = window.requestIdleCallback(this.notify);
      } else {
        globalThis.clearTimeout(this.notifyHandle);
        // Store the handle so the next mutation's clearTimeout above actually
        // cancels this one — otherwise every mutation leaks a fresh timer and
        // the debounce never coalesces.
        this.notifyHandle = globalThis.setTimeout(this.notify, 1);
      }
    };

    // One microtask per BURST of writes, not one per write. `markMutated` only has to run
    // synchronously far enough to read the tokens off a still-live element; the counter work
    // itself is already deferred, so a thousand writes in a tick can share one drain. The
    // pending tokens accumulate in insertion order with duplicates kept, so every write bumps
    // every one of its tokens exactly as a per-write microtask did — `tokenEpochs` and
    // `mutationVersion` land on the same numbers, one microtask boundary later at the latest.
    //
    // This is audit item 171's short-circuit one level up: that one stopped a write with no
    // subscribers from scheduling a timer, this one stops a write from allocating a closure and
    // enqueueing a microtask of its own.
    let pendingTokens: string[] = [];
    let pendingWrites = 0;
    let drainQueued = false;

    const drainMutations = () => {
      drainQueued = false;
      // Advance the reactive counters (deferred so a burst of mutations
      // coalesces into one React notify). A mutation event always means a
      // committed write — events are observation-only, nothing vetoes.
      this.mutationVersion += pendingWrites;
      pendingWrites = 0;

      for (const token of pendingTokens) {
        this.tokenEpochs.set(token, (this.tokenEpochs.get(token) ?? 0) + 1);
      }

      // Hand back the array rather than clearing it: a burst that grew it to a million entries
      // should not keep that capacity alive until the next one.
      pendingTokens = [];

      scheduleNotify();
    };

    const markMutated = (event: GraphEvent) => {
      // Capture the touched tokens NOW, synchronously, while the element is
      // still attached — a removal nulls the element's graph ref before the
      // deferred step below runs, so reading labels/keys there would throw. A
      // buffered transaction event already captured them at buffer time (the
      // element is evicted by the time it dispatches at commit), so prefer those.
      pendingWrites += 1;

      // A buffered transaction event carries only a MARKER, because its tokens went into the
      // transaction's flat `txTokens` at buffer time — read then, while the element was still
      // live, since a removal nulls the element's graph ref before commit dispatches the event
      // and its `labels` getter would throw here. `commitTransaction` hands that buffer over
      // once, after the flush.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if ((event as any)[TX_TOKENS] === undefined) {
        // Straight into the pending array: this path runs once per write and only ever iterated
        // what `tokensOf` handed back, so the intermediate arrays were pure garbage.
        this.pushTokens(event, pendingTokens);
      }

      if (!drainQueued) {
        drainQueued = true;
        queueMicrotask(drainMutations);
      }
    };

    // `pendingTokens` is local to this constructor, so commit reaches it through here.
    this.absorbTokens = (tokens: readonly string[], unbufferedWrites: number) => {
      for (const token of tokens) {
        pendingTokens.push(token);
      }

      pendingWrites += unbufferedWrites;

      if (!drainQueued) {
        drainQueued = true;
        queueMicrotask(drainMutations);
      }
    };

    const graphMutationEvents: GraphEventType[] = [
      '@graph/VertexAdded',
      '@graph/VertexRemoved',
      '@graph/EdgeAdded',
      '@graph/EdgeRemoved',
      '@graph/LabelAddedToVertex',
      '@graph/LabelRemovedFromVertex',
      '@graph/LabelAddedToEdge',
      '@graph/LabelRemovedFromEdge',
      '@graph/VertexPropertyChanged',
      '@graph/VertexPropertiesChanged',
      '@graph/VertexPropertyRemoved',
      '@graph/VertexPropertiesRemoved',
      '@graph/EdgePropertyChanged',
      '@graph/EdgePropertiesChanged',
      '@graph/EdgePropertyRemoved',
      '@graph/EdgePropertiesRemoved',
    ];

    const onMutate = (event: GraphEventType) => {
      // `@graph/mutate` is a re-emission of an event that has ALREADY been dispatched: it exists
      // so a caller can subscribe once instead of sixteen times. With nobody subscribed to it,
      // the wrapper event and its `{ original }` payload are two allocations, a `Graph.emit`
      // call and a second `Emitter.emit` over an empty listener set, all per write, to reach
      // nothing observable.
      //
      // Deciding that from the CURRENT subscriber list is sound because `onMutate` only ever runs
      // while dispatching, never while buffering: inside a transaction the mutation event is held
      // in `txEvents` (only when a host listener would receive it, Q13) and no listener is called at all, and `commitTransaction` zeroes `txDepth`
      // BEFORE it flushes them. So a listener attached mid-transaction is already subscribed by
      // the time this runs, and there is no window in which the event is built for a subscriber
      // list that is not the one receiving it. (A `txDepth === 0` condition here was written
      // first, for a window that does not exist — its mutant survived, which is what showed the
      // condition to be unreachable and its justification false.)
      if (!this.emitter.hasListeners('@graph/mutate')) {
        return;
      }

      this.emit(new EmitterEvent('@graph/mutate', { original: event }));
    };

    // ITEM 862 — A `hasListeners` GUARD ON THE PROPERTY MUTATORS IS DEAD CODE, AND THIS LOOP IS
    // WHY. The eight property events (`Vertex`/`Edge` x `Property`/`Properties` x
    // `Changed`/`Removed`) each build an `EmitterEvent` unconditionally, which ablates to 45 of a
    // 99 ns 4-key `setProperty` — the largest single term, so guarding the construction on
    // `emitter.hasListeners(type)` looks like the obvious win. It cannot fire: every one of those
    // eight types is in `graphMutationEvents`, and this loop subscribes TWO listeners to each of
    // them for the lifetime of the graph. `hasListeners` is therefore ALWAYS TRUE for exactly the
    // types a guard would want to skip. No measurement was needed or taken.
    //
    // What the ablation does establish is where the 45 ns sits, min of three order-alternated
    // rounds at k=4, against a 19% noise floor measured on three runs of one identical arm:
    //
    //     full 100 ns/write    build-but-do-not-emit 68    neither 55
    //     => allocation 13 ns (inside the noise), DISPATCH 32 ns (2.5x it, and robust)
    //
    // So the cost is not an unobserved allocation; it is real dispatch to two internal listeners
    // that are always present. A lever here has to make THIS path cheaper — one merged listener
    // rather than two try/catch frames per emit, or calling the bookkeeping inline and leaving the
    // snapshot empty when no host listener is subscribed. Guarding the construction is not it.
    //
    // (The ablation's `build` arm was silently DROPPED by the bundler on the first attempt: a
    // module-level `let` that is never read is a dead store. It had to escape via `globalThis` to
    // survive, and dist had to be grepped to confirm all three arms were present — otherwise
    // `build` would have measured as `none` and reported the allocation as free.)
    // ITEM 863 — MERGING THESE TWO LISTENERS INTO ONE BUYS NOTHING, measured. Item 862 left that
    // as the recommended next lever: two frames per emit means two loop iterations and two
    // try/catch frames, so halving them looked free money. Priced it the cheap way instead of
    // building it — registered a THIRD, no-op listener on the same sixteen types and read the
    // marginal cost of one frame, min of three order-alternated rounds at k=4:
    //
    //     base (2 listeners) 109.5 ns/write     plus1 (3 listeners) 108.0
    //
    // One extra frame is indistinguishable from zero, and the three-listener arm came out nominally
    // FASTER. `snapshotFor` is cached (the listener set never changes after construction), so a
    // frame is an array step, a try/catch entry and a call — all of which V8 does for free here.
    // The 32 ns of item 862's dispatch is therefore the frame BODIES, not the plumbing around them,
    // and no restructuring of the registration can reach it. Do not re-attempt the merge.
    //
    // This arm is trustworthy precisely because its gate is HERE, in the constructor, outside the
    // measured loop. The companion attempt to decompose the bodies (`markMutated`'s absent-symbol
    // `TX_TOKENS` read vs `pushTokens`) put its gate INSIDE the loop and is invalid for it: each
    // arm then pays a different number of per-write string comparisons, and the ladder came back
    // non-monotone in its own superset relation — `notx` does strictly less work than `base` and
    // measured SLOWER in 6 of 6 rounds, across two different harnesses. Pricing those bodies needs
    // one BINARY per arm, not one env var.
    this.mutationEventTypes = new Set(graphMutationEvents);
    graphMutationEvents.forEach((type) => {
      // The same listener is registered against many event types; we erase
      // the per-event listener type here.
      this.on(type, markMutated);
      this.on(type, onMutate as never);
    });
  }

  /**
   * The graph's vertices, as a re-iterable view over `verticesById` (insertion
   * order). Not a stored `Set` — membership/identity lives in `verticesById`,
   * so iterating here costs nothing extra and inserts pay no second structure.
   */
  get vertices(): Iterable<Vertex> {
    return { [Symbol.iterator]: () => this.verticesById.values() };
  }

  /** The graph's edges, as a re-iterable view over `edgesById` (insertion order). */
  get edges(): Iterable<Edge> {
    return { [Symbol.iterator]: () => this.edgesById.values() };
  }

  /**
   * Total element count — vertices **plus** edges — as a quick "how big is
   * this?" scalar. For the per-type counts use {@link vertexCount} /
   * {@link edgeCount}; for the per-label breakdown use {@link stats}.
   */
  get size(): number {
    return this.verticesById.size + this.edgesById.size;
  }

  get vertexCount(): number {
    return this.verticesById.size;
  }

  get stats(): Record<'vertices' | 'edges', Record<string, number>> {
    return {
      vertices: Object.fromEntries(
        Array.from(this.verticesByLabel.entries()).map(([key, value]) => [key, value.size]),
      ),
      edges: Object.fromEntries(
        Array.from(this.edgesByLabel.entries()).map(([key, value]) => [key, value.size]),
      ),
    };
  }

  get edgeCount(): number {
    return this.edgesById.size;
  }

  /**
   * A monotonic counter bumped whenever the graph's TOPOLOGY changes — a vertex or an edge added or
   * removed. Advances SYNCHRONOUSLY, which is the whole reason it exists.
   *
   * `version` AND `epoch(name)` CANNOT SERVE THIS PURPOSE, and item 1571 declined a cache over
   * exactly that: both are deferred, reading 0 through three mutations and moving only after a task
   * drain, so a cache keyed on either hands a STALE result to the ordinary
   * `g.addEdge(...); query(g, …)` shape. `vertexCount`/`edgeCount` advance eagerly but cannot serve
   * either — a delete plus an add leaves both unchanged while the topology differs.
   *
   * TOPOLOGY, NOT MUTATION. A property write does NOT bump this, nor does a VERTEX label
   * write, deliberately: a consumer caching an adjacency structure is not invalidated by either,
   * and bumping would throw away work on every `SET`. Anything keyed on this must therefore depend
   * on the vertex set, the edges, and the edges' TYPES only. (The vertex set is in scope because a
   * CSR numbers vertices by iteration order, so an add or remove shifts every index.)
   *
   * AN **EDGE** LABEL WRITE DOES BUMP IT, AND THAT IS NOT AN INCONSISTENCY WITH THE LINE
   * ABOVE. The adjacency boxes (`Vertex.adjFrom`/`adjTo`, i.e. `edgesFromByLabel`) are keyed BY
   * EDGE TYPE, so `addLabelToEdge` moves an edge between buckets through
   * `indexEdgeLabel`/`deIndexEdgeLabel` without going anywhere near `insertEdge`. Every consumer of
   * this signal reads a TYPE-FILTERED adjacency, so to such a consumer that re-bucketing is a
   * topology change in every sense that matters, and omitting it would make a type-filtered cache
   * serve a stale answer after `SET`-style label surgery. A vertex label write touches
   * `verticesByLabel`, which no adjacency structure is derived from, so it stays out.
   *
   * IT IS FOR INVALIDATION, SO IT ONLY HAS TO BE CONSERVATIVE, NOT EXACT. A rollback replays the
   * transaction's inverse operations through these same public mutators, so it bumps this too and a
   * cache correctly rebuilds; over-invalidating costs a rebuild, where under-invalidating would
   * serve a wrong answer. Never compare two values for ordering or subtract them — the only sound
   * question is "is this the same number I saw before?".
   */
  public topologyVersion = 0;

  /**
   * HOW MANY TIMES THE VERTEX SET ITSELF CHANGED — the NARROWER sibling of
   * `topologyVersion`, and it exists because most of a CSR does not depend on the edges.
   *
   * `topologyVersion` bumps at six sites: a vertex add and remove, an edge add and remove, and the
   * two edge-LABEL re-bucketing sites. Only the first two can change a structure derived from
   * `verticesById` — and a CSR's `order` array (`[...verticesById.values()]`) and its
   * vertex-to-index `Map` are exactly that. Item 2435 priced them at 3.49 ms and 12.38 ms against a
   * 22.70 ms `off`/`nbr` fill over 200,000 vertices, so **41% of a rebuild is invariant under an
   * edge write** and was being discarded on every one.
   *
   * SO A CONSUMER KEYS THE VERTEX-INDEXING HALF ON THIS AND THE EDGE HALF ON `topologyVersion`.
   * While this number is unchanged, `[...verticesById.values()]` is element-for-element what a fresh
   * copy would produce — `Map` iteration is insertion order, so reuse here is BYTE-IDENTICAL by
   * construction rather than within a tolerance. That is a stronger guarantee than most caches get
   * and it is the whole reason this split is safe.
   *
   * A VERTEX LABEL OR PROPERTY WRITE DOES NOT BUMP IT, for the same reason it does not bump
   * `topologyVersion`: neither changes which vertices exist or the order they iterate in.
   *
   * Same contract as its sibling otherwise: SYNCHRONOUS (unlike `version` and `epoch`, which are
   * deferred to a drain), conservative rather than exact, and the only sound question is "is this
   * the same number I saw before?" — never compare two values for ordering or subtract them.
   */
  public vertexVersion = 0;

  public subscribe = (callback: () => unknown): (() => void) => {
    this.listeners.add(callback);

    return () => {
      this.listeners.delete(callback);
    };
  };

  /**
   * Monotonic mutation counter — an O(1) "did anything change?" signal for
   * `useSyncExternalStore`-style snapshots. Advances on the same deferred,
   * veto-checked step as snapshot-staleness (so it reflects committed changes
   * by the time subscribers are notified).
   */
  get version(): number {
    return this.mutationVersion;
  }

  /**
   * The change epoch for a single token — a label, edge-type, or property-key
   * name (0 if never touched). A selector that depends only on specific tokens
   * can fingerprint `deps.map(epoch)` and recompute *only* when one of them
   * moved, instead of on every mutation.
   */
  public epoch = (name: string): number => this.tokenEpochs.get(name) ?? 0;

  /**
   * The tokens (label / edge-type / property-key names) a mutation event
   * touched — used to bump the right epochs. A topology change (add/remove an
   * element) touches that element's labels *and* property keys; a property
   * write touches just the key; a label change touches just the label. This
   * mirrors the Rust core's epoch rule, so `epoch('Person')` moves iff Person
   * membership changed and `epoch('age')` iff some age value changed.
   */
  private tokensOf(event: GraphEvent): string[] {
    const out: string[] = [];

    this.pushTokens(event, out);

    return out;
  }

  /**
   * `tokensOf` into a caller's array. The topology case used to cost THREE allocations for one
   * write — `[...labels]`, `Object.keys(properties)`, then `[...labels, ...keys]` to join them —
   * and the caller that matters runs once per write and only iterates the result, so it never
   * needed an array of its own. `tokensOf` keeps its signature for the one caller that does
   * (`Graph.emit` stores the array on a buffered transaction event).
   */
  /**
   * An event value's labels, read through the element's BOX while it has one, so a lazy single-label edge's `Set` is
   * not built just to emit its tokens (item 2854: this read materialized every edge's `Set` on insert). Without a box
   * (a removal that ran after the box went, or a non-element value) the getter answers exactly as before.
   */
  private eventLabelsOf(value: Record<string, unknown> | undefined): Iterable<string> {
    const box =
      value instanceof Edge || value instanceof Vertex
        ? this.elementLabels.get(value.id)
        : undefined;

    if (box !== undefined) {
      return box.set ?? (box.sole === undefined ? [] : [box.sole]);
    }

    return (value?.labels as Iterable<string> | undefined) ?? [];
  }

  private pushTokens(event: GraphEvent, out: string[]): void {
    const value = event.value as Record<string, any>;

    switch (event.type) {
      case '@graph/VertexAdded':
      case '@graph/VertexRemoved':
      case '@graph/EdgeAdded':
      case '@graph/EdgeRemoved': {
        for (const label of this.eventLabelsOf(value)) {
          out.push(label);
        }

        // Through the element's memoized key list, not `Object.keys` (item 336): an add and the
        // matching remove each need the same list, and on a wide bag enumerating it twice is
        // the dominant cost of both.
        const keys = (value as Vertex | Edge | undefined)?.propertyKeys;

        if (keys) {
          for (const key of keys) {
            out.push(key);
          }
        }

        return;
      }
      case '@graph/LabelAddedToVertex':
      case '@graph/LabelRemovedFromVertex':
      case '@graph/LabelAddedToEdge':
      case '@graph/LabelRemovedFromEdge': {
        if (value?.label) {
          out.push(value.label as string);
        }

        return;
      }
      case '@graph/VertexPropertyChanged':
      case '@graph/EdgePropertyChanged':
      case '@graph/VertexPropertyRemoved':
      case '@graph/EdgePropertyRemoved': {
        if (value?.key) {
          out.push(value.key as string);
        }

        return;
      }
      case '@graph/VertexPropertiesChanged':
      case '@graph/EdgePropertiesChanged': {
        if (value?.next) {
          for (const key of Object.keys(value.next)) {
            out.push(key);
          }
        }

        return;
      }
      case '@graph/VertexPropertiesRemoved':
      case '@graph/EdgePropertiesRemoved': {
        for (const key of (value?.keys as string[] | undefined) ?? []) {
          out.push(key);
        }

        return;
      }
      default:
        return;
    }
  }

  /**
   * Clones the graph as well as all the vertices and edges
   */
  public clone = (): Graph => {
    const next = new Graph();
    next.disableEvents();

    // Recreate the declared (but empty) indexes so the backfill below populates
    // the clone's own buckets rather than aliasing the source's.
    for (const key of this.vertexPropertyIndex.indexedKeys()) {
      next.vertexPropertyIndex.createIndex(key);
    }

    for (const key of this.edgePropertyIndex.indexedKeys()) {
      next.edgePropertyIndex.createIndex(key);
    }

    // Deep copy: each vertex/edge is a *fresh* instance bound to `next`, with
    // its own labels and property bag. Nothing is shared with the source, so a
    // mutation on either graph can't reach into the other. Endpoints resolve to
    // the clone's own vertices by id.
    for (const vertex of this.verticesById.values()) {
      next.addVertex(
        new Vertex({
          id: vertex.id,
          labels: [...vertex.labels],
          properties: { ...vertex.properties },
          graph: next,
        }),
      );
    }

    for (const edge of this.edgesById.values()) {
      next.addEdge(
        new Edge({
          id: edge.id,
          from: next.getVertexById(edge.fromId)!,
          to: next.getVertexById(edge.toId)!,
          labels: [...edge.labels],
          properties: { ...edge.properties },
          graph: next,
        }),
      );
    }

    this.#copyRegistriesInto(next);

    if (this.eventsEnabled()) {
      next.enableEvents();
    }

    return next;
  };

  /**
   * Deep-copy the constraint / validator / invariant registries into `next`.
   * Copied directly (not re-declared via `create*Constraint`, which would re-scan
   * the data) — the elements came from a valid graph, so the copy already
   * satisfies them. Shared by {@link clone} and {@link copy}.
   */
  #copyRegistriesInto = (next: Graph): void => {
    // Carry graph settings (clock, limits, parallelism) — a `new Graph()` starts at
    // DEFAULT_CONFIG, so without this a clone/copy silently reverts a wired clock or
    // a lowered limit, changing query behaviour on the copy.
    next.settings = { ...this.settings, limits: { ...this.settings.limits } };

    copySetMap(this.vertexUniqueConstraints, next.vertexUniqueConstraints);
    copySetMap(this.vertexRequiredConstraints, next.vertexRequiredConstraints);
    copyTypeMap(this.vertexTypeConstraints, next.vertexTypeConstraints);
    copySetMap(this.vertexTypeNotNull, next.vertexTypeNotNull);
    copySetMap(this.edgeUniqueConstraints, next.edgeUniqueConstraints);
    copySetMap(this.edgeRequiredConstraints, next.edgeRequiredConstraints);
    copyTypeMap(this.edgeTypeConstraints, next.edgeTypeConstraints);
    copySetMap(this.edgeTypeNotNull, next.edgeTypeNotNull);

    // Record-typed constraints: `TypeSpec` values are immutable, so a shallow
    // inner-map copy is a full copy.
    for (const [k, v] of this.vertexRecordConstraints) {
      next.vertexRecordConstraints.set(k, new Map(v));
    }

    for (const [k, v] of this.edgeRecordConstraints) {
      next.edgeRecordConstraints.set(k, new Map(v));
    }

    for (const [k, v] of this.vertexCardinalityConstraints) {
      next.vertexCardinalityConstraints.set(k, { ...v });
    }

    // Validator / invariant entries are immutable descriptors holding a compiled
    // fn — share the entries, copy the containers.
    for (const [k, entries] of this.validatorRegistry) {
      next.validatorRegistry.set(k, [...entries]);
    }

    for (const [k, entry] of this.invariantRegistry) {
      next.invariantRegistry.set(k, entry);
    }
  };

  // Empty every schema registry `#copyRegistriesInto` fills — the pre-step of restoring a
  // snapshot (which only ADDS entries, so the target must start empty). KEEP IN SYNC with
  // `#copyRegistriesInto` above: a new registry there needs a `.clear()` here.
  #clearRegistries = (): void => {
    this.vertexUniqueConstraints.clear();
    this.vertexRequiredConstraints.clear();
    this.vertexTypeConstraints.clear();
    this.vertexTypeNotNull.clear();
    this.vertexRecordConstraints.clear();
    this.edgeUniqueConstraints.clear();
    this.edgeRequiredConstraints.clear();
    this.edgeTypeConstraints.clear();
    this.edgeTypeNotNull.clear();
    this.edgeRecordConstraints.clear();
    this.vertexCardinalityConstraints.clear();
    this.validatorRegistry.clear();
    this.invariantRegistry.clear();
  };

  // Capture the declarative schema the FIRST time a schema op runs inside a transaction so
  // `#restoreSchemaSnapshot` can revert it. A no-op outside a transaction, once already
  // captured, or while replaying undos. Only names/config are held (registries + indexed
  // keys), never index bucket data — those are declarative and unaffected by data writes,
  // so a lazy capture at the first schema op is exact; a pre-existing index's buckets are
  // kept consistent across the rollback by the data undos.
  #snapshotSchemaForTx = (): void => {
    if (this.txDepth === 0 || this.applyingUndo || this.#txSchema !== null) {
      return;
    }

    const registries = new Graph();

    registries.disableEvents();
    this.#copyRegistriesInto(registries);
    this.#txSchema = {
      registries,
      vIdx: new Set(this.vertexPropertyIndex.indexedKeys()),
      eIdx: new Set(this.edgePropertyIndex.indexedKeys()),
    };
  };

  // Restore the schema captured by `#snapshotSchemaForTx`, dropping anything the (now
  // rolled-back) transaction declared: replace the constraint registries with the snapshot,
  // and reconcile the property indexes — drop those created in the transaction, rebuild any
  // it dropped from the (already-restored) data. Called at the outermost rollback, AFTER the
  // data undos, so a rebuild sees the restored graph.
  //
  // MEASURED, NOT A TARGET (item 679). The early return below — nothing to do unless a SCHEMA
  // op ran in this transaction — is what keeps rollback O(1) in the graph, leaving a plain
  // data rollback's index maintenance to the data undos. The Rust engine lacked exactly this
  // guard on its interval index and rebuilt the whole structure on EVERY rollback: O(1) became
  // O(V), 15.2 ms at 200,000 nodes (items 676/677). Swept here to check TS does not share it:
  //
  //   vertices   index off   index ON   ON ns/vertex
  //      1,000     4.210 us   3.300 us       3.3000
  //     10,000     2.520      2.470          0.2470
  //     50,000     1.710      1.990          0.0398
  //    200,000     1.800      1.570          0.0078
  //
  // ns-per-vertex collapses, so O(1), and the index is inside the noise of the control at
  // every size. (Absolute times FALL with size — JIT warmup across the sweep — so the
  // controlled comparison is index-on vs index-off within a size, not across sizes.)
  // Do not "optimize" this path; it is already flat. Do keep the early return.
  #restoreSchemaSnapshot = (): void => {
    const snap = this.#txSchema;

    if (snap === null) {
      return;
    }

    this.#txSchema = null;
    this.#clearRegistries();
    snap.registries.#copyRegistriesInto(this);

    reconcilePropertyIndex(this.vertexPropertyIndex, snap.vIdx, this.verticesById.values());
    reconcilePropertyIndex(this.edgePropertyIndex, snap.eIdx, this.edgesById.values());
  };

  /**
   * Async deep copy — the event-loop-friendly {@link clone}. Same faithful result
   * (fresh vertices/edges bound to the copy, own labels/property bags, indexes,
   * and all constraints), but it yields to the event loop whenever a run has held
   * the thread for {@link COPY_YIELD_MS}, so copying a large graph doesn't block it. The parity with
   * the native engine's `copy()`; async because it is pure-JS O(V+E) work, where
   * the native copy is an off-thread-fast columnar memcpy.
   */
  public copy = async (): Promise<Graph> => {
    const next = new Graph();
    next.disableEvents();

    for (const key of this.vertexPropertyIndex.indexedKeys()) {
      next.vertexPropertyIndex.createIndex(key);
    }

    for (const key of this.edgePropertyIndex.indexedKeys()) {
      next.edgePropertyIndex.createIndex(key);
    }

    let lastYield = performance.now();

    for (const vertex of this.verticesById.values()) {
      next.addVertex(
        new Vertex({
          id: vertex.id,
          labels: [...vertex.labels],
          properties: { ...vertex.properties },
          graph: next,
        }),
      );

      if (performance.now() - lastYield >= COPY_YIELD_MS) {
        // eslint-disable-next-line no-await-in-loop
        await yieldToLoop();
        lastYield = performance.now();
      }
    }

    for (const edge of this.edgesById.values()) {
      next.addEdge(
        new Edge({
          id: edge.id,
          from: next.getVertexById(edge.fromId)!,
          to: next.getVertexById(edge.toId)!,
          labels: [...edge.labels],
          properties: { ...edge.properties },
          graph: next,
        }),
      );

      if (performance.now() - lastYield >= COPY_YIELD_MS) {
        // eslint-disable-next-line no-await-in-loop
        await yieldToLoop();
        lastYield = performance.now();
      }
    }

    this.#copyRegistriesInto(next);

    if (this.eventsEnabled()) {
      next.enableEvents();
    }

    return next;
  };

  public truncate = (): void => {
    // A wholesale reset can't be captured as a bounded undo-log (it would clone
    // the entire graph), so it's not reversible inside a transaction. Callers who
    // need it should truncate outside the transaction boundary.
    if (this.txDepth > 0) {
      throw new LenkeError('truncate() is not supported inside a transaction', {
        code: ErrorCode.InvalidGraphOp,
      });
    }

    // Emit a removal event for every element before clearing, so `truncate` — the
    // most destructive op — is visible to every listener/journal that already
    // handles `@graph/EdgeRemoved`/`@graph/VertexRemoved` (React sync, an audit
    // stream via `@graph/mutate`, the CDC WriteLog), with no special-casing.
    // Edges first, then vertices (a clean teardown order a journal can replay).
    // The elements are still live at emit time. Events are observation-only, so
    // these are notifications — nothing can veto the reset.
    const edges = [...this.edgesById.values()];
    const vertices = [...this.verticesById.values()];

    for (const edge of edges) {
      this.emit(new EmitterEvent('@graph/EdgeRemoved', edge));
    }

    for (const vertex of vertices) {
      this.emit(new EmitterEvent('@graph/VertexRemoved', vertex));
    }

    this.verticesById = new Map();
    this.edgesById = new Map();
    this.verticesByLabel = new Map();
    this.edgesFromByLabel = new Map();
    this.edgesToByLabel = new Map();
    this.edgesByLabel = new Map();
    this.elementLabels = new Map();
    this.elementProperties = new Map();
    this.multiTypeEdgeCount = 0;
    this.selfLoopCount = 0;
    this.selfLoopsByLabel.clear();

    // Keep declared indexes but drop their contents — `truncate` empties the
    // graph, not its schema.
    this.vertexPropertyIndex.clear();
    this.edgePropertyIndex.clear();
  };

  private readonly notify = (): void => {
    // Snapshot first: a subscriber that (un)subscribes from within its own
    // callback must not perturb the in-flight pass, and mutating the Set
    // mid-iteration is itself a hazard. Then isolate each subscriber — `notify`
    // runs from a deferred idle/timeout callback, so an escaping throw would skip
    // every later subscriber and surface as an unhandled error with no context.
    // Mirrors the Emitter's listener isolation.
    for (const listener of new Set(this.listeners)) {
      try {
        listener();
      } catch (error) {
        this.onError(error);
      }
    }
  };

  /**
   * The graph to read for a `useSyncExternalStore` snapshot. Reads are served
   * from the live graph itself — no copy is made. Referential stability across
   * renders is provided by the consumer's epoch/version fingerprinting (see the
   * React `useGraphSelector` gate), not by isolating a frozen copy here. For an
   * independent, mutable copy of the graph use {@link clone} instead.
   */
  public snapshot = (): Graph => this;

  /* Mutation methods */

  /**
   * Adds a Vertex to the Graph. Accepts either an existing Vertex or params
   * to construct a new one.
   */
  public addVertex = (params: AddVertexParams | Vertex): Vertex => {
    // Ingestion gate: reject a malformed label / property key before the Vertex
    // constructor writes it into the graph's element maps.
    validateElementNames(params.labels, params.properties ?? {});

    if (params.id && this.getVertexById(params.id)) {
      return this.getVertexById(params.id)!;
    }

    const vertex = Vertex.isVertex(params)
      ? params
      : new Vertex({ ...params, properties: params.properties ?? {}, graph: this });

    // Constraint gate: reject before emitting/committing, so a rejected write
    // leaves no trace and every write path (direct API, GQL, Gremlin, ingest)
    // is covered by one chokepoint. Inside a transaction the checks defer to
    // commit (record the touched vertex); a rollback replay skips them entirely.
    if (this.applyingUndo) {
      // rollback replay restores known-good state — never re-check.
    } else if (this.txDepth > 0) {
      /*
       * **GUARDED, AND ITEM 2182 REVERTED THIS ON A BAD READING — see item 2184.** With no vertex-side
       * check declared there is nothing for `runDeferredChecks` to find, so recording the id is pure cost.
       * A DELETION TEST under the differential profiler priced it exactly: removing this one line takes
       * the transaction's penalty on a bulk add from **340.2 to 171.0 ns/op**, i.e. HALF, and makes both
       * `addVertex`'s own +114.9 (the Set insert, inlined) and `runDeferredChecks`' +59.3 disappear.
       */
      if (this.hasDeferrableVertexChecks) {
        this.txTouched.add(vertex.id);
      }
    } else {
      const missing = this.missingRequired(this.labelIterOf(vertex.id), vertex.properties);

      if (missing) {
        throw new LenkeError(
          `missing required property '${missing.key}' for label '${missing.label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const badType = this.typeViolation(this.labelIterOf(vertex.id), vertex.properties);

      if (badType) {
        throw new LenkeError(
          `property '${badType.key}' must be ${badType.expected} on '${badType.label}', got ${badType.got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const dup = this.uniqueConflict(this.labelIterOf(vertex.id), vertex.properties, vertex);

      if (dup) {
        throw new LenkeError(
          `unique constraint on '${dup.label}.${dup.key}' violated by value ${JSON.stringify(dup.existing.properties[dup.key])}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const invalid = this.validatorViolationOf(vertex);

      if (invalid) {
        throw new LenkeError(`validator '${invalid.src}' on '${invalid.label}' violated`, {
          code: ErrorCode.ConstraintViolation,
        });
      }
    }

    this.emit(new EmitterEvent('@graph/VertexAdded', vertex));

    this.verticesById.set(vertex.id, vertex);
    this.topologyVersion += 1;
    this.vertexVersion += 1;

    // `labelIterOf`, not `vertex.labels`: reading the getter here built every vertex's lazy `Set` on insert (item 2859).
    for (const label of this.labelIterOf(vertex.id)) {
      this.indexVertexLabel(label, vertex);
    }

    this.vertexPropertyIndex.add(vertex, vertex.properties);

    if (this.undoWanted) {
      this.recordUndo(() => this.removeVertex(vertex.id));
    }

    return vertex;
  };

  /**
   * Removes a Vertex from the Graph. Also removes any edges the Vertex was
   * part of.
   */
  public removeVertex = (vertex: Vertex | string): Vertex | null => {
    if (typeof vertex === 'string') {
      const found = this.verticesById.get(vertex);

      if (!found) {
        return null;
      }

      return this.removeVertex(found);
    }

    // Idempotent: dropping an already-removed vertex is a no-op. Without this,
    // a second removal re-emits `VertexRemoved` for an evicted vertex whose
    // `labels` getter dereferences a now-null graph → TypeError. (The string
    // overload above already short-circuits; this guards the object overload.)
    if (!this.verticesById.has(vertex.id)) {
      return null;
    }

    // Capture the vertex's state while it's still live, so a rollback can
    // reconstruct it. Its incident edges reconstruct via each `removeEdge`'s own
    // inverse below (recorded before this vertex's re-add, so on reverse replay
    // the vertex comes back first, then its edges).
    // Captured only when a rollback can actually replay it (item 334): outside a transaction
    // the spread of the labels and of the properties were two allocations per removal whose
    // only reader was a closure that was itself discarded. One object when wanted, none when
    // not — and it must still be taken HERE, while the vertex is live.
    //
    // The PROPERTIES are captured by REFERENCE, which is what takes the remaining O(width) cost
    // off a transactional removal (item 335). Three facts make it safe, and all three have to
    // hold: the bag is `Object.freeze`d, every write path REPLACES `box.bag` rather than
    // mutating the bag, and `addVertex`'s constructor assigns through the public setter, which
    // copies defensively — so the replay gets its own object and this reference is a stable
    // snapshot. `evict` does not touch `#box` either, so the bag outlives the vertex.
    //
    // The LABELS stay a copy: `commitElementLabels` replaces the box's `Set` but the
    // add/remove-label funnel is a separate path, and a label set is one or two entries, so
    // the copy is O(1) in practice and not worth the same proof.
    const undo = this.undoWanted
      ? { id: vertex.id, labels: [...vertex.labels], properties: vertex.properties }
      : undefined;

    this.emit(new EmitterEvent('@graph/VertexRemoved', vertex));

    for (const edge of this.incidentEdges(vertex.id)) {
      this.removeEdge(edge);
    }

    for (const label of vertex.labels) {
      this.deIndexVertexLabel(label, vertex);
    }

    // De-index properties while they're still readable (evict() severs the
    // vertex from the graph, after which `vertex.properties` reads empty).
    this.vertexPropertyIndex.remove(vertex, vertex.properties);

    this.verticesById.delete(vertex.id);
    this.topologyVersion += 1;
    this.vertexVersion += 1;

    vertex.evict();
    // FREE the element's boxes (item 2864). An evicted element reads empty through its own getters, so nothing can
    // reach these entries again — and they were never deleted: 100,000 add/remove cycles left 100,000 property and
    // label boxes behind (~72 MB), growing without bound under churn. Undo re-adds from a by-value snapshot.
    this.elementProperties.delete(vertex.id);
    this.elementLabels.delete(vertex.id);
    // …and its adjacency boxes: every incident edge is gone by now, so these are empty `Map`s that nothing reads
    // (`evict` dropped the vertex's cached references), yet they stayed — 50,000 per churn round in item 2864's probe.
    this.edgesFromByLabel.delete(vertex.id);
    this.edgesToByLabel.delete(vertex.id);

    if (undo) {
      this.recordUndo(() => this.addVertex(undo));
    }

    return vertex;
  };

  /**
   * The single funnel for every label write — the element constructors and the add/remove/set-label methods here.
   * There is no public `labels` setter any more (owner rulings Q8/Q17, item 3714). Interns `next`.
   *
   * It mutates the BOX rather than the map entry, so an element holding a cached reference to
   * its box (which is how `v.labels` avoids a lookup) sees the write. Two attached `Vertex`
   * instances can share one id, so replacing the map entry instead would leave whichever of
   * them read first reading a detached set — silently.
   */
  /**
   * An element's labels WITHOUT materializing a lazy edge's `Set` (item 2854) — for internal readers that only iterate
   * or count. The insert path reads labels for indexing and constraints; reading the getter there built every edge's
   * `Set` on insert and erased the saving.
   */
  labelIterOf = (id: string): ReadonlySet<string> | readonly string[] => {
    const box = this.elementLabels.get(id);

    if (box === undefined) {
      return [];
    }

    return box.set ?? (box.sole === undefined ? [] : [box.sole]);
  };

  /** An element's label `Set` (materializing a lazy edge's), or `undefined` for an unknown id. */
  labelSetIn = (id: string): ReadOnlySet<string> | undefined => {
    const box = this.elementLabels.get(id);

    return box === undefined ? undefined : labelSetOf(box);
  };

  /**
   * `commitElementLabels` for a NEW single-label element (items 2854 edges, 2859 vertices): store only `sole`, no `Set`. Only when the id has no
   * box yet — an existing box (an id re-added) keeps the eager path, so no element holding that box sees it change shape.
   */
  commitSoleLabel = (id: string, sole: string): boolean => {
    if (this.elementLabels.has(id)) {
      return false;
    }

    this.elementLabels.set(id, { set: undefined, sole });

    return true;
  };

  commitElementLabels = (id: string, labels: ReadonlySet<string> | readonly string[]): void => {
    const box = this.elementLabels.get(id);
    // A `ReadOnlySet` is already interned (the add/remove transitions hand one over); anything else is interned here.
    const next = labels instanceof ReadOnlySet ? labels : internLabelSet(labels);
    // DERIVED HERE AND ONLY HERE — see `LabelBox.sole`. Computed once per WRITE, so the
    // `values().next()` iterator it costs is paid on a label change, never on a read.
    const sole = soleLabelOf(next);

    if (box) {
      box.set = next;
      box.sole = sole;
    } else {
      this.elementLabels.set(id, { set: next, sole });
    }
  };

  public addLabelToVertex = (label: string, vertex: Vertex): Vertex => {
    validateLabel(label);

    const current = this.labelSetIn(vertex.id);
    const hadLabel = current?.has(label) === true;

    // Adding a label brings its required keys into force for this vertex. Inside
    // a transaction the check defers to commit (via the touched set).
    if (this.applyingUndo) {
      // rollback replay — skip the check.
    } else if (this.txDepth > 0) {
      // Item 3353: item 2181's guard, at this call site too — with no vertex constraint declared, the commit-time pass
      // has nothing to find for this id.
      if (this.hasDeferrableVertexChecks) {
        this.txTouched.add(vertex.id);
      }
    } else {
      // Adding a label brings ITS full constraint suite into force — not just
      // required keys. Run the same checks the commit path (runDeferredChecks) runs
      // for a touched vertex, against the augmented label set, so an eager
      // addLabelToVertex and one wrapped in a transaction agree. Checked BEFORE the
      // mutation, so a violation leaves the graph untouched (properties don't change,
      // so the existing labels' validators still hold — only the new label's apply).
      const augmented = [...new Set([...(this.labelSetIn(vertex.id) ?? []), label])];

      const missing = this.missingRequired(augmented, vertex.properties);

      if (missing) {
        throw new LenkeError(
          `cannot add label '${label}': missing required property '${missing.key}' for label '${missing.label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const badType = this.typeViolation(augmented, vertex.properties);

      if (badType) {
        throw new LenkeError(
          `property '${badType.key}' must be ${badType.expected} on '${badType.label}', got ${badType.got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const dup = this.uniqueConflict(augmented, vertex.properties, vertex);

      if (dup) {
        throw new LenkeError(
          `unique constraint on '${dup.label}.${dup.key}' violated by value ${JSON.stringify(dup.existing.properties[dup.key])}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      for (const entry of this.validatorRegistry.get(label) ?? []) {
        if (entry.fn(vertex) === false) {
          throw new LenkeError(`validator '${entry.src}' on '${label}' violated`, {
            code: ErrorCode.ConstraintViolation,
          });
        }
      }
    }

    // A NO-OP ADD EMITS NOTHING (owner ruling 2026-12-09: "It's CDC, and a no-op is not a change"). Item 3353 left it
    // emitting while the convention was open; `addLabelToEdge` already returned early.
    if (!hadLabel) {
      this.emit(new EmitterEvent('@graph/LabelAddedToVertex', { label, vertex }));
    }

    // The index write stays UNCONDITIONAL. It used to be what re-synced an entry the public `labels` setter had left
    // stale (item 1917); the setter is gone (item 3714), so this is now a no-op `Set.add` on a re-add.
    this.indexVertexLabel(label, vertex);

    // Item 3353: an add of a label the vertex already carries does not copy and re-commit the label set:
    // `MATCH (n:Q) SET n:R` repeated over 66,667 vertices read 81 ms against 58 for a property SET.
    if (!hadLabel) {
      this.commitElementLabels(vertex.id, internWithLabel(current ?? NO_LABELS, label));

      // Re-resolve by id at replay — never capture the instance. A later write may
      // remove and (on rollback) re-create this element under a FRESH instance,
      // leaving the captured one severed from the graph; touching it throws a raw
      // TypeError that aborts the replay mid-way. See the note on `addEdge`.
      const undoVertexId = vertex.id;

      if (this.undoWanted) {
        this.recordUndo(() => {
          const live = this.getVertexById(undoVertexId);

          if (live) {
            this.removeLabelFromVertex(label, live);
          }
        });
      }
    }

    return vertex;
  };

  public removeLabelFromVertex = (label: string, vertex: Vertex): Vertex => {
    const current = this.labelSetIn(vertex.id);
    const hadLabel = current?.has(label) === true;

    // Removing a label the vertex does not carry is a no-op and emits nothing (owner ruling 2026-12-09).
    if (hadLabel) {
      this.emit(new EmitterEvent('@graph/LabelRemovedFromVertex', { label, vertex }));
    }

    // The de-index stays UNCONDITIONAL, for the same item-1917 reason as `addLabelToVertex`'s index write.
    this.deIndexVertexLabel(label, vertex);

    // Item 3353: removing a label the vertex does not carry does not copy and re-commit the label set.
    if (hadLabel) {
      this.commitElementLabels(vertex.id, internWithoutLabel(current, label));

      // Re-resolve by id at replay — never capture the instance. A later write may
      // remove and (on rollback) re-create this element under a FRESH instance,
      // leaving the captured one severed from the graph; touching it throws a raw
      // TypeError that aborts the replay mid-way. See the note on `addEdge`.
      const undoVertexId = vertex.id;

      if (this.undoWanted) {
        this.recordUndo(() => {
          const live = this.getVertexById(undoVertexId);

          if (live) {
            this.addLabelToVertex(label, live);
          }
        });
      }
    }

    return vertex;
  };

  /**
   * Replace a vertex's labels WHOLESALE (owner ruling Q8, item 3714): the supported form of what the removed
   * `v.labels = [...]` setter did, with everything the setter skipped. It is the add and remove methods composed:
   * each label to gain is ADDED first (constraint checks, `verticesByLabel`, an event, an undo entry), then each label
   * to lose is REMOVED, so a vertex never passes through an intermediate set it was not asked for. The whole
   * replacement runs as ONE transaction, so a constraint that rejects any part leaves the labels as they were.
   * Labels already present are untouched and emit nothing. Returns the vertex.
   */
  public setVertexLabels = (vertex: Vertex, labels: Iterable<string>): Vertex => {
    const want = new Set(labels);

    for (const label of want) {
      validateLabel(label);
    }

    const have = [...(this.labelSetIn(vertex.id) ?? [])];

    this.transaction(() => {
      for (const label of want) {
        if (!have.includes(label)) {
          this.addLabelToVertex(label, vertex);
        }
      }

      for (const label of have) {
        if (!want.has(label)) {
          this.removeLabelFromVertex(label, vertex);
        }
      }
    });

    return vertex;
  };

  /**
   * Replace an edge's labels wholesale (owner rulings Q8/Q17, item 3714): {@link setVertexLabels}'s twin, through
   * `addLabelToEdge` / `removeLabelFromEdge`, added first and then removed, in one transaction. An edge must keep at
   * least one label, so an empty `labels` is refused before anything changes.
   */
  public setEdgeLabels = (edge: Edge, labels: Iterable<string>): Edge => {
    const want = new Set(labels);

    if (want.size === 0) {
      throw new LenkeError('an edge must keep at least one label', {
        code: ErrorCode.InvalidGraphOp,
      });
    }

    for (const label of want) {
      validateLabel(label);
    }

    const have = [...edge.labelSet];

    this.transaction(() => {
      for (const label of want) {
        if (!have.includes(label)) {
          this.addLabelToEdge(label, edge);
        }
      }

      for (const label of have) {
        if (!want.has(label)) {
          this.removeLabelFromEdge(label, edge);
        }
      }
    });

    return edge;
  };

  /**
   * Adds an Edge to the Graph. Accepts either an existing Edge or params to
   * construct a new one.
   *
   * **AN EDGE ID MUST NOT EQUAL A VERTEX ID.** Ids are expected to be unique across BOTH
   * element kinds, not merely within each — `verticesById` and `edgesById` are separate maps, but
   * {@link Graph.elementProperties} and {@link Graph.elementLabels} are each keyed by the bare id
   * and shared, so an edge that reuses a vertex's id REPLACES that vertex's labels and properties:
   *
   * ```text
   *   a = addVertex({ id: 'x', labels: ['P'], properties: { k: 1 } })
   *   addEdge({ id: 'x', from: a, to: b, labels: ['E'] })
   *   // vertex x is now labels ['E'], properties {}
   * ```
   *
   * The vertex object, `vertexCount` and the label index are all left intact, so the loss is
   * silent: `MATCH (n:P) RETURN count(*)` still answers 2 while `WHERE n.k = 1` drops to 0.
   *
   * This is a DOCUMENTED LIMITATION and not a bug to be fixed — the owner's decision at item 1588,
   * where the alternative (per-kind storage) was priced and declined. It is NOT guarded either, and
   * that is deliberate: the Rust engine ACCEPTS a colliding id and answers correctly, so throwing
   * here would trade silent data loss for a cross-engine divergence. Callers that mint ids from an
   * untrusted or shared sequence should namespace them (`v:`/`e:` prefixes, say).
   */
  public addEdge = (params: AddEdgeArgs | Edge): Edge => {
    // Same gate as addVertex — validate before the Edge constructor writes.
    validateElementNames(params.labels, params.properties ?? {});

    if (params.id && this.getEdgeById(params.id)) {
      return this.getEdgeById(params.id)!;
    }

    if (Edge.isEdge(params)) {
      this.assertValidEdge(params.from, params.to, params.labels.size);

      return this.insertEdge(params);
    }

    // A missing `from`/`to` must surface as a coded error, not a raw TypeError
    // from dereferencing `params.to.id` below.
    if (!params.from || !params.to) {
      throw new LenkeError('Cannot add an edge with missing endpoint vertices.', {
        code: ErrorCode.MissingVertex,
      });
    }

    // Validate the *params* before constructing: the `Edge` constructor eagerly
    // writes labels/properties into the graph's element maps via its setters, so
    // rejecting after construction would leave orphaned map entries behind.
    // `params.from`/`params.to` are vertices that must already live in this
    // graph — resolve them by id the same way the edge's getters will.
    this.assertValidEdge(
      this.getVertexById(params.from.id),
      this.getVertexById(params.to.id),
      params.labels.length,
    );

    return this.insertEdge(
      new Edge({ ...params, properties: params.properties ?? {}, graph: this }),
    );
  };

  /**
   * Reject an edge that can't be a valid LPG member: both endpoints must resolve
   * to vertices in this graph, and it must carry ≥1 label — the invariant the
   * removal cascade depends on (a label-less edge never lands in a label bucket,
   * so `incidentEdges`/`removeVertex` can't find it, leaving a dangling edge).
   */
  private assertValidEdge(from: Vertex | null, to: Vertex | null, labelCount: number): void {
    if (!from || !to) {
      throw new LenkeError('Cannot add an edge with missing endpoint vertices.', {
        code: ErrorCode.MissingVertex,
      });
    }

    if (labelCount === 0) {
      throw new LenkeError('Cannot add an edge with no labels: every edge must carry ≥1 label.', {
        code: ErrorCode.InvalidGraphOp,
      });
    }
  }

  /** Shared insertion tail: emit, then register the edge in the id and label indexes. */
  private readonly insertEdge = (edge: Edge): Edge => {
    // Constraint gate (mirror addVertex): reject before emitting/committing, so a
    // rejected edge write leaves no trace. Inside a transaction the checks defer
    // to commit (record the touched edge); a rollback replay skips them entirely.
    if (!this.deferEdgeConstraint(edge)) {
      // Read the label set and the property bag ONCE. Both are getters over the graph element
      // maps, and the three checks below took them as arguments — so SIX cold lookups were made
      // per edge to feed three functions that each return on their first line when no
      // constraint of their kind is registered. An argument is evaluated whether or not the
      // body does anything with it. See audit item 140.
      const labels = this.labelIterOf(edge.id);
      const { properties } = edge;

      const missing = this.edgeMissingRequired(labels, properties);

      if (missing) {
        throw new LenkeError(
          `missing required property '${missing.key}' for edge type '${missing.label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const badType = this.edgeTypeViolation(labels, properties);

      if (badType) {
        throw new LenkeError(
          `property '${badType.key}' must be ${badType.expected} on edge type '${badType.label}', got ${badType.got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const dup = this.edgeUniqueConflict(labels, properties, edge);

      if (dup) {
        throw new LenkeError(
          `unique constraint on edge type '${dup.label}.${dup.key}' violated by value ${JSON.stringify(dup.existing.properties[dup.key])}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const invalid = this.validatorViolationOf(edge);

      if (invalid) {
        throw new LenkeError(`validator '${invalid.src}' on '${invalid.label}' violated`, {
          code: ErrorCode.ConstraintViolation,
        });
      }
    }

    // Cardinality gate: an edge write changes both endpoints' degree. Runs here,
    // before the edge lands in the adjacency indexes below (so the endpoints'
    // degree is still pre-insert). Outside a transaction it enforces MAX eagerly;
    // inside one it records the touched endpoints for the commit-time recheck.
    this.cardinalityGateOnInsert(edge);

    this.emit(new EmitterEvent('@graph/EdgeAdded', edge));

    this.edgesById.set(edge.id, edge);
    this.topologyVersion += 1;

    // One read for the loop AND the multi-type tally, which asked the getter twice more.
    const edgeLabels = this.labelIterOf(edge.id);

    for (const label of edgeLabels) {
      this.indexEdgeLabel(label, edge);
    }

    if (
      (Array.isArray(edgeLabels) ? edgeLabels.length : (edgeLabels as ReadonlySet<string>).size) > 1
    ) {
      this.multiTypeEdgeCount += 1;
    }

    /*
     * REJECTED lever, with its numbers (item 1819): spelling this test `edge.fromId === edge.toId`.
     *
     * `edge.from` / `edge.to` resolve through `getVertexById`, so this line round-trips two ids the
     * edge already holds into two `Map` lookups and back. That is audit item 140's exact finding
     * ("four `getVertexById` calls per edge, 4,000,000 to ingest a million") at a site item 140 did
     * not reach, and it is REAL: `addedge-callcount-probe.mjs` counts **4 `getVertexById` calls per
     * `addEdge`** — two from `addEdge`'s membership check, which are load-bearing, and two from
     * right here, purely to learn whether two strings are equal. The id spelling takes it to 2.000,
     * verified by count rather than inferred.
     *
     * It bought NOTHING. Isolated A/B on `runtime-profile-write-probe.mjs addEdgeOnly`, arms
     * asserted by a marker count in the built dist, three alternated rounds:
     *
     *     PRE  202.58 / 204.44 / 198.77 ms a rep      POST  201.05 / 200.35 / 199.05
     *
     * 0.999x at the minimum, fully overlapping. Two warm `Map.get`s are ~60 ns against a ~2,060 ns
     * edge, which is inside this probe's own band — so the call count fell by half and the clock
     * did not move. `indexEdgeLabel` below is why: item 312 priced it at 810 ns across seven hash
     * operations and it is 29.8% of this path, so the endpoint lookups were never the cost.
     *
     * AND THE CORRECTNESS ARGUMENT FOR IT DOES NOT HOLD EITHER, which is the part worth
     * recording. It looks like the id form also fixes a latent bug: where an endpoint id is absent
     * the resolved form compares `null === null` and counts a self-loop that does not exist. No
     * reachable path produces that — `addEdge` asserts both endpoints resolve, the `Edge.isEdge`
     * arm asserts through the same getters, and `removeVertex` cascades to incident edges so an
     * edge cannot outlive its endpoint (Edge.ts's own comment states this). Both spellings are
     * therefore equivalent today, and the id form would have been a 30-line comment buying a
     * measured 0.999x.
     *
     * If it is ever changed, BOTH SITES MOVE TOGETHER — `removeEdge`'s copy below decrements the
     * same running tally, and changing one alone would leave `selfLoopCount` permanently wrong with
     * nothing throwing.
     */
    if (edge.from === edge.to) {
      this.selfLoopCount += 1;

      for (const label of edgeLabels) {
        this.selfLoopsByLabel.set(label, (this.selfLoopsByLabel.get(label) ?? 0) + 1);
      }
    }

    this.edgePropertyIndex.add(edge, edge.properties);

    // Capture the ID and re-resolve at replay, never the instance: a later write
    // may remove this edge (a DETACH DELETE of either endpoint cascades to it)
    // and `evict()` severs the instance from the graph, while the rollback replay
    // re-adds a FRESH instance for the same id. Calling `removeEdge` on the stale
    // one dereferences a null `#graph` (via `edge.from`) and throws a raw
    // TypeError, which aborts the replay and leaves every OLDER undo op
    // unapplied — a half-rolled-back graph. `addVertex`'s inverse already
    // re-resolves by id, as do the property-level undos in Edge/Vertex.
    const undoEdgeId = edge.id;

    if (this.undoWanted) {
      this.recordUndo(() => {
        const live = this.getEdgeById(undoEdgeId);

        if (live) {
          this.removeEdge(live);
        }
      });
    }

    return edge;
  };

  public removeEdge = (edge: Edge): Edge => {
    // Capture the edge's shape while live, so a rollback can reconstruct it — but only when a
    // rollback can happen (item 334). The two spreads were allocated on every removal and read
    // only by a closure `recordUndo` was about to drop.
    const undo = this.undoWanted
      ? {
          id: edge.id,
          labels: [...edge.labels],
          properties: edge.properties,
          from: edge.fromId,
          to: edge.toId,
        }
      : undefined;

    // Cardinality: removing an edge drops both endpoints' degree, which may fall
    // below `min` — record them for the commit-time recheck (min is never
    // enforced eagerly). No-op outside a transaction / during a rollback replay.
    this.cardinalityNoteOnRemove(edge);

    this.emit(new EmitterEvent('@graph/EdgeRemoved', edge));

    if (edge.labels.size > 1) {
      this.multiTypeEdgeCount -= 1;
    }

    if (edge.from === edge.to) {
      this.selfLoopCount -= 1;

      for (const label of edge.labels) {
        const n = (this.selfLoopsByLabel.get(label) ?? 0) - 1;

        if (n > 0) {
          this.selfLoopsByLabel.set(label, n);
        } else {
          this.selfLoopsByLabel.delete(label);
        }
      }
    }

    for (const label of edge.labels) {
      this.deIndexEdgeLabel(label, edge);
    }

    this.edgePropertyIndex.remove(edge, edge.properties);

    this.edgesById.delete(edge.id);
    this.topologyVersion += 1;

    edge.evict();
    // FREE the element's boxes (item 2864) — see `removeVertex`.
    this.elementProperties.delete(edge.id);
    this.elementLabels.delete(edge.id);

    if (undo) {
      this.recordUndo(() =>
        this.addEdge({
          id: undo.id,
          from: this.getVertexById(undo.from)!,
          to: this.getVertexById(undo.to)!,
          labels: undo.labels,
          properties: undo.properties,
        }),
      );
    }

    return edge;
  };

  public addLabelToEdge = (label: string, edge: Edge): Edge => {
    validateLabel(label);

    if (edge.labelSet.has(label)) {
      return edge;
    }

    // Adding an edge type brings its required keys into force for this edge.
    // Inside a transaction the check defers to commit (via the touched set).
    if (this.applyingUndo) {
      // rollback replay — skip the check.
    } else if (this.txDepth > 0) {
      this.txTouchedEdges.add(edge.id);
    } else {
      // Adding an edge type brings ITS full constraint suite into force, not just
      // required keys — the same checks runDeferredChecks runs for a touched edge,
      // against the augmented type set, so eager and in-transaction agree. Checked
      // BEFORE the mutation (properties unchanged → existing types' validators hold).
      const augmented = new Set([...edge.labels, label]);

      const missing = this.edgeMissingRequired(augmented, edge.properties);

      if (missing) {
        throw new LenkeError(
          `cannot add edge type '${label}': missing required property '${missing.key}' for edge type '${missing.label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const badType = this.edgeTypeViolation(augmented, edge.properties);

      if (badType) {
        throw new LenkeError(
          `property '${badType.key}' must be ${badType.expected} on edge type '${badType.label}', got ${badType.got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const dup = this.edgeUniqueConflict(augmented, edge.properties, edge);

      if (dup) {
        throw new LenkeError(
          `unique constraint on edge type '${dup.label}.${dup.key}' violated by value ${JSON.stringify(dup.existing.properties[dup.key])}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      for (const entry of this.validatorRegistry.get(label) ?? []) {
        if (entry.fn(edge) === false) {
          throw new LenkeError(`validator '${entry.src}' on '${label}' violated`, {
            code: ErrorCode.ConstraintViolation,
          });
        }
      }
    }

    this.emit(new EmitterEvent('@graph/LabelAddedToEdge', { label, edge }));

    this.commitElementLabels(
      edge.id,
      internWithLabel(this.labelSetIn(edge.id) ?? NO_LABELS, label),
    );

    const next = this.labelSetIn(edge.id)!;

    // 1 → 2 types: this edge is now in two buckets, so the O(1) sum is no
    // longer safe anywhere in the process.
    if (next.size === 2) {
      this.multiTypeEdgeCount += 1;
    }

    this.indexEdgeLabel(label, edge);

    // Re-resolve by id at replay — never capture the instance. A later write may
    // remove and (on rollback) re-create this element under a FRESH instance,
    // leaving the captured one severed from the graph; touching it throws a raw
    // TypeError that aborts the replay mid-way. See the note on `addEdge`.
    const undoLabelEdgeId = edge.id;

    if (this.undoWanted) {
      this.recordUndo(() => {
        const live = this.getEdgeById(undoLabelEdgeId);

        if (live) {
          this.removeLabelFromEdge(label, live);
        }
      });
    }

    return edge;
  };

  public removeLabelFromEdge = (label: string, edge: Edge): Edge => {
    if (!edge.labelSet.has(label)) {
      return edge;
    }

    this.emit(new EmitterEvent('@graph/LabelRemovedFromEdge', { label, edge }));

    this.commitElementLabels(
      edge.id,
      internWithoutLabel(this.labelSetIn(edge.id) ?? NO_LABELS, label),
    );

    const next = this.labelSetIn(edge.id)!;

    // 2 → 1 types: this edge is back in a single bucket, re-arming the O(1) sum
    // once no other edge is multi-type.
    if (next.size === 1) {
      this.multiTypeEdgeCount -= 1;
    }

    this.deIndexEdgeLabel(label, edge);

    // Re-resolve by id at replay — never capture the instance. A later write may
    // remove and (on rollback) re-create this element under a FRESH instance,
    // leaving the captured one severed from the graph; touching it throws a raw
    // TypeError that aborts the replay mid-way. See the note on `addEdge`.
    const undoLabelEdgeId = edge.id;

    if (this.undoWanted) {
      this.recordUndo(() => {
        const live = this.getEdgeById(undoLabelEdgeId);

        if (live) {
          this.addLabelToEdge(label, live);
        }
      });
    }

    return edge;
  };

  /* Query methods */

  public getVertexById = (id: string): Vertex | null => {
    return this.verticesById.get(id) ?? null;
  };

  public getEdgeById = (id: string): Edge | null => {
    return this.edgesById.get(id) ?? null;
  };

  public getVerticesByLabel = (label: string): Set<Vertex> => {
    return new Set(this.verticesByLabel.get(label) ?? []);
  };

  public getEdgesByLabel = (label: string): Set<Edge> => {
    return new Set(this.edgesByLabel.get(label) ?? []);
  };

  /**
   * The first live edge of `label` from `from` to `to`, if any — the structural
   * key `_MERGE`'s edge form upserts on (ensures at most one such edge).
   * First-by-insertion-order, matching the Rust core.
   */
  public findEdge = (from: Vertex, to: Vertex, label: string): Edge | undefined => {
    for (const edge of from.adjFrom?.get(label) ?? []) {
      if (edge.to === to) {
        return edge;
      }
    }

    return undefined;
  };

  /* Property indexes */

  /**
   * Declare an opt-in secondary index and backfill it from the elements already
   * in the graph (subsequent mutations keep it current). The single
   * index-creation entry point:
   *   - `on`: `'vertex'` or `'edge'`.
   *   - `kind`: `'hash'` — an equality seek over one key (turns `WHERE x.k = …`
   *     into a seek); `'range'` — an ordered seek over one key (turns the
   *     inequalities into a bounded walk). Here these build the SAME structure —
   *     one `PropertyIndex` serves both — so declaring either gets both; they are
   *     distinct in the native engine, and a portable caller should declare the
   *     kind it actually queries by. `'interval'` and `'type'` exist only in the
   *     native engine (`@lenke/native`) and throw here.
   *   - `keys`: `[k]` for a hash or range index.
   *
   * @example g.createIndex({ on: 'vertex', kind: 'hash', keys: ['email'] })
   * @example g.createIndex({ on: 'vertex', kind: 'range', keys: ['score'] })
   */
  public createIndex = (spec: IndexSpec): void => {
    this.#snapshotSchemaForTx();

    // VALIDATE `on` BEFORE USING IT. The branch below is `on === 'vertex' ? … : edge`, so any
    // other value — `'node'`, a typo, a missing field — silently took the EDGE arm and built an
    // edge index on a vertex key. Not an ignored call: an index on the WRONG ELEMENT, which no
    // seek then consults. Measured at 20,000 users, `MATCH (u:User) WHERE u.name = $u`:
    //
    //   createIndex({ on: 'vertex', … })   1.20M ops/s
    //   createIndex({ on: 'node',   … })      2.3k      the unindexed scan rate
    //
    // 500x, no error, and `'node'` is the natural word for a GQL engine. The native engine
    // rejects the same spec, so this also closes a cross-engine divergence where the costly
    // side was the silent one.
    if (spec.on !== 'vertex' && spec.on !== 'edge') {
      throw new LenkeError(
        `lenke: unknown index target '${String(spec.on)}' — expected 'vertex' or 'edge'`,
        { code: ErrorCode.InvalidGraphOp },
      );
    }

    if (spec.kind === 'interval' || spec.kind === 'type') {
      throw new LenkeError(
        `lenke: ${spec.kind} indexes are only available in the native engine (@lenke/native), not the pure-TS engine`,
        { code: ErrorCode.InvalidGraphOp },
      );
    }

    // A hash or range index is keyed by exactly ONE property, and `const [key] = spec.keys`
    // quietly took the first and dropped the rest — so a two-key spec built a one-key index and
    // a KEYLESS one built an index under the key `undefined`. `IndexSpec.keys` is a bare
    // `string[]` here (the native package's is a discriminated union, so its arity is a compile
    // error), which is what leaves this to a runtime check. Native rejects both.
    if (spec.keys.length !== 1) {
      throw new LenkeError(
        `lenke: a ${spec.kind} index takes exactly one key, got ${spec.keys.length}`,
        { code: ErrorCode.InvalidGraphOp },
      );
    }

    const [key] = spec.keys;

    if (spec.on === 'vertex') {
      this.vertexPropertyIndex.createIndex(key);

      for (const vertex of this.verticesById.values()) {
        this.vertexPropertyIndex.addForKey(vertex, key, vertex.properties[key]);
      }
    } else {
      this.edgePropertyIndex.createIndex(key);

      for (const edge of this.edgesById.values()) {
        this.edgePropertyIndex.addForKey(edge, key, edge.properties[key]);
      }
    }
  };

  public dropVertexIndex = (key: string): void => {
    this.#snapshotSchemaForTx();

    // A unique constraint is index-backed; dropping its index would silently
    // downgrade enforcement (or lose it), so refuse — drop the constraint first.
    // (Byte-identical to the Rust core, which rejects the same.)
    for (const keys of this.vertexUniqueConstraints.values()) {
      if (keys.has(key)) {
        throw new LenkeError(
          `lenke: cannot drop the vertex index on '${key}' — it backs a unique constraint; drop the constraint first`,
          { code: ErrorCode.InvalidGraphOp },
        );
      }
    }

    this.vertexPropertyIndex.dropIndex(key);
  };

  public dropEdgeIndex = (key: string): void => {
    this.#snapshotSchemaForTx();

    // See dropVertexIndex: an edge unique constraint is index-backed, so refuse.
    for (const keys of this.edgeUniqueConstraints.values()) {
      if (keys.has(key)) {
        throw new LenkeError(
          `lenke: cannot drop the edge index on '${key}' — it backs a unique constraint; drop the constraint first`,
          { code: ErrorCode.InvalidGraphOp },
        );
      }
    }

    this.edgePropertyIndex.dropIndex(key);
  };

  /** The property keys currently indexed for vertices / edges. */
  public vertexIndexes = (): string[] => this.vertexPropertyIndex.indexedKeys();
  public edgeIndexes = (): string[] => this.edgePropertyIndex.indexedKeys();

  /** Vertices with `key === value`. Empty set if `key` isn't indexed. */
  public getVerticesByProperty = (key: string, value: unknown): Set<Vertex> => {
    return new Set(this.vertexPropertyIndex.equals(key, value) ?? []);
  };

  /** Vertices whose `key` falls within `bound`. Empty set if `key` isn't indexed. */
  public getVerticesByPropertyRange = (key: string, bound: RangeBound): Set<Vertex> => {
    return this.vertexPropertyIndex.range(key, bound) ?? new Set();
  };

  public getEdgesByProperty = (key: string, value: unknown): Set<Edge> => {
    return new Set(this.edgePropertyIndex.equals(key, value) ?? []);
  };

  public getEdgesByPropertyRange = (key: string, bound: RangeBound): Set<Edge> => {
    return this.edgePropertyIndex.range(key, bound) ?? new Set();
  };

  /**
   * Keep the vertex property index current after a property write actually
   * lands. Called by {@link Vertex} once a mutation clears its event guard, so
   * a prevented mutation never touches the index. No-ops for unindexed keys.
   */
  public reindexVertexProperty = (
    vertex: Vertex,
    key: string,
    oldValue: unknown,
    newValue: unknown,
  ): void => {
    this.vertexPropertyIndex.update(vertex, key, oldValue, newValue);
  };

  public reindexEdgeProperty = (
    edge: Edge,
    key: string,
    oldValue: unknown,
    newValue: unknown,
  ): void => {
    this.edgePropertyIndex.update(edge, key, oldValue, newValue);
  };

  /* Unique constraints (declared over `(label, property key)`) */
  // At most one live vertex carrying `label` may hold a given non-null scalar
  // value for `key`. Backed by the vertex property index (so lookups seek). This
  // is the Pattern-B primitive `_MERGE` keys on; byte-identical to the Rust core.
  // See docs/design/gql-extensions.md §3.

  private readonly vertexUniqueConstraints = new Map<string, Set<string>>();

  /**
   * A value participates in uniqueness only if it's a non-null scalar — null and
   * lists/objects are exempt (SQL: NULLs distinct), matching the Rust `IdxKey`
   * domain so both engines agree on what a constraint can bucket.
   */
  private isUniqueKeyable = (value: unknown): value is string | number | boolean =>
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    // Exclude NaN, matching PropertyIndex.isIndexable — else the declare-time dup
    // scan (a JS Set: NaN === NaN) rejects two NaNs while runtime enforcement (index-
    // backed, NaN not indexed) allows them, so the outcome depended on declare order.
    (typeof value === 'number' && !Number.isNaN(value));

  /* ── Vertex constraints (UNIQUE / REQUIRED / TYPE, declared over `(label, key)`) ──
   *
   * KEEP IN SYNC with the edge constraint block below, which mirrors these methods
   * almost line for line on the edge collections. A change here — a check, an error
   * code, a message, validation order, what is recorded for rollback — needs the same
   * change there, plus the matching test. See the note above the edge block.
   */

  /**
   * Declare a UNIQUE constraint on `(label, key)`. Creates the backing vertex
   * index if absent, then registers it. Idempotent. Throws
   * {@link ErrorCode.ConstraintViolation} if the current data already violates it
   * — an already-broken constraint is meaningless (as SQL rejects the unique
   * index build).
   */
  public createUniqueConstraint = (label: string, key: string): void => {
    this.#snapshotSchemaForTx();

    if (!this.vertexIndexes().includes(key)) {
      this.createIndex({ on: 'vertex', kind: 'hash', keys: [key] });
    }

    const seen = new Set<unknown>();

    for (const vertex of this.getVerticesByLabel(label)) {
      const value = vertex.properties[key];

      if (!this.isUniqueKeyable(value)) {
        continue;
      }

      if (seen.has(value)) {
        throw new LenkeError(
          'existing data already violates the unique constraint being declared',
          { code: ErrorCode.ConstraintViolation },
        );
      }

      seen.add(value);
    }

    let keys = this.vertexUniqueConstraints.get(label);

    if (!keys) {
      keys = new Set();
      this.vertexUniqueConstraints.set(label, keys);
    }

    keys.add(key);
  };

  /**
   * Drop a unique constraint. The backing index is left in place (drop it via
   * {@link dropVertexIndex} if unwanted). Idempotent.
   */
  public dropUniqueConstraint = (label: string, key: string): void => {
    this.#snapshotSchemaForTx();

    const keys = this.vertexUniqueConstraints.get(label);

    if (keys) {
      keys.delete(key);

      if (keys.size === 0) {
        this.vertexUniqueConstraints.delete(label);
      }
    }
  };

  /** Property keys under a unique constraint for `label` (sorted; empty if none). */
  public uniqueKeys = (label: string): string[] =>
    [...(this.vertexUniqueConstraints.get(label) ?? [])].sort();

  /** True iff `(label, key)` carries a unique constraint. */
  public hasUniqueConstraint = (label: string, key: string): boolean =>
    this.vertexUniqueConstraints.get(label)?.has(key) ?? false;

  /** Every declared unique constraint as sorted `[label, key]` pairs. */
  public uniqueConstraints = (): Array<[string, string]> =>
    [...this.vertexUniqueConstraints]
      .flatMap(([label, keys]) => [...keys].map((key): [string, string] => [label, key]))
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  // --- REQUIRED constraints --------------------------------
  // A required `(label, key)` means: every vertex carrying `label` must have a
  // present, non-null value under `key`. Enforced at the core mutation boundary
  // (addVertex + property removal/null-set + addLabel), so every write path —
  // direct API, GQL, Gremlin, ingest — is covered. Byte-identical to the Rust
  // core. Declarative (no closures), so it mirrors across engines like `unique`.

  private readonly vertexRequiredConstraints = new Map<string, Set<string>>();

  /** Is a value "present" for a required constraint? Absent (`undefined`) and
   *  `null` both fail; every other stored value (incl. `''`, `0`, `false`, `[]`)
   *  satisfies presence. */
  private isPresent = (value: unknown): boolean => value !== undefined && value !== null;

  /**
   * Declare a REQUIRED constraint on `(label, key)`. Idempotent. Throws
   * {@link ErrorCode.ConstraintViolation} if any existing vertex with `label`
   * lacks a present, non-null `key` — an already-violated constraint is
   * meaningless.
   */
  public createRequiredConstraint = (label: string, key: string): void => {
    this.#snapshotSchemaForTx();

    for (const vertex of this.getVerticesByLabel(label)) {
      if (!this.isPresent(vertex.properties[key])) {
        throw new LenkeError(
          `existing data already violates the required constraint being declared on (${label}, ${key})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    let keys = this.vertexRequiredConstraints.get(label);

    if (!keys) {
      keys = new Set();
      this.vertexRequiredConstraints.set(label, keys);
    }

    keys.add(key);
  };

  /** Drop a required constraint. Idempotent. */
  public dropRequiredConstraint = (label: string, key: string): void => {
    this.#snapshotSchemaForTx();

    const keys = this.vertexRequiredConstraints.get(label);

    if (keys) {
      keys.delete(key);

      if (keys.size === 0) {
        this.vertexRequiredConstraints.delete(label);
      }
    }
  };

  /** Property keys required for `label` (sorted; empty if none). */
  public requiredKeys = (label: string): string[] =>
    [...(this.vertexRequiredConstraints.get(label) ?? [])].sort();

  /** True iff `(label, key)` carries a required constraint. */
  public hasRequiredConstraint = (label: string, key: string): boolean =>
    this.vertexRequiredConstraints.get(label)?.has(key) ?? false;

  /** Every declared required constraint as sorted `[label, key]` pairs. */
  public requiredConstraints = (): Array<[string, string]> =>
    [...this.vertexRequiredConstraints]
      .flatMap(([label, keys]) => [...keys].map((key): [string, string] => [label, key]))
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  /**
   * The first `(label, key)` a new element with these `labels`/`properties`
   * would violate by omitting a required key, or `undefined` if all satisfied.
   */
  public missingRequired = (
    labels: Iterable<string>,
    properties: Readonly<Record<string, unknown>>,
  ): { label: string; key: string } | undefined => {
    if (this.vertexRequiredConstraints.size === 0 && this.vertexTypeNotNull.size === 0) {
      return undefined;
    }

    for (const label of labels) {
      // Required keys = declared required constraints UNION scalar `NOT NULL` keys.
      const keys = new Set([
        ...(this.vertexRequiredConstraints.get(label) ?? []),
        ...(this.vertexTypeNotNull.get(label) ?? []),
      ]);

      for (const key of keys) {
        if (!this.isPresent(properties[key])) {
          return { label, key };
        }
      }
    }

    return undefined;
  };

  /** True iff `key` is required by any of `vertex`'s labels (so it can't be
   *  removed or set to null). */
  public isRequiredKey = (vertex: Vertex, key: string): boolean => {
    if (this.vertexRequiredConstraints.size === 0 && this.vertexTypeNotNull.size === 0) {
      return false;
    }

    for (const label of vertex.labels) {
      if (
        this.vertexRequiredConstraints.get(label)?.has(key) ||
        this.vertexTypeNotNull.get(label)?.has(key)
      ) {
        return true;
      }
    }

    return false;
  };

  /**
   * Inside a transaction (or a rollback replay) the per-write constraint gates
   * defer to the commit-time recheck rather than throwing immediately. Returns
   * true if the caller should skip its inline check; records the touched vertex
   * so {@link runDeferredChecks} revisits it at commit (a replay records nothing).
   */
  /**
   * Can ANY commit-time vertex check fire? (item 2181)
   *
   * `runDeferredChecks` revisits every id in `txTouched` and asks exactly three questions —
   * `missingRequired`, `typeViolation`, `uniqueConflict` — plus the validator registry. Each reads only
   * the collections below, so when all seven are empty **there is nothing for the commit-time pass to
   * find**, and recording the id was pure cost.
   *
   * ALL SEVEN ARE LOAD-BEARING and the list is exhaustive by construction, read off what those three
   * predicates touch: `missingRequired` → required + typeNotNull; `typeViolation` → typeConstraints +
   * recordConstraints; `uniqueConflict` → uniqueConstraints; plus cardinality (a vertex lands in
   * `txTouched` from an EDGE write for exactly this check) and the validator registry. **Adding an
   * eighth constraint kind without adding it here would skip its deferred check.**
   *
   * Computed LIVE rather than memoized: a constraint created inside an open transaction would make a
   * cached flag stale, and seven `size` reads on empty maps are cheaper than the `Set.add` this replaces.
   */
  private get hasDeferrableVertexChecks(): boolean {
    return (
      this.vertexRequiredConstraints.size > 0 ||
      this.vertexTypeNotNull.size > 0 ||
      this.vertexTypeConstraints.size > 0 ||
      this.vertexRecordConstraints.size > 0 ||
      this.vertexUniqueConstraints.size > 0 ||
      this.vertexCardinalityConstraints.size > 0 ||
      this.validatorRegistry.size > 0
    );
  }

  private deferConstraint = (vertex: Vertex): boolean => {
    if (this.applyingUndo) {
      return true;
    }

    if (this.txDepth > 0) {
      /*
       * **THE RECORD IS SKIPPED WHEN NO COMMIT-TIME CHECK COULD READ IT** (item 2181). A profile of
       * `MATCH (a:Person) SET a.seen = 1` over 200,000 vertices put `deferConstraint` at **8.0%** and
       * `runDeferredChecks` at **5.4%** on a graph with ZERO constraints — 13.4% spent recording ids so a
       * commit-time pass could ask three questions that had no answers to find.
       *
       * The return value is unchanged: inside a transaction the inline gate is ALWAYS skipped, because
       * either the commit-time pass will do the work or there is no work. Only the bookkeeping is
       * conditional.
       */
      if (this.hasDeferrableVertexChecks) {
        this.txTouched.add(vertex.id);
      }

      return true;
    }

    return false;
  };

  /** Throw if setting `vertex.key = value` would null out a required key. Called
   *  by the property mutators so every write path is guarded, not just the API. */
  public assertRequiredOnSet = (vertex: Vertex, key: string, value: unknown): void => {
    if (this.deferConstraint(vertex)) {
      return;
    }

    if (!this.isPresent(value) && this.isRequiredKey(vertex, key)) {
      throw new LenkeError(`cannot set required property '${key}' to null`, {
        code: ErrorCode.ConstraintViolation,
      });
    }
  };

  /** Throw if removing `vertex.key` would drop a required key. */
  public assertRequiredOnRemove = (vertex: Vertex, key: string): void => {
    if (this.deferConstraint(vertex)) {
      return;
    }

    if (this.isRequiredKey(vertex, key)) {
      throw new LenkeError(`cannot remove required property '${key}'`, {
        code: ErrorCode.ConstraintViolation,
      });
    }
  };

  // --- TYPE constraints ------------------------------------
  // A type `(label, key, type)` means: every present, non-null value under `key`
  // on a vertex carrying `label` must be of the given scalar type. Null/absent
  // are exempt (a null has no type — use a `required` constraint for presence).
  // Enforced at the core mutation boundary; byte-identical to the Rust core.

  private readonly vertexTypeConstraints = new Map<string, Map<string, ScalarTypeName>>();

  private readonly vertexRecordConstraints = new Map<string, Map<string, TypeSpec>>();

  /** `label` → scalar keys declared `NOT NULL` (`string NOT NULL`). A `NOT NULL`
   *  key is REQUIRED (present + non-null); folded into the required checks. Kept
   *  separate from {@link vertexRequiredConstraints} so dropping the type
   *  constraint leaves an independently-declared required constraint intact. */
  private readonly vertexTypeNotNull = new Map<string, Set<string>>();

  /** The scalar type of a stored value, or `null` for null/absent/record
   *  (type-exempt from a scalar constraint — the record path governs maps). */
  private valueType = (v: unknown): ScalarTypeName | null => {
    if (v === undefined || v === null || isRecord(v)) {
      return null;
    }

    if (Array.isArray(v)) {
      return 'list';
    }

    const t = typeof v;

    if (t === 'string' || t === 'number' || t === 'boolean') {
      return t;
    }

    // Temporals carry a `kind` discriminant that IS the type name.
    if (typeof v === 'object' && 'kind' in v) {
      const k = v.kind;

      if (SCALARS.has(k as ScalarTypeName)) {
        return k as ScalarTypeName;
      }
    }

    return 'string'; // unreachable for a validated scalar value
  };

  /**
   * Declare a TYPE constraint on `(label, key)`. Idempotent (re-declaring
   * replaces). Throws {@link ErrorCode.ConstraintViolation} if any existing
   * vertex with `label` holds a present, non-null `key` of a different type.
   */
  public createTypeConstraint = (label: string, key: string, type: string): void => {
    this.#snapshotSchemaForTx();

    const parsed = parseTypeSpecWithNotNull(type);

    if (parsed === null) {
      throw new LenkeError(
        `unknown or malformed type '${type}' for the type constraint on (${label}, ${key})`,
        { code: ErrorCode.InvalidValue },
      );
    }

    const { spec, notNull } = parsed;

    for (const vertex of this.getVerticesByLabel(label)) {
      const v = vertex.properties[key];

      if (!valueMatches(v, spec, this.valueType)) {
        throw new LenkeError(
          `existing data already violates the type constraint being declared on (${label}, ${key})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      if (notNull && !this.isPresent(v)) {
        throw new LenkeError(
          `existing data already violates the NOT NULL constraint being declared on (${label}, ${key})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    const markNotNull = (): void => {
      if (!notNull) {
        return;
      }

      let nn = this.vertexTypeNotNull.get(label);

      if (!nn) {
        nn = new Set();
        this.vertexTypeNotNull.set(label, nn);
      }

      nn.add(key);
    };

    // Scalar → the existing map; a record / any-record shape → the parallel map.
    if (spec.kind === 'scalar') {
      let keys = this.vertexTypeConstraints.get(label);

      if (!keys) {
        keys = new Map();
        this.vertexTypeConstraints.set(label, keys);
      }

      keys.set(key, spec.type);
    } else {
      let keys = this.vertexRecordConstraints.get(label);

      if (!keys) {
        keys = new Map();
        this.vertexRecordConstraints.set(label, keys);
      }

      keys.set(key, spec);
    }

    markNotNull(); // record-level (or scalar) NOT NULL makes the property required
  };

  /** Drop a type constraint (scalar or record). Idempotent. Removes this
   *  constraint's `NOT NULL` (leaving any independent required constraint). */
  public dropTypeConstraint = (label: string, key: string): void => {
    this.#snapshotSchemaForTx();

    for (const map of [
      this.vertexTypeConstraints,
      this.vertexRecordConstraints,
      this.vertexTypeNotNull,
    ]) {
      const keys = map.get(label);

      if (keys) {
        keys.delete(key);

        if (keys.size === 0) {
          map.delete(label);
        }
      }
    }
  };

  /** The declared type for `(label, key)`, or `undefined`. */
  public typeConstraint = (label: string, key: string): ScalarTypeName | undefined =>
    this.vertexTypeConstraints.get(label)?.get(key);

  /** Every declared type constraint as sorted `[label, key, type]` triples. */
  public typeConstraints = (): Array<[string, string, ScalarTypeName]> =>
    [...this.vertexTypeConstraints]
      .flatMap(([label, keys]) =>
        [...keys].map(([key, type]): [string, string, ScalarTypeName] => [label, key, type]),
      )
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  /**
   * The first type violation a new element with these `labels`/`properties`
   * would cause, or `undefined`. Null/absent values are exempt.
   */
  public typeViolation = (
    labels: Iterable<string>,
    properties: Readonly<Record<string, unknown>>,
  ): { label: string; key: string; expected: ScalarTypeName; got: ScalarTypeName } | undefined => {
    if (this.vertexTypeConstraints.size === 0 && this.vertexRecordConstraints.size === 0) {
      return undefined;
    }

    for (const label of labels) {
      const cs = this.vertexTypeConstraints.get(label);

      if (cs) {
        for (const [key, type] of cs) {
          const got = this.valueType(properties[key]);

          if (got !== null && got !== type) {
            return { label, key, expected: type, got };
          }
        }
      }

      const rs = this.vertexRecordConstraints.get(label);

      if (rs) {
        for (const [key, spec] of rs) {
          if (key in properties && !valueMatches(properties[key], spec, this.valueType)) {
            return { label, key, expected: 'string', got: 'string' }; // shape mismatch
          }
        }
      }
    }

    return undefined;
  };

  /** Throw if setting `vertex.key = value` would break a type constraint. Null
   *  is exempt (a null has no type — `required` governs presence). */
  public assertTypeOnSet = (vertex: Vertex, key: string, value: unknown): void => {
    if (this.deferConstraint(vertex)) {
      return;
    }

    if (this.vertexTypeConstraints.size === 0 && this.vertexRecordConstraints.size === 0) {
      return;
    }

    // Record constraints: the value must match the declared shape (a null is
    // exempt via `valueMatches`).
    for (const label of vertex.labels) {
      const spec = this.vertexRecordConstraints.get(label)?.get(key);

      if (spec && !valueMatches(value, spec, this.valueType)) {
        throw new LenkeError(
          `property '${key}' must match the declared record type on '${label}'`,
          {
            code: ErrorCode.ConstraintViolation,
          },
        );
      }
    }

    // Scalar constraints: a non-scalar (null/record) has no scalar type → exempt.
    const got = this.valueType(value);

    if (got === null) {
      return;
    }

    for (const label of vertex.labels) {
      const type = this.vertexTypeConstraints.get(label)?.get(key);

      if (type && got !== type) {
        throw new LenkeError(`property '${key}' must be ${type} on '${label}', got ${got}`, {
          code: ErrorCode.ConstraintViolation,
        });
      }
    }
  };

  /**
   * Throw if setting `vertex.key = value` would collide with another vertex
   * under a unique constraint. Called from the property-write chokepoint so the
   * direct API enforces the same invariant the GQL `SET` path does.
   */
  public assertUniqueOnSet = (vertex: Vertex, key: string, value: unknown): void => {
    if (this.deferConstraint(vertex)) {
      return;
    }

    const conflict = this.uniqueConflictOnSet(vertex, key, value);

    if (conflict) {
      throw new LenkeError(
        `unique constraint on '${conflict.label}.${key}' violated by value ${JSON.stringify(value)}`,
        { code: ErrorCode.ConstraintViolation },
      );
    }
  };

  /**
   * The single live vertex carrying `label` whose `key === value`, if any (≤1
   * under the constraint). The `_MERGE` create-vs-update decision. Null/list
   * values yield `undefined` (exempt).
   */
  public uniqueLookup = (label: string, key: string, value: unknown): Vertex | undefined => {
    if (!this.isUniqueKeyable(value)) {
      return undefined;
    }

    for (const vertex of this.vertexPropertyIndex.equals(key, value) ?? []) {
      if (vertex.hasLabel(label)) {
        return vertex;
      }
    }

    return undefined;
  };

  /**
   * If adding a vertex with `labels` + `properties` would break a unique
   * constraint, the offending `{ label, key, existing }`. Drives INSERT
   * enforcement; `exclude` skips one vertex. Only constrained keys present with a
   * non-null scalar value are checked.
   */
  public uniqueConflict = (
    labels: Iterable<string>,
    properties: Readonly<Record<string, unknown>>,
    exclude?: Vertex,
  ): { label: string; key: string; existing: Vertex } | undefined => {
    if (this.vertexUniqueConstraints.size === 0) {
      return undefined;
    }

    for (const label of labels) {
      for (const key of this.uniqueKeys(label)) {
        if (!(key in properties)) {
          continue;
        }

        const value = properties[key];

        if (!this.isUniqueKeyable(value)) {
          continue;
        }

        for (const vertex of this.vertexPropertyIndex.equals(key, value) ?? []) {
          if (vertex !== exclude && vertex.hasLabel(label)) {
            return { label, key, existing: vertex };
          }
        }
      }
    }

    return undefined;
  };

  /**
   * If setting `vertex.key = value` would break a unique constraint on one of
   * `vertex`'s labels, the offending `{ label, existing }`.
   */
  public uniqueConflictOnSet = (
    vertex: Vertex,
    key: string,
    value: unknown,
  ): { label: string; existing: Vertex } | undefined => {
    if (this.vertexUniqueConstraints.size === 0 || !this.isUniqueKeyable(value)) {
      return undefined;
    }

    for (const [label, keys] of this.vertexUniqueConstraints) {
      if (!keys.has(key) || !vertex.hasLabel(label)) {
        continue;
      }

      for (const other of this.vertexPropertyIndex.equals(key, value) ?? []) {
        if (other !== vertex && other.hasLabel(label)) {
          return { label, existing: other };
        }
      }
    }

    return undefined;
  };

  // --- EDGE constraints (edge types) ------------------------
  // A direct mirror of the vertex unique/required/type constraints, keyed by edge
  // TYPE instead of node label, enforced against each edge's properties and the
  // edge property index. Byte-identical to the Rust core. Enforcement is at the
  // core mutation boundary (addEdge gate + Edge property asserts + addLabelToEdge),
  // and defers to commit inside a transaction exactly like the vertex ones.

  private readonly edgeUniqueConstraints = new Map<string, Set<string>>();
  private readonly edgeRequiredConstraints = new Map<string, Set<string>>();
  private readonly edgeTypeConstraints = new Map<string, Map<string, ScalarTypeName>>();
  private readonly edgeRecordConstraints = new Map<string, Map<string, TypeSpec>>();

  /** Edge-type → scalar keys declared `NOT NULL`. Edge analogue of
   *  {@link vertexTypeNotNull}. */
  private readonly edgeTypeNotNull = new Map<string, Set<string>>();

  /**
   * Inside a transaction (or a rollback replay) the per-write edge-constraint
   * gates defer to the commit-time recheck. Returns true if the caller should skip
   * its inline check; records the touched edge so {@link runDeferredChecks}
   * revisits it at commit (a replay records nothing). Edge analogue of
   * {@link deferConstraint}.
   */
  /**
   * Can ANY commit-time EDGE check fire? (item 3350, the edge twin of item 2181's `hasDeferrableVertexChecks`)
   *
   * `runDeferredChecks` revisits every id in `txTouchedEdges` and asks four questions, each reading only the
   * collections below: `edgeMissingRequired` → required + typeNotNull; `edgeTypeViolation` → typeConstraints +
   * recordConstraints; `edgeUniqueConflict` → uniqueConstraints; `validatorViolationOf` → the validator registry.
   * When all six are empty there is nothing to find. **Adding an edge constraint kind without adding it here would
   * skip its deferred check.** Computed LIVE, as the vertex twin is: a constraint created inside an open transaction
   * must not see a stale flag.
   */
  private get hasDeferrableEdgeChecks(): boolean {
    return (
      this.edgeRequiredConstraints.size > 0 ||
      this.edgeTypeNotNull.size > 0 ||
      this.edgeTypeConstraints.size > 0 ||
      this.edgeRecordConstraints.size > 0 ||
      this.edgeUniqueConstraints.size > 0 ||
      this.validatorRegistry.size > 0
    );
  }

  private deferEdgeConstraint = (edge: Edge): boolean => {
    if (this.applyingUndo) {
      return true;
    }

    if (this.txDepth > 0) {
      /*
       * THE RECORD IS SKIPPED WHEN NO COMMIT-TIME EDGE CHECK COULD READ IT (item 3350). Item 2181 guarded the vertex
       * twin and left this one: `MATCH (a:Q)-[r:E]->(b) SET r.w2 = r.w * 2` over 400,000 edges on a graph with ZERO
       * constraints spent 21% in `commitTransaction` (`runDeferredChecks` re-reading every edge) and 6% here, plus
       * the GC of a 400,000-id Set. The return value is unchanged: the inline gate is always skipped in a
       * transaction; only the bookkeeping is conditional.
       */
      if (this.hasDeferrableEdgeChecks) {
        this.txTouchedEdges.add(edge.id);
      }

      return true;
    }

    return false;
  };

  /* ── Edge constraints (UNIQUE / REQUIRED / TYPE, declared over `(edge type, key)`) ──
   *
   * KEEP IN SYNC with the vertex constraint block above. What follows to the end of
   * the TYPE-constraint section mirrors the vertex methods almost line for line, on
   * `edgesById` / `edgeUniqueConstraints` / `txTouchedEdges` instead of their vertex
   * counterparts, and the native engine names the pair the same way on purpose (see
   * `createUniqueConstraint` vs `createEdgeUniqueConstraint` in @lenke/native).
   *
   * The duplication is deliberate — the two are parallel by design, and collapsing
   * them behind a shared generic would make each one harder to read than it is to
   * maintain. The cost is drift: a correctness fix applied to one half and not the
   * other is invisible, because each half is independently correct-looking and the
   * tests for one say nothing about the other. So when you change ANYTHING in either
   * block — a check, an error code, a message, the order of validation, what gets
   * recorded for rollback — make the same change in its twin, and add the matching
   * test on both sides.
   */

  /**
   * Declare a UNIQUE constraint on `(edgeType, key)`. Creates the backing edge
   * index if absent. Idempotent. Throws {@link ErrorCode.ConstraintViolation} if
   * the current data already violates it.
   */
  public createEdgeUniqueConstraint = (edgeType: string, key: string): void => {
    this.#snapshotSchemaForTx();

    if (!this.edgeIndexes().includes(key)) {
      this.createIndex({ on: 'edge', kind: 'hash', keys: [key] });
    }

    const seen = new Set<unknown>();

    for (const edge of this.getEdgesByLabel(edgeType)) {
      const value = edge.properties[key];

      if (!this.isUniqueKeyable(value)) {
        continue;
      }

      if (seen.has(value)) {
        throw new LenkeError(
          'existing data already violates the edge unique constraint being declared',
          { code: ErrorCode.ConstraintViolation },
        );
      }

      seen.add(value);
    }

    let keys = this.edgeUniqueConstraints.get(edgeType);

    if (!keys) {
      keys = new Set();
      this.edgeUniqueConstraints.set(edgeType, keys);
    }

    keys.add(key);
  };

  /** Drop an edge unique constraint. The backing index is left in place. Idempotent. */
  public dropEdgeUniqueConstraint = (edgeType: string, key: string): void => {
    this.#snapshotSchemaForTx();

    const keys = this.edgeUniqueConstraints.get(edgeType);

    if (keys) {
      keys.delete(key);

      if (keys.size === 0) {
        this.edgeUniqueConstraints.delete(edgeType);
      }
    }
  };

  /** Property keys under a unique constraint for `edgeType` (sorted; empty if none). */
  public edgeUniqueKeys = (edgeType: string): string[] =>
    [...(this.edgeUniqueConstraints.get(edgeType) ?? [])].sort();

  /** True iff `(edgeType, key)` carries a unique constraint. */
  public hasEdgeUniqueConstraint = (edgeType: string, key: string): boolean =>
    this.edgeUniqueConstraints.get(edgeType)?.has(key) ?? false;

  /** Every declared edge unique constraint as sorted `[edgeType, key]` pairs. */
  public edgeUniqueConstraintList = (): Array<[string, string]> =>
    [...this.edgeUniqueConstraints]
      .flatMap(([edgeType, keys]) => [...keys].map((key): [string, string] => [edgeType, key]))
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  /**
   * If adding an edge with `labels` + `properties` would break a unique
   * constraint, the offending `{ label, key, existing }`. Only constrained keys
   * present with a non-null scalar value are checked. `exclude` skips one edge.
   */
  public edgeUniqueConflict = (
    labels: Iterable<string>,
    properties: Readonly<Record<string, unknown>>,
    exclude?: Edge,
  ): { label: string; key: string; existing: Edge } | undefined => {
    if (this.edgeUniqueConstraints.size === 0) {
      return undefined;
    }

    for (const label of labels) {
      for (const key of this.edgeUniqueKeys(label)) {
        if (!(key in properties)) {
          continue;
        }

        const value = properties[key];

        if (!this.isUniqueKeyable(value)) {
          continue;
        }

        for (const edge of this.edgePropertyIndex.equals(key, value) ?? []) {
          if (edge !== exclude && edge.hasLabel(label)) {
            return { label, key, existing: edge };
          }
        }
      }
    }

    return undefined;
  };

  /**
   * If setting `edge.key = value` would break a unique constraint on one of
   * `edge`'s types, the offending `{ label, existing }`.
   */
  public edgeUniqueConflictOnSet = (
    edge: Edge,
    key: string,
    value: unknown,
  ): { label: string; existing: Edge } | undefined => {
    if (this.edgeUniqueConstraints.size === 0 || !this.isUniqueKeyable(value)) {
      return undefined;
    }

    for (const [label, keys] of this.edgeUniqueConstraints) {
      if (!keys.has(key) || !edge.hasLabel(label)) {
        continue;
      }

      for (const other of this.edgePropertyIndex.equals(key, value) ?? []) {
        if (other !== edge && other.hasLabel(label)) {
          return { label, existing: other };
        }
      }
    }

    return undefined;
  };

  /**
   * Throw if setting `edge.key = value` would collide with another edge under a
   * unique constraint. Called from the edge property-write chokepoint.
   */
  public assertEdgeUniqueOnSet = (edge: Edge, key: string, value: unknown): void => {
    if (this.deferEdgeConstraint(edge)) {
      return;
    }

    const conflict = this.edgeUniqueConflictOnSet(edge, key, value);

    if (conflict) {
      throw new LenkeError(
        `unique constraint on edge type '${conflict.label}.${key}' violated by value ${JSON.stringify(value)}`,
        { code: ErrorCode.ConstraintViolation },
      );
    }
  };

  /* Edge REQUIRED constraints */

  /**
   * Declare a REQUIRED constraint on `(edgeType, key)`. Idempotent. Throws
   * {@link ErrorCode.ConstraintViolation} if any existing edge of `edgeType`
   * lacks a present, non-null `key`.
   */
  public createEdgeRequiredConstraint = (edgeType: string, key: string): void => {
    this.#snapshotSchemaForTx();

    for (const edge of this.getEdgesByLabel(edgeType)) {
      if (!this.isPresent(edge.properties[key])) {
        throw new LenkeError(
          `existing data already violates the edge required constraint being declared on (${edgeType}, ${key})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    let keys = this.edgeRequiredConstraints.get(edgeType);

    if (!keys) {
      keys = new Set();
      this.edgeRequiredConstraints.set(edgeType, keys);
    }

    keys.add(key);
  };

  /** Drop an edge required constraint. Idempotent. */
  public dropEdgeRequiredConstraint = (edgeType: string, key: string): void => {
    this.#snapshotSchemaForTx();

    const keys = this.edgeRequiredConstraints.get(edgeType);

    if (keys) {
      keys.delete(key);

      if (keys.size === 0) {
        this.edgeRequiredConstraints.delete(edgeType);
      }
    }
  };

  /** Property keys required for `edgeType` (sorted; empty if none). */
  public edgeRequiredKeys = (edgeType: string): string[] =>
    [...(this.edgeRequiredConstraints.get(edgeType) ?? [])].sort();

  /** True iff `(edgeType, key)` carries a required constraint. */
  public hasEdgeRequiredConstraint = (edgeType: string, key: string): boolean =>
    this.edgeRequiredConstraints.get(edgeType)?.has(key) ?? false;

  /** Every declared edge required constraint as sorted `[edgeType, key]` pairs. */
  public edgeRequiredConstraintList = (): Array<[string, string]> =>
    [...this.edgeRequiredConstraints]
      .flatMap(([edgeType, keys]) => [...keys].map((key): [string, string] => [edgeType, key]))
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  /**
   * The first `(edgeType, key)` a new edge with these `labels`/`properties` would
   * violate by omitting a required key, or `undefined`.
   */
  public edgeMissingRequired = (
    labels: Iterable<string>,
    properties: Readonly<Record<string, unknown>>,
  ): { label: string; key: string } | undefined => {
    if (this.edgeRequiredConstraints.size === 0 && this.edgeTypeNotNull.size === 0) {
      return undefined;
    }

    for (const label of labels) {
      const keys = new Set([
        ...(this.edgeRequiredConstraints.get(label) ?? []),
        ...(this.edgeTypeNotNull.get(label) ?? []),
      ]);

      for (const key of keys) {
        if (!this.isPresent(properties[key])) {
          return { label, key };
        }
      }
    }

    return undefined;
  };

  /** True iff `key` is required by any of `edge`'s types (so it can't be removed
   *  or set to null). */
  public isEdgeRequiredKey = (edge: Edge, key: string): boolean => {
    if (this.edgeRequiredConstraints.size === 0 && this.edgeTypeNotNull.size === 0) {
      return false;
    }

    for (const label of edge.labels) {
      if (this.edgeTypeNotNull.get(label)?.has(key)) {
        return true;
      }

      if (this.edgeRequiredConstraints.get(label)?.has(key)) {
        return true;
      }
    }

    return false;
  };

  /** Throw if setting `edge.key = value` would null out a required key. */
  public assertEdgeRequiredOnSet = (edge: Edge, key: string, value: unknown): void => {
    if (this.deferEdgeConstraint(edge)) {
      return;
    }

    if (!this.isPresent(value) && this.isEdgeRequiredKey(edge, key)) {
      throw new LenkeError(`cannot set required edge property '${key}' to null`, {
        code: ErrorCode.ConstraintViolation,
      });
    }
  };

  /** Throw if removing `edge.key` would drop a required key. */
  public assertEdgeRequiredOnRemove = (edge: Edge, key: string): void => {
    if (this.deferEdgeConstraint(edge)) {
      return;
    }

    if (this.isEdgeRequiredKey(edge, key)) {
      throw new LenkeError(`cannot remove required edge property '${key}'`, {
        code: ErrorCode.ConstraintViolation,
      });
    }
  };

  /* Edge TYPE constraints */

  /**
   * Declare a TYPE constraint on `(edgeType, key)`. Idempotent (re-declaring
   * replaces). Throws {@link ErrorCode.InvalidValue} for an unknown scalar type,
   * or {@link ErrorCode.ConstraintViolation} if any existing edge of `edgeType`
   * holds a present, non-null `key` of a different type.
   */
  public createEdgeTypeConstraint = (edgeType: string, key: string, type: string): void => {
    this.#snapshotSchemaForTx();

    const parsed = parseTypeSpecWithNotNull(type);

    if (parsed === null) {
      throw new LenkeError(
        `unknown or malformed type '${type}' for the edge type constraint on (${edgeType}, ${key})`,
        { code: ErrorCode.InvalidValue },
      );
    }

    const { spec, notNull } = parsed;

    for (const edge of this.getEdgesByLabel(edgeType)) {
      const v = edge.properties[key];

      if (!valueMatches(v, spec, this.valueType)) {
        throw new LenkeError(
          `existing data already violates the edge type constraint being declared on (${edgeType}, ${key})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      if (notNull && !this.isPresent(v)) {
        throw new LenkeError(
          `existing data already violates the NOT NULL constraint being declared on (${edgeType}, ${key})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    const markNotNull = (): void => {
      if (!notNull) {
        return;
      }

      let nn = this.edgeTypeNotNull.get(edgeType);

      if (!nn) {
        nn = new Set();
        this.edgeTypeNotNull.set(edgeType, nn);
      }

      nn.add(key);
    };

    if (spec.kind === 'scalar') {
      let keys = this.edgeTypeConstraints.get(edgeType);

      if (!keys) {
        keys = new Map();
        this.edgeTypeConstraints.set(edgeType, keys);
      }

      keys.set(key, spec.type);
    } else {
      let keys = this.edgeRecordConstraints.get(edgeType);

      if (!keys) {
        keys = new Map();
        this.edgeRecordConstraints.set(edgeType, keys);
      }

      keys.set(key, spec);
    }

    markNotNull();
  };

  /** Drop an edge type constraint (scalar or record). Idempotent. */
  public dropEdgeTypeConstraint = (edgeType: string, key: string): void => {
    this.#snapshotSchemaForTx();

    for (const map of [
      this.edgeTypeConstraints,
      this.edgeRecordConstraints,
      this.edgeTypeNotNull,
    ]) {
      const keys = map.get(edgeType);

      if (keys) {
        keys.delete(key);

        if (keys.size === 0) {
          map.delete(edgeType);
        }
      }
    }
  };

  /** The declared type for `(edgeType, key)`, or `undefined`. */
  public edgeTypeConstraint = (edgeType: string, key: string): ScalarTypeName | undefined =>
    this.edgeTypeConstraints.get(edgeType)?.get(key);

  /** Every declared edge type constraint as sorted `[edgeType, key, type]` triples. */
  public edgeTypeConstraintList = (): Array<[string, string, ScalarTypeName]> =>
    [...this.edgeTypeConstraints]
      .flatMap(([edgeType, keys]) =>
        [...keys].map(([key, type]): [string, string, ScalarTypeName] => [edgeType, key, type]),
      )
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  /**
   * The first type violation a new edge with these `labels`/`properties` would
   * cause, or `undefined`. Null/absent values are exempt.
   */
  public edgeTypeViolation = (
    labels: Iterable<string>,
    properties: Readonly<Record<string, unknown>>,
  ): { label: string; key: string; expected: ScalarTypeName; got: ScalarTypeName } | undefined => {
    if (this.edgeTypeConstraints.size === 0 && this.edgeRecordConstraints.size === 0) {
      return undefined;
    }

    for (const label of labels) {
      const cs = this.edgeTypeConstraints.get(label);

      if (cs) {
        for (const [key, type] of cs) {
          const got = this.valueType(properties[key]);

          if (got !== null && got !== type) {
            return { label, key, expected: type, got };
          }
        }
      }

      const rs = this.edgeRecordConstraints.get(label);

      if (rs) {
        for (const [key, spec] of rs) {
          if (key in properties && !valueMatches(properties[key], spec, this.valueType)) {
            return { label, key, expected: 'string', got: 'string' };
          }
        }
      }
    }

    return undefined;
  };

  /** Throw if setting `edge.key = value` would break a type constraint. Null is
   *  exempt (a null has no type — `required` governs presence). */
  public assertEdgeTypeOnSet = (edge: Edge, key: string, value: unknown): void => {
    if (this.deferEdgeConstraint(edge)) {
      return;
    }

    if (this.edgeTypeConstraints.size === 0 && this.edgeRecordConstraints.size === 0) {
      return;
    }

    for (const label of edge.labels) {
      const spec = this.edgeRecordConstraints.get(label)?.get(key);

      if (spec && !valueMatches(value, spec, this.valueType)) {
        throw new LenkeError(
          `property '${key}' must match the declared record type on edge type '${label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    const got = this.valueType(value);

    if (got === null) {
      return;
    }

    for (const label of edge.labels) {
      const type = this.edgeTypeConstraints.get(label)?.get(key);

      if (type && got !== type) {
        throw new LenkeError(
          `property '${key}' must be ${type} on edge type '${label}', got ${got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }
  };

  // --- CARDINALITY constraints (degree bounds) --------------
  // A cardinality constraint bounds the DEGREE of each vertex carrying `label`
  // over `edgeType` in `direction` (out = the vertex is the edge source; in =
  // the target): for every such vertex V, `min <= degree(V) <= max`. "exactly
  // one" = min:1,max:1; "at most one" = min:0,max:1; "at least one" = min:1,
  // max:null. A self-loop (V—[e]->V) counts once for out AND once for in (it
  // appears in both adjacency directions), matching the Rust core.
  //
  // Enforcement splits by satisfiability at a single write (see docs/design/transactions.md):
  //   - MAX is reachable by one write, so it's eager on a bare `addEdge` outside
  //     a transaction (the over-the-limit edge throws) and deferred to commit
  //     inside one.
  //   - MIN is NOT reachable by one write (a fresh vertex has degree 0), so it is
  //     commit-time ONLY, checked in `runDeferredChecks` against touched vertices.
  //     Every GQL statement auto-commits and `transaction(fn)` commits at the end,
  //     so those are min's enforcement boundaries. A bare `addVertex(...)` outside
  //     any transaction has NO commit boundary, so it does not trip a min check —
  //     intended: min inherently needs a second write (the edge), which is why
  //     Transactions were its prerequisite. Declaring the constraint scans existing data.

  private readonly vertexCardinalityConstraints = new Map<string, CardinalityConstraint>();

  /** Composite registry key for a `(label, edgeType, direction)` cardinality constraint. */
  private cardKey = (label: string, edgeType: string, direction: 'out' | 'in'): string =>
    `${label} ${edgeType} ${direction}`;

  // Both read the vertex's cached adjacency box rather than hashing its id into the graph's map
  // — see `Vertex.adjFrom`. Audit item 311 measured these two lines at **35.78ms of the 48.0ms
  // `traverse 1-hop + filter` row**, 445ns a vertex when every vertex passes the gate and ~1100
  // when the passing set is strided, which is cache behaviour and not arithmetic. Item 321 priced
  // the box at 3.7x on the access pattern.

  /** Number of `edgeType` edges for which `vertex` is the SOURCE (out-degree). */
  public outDegree = (vertex: Vertex, edgeType: string): number =>
    vertex.adjFrom?.get(edgeType)?.size ?? 0;

  /** Number of `edgeType` edges for which `vertex` is the TARGET (in-degree). */
  public inDegree = (vertex: Vertex, edgeType: string): number =>
    vertex.adjTo?.get(edgeType)?.size ?? 0;

  /**
   * Declare a CARDINALITY constraint bounding the degree of every vertex carrying
   * `label` over `edgeType` in `direction`. Re-declaring `(label, edgeType,
   * direction)` replaces the bounds. Throws {@link ErrorCode.ConstraintViolation}
   * if any existing vertex already violates `min`/`max` (mirrors unique/required).
   */
  public createCardinalityConstraint = (
    label: string,
    edgeType: string,
    direction: 'out' | 'in',
    min: number,
    max: number | null,
  ): void => {
    this.#snapshotSchemaForTx();

    for (const vertex of this.getVerticesByLabel(label)) {
      const degree =
        direction === 'out' ? this.outDegree(vertex, edgeType) : this.inDegree(vertex, edgeType);

      if (degree < min || (max !== null && degree > max)) {
        throw new LenkeError(
          `existing data already violates the cardinality constraint being declared on '${label}' (${edgeType} ${direction})`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    this.vertexCardinalityConstraints.set(this.cardKey(label, edgeType, direction), {
      label,
      edgeType,
      direction,
      min,
      max,
    });
  };

  /** Drop a cardinality constraint on `(label, edgeType, direction)`. Idempotent. */
  public dropCardinalityConstraint = (
    label: string,
    edgeType: string,
    direction: 'out' | 'in',
  ): void => {
    this.#snapshotSchemaForTx();
    this.vertexCardinalityConstraints.delete(this.cardKey(label, edgeType, direction));
  };

  /** Every declared cardinality constraint, sorted by `(label, edgeType, direction)`. */
  public cardinalityConstraints = (): CardinalityConstraint[] =>
    [...this.vertexCardinalityConstraints.values()].sort((a, b) => {
      if (a.label !== b.label) {
        return a.label.localeCompare(b.label);
      }

      if (a.edgeType !== b.edgeType) {
        return a.edgeType.localeCompare(b.edgeType);
      }

      return a.direction.localeCompare(b.direction);
    });

  /**
   * The first cardinality constraint `vertex` currently violates (degree below
   * `min` or above `max`), or `undefined`. The commit-time / declare-time check.
   */
  private cardinalityViolationOf = (vertex: Vertex): CardinalityConstraint | undefined => {
    for (const c of this.vertexCardinalityConstraints.values()) {
      if (!vertex.hasLabel(c.label)) {
        continue;
      }

      const degree =
        c.direction === 'out'
          ? this.outDegree(vertex, c.edgeType)
          : this.inDegree(vertex, c.edgeType);

      if (degree < c.min || (c.max !== null && degree > c.max)) {
        return c;
      }
    }

    return undefined;
  };

  /**
   * The first MAX cardinality constraint the about-to-be-inserted `edge` would
   * push its constrained endpoint over, or `undefined`. Called from
   * {@link insertEdge} before the edge is indexed, so each endpoint's degree is
   * still pre-insert — hence `+ 1`.
   */
  private cardinalityMaxExceededOnAdd = (
    from: Vertex,
    to: Vertex,
    edgeLabels: Set<string>,
  ): CardinalityConstraint | undefined => {
    for (const c of this.vertexCardinalityConstraints.values()) {
      if (c.max === null || !edgeLabels.has(c.edgeType)) {
        continue;
      }

      if (c.direction === 'out') {
        if (from.hasLabel(c.label) && this.outDegree(from, c.edgeType) + 1 > c.max) {
          return c;
        }
      } else if (to.hasLabel(c.label) && this.inDegree(to, c.edgeType) + 1 > c.max) {
        return c;
      }
    }

    return undefined;
  };

  /**
   * Cardinality gate for an edge insert. Outside a transaction, enforce MAX
   * eagerly (a single edge can push a degree over its bound). Inside one, record
   * both endpoints as touched so {@link runDeferredChecks} re-checks min AND max
   * at commit. A rollback replay skips entirely (restores known-good state).
   */
  private cardinalityGateOnInsert = (edge: Edge): void => {
    if (this.vertexCardinalityConstraints.size === 0 || this.applyingUndo) {
      return;
    }

    if (this.txDepth > 0) {
      this.txTouched.add(edge.fromId);
      this.txTouched.add(edge.toId);

      return;
    }

    const exceeded = this.cardinalityMaxExceededOnAdd(edge.from, edge.to, edge.labels);

    if (exceeded) {
      throw new LenkeError(
        `cardinality constraint on '${exceeded.label}' (${exceeded.edgeType} ${exceeded.direction}) violated: degree would exceed max ${exceeded.max}`,
        { code: ErrorCode.ConstraintViolation },
      );
    }
  };

  /**
   * Note both endpoints of a removed edge for the commit-time cardinality
   * recheck (their degree dropped, possibly below `min`). No-op outside a
   * transaction — a bare `removeEdge` has no commit boundary, so min is not
   * enforced there — or during a rollback replay.
   */
  private cardinalityNoteOnRemove = (edge: Edge): void => {
    if (this.vertexCardinalityConstraints.size === 0 || this.applyingUndo || this.txDepth === 0) {
      return;
    }

    this.txTouched.add(edge.fromId);
    this.txTouched.add(edge.toId);
  };

  // --- VALIDATORS (custom GQL-predicate constraints) ---------
  // A validator attaches a GQL boolean expression to a label (vertex label OR
  // edge type — one string namespace): every element carrying `label` must
  // satisfy the predicate, with the element bound to `varName`. SQL-`CHECK`
  // semantics — a write is rejected only when the predicate is a *definite*
  // `false`; a `null`/unknown result passes (an absent optional property is not a
  // violation). Enforced at the core mutation boundary (addVertex / insertEdge
  // gates) and deferred to commit inside a transaction (via the same touched-set
  // machinery the other constraints use), so every write path is covered.
  //
  // Core cannot parse or evaluate a GQL expression, so `@lenke/gql` owns the
  // public `createValidator`: it parses+compiles the predicate into the closure
  // registered here. The Rust core stores the predicate STRING and evaluates it
  // in its own byte-identical GQL evaluator — the same predicate accepts/rejects
  // identically on both engines.

  private readonly validatorRegistry = new Map<string, ValidatorEntry[]>();

  /**
   * Register a compiled VALIDATOR predicate on `label`. Appends (a label may
   * carry several validators). Declare-time scan: rejects
   * ({@link ErrorCode.ConstraintViolation}) if any existing element carrying
   * `label` — vertex OR edge — currently evaluates to a definite `false` (an
   * already-violated validator is meaningless, mirroring unique/required/type/
   * cardinality). Called by `@lenke/gql`'s `createValidator`, which supplies the
   * parsed+compiled `fn`; core never parses the predicate itself.
   */
  public registerValidator = (
    label: string,
    varName: string,
    src: string,
    fn: ValidatorFn,
  ): void => {
    this.#snapshotSchemaForTx();

    for (const element of [...this.getVerticesByLabel(label), ...this.getEdgesByLabel(label)]) {
      if (fn(element) === false) {
        throw new LenkeError(
          `existing data already violates the validator '${src}' being declared on '${label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }
    }

    let list = this.validatorRegistry.get(label);

    if (!list) {
      list = [];
      this.validatorRegistry.set(label, list);
    }

    list.push({ varName, src, fn });
  };

  /** Drop every validator declared on `label`. Idempotent. */
  public dropValidator = (label: string): void => {
    this.#snapshotSchemaForTx();

    this.validatorRegistry.delete(label);
  };

  /**
   * Every declared validator as `{ label, varName, src }`, sorted by
   * `(label, src)`. The compiled predicate closure is internal (not exposed).
   */
  public validators = (): ValidatorInfo[] =>
    [...this.validatorRegistry]
      .flatMap(([label, entries]) =>
        entries.map((e): ValidatorInfo => ({ label, varName: e.varName, src: e.src })),
      )
      .sort((a, b) =>
        a.label === b.label ? a.src.localeCompare(b.src) : a.label.localeCompare(b.label),
      );

  /**
   * The first validator `element` (vertex or edge) currently fails — a *definite*
   * `false` over any label it carries — or `undefined`. A `null`/unknown result
   * passes (SQL-`CHECK`). The per-write / declare-time / commit-time check.
   */
  private validatorViolationOf = (
    element: Vertex | Edge,
  ): { label: string; src: string } | undefined => {
    if (this.validatorRegistry.size === 0) {
      return undefined;
    }

    for (const label of element.labels) {
      for (const entry of this.validatorRegistry.get(label) ?? []) {
        if (entry.fn(element) === false) {
          return { label, src: entry.src };
        }
      }
    }

    return undefined;
  };

  /* Graph-level INVARIANTS (cross-write assertions) */
  //
  // An invariant is a whole-graph GQL assertion query that must hold after every
  // write transaction (`createInvariant(g, 'balanced', 'MATCH (a:Acct) RETURN
  // sum(a.balance) = 0')`). Unlike a per-element validator, it's evaluated ONCE
  // per commit against the fully-staged graph. `false`-only-fails: VIOLATED iff a
  // returned cell is boolean `false` (everything else — `true`/`null`/non-boolean
  // /empty — holds). Enforced in `runDeferredChecks`, after the per-element loops,
  // and only when the transaction actually wrote something (a pure-read commit
  // skips them). Core cannot parse a GQL query, so `@lenke/gql` owns the public
  // `createInvariant`: it compiles the query into the closure registered here. The
  // Rust core stores the query and evaluates it in its byte-identical engine.

  private readonly invariantRegistry = new Map<string, InvariantEntry>();

  /**
   * Register a compiled graph-level INVARIANT under `name` (re-declaring the same
   * `name` replaces the prior query). Declare-time run: evaluates `fn` against the
   * current graph immediately and rejects ({@link ErrorCode.ConstraintViolation})
   * if it already returns a `false` cell — an already-violated invariant is
   * meaningless (mirroring the validators/constraints). Called by `@lenke/gql`'s
   * `createInvariant`, which supplies the parsed+compiled query closure; core
   * never parses the query itself.
   */
  public registerInvariant = (name: string, src: string, fn: InvariantFn): void => {
    this.#snapshotSchemaForTx();

    if (this.invariantViolated(fn(this))) {
      throw new LenkeError(`existing data already violates the invariant '${name}' (${src})`, {
        code: ErrorCode.ConstraintViolation,
      });
    }

    this.invariantRegistry.set(name, { src, fn });
  };

  /** Drop the graph-level invariant named `name`. Idempotent. */
  public dropInvariant = (name: string): void => {
    this.#snapshotSchemaForTx();

    this.invariantRegistry.delete(name);
  };

  /** Every declared invariant as `{ name, src }`, sorted by `name`. The compiled
   *  query closure is internal (not exposed). */
  public invariants = (): InvariantInfo[] =>
    [...this.invariantRegistry]
      .map(([name, e]): InvariantInfo => ({ name, src: e.src }))
      .sort((a, b) => a.name.localeCompare(b.name));

  /**
   * `false`-only-fails: a result set VIOLATES an invariant iff any cell is boolean
   * `false`. A `true`, a `null`, a non-boolean value, or an empty result all HOLD.
   * Byte-identical to the native rule, which has no named function: an invariant's
   * query runs through `exec` and the same `false`-only test is applied to its
   * result (see `schema_op`'s `validator_and_invariant_route_through_exec`).
   * (`invariant_violated` xref:gone.)
   */
  private invariantViolated = (rows: ReadonlyArray<Record<string, unknown>>): boolean =>
    rows.some((row) => Object.values(row).some((cell) => cell === false));

  /* Event Emitter Proxy */

  public eventsEnabled = (): boolean => {
    return this.emitter.isEnabled();
  };

  public enableEvents = (): void => {
    this.emitter.enable();
  };

  public disableEvents = (): void => {
    this.emitter.disable();
  };

  /** Subscribe to a graph event. Returns an unsubscribe function (call it to detach). */
  public on = <T extends keyof GraphEvents>(
    type: T,
    listener: (event: GraphEvents[T]) => unknown,
  ): (() => void) => this.emitter.on(type, listener);

  public once = <T extends keyof GraphEvents>(
    type: T,
    listener: (event: GraphEvents[T]) => unknown,
  ): void => {
    this.emitter.once(type, listener);
  };

  public emit = <T extends EmitterEvent<any, any>>(event: T): T => {
    // Inside a transaction, buffer instead of dispatching — an emitted event is
    // meant to signal a *committed* write (React reactivity + the sync WriteLog
    // both treat it that way), so staged writes that might roll back must not
    // fire until commit. Flushed on commit; discarded on rollback.
    if (this.txDepth > 0) {
      // Capture the reactive tokens now, while the element is still live — a
      // removal evicts the element (nulls its graph ref) before this event is
      // dispatched at commit, after which its `labels` getter would throw.
      this.pushTokens(event, this.txTokens);

      // ONLY BUFFER WHAT A HOST LISTENER WOULD RECEIVE (owner ruling 2026-12-13, Q13). A buffered event is held for
      // the transaction's life only to be dispatched at commit; with no host listener its only consumers are the two
      // internal ones, and all they do with it is count one write (`markMutated`) and relay to `@graph/mutate`
      // subscribers (`onMutate`). The tokens are already in `txTokens` above, and the write is counted here, so the
      // event object itself is dropped. A listener that subscribes LATER in the transaction does not see events
      // emitted before it subscribed — that is the ruling: listeners get events emitted after they subscribe.
      if (this.#hasHostListener(event.type)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (event as any)[TX_TOKENS] = true;
        this.txEvents.push(event);
      } else if (this.emitter.isEnabled()) {
        // A disabled emitter dispatches nothing at commit, so nothing is counted either — as before.
        this.txSkipped += 1;
      }

      return event;
    }

    return this.emitter.emit(event as never);
  };

  /* Transactions */

  /**
   * Run `fn` as one atomic transaction. Every write inside applies to the live
   * graph immediately (so reads see their own writes), but if `fn` throws — or a
   * deferred constraint check fails at commit — the whole batch rolls back and
   * nothing is observed. On success the writes commit together and their events
   * fire as a single batch. Returns whatever `fn` returns. Nesting joins the
   * outer transaction (flat, savepoint-less): the outermost frame owns
   * commit/rollback.
   *
   * This is the engine-neutral transaction surface — the same mechanism backs
   * GQL and Gremlin (Gremlin has no transaction *language*, only this host API;
   * the ISO GQL `START TRANSACTION`/`COMMIT`/`ROLLBACK` keywords are a thin layer
   * over the same primitives).
   */
  public transaction = <T>(fn: (graph: this) => T): T => {
    this.beginTransaction();

    let result: T;

    try {
      result = fn(this);
    } catch (error) {
      this.rollbackTransaction();

      throw error;
    }

    this.commitTransaction(); // may throw after rolling back if a deferred check fails

    return result;
  };

  /**
   * Lower-level transaction handle mirroring TinkerPop's `graph.tx()`: the
   * transaction opens now; call `commit()` or `rollback()` explicitly. Prefer
   * {@link transaction} for the common auto-managed case.
   */
  public tx = (): { commit: () => void; rollback: () => void } => {
    this.beginTransaction();

    return {
      commit: () => this.commitTransaction(),
      rollback: () => this.rollbackTransaction(),
    };
  };

  /** True while a transaction is open and recording writes (not during a rollback replay). */
  public isTransacting = (): boolean => this.txDepth > 0 && !this.applyingUndo;

  /**
   * Is the active explicit transaction READ ONLY? Set by ISO GQL
   * `START TRANSACTION READ ONLY`, cleared on commit/rollback. The GQL statement
   * executor consults this to reject a write statement in a read-only transaction.
   */
  public isReadOnlyTransaction = (): boolean => this.txReadOnly;

  /**
   * Would an event of `type` reach a listener other than the graph's own? The sixteen mutation types carry two
   * internal listeners each, and `onMutate` relays them to `@graph/mutate` subscribers; any other type has none.
   */
  #hasHostListener(type: keyof GraphEvents): boolean {
    if (!this.mutationEventTypes.has(type)) {
      return this.emitter.hasListeners(type);
    }

    return this.emitter.listenerCount(type) > 2 || this.emitter.hasListeners('@graph/mutate');
  }

  /** Set/clear the active transaction's READ ONLY access mode (see {@link isReadOnlyTransaction}). */
  public setTransactionReadOnly = (readOnly: boolean): void => {
    this.txReadOnly = readOnly;
  };

  /** Open a transaction frame. Nesting increments depth; the outermost frame owns commit/rollback. */
  public beginTransaction = (): void => {
    this.txMarks.push({
      undo: this.txUndo.length,
      events: this.txEvents.length,
      tokens: this.txTokens.length,
      skipped: this.txSkipped,
    });
    this.txDepth += 1;
  };

  /**
   * Close the current frame. The outermost commit runs the deferred constraint
   * checks against the fully-staged graph — on failure it rolls the whole
   * transaction back and throws — then dispatches the buffered events as one batch.
   */
  public commitTransaction = (): void => {
    if (this.txDepth === 0) {
      throw new LenkeError('commit called with no open transaction', {
        code: ErrorCode.InvalidGraphOp,
      });
    }

    this.txDepth -= 1;
    this.txMarks.pop();

    if (this.txDepth > 0) {
      return; // an inner commit — the outermost frame finalizes
    }

    try {
      this.runDeferredChecks();
    } catch (error) {
      this.applyUndoAndReset();

      throw error;
    }

    const events = this.txEvents;
    const tokens = this.txTokens;
    const skipped = this.txSkipped;
    this.txUndo = [];
    this.txEvents = [];
    this.txTokens = [];
    this.txSkipped = 0;
    this.#txSchema = null; // committed — the schema declarations stand
    this.txTouched.clear();
    this.txTouchedEdges.clear();

    for (const event of events) {
      this.emitter.emit(event as never);
    }

    // After the flush: every one of those events bumped `version` through `markMutated` and
    // contributed no tokens of its own, so the epochs they touched arrive here, once.
    if (tokens.length > 0 || skipped > 0) {
      this.absorbTokens(tokens, skipped);
    }
  };

  /** Roll the current transaction back: replay inverse ops in reverse, discard buffered events. Idempotent. */
  public rollbackTransaction = (): void => {
    if (this.txDepth === 0) {
      return;
    }

    // An inner frame undoes only what it recorded, then returns control to the
    // frame around it — the enclosing transaction is still open and still
    // protecting everything written before and after. Only the outermost frame
    // tears the transaction down. (A GQL write statement runs in its own frame,
    // so this is what gives a faulting statement per-statement atomicity without
    // destroying a transaction the caller opened.)
    if (this.txDepth > 1) {
      const mark = this.txMarks.pop() ?? { undo: 0, events: 0, tokens: 0, skipped: 0 };

      this.undoTo(mark.undo);
      this.txEvents.length = mark.events; // discard the frame's buffered events
      this.txTokens.length = mark.tokens; // ...and the tokens they contributed
      this.txSkipped = mark.skipped; // ...and the unbuffered writes it counted
      this.txDepth -= 1;

      return;
    }

    this.applyUndoAndReset();
  };

  /**
   * Replay inverse ops newest-first down to `mark`, then drop them.
   *
   * ## `applyingUndo` IS DEFENCE IN DEPTH, NOT LOAD-BEARING — AND THE INVARIANT THAT MAKES IT SO
   *
   * Nine sites read this flag to skip a validation or constraint gate during the replay
   * (`clone`, `addVertex`, `addLabelToVertex`, `addLabelToEdge`, `deferConstraint`,
   * `deferEdgeConstraint`, `cardinalityGateOnInsert`, `cardinalityNoteOnRemove`,
   * `isTransacting`). **Setting it to `false` here — disabling all nine — breaks NO test in
   * `core`, `gremlin` or `gql` (item 2513), and that is correct rather than a coverage gap:**
   *
   *   1. `undoTo` is reachable only from `rollbackTransaction`, which returns early at
   *      `txDepth === 0`, so a replay always begins with `txDepth >= 1`.
   *   2. `txDepth` is cleared only AFTER the replay — `applyUndoAndReset` calls `undoTo(0)` and
   *      THEN assigns `this.txDepth = 0`; the nested branch likewise decrements after its
   *      `undoTo(mark.undo)`.
   *   3. So `txDepth > 0` holds for the whole replay, and every guarded method has a
   *      `txDepth > 0` branch that already defers or skips the same work — e.g.
   *      `cardinalityGateOnInsert` falls into `txTouched.add(…); return;` instead of throwing.
   *
   * The flag therefore buys a little skipped work and insurance, not observable behaviour.
   *
   * ⚠️ **ORDER (2) IS WHAT KEEPS THAT TRUE.** Move the `txDepth` reset BEFORE the replay — or add
   * an `undoTo` call from a path that does not hold a frame — and these nine guards become the
   * only thing standing between a rollback and a constraint throw mid-replay, with no test to say
   * so. Item 2513 deliberately did NOT add one, because a test asserting that a redundant guard
   * matters would pin belt-and-braces behaviour as contract; this note is the warning instead.
   */
  private undoTo = (mark: number): void => {
    this.applyingUndo = true;

    for (let i = this.txUndo.length - 1; i >= mark; i -= 1) {
      this.txUndo[i]();
    }

    this.applyingUndo = false;
    this.txUndo.length = mark;
  };

  /** Record an inverse op to replay if the current transaction rolls back (no-op outside a transaction). */
  public recordUndo = (inverse: () => void): void => {
    if (this.txDepth > 0 && !this.applyingUndo) {
      this.txUndo.push(inverse);
    }
  };

  /**
   * Whether a `recordUndo` closure would actually be KEPT — the same condition `recordUndo`
   * itself checks.
   *
   * Every call site tests this before building its closure, because `recordUndo` takes the
   * inverse BY VALUE: outside a transaction (the bulk-ingest case and the common one) the
   * closure plus its captured context were allocated on every write and dropped unread. Two
   * sites also deep-copied the element's labels and properties to capture them, so a removal
   * paid four allocations for a rollback that could not happen. Audit item 334; the native
   * engine had the same shape at item 331, where `record_change` took its `Change` by value.
   *
   * "EVERY CALL SITE" IS TRUE ONLY OF THIS CLASS, AND GUARDING THE OTHERS MEASURED NOTHING
   * (item 861). `Vertex` and `Edge` call `recordUndo` four times each and cannot reach a private
   * getter, so every property write there builds its inverse closure unconditionally — and
   * `setProperties`/`removeProperties` also build the `Object.fromEntries(...)` captures it closes
   * over. That reads like item 334's defect left half-done, and it was measured rather than
   * assumed: making this getter public and guarding all eight sites, min of three
   * ORDER-ALTERNATED rounds at 4/32/128 keys,
   *
   * ```text
   *   setProperty     k=4   87 -> 87    k=32  111 -> 107   k=128  164 -> 181 (WORSE)
   *   setProperties   k=4  388 -> 408   k=32 2329 -> 2357  k=128 10224 -> 10167
   * ```
   *
   * — flat everywhere, and slower at the widest point. V8's escape analysis makes a closure that
   * never leaves the call nearly free, and the O(P) captures are a rounding error against the
   * per-key validate/assert loop those calls already run (a `setProperties` at 128 keys costs
   * ~10us a write). The change was reverted; do not re-derive it. A first single-round reading
   * showed 113 -> 100 and alternating rounds erased it, which is why the numbers above are
   * min-of-three.
   */
  private get undoWanted(): boolean {
    return this.txDepth > 0 && !this.applyingUndo;
  }

  private applyUndoAndReset = (): void => {
    // Replay every inverse op newest-first; each reverses one forward write.
    this.undoTo(0);
    // Revert any schema op declared in the transaction — AFTER the data undos, so a
    // rebuilt index sees the restored graph. A no-op if no schema op ran.
    this.#restoreSchemaSnapshot();
    this.txDepth = 0;
    this.txMarks = [];
    this.txUndo = [];
    this.txEvents = []; // discard everything buffered (forward writes and undo replay alike)
    this.txTokens = [];
    this.txSkipped = 0;
    this.txTouched.clear();
    this.txTouchedEdges.clear();
  };

  /**
   * Re-run the built-in vertex constraints (required / type / unique) against
   * every vertex touched during the transaction, now that all writes are staged.
   * The per-write gates defer to here so an intermediate state — a node added
   * before its mandatory property, two rows that momentarily collide — doesn't
   * trip a constraint the final state satisfies.
   */
  private runDeferredChecks = (): void => {
    for (const id of this.txTouched) {
      const vertex = this.verticesById.get(id);

      if (!vertex) {
        continue; // added then removed within the transaction — nothing to check
      }

      const missing = this.missingRequired(vertex.labels, vertex.properties);

      if (missing) {
        throw new LenkeError(
          `missing required property '${missing.key}' for label '${missing.label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const badType = this.typeViolation(vertex.labels, vertex.properties);

      if (badType) {
        throw new LenkeError(
          `property '${badType.key}' must be ${badType.expected} on '${badType.label}', got ${badType.got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const dup = this.uniqueConflict(vertex.labels, vertex.properties, vertex);

      if (dup) {
        throw new LenkeError(
          `unique constraint on '${dup.label}.${dup.key}' violated by value ${JSON.stringify(dup.existing.properties[dup.key])}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      // Cardinality: a vertex lands in `txTouched` when it's added OR when an
      // incident edge is added/removed (either endpoint's degree changed). This
      // is where BOTH bounds are enforced: max (also caught eagerly for a bare
      // addEdge) and min (only satisfiable across writes, so commit-time only —
      // this per-statement / transaction commit is min's single enforcement point).
      const card = this.cardinalityViolationOf(vertex);

      if (card) {
        throw new LenkeError(
          `cardinality constraint on '${card.label}' (${card.edgeType} ${card.direction}) violated: degree out of bounds [${card.min}, ${card.max ?? '∞'}]`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const invalid = this.validatorViolationOf(vertex);

      if (invalid) {
        throw new LenkeError(`validator '${invalid.src}' on '${invalid.label}' violated`, {
          code: ErrorCode.ConstraintViolation,
        });
      }
    }

    // Edge constraints: re-check every edge touched during the transaction against
    // the fully-staged graph (edge analogue of the vertex loop above).
    for (const id of this.txTouchedEdges) {
      const edge = this.edgesById.get(id);

      if (!edge) {
        continue; // added then removed within the transaction — nothing to check
      }

      // Read each ONCE, as in `insertEdge` — these are getters over the graph element maps
      // and the three checks' arguments are evaluated whether or not their bodies do
      // anything. See audit item 140.
      const { labels, properties } = edge;

      const missing = this.edgeMissingRequired(labels, properties);

      if (missing) {
        throw new LenkeError(
          `missing required property '${missing.key}' for edge type '${missing.label}'`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const badType = this.edgeTypeViolation(labels, properties);

      if (badType) {
        throw new LenkeError(
          `property '${badType.key}' must be ${badType.expected} on edge type '${badType.label}', got ${badType.got}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const dup = this.edgeUniqueConflict(labels, properties, edge);

      if (dup) {
        throw new LenkeError(
          `unique constraint on edge type '${dup.label}.${dup.key}' violated by value ${JSON.stringify(dup.existing.properties[dup.key])}`,
          { code: ErrorCode.ConstraintViolation },
        );
      }

      const invalid = this.validatorViolationOf(edge);

      if (invalid) {
        throw new LenkeError(`validator '${invalid.src}' on '${invalid.label}' violated`, {
          code: ErrorCode.ConstraintViolation,
        });
      }
    }

    // Graph-level invariants (cross-write assertions): run ONCE against the fully
    // staged graph, AFTER the per-element loops above, but only if this
    // transaction actually wrote something. The undo log is non-empty iff a write
    // was recorded during the frame, so a pure-read commit skips them (no spurious
    // cost/throw). Each invariant is a whole-graph GQL query — VIOLATED iff any
    // returned cell is boolean `false`. A read query run here does NOT re-enter the
    // transaction machinery (reads skip the auto-commit frame), so this is safe.
    if (this.invariantRegistry.size > 0 && this.txUndo.length > 0) {
      for (const [name, entry] of this.invariantRegistry) {
        if (this.invariantViolated(entry.fn(this))) {
          throw new LenkeError(`invariant '${name}' (${entry.src}) violated`, {
            code: ErrorCode.ConstraintViolation,
          });
        }
      }
    }
  };

  /* Internal Methods */

  /**
   * Every edge incident to `id`, in either direction, reconstructed from the
   * directional label indexes (the union of every per-label bucket under the
   * vertex in `edgesFromByLabel` and `edgesToByLabel`). A `Set` dedupes the two
   * directions for self-loops. This is the cascade source for `removeVertex` —
   * it relies on the LPG invariant that every edge carries at least one label
   * (enforced by both the GQL and Gremlin layers), so it appears under some
   * bucket. We keep no separate per-vertex edge index, since vertex removal is
   * the only reader and it is far colder than the edge-insert path that index
   * would tax.
   */
  private readonly incidentEdges = (id: string): Set<Edge> => {
    const incident = new Set<Edge>();

    for (const byLabel of [this.edgesFromByLabel.get(id), this.edgesToByLabel.get(id)]) {
      for (const bucket of byLabel?.values() ?? []) {
        for (const edge of bucket) {
          incident.add(edge);
        }
      }
    }

    return incident;
  };

  private readonly indexVertexLabel = (label: string, vertex: Vertex): void => {
    if (!this.verticesByLabel.has(label)) {
      this.verticesByLabel.set(label, new Set());
    }

    this.verticesByLabel.get(label)?.add(vertex);
  };

  private readonly deIndexVertexLabel = (label: string, vertex: Vertex): void => {
    if (
      this.verticesByLabel.get(label)?.delete(vertex) &&
      this.verticesByLabel.get(label)?.size === 0
    ) {
      this.verticesByLabel.delete(label);
    }
  };

  // REJECTED lever — collapsing the `has`-then-`get` pairs below into a single `get` with an
  // undefined check. This function is the single largest cost in a TypeScript NDJSON decode of
  // 1,000,000 edges (22.7% of self time by `bun --cpu-prof`, MORE than `JSON.parse` itself), and
  // it probes five maps with `has` and then `get` — about ten hash lookups an edge where five
  // would do, several of them on a vertex-id STRING. ~5,000,000 redundant lookups over that
  // decode. It looks like free money and it is NOT: interleaved min of three, rebuilding both
  // ways each round,
  //
  //     before 2845.9 / 2893.0 / 2766.1      after 2913.9 / 2872.7 / 2876.7
  //
  // so 2766.1 against 2872.7 at the minimum — flat to marginally WORSE inside a ~5% band, with
  // no win to claim either way. JSC appears to cache the key's hash, making a `get` right after
  // a `has` on the same key nearly free; what this function actually costs is the `Set`/`Map`
  // INSERTIONS and the inner containers allocated for a new vertex id, neither of which the
  // rewrite touched. `indexVertexLabel` below has the same shape and the same verdict.
  /**
   * The hottest write on the ingest path — 1,000,000 edges is 1,000,000 calls — so it is
   * written to touch each `Map` ONCE.
   *
   * It used to ask `has` and then `get` on all three maps (six pairs, twelve lookups where
   * six do) and to reach the endpoints through `edge.from.id` / `edge.to.id`, which resolve
   * an id the edge already holds into a vertex and back again — four `getVertexById` calls
   * per edge, 4,000,000 to ingest a million. `fromId`/`toId` read the stored id directly.
   * See audit item 140 for the measurement.
   */
  /*
   * REJECTED, with its numbers (item 323): threading the endpoint VERTICES in here so the two
   * outer lookups read `from.adjFrom` / `to.adjTo` — item 321's adjacency box — instead of hashing
   * `fromId` / `toId` into a 200,000-entry map. `addEdge` already resolves both endpoints for
   * `assertValidEdge` and discards them, so threading them costs nothing, and the arm was reached
   * exactly as designed: **80,000 box hits against 20,000 misses of 100,000 edges**, one miss per
   * vertex at the fixture's 5:1 ratio.
   *
   * It bought NOTHING. `decode ndjson (5 edges/node)`, isolated, four alternated rounds:
   * CONTROL 2621.0-2756.6ms against 2670.2-2707.7 — overlapping, and the min slightly WORSE.
   *
   * The mechanism, which is the part worth keeping: the box's win is LOCALITY on an element the
   * caller revisits, and item 323's micro measured it at 1.97x (157.3 -> 79.7 ns) for a read with
   * the vertex already in hand. An insert is not that shape. A getter doing `??=` is not cheaper
   * than a `Map.get` V8 has already optimized, and what dominates `indexEdgeLabel` is the INNER
   * per-label `Map`/`Set` work that the box does not touch at all (item 312 priced the whole
   * function at 810ns across seven hash operations).
   *
   * The same micro also closed the other direction: reaching the box from an edge's stored ID
   * (`id -> Vertex -> box`) is **198.6 ns/edge against 157.3 today, 1.26x WORSE** — worse than the
   * sum of its parts (a 22.3ns resolve plus a 79.7ns boxed read), because touching two large maps
   * per edge thrashes more than either alone. So the ungated three-segment product cannot use the
   * box either: it holds only the id, by items 140/218's deliberate choice.
   */
  private readonly indexEdgeLabel = (label: string, edge: Edge) => {
    this.topologyVersion += 1;
    let byLabel = this.edgesByLabel.get(label);

    if (byLabel === undefined) {
      byLabel = new Set();
      this.edgesByLabel.set(label, byLabel);
    }

    byLabel.add(edge);

    const { fromId } = edge;
    let edgesFrom = this.edgesFromByLabel.get(fromId);

    if (edgesFrom === undefined) {
      edgesFrom = new Map();
      this.edgesFromByLabel.set(fromId, edgesFrom);
    }

    let fromSet = edgesFrom.get(label);

    if (fromSet === undefined) {
      fromSet = new Set();
      edgesFrom.set(label, fromSet);
    }

    fromSet.add(edge);

    const { toId } = edge;
    let edgesTo = this.edgesToByLabel.get(toId);

    if (edgesTo === undefined) {
      edgesTo = new Map();
      this.edgesToByLabel.set(toId, edgesTo);
    }

    let toSet = edgesTo.get(label);

    if (toSet === undefined) {
      toSet = new Set();
      edgesTo.set(label, toSet);
    }

    toSet.add(edge);
  };

  private readonly deIndexEdgeLabel = (label: string, edge: Edge) => {
    this.topologyVersion += 1;
    this.edgesByLabel.get(label)?.delete(edge);

    // REJECTED lever (item 2234) — hoisting the repeated lookups below into locals. Each direction reads
    // its outer map THREE times and its bucket TWICE for one removal, so ten map lookups become four:
    //
    //     const fromMap = this.edgesFromByLabel.get(fromId);
    //     const fromBucket = fromMap?.get(label);
    //     if (fromBucket?.delete(edge) === true && fromBucket.size === 0) fromMap?.delete(label);
    //
    // A profile of the delete phase (fixture build subtracted, 240,000 deletes) made this look like the
    // obvious target: `deIndexEdgeLabel` is **1,017 ns/delete, 42% of a vertex removal**. It is NOT a win.
    // Two rounds, arms asserted by grep, `nx build` per arm, per-delete = arm minus the build arm:
    //
    //     PRE  vertices 5824 / 5203 ns      POST 6155 / 5983      (edges 1177/1595 -> 1379/871)
    //
    // Flat to slightly worse, which is the SAME verdict `indexEdgeLabel`'s note records for the insert
    // side's `has`-then-`get` collapse (before 2845.9/2893.0/2766.1, after 2913.9/2872.7/2876.7). So the
    // refutation GENERALIZES: redundant map lookups here are not the cost in either direction, and the
    // 1,017 ns is the work itself. Do not re-derive it from the profile — the profile points here and the
    // answer is still no.
    const { fromId } = edge;

    if (
      this.edgesFromByLabel.get(fromId)?.get(label)?.delete(edge) &&
      this.edgesFromByLabel.get(fromId)?.get(label)?.size === 0
    ) {
      this.edgesFromByLabel.get(fromId)?.delete(label);
    }

    const { toId } = edge;

    if (
      this.edgesToByLabel.get(toId)?.get(label)?.delete(edge) &&
      this.edgesToByLabel.get(toId)?.get(label)?.size === 0
    ) {
      this.edgesToByLabel.get(toId)?.delete(label);
    }
  };
}
