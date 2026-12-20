import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor.js';
import { V, hasKey, properties, value } from '../../steps.js';
import { traversal } from '../../traversal.js';

/*
 * Item 2594: the arity sweep reaches the TS Gremlin engine. Its surface is a fluent builder, not a
 * text parser, so the list is already an array by the time the executor sees it and the mutant is
 * `arr.some(…)` -> `arr.slice(0, 1).some(…)`: read only the first element. Eight sites in
 * `dispatch.ts`, `node-values.ts` and `count-shortcut.ts`, against the package's 2927 tests:
 *
 *   hasLabel's element gate                      6 fail
 *   hasKey on an ELEMENT                         1 fail
 *   hasKey on a PROPERTY STREAM                  0 fail   <-- WRONG ANSWER, fixed here
 *   dedupe's multi-tag tuple key                 1 fail
 *   hasNot's element gate                        1 fail
 *   the fused values+dedupe walk's label gate    0 fail   (rung NOT REACHED by any probe query)
 *   a count shortcut's hasLabel gate             0 fail   (likewise)
 *   CONTROL: a sibling node-values label gate    2 fail
 *
 * `hasKey` has TWO implementations one `case` apart — `keys.some((k) => k in bag)` for an element
 * and `keys.includes(v.key)` for the `{key, value}` objects a `properties()` stream yields. The
 * element one is covered; the property-stream one was not, and the live diff is unambiguous:
 * `properties().hasKey('k','j').value()` answered `[1, 2, 3]` under the mutant where the engine
 * answers `[1, 10, 2, 20, 3, 30]`.
 *
 * THE TWO SURVIVORS NOT FIXED HERE ARE NOT CLEARED: an always-false gate in each rung left every
 * probe answer unchanged, which proves those fast paths were never ENTERED by the shapes tried
 * (including `V().hasLabel('A','B').values('k').dedupe()`, the fused walk's own spelling). Their
 * entry conditions are the open question — a mutant nothing reaches says nothing about coverage.
 *
 * A PROPERTY STREAM MAKES THE ARITY EASY TO SEE: each `{key, value}` carries exactly ONE key, so
 * two keys select DISJOINT subsets and the union is strictly larger than either. That identity is
 * asserted below, which is what keeps the row from passing against a one-key reader.
 */
describe('item 2594: hasKey on a property stream reads every key', () => {
  const twoProps = (): Graph => {
    const g = new Graph();

    g.addVertex({ labels: ['A'], properties: { k: 1, j: 10 } });
    g.addVertex({ labels: ['B'], properties: { k: 2, j: 20 } });
    g.addVertex({ labels: ['C'], properties: { k: 3, j: 30 } });

    return g;
  };

  test('both keys survive, and the union is the sum of the single-key streams', () => {
    const g = twoProps();
    const vals = (...keys: string[]): unknown[] => [
      ...run(traversal(V(), properties(), hasKey(...keys), value()), g),
    ];

    const onlyK = vals('k');
    const onlyJ = vals('j');
    const either = vals('k', 'j');

    expect(onlyK).toEqual([1, 2, 3]);
    expect(onlyJ).toEqual([10, 20, 30]);
    // The property sets are disjoint by construction — one key per property object — so a reader
    // that kept only the FIRST key would return `onlyK`, which is strictly smaller.
    expect(either.length).toBe(onlyK.length + onlyJ.length);
    expect(either).toEqual([1, 10, 2, 20, 3, 30]);
  });

  test('a key no property carries contributes nothing, and does not mask the others', () => {
    const g = twoProps();
    const vals = (...keys: string[]): unknown[] => [
      ...run(traversal(V(), properties(), hasKey(...keys), value()), g),
    ];

    // The absent key FIRST: a reader that stopped after it would return nothing at all.
    expect(vals('nope', 'j')).toEqual([10, 20, 30]);
    expect(vals('nope')).toEqual([]);
  });
});
