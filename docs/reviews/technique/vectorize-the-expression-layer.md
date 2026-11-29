# Vectorize the expression layer

_eval_vec covered 13 of 32 CExpr variants; the missing arms were 2.7-8.0x each, and enumerating them is the repeatable method_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

> **⚠️ STALE (checked 2026-10-08): `eval_vec` NO LONGER EXISTS in the engine.** `grep -rn eval_vec
crates/lenke-engine/src/` finds nothing; the only hits are `examples/README.md` and
> `examples/support/storage.rs`. Like `query-parallelization-and-simd`, this entry describes the
> DELETED `lenke-core` era. The 2.7-8.0x missing-arm figures are not a live target — do not
> reach for them without re-deriving against today's `exec`.

Found 2026-08-07 while testing whether Gremlin's terminals could be served by
GQL's `CProjection`. The consolidation itself was refuted (below), but the
investigation opened the richest optimization seam on the branch.

**`eval_vec` (in `gql/eval.rs`) is GQL's vectorized expression evaluator, with a
per-row fallback `gen(e)` -> `scalar_col`.** It covered 13 of 32 `CExpr` variants;
the other 19 silently ran the scalar VM once per row. Nothing flagged it — the
fallback is correct, just slow. Arms added, each measured over 50k vertices:

- `PropertyExists` — a bitset read: **2.7-7.8x**
- `Param` — constant, broadcast instead of re-read per row: **3.8-8.0x**
- `IsLabeled` — label walk without the VM/boxing wrapper: **2.7-5.6x**
- `PropField` — 1.4x only; the cost is `field_at` navigating the record, and the
  FILTER form did not move at all (a dotted key in a WHERE goes elsewhere)

**Still unvectorized, PRICED so the next one is chosen not guessed** (see
`what_the_unvectorized_expressions_cost`): `In` 0.70ms, `IsTyped` 1.16, `Case`
2.24, `Concat` 3.99, `List` 4.40, against ~0.12ms for a vectorized count.
`Concat`/`List`/`Case` allocate per row by construction, so an arm buys dispatch
only. The subquery forms (`Exists`, `CountSubquery`, `ValueSubquery`, `LetIn`)
are genuinely per-row.

**Method, reusable:** enumerate the enum's variants against the arms of whatever
dispatches on it. `PROPERTY_EXISTS` was found by accident; the other three came
from the list.

**The Gremlin side of the same seam:** `select('x').by('k')` and
`select(all,'x')` were declining to the stream at **23x and 24x**. A `by('k')` is
a property read off the tag's column (the read `project()` already makes), and
`Pop::All` is a one-entry list because the pattern planner compiles only linear
prefixes with no `repeat` — guarded on tag names being distinct.

**Why the tail consolidation was refuted, with numbers.** Gremlin's `values(k)`
drops an ABSENT key and keeps a stored null; as a projection that is
`RETURN k, PROPERTY_EXISTS(elem, k)`, which reads the column TWICE and costs 3.6x.
The mask that `Col::from_property` already returns is the right mechanism — it
SURVIVES `project_frame_cols`, and a single-item projection reading it is at
parity (0.049ms vs 0.043). **Presence is a property of the read, not a separate
expression.** So the two engines share the COLUMN primitives profitably and the
expression layer above them is not free for simple projections. `Col::valid_mask`
carries this note.

Related: [engine-size-audit](engine-size-audit.md), `gql-perf-fastpaths`, `query-parallelization-and-simd`.
