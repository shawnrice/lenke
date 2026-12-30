//! Which live queries a change can affect (docs/design/live-query-skipping.md).
//!
//! A watched query keeps its FOOTPRINT: the nodes its patterns start from, and every node reached from those by the
//! patterns' edges, whatever labels and properties they turned out to have. Its rows can only change when
//!
//! - a node in the footprint is touched. An edge that comes or goes, or gets another property, touches both its ends. So
//!   the first new edge on the path of a new match touches a node that was already visited; or
//! - a touched node passes the condition of a start now, and so may be a start that is not in the footprint.
//!
//! A query that is not understood is not watched, and its host reruns it on every change as before.

use crate::exec::fnv;
use crate::ir::{CompareOp, Dir, Expr, Plan};
use crate::ndjson::{self, field, Json};
use crate::store::Store;
use crate::value::Value;

/// A larger footprint is not kept.
const MAX_NODES: usize = 5_000;

/// When more are touched between two looks, each query is rerun rather than compared with them.
const MAX_TOUCHED: usize = 5_000;

/// The nodes touched since the last look.
#[derive(Clone, Debug, Default)]
pub(crate) struct Touched {
    /// More was touched than is known.
    pub all: bool,
    pub nodes: fnv::Set<u32>,
}

struct Watch {
    /// One plan per start of a pattern. Each gives the touched nodes that pass its condition when a seed of just those is
    /// put under it.
    starts: Vec<Start>,
    /// Sorted.
    nodes: Vec<u32>,
}

/// The watched queries of one store.
#[derive(Default)]
pub struct Watches {
    next: u64,
    list: std::collections::BTreeMap<u64, Watch>,
}

/// A clone of the store is another graph, that nobody watches yet.
impl Clone for Watches {
    fn clone(&self) -> Self {
        Self::default()
    }
}

/// Where a pattern starts: the nodes with `label` that `tests` all hold for, and with one of `ext_ids` if given.
#[derive(Clone, Default)]
struct Start {
    label: Option<String>,
    ext_ids: Option<Vec<String>>,
    /// They read slot 0 only.
    tests: Vec<Expr>,
    /// Whether an index finds them, and no scan.
    seek: bool,
}

struct Hop {
    from: usize,
    dir: Dir,
    edge_label: Vec<String>,
}

/// A set of nodes a column can hold.
enum Set {
    Start(Start),
    Hop(Hop),
}

/// The nodes a plan visits, as sets that each come from an earlier one.
#[derive(Default)]
struct Shape {
    sets: Vec<Set>,
}

/// What each column of a plan's rows holds: a node of the set with that number, or anything else.
type Slots = Vec<Option<usize>>;

