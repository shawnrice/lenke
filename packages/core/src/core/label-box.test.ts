import { describe, expect, test } from 'bun:test';

import { Edge } from './Edge.js';
import { Graph } from './Graph.js';
import { Vertex } from './Vertex.js';

// An element's label set now lives in a BOX that the element caches, so `v.labels` is a field
// load instead of a string-keyed `Map.get` into a map with one entry per element (audit item
// 162). Measured 18.84ms -> 4.10ms over 200,000 vertices testing one label each.
//
// This is the `prop-box.test.ts` suite's twin, and it carries everything that one does plus two
// asymmetries the label path has and the property path does not:
//
//   - a DETACHED element reads as having no labels. Until item 3714 a detached `Vertex` threw a raw
//     `TypeError` while an `Edge` read empty; owner ruling Q17 made them agree on the empty set.
//   - the returned set is an interned `ReadOnlySet` (item 3714): `add`/`delete`/`clear` throw, and
//     the write paths REPLACE `box.set` — so a reference held across a write goes stale, as it did.
describe('a label write is visible through every instance of the element', () => {
  test('two Vertex instances for one id share the write', () => {
    // `new Vertex({ ..., graph })` outside `addVertex` is a real construction path — `Graph`'s
    // own test suite uses it — so two ATTACHED instances can hold the same id. Caching the SET
    // rather than a box would let the first go stale here, silently.
    const g = new Graph();
    const first = g.addVertex({ id: 'v', labels: ['P'], properties: {} });

    // Read through `first` BEFORE the second instance exists, so its cache is populated and a
    // stale read is possible.
    expect([...first.labels]).toEqual(['P']);

    const second = new Vertex({ id: 'v', labels: ['Q'], graph: g, properties: {} });

    expect([...second.labels]).toEqual(['Q']);
    expect([...first.labels]).toEqual(['Q']);
  });

  test('addLabelToVertex through the second instance reaches the first', () => {
    const g = new Graph();
    const first = g.addVertex({ id: 'v', labels: ['P'], properties: {} });

    expect([...first.labels]).toEqual(['P']);

    const second = new Vertex({ id: 'v', labels: ['P'], graph: g, properties: {} });

    g.addLabelToVertex('R', second);

    expect([...first.labels]).toEqual(['P', 'R']);
    expect([...second.labels]).toEqual(['P', 'R']);
  });

  test('removeLabelFromVertex through the second instance reaches the first', () => {
    const g = new Graph();
    const first = g.addVertex({ id: 'v', labels: ['P', 'R'], properties: {} });

    expect([...first.labels]).toEqual(['P', 'R']);

    const second = new Vertex({ id: 'v', labels: ['P', 'R'], graph: g, properties: {} });

    g.removeLabelFromVertex('P', second);

    expect([...first.labels]).toEqual(['R']);
    expect([...second.labels]).toEqual(['R']);
  });

  test('setVertexLabels through one instance reaches the other (it replaced the labels SETTER, item 3714)', () => {
    const g = new Graph();
    const first = g.addVertex({ id: 'v', labels: ['P'], properties: {} });
    const second = new Vertex({ id: 'v', labels: ['P'], graph: g, properties: {} });

    // Both read, so both hold the box.
    expect([...first.labels]).toEqual(['P']);
    expect([...second.labels]).toEqual(['P']);

    g.setVertexLabels(first, ['Z']);

    expect([...second.labels]).toEqual(['Z']);
    expect([...first.labels]).toEqual(['Z']);
    // Unlike the setter it replaced, it maintains the index.
    expect([...g.getVerticesByLabel('P')].map((x) => x.id)).toEqual([]);
    expect([...g.getVerticesByLabel('Z')].map((x) => x.id)).toEqual(['v']);
    // And it writes through to the graph map, which is what anything reading the graph sees.
    expect([...(g.elementLabels.get('v')?.set ?? [])]).toEqual(['Z']);
  });

  test('two Edge instances for one id share the write', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const first = g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: {} });

    expect([...first.labels]).toEqual(['E']);

    const second = new Edge({ id: 'e', from: a, to: b, labels: ['F'], graph: g, properties: {} });

    expect([...second.labels]).toEqual(['F']);
    expect([...first.labels]).toEqual(['F']);
  });

  test('addLabelToEdge through the second instance reaches the first', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const first = g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: {} });

    expect([...first.labels]).toEqual(['E']);

    const second = new Edge({ id: 'e', from: a, to: b, labels: ['E'], graph: g, properties: {} });

    g.addLabelToEdge('F', second);

    expect([...first.labels]).toEqual(['E', 'F']);
  });
});

