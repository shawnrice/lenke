# Product of counts shortcut

_count(_) over INDEPENDENT patterns = product of their counts. DONE BOTH ENGINES (TS item 135 3100x, native item 136 1900x). No cross-pattern vertex/edge uniqueness (measured). Join pulls both sides unconditionally, which is why counting a faulting side is safe*

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Audit item 135, `main` 5fb312c4. `packages/gql/src/executor/shortcuts.ts`:
`productCountOf` + `patternVarsOf`, plus `buildNodeCount` learning to tally a
CONSTRAINED bucket.

**`count(*)` over independent patterns is the product of their counts.** Measured
interleaved: `MATCH (a:P {k:1}), (b:P {k:2}) RETURN count(*)` 2636.96 → 0.81ms
(**3100x**), the `MATCH … MATCH …` spelling 2438.06 → 0.81ms, and the constrained node
count that unblocked them 10.67 → 1.80ms. Both controls flat.

**The semantics question, settled by measurement so it is not re-litigated.** The risk
was a cross-pattern `DIFFERENT EDGES` rule, which would make two edge patterns
|E|²−|E| and a product an overcount. On a 6-vertex / 4-edge fixture, BOTH engines
agreeing: `(a:P),(b:P)` = 36 = 6², three patterns = 216, `()-[:E]->(), ()-[:E]->()` =
16 = 4², **and the same with NAMED edges `[r:E]`/`[s:E]` = 16**. So there is **no
cross-pattern vertex uniqueness and no cross-pattern edge uniqueness** in either
engine — the product is what both already return. Within one pattern is a different
question and was not settled here.

**Three refusals** (each has a test): a SHARED variable is a join, not a product
(`MATCH (a:P {k:1}), (a:P)` is 3, not 9); any clause `WHERE` declines because it can
correlate the patterns; and every pattern must have its own shortcut.

**The factors had no shortcut either** — `buildNodeCount` declined any constrained node
(`!plainNode(start)`), [inline-endpoint-declines-shortcut](inline-endpoint-declines-shortcut.md)'s class one level down. It
now tallies the bucket through `inlineHolds`/`satisfies`. Both spellings are carried
(inline `{k:2}` AND clause `WHERE a.k = 2`), as two closed predicates rather than a
spliced `AND`, so no new `ts-spelling-probe` gap was manufactured.

**CLOSED on the native side too (item 136, `c29a8d3e`).** `try_join_product_count` +
`product_of_counts` in `exec/fastpath.rs`, last in the 28-entry aggregate ladder:
two patterns 76.60 → **0.04ms (1900x)**, a `Filter`-constrained factor 133.03 → 0.05ms.
Both spellings arrive FREE — they optimize to the IDENTICAL plan, unlike TS.
Do NOT add this shape to `bun run bench`: on its 200,000-vertex fixture it is ~10⁹ rows.

**The key native insight: counting a side that can RAISE is safe.** `Plan::Join` runs as
`hash_join(&pull(left)?, &pull(right)?, on)` — **both sides pulled unconditionally, left
first** — so counting each side independently evaluates exactly what the general path
does, in the same order. That turned a narrow non-faulting-leaves-only shortcut into a
general one (the fallback arm materializes ONE side and takes `rows()`). Two things must
NOT be "tidied": no early return on a zero factor (it would skip pulling the right side),
and an error returns `None` so general execution raises the identical error itself.

**`exec/fastpath_fuzz.rs` generated NO `Join` at all** — the module built to guard
aggregate fast paths could not see this one. Extended: a `Z` label on exactly 3 nodes
(ADDITIONAL, so no existing N/M count moves) + `, (z:Z)` on a third of patterns. The
oracle needs no change because `rows_q` carries the same comma pattern and materializes
the cross. **|Z| = 3 on purpose**: a factor of 1 tells a product from nothing.
Teeth verified on the extension ALONE (product→sum and dropped-factor both caught).

**A dead arm found by a surviving mutant**: a `RangeSeek` arm was unreachable, because
`(a:P WHERE a.k > 1)` stays `Filter { Scan }` — only an EQUALITY becomes `IndexSeek`.
Its test had been passing via general execution. Deleted. Item 135's `pathVar` survivor
was the mirror image: there the test missed the code, here the code missed the planner.

**Teeth: 9 mutants, 8 caught.** The zero short-circuit is equivalent. `pathVar` dropped
from `patternVarsOf` SURVIVED until the test was fixed — and it is load-bearing for a
reason worth remembering: `MATCH p = (a:P {k:1}), (p:P {k:2})` RAISES on the general
path, and without that line the product fires and the raise becomes `15`. **Which
queries raise is part of the byte-identity invariant**, so a shortcut that answers
where the general path raises is a divergence. Assert the two spellings AGREE on
raising, not the message — that one is an internal `TypeError` today (pre-existing).

Two new fixture-blindness instances (tenth and eleventh overall): the "path variable
collision" test used `p` and `p2`, two different names, so it tested no collision; and
a correlated control written `WHERE b.k <> a.k` with `a.k` pinned to 1 and `b.k` to 2
is ALWAYS TRUE, so its answer EQUALED the product and a wrongly-firing product was
invisible in the answer column.

Related: `gql-perf-fastpaths`, `ts-spelling-probe`, `order-is-unspecified`.
