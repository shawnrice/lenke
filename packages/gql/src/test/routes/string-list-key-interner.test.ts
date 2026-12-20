import { describe, expect, test } from 'bun:test';

/**
 * Item 3647: `objectKeyInterner` keys a one- or two-STRING list through string-keyed maps instead of building its
 * `valueKey` per row. The contract it must keep is the interner's own: two values meet the same group EXACTLY when
 * their `valueKey`s are equal, whichever arrives first and through whichever path. A differential over every ordered
 * pair of a value pool (each pair in a FRESH interner, both arrival orders), plus a query-level check.
 */
import { Graph } from '@lenke/core';

import { objectKeyInterner, valueKey } from '../../executor/rows.js';
import { query } from '../../index.js';

const POOL: readonly unknown[] = [
  ['a'],
  ['a'],
  ['b'],
  ['1'],
  [1],
  [''],
  ['a', 'b'],
  ['a', 'b'],
  ['b', 'a'],
  ['a', 'a'],
  ['a', 1],
  ['a', 'b', 'c'],
  [['a']],
  // A SECOND, distinct object of the same value: a list keyed by object identity would split them.
  [['a']],
  [null],
  [null],
  [1],
  'a',
  '[sa,]',
  { id: 'a' },
  null,
  [],
];

describe('objectKeyInterner keeps valueKey equality (item 3647)', () => {
  test('every ordered pair, each in a fresh interner', () => {
    for (const x of POOL) {
      for (const y of POOL) {
        const intern = objectKeyInterner();
        const kx = intern(x);
        const ky = intern(y);

        expect(kx === ky, `${JSON.stringify(x)} vs ${JSON.stringify(y)}`).toBe(
          valueKey(x) === valueKey(y),
        );
      }
    }
  });

  test('one interner over the whole pool, in two orders', () => {
    for (const pool of [POOL, [...POOL].reverse()]) {
      const intern = objectKeyInterner();
      const keys = pool.map((v) => intern(v));

      for (let i = 0; i < pool.length; i += 1) {
        for (let j = 0; j < pool.length; j += 1) {
          expect(keys[i] === keys[j]).toBe(valueKey(pool[i]) === valueKey(pool[j]));
        }
      }
    }
  });

  test('a query grouping labels(b) with single, double and triple labels', () => {
    const g = new Graph();
    const LABELS = [['P'], ['P', 'Q'], ['Q', 'P'], ['R', 'Q', 'P'], ['Q']];

    for (let i = 0; i < 25; i += 1) {
      g.addVertex({ id: `v${i}`, labels: [...LABELS[i % LABELS.length]], properties: {} });
    }

    const rows = query(g, 'MATCH (b) RETURN labels(b) AS l, count(*) AS c');
    const counts = new Map(rows.map((r) => [JSON.stringify(r.l), r.c]));

    // `labels` sorts, so ['P','Q'] and ['Q','P'] are ONE group.
    expect(counts.get('["P","Q"]')).toBe(10);
    expect(counts.get('["P"]')).toBe(5);
    expect(counts.get('["Q"]')).toBe(5);
    expect(counts.get('["P","Q","R"]')).toBe(5);
    expect(rows.length).toBe(4);
    expect(query(g, 'MATCH (b) RETURN count(DISTINCT labels(b)) AS c')).toEqual([{ c: 4 }]);
  });
});
