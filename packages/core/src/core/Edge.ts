import { EmitterEvent } from '@lenke/emitter';
import { ErrorCode, LenkeError } from '@lenke/errors';
import { rando, sortedByKey } from '@lenke/utils';

import type { Graph, LabelBox, PropBox } from './Graph.js';
import { labelSetOf, NO_LABELS, soleLabelOf, soleLabelSet } from './label-sole.js';

/**
 * Bags wider than this memoize their key list on the {@link PropBox} (audit item 336). Below
 * it the memo measured flat and would only cost retained memory. See `propertyKeys`.
 */
const WIDE_BAG = 64;
import {
  EMPTY_BOX,
  freezeBag,
  normalizeProperties,
  normalizePropertyValue,
  validatePropertyKey,
  isSameStoredValue,
  validatePropertyValue,
} from './validate.js';
import { Vertex } from './Vertex.js';

export type AddEdgeParams = {
  id?: string;
  from: Vertex;
  graph: Graph;
  to: Vertex;
  labels: string[];
  properties: Record<string, unknown>;
};

export class Edge {
  #id: string;
  #from: string;
  #to: string;
  #graph: Graph | null;

  // This element's property box, cached after the first read. A direct reference, so a property
  // read costs a field load instead of a string-keyed `Map.get`; see `Graph.elementProperties`
  // for why it is a box and not the bag.
  #box: PropBox | undefined;

  // This element's label box, cached after the first read, for the same reason as `#box`.
  #lbox: LabelBox | undefined;
  // The resolved endpoint vertices, cached after the first read (item 595). See `from`/`to` for
  // the four paths that make a cached REFERENCE safe where `#box` needed a stable container.
  #fromV: Vertex | undefined;
  #toV: Vertex | undefined;

  /**
   * TypeCheck if something is an `Edge`
   */
  static isEdge(x: unknown): x is Edge {
    return x instanceof Edge;
  }

  constructor(params: AddEdgeParams) {
    const { id = rando(), from, graph, to, labels, properties } = params;
    this.#id = id;
    this.#graph = graph;
    this.labels = labels;
    // The setter already defensively copies into the graph's element map;
    // spreading here as well would clone the properties a second time.
    this.properties = properties;
    this.#from = from instanceof Vertex ? from.id : from;
    this.#to = to instanceof Vertex ? to.id : to;
  }

  get id(): string {
    return this.#id;
  }

  get graph(): Graph {
    return this.#graph!;
  }

  set graph(graph: Graph) {
    this.#graph = graph;
    // The cached boxes belong to the PREVIOUS graph's maps, so moving graphs must drop them or
    // the element would read the old graph's properties and labels.
    this.#box = undefined;
    this.#lbox = undefined;
    // The endpoint references belong to the PREVIOUS graph's vertices, so a move must drop them
    // for exactly the reason the boxes are dropped.
    this.#fromV = undefined;
    this.#toV = undefined;
  }

  /**
   * The endpoint VERTICES, resolved once and cached (item 595).
   *
   * These were a `getVertexById` per read — a string-keyed `Map.get`, ~190ns at bench size (item
   * 194) — and the hot executors resolve an endpoint from an edge at 56 sites, many of them once
   * per edge in a loop. Item 594 measured the shape of that: a two-hop `COUNT { }` with a
   * LABELLED middle costs 429 ns per first-hop edge against 253 for the unlabelled one, and the
   * labelled branch's only extra work is reading `e.to` for the label test.
   *
   * WHY A REFERENCE IS SAFE TO CACHE HERE, where `#box` needed a stable container. The object
   * identity for a live id cannot change under a live edge, and all four paths have to hold:
   *
   *   - `addVertex` with an existing id RETURNS the existing vertex; it never replaces the object.
   *   - `removeVertex` cascades to the incident edges, so an edge cannot outlive its endpoint.
   *   - a rollback re-adds the vertex FIRST and then its edges, both as fresh objects, so no edge
   *     object ever observes a replaced endpoint.
   *   - `set graph` drops these alongside `#box` and `#lbox`, which is what a graph move needs.
   *
   * The cost is two references per edge — 16 bytes an edge on a 64-bit runtime, so ~16MB on a
   * 1,000,000-edge graph — paid only for edges whose endpoints are actually read, since the
   * fields stay `undefined` until then. `fromId`/`toId` remain the right call where only the id
   * is wanted (item 140), and they allocate nothing.
   */
  get from(): Vertex {
    this.#fromV ??= this.#graph!.getVertexById(this.#from)!;

    return this.#fromV;
  }

