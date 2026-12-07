/**
 * Item 3493: does `set` hold ANY of `labels`? The loop form of `labels.some((l) => x.labelSet.has(l))`.
 *
 * That arrow captures the element, so JSC gave every per-element loop iteration that CONTAINED it its own scope (a
 * `JSLexicalEnvironment`), even when the arrow never ran: `hasLabel(Q).out(E).count()` made one per start, 66,710 a
 * query, with no filter after the label seed. A module-level function captures nothing. A leaf module (no imports) so
 * that any executor file can use it without joining an import cycle.
 */
export const hasAnyLabel = (set: ReadonlySet<string>, labels: readonly string[]): boolean => {
  for (const l of labels) {
    if (set.has(l)) {
      return true;
    }
  }

  return false;
};
