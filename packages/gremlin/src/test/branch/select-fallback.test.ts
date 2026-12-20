/**
 * Item 3319: `select(k)` on a traverser WITHOUT the tag projects the entry `k` of its value when that value is a Map (a
 * `group`/`groupCount` row) or a plain object (a `project` row): TinkerPop's `Scoping` fallback. Neither branch had a
 * test of its own (a mutant dropping the Map branch passed all 9170 gremlin tests). Pinned on the run's output, and on
 * the multi-label form, and a key the row lacks still filters.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { V, as_, groupCount, project, select, toArray, traversal } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 6; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: { n: i, c: i % 2 === 0 ? 'even' : 'odd' },
    });
  }

  return g;
};

describe('select(k) falls back to the value’s own entry (item 3319)', () => {
  const g = build();

  test('a groupCount Map row', () => {
    expect(toArray(traversal(V(), groupCount().by('c'), select('even')), g)).toEqual([3]);
    expect(toArray(traversal(V(), groupCount().by('c'), select('even', 'odd')), g)).toEqual([
      { even: 3, odd: 3 },
    ]);
    expect(toArray(traversal(V(), groupCount().by('c'), select('none')), g)).toEqual([]);
  });

  test('a project object row', () => {
    expect(toArray(traversal(V(), project('x', 'y').by('n').by('c'), select('x')), g)).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    expect(toArray(traversal(V(), project('x', 'y').by('n').by('c'), select('y', 'x')), g)).toEqual(
      [0, 1, 2, 3, 4, 5].map((n) => ({ y: n % 2 === 0 ? 'even' : 'odd', x: n })),
    );
    expect(toArray(traversal(V(), project('x').by('n'), select('z')), g)).toEqual([]);
  });

  test('a TAG wins over the value’s entry of the same name', () => {
    const rows = toArray(traversal(V(), as_('x'), project('x').by('c'), select('x').by('n')), g);

    expect(rows).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
