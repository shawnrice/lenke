# Count shortcuts must seek

_A count shortcut that WALKS a bucket must also be able to SEEK, or a filtered count ignores the index the general path uses. Fixed for nodes (149) and one-hop (176); farOnlyHopCount still walks_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**The recurring defect:** a `count(*)` shortcut replaces the general path to avoid building rows,
but the general path SEEDS FROM AN INDEX and the shortcut walks a bucket. So adding an index
changes nothing for the shortcut's shape, and the filtered count is 12-27x slower than every
other spelling of the same question.

**Its signature in `bun run bench:usage`: a row whose indexed and unindexed columns are the same
number** (recorded by item 149, which fixed the NODE tally).

**FIXED for the one-hop walk in item 176** (commit 94a66e63). `startOnlyHopCount` walked
`candidateVertexSource(graph, pa)` summing degrees; it now calls `hopSeek` first, mirroring
`buildNodeCount`'s chooser (narrowest `indexCandidates` candidate, declining a seek WIDER than
the label bucket). Clause spelling 430.9 → 34.4us, inline 405.5 → 24.5us, bench row
`interleaved: write + traversal` **1600 → 43,200 ops/sec indexed (27x)**.

**`farOnlyHopCount` is FIXED too (item 178, commit 8fd50ed6)**: 413.0 → 31.1us clause, 348.1 →
30.9us inline (~13x / ~11.3x). `hopSeek` is **SHARED, not mirrored** — one function called with
either end's node and label — which is the structural answer to this family's repeated failure
(176 wired one of two branches and left the twin at 405us; 177 found a guard that accepted one
end's filter and refused the other's).

**THE FAMILY IS CLOSED** (item 179, commit aba0cfb3 — both ends constrained, ~35x inline / ~59x
clause). Every route that walks a bucket now asks `hopSeek` first, and it is **ONE function, not
five copies** — which is the answer to how this kept recurring:

| item | route               | shape                       |               |
| ---- | ------------------- | --------------------------- | ------------- |
| 149  | `buildNodeCount`    | constrained node count      | —             |
| 176  | `startOnlyHopCount` | start-anchored hop count    | 27x bench row |
| 177  | `filteredHopWalk`   | far-filtered hop PROJECTION | 98x           |
| 178  | `farOnlyHopCount`   | far-anchored hop count      | 13x           |
| 179  | `tallyHopCount`     | both ends constrained       | 35-59x        |

**The tally's guard is NOT the walks' guard, and that distinction is measured.** The two
per-vertex walks read bucket SIZES, so any narrowing seek wins. The TALLY must walk each seeded
vertex's edges, paying an adjacency lookup per vertex, so at degree 2 the trade turns over near
7,000 of 20,000 (seed wins 2.9x at 1,000, LOSES 1.43x at 10,000) → `TALLY_SEEK_MARGIN = 8`.
Unguarded it measured 1946-2076us against the 1383 it replaced. A nested GENERATOR layer
(delegating per vertex) was worth 1.2x of that margin on its own.

**The far PROJECTION was the bigger one, and is FIXED (item 177, commit cf2aec96).** Same family,
98x not 11x: `filteredHopWalk` in `hop-projection.ts` walked the start side while the filter sat
on the far end. `carriedWhere` accepts a clause `WHERE` **only if it reads the FAR variable**, so
that walk took precisely the filters it cannot gate — a far-reading filter can't reject a start
vertex before expanding, and the end it constrains is the seekable one it does NOT drive. A
START-reading filter declines at compile time and reaches the general path's seed, which is why
that spelling was fast all along. Fixed by a RUNTIME decline (`RowsFn` may return `null`; the
call site falls through): 3966 → 38.6us, and 97x between a query and the same query with its
arrow flipped.

**The decline margin is NOT the `hopSeek` rule, and that is measured.** `narrowest < source`
works when choosing between two walks of equal per-element cost; it is wrong when choosing
between a walk that builds NO rows and a path that builds one per match. Fused is FLAT in
selectivity; the general path costs ~1.2us per matched far vertex. Crossover ≈ 3,250 of 20,000
(decline wins 3.6x at 1,000, LOSES 3.1x at 10,000), so `SEEK_MARGIN = 8`. The plain guard
measured a 3.1x regression before the margin went in.

**Three things to reuse:**

- **`buildOneHopCount` has TWO branches** — the clause-`WHERE` one (`pred` set) and the
  inline-only one (`pred === undefined`). Wiring only the first gave the clause spelling a 12.5x
  win and left the inline twin at 405us: the equivalent-spelling bug, introduced while fixing it.
  Any change to one branch needs the other.
- **A bench row's NAME can hide its cost.** `interleaved: write + traversal` reads as an
  interleaving cost; the write contributes nothing (hop alone 427.4us, write+hop 432.2, one write
  then many hops 421.6). Take the row apart before believing its label — and note its cheap
  sibling `write + point read` is cheap only because a point read is cheap.
