# Distinct spelling family

_Five spellings of 'the distinct values of one property' were 9.1x apart; CLOSED by items 187+188 (now within 6%); `bun run spelling` fully clean for the first time_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Measured on 200,000 nodes with 90 distinct values. All of these ask ONE question:

| spelling                                           |   before 187 |           after 187 |
| -------------------------------------------------- | -----------: | ------------------: |
| `RETURN DISTINCT n.age AS a`                       |      11.91ms |                11.3 |
| `RETURN n.age AS a, count(*) AS c`                 |      11.10ms |                 8.3 |
| `LET a = n.age RETURN a, count(*) AS c GROUP BY a` |       8.61ms |                 8.4 |
| **`LET a = n.age RETURN DISTINCT a`**              | **108.17ms** | **14.5 (item 187)** |
| **`LET a = n.age RETURN a GROUP BY a`**            |  **75.41ms** | **13.4 (item 188)** |
| `RETURN n.age AS a GROUP BY n.age`                 |       55.1ms |     12.2 (item 188) |

**Why the `LET` spellings matter:** `GROUP BY` takes a BOUND NAME, not a `RETURN` alias (see
`group-by-vs-order-by-scope`), so a `LET` is the only way ISO lets you name a grouping key —
and a reader who has written one writes the DISTINCT spelling the same way.

**Fixed (item 187, commit 80400d69):** `distinctShape` in
`packages/gql/src/executor/match/hop-projection.ts` refused every three-clause query. It now accepts
`MATCH / LET / RETURN`, requires the projected item to BE the bound name, and evaluates the
`LET`'s compiled expression while taking the output column from the RETURN item. 9.63x on a node
scan, 6.73x with a clause `WHERE`, 2.92x on a hop's far end.

**Also fixed (item 188, commit 94d4e814):** `GROUP BY` with no aggregate whose single projection
item IS the group key is exactly `RETURN DISTINCT <that key>`, so it takes the same walk — 5.32x,
and the `query: group, no aggregate` bench row went 63.5 → 12.2ms (62x behind native → 12x).
THREE conditions are load-bearing there, each a wrong answer if dropped: exactly ONE grouping
element (`GROUP BY a, n.city` repeats `a`), the projected item IS that element
(`RETURN n.city GROUP BY n.a` keeps a representative), and no `HAVING`.

**Guarded by `bun run spelling`**, group `the distinct values of one property` (3 members; the
`count(*)` spelling is excluded because it carries an extra column and the probe compares
answers). Now 1.36 / 1.37 / 1.44ms — within 6%, and the probe reports **0 groups over 2x**, which
it had never done before.

**Traps this family sprung, all found by mutants:** a `LET` may REBIND a pattern variable
(`MATCH (a:P)-[:T]->(f) LET a = f.k` is legal); a `LET` may bind one name TWICE with the LAST
winning (see [passing-suite-is-not-equivalence](passing-suite-is-not-equivalence.md)); a two-key fixture whose keys BOTH vary cannot
see a path that reads only one of them; and — the sharpest — **a test can exercise the right query
and still be held up by the WRONG guard**: `RETURN n.city AS c GROUP BY a` is declined by the
`LET` guard, so it passed while the grouping-element check was mutated away. The two-clause
spelling, with no `LET` to decline on, is what catches it.

**Item 189 extended the same walk to carry ORDER BY** (12.59x: 146.8 → 11.7ms). Sorting a dedup
by its OWN projected value is a sort of the ANSWER — the orders agree because every row of a
group shares the key, so sort-then-dedup keeps the same representative and emits groups in key
order. Declines, each measured: a sort key the projection does NOT carry (it sorts INPUT rows then
dedupes — a different answer); MORE THAN ONE key (the order cannot differ, but a later key is
still evaluated and can RAISE — `ORDER BY a, 1/0` throws, so it is RAISE PARITY not caution); and
SKIP/LIMIT (without ORDER BY the general path is LAZY and `DISTINCT … LIMIT 5` is 0.05ms against
the walk's 13.9ms — taking paging would be a ~280x regression).

**Item 190 did the same for the grouped TALLY** (7.88x on the key, 7.54x on `ORDER BY c DESC` —
the top-categories shape; both the node and hop tally sites). Here EVERY sort key must be an
OUTPUT COLUMN, and that is what makes SEVERAL keys safe where 189 could allow only one: an output
column is already computed, so nothing is left unevaluated and no raise can be swallowed. Refusals:
an expression over a column (`ORDER BY c * 2`), a key the row does not carry, and **two items
sharing one output name** (`RETURN n.k AS x, count(*) AS x` — the row holds one `x`, so a key `x`
is ambiguous; the general path sorts on the KEY where a tally would find the COUNT).

**The UN-GROUPED count's `ORDER BY` decline is LOAD-BEARING for a test oracle:**
`count-shortcut.test.ts` adds `ORDER BY c` to force the general path and compare a shortcut
against it. Making a one-row sort fast would silently destroy that oracle — replace the device
first. A test in `tally-order-by.test.ts` pins the premise.

**Item 191 took the WINDOW onto the sorted walk** (12.01x on `ORDER BY a LIMIT 5`, 11.75x on
`OFFSET`, 5.82x on the GROUP BY form, 3.44x on a hop), reusing the tally's exported `pageGroups`
and `pageIsEmpty`. Applied AFTER the sort; `LIMIT 0` returns `[]` BEFORE walking, because the
general path returns `[]` before projecting and the projection can fault.

**The un-ordered window's refusal is RAISE PARITY, not speed** — which item 189 had recorded as
performance only, and a mutant survived on that gap. A row the LAZY path never reaches cannot
fault, and one the walk reaches can: `… LIMIT 1` returns a row where `… LIMIT 2` raises. With an
`ORDER BY` present the sort must see every row anyway, which is exactly why the walk may take the
window there and not here. **When two paths agree on every value they produce, what separates them
is which rows they EVALUATE.**

**Still open:** `HAVING` on the tally (~7.0x, 57.88 vs 8.32ms — it reads only the count or key
COLUMN, so the output-column argument that made 190's multi-key sort safe applies); and an
un-ordered `OFFSET` (~8.8x, declined on purpose — paging an unspecified order).

**REFUTED, after three items queued it:** not retaining per-group Bindings when nothing reads them
is worth NOTHING — the unconditional-removal UPPER BOUND is 1.11x with every range overlapping. An
array push is amortized O(1) and the Bindings already exist. Price a lever with an ablation build
BEFORE writing its gate.

Related: `gql-perf-fastpaths`, [count-shortcuts-must-seek](count-shortcuts-must-seek.md), `ts-spelling-probe`,
`group-by-vs-order-by-scope`, [in-process-ab-of-two-builds](in-process-ab-of-two-builds.md).
