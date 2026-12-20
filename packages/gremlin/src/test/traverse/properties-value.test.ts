/**
 * Item 3168: `properties(k…).value()` is normalized to `values(k…)` (`normalizePropertiesValue`, first in
 * `normalizePlanForRun`). ORACLE: an `identity()` between the two steps, which breaks the pair, so the stream runs as
 * written. The fixture has a LIST value, a stored NULL, a MISSING key, edges with properties, and two keys at once.
 * A path-reading plan must NOT be normalized. Item 3219: so is `properties(k…).count()`, to `values(k…).count()`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizePropertiesValue } from '../../executor/traverse/properties-value.js';
import {
  Scope,
  V,
  count,
  hasValue,
  identity,
  limit,
  normalizePlanForRun,
  out,
  outE,
  path,
  properties,
  sum,
  toArray,
  traversal,
  value,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 10 };

    if (i % 4 === 1) {
      properties.m = [i, i + 1];
    } else if (i % 4 === 2) {
      properties.m = null;
    } else if (i % 4 === 3) {
      properties.m = `s${i}`;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  }

  for (let i = 0; i < 20; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 3) % 20}`)!,
      labels: ['E'],
      properties: i % 3 === 0 ? {} : { w: i % 5 },
    });
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'V().properties(n).value()',
    (o) => traversal(V(), properties('n'), ...(id(o) as never[]), value()),
  ],
  [
    'V().properties(m).value()',
    (o) => traversal(V(), properties('m'), ...(id(o) as never[]), value()),
  ],
  [
    'V().properties(n, m).value()',
    (o) => traversal(V(), properties('n', 'm'), ...(id(o) as never[]), value()),
  ],
  ['V().properties().value()', (o) => traversal(V(), properties(), ...(id(o) as never[]), value())],
  [
    'V().properties(nope).value().count()',
    (o) => traversal(V(), properties('nope'), ...(id(o) as never[]), value(), count()),
  ],
  [
    'out().properties(n).value().sum()',
    (o) => traversal(V(), out('E'), properties('n'), ...(id(o) as never[]), value(), sum()),
  ],
  [
    'outE().properties(w).value().sum()',
    (o) => traversal(V(), outE('E'), properties('w'), ...(id(o) as never[]), value(), sum()),
  ],
  [
    'V().properties(m).value().limit(3)',
    (o) => traversal(V(), properties('m'), ...(id(o) as never[]), value(), limit(3)),
  ],
];

describe('properties(k).value() is values(k) (item 3168)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);

      expect(normalizePropertiesValue(plan)).not.toBe(plan);
      // The oracle keeps its `properties` step: it really is the unfolded stream.
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'properties')).toBe(true);
      expect(toArray(plan, g)).toEqual(toArray(mk(true), g));
    });
  }

  test('the folded plan is the values(k) spelling', () => {
    expect(normalizePlanForRun(traversal(V(), properties('n', 'm'), value())).steps).toEqual(
      normalizePlanForRun(traversal(V(), values('n', 'm'))).steps,
    );
  });

  test('NOT folded: a path-reading plan (properties() puts property objects into the path)', () => {
    const withPath = traversal(V(), properties('n'), value(), path());

    expect(normalizePropertiesValue(withPath)).toBe(withPath);
    expect(normalizePlanForRun(withPath).steps.some((s) => s.kind === 'properties')).toBe(true);
  });
});

const COUNTS: [string, Mk][] = [
  [
    'V().properties(m).count() (list, null, string, missing)',
    (o) => traversal(V(), properties('m'), ...(id(o) as never[]), count()),
  ],
  [
    'V().properties(n, m).count()',
    (o) => traversal(V(), properties('n', 'm'), ...(id(o) as never[]), count()),
  ],
  ['V().properties().count()', (o) => traversal(V(), properties(), ...(id(o) as never[]), count())],
  [
    'V().properties(nope).count()',
    (o) => traversal(V(), properties('nope'), ...(id(o) as never[]), count()),
  ],
  [
    'out().properties(m).count()',
    (o) => traversal(V(), out('E'), properties('m'), ...(id(o) as never[]), count()),
  ],
  [
    'outE().properties(w).count() (edges, some without w)',
    (o) => traversal(V(), outE('E'), properties('w'), ...(id(o) as never[]), count()),
  ],
];

describe('properties(k).count() is values(k).count() (item 3219)', () => {
  const g = build();

  for (const [name, mk] of COUNTS) {
    test(name, () => {
      const plan = mk(false);

      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'properties')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'properties')).toBe(true);
      expect(toArray(plan, g)).toEqual(toArray(mk(true), g));
    });
  }

  test("NOT folded: a LOCAL count (it would count a list value's items)", () => {
    const local = traversal(V(), properties('m'), count(Scope.local));

    expect(normalizePropertiesValue(local)).toBe(local);
  });

  test('NOT folded: a path-reading plan', () => {
    const withPath = traversal(V(), properties('n'), count(), path());

    expect(normalizePropertiesValue(withPath)).toBe(withPath);
  });
});

const withMap = (): Graph => {
  const g = build();

  // A stored MAP with a `value` field: `hasValue` reads `.value` off the PROPERTY object, never off this map, so a
  // literal 5 must not match it on either spelling.
  g.addVertex({ id: 'vm', labels: ['P'], properties: { n: { value: 5 }, m: 5 } });

  return g;
};

const HAS_VALUE: [string, Mk][] = [
  [
    'V().properties(n).hasValue(5, -10).count()',
    (o) => traversal(V(), properties('n'), hasValue(5, -10), ...(id(o) as never[]), count()),
  ],
  [
    'V().properties(m).hasValue(null).count() (stored null)',
    (o) => traversal(V(), properties('m'), hasValue(null), ...(id(o) as never[]), count()),
  ],
  [
    "V().properties(m).hasValue('s3', 's7', 5).count()",
    (o) => traversal(V(), properties('m'), hasValue('s3', 's7', 5), ...(id(o) as never[]), count()),
  ],
  [
    'outE().properties(w).hasValue(0, 2).count() (edges)',
    (o) =>
      traversal(V(), outE('E'), properties('w'), hasValue(0, 2), ...(id(o) as never[]), count()),
  ],
  [
    'out().properties(n).hasValue(true, -0).count()',
    (o) =>
      traversal(V(), out('E'), properties('n'), hasValue(true, -0), ...(id(o) as never[]), count()),
  ],
];

describe('properties(k).hasValue(v…).count() is has(k, within(v…)).count() (item 3227)', () => {
  const g = withMap();

  for (const [name, mk] of HAS_VALUE) {
    test(name, () => {
      const plan = mk(false);

      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'hasValue')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'hasValue')).toBe(true);
      expect(toArray(plan, g)).toEqual(toArray(mk(true), g));
    });
  }

  test('NOT folded: a NaN, a list or an undefined literal, two keys, a local count', () => {
    for (const plan of [
      traversal(V(), properties('n'), hasValue(Number.NaN), count()),
      traversal(V(), properties('m'), hasValue([1, 2]), count()),
      traversal(V(), properties('m'), hasValue(undefined), count()),
      traversal(V(), properties('n', 'm'), hasValue(5), count()),
      traversal(V(), properties('n'), hasValue(5), count(Scope.local)),
    ]) {
      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'hasValue')).toBe(true);
    }
  });
});