- **Seeking is answer-preserving, so test the WITNESS, not the rows.** Exporting the decision
  (`hopSeek`) catches a wrong choice; it does NOT catch a call site that never asks. For that,
  wrap `graph.vertexPropertyIndex.equals` and COUNT CALLS during a real query — plus two controls
  (an unanchored count and an unindexed key must both register ZERO hits) so the count means
  "chose to" rather than "touched it". That took the sweep from 2/8 to 10/10.

Related: [mutants-find-fixture-blindness](mutants-find-fixture-blindness.md), [bench-sampling-traps](bench-sampling-traps.md),
[inline-endpoint-declines-shortcut](inline-endpoint-declines-shortcut.md), `gql-perf-fastpaths`, `fuzzers-read-built-dists`.

**It re-fired in item 204 and this note caught it in advance.** A new node-scan projection fast
path (`detectNodeProjection`) was written as a raw label-bucket walk: the UNINDEXED point lookup
got 2x faster and the INDEXED one **50x slower** (`bench:usage` `read: point lookup` ts(+)
80.9k → 1.6k ops/s; `interleaved: write + point read` 49.6k → 1.6k). The signature printed
verbatim — ts(−) 1.2k against ts(+) 1.6k, the two columns collapsed. Fixed by calling the same
shared `hopSeek`, which returns a candidate set only when it is strictly smaller than the label
bucket, so an unindexed graph still walks and pays nothing for asking.

**Seeding then costs a label re-check.** An index hint is a NECESSARY condition, so a seeded set is
a SUPERSET and can contain a same-named vertex of the WRONG LABEL — the bucket walk excludes those
by construction and the seek does not. Omitting it returned wrong ROWS (two existing tests caught
it). Guard the re-check on `seeded !== undefined` so the unindexed walk pays nothing.

**How to apply to any NEW fast path that scans:** before measuring, run `bench:usage` and compare
the ts(−) and ts(+) columns. If they are equal, the path is ignoring the index. An answer test
cannot see this — the mutant "the index seed is never taken" survives a 1301-test suite.

**The rule, stated positively (item 205), after this bit three times in two items:** in this engine
**a filter's SPELLING does not decide its plan — whether its end can SEEK does, and that is a
RUNTIME property of the graph, not a compile-time property of the query.**

**Do NOT "fix" the start-only clause-WHERE decline in `carriedWhere`.** It refuses a clause `WHERE`
that does not read the FAR variable, so `MATCH (u:L)-[:T]->(x) WHERE u.k = $v RETURN x.p` declines
`detectHopProjection`. That looks like a missing path and is a DELIBERATE, measured routing
decision: the start-only filter declines so it reaches the general path's index seed. Item 177
measured the fused walk at 3966µs against the general path's 49.6µs (indexed), and item 205
confirmed it independently — unindexed 51.8ms vs indexed 0.6ms, **89x**. Accepting it in
`carriedWhere` hands the walk the one case the general path answers 89x faster.

**The real opportunity is unindexed-only** (51.8ms where the count walk does 14.6, ~3.9x) and needs
a RUNTIME decline mirroring `filteredHopWalk`'s far-side `cfar` check, plus applying the start
predicate PER START VERTEX before expanding its adjacency (today it runs once per ROW: 60,000 times
over 20,000 starts). The far-side threshold is NOT copyable — written as a plain
"narrower than the source" test it measured a **3.1x regression** on an indexed-but-unselective
filter and needed dividing by 8.

**Also open and bigger:** nothing TWO-SEGMENT has a fast path (97.7ns/scanned vertex vs the 1-hop
count's 25.7). That is all four remaining 60-82x `bench:usage` rows (permission check, 2-hop
recommendation, cycle detection, fan-out spread), the whole cost is the START SCAN, and it has the
same seek-decline requirement — so the two want doing together.

**SETTLED (item 207): SEED, DON'T DECLINE — and the earlier note here is superseded.** This file
previously said "do NOT fix the start-only clause-WHERE decline in `carriedWhere`" because taking
it would hand the walk a case the index answers 89x faster. That was right only while
`hop-projection.ts` never called `hopSeek` — the decline was a workaround for a MISSING SEED. Item
207 added the seed and accepted the start-only filter: 51.8ms → 17.0ms unindexed, indexed unchanged
at 0.6ms. Third instance of the same lesson (176 one-hop count, 206 two-hop count, 207 hop
projection), so:

**The decline exists to protect the index. A path that seeds needs no protection.**

**Two things a seeded walk must then do**, both wrong-answer bugs when missed:

