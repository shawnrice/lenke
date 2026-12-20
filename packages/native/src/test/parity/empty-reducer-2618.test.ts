import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';
import {
  coalesce,
  constant,
  count,
  eq,
  fold,
  group,
  gt,
  has,
  hasLabel,
  Scope,
  union,
  max,
  mean,
  min,
  out,
  pipe,
  repeat,
  run,
  sum,
  traversal,
  V,
  values,
} from '@lenke/gremlin';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';

/*
 * Items 2618-2619: what the two engines do when a Gremlin REDUCER is handed an EMPTY stream.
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
 * emitted exactly one row (`[null]`). **The owner settled it at Q1 (item 3727): both engines now emit NO ROW**, and a
 * stream of only stored nulls still answers `[null]` (TinkerPop `inject(null).sum()` is `[null]`). The rows below pin
 * that, on every route that once answered the empty stream on its own.
 *
 * **THE MECHANISM — AND ITEM 2618's FIRST DIAGNOSIS OF IT WAS WRONG, WHICH ITEM 2619 CORRECTED BY
 * BUILDING THE FIX AND WATCHING IT CHANGE NOTHING.** 2618 read the code and concluded that Gremlin's
 * `sum()` reached `Expr::AggSubquery`, whose evaluator implements GQL's "empty SUM is 0" on purpose,
 * and that the flag `ir.rs` carries for Gremlin (`Agg::null_on_empty`, "sum() of nothing is NULL")
 * was being dropped there. That story was coherent, cited real code, and was not the cause: adding
 * the flag to `AggSubquery` moved nothing, and an ORACLE that cannot decline — making that arm
 * return NULL for EVERY empty sum, GQL included — moved nothing either. **This query never reaches
 * `AggSubquery`.** The speculative change was reverted rather than shipped unexercised.
 *
 * The real path is `exec/fastpath.rs`'s `try_fused_hop_mask_agg`, a FUSED one-hop aggregate that
 * recognizes exactly this shape — a typed hop, an endpoint-only predicate on slot 1, and
 * `sum` over `Prop { slot: 1, key }`. Its `Sum` arm accumulated `total = 0f64` and returned
 * `scalar_num(total)` unconditionally, **ignoring the `null_on_empty` its own `Agg` node carries** —
 * while its `Min`/`Max` neighbours answer NULL through `map_or`, and TWO SIBLING FASTPATHS in the
 * same file already wrote `AggFn::Sum if agg.null_on_empty && cnt == 0 => Value::Null`. So the fix
 * is one `cnt` and that same line, in the file's own idiom.
 *
 * That also explains why `g.V().values('nope').sum()` agreed all along: with no hop there is no
 * fused shape, so it took the general fold, which honours the flag. **The hop before the filter was
 * the fixture precondition, and without it the bug is invisible.**
 */
