// Owner ruling Q9 (item 3717): `limits.trail` is split into `trailHops` (per source, the stall
// guard) and `trailRows` (per expansion, the OOM guard); `trail` stays as a write-only alias that
// sets both. Both engines must read the new knobs the same way: which queries raise is part of the
// cross-engine contract.
//
// Run: bun test packages/native/src/test/rulings/trail-limits-split-q9.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph, type GraphLimitsPatch } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson } from '../../graph.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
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

// Item 3719: the fast routes that answer a count, a fold or a DISTINCT by WALKING every path
// without building rows. Native's lean count/fold walker and its distinct-endpoint walk counted no
// hops, so they answered at any limit. Under the owner rule (guard the work actually done) each now
// counts hops exactly where the materializing walk does. Depth 6 on the ring has no cycle (it
// advances at most 18 of 30), so every path mode walks 3 + 9 + ... + 729 = 1092 hops per source.
suite('Q9: every route that walks a count, fold or DISTINCT counts hops (item 3719)', () => {
  const DOC = NDJSON.replaceAll(
    '"labels":["V"],"properties":{}',
    '"labels":["V"],"properties":{"k":1}',
  );
  const HOPS = 1092;
  const settle = (f: () => unknown): unknown => {
    try {
      return (f() as unknown[]).length;
    } catch (err) {
      return (err as { code?: unknown }).code;
    }
  };
  const ts = (trailHops: number, q: string): unknown =>
    settle(() => tsQuery(tsDeserialize(DOC, 'ndjson', new Graph({ limits: { trailHops } })), q));
  const native = (trailHops: number, q: string, gremlin = false): unknown => {
    using g = graphFromNdjson(createFfiEngineBackend(LIB), DOC, { limits: { trailHops } });

    return settle(() => (gremlin ? g.gremlin(q) : g.query(q)));
  };

  test('the fixture carries the property the folds read', () => {
    expect(DOC.includes('"k":1')).toBe(true);
  });

  // Both engines walk these, and refuse at the same hop.
  for (const q of [
    'MATCH (x)-[:R]->{1,6}(y) RETURN count(*) AS c',
    'MATCH ACYCLIC (x)-[:R]->{1,6}(y) RETURN count(*) AS c',
    'MATCH SIMPLE (x)-[:R]->{1,6}(y) RETURN count(*) AS c',
    'MATCH TRAIL (x)-[:R]->{1,6}(y) RETURN count(*) AS c',
    'MATCH (x)-[:R]->{1,6}(y) WHERE y.k > 0 RETURN count(*) AS c',
    'MATCH (x)-[:R]->{1,6}(y) RETURN sum(y.k) AS s',
    'MATCH ACYCLIC (x)-[:R]->{1,6}(y) RETURN sum(y.k) AS s',
    'MATCH (x)-[:R]->{1,6}(y)-[:R]->(z) RETURN DISTINCT z',
    // TS's two DFS producers of a reached set, which enumerate paths too.
    'MATCH ACYCLIC (x)-[:R]->{1,6}(y) RETURN DISTINCT y',
    'MATCH ACYCLIC (x)-[:R]->{1,6}(y) RETURN min(y.k) AS m',
    'MATCH TRAIL (x)-[:R]->{2,6}(y) RETURN DISTINCT y',
  ]) {
    test(`both: ${q}`, () => {
      expect([ts(HOPS, q), native(HOPS, q)]).toEqual([expect.any(Number), expect.any(Number)]);
      expect([ts(HOPS - 1, q), native(HOPS - 1, q)]).toEqual([OVER, OVER]);
    });
  }

  // Native walks these; TS answers them by a BFS and takes no hops (see the next test).
  for (const [q, gremlin] of [
    ['MATCH (x)-[:R]->{1,6}(y) RETURN DISTINCT y', false],
    ['MATCH TRAIL (x)-[:R]->{1,6}(y) RETURN DISTINCT y', false],
    ['MATCH SIMPLE (x)-[:R]->{1,6}(y) RETURN DISTINCT y', false],
    ["g.V().repeat(out('R')).times(6).values('k').sum()", true],
  ] as const) {
    test(`native: ${q}`, () => {
      expect(native(HOPS, q, gremlin)).toEqual(expect.any(Number));
      expect(native(HOPS - 1, q, gremlin)).toBe(OVER);
    });
  }

  // TS answers a plain DISTINCT endpoint by a BFS over the reachable SET: arithmetic over
  // vertices, no paths walked, so no hop is taken and no guard applies. The engines may disagree
  // here by the owner rule; native would agree by computing the same set (an open lever).
  test('TS computes a plain DISTINCT endpoint without walking, so takes no hops', () => {
    expect(ts(1, 'MATCH (x)-[:R]->{1,6}(y) RETURN DISTINCT y')).toBe(N);
  });
});

