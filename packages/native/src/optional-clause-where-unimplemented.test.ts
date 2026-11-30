/*
 * A clause-level `WHERE` inside `OPTIONAL MATCH` is BROKEN IN BOTH ENGINES, in two different ways,
 * and the two defects hid each other.
 *
 *   - **The Rust engine refuses it outright**, for EVERY predicate: `E_NOT_IMPLEMENTED`, message
 *     "WHERE inside OPTIONAL MATCH is not supported yet".
 *   - **This engine answers it WRONGLY.** It pushes the clause `WHERE` into the optional pattern as
 *     if it were an INLINE predicate, so the predicate can only decide whether the hop MATCHES — it
 *     never filters a row. Rows are null-padded instead of dropped.
 *
 * `WHERE false` is the witness that needs no argument: **it returns TWO ROWS.** No reading of any
 * semantics lets a `WHERE false` return rows. And the mechanism is pinned below by the clause form
 * and the inline form answering BYTE-IDENTICALLY.
 *
 * **WHICH MEANS THE RUST ENGINE'S REFUSAL IS THE SAFER BEHAVIOUR HERE**, and that is the opposite of
 * how this file read when it was written (2026-11-29, item 2637). It framed the gap as "a missing
 * feature on a valid shape that this engine answers" and pinned `test.failing` rows asserting that
 * native should reproduce THIS engine's answers. That was wrong twice over: those answers are
 * incorrect, and a correct native implementation would have left the rows failing and looked like no
 * progress at all. The `failing` rows now assert the CORRECT answer, so either engine reaching it
 * goes green.
 *
 * HOW IT WAS MISSED. The three predicates first probed (`n.n > 0`, `t.n > 0`, `n.n = 7`) all return
 * every row on this engine, and the no-WHERE control returns every row too — so the bug is invisible
 * unless a predicate that MUST drop a row is included. `t.n > 0` is the trap: it is a predicate on
 * the ANCHOR, which correctly keeps both rows, so it agrees with the buggy output and reads as
 * confirmation. A filter test needs a predicate that filters.
 *
 * THE CORRECT ANSWERS, for a two-anchor fixture with one edge, where `OPTIONAL MATCH` yields
 * (3 → 7) and (7 → null):
 *
 *   WHERE n.n > 0    the null row is UNKNOWN, not TRUE  -> [{x:3,y:7}]
 *   WHERE n.n = 7    same                               -> [{x:3,y:7}]
 *   WHERE t.n > 0    both anchors pass                  -> both rows   (this engine is right here)
 *   WHERE false      nothing passes                     -> []
 *
 * NOT THE INLINE-PREDICATE DIVERGENCE. `optional-inline-predicate-divergence.test.ts` records an
 * evaluation-order difference that ISO US008/UA004 make conformant on both sides and that owner
 * policy accepts. This file is two outright defects. Fixing either leaves the other standing.
 */