1. **Re-check the label** — a seeded set is a SUPERSET (an index hint is necessary, not
   sufficient), so it can contain a same-named wrong-label vertex. Guard it on
   `seeded !== undefined` so the bucket walk pays nothing.
2. **Gate BEFORE reading adjacency** — the predicate first, the `index.get(id)?.get(type)` second.
   That ordering was 1.85x of item 207's 3.05x: the other way round, 19,999 rejected vertices each
   pay an adjacency lookup. `startOnlyHopCount` has had it right since item 164.

**And a gated walk owes RAISE PARITY** (items 139/142/144/145): the general path evaluates a clause
`WHERE` once per COMPLETE match, so a start yielding no row never has it evaluated. On a fault, ask
whether any far end would have produced a row — **a non-empty bucket is necessary but NOT
sufficient**, since every far end may still fail the far label or far predicate. A degree check is
not enough.

## A "degree product" that resolves an endpoint per edge is not one (item 218)

`side` is the two-hop count family's per-middle degree. Its comment said degree PRODUCT; it ran a
per-edge loop through the `edgesOfTypes` GENERATOR, resolving `edge.to` (~190ns) to test a label —
**even when there was no label**, where `matchesLabel(x, undefined)` is true for every edge it had
just resolved. Three fixes, all "do not resolve what nothing reads":

- no far label ⇒ read a bucket `size` (`bucketSize`);
- a VACUOUS far label collapses to no label, per EXECUTION (`effectiveLabel`);
- the start-filtered walk reads `e.toId` / `e.fromId` rather than resolving the middle VERTEX —
  the middle is wanted only for its label, its id is what the second leg counts from.

248→120ms filtered (2.06x), 639→104ms unfiltered (6.12x, it became an actual product).

**How to tell a path-visiting count from a tally without reading the code: divide the time by the
number of counted PATHS.** A flat ~120-155ns a path across filtered, unfiltered and 3-hop says
every path is visited; the true 1-hop tally reads 0.0ns. Derive the closed form first
(`Σ_b indeg·outdeg`) and check it against the engine's own answer — if it matches, the tally is
sound and the only question is why it is not being used.

