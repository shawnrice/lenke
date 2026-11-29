# Varlen walk residual is string hash

_REFUTED (item 245): the TS var-length walk's per-frame {edge,node} allocation is not the cost (A/B 1.025x, control moved further). The residual ~3x is the TWO string-keyed Map lookups per frame. Also: a live Set iterator over a bucket is UNSAFE because insert/merge interleave._

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Item 239 left ~3x between the TS flat var-length walk and its hand-written floor, with three
suspects: generator suspension per emission, `expandFilteredArr`'s per-frame allocation, and the
subquery pipeline above.

## Refuted: the allocation (item 245)

`expandFilteredArr` runs `expand`'s generator and allocates one `{ edge, node }` object **per
neighbour** into a fresh array; on the directed-single-label no-predicate hop that is a pure copy of
a `Set` the graph already holds. Built the allocation-free version (module-scope `flatFrame` holding
`Edge[]` + a parallel `nodes` array only where the far end differs per edge). **In-process A/B of
both built bundles: 1.025x, overlapping — and the CONTROL the change cannot reach moved 0.928x,
further than any target row.** Retracted. ⚠️ Do not re-attempt.

The arithmetic says so and should have said so first: at **~400 ns a path**, N short-lived nursery
objects at a few ns each cannot be a measurable share.

## Also refuted: the two string hashes per frame (item 246)

Each frame does `graph.edgesFromByLabel.get(v.id)` — hashing the vertex's **string** id — then
`.get(label.name)`. Measured as an upper bound with an object-keyed `WeakMap`, and **separate the
two things a cache bundles**: caching the built array reads 1.145/1.142/**1.216x** but also skips
REBUILDING adjacency for a revisited vertex; caching only the bucket REFERENCE — same allocations,
same generator — reads 1.089/1.029/**1.135x**. So the lookup is 1.09-1.14x and the rebuild-skip a
further ~1.06x.

**⚠️ ALREADY REJECTED by audit item 172**: "an adjacency box … 1.35x for a cross-cutting cache with
invalidation on `addEdge` and `removeEdge`. Bad trade, dropped." My numbers corroborate it on a path
172 did not test; they do not reopen it. **CHECK THE REFUTED LIST BEFORE DESIGNING, not just before
measuring** — a grep of the audit for the data structure's name would have gone straight there and
saved part of two ticks.

**The bigger version awaits a DECISION, not a measurement**: item 197 priced inverting the adjacency
to `Map<type, Map<vertexId, Set<Edge>>>` at **3.2x on the operation flooring the three biggest
remaining rows**, cost spelled out (`incidentEdges` probes T type-maps; every reader changes shape),
pending since item 180. Its closing line: _"Nothing else in the TS query surface is above 5x once
this is accounted for."_ See [ts-edge-insert-is-adjacency](ts-edge-insert-is-adjacency.md), `gremlin-ts-unmeasured`.

## A live Set iterator over an adjacency bucket is UNSAFE

Handing back a live iterator instead of materialising looks free, and `case 'set'` in
`executor/clauses.ts` drains with `toArray` **before** writing, which says it is safe. But
**`insert` and `merge` run as `toArray(map(…))`, so each write happens DURING the drain**,
interleaved with the matcher feeding it — and a JS `Set` iterator observes elements added during
iteration. A live view lets `MATCH (a)-[:R]->{1,3}(b) INSERT (x)-[:R]->(y)` traverse an edge the
insert just created. **Reading one write clause's eagerness does not settle the question; read them
all.**

## And the probe error worth not repeating

The first A/B measured a **scan**: `MATCH (a:P {n: 1})-[:KNOWS]->{1,3}(b)` over 20,000 vertices
with no index on `n` spends its time finding the seed — ~155 paths in 1.2 ms is **7.7 µs a path**,
nonsense for a 400 ns walk. Every row read 0.99-1.02x because the change could not reach a scan.
**A flat result on a probe whose ABSOLUTE number is implausible is a broken probe, not a
refutation** — check the per-unit arithmetic before believing a ratio. The fix was item 239's
shape: a subquery walk per outer row, 200 outer rows, which made the walk 25x the scan-only
control. See [harness-must-resemble-caller](harness-must-resemble-caller.md), [bench-screen-needs-the-ab](bench-screen-needs-the-ab.md).
