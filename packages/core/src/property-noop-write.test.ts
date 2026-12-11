/*
 * Item 3695 — a property write that changes nothing emits NO event (owner ruling 2026-12-09: "It's CDC, and a no-op is
 * not a change"). Before it, a same-value `setProperty`, a `setProperties` of unchanged values and a `removeProperties`
 * of absent keys each emitted. Pinned for vertices AND edges, single- and multi-key, plus what must still emit:
 * a real change, a `-0` over `0` (its bits differ), and a map value (compared conservatively, so an equal map still
 * counts as a change: a missed suppression is one redundant event, a false one would drop a real change).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from './index.js';

const seed = (): { g: Graph; seen: string[] } => {
  const g = new Graph();
  const a = g.addVertex({
    id: 'a',
    labels: ['P'],
    properties: { k: 1, s: 'x', l: [1, 2], z: 0, m: { q: 1 } },
  });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });

  g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: { w: 5, l: [1] } });

  const seen: string[] = [];

  for (const name of [
    '@graph/VertexPropertyChanged',
    '@graph/VertexPropertiesChanged',
    '@graph/VertexPropertyRemoved',
    '@graph/VertexPropertiesRemoved',
    '@graph/EdgePropertyChanged',
    '@graph/EdgePropertiesChanged',
    '@graph/EdgePropertyRemoved',
    '@graph/EdgePropertiesRemoved',
  ] as const) {
    g.on(name, () => seen.push(name.slice(7)));
  }

  return { g, seen };
};

describe('a no-op property write emits nothing (item 3695)', () => {
  test('vertex: same scalar, same string, same list', () => {
    const { g, seen } = seed();
    const a = g.getVertexById('a')!;

    a.setProperty('k', 1);
    a.setProperty('s', 'x');
    a.setProperty('l', [1, 2]);

    expect(seen).toEqual([]);
    expect(a.properties).toMatchObject({ k: 1, s: 'x', l: [1, 2] });
  });

  test('vertex: setProperties of unchanged values, removeProperties of absent keys', () => {
    const { g, seen } = seed();
    const a = g.getVertexById('a')!;

    a.setProperties({ k: 1, s: 'x' });
    a.removeProperties(['nope', 'nada']);
    a.removeProperty('nope');

    expect(seen).toEqual([]);
  });

  test('vertex: a partial setProperties announces ONLY the changed key', () => {
    const { g } = seed();
    const a = g.getVertexById('a')!;
    const payloads: unknown[] = [];

    g.on('@graph/VertexPropertiesChanged', (e) => payloads.push(e.value));
    a.setProperties({ k: 1, s: 'y' });

    expect(payloads).toEqual([{ vertex: a, next: { s: 'y' }, previous: { s: 'x' } }]);
    expect(a.properties).toMatchObject({ k: 1, s: 'y' });
  });

  test('vertex: a partial removeProperties announces ONLY the present key', () => {
    const { g } = seed();
    const a = g.getVertexById('a')!;
    const payloads: unknown[] = [];

    g.on('@graph/VertexPropertiesRemoved', (e) => payloads.push(e.value));
    a.removeProperties(['nope', 's']);

    expect(payloads).toEqual([{ vertex: a, keys: ['s'], previous: { s: 'x' } }]);
    expect('s' in a.properties).toBe(false);
  });

  test('edge: same value, unchanged setProperties, absent removals', () => {
    const { g, seen } = seed();
    const e = g.getEdgeById('e')!;

    e.setProperty('w', 5);
    e.setProperty('l', [1]);
    e.setProperties({ w: 5 });
    e.removeProperties(['nope']);
    e.removeProperty('nope');

    expect(seen).toEqual([]);
  });

  test('a REAL change still emits, once, on each kind of write', () => {
    const { g, seen } = seed();
    const a = g.getVertexById('a')!;
    const e = g.getEdgeById('e')!;

    a.setProperty('k', 2);
    a.setProperties({ k: 3 });
    a.removeProperty('k');
    a.removeProperties(['s']);
    e.setProperty('w', 6);
    e.setProperties({ w: 7 });
    e.removeProperty('w');
    e.removeProperties(['l']);

    expect(seen).toEqual([
      'VertexPropertyChanged',
      'VertexPropertiesChanged',
      'VertexPropertyRemoved',
      'VertexPropertiesRemoved',
      'EdgePropertyChanged',
      'EdgePropertiesChanged',
      'EdgePropertyRemoved',
      'EdgePropertiesRemoved',
    ]);
  });

  test('a new key, a longer list, -0 over 0 and a map value each count as a change', () => {
    const { g, seen } = seed();
    const a = g.getVertexById('a')!;

    a.setProperty('fresh', 1);
    a.setProperty('l', [1, 2, 3]);
    a.setProperty('z', -0);
    a.setProperty('m', { q: 1 });

    expect(seen).toEqual([
      'VertexPropertyChanged',
      'VertexPropertyChanged',
      'VertexPropertyChanged',
      'VertexPropertyChanged',
    ]);
    expect(Object.is(a.properties.z, -0)).toBe(true);
  });

  test('a no-op write inside an aborted transaction leaves the value, and a real one rolls back', () => {
    const { g } = seed();
    const a = g.getVertexById('a')!;

    expect(() => {
      g.transaction(() => {
        a.setProperty('k', 1);
        a.setProperty('s', 'changed');

        throw new Error('abort');
      });
    }).toThrow();
    expect(a.properties).toMatchObject({ k: 1, s: 'x' });
  });

  test('an invalid value still raises even when the key holds an equal-looking value', () => {
    const { g } = seed();
    const a = g.getVertexById('a')!;

    expect(() => a.setProperties({ k: 1, bad: 1n })).toThrow();
    expect(() => a.setProperty('k', 1n)).toThrow();
    expect(a.properties).toMatchObject({ k: 1 });
    expect('bad' in a.properties).toBe(false);
  });
});
