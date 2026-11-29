# Native simple close predicate bug

_The SIMPLE closing hop was wrong in THREE places (items 242-244, all FIXED): varlen skipped the per-hop predicate, nested.rs dropped every close, TS tested the close on the raw cursor position. The close arm is where a walker forgets what an ordinary hop does._

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**`SIMPLE`'s closing hop gets its own code path in every walker, and that path forgets what an
ordinary hop does.** Three wrong answers found in two ticks (items 242, 243, 244) — all fixed,
commits `a090196c` and `65ca67c3`. Treat any new close arm as guilty.

## The three

1. **varlen skipped the per-hop predicate** (`exec/varlen.rs`). `varlen_step` returns
   `Skip | Close | Go`; `Go` falls into `varlen_enter`, which is where `per_rep_pred` is applied via
   `rep_pred_ok`. **`Close` never calls it** — it pushes, emits, pops. So a close traversed an edge
   its own `WHERE` forbids. Fixed by gating the `Close` emit on the same `rep_pred_ok`, in both the
   iterative driver and its `#[cfg(test)]` recursive twin.
2. **`exec/nested.rs` dropped every closing repetition** — it had no close concept at all,
   `nested.rs:261` just skipped any already-marked node, and the walk's own start is marked. Fixed
   with `start` + a `simple` flag (separate from `node_unique`, since ACYCLIC must still forbid the
   close — that is the ONLY difference between the two modes) + a `closed` flag that bars every
   further hop. A close mid-unit then matches nothing beyond itself, which is right.
3. **TS tested the close on the RAW cursor position** (`matching.ts`):
   `after.length === 1 && after[0].elem === after[0].unit.elems.length` is true only for a
   SINGLE-LEVEL unit. The right question is `resolve`'s **`completedOuter`**, the
   post-epsilon-closure answer to "did an outer repetition just finish". Resolve LAZILY — `nbr ===
from` is rare and `resolve` allocates.

**A close must also NOT MARK its target.** It bypasses `hopCollides`, emits, then deletes its mark —
so marking an already-marked start makes `marks.add` a no-op and the matching `marks.delete`
**unmark the walk's own start**, admitting a later mid-unit hop onto it. Native pushes/pops a `Vec`
where a duplicate is harmless; TS marks into a `Set` where it is not. Found by a surviving mutant,
pinned by a built fixture (`0->1, 1->0, 1->2, 2->0, 0->3`, where an end of `3` can only mean the
walk passed through `0` twice).

## How to settle one of these without trusting either engine

`((x)-[:R]->(y)){1,2}` and `(((x)-[:R]->(y)){1,2}){1,1}` are **the same question** — one outer
repetition of an inner 1..2-hop group IS a flat 1..2-hop group. TS answered them 11 and 6. An engine
that answers one question two ways is wrong about one of them, whatever the other engine says. Reach
for an equivalence like that before a cross-engine comparison; see [distinct-spelling-family](distinct-spelling-family.md).

## Why it took so long to find: two blind generators

- `iterative_varlen_matches_recursive` A/B'd the two var-length drivers over 60 trials × 4 modes × 3
  dirs × 5 bounds with `per_rep_pred` hardcoded `None` — and a doc comment asserting the fuzzer
  covered the predicate hooks. Mutation named it: **dropping** the gate survived, **inverting** it
  was caught (`is_some_and` on `None` fires).
- The differential fuzzer's group arm generated **no path mode at all** (so every group ran under
  default TRAIL, where there is no close) and **nothing anywhere generated the nested sub-group
  shape**, despite `nested.rs` claiming "the shape the corpus and fuzzer produce". Both added.

**Still open: a trail-budget accounting difference.** Native's `varlen_step` calls ANY `nbr ==
start` in SIMPLE a `Close` and charges a step; TS requires the boundary and charges nothing for a
non-boundary hop onto the start. Budgets differ by the count of those, observable only near
`graph.limits.trail`. Pre-existing. Also open: native refuses an edge property or per-hop `WHERE`
**anywhere** on a subpath group (the one-hop case included, which TS answers) — and `do_hop` already
evaluates `edge_pred_ok`, so the refusal is in the LOWERING, not the walker.

Related: [mutants-find-fixture-blindness](mutants-find-fixture-blindness.md), [passing-suite-is-not-equivalence](passing-suite-is-not-equivalence.md),
`engine-corpus-nested-fuzzer-gap`, [floor-met-by-wrong-queries](floor-met-by-wrong-queries.md).
