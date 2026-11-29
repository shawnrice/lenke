# Drive the vertex side

_Iterate VERTICES not edges for a hop walk (items 164/167); and the type-first adjacency index is REFUTED — it regresses get-by-id 1.4-4.8x_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**The repeatable TS win:** a per-EDGE vertex lookup is a ~180ns random-order cache miss. Iterate
VERTICES and read their adjacency instead (audit items 164, 167). Watch the raise-parity and
row-aliasing traps when restructuring a walk.

**The type-first adjacency index is REFUTED (item 200) — do not propose it again without reading
this.** Item 197 priced inverting `Map<vertexId, Map<type, Set>>` to `Map<type, Map<vertexId, Set>>`
at 3.2x and recommended it. That was ONE access pattern at ONE edge-type count. The user's reason
for the current shape — _get by id is frequent_ — is correct and decisive. Measured over T edge
types, 200,000 vertices, degree 5:

|   T | typed `(id,type)`       | get by id, ALL types         |
| --: | ----------------------- | ---------------------------- |
|   1 | type-first 2.19x faster | type-first 1.61x faster      |
|   3 | type-first 2.41x faster | type-first **0.71x — loses** |
|   8 | type-first 2.85x faster | type-first **0.35x**         |
|  20 | type-first 4.11x faster | type-first **0.21x**         |

The crossover is between T=1 and T=3, so **the bench's single `KNOWS` type is the one
configuration where inverting looks free** — and that is where the 3.2x was taken. A people graph
has 5-20 edge types.

**Get-by-id-then-iterate-all-types is the entire algorithms layer**: `label-propagation.ts:102-103`,
`degree.ts:19-20`, `shortest-path.ts:92,98`, plus `shortcuts.ts:1102,1623`;
`algorithms/adjacency.ts` exists to share that shape.

Two alternatives, both priced:

- **Dual spine** (both maps, SHARING the leaf `Set` objects — so no edge or Set is duplicated,
  only one extra map spine): wins both reads, costs **2.0-2.4x on the index build**, which is
  `indexEdgeLabel` = 71% of the biggest bench row. See [ts-edge-insert-is-adjacency](ts-edge-insert-is-adjacency.md).
- **Inline sole-type leaf** (`{t, s}` instead of a one-entry Map, `instanceof Map` to
  discriminate): 1.52x/1.62x at T=1, but 0% of vertices were sole-type at T>=3 on the fixture, so
  it degenerates to an added `instanceof` check (0.88-0.94x). Value depends entirely on the real
  single-type vertex fraction — unknown, so not claimable.

**Why:** the two biggest TS rows (`traverse 1-hop + filter` 33x, `+ start filter` 16x) are already
on the best plan (item 197) and floored by this lookup, so this was the last identified path for
them. Item 200 closes it. Record that as a stopping point, not a to-do.

**How to apply:** don't invert the adjacency. The one surviving direction is an **opt-in** index
the way `native-property-indexes` already works (`createIndex({on, kind, keys})`) — a type-first
spine only for edge types a workload seeks on, vertex-first staying primary. That is a feature with
an API, not an optimization. Also: measure BOTH access patterns and SWEEP T before believing any
adjacency number — see `bench-corpus` on matching the fixture to the claim.

## The floored rows, so a later sweep does not re-derive them (item 215)

Three rows are **12-33x behind native and already on their best plan**, all floored by the same
one-adjacency-lookup-per-vertex that item 200 closed above. Recorded as stopping points:

| row                             | ratio |
| ------------------------------- | ----- |
| `traverse 1-hop + filter`       | 33x   |
| `traverse 1-hop + start filter` | 16x   |
| `query: distinct over a hop`    | 12.2x |

Item 215 went after the third one and found nothing to fix: at 1,000,000 edges it is 332ns a
VERTEX (so the far-driven walk IS firing — 200,000 vertices, not 1,000,000 edges), against 55ns
for a node dedup with no hop. The difference is one lookup. Dropping the `ORDER BY` (311) and the
start label (321) each move it a few percent, which is the shape of a floor rather than a decline.

**How to tell a floored row from a declining one before optimizing it:** divide the time by the
VERTEX count and by the EDGE count, and see which one lands on a known per-unit cost. A row that
is N_vertices x (a lookup you have already priced) has no missing path; a row that is N_edges x
anything is still driving the wrong side.
