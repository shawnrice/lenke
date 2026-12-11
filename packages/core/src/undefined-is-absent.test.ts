/*
 * Item 3696 — a property written as `undefined` is ABSENT, as JSON has it (owner ruling 2026-12-09, closing item
 * 2916's question). Before it, `addVertex({k: undefined})`, `setProperty(k, undefined)`, an overwrite with `undefined`
 * and `addEdge({w: undefined})` all left `k in bag === true` with value `undefined`: present to the generic Gremlin
 * `has(k)` (`k in bag`), absent to every fused presence route (`value !== undefined`) and to the native engine (values
 * cross as JSON, which drops the key). Inside a value the JSON rule holds too: an `undefined` list element is `null`,
 * an `undefined` map field is dropped.
 */
import { describe, expect, test } from 'bun:test';

import { Graph, LenkeRecord } from './index.js';

const seed = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1, u: undefined, n: 2 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });

  g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: { w: undefined, x: 1 } });

  return g;
};

describe('a property written as undefined is absent (item 3696)', () => {
  test('addVertex / addEdge drop an undefined key', () => {
    const g = seed();

    expect('u' in g.getVertexById('a')!.properties).toBe(false);
    expect(g.getVertexById('a')!.hasProperty('u')).toBe(false);
    expect('w' in g.getEdgeById('e')!.properties).toBe(false);
    expect(g.getVertexById('a')!.properties).toEqual({ k: 1, n: 2 });
  });

  test('setProperty(k, undefined) removes k, and emits the removal', () => {
    const g = seed();
    const a = g.getVertexById('a')!;
    const e = g.getEdgeById('e')!;
    const seen: string[] = [];

    g.on('@graph/VertexPropertyRemoved', () => seen.push('v-removed'));
    g.on('@graph/VertexPropertyChanged', () => seen.push('v-changed'));
    g.on('@graph/EdgePropertyRemoved', () => seen.push('e-removed'));
    a.setProperty('k', undefined);
    a.setProperty('never', undefined); // absent already: a no-op
    e.setProperty('x', undefined);

    expect('k' in a.properties).toBe(false);
    expect('never' in a.properties).toBe(false);
    expect('x' in e.properties).toBe(false);
    expect(seen).toEqual(['v-removed', 'e-removed']);
  });

  test('setProperties splits into its sets and its removals', () => {
    const g = seed();
    const a = g.getVertexById('a')!;
    const e = g.getEdgeById('e')!;

    a.setProperties({ k: undefined, n: 3, fresh: 'f' });
    e.setProperties({ x: undefined, y: 2 });

    expect(a.properties).toEqual({ n: 3, fresh: 'f' });
    expect(e.properties).toEqual({ y: 2 });
  });

  test('the properties setter drops an undefined key', () => {
    const g = seed();
    const a = g.getVertexById('a')!;

    a.properties = { k: 5, gone: undefined };

    expect(a.properties).toEqual({ k: 5 });
  });

  test('inside a value, JSON rules: a list element becomes null, a map field is dropped', () => {
    const g = new Graph();
    const v = g.addVertex({
      id: 'v',
      labels: ['P'],
      properties: { l: [1, undefined, 3], m: { a: 1, b: undefined } },
    });

    expect(v.properties.l).toEqual([1, null, 3]);
    expect(v.properties.m).toBeInstanceOf(LenkeRecord);
    expect([...(v.properties.m as LenkeRecord).keys()]).toEqual(['a']);
  });

  test('a required key cannot be removed by writing undefined, and the element is left untouched', () => {
    const g = new Graph();
    const v = g.addVertex({ id: 'v', labels: ['U'], properties: { email: 'x', n: 1 } });

    g.createRequiredConstraint('U', 'email');

    expect(() => v.setProperty('email', undefined)).toThrow();
    expect(() => v.setProperties({ email: undefined, n: 2 })).toThrow();
    expect(v.properties).toEqual({ email: 'x', n: 1 });
  });

  test('rollback restores a key removed by writing undefined', () => {
    const g = seed();
    const a = g.getVertexById('a')!;

    expect(() => {
      g.transaction(() => {
        a.setProperty('k', undefined);

        throw new Error('abort');
      });
    }).toThrow();
    expect(a.properties).toEqual({ k: 1, n: 2 });
  });
});
