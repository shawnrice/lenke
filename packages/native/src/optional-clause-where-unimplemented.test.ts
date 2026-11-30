/*
 * A clause-level `WHERE` inside `OPTIONAL MATCH` is UNIMPLEMENTED in the Rust engine, for EVERY
 * predicate — not only for the malformed ones the differential fuzzer happens to generate.
 *
 * `CLOSED.md` records this twice, both times incidentally: once as a single table row ("clause WHERE
 * on the optional hop — ts 3 rows/null, native E_NOT_IMPLEMENTED <- a SEPARATE gap") and once as
 * "found incidentally: native rejects a clause `WHERE` inside `OPTIONAL MATCH` outright". Neither
 * had a test, and neither says how wide it is. **It is wide: three ordinary predicates below — a
 * comparison on the far node, one on the anchor, and an equality — are all rejected.** So this is a
 * missing feature on a valid ISO-GQL shape that this engine answers, not an error-code mismatch and
 * not an evaluation-order conformance question.
 *
 * HOW IT WAS MISTAKEN FOR SOMETHING ELSE (2026-11-29). Reducing the seed-4132461413 fuzz failure,
 * the clause form came back `E_NOT_IMPLEMENTED` against this engine's `E_INVALID_VALUE`, which read
 * as the two engines disagreeing about whether a list in a truth position is invalid. It is not:
 * with the `OPTIONAL` removed, or on a plain `MATCH`, or with the predicate inline, **both engines
 * raise `E_INVALID_VALUE` and agree**. The `E_NOT_IMPLEMENTED` was native declining the clause
 * shape before ever looking at the predicate, and the malformed operand was a red herring.
 *
 * This is NOT the inline-predicate divergence in `optional-inline-predicate-divergence.test.ts`.
 * That one is an evaluation-order difference that ISO US008/UA004 make conformant on both sides and
 * that owner policy accepts (see `conjunct-order-chosen-for-speed`); this one is an unimplemented
 * clause. Keep them apart: fixing either leaves the other standing.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend } from './conformance-harness.js';
import { graphFromNdjson } from './graph.js';

/*
 * Two anchors and ONE edge, so the optional hop null-pads exactly one row. Without a null-padded
 * row the shape is indistinguishable from a plain hop, which is the whole point of `OPTIONAL`.
 */
const NDJSON = [
  '{"type":"node","id":"1","labels":["T"],"properties":{"n":3,"m":{"k":1}}}',
  '{"type":"node","id":"2","labels":["T"],"properties":{"n":7,"m":{"k":2}}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"1","to":"2","properties":{"w":2}}',
].join('\n');

const backend = nativeBackend();
const nativeGraph = graphFromNdjson(backend, NDJSON);
const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

/** Returns rows as JSON, or `CODE:<code>` so a value can be compared against a raise. */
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
    const raw = nativeGraph.query(src);

    return JSON.stringify(Array.isArray(raw) ? raw : Array.from(raw));
  } catch (e) {
    const err = e as { code?: string; message?: string };
    const code = err.code ?? /E_[A-Z_]+/.exec(err.message ?? '')?.[0] ?? 'UNKNOWN';

    return `CODE:${code}`;
  }
};

const BOTH_ROWS = '[{"x":3,"y":7},{"x":7,"y":null}]';

/** Three ORDINARY predicates. Nothing malformed, nothing in a truth position that is not boolean. */
const ORDINARY: [string, string][] = [
  [
    'a comparison on the far node',
    'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) WHERE n.n > 0 RETURN t.n AS x, n.n AS y ORDER BY x, y',
  ],
  [
    'a comparison on the anchor',
    'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) WHERE t.n > 0 RETURN t.n AS x, n.n AS y ORDER BY x, y',
  ],
  [
    'an equality on the far node',
    'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) WHERE n.n = 7 RETURN t.n AS x, n.n AS y ORDER BY x, y',
  ],
];

