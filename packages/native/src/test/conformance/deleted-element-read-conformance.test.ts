// Cross-engine: reading a property of an element the same statement just deleted.
//
// Item 3724. A deleted node already read as having no properties in both engines; a deleted
// EDGE did not: native kept its property cells (never reclaimed, so an edge-churning graph grew
// its property maps for ever) and answered the old value where TS answers null. Native now
// reclaims them in bulk sweeps, and a statement that READS its own deletes (a write followed by
// RETURN) drops them at the delete, so these read null.
//
// Run: bun test packages/native/src/test/conformance/deleted-element-read-conformance.test.ts
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const DOC = [
  '{"type":"node","id":"a","labels":["N"],"properties":{"k":1}}',
  '{"type":"node","id":"b","labels":["N"],"properties":{"k":2}}',
  '{"type":"edge","id":"e","labels":["R"],"from":"a","to":"b","properties":{"w":5}}',
  '{"type":"edge","id":"f","labels":["R"],"from":"b","to":"a","properties":{"w":6}}',
].join('\n');

const suite = nativeReady ? describe : describe.skip;

suite('a deleted element reads as having no properties (TS vs native)', () => {
  for (const q of [
    'MATCH ()-[e:R]->() DELETE e RETURN e.w',
    'MATCH (a:N {k: 1})-[e:R]-() DETACH DELETE a RETURN e.w, a.k',
    'MATCH (a:N {k: 1})-[e:R]->() DELETE e RETURN a.k, e.w',
  ]) {
    test(q, () => {
      const ts = tsQuery(tsDeserialize(DOC, 'ndjson', new Graph()), q);
      const native = graphFromNdjson(nativeBackend(), DOC).query(q);

      expect(JSON.stringify(native)).toBe(JSON.stringify(ts));
      expect(JSON.stringify(ts)).not.toContain('"e.w":5');
    });
  }
});
