//! Whether a query could read a node without one of some labels.
//!
//! A host that has loaded only the nodes with those labels, and the edges among them, uses this to tell which answers are
//! already the whole answer. The names in a query do not say it: `MATCH (t:Task) RETURN t.id` and
//! `MATCH (t:Task), (n) RETURN n.id` use the same ones.

use crate::ir::{Expr, Plan};
use crate::value::Value;
use std::collections::BTreeSet;

/// Whether `plan` answers the same without the nodes that have none of `labels`, and without their edges. False when it
/// is not known, and always for a write.
#[must_use]
pub fn reads_only(plan: &Plan, labels: &[String]) -> bool {
    Reader { labels }.closed(plan, 0).is_some()
}

struct Reader<'a> {
    labels: &'a [String],
}

/// The columns of a plan's rows: how many, and which hold a node that may have none of the labels. A later label test
/// can still drop those rows. Until it has, nothing may look at more than one row.
struct Slots {
    width: usize,
    open: BTreeSet<usize>,
}

impl Reader<'_> {
    fn has(&self, label: &str) -> bool {
        self.labels.iter().any(|l| l == label)
    }

    /// The width of a plan none of whose rows needs a node without the labels.
    fn closed(&self, plan: &Plan, outer: usize) -> Option<usize> {
        let slots = self.slots(plan, outer)?;
        slots.open.is_empty().then_some(slots.width)
    }

    /// `outer` is how many columns a `Row` starts with. `None` when more may be read.
    fn slots(&self, plan: &Plan, outer: usize) -> Option<Slots> {
        let known = |width| {
            Some(Slots {
                width,
                open: BTreeSet::new(),
            })
        };
        match plan {
            Plan::Row => known(outer),
            Plan::Scan { label }
            | Plan::NodeSeed { label, .. }
            | Plan::IndexSeek { label, .. }
            | Plan::RangeSeek { label, .. } => {
                let mut slots = known(1)?;
                if !label.as_ref().is_some_and(|l| self.has(l)) {
                    slots.open.insert(0);
                }
                Some(slots)
            }
            Plan::Expand {
                input, bind_edge, ..
            } => {
                let mut slots = self.slots(input, outer)?;
                slots.width += usize::from(*bind_edge);
                slots.open.insert(slots.width);
                slots.width += 1;
                Some(slots)
            }
            Plan::Filter { input, pred } => {
                let mut slots = self.slots(input, outer)?;
                let tested = self.tested(pred);
                slots.open.retain(|s| !tested.contains(s));
                self.expr(pred).then_some(slots)
            }
            Plan::Join { left, right, .. } => {
                let mut slots = self.slots(left, outer)?;
                let other = self.slots(right, outer)?;
                slots
                    .open
                    .extend(other.open.iter().map(|s| s + slots.width));
                slots.width += other.width;
                Some(slots)
            }
            // A miss gives a row too, so the test has to be part of the hop.
            Plan::OptionalExpand {
                input,
                bind_edge,
                landing_pred,
                ..
            } => {
                let node = self.closed(input, outer)? + usize::from(*bind_edge);
                let pred = landing_pred.as_ref()?;
                (self.tested(pred).contains(&node) && self.expr(pred)).then_some(())?;
                known(node + 1)
            }
            Plan::OptionalScan {
                input,
                label,
                filters,
                ..
            } => {
                let width = self.closed(input, outer)?;
                self.has(label.as_ref()?).then_some(())?;
                self.all(filters.iter().map(|f| &f.1))?;
                known(width + 1)
            }
            Plan::Unwind {
                input,
                list,
                ordinal,
                ..
            } => {
                let width = self.closed(input, outer)?;
                self.expr(list).then_some(())?;
                known(width + 1 + usize::from(ordinal.is_some()))
            }
            Plan::Project { input, items } => {
                self.closed(input, outer)?;
                self.all(items.iter().map(|i| &i.1))?;
                known(items.len())
            }
            Plan::Aggregate { input, keys, aggs } => {
                self.closed(input, outer)?;
                self.all(keys.iter().map(|k| &k.1))?;
                self.all(aggs.iter().filter_map(|a| a.arg.as_ref()))?;
                known(keys.len() + aggs.len())
            }
            Plan::OrderPage { input, keys, .. } => {
                let width = self.closed(input, outer)?;
                self.all(keys.iter().map(|k| &k.expr))?;
                known(width)
            }
            Plan::Distinct { input }
            | Plan::DistinctBy { input, .. }
            | Plan::Tail { input, .. } => known(self.closed(input, outer)?),
            Plan::NullPadIfEmpty { input, width } => {
                self.closed(input, outer)?;
                known(*width)
            }
            Plan::GroupToMap { input } => {
                self.closed(input, outer)?;
                known(1)
            }
            Plan::Union { left, right, .. } => {
                self.closed(right, outer)?;
                known(self.closed(left, outer)?)
            }
            // Writes, and reads that visit nodes they do not bind: paths of several hops, algorithms, nested `CALL`s.
            _ => None,
        }
    }

    fn all<'e>(&self, mut exprs: impl Iterator<Item = &'e Expr>) -> Option<()> {
        exprs.all(|e| self.expr(e)).then_some(())
    }

    /// The slots that hold a node with one of the labels wherever `pred` is true.
    fn tested(&self, pred: &Expr) -> BTreeSet<usize> {
        match pred {
            Expr::And(a, b) => &self.tested(a) | &self.tested(b),
            Expr::Or(a, b) => &self.tested(a) & &self.tested(b),
            Expr::IsLabeled { slot, labels }
                if !labels.is_empty() && labels.iter().all(|l| self.has(l)) =>
            {
                BTreeSet::from([*slot])
            }
            Expr::In { needle, haystack } => match (&**needle, &**haystack) {
                (Expr::Lit(Value::Str(l)), Expr::Call { name, args })
                    if name == "labels" && self.has(l) =>
                {
                    match args.as_slice() {
                        [Expr::Slot(slot)] => BTreeSet::from([*slot]),
                        _ => BTreeSet::new(),
                    }
                }
                _ => BTreeSet::new(),
            },
            _ => BTreeSet::new(),
        }
    }

    /// Whether every subquery in `e` reads only nodes with the labels. Everything else reads what is bound.
    fn expr(&self, e: &Expr) -> bool {
        // A body's rows start with the outer row and a column that says which one it was.
        let body = |b: &Plan, outer: usize| self.closed(b, outer + 1).is_some();
        match e {
            Expr::Slot(_)
            | Expr::IsLabeled { .. }
            | Expr::Prop { .. }
            | Expr::Lit(_)
            | Expr::Param(_)
            | Expr::Path
            | Expr::PropertyExists { .. }
            | Expr::PathAccess { .. }
            | Expr::GremlinPath { .. }
            | Expr::GremlinFullPath { .. } => true,
            Expr::Not(a)
            | Expr::Field { base: a, .. }
            | Expr::Cast { expr: a, .. }
            | Expr::IsNull { expr: a, .. } => self.expr(a),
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
            } => self.expr(a) && self.expr(b),
            Expr::Call { args, .. } | Expr::GraphPred { args, .. } | Expr::List { items: args } => {
                args.iter().all(|a| self.expr(a))
            }
            Expr::Case {
                branches,
                otherwise,
            } => {
                branches.iter().all(|(c, v)| self.expr(c) && self.expr(v))
                    && otherwise.as_ref().is_none_or(|o| self.expr(o))
            }
            Expr::Record { fields } => fields.iter().all(|f| self.expr(&f.1)),
            Expr::MapLit { entries, .. } => entries.iter().all(|f| self.expr(&f.1)),
            Expr::Exists {
                body: b,
                outer_width,
            }
            | Expr::CountSubquery {
                body: b,
                outer_width,
            } => body(b, *outer_width),
            Expr::CollectSubquery {
                body: b,
                scalar,
                outer_width,
            }
            | Expr::AggSubquery {
                body: b,
                scalar,
                outer_width,
                ..
            }
            | Expr::ScalarSubquery {
                body: b,
                scalar,
                outer_width,
            } => body(b, *outer_width) && self.expr(scalar),
            Expr::UncorrelatedExists { body: b }
            | Expr::UncorrelatedCount { body: b }
            | Expr::UncorrelatedScalar { body: b } => self.closed(b, 0).is_some(),
        }
    }
}

#[cfg(test)]
mod tests;