describe('a clause WHERE inside OPTIONAL MATCH is unimplemented on native', () => {
  for (const [what, src] of ORDINARY) {
    test(`native declines ${what} with E_NOT_IMPLEMENTED`, () => {
      /*
       * Pinned on the CODE, not merely on "it threw": a gate that returns a value has let three
       * wrong residuals through before. If native starts raising something ELSE here — a parse
       * error, say — that is a different defect and this must notice.
       */
      expect(onNative(src)).toBe('CODE:E_NOT_IMPLEMENTED');
    });

    test(`this engine answers ${what}`, () => {
      expect(onTs(src)).toBe(BOTH_ROWS);
    });

    test.failing(`AND THE ENGINES AGREE on ${what} — they do not, yet`, () => {
      /*
       * **PINNED `failing` SO IMPLEMENTING THE CLAUSE GOES GREEN LOUDLY.** When native grows the
       * feature these three start passing and bun reports it, which is the signal to delete the
       * `E_NOT_IMPLEMENTED` assertions above and keep only this one.
       */
      expect(onNative(src)).toBe(onTs(src));
    });
  }

  /*
   * THE CONTROLS ARE WHAT PROVE THE GAP IS THE CLAUSE-IN-OPTIONAL COMBINATION and not any of its
   * parts. Each removes exactly one ingredient, and each AGREES across the engines. Without these
   * the `E_NOT_IMPLEMENTED` above would be consistent with "native cannot do a clause WHERE at all",
   * which is false.
   */
  const CONTROLS: [string, string, string][] = [
    [
      'OPTIONAL without a clause WHERE',
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) RETURN t.n AS x, n.n AS y ORDER BY x, y',
      BOTH_ROWS,
    ],
    [
      'a clause WHERE without OPTIONAL',
      'MATCH (t:T)-[:E]->(n) WHERE n.n > 0 RETURN t.n AS x, n.n AS y ORDER BY x, y',
      '[{"x":3,"y":7}]',
    ],
    [
      'OPTIONAL with the predicate INLINE instead',
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE n.n > 0) RETURN t.n AS x, n.n AS y ORDER BY x, y',
      BOTH_ROWS,
    ],
  ];

  for (const [what, src, want] of CONTROLS) {
    test(`CONTROL ${what}: both engines agree`, () => {
      expect(onTs(src)).toBe(want);
      expect(onNative(src)).toBe(want);
    });
  }

  test('the boolean-context rule itself is NOT in dispute — both engines reject a list', () => {
    /*
     * The reduction's decisive row. A list in a truth position is `E_INVALID_VALUE` on BOTH engines
     * wherever native actually evaluates the predicate. So the clause-form code difference is the
     * unimplemented clause, not a disagreement about truth values — and a future fix must not be
     * written as if the engines disagreed here.
     */
    const inline =
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE [1, true]) RETURN t.n AS x ORDER BY x';
    const plain = 'MATCH (t:T) WHERE [1, true] RETURN t.n AS x ORDER BY x';

    expect(onTs(inline)).toBe('CODE:E_INVALID_VALUE');
    expect(onNative(inline)).toBe('CODE:E_INVALID_VALUE');
    expect(onTs(plain)).toBe('CODE:E_INVALID_VALUE');
    expect(onNative(plain)).toBe('CODE:E_INVALID_VALUE');
  });

  test('the OVERFLOW in the fuzzer’s query was innocent: 1e400 agrees on both engines', () => {
    /*
     * `1e400` overflows float64 to Infinity, and `Infinity > 0` is TRUE — not an error — on both
     * engines. It appeared in the failing fuzz query beside the list and looked like a second
     * suspect; it is not one. Recorded so the next reduction does not re-chase it.
     */
    const src =
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE (1e400 > 0)) RETURN t.n AS x, n.n AS y ORDER BY x, y';

    expect(onTs(src)).toBe(BOTH_ROWS);
    expect(onNative(src)).toBe(BOTH_ROWS);
  });
});