// The ring above never revisits a vertex at depth 6, so no hop is ever a COLLISION (free in both
// engines) or a SIMPLE CLOSE back onto the start (charged in both). Five vertices with edges to the
// next two make both common; where both engines walk, they must still give up at the same hop.
suite(
  'Q9: collisions are free and closes are charged, the same in both engines (item 3719)',
  () => {
    const small: string[] = [];

    for (let i = 0; i < 5; i++) {
      small.push(
        JSON.stringify({ type: 'node', id: `v${i}`, labels: ['V'], properties: { k: i } }),
      );
    }

    for (let i = 0; i < 5; i++) {
      for (const d of [1, 2]) {
        small.push(
          JSON.stringify({
            type: 'edge',
            id: `e${i}_${d}`,
            from: `v${i}`,
            to: `v${(i + d) % 5}`,
            labels: ['R'],
            properties: {},
          }),
        );
      }
    }

    const DOC = small.join('\n');
    const settle = (f: () => unknown): unknown => {
      try {
        return (f() as unknown[]).length;
      } catch (err) {
        return (err as { code?: unknown }).code;
      }
    };
    const both = (trailHops: number, q: string): unknown[] => {
      using native = graphFromNdjson(createFfiEngineBackend(LIB), DOC, { limits: { trailHops } });

      return [
        settle(() =>
          tsQuery(tsDeserialize(DOC, 'ndjson', new Graph({ limits: { trailHops } })), q),
        ),
        settle(() => native.query(q)),
      ];
    };

    for (const [q, hops] of [
      ['MATCH SIMPLE (x)-[:R]->{1,5}(y) RETURN count(*) AS c', 23],
      ['MATCH ACYCLIC (x)-[:R]->{1,5}(y) RETURN sum(y.k) AS s', 14],
      ['MATCH ACYCLIC (x)-[:R]->{1,5}(y) RETURN DISTINCT y', 14],
      ['MATCH TRAIL (x)-[:R]->{1,5}(y) RETURN count(*) AS c', 46],
      ['MATCH TRAIL (x)-[:R]->{2,5}(y) RETURN DISTINCT y', 46],
    ] as const) {
      test(`${hops} hops: ${q}`, () => {
        expect(both(hops, q)).toEqual([expect.any(Number), expect.any(Number)]);
        expect(both(hops - 1, q)).toEqual([OVER, OVER]);
      });
    }
  },
);

// Item 3720: `SHORTEST k` both WALKS (every trail from a seed) and HOLDS (each one, until the k
// shortest per end are known), so both guards apply, per source, in both engines. Before, TS had no
// row cap there, native counted no hops there, and native's row cap admitted one trail fewer than
// its limit. 30-vertex ring, `{1,3}`: each source walks 39 hops and holds 39 trails.
suite('Q9: SHORTEST k counts hops and caps held trails, per source, in both (item 3720)', () => {
  const Q = 'MATCH SHORTEST 2 (x)-[:R]->{1,3}(y) RETURN x, y';

  test('trailHops: 39 answers, 38 refuses', () => {
    const ok = run({ trailHops: 39 }, Q);
    expect(ok.native).toBe(ok.ts);
    expect(ok.ts).toEqual(expect.any(Number));
    expect(run({ trailHops: 38 }, Q)).toEqual({ ts: OVER, native: OVER });
  });

  test('trailRows: a limit of 39 admits 39 trails, 38 refuses', () => {
    const ok = run({ trailRows: 39 }, Q);
    expect(ok.native).toBe(ok.ts);
    expect(ok.ts).toEqual(expect.any(Number));
    expect(run({ trailRows: 38 }, Q)).toEqual({ ts: OVER, native: OVER });
  });

  // A walk that holds NOTHING: every path from the one source dead-ends at depth 6, so `{7,7}`
  // keeps no trail while walking 4 + 16 + ... + 4^6 = 5460 hops. The row cap cannot see it.
  test('a walk holding nothing still stops at trailHops', () => {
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
            JSON.stringify({
              type: 'edge',
              id: `e${e++}`,
              from,
              to,
              labels: ['R'],
              properties: {},
            }),
          );
        }
      }

      prev = layer;
    }

    const DOC = layered.join('\n');
    const dead = 'MATCH SHORTEST 2 (x:S)-[:R]->{7,7}(y) RETURN x, y';
    const at = (trailHops: number): unknown[] => {
      const settle = (f: () => unknown): unknown => {
        try {
          return (f() as unknown[]).length;
        } catch (err) {
          return (err as { code?: unknown }).code;
        }
      };
      using native = graphFromNdjson(createFfiEngineBackend(LIB), DOC, { limits: { trailHops } });

      return [
        settle(() =>
          tsQuery(tsDeserialize(DOC, 'ndjson', new Graph({ limits: { trailHops } })), dead),
        ),
        settle(() => native.query(dead)),
      ];
    };

    expect(at(5460)).toEqual([0, 0]);
    expect(at(5459)).toEqual([OVER, OVER]);
  });
});