impl Shape {
    /// `outer` is what a `Row` starts with. `None` when the plan may read a node that is in none of the sets.
    fn slots(&mut self, plan: &Plan, outer: &[Option<usize>]) -> Option<Slots> {
        let seek = |label: &Option<String>, tests: Vec<Expr>| Start {
            label: label.clone(),
            ext_ids: None,
            seek: !tests.is_empty(),
            tests,
        };
        let bound = |key: &str, op: CompareOp, value: &Value| Expr::Compare {
            op,
            left: Box::new(Expr::Prop {
                slot: 0,
                key: key.to_string(),
            }),
            right: Box::new(Expr::Lit(value.clone())),
        };
        Some(match plan {
            Plan::Row => outer.to_vec(),
            Plan::Scan { label } => self.start(seek(label, Vec::new())),
            Plan::IndexSeek { label, key, value } => {
                self.start(seek(label, vec![bound(key, CompareOp::Eq, value)]))
            }
            Plan::RangeSeek {
                label,
                key,
                op,
                value,
                upper,
            } => {
                let mut tests = vec![bound(key, *op, value)];
                tests.extend(upper.iter().map(|(op, v)| bound(key, *op, v)));
                self.start(seek(label, tests))
            }
            Plan::NodeSeed { ext_ids, label, .. } => {
                let mut start = seek(label, Vec::new());
                start.ext_ids = Some(ext_ids.clone());
                start.seek = true;
                self.start(start)
            }
            Plan::Filter { input, pred } => {
                let slots = self.slots(input, outer)?;
                let sets = self.sets.len();
                self.expr(pred, &slots)?;
                // Straight over a start, and without a pattern of its own, it says which nodes are starts.
                if is_start(input) && self.sets.len() == sets {
                    if let Some(Set::Start(s)) = self.sets.last_mut() {
                        s.tests.push(pred.clone());
                    }
                }
                slots
            }
            Plan::Expand {
                input,
                from,
                dir,
                edge_label,
                bind_edge,
                ..
            } => {
                let slots = self.slots(input, outer)?;
                self.hop(slots, *from, *dir, edge_label, *bind_edge)?
            }
            Plan::OptionalExpand {
                input,
                from,
                dir,
                edge_label,
                keep_source: false,
                bind_edge,
                landing_pred,
            } => {
                let slots = self.slots(input, outer)?;
                let slots = self.hop(slots, *from, *dir, edge_label, *bind_edge)?;
                if let Some(p) = landing_pred {
                    self.expr(p, &slots)?;
                }
                slots
            }
            Plan::Join { left, right, .. } => {
                let mut slots = self.slots(left, outer)?;
                slots.extend(self.slots(right, outer)?);
                slots
            }
            Plan::Union { left, right, .. } => {
                // A column can hold nodes from either side, so nothing may start from it.
                let slots = self.slots(left, outer)?;
                self.slots(right, outer)?;
                vec![None; slots.len()]
            }
            Plan::Project { input, items } => {
                let slots = self.slots(input, outer)?;
                self.all(items.iter().map(|i| &i.1), &slots)?;
                let kept = |e: &Expr| match e {
                    Expr::Slot(s) => slots.get(*s).copied().flatten(),
                    _ => None,
                };
                items.iter().map(|i| kept(&i.1)).collect()
            }
            Plan::Aggregate { input, keys, aggs } => {
                let slots = self.slots(input, outer)?;
                self.all(keys.iter().map(|k| &k.1), &slots)?;
                self.all(aggs.iter().filter_map(|a| a.arg.as_ref()), &slots)?;
                vec![None; keys.len() + aggs.len()]
            }
            Plan::OrderPage { input, keys, .. } => {
                let slots = self.slots(input, outer)?;
                self.all(keys.iter().map(|k| &k.expr), &slots)?;
                slots
            }
            Plan::Distinct { input } => self.slots(input, outer)?,
            // Writes, paths of several hops, algorithms, nested `CALL`s, and whatever is added later.
            _ => return None,
        })
    }

    fn start(&mut self, start: Start) -> Slots {
        self.sets.push(Set::Start(start));
        vec![Some(self.sets.len() - 1)]
    }

    fn hop(
        &mut self,
        mut slots: Slots,
        from: usize,
        dir: Dir,
        edge_label: &[String],
        bind_edge: bool,
    ) -> Option<Slots> {
        let from = slots.get(from).copied().flatten()?;
        self.sets.push(Set::Hop(Hop {
            from,
            dir,
            edge_label: edge_label.to_vec(),
        }));
        if bind_edge {
            slots.push(None);
        }
        slots.push(Some(self.sets.len() - 1));
        Some(slots)
    }

