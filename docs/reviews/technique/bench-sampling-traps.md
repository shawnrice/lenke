# Bench sampling traps

_Three ways this bench lied in one tick: a faster row stops warming its neighbour (looks like 2x regression), 3 non-overlapping samples on a 1.3x-spread row, and bench:usage's 2nd column is ts(+) not native_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

All three cost real time in one tick (items 174/175) and none is in CLAUDE.md's existing list.

**1. A row that gets faster stops warming its neighbours.** The inline-anchor reference row read
2.25-2.38ms before a change and 4.47-4.96ms after — repeatable, non-overlapping, on a shape where
the new code provably did nothing. Neutering the new function (every added line still in the
module) restored 2.40-2.52ms, which ruled out code layout and wrongly implicated the logic. Cause:
that row ran SECOND, and the row above it had spent 260ms evaluating the same `EXISTS` machinery,
warming the JIT it free-rode on. When the target dropped to 5ms the warm-up went with it. Isolated:
4.38-5.05 before vs 4.85-5.16 after, flat.
**How to apply:** measure each claimed row in its OWN process, especially when the row above it
moved by orders of magnitude. A sequential multi-row probe is a shared-warm-up harness.

**2. Three non-overlapping observations are not evidence on a row whose spread is 1.3x.**
`write: 100 updates in one transaction` read 535/598/637 before vs 489/491/501 after — three a
side, non-overlapping, ~0.85x, and the query (`MATCH (u:User) WHERE u.name=$n SET …`) was
segment-free so the change had NO path to it. Six a side: before 485/515/519/535/598/637, after
489/491/501/502/531/610 — fully overlapping, min/min 1.01x. The first three "before" samples were
the top three of the distribution.
**Corollary, same screen, mirror image:** `min/min` over-reports too — `cycle detection` showed
0.54x and `2-hop recommendation` 0.83x, each from ONE low outlier against values overlapping the
before set. Compare the RANGES for overlap first, then medians; never conclude from 3-vs-3 on a
row you have not seen the spread of.

**3. `bench:usage`'s two columns are `ts(-)` and `ts(+)`, not TS vs native.** With
`BENCH_ENGINES=ts` (the default includes ffi/wasm, but the ts-only invocation is what gets used)
the columns are the SAME engine without and with the indexes the harness creates — the header says
`(-) no indexes, (+) indexed on name, score`. Item 174's entry and commit message reported "8
against native's 44.1k, 5500x" off this misreading; the speedup was real (TS-unindexed
before/after) but no native number existed. For a real cross-engine number pass
`BENCH_ENGINES=ts,ffi` or probe native directly.

**4. A single statistic has now produced a false alarm in BOTH directions on this bench.** Item
175: three non-overlapping `max` readings looked like a real 0.85x regression (noise). Item 176:
`max/max` flagged `read: keyed dedup lookup` at 0.83x and `write: append node` at 0.69x — both
noise, with before-sets spanning 1.31x and 1.56x (append node's is bimodal, 87-94 against
102-135), after-values inside those ranges, and `min/min` reading 0.89x and 1.00x. Meanwhile
`min/min` over-reported in the other direction (`cycle detection` 0.54x from one low outlier).
**Print every observation and compare the RANGES for overlap; pick the statistic afterwards.**

**5. Overlapping ranges are NOT enough when a distribution is bimodal** (item 181). `analytic:
fan-out spread 1-3 hops` read 39.4-42.7k over NINE before-observations, tightly clustered, and
30.1/30.2/31.3/38.7/39.8/42.1k over six after. The ranges OVERLAP (42.1 sits inside the before
range) so a range check passes it — but half the after runs land in a ~30k mode the before set
never visits in nine samples. That was a real 1.37x. Points 2 and 4 above are the mirror (a
bimodal row read AS a regression on too few samples); together the rule is: **print every
observation and look at the SHAPE, not just the endpoints.** A new MODE is a finding even when
the ranges overlap.

**6. A shared-process harness biases whatever it measures FIRST** (item 182). The spelling
probe's first-in-group spelling paid ~1.6x, surviving `min` over seven reps; swapping the members
moved the penalty to the other one. Points 1 and 5 are the neighbour-warm-up version; this is the
same family one level up — **the harness's own iteration order is a variable**, and the cheap
defence is to measure each candidate in more than one position. Corollary: **a fix that does not
move a number is evidence about the measurement**, once you have shown the fix reaches the shape.

