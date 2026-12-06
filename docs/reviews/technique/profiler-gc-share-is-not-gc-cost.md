# A profiler's GC share is not a GC cost

**Count collections with `--trace-gc` before acting on a sampling profiler's `(garbage collector)` share.**

Item 3339 profiled a GQL grouped `max` (`MATCH (a:Q)-[:E]->(b) RETURN a.k, max(b.n)`, 44 ms at 200,000 vertices) with
the inspector's sampling CPU profiler. It reported `(garbage collector)` at **56.4%**. That pointed at the fold's
vertex-sized `Float64Array`s, nine or more per query, about 1.6 MB each, and suggested a buffer pool.

Two cheap checks refuted it before anything was built:

| Check                                                          | Result                                                                                          |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| allocation in isolation: ten 200k-element arrays per iteration | 0.6 ms (bun and node)                                                                           |
| `node --trace-gc` with the real graph loaded, 10 queries       | ONE incremental mark-compact (about 26 ms, so about 3 ms per query against 44) and no scavenges |

The pool would have saved under 1 ms. It would also have carried a silent-corruption risk: a reused buffer still held by
a caller.

The mechanism is that the profiler's own sampling and session overhead inflate GC attribution in a large heap. Treat a
GC share as a LEAD for a collection count, never as a measurement.

A second instrument gap from the same item: the inspector's SAMPLING HEAP profiler does not count typed-array backing
stores, which are external memory. The fold's buffers were invisible to it: it sampled 4.2 MB per run. To measure
typed-array churn, count collections, or measure the allocation in isolation.

Related: [harness must resemble caller](harness-must-resemble-caller.md) — the opposite error, where profiler self-time
UNDERSTATES an allocation-heavy frame.
