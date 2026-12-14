import { describe, expect, test } from 'bun:test';

/**
 * Item 3113: an algorithm's `edgeLabel` filter reads the edge's labels through `labelSet`, the read-only view, and must
 * NOT materialize a single-label edge's own mutable `Set` (what `labels` does on its first read). Measured at 200,000
 * nodes / 1.6M edges: `connectedComponents({ edgeLabel })` retained 397.9 MB of heap after one run that way, 7.3 MB
 * now; `pagerank` 420.9 -> 30.3 MB.
 *
 * THE TEST. An unmaterialized single-label edge's `labelSet` is the SHARED interned one-label set, so two such edges
 * return the SAME object; a materialized edge returns its own. Reading `labelSet` cannot itself materialize.
 */
import { Graph } from '../core/Graph.js';
import { betweenness } from './centrality.js';
import { connectedComponents } from './connected-components.js';
import { pagerank } from './pagerank.js';
import { peerPressure } from './peer-pressure.js';
import { stronglyConnectedComponents } from './strongly-connected-components.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 6; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
  }

  for (let i = 0; i < 6; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i + 1) % 6}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const shared = (g: Graph): boolean => {
  const [first, ...rest] = [...g.edges].map((e) => e.labelSet);

  return rest.every((s) => s === first);
};

describe('an edgeLabel filter does not materialize per-edge label sets (item 3113)', () => {
  const runs: [string, (g: Graph) => Promise<unknown>][] = [
    ['connectedComponents', (g) => connectedComponents({ edgeLabel: 'E' }, g)],
    ['stronglyConnectedComponents', (g) => stronglyConnectedComponents({ edgeLabel: 'E' }, g)],
    ['pagerank', (g) => pagerank({ edgeLabel: 'E' }, g)],
    ['peerPressure', (g) => peerPressure({ edgeLabel: 'E' }, g)],
    ['betweenness', (g) => betweenness({ edgeLabel: 'E' }, g)],
  ];

  test('since item 3714 even `labels` cannot materialize: every read is the interned set', () => {
    // This row used to prove the probe had teeth by reading `labels`, which built one edge its own
    // `Set`. Label sets are interned now (owner ruling Q17), so no read can build a per-edge set and
    // the algorithm rows below hold by construction; this pins the construction.
    const g = build();

    expect(shared(g)).toBe(true);
    void [...g.edges][0].labels;
    expect(shared(g)).toBe(true);
    expect([...g.edges][0].labels).toBe([...g.edges][1].labelSet);
  });

  for (const [name, run] of runs) {
    test(name, async () => {
      const g = build();

      await run(g);
      expect(shared(g)).toBe(true);
    });
  }
});
