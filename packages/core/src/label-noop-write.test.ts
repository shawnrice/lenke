/*
 * Item 3353 — adding a label a vertex already carries (or removing one it does not carry) no longer copies and
 * re-commits its label set, and an add inside a transaction records the vertex for the commit pass only when a vertex
 * constraint exists (item 2181's guard, at this call site). WHAT MUST NOT CHANGE is pinned here:
 *
 * - ~~the EVENT is still emitted for a no-op add / remove~~ A no-op add / remove emits NOTHING (owner ruling 2026-12-09,
 *   item 3695: "It's CDC, and a no-op is not a change"), as `addLabelToEdge` already did;
 * - the INDEX write stays unconditional, so a redundant add still re-syncs an index entry the `labels` setter bypassed
 *   (item 1917, an open decision);
 * - rollback, and constraint enforcement inside a transaction.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from './index.js';

const seed = (): Graph => {
  const g = new Graph();

  g.addVertex({ id: 'a', labels: ['P', 'R'], properties: {} });
  g.addVertex({ id: 'b', labels: ['P'], properties: {} });

  return g;
};

describe('a no-op label write (item 3353)', () => {
  test('a no-op add keeps the labels and the index, and emits NO event', () => {
    const g = seed();
    const a = g.getVertexById('a')!;
    const seen: string[] = [];

    g.on('@graph/LabelAddedToVertex', () => seen.push('added'));
    g.addLabelToVertex('R', a);

    expect([...a.labels].sort()).toEqual(['P', 'R']);
    expect(g.verticesByLabel.get('R')?.has(a)).toBe(true);
    expect(seen).toEqual([]);
  });

  test('a no-op remove keeps the labels, and emits NO event', () => {
    const g = seed();
    const b = g.getVertexById('b')!;
    const seen: string[] = [];

    g.on('@graph/LabelRemovedFromVertex', () => seen.push('removed'));
    g.removeLabelFromVertex('R', b);

    expect([...b.labels]).toEqual(['P']);
    expect(g.verticesByLabel.get('R')?.has(b) ?? false).toBe(false);
    expect(seen).toEqual([]);
  });

  test('a real add and remove still change the labels and the index, and each emits once', () => {
    const g = seed();
    const b = g.getVertexById('b')!;
    const seen: string[] = [];

    g.on('@graph/LabelAddedToVertex', () => seen.push('added'));
    g.on('@graph/LabelRemovedFromVertex', () => seen.push('removed'));
    g.addLabelToVertex('R', b);
    expect([...b.labels].sort()).toEqual(['P', 'R']);
    expect(g.verticesByLabel.get('R')?.has(b)).toBe(true);

    g.removeLabelFromVertex('R', b);
    expect([...b.labels]).toEqual(['P']);
    expect(g.verticesByLabel.get('R')?.has(b) ?? false).toBe(false);
    expect(seen).toEqual(['added', 'removed']);
  });

  test('a no-op add inside an aborted transaction leaves the label (no undo entry removes it)', () => {
    const g = seed();
    const a = g.getVertexById('a')!;

    expect(() => {
      g.transaction(() => {
        g.addLabelToVertex('R', a);

        throw new Error('abort');
      });
    }).toThrow();
    expect([...a.labels].sort()).toEqual(['P', 'R']);
  });

  test('a real add inside an aborted transaction is rolled back', () => {
    const g = seed();
    const b = g.getVertexById('b')!;

    expect(() => {
      g.transaction(() => {
        g.addLabelToVertex('R', b);

        throw new Error('abort');
      });
    }).toThrow();
    expect([...b.labels]).toEqual(['P']);
    expect(g.verticesByLabel.get('R')?.has(b) ?? false).toBe(false);
  });

  test('a label add inside a transaction is still checked against a declared constraint', () => {
    // A graph with no `R` vertex yet: declaring the constraint validates existing data, and the seed's `a` lacks `req`.
    const g = new Graph();
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });

    g.createRequiredConstraint('R', 'req');

    expect(() => {
      g.transaction(() => {
        g.addLabelToVertex('R', b);
      });
    }).toThrow();
    expect([...b.labels]).toEqual(['P']);
  });

  test('setVertexLabels keeps the index in step, so nothing is left for a redundant add to re-sync', () => {
    // This row used to pin that a redundant add re-synced an index entry the `labels` setter had
    // bypassed (item 1917). The setter is gone (item 3714); its replacement maintains the index.
    const g = seed();
    const b = g.getVertexById('b')!;

    g.setVertexLabels(b, ['P', 'R']);
    expect(g.verticesByLabel.get('R')?.has(b)).toBe(true);

    g.addLabelToVertex('R', b);
    expect(g.verticesByLabel.get('R')?.has(b)).toBe(true);
    expect([...b.labels]).toEqual(['P', 'R']);
  });
});