const LIB_EXT = process.platform === 'darwin' ? 'dylib' : 'so';
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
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
  // So the TS-side guard is `packages/gremlin/src/test/language/string-order.test.ts` (6 tests; 4 of them fail if
  // the fix is reverted, verified) and the three-way view including native is
  // `packages/native/probes/gremlin-order-codepoint-probe.mjs`. STILL OPEN: nothing in CI compares TS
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

  /** `ts`, with each `group()` Map read as a plain object (a Map compares as `{}` under `toEqual`). */
  const tsMap = (plan: never): unknown[] =>
    ts(plan).map((v) => (v instanceof Map ? Object.fromEntries(v) : v));

  const EMPTY_BY_FILTER = [V(), out('KNOWS'), has('age', eq(''))] as const;
  const FILTER_TEXT = "g.V().out('KNOWS').has('age', eq(''))";

  test('the filter really does empty the stream, in both engines', () => {
    expect(ts(traversal(...EMPTY_BY_FILTER, count()) as never)).toEqual([0]);
    expect(native(`${FILTER_TEXT}.count()`)).toEqual([0]);

    // The control: the same walk WITHOUT the filter reduces to a number both agree on.
    expect(ts(traversal(V(), out('KNOWS'), values('age'), sum()) as never)).toEqual([88]);
    expect(native("g.V().out('KNOWS').values('age').sum()")).toEqual([88]);
  });

  test('mean, max, min and count AGREE on an emptied stream (no row, no row, no row, 0)', () => {
    for (const [step, text, expected] of [
      [mean(), 'mean', []],
      [max(), 'max', []],
      [min(), 'min', []],
      [count(), 'count', [0]],
    ] as [never, string, unknown[]][]) {
      expect(ts(traversal(...EMPTY_BY_FILTER, values('age'), step) as never)).toEqual(expected);
      expect(native(`${FILTER_TEXT}.values('age').${text}()`)).toEqual(expected);
    }
  });

  test('sum over a stream emptied by a MISSING KEY agrees too — no row in both', () => {
    // No `out()` and no filter: native folds `values(k)` straight over the vertices, so the aggregate's INPUT is not
    // empty — only its values are, and "no value" is judged by presence (`batch_holds_no_value`).
    expect(ts(traversal(V(), values('nope'), sum()) as never)).toEqual([]);
    expect(native("g.V().values('nope').sum()")).toEqual([]);
  });

  test('a stream of only STORED NULLS is not empty: [null] in both', () => {
    // ripple's `age` is a stored null and lop has none, so `values('age')` over software emits exactly one null.
    expect(ts(traversal(V(), has('name', eq('ripple')), values('age'), sum()) as never)).toEqual([
      null,
    ]);
    expect(native("g.V().has('name', eq('ripple')).values('age').sum()")).toEqual([null]);
  });

  test('THE FIXED DIVERGENCE: sum over a stream emptied by a FILTER AFTER A HOP', () => {
    // Was ts `[null]` against native `[0]` until item 2619 gave `try_fused_hop_mask_agg`'s `Sum`
    // arm the `null_on_empty` check its siblings already had. Asserted as a PAIR and as the
    // VALUE, so neither a regression in one engine nor a drift in both can pass.
    expect(native(`${FILTER_TEXT}.values('age').sum()`)).toEqual(
      ts(traversal(...EMPTY_BY_FILTER, values('age'), sum()) as never),
    );
    expect(ts(traversal(...EMPTY_BY_FILTER, values('age'), sum()) as never)).toEqual([]);
    expect(native(`${FILTER_TEXT}.values('age').sum()`)).toEqual([]);
  });

  test('ITEM 2620: the VAR-LENGTH fused path had the SAME defect', () => {
    // Found by sweeping every fused aggregate path for the flags on the node it answers, not by
    // the fuzzer — `gremlin-fuzz` has never generated this shape. `try_varlen_agg` tracked `cnt`
    // for its `Avg` arm and did not consult it for `Sum`: ts `[null]` against native `[0]`.
    const emptied = [V(), repeat(pipe(out('KNOWS'))).times(2), has('age', eq(''))] as const;

    expect(
      native("g.V().repeat(__.out('KNOWS')).times(2).has('age', eq('')).values('age').sum()"),
    ).toEqual(ts(traversal(...emptied, values('age'), sum()) as never));
    expect(ts(traversal(...emptied, values('age'), sum()) as never)).toEqual([]);

    // The rows-survive control for THIS path too: two hops of `KNOWS` reach josh and vadas.
    expect(native("g.V().repeat(__.out('KNOWS')).times(2).values('age').sum()")).toEqual([59]);
    expect(
      ts(traversal(V(), repeat(pipe(out('KNOWS'))).times(2), values('age'), sum()) as never),
    ).toEqual([59]);
  });

  test('min/max over STRINGS agree — `numeric_only` does NOT diverge here', () => {
    // The sweep's other candidate, recorded as a NEGATIVE result: `Agg::numeric_only` says
    // Gremlin's `min()`/`max()` compare only numbers where GQL total-orders, and only
    // `try_scan_str_agg` reads it — but both engines answer the string, before and after a hop.
    expect(native("g.V().values('name').max()")).toEqual(['vadas']);
    expect(ts(traversal(V(), values('name'), max()) as never)).toEqual(['vadas']);
    expect(native("g.V().out('KNOWS').values('name').max()")).toEqual(['vadas']);
    expect(ts(traversal(V(), out('KNOWS'), values('name'), max()) as never)).toEqual(['vadas']);
  });

  test('owner ruling Q1 (item 3727): what an empty reducer NO ROW does to the steps around it', () => {
    // A `coalesce` arm that emits nothing falls through; a `union` arm that emits nothing contributes nothing.
    expect(
      ts(traversal(V(), coalesce(pipe(values('nope'), sum()), pipe(constant(0)))) as never),
    ).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(native("g.V().coalesce(values('nope').sum(), constant(0))")).toEqual([
      0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(
      ts(
        traversal(
          V(),
          hasLabel('SOFTWARE'),
          union(pipe(values('nope'), sum()), pipe(constant(1))),
        ) as never,
      ),
    ).toEqual([1, 1, 1]);
    expect(native("g.V().hasLabel('SOFTWARE').union(values('nope').sum(), constant(1))")).toEqual([
      1, 1, 1,
    ]);
    // A group whose reducer saw NO value is dropped; one whose members hold only stored nulls maps to null.
    expect(native("g.V().group().by('lang').by(values('nope').sum())")).toEqual([{}]);
    expect(
      tsMap(
        traversal(
          V(),
          group()
            .by('lang')
            .by(pipe(values('nope'), sum())),
        ) as never,
      ),
    ).toEqual([{}]);
    // lop has no `age` (dropped), ripple a stored null (null), hybrid 40.
    expect(native("g.V().hasLabel('SOFTWARE').group().by('name').by(values('age').max())")).toEqual(
      [{ ripple: null, hybrid: 40 }],
    );
    expect(
      tsMap(
        traversal(
          V(),
          hasLabel('SOFTWARE'),
          group()
            .by('name')
            .by(pipe(values('age'), max())),
        ) as never,
      ),
    ).toEqual([{ ripple: null, hybrid: 40 }]);
    // `sum(local)` of an EMPTY list emits nothing; of a list of only nulls, null.
    expect(native("g.V().values('nope').fold().sum(local)")).toEqual([]);
    expect(ts(traversal(V(), values('nope'), fold(), sum(Scope.local)) as never)).toEqual([]);
    expect(native("g.V().has('name', eq('ripple')).values('age').fold().sum(local)")).toEqual([
      null,
    ]);
    expect(
      ts(
        traversal(V(), has('name', eq('ripple')), values('age'), fold(), sum(Scope.local)) as never,
      ),
    ).toEqual([null]);
  });

  test('the fused arm still SUMS when rows survive — the fix is not a blanket NULL', () => {
    // A predicate that keeps SOME rows must still fold them: `josh` (32) and `vadas` (27) are
    // marko's `KNOWS` neighbours, so `> 30` keeps one of the two.
    expect(native(`g.V().out('KNOWS').has('age', gt(30)).values('age').sum()`)).toEqual([32]);
    expect(
      ts(traversal(V(), out('KNOWS'), has('age', gt(30)), values('age'), sum()) as never),
    ).toEqual([32]);
  });
});
