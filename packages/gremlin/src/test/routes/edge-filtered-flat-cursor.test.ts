// Item 3553: the edge-filtered hop walk offers a CURSOR over the flat edge array once the second-ask policy has chosen
// the flat arm, so a cursor-preferring fold (`tallyProjectedGroupCount`) stops walking a `Set` iterator per vertex.
//
// ORACLE: the same traversal with an `identity()` inserted, which breaks the fusion and runs the traverser pipeline.
// The answer is compared as JSON (a `groupCount` map's ENTRY ORDER is its first-seen key order, which the flat array
// must reproduce), on the FIRST run (the bucket walk) and on later runs (the flat cursor). The fixture yields more than
// `CURSOR_CHUNK` (4,096) values, so the cursor crosses a buffer boundary, and its edges are added OUT of target order
// with an interleaved second type, so a walk in any other order would show.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeFlatIsBuilt } from '../../executor/traverse/edge-flat.js';
import {
  fold,
  gt,
  groupCount,
  has,
  identity,
  inV,
  outE,
  toArray,
  traversal,
  V,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 1500; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: i % 9 === 4 ? {} : { k: (i * 7) % 23, n: i },
    });
  }

  for (let e = 0; e < 12000; e += 1) {
    const i = (e * 37) % 1500;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 13 + 5 + Math.floor(e / 1500) * 7) % 1500}`)!,
      labels: [e % 6 === 0 ? 'F' : 'E'],
      properties: { w: e % 5 },
    });
  }

  return g;
};

// A `Map` serializes as `{}` under `JSON.stringify`, which made the first draft of this file compare `[{}]` with `[{}]`
// and pass under every mutant. The replacer writes a Map as its ENTRY LIST, so the key order is compared too.
const json = (t: ReturnType<typeof traversal>, g: Graph): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

describe('the edge-filtered walk offers a flat cursor once the flat arm is chosen (item 3553)', () => {
  test('groupCount: the same map, in the same key order, on the bucket run and on the flat runs', () => {
    const g = build();
    const fused = traversal(V(), outE('E'), has('w', gt(0)), inV(), values('k'), groupCount());
    const oracle = json(
      traversal(V(), outE('E'), has('w', gt(0)), inV(), identity(), values('k'), groupCount()),
      g,
    );

    expect(json(fused, g)).toBe(oracle);
    // The second ask builds the flat array; the runs after it read it through the cursor.
    expect(json(fused, g)).toBe(oracle);
    expect(edgeFlatIsBuilt(g, true, 'E')).toBe(true);
    expect(json(fused, g)).toBe(oracle);
  });

  test('fold: the cursor crosses a CURSOR_CHUNK boundary without dropping or repeating a value', () => {
    const g = build();
    const fused = traversal(V(), outE('E'), has('w', gt(0)), inV(), values('n'), fold());
    const oracle = json(
      traversal(V(), outE('E'), has('w', gt(0)), inV(), identity(), values('n'), fold()),
      g,
    );

    expect((JSON.parse(oracle) as number[][])[0].length).toBeGreaterThan(4096);

    for (let r = 0; r < 3; r += 1) {
      expect(json(fused, g)).toBe(oracle);
    }
  });

  test('a filter that rejects whole chunks still ends only when the array does', () => {
    const g = build();
    const fused = traversal(V(), outE('E'), has('w', 4), inV(), values('k'), groupCount());
    const oracle = json(
      traversal(V(), outE('E'), has('w', 4), inV(), identity(), values('k'), groupCount()),
      g,
    );

    for (let r = 0; r < 3; r += 1) {
      expect(json(fused, g)).toBe(oracle);
    }
  });
});
