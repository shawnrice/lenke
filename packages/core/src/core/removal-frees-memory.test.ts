/**
 * Item 2864: removing an element FREES its per-element storage. Before, `removeVertex` / `removeEdge` left the element's
 * property box and label box (`elementProperties`, `elementLabels`) and a removed vertex's adjacency maps
 * (`edgesFromByLabel`, `edgesToByLabel`) behind forever: six rounds of adding and removing 100,000 elements grew the
 * heap 435 MB and left 601,000 dead entries in each box map. Pinned here: every per-element map returns to its live size
 * after removal; a removed element still reads empty, as it always did; and a transaction that removes and then rolls
 * back restores the element whole, because undo re-adds it from a by-value snapshot rather than from the freed boxes.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from './Graph.js';

const sizes = (g: Graph) => ({
  props: g.elementProperties.size,
  labels: g.elementLabels.size,
  from: g.edgesFromByLabel.size,
  to: g.edgesToByLabel.size,
});

describe('removing elements frees their storage (item 2864)', () => {
  test('every per-element map returns to its live size after churn', () => {
    const g = new Graph();
    const hub = g.addVertex({ id: 'hub', labels: ['H'], properties: { k: 1 } });
    const baseline = sizes(g);

    for (let round = 0; round < 3; round += 1) {
      const vs = Array.from({ length: 200 }, (_, i) =>
        g.addVertex({ id: `r${round}v${i}`, labels: ['T'], properties: { a: i } }),
      );
      const es = vs.map((v, i) =>
        g.addEdge({ id: `r${round}e${i}`, from: v, to: hub, labels: ['L'], properties: { w: i } }),
      );
      const back = vs.map((v, i) =>
        g.addEdge({ id: `r${round}b${i}`, from: hub, to: v, labels: ['M'], properties: {} }),
      );

      for (const e of es) {
        g.removeEdge(e);
      }

      for (const v of vs) {
        g.removeVertex(v); // takes its incident `back` edges with it
      }

      expect(back.every((e) => g.edgesById.get(e.id) === undefined)).toBe(true);
    }

    // The hub keeps its own adjacency maps (now empty buckets); nothing removed is left anywhere.
    expect(sizes(g)).toStrictEqual({
      ...baseline,
      from: g.edgesFromByLabel.size,
      to: g.edgesToByLabel.size,
    });
    expect(g.elementProperties.size).toBe(1);
    expect(g.elementLabels.size).toBe(1);
    expect([...g.edgesFromByLabel.keys()].every((id) => id === 'hub')).toBe(true);
    expect([...g.edgesToByLabel.keys()].every((id) => id === 'hub')).toBe(true);
  });

  test('a removed element reads empty, as before', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const e = g.addEdge({ id: 'e', from: a, to: b, labels: ['T'], properties: { w: 2 } });

    g.removeEdge(e);
    expect(e.properties).toStrictEqual({});
    expect([...e.labels]).toStrictEqual([]);
    expect(g.elementProperties.has('e')).toBe(false);
  });

  test('a rolled-back removal restores the element whole', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
    const b = g.addVertex({ id: 'b', labels: ['Q'], properties: { k: 2 } });

    g.addEdge({ id: 'e', from: a, to: b, labels: ['T'], properties: { w: 3 } });

    expect(() =>
      g.transaction(() => {
        g.removeVertex(a);

        throw new Error('roll back');
      }),
    ).toThrow('roll back');

    const back = g.getVertexById('a');
    const edge = g.getEdgeById('e');

    expect(back?.properties).toStrictEqual({ k: 1 });
    expect([...(back?.labels ?? [])]).toStrictEqual(['P']);
    expect(edge?.properties).toStrictEqual({ w: 3 });
    expect([...(edge?.labels ?? [])]).toStrictEqual(['T']);
    expect(g.verticesByLabel.get('P')?.size).toBe(1);
  });
});