    fn all<'e>(
        &mut self,
        mut exprs: impl Iterator<Item = &'e Expr>,
        slots: &[Option<usize>],
    ) -> Option<()> {
        exprs.try_for_each(|e| self.expr(e, slots))
    }

    /// Whether `e` depends on nothing but the elements that are bound and the sets, to which it adds its own patterns'.
    fn expr(&mut self, e: &Expr, slots: &[Option<usize>]) -> Option<()> {
        match e {
            Expr::Slot(_)
            | Expr::IsLabeled { .. }
            | Expr::Prop { .. }
            | Expr::PropertyExists { .. }
            | Expr::Lit(_) => Some(()),
            Expr::Not(a)
            | Expr::Field { base: a, .. }
            | Expr::Cast { expr: a, .. }
            | Expr::IsNull { expr: a, .. } => self.expr(a, slots),
            Expr::And(a, b)
            | Expr::Or(a, b)
            | Expr::Xor(a, b)
            | Expr::Compare {
                left: a, right: b, ..
            }
            | Expr::Arith {
                left: a, right: b, ..
            }
            | Expr::Index {
                base: a, index: b, ..
            }
            | Expr::In {
                needle: a,
                haystack: b,
            } => {
                self.expr(a, slots)?;
                self.expr(b, slots)
            }
            Expr::List { items } => self.all(items.iter(), slots),
            Expr::Call { name, args } if PURE.contains(&name.as_str()) => {
                self.all(args.iter(), slots)
            }
            Expr::Case {
                branches,
                otherwise,
            } => {
                self.all(branches.iter().flat_map(|(c, v)| [c, v]), slots)?;
                self.all(otherwise.iter().map(|o| &**o), slots)
            }
            Expr::Record { fields } => self.all(fields.iter().map(|f| &f.1), slots),
            Expr::Exists { body, outer_width } | Expr::CountSubquery { body, outer_width } => {
                // A body's rows start with the outer row and a column that says which one it was.
                let mut outer = slots.get(..*outer_width)?.to_vec();
                outer.push(None);
                self.slots(body, &outer).map(|_| ())
            }
            _ => None,
        }
    }
}

/// Functions of their arguments alone. The temporal ones are left out: without arguments they read the clock.
const PURE: [&str; 40] = [
    "abs",
    "byte_length",
    "ceil",
    "ceiling",
    "char_length",
    "coalesce",
    "concat",
    "contains",
    "element_id",
    "ends_with",
    "exp",
    "floor",
    "head",
    "id",
    "labels",
    "last",
    "left",
    "ln",
    "lower",
    "ltrim",
    "mod",
    "nullif",
    "power",
    "replace",
    "reverse",
    "right",
    "round",
    "rtrim",
    "sign",
    "size",
    "split",
    "sqrt",
    "starts_with",
    "substring",
    "tail",
    "to_string",
    "trim",
    "type",
    "upper",
    "cardinality",
];

fn is_start(plan: &Plan) -> bool {
    match plan {
        Plan::Filter { input, .. } => is_start(input),
        Plan::Scan { .. }
        | Plan::IndexSeek { .. }
        | Plan::RangeSeek { .. }
        | Plan::NodeSeed { .. } => true,
        _ => false,
    }
}

impl Start {
    /// The starts there are now, or those among `only`. `None` when they could not be found.
    fn find(&self, store: &Store, only: Option<&[u32]>) -> Option<Vec<u32>> {
        let ext_ids = match only {
            None => self.ext_ids.clone(),
            Some(nodes) => {
                let mut ids = Vec::with_capacity(nodes.len());
                for &n in nodes {
                    let id = store.node_ext_id_ref(n)?;
                    if store.node_by_ext(id) != Some(n) {
                        return None; // a document gave two nodes this id
                    }
                    if self
                        .ext_ids
                        .as_ref()
                        .is_none_or(|w| w.iter().any(|w| w == id))
                    {
                        ids.push(id.to_string());
                    }
                }
                Some(ids)
            }
        };
        let label = self.label.clone();
        let mut plan = match ext_ids {
            Some(ext_ids) => Plan::NodeSeed {
                ext_ids,
                label,
                scan_order: false,
            },
            None => Plan::Scan { label },
        };
        for pred in &self.tests {
            plan = Plan::Filter {
                input: Box::new(plan),
                pred: pred.clone(),
            };
        }
        let plan = crate::opt::optimize_indexed(plan, store);
        crate::exec::node_slots(&plan, store).ok()?
    }
}

