//! Item 3734: does an expression hold a subquery of any kind? See `holds_subquery`.

use crate::ir::Expr;

/// Does this expression hold a subquery of ANY kind, at any depth? Exhaustive on purpose (a new
/// `Expr` variant must decide), unlike `contains_subquery`, which answers a narrower speed question
/// for `fold_operand` and sees only `EXISTS`/`COUNT` through a few containers.
///
/// Item 3734: the FILTER reorder puts these conjuncts LAST among the ones that can raise, because a
/// subquery per row is the most expensive thing a filter holds.
pub(super) fn holds_subquery(e: &Expr) -> bool {
    match e {
        Expr::Exists { .. }
        | Expr::CountSubquery { .. }
        | Expr::ScalarSubquery { .. }
        | Expr::CollectSubquery { .. }
        | Expr::AggSubquery { .. }
        | Expr::UncorrelatedExists { .. }
        | Expr::UncorrelatedCount { .. }
        | Expr::UncorrelatedScalar { .. } => true,
        Expr::Lit(_)
        | Expr::Param(_)
        | Expr::Slot(_)
        | Expr::Prop { .. }
        | Expr::Path
        | Expr::PathAccess { .. }
        | Expr::GremlinPath { .. }
        | Expr::GremlinFullPath { .. }
        | Expr::PropertyExists { .. }
        | Expr::IsLabeled { .. } => false,
        Expr::Not(x) | Expr::Cast { expr: x, .. } | Expr::IsNull { expr: x, .. } => {
            holds_subquery(x)
        }
        Expr::Field { base, .. } => holds_subquery(base),
        Expr::And(a, b)
        | Expr::Or(a, b)
        | Expr::Xor(a, b)
        | Expr::Arith {
            left: a, right: b, ..
        }
        | Expr::In {
            needle: a,
            haystack: b,
        }
        | Expr::Compare {
            left: a, right: b, ..
        }
        | Expr::Index {
            base: a, index: b, ..
        } => holds_subquery(a) || holds_subquery(b),
        Expr::Call { args, .. } | Expr::GraphPred { args, .. } | Expr::List { items: args } => {
            args.iter().any(holds_subquery)
        }
        Expr::Record { fields }
        | Expr::MapLit {
            entries: fields, ..
        } => fields.iter().any(|(_, e)| holds_subquery(e)),
        Expr::Case {
            branches,
            otherwise,
        } => {
            branches
                .iter()
                .any(|(c, v)| holds_subquery(c) || holds_subquery(v))
                || otherwise.as_deref().is_some_and(holds_subquery)
        }
    }
}
