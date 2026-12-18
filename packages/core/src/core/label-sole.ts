import { ErrorCode, LenkeError } from '@lenke/errors';

/**
 * `LabelBox.sole`'s derivation, in its own module (item 2085).
 *
 * **WHY IT IS NOT IN `Graph.ts` WITH THE TYPE IT SERVES.** `Vertex` and `Edge` already import
 * `Graph` as `import type`, which is erased and creates no runtime edge. Importing a VALUE from
 * `Graph.ts` turned that into a real cycle and `import/no-cycle` refused it — correctly, since
 * `Graph.ts` imports both elements back. A leaf module both sides can import is the fix the lint
 * itself suggests, and it is the same reason `propOf` lives in a value-accessor layer rather than
 * beside the bindings it reads.
 */

/**
 * A label set's sole member, or `undefined` for zero or many.
 *
 * `size === 1` IS CHECKED FIRST so `values()` is never called on an empty set, and the
 * two-or-more case returns `undefined` rather than an arbitrary member: a reader that treated "some
 * label" as "the label" would answer a single-label test wrongly for a multi-labelled element.
 */
export const soleLabelOf = (labels: ReadonlySet<string>): string | undefined => {
  if (labels.size !== 1) {
    return undefined;
  }

  const [one] = labels;

  return one;
};

const READ_ONLY_MESSAGE =
  'labels are read-only: use graph.addLabelToVertex / removeLabelFromVertex / setVertexLabels, ' +
  'or addLabelToEdge / removeLabelFromEdge / setEdgeLabels';

/**
 * An element's label set: a real `Set` whose mutators THROW (owner rulings Q8 and Q17, item 3714).
 *
 * `v.labels` used to hand out the graph's own mutable `Set`, and the public `labels =` setter wrote
 * it without touching `verticesByLabel`, events, constraints or the undo log, so every label elision
 * could answer wrongly afterwards (items 1553, 1917). Labels now change only through the Graph
 * methods, and what a caller reads is this: `has`, `size`, iteration, spread and `instanceof Set` all
 * behave as a plain `Set`; `add`, `delete` and `clear` throw and name the methods to use instead.
 *
 * Instances are INTERNED ({@link internLabelSet}): every element with the same labels in the same
 * order shares one, which is also what makes throwing mandatory rather than polite.
 */
export class ReadOnlySet<T> extends Set<T> {
  constructor(items?: Iterable<T>) {
    super();

    // `Set`'s own constructor calls `this.add`, which throws here, so the members go in through the
    // base method directly.
    for (const item of items ?? []) {
      super.add(item);
    }
  }

  override add(_value: T): never {
    throw new LenkeError(READ_ONLY_MESSAGE, { code: ErrorCode.InvalidGraphOp });
  }

  override delete(_value: T): never {
    throw new LenkeError(READ_ONLY_MESSAGE, { code: ErrorCode.InvalidGraphOp });
  }

  override clear(): never {
    throw new LenkeError(READ_ONLY_MESSAGE, { code: ErrorCode.InvalidGraphOp });
  }
}

/**
 * The central intern table: ONE `ReadOnlySet` per distinct label sequence (item 3714, owner ruling
 * Q17). Keyed in INSERTION order, not sorted, so a set iterates exactly as the labels were written,
 * as a fresh `Set` did. Module-level like the one-label table before it, so it is shared across
 * graphs; capped, so a program minting unbounded label combinations stops interning past the cap
 * rather than growing without bound (a set made past the cap is still a correct `ReadOnlySet`).
 */
const INTERNED = new Map<string, ReadOnlySet<string>>();
const INTERN_CAP = 1 << 16;

/**
 * The shared `ReadOnlySet` for these labels, in first-occurrence order, a repeat ignored (as `new Set(labels)` would).
 * Takes an ARRAY so a write builds no throwaway `Set` before interning: the first version took a `Set` and cost a
 * two-label ingest 22% and a relabel 70% (item 3714). The key is built in one pass, with no spread or `join`.
 */
