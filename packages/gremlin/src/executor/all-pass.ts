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

/**
 * Item 3600: does every test return exactly `want` on `x`? The loop form of `tests.every((t) => t(x) === want)`, which
 * captured `x` once per element tested (`degree-where-count.ts`'s existence filters).
 */
export const allEqual = <T, R>(tests: readonly ((x: T) => R)[], x: T, want: R): boolean => {
  // eslint-disable-next-line prefer-for-of -- a calling body: `for…of` can materialize `{ value, done }` per test
  for (let i = 0; i < tests.length; i += 1) {
    if (tests[i](x) !== want) {
      return false;
    }
  }

  return true;
};

/** Item 3600: does any test return `true` on `x`? The loop form of `tests.some((t) => t(x) === true)`. */
export const anyTrue = <T>(tests: readonly ((x: T) => boolean | undefined)[], x: T): boolean => {
  // eslint-disable-next-line prefer-for-of -- as `allEqual`
  for (let i = 0; i < tests.length; i += 1) {
    if (tests[i](x) === true) {
      return true;
    }
  }

  return false;
};