describe('moving an element to another graph drops the cached label box', () => {
  test('a Vertex reassigned to a new graph does not read the old labels', () => {
    // The box belongs to the FIRST graph's map. Without clearing the cache on reassignment the
    // element would keep reading the old graph's label set.
    const g1 = new Graph();
    const v = g1.addVertex({ id: 'v', labels: ['P'], properties: {} });

    expect([...v.labels]).toEqual(['P']);

    const g2 = new Graph();

    v.graph = g2;

    // g2 knows nothing about this id, so there is no set to read.
    expect([...v.labels]).toEqual([]);

    // And the ORIGINAL graph still holds its own value, untouched.
    expect([...(g1.elementLabels.get('v')?.set ?? [])]).toEqual(['P']);
  });

  test('an Edge reassigned to a new graph does not read the old labels', () => {
    const g1 = new Graph();
    const a = g1.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g1.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const e = g1.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: {} });

    expect([...e.labels]).toEqual(['E']);

    e.graph = new Graph();

    expect([...e.labels]).toEqual([]);
  });
});

describe('a detached element reads as having no labels, Vertex and Edge alike (item 3714)', () => {
  test('an evicted Vertex reads empty, even after its box was cached', () => {
    // It used to throw a raw TypeError (`this.#graph!`); owner ruling Q17 made it agree with Edge.
    // The cached box must not resurrect the labels, which is why `evict` clears it.
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });

    expect([...v.labels]).toEqual(['P']);
    g.removeVertex(v);

    expect([...v.labels]).toEqual([]);
  });

  test('an evicted Vertex that was NEVER read also reads empty', () => {
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });

    g.removeVertex(v);

    expect([...v.labels]).toEqual([]);
  });

  test('an evicted Edge reads as an empty set', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const e = g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: {} });

    expect([...e.labels]).toEqual(['E']);
    g.removeEdge(e);

    expect([...e.labels]).toEqual([]);
  });
});

describe('the returned set is live, and a held reference goes stale as it always did', () => {
  test('a reference held across addLabel does NOT see the new label', () => {
    // The write paths build a fresh `Set` and REPLACE `box.set`, exactly as they replaced the
    // map entry before. A box that mutated its set in place would make this reference update —
    // a behaviour change, not an optimization.
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });
    const held = v.labels;

    g.addLabelToVertex('R', v);

    expect([...held]).toEqual(['P']);
    expect([...v.labels]).toEqual(['P', 'R']);
  });

  test('a reference held across setVertexLabels does not see the new labels either', () => {
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });
    const held = v.labels;

    g.setVertexLabels(v, ['Q']);

    expect([...held]).toEqual(['P']);
    expect([...v.labels]).toEqual(['Q']);
  });

  test('a reference held across setEdgeLabels does not see the new labels', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const e = g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: {} });
    const held = e.labels;

    g.setEdgeLabels(e, ['F']);

    expect([...held]).toEqual(['E']);
    expect([...e.labels]).toEqual(['F']);
  });

  test('the getter hands back the graph object, and a write THROUGH it throws (item 3714)', () => {
    // Labels were the one unfrozen part of an element: `v.labels.add('X')` changed the graph with
    // no index, event or undo entry. The set is a `ReadOnlySet` now.
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });

    expect(v.labels).toBe(v.labels);
    expect(() => v.labels.add('X')).toThrow('read-only');

    expect([...v.labels]).toEqual(['P']);
  });
});

describe('the label index and the multi-type edge count still track the box', () => {
  test('verticesByLabel agrees with a read through a second instance', () => {
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });
    const alias = new Vertex({ id: 'v', labels: ['P'], graph: g, properties: {} });

    g.addLabelToVertex('R', alias);

    expect([...v.labels]).toEqual(['P', 'R']);
    expect([...g.getVerticesByLabel('R')].map((x) => x.id)).toEqual(['v']);
  });

  test('multiTypeEdgeCount still sees the 1 -> 2 -> 1 transitions', () => {
    // `addLabelToEdge` decides this from `next.size`, which is computed from a read of the box.
    // A box bug that lost a label would silently re-arm an O(1) count shortcut that is not safe.
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const e = g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: {} });

    expect(g.multiTypeEdgeCount).toBe(0);

    g.addLabelToEdge('F', e);
    expect(g.multiTypeEdgeCount).toBe(1);
    expect([...e.labels]).toEqual(['E', 'F']);

    g.removeLabelFromEdge('F', e);
    expect(g.multiTypeEdgeCount).toBe(0);
    expect([...e.labels]).toEqual(['E']);
  });

  test('a rolled-back label add leaves the box as it was', () => {
    // The undo path replays through `removeLabelFromVertex`, which reads and writes the box.
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['P'], properties: {} });

    expect(() => {
      g.transaction(() => {
        g.addLabelToVertex('R', v);
        expect([...v.labels]).toEqual(['P', 'R']);

        throw new Error('rollback');
      });
    }).toThrow('rollback');

    expect([...v.labels]).toEqual(['P']);
  });
});
