/**
 * Item 2855: exporting a graph must not build every single-label edge's label `Set` (item 2854 made them lazy; reading
 * `edge.labels` in the serializers built all of them back, +254 B/edge, the whole saving). Every format now reads
 * `edge.labelIter`. Pinned here, per format: after an export no lazy edge has a `Set`, and the exported document still
 * carries every edge's labels — checked by a round-trip, so a serializer that dropped labels cannot pass.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { deserialize, serialize } from './index.js';

const FORMATS = ['ndjson', 'csv', 'pg-json', 'graphson', 'pg-text'] as const;

const build = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { k: 2 } });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['T'], properties: {} });
  g.addEdge({ id: 'e2', from: b, to: a, labels: ['U'], properties: { w: 3 } });
  g.addEdge({ id: 'e3', from: a, to: a, labels: ['T'], properties: {} });

  return g;
};

// Labels as a multiset: `pg-text` does not keep edge ids, so a round-trip compares what every format keeps.
const edgeLabels = (g: Graph): string[] =>
  [...g.edges].map((e) => [...e.labels].sort().join(',')).sort();

describe('exports read edge labels without building lazy sets (item 2855)', () => {
  for (const format of FORMATS) {
    test(format, () => {
      const g = build();

      expect(g.elementLabels.get('e1')?.set).toBeUndefined();

      const doc = serialize(g, format);

      for (const id of ['e1', 'e2', 'e3']) {
        expect(g.elementLabels.get(id)?.set).toBeUndefined();
      }

      const back = deserialize(doc, format, new Graph());

      expect(edgeLabels(back)).toStrictEqual(['T', 'T', 'U']);
    });
  }
});