**`bucketSize` may NOT sum buckets.** One edge can carry several labels and sit in several type
buckets (hence `edgesOfTypes`'s `seen` set), so it reads a size only where exactly one bucket is in
play. The fixture that catches a first-bucket-only read needs the buckets to hold DIFFERENT edges —
a single edge carrying both labels makes bucket A alone equal the deduped total.

**The win landed where I was not aiming.** `side` has five callers; the biggest movers were the two
correlated `COUNT { }` subquery rows (2.21x, 1.48x) reaching it via `executor.ts`'s degree
shortcut — never touched, never measured until the screen. Grep the helper, not the row.

Open: a predicate on the MIDDLE is 1385ns a path (the ladder refuses it, so it falls to the row
pipeline); three-or-more segments have no tally at all.

## A refusal comment can be accurate about the WRONG shape (item 219, 47.9x)

The two-segment ladder admitted only a START-reading predicate: _"a predicate reading the middle or
the end would have to be applied per expanded edge, which is the row pipeline this exists to
avoid."_ True of the start-driven walk; **false of the degree product, which iterates MIDDLES.** A
middle predicate is the CHEAPEST in the family — gated once per middle — while a start predicate is
the one that costs the product its start factor and forces the walk. The easy case was refused for
the hard case's reason.

`WHERE b.k > 60` 2331.7 → 52.5ms (44.4x); `WHERE b.k = 61` 1922.8 → 12.3 (156x). New bench row
`count 2-hop + mid filter`, 47.9x+ on disjoint three-run ranges.

**When a comment justifies a refusal, check WHICH route it is describing.** This file already
records item 154's version of the same mistake (a restriction outliving its measurement); this is
the variant where the reasoning was never true of the shape being refused.

**All four spellings had to move together.** `WHERE b.k > 60` vs `(b WHERE b.k > 60)` were 1.97x
apart and `WHERE b.k = 61` vs `(b {k: 61})` 3.99x apart, answering identically — two live
equivalent-spelling gaps found by measuring every spelling BEFORE building anything. Clause and
inline now land in one `midPreds` list through `inlineHolds` → `satisfies`, so they agree by
construction. Residual: the equality pair is 1.58x, a property-equality predicate being cheaper to
evaluate than a comparison.

**Relaxing a guard that protected a shortcut: make the carrier a REQUIRED parameter.** Carrying an
inline middle meant dropping `plainNode(s1.node)` from `buildTwoHopCount`, and a path reaching the
relaxed guard without carrying the constraint is a wrong COUNT. A required `midPreds` makes
"forgot to pass it" a type error; the single caller computes it from the node itself. The END keeps
its guard — the product reaches it only as a degree, so a constraint there has no once-per-element
place to go.

Open: the END-filtered 2-hop (2413.9ms) is now the corpus's worst shape. Formula exists
(`Σ_b indeg(b) · |out-edges whose target passes p|`) but its second factor is per-EDGE evaluation,
a different cost class — measure it, do not assume this item's reasoning carries.

## Write the question BACKWARDS before building a plan for it (item 220, 19.5x)

Item 219 left the END-filtered two-hop with a formula attached
(`Σ_b indeg(b) · |out-edges whose target passes p|`, a per-edge evaluation). It was not needed.
Counting `a-[r1]->b-[r2]->c` counts the same (edge, edge) pairs as `c<-[r2]-b<-[r1]-a`, so the
end-filtered question IS the start-filtered one written backwards, and that already had a walk:

    (a)-[:T]->(b)-[:T]->(c) WHERE c.age > 60   2363.5ms
    (c)<-[:T]-(b)<-[:T]-(a) WHERE c.age > 60    118.1      20.0x
    selective (= 61)                           2011.8 / 9.5   211.8x

**The engine already had the fast answer; only the planner could not see the two readings were one
question.** So before pricing a new path for a count, write the pattern from the other end and TIME
IT — a 20x gap there means the work is a planner rewrite (`reversedTwoHop`: flip both legs'
directions, swap which node is the start), not a new walk. The three two-segment positions are now
all answered; the ladder stops at two segments, which is the next obvious gap.

`cend` had to be plumbed through for the reversed seek: `cfar` is `segments[0].node`, the MIDDLE
when there are two segments, NOT the end. Item 178's lesson, one position over.

**A symmetric fixture cannot test a direction flip.** A mis-flipped leg returns a number, and when
in-degree equals out-degree it returns the RIGHT number. Give the middle unequal in/out degrees,
exercise all four direction combinations, and assert the four answers DIFFER so that agreeing with
the general path means something.

**Two mutants that looked defensive and were not the same:**

- "reversed pattern starts from the MIDDLE" survived twice. NAMED nodes make it collide on a
  variable and decline; plain ANONYMOUS nodes make it genuinely equivalent, because only the start
  node's LABEL differs. The distinguishing input is an anonymous middle carrying a DIFFERENT label
  from the end.
- "end-plus-other constraint falls through instead of declining" was a REAL bug I had assumed was
  defensive. An INLINE start constraint plus a CLAUSE end predicate is a combination the `AND`
  spelling cannot produce (`WHERE a.x AND c.y` reads two variables and declines earlier); it passes
  both `plainNode` checks and silently DROPS the end predicate. **When reasoning that a guard is
  redundant, enumerate how each constraint can be SPELLED — inline and clause reach different
  guards.**

A complexity-gate extraction (`twoSegmentCount`) moved every mutation anchor; the re-run reported
ten `NOT APPLIED` and no teeth, which is what a stale anchor looks like. Always re-run the sweep
after a refactor, not before it.

## The interior of an N-hop count (item 221, 26.9x off a 13-SECOND shape)

The ladder stopped at two segments, so an unfiltered three-hop count fell to the row pipeline:
**13.2 seconds**, 529ns a counted path against the two-segment tally's 21. The generalisation is
one sentence: the two-segment product iterates the middle VERTEX; one position along **the interior
is an EDGE**, so

    paths a→b→c→d = Σ over middle edges (b → c) of indeg(b) · outdeg(c)

13226 → 431ms, and 529 → **17ns a path**, the two-segment tally's own rate — the sign the shape now
pays per interior edge, not per path. For N segments the interior is an (N-2)-hop path, so each
extra segment is another loop level (4+ segments still unhandled).

Implementation notes worth keeping: drive from the `b` VERTEX, not a global edge list — **there is
no global edge-by-type index, only per-vertex adjacency**. Hoist `indeg(b)` out of the inner loop
(one lookup per vertex plus one per middle edge, not two per edge) and let a zero there prune the
loop.

**A two-rep probe cannot screen a shape whose own distribution spans 136–243ms.** Two declining
rows looked 1.19x and 1.43x slower; nine alternating reps in-process said **0.99x**, both sides
carrying the same long tail. That would have been the closure-size memory's fifth occurrence and
was not one.

**Two mutant survivors, one shape of blindness: two things that should differ happening to
coincide.** Every leg used type `:T`, so the first and third leg's type sets were interchangeable;
and every node label was SIMPLE, so `candidateVertexSource` already seeded the bucket and the
per-vertex `matchesLabel` re-check only matters for a label EXPRESSION (`:Q|R`, `:!Q`, `:Q&R` —
test that a label and its negation PARTITION the count, both halves non-zero).

**Test labels and edge types must be obvious non-words.** `All`, `IN` and `OUT` are all reserved;
three parse failures in one session that each read like an engine bug. Use `Univ`, `LEGA`, `LEGM`.
