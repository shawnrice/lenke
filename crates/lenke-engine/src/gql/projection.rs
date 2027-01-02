//! What a `RETURN`, `WITH` or `SELECT` list makes of the rows: a projection, or groups with their aggregates, then
//! `DISTINCT`, the sort and the page.
//!
//! Every item is first held over the rows it reads, with each aggregate call in it replaced by a slot from
//! [`AGG_SLOT_BASE`] on. After grouping those rows are gone, so each item, `HAVING` and sort key is rewritten over the
//! columns the grouping has: its keys, then its aggregates. One that reads anything else is refused.

use super::{path_value_part, Expr, Parser, Plan, RetItem, Tok, AGG_SLOT_BASE};
use crate::ir::{Agg, SortKey};

/// A list's items over the input rows, and the aggregates in them.
struct Items {
    exprs: Vec<(String, Expr)>,
    aggs: Vec<Agg>,
}

impl Items {
    fn of(items: &[RetItem]) -> Self {
        let mut aggs: Vec<Agg> = Vec::new();
        let exprs = items
            .iter()
            .map(|it| match it {
                RetItem::Key(name, e) => (name.clone(), e.clone()),
                RetItem::Agg(a) => {
                    aggs.push(a.clone());
                    (a.name.clone(), Expr::Slot(AGG_SLOT_BASE + aggs.len() - 1))
                }
                RetItem::AggExpr {
                    name,
                    expr,
                    aggs: own,
                } => {
                    let before = aggs.len();
                    aggs.extend(own.iter().cloned());
                    (name.clone(), renumber(expr.clone(), &|i| before + i))
                }
            })
            .collect();
        Self { exprs, aggs }
    }

    /// Take in aggregates parsed after the list, from index `base` on, each once: the new expression for `e`.
    fn absorb(&mut self, e: Expr, base: usize, parsed: &[Agg]) -> Expr {
        let same = |a: &Agg, b: &Agg| {
            a.func == b.func
                && a.distinct == b.distinct
                && a.frac == b.frac
                && match (&a.arg, &b.arg) {
                    (None, None) => true,
                    (Some(a), Some(b)) => expr_eq(a, b),
                    _ => false,
                }
        };
        let mut at: Vec<usize> = Vec::with_capacity(parsed.len());
        for a in parsed {
            let i = self.aggs.iter().position(|b| same(a, b));
            at.push(i.unwrap_or_else(|| {
                self.aggs.push(a.clone());
                self.aggs.len() - 1
            }));
        }
        renumber(e, &|i| if i < base { i } else { at[i - base] })
    }
}

/// The groups a list asks for: `keys` then `aggs` are its columns.
struct Groups {
    keys: Vec<(String, Expr)>,
    aggs: Vec<Agg>,
}

impl Groups {
    /// The keys are what `GROUP BY` names, else the items without an aggregate.
    fn of(items: &Items, group_by: &[Expr]) -> Self {
        let plain = items.exprs.iter().filter(|(_, e)| !reads_aggregate(e));
        let mut keys: Vec<(String, Expr)> = plain
            .filter(|(_, e)| group_by.is_empty() || group_by.iter().any(|g| expr_eq(g, e)))
            .cloned()
            .collect();
        for g in group_by {
            if !keys.iter().any(|(_, k)| expr_eq(k, g)) {
                keys.push((format!("__gk{}", keys.len()), g.clone()));
            }
        }
        Self {
            keys,
            aggs: items.aggs.clone(),
        }
    }

    fn over(&self, plan: Plan) -> Plan {
        if self.aggs.is_empty() {
            plan.project(self.keys.clone()).distinct()
        } else {
            plan.aggregate(self.keys.clone(), self.aggs.clone())
        }
    }

    fn read(&self, e: Expr) -> Result<Expr, String> {
        over_columns(e, &self.keys, &|i| Some(self.keys.len() + i))
    }

    /// The list's items over the groups' columns.
    fn items(&self, items: &Items) -> Result<Vec<(String, Expr)>, String> {
        items
            .exprs
            .iter()
            .map(|(name, e)| Ok((name.clone(), self.read(e.clone())?)))
            .collect()
    }
}

/// A projection, or an aggregation, of `plan`: its columns are the items in order.
pub(super) fn apply_items(plan: Plan, items: &[RetItem]) -> Result<(Plan, Vec<String>), String> {
    let items = Items::of(items);
    let names = items.exprs.iter().map(|(n, _)| n.clone()).collect();
    if items.aggs.is_empty() {
        return Ok((plan.project(items.exprs), names));
    }
    let groups = Groups::of(&items, &[]);
    let columns = groups.items(&items)?;
    let plan = groups.over(plan);
    let width = groups.keys.len() + groups.aggs.len();
    let in_order = columns.len() == width
        && columns
            .iter()
            .enumerate()
            .all(|(i, (_, e))| matches!(e, Expr::Slot(s) if *s == i));
    Ok((
        if in_order {
            plan
        } else {
            plan.project(columns)
        },
        names,
    ))
}