impl Hop {
    fn each(&self, store: &Store, node: u32, mut found: impl FnMut(u32)) {
        let types: Vec<u32> = self
            .edge_label
            .iter()
            .filter_map(|t| store.etype_id(t))
            .collect();
        let out = (self.dir != Dir::In).then(|| store.out(node));
        let inc = (self.dir != Dir::Out).then(|| store.inc(node));
        for a in out.into_iter().chain(inc).flatten() {
            if self.edge_label.is_empty()
                || types.iter().any(|t| store.edge_carries_type(a.eid, *t))
            {
                found(a.nbr);
            }
        }
    }
}

/// The nodes `shape` visits now, sorted. `None` for more than [`MAX_NODES`].
fn visit(store: &Store, shape: &Shape) -> Option<Vec<u32>> {
    let mut all: fnv::Set<u32> = fnv::Set::default();
    let mut sets: Vec<Vec<u32>> = Vec::with_capacity(shape.sets.len());
    for set in &shape.sets {
        let nodes = match set {
            Set::Start(start) => {
                let whole = start.tests.is_empty() && start.ext_ids.is_none();
                if whole && start.size(store) > MAX_NODES {
                    return None;
                }
                start.find(store, None)?
            }
            Set::Hop(hop) => {
                let mut nodes: fnv::Set<u32> = fnv::Set::default();
                for &n in &sets[hop.from] {
                    hop.each(store, n, |m| {
                        nodes.insert(m);
                    });
                    if nodes.len() > MAX_NODES {
                        return None;
                    }
                }
                nodes.into_iter().collect()
            }
        };
        all.extend(&nodes);
        if all.len() > MAX_NODES {
            return None;
        }
        sets.push(nodes);
    }
    let mut all: Vec<u32> = all.into_iter().collect();
    all.sort_unstable();
    Some(all)
}

/// Which part of the graph's edges the query of `plan` passes on its way, from 0 to 1: how much it can gain from having
/// them sorted by type. 1 for a query that is not understood or starts from a scan.
pub(crate) fn share_of_edges(store: &Store, plan: &Plan) -> f64 {
    let mut shape = Shape::default();
    if shape.slots(plan, &[]).is_none() {
        return 1.0;
    }
    let edges = store.live_edge_count().max(1) as f64;
    let nodes = store.live_node_count().max(1) as f64;
    let mut passed = 0.0;
    // The edges out of and into the nodes of each set: counted for a start, and by the average degree after a hop.
    let mut sets: Vec<Option<[f64; 2]>> = Vec::new();
    for set in &shape.sets {
        let found = match set {
            Set::Start(start) if start.seek => start.find(store, None).map(|found| {
                let out: usize = found.iter().map(|&n| store.out(n).len()).sum();
                let inc: usize = found.iter().map(|&n| store.inc(n).len()).sum();
                [out as f64, inc as f64]
            }),
            Set::Start(_) => None,
            Set::Hop(hop) => {
                let Some([out, inc]) = sets[hop.from] else {
                    return 1.0;
                };
                let walked = match hop.dir {
                    Dir::Out => out,
                    Dir::In => inc,
                    Dir::Both => out + inc,
                };
                passed += walked;
                let of_type: usize = hop
                    .edge_label
                    .iter()
                    .filter_map(|t| store.etype_id(t))
                    .map(|t| store.live_etype_count(t))
                    .sum();
                let kept = if hop.edge_label.is_empty() {
                    1.0
                } else {
                    of_type as f64 / edges
                };
                let landed = (walked * kept).min(nodes);
                Some([landed * edges / nodes; 2])
            }
        };
        sets.push(found);
    }
    (passed / edges).min(1.0)
}

impl Start {
    fn size(&self, store: &Store) -> usize {
        self.label.as_ref().map_or_else(
            || store.live_node_count(),
            |l| store.nodes_with_label(l).len(),
        )
    }
}