Related: [harness-must-resemble-caller](harness-must-resemble-caller.md), [empty-predicate-bench-trap](empty-predicate-bench-trap.md),
[subquery-conjunct-placement](subquery-conjunct-placement.md), `ts-closure-size-is-load-bearing`.

## The table's TOP ratio was an artifact (item 216 ranking, 2026-10-07)

`query: distinct + order by` printed **15.3ms / 36.53x**, the biggest TS ratio in the whole table,
making it the obvious next target. It is not real. The row directly above it, `query: top distinct
values`, is the SAME QUERY plus `LIMIT 10` and printed 7.0ms — and no plan makes the UNLIMITED form
2.2x slower than the limited one, since the limit only adds top-k bookkeeping.

Measured in-process on the bench's own fixture, alternating the two round by round over 9 reps:

|                       |    min | readings     |
| --------------------- | -----: | ------------ |
| `ORDER BY a`          | 6.17ms | 6.17 … 15.99 |
| `ORDER BY a LIMIT 10` | 6.62ms | 6.62 … 13.42 |

**0.93x** — the unlimited one is marginally FASTER, as expected. Both bands run 6.2 to 16.0ms, so
the bench's single 15.3 reading is an ordinary draw from that band, not a property of the query.

**The tell is free and worth looking for first: two bench rows that differ only by a RESTRICTION,
where the more restricted one is faster by more than a little.** That is not a plan, it is sampling.
Same family as the first-in-group position penalty (item 182) and the stops-warming-its-neighbour
effect above.

So the DISTINCT family is ONE number, not a ladder: `count distinct` 5.3, `top distinct values` 7.0,
`distinct + order by` ~6.2, and all seven spellings of it measure within 1.15x (items 187/188 keep
them equalized). That number is ~31-35ns a VERTEX over 200,000 vertices against native's 0.4ms
(~2ns), so native is not scanning per-vertex at all — it reads the property column's dictionary.
Closing it in TS is therefore a dictionary-or-index FEATURE, not a fast path, the same shape of
answer as [drive-the-vertex-side](drive-the-vertex-side.md)'s item 200. Price the per-vertex floor before opening it.

## A probe that disagrees with the standing bench by 50x is WRONG (item 227)

Measuring the serving-side point lookup, my probe read **710us** where `bench:usage` reports the
same query at 13.3us. The probe had indexed `score` but not `name`, so it full-scanned — **the row
where the finding mattered most was the row I had accidentally made expensive.**

**When a probe disagrees with the standing bench by an order of magnitude on the same query, the
probe is wrong until proven otherwise.** Check the fixture's INDEXES first; `bench:usage`'s `(+)`
columns index name AND score, and a probe that creates one of them silently measures a different
question.

## Price a fixed cost at SEVERAL scales before projecting a saving (same item)

`query()` re-parses on every call, and a one-vertex graph showed 9.13us of which 4.54 was parse —
a correct measurement of the FIXED cost, but projecting a saving from it assumes the cost is
scale- and density-independent. Measured with `execute(preparsedAst)` as the floor (what a cache
would leave behind), the saving is:

|               | saving | of total |
| ------------- | -----: | -------: |
| 1 node        | 4.90us |      54% |
| 20k, 1 edge   |   6.55 |      21% |
| 20k, 5 edges  |   7.35 |      23% |
| 200k, 5 edges |     ~0 |    noise |

So the RELATIVE saving collapses with execution cost. But on an INDEXED point lookup — where
`execute` is FLAT at 4.26us because a seek ignores graph size — it inverts: **2.03x at 20k and
3.46x at 200k**, because parse/compile allocate heavily and allocation is slower against a bigger
heap.

**Two lessons:** decompose with the real floor (`full − execute`) rather than projecting from a
small fixture; and pick the shape the workload actually runs (an indexed seek, not a scan) before
concluding a fixed cost does or does not matter.

Cache-maintenance cost, since it is the obvious objection: a `Map.get` on a 74-char query string is
**3.7ns** on a hit, 87.7ns on a miss — 0.08% of the parse it replaces.