  get to(): Vertex {
    this.#toV ??= this.#graph!.getVertexById(this.#to)!;

    return this.#toV;
  }

  /**
   * The endpoint IDS, without materializing the vertices.
   *
   * `from`/`to` resolve through `getVertexById`, so `edge.from.id` round-trips an id the
   * edge already holds into a `Map` lookup and back to the same string. The adjacency
   * index is keyed by id and wants nothing else, and it did that round trip FOUR times per
   * edge — 4,000,000 lookups to ingest a million edges, which is what `getVertexById` was
   * doing at the top of an ingest profile (audit item 140).
   */
  get fromId(): string {
    return this.#from;
  }

  get toId(): string {
    return this.#to;
  }

  /**
   * The edge's labels for READ-ONLY iteration, without building a lazy single-label edge's `Set` (item 2855). The
   * serializers iterate every edge's labels; through `labels` an export materialized all 500,000 sets (+254 B/edge,
   * item 2854's whole saving). Returns the live `Set` when one exists, else a one-element array — do not mutate it.
   */
  get labelIter(): Iterable<string> {
    this.#lbox ??= this.#graph?.elementLabels.get(this.id);
    const box = this.#lbox;

    if (box === undefined) {
      return [];
    }

    return box.set ?? (box.sole === undefined ? [] : [box.sole]);
  }

  /**
   * The edge's labels for READ-ONLY membership tests and iteration (item 2856): the live `Set` when one exists, else a
   * shared interned one-label set — so `hasLabel`, a `WHERE r:T` test or `labels(r)` does not build a lazy edge's own
   * `Set` (each of those materialized all 100,000 on a 100,000-edge graph). Never mutate it; use `labels` to write.
   */
  get labelSet(): ReadonlySet<string> {
    this.#lbox ??= this.#graph?.elementLabels.get(this.id);
    const box = this.#lbox;

    if (box === undefined) {
      return NO_LABELS;
    }

    return box.set ?? (box.sole === undefined ? NO_LABELS : soleLabelSet(box.sole));
  }

  get labels(): Set<string> {
    // The label box, cached on first read exactly as `#box` is for properties (audit item 162).
    // Unlike `Vertex`'s twin this tolerates a detached edge and reads as empty, which is what it
    // has always done — the `?.` here is the whole difference between the two.
    this.#lbox ??= this.#graph?.elementLabels.get(this.id);

    return this.#lbox === undefined ? new Set() : labelSetOf(this.#lbox);
  }

