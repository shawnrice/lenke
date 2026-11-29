# Order by subquery alias collision

_FIXED (item 213) — an ORDER BY alias naming a subquery item sorted by nothing; and freePredicateVars does NOT descend into a subquery_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**FIXED in audit item 213.** It was a live CROSS-ENGINE DIVERGENCE, not a TS-only wart:

```
RETURN COUNT { MATCH (m)-[:T]->(c) } AS c ORDER BY c
  ts      [2, 1]   ← unsorted
  native  [1, 2]
```

**The durable lesson, which is bigger than the bug: `freePredicateVars` returns the EMPTY set for
`exists` / `countSubquery` / `valueSubquery` — it does NOT descend into a subquery.** Any guard
written as "check the free variables" is blind to everything inside one. Three comments in items
204, 207 and 208 claimed the opposite and were corrected; the code was right for other reasons, but
the same misreading is what let this bug through.

**Mechanism:** `aliasDefinition` substitutes a sort alias with the expression it names, guarded on no
free name being an OUTPUT name. The guard saw no collision (empty free set), substituted, and the
sort key became the subquery — then `orderNeedsOutput` overlaid the projected output on the binding,
binding `c` to the COUNT VALUE, so the sub-pattern's `(c)` matched a number, counted 0 for every row,
and every key compared equal.

**Fix:** decline substitution for any item containing a subquery (`hasSubquery(item.expr)`). Cost is
item 145's top-k-over-input-bindings for subquery items only.

**Why no fuzzer caught it:** the alias must equal a name the subquery BINDS, and the generators do
not produce colliding names. Worth remembering as a fuzzer gap, not just a fixed bug — the same
blind spot would hide any other alias/inner-name collision.

**Test-design note:** insertion order in that fixture IS descending, so ASC proves sorting happens
and DESC proves the key is read rather than ignored. A `LIMIT 1` case matters too: a wrong sort key
under a window returns the wrong ROW, not merely the wrong order.
