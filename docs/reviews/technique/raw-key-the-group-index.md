# Raw key the group index

_A tally keyed groups by valueKey STRING: 200k strings to find 90 slots, 40ns of a 50ns/vertex walk. A raw-keyed Map is exactly valueKey's equivalence for primitives (SameValueZero) — 3.0x_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Four of the top five TS-vs-native query gaps share ONE floor: walk a label bucket, read one
property per vertex, tally or dedupe. All land at ~50ns a vertex (200,000 vertices → 9-12ms)
where native is 2-5ns.

**The property read is NOT the cost** — that hypothesis was refuted. `v.properties` caches its box
at `addVertex`, so there is no cold `Map.get` per vertex:

|                                  | ns/vertex |
| -------------------------------- | --------: |
| iterate the bucket               |       1.6 |
| + read `.properties.age`         |  **10.3** |
| + tally, STRING key (`valueKey`) |  **50.7** |
| + tally, RAW key, slot mutated   |  **12.5** |

**The string key is 40 of the 50ns.** Fixed for the tally in item 192 (commit d621e312): 2.99x on
90 numeric groups, 2.66x on 3 string groups, and the bench rows `query: group + aggregate`
9.0 → 3.6ms and `query: top groups by count` 9.1 → 3.8ms.

**Why a raw-keyed `Map` is safe, checked against 11 pairs not argued:** `Map` uses SameValueZero,
which gives EXACTLY the two equivalences `valueKey` documents — `-0` and `0` are one key, and
`NaN` equals itself — while keeping types distinct (`1`, `'1'`, `true` are three keys).

**Two maps, not one.** Non-primitives (lists, records, temporals, elements) are not raw-keyable —
two equal lists are different objects — so they keep `valueKey` in a SECOND map. Mixing the
schemes in one map COLLIDES: a raw string `'n1'` and `valueKey(1)` are the same string. First-seen
group order comes from a **shared slot array**, not from either map's insertion order — and the
order tests must INTERLEAVE primitive and object keys, or a "primitives then objects" mutant
survives.

**Where it does NOT pay, measured:** 200,000 DISTINCT groups is 1.28x with ranges overlapping (the
map really inserts 200k entries, so the string is a smaller share), and a HOP tally is 1.13x
overlapping (the edge walk dominates). **The win is largest when the groups are FEW**, which is
what a grouped count usually is.

**DONE for the dedup walk too (item 193, commit dc08e41e)** via a sibling `valueSet` whose `add`
answers true for a NEW value: 1.84-3.08x on the walk, 1.31x at 200k distinct (the dropped
`[...seen.values()]` copy), 1.27x over a hop. Bench rows `query: group, no aggregate` 12.6 → 5.1,
`query: top distinct values` 12.1 → 5.4, `query: distinct + order by` 11.8 → 5.1.

**Sites priced and NOT taken, with the diagnosis** so the next look does not restart from the
pattern: `count(DISTINCT n.age)` is 65.88ms but a plain scan+project of the same rows is ~49ms, so
the dedup is a minor share; the reach dedup is 363.71ms and keying is NOT it —
`count(DISTINCT b)` (an element, `'@'+id` string concat) and `count(DISTINCT b.age)` (a raw-keyable
number) read 363.71 and 358.10ms, so if keying dominated they would differ. The general grouping
`Map<string, Binding[]>` still builds a key per row (item 186 removed its `JSON.stringify`, the
`valueKey` remains) and is a different container.

Keep `valueKey` as the engine's ONE canonical keyer even where `JSON.stringify` happens to agree
(tested on 10 storable pairs, it did): a second keyer that merely agrees is a byte-identity hazard
for a value nobody tested — temporals were reasoned about, not measured.

Related: [distinct-spelling-family](distinct-spelling-family.md), `gql-perf-fastpaths`, [drive-the-vertex-side](drive-the-vertex-side.md),
[harness-must-resemble-caller](harness-must-resemble-caller.md), [in-process-ab-of-two-builds](in-process-ab-of-two-builds.md).
