//! Variable-length patterns — `-[:K]->{m,n}`, `ANY SHORTEST`, and the quantified-path family.
//!
//! `var_length` is the general entry; `var_length_count` is the counting one. Both drive a DFS
//! (`varlen_dfs`/`varlen_walk`) through a `VarlenEmit` sink, so counting, collecting, distinct-
//! endpoint and streaming-JSON consumers share one traversal.
//!
//! PATH MODE is the thing to keep straight: `parsePathMode` returns `trail` with no mode keyword,
//! so `-[:K]->{3}` is a TRAIL and that is the DEFAULT spelling. A trail forbids edge reuse, which
//! is not a function of the current level — so the level recurrence in [`super::fastpath`] counts
//! WALKS and only corrects to a trail at depth 3. Anything deeper comes through here.
//!
//! `StepBudget`/`guard_path_growth` are the resource bounds. Since item 3717 (owner ruling Q9) they
//! are two knobs: `limits.trail_hops`, a per-source hop budget (the stall guard), and
//! `limits.trail_rows`, a per-expansion materialized-row cap (the OOM guard). Before, one
//! `limits.trail` drove both.

use super::nested::*;
use super::render::*;
use super::*;
use crate::batch::{Batch, Col};
use crate::ir::{Expr, Plan};
use crate::store::Store;
use crate::value::Value;

/// A quantified hop: for each input row, enumerate every path of length in
/// `min..=max` from the node in `from`, and emit one output row per path with the
/// reached endpoint appended as a new slot. `min == 0` emits the source itself.
///
/// `mode` chooses the semantics and nothing else does (see [`PathMode`]): `Trail`
/// forbids reusing an edge, `Walk` allows anything, `Simple`/`Acyclic` forbid
/// reusing a node (Simple permits the closing `start == end`). They diverge on a
/// cycle/self-loop — pinned by the tests — and are never conflated with a chain
/// of separate fixed `Expand`s (which is always a walk).
#[allow(clippy::too_many_arguments)]
pub(super) fn var_length(
    batch: &Batch,
    store: &Store,
    from: usize,
    dir: Dir,
    edge_label: &[String],
    min: u32,
    max: u32,
    mode: PathMode,
    // A quantified subpath group binds inner variables as GROUP lists (RepeatGroup);
    // each `(pos, _slot)` appends one list column (source/edge/target per rep) after
    // the endpoint. Empty = a plain var-length hop (endpoint only).
    group_binds: &[(crate::ir::GroupPos, usize)],
    // A per-repetition `WHERE` (RepeatGroup) over the rep's SCALAR variables at fixed
    // mini-scope slots (source=0, edge=1, target=2); a hop failing it is pruned.
    per_rep_pred: Option<&Expr>,
    // Hops per repetition unit: an endpoint is emitted only at a rep boundary
    // (`len % k == 0`). 1 for a plain hop or a single-hop group.
    k: u32,
    // Gremlin `until(pred)`: emit an endpoint ONLY when `pred` holds (evaluated over a
    // one-row mini-batch whose endpoint slot carries the landed node) and PRUNE that
    // branch on a match. `min` decides the earliest depth checked (0 pre-form, 1 post).
    until_stop: Option<&Expr>,
    // Gremlin `repeat(<hop>.<filter>)` body filter: a predicate on each hop TARGET
    // (`len > 0`); a target that fails it is pruned (no emit, no descent).
    body_filter: Option<&Expr>,
    // Gremlin `both()` self-loop doubling — a self-loop is walked twice (see the
    // `double_loops` field on Plan::VarLength).
    double_loops: bool,
    // `CountOnly` records each emitted path's SIZE instead of copying its elements out of
    // the walk stacks. Unlike the shortest-path BFS the chain cannot be skipped here — the
    // DFS's `node_stack`/`edge_stack` ARE the traversal state — so this saves the copy, not
    // the walk. Measured 58,891us -> 22,662us at 599,998 rows.
    path_need: crate::ir::PathNeed,
) -> Result<Batch, String> {
    // Anti-runaway budget: a per-path (WALK) `repeat`/var-length expansion fans out as
    // degree^depth, so on a dense graph it materializes billions of rows and OOM-kills
    // the host. Cap the total emitted rows at `limits.trail_rows` (the OOM guard; the per-source
    // hop budget is `StepBudget`'s `trail_hops`); the DFS stops descending once past it and we
    // return a loud `E_RESOURCE_EXHAUSTED` rather than a truncated result.
    let budget = store.limits().trail_rows;
    let empty = || {
        let mut slots: Vec<Col> = batch.slots.iter().map(|_| Col::Nodes(vec![])).collect();
        slots.push(Col::Nodes(vec![]));
        for _ in group_binds {
            slots.push(Col::Gen(vec![]));
        }
        Batch::of(slots)
    };
    // An unknown edge type matches NO edge, but a `*`/`{0,…}` still emits each source
    // at zero reps (endpoint = source, group lists empty). A never-matching set (NOT
    // the empty "any" set) lets the DFS traverse nothing yet still emit those.
    let want = match want_etypes(store, edge_label) {
        Ok(w) => w,
        Err(()) => vec![u32::MAX],
    };
    // The walk appends its endpoint at the first free slot; an `until(pred)` mini-batch
    // places the landed node there so a pred like `hasLabel(endpoint)` resolves.
    let endpoint_slot = batch.slots.len();
    let Col::Nodes(src) = batch.slot(from) else {
        return Ok(empty());
    };

    // A named path over the pattern (`MATCH p = (a)-[:R]->{1,3}(b)`) needs the
    // per-row node/edge chain so path_length(p)/nodes(p)/edges(p) resolve; the
    // input carries a lineage exactly when the plan reads the path.
    let track = batch.lineage.is_some();
    // Materialize each emitted path into keep/ends (+ lineage / group columns).
    let mut sink = CollectEmit {
        keep: Vec::new(),
        ends: Vec::new(),
        bufs: PathBufs::new(),
        group_cols: vec![Vec::new(); group_binds.len()],
        batch: if track { Some(batch) } else { None },
        group_binds,
        k,
        budget,
        steps: StepBudget::new(store),
        count_only: matches!(path_need, crate::ir::PathNeed::CountOnly),
    };
    run_varlen(
        src,
        store,
        &want,
        min,
        max,
        dir,
        mode,
        per_rep_pred,
        k,
        until_stop.map(|p| (p, endpoint_slot)),
        body_filter.map(|p| (p, endpoint_slot)),
        double_loops,
        &mut sink,
    );

    // Two guards, two quantities, and they answer different questions. The per-source HOP
    // budget mirrors the TS matcher exactly (see `VarlenEmit::note_step`), so the two engines
    // agree on which queries raise. The emitted-ROW cap is native's own memory protection and
    // has no TS twin; it can only make native stricter, which it already was.
    if sink.steps.exhausted() {
        return Err(format!(
            "E_RESOURCE_EXHAUSTED: variable-length traversal exceeded the trail limit of \
             {} hops from a single source; add a tighter bound/`LIMIT`, make the \
             pattern more selective, or raise the limit (limits.trailHops)",
            store.limits().trail_hops
        ));
    }
    if sink.keep.len() as u64 > budget {
        return Err(format!(
            "E_RESOURCE_EXHAUSTED: variable-length traversal exceeded the trail limit of \
             {budget} rows; add a tighter bound/`LIMIT`, dedup the frontier, or raise the \
             limit (limits.trailRows)"
        ));
    }
    let CollectEmit {
        keep,
        ends,
        bufs,
        group_cols,
        ..
    } = sink;

    let mut slots: Vec<Col> = batch.slots.iter().map(|c| c.gather(&keep)).collect();
    slots.push(Col::Nodes(ends));
    for col in group_cols {
        slots.push(Col::Gen(col));
    }
    let mut out = Batch::of(slots);
    if track {
        let rows_plus1 = bufs.offsets.len();
        out.lineage = Some(Lineage {
            values: bufs.values,
            offsets: bufs.offsets,
            edges: bufs.edges,
            edge_offsets: bufs.edge_offsets,
            steps: Vec::new(),
            step_tag: Vec::new(),
            step_off: vec![0; rows_plus1],
            elem_counts: bufs.elem_counts,
        });
    }
    Ok(out)
}

/// Materialize the group-variable lists for ONE emitted repetition-path and push
/// each into its column. `node_stack` = `[source, …, endpoint]` (len `reps*k + 1`),
/// `edge_stack` the flat edges (len `reps*k`); `k` is the unit hop count. The
/// variable at `NodeAt(p)` collects `node_stack[rep*k + p]` across reps, `EdgeAt(p)`
/// collects `edge_stack[rep*k + p]` — each a `Value::Num` id inside a `Value::List`.
/// Evaluate a per-repetition `WHERE` over the rep that ENDS at hop `len` (its `k`
/// hops occupy `edge_stack[len-k..len]` and its `k+1` nodes `node_stack[len-k..=len]`).
/// Binds node position `p` at mini-scope slot `2p`, edge position `p` at `2p+1`, then
/// evaluates over that one-row batch. A false / null / faulting predicate fails the rep.
pub(super) fn rep_pred_ok(
    pred: &Expr,
    store: &Store,
    node_stack: &[u32],
    edge_stack: &[u32],
    len: u32,
    k: u32,
) -> bool {
    let (len, k) = (len as usize, k as usize);
    let base = len - k;
    let mut slots: Vec<Col> = Vec::with_capacity(2 * k + 2);
    for p in 0..=k {
        slots.push(Col::Nodes(vec![node_stack[base + p]]));
        if p < k {
            slots.push(Col::Edges(vec![edge_stack[base + p]]));
        }
    }
    // Slot `2k+1` carries the path SOURCE, so a per-hop WHERE can reference the hop's
    // outer anchor variable (`(a)-[e WHERE a.k = …]->{…}`); the parser maps that
    // variable to this slot. `node_stack[0]` is the source for every repetition.
    slots.push(Col::Nodes(vec![node_stack[0]]));
    let mini = Batch::of(slots);
    eval(pred, store, &mini)
        .map(|c| c.value_at(0).is_true())
        .unwrap_or(false)
}

/// Evaluate a Gremlin `until(pred)` at a single walk endpoint `v`. The predicate was
/// built referencing the endpoint slot, so a one-row mini-batch places `v` there (and
/// at every lower slot, harmless — a well-formed until pred reads only the endpoint).
pub(super) fn until_ok(pred: &Expr, store: &Store, endpoint_slot: usize, v: u32) -> bool {
    // Fast path: the common until/body-filter predicates (hasLabel, hasProp, and their
    // boolean combinations) evaluate DIRECTLY on the node — no per-node Batch allocation.
    // Anything else (a value comparison, a nested Exists) falls back to the mini-batch.
    if let Some(b) = eval_node_bool(pred, store, v) {
        return b;
    }
    let slots: Vec<Col> = (0..=endpoint_slot).map(|_| Col::Nodes(vec![v])).collect();
    let mini = Batch::of(slots);
    eval(pred, store, &mini)
        .map(|c| c.value_at(0).is_true())
        .unwrap_or(false)
}

/// Evaluate a boolean predicate directly against a single node `v`, for the EXACT,
/// allocation-free forms a repeat `until`/body-filter uses (all slots in the mini-batch
/// are `v`, so the slot index is immaterial). `None` = a form this can't handle exactly
/// (`Compare`, `Case`, `Exists`, …) — the caller falls back to the batch evaluator.
pub(super) fn eval_node_bool(pred: &Expr, store: &Store, v: u32) -> Option<bool> {
    match pred {
        Expr::IsLabeled { labels, .. } => Some(labels.iter().any(|l| store.is_labeled(v, l))),
        Expr::PropertyExists { key, .. } => Some(store.has_prop(v, key)),
        Expr::Lit(Value::Bool(b)) => Some(*b),
        Expr::Not(x) => eval_node_bool(x, store, v).map(|b| !b),
        Expr::And(a, b) => match (eval_node_bool(a, store, v), eval_node_bool(b, store, v)) {
            (Some(x), Some(y)) => Some(x && y),
            _ => None,
        },
        Expr::Or(a, b) => match (eval_node_bool(a, store, v), eval_node_bool(b, store, v)) {
            (Some(x), Some(y)) => Some(x || y),
            _ => None,
        },
        _ => None,
    }
}

