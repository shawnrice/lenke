# In param list seeds

_IN-list perf: TS seeding FIXED (item 184, 60x); native's wide-IN broadcast FIXED (item 185, 324x). Native still never index-SEEDS from IN at all — needs a multi-value Seed_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Two different `IN` defects, one per engine. **Both fixed**; one gap remains.

## TS: a param-bound list did not seed (item 184, commit 50b872f8)

`collectHints` (packages/gql/src/executor.ts) handled `IN` but required
`where.list.kind === 'list'` — a **literal list node**. So `WHERE k IN [$a, $b]` seeded and
**`WHERE k IN $names` did not**, because there the list itself is a `param`. That is the spelling
applications write, since binding the array keeps values out of the query text. `closedList` now
accepts a `param`. Nothing else changed — `indexCandidates`'s `within` branch already resolved the
values per execution and declined anything not an array of scalars.

|                                                    | before               | after                      |
| -------------------------------------------------- | -------------------- | -------------------------- |
| `IN $names` read, 100 of 20,000                    | 4751.3us, **0 hits** | **79.1us, 100 hits** (60x) |
| `IN $names` + `SET`                                | 5747.1us             | 210.4us (27x)              |
| bench `write: 100 updates in one statement`, ts(+) | 14.1k ops/sec        | **761-821k (≈56x)**        |

**The signature that found it:** that row's indexed and unindexed columns were THE SAME NUMBER —
item 149's tell for an index doing nothing. See [count-shortcuts-must-seek](count-shortcuts-must-seek.md).

**No width guard is needed, and that is measured.** The un-seeked alternative evaluates the whole
list PER VERTEX, so it is O(vertices × list) while the seek is O(list) — the scan degrades exactly
as fast. At 10,000 of a 20,000 bucket seeking still won 2.66x; at the full bucket, level.

## Native: `eval(haystack)` broadcast the list per row (item 185, commit 82c58738)

A different and much bigger defect. `evaluator.rs`'s `Expr::In` arm called
`eval(haystack, store, batch)` BEFORE anything else, and **`eval` on a `Lit` list broadcasts it
across the batch** — 20,000 rows × a 100-element list = 2,000,000 `Value` clones. A hashed
membership set (`in_set`/`InSet`, min 8 items) fixes it, but **only once the set path precedes that
`eval` call. The first version left the line in place and measured no change at all.**

| items         |     before |               after |
| ------------- | ---------: | ------------------: |
| 32 (OR-chain) |    209.7us |             194.3us |
| 33            |   8763.6us | **647.5us** (13.5x) |
| 100           |  31421.6us |   694.6us (**45x**) |
| 1000          | 301257.5us |  929.8us (**324x**) |

Cost is now FLAT in list size. Two gates matter for reaching this code: `normalize_pred` rewrites
`x IN [literals]` to an OR-chain when `items.len() <= 32`, and **`in_set` matches
`Expr::Lit(Value::List)` — what a PARAM becomes — never an inline `Expr::List`.**

**`group_key` is NOT `equals`** (it groups two NaNs together), so the set is built only from
`Bool`, `Str` and non-NaN `Num`; anything else hands the whole batch to the scan. `Inf == Inf` IS
true and `group_key` agrees, so excluding non-finite numbers was over-conservative. `has_null`
carries the FALSE-vs-UNKNOWN difference a membership test cannot see.

## Still open: native never index-SEEDS from `IN`

Param or literal. `seek_target` matches only `Compare { op: Eq }`, and `Seed` has two variants
(`Index`, `Range`). All of the residual 3.3x 32→33 cliff is that lost seed: below the gate the
OR-chain multi-seeks, above it nothing does. Needs a **multi-value `Seed` variant plus a physical
operator**, with row-order/byte-identity work.

## Three reusable things

- **`NOT (x IN l)` and `x NOT IN l` are different ASTs.** The first is a `not` wrapper
  `collectHints` never descends into; only the second reaches the `in` case with `negated` set. A
  mutant dropping the negation guard SURVIVED a test written with the wrapper spelling.
- **A plain `count` cannot tell UNKNOWN from FALSE** — a `WHERE` drops both. Assert null cases
  under `NOT` too, where `NOT UNKNOWN` stays dropped and `NOT FALSE` is kept.
- **`closedList` is behaviourally dead**: replacing it with `() => true` passes all 1056 gql
  tests, because the runtime `within` check is the real guard. Widening it to correlated lists
  (`u.k IN m.list`) is an unmeasured possible win.

Related: [count-shortcuts-must-seek](count-shortcuts-must-seek.md), `native-property-indexes`,
[mutants-find-fixture-blindness](mutants-find-fixture-blindness.md).

## CLOSED 2026-10-09 (item 261): `IN` and a same-key `=`-OR-chain now index-SEED, at 65-75x

**And every number in the "Still open" section above was wrong.** Re-priced before building, on
200,000 vertices with a hash index on the key, min of 9:

| shape              | before  | after       | ratio   |
| ------------------ | ------- | ----------- | ------- |
| `IN` 32 items      | 5.09 ms | **0.07 ms** | **73x** |
| `IN` 33 items      | 5.24 ms | **0.07 ms** | **75x** |
| `IN` 64 items      | 9.83 ms | **0.14 ms** | **70x** |
| `OR` 33 terms      | 5.22 ms | **0.08 ms** | **65x** |
| `OR` 64 terms      | 9.89 ms | **0.15 ms** | **66x** |
| single `=` CONTROL | 0.01 ms | 0.01 ms     | 1.00x   |

Three corrections, and they point opposite ways:

1. **The "3.3x 32→33 cliff" is 1.03x.** Item 185's hashed membership set already flattened it; the
   note was written before that landed and was never re-read.
2. **The OR-chain does NOT multi-seek** — `IN` 33 and an OR-chain of 33 equalities cost the SAME
   (1.00x). The seeding site matches a single `Compare { op: Eq }` and an `Or` is not one, so
   `normalize_pred`'s ≤32 rewrite bought a cheaper evaluator form and no seed. The real prize was
   never 3.3x: a single `=` on that index is ~500x the scan, and 33 of them is the comparison.
3. **No new `Seed` variant or physical operator was needed** (the note priced ~10 non-test files).
   **`Plan::Union { all: true }` already concatenates without deduping**, so a union tree of the
   EXISTING `IndexSeek` is the whole change, confined to `opt.rs`. Row order changes, which is
   unspecified and already true of the single-value seek — so there was no byte-identity work
   either.

**THE LESSON: re-price a carried number before building against it.** This one was wrong in BOTH
directions — the prize was 20x bigger and the implementation 10x smaller than recorded. A stale
estimate does not just mislead about whether to do the work; it misleads about how.

### Two rules the multi-value seed does NOT share with the single-value one

- **A hash index is REQUIRED.** `eq_seek_worth_it` seeds with no index because `index_seek_ids`
  degrades to a typed column scan that beats the `Filter(Scan)` it replaces (E75). That argument
  does not survive multiplication: N arms with no index are N column scans.
- **The gate is the SUMMED selectivity** against the same `SEEK_MAX_FRACTION`. 33 values each
  selecting 0.02% is a seek; 33 each selecting 2% is a scan. For `Eq` the oracle's fraction is an
  exact bucket length, so the sum is exact.

### Two ways the tests were VACUOUS, both found by mutation

- **`rewrite_fuzz` at 200,000 seeds proved nothing.** It passed, and then a mutant dropping a value
  from the seed — which returns FEWER ROWS — survived all 1009 tests. The generator never produces
  an indexed `IN` over a `Scan`. See `testing-discipline`.
- **`assert_rows_preserved` optimizes with an oracle that reports NO indexes.** Every existing
  seeding test works there because the single-value rule seeds without one — but a rule that
  REQUIRES an index declines, so the first six tests asserted against a plan that had never been
  rewritten. `assert_rows_preserved_indexed` is the twin that uses `optimize_indexed`.

Final: M1-M5 caught, M6 (accept a single value) SURVIVED and is documented as unreachable —
`normalize_pred` turns a one-element `IN` into a plain `Compare` and the single-seek branch takes
it first.

### Still open here

TS's `collectHints` descends only `and` and has NO `or` arm, so it seeds from `IN` (item 184) but
not from `k = a OR k = b` — the same gap, on the other engine, and `CLAUDE.md` names that exact
spelling pair as a historical 100-300x bug. The `within` hint machinery already exists.

## CLOSED 2026-10-09 (item 261): `IN` and a same-key `=`-OR-chain now index-SEED, at 65-75x

**And every number in the "Still open" section above was wrong.** Re-priced before building, on
200,000 vertices with a hash index on the key, min of 9:

| shape              | before  | after       | ratio   |
| ------------------ | ------- | ----------- | ------- |
| `IN` 32 items      | 5.09 ms | **0.07 ms** | **73x** |
| `IN` 33 items      | 5.24 ms | **0.07 ms** | **75x** |
| `IN` 64 items      | 9.83 ms | **0.14 ms** | **70x** |
| `OR` 33 terms      | 5.22 ms | **0.08 ms** | **65x** |
| `OR` 64 terms      | 9.89 ms | **0.15 ms** | **66x** |
| single `=` CONTROL | 0.01 ms | 0.01 ms     | 1.00x   |

Three corrections, and they point opposite ways:

1. **The "3.3x 32→33 cliff" is 1.03x.** Item 185's hashed membership set already flattened it; the
   note was written before that landed and was never re-read.
