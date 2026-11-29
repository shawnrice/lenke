# Orient ignores unindexed predicates

_estimateSeed only sees index seeks and label buckets, so orient reversed away from its own seed pre-filter - 20x, and the inline spelling is still broken_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

`orient` (packages/gql/src/executor/matching.ts) reverses a pattern when `estimateSeed(end) < estimateSeed(start)`. **`estimateSeed` only sees index seeks and label-bucket sizes** — an UNINDEXED predicate contributes nothing. So on the authz shape it compared 20,000 Users against 2,000 Resources, flipped, and demoted item 154's seed pre-filter (which can only gate the side it names) to a post-filter: 200,000 rows materialized to return 10.

Signature to recognise: **adding a filter made the query 13x SLOWER while returning 20,000x fewer rows** (6.77ms/200k rows unfiltered vs 87.87ms/10 rows filtered). The repo's own phrasing: "a filter that makes a query slower is a declined fast path, not the cost of filtering."

**FIXED in item 172** (commit d8ecc4d7) with a three-line guard — don't reverse when `pattern.prefilter` is set. 20.2x on the shape, `read: permission check` in bench:usage 13 → 573 ops/sec (44x). The asymmetry is what justifies it without a selectivity estimate: staying put costs the unfiltered plan's scan at worst; reversing when the predicate IS selective expands the whole far side.

**ALSO FIXED in item 173** (commit 2e98d23a). `estimateSeed` now reports `{ count, indexed }`, and the rule is about **provenance, not magnitude**: a LABEL-BUCKET estimate may not outvote a constrained start; an INDEX SEEK still may (reversing onto a real seek is right — that case runs at 0.12ms and must stay there). Inline anchor 38.44 → 3.53ms (10.9x), inline `WHERE` 17x, `read: permission check (inline anchor)` 17 → 621 ops/sec; the two spellings now differ by 1.05x instead of 34x.

Two things to reuse:

- **Ask the cheap syntactic question first.** Only `pred.props` and `seedHints` can yield a seek (that is all `indexCandidates` reads), so "could this node seek at all?" needs NO graph work. Asking it after the estimates cost 2.00→2.33ms on one shape and 0.11→0.13 on another.
- A `mightSeek` that checked only `props` and not `seedHints` **survived 46 tests** — a far-end clause `WHERE` is lifted into `seedHints`, and orientation changes no answers.

**Method note worth reusing:** orientation is answer-preserving, so no result-based test can catch a wrong orientation — a mutant restoring the exact 20x bug survived 37 tests. `orient` is exported, so the fix was to test the DECISION directly: build a `CPath` by hand and assert which endpoint it starts from, with and without a pre-filter. Items 167/168 hit the same wall (perf-only mutants) and had no such escape; check for an exported decision function before accepting "unguardable".

Related: [drive-the-vertex-side](drive-the-vertex-side.md), `ts-spelling-probe`, [uncorrelated-pattern-rescan](uncorrelated-pattern-rescan.md).

## The end-filtered multi-hop reversal is a WON'T-FIX, not a gap (item 223)

Reversing an end-filtered multi-segment pattern by hand is **48.7x** (3-hop `count(*)`,
`d.age = 61`: 7247.5 → 148.8ms) and **36.8x** on a 2-hop aggregate — the GENERAL path, no shortcut
involved, same answers. The reversed time lands on the start-filtered control (148.8 vs 140.3),
which is the tell that reversing makes an end-filtered question cost what a start-filtered one
costs.

**Do not take it.** `orient` handles multi-segment patterns already, so this is a DECLINED case,
not a missing one — and native declines the same reversal deliberately, with its own measurement in
`orient_declines_an_unlabelled_far_node`: _"b.age > 98 (1% pass) went 1652us → 669us, but
b.age > -1 (100% pass) went 788us → 3805us. Fire only on a provable win; the speculative case needs
a cardinality estimate."_ The 48.7x is the 1%-pass end of that trade. Native fires only when
`seed_fraction_of` proves selectivity from an INDEX, so **byte-identity forbids TS reversing where
native does not** — it is a two-engine planner change.

**The remedy is an index, and it already works both spellings.** With
`createIndex({on:'vertex',kind:'hash',keys:['age']})`: clause 1963.5 → 36.6ms (**53.6x**), inline
1375.1 → 32.8, and the clause-vs-inline gap is 1.12x. A multi-hop pattern filtered at its FAR end
pays the whole expansion unless that property is indexed — a DISCOVERABILITY point for the perf
guidance, not an engine defect. See `discoverability-is-the-bottleneck`.

**A hypothesis of mine that this refuted**, worth keeping because it is the natural wrong guess:
`estimateSeedFrom` reads a node's OWN constraints via `indexCandidates`, so a clause `WHERE` on the
end looks invisible to it. It is not — **`collectHints` lifts seekable conjuncts as seed hints**, so
the clause spelling reaches the seek-and-orient machinery exactly as the inline one does. Check
`collectHints` before concluding a clause predicate is unseen.