/// Depth-first path enumeration for `var_length`. Emits `(row, endpoint)` at
/// every length in `min..=max` reached from the source, pushing straight into
/// `keep`/`ends` (a recursion-friendly alternative to a closure). `used` holds the
/// on-path elements that block reuse under `mode` — edge ids for a trail, node ids
/// for Simple/Acyclic (seeded with `start`). See [`varlen_step`].
#[allow(clippy::too_many_arguments)]
/// The per-path emit action of the var-length DFS. Parameterizing it lets the same
/// traversal either MATERIALIZE rows into a batch ([`CollectEmit`]) or STREAM them
/// straight to an output sink without ever building the batch — the memory win for a
/// huge closure. Each emit is a completed path whose endpoint is `node_stack.last()`.
pub(super) trait VarlenEmit {
    fn emit(&mut self, row: usize, node_stack: &[u32], edge_stack: &[u32]);
    /// Stop descending — the emit budget (or a stream's output cap) is exhausted.
    fn should_stop(&self) -> bool;

    /// A new source row's walk is starting. A per-source counter resets here.
    fn start_seed(&mut self) {}

    /// Count ONE HOP against a per-source WORK budget, mirroring the TS matcher's `steps`
    /// counter in `trailEndsUnit` — which is declared inside that generator, so it is per
    /// SOURCE, not per query.
    ///
    /// The two engines' guards were never the same quantity, though a comment here claimed
    /// they were ("the TS engine's guard, same default"): native capped total emitted ROWS
    /// and TS caps per-source hop STEPS, both at 1,000,000. Same number, different thing, so
    /// they diverged in BOTH directions — on a random degree-3 graph at 20,000 vertices TS
    /// answered a 1,796,508-path count that native refused, and on a 64-vertex complete
    /// digraph TS refuses a 1,007,435,520-path count that native answered (in 6.5s).
    ///
    /// Counted at the hop points TS counts: after the edge-label filter and the
    /// mark-collision test, and INCLUDING a closing hop and a hop whose per-repetition
    /// `WHERE` failed (TS's `steps += 1` sits below `hopCollides` and below the `WHERE`,
    /// which suppresses the emit but not the step). The two walkers explore the same tree in
    /// the same order, so counting at the mirrored point makes the counts equal rather than
    /// merely close — which matters, because the threshold decides WHICH queries raise.
    fn note_step(&mut self) {}
}

/// A COUNTING emit: keeps a tally and nothing else.
///
/// The trail budget exists, in its own words, to stop a fan-out from "materializing billions of
/// rows and OOM-killing the host". A bare `count(*)` materializes no rows, so the budget has
/// nothing to protect and should not decide whether the query can run — measured on a random
/// degree-3 graph, the count over `((x)-[:R]->(m)-[:R]->(y)){1,2}` is 1,796,808 at 20,000
/// vertices, over the 1,000,000 default, and native returned `E_RESOURCE_EXHAUSTED` where the TS
/// engine answered. `should_stop` is therefore always false: a TRAIL cannot reuse an edge, so the
/// enumeration terminates on its own.
/// Where a counting sink puts its tally, and how an ENDPOINT-ONLY predicate is applied to it.
///
/// A filter above a group reads only the group's endpoint, so its verdict depends on nothing but
/// which node the path ended at. `Hits` exploits that: it counts paths PER ENDPOINT and evaluates
/// the predicate once per DISTINCT reached node at the end, rather than once per emitted path.
/// That keeps the evaluation vectorized (the same blocks the `Filter` would have seen) and bounds
/// it by the node count instead of by the path count — 3,158,250 emitted paths over 50,000
/// vertices was the measured shape.
///
/// Only REACHED nodes are evaluated, which matters beyond speed: a predicate may THROW on some
/// node's value (a cross-type ordering is `E_INVALID_VALUE`), and evaluating one the walk never
/// reaches would fail a query that answers today.
pub(super) enum CountSink {
    /// No predicate: one running total.
    Total(u64),
    /// An endpoint predicate: paths per endpoint node, resolved in `finish`.
    Hits(Vec<u64>),
}

impl CountSink {
    /// `Hits` when there is an endpoint predicate to apply, `Total` otherwise.
    pub(super) fn new(store: &Store, has_pred: bool) -> Self {
        if has_pred {
            CountSink::Hits(vec![0; store.node_count()])
        } else {
            CountSink::Total(0)
        }
    }

    pub(super) fn hit(&mut self, end: u32) {
        match self {
            CountSink::Total(n) => *n += 1,
            // A node id past the end of the tally cannot satisfy a predicate about a stored
            // node, so it is counted nowhere — the same outcome the `Filter` reaches.
            CountSink::Hits(h) => {
                if let Some(c) = h.get_mut(end as usize) {
                    *c += 1;
                }
            }
        }
    }

    /// The total, with the endpoint predicate applied. `pred` must read ONLY `endpoint_slot`.
    pub(super) fn finish(
        self,
        pred: Option<&Expr>,
        endpoint_slot: usize,
        store: &Store,
    ) -> Result<u64, String> {
        let h = match self {
            CountSink::Total(n) => return Ok(n),
            CountSink::Hits(h) => h,
        };
        let pred = pred.expect("a Hits sink is only built for a predicate");
        // Evaluate in blocks so the placeholder columns stay small; the predicate reads only the
        // endpoint slot, so the other columns are never looked at.
        const BLOCK: usize = 4096;
        let mut total: u64 = 0;
        let mut ids: Vec<u32> = Vec::with_capacity(BLOCK);
        let mut reached = h
            .iter()
            .enumerate()
            .filter(|(_, &c)| c > 0)
            .map(|(v, _)| v as u32);
        loop {
            ids.clear();
            for v in reached.by_ref().take(BLOCK) {
                ids.push(v);
            }
            if ids.is_empty() {
                return Ok(total);
            }
            for i in endpoint_block_keep(pred, endpoint_slot, store, &ids)? {
                total += h[ids[i] as usize];
            }
        }
    }
}

/// Which of `ids` an endpoint-only predicate keeps.
///
/// The mini-batch holds the endpoint column at its real slot and a PLACEHOLDER node column for
/// every slot below it — safe precisely because the predicate reads nothing else, which is what
/// `peel_endpoint_filter` checks before any of this runs. The keep computation itself is
/// `exec::filter_keep`, the `Filter`'s own, rather than a second derivation of it.
fn endpoint_block_keep(
    pred: &Expr,
    endpoint_slot: usize,
    store: &Store,
    ids: &[u32],
) -> Result<Vec<usize>, String> {
    let mut slots: Vec<Col> = (0..endpoint_slot)
        .map(|_| Col::Nodes(vec![0; ids.len()]))
        .collect();
    slots.push(Col::Nodes(ids.to_vec()));
    crate::exec::filter_keep(pred, store, &Batch::of(slots))
}

/// Which NODES an endpoint-only predicate keeps, for every node in the store.
///
/// The algebraic count needs this rather than the per-reached-endpoint form: it never walks a
/// path, so it has no set of reached endpoints to ask about — it asks about every node that could
/// be a hop's target. `Err` when the predicate cannot be evaluated over some node, which is why
/// the caller must be able to fall back to enumeration: a predicate may THROW on a value the walk
/// would never have reached (`t.k + 1 <= 5` where one unreachable vertex holds a string), and a
/// query that answers today has to keep answering.
/// Which EDGE TRAVERSALS a `k = 1` per-repetition predicate keeps, for every edge in the store.
///
/// At `k = 1` a per-rep `WHERE` is a function of exactly one traversal: `rep_pred_ok` builds its
/// mini-scope as node `2p` / edge `2p+1`, so slot 0 is the rep's SOURCE, slot 1 its EDGE and slot
/// 2 its TARGET. Under `Dir::Out` an edge id determines all three, so one mask indexed by edge id
/// expresses every predicate over those slots — a target test, an edge test, a source test, and
/// any conjunction of them. That is why this is a traversal mask and not a node mask beside an
/// edge mask: `WHERE y.age > 50 AND e.w > 5` is not separable into the two.
///
/// Slot `2k+1` (the PATH SOURCE) is deliberately out of range: it varies per path, not per edge,
/// so a predicate reading it is not a function of the traversal at all and the caller must
/// decline. `Err` when the predicate cannot be evaluated over some edge, for the reason
/// [`node_pass_mask`] records: it asks about every edge rather than only the traversed ones, so a
/// predicate may throw on a value no walk would have reached, and a query that answers today has
/// to keep answering.
pub(super) fn traversal_pass_mask(
    pred: &Expr,
    store: &Store,
    dir: Dir,
) -> Result<Vec<bool>, String> {
    const BLOCK: usize = 4096;
    let ec = store.edge_count();
    let mut ok = vec![false; ec];
    let mut from: Vec<u32> = Vec::with_capacity(BLOCK);
    let mut eids: Vec<u32> = Vec::with_capacity(BLOCK);
    let mut to: Vec<u32> = Vec::with_capacity(BLOCK);
    let mut base: usize = 0;

    while base < ec {
        let end = (base + BLOCK).min(ec);

        from.clear();
        eids.clear();
        to.clear();

        for eid in base..end {
            // An edge with no endpoints cannot be traversed, so it is simply absent from the
            // block rather than defaulted — a defaulted node id would ask the predicate about
            // a traversal that does not exist.
            if let Some((f, t)) = store.edge_endpoints(eid as u32) {
                // SLOT 0 IS WHERE THE TRAVERSAL STANDS, not the edge's `from` (item 586).
                // `rep_pred_ok` fills the mini-scope from the walk's own stacks, and under
                // `Dir::In` the walk steps through `store.inc(v)`, so the node it stands on is
                // the edge's TARGET and the node it reaches is the edge's SOURCE. Building this
                // mask from `(from, eid, to)` regardless of direction would ask every per-rep
                // predicate about the traversal reversed — `(x)<-[e]-(y) WHERE x.age > y.age`
                // would answer the opposite question and still return a plausible count.
                let (stand, reach) = if matches!(dir, Dir::In) {
                    (t, f)
                } else {
                    (f, t)
                };

                from.push(stand);
                eids.push(eid as u32);
                to.push(reach);
            }
        }

        if !eids.is_empty() {
            let mini = Batch::of(vec![
                Col::Nodes(from.clone()),
                Col::Edges(eids.clone()),
                Col::Nodes(to.clone()),
            ]);

            for i in crate::exec::filter_keep(pred, store, &mini)? {
                ok[eids[i] as usize] = true;
            }
        }

        base = end;
    }

    Ok(ok)
}

pub(super) fn node_pass_mask(
    pred: &Expr,
    endpoint_slot: usize,
    store: &Store,
) -> Result<Vec<bool>, String> {
    const BLOCK: usize = 4096;
    let nc = store.node_count();
    let mut ok = vec![false; nc];
    let mut ids: Vec<u32> = Vec::with_capacity(BLOCK);
    let mut v: usize = 0;
    while v < nc {
        let end = (v + BLOCK).min(nc);
        ids.clear();
        ids.extend((v..end).map(|x| x as u32));
        for i in endpoint_block_keep(pred, endpoint_slot, store, &ids)? {
            ok[ids[i] as usize] = true;
        }
        v = end;
    }
    Ok(ok)
}

/// A per-SOURCE hop budget, shared by the sinks that need one. See `VarlenEmit::note_step`
/// for why the quantity is per-source steps rather than total rows.
#[derive(Clone, Copy)]
pub(super) struct StepBudget {
    steps: u64,
    limit: u64,
    exhausted: bool,
}

impl StepBudget {
    pub(super) fn new(store: &Store) -> Self {
        Self {
            steps: 0,
            limit: store.limits().trail_hops,
            exhausted: false,
        }
    }