2. **The OR-chain does NOT multi-seek** — `IN` 33 and an OR-chain of 33 equalities cost the SAME
   (1.00x). The seeding site matches a single `Compare { op: Eq }` and an `Or` is not one, so
   `normalize_pred`'s ≤32 rewrite bought a cheaper evaluator form and no seed. The real prize was
   never 3.3x: a single `=` on that index is ~500x the scan, and 33 of them is the comparison.
3. **No new `Seed` variant or physical operator was needed** (the note priced ~10 non-test files).
   **`Plan::Union { all: true }` already concatenates without deduping**, so a union tree of the
   EXISTING `IndexSeek` is the whole change, confined to `opt.rs`. Row order changes, which is
   unspecified and already true of the single-value seek — so there was no byte-identity work
   either.

**THE LESSON: re-price a carried number before building against it.** This one was wrong in BOTH
directions — the prize was 20x bigger and the implementation 10x smaller than recorded. A stale
estimate does not just mislead about whether to do the work; it misleads about how.

### Two rules the multi-value seed does NOT share with the single-value one

- **A hash index is REQUIRED.** `eq_seek_worth_it` seeds with no index because `index_seek_ids`
  degrades to a typed column scan that beats the `Filter(Scan)` it replaces (E75). That argument
  does not survive multiplication: N arms with no index are N column scans.
- **The gate is the SUMMED selectivity** against the same `SEEK_MAX_FRACTION`. 33 values each
  selecting 0.02% is a seek; 33 each selecting 2% is a scan. For `Eq` the oracle's fraction is an
  exact bucket length, so the sum is exact.

### Two ways the tests were VACUOUS, both found by mutation

- **`rewrite_fuzz` at 200,000 seeds proved nothing.** It passed, and then a mutant dropping a value
  from the seed — which returns FEWER ROWS — survived all 1009 tests. The generator never produces
  an indexed `IN` over a `Scan`. See `testing-discipline`.
- **`assert_rows_preserved` optimizes with an oracle that reports NO indexes.** Every existing
  seeding test works there because the single-value rule seeds without one — but a rule that
  REQUIRES an index declines, so the first six tests asserted against a plan that had never been
  rewritten. `assert_rows_preserved_indexed` is the twin that uses `optimize_indexed`.

Final: M1-M5 caught, M6 (accept a single value) SURVIVED and is documented as unreachable —
`normalize_pred` turns a one-element `IN` into a plain `Compare` and the single-seek branch takes
it first.

### Still open here

TS's `collectHints` descends only `and` and has NO `or` arm, so it seeds from `IN` (item 184) but
not from `k = a OR k = b` — the same gap, on the other engine, and `CLAUDE.md` names that exact
spelling pair as a historical 100-300x bug. The `within` hint machinery already exists.

## The TS half, CLOSED 2026-10-09 (item 263): 115-269x

`collectHints` descended only `and` and handled `compare`/`in`, so `k IN [a,b]` seeded (item 184)
and `k = a OR k = b` SCANNED. A UNIFORM same-key `=`-chain now emits the same `within` hint.

| shape                     | HEAD     | after   | ratio    |
| ------------------------- | -------- | ------- | -------- |
| `OR` 2 terms              | 8.06 ms  | 0.03 ms | **269x** |
| `OR` 33 terms             | 77.95 ms | 0.68 ms | **115x** |
| `OR` mixed keys — CONTROL | 7.77 ms  | 7.30 ms | 1.06x    |

**THE TWO ENGINES NEED DIFFERENT STRICTNESS FOR THE SAME REWRITE.** In Rust the seeks REPLACE the
predicate, so `multi_seek` dedups values and drops nulls exactly. In TS the predicate still runs
and the hint only narrows the SEED, so a superset is fine: the consumer dedups via `Set<Vertex>`
and skips the hint unless every resolved value `isScalar`. Do not "fix" one engine to match the
other.

**A hint may be a SUPERSET of the matches, never a subset** — `seedVertices` yields only the seed
and the predicate re-checks. So one non-conforming branch gives up the whole chain.

**The unindexed path is safe BY CONSTRUCTION**: `indexCandidates` does
`if (!idx.isIndexed(hint.key)) continue`. Without it a hint on an unindexed key would report
`count: 0` — the best candidate — then build an EMPTY seed and answer no rows.

**`IN` rows are NOT a control in that harness** (they ran after 78ms OR scans in the same process
— item 116). The mixed-key OR is.

**Residual, recorded not fixed:** `OR` 33 is 2.68x the `IN` 33 spelling because the surviving rows
re-check O(terms) where `IN` is one hashed test. Below `spelling_probe`'s 1ms floor. Closing it
means normalizing a uniform OR-chain to an `IN` in the evaluator.

**Still open, NATIVE only:** `multi_seek` fires only when the `IN`/`OR` is the WHOLE predicate, so
`WHERE k IN [..] AND created > X` does not seed from the `IN` — native's conjunct path picks a
single seed. TS does NOT have this gap: `collectHints` descends `and` and `seedVertices` picks the
cheapest hint.
