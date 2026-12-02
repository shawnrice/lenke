/**
 * Item 2854: a NEW single-label edge stores only `sole` — no label `Set` (256 B of a 939 B edge) — and builds its OWN set
 * on first `edge.labels` read. Pinned here: the lazy state after insert (the memory property, and that the insert path
 * no longer materializes it), that the materialized set is the edge's own (stable identity; an in-place mutation stays
 * on that edge, exactly as before — the open `label-index-vs-setter` behaviour is unchanged, not fixed), that the label
 * indexes are built from `sole`, and that every label write path still works on a lazy edge.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from './Graph.js';

const build = () => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
  const e1 = g.addEdge({ id: 'e1', from: a, to: b, labels: ['T'], properties: {} });
  const e2 = g.addEdge({ id: 'e2', from: b, to: a, labels: ['T'], properties: {} });
  const multi = g.addEdge({ id: 'm', from: a, to: a, labels: ['T', 'U'], properties: {} });

  return { g, a, b, e1, e2, multi };
};

describe('single-label edges build their label Set lazily (item 2854)', () => {
  test('after insert, a single-label edge holds no Set; a multi-label edge does; indexes are complete', () => {
    const { g, a } = build();

    expect(g.elementLabels.get('e1')?.set).toBeUndefined();
    expect(g.elementLabels.get('e1')?.sole).toBe('T');
    expect(g.elementLabels.get('m')?.set).toBeInstanceOf(Set);
    expect([...(g.edgesByLabel.get('T') ?? [])].map((e) => e.id).sort()).toStrictEqual([
      'e1',
      'e2',
      'm',
    ]);
    expect([...(g.edgesByLabel.get('U') ?? [])].map((e) => e.id)).toStrictEqual(['m']);
    expect(a.adjFrom?.get('T')?.size).toBe(2);
    expect(g.multiTypeEdgeCount).toBe(1);
  });

  test('the first read builds the edge OWN set, with a stable identity', () => {
    const { g, e1, e2 } = build();
    const first = e1.labels;

    expect([...first]).toStrictEqual(['T']);
    expect(e1.labels).toBe(first);
    expect(g.elementLabels.get('e1')?.set).toBe(first);
    expect(g.elementLabels.get('e2')?.set).toBeUndefined();
    expect(e2.labels).not.toBe(first);
  });

  test('an in-place mutation stays on that one edge, as it always has', () => {
    const { e1, e2 } = build();

    e1.labels.add('X');

    expect([...e1.labels].sort()).toStrictEqual(['T', 'X']);
    expect([...e2.labels]).toStrictEqual(['T']);
  });

  test('label writes on a lazy edge: add, remove, the setter', () => {
    const { g, e1, e2 } = build();

    g.addLabelToEdge('V', e1);
    expect([...e1.labels].sort()).toStrictEqual(['T', 'V']);
    expect([...(g.edgesByLabel.get('V') ?? [])].map((e) => e.id)).toStrictEqual(['e1']);

    g.removeLabelFromEdge('T', e2);
    expect([...e2.labels]).toStrictEqual([]);
    expect([...(g.edgesByLabel.get('T') ?? [])].map((e) => e.id).sort()).toStrictEqual(['e1', 'm']);

    const fresh = g.addEdge({ id: 'f', from: e1.from, to: e1.to, labels: ['W'], properties: {} });

    fresh.labels = ['Y'];
    expect([...fresh.labels]).toStrictEqual(['Y']);
  });

  test('an id re-added after removal takes the eager path', () => {
    const { g, a, b } = build();

    g.removeEdge(g.getEdgeById('e1')!);
    const again = g.addEdge({ id: 'e1', from: a, to: b, labels: ['Z'], properties: {} });

    expect([...again.labels]).toStrictEqual(['Z']);
    expect([...(g.edgesByLabel.get('Z') ?? [])].map((e) => e.id)).toStrictEqual(['e1']);
  });

  // Item 2856: `labelSet` answers read-only membership without materializing; once an edge owns a set it is that set.
  test('labelSet reads a lazy edge without building its Set, and tracks the live set afterwards', () => {
    const { g, a, e1, e2, multi } = build();

    expect([...e1.labelSet]).toStrictEqual(['T']);
    expect(e1.labelSet.has('T')).toBe(true);
    expect(e1.labelSet.has('U')).toBe(false);
    expect(g.elementLabels.get('e1')?.set).toBeUndefined();
    expect(e1.labelSet).toBe(e2.labelSet);
    expect([...multi.labelSet].sort()).toStrictEqual(['T', 'U']);
    expect(multi.labelSet).toBe(multi.labels);

    e1.labels.add('X');
    expect(e1.labelSet).toBe(e1.labels);
    expect([...e1.labelSet].sort()).toStrictEqual(['T', 'X']);
    expect([...e2.labelSet]).toStrictEqual(['T']);
    // Since item 2859 a single-label vertex is lazy too: `labelSet` is the interned set until `labels` builds its own.
    expect([...a.labelSet]).toStrictEqual(['P']);
    const own = a.labels;

    expect(a.labelSet).toBe(own);
  });

  // Item 2859: single-label VERTICES are lazy as well.
  test('a single-label vertex holds no Set after insert; indexes, label writes and constraints still work', () => {
    const g = new Graph();
    g.createUniqueConstraint('User', 'email');
    const u = g.addVertex({ id: 'u', labels: ['User'], properties: { email: 'x@y' } });
    const p = g.addVertex({ id: 'p', labels: ['P'], properties: {} });
    const both = g.addVertex({ id: 'b', labels: ['P', 'Q'], properties: {} });

    expect(g.elementLabels.get('u')?.set).toBeUndefined();
    expect(g.elementLabels.get('p')?.set).toBeUndefined();
    expect(g.elementLabels.get('b')?.set).toBeInstanceOf(Set);
    expect([...(g.verticesByLabel.get('P') ?? [])].map((v) => v.id).sort()).toStrictEqual([
      'b',
      'p',
    ]);
    expect(() =>
      g.addVertex({ id: 'u2', labels: ['User'], properties: { email: 'x@y' } }),
    ).toThrow();

    expect([...p.labelSet]).toStrictEqual(['P']);
    expect(both.labelSet).toBe(both.labels);
    expect(g.elementLabels.get('p')?.set).toBeUndefined();

    g.addLabelToVertex('R', p);
    expect([...p.labels].sort()).toStrictEqual(['P', 'R']);
    expect([...(g.verticesByLabel.get('R') ?? [])].map((v) => v.id)).toStrictEqual(['p']);
    g.removeLabelFromVertex('User', u);
    expect([...u.labels]).toStrictEqual([]);
    expect(g.verticesByLabel.get('User')?.size ?? 0).toBe(0);
  });
});