/// Watch the query of `plan`, whose rows the host has just read: its parameters are bound. The number to know it by, or
/// `None` when it has to be rerun on every change.
pub fn watch(store: &mut Store, plan: Plan) -> Option<u64> {
    let plan = crate::opt::optimize_indexed(plan, store);
    let mut shape = Shape::default();
    shape.slots(&plan, &[])?;
    let nodes = visit(store, &shape)?;
    let starts = shape
        .sets
        .into_iter()
        .filter_map(|s| match s {
            Set::Start(s) => Some(s),
            Set::Hop(_) => None,
        })
        .collect();
    let w = store.watches_mut();
    w.next += 1;
    let id = w.next;
    w.list.insert(id, Watch { starts, nodes });
    Some(id)
}

/// Forget a watched query.
pub fn unwatch(store: &mut Store, id: u64) {
    store.watches_mut().list.remove(&id);
    stop_if_unused(store);
}

/// Nobody asks what was touched when nothing is watched, so it would only pile up.
fn stop_if_unused(store: &mut Store) {
    if store.watches_mut().list.is_empty() {
        store.stop_watching();
    }
}

/// The watched queries that what changed since the last call may affect. They are no longer watched: once rerun, they
/// visit other nodes.
pub fn affected(store: &mut Store) -> Vec<u64> {
    let mut touched = store.take_touched();
    touched.all |= touched.nodes.len() > MAX_TOUCHED;
    if touched.all {
        touched.nodes.clear();
    }
    let mut watches = std::mem::take(store.watches_mut());
    let mut nodes: Vec<u32> = touched.nodes.iter().copied().collect();
    nodes.sort_unstable();
    let alive: Vec<u32> = nodes
        .iter()
        .copied()
        // A guess's node that was undone may have taken its slot with it.
        .filter(|n| store.node_ext_id_ref(*n).is_some() && store.is_alive(*n))
        .collect();
    let hit: Vec<u64> = watches
        .list
        .iter()
        .filter(|(_, w)| {
            touched.all
                || nodes.iter().any(|n| w.nodes.binary_search(n).is_ok())
                || !alive.is_empty()
                    && w.starts
                        .iter()
                        .any(|s| s.find(store, Some(&alive)).is_none_or(|f| !f.is_empty()))
        })
        .map(|(id, _)| *id)
        .collect();
    for id in &hit {
        watches.list.remove(id);
    }
    *store.watches_mut() = watches;
    stop_if_unused(store);
    hit
}

/// The `watch` command. `{op: "add", lang, text, params?}` answers `{id}`, null for a query that has to be rerun on every
/// change; `{op: "remove", id}` forgets one; `{op: "affected"}` answers `{ids}`.
pub fn command(store: &mut Store, input: &str) -> Result<String, String> {
    let Json::Obj(f) = ndjson::parse_json(input)? else {
        return Err("the watch payload must be an object".into());
    };
    let text = |k: &str| ndjson::req(&f, k).and_then(ndjson::json_string);
    match text("op")?.as_str() {
        "add" => {
            let query = text("text")?;
            let params = match field(&f, "params") {
                Some(p) => ndjson::params_from_obj(p)?,
                None => Vec::new(),
            };
            // With the time in it, it is another query at every run.
            if crate::gql::text_may_read_clock(&query) || query.contains("__now") {
                return Ok("{\"id\":null}".into());
            }
            let depth = store.limits().operator_chain as usize;
            let plan = match text("lang")?.as_str() {
                "gremlin" => crate::parse_cache::parse_gremlin_for_run(&query)?,
                _ => crate::parse_cache::parse_for_run(&query, &params, depth)?,
            };
            let id = watch(store, plan).map_or_else(|| "null".into(), |id| id.to_string());
            Ok(format!("{{\"id\":{id}}}"))
        }
        "remove" => match field(&f, "id") {
            Some(Json::Num(id)) => {
                unwatch(store, *id as u64);
                Ok("{}".into())
            }
            _ => Err("`id` must be a number".into()),
        },
        "affected" => {
            let ids: Vec<String> = affected(store).iter().map(u64::to_string).collect();
            Ok(format!("{{\"ids\":[{}]}}", ids.join(",")))
        }
        other => Err(format!("unknown watch operation '{other}'")),
    }
}

#[cfg(test)]
mod tests;
