/*
 * A clause-level `WHERE` on `OPTIONAL MATCH` NULL-PADS, in BOTH engines (owner ruling 2026-12-09, item 3699: "An
 * optional match is optional after all").
 *
 * The `WHERE` belongs to the optional pattern — ISO nests the `<graph pattern where clause>` inside the
 * `<optional operand>` — so it decides which candidate matches survive, and an anchor left with none keeps its row
 * with the optional variables null. It does NOT filter rows after the optional step. So `WHERE false` keeps every
 * anchor, null-padded, and the clause form answers exactly what the inline landing `WHERE` answers.
 *
 * HISTORY. Item 2637 found native refusing the clause (`E_NOT_IMPLEMENTED`); item 2638 then read the TS engine's
 * null-padding as a WRONG answer by three-valued reasoning ("`WHERE false` returns two rows") and pinned the
 * row-dropping answers as `test.failing`. The grammar supported the TS reading, and the owner ruled for it: the TS
 * answers were right all along, the `failing` rows asserted the wrong contract, and native now lowers the trailing
 * `WHERE` into its optional expand's landing predicate, the mechanism its inline form already used.
 *
 * NOT THE INLINE-PREDICATE DIVERGENCE. `optional-inline-predicate-divergence.test.ts` records an evaluation-order
 * difference that owner policy accepts; this file is about what the clause means.
 */