    /// Reset for a new source. `exhausted` is STICKY: once any source has blown the budget the
    /// query is over, exactly as the TS matcher's throw ends it.
    fn start_seed(&mut self) {
        self.steps = 0;
    }

    fn note_step(&mut self) {
        self.steps += 1;
        if self.steps > self.limit {
            self.exhausted = true;
        }
    }

    pub(super) fn exhausted(self) -> bool {
        self.exhausted
    }
}

struct CountEmit<'a> {
    sink: &'a mut CountSink,
    budget: StepBudget,
}

impl VarlenEmit for CountEmit<'_> {
    fn emit(&mut self, _row: usize, node_stack: &[u32], _edge_stack: &[u32]) {
        // The path's ENDPOINT is the last node on the stack; with no predicate the sink ignores it
        // and just counts.
        self.sink
            .hit(node_stack.last().copied().unwrap_or(u32::MAX));
    }

    fn should_stop(&self) -> bool {
        self.budget.exhausted
    }

    fn start_seed(&mut self) {
        self.budget.start_seed();
    }

    fn note_step(&mut self) {
        self.budget.note_step();
    }
}

/// How many rows `var_length` WOULD emit, without building any of them. Shares `run_varlen` with
/// the materializing path, so every group semantic — the rep-boundary emission for `k > 1`, a
/// per-repetition `WHERE`, the path mode — is the same code rather than a second derivation of it.
#[allow(clippy::too_many_arguments)]
pub(super) fn var_length_count(
    batch: &Batch,
    store: &Store,
    from: usize,
    dir: Dir,
    edge_label: &[String],
    min: u32,
    max: u32,
    mode: PathMode,
    per_rep_pred: Option<&Expr>,
    k: u32,
    double_loops: bool,
    sink: &mut CountSink,
) -> Option<()> {
    let want = match want_etypes(store, edge_label) {
        Ok(w) => w,
        // The sentinel rather than an early return: an unknown edge type makes no edge
        // traversable, which is not the same as no rows — a `{0,n}` quantifier still emits the
        // zero-length path, one per source row (item 65).
        Err(()) => vec![u32::MAX],
    };
    let Col::Nodes(src) = batch.slot(from) else {
        return None;
    };
    let mut emit = CountEmit {
        sink,
        budget: StepBudget::new(store),
    };
    run_varlen(
        src,
        store,
        &want,
        min,
        max,
        dir,
        mode,
        per_rep_pred,
        k,
        None,
        None,
        double_loops,
        &mut emit,
    );

    // Over the per-source hop budget: DECLINE, so the caller falls through to the materializing
    // walk, which counts the same hops at the same points and raises `E_RESOURCE_EXHAUSTED` from
    // the error channel the fast-path chain does not have. Declining rather than answering is
    // what keeps the two engines agreeing on which queries raise; it costs the blown source's
    // budget twice, which is bounded by `limits.trail_hops` and only paid on a query that is about to
    // fail anyway.
    if emit.budget.exhausted() {
        return None;
    }

    Some(())
}

/// The materializing emit: reproduces exactly the old inline `keep`/`ends`/lineage/group
/// pushes, so a batch built through it is byte-identical to before the refactor.
struct CollectEmit<'a> {
    keep: Vec<usize>,
    ends: Vec<u32>,
    bufs: PathBufs,
    group_cols: Vec<Vec<Value>>,
    batch: Option<&'a Batch>,
    group_binds: &'a [(crate::ir::GroupPos, usize)],
    k: u32,
    budget: u64,
    steps: StepBudget,
    count_only: bool,
}

impl VarlenEmit for CollectEmit<'_> {
    fn emit(&mut self, row: usize, node_stack: &[u32], edge_stack: &[u32]) {
        let endpoint = *node_stack.last().expect("a path always has an endpoint");
        self.keep.push(row);
        self.ends.push(endpoint);
        if let Some(b) = self.batch {
            push_path(
                b,
                row,
                node_stack,
                edge_stack,
                &mut self.bufs.values,
                &mut self.bufs.offsets,
                &mut self.bufs.edges,
                &mut self.bufs.edge_offsets,
                self.count_only.then_some(&mut self.bufs.elem_counts),
            );
        }
        if !self.group_binds.is_empty() {
            push_group_cols(
                node_stack,
                edge_stack,
                self.k,
                self.group_binds,
                &mut self.group_cols,
            );
        }
    }
    fn should_stop(&self) -> bool {
        self.keep.len() as u64 > self.budget || self.steps.exhausted()
    }

    fn start_seed(&mut self) {
        self.steps.start_seed();
    }

    fn note_step(&mut self) {
        self.steps.note_step();
    }
}

/// A var-length sink that keeps only the DISTINCT reachable endpoints, in first-seen order.
/// For `DISTINCT`/`min`/`max` over a var-length endpoint the answer depends only on the SET
/// of reachable endpoints (not per-path multiplicity), so emitting each endpoint once —
/// same DFS exploration — is byte-identical to materializing every path and then deduping,
/// while never building the (potentially millions of) path rows. It has no ROW cap, since it
/// holds one entry per distinct endpoint, so it completes the shapes the materializing walk
/// refuses on `limits.trailRows`. It is still a WALK — every path is enumerated, only the
/// output collapses — so it counts hops per source like every other walking sink (item 3719,
/// owner ruling Q9); the caller declines when the budget is blown and the materializing walk
/// raises.
pub(super) struct DistinctEndpointEmit {
    pub(super) seen: Vec<bool>,
    pub(super) out: Vec<u32>,
    pub(super) budget: StepBudget,
}

impl VarlenEmit for DistinctEndpointEmit {
    fn emit(&mut self, _row: usize, node_stack: &[u32], _edge_stack: &[u32]) {
        let ep = *node_stack.last().expect("a path always has an endpoint");
        if !std::mem::replace(&mut self.seen[ep as usize], true) {
            self.out.push(ep);
        }
    }
    fn should_stop(&self) -> bool {
        self.budget.exhausted // only distinct endpoints are kept, so only the hops bound it
    }

    fn start_seed(&mut self) {
        self.budget.start_seed();
    }

    fn note_step(&mut self) {
        self.budget.note_step();
    }
}

/// Drive the var-length DFS from every source in `src`, feeding each completed path to
/// `sink`. The per-source setup (Simple/Acyclic node marking, the seeded stacks) that used
/// to live inline in `var_length` — factored out so a streaming caller reuses the exact
/// same traversal.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_varlen<S: VarlenEmit>(
    src: &[u32],
    store: &Store,
    want: &[u32],
    min: u32,
    max: u32,
    dir: Dir,
    mode: PathMode,
    per_rep_pred: Option<&Expr>,
    k: u32,
    until_stop: Option<(&Expr, usize)>,
    body_filter: Option<(&Expr, usize)>,
    double_loops: bool,
    sink: &mut S,
) {
    let node_unique = matches!(mode, PathMode::Simple | PathMode::Acyclic);
    let mut used: Vec<u32> = Vec::new();
    for (row, &v) in src.iter().enumerate() {
        sink.start_seed();
        if node_unique {
            used.push(v);
        }
        let mut node_stack = vec![v];
        let mut edge_stack: Vec<u32> = Vec::new();
        varlen_walk(
            store,
            v,
            min,
            max,
            dir,
            want,
            mode,
            v,
            &mut used,
            row,
            &mut node_stack,
            &mut edge_stack,
            per_rep_pred,
            k,
            until_stop,
            body_filter,
            double_loops,
            sink,
        );
        if node_unique {
            used.pop();
        }
        debug_assert!(used.is_empty());
        if sink.should_stop() {
            break; // budget/cap tripped — do not start the next source's walk
        }
    }
}

/// The streaming emit: writes each emitted endpoint's property straight into a JSON array
/// buffer, never building a batch — so a huge var-length closure costs O(output text), not
/// O(rows × boxed Value). Bounded by a byte cap: past it we stop and the caller returns
/// `E_RESOURCE_EXHAUSTED` (a loud failure, not a silent truncation or an OOM). The bytes
/// written are identical to `read_property(endpoint) -> write_value`, so streamed output
/// equals the materialized `gremlin_results_json`.
struct StreamPropEmit<'a> {
    out: String,
    first: bool,
    // The property COLUMN, resolved once — a typed cell read per endpoint (no per-row
    // HashMap-by-key `store.prop`, which made the stream 1.3-1.6x slower than the
    // vectorized materialized read at medium sizes). `None` = the key has no column.
    col: Option<&'a Column>,
    // `values(k)` inserts a `PropertyExists{k}` filter above the hop: an endpoint MISSING
    // the property is dropped, not emitted as null. Mirror that skip when set. (A GQL
    // `RETURN t.k` has no such filter and emits null for an absent value.)
    require_present: bool,
    // GQL rows wrap each value in a 1-column array (`[v]`); a Gremlin value stream does not.
    wrap_row: bool,
    byte_cap: usize,
    // The per-source HOP budget (`limits.trail_hops`), the same one `CollectEmit` and `CountEmit`
    // carry. This route had none until item 3718: its only guard was `byte_cap`, which a walk that
    // emits little or nothing never fills, so `{7,7}` over paths that all dead-end at depth 6
    // walked every hop with nothing to stop it, while the TS walker refused at the budget.
    budget: StepBudget,
}

impl StreamPropEmit<'_> {
    fn sep(&mut self) {
        if !self.first {
            self.out.push(',');
        }
        self.first = false;
    }
}

impl VarlenEmit for StreamPropEmit<'_> {
    fn emit(&mut self, _row: usize, node_stack: &[u32], _edge_stack: &[u32]) {
        if self.out.len() > self.byte_cap {
            return; // over the cap — stop appending (should_stop halts descent)
        }
        let i = *node_stack.last().expect("a path always has an endpoint") as usize;
        let present = self.col.is_some_and(|c| c.present_at(i));
        if !present && self.require_present {
            return; // dropped by the PropertyExists guard
        }
        self.sep();
        if self.wrap_row {
            self.out.push('[');
        }
        if !present {
            self.out.push_str("null");
        } else {
            // Typed cell write — byte-identical to `read_property(endpoint) -> write_value`.
            match self.col.expect("present implies a column") {
                Column::Str { data, .. } => crate::json::write_string(&mut self.out, &data[i]),
                Column::Dict { dict, codes, .. } => {
                    crate::json::write_string(&mut self.out, &dict[codes[i] as usize]);
                }
                Column::Num { data, .. } => {
                    crate::json::write_value(&mut self.out, &Value::Num(data[i]));
                }
                Column::Bool { data, .. } => {
                    self.out.push_str(if data[i] { "true" } else { "false" });
                }
                other => crate::json::write_value(&mut self.out, &other.read(i)), // Temporal/Gen
            }
        }
        if self.wrap_row {
            self.out.push(']');
        }
    }
    fn should_stop(&self) -> bool {
        self.out.len() > self.byte_cap || self.budget.exhausted()
    }

    fn start_seed(&mut self) {
        self.budget.start_seed();
    }

    fn note_step(&mut self) {
        self.budget.note_step();
    }
}

