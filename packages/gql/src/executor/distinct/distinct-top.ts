/**
 * Item 3148: the best `cap` DISTINCT values under the engine's sort, for a `RETURN DISTINCT <x> ORDER BY <x>
 * [SKIP s] LIMIT l` whose rows are single values (`cap = s + l`).
 *
 * `detectDistinctProjection` kept EVERY distinct value (a `valueSet` plus a row each) and sorted them all to return a
 * page: `MATCH (a:Q)-[:E]->(z) RETURN DISTINCT z.n AS n ORDER BY n LIMIT 10` built ~200,000 rows for 10 (131 ms at
 * 200,000 nodes / fanout 8). Only values that can still make the page matter, so this keeps a sorted list of at most
 * `cap` and drops any value no better than its last entry WITHOUT a dedup check (it can never be emitted).
 *
 * EXACTNESS, against the general path's "first-seen distinct rows, then a STABLE sort, then the page":
 *
 * - ORDER is `compareSort`, the same comparator, with the same direction and NULLS placement;
 * - a value comparing EQUAL to an entry but distinct from it goes AFTER the entries it ties with, which is where the
 *   stable sort of first-seen rows puts it (it was seen later);
 * - DISTINCT is `valueSet`'s equivalence on PRIMITIVES (SameValueZero: `NaN` is one value, `0` and `-0` are one). A
 *   NON-primitive value (a temporal, a list, a map, an element) ABORTS (`overflowed`), and the caller runs its full
 *   path, whose `valueSet` owns those rules.
 */
import type { CountValue } from '../../ast.js';
import type { Params, Row } from '../core.js';
import { resolveCount } from '../rows.js';
import { compareSort } from '../values.js';

const same = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b));

export type DistinctTop = {
  readonly add: (value: unknown) => void;
  readonly overflowed: () => boolean;
  readonly values: () => readonly unknown[];
  /** The page: the kept values past `skip`, each as a one-column row. */
  readonly rows: (outName: string) => Row[];
};

/** The largest `skip + limit` kept; past it (or with no `LIMIT`, or no `ORDER BY`) the caller's full path runs. */
const DISTINCT_TOP_MAX = 4096;

export const distinctTop = (
  cap: number,
  descending: boolean,
  nullsFirst: boolean | undefined,
  skip = 0,
): DistinctTop => {
  const best: unknown[] = [];
  let overflow = false;
  const cmp = (a: unknown, b: unknown): number => compareSort(a, b, descending, nullsFirst);

  return {
    add: (value) => {
      if (overflow) {
        return;
      }

      if (value !== null && typeof value === 'object') {
        overflow = true;

        return;
      }

      if (cap <= 0 || (best.length === cap && cmp(value, best[cap - 1]) >= 0)) {
        return;
      }

      let at = best.length;

      for (let i = 0; i < best.length; i += 1) {
        if (same(best[i], value)) {
          return;
        }

        if (at === best.length && cmp(value, best[i]) < 0) {
          at = i;
        }
      }

      best.splice(at, 0, value);

      if (best.length > cap) {
        best.pop();
      }
    },
    overflowed: () => overflow,
    values: () => best,
    rows: (outName) => best.slice(skip).map((value): Row => ({ [outName]: value })),
  };
};

/** The bounded collector for an ordered DISTINCT page, or `undefined` when the full path must answer. */
export const distinctTopFor = (
  sort: { descending: boolean; nullsFirst: boolean | undefined } | undefined,
  skip: CountValue | undefined,
  limit: CountValue | undefined,
  params: Params,
): DistinctTop | undefined => {
  const skipN = resolveCount(skip, params) ?? 0;
  const limitN = resolveCount(limit, params);

  return sort === undefined || limitN === undefined || skipN + limitN > DISTINCT_TOP_MAX
    ? undefined
    : distinctTop(skipN + limitN, sort.descending, sort.nullsFirst, skipN);
};
