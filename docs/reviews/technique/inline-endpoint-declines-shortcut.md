# Inline endpoint declines shortcut

_DONE (item 125): the inline FAR-endpoint constraint is carried into the tally (4.1-5.8x); a START-side one deliberately still declines because it is SEEDABLE and the tally would be slower_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Found in item 124, **FIXED in item 125** (`main` 3af08494). Kept for the plan-choice rule it
established and the oracle/floor lessons.

**The defect.** Three spellings of one question, same 1200-row answer, 20k vertices:

```
MATCH (a:P)-[:E]->(b) WHERE b.k = 2   ->   9.0ms   (becomes the tally's `pred`)
MATCH (a:P)-[:E]->(b {k: 2})          ->  37.0ms   (shortcut DECLINES)
MATCH (a:P)-[:E]->(b:P {k: 2})        ->  32.3ms   (shortcut DECLINES)
```

`plainNode` is `(n.properties?.length ?? 0) === 0 && n.where === undefined`, so an inline
constraint makes `buildOneHopCount` return `null` and the whole query runs the general row
pipeline. This is the bug class CLAUDE.md names (one spelling recognised, an equivalent one
scanned; historically 100-300x).

**The fix — and what NOT to do.** Pass the endpoint's COMPILED `CPredicate` into the tally and
apply it through `satisfies`, which is the general path's own implementation of inline-pattern
semantics, so equivalence holds by construction. Do NOT synthesize an equivalent predicate
AST: that re-derives `structuralEq` and NULL-dropping-on-absent-key, and re-derivation is how
items 112 and 114 shipped wrong answers. `satisfies` is already exported; `compilePredicate`
is not and should be exported rather than inlined (same "second thing to keep in step" reason
as item 122's `reads`).

**SHIPPED (item 125), and the rule that came out of it: only the FAR side is carried.** The
first version carried the START node's constraint too and made it SLOWER — 5.2 -> 6.2ms at
20k, 11.9 -> 17.8 at 40k — because the general path SEEDS from the label bucket and walks
1,200 edges where the tally is a full scan of 60,000. **A start-side constraint is seedable; a
far-side one is not.** That is also why the clause-`WHERE` far spelling was already fast. Do
not "finish the job" by adding the start side without re-deriving that.

Second control lesson: the UN-constrained tally read 10% worse from a per-edge call to a
helper that immediately returned true. Always control the shape that merely SHARES the hot
loop, not just the shape being changed.

**ORACLE ROTATION.** Three rotations in four items (122, 123, 125): each fix absorbs the route
the previous item used as its independent oracle. Re-choose the oracle every time rather than
inheriting it. Current one for count shortcuts: `ORDER BY c`, which the projection guard
declines, plus arithmetic from a known edge list.

**COVERAGE FLOORS ARE PER-SHAPE SHARES.** The differential fuzzer's `hopUntyped` floor fell
from 98-120 to 47-81 purely because the arm gained four shapes. When an arm grows, RE-MEASURE
the floors and say so — do not lower them until the suite goes green.

**The risk that wanted care (settled):** Relaxing `plainNode` also touches the UNFILTERED one-hop path,
the two-hop degree product and `buildNodeCount`. A partial relaxation is exactly how a
shortcut starts answering a shape it should have declined. The oracle is free — the
clause-`WHERE` spelling is independently routed — so the tests are easy; the scope is the gate.

Related: `gql-perf-fastpaths`, [uncorrelated-pattern-rescan](uncorrelated-pattern-rescan.md), [harness-must-resemble-caller](harness-must-resemble-caller.md).
