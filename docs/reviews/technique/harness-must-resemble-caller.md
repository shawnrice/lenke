# Harness must resemble caller

_two measured ways a real cost looks small: profiler self-time understates an ALLOCATION-heavy frame (16% -> 1.59x), and an isolated micro understates a GENERATOR layer in a deep polymorphic pipeline (8ns -> ~40ns)_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Both of these were measured in the lenke TS engine, and each had already caused one wrong
decision before it was understood.

**1. Profiler self-time understates an allocation-heavy frame (audit item 117).**
`tokenizeLine` was 16% of a pg-text decode, which caps a fix at 1.19x. Replacing its
character-by-character `+=` with span slicing delivered **1.59x**. The gap is collection
time for ~12,000,000 short-lived strings, which the profiler attributes elsewhere or not at
all. So: a 16% frame that ALLOCATES is worth attacking; a 16% frame doing arithmetic is not.

**2. An isolated micro understates a generator layer (audit items 114 and 119).**
Item 114 priced collapsing `expand -> outSteps -> edgesMatching` at 8ns a layer, 1.2% of the
row, and REJECTED it. Wrong harness: those generators are monomorphic, two lines long and
alone in the loop, so they inline. In the real pipeline (10 nested layers, megamorphic
`next`) a resume costs **~40ns** — 5x more. Re-measured in situ it is 1.04-1.08x and shipped
in item 119.

**3. A "control" must be checked for not CONTAINING the change (item 120).** An
`OPTIONAL MATCH` probe improved 367 -> 342ms consistently and looked like the change leaking
into a path it must not touch. Its FIRST clause was a plain MATCH, so it took the changed
path like everything else. In the same probe the multi-pattern control was a 200,000 x
200,000 cartesian product that never finished and took a 600s probe down twice. Two bad
controls in one probe.

**4. `generatorResume`'s share is NOT divisible by layer count (item 120).** 42% over 10
layers does not mean 4%/layer: two layers removed bought 4-6% (item 119) and the next two
bought 2-3%, so it is 1-3% and FALLING. The cost sits in the innermost resume chain, so
removing outer frames buys less than the average.