/// `g.V()…repeat(hop).values(k)` / GQL `RETURN t.k` over a plain var-length: stream the
/// endpoint property to a JSON array without materializing the (possibly huge) row batch.
/// Returns `None` when the shape isn't a single-`Prop` projection of the endpoint over a
/// plain `VarLength` (no lineage, no group binds); `Some(Err)` when the output byte cap is
/// hit; `Some(Ok(json))` otherwise. Byte-identical to serializing the materialized result.
pub(super) fn try_stream_varlen_json(
    plan: &Plan,
    store: &Store,
    gql: bool,
) -> Option<Result<String, String>> {
    // Output cap — generous (compact text), so far more rows complete than the 1M-row
    // trail cap the materialized path hits, yet a runaway still fails loudly.
    const BYTE_CAP: usize = 256 << 20; // 256 MiB
    if needs_lineage(plan) {
        return None;
    }
    let Plan::Project { input, items } = plan else {
        return None;
    };
    let [(colname, Expr::Prop { slot, key })] = items.as_slice() else {
        return None;
    };
    // `values(k)` puts a `PropertyExists{k}` filter between the projection and the hop;
    // peel it (and honor its drop-if-absent semantics). Any other filter → fall back.
    let (vl, require_present) = match input.as_ref() {
        vl @ Plan::VarLength { .. } => (vl, false),
        Plan::Filter {
            input: fin,
            pred: Expr::PropertyExists { slot: fs, key: fk },
        } if fs == slot && fk == key => (fin.as_ref(), true),
        _ => return None,
    };
    let Plan::VarLength {
        input: vl_in,
        from,
        dir,
        edge_label,
        min,
        max,
        mode,
        until,
        body_filter,
        double_loops,
        ..
    } = vl
    else {
        return None;
    };
    // PRICED AND DECLINED (audit item 364): this is item 363's pattern — a speculative probe that
    // EXECUTES before a gate that can reject it. `pull` runs the var-length's INPUT, and the two
    // checks immediately below may then throw the result away.
    //
    // Item 363 found the same shape in `try_stream_gremlin_json` and it was worth 2.00x, so this
    // one was measured rather than assumed. The declining shape — a quantified path projecting a
    // variable other than the ENDPOINT, `MATCH p = (a:Person)-[:KNOWS]->{1,2}(b) RETURN a.name` —
    // over 50,000 nodes at degree 3, probe present against ablated, three alternated rounds,
    // min of 5 each:
    //
    //     present  23.62 / 24.03 / 23.93 ms        ablated  22.68 / 22.04 / 22.90 ms
    //
    // **1.07x, disjoint ranges.** Real, and 30x smaller than 363's, for a reason worth keeping:
    // **the cost of a wasted speculative seed is sized by the seed's SHARE of the query.** In 363
    // the discarded seed was an unindexed scan that WAS the whole query; here it is the seed of a
    // var-length expansion that dominates it.
    //
    // Not fixed, because the only cheap pre-check available is `chain_width(vl_in)`, and declining
    // on it would rest on an unasserted invariant (that it equals the pulled slot count). Getting
    // that wrong costs the STREAMING path, which the same run measured at ~1.20x on the accepted
    // shape — a worse trade than the 1.07x it buys. If `chain_width` ever gains a test pinning it
    // to the pulled width, this becomes a safe three-line change.
    let vl_batch = pull(vl_in, store, false).ok()?;
    let endpoint_slot = vl_batch.slots.len();
    if *slot != endpoint_slot {
        return None; // the projection reads some bound var other than the endpoint
    }
    let Col::Nodes(src) = vl_batch.slot(*from) else {
        return None;
    };
    let want = match want_etypes(store, edge_label) {
        Ok(w) => w,
        Err(()) => vec![u32::MAX],
    };
    // Envelope: Gremlin is a bare value array `[…]`; GQL is `{columns:[name],rows:[[v],…]}`.
    let out = if gql {
        let mut p = String::from("{\"columns\":[");
        crate::json::write_string(&mut p, colname);
        p.push_str("],\"rows\":[");
        p
    } else {
        String::from("[")
    };
    let mut sink = StreamPropEmit {
        out,
        first: true,
        col: store.column(key),
        require_present,
        wrap_row: gql,
        byte_cap: BYTE_CAP,
        budget: StepBudget::new(store),
    };
    run_varlen(
        src,
        store,
        &want,
        *min,
        *max,
        *dir,
        *mode,
        None, // a plain VarLength has no per-rep predicate (that is RepeatGroup)
        1,
        until.as_deref().map(|p| (p, endpoint_slot)),
        body_filter.as_deref().map(|p| (p, endpoint_slot)),
        *double_loops,
        &mut sink,
    );
    if sink.budget.exhausted() {
        return Some(Err(format!(
            "E_RESOURCE_EXHAUSTED: variable-length traversal exceeded the trail limit of \
             {} hops from a single source; add a tighter bound/`LIMIT`, make the \
             pattern more selective, or raise the limit (limits.trailHops)",
            store.limits().trail_hops
        )));
    }
    if sink.out.len() > BYTE_CAP {
        return Some(Err(format!(
            "E_RESOURCE_EXHAUSTED: variable-length traversal output exceeded {BYTE_CAP} bytes; \
             add a tighter bound/`LIMIT` or dedup the frontier"
        )));
    }
    sink.out.push_str(if gql { "]}" } else { "]" });
    Some(Ok(sink.out))
}

/// The pre-work verdict for a node reached at depth `len`: does the walk emit here,
/// and should it descend into this node's adjacency? Mirrors the early-return ladder
/// at the top of the recursive body so the iterative driver stays byte-identical.
pub(super) enum Enter {
    /// Budget/cap tripped — abort the whole walk (unwind, no more emits).
    Stop,
    /// This node contributes no descent (a filter pruned it, an `until` matched, or
    /// `len == max`). Any emit for it has already fired.
    Prune,
    /// Emit (if at a boundary) done; iterate this node's adjacency.
    Iterate,
}

/// Node-entry pre-work: `should_stop`, body filter, per-rep predicate, the boundary
/// emit, the `until`-match prune, and the `len == max` stop — in the SAME order and
/// with the SAME emit point as the recursive `varlen_dfs`. Split out so the iterative
/// driver runs it once per node exactly as the recursion did.
#[allow(clippy::too_many_arguments)]
pub(super) fn varlen_enter<S: VarlenEmit>(
    store: &Store,
    v: u32,
    len: u32,
    min: u32,
    max: u32,
    k: u32,
    per_rep_pred: Option<&Expr>,
    until_stop: Option<(&Expr, usize)>,
    body_filter: Option<(&Expr, usize)>,
    node_stack: &[u32],
    edge_stack: &[u32],
    row: usize,
    sink: &mut S,
) -> Enter {
    if sink.should_stop() {
        return Enter::Stop;
    }
    if len > 0 {
        if let Some((pred, slot)) = body_filter {
            if !until_ok(pred, store, slot, v) {
                return Enter::Prune;
            }
        }
    }
    if let Some(pred) = per_rep_pred {
        if len > 0
            && len.is_multiple_of(k)
            && !rep_pred_ok(pred, store, node_stack, edge_stack, len, k)
        {
            return Enter::Prune;
        }
    }
    let at_boundary = len >= min && len.is_multiple_of(k);
    let until_hit = until_stop.map(|(p, slot)| until_ok(p, store, slot, v));
    let emit_here = at_boundary && until_hit.unwrap_or(true);
    if emit_here {
        sink.emit(row, node_stack, edge_stack);
    }
    if until_stop.is_some() && emit_here {
        return Enter::Prune;
    }
    if len == max {
        return Enter::Prune;
    }
    Enter::Iterate
}

/// The `i`th adjacency entry of `v` under `dir`, in the recursion's order: the whole
/// OUT slice first, then the whole IN slice. Recomputes the slices per call (each is an
/// O(1) borrow), so the driver need not hold a borrow of `store` across the frame.
#[inline]
pub(super) fn adj_nth(
    store: &Store,
    v: u32,
    dir: Dir,
    i: usize,
) -> Option<(bool, crate::store::Adj)> {
    let out: &[crate::store::Adj] = if matches!(dir, Dir::Out | Dir::Both) {
        store.out(v)
    } else {
        &[]
    };
    if i < out.len() {
        return Some((false, out[i]));
    }
    let inc: &[crate::store::Adj] = if matches!(dir, Dir::In | Dir::Both) {
        store.inc(v)
    } else {
        &[]
    };
    inc.get(i - out.len()).map(|a| (true, *a))
}

/// One open node on the walk's path: where we are (`v`, `len`), how far through its
/// adjacency we've iterated (`cursor`), and — once we descend — how to undo the
/// child's push when we resume (`pending`: `Some(true)` also pops a `used` mark).
struct VarFrame {
    v: u32,
    len: u32,
    cursor: usize,
    pending: Option<bool>,
}

