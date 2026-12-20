import { describe, expect, test } from 'bun:test';

/**
 * Item 2987: a WRONG ANSWER in the start-filtered hop counts. `hasLabel(L)` then ONE UNLABELLED hop, counted, on a
 * graph holding a TWO-TYPE edge, summed every type's bucket per vertex (`degreeOfTypes(byType, [])`) and so counted
 * that edge once per type: `hasLabel(PERSON).in().count()` answered 4 where the walk answers 3. Their guards tested
 * `labels.length > 1`, which an unlabelled hop (zero labels) passes. Found by the TS-vs-Rust gremlin fuzzer at
 * `FUZZ_SEED=1174695584`, as `…as('t').in().select('t').count()` (item 2967's `select` removal led it there).
 *
 * ORACLE: the same traversal with `identity()` before `count()`, which no fused count takes.
 */
import {
  V,
  both,
  count,
  createTestTinkerGraph,
  gt,
  has,
  hasLabel,
  identity,
  in_ as inV,
  out,
  toArray,
  traversal,
} from '../../index.js';

const build = () => {
  const g = createTestTinkerGraph();

  g.addVertex({
    id: '13',
    labels: ['PERSON', 'SOFTWARE'],
    properties: { name: 'hybrid', age: 40, lang: 'rust' },
  });
  // The TWO-TYPE edge: it sits in the KNOWS bucket AND the CREATED bucket of both its ends.
  g.addEdge({
    id: '14',
    from: g.getVertexById('6')!,
    to: g.getVertexById('1')!,
    labels: ['KNOWS', 'CREATED'],
    properties: { weight: 0.7 },
  });

  return g;
};

type Step = Parameters<typeof traversal>[1];

describe('an unlabelled hop over a two-type edge, counted (item 2987)', () => {
  const g = build();
  const shapes: [string, Step[]][] = [
    ['hasLabel(P).out()', [hasLabel('PERSON'), out()]],
    ['hasLabel(P).in()', [hasLabel('PERSON'), inV()]],
    ['hasLabel(P).both()', [hasLabel('PERSON'), both()]],
    ['hasLabel(P).in().hasLabel(P)', [hasLabel('PERSON'), inV(), hasLabel('PERSON')]],
    ['hasLabel(P).in().has(age, gt 30)', [hasLabel('PERSON'), inV(), has('age', gt(30))]],
    ['hasLabel(P).both().has(age, gt 30)', [hasLabel('PERSON'), both(), has('age', gt(30))]],
    ['hasLabel(S).out()', [hasLabel('SOFTWARE'), out()]],
    ['hasLabel(P).out(KNOWS)', [hasLabel('PERSON'), out('KNOWS')]],
    ['hasLabel(P).in(KNOWS, CREATED)', [hasLabel('PERSON'), inV('KNOWS', 'CREATED')]],
  ];

  for (const [name, steps] of shapes) {
    test(name, () => {
      expect(toArray(traversal(V(), ...steps, count()), g)).toEqual(
        toArray(traversal(V(), ...steps, identity(), count()), g),
      );
    });
  }

  test('the walk counts edge 14 once: three in-edges reach a PERSON', () => {
    expect(toArray(traversal(V(), hasLabel('PERSON'), inV(), count()), g)).toEqual([3]);
  });
});