import { afterAll, describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

/*
 * Two anchors and ONE edge, so the optional hop null-pads exactly one row; the edge carries `w` so a predicate on the
 * edge variable can be tested too.
 */
const NDJSON = [
  '{"type":"node","id":"1","labels":["T"],"properties":{"n":3,"m":{"k":1}}}',
  '{"type":"node","id":"2","labels":["T"],"properties":{"n":7,"m":{"k":2}}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"1","to":"2","properties":{"w":2}}',
].join('\n');

const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

/*
 * THE NATIVE HANDLE IS BUILT LAZILY AND FREED: `nativeBackend()` dlopens the engine, so creating it at module scope
 * would throw at IMPORT time when the `.so` has not been built. Every native-touching test guards on `nativeReady`.
 */
let handle: ReturnType<typeof graphFromNdjson> | undefined;

const native = (): ReturnType<typeof graphFromNdjson> => {
  handle ??= graphFromNdjson(nativeBackend(), NDJSON);

  return handle;
};

afterAll(() => {
  handle?.free();
  handle = undefined;
});

/** Rows as JSON, or `CODE:<code>` so a value can be compared against a raise. */
const onTs = (src: string): string => {
  try {
    const raw = tsQuery(tsGraph, src);

    return JSON.stringify(Array.isArray(raw) ? raw : Array.from(raw));
  } catch (e) {
    const err = e as { code?: string; message?: string };

    return `CODE:${err.code ?? err.message ?? 'UNKNOWN'}`;
  }
};

const onNative = (src: string): string => {
  try {
    const raw = native().query(src);

    return JSON.stringify(Array.isArray(raw) ? raw : Array.from(raw));
  } catch (e) {
    const err = e as { code?: string; message?: string };
    const code = err.code ?? /E_[A-Z_]+/.exec(err.message ?? '')?.[0] ?? 'UNKNOWN';

    return `CODE:${code}`;
  }
};

const skipWithoutNative = (): boolean => {
  if (!nativeReady) {
    expect(nativeReady).toBe(false);

    return true;
  }

  return false;
};

const ALL_ROWS = '[{"x":3,"y":7},{"x":7,"y":null}]';
const NULLED_OUT = '[{"x":3,"y":null},{"x":7,"y":null}]';

const opt = (where: string, rel = '[:E]'): string =>
  `MATCH (t:T) OPTIONAL MATCH (t)-${rel}->(n) WHERE ${where} RETURN t.n AS x, n.n AS y ORDER BY x, y`;

/*
 * Every case's answer under the null-pad contract. A predicate that FAILS the one candidate null-pads its anchor;
 * nothing is ever dropped, because every anchor is kept by the OPTIONAL MATCH.
 */
const CASES: { what: string; src: string; want: string }[] = [
  { what: 'a comparison on the far node that passes', src: opt('n.n > 0'), want: ALL_ROWS },
  { what: 'an equality on the far node that passes', src: opt('n.n = 7'), want: ALL_ROWS },
  { what: 'an equality on the far node that FAILS', src: opt('n.n = 999'), want: NULLED_OUT },
  { what: 'a constant FALSE', src: opt('false'), want: NULLED_OUT },
  { what: 'a comparison on the ANCHOR that passes', src: opt('t.n > 0'), want: ALL_ROWS },
  { what: 'a comparison on the ANCHOR that fails', src: opt('t.n > 5'), want: NULLED_OUT },
  { what: 'a predicate on the EDGE that passes', src: opt('r.w = 2', '[r:E]'), want: ALL_ROWS },
  { what: 'a predicate on the EDGE that fails', src: opt('r.w = 9', '[r:E]'), want: NULLED_OUT },
];

describe('a clause WHERE on OPTIONAL MATCH null-pads, in both engines (item 3699)', () => {
  for (const { what, src, want } of CASES) {
    test(`${what}: ${want}`, () => {
      expect(onTs(src)).toBe(want);

      if (skipWithoutNative()) {
        return;
      }

      expect(onNative(src)).toBe(want);
    });
  }

  test('WHERE false keeps EVERY anchor, null-padded: the optional part is optional', () => {
    expect(JSON.parse(onTs(opt('false'))) as unknown[]).toHaveLength(2);

    if (skipWithoutNative()) {
      return;
    }

    expect(JSON.parse(onNative(opt('false'))) as unknown[]).toHaveLength(2);
  });

  test('the clause form answers exactly what the INLINE landing WHERE answers, in both engines', () => {
    for (const where of ['n.n = 999', 'n.n = 7', 'false']) {
      const clause = opt(where);
      const inline = `MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE ${where}) RETURN t.n AS x, n.n AS y ORDER BY x, y`;

      expect(onTs(clause)).toBe(onTs(inline));

      if (!skipWithoutNative()) {
        expect(onNative(clause)).toBe(onNative(inline));
        expect(onNative(clause)).toBe(onTs(clause));
      }
    }
  });

  test('a clause WHERE WITHOUT optional still DROPS a row whose predicate is unknown', () => {
    /*
     * The three-valued rule that item 2638 reasoned from is real, it just belongs to a plain MATCH: there the WHERE
     * filters rows. Oracled on a fixture whose second anchor has no `n`.
     */
    const absentN = [
      '{"type":"node","id":"1","labels":["T"],"properties":{"n":3}}',
      '{"type":"node","id":"2","labels":["T"],"properties":{}}',
    ].join('\n');
    const g = tsDeserialize(absentN, 'ndjson', new Graph());
    const rows = (src: string): string => JSON.stringify([...tsQuery(g, src)]);

    expect(rows('MATCH (t:T) RETURN t.n AS x ORDER BY x')).toBe('[{"x":3},{"x":null}]');
    expect(rows('MATCH (t:T) WHERE t.n = 3 RETURN t.n AS x ORDER BY x')).toBe('[{"x":3}]');
  });

  /*
   * THE CONTROLS: each removes one ingredient of the shape and agrees across the engines.
   */
  const CONTROLS: [string, string, string][] = [
    [
      'OPTIONAL without a clause WHERE',
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) RETURN t.n AS x, n.n AS y ORDER BY x, y',
      ALL_ROWS,
    ],
    [
      'a clause WHERE without OPTIONAL filters',
      'MATCH (t:T)-[:E]->(n) WHERE n.n = 999 RETURN t.n AS x, n.n AS y ORDER BY x, y',
      '[]',
    ],
    [
      'WHERE false without OPTIONAL drops everything',
      'MATCH (t:T) WHERE false RETURN t.n AS x ORDER BY x',
      '[]',
    ],
  ];

  for (const [what, src, want] of CONTROLS) {
    test(`CONTROL ${what}`, () => {
      if (skipWithoutNative()) {
        return;
      }

      expect(onTs(src)).toBe(want);
      expect(onNative(src)).toBe(want);
    });
  }

  test('the boolean-context rule holds in the clause form too — both engines reject a list', () => {
    /*
     * From the reduction that started item 2637 (seed 4132461413). A list in a truth position is `E_INVALID_VALUE` on
     * both engines, inline and, now that native evaluates it, in the clause form.
     */
    if (skipWithoutNative()) {
      return;
    }

    for (const src of [
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE [1, true]) RETURN t.n AS x ORDER BY x',
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) WHERE [1, true] RETURN t.n AS x ORDER BY x',
      'MATCH (t:T) WHERE [1, true] RETURN t.n AS x ORDER BY x',
    ]) {
      expect(onTs(src)).toBe('CODE:E_INVALID_VALUE');
      expect(onNative(src)).toBe('CODE:E_INVALID_VALUE');
    }
  });

  test('the OVERFLOW in the fuzzer’s query was innocent: 1e400 agrees on both engines', () => {
    if (skipWithoutNative()) {
      return;
    }

    const src =
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE (1e400 > 0)) RETURN t.n AS x, n.n AS y ORDER BY x, y';

    expect(onTs(src)).toBe(ALL_ROWS);
    expect(onNative(src)).toBe(ALL_ROWS);
  });
});
