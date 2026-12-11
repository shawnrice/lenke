import { ErrorCode, LenkeError } from '@lenke/errors';

import { fromTaggedJson } from '../temporal.js';
import { LenkeRecord } from './LenkeRecord.js';

/**
 * A well-formed **label** (node label / edge type): non-empty and free of the
 * `::` sequence. GraphSON joins a node's labels with `::`, so a `::` inside one
 * label is ambiguous there (and bare GQL can't name it); an empty label
 * collapses to "no labels" in GraphSON/CSV. Enforced at the graph's mutation
 * boundary so a name that won't round-trip can't enter the model. Mirrors the
 * Rust engine's `validate_label`.
 */
export const validateLabel = (label: string): void => {
  if (label === '') {
    throw new LenkeError('a label / edge type must be non-empty', { code: ErrorCode.InvalidValue });
  }

  if (label.includes('::')) {
    throw new LenkeError(
      `a label / edge type cannot contain '::' (the GraphSON multi-label separator): ${JSON.stringify(label)}`,
      { code: ErrorCode.InvalidValue },
    );
  }
};

/**
 * A well-formed **property key**: non-empty (an empty key has no CSV column
 * header / pg-text `key:value` form). Mirrors the Rust engine's `validate_prop_key`.
 */
export const validatePropertyKey = (key: string): void => {
  if (key === '') {
    throw new LenkeError('a property key must be non-empty', { code: ErrorCode.InvalidValue });
  }
};

/**
 * A well-formed **property value**. The LPG numeric type is float64 (the Rust
 * the Rust engine has no bigint; every codec + the FFI param boundary would coerce a bigint
 * to a number, losing precision above 2^53). So a JS `bigint` is rejected at the
 * mutation boundary rather than silently downgraded — pass `Number(x)` for a
 * safe-range value, or a string. Recurses into list elements so a bigint can't
 * hide inside an array. (`NaN`/`Infinity` are *coerced* to null by the codec layer,
 * not rejected here — JS non-values with no exact representation; a bigint is a
 * deliberate, present value whose exactness matters. `undefined` is not a value at
 * all: it follows JSON, see `normalizeProperties`.)
 *
 * The param + FFI boundaries already reject bigint with the same code; this
 * closes the pure-JS in-process store, the one path that stored it raw. No Rust
 * mirror is needed — `bigint` is a JS-only type that cannot reach the engine.
 */
/**
 * Whether writing `next` over the stored `prev` would leave the property UNCHANGED: a no-op write, which emits no event
 * (owner ruling 2026-12-09: "It's CDC, and a no-op is not a change").
 *
 * Deliberately CONSERVATIVE: `Object.is` on scalars (so `-0` over `0` IS a change, its bits differ, and `NaN` over
 * `NaN` is not), and a list equal element by element under the same rule. Any other object (a map, a temporal) counts
 * as a change even when equal: a missed suppression emits one redundant event, while a false one would drop a real
 * change from the feed.
 */
export const isSameStoredValue = (prev: unknown, next: unknown): boolean => {
  if (Object.is(prev, next)) {
    return true;
  }

  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) {
    return false;
  }

  for (let i = 0; i < prev.length; i++) {
    if (!isSameStoredValue(prev[i], next[i])) {
      return false;
    }
  }

  return true;
};

export const validatePropertyValue = (value: unknown): void => {
  if (typeof value === 'bigint') {
    throw new LenkeError(
      `a bigint property value is not supported: the numeric model is float64 — ` +
        `pass Number(${value}n) for a safe-range value, or a string`,
      { code: ErrorCode.InvalidValue },
    );
  }

  if (Array.isArray(value)) {
    for (const element of value) {
      validatePropertyValue(element);
    }
  }

  // A record/map is a valid property value; recurse its fields (a bigint inside
  // a map is still rejected). Both a `LenkeRecord` and a raw plain object (which
  // the write path canonicalizes into one) are checked.
  if (value instanceof LenkeRecord) {
    for (const v of value.values()) {
      validatePropertyValue(v);
    }
  } else if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    for (const v of Object.values(value)) {
      validatePropertyValue(v);
    }
  }
};

/** Validate every label, property key, and property value about to enter the graph. */
export const validateElementNames = (
  labels: Iterable<string>,
  properties: Readonly<Record<string, unknown>> | undefined,
): void => {
  for (const label of labels) {
    validateLabel(label);
  }

  if (properties) {
    for (const key of Object.keys(properties)) {
      validatePropertyKey(key);
      validatePropertyValue(properties[key]);
    }
  }
};

/**
 * Lift a tagged temporal literal (`{"@date": "2020-01-01"}`) back to its instance.
 *
 * Temporals are *boxed* on the way out — `toJSON` emits this tagged form, so it is
 * what comes back through NDJSON, snapshots, `elementMap`, and any caller handing
 * back a value it previously read. Storing it raw made it silently uncomparable:
 * `WHERE v.vf = DATE '2020-01-01'` and every Gremlin predicate returned nothing,
 * because comparison needs an instance. Boxing on output obliges unboxing on
 * input — a store has to be able to ingest its own output format.
 *
 * Lists lift element-wise. Everything else passes through by identity, and the
 * common case allocates nothing.
 */
