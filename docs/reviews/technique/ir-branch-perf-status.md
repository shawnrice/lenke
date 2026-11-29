# Ir branch perf status

_the IR branch measured head-to-head against main — Gremlin 10-290x faster, the GQL count-shortcut ladder re-derived (worst case 2028x -> 11.8x), what is still slower, and where the memory actually went_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**MERGED to main 2026-08-08** (fast-forward, 249 commits, not yet pushed) — the
code-saving experiment failed and the work was kept anyway, on the perf and
capability case below. Read the size section before proposing another
"consolidate to save lines" branch.

Measured 2026-08-07, branch `ir-access-path`/`ir-single-path` vs the pre-merge
`main`, both built release, same fixtures (`gremlin_bench`, `perf_bench`, `mem_probe` are byte-identical between
the two revisions, so the workloads are the same file).

**Gremlin: a rout.** `gremlin_bench` 10-290x faster across every row
(`V().hasLabel(P).count` 1.54ms -> 5.3us; `out(KNOWS).values(name)` 73.7 ->
2.67ms). Whole-binary wall 14.9s -> 0.60s.

**GQL: mixed.** As first measured, twelve shapes faster (`cocite` 367 -> 5.1ms,
`limit_trav` 4.85 -> 0.13, `not_exists` 79 -> 9.8, `order_big` 194 -> 97) but
THIRTEEN slower, two by ~2000x, and `perf_bench` wall 41s -> 163s. Writes are
down 13-15% (`add_edge` 5.31 -> 4.49 M ops/s) and remain so.

Bisect puts every regression on ONE commit: `03a873b8` "delete the
count-shortcut ladder — 1929 lines, 15 fastpaths to 4", which said so at the
time — "Perf is expected to be down until then."

**That re-derivation is DONE (2026-08-08).** `perf_bench` wall 163s -> 32.6s
against main's 41s, so the branch is 21% faster overall than the engine it was
regressing against. 19 shapes beat main, 6 trail it. `examples/exists_probe` is
the harness.

**Counts specifically** (the last pass): 7 beat main — `cocite` 0.01x,
`not_exists` 0.12x, `varlen_all_1_2` 0.17x, `three_hop` 0.17x, `distinct_nbr`
0.32x, `distinct_2hop` 0.47x, `gather_by_node` 0.51x — 2 tie, and 4 trail:
`asym_cnt_fwd`/`bwd` 1.9x and `exists_semi`/`not_exists_hub` 1.55x, all four
inside 0.1ms absolute, plus `count_subq` 1.16x (21ms, uninvestigated).

Seven changes, and the pattern is that NONE of them is a new shape recognizer —
each one is an existing shared primitive being used where it already applied:

- **A selective `EXISTS` sweeps backwards** (413x). `seek::reach_back`, which
  Gremlin already used for `where(__.out('T'))` and GQL had stopped calling.
  Put INSIDE `exists_semi_join_vec` so it serves every EXISTS over a bound
  element column, not one query spelling.
- **A count over bare hops needs no rows** (9.7x). `seek::walk_count`, one call
  replacing four deleted rungs.
- **A comma join off one start is a product** (8.8x).
- **Group by an id with an array index, not a hash** (2.4x) — `group_ids` was
  doing 8M `FxHashMap` inserts to make 1M groups.
- **A grouped count is a DEGREE PRODUCT** (5.7x, 6.8x) — `Σ_m arrivals(m) ·
[edges m→c]`, O(E) not O(walks). Beats main by 1.5x/2.2x.
- **A DISTINCT expansion is a bitmap** (3.9x) and **a DISTINCT walk collapses
  its midpoints** (5.6x) — both "multiplicity is not needed", in `seek`, so
  Gremlin gets them too. `distinct_2hop` ends 2x FASTER than main.

Three more landed after those: **a multi-hop count carries a WEIGHT, not a
frontier** (`seek::weighted_walk_count` — `counts'[w] = Σ_{v→w} counts[v]`, so
depth is linear instead of exponential in degree; 7.6x, and Gremlin's `.count()`
gets it), **`count(*)` over a grouped WITH is the number of GROUPS** (dead-value
elimination guarded by "can this aggregate FAULT" — 8x), and **`count(*)`
filtered by a semi-join counts the MASK** rather than building rows to count
them (7.6x, with `reach_back_from` seeding the sweep from a LIST so it stops
scanning a million slots to find a thousand seeds).