  set labels(labels: string[] | Set<string>) {
    const next = new Set(labels);

    // Already holding the box? Then there is nothing to look up — see `Vertex`'s twin.
    if (this.#lbox) {
      this.#lbox.set = next;
      /*
       * **`sole` IS MAINTAINED HERE TOO, AND THIS SITE IS WHY IT NEARLY WENT STALE.**
       * `commitElementLabels`'s own doc calls itself "the single funnel for every label write" — and
       * that is true of the MAP ENTRY, not of the box's FIELDS: this branch writes the box directly
       * whenever the element already holds it, which is the common case. A derived field maintained
       * only in the funnel would be correct until the first re-write of an element that had already
       * read its labels. That is the `verticesByLabel` failure exactly, one layer down.
       */
      this.#lbox.sole = soleLabelOf(next);

      return;
    }

    // Otherwise through the graph's funnel, which mutates the box rather than replacing the map
    // entry, so another instance for this id that has already cached the box sees the write.
    // A NEW single-label edge stores only `sole` (item 2854); its own `Set` is built on first read.
    const sole = next.size === 1 ? soleLabelOf(next) : undefined;

    if (sole !== undefined && this.#graph!.commitSoleLabel(this.id, sole)) {
      return;
    }

    this.#graph!.commitElementLabels(this.id, next);
  }
  /**
   * This element's ONE label when it has exactly one, `undefined` for zero or many (item 2085).
   *
   * FOR THE HOT LABEL TEST. `labels.has(n)` is a pointer chase — element -> box -> `.set` -> hash
   * bucket — and over 200,000 scattered candidates that measured **14.52 ns a test against 7.56** for
   * a compare against this field (1.92x). At 400 candidates the same probe reads 4.73 against 3.89,
   * so the saving is a CACHE MISS and is nearly invisible cache-resident; that is why item 1599
   * priced this family as unreachable from 400 candidates.
   *
   * `undefined` MEANS ZERO **OR** MANY, so a caller testing one label must fall back to
   * `labels.has(n)` when this is `undefined` — it is not "no label".
   */
  get soleLabel(): string | undefined {
    this.#lbox ??= this.#graph?.elementLabels.get(this.id);

    return this.#lbox?.sole;
  }

  /**
   * The edge's property bag — the graph's live internal object, frozen.
   * **Read-only**: a top-level write (`e.properties.weight = 2`) throws, because
   * it would bypass the event/index maintenance and leave any `PropertyIndex` stale.
   * Always write via {@link setProperty}/{@link setProperties}/{@link removeProperty}.
   * (Freeze is shallow — nested array/object *values* are not protected.)
   */
  get properties(): Record<string, unknown> {
    if (!this.#graph) {
      return {};
    }

    // The box is cached on FIRST read and then never looked up again. `??=` rather than a
    // constructor assignment so an element built outside the normal path still shares the one
    // box for its id — the whole point of the indirection (see `Graph.elementProperties`).
    this.#box ??= this.#graph.elementProperties.get(this.#id) ?? EMPTY_BOX;

    return this.#box?.bag ?? {};
  }

  set properties(properties: Record<string, unknown>) {
    // Public setter: the caller may keep a reference to `properties`, so copy
    // defensively before committing.
    this.#commitProperties({ ...properties });
  }

  /**
   * Store an already-fresh bag as this edge's properties, frozen. The bag
   * becomes the graph's owned state — callers pass ownership and must not mutate
   * it afterward. Freezing turns a stray external `e.properties.x = …` into a
   * loud throw instead of silent index corruption; the internal write paths
   * always build a new bag, so freezing never breaks them. Used directly by the
   * mutators (which already build a fresh object) to avoid a redundant copy.
   */
  /**
   * This element's property key names, memoized on the shared {@link PropBox} (item 336).
   *
   * `undefined` when the element has no graph, mirroring `properties` returning `{}`. The list
   * is the box's, so every instance for this id shares one — and it is invalidated by the only
   * thing that can invalidate it, a write replacing `box.bag` below.
   */
  get propertyKeys(): readonly string[] | undefined {
    if (!this.#graph) {
      return undefined;
    }

    this.#box ??= this.#graph.elementProperties.get(this.#id) ?? EMPTY_BOX;

    const box = this.#box;

    if (!box) {
      return undefined;
    }

    if (box.keys !== undefined) {
      return box.keys;
    }

    const keys = Object.keys(box.bag);

    // Memoized only above a WIDTH, because the memo is not free: it RETAINS the key array for
    // the bag's lifetime where the old code threw it away, which is ~8 bytes per property per
    // element. The measurements put the payoff entirely at the wide end — a width-256 delete
    // goes 3.00x, a transactional one 1.95x, and widths 4 / 16 / 64 come out flat — so below
    // the threshold a graph pays the memory and gets nothing. 64 is where the rows stop moving.
    if (keys.length > WIDE_BAG) {
      box.keys = keys;
    }

    return keys;
  }

