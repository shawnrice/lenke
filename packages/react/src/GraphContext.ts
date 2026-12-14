import type { Graph } from '@lenke/core';
import * as React from 'react';

export type GraphState = { graph: Graph };

/**
 * React context for the in-process TypeScript {@link Graph}.
 *
 * NO DEFAULT GRAPH (owner ruling 2026-12-13, item 2520's question). This used to default to a MODULE-LEVEL
 * `new Graph()`, so a graph hook outside a `<GraphProvider>` silently worked against one graph shared by every
 * provider-less component in the process: a write through one was visible through an unrelated other, and state
 * leaked between tests. It now defaults to `null` and {@link useGraphContext} throws, as its siblings `useStore`
 * and `useSyncClient` always have. A missing provider is a wiring error, so it fails loudly with an actionable
 * message (the redux store pattern).
 */
export const GraphContext = React.createContext<GraphState | null>(null);
GraphContext.displayName = 'GraphContext';

/** Read the graph from context. Throws if there is no {@link GraphProvider} ancestor. */
export const useGraphContext = (): GraphState => {
  const state = React.useContext(GraphContext);

  if (!state) {
    throw new Error(
      'useGraphContext (and useGraphSelector / useGraphSubscription / useGraphTraversal) must be used within a ' +
        '<GraphProvider>. Create a graph with `new Graph()` from @lenke/core and pass it as <GraphProvider graph={graph}>.',
    );
  }

  return state;
};