export const normalizePropertyValue = (value: unknown): unknown => {
  const lifted = fromTaggedJson(value);

  if (lifted) {
    return lifted;
  }

  if (Array.isArray(value)) {
    // Lazy, for the reason item 147 gave for the bag itself: `.map` allocated a whole new
    // array on every call and the result was thrown away whenever nothing moved — which is
    // almost always, since a list that came OUT of the graph is already normalized. Every
    // write to the element paid it, for every list it carries, however unrelated.
    let out: unknown[] | undefined;

    for (let i = 0; i < value.length; i++) {
      // JSON: an `undefined` list element serializes as `null` (owner ruling 2026-12-09, item 3696).
      const n = value[i] === undefined ? null : normalizePropertyValue(value[i]);

      if (n !== value[i]) {
        out ??= [...value];
        out[i] = n;
      }
    }

    return out ?? value;
  }

  // An existing record re-normalizes its values (they may be tagged temporals
  // from a decoded document); a plain object becomes a canonical record. A class
  // instance (Temporal, Vertex/Edge/Path) is NOT a plain object, so it passes
  // through — only a bare `{…}` (or a record) is a map value.
  if (value instanceof LenkeRecord) {
    // An EXISTING record is already canonical — `LenkeRecord.from` deduped and sorted its
    // keys when it was built — so when no value moves the record IS its own normalization.
    // This had no `changed` check at all: it spread the record to pairs, mapped to fresh
    // pairs, then deduped, RE-SORTED and reconstructed, unconditionally, on every write to
    // the element. At 128 entries that was 16.3us a write for a map the write never touched,
    // against a 232ns baseline (audit item 148).
    //
    // The rebuild path copies the Map directly rather than going back through `from`:
    // iteration order is already sorted and `set` on an existing key keeps its position, so
    // the copy stays canonical without re-sorting.
    //
    // That rests on EVERY `LenkeRecord` being sorted, which is checked rather than assumed:
    // the class is constructed in exactly two places — `LenkeRecord.from`, which sorts, and
    // the line below, which copies an already-sorted one. If a third construction site ever
    // appears that does not sort, this copy inherits its order and `from` would have fixed it.
    let out: LenkeRecord | undefined;

    for (const [k, v] of value) {
      const n = normalizePropertyValue(v);

      if (n !== v) {
        out ??= new LenkeRecord(value);
        out.set(k, n);
      }
    }

    return out ?? value;
  }

  if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    // JSON: a map field holding `undefined` is ABSENT (owner ruling 2026-12-09, item 3696).
    return LenkeRecord.from(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, normalizePropertyValue(v)]),
    );
  }

  return value;
};

/** [`normalizePropertyValue`] across a property bag, reusing it when nothing moved. */
/** The one frozen bag every element with NO properties shares (item 2851). */
const EMPTY_BAG: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * The one frozen property BOX every element with no properties reads through (item 2852): such an element stores no
 * box and no `elementProperties` entry at all (-73 B/edge), and caches this sentinel on its first read so later reads
 * stay off the map (`element-caches-beat-the-store`). A WRITE treats it as "no box" and creates a real one, so the
 * sentinel itself is never mutated — and it is frozen, so a mistake there would throw rather than alias every element.
 */
export const EMPTY_BOX: {
  readonly bag: Record<string, unknown>;
  readonly keys?: readonly string[];
} = Object.freeze({
  bag: EMPTY_BAG,
});

/**
 * Freeze a normalized property bag for storage — or, when it has no keys, return the SHARED frozen empty bag (item
 * 2851). Bags are already frozen (an in-place `el.properties.x = …` throws), so a shared empty one is observably the
 * same, and an edge with no properties stops retaining its own `{}`: 1,076 -> 1,012 B/edge at 500,000 edges. Nothing
 * keys a cache on a bag's identity (checked: no `WeakMap` over bags; every `.properties ===` in the engines compares
 * an AST field). Writes replace `box.bag` wholesale, so sharing it never aliases a write.
 */
export const freezeBag = (bag: Record<string, unknown>): Record<string, unknown> => {
  for (const _key in bag) {
    return Object.freeze(bag);
  }

  return EMPTY_BAG;
};

export const normalizeProperties = (bag: Record<string, unknown>): Record<string, unknown> => {
  // The copy is built ONLY once a value actually moves. This is what the contract above
  // already claimed — "the common case costs one pass and no allocation" — and what the code
  // did not do: it allocated `out` and filled all K slots on every call, then returned `bag`
  // and threw the copy away.
  //
  // It is on the hot write path. A single-property `SET` already pays an O(K) spread and an
  // O(K) freeze, so a third full pass is a third of the per-write cost on a wide element, and
  // nothing lifts a tagged temporal in the overwhelming majority of writes (audit item 147).
  //
  // A key holding `undefined` is DROPPED: a stored `undefined` is ABSENT, as JSON has it (owner ruling 2026-12-09,
  // item 3696, closing item 2916's question). Before it, `addVertex({k: undefined})` left `k in bag` true with no
  // value, which the generic `has(k)` counted present and every fused presence route counted absent.
  let out: Record<string, unknown> | undefined;

  for (const key of Object.keys(bag)) {
    const raw = bag[key];

    if (raw === undefined) {
      out ??= { ...bag };
      delete out[key];
      continue;
    }

    const v = normalizePropertyValue(raw);

    if (v !== raw) {
      out ??= { ...bag };
      out[key] = v;
    }
  }

  return out ?? bag;
};