**5. A ratio against a sub-millisecond baseline is not a measurement (item 124).** Ten shapes
were swept for a ts/native ratio that GREW with size. Native was 0.0-0.5ms at 150,000 edges,
so every ratio was `ts / clock resolution` and the "growth" was quantization — the strongest
signal it produced is perfectly linear when measured properly. Compare against a COST MODEL
(item 121's `ns` per `outer x bucket`), using native only to show the model is achievable.

**6. A super-linear EXPONENT is not a super-linear ALGORITHM (item 124).** Three-point scaling
flagged a filtered hop count at exponent 1.90. Profiling found one linear pass whose per-EDGE
cost grows 150 -> 206 -> 246ns: the far endpoint is a random vertex and the heap is outgrowing
cache. That is CLAUDE.md's documented 200k-1M transition. Always profile before believing an
exponent.

**How to apply.** Before trusting a price, ask whether the harness resembles the caller:
is the code monomorphic there but polymorphic in situ? is it alone in the loop or 10 frames
deep? does it allocate? When in doubt, measure in situ with an isolated probe —
one process, min-of-N, interleaved rounds, **and a control shape that the change cannot
affect.** A flat control is what made item 119's 5% credible when the magnitude alone was
under the floor. Related: `pull-alignment-is-load-bearing`,
`ts-closure-size-is-load-bearing`, `optimization-loop-resume`.

**Third form: a micro that PRE-BUILDS its arguments is not measuring an allocating caller**
(item 183). 200,000 `graph.addVertex` calls fed pre-built ids, label arrays and property objects
cost 119.1ms; the same 200,000 inserts inside a real pg-text decode cost 224.9ms — same count,
same shapes, **1.9x apart**, because the decode hands `addVertex` freshly allocated objects. Had
the 119.1ms micro been subtracted from the decode, the codec would have looked like 61% of the
cost instead of 27% and the hunt would have gone to the wrong half.

**The reliable technique instead:** decode into a STUB graph whose `addVertex` does nothing, and
take the DIFFERENCE. That measures the caller's own cost with the callee removed, rather than
measuring the callee in a nicer world.

**And instrumentation has its own floor.** Six `performance.now()` calls per node is ~0.3us
against a 1.5us total: the instrumented split put `addVertex` at ~63% of the insert phase and a
rest-spread at ~5%; uninstrumented the first was 73% of the WHOLE decode and the second measured
0.994x, i.e. nothing.

## An ablation ladder whose rungs do unequal work is not a decomposition (item 216)

Pricing the DISTINCT walk's three per-vertex operations by removing them one at a time came out
NON-ADDITIVE: the rung doing strictly less (`direct`, 63.6ns) measured slower than the rung doing
more (`eval`, 44.3ns). Three defects, all in the harness:

- **The sink was dead code.** Each stripped rung fed a `sink++` that nothing ever read, so the
  optimizer is free to drop it — the "floor" rung may have been measuring an empty loop.
- **The rungs did unequal FINAL work.** Some pushed rows and deduped, some did not, so the
  differences were not the component removed.
- **`LENKE_ABLATE=""` is not an unset variable**, so the row labelled "baseline" was itself an
  ablation. Guard on `=== undefined` and pass the baseline by UNSETTING.

What replaced it, and what to reach for first: **an A/B where both arms produce the CORRECT answer**,
alternated round by round in one process, answers asserted equal before any timing. It prices the
change rather than the components, which is what the decision actually needs. The component split
is a nice-to-have; buy it only with rungs that are observably consumed and otherwise identical.

## Check the harness can RESOLVE the effect — before acting on the number (item 229)

A measurement is only evidence if its harness can resolve the effect being measured, and **that is a
property to check BEFORE acting on the reading, not after it has sent you somewhere.**

Item 229's plan cache read **24% slower** on the one `bench.ts` row that interpolates values into the
query text (so every call misses). I believed it, built a theory (per-miss GC bookkeeping for a weak
entry), and redesigned the feature around it — the redesign then measured 0.88x, still 12% slower.
Only then did I look at the harness. It inserts 4,000 vertices into a FRESH GRAPH PER REP, so the
heap grows underneath the timings:

    parse-only   7.13, 8.00, 11.14, 13.97, 21.02, 24.69, 28.99, 31.25 us
    + plan       8.92, 9.20, 10.80, 11.57, 18.07, 23.63, 27.35, 32.92

A 4.4x spread with the ranges almost entirely overlapping. It cannot resolve 20%, and I had used it
twice before looking. Re-asked on a FIXED graph with varying text — the same all-miss question minus
the growth confound — the effect is 0.97x overlapping, and the design I had replaced is 0.99x, also
overlapping. **The regression never existed and the redesign was unnecessary.**

The cheap check that would have caught it: print the per-rep readings, not the aggregate, and compare
RANGES. A monotonically climbing sequence means something in the fixture is growing, so the row's
own variance swamps anything you are trying to see in it.

This is the same error as item 228's in a different costume. There: _measuring a component is not
measuring the change_ (a 3.7ns `Map.get` instead of the miss path). Here: _a reading from a harness
that cannot resolve the effect is not a measurement_. Both times the error pointed the same way —
toward believing a number because it was convenient to act on.

## Retract a change you cannot measure, even a correct and free one (item 231)

`detectHopProjection`'s predicate gate had exactly the missing argument item 231 fixed at
`detectNodeProjection`, with exactly the same locality proof available. I made the change. Then:

    hop, clause filter on the FAR end, WITH the edit     78.44 ms
    the same, WITHOUT it                                 79.18

Identical. The arithmetic says why, and it was available before I made the edit: **that gate runs
once per VISITED element, so even across a whole 200,000-vertex bucket it is ~2.8 ms against a shape
that costs 79.** Under 4% — below the noise floor of its own harness.

**It was dropped.** Correct, free, and demonstrating nothing is not a reason to ship: it would have
put an unmeasured perf change in the history directly behind a measured one, where the next reader
inherits it as established. The rule that follows: before porting a win to a second site, estimate
what SHARE of that site's cost the mechanism is. A per-element cost inside a shape dominated by
something else is not a target, however identical the code looks.

The retraction also paid for itself — the hop cases written to price it measured something far
bigger: a filter on a hop's START side costs 6.6-7.7x the UNFILTERED hop. See
`gql-perf-fastpaths`.

## Measure a CORRELATED subquery at more than one outer row (item 237)

Both of `bench:usage`'s var-length rows anchor on `u.name = $n` — ONE outer row — and their
subquery is CORRELATED, so every PER-EXECUTION cost is paid exactly once and reads as a rounding
error. The same question at 200 outer rows (`u.score = $s`, 200 matching users):

    no subquery                 17.1us   0.086us a row
    COUNT { one plain hop }    146.0     0.73
    COUNT { ->{1,3} }         1195.9     5.98

**The standing bench understates that cost by 200x**, and both rows in it have the single-row shape.
The depth ladder at 200 rows then separates the intercept from the slope — ~2.7us of per-execution
setup against ~1.2-2.0us per repetition — which a one-row anchor cannot distinguish at all.

So: when a shape runs something PER OUTER ROW, vary the number of outer rows as its own axis. A
selective anchor is the right fixture for measuring the anchor and the wrong one for measuring
anything downstream of it. Related: `gql-perf-fastpaths`.

## A floor that skips the caller's PROTOCOL overstates what the callee can recover (item 239)

Item 238 priced a var-length walk against a hand-written one and found **9.5x**. Item 239 built the
fast path and got **1.64-2.13x**. The floor was not wrong about itself — it was a floor for a
different thing.

The floor was a direct recursive function: no generator, no per-frame array, nothing above it. The
real callee is a GENERATOR that suspends per emission, allocates an edge array per frame
(`expandFilteredArr`), and is consumed through a subquery pipeline. Rewriting the walk removed the
walk's own overhead and left all of that — the ~3x still between them (2.42us a row against 0.82).

**So when writing a floor, ask what of the CALLER's protocol it has quietly dropped.** A floor that
returns an array where the real thing yields, or that is called directly where the real thing is
driven by a pipeline, measures a lower bound on a function that does not exist. It is still useful —
it says an optimisation is POSSIBLE — but the number it gives is not the number available, and
quoting it as the prize sets an expectation the change cannot meet. (I quoted 9.5x to the user and
delivered 1.8x.)

The related sibling lesson from the same item: **a control that MOVES is not a comparison.** The
first "after" numbers were read against a previous item's, measured by a differently-structured
probe, and the tell was the untouched plain-hop control shifting 2.7x. Same probe, both sides, or
nothing.