  /**
   * `#commitProperties` for a bag whose values are ALREADY normalized — the write paths that
   * introduce at most a handful of new values, which is all of them but the public setter
   * (audit item 349).
   *
   * `normalizeProperties` walks every key on every call. On a single-property `SET` that is a
   * third O(K) pass next to the spread and the freeze, and it is provably redundant: a bag in
   * the box was normalized when it was stored, and item 335 established that a stored bag is
   * frozen and REPLACED rather than mutated. So only the values this write introduces can need
   * lifting, and the callers below normalize exactly those.
   *
   * The invariant is inductive and the whole correctness argument: every path into the box
   * normalizes what it adds — the public setter normalizes the lot (its bag is the caller's),
   * `setProperty` its one value, `setProperties` its `props`, and a removal adds nothing — so
   * every stored bag is fully normalized. Breaking any one of those makes this unsound, which
   * is why there is a mutant per path.
   */
  #commitNormalized(bag: Record<string, unknown>): void {
    // Single funnel for every property write — constructor, setProperty,
    // setProperties, removeProperty — so normalizing here lifts a tagged temporal
    // (`{"@date": …}`) to its instance no matter which path wrote it. Without it a
    // value round-tripped out of the graph and back in stored as a plain object
    // and silently compared equal to nothing. Returns the same bag when nothing
    // moved, so the common case costs one pass and no allocation.
    // A write to an edge no longer in a graph (removed/detached, `#graph === null`) is a
    // coded error, matching Vertex — not a raw `TypeError` on the null deref.
    if (!this.#graph) {
      throw new LenkeError('cannot write to an Edge that is not in a graph (removed or detached)', {
        code: ErrorCode.InvalidGraphOp,
      });
    }

    // REPLACE the box's bag rather than the map entry, so every instance holding this box —
    // there can be more than one for an id — sees the write. The bag itself stays frozen.
    const frozen = freezeBag(bag);
    const cached = this.#box === EMPTY_BOX ? undefined : this.#box;
    const box = cached ?? this.#graph.elementProperties.get(this.#id);

    if (box === undefined && frozen === EMPTY_BOX.bag) {
      this.#box = EMPTY_BOX; // no properties: no box, no map entry (item 2852)

      return;
    }

    if (box === undefined) {
      this.#box = { bag: frozen };
      this.#graph.elementProperties.set(this.#id, this.#box);

      return;
    }

