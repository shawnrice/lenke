/**
 * Item 2851: an element with NO properties stores the one shared frozen empty bag (`freezeBag`) instead of its own `{}`
 * — 1,076 -> 1,012 B/edge at 500,000 edges. Pinned here: the sharing itself (the memory property), that a write to one
 * such element gives it its OWN bag and leaves every other element empty (sharing must never alias a write), and that
 * an in-place mutation still throws exactly as it does on any frozen bag.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from './Graph.js';

describe('elements with no properties share one frozen bag (item 2851)', () => {
  const build = () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    const c = g.addVertex({ id: 'c', labels: ['P'], properties: { k: 1 } });
    const e1 = g.addEdge({ id: 'e1', from: a, to: b, labels: ['T'], properties: {} });
    const e2 = g.addEdge({ id: 'e2', from: b, to: c, labels: ['T'], properties: {} });

    return { g, a, b, c, e1, e2 };
  };

  test('empty-property vertices and edges hold the same frozen object', () => {
    const { a, b, c, e1, e2 } = build();

    expect(a.properties).toBe(b.properties);
    expect(e1.properties).toBe(e2.properties);
    expect(a.properties).toBe(e1.properties);
    expect(Object.isFrozen(a.properties)).toBe(true);
    expect(Object.keys(a.properties)).toHaveLength(0);
    expect(c.properties).not.toBe(a.properties);
  });

  test('a write gives the written element its own bag and leaves the others empty', () => {
    const { a, b, e1, e2 } = build();

    a.setProperty('x', 1);
    e1.setProperty('w', 2);

    expect(a.properties).toStrictEqual({ x: 1 });
    expect(b.properties).toStrictEqual({});
    expect(e1.properties).toStrictEqual({ w: 2 });
    expect(e2.properties).toStrictEqual({});
    expect(b.properties).toBe(e2.properties);

    a.properties = {};
    b.properties = { y: 3 };

    expect(a.properties).toStrictEqual({});
    expect(b.properties).toStrictEqual({ y: 3 });
    expect(e2.properties).toStrictEqual({});
  });

  test('an in-place mutation of the shared bag throws, as on any frozen bag', () => {
    const { a, b } = build();

    expect(() => {
      a.properties.x = 1;
    }).toThrow();
    expect(b.properties).toStrictEqual({});
  });

  // Item 2852: an element with no properties stores NO box and no `elementProperties` entry; a read caches a shared
  // frozen sentinel, and the first write creates a real box without ever touching the sentinel.
  test('no box is stored until the first write, and the sentinel is never mutated', () => {
    const { g, a, b, c, e1, e2 } = build();
    const stored = (id: string): boolean => g.elementProperties.has(id);

    expect(stored('a')).toBe(false);
    expect(stored('e1')).toBe(false);
    expect(stored('c')).toBe(true);
    expect(a.propertyKeys).toStrictEqual([]);
    expect(e2.propertyKeys).toStrictEqual([]);

    e1.setProperty('w', 2);
    expect(stored('e1')).toBe(true);
    expect(e1.properties).toStrictEqual({ w: 2 });
    expect(e1.propertyKeys).toStrictEqual(['w']);
    expect(e2.properties).toStrictEqual({});
    expect(stored('e2')).toBe(false);

    b.properties = {};
    expect(stored('b')).toBe(false);
    a.properties = { x: 1 };
    expect(a.properties).toStrictEqual({ x: 1 });
    expect(b.properties).toStrictEqual({});
    expect(Object.isFrozen(b.properties)).toBe(true);

    e1.properties = {};
    expect(e1.properties).toStrictEqual({});
    e1.setProperty('w', 3);
    expect(e1.properties).toStrictEqual({ w: 3 });
    expect(e2.properties).toStrictEqual({});
    expect(c.properties).toStrictEqual({ k: 1 });
  });
});