impl Parser {
    /// What follows an already-parsed `RETURN`, `WITH` or `SELECT` list, and the plan they make together: `GROUP BY`,
    /// `HAVING` (a `SELECT`'s only), `ORDER BY` and the page.
    pub(super) fn project_and_page(
        &mut self,
        plan: Plan,
        distinct: bool,
        items: &[RetItem],
        select: bool,
    ) -> Result<Plan, String> {
        let mut items = Items::of(items);
        let group_by = self.group_by()?;
        let having = if select && self.eat_kw("HAVING") {
            let (base, (pred, aggs)) = (
                items.aggs.len(),
                self.with_aggregates(items.aggs.len(), Self::bool_pred)?,
            );
            Some(items.absorb(pred, base, &aggs))
        } else {
            None
        };
        let listed = !items.aggs.is_empty() || !group_by.is_empty() || having.is_some();
        let mut sorts = self.order_by(&mut items)?;
        if !listed && !items.aggs.is_empty() {
            return Err("an aggregate in ORDER BY needs one in the list, or a GROUP BY".into());
        }

        // Groups without an aggregate whose keys are the items are the distinct items.
        let plain_groups = Groups::of(&items, &group_by);
        let just_distinct = having.is_none()
            && items.aggs.is_empty()
            && plain_groups.keys.len() == items.exprs.len()
            && plain_groups
                .keys
                .iter()
                .zip(&items.exprs)
                .all(|(a, b)| expr_eq(&a.1, &b.1));
        let distinct = distinct || (listed && just_distinct);
        let mut drop_to: Option<Vec<(String, Expr)>> = None;
        let mut plan = if listed && !just_distinct {
            let groups = plain_groups;
            let columns = groups.items(&items)?;
            let mut plan = groups.over(plan);
            if let Some(pred) = having {
                plan = plan.filter(groups.read(pred)?);
            }
            if distinct {
                plan.project(columns).distinct()
            } else {
                for s in &mut sorts {
                    s.expr = groups.read(std::mem::replace(&mut s.expr, Expr::Path))?;
                }
                drop_to = Some(columns);
                plan
            }
        } else {
            let mut columns = items.exprs.clone();
            if !distinct {
                // A sort key that is no item is a column of its own until the rows are sorted.
                for s in &mut sorts {
                    let e = std::mem::replace(&mut s.expr, Expr::Path);
                    let at = columns.iter().position(|(_, c)| expr_eq(c, &e));
                    s.expr = Expr::Slot(at.unwrap_or_else(|| {
                        columns.push((format!("__order{}", columns.len()), e));
                        columns.len() - 1
                    }));
                }
                if columns.len() > items.exprs.len() {
                    let visible = items.exprs.iter().enumerate();
                    drop_to = Some(
                        visible
                            .map(|(i, (n, _))| (n.clone(), Expr::Slot(i)))
                            .collect(),
                    );
                }
            }
            let plan = plan.project(columns);
            if distinct {
                plan.distinct()
            } else {
                plan
            }
        };
        if distinct {
            for s in &mut sorts {
                let e = std::mem::replace(&mut s.expr, Expr::Path);
                s.expr = over_columns(e, &items.exprs, &|_| None).map_err(|_| {
                    "ORDER BY after DISTINCT can only read what the list returns".to_string()
                })?;
            }
        }
        let (skip, limit) = self.skip_limit()?;
        if !sorts.is_empty() || skip.is_some() || limit.is_some() {
            plan = plan.order_page(sorts, skip, limit);
        }
        Ok(match drop_to {
            Some(columns) => plan.project(columns),
            None => plan,
        })
    }

    fn group_by(&mut self) -> Result<Vec<Expr>, String> {
        let mut keys = Vec::new();
        if !self.eat_kw("GROUP") {
            return Ok(keys);
        }
        if !self.eat_kw("BY") {
            return Err("expected BY after GROUP".into());
        }
        loop {
            keys.push(self.expr()?);
            if !self.eat(&Tok::Comma) {
                return Ok(keys);
            }
        }
    }

