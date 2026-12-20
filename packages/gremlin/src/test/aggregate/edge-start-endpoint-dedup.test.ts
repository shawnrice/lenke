/**
 * Item 3380: `E()[.hasLabel(T…)][.has(…)…].outV|inV|bothV().dedup().count()` folds to
 * `V().where(outE|inE|bothE(T…).has(…)…).count()`. ORACLE: an `identity()` after the endpoint step, which ends the fold,
 * so the generic per-edge path with its dedup set runs. The fixture has a MISSING and a NULL `w`, edges carrying TWO
 * labels, F-only edges, self loops, and vertices with no edges at all.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  E,
  bothV,
  count,
  dedupe,
  gt,
  has,
  hasLabel,
  identity,
  inV,
  lt,
  normalizePlanForRun,
  outV,
  toArray,
  traversal,
} from '../../index.js';

const LABELS: readonly string[][] = [['E', 'F'], ['E'], ['F'], ['E']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      const properties: Record<string, unknown> = {};

      if (j === 1) {
        properties.w = null;
      } else if (j !== 2) {
        properties.w = (i + j) % 3;
      }

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 7 === 0 ? `v${i}` : `v${(i * 7 + j * 11 + 3) % 37}`)!,
        labels: LABELS[(i + j) % 4],
        properties,
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();

const FILTERS: [string, () => unknown[]][] = [
  ['(none)', () => []],
  ['has(w, 0)', () => [has('w', 0)]],
  ['has(w, gt(0))', () => [has('w', gt(0))]],
  ['hasLabel(F)', () => [hasLabel('F')]],
  ['hasLabel(E, F).has(w, 1)', () => [hasLabel('E', 'F'), has('w', 1)]],
  ['has(w, lt(2)).hasLabel(E)', () => [has('w', lt(2)), hasLabel('E')]],
];

const ENDPOINTS: [string, () => unknown][] = [
  ['outV()', outV],
  ['inV()', inV],
  ['bothV()', bothV],
];

describe('E()-headed endpoint dedup count folds to a where existence (item 3380)', () => {
  for (const [fn, filters] of FILTERS) {
    for (const [en, endpoint] of ENDPOINTS) {
      test(`E().${fn}.${en}.dedup().count()`, () => {
        const plan = t(E(), ...(filters() as never[]), endpoint() as never, dedupe(), count());
        const oracle = t(
          E(),
          ...(filters() as never[]),
          endpoint() as never,
          identity(),
          dedupe(),
          count(),
        );

        expect(normalizePlanForRun(plan).steps.map((s) => s.kind)).toEqual(['V', 'where', 'count']);
        expect(normalizePlanForRun(oracle).steps[0].kind).toBe('E');
        expect(toArray(plan, g)).toEqual(toArray(oracle, g));
      });
    }
  }

  test('not vacuous: the filters and the endpoint each change the count', () => {
    const answers = new Set(
      [
        t(E(), outV(), dedupe(), count()),
        t(E(), inV(), dedupe(), count()),
        t(E(), bothV(), dedupe(), count()),
        t(E(), has('w', 0), outV(), dedupe(), count()),
        t(E(), hasLabel('F'), outV(), dedupe(), count()),
      ].map((p) => JSON.stringify(toArray(p, g))),
    );

    expect(answers.size).toBe(5);
  });

  test('declines: E(ids), two hasLabel steps, a keyed dedup, a non-has filter, no count, hasKey', () => {
    for (const plan of [
      t(E('e1-0', 'e2-1'), outV(), dedupe(), count()),
      t(E(), hasLabel('E'), hasLabel('F'), outV(), dedupe(), count()),
      t(E(), outV(), dedupe().by('n'), count()),
      t(E(), identity(), outV(), dedupe(), count()),
      t(E(), outV(), dedupe()),
      // `has(w)` builds `hasKey`, which item 3184's edge existence does not read.
      t(E(), has('w'), outV(), dedupe(), count()),
    ]) {
      expect(normalizePlanForRun(plan).steps[0].kind).toBe('E');
    }
  });
});
