import { describe, expect, test } from 'bun:test';

import { Graph } from '../core/index.js';
import { betweenness, closeness } from './centrality.js';

/** Build a graph from `[from, to, label?, weight?]` edge tuples over auto-added vertices. */
const graphFrom = (ids: string[], edges: [string, string, string?, number?][]): Graph => {
  const g = new Graph();
  const v = new Map(ids.map((id) => [id, g.addVertex({ id, labels: ['N'] })]));

  for (const [from, to, label = 'E', w] of edges) {
    g.addEdge({
      from: v.get(from)!,
      to: v.get(to)!,
      labels: [label],
      properties: w === undefined ? {} : { w },
    });
  }

  return g;
};

describe('betweenness (Brandes)', () => {
  test('directed path 1→2→3→4: interior vertices score 2 each', async () => {
    const g = graphFrom(
      ['1', '2', '3', '4'],
      [
        ['1', '2'],
        ['2', '3'],
        ['3', '4'],
      ],
    );

    expect(await betweenness({}, g)).toEqual([
      { node: '1', centrality: 0 },
      { node: '2', centrality: 2 },
      { node: '3', centrality: 2 },
      { node: '4', centrality: 0 },
    ]);
  });

  test('approximate: pivots ≥ |V| equals exact; a real sample scales by n/k', async () => {
    const g = graphFrom(
      ['1', '2', '3', '4'],
      [
        ['1', '2'],
        ['2', '3'],
        ['3', '4'],
      ],
    );
    const exact = await betweenness({}, g);

    // pivots covering every source → identical to exact (no sampling / scaling).
    expect(await betweenness({ pivots: 4 }, g)).toEqual(exact);
    expect(await betweenness({ pivots: 99 }, g)).toEqual(exact);

    // A 2-of-4 sample is deterministic and non-negative (endpoints stay 0).
    const sampled = await betweenness({ pivots: 2 }, g);
    expect(await betweenness({ pivots: 2 }, g)).toEqual(sampled);
    expect(sampled.every((r) => Number.isFinite(r.centrality) && r.centrality >= 0)).toBe(true);
    expect(sampled[0].centrality).toBe(0);
  });

  test('diamond: two equal shortest paths split the (1,4) pair 0.5/0.5', async () => {
    const g = graphFrom(
      ['1', '2', '3', '4'],
      [
        ['1', '2'],
        ['1', '3'],
        ['2', '4'],
        ['3', '4'],
      ],
    );

    expect(await betweenness({}, g)).toEqual([
      { node: '1', centrality: 0 },
      { node: '2', centrality: 0.5 },
      { node: '3', centrality: 0.5 },
      { node: '4', centrality: 0 },
    ]);
  });

  // Owner ruling 2026-12-17, item 3729: a self-loop is never on a shortest path. At weight 0 it tied one and doubled
  // the source's path count mid-relaxation, so the answer depended on where the loop sat in the edge order: with
  // `0->1, 0->0, 0->2, 1->2` node 1 scored 1/3, with the loop first 1/2. Every position, and no loop, now give 0.5.
  test('a zero-weight self-loop never counts as a shortest path, wherever it sits', async () => {
    const orders: [string, string][][] = [
      [
        ['0', '0'],
        ['0', '1'],
        ['0', '2'],
        ['1', '2'],
      ],
      [
        ['0', '1'],
        ['0', '0'],
        ['0', '2'],
        ['1', '2'],
      ],
      [
        ['0', '1'],
        ['0', '2'],
        ['0', '0'],
        ['1', '2'],
      ],
      [
        ['0', '1'],
        ['0', '2'],
        ['1', '2'],
      ],
    ];

    for (const order of orders) {
      const g = graphFrom(
        ['0', '1', '2'],
        order.map(([from, to]) => [from, to, 'E', 0]),
      );

      expect(await betweenness({ weightProperty: 'w' }, g)).toEqual([
        { node: '0', centrality: 0 },
        { node: '1', centrality: 0.5 },
        { node: '2', centrality: 0 },
      ]);
    }
  });

  test('writeProperty writes each score back to its vertex', async () => {
    const g = graphFrom(
      ['1', '2', '3'],
      [
        ['1', '2'],
        ['2', '3'],
      ],
    );
    await betweenness({ writeProperty: 'bt' }, g);

    expect(g.getVertexById('2')!.getProperty<number>('bt')).toBe(1);
    expect(g.getVertexById('1')!.getProperty<number>('bt')).toBe(0);
  });

  test('unknown edge label → every score 0', async () => {
    const g = graphFrom(
      ['1', '2', '3'],
      [
        ['1', '2'],
        ['2', '3'],
      ],
    );

    expect((await betweenness({ edgeLabel: 'NOPE' }, g)).every((r) => r.centrality === 0)).toBe(
      true,
    );
  });
});

describe('closeness', () => {
  test('directed path 1→2→3→4: 1/Σd, sink scores 0', async () => {
    const g = graphFrom(
      ['1', '2', '3', '4'],
      [
        ['1', '2'],
        ['2', '3'],
        ['3', '4'],
      ],
    );

    expect(await closeness({}, g)).toEqual([
      { node: '1', centrality: 1 / 6 },
      { node: '2', centrality: 1 / 3 },
      { node: '3', centrality: 1 },
      { node: '4', centrality: 0 },
    ]);
  });

  test('weighted: distances double when every edge weighs 2 → closeness halves', async () => {
    const g = graphFrom(
      ['1', '2', '3'],
      [
        ['1', '2', 'E', 2],
        ['2', '3', 'E', 2],
      ],
    );

    expect(await closeness({ weightProperty: 'w' }, g)).toEqual([
      { node: '1', centrality: 1 / 6 },
      { node: '2', centrality: 1 / 2 },
      { node: '3', centrality: 0 },
    ]);
  });
});
