import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';
import {
  count,
  eq,
  has,
  max,
  mean,
  min,
  out,
  run,
  sum,
  traversal,
  V,
  values,
} from '@lenke/gremlin';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from './backend-ffi-engine.js';

/*
 * Item 2618: what the two engines do when a Gremlin REDUCER is handed an EMPTY stream.
 *
 * `gremlin-fuzz.test.ts` failed CI on `FUZZ_SEED=2813624533` with
 * `g.V().out('KNOWS').has('missing', gte(0)).has('age', eq('')).values('age').sum()` answering
 * `[null]` on the TS engine and `[0]` on the Rust engine. It is not a flake — the seed replays, and
 * the five-step traversal reduces to a TWO-step minimum. `has('missing', gte(0))` is not the cause.
 *
 * **TINKERPOP GROUND TRUTH** (`podman run -i docker.io/tinkerpop/gremlin-console:3.7.3`, the Modern
 * graph), which neither engine matches:
 *
 * ```text
 *   g.V().out('knows').has('age', eq('')).values('age').sum()   []     ← EMITS NOTHING
 *   g.V().values('nope').sum()                                  []
 *   g.V().values('nope').mean()                                 []
 *   g.V().values('nope').max()                                  []
 *   g.V().values('nope').min()                                  []
 *   g.V().values('nope').count()                                [0]    ← the one both get right
 * ```
 *
 * So TinkerPop's four numeric reducers emit NO TRAVERSER for an empty stream, while both our engines
 * emit exactly one row. **That shared deviation is a CONTRACT question and is NOT settled here**; the
 * rows below pin what the engines do today, which is the thing a refactor can silently change.
 *
 * **THE MECHANISM OF THE TS/NATIVE SPLIT, and it is not a bug in one engine — it is one evaluator
 * serving two surface languages whose contracts differ.** `null_on_empty` exists in `ir.rs`
 * explicitly for Gremlin ("Gremlin numeric-agg semantics: sum() of nothing is NULL"), and
 * `gremlin.rs` sets it on the `Agg` plan node for `Sum`/`Avg`. But a third Gremlin site builds an
 * `Expr::AggSubquery` instead — a different node with no such flag — and that evaluator implements
 * the GQL rule on purpose:
 *
 *     // GQL `SUM` of an empty / all-null set is 0 (not SQL's NULL) — matching
 *     // pure-TS and the engine's ordinary aggregate.
 *     AggFn::Sum => Value::Num(total),
 *
 * Both comments are right about their own language. The defect is that Gremlin's `sum()` reaches the
 * GQL-contract evaluator through the subquery path and loses the flag the plan-node path sets — so
 * the native engine also disagrees WITH ITSELF, `g.V().values('nope').sum()` being `[null]`.
 *
 * The fix therefore belongs on `AggSubquery` (carry `null_on_empty`), NOT on the `AggFn::Sum` arm,
 * which would break the documented GQL contract. It is a Rust `ir` change and is not made here; the
 * divergent row below is `test.failing` so it flips green when it lands. A `value` divergence may
 * never be excused by a registry entry, which is why this is a failing test and not an entry.
 */
