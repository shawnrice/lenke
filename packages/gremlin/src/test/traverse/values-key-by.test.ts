import { describe, expect, test } from 'bun:test';

/**
 * Item 2958: `by(traversal(values(k)))` in a KEY position over elements is rewritten to `by(k)`.
 *
 * ORACLE: the same plan with an `identity()` right before the grouping step. `identity` is not an element-producing
 * step, so the rewrite leaves that plan alone and its traversal `by` really runs.
 */
import { Graph } from '@lenke/core';

import {
  asGroupCountByKey,
  normalizePlanForRun,
  normalizeValuesKeyBy,
} from '../../executor/index.js';
import {
  V,
  both,
  count,
  group,
  groupCount,
  id,
  gt,
  identity,
  inE,
  label,
  is,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const KEYS: unknown[] = [1, 2, null, 'x', [1, 2], '[n1,n2,]', 2, true];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 25; i += 1) {
    const properties: Record<string, unknown> = { n: i };
    const k = KEYS[i % KEYS.length];

    if (i % 5 !== 4) {
      properties.k = Array.isArray(k) ? [...k] : k;
    }

    // Item 2968: two labels in BOTH insertion orders, and one vertex with none.
    const byRemainder: Record<number, string[]> = { 1: ['P', 'Q'], 3: ['Q', 'P'] };
    const labels = i === 24 ? [] : (byRemainder[i % 6] ?? ['P']);

    g.addVertex({ id: `v${i}`, labels, properties });
  }

  for (let i = 0; i < 25; i += 1) {
    for (const d of [1, 3]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 2 + d) % 25}`)!,
        labels: ['E'],
        properties: i % 4 === 0 ? {} : { k: KEYS[(i + d) % KEYS.length], n: i },
      });
    }
  }

  return g;
};

// `groupCount()`'s key order is UNSPECIFIED (owner ruling 2026-12-09, item 3701): Map entries compare SORTED, in the test.
const sortedEntries = (m: Map<unknown, unknown>): (readonly [string, unknown])[] =>
  [...m]
    .map(([k, v]) => [JSON.stringify(k), v] as const)
    .toSorted(([x], [y]) => x.localeCompare(y));
const json = (g: Graph, plan: Parameters<typeof toArray>[0]): string =>
  JSON.stringify(toArray(plan, g), (_k, v: unknown) => (v instanceof Map ? sortedEntries(v) : v));

describe('by(traversal(values(k))) in a key position is by(k) over elements (item 2958)', () => {
  const g = build();
  const heads = [
    ['V', () => [V()]],
    ['V.out', () => [V(), out('E')]],
    ['V.out.out', () => [V(), out('E'), out('E')]],
    ['V.both', () => [V(), both('E')]],
    ['V.outE', () => [V(), outE('E')]],
    ['V.inE', () => [V(), inE('E')]],
  ] as const;
  const tails = [
    ['groupCount', () => groupCount().by(traversal(values('k')))],
    [
      'group.by(count())',
      () =>
        group()
          .by(traversal(values('k')))
          .by(count()),
    ],
    [
      'group.by(values(n).sum())',
      () =>
        group()
          .by(traversal(values('k')))
          .by(traversal(values('n'), sum())),
    ],
  ] as const;

  for (const [headName, head] of heads) {
    for (const [tailName, tail] of tails) {
      test(`${headName}.${tailName}`, () => {
        const plan = traversal(...head(), tail());
        const oracle = traversal(...head(), identity(), tail());
        const rewritten = normalizeValuesKeyBy(plan);
        const last = rewritten.steps.at(-1) as { bys?: readonly { kind: string }[] };

        expect(last.bys?.[0].kind).toBe('key');
        expect(json(g, plan)).toBe(json(g, oracle));
      });
    }
  }

  // Item 2968: `by(traversal(label()))` / `by(traversal(id()))` in a key position are the TOKEN bys.
  for (const [headName, head] of heads) {
    for (const [tailName, tail] of [
      ['groupCount.by(label())', () => groupCount().by(traversal(label()))],
      ['groupCount.by(id())', () => groupCount().by(traversal(id()))],
      ['group.by(label()).by(count())', () => group().by(traversal(label())).by(count())],
    ] as const) {
      test(`${headName}.${tailName}`, () => {
        const plan = traversal(...head(), tail());
        const oracle = traversal(...head(), identity(), tail());
        const last = normalizeValuesKeyBy(plan).steps.at(-1) as {
          bys?: readonly { kind: string }[];
        };

        expect(last.bys?.[0].kind).toBe('token');
        expect(json(g, plan)).toBe(json(g, oracle));
      });
    }
  }

  test('the fused groupCount takes a token by: its synthetic walk ends in label() / id() (item 2968)', () => {
    for (const [token, tail] of [
      ['label', () => groupCount().by(traversal(label()))],
      ['id', () => groupCount().by(traversal(id()))],
    ] as const) {
      const fused = asGroupCountByKey(normalizeValuesKeyBy(traversal(V(), out('E'), tail())));

      expect(fused?.plan.steps.map((s) => s.kind)).toEqual(['V', 'out', token]);
    }
  });

  test('label() is not vacuous: both label orders and the unlabeled vertex reach the groups', () => {
    const [m] = toArray(traversal(V(), groupCount().by(traversal(label()))), g) as Map<
      unknown,
      number
    >[];

    expect(m.has('Q')).toBe(true);
    expect(m.has(null)).toBe(true);
  });

  test('label() / id() decline over a non-element input and with a second step', () => {
    for (const [i, plan] of [
      traversal(V(), values('k'), groupCount().by(traversal(label()))),
      traversal(V(), groupCount().by(traversal(label(), count()))),
    ].entries()) {
      expect(`${i} ${normalizeValuesKeyBy(plan) === plan}`).toBe(`${i} true`);
    }
  });

  test('not vacuous: the null, list and look-alike keys are all buckets, and absent keys drop', () => {
    const [m] = toArray(traversal(V(), groupCount().by(traversal(values('k')))), g) as Map<
      unknown,
      number
    >[];

    expect(m.has(null)).toBe(true);
    expect([...m.keys()].some((k) => Array.isArray(k))).toBe(true);
    expect(m.has('[n1,n2,]')).toBe(true);
    expect([...m.values()].reduce((a, b) => a + b, 0)).toBe(20);
  });

  test('the plan run routes on carries the key spelling', () => {
    const planned = normalizePlanForRun(
      traversal(V(), out('E'), groupCount().by(traversal(values('k')))),
    );
    const last = planned.steps.at(-1) as { bys?: readonly { kind: string; key?: string }[] };

    expect(last.bys).toEqual([{ kind: 'key', key: 'k' }]);
  });

  test('declines: a non-element input, a prototype name, a longer traversal, two keys, the value by only', () => {
    for (const [i, plan] of [
      traversal(V(), values('k'), groupCount().by(traversal(values('k')))),
      traversal(V(), groupCount().by(traversal(values('toString')))),
      traversal(V(), groupCount().by(traversal(out('E'), values('k')))),
      traversal(V(), groupCount().by(traversal(values('k', 'n')))),
      // `values(k)` FIRST, then more: the length check, not the kind check, must refuse it.
      traversal(V(), groupCount().by(traversal(values('n'), is(gt(3))))),
      traversal(
        V(),
        group()
          .by('k')
          .by(traversal(values('n'))),
      ),
    ].entries()) {
      expect(`${i} ${normalizeValuesKeyBy(plan) === plan}`).toBe(`${i} true`);
    }
  });
});
