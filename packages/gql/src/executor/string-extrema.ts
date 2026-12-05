/**
 * Item 3271: a STRING `min` / `max` through item 2929's `Float64Array` extremum recurrence, by RANK.
 *
 * An extremum depends only on the ORDER of its values, so a reached far vertex's string can be replaced by its rank among
 * the distinct strings, sorted by the general fold's own `compareValues`, and the winning rank read back as that string.
 * The general fold keeps the FIRST of compare-equal values; two different strings that compare equal would make the
 * representative depend on walk order, so that case declines (`null`), as does a fold that mixes strings with other
 * values (the far pass checks that).
 */
import { compareValues } from './values.js';

/** The strings one extremum met, and the far vertex index each came from. */
export type StringSeeds = { readonly at: number[]; readonly values: string[] };

export const addStringSeed = (
  store: (StringSeeds | undefined)[],
  i: number,
  v: number,
  x: string,
): void => {
  store[i] ??= { at: [], values: [] };
  store[i].at.push(v);
  store[i].values.push(x);
};

/**
 * Writes each seeded vertex's RANK into `seed` and returns the sorted distinct strings (rank `r` is `strings[r]`), or
 * `null` when two different strings compare equal.
 */
export const rankStrings = (seeds: StringSeeds, seed: Float64Array): string[] | null => {
  const strings = [...new Set(seeds.values)].sort(compareValues);

  for (let r = 1; r < strings.length; r += 1) {
    if (compareValues(strings[r - 1], strings[r]) === 0) {
      return null;
    }
  }

  const rank = new Map(strings.map((s, r) => [s, r]));

  for (let j = 0; j < seeds.at.length; j += 1) {
    seed[seeds.at[j]] = rank.get(seeds.values[j])!;
  }

  return strings;
};

/**
 * Ranks every aggregate's strings into its seed. `null` declines: an aggregate met strings AND other values (its
 * non-null count exceeds its strings), or two different strings compared equal.
 */
export const rankAllStrings = (
  store: readonly (StringSeeds | undefined)[],
  seeds: readonly ({ sum: Float64Array; have: Float64Array } | undefined)[],
): (string[] | undefined)[] | null => {
  const ranks: (string[] | undefined)[] = [];

  for (let i = 0; i < store.length; i += 1) {
    const s = store[i];
    const seed = seeds[i];

    if (s === undefined || seed === undefined) {
      ranks.push(undefined);
      continue;
    }

    let have = 0;

    for (const h of seed.have) {
      have += h;
    }

    const strings = have === s.at.length ? rankStrings(s, seed.sum) : null;

    if (strings === null) {
      return null;
    }

    ranks.push(strings);
  }

  return ranks;
};

/**
 * One far vertex's value for one aggregate: a string `min` / `max` goes to `store` (ranked later), anything else to the
 * fold's own `seedOne`. `false` hands the query back, as `seedOne` does.
 */
export const seedOrString = (
  name: string,
  x: unknown,
  seed: { sum: Float64Array; have: Float64Array },
  v: number,
  slot: { readonly store: (StringSeeds | undefined)[]; readonly i: number },
  seedOne: (
    name: never,
    x: unknown,
    seed: { sum: Float64Array; have: Float64Array },
    v: number,
  ) => boolean,
): boolean => {
  if (typeof x === 'string' && (name === 'min' || name === 'max')) {
    addStringSeed(slot.store, slot.i, v, x);
    seed.have[v] = 1;

    return true;
  }

  return seedOne(name as never, x, seed, v);
};

/** An output cell, read back from its rank when the aggregate was ranked (a null cell stays null). */
export const rankedCell = (strings: readonly string[] | undefined, cell: unknown): unknown =>
  strings === undefined || cell === null ? cell : strings[cell as number];

type Seed = { sum: Float64Array; have: Float64Array };

/**
 * Seeds one reached far vertex `v` for every aggregate with an argument (the fold's far pass), each through
 * `seedOrString`. `false` hands the query back.
 */
export const seedAggs = <E>(
  aggs: readonly ({ readonly name: string; readonly argFn?: (env: E) => unknown } | undefined)[],
  seeds: readonly (Seed | undefined)[],
  env: E,
  v: number,
  store: (StringSeeds | undefined)[],
  seedOne: (name: never, x: unknown, seed: Seed, v: number) => boolean,
): boolean => {
  for (let i = 0; i < aggs.length; i += 1) {
    const agg = aggs[i];
    const seed = seeds[i];

    if (
      agg?.argFn !== undefined &&
      seed !== undefined &&
      !seedOrString(agg.name, agg.argFn(env), seed, v, { store, i }, seedOne)
    ) {
      return false;
    }
  }

  return true;
};
