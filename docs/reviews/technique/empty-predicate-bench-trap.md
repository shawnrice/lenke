# Empty predicate bench trap

_Why a cross-engine ratio can be ~10x too big - an always-false predicate measures empty-answer discovery, not traversal_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

A cross-engine bench row whose predicate matches NOTHING measures how fast each engine discovers an EMPTY answer, not the work the row is named for. `packages/native/tools/bench.ts` built every vertex with `age: i % 90` (0..89) and filtered on `age > 500` in two headline rows; both returned `count = 0` for a long time, and item 129 quoted one of them as "the single widest gap in the cross-engine bench".

**Why:** the TS engine's cost was FLAT across selectivity (95.3 / 94.4 / 92.6 / 103.9ms for 0 / 44k / 489k / 989k matches), so the defect was invisible from the TS side — and the row's own comment said so and concluded the empty result was harmless. Native is not flat where the predicate can be decided per start vertex and multiplied by degree: 0.20ms empty vs 4.73ms full. So the START-filter ratio spanned **409x to 22x on the threshold alone** and reported 292x; corrected to `> 45` it is 30.6x. The FAR-filter row survived unchanged (~65x) because native scans the column once either way — so "the fixture is degenerate" was right about one row and wrong about the other. Fixed in item 163 (commit 8c8e614b).

**How to apply:** before quoting any ratio, run the predicate and check the row count is non-zero and non-total. Sweep at least one selective and one full threshold; if the two engines disagree on whether cost tracks selectivity, the ratio is a property of the threshold, not the engines. A row's comment asserting the degenerate case is harmless is not evidence — that exact claim was in the file and was half wrong. `bench-gremlin.ts` was already correct (`gt(44)`), so check each harness separately.

Also: nx prints "Nx detected a flaky task" from its stored HISTORY on PASSING runs, so that banner is not a failure signal — it is most of why `sync-test-flake-is-timing` looked frequent across three items. Related: [harness-must-resemble-caller](harness-must-resemble-caller.md), `order-is-unspecified`.
