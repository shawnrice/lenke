# Subpath group edge predicates

_Per-hop edge predicates on a subpath group: native refused them (items 248, now shipped) and TS silently DROPPED them inside a nested sub-unit (249). The key fact: a group's per-rep WHERE binds edge p at mini-scope slot 2p+1, so a per-hop predicate IS a per-rep conjunct._

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

`((x)-[e:R WHERE e.w > 2]->(y)){1,n}` — an edge predicate on a subpath-group hop. Both engines were
wrong about it in opposite directions, shipped together.

## The fact that makes it easy (item 248)

**A group's per-repetition `WHERE` binds node position `p` at mini-scope slot `2p` and edge position
`p` at `2p + 1`.** So **hop `p`'s predicate IS a per-repetition conjunct at slot `2p + 1`** — the
group needs no new evaluation machinery, just the lowering. `GElem::Hop` already carried
`edge_pred`, `nested.rs`' `do_hop` already evaluated it, `parse_nested_group` already built it; only
`parse_subpath_group` refused (`E_NOT_IMPLEMENTED: edge properties / a per-hop WHERE on a subpath
group`). Fixed by `edge_pred_at(rel, slot)` — **parameterise the slot, don't rewrite slots after**,
which is what keeps a multi-hop unit correct without an expression walker. 300 of 300 cross-engine
queries refused before, 300 of 300 agree after.

⚠️ The `{m,m}` inner-quantifier branch still refuses, deliberately: it rewrites `edge_vars` so one
parsed edge var stands for all `m` hops, making the slot ambiguous. `((x)-[e:R WHERE …]->{2,2}(y))`
routes to the NESTED parser instead and works.

## TS dropped it inside a nested sub-unit (item 249)

`compileSubpathUnit` **LIFTS** a plain hop's inline `WHERE` to the unit predicate — necessary,
because `-[e:R WHERE e.w > x.n]->` reads `x`, bound only at rep completion. But the matcher asks
`unit.where !== undefined` of the unit it was **handed**, i.e. the OUTERMOST one, so a predicate
lifted inside a nested sub-unit is compiled, attached and never read. `(((x)-[e WHERE …]->(y)){1,1})
{1,2}` returned its own UNFILTERED answer.

Fix: an **edge-only** predicate needs no lifting, so it stays on the hop where `expandFilteredArr`
applies it. "Edge-only" is an **ALLOWLIST**, never `freePredicateVars` — that does not descend into
a subquery ([order-by-subquery-alias-collision](order-by-subquery-alias-collision.md)) and would call `EXISTS { … }` edge-only. The test
that discriminates is the one asserting a CROSS-VARIABLE predicate is still lifted.

## FIXED (items 252/253): the inner subpath's OWN WHERE

`(((x)-[e:E]->(y) WHERE x.n <> 1){1,1}){1,2}` — TS returned 5 (that shape's UNFILTERED count) and
native REFUSED to parse it. **Right answer 2**, pinned by equivalence against the flat `{1,2}`.

- **Native**: `GUnit` gained `per_rep` (only 2 construction sites); the parser captures the inner
  group's `WHERE` and lowers it against the inner mini-scope (rep source 0, hop `p`'s edge `2p+1`,
  target `2p+2`); `nested.rs` evaluates it at inner-rep completion in `sub_walk`, gating BEFORE the
  recursion. `sub_rep` already tags hops `[(orep, es), (irep, ihop+1)]`, so the rep's steps are
  addressable. Typed columns directly, not `bind_nested` — an inner rep's bindings are all scalars.
- **TS**: `resolve` takes a `gate(unit, rep, depth, treePath)` consulted where its epsilon closure
  pops a cursor at inner completion; **both** the `close` and the `again` continuation are gated.
  It must live inside the closure because `resolve` merges all branches into one `moves`/`emit`.
  **`bindUnit` already took the right parameters** — `unitWherePasses` became a wrapper over
  `unitWherePassesAt(…, treePath, keyStart)`, and an inner unit at depth `d` is `(treePath, d+1)`.

**⚠️ THE TRAP I FELL INTO: there are TWO `resolve` CALL SITES.** The SIMPLE close path computes its
own `resolve(after)` and that result is REUSED as `resolved`, so passing the gate to the second call
only let a closing repetition skip the predicate (TS 11 vs native 9). I had verified both
_continuations_ were gated and missed the second _call site_. **The fuzzer arm added in the same
change caught it on its first run** — which is the argument for landing coverage WITH a fix, not
after.

Emission order survived: the gate only ever REMOVES a work item, and item 239's 486-assertion
element-by-element differential passes.

## Two process lessons

- **`perRep`'s detector was inflated THREE times, and that is a pattern not bad luck.** It reads
  "contains the group opener AND contains `WHERE`", so **every new predicate POSITION borrows it
  until told not to**: item 248's per-hop spellings (a `WHERE` inside the edge brackets) took it
  352-422 → 486-527, and item 252's inner `WHERE` took it to 494-543 because `((x)` is a SUBSTRING
  of the nested `(((x)`. There are now three positions — inside the brackets, after the inner body,
  after the outer body — reaching three different code paths per engine, and each needs its OWN
  counter (`groupHopPred`, `innerWhere`). A counter that RISES when a spelling is added is as
  suspicious as one that falls. See [floor-met-by-wrong-queries](floor-met-by-wrong-queries.md).
- **For a mutant that is a straight REVERT, save the FIXED copy too, before the first run** — there
  the pristine IS the mutant, so the restore step has nothing to restore. Cost me the change once.

See [native-simple-close-predicate-bug](native-simple-close-predicate-bug.md) for the sibling family, [mutants-find-fixture-blindness](mutants-find-fixture-blindness.md).
