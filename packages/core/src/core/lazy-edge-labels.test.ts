/**
 * Item 2854: a NEW single-label edge stores only `sole` — no label `Set` (256 B of a 939 B edge). Since item 3714 (owner
 * ruling Q17) a read resolves to the INTERNED one-label `ReadOnlySet` rather than building the edge's own, so a read
 * costs a pointer. Pinned here: the lazy state after insert, that every edge with one label shares one set, that an
 * in-place mutation THROWS, that the label indexes are built from `sole`, and that every label write path works.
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

  test('the first read resolves the INTERNED set, shared by every edge with that label (item 3714)', () => {
    const { g, e1, e2 } = build();
    const first = e1.labels;

    expect([...first]).toStrictEqual(['T']);
    expect(e1.labels).toBe(first);
    expect(g.elementLabels.get('e1')?.set).toBe(first);
    expect(g.elementLabels.get('e2')?.set).toBeUndefined();
    expect(e2.labels).toBe(first);
  });

  test('an in-place mutation THROWS and changes nothing (item 3714)', () => {
    const { e1, e2 } = build();

    expect(() => e1.labels.add('X')).toThrow('read-only');

    expect([...e1.labels]).toStrictEqual(['T']);
    expect([...e2.labels]).toStrictEqual(['T']);
  });

  test('label writes on a lazy edge: add, remove, setEdgeLabels', () => {
    const { g, e1, e2 } = build();

    g.addLabelToEdge('V', e1);
    expect([...e1.labels].sort()).toStrictEqual(['T', 'V']);
    expect([...(g.edgesByLabel.get('V') ?? [])].map((e) => e.id)).toStrictEqual(['e1']);

    g.removeLabelFromEdge('T', e2);
    expect([...e2.labels]).toStrictEqual([]);
    expect([...(g.edgesByLabel.get('T') ?? [])].map((e) => e.id).sort()).toStrictEqual(['e1', 'm']);

    const fresh = g.addEdge({ id: 'f', from: e1.from, to: e1.to, labels: ['W'], properties: {} });

    g.setEdgeLabels(fresh, ['Y']);
    expect([...fresh.labels]).toStrictEqual(['Y']);
    expect([...(g.edgesByLabel.get('Y') ?? [])].map((e) => e.id)).toStrictEqual(['f']);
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

    g.addLabelToEdge('X', e1);
    expect(e1.labelSet).toBe(e1.labels);
    expect([...e1.labelSet].sort()).toStrictEqual(['T', 'X']);
    expect([...e2.labelSet]).toStrictEqual(['T']);
    // A single-label vertex is lazy too (item 2859), and `labels` and `labelSet` are the same interned set (item 3714).
    expect([...a.labelSet]).toStrictEqual(['P']);
    expect(a.labelSet).toBe(a.labels);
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
