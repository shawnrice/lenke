import { Graph } from '@lenke/core';
import { renderHook } from '@testing-library/react';
import * as React from 'react';
import { describe, expect, test } from 'vitest';

import { useGraphContext } from './GraphContext.js';
import { GraphProvider } from './GraphProvider.js';
import { useStore } from './StoreContext.js';
import { useGraphSelector } from './useGraphSelector.js';
import { useGraphSubscription } from './useGraphSubscription.js';
import { useGraphTraversal } from './useGraphTraversal.js';

/*
 * Item 2520, DECIDED by the owner on 2026-12-13: `GraphContext` HAS NO DEFAULT GRAPH, and a graph hook outside a
 * `<GraphProvider>` throws, as `useStore` and `useSyncClient` always have (the redux store pattern: no store, no
 * hooks).
 *
 * Before, the context defaulted to a module-level `new Graph()`. So a provider-less hook silently worked against ONE
 * graph shared by every provider-less component in the process. A write through one was visible through an
 * unrelated other, and state leaked between tests. These rows used to PIN that, so the decision would be made
 * deliberately rather than discovered. It has been made.
 */
const wrap =
  (graph: Graph) =>
  ({ children }: { children: React.ReactNode }): React.ReactElement => (
    <GraphProvider graph={graph}>{children}</GraphProvider>
  );

describe('GraphContext without a provider (item 2520)', () => {
  test('every graph hook outside a provider throws, naming the provider', () => {
    expect(() => renderHook(() => useGraphContext())).toThrow(/GraphProvider/);
    expect(() => renderHook(() => useGraphSelector((g) => g.vertexCount))).toThrow(/GraphProvider/);
    expect(() => renderHook(() => useGraphSubscription(() => undefined))).toThrow(/GraphProvider/);
    expect(() => renderHook(() => useGraphTraversal(() => 0))).toThrow(/GraphProvider/);
  });

  test('useStore outside its provider throws too — the sibling contract these now share', () => {
    expect(() => renderHook(() => useStore())).toThrow(/StoreProvider/);
  });

  /* THE PRODUCTIVE CONTROL: inside a provider, each tree gets exactly the graph it was given. */
  test('inside a provider each tree sees its OWN graph', () => {
    const mine = new Graph();
    const other = new Graph();

    mine.addVertex({ id: 'a', labels: ['P'], properties: {} });

    const first = renderHook(() => useGraphContext(), { wrapper: wrap(mine) });
    const second = renderHook(() => useGraphContext(), { wrapper: wrap(other) });

    expect(first.result.current.graph).toBe(mine);
    expect(first.result.current.graph.vertexCount).toBe(1);
    expect(second.result.current.graph).toBe(other);
    expect(second.result.current.graph.vertexCount).toBe(0);
  });
});
