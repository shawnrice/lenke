# Engine size audit

_what was actually deletable on the ir-single-path branch and what only looks deletable — every column arm pays, there is no copy-paste bloat, and the growth is a second execution model_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Done 2026-08-07 after the observation that a branch meant to REDUCE code had added
~10k engine lines on top of two finished languages. Findings, so the same hunt is
not run twice.

**Deleted (real, ~4,900 lines).** `query.rs` was a 1,465-line second GQL subset —
own lexer, parser, planner, aggregator — reachable only from `lnk_query`/
`lnk_query_batch`, whose sole caller was root `benchmarks/rust.ts`. That harness
was not in the workspaces (so `nx run-many -t test` never ran it), not in ci.yml,
and dlopened `liblenke_core.dylib` — a macOS path absent from a Linux checkout. Its
own `report.ts` already recorded the verdict of the question it existed to ask. Both
are gone; `RowSet` (the one live export) moved to `rowset.rs`. Also 12 unreferenced
public items across `constraints.rs`, `seek.rs`, `gremlin/mod.rs`.

**NOT deletable, with numbers — do not go looking again.**

- **Every arm of the Gremlin column path pays.** `arm_audit` (ignored test,
  `gremlin/divergence_tests.rs`) prices all 31 against the stream via a test-only
  `LOWERING_OFF` switch. Worst is 1.9x (`where`/`not`); the rest run 2.1x-353x.
  There is no dead lowering to remove.
- **The pattern planner pays 4-45x** on post-hop-filter shapes (`route_audit`, and
  note it gates `pattern::compile` — gating `match_via_pattern` measures NOTHING,
  which cost one wrong conclusion).
- **No copy-paste bloat**: a near-duplicate scan over all 465 functions >300 chars
  found three similar pairs, all 11-17 line test fixtures.
- **The TS side is clean**: 4 unused exports, all public package API.
- Gremlin's `PageRank`/`ConnectedComponent`/`PeerPressure` steps are thin wrappers
  over `crate::algo::run_with`, not reimplementations.

**So the growth is not fat — it is a second execution model.** Gremlin gained a
planner (`pattern.rs`, translating into GQL's pattern IR rather than writing a
second planner) and a vectorized column path, both ADDITIVE to a stream
interpreter that must stay total because every lowering declines to it.
`gremlin/exec.rs` went 3,129 -> ~6,500 lines and `fn apply` GREW 895 -> 1,078.
The only route to a real deletion is making the IR total so `apply` can go, which
needs the IR to carry what `Trav` carries (path, tags, side effects) — see
`lazy-vs-eager-gremlin` for the related open decision.

**Where the IR migration stops, and why it is a boundary rather than a backlog.**
`elem_terminal` went 234 lines / 11 arms -> 128 / 3. The last three do not fall:
`Order` and `Dedupe` both MIGRATE CORRECTLY and measure 1.63-2.66x SLOWER, and
`Where` has nothing to migrate into (`semi_join_reach` sweeps reachability
BACKWARDS from the frontier; `exists_semi_join_vec` takes a single segment).
`order().by(k)` was migrated and then taken BACK OUT at 2.7x — a translation that
cost lines and latency for nothing, because the arm it shadowed had to stay for
`.count()` regardless.

The principle that predicts this, from `arm_shadow_audit` (13 of 31 arms are
IR-reachable): **when the answer IS the frontier — bare elements, a count,
paging, `fold()`, identity `groupCount()` — the arm reads it directly and GQL's
`Ctx`/`ScanCols`/`eval_vec` setup is pure overhead. Every shape the IR wins on
reads PROPERTIES**, where the vectorized column path amortizes that setup.
`order().by(k)` is a frontier answer wearing a property read. Check a candidate
against this before migrating it.

Deleting the 13 SHADOWED arms and letting declines fall to the stream also does
not work: `decline_cost_audit` puts `groupCount().by('n')` (declining on a
heterogeneous key) at 4.65x the stream, and mixed property types are ordinary in
a schemaless graph. Four audits now answer this family of questions in order —
`arm_audit`, `migration_arm_price_audit`, `arm_shadow_audit`,
`decline_cost_audit` — indexed in `examples/README.md`.

**Method that worked, reusable:** a test-only kill-switch per route, then price
each feature against the engine with it off. Better than a `fold().unfold()` trick,
which cannot price the `fold`/`unfold` arms themselves and changes the result shape.
The negative results are the valuable part — "all 31 arms pay" is what stops the
next person deleting one to save lines.

Related: `lazy-vs-eager-gremlin`, `fuzzer-known-deviations`,
`gql-perf-fastpaths`, `order-is-unspecified`.
