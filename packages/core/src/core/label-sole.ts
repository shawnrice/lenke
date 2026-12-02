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
export const soleLabelOf = (labels: Set<string>): string | undefined => {
  if (labels.size !== 1) {
    return undefined;
  }

  const [one] = labels;

  return one;
};

/**
 * A label box's `Set`, built ONCE from `sole` for a lazy single-label edge and cached in the box (item 2854). Lives
 * here, in the leaf module, so `Edge`/`Vertex` can call it without importing a value from `Graph` (a cycle).
 */
export const labelSetOf = (box: {
  set: Set<string> | undefined;
  readonly sole: string | undefined;
}): Set<string> => (box.set ??= new Set(box.sole === undefined ? [] : [box.sole]));

const SOLE_SETS = new Map<string, ReadonlySet<string>>();

/** A shared, READ-ONLY one-label set — interned per label name, never mutated, never handed out as an element's own set. */
export const soleLabelSet = (label: string): ReadonlySet<string> => {
  let set = SOLE_SETS.get(label);

  if (set === undefined) {
    set = new Set([label]);
    SOLE_SETS.set(label, set);
  }

  return set;
};

export const NO_LABELS: ReadonlySet<string> = new Set<string>();