    box.bag = frozen;
    // The memoized key list described a bag that no longer exists.
    box.keys = undefined;
    this.#box = box;
  }

  /** The normalizing funnel: for a bag whose values came from OUTSIDE the graph. */
  #commitProperties(bag: Record<string, unknown>): void {
    this.#commitNormalized(normalizeProperties(bag));
  }

  addLabel(label: string): Edge | null {
    return this.#graph?.addLabelToEdge(label, this) ?? null;
  }

  removeLabel(label: string): Edge | null {
    return this.#graph?.removeLabelFromEdge(label, this) ?? null;
  }

  hasLabel(...labels: string[]): boolean {
    return labels.some((label) => this.labels.has(label));
  }

  hasProperty(prop: string): boolean {
    return prop in this.properties;
  }

  /**
   * Read a property value. Pass a type to skip the cast — `e.getProperty<number>
   * ('weight')` returns `number` instead of `unknown` — an opt-in, caller-side
   * assertion (nothing is validated), the same "trust me" contract as GQL
   * `query<R>`. Returns `undefined` for an absent key and the stored value
   * (which may be `null`) for a present one; annotate `<number | undefined>` if
   * the key might be absent. Defaults to `unknown` (unchanged).
   */
  getProperty<T = unknown>(prop: string): T {
    return this.properties[prop] as T;
  }

  setProperty(key: string, value: unknown): void {
    validatePropertyKey(key);

    // Writing `undefined` REMOVES the key: a stored `undefined` is absent, as in JSON (owner ruling 2026-12-09,
    // item 3696). It used to store `k: undefined`, present to `k in bag` and absent to every `!== undefined` test.
    if (value === undefined) {
      this.removeProperty(key);

      return;
    }

    validatePropertyValue(value);

    // A write of the value already stored changes nothing: no event, no undo entry, no re-commit (owner ruling
    // 2026-12-09). A detached edge still takes the full path, which is what raises for it.
    if (
      this.#graph !== null &&
      key in this.properties &&
      isSameStoredValue(this.properties[key], value)
    ) {
      return;
    }

    this.#graph?.assertEdgeRequiredOnSet(this, key, value);
    this.#graph?.assertEdgeTypeOnSet(this, key, value);
    this.#graph?.assertEdgeUniqueOnSet(this, key, value);
    const g = this.#graph;
    const { id } = this;
    const had = key in this.properties;
    const previousValue = this.properties[key]; // read before the write; undefined if absent
    // Resolve fresh by id at replay time — a later remove+re-add swaps identity.
    g?.recordUndo(
      had
        ? () => g.getEdgeById(id)?.setProperty(key, previousValue)
        : () => g.getEdgeById(id)?.removeProperty(key),
    );
    this.#graph?.emit(
      new EmitterEvent('@graph/EdgePropertyChanged', {
        edge: this,
        key,
        value,
        previous: previousValue,
      }),
    );

    const previous = this.properties;
    // Only `value` is new, so only `value` needs lifting (item 349).
    this.#commitNormalized({ ...previous, [key]: normalizePropertyValue(value) });
    this.#graph?.reindexEdgeProperty(this, key, previous[key], value);
  }

  setProperties(asked: Record<string, unknown>): void {
    // A key written as `undefined` is REMOVED (owner ruling 2026-12-09, item 3696): the call splits into its sets and
    // its removals. Every check runs before anything is written (the removals' required-key checks here, the sets'
    // checks below), so a violation leaves the element untouched.
    const removals = Object.keys(asked).filter((key) => asked[key] === undefined);
    let given = asked;

    if (removals.length > 0) {
      for (const key of removals) {
        if (key in this.properties) {
          this.#graph?.assertEdgeRequiredOnRemove(this, key);
        }
      }

      given = Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== undefined));
      this.#setDefined(given);
      this.removeProperties(removals);

      return;
    }

    this.#setDefined(given);
  }

  #setDefined(given: Record<string, unknown>): void {
    // Only the keys whose value CHANGES are written, recorded and announced; a key written with the value it already
    // holds is a no-op (owner ruling 2026-12-09), and a call that changes nothing emits nothing.
    const props = this.#graph ? changedEntries(this.properties, given) : given;

    // Every unchanged value equals a stored one, which was validated when it was written.
    if (this.#graph && Object.keys(props).length === 0) {
      return;
    }

    for (const key of Object.keys(props)) {
      validatePropertyValue(props[key]);
      this.#graph?.assertEdgeRequiredOnSet(this, key, props[key]);
      this.#graph?.assertEdgeTypeOnSet(this, key, props[key]);
      this.#graph?.assertEdgeUniqueOnSet(this, key, props[key]);
    }

    const previousValues = Object.fromEntries(
      Object.keys(props).map((key) => [key, this.properties[key]]),
    );
    const g = this.#graph;
    const { id } = this;
    const undoRestore = Object.keys(props).filter((key) => key in this.properties);
    const undoRemove = Object.keys(props).filter((key) => !(key in this.properties));
    const undoValues = Object.fromEntries(undoRestore.map((key) => [key, this.properties[key]]));
    g?.recordUndo(() => {
      const e = g.getEdgeById(id);

      if (!e) {
        return;
      }

      if (undoRestore.length > 0) {
        e.setProperties(undoValues);
      }

      if (undoRemove.length > 0) {
        e.removeProperties(undoRemove);
      }
    });

    this.#graph?.emit(
      new EmitterEvent('@graph/EdgePropertiesChanged', {
        edge: this,
        next: props,
        previous: previousValues,
      }),
    );

    const previous = this.properties;
    // `normalizeProperties` over `props` alone is O(|props|), not O(K) (item 349).
    this.#commitNormalized({ ...previous, ...normalizeProperties(props) });

    for (const key of Object.keys(props)) {
      this.#graph?.reindexEdgeProperty(this, key, previous[key], props[key]);
    }
  }

  removeProperty(key: string): void {
    if (!this.hasProperty(key)) {
      return;
    }

    this.#graph?.assertEdgeRequiredOnRemove(this, key);
    const g = this.#graph;
    const { id } = this;
    const previousValue = this.properties[key];
    g?.recordUndo(() => g.getEdgeById(id)?.setProperty(key, previousValue));
    this.#graph?.emit(
      new EmitterEvent('@graph/EdgePropertyRemoved', { edge: this, key, previous: previousValue }),
    );

    const previous = this.properties;
    // A removal introduces no value at all, so nothing needs lifting (item 349).
    this.#commitNormalized(Object.fromEntries(Object.entries(previous).filter(([k]) => key !== k)));
    this.#graph?.reindexEdgeProperty(this, key, previous[key], undefined);
  }

  removeProperties(asked: string[]): void {
    // Removing an absent key is a no-op (owner ruling 2026-12-09): only the PRESENT keys are removed and announced.
    const keys = asked.filter((key) => key in this.properties);

    if (keys.length === 0) {
      return;
    }

    for (const key of keys) {
      if (key in this.properties) {
        this.#graph?.assertEdgeRequiredOnRemove(this, key);
      }
    }

    const g = this.#graph;
    const { id } = this;
    const removed = Object.fromEntries(
      keys.filter((key) => key in this.properties).map((key) => [key, this.properties[key]]),
    );
    g?.recordUndo(() => g.getEdgeById(id)?.setProperties(removed));
    this.#graph?.emit(
      new EmitterEvent('@graph/EdgePropertiesRemoved', { edge: this, keys, previous: removed }),
    );

    const previous = this.properties;
    this.#commitNormalized(
      Object.fromEntries(Object.entries(previous).filter(([k]) => !keys.includes(k))),
    );

    for (const key of keys) {
      this.#graph?.reindexEdgeProperty(this, key, previous[key], undefined);
    }
  }

  /**
   * Removes the reference from this to the graph container
   */
  evict(): void {
    this.#graph = null;
    // Symmetrical with `Vertex.evict`: the box belonged to a graph this edge has left.
    this.#lbox = undefined;
  }

  toJSON(): Record<string, unknown> {
    // Sorted labels + property keys so a returned edge serializes
    // byte-identically to the native engine (see Vertex.toJSON). Top-level
    // field order (`id, from, to, labels, properties`) matches native's edge
    // `Value::Map` layout in gql/eval.rs.
    // `[...set]` rather than `Array.from(set)`, and no `sort()` below two labels: spread hits
    // the engine's fast path for an unmodified Set iterator where `Array.from` walks the generic
    // iterator protocol, and a one-element sort is a no-op that still enters the sort machinery.
    // 73.1 -> 35.2 ns/element, measured; audit item 398.
    const ls = this.labels;
    const labels = [...ls];

    if (ls.size > 1) {
      labels.sort();
    }

    return {
      id: this.id,
      from: this.fromId,
      to: this.toId,
      labels,
      properties: sortedByKey(this.properties),
    };
  }
}

/** The entries of `given` that differ from `stored` (a new key, or a value `isSameStoredValue` does not match). */
const changedEntries = (
  stored: Record<string, unknown>,
  given: Record<string, unknown>,
): Record<string, unknown> => {
  let out: Record<string, unknown> | undefined;
  const keys = Object.keys(given);

  for (const key of keys) {
    if (!(key in stored) || !isSameStoredValue(stored[key], given[key])) {
      out ??= {};
      out[key] = given[key];
    }
  }

  if (out === undefined) {
    return {};
  }

  // The common case, every key changing, keeps the caller's object (no copy).
  return Object.keys(out).length === keys.length ? given : out;
};