const LIB_EXT = process.platform === 'darwin' ? 'dylib' : 'so';
const LIB = new URL(
  `../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;

const MODERN = [
  '{"type":"node","id":"1","labels":["PERSON"],"properties":{"name":"marko","age":29}}',
  // The second stored null, on a DIFFERENT key, so more than one draw from `KEYS` can reach
  // null placement. With only vertex 5's `age` null, `order(local)` saw a null in 1 run of
  // 400 — present but too thin to be a floor.
  '{"type":"node","id":"2","labels":["PERSON"],"properties":{"name":"vadas","age":27,"lang":null}}',
  '{"type":"node","id":"4","labels":["PERSON"],"properties":{"name":"josh","age":32}}',
  '{"type":"node","id":"6","labels":["PERSON"],"properties":{"name":"peter","age":35}}',
  '{"type":"node","id":"3","labels":["SOFTWARE"],"properties":{"name":"lop","lang":"java"}}',
  // A STORED NULL, which is not the same thing as an absent property and is the only way a
  // null reaches a sort here. Measured on a 4-node probe: `g.V().count()` 4 against
  // `g.V().values('k').count()` 3, so an ABSENT key SKIPS the row (TinkerPop's behaviour)
  // while a stored null is YIELDED. Until this line the fixture had no stored null anywhere,
  // so `order(local)`'s null placement -- where native sorted nulls LAST against TS and
  // TinkerPop's FIRST -- was unreachable from this oracle no matter which key was drawn.
  '{"type":"node","id":"5","labels":["SOFTWARE"],"properties":{"name":"ripple","lang":"java","age":null}}',
  // TWO labels. Every other vertex here carries exactly one, under which
  // "match any label" and "match the first label" are indistinguishable — which
  // is why this fuzzer ran for a long time without noticing that native's
  // `hasLabel` matched only the first and the TS engine matched any.
  '{"type":"node","id":"13","labels":["PERSON","SOFTWARE"],"properties":{"name":"hybrid","age":40,"lang":"rust"}}',
  // NO ASTRAL / U+E000 STRING IN THIS CORPUS, AND THAT IS A MEASURED DECISION (item 1712).
  // Every `name` here is ASCII, where UTF-16 order already equals code-point order -- so this
  // fuzzer cannot see a string-ordering bug, and it did not: TS Gremlin ordered by code UNIT while
  // the engine orders by code POINT, across 59 `order(` cases, until item 1711 found it by hand.
  //
  // Two vertices carrying U+1F600 and U+E000 WERE added here and then REVERTED, because adding to a
  // shared differential corpus is not free: it reweights every random draw. Nine vertices instead of
  // seven put `orderLocalWithNull` at 0-3 of 400 against its floor of >5 (and one run dropped
  // `orderLocalGenerated` to 4 against >8), so the fuzzer failed on the COUNTER, not on a
  // divergence -- the counter doing exactly its job. Adding stored nulls to both new vertices moved
  // it to 3 at best; the `order(local)` null coverage is thin by nature (8-17 generated of 400) and
  // cannot absorb a 29% change in vertex count.
  //
  // So the TS-side guard is `packages/gremlin/src/string-order.test.ts` (6 tests; 4 of them fail if
  // the fix is reverted, verified) and the three-way view including native is
  // `packages/native/gremlin-order-codepoint-probe.mjs`. STILL OPEN: nothing in CI compares TS
  // against NATIVE on an astral column. The fix for that is a dedicated case with its OWN small
  // corpus, not a second attempt at this one.
  '{"type":"edge","id":"7","from":"1","to":"2","labels":["KNOWS"],"properties":{"weight":0.5}}',
  '{"type":"edge","id":"8","from":"1","to":"4","labels":["KNOWS"],"properties":{"weight":1.0}}',
  '{"type":"edge","id":"9","from":"1","to":"3","labels":["CREATED"],"properties":{"weight":0.4}}',
  '{"type":"edge","id":"10","from":"4","to":"5","labels":["CREATED"],"properties":{"weight":1.0}}',
  '{"type":"edge","id":"11","from":"4","to":"3","labels":["CREATED"],"properties":{"weight":0.4}}',
  '{"type":"edge","id":"12","from":"6","to":"3","labels":["CREATED"],"properties":{"weight":0.2}}',
  // TWO types, for the same reason as vertex 13. The label indexes bucket an
  // edge under every type it carries, so `outE('KNOWS','CREATED')` walks one
  // bucket per name and would emit this edge twice, while native makes one
  // adjacency pass and emits it once. With every edge single-typed the two are
  // indistinguishable.
  '{"type":"edge","id":"14","from":"6","to":"1","labels":["KNOWS","CREATED"],"properties":{"weight":0.7}}',
].join('\n');

const suite = existsSync(LIB) ? describe : describe.skip;

suite('item 2618: a Gremlin reducer over an EMPTY stream', () => {
  const backend = existsSync(LIB) ? createFfiEngineBackend(LIB) : null;
  const bytes = new TextEncoder().encode(MODERN);
  const decoder = new TextDecoder();

  const native = (text: string): unknown[] => {
    const h = backend!.graphFromNdjson(bytes);

    try {
      return JSON.parse(decoder.decode(backend!.gremlinJson(h, text))) as unknown[];
    } finally {
      backend!.graphFree(h);
    }
  };

  /** `run` may hand back a LAZY iterable, so never JSON a raw result — drain it first. */
  const ts = (plan: never): unknown[] => {
    const g = tsDeserialize(MODERN, 'ndjson', new Graph());
    const raw = run(plan, g);

    return Array.isArray(raw) ? raw : Array.from(raw);
  };

  const EMPTY_BY_FILTER = [V(), out('KNOWS'), has('age', eq(''))] as const;
  const FILTER_TEXT = "g.V().out('KNOWS').has('age', eq(''))";

  test('the filter really does empty the stream, in both engines', () => {
    expect(ts(traversal(...EMPTY_BY_FILTER, count()) as never)).toEqual([0]);
    expect(native(`${FILTER_TEXT}.count()`)).toEqual([0]);

    // The control: the same walk WITHOUT the filter reduces to a number both agree on.
    expect(ts(traversal(V(), out('KNOWS'), values('age'), sum()) as never)).toEqual([88]);
    expect(native("g.V().out('KNOWS').values('age').sum()")).toEqual([88]);
  });

  test('mean, max, min and count AGREE on an emptied stream (null, null, null, 0)', () => {
    for (const [step, text, expected] of [
      [mean(), 'mean', [null]],
      [max(), 'max', [null]],
      [min(), 'min', [null]],
      [count(), 'count', [0]],
    ] as [never, string, unknown[]][]) {
      expect(ts(traversal(...EMPTY_BY_FILTER, values('age'), step) as never)).toEqual(expected);
      expect(native(`${FILTER_TEXT}.values('age').${text}()`)).toEqual(expected);
    }
  });

  test('sum over a stream emptied by a MISSING KEY agrees too — null in both', () => {
    // No `out()` and no filter: this shape reaches the plan-node path, which sets `null_on_empty`.
    expect(ts(traversal(V(), values('nope'), sum()) as never)).toEqual([null]);
    expect(native("g.V().values('nope').sum()")).toEqual([null]);
  });

  test.failing('sum over a stream emptied by a FILTER AFTER A HOP diverges', () => {
    // THE CI DIVERGENCE. ts `[null]`, native `[0]` — the subquery path drops `null_on_empty`.
    // Remove `.failing` when `AggSubquery` carries the flag.
    expect(native(`${FILTER_TEXT}.values('age').sum()`)).toEqual(
      ts(traversal(...EMPTY_BY_FILTER, values('age'), sum()) as never),
    );
  });

  test('and the divergence is exactly those two values, so the fix has a target', () => {
    expect(ts(traversal(...EMPTY_BY_FILTER, values('age'), sum()) as never)).toEqual([null]);
    expect(native(`${FILTER_TEXT}.values('age').sum()`)).toEqual([0]);
  });
});
