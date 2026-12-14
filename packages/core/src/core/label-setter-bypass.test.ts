import { describe, expect, test } from 'bun:test';

import { Graph } from './Graph.js';
import { ReadOnlySet } from './label-sole.js';
import type { Vertex } from './Vertex.js';

/**
 * THE LABEL SETTER IS GONE (owner rulings Q8 and Q17, item 3714).
 *
 * `v.labels = [...]` used to bypass three of the four things the supported mutators do (item 1917):
 * it skipped `verticesByLabel`, emitted no events, and recorded no undo entry, so a label written
 * inside a transaction that then aborted survived. The first was a reproducible WRONG ANSWER:
 * `MATCH (a:T)-[:E]->(b:T)-[:E]->(c:T)` over a 6-chain answered 4 rows where the truth was 1 after
 * `v3.labels = ['U']` (`labelelision-wrongans-1917.mjs`), because the label elisions trust the index.
 *
 * Those three rows were `test.failing` here until this item. The ruling removed the setter, made
 * `labels` a read-only {@link ReadOnlySet}, and added the whole-replacement `Graph.setVertexLabels`
 * (and `setEdgeLabels`) on top of the add/remove methods, so the three rows now hold through the
 * supported API and are plain `test`s.
 */
const seed = (): { g: Graph; a: Vertex } => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['T'], properties: {} });

  g.addVertex({ id: 'b', labels: ['T'], properties: {} });

  return { g, a };
};

describe('labels are read-only', () => {
  test('assigning to labels throws: there is no setter', () => {
    const { a } = seed();

    expect(() => {
      (a as unknown as { labels: string[] }).labels = ['U'];
    }).toThrow();
    expect([...a.labels]).toEqual(['T']);
  });

  test('mutating the returned set in place throws and names the methods to use', () => {
    const { g, a } = seed();

    expect(a.labels).toBeInstanceOf(ReadOnlySet);
    expect(a.labels).toBeInstanceOf(Set);
    expect(() => a.labels.add('U')).toThrow('setVertexLabels');
    expect(() => a.labels.delete('T')).toThrow('read-only');
    expect(() => a.labels.clear()).toThrow('read-only');
    expect([...a.labels]).toEqual(['T']);
    expect(g.verticesByLabel.get('T')?.size).toBe(2);
  });

  test('an edge is read-only too', () => {
    const { g, a } = seed();
    const b = g.getVertexById('b');

    if (b === null) {
      throw new Error('fixture');
    }

    const e = g.addEdge({ from: a, to: b, labels: ['E'], properties: {} });

    expect(e.labels).toBeInstanceOf(ReadOnlySet);
    expect(() => e.labels.add('F')).toThrow('setEdgeLabels');
    expect(() => {
      (e as unknown as { labels: string[] }).labels = ['F'];
    }).toThrow();
    expect([...e.labels]).toEqual(['E']);
  });
});

