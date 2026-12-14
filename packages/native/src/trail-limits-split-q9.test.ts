// Owner ruling Q9 (item 3717): `limits.trail` is split into `trailHops` (per source, the stall
// guard) and `trailRows` (per expansion, the OOM guard); `trail` stays as a write-only alias that
// sets both. Both engines must read the new knobs the same way: which queries raise is part of the
// cross-engine contract.
//
// Run: bun test packages/native/src/trail-limits-split-q9.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph, type GraphLimitsPatch } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from './backend-ffi-engine.js';
import { graphFromNdjson } from './graph.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;
const suite = existsSync(LIB) ? describe : describe.skip;

// 30 vertices, each with edges to the next three (mod 30): every source fans out 3, 9, 27.
const N = 30;
const lines: string[] = [];

for (let i = 0; i < N; i++) {
  lines.push(JSON.stringify({ type: 'node', id: `v${i}`, labels: ['V'], properties: {} }));
}

for (let i = 0; i < N; i++) {
  for (let d = 1; d <= 3; d++) {
    lines.push(
      JSON.stringify({
        type: 'edge',
        id: `e${i}_${d}`,
        from: `v${i}`,
        to: `v${(i + d) % N}`,
        labels: ['R'],
        properties: {},
      }),
    );
  }
}

const NDJSON = lines.join('\n');
const COUNT = 'MATCH (x)-[:R]->{1,3}(y) RETURN count(*) AS c';
// The materializing walk: the one shape whose hop guard both engines already ran before Q9.
const ROWS = 'MATCH (x)-[:R]->{1,3}(y) RETURN x, y';
const OVER = 'E_RESOURCE_EXHAUSTED';

const run = (limits: GraphLimitsPatch, q: string): { ts: unknown; native: unknown } => {
  const settle = (f: () => unknown): unknown => {
    try {
      const rows = f() as unknown[];

      return rows.length;
    } catch (e) {
      return (e as { code?: unknown }).code;
    }
  };
  const ts = tsDeserialize(NDJSON, 'ndjson', new Graph({ limits }));
  using native = graphFromNdjson(createFfiEngineBackend(LIB), NDJSON, { limits });

  return { ts: settle(() => tsQuery(ts, q)), native: settle(() => native.query(q)) };
};