export const internLabelSet = (
  labels: ReadonlySet<string> | readonly string[],
): ReadOnlySet<string> => {
  const list: readonly string[] = Array.isArray(labels) ? labels : [...labels];
  // `[]` gets a key no non-empty sequence can produce: a member containing the separator is not interned at all.
  let key = '\u0000';
  let first = true;

  for (let i = 0; i < list.length; i += 1) {
    const label = list[i];

    // A repeat: `indexOf` over a handful of labels beats building a `Set` to find it.
    if (list.indexOf(label) < i) {
      continue;
    }

    // A label CONTAINING the separator would make `['a\u0000b']` and `['a', 'b']` one key, so such a sequence is
    // simply not interned.
    if (label.includes('\u0000')) {
      return new ReadOnlySet(list);
    }

    key = first ? label : `${key}\u0000${label}`;
    first = false;
  }

  const hit = INTERNED.get(key);

  if (hit !== undefined) {
    return hit;
  }

  const set = new ReadOnlySet(list);

  if (INTERNED.size < INTERN_CAP) {
    INTERNED.set(key, set);
  }

  return set;
};

/**
 * The transition memo: per interned set, the interned set reached by adding or removing one label. A relabel (`SET
 * n:R` over many vertices) moves every element along the same few edges of this graph of sets, so after the first it
 * is two map lookups and no key building: the keyed path alone left a 200,000-vertex relabel 17% slower than
 * per-element `Set`s (item 3714). ONE memo serves both directions: an add needs the label absent and a remove needs it
 * present, so from one set a label only ever leads one way. Weak, so a set that is dropped takes its memo with it.
 */
const STEPS = new WeakMap<ReadOnlySet<string>, Map<string, ReadOnlySet<string>>>();

const step = (
  from: ReadOnlySet<string>,
  label: string,
  build: () => readonly string[],
): ReadOnlySet<string> => {
  let edges = STEPS.get(from);

  if (edges === undefined) {
    edges = new Map();
    STEPS.set(from, edges);
  }

  let to = edges.get(label);

  if (to === undefined) {
    to = internLabelSet(build());
    edges.set(label, to);
  }

  return to;
};

/** `from` with `label` appended (the caller has checked it is absent), interned. */
export const internWithLabel = (from: ReadOnlySet<string>, label: string): ReadOnlySet<string> =>
  step(from, label, () => [...from, label]);

/** `from` without `label` (the caller has checked it is present), interned. */
export const internWithoutLabel = (from: ReadOnlySet<string>, label: string): ReadOnlySet<string> =>
  step(from, label, () => [...from].filter((l) => l !== label));

/** The shared one-label set: interned per label name (items 2854/2859), now a {@link ReadOnlySet}. */
/**
 * ONE label's interned set, cached by the exact label (item 3743). It was `internLabelSet([label])`, which built a
 * throwaway one-element ARRAY on every call to look the set up: every `labelSet` read of a single-label vertex or edge
 * paid it, and census W16 `out().outE().has(w, gt(3)).count()` built 1.6M arrays a run, one per edge. Its own map,
 * not a direct `INTERNED.get(label)`: a label CONTAINING the separator would collide with a multi-label key there
 * (`'a\u0000b'` is also `['a', 'b']`'s key). Such a label's set is not interned by `internLabelSet`; caching it here
 * only makes repeat reads share one read-only set.
 */
const SOLE = new Map<string, ReadOnlySet<string>>();

export const soleLabelSet = (label: string): ReadOnlySet<string> => {
  let set = SOLE.get(label);

  if (set === undefined) {
    set = internLabelSet([label]);
    SOLE.set(label, set);
  }

  return set;
};

export const NO_LABELS: ReadOnlySet<string> = internLabelSet([]);

/**
 * A label box's set, resolved ONCE from `sole` for a lazy single-label element and cached in the box
 * (item 2854). Interned, so caching it costs a pointer and no `Set`. Lives here, in the leaf module,
 * so `Edge`/`Vertex` can call it without importing a value from `Graph` (a cycle).
 */
export const labelSetOf = (box: {
  set: ReadOnlySet<string> | undefined;
  readonly sole: string | undefined;
}): ReadOnlySet<string> =>
  (box.set ??= box.sole === undefined ? NO_LABELS : soleLabelSet(box.sole));