import { afterAll, describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from './conformance-harness.js';
import { graphFromNdjson } from './graph.js';

/*
 * Two anchors and ONE edge, so the optional hop null-pads exactly one row. Without a null-padded row
 * there is nothing for a filter to drop and the defect cannot appear.
 */
const NDJSON = [
  '{"type":"node","id":"1","labels":["T"],"properties":{"n":3,"m":{"k":1}}}',
  '{"type":"node","id":"2","labels":["T"],"properties":{"n":7,"m":{"k":2}}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"1","to":"2","properties":{"w":2}}',
].join('\n');

const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

/*
 * THE NATIVE HANDLE IS BUILT LAZILY AND FREED. `nativeBackend()` dlopens the engine, so creating it
 * at module scope would throw at IMPORT time when the `.so` has not been built — crashing the suite
 * instead of skipping this file. Every native-touching test guards on `nativeReady` first, matching
 * `acyclic-minzero-parity.test.ts`.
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

/**
 * The raw native error text, or `''` if the query succeeded.
 *
 * **THE CODE ALONE IS NOT ENOUGH.** `E_NOT_IMPLEMENTED` was first read as the engines disagreeing
 * about truth values; the MESSAGE was what showed native declining the clause shape instead. A later
 * change that declines these for some other reason under the same code would satisfy a code-only
 * assertion, so the message is pinned too.
 */
const nativeMessage = (src: string): string => {
  try {
    native().query(src);

    return '';
  } catch (e) {
    return String((e as { message?: string }).message ?? e);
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
const MATCHED_ONLY = '[{"x":3,"y":7}]';
const NULLED_OUT = '[{"x":3,"y":null},{"x":7,"y":null}]';

const opt = (where: string): string =>
  `MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) WHERE ${where} RETURN t.n AS x, n.n AS y ORDER BY x, y`;

/*
 * Each case carries the CORRECT answer and the answer this engine actually gives. Where they differ
 * the row is a recorded wrong answer; where they agree it is a control proving the harness is not
 * simply reporting everything as broken.
 */
const CASES: { what: string; where: string; correct: string; tsGives: string }[] = [
  {
    what: 'a comparison on the far node',
    where: 'n.n > 0',
    correct: MATCHED_ONLY,
    tsGives: ALL_ROWS,
  },
  {
    what: 'an equality on the far node',
    where: 'n.n = 7',
    correct: MATCHED_ONLY,
    tsGives: ALL_ROWS,
  },
  { what: 'a constant FALSE', where: 'false', correct: '[]', tsGives: NULLED_OUT },
  { what: 'a comparison on the ANCHOR', where: 't.n > 0', correct: ALL_ROWS, tsGives: ALL_ROWS },
];

describe('a clause WHERE inside OPTIONAL MATCH is broken in both engines', () => {
  for (const { what, where, correct, tsGives } of CASES) {
    test(`native declines ${what} with E_NOT_IMPLEMENTED`, () => {
      if (skipWithoutNative()) {
        return;
      }

      expect(onNative(opt(where))).toBe('CODE:E_NOT_IMPLEMENTED');
      expect(nativeMessage(opt(where))).toContain('WHERE inside OPTIONAL MATCH');
    });

    test(`this engine's answer for ${what} is RECORDED, not endorsed`, () => {
      /*
       * A RECORD OF BEHAVIOUR, NOT A CLAIM THAT IT IS RIGHT. Where `tsGives` differs from `correct`
       * this pins a wrong answer so that fixing it is a visible change rather than a silent one.
       */
      expect(onTs(opt(where))).toBe(tsGives);
    });

    /*
     * A row where this engine is ALREADY CORRECT is a plain `test`; only a wrong answer is pinned
     * `failing`. The anchor row is the correct one, and it is the control that stops this file
     * reading as "everything about the clause is broken" — a predicate on the anchor filters nothing
     * here, so the buggy output and the right output coincide.
     */
    const right = correct === tsGives;
    const verdict = right ? 'is correct' : 'is WRONG';
    const pin = right ? test : test.failing;

    pin(`${what}: this engine ${verdict} — the correct answer is ${correct}`, () => {
      /*
       * **PINNED `failing` ON THE CORRECT ANSWER, NOT ON THE OTHER ENGINE'S.** Comparing the engines
       * to each other would go green if both regressed together, and asserting native should match
       * THIS engine would have demanded native reproduce a bug. For the anchor row — where this
       * engine is already right — this test passes and bun reports it as unexpectedly passing, which
       * is the signal to move that row out of `failing`.
       */
      expect(onTs(opt(where))).toBe(correct);
    });
  }

  test('THE RULE the correct answers rest on: an UNKNOWN predicate DROPS the row', () => {
    /*
     * **WHY THIS TEST EXISTS: a `test.failing` EXPECTATION IS UNVERIFIED BY CONSTRUCTION.** The rows
     * above assert the correct answer against a currently-wrong engine, so they fail either way —
     * mutating `MATCHED_ONLY` to nonsense does not make a single one of them complain. Those
     * constants were derived by reasoning about three-valued logic, and reasoning is a hypothesis.
     *
     * So the RULE is oracled here instead, on a shape BOTH engines support, with a fixture whose
     * second node has no `n` at all: `null = 3` is UNKNOWN, and the row is DROPPED, in both engines.
     * That is what makes `[{x:3,y:7}]` the right answer for `WHERE n.n = 7` over a null-padded row —
     * not an appeal to the spec, a measurement. If this test ever changes, every `correct` value
     * above has to be re-derived.
     */
    const absentN = [
      '{"type":"node","id":"1","labels":["T"],"properties":{"n":3}}',
      '{"type":"node","id":"2","labels":["T"],"properties":{}}',
    ].join('\n');
    const g = tsDeserialize(absentN, 'ndjson', new Graph());
    const rows = (src: string): string => JSON.stringify([...tsQuery(g, src)]);

    // The null row is THERE without the predicate...
    expect(rows('MATCH (t:T) RETURN t.n AS x ORDER BY x')).toBe('[{"x":3},{"x":null}]');
    // ...and GONE with it, because UNKNOWN is not TRUE.
    expect(rows('MATCH (t:T) WHERE t.n = 3 RETURN t.n AS x ORDER BY x')).toBe('[{"x":3}]');
    expect(rows('MATCH (t:T) WHERE t.n > 0 RETURN t.n AS x ORDER BY x')).toBe('[{"x":3}]');
  });

  test('WHERE false returns TWO ROWS, which no semantics permits', () => {
    /*
     * THE WITNESS THAT NEEDS NO SPEC ARGUMENT, kept as its own test so it cannot be lost in a table.
     * A `WHERE false` must eliminate every row. This engine null-pads them instead, which is the
     * clearest possible statement that the clause is not acting as a filter.
     */
    expect(onTs(opt('false'))).toBe(NULLED_OUT);
    expect(JSON.parse(onTs(opt('false'))) as unknown[]).toHaveLength(2);
  });

  test('THE MECHANISM: the clause form answers byte-identically to the INLINE form', () => {
    /*
     * This is why the predicate never filters: the clause `WHERE` is being pushed into the optional
     * pattern. Both spellings of `n.n = 999` return the same null-padded rows, and an inline
     * predicate SHOULD behave that way — deciding whether the hop matches. The clause form should
     * not.
     */
    const clause = opt('n.n = 999');
    const inline =
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE n.n = 999) RETURN t.n AS x, n.n AS y ORDER BY x, y';

    expect(onTs(clause)).toBe(NULLED_OUT);
    expect(onTs(inline)).toBe(NULLED_OUT);
    expect(onTs(clause)).toBe(onTs(inline));
  });

  /*
   * THE CONTROLS PROVE THE DEFECT IS THE CLAUSE-IN-OPTIONAL COMBINATION, not any of its parts. Each
   * removes exactly one ingredient, each AGREES across the engines, and each FILTERS correctly —
   * which is what makes the broken case broken rather than merely different.
   */
  const CONTROLS: [string, string, string][] = [
    [
      'OPTIONAL without a clause WHERE',
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n) RETURN t.n AS x, n.n AS y ORDER BY x, y',
      ALL_ROWS,
    ],
    [
      'a clause WHERE without OPTIONAL filters correctly',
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

  test('the boolean-context rule is NOT in dispute — both engines reject a list', () => {
    /*
     * From the reduction that started this (seed 4132461413). A list in a truth position is
     * `E_INVALID_VALUE` on BOTH engines wherever native actually evaluates the predicate, so the
     * clause form's differing CODE is the unimplemented clause, not a disagreement about truth
     * values. A future fix must not be written as if the engines disagreed here.
     */
    if (skipWithoutNative()) {
      return;
    }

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
     * engines. It sat beside the list in the failing fuzz query and looked like a second suspect; it
     * is not one. Recorded so the next reduction does not re-chase it.
     */
    if (skipWithoutNative()) {
      return;
    }

    const src =
      'MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE (1e400 > 0)) RETURN t.n AS x, n.n AS y ORDER BY x, y';

    expect(onTs(src)).toBe(ALL_ROWS);
    expect(onNative(src)).toBe(ALL_ROWS);
  });
});
