/**
 * Item 3514: does every test pass on `x`? The loop form of `tests.every((g) => g(x))`.
 *
 * That arrow captures `x`, so JSC gave each per-element loop iteration that contained it its own scope (a
 * `JSLexicalEnvironment`), item 3493's finding for `labels.some`. Census batch BA found it in item 3121's walk-count
 * reducer: one scope per VERTEX of the graph for every gated walk (`hasLabel(Q).out().out().values(n).sum()` made
 * 200,000 a query, `has(k).out().values(k).min()` 400,000). A module-level function captures nothing. A leaf module
 * (no imports), so any executor file can use it without joining an import cycle.
 */
export const allPass = <T>(tests: readonly ((x: T) => boolean)[], x: T): boolean => {
  for (const test of tests) {
    if (!test(x)) {
      return false;
    }
  }

  return true;
};

/**
 * Item 3514: does `props` hold ANY of `keys`? The loop form of `keys.some((k) => k in props)`, which captured the element
 * once per test (census BA13 `has(k).out().values(k).min()`: 200,000 scopes a query from its start gate alone).
 */
export const hasSomeKey = (
  props: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean => {
  for (const k of keys) {
    if (k in props) {
      return true;
    }
  }

  return false;
};