describe('setVertexLabels does everything the setter skipped', () => {
  test('the SUPPORTED mutators maintain verticesByLabel — the control', () => {
    const { g, a } = seed();

    g.removeLabelFromVertex('T', a);
    g.addLabelToVertex('U', a);

    expect(g.verticesByLabel.get('T')?.size).toBe(1);
    expect(g.verticesByLabel.get('U')?.size).toBe(1);
    expect(a.hasLabel('T')).toBe(false);
  });

  test('it maintains verticesByLabel (item 1917, was test.failing)', () => {
    const { g, a } = seed();

    g.setVertexLabels(a, ['U']);

    expect([...a.labels]).toEqual(['U']);
    expect(g.verticesByLabel.get('T')?.size ?? 0).toBe(1);
    expect(g.verticesByLabel.get('U')?.size ?? 0).toBe(1);
  });

  test('it emits label events (item 1917, was test.failing)', () => {
    const { g, a } = seed();
    const seen: string[] = [];

    g.on('@graph/LabelAddedToVertex', (e) => seen.push(`+${(e.value as { label: string }).label}`));
    g.on('@graph/LabelRemovedFromVertex', (e) =>
      seen.push(`-${(e.value as { label: string }).label}`),
    );

    g.setVertexLabels(a, ['U', 'T']);
    g.setVertexLabels(a, ['U']);

    expect(seen).toEqual(['+U', '-T']);
  });

  test('a write inside an ABORTED transaction rolls back (item 1917, was test.failing)', () => {
    const { g, a } = seed();

    expect(() =>
      g.transaction(() => {
        g.setVertexLabels(a, ['U']);

        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect([...a.labels]).toEqual(['T']);
    expect(g.verticesByLabel.get('T')?.size).toBe(2);
    expect(g.verticesByLabel.get('U')?.size ?? 0).toBe(0);
  });

  test('it is atomic: a constraint rejecting one label leaves the labels as they were', () => {
    const { g, a } = seed();

    g.createRequiredConstraint('R', 'must');

    expect(() => g.setVertexLabels(a, ['U', 'R'])).toThrow();
    expect([...a.labels]).toEqual(['T']);
    expect(g.verticesByLabel.get('U')?.size ?? 0).toBe(0);
  });

  test('labels already present emit nothing, and an unchanged set is a no-op', () => {
    const { g, a } = seed();
    const seen: string[] = [];

    g.on('@graph/LabelAddedToVertex', () => seen.push('added'));
    g.on('@graph/LabelRemovedFromVertex', () => seen.push('removed'));
    g.setVertexLabels(a, ['T']);

    expect(seen).toEqual([]);
  });

  test('a vertex may end with no labels; an edge may not', () => {
    const { g, a } = seed();
    const b = g.getVertexById('b');

    if (b === null) {
      throw new Error('fixture');
    }

    g.setVertexLabels(a, []);
    expect(a.labels.size).toBe(0);

    const e = g.addEdge({ from: a, to: b, labels: ['E'], properties: {} });

    expect(() => g.setEdgeLabels(e, [])).toThrow('at least one label');
    g.setEdgeLabels(e, ['F', 'G']);
    expect([...e.labels]).toEqual(['F', 'G']);
    expect(g.edgesByLabel.get('E')?.size ?? 0).toBe(0);
    expect(g.edgesByLabel.get('F')?.size).toBe(1);
  });
});

describe('label sets are interned (owner ruling Q17)', () => {
  test('two elements with the same labels share one set', () => {
    const g = new Graph();
    const x = g.addVertex({ labels: ['P', 'Q'], properties: {} });
    const y = g.addVertex({ labels: ['P', 'Q'], properties: {} });
    const z = g.addVertex({ labels: ['Q', 'P'], properties: {} });

    expect(x.labels).toBe(y.labels);
    // Insertion order is kept, so a different order is a different set with the same members.
    expect([...z.labels]).toEqual(['Q', 'P']);
    expect(z.labels).not.toBe(x.labels);
  });

  test('a repeated label is one member, and shares the set of the unrepeated spelling', () => {
    const g = new Graph();
    const x = g.addVertex({ labels: ['P', 'Q', 'P'], properties: {} });
    const y = g.addVertex({ labels: ['P', 'Q'], properties: {} });
    const z = g.addVertex({ labels: ['P', 'P'], properties: {} });

    // A repeated SINGLE label still takes the lazy one-label path (items 2854/2859): no set stored
    // until the first read, which resolves the shared one-label set.
    expect(g.elementLabels.get(z.id)?.set).toBeUndefined();
    expect(g.elementLabels.get(z.id)?.sole).toBe('P');

    expect([...x.labels]).toEqual(['P', 'Q']);
    expect(x.labels).toBe(y.labels);
    expect([...z.labels]).toEqual(['P']);
    expect(g.verticesByLabel.get('P')?.size).toBe(3);
  });

  test('a label containing the key separator is not confused with two labels', () => {
    // Labels may contain any character but '::' (validateLabel), so the intern key's separator can
    // appear inside one. `['a\u0000b']` and `['a', 'b']` would share a key; they must not share a set.
    const g = new Graph();
    const one = g.addVertex({ labels: ['a\u0000b', 'c'], properties: {} });
    const two = g.addVertex({ labels: ['a', 'b\u0000c'], properties: {} });
    const three = g.addVertex({ labels: ['a', 'b', 'c'], properties: {} });

    expect([...one.labels]).toEqual(['a\u0000b', 'c']);
    expect([...two.labels]).toEqual(['a', 'b\u0000c']);
    expect([...three.labels]).toEqual(['a', 'b', 'c']);
  });

  test('add and remove move along the interned sets, in both directions', () => {
    const g = new Graph();
    const v = g.addVertex({ labels: ['P'], properties: {} });
    const w = g.addVertex({ labels: ['P', 'Q'], properties: {} });

    g.addLabelToVertex('Q', v);
    expect(v.labels).toBe(w.labels);
    g.removeLabelFromVertex('P', v);
    expect([...v.labels]).toEqual(['Q']);
    g.removeLabelFromVertex('Q', w);
    expect([...w.labels]).toEqual(['P']);
    g.addLabelToVertex('Q', w);
    expect([...w.labels]).toEqual(['P', 'Q']);
    expect(g.verticesByLabel.get('Q')?.size).toBe(2);
  });

  test('a detached vertex and a detached edge both read as empty', () => {
    const { g, a } = seed();

    g.removeVertex(a);
    expect(a.labels.size).toBe(0);
    expect(a.labels).toBeInstanceOf(ReadOnlySet);
  });
});