/// Iterative equivalent of [`varlen_dfs`] — an explicit heap-allocated frame stack in
/// place of call recursion, so a deep closure costs heap (bounded, cheap to grow), not
/// call-stack pages. This removes the multi-hundred-MB stack a deep path used to commit
/// (and the 1 GiB scoped thread that hosted it): peak memory is now the frame stack plus
/// the path stacks, all `O(current depth)`.
///
/// Byte-identical to the recursion for every walk that stays under the budget/cap: same
/// pre-order emit points (via [`varlen_enter`]), same OUT-then-IN adjacency order (via
/// [`adj_nth`]), same `Close` handling. Past the cap both return `E_RESOURCE` and their
/// partial output is discarded, so the exact over-cap emit count is unobservable — the
/// driver just tears down promptly, restoring `used`/the path stacks for the assert in
/// [`run_varlen`].
#[allow(clippy::too_many_arguments)]
pub(super) fn varlen_walk<S: VarlenEmit>(
    store: &Store,
    v0: u32,
    min: u32,
    max: u32,
    dir: Dir,
    want: &[u32],
    mode: PathMode,
    start: u32,
    used: &mut Vec<u32>,
    row: usize,
    node_stack: &mut Vec<u32>,
    edge_stack: &mut Vec<u32>,
    per_rep_pred: Option<&Expr>,
    k: u32,
    until_stop: Option<(&Expr, usize)>,
    body_filter: Option<(&Expr, usize)>,
    double_loops: bool,
    sink: &mut S,
) {
    // The source's own pre-work (an emit at `len == 0` for `min == 0`, filters). If it
    // does not descend, there is nothing to walk.
    match varlen_enter(
        store,
        v0,
        0,
        min,
        max,
        k,
        per_rep_pred,
        until_stop,
        body_filter,
        node_stack,
        edge_stack,
        row,
        sink,
    ) {
        Enter::Iterate => {}
        Enter::Prune | Enter::Stop => return,
    }
    let drop_loop = matches!(dir, Dir::Both) && !double_loops;
    let mut stack: Vec<VarFrame> = vec![VarFrame {
        v: v0,
        len: 0,
        cursor: 0,
        pending: None,
    }];
    // Tear the whole stack down, undoing each frame's pending child push — keeps `used`
    // and the path stacks clean on an abort so the next source starts fresh.
    macro_rules! teardown {
        () => {{
            while let Some(f) = stack.pop() {
                if let Some(pop_used) = f.pending {
                    node_stack.pop();
                    edge_stack.pop();
                    if pop_used {
                        used.pop();
                    }
                }
            }
            return;
        }};
    }
    'frames: while let Some(top) = stack.last_mut() {
        // Resuming after a child finished: undo the push that descent made.
        if let Some(pop_used) = top.pending.take() {
            node_stack.pop();
            edge_stack.pop();
            if pop_used {
                used.pop();
            }
        }
        let (v, len) = (top.v, top.len);
        loop {
            let cursor = top.cursor;
            let Some((is_inc, a)) = adj_nth(store, v, dir, cursor) else {
                stack.pop(); // this node's adjacency is exhausted
                continue 'frames;
            };
            top.cursor += 1;
            // Edge must carry a wanted label (primary type or, multi-label, a secondary).
            if !want.is_empty()
                && !want.iter().any(|&w| {
                    w == a.etype
                        || (store.has_multi_label_edges() && store.edge_has_label(a.eid, w))
                })
            {
                continue;
            }
            if is_inc && drop_loop && a.nbr == v {
                continue;
            }
            let mark = match varlen_step(mode, start, &a, used) {
                // A collision is NOT a step: TS's `hopCollides` continues above its
                // `steps += 1`.
                VarStep::Skip => continue,
                VarStep::Close => {
                    // A CLOSING hop is a step — TS's `isClose` bypasses the collision test but
                    // still reaches `steps += 1`. ONLY at a repetition boundary, though: TS's
                    // `isClose` requires `completedOuter`, so a hop onto the start MID-unit is
                    // a plain collision there and costs nothing, while native was charging it.
                    // The budget's contract above says it "mirrors the TS matcher exactly, so
                    // the two engines agree on which queries raise", and for a `k > 1` unit it
                    // did not: native raised where TS answered (audit item 254).
                    if (len + 1).is_multiple_of(k) {
                        sink.note_step();
                    }
                    // Closing hop (Simple cycle back to `start`): emit at a rep boundary,
                    // never descend. Push/emit/pop so the path is complete for the sink.
                    if len + 1 >= min && (len + 1).is_multiple_of(k) {
                        node_stack.push(a.nbr);
                        edge_stack.push(a.eid);
                        // A closing hop is still a HOP, so the per-repetition `WHERE` gates it
                        // exactly as it gates an ordinary one. The `Go` path reaches that check
                        // inside `varlen_enter`, which a close never calls — so without this the
                        // close emitted a path across an edge its own predicate forbids (a
                        // cross-engine wrong answer, item 242: `FUZZ_SEED=2419630540`).
                        // `until_stop`/`body_filter` need no twin here: both are Gremlin-only and
                        // `Close` is reachable only in Simple mode, which only GQL sets.
                        if per_rep_pred.is_none_or(|p| {
                            rep_pred_ok(p, store, node_stack, edge_stack, len + 1, k)
                        }) {
                            sink.emit(row, node_stack, edge_stack);
                        }
                        node_stack.pop();
                        edge_stack.pop();
                    }
                    continue;
                }
                VarStep::Go(mark) => {
                    sink.note_step();
                    mark
                }
            };
            if let Some(m) = mark {
                used.push(m);
            }
            node_stack.push(a.nbr);
            edge_stack.push(a.eid);
            match varlen_enter(
                store,
                a.nbr,
                len + 1,
                min,
                max,
                k,
                per_rep_pred,
                until_stop,
                body_filter,
                node_stack,
                edge_stack,
                row,
                sink,
            ) {
                Enter::Iterate => {
                    // Descend: remember how to undo this push, push the child frame.
                    top.pending = Some(mark.is_some());
                    stack.push(VarFrame {
                        v: a.nbr,
                        len: len + 1,
                        cursor: 0,
                        pending: None,
                    });
                    continue 'frames;
                }
                Enter::Prune => {
                    // No descent — undo the push now and try the next sibling edge.
                    node_stack.pop();
                    edge_stack.pop();
                    if mark.is_some() {
                        used.pop();
                    }
                    continue;
                }
                Enter::Stop => {
                    node_stack.pop();
                    edge_stack.pop();
                    if mark.is_some() {
                        used.pop();
                    }
                    teardown!();
                }
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn varlen_dfs<S: VarlenEmit>(
    store: &Store,
    v: u32,
    len: u32,
    min: u32,
    max: u32,
    dir: Dir,
    want: &[u32],
    mode: PathMode,
    start: u32,
    used: &mut Vec<u32>,
    row: usize,
    // `node_stack`/`edge_stack` hold the chain source..`v`; the emit reads the endpoint
    // (`node_stack.last()`) and the whole path from them.
    node_stack: &mut Vec<u32>,
    edge_stack: &mut Vec<u32>,
    // A per-repetition predicate over the rep's scalar (source=0, edge=1, target=2);
    // a hop that fails it is not descended into (the path through it is pruned).
    per_rep_pred: Option<&Expr>,
    // Hops per repetition unit: an endpoint is emitted only at a rep boundary.
    k: u32,
    // Gremlin `until(pred)`: `(pred, endpoint_slot)`. An endpoint is emitted ONLY when
    // `pred` holds at it, and the branch then PRUNES (no descent past the match).
    until_stop: Option<(&Expr, usize)>,
    // Gremlin `repeat(<hop>.<filter>)` body filter: `(pred, endpoint_slot)`. Applied at
    // each hop target (`len > 0`); a target that fails it is pruned entirely.
    body_filter: Option<(&Expr, usize)>,
    // Gremlin `both()` self-loop doubling — keep the in-side copy of a self-loop.
    double_loops: bool,
    // Where each completed path goes (materialize or stream), and the stop condition.
    sink: &mut S,
) {
    // Budget/cap tripped by a sibling branch — stop descending (the walk is aborting).
    if sink.should_stop() {
        return;
    }
    // A body filter prunes a hop target that fails it — no emit, no descent (the source
    // at len 0 is not a hop target, so it is exempt).
    if len > 0 {
        if let Some((pred, slot)) = body_filter {
            if !until_ok(pred, store, slot, v) {
                return;
            }
        }
    }
    // Per-repetition WHERE: on COMPLETING a rep (a boundary at len > 0), check the
    // just-finished rep's predicate over its scalar variables (node pos p at slot 2p,
    // edge pos p at 2p+1). A per-rep WHERE must hold for EVERY rep, so a failing rep
    // invalidates the whole path onward — prune (no emit, no descent).
    if let Some(pred) = per_rep_pred {
        if len > 0
            && len.is_multiple_of(k)
            && !rep_pred_ok(pred, store, node_stack, edge_stack, len, k)
        {
            return;
        }
    }
    // With `until(pred)` a landing is emitted ONLY when the predicate holds; a plain
    // walk emits every landing in `[min, max]`. On an `until` match the branch prunes.
    let at_boundary = len >= min && len.is_multiple_of(k);
    let until_hit = until_stop.map(|(p, slot)| until_ok(p, store, slot, v));
    let emit_here = at_boundary && until_hit.unwrap_or(true);
    if emit_here {
        // `node_stack` ends at `v` (the recursion pushed it), so it IS this path.
        sink.emit(row, node_stack, edge_stack);
    }
    // An `until` match at an emit boundary stops the walk here (the loop exit); a match
    // BELOW `min` (e.g. a post-form do-while source that already satisfies `pred`) does
    // NOT — the body must still run its minimum iterations first. So prune on `emit_here`.
    if until_stop.is_some() && emit_here {
        return;
    }
    if len == max {
        return;
    }
    // Iterate the OUT then IN adjacency slices directly — chained, not copied into
    // a per-visit `Vec` (that allocation, once per node on a path of which there are
    // millions, dominated). Order is unchanged (out first, then in), so the emitted
    // path multiset and its order are bit-identical.
    let out: &[crate::store::Adj] = if matches!(dir, Dir::Out | Dir::Both) {
        store.out(v)
    } else {
        &[]
    };
    let inc: &[crate::store::Adj] = if matches!(dir, Dir::In | Dir::Both) {
        store.inc(v)
    } else {
        &[]
    };
    // Undirected: drop the in-side copy of a self-loop so it is walked once.
    let drop_loop = matches!(dir, Dir::Both) && !double_loops;
    for (is_inc, a) in out
        .iter()
        .map(|a| (false, a))
        .chain(inc.iter().map(|a| (true, a)))
    {
        // The edge must carry a wanted label — its primary type (`a.etype`) or, on
        // a multi-label graph, a secondary one (`edge_has_label`).
        if !want.is_empty()
            && !want.iter().any(|&w| {
                w == a.etype || (store.has_multi_label_edges() && store.edge_has_label(a.eid, w))
            })
        {
            continue;
        }
        if is_inc && drop_loop && a.nbr == v {
            continue;
        }
        // (A per-repetition WHERE is checked at the rep boundary on the way IN — see
        // the top of this function — not per hop, so a multi-hop rep sees all its
        // edges bound.)
        let mark = match varlen_step(mode, start, a, used) {
            VarStep::Skip => continue,
            VarStep::Close => {
                // Emit the closing endpoint (the start) at this length, no descent —
                // only at a rep boundary for a multi-hop unit. Push the closing node/edge
                // so the path (and its `node_stack.last()` endpoint) is complete, then pop.
                // The per-rep `WHERE` gates the closing hop too — see the iterative twin.
                if len + 1 >= min && (len + 1).is_multiple_of(k) {
                    node_stack.push(a.nbr);
                    edge_stack.push(a.eid);
                    if per_rep_pred
                        .is_none_or(|p| rep_pred_ok(p, store, node_stack, edge_stack, len + 1, k))
                    {
                        sink.emit(row, node_stack, edge_stack);
                    }
                    node_stack.pop();
                    edge_stack.pop();
                }
                continue;
            }
            VarStep::Go(mark) => mark,
        };
        if let Some(m) = mark {
            used.push(m);
        }
        node_stack.push(a.nbr);
        edge_stack.push(a.eid);
        varlen_dfs(
            store,
            a.nbr,
            len + 1,
            min,
            max,
            dir,
            want,
            mode,
            start,
            used,
            row,
            node_stack,
            edge_stack,
            per_rep_pred,
            k,
            until_stop,
            body_filter,
            double_loops,
            sink,
        );
        node_stack.pop();
        edge_stack.pop();
        if mark.is_some() {
            used.pop();
        }
    }
}

/// Shortest-path reach: a BFS from each input row's source node, emitting each
/// reachable target ONCE at its shortest distance (the first BFS reach), with the
/// target appended as a new slot. ANY-shortest — one representative per target,
/// not every shortest path. The source is not emitted; `max` caps hop distance.
#[allow(clippy::too_many_arguments)]
pub(super) fn shortest_path(
    batch: &Batch,
    store: &Store,
    from: usize,
    dir: Dir,
    edge_label: &[String],
    min: u32,
    max: Option<u32>,
    selector: crate::ir::ShortestSelector,
    edge_pred: Option<&Expr>,
    // Target-aware early stop (the reverse-walk win): when the endpoint is constrained to
    // a resolved node set (a `Filter{endpoint == t}` fused in above), bound each source's
    // BFS to the deepest target's distance instead of sweeping the whole component. Pure
    // optimization — the outer filter still runs, so the KEPT rows (targets, with their
    // shortest paths and multiplicity) are byte-identical; only never-kept nodes beyond
    // the targets go unexplored. Applied only for `min == 0` (no `+`-cycle source cases).
    early_stop: Option<&[u32]>,
    // How much of the path the plan reads. `CountOnly` (the optimizer proved nothing reads a
    // path ELEMENT) records each row's size and skips reconstructing the chain entirely: the
    // BFS's `dist` already holds the hop count, so walking back through `preds` was rebuilding
    // a chain nobody would look at.
    path_need: crate::ir::PathNeed,
) -> Result<Batch, String> {
    use crate::ir::ShortestSelector;
    let empty = || {
        let mut slots: Vec<Col> = batch.slots.iter().map(|_| Col::Nodes(vec![])).collect();
        slots.push(Col::Nodes(vec![]));
        Batch::of(slots)
    };
    let want = match want_etypes(store, edge_label) {
        Ok(w) => w,
        // An unknown edge type matches NO edge — but the zero-length path traverses
        // none, so a `*` (min == 0) still emits each source at length 0. Fall through
        // with a never-matching set (NOT the empty "any" set) so the BFS traverses
        // nothing yet the emit loop still yields the length-0 sources.
        Err(()) => vec![u32::MAX],
    };
    // `SHORTEST k` (k >= 2) needs paths BEYOND the single shortest length, so it
    // can't ride the BFS below — enumerate trails and select per endpoint instead.
    if let ShortestSelector::ShortestK { k, group } = selector {
        return shortest_k_path(
            batch, store, from, dir, &want, min, max, k, group, edge_pred, path_need,
        );
    }
    let Col::Nodes(src) = batch.slot(from) else {
        return Ok(empty());
    };

    // Target membership bitset for the early stop (only `min == 0`, so a target
    // discovered at any depth is a valid endpoint — no `+`-cycle subtlety). `remaining`
    // per source counts distinct targets still undiscovered; when it hits 0 the last
    // target's distance `D` is the deepest, and every target's shortest predecessors sit
    // at depth < D, so once we pop a node at depth >= D all targets are fully settled.
    let n_nodes = store.node_count();
    let target_bits: Option<Vec<bool>> = early_stop.filter(|_| min == 0).map(|ts| {
        let mut b = vec![false; n_nodes];
        for &t in ts {
            if (t as usize) < n_nodes {
                b[t as usize] = true;
            }
        }
        b
    });
    let remaining_init: usize = target_bits
        .as_ref()
        .map_or(0, |b| b.iter().filter(|&&x| x).count());

    // When the input carries a path, each emitted row reconstructs the node/edge
    // chain start..endpoint so `Expr::Path` (nodes(p)/path_length(p)) sees the whole
    // path. Endpoint MULTIPLICITY (how many shortest paths reach it) is emitted for
    // `ALL` regardless of lineage.
    let track = batch.lineage.is_some();
    let mut path_values: Vec<Value> = Vec::new();
    let mut path_offsets: Vec<usize> = vec![0];
    let mut path_edges: Vec<Value> = Vec::new();
    let mut path_edge_offsets: Vec<usize> = vec![0];

    let count_only = matches!(path_need, crate::ir::PathNeed::CountOnly);
    let mut elem_counts: Vec<(u32, u32)> = Vec::new();
    let mut keep = Vec::new();
    let mut ends = Vec::new();
    // Reused across every emitted row (and every source), so the chain walk allocates
    // once for the whole traversal instead of twice per (source, target) pair.
    let mut chain_buf: Vec<u32> = Vec::new();
    let mut echain_buf: Vec<u32> = Vec::new();
    // The BFS's distance map as DENSE ARRAYS indexed by vertex slot, not an `FnvMap` keyed
    // by it. A whole-corpus profile put 44.2% of ALL worker samples in hashbrown probing
    // under this one function — 72% of its own CPU — against a key that is already a dense
    // index: `target_bits` above indexes `bits[a.nbr as usize]` and `bits[start as usize]`
    // with no bound check, because adjacency neighbours and sources are vertex SLOTS and so
    // are always < `n_nodes`.
    //
    // Allocated ONCE for the whole traversal and reused across sources by a GENERATION
    // STAMP: `seen[v] == bfs_gen` means "this source's BFS reached v", so a new source costs
    // an increment rather than a clear or a fresh allocation. `vec![0; n]` is `alloc_zeroed`,
    // so a BFS touching a handful of vertices out of a million faults in only the pages it
    // reads instead of writing 8n bytes.
    //
    // One EXTRA slot, and every index goes through `slot`: `u32::MAX` is the OPTIONAL/NULL
    // node sentinel (the same one items 1148-1150 found `hash_join` mishandling) and it CAN
    // appear in a source column, where `min == 0` emits it at length 0. An `FnvMap` simply
    // hashed the sentinel; a dense array indexed by it panics, so the array has to be as
    // TOTAL as the map it replaced. Only a source can reach it -- adjacency never yields the
    // sentinel -- but the mapping is uniform so no caller has to know that.
    // Loop-invariant: `dir` cannot change between vertices, so the two direction tests
    // are hoisted out of the per-vertex adjacency walk below.
    let walk_out = matches!(dir, Dir::Out | Dir::Both);
    let walk_in = matches!(dir, Dir::In | Dir::Both);
    let slot = |v: u32| if v == u32::MAX { n_nodes } else { v as usize };
    let mut seen: Vec<u32> = vec![0; n_nodes + 1];
    let mut bfs_dist: Vec<u32> = vec![0; n_nodes + 1];
    let mut bfs_gen: u32 = 0;
    let mut preds = PredDag::with_slots(n_nodes + 1);
    // Item 2883: the predecessor DAG is read only to REBUILD a path (`track`, including the cycle
    // branch's `first_pred_chain`) or to COUNT paths (`All`). `ANY SHORTEST … RETURN count(*)` needs
    // neither, and recorded a predecessor per discovered edge for nothing.
    let need_preds = track || matches!(selector, ShortestSelector::All);
    // Reused across sources, cleared per source (item 2883): the BFS order, its queue and the
    // cycle-closing edges were three fresh allocations per SOURCE (100,000 in the bench row).
    let mut order: Vec<u32> = Vec::new();
    let mut q: VecDeque<u32> = VecDeque::new();
    let mut cycle_edges: Vec<(u32, u32, u32)> = Vec::new();

    for (row, &start) in src.iter().enumerate() {
        guard_path_growth(keep.len(), path_values.len() + path_edges.len(), store)?;
        // BFS from `start`: shortest distance per node, plus ALL predecessors that
        // lie on a shortest path (an edge prev->node with dist[prev] + 1 == dist[node]).
        // `order` is BFS discovery order — every node's predecessors precede it, so a
        // bottom-up pass over it computes path counts / enumerations.
        // A new generation retires every stamp from the previous source. Wrapping would make
        // a stale stamp read as current, so the one wrap in 4 billion sources clears instead.
        if bfs_gen == u32::MAX {
            seen.fill(0);
            bfs_gen = 0;
        }
        bfs_gen += 1;
        seen[slot(start)] = bfs_gen;
        bfs_dist[slot(start)] = 0;
        if need_preds {
            preds.clear();
            preds.open(start);
        }
        order.clear();
        order.push(start);
        q.clear();
        q.push_back(start);
        // Edges that CLOSE a cycle back to `start` as `(len, tail, eid)` where `len =
        // dist[tail] + 1`. A `+`-style (min >= 1) quantifier treats the source as a
        // valid endpoint at the shortest such length (a cycle) — standard BFS never
        // re-reaches `start`, so collect the closing edges here.
        cycle_edges.clear();
        // Early-stop bookkeeping (a no-op when `target_bits` is None).
        let mut remaining = remaining_init;
        let mut stop_dist: Option<u32> = None;
        if let Some(bits) = &target_bits {
            if bits[start as usize] && remaining > 0 {
                remaining -= 1;
                if remaining == 0 {
                    stop_dist = Some(0); // source IS the only target — nothing to explore
                }
            }
        }
        while let Some(v) = q.pop_front() {
            // Every queued node was stamped when it was discovered; the `FnvMap` this
            // replaced would have PANICKED on a miss, so the invariant gets an assertion
            // rather than silently reading a previous source's distance.
            debug_assert_eq!(seen[slot(v)], bfs_gen, "dequeued an unstamped node");
            let dv = bfs_dist[slot(v)];
            // All targets settled and their predecessors (depth < D) fully dequeued: any
            // node at depth >= D is beyond every target and would be filtered out anyway.
            if stop_dist.is_some_and(|d| dv >= d) {
                break;
            }
            if max.is_some_and(|m| dv >= m) {
                continue; // hop cap: do not expand past `max`
            }
            // `store.out`/`inc` already return `&[Adj]`, so copying both into a fresh Vec for
            // EVERY dequeued vertex was pure waste: the profile that nominated the distance map
            // put 5.0% of worker samples in `copy_nonoverlapping<Adj>` and 5.0% more in
            // malloc/free. Chaining the two slices preserves the order exactly -- out then inc
            // -- which `Dir::Both` depends on, because BFS discovery order decides which
            // predecessor is recorded first and therefore which shortest path is reported.
            let out_adj: &[crate::store::Adj] = if walk_out { store.out(v) } else { &[] };
            let in_adj: &[crate::store::Adj] = if walk_in { store.inc(v) } else { &[] };
            for &a in out_adj.iter().chain(in_adj.iter()) {
                if !edge_carries_wanted(store, &a, &want) || !edge_pred_ok(edge_pred, store, a.eid)
                {
                    continue;
                }
                if min >= 1 && a.nbr == start {
                    cycle_edges.push((dv + 1, v, a.eid));
                }
                let nbr = slot(a.nbr);
                match (seen[nbr] == bfs_gen).then(|| bfs_dist[nbr]) {
                    None => {
                        seen[nbr] = bfs_gen;
                        bfs_dist[nbr] = dv + 1;
                        if need_preds {
                            preds.open(a.nbr);
                            preds.push(a.nbr, v, a.eid);
                        }
                        order.push(a.nbr);
                        q.push_back(a.nbr);
                        // First time we reach a target: once all are found, the deepest is
                        // at `dv + 1`, so stop after the current (depth `dv`) level drains.
                        if let Some(bits) = &target_bits {
                            if bits[a.nbr as usize] && remaining > 0 {
                                remaining -= 1;
                                if remaining == 0 {
                                    stop_dist = Some(dv + 1);
                                }
                            }
                        }
                    }
                    // Another edge onto a node at its shortest distance — a second
                    // shortest-path predecessor.
                    Some(dn) if dn == dv + 1 && need_preds => {
                        preds.push(a.nbr, v, a.eid);
                    }
                    _ => {}
                }
            }
        }

        // `ALL` without lineage: emit each endpoint as many times as it has distinct
        // shortest paths (count DP over `order`).
        let mut pcount: FnvMap<u32, u64> = FnvMap::default();
        if matches!(selector, ShortestSelector::All) && !track {
            pcount.insert(start, 1);
            for &node in &order {
                if node == start {
                    continue;
                }
                let c = preds
                    .preds_of(node)
                    .map(|(p, _)| pcount.get(&p).copied().unwrap_or(0))
                    .sum();
                pcount.insert(node, c);
            }
        }

        for &node in &order {
            debug_assert_eq!(
                seen[slot(node)],
                bfs_gen,
                "BFS order holds an unstamped node"
            );
            let dn = bfs_dist[slot(node)];
            if dn < min {
                continue; // a `+` quantifier (min 1) excludes the zero-length seed
            }
            match selector {
                // `ShortestK` returned early to `shortest_k_path`; only Any/All here.
                ShortestSelector::ShortestK { .. } => unreachable!("ShortestK routed away"),
                ShortestSelector::Any => {
                    keep.push(row);
                    ends.push(node);
                    if track {
                        if count_only {
                            // `dn` IS the hop count, so the size is known without walking back
                            // through `preds` at all. The output path is the input row's path
                            // plus `dn` nodes and `dn` edges.
                            let lin = batch.lineage.as_ref().expect("track");
                            push_counts(
                                lin.node_count_at(row) + dn as usize,
                                lin.edge_count_at(row) + dn as usize,
                                &mut elem_counts,
                                &mut path_offsets,
                                &mut path_edge_offsets,
                            );
                        } else {
                            first_pred_chain_into(
                                node,
                                start,
                                &preds,
                                &mut chain_buf,
                                &mut echain_buf,
                            );
                            push_path(
                                batch,
                                row,
                                &chain_buf,
                                &echain_buf,
                                &mut path_values,
                                &mut path_offsets,
                                &mut path_edges,
                                &mut path_edge_offsets,
                                count_only.then_some(&mut elem_counts),
                            );
                        }
                    }
                }
                ShortestSelector::All => {
                    if track {
                        for (chain, echain) in enumerate_shortest_paths(node, start, &preds) {
                            keep.push(row);
                            ends.push(node);
                            push_path(
                                batch,
                                row,
                                &chain,
                                &echain,
                                &mut path_values,
                                &mut path_offsets,
                                &mut path_edges,
                                &mut path_edge_offsets,
                                count_only.then_some(&mut elem_counts),
                            );
                        }
                    } else {
                        for _ in 0..pcount.get(&node).copied().unwrap_or(0) {
                            keep.push(row);
                            ends.push(node);
                        }
                    }
                }
            }
        }

        // A `+`-style (min >= 1) quantifier admits the SOURCE as an endpoint at the
        // shortest CYCLE length back to it — the length-0 self-path is excluded, so
        // `start` re-reached via a non-trivial path is its shortest match. The global
        // shortest cycle = min over closing edges `tail -> start` of `dist[tail] + 1`.
        if min >= 1 {
            if let Some(cyc) = cycle_edges.iter().map(|&(d, _, _)| d).min() {
                if cyc >= min && max.is_none_or(|m| cyc <= m) {
                    match selector {
                        ShortestSelector::ShortestK { .. } => unreachable!("ShortestK routed away"),
                        ShortestSelector::Any => {
                            keep.push(row);
                            ends.push(start);
                            if track {
                                let &(_, tail, eid) =
                                    cycle_edges.iter().find(|&&(d, _, _)| d == cyc).unwrap();
                                let (mut chain, mut echain) = first_pred_chain(tail, start, &preds);
                                chain.push(start);
                                echain.push(eid);
                                push_path(
                                    batch,
                                    row,
                                    &chain,
                                    &echain,
                                    &mut path_values,
                                    &mut path_offsets,
                                    &mut path_edges,
                                    &mut path_edge_offsets,
                                    count_only.then_some(&mut elem_counts),
                                );
                            }
                        }
                        ShortestSelector::All => {
                            for &(_, tail, eid) in cycle_edges.iter().filter(|&&(d, _, _)| d == cyc)
                            {
                                if track {
                                    for (mut chain, mut echain) in
                                        enumerate_shortest_paths(tail, start, &preds)
                                    {
                                        chain.push(start);
                                        echain.push(eid);
                                        keep.push(row);
                                        ends.push(start);
                                        push_path(
                                            batch,
                                            row,
                                            &chain,
                                            &echain,
                                            &mut path_values,
                                            &mut path_offsets,
                                            &mut path_edges,
                                            &mut path_edge_offsets,
                                            count_only.then_some(&mut elem_counts),
                                        );
                                    }
                                } else {
                                    for _ in 0..pcount.get(&tail).copied().unwrap_or(1) {
                                        keep.push(row);
                                        ends.push(start);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut slots: Vec<Col> = batch.slots.iter().map(|c| c.gather(&keep)).collect();
    slots.push(Col::Nodes(ends));
    let mut out = Batch::of(slots);
    if track {
        let rows_plus1 = path_offsets.len();
        out.lineage = Some(Lineage {
            values: path_values,
            offsets: path_offsets,
            edges: path_edges,
            edge_offsets: path_edge_offsets,
            steps: Vec::new(),
            step_tag: Vec::new(),
            step_off: vec![0; rows_plus1],
            elem_counts,
        });
    }
    Ok(out)
}

/// A per-hop edge predicate (`-[e:R WHERE …]->`): TRUE (traverse) when there is no
/// predicate, else evaluate it over a one-row batch holding just the edge at slot 0.
/// A false / null / faulting predicate blocks the edge.
pub(super) fn edge_pred_ok(pred: Option<&Expr>, store: &Store, eid: u32) -> bool {
    match pred {
        None => true,
        Some(p) => {
            let mini = Batch::of(vec![Col::Edges(vec![eid])]);
            eval(p, store, &mini)
                .map(|c| c.value_at(0).is_true())
                .unwrap_or(false)
        }
    }
}

/// Endpoint → its trails as `(length, node chain, edge chain)`, in discovery order.
type TrailsByEnd = FnvMap<u32, Vec<(u32, Vec<u32>, Vec<u32>)>>;

/// The two per-source guards on `SHORTEST k`'s trail enumeration, which both WALKS and HOLDS:
/// hops taken (`limits.trail_hops`, the stall guard) and trails held (`limits.trail_rows`, the OOM
/// guard). Each starts at its limit PLUS ONE and the enumeration stops when either reaches zero, so a
/// limit of N admits exactly N, as every other route's `> limit` test does (item 3720).
pub(super) struct TrailBudget {
    pub(super) rows_left: u64,
    pub(super) hops_left: u64,
}

impl TrailBudget {
    fn spent(&self) -> bool {
        self.rows_left == 0 || self.hops_left == 0
    }
}

/// `SHORTEST k [GROUP]` (k >= 2): enumerate every TRAIL from each source (no edge
/// reuse → finite), group by endpoint, order each endpoint's trails by (length,
/// discovery), then keep the first `k` (plain) or every trail whose length is among
/// the `k` smallest distinct lengths (`group`). Mirrors the TS engine's `shortest_k_walk`;
/// the endpoint's own label/property filter is a `Filter` above this, so it selects
/// k per endpoint here and the filter narrows afterward.
#[allow(clippy::too_many_arguments)]
pub(super) fn shortest_k_path(
    batch: &Batch,
    store: &Store,
    from: usize,
    dir: Dir,
    want: &[u32],
    min: u32,
    max: Option<u32>,
    k: u32,
    group: bool,
    edge_pred: Option<&Expr>,
    // Forwarded from [`shortest_path`], which is this function's only caller. `SHORTEST k`
    // shares `Plan::ShortestPath`, so the optimizer's mark already covers it; only the
    // forwarding was missing. Unlike the BFS, the trails here are CLONED into `per_end` by
    // `collect_trails` whatever the plan reads, so this saves the final copy out, not the
    // enumeration — measured 115,275us -> 83,119us at 599,998 rows, which lands within 4.6%
    // of a lineage-free control.
    path_need: crate::ir::PathNeed,
) -> Result<Batch, String> {
    let empty = || {
        let mut slots: Vec<Col> = batch.slots.iter().map(|_| Col::Nodes(vec![])).collect();
        slots.push(Col::Nodes(vec![]));
        Batch::of(slots)
    };
    let Col::Nodes(src) = batch.slot(from) else {
        return Ok(empty());
    };
    let track = batch.lineage.is_some();
    let count_only = matches!(path_need, crate::ir::PathNeed::CountOnly);
    let cap = max.unwrap_or(u32::MAX);
    let mut keep = Vec::new();
    let mut ends = Vec::new();
    let mut bufs = PathBufs::new();
    for (row, &start) in src.iter().enumerate() {
        guard_path_growth(keep.len(), bufs.values.len() + bufs.edges.len(), store)?;
        // endpoint -> its trails as (length, node chain, edge chain) in discovery
        // (DFS) order — the same order the stable length sort tie-breaks on.
        let mut per_end: TrailsByEnd = FnvMap::default();
        let mut node_stack = vec![start];
        let mut edge_stack: Vec<u32> = Vec::new();
        let mut used: Vec<u32> = Vec::new();
        // The materialized-trail ceiling (`limits.trail_rows`, the OOM guard), applied per source
        // row exactly as the var-length guard is (item 373). Before this, `SHORTEST k` was the one
        // traversal shape with no bound on how many trails it could materialize. It counts
        // trails HELD, so it is the row knob. It also WALKS, so it counts hops too (item 3720):
        // before, a walk that held few trails ran unbounded, and a limit of N admitted N - 1 trails.
        let budget = store.limits().trail_rows;
        let hops = store.limits().trail_hops;
        let mut left = TrailBudget {
            rows_left: budget.saturating_add(1),
            hops_left: hops.saturating_add(1),
        };

        collect_trails(
            store,
            start,
            0,
            min,
            cap,
            dir,
            want,
            edge_pred,
            &mut used,
            &mut node_stack,
            &mut edge_stack,
            &mut per_end,
            &mut left,
        );

        if left.hops_left == 0 {
            return Err(format!(
                "E_RESOURCE_EXHAUSTED: shortest-path trail enumeration exceeded the trail limit \
                 of {hops} hops from a single source; add a tighter bound/`LIMIT`, make the \
                 pattern more selective, or raise the limit (limits.trailHops)"
            ));
        }
        if left.rows_left == 0 {
            return Err(format!(
                "E_RESOURCE_EXHAUSTED: shortest-path trail enumeration exceeded the trail limit \
                 of {budget} trails from a single source; add a tighter bound/`LIMIT`, make the \
                 pattern more selective, or raise the limit (limits.trailRows)"
            ));
        }
        let mut end_ids: Vec<u32> = per_end.keys().copied().collect();
        end_ids.sort_unstable();
        for end in end_ids {
            let mut paths = per_end.remove(&end).unwrap();
            paths.sort_by_key(|(len, _, _)| *len); // stable: discovery order within a length
            let selected: Vec<(Vec<u32>, Vec<u32>)> = if group {
                // Keep every trail at or below the k-th smallest DISTINCT length.
                let mut distinct: Vec<u32> = Vec::new();
                for (len, _, _) in &paths {
                    if distinct.last() != Some(len) {
                        distinct.push(*len);
                    }
                }
                match distinct
                    .get((k as usize).min(distinct.len()).saturating_sub(1))
                    .copied()
                {
                    Some(cut) => paths
                        .into_iter()
                        .filter(|(l, _, _)| *l <= cut)
                        .map(|(_, n, e)| (n, e))
                        .collect(),
                    None => Vec::new(),
                }
            } else {
                paths
                    .into_iter()
                    .take(k as usize)
                    .map(|(_, n, e)| (n, e))
                    .collect()
            };
            for (nodes, edges) in selected {
                keep.push(row);
                ends.push(end);
                if track {
                    push_path(
                        batch,
                        row,
                        &nodes,
                        &edges,
                        &mut bufs.values,
                        &mut bufs.offsets,
                        &mut bufs.edges,
                        &mut bufs.edge_offsets,
                        count_only.then_some(&mut bufs.elem_counts),
                    );
                }
            }
        }
    }
    let mut slots: Vec<Col> = batch.slots.iter().map(|c| c.gather(&keep)).collect();
    slots.push(Col::Nodes(ends));
    let mut out = Batch::of(slots);
    if track {
        let rows_plus1 = bufs.offsets.len();
        out.lineage = Some(Lineage {
            values: bufs.values,
            offsets: bufs.offsets,
            edges: bufs.edges,
            edge_offsets: bufs.edge_offsets,
            steps: Vec::new(),
            step_tag: Vec::new(),
            step_off: vec![0; rows_plus1],
            elem_counts: bufs.elem_counts,
        });
    }
    Ok(out)
}

/// Record row `i`'s path SIZE without its elements, keeping `offsets` / `edge_offsets`
/// honest: they stay a prefix-sum over the EMPTY value vectors, so `path_at` / `edges_at`
/// return an empty slice rather than slicing out of range. That is the difference between
/// this and carrying the lengths IN the offsets, which would have made an ordinary `WHERE`
/// after a shortest path panic inside `Lineage::gather`.
fn push_counts(
    nodes: usize,
    edges: usize,
    elem_counts: &mut Vec<(u32, u32)>,
    path_offsets: &mut Vec<usize>,
    path_edge_offsets: &mut Vec<usize>,
) {
    elem_counts.push((
        u32::try_from(nodes).unwrap_or(u32::MAX),
        u32::try_from(edges).unwrap_or(u32::MAX),
    ));
    path_offsets.push(0);
    path_edge_offsets.push(0);
}

/// Enumerate every TRAIL (no edge reused) from the source, recording each at every
/// length in `min..=max` into `per_end` keyed by its current endpoint, with the full
/// node/edge chain. `used` holds the on-path edge ids; `node_stack`/`edge_stack` the
/// chain source..`v`. See [`shortest_k_path`].
///
/// `budget` is the remaining number of trails this enumeration may record, and it is **load
/// bearing, not defensive** (audit item 373). The recursion's only other bound is "a trail may
/// not reuse an edge", i.e. depth <= edge count — which bounds DEPTH and says nothing about the
/// NUMBER of trails, and the number of edge-disjoint trails is superexponential. With an
/// unbounded quantifier (`*` / `+`) `max` is effectively the edge count, so a **20-node, 60-edge
/// graph exhausted a 4 GB cap** and took the process down, every trail being `clone`d into
/// `per_end` on the way.
///
/// The BFS selectors (`Any` / `All`) were always guarded by the trail limit; `SHORTEST k` routes
/// to [`shortest_k_path`] and so around that guard entirely. Decrementing here puts the two on
/// the same ceiling. The caller raises `E_RESOURCE_EXHAUSTED` when it comes back at zero, so the
/// query FAULTS where it used to take the process with it.
#[allow(clippy::too_many_arguments)]
pub(super) fn collect_trails(
    store: &Store,
    v: u32,
    len: u32,
    min: u32,
    max: u32,
    dir: Dir,
    want: &[u32],
    edge_pred: Option<&Expr>,
    used: &mut Vec<u32>,
    node_stack: &mut Vec<u32>,
    edge_stack: &mut Vec<u32>,
    per_end: &mut TrailsByEnd,
    budget: &mut TrailBudget,
) {
    if budget.spent() {
        return;
    }
    if len >= min {
        budget.rows_left -= 1;
        if budget.rows_left == 0 {
            return; // one trail over the cap: refuse rather than hold it
        }
        per_end
            .entry(v)
            .or_default()
            .push((len, node_stack.clone(), edge_stack.clone()));
    }
    if len == max {
        return;
    }
    // OUT then IN adjacency, matching the walkers' emission order; a trail forbids
    // reusing an edge, which also bounds the recursion (depth <= edge count).
    let out: &[crate::store::Adj] = if matches!(dir, Dir::Out | Dir::Both) {
        store.out(v)
    } else {
        &[]
    };
    let inc: &[crate::store::Adj] = if matches!(dir, Dir::In | Dir::Both) {
        store.inc(v)
    } else {
        &[]
    };
    let drop_loop = matches!(dir, Dir::Both);
    for (is_inc, a) in out
        .iter()
        .map(|a| (false, a))
        .chain(inc.iter().map(|a| (true, a)))
    {
        if !edge_carries_wanted(store, a, want)
            || used.contains(&a.eid)
            || !edge_pred_ok(edge_pred, store, a.eid)
        {
            continue;
        }
        if is_inc && drop_loop && a.nbr == v {
            continue;
        }
        // A hop, counted where the TS walker counts one: after the type, predicate and reuse
        // tests, which are free.
        budget.hops_left -= 1;
        if budget.hops_left == 0 {
            return;
        }
        used.push(a.eid);
        node_stack.push(a.nbr);
        edge_stack.push(a.eid);
        collect_trails(
            store,
            a.nbr,
            len + 1,
            min,
            max,
            dir,
            want,
            edge_pred,
            used,
            node_stack,
            edge_stack,
            per_end,
            budget,
        );
        used.pop();
        node_stack.pop();
        edge_stack.pop();

        // Unwind the whole DFS once the budget is gone rather than finishing this node's
        // remaining neighbours: the caller is going to fault, and every further trail is work
        // thrown away.
        if budget.spent() {
            return;
        }
    }
}

/// The single shortest path start..node via the FIRST predecessor of each node (the
/// BFS-tree parent) — the representative `ANY SHORTEST` keeps. Returns the node chain
/// (start..node inclusive) and its edge chain. `node == start` gives `([start], [])`.
/// The shortest-path predecessor DAG as a flat arena plus an intrusive per-node list,
/// replacing `FnvMap<u32, Vec<(u32, u32)>>`.
///
/// That map allocated ONE `Vec` per discovered node per source. The profile taken after item
/// 2394 put 14.0% of worker samples in the allocator under `shortest_path` -- MORE than the
/// 7.9% still left in hashing -- and this is where those allocations were. Here a whole source
/// costs one `clear()` and the arena keeps its capacity across sources.
///
/// `head`/`tail` are indexed by vertex slot and are meaningful only where the BFS has stamped
/// the node as seen for the current generation, so they need no stamp of their own and their
/// initial contents never matter -- which lets both be `vec![0; n]`, an `alloc_zeroed` whose
/// pages fault in only as the walk reaches them.
///
/// Appending at the TAIL is load-bearing rather than a detail. `first_pred_chain` takes the
/// FIRST recorded predecessor, and that choice decides which of several equally-short paths
/// `ANY SHORTEST` reports; a prepending list would reverse it silently. Two tests exist for
/// exactly that: `the_reused_chain_buffer_picks_the_same_branch` and
/// `the_undirected_bfs_walks_out_adjacency_before_in`.
pub(super) struct PredDag {
    head: Vec<u32>,
    tail: Vec<u32>,
    /// `(pred, eid, next)`, where `next == u32::MAX` ends a node's chain.
    arena: Vec<(u32, u32, u32)>,
}

impl PredDag {
    /// `slots` counts the vertex slots PLUS the one reserved for the `u32::MAX` OPTIONAL/NULL
    /// sentinel, for the reason item 2393 records: a map is total where an array is partial.
    pub(super) fn with_slots(slots: usize) -> Self {
        Self {
            head: vec![0; slots],
            tail: vec![0; slots],
            arena: Vec::new(),
        }
    }

    fn slot(&self, v: u32) -> usize {
        if v == u32::MAX {
            self.head.len() - 1
        } else {
            v as usize
        }
    }

    /// Retire the previous source's entries. The arena keeps its capacity.
    fn clear(&mut self) {
        self.arena.clear();
    }

    /// Discovery: `v` is reachable and has no predecessors recorded yet this generation.
    /// Must run before the first [`PredDag::push`] for `v`.
    pub(super) fn open(&mut self, v: u32) {
        let i = self.slot(v);
        self.head[i] = u32::MAX;
        self.tail[i] = u32::MAX;
    }

    /// Record `pred -[eid]-> v` as a shortest-path predecessor, AFTER any already recorded.
    pub(super) fn push(&mut self, v: u32, pred: u32, eid: u32) {
        let i = self.slot(v);
        let idx = u32::try_from(self.arena.len()).unwrap_or(u32::MAX);
        self.arena.push((pred, eid, u32::MAX));
        let t = self.tail[i];
        if t == u32::MAX {
            self.head[i] = idx;
        } else {
            self.arena[t as usize].2 = idx;
        }
        self.tail[i] = idx;
    }

    /// The FIRST recorded predecessor of `v`, which is the one the chain walk follows.
    pub(super) fn first(&self, v: u32) -> Option<(u32, u32)> {
        let h = self.head[self.slot(v)];
        if h == u32::MAX {
            return None;
        }
        let (pred, eid, _) = self.arena[h as usize];
        Some((pred, eid))
    }

    /// Every recorded predecessor of `v`, in the order they were recorded.
    pub(super) fn preds_of(&self, v: u32) -> impl Iterator<Item = (u32, u32)> + '_ {
        let mut cur = self.head[self.slot(v)];
        std::iter::from_fn(move || {
            if cur == u32::MAX {
                return None;
            }
            let (pred, eid, next) = self.arena[cur as usize];
            cur = next;
            Some((pred, eid))
        })
    }
}

pub(super) fn first_pred_chain(node: u32, start: u32, preds: &PredDag) -> (Vec<u32>, Vec<u32>) {
    let mut chain = Vec::new();
    let mut echain = Vec::new();
    first_pred_chain_into(node, start, preds, &mut chain, &mut echain);
    (chain, echain)
}

/// [`first_pred_chain`] writing into caller-owned buffers, so a per-row emit loop
/// allocates once rather than twice per row. The BFS emits one row per reachable target,
/// so on a whole-graph shortest path that was two `Vec`s per (source, target) pair —
/// measured as the larger half of the path-projection cost.
pub(super) fn first_pred_chain_into(
    node: u32,
    start: u32,
    preds: &PredDag,
    chain: &mut Vec<u32>,
    echain: &mut Vec<u32>,
) {
    chain.clear();
    echain.clear();
    chain.push(node);
    let mut cur = node;
    while cur != start {
        let Some((prev, e)) = preds.first(cur) else {
            // Unreachable while `cur != start` on a chain the BFS built, and a BREAK rather
            // than a panic: the `FnvMap` form indexed and would have panicked here.
            break;
        };
        echain.push(e);
        cur = prev;
        chain.push(cur);
    }
    chain.reverse();
    echain.reverse();
}

/// Every distinct shortest path start..node through the predecessor DAG, each as a
/// (node chain start..node, edge chain) pair. Exponential on a wide lattice — the
/// same cost the TS engine's `enumerate_shortest_paths` pays; no case in scope hits it.
pub(super) fn enumerate_shortest_paths(
    node: u32,
    start: u32,
    preds: &PredDag,
) -> Vec<(Vec<u32>, Vec<u32>)> {
    if node == start {
        return vec![(vec![start], Vec::new())];
    }
    let mut out = Vec::new();
    for (prev, e) in preds.preds_of(node) {
        for (mut chain, mut echain) in enumerate_shortest_paths(prev, start, preds) {
            chain.push(node);
            echain.push(e);
            out.push((chain, echain));
        }
    }
    out
}

/// Append one shortest-path row's lineage: the input row's carried path (ending at
/// `start`) followed by the reconstructed `start..node` chain and its edges.
#[allow(clippy::too_many_arguments)]
/// The four parallel buffers a [`Lineage`] is assembled from, seeded with the
/// leading `0` offset each side needs. Shared by the var-length DFS to accumulate a
/// per-emitted-row path.
struct PathBufs {
    values: Vec<Value>,
    offsets: Vec<usize>,
    edges: Vec<Value>,
    edge_offsets: Vec<usize>,
    /// Non-empty when the plan reads only the path's SIZE: the chains are still walked (the
    /// DFS's stacks ARE the chain), but they are never copied out. That copy is what a
    /// size-only read was paying for — measured 58,891us -> 22,662us at 599,998 rows.
    elem_counts: Vec<(u32, u32)>,
}

impl PathBufs {
    fn new() -> Self {
        Self {
            values: Vec::new(),
            offsets: vec![0],
            edges: Vec::new(),
            edge_offsets: vec![0],
            elem_counts: Vec::new(),
        }
    }
}

/// Incremental anti-runaway guard for the shortest-path family. Unlike
/// [`super::guard_intermediate`], which reads `batch.rows()` once the batch already
/// exists, this is checked ONCE PER INPUT ROW while the output is still accumulating —
/// because for these operators the batch *is* the allocation that fails. A whole-graph
/// `ANY SHORTEST` emits one row per (source, reachable target), so its output is
/// quadratic in node count; measured on a degree-3 fixture, 4,000 nodes peaked at
/// 10.4 GB and 6,000 nodes was OOM-killed at 16 GB.
///
/// The unit is materialized VALUES, not rows, because rows badly mispredict the cost
/// when a path is projected: at 4,000 nodes the same query was 15.1M rows but 110.5M
/// path elements, and peak tracked the elements (~94 bytes each), not the rows. Row
/// count alone would not even have reached the default 50,000,000 ceiling before the
/// OOM (34M rows at the 6,000-node kill), so a row-counting guard could not fire in
/// time. Counting values is just as portable a unit as counting rows — both are exact
/// integers, identical on 32- and 64-bit targets.
///
/// Overshoot is bounded by one input row's contribution, which is why the check is at
/// the top of the row loop rather than at every emit: one row costs a single source's
/// reach, and checking per emit would put a branch on the hot path for no benefit.
pub(super) fn guard_path_growth(rows: usize, values: usize, store: &Store) -> Result<(), String> {
    let cap = store.limits().intermediate;
    let total = rows as u64 + values as u64;
    if total > cap {
        return Err(format!(
            "E_RESOURCE_EXHAUSTED: a shortest-path traversal materialized {total} values \
             ({rows} rows plus {values} path elements), exceeding the limit of {cap}. An \
             unbounded shortest path over every source emits one row per reachable target, \
             which is quadratic in the graph size — anchor the source or the endpoint (a \
             `WHERE` on either end bounds the search), project fewer path elements, or raise \
             the intermediate limit."
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn push_path(
    batch: &Batch,
    row: usize,
    chain: &[u32],
    echain: &[u32],
    path_values: &mut Vec<Value>,
    path_offsets: &mut Vec<usize>,
    path_edges: &mut Vec<Value>,
    path_edge_offsets: &mut Vec<usize>,
    // `Some(counts)` records the path's SIZE instead of its elements. Threaded here rather
    // than branched at each call site on purpose: `shortest_path` emits from five places (the
    // Any and All arms, plus three in the cycle-closing block), and a mode handled per site is
    // a mode one site forgets. It did — `elem_counts` ran short of the row count and `gather`
    // indexed out of bounds, caught by the raw-vs-optimized fuzzer on its first run.
    counts: Option<&mut Vec<(u32, u32)>>,
) {
    let lin = batch.lineage.as_ref().expect("track");
    if let Some(counts) = counts {
        push_counts(
            lin.node_count_at(row) + chain.len() - 1,
            lin.edge_count_at(row) + echain.len(),
            counts,
            path_offsets,
            path_edge_offsets,
        );
        return;
    }
    path_values.extend_from_slice(lin.path_at(row));
    for &n in &chain[1..] {
        path_values.push(Value::Num(f64::from(n)));
    }
    path_offsets.push(path_values.len());
    path_edges.extend_from_slice(lin.edges_at(row));
    for &e in echain {
        path_edges.push(Value::Num(f64::from(e)));
    }
    path_edge_offsets.push(path_edges.len());
}