suite('Q9: trailHops / trailRows read the same way in both engines', () => {
  // Each source walks 3 + 9 + 27 = 39 hops and emits 39 rows; 30 sources make 1170.
  const PER_SOURCE = 39;
  const ROW_COUNT = N * PER_SOURCE;

  test('the defaults answer', () => {
    expect(run({}, ROWS)).toEqual({ ts: ROW_COUNT, native: ROW_COUNT });
  });

  test('trailHops is per source: exactly one source walk answers, one less refuses', () => {
    expect(run({ trailHops: PER_SOURCE }, ROWS)).toEqual({ ts: ROW_COUNT, native: ROW_COUNT });
    expect(run({ trailHops: PER_SOURCE - 1 }, ROWS)).toEqual({ ts: OVER, native: OVER });
  });

  // A multi-hop unit runs a different TS walker (`trailEndsUnit`), with its own hop check.
  // Up to two reps of a two-hop unit walk 3 + 9 + 27 + 81 = 120 hops per source.
  test('trailHops also bounds a multi-hop unit, per source, in both', () => {
    const unit = 'MATCH ((x)-[:R]->(m)-[:R]->(y)){1,2} RETURN x, y';
    const rows = N * (9 + 81);
    expect(run({ trailHops: 120 }, unit)).toEqual({ ts: rows, native: rows });
    expect(run({ trailHops: 119 }, unit)).toEqual({ ts: OVER, native: OVER });
  });

  // Item 3718: native answers `RETURN y.k` over a plain var-length on a STREAMING route that
  // writes JSON without building rows. It walks, so it must count hops; before, it never did,
  // and answered at any limit where TS refused.
  test('the streaming endpoint-property route counts hops like TS', () => {
    const prop = 'MATCH (x:V)-[:R]->{1,4}(y) RETURN y.k AS k';
    const rows = N * 120;
    expect(run({ trailHops: 120 }, prop)).toEqual({ ts: rows, native: rows });
    expect(run({ trailHops: 119 }, prop)).toEqual({ ts: OVER, native: OVER });
  });

  test('trail is the alias: it sets the hop budget', () => {
    expect(run({ trail: PER_SOURCE - 1 }, ROWS)).toEqual({ ts: OVER, native: OVER });
  });

  test('an explicit trailHops beats the trail alias, whatever the key order', () => {
    expect(run({ trail: 10, trailHops: PER_SOURCE }, ROWS).ts).toBe(ROW_COUNT);
    expect(run({ trailHops: PER_SOURCE, trail: 10 }, ROWS).ts).toBe(ROW_COUNT);
    // Both specific keys given, the alias LAST: it must set neither, in either engine.
    const both = { trailHops: PER_SOURCE, trailRows: ROW_COUNT, trail: 10 };
    expect(run(both, ROWS)).toEqual({ ts: ROW_COUNT, native: ROW_COUNT });
  });

  test('a row cap does not touch a count, which holds no rows', () => {
    expect(run({ trailRows: 10 }, COUNT)).toEqual({ ts: 1, native: 1 });
  });

  // Native's row cap is per EXPANSION, summed over sources. TS gains it in a later Q9 item; until
  // then this pins native alone so the knob is proven to reach the right field.
  test('native: trailRows caps the materializing walk across all sources', () => {
    expect(run({ trailRows: ROW_COUNT }, ROWS).native).toBe(ROW_COUNT);
    expect(run({ trailRows: ROW_COUNT - 1 }, ROWS).native).toBe(OVER);
    expect(run({ trailRows: ROW_COUNT - 1, trailHops: 1_000 }, ROWS).native).toBe(OVER);
  });
});

// The stall the hop budget exists for: a walk that emits NOTHING. One source, six layers of four,
// fully connected layer to layer, so every path dead-ends at depth 6 and `{7,7}` has no answer.
// One source walks 4 + 16 + ... + 4^6 = 5460 hops for an empty result.
suite('Q9: a walk that emits nothing still stops at trailHops (item 3718)', () => {
  const layered: string[] = [
    JSON.stringify({ type: 'node', id: 's', labels: ['S'], properties: {} }),
  ];
  let prev = ['s'];
  let e = 0;

  for (let l = 0; l < 6; l++) {
    const layer = [0, 1, 2, 3].map((i) => `l${l}_${i}`);

    for (const id of layer) {
      layered.push(JSON.stringify({ type: 'node', id, labels: ['L'], properties: {} }));
    }

    for (const from of prev) {
      for (const to of layer) {
        layered.push(
          JSON.stringify({ type: 'edge', id: `e${e++}`, from, to, labels: ['R'], properties: {} }),
        );
      }
    }

    prev = layer;
  }

  const DOC = layered.join('\n');
  const Q = 'MATCH (x:S)-[:R]->{7,7}(y) RETURN y.k AS k';
  const at = (trailHops: number): { ts: unknown; native: unknown } => {
    const settle = (f: () => unknown): unknown => {
      try {
        return (f() as unknown[]).length;
      } catch (err) {
        return (err as { code?: unknown }).code;
      }
    };
    const ts = tsDeserialize(DOC, 'ndjson', new Graph({ limits: { trailHops } }));
    using native = graphFromNdjson(createFfiEngineBackend(LIB), DOC, { limits: { trailHops } });

    return { ts: settle(() => tsQuery(ts, Q)), native: settle(() => native.query(Q)) };
  };

  test('both engines answer at the walk size and refuse one hop under it', () => {
    expect(at(5460)).toEqual({ ts: 0, native: 0 });
    expect(at(5459)).toEqual({ ts: OVER, native: OVER });
  });
});