The two remaining sub-millisecond count gaps have measured causes, not missing
shortcuts: the semi-join count is memory bandwidth over a 1M-byte `Vec<bool>`
mask (a bitset would close it, but Gremlin consumes the mask densely so it is a
refactor), and the labelled-endpoint count is 8000 random `vlabels` lookups —
BOTH routes pay it, and an arm that seeds from the smaller label bucket was
written, measured at exactly zero benefit, and reverted (numbers at
`try_walk_count`'s decline). Writes remain 13-15% down and untouched.

**THE big idea, if only one is kept: multiplicity is usually not needed.** A
count, a set, a group total — none of them needs the walk enumerated. Half the
changes are that one insight, at different layers: a weight per vertex instead
of a frontier, a bitmap instead of a materialized dedup, a degree product
instead of a pair enumeration, a mask popcount instead of rows.

**Traps, each of which produced a PLAUSIBLE number rather than a crash** — a
shortcut that builds no rows fails silently:

1. **`walk_count` counts WALKS; a quantified pattern counts TRAILS.** The two
   spellings of a two-hop differ IN THIS ENGINE: `(a)-[:R]->()-[:R]->(c)` is
   walks, `(a)-[:R]->{2,2}(c)` is trails. Over two hops the only reuse is a
   SELF-LOOP, so `trails(2) = walks(2) − self-loops at a seed matching both
hops`; past two it stops being a subtraction. Comma patterns have NO
   relationship-uniqueness between them either (a two-edge fan is 4 rows, not 2) — which is what makes the comma-join product valid.
2. **GROUP BY order is first-seen and pinned.** This blocked the degree product
   for years of comments; the way through is to stop asking the counting pass
   for order — count first (any order), then walk in true enumeration order
   recording first appearances and STOP once you have seen as many groups as the
   count pass found. The bound is what makes it free.
3. **A cost model can put its own fast path out of the test suite's reach.**
   Twice: the backward sweep needs `rows > (|V| + rows) / avg_degree` and the
   dense group table needs 65536 rows — no unit-test graph reaches either, so
   every test would have measured the slow path and passed regardless. Fixed
   with `forcing_backward_semi_join` / `forcing_dense_group_keys`, then verified
   non-vacuous by sabotage (reverse the hop direction; number groups by slot
   instead of first-seen).
4. **`refs_only_endpoint` bottoms out at `Var`/`Prop`/`Lit`**, so every
   COMPARISON reads false. Use `plan::refs_slot` asked NEGATIVELY ("does this
   read anything that is not my slot") to assign predicates to branches.
5. **Sweep the size.** The endpoint tally measured 1.18x at 300k and 0.90x at
   1M. Rewriting it as the degree product made it win at both.

**Memory — the "did we drop streaming" question, answered.** No, and the
premise does not apply: native Gremlin was ALREADY eager before the branch (a
`Vec<Trav>` per step, see `lazy-vs-eager-gremlin`), so there was no streaming
to drop. Replacing traversers with id columns made query-time memory FALL —
`gremlin_bench` peak RSS 305.7MB -> 117.8MB, on a fixture whose storage delta is
only ~5MB.

Storage went UP exactly **+22.9 bytes per EDGE and 0 per vertex** (dead linear:
+91.5 / +183.2 / +367.0 MB at 4M / 8M / 16M edges). Bisected to `e7db853a`
"edges carry MULTIPLE labels, like vertices" — a deliberate capability, not IR
overhead. It also explains `perf_bench`'s whole +184MB peak: 8M edges x 23B.

**Method traps hit here, all of which produced a wrong number first:**

- zsh does NOT word-split unquoted `$args` — `mem_probe $args` silently ran the
  DEFAULT fixture and made a real +4% delta look like 0.0%. Use `${=args}`.
- There is no `/usr/bin/time` on this box; use
  `resource.getrusage(RUSAGE_CHILDREN).ru_maxrss` from a python wrapper.
- Copy benchmark query TEXT, never retype it from the row name — an invented
  `varlen_group` grouped by a unique key instead of `b.city`'s 50 groups and
  reported a 1.3x win on a row that is a 27x loss.
- `git bisect start <bad> <good>` needs the branch SHA as `bad`; run it from a
  worktree whose HEAD is not already `good`.

Related: [engine-size-audit](engine-size-audit.md), `lazy-vs-eager-gremlin`,
`gql-perf-fastpaths`, the unbounded-run resource-limit note (private).

**Final accounting of the experiment, since its own goal was to REMOVE code.**
It did not: +3,339 executable non-test lines, and the wasm ships +14% (raw
2,289,909 -> 2,607,400; brotli 570,364 -> 649,568, so ~79KB more to every
client). `gremlin/exec.rs` alone went 3,128 -> 6,824. `seek.rs` (2,286),
`to_gql.rs` (787) and `pattern.rs` (717) are new. Roughly 4,880 lines were
deleted against 8,219 added.

And the sharing is PARTIAL: `arm_shadow_audit` says 13 of 31 Gremlin column
shapes route through the GQL IR; the other 18 answer off the frontier, and the
measurements say they should. The stream interpreter is still total. So the
honest description is **one shared access path plus a partially migrated Gremlin
front end** — not one IR both languages compile to. Deleting `apply` is still
the only route to a real reduction, and still needs the IR to carry what `Trav`
carries.

What justified keeping it: Gremlin 10-290x, GQL 19 shapes faster / 6 slower
with wall 32.6s vs 41s, query-time memory down ~2.6x, and real capability
(multi-label edges, the vectorized expression layer).