    /// `[SKIP n | OFFSET n] [LIMIT n]`. `OFFSET` is the ISO spelling of `SKIP`.
    pub(super) fn skip_limit(&mut self) -> Result<(Option<usize>, Option<usize>), String> {
        let skip = if self.eat_kw("SKIP") || self.eat_kw("OFFSET") {
            Some(self.usize_lit()?)
        } else {
            None
        };
        let limit = if self.eat_kw("LIMIT") {
            Some(self.usize_lit()?)
        } else {
            None
        };
        Ok((skip, limit))
    }

    /// Parse with aggregate calls allowed: each becomes a slot, numbered from `base`, and is returned beside the result.
    pub(super) fn with_aggregates<T>(
        &mut self,
        base: usize,
        parse: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<(T, Vec<Agg>), String> {
        let before = (self.having_base, self.having_aggs.replace(Vec::new()));
        self.having_base = AGG_SLOT_BASE + base;
        let out = parse(self);
        let aggs = std::mem::replace(&mut self.having_aggs, before.1).unwrap_or_default();
        self.having_base = before.0;
        Ok((out?, aggs))
    }

    /// `ORDER BY` after a list: its keys over the rows the list reads. A column's name means that column, before any
    /// variable with the same name.
    fn order_by(&mut self, items: &mut Items) -> Result<Vec<SortKey>, String> {
        if !self.eat_kw("ORDER") {
            return Ok(Vec::new());
        }
        if !self.eat_kw("BY") {
            return Err("expected BY after ORDER".into());
        }
        let outside = self.lets.len();
        self.lets.extend(items.exprs.iter().cloned());
        let (base, parsed) = (
            items.aggs.len(),
            self.with_aggregates(items.aggs.len(), Self::standalone_sort_keys),
        );
        self.lets.truncate(outside);
        let (mut keys, aggs) = parsed?;
        for k in &mut keys {
            let e = std::mem::replace(&mut k.expr, Expr::Path);
            k.expr = items.absorb(e, base, &aggs);
        }
        Ok(keys)
    }
}

/// Structural equality of two expressions (the IR `Expr` is not `PartialEq`), via
/// their debug rendering. Exact enough for keys, which are simple expressions.
fn expr_eq(a: &Expr, b: &Expr) -> bool {
    std::mem::discriminant(a) == std::mem::discriminant(b) && format!("{a:?}") == format!("{b:?}")
}

fn reads_aggregate(e: &Expr) -> bool {
    let mut found = false;
    let _ = rewrite(e.clone(), &mut |e| {
        found |= slot_of(e).is_some_and(|s| s >= AGG_SLOT_BASE);
        Ok(None)
    });
    found
}

/// The slot an expression reads by itself.
fn slot_of(e: &Expr) -> Option<usize> {
    match e {
        Expr::Slot(slot)
        | Expr::Prop { slot, .. }
        | Expr::IsLabeled { slot, .. }
        | Expr::PropertyExists { slot, .. } => Some(*slot),
        _ => None,
    }
}

/// `e`, which reads one slot, reading another.
fn at_slot(e: &Expr, slot: usize) -> Expr {
    match e.clone() {
        Expr::Prop { key, .. } => Expr::Prop { slot, key },
        Expr::IsLabeled { labels, .. } => Expr::IsLabeled { slot, labels },
        Expr::PropertyExists { key, .. } => Expr::PropertyExists { slot, key },
        _ => Expr::Slot(slot),
    }
}

/// Give each aggregate slot in `e` its new number.
fn renumber(e: Expr, to: &dyn Fn(usize) -> usize) -> Expr {
    let moved = rewrite(e.clone(), &mut |x| {
        Ok(slot_of(x)
            .filter(|&s| s >= AGG_SLOT_BASE)
            .map(|s| at_slot(x, AGG_SLOT_BASE + to(s - AGG_SLOT_BASE))))
    });
    moved.unwrap_or(e)
}

/// `e`, which reads the rows `columns` were computed from, reading those columns instead. `agg` says where an
/// aggregate is.
fn over_columns(
    e: Expr,
    columns: &[(String, Expr)],
    agg: &dyn Fn(usize) -> Option<usize>,
) -> Result<Expr, String> {
    let gone = || {
        Err(
            "after grouping, an expression can only read the group keys and aggregates: add what it reads to the \
             list or to GROUP BY, or aggregate it"
                .to_string(),
        )
    };
    let column = |want: &Expr| columns.iter().position(|(_, c)| expr_eq(c, want));
    rewrite(e, &mut |x| {
        if matches!(x, Expr::Lit(_) | Expr::Param(_)) {
            return Ok(None);
        }
        if let Some(i) = column(x) {
            return Ok(Some(Expr::Slot(i)));
        }
        if let Some(slot) = slot_of(x) {
            let to = match slot.checked_sub(AGG_SLOT_BASE) {
                Some(i) => agg(i).or_else(|| column(&Expr::Slot(slot))),
                None => column(&Expr::Slot(slot)),
            };
            return to.map_or_else(gone, |to| Ok(Some(at_slot(x, to))));
        }
        match x {
            Expr::PathAccess { part } => column(&Expr::Path)
                .map_or_else(gone, |i| Ok(Some(path_value_part(*part, &Expr::Slot(i))))),
            Expr::Path
            | Expr::GremlinPath { .. }
            | Expr::GremlinFullPath { .. }
            | Expr::Exists { .. }
            | Expr::CountSubquery { .. }
            | Expr::CollectSubquery { .. }
            | Expr::AggSubquery { .. }
            | Expr::ScalarSubquery { .. } => gone(),
            _ => Ok(None),
        }
    })
}

type Replace<'a> = &'a mut dyn FnMut(&Expr) -> Result<Option<Expr>, String>;

/// Replace the expressions `f` answers for, outermost first. What it leaves is rebuilt from its own parts; a subquery
/// has none.
fn rewrite(e: Expr, f: Replace) -> Result<Expr, String> {
    if let Some(new) = f(&e)? {
        return Ok(new);
    }
    let mut one = |b: Box<Expr>| rewrite(*b, f).map(Box::new);
    Ok(match e {
        Expr::Not(x) => Expr::Not(one(x)?),
        Expr::And(a, b) => Expr::And(one(a)?, one(b)?),
        Expr::Or(a, b) => Expr::Or(one(a)?, one(b)?),
        Expr::Xor(a, b) => Expr::Xor(one(a)?, one(b)?),
        Expr::Compare { op, left, right } => Expr::Compare {
            op,
            left: one(left)?,
            right: one(right)?,
        },
        Expr::Arith { op, left, right } => Expr::Arith {
            op,
            left: one(left)?,
            right: one(right)?,
        },
        Expr::IsNull { expr, negated } => Expr::IsNull {
            expr: one(expr)?,
            negated,
        },
        Expr::In { needle, haystack } => Expr::In {
            needle: one(needle)?,
            haystack: one(haystack)?,
        },
        Expr::Field { base, key } => Expr::Field {
            base: one(base)?,
            key,
        },
        Expr::Index { base, index, elem } => Expr::Index {
            base: one(base)?,
            index: one(index)?,
            elem,
        },
        Expr::Cast { target, expr } => Expr::Cast {
            target,
            expr: one(expr)?,
        },
        Expr::Call { name, args } => Expr::Call {
            name,
            args: rewrite_all(args, f)?,
        },
        Expr::List { items } => Expr::List {
            items: rewrite_all(items, f)?,
        },
        Expr::GraphPred { op, args, negated } => Expr::GraphPred {
            op,
            args: rewrite_all(args, f)?,
            negated,
        },
        Expr::Record { fields } => Expr::Record {
            fields: rewrite_named(fields, f)?,
        },
        Expr::MapLit {
            entries,
            omit_absent,
        } => Expr::MapLit {
            entries: rewrite_named(entries, f)?,
            omit_absent,
        },
        Expr::Case {
            branches,
            otherwise,
        } => Expr::Case {
            branches: branches
                .into_iter()
                .map(|(when, then)| Ok((rewrite(when, f)?, rewrite(then, f)?)))
                .collect::<Result<_, String>>()?,
            otherwise: match otherwise {
                Some(x) => Some(Box::new(rewrite(*x, f)?)),
                None => None,
            },
        },
        leaf @ (Expr::Slot(_)
        | Expr::IsLabeled { .. }
        | Expr::Prop { .. }
        | Expr::Lit(_)
        | Expr::Param(_)
        | Expr::Path
        | Expr::PropertyExists { .. }
        | Expr::PathAccess { .. }
        | Expr::GremlinPath { .. }
        | Expr::GremlinFullPath { .. }
        | Expr::Exists { .. }
        | Expr::CountSubquery { .. }
        | Expr::CollectSubquery { .. }
        | Expr::AggSubquery { .. }
        | Expr::ScalarSubquery { .. }
        | Expr::UncorrelatedExists { .. }
        | Expr::UncorrelatedCount { .. }
        | Expr::UncorrelatedScalar { .. }) => leaf,
    })
}

fn rewrite_all(es: Vec<Expr>, f: Replace) -> Result<Vec<Expr>, String> {
    es.into_iter().map(|e| rewrite(e, f)).collect()
}

fn rewrite_named(es: Vec<(String, Expr)>, f: Replace) -> Result<Vec<(String, Expr)>, String> {
    es.into_iter()
        .map(|(n, e)| Ok((n, rewrite(e, f)?)))
        .collect()
}
