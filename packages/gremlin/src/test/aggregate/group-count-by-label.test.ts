// Item 3636: `V()` / `E()` `.groupCount().by(T.label)` (and `by(label())`, normalized to the token) tallies each
// element's `firstLabel` straight off the id map in `groupCountShortcut`. ORACLE: an `identity()` after the source, which
// takes the plan past the two-step shortcut onto the generic `groupCount`. Compared as ENTRY LISTS (key order
// included). The fixture has multi-label vertices, an unlabelled vertex (a null key), labels changed after creation,
// and edges of two labels.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { E, T, V, groupCount, identity, label, toArray, traversal } from '../../index.js';

const g = new Graph();
const LABELS: string[][] = [['P'], ['Q', 'P'], [], ['R'], ['P', 'Q'], ['Q']];

for (let i = 0; i < 40; i += 1) {
  g.addVertex({ id: `v${i}`, labels: [...LABELS[i % LABELS.length]], properties: {} });
}

g.setVertexLabels(g.getVertexById('v0')!, ['Z']);
g.setVertexLabels(g.getVertexById('v3')!, ['Q', 'R']);

for (let e = 0; e < 30; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e}`)!,
    to: g.getVertexById(`v${(e * 7 + 1) % 40}`)!,
    labels: [e % 3 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

const entries = (rows: unknown[]): string =>
  JSON.stringify(rows.map((m) => (m instanceof Map ? [...m.entries()] : m)));

type Step = Parameters<typeof traversal>[number];

const CASES: [string, () => Step, () => Step][] = [
  ['V().groupCount().by(T.label)', () => V(), () => groupCount().by(T.label)],
  ['V().groupCount().by(label())', () => V(), () => groupCount().by(traversal(label()))],
  ['E().groupCount().by(T.label)', () => E(), () => groupCount().by(T.label)],
];

describe('groupCount().by(label) over the source (item 3636)', () => {
  for (const [name, source, agg] of CASES) {
    test(name, () => {
      const expected = entries(toArray(traversal(source(), identity(), agg()), g));

      expect(entries(toArray(traversal(source(), agg()), g))).toBe(expected);
    });
  }

  test('an unlabelled vertex counts under a null key', () => {
    const plain = entries(toArray(traversal(V(), groupCount().by(T.label)), g));

    expect(plain).toContain('null');
  });
});
