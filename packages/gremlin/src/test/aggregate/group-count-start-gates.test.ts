/**
 * Item 3377: `elementGroupCount` takes vertex GATES on the starts (between the head and the first hop), skipped in place
 * so the remaining starts keep their first-seen order, and declines when an index can seek a gate. ORACLE: an
 * `identity()` between the head and the gates, which ends the gate parse so the rung declines and the generic path runs.
 * A groupCount's KEY ORDER is observable, so answers compare as ordered entry lists.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { elementGroupCount } from '../../executor/aggregate/element-group-count.js';
import {
  V,
  both,
  eq,
  groupCount,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  label,
  lt,
  not,
  out,
  T,
  toArray,
  traversal,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['P', 'R'], ['P']];

const build = (): Graph => {
  const g = new Graph();
  const n = 45;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = (i * 7) % 6;
    }

    g.addVertex({ id: `v${i}`, labels: LABELS[i % 3], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 9 === 8) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();

const entries = (rows: unknown[]): string =>
  JSON.stringify(rows.map((m) => [...(m as Map<unknown, unknown>).entries()]));

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  ['out().groupCount()', () => [out('E'), groupCount()]],
  ['out().out().groupCount().by(k)', () => [out('E'), out('E'), groupCount().by('k')]],
  ['in().label().groupCount()', () => [in_('E'), label(), groupCount()]],
  ['both().groupCount().by(label)', () => [both('E'), groupCount().by(T.label)]],
];

describe('start gates in the element groupCount (item 3377)', () => {
  for (const [head, headSteps] of [
    ['V()', () => [V()]],
    ['V().hasLabel(P)', () => [V(), hasLabel('P')]],
  ] as const) {
    for (const [gateName, gates] of GATES) {
      for (const [tailName, tail] of TAILS) {
        test(`${head}.${gateName}.${tailName}`, () => {
          const plan = t(
            ...(headSteps() as never[]),
            ...(gates() as never[]),
            ...(tail() as never[]),
          );
          const oracle = t(
            ...(headSteps() as never[]),
            identity(),
            ...(gates() as never[]),
            ...(tail() as never[]),
          );

          expect(elementGroupCount(oracle, g)).toBeUndefined();
          expect(entries(toArray(plan, g))).toBe(entries(toArray(oracle, g)));
        });
      }
    }
  }

  test('the route pin: the rung takes a start-gated chain, and the gate is not vacuous', () => {
    const gated = t(V(), has('k', lt(3)), out('E'), groupCount().by('k'));
    const ungated = t(V(), out('E'), groupCount().by('k'));
    const answer = elementGroupCount(gated, g);

    expect(answer).toBeDefined();
    expect(entries(answer!)).not.toBe(entries(elementGroupCount(ungated, g)!));
  });

  // With a TWO-TYPE edge the dense tables refuse an untyped hop, so the rung takes `walkWeights`: the start gates must
  // reach that fallback too.
  test('the walkWeights fallback (a two-type edge, an untyped hop) takes the gates', () => {
    const mixed = build();

    mixed.addEdge({
      id: 'two-type',
      from: mixed.getVertexById('v1')!,
      to: mixed.getVertexById('v4')!,
      labels: ['E', 'F'],
      properties: {},
    });

    for (const gates of [[has('k', lt(3))], [hasNot('k')], [not(t(has('k', lt(3))))]]) {
      const plan = t(V(), ...(gates as never[]), out(), groupCount());
      const oracle = t(V(), identity(), ...(gates as never[]), out(), groupCount());

      expect(elementGroupCount(plan, mixed)).toBeDefined();
      expect(entries(toArray(plan, mixed))).toBe(entries(toArray(oracle, mixed)));
    }
  });

  test('an INDEXED start gate declines (the generic path seeks it)', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const plan = t(V(), has('k', eq(3)), out('E'), groupCount());

    expect(elementGroupCount(plan, g)).toBeDefined();
    expect(elementGroupCount(plan, indexed)).toBeUndefined();
    expect(entries(toArray(plan, indexed))).toBe(entries(toArray(plan, g)));
  });
});
