//! Statements that write: `INSERT`, `SET`, `REMOVE`, `DELETE` and `_MERGE`, anywhere in a query (item 3779).
//!
//! ISO's `<simple linear data-accessing statement>` is reads and writes in any order, so a write is a step like any other.
//! A query with one is a list of [`Stage`]s; the common shapes have plans of their own, which `settled` picks.
use super::*;
use crate::ir::{InsertItem, Merge, MergeEdge, MergeEnd, MergeFound, SetOp, Stage};

impl Parser {
    /// Is a statement that writes next?
    pub(super) fn at_write(&self) -> bool {
        [
            "INSERT", "SET", "REMOVE", "DELETE", "DETACH", "NODETACH", "_MERGE",
        ]
        .iter()
        .any(|kw| self.peek_kw(kw))
    }

    /// One statement that writes, over rows that are `self.slots` wide.
    pub(super) fn write_statement(&mut self, stages: &mut Vec<Stage>) -> Result<(), String> {
        if self.eat_kw("INSERT") {
            let stage = self.insert_stage()?;
            stages.push(stage);
        } else if self.eat_kw("_MERGE") {
            let stage = self.merge_stage()?;
            stages.push(stage);
        } else {
            self.update_stages(stages)?;
        }
        Ok(())
    }

    /// `SET` / `REMOVE` / `DELETE` statements in a row. Consecutive ones are one stage as long as none reads a value that
    /// the ones before it may have written.
    fn update_stages(&mut self, stages: &mut Vec<Stage>) -> Result<(), String> {
        let mut ops: Vec<SetOp> = Vec::new();
        loop {
            let first = ops.len();
            if self.eat_kw("SET") {
                self.set_items(&mut ops)?;
            } else if self.eat_kw("REMOVE") {
                loop {
                    let (slot, label) = self.slot_label()?;
                    ops.push(match label {
                        Some(label) => SetOp::RemoveLabel { slot, label },
                        None => {
                            self.expect(&Tok::Dot)?;
                            let key = self.member_name()?;
                            SetOp::Remove { slot, key }
                        }
                    });
                    if !self.eat(&Tok::Comma) {
                        break;
                    }
                }
            } else if self.peek_kw("DETACH") || self.peek_kw("NODETACH") || self.peek_kw("DELETE") {
                let detach = self.eat_kw("DETACH");
                if !detach {
                    self.eat_kw("NODETACH");
                }
                if !self.eat_kw("DELETE") {
                    return Err("expected DELETE after DETACH".into());
                }
                loop {
                    let slot = self.delete_target(&mut ops, stages)?;
                    ops.push(SetOp::Delete { slot, detach });
                    if !self.eat(&Tok::Comma) {
                        break;
                    }
                }
            } else {
                break;
            }
            let reads = |op: &SetOp| matches!(op, SetOp::Set { value, .. } if !matches!(value, Expr::Lit(_) | Expr::Param(_)));
            if first > 0 && first < ops.len() && ops[first..].iter().any(reads) {
                let rest = ops.split_off(first);
                stages.push(Stage::Update(std::mem::replace(&mut ops, rest)));
            }
        }
        if !ops.is_empty() {
            stages.push(Stage::Update(ops));
        }
        Ok(())
    }

    /// The items of a `SET`: `v.key = <expr>` or `v:Label` / `v IS Label`.
    fn set_items(&mut self, ops: &mut Vec<SetOp>) -> Result<(), String> {
        loop {
            let (slot, label) = self.slot_label()?;
            ops.push(match label {
                Some(label) => {
                    crate::store::validate_label(&label)?;
                    SetOp::AddLabel { slot, label }
                }
                None => {
                    self.expect(&Tok::Dot)?;
                    let key = self.member_name()?;
                    crate::store::validate_prop_key(&key)?;
                    self.expect(&Tok::Eq)?;
                    let value = self.expr()?;
                    SetOp::Set { slot, key, value }
                }
            });
            if !self.eat(&Tok::Comma) {
                return Ok(());
            }
        }
    }

    /// What a `DELETE` names: a variable, or an expression, which gets a column of its own.
    fn delete_target(
        &mut self,
        ops: &mut Vec<SetOp>,
        stages: &mut Vec<Stage>,
    ) -> Result<usize, String> {
        let plain = self.at_var()
            && !matches!(
                self.toks.get(self.pos + 1),
                Some(Tok::Dot | Tok::LBracket | Tok::LParen)
            );
        if plain {
            let var = self.var("a variable")?;
            return self
                .scope
                .get(&var)
                .copied()
                .ok_or_else(|| format!("unknown variable `{var}`"));
        }
        let target = self.expr()?;
        if !ops.is_empty() {
            stages.push(Stage::Update(std::mem::take(ops)));
        }
        let slot = self.slots;
        self.slots += 1;
        stages.push(Stage::Read(Plan::Row.map_slot(slot, target, true)));
        Ok(slot)
    }

    /// `INSERT (a:A {…})-[e:E {…}]->(b), …`. What it creates is bound from then on, for its own later parts too.
    fn insert_stage(&mut self) -> Result<Stage, String> {
        let base = self.slots;
        let mut items: Vec<InsertItem> = Vec::new();
        loop {
            let mut prev = self.insert_node(base, &mut items)?;
            while starts_rel(self.peek()) {
                let mut rel = self.rel(false)?;
                if rel.where_range.is_some() {
                    return Err("inline WHERE on an INSERT relationship is not supported".into());
                }
                if rel.label_expr.is_some() {
                    return Err("an INSERT edge takes one label".into());
                }
                let etype = match rel.etypes.as_slice() {
                    [t] => t.clone(),
                    [] => return Err("INSERT of a relationship requires an edge type".into()),
                    _ => return Err(
                        "INSERT of a relationship requires a single edge type, not a disjunction"
                            .into(),
                    ),
                };
                let next = self.insert_node(base, &mut items)?;
                let (from, to) = match rel.dir {
                    Dir::Out => (prev, next),
                    Dir::In => (next, prev),
                    Dir::Both => return Err("INSERT requires a directed relationship".into()),
                };
                let props = self.written_props(
                    std::mem::take(&mut rel.props),
                    std::mem::take(&mut rel.prop_ranges),
                )?;
                crate::store::validate_label(&etype)?;
                self.created(rel.var, base, &items);
                items.push(InsertItem::Edge {
                    from,
                    to,
                    etype,
                    props,
                });
                prev = next;
            }
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        self.slots = base + items.len();
        Ok(Stage::Insert { base, items })
    }

    /// Bind `var` to the next item's column.
    fn created(&mut self, var: Option<String>, base: usize, items: &[InsertItem]) {
        if let Some(v) = var {
            self.scope.insert(v, base + items.len());
        }
        self.slots = base + items.len() + 1;
    }

    /// A node of an `INSERT`: one to create, or a bare `(v)` that is bound already. Returns its column.
    fn insert_node(&mut self, base: usize, items: &mut Vec<InsertItem>) -> Result<usize, String> {
        self.expect(&Tok::LParen)?;
        let var = if self.at_var() && !self.peek_kw("IS") {
            Some(self.var("a variable")?)
        } else {
            None
        };
        let mut labels = Vec::new();
        while self.eat(&Tok::Colon) || (labels.is_empty() && self.eat_kw("IS")) {
            labels.push(self.name("a label name")?);
            while self.eat(&Tok::Amp) {
                labels.push(self.name("a label name")?);
            }
        }
        for label in &labels {
            crate::store::validate_label(label)?;
        }
        let has_props = self.peek() == Some(&Tok::LBrace);
        if let Some(&slot) = var.as_ref().and_then(|v| self.scope.get(v)) {
            if !labels.is_empty() || has_props {
                return Err(format!(
                    "variable `{}` is already defined",
                    var.unwrap_or_default()
                ));
            }
            self.expect(&Tok::RParen)?;
            return Ok(slot);
        }
        let props = if has_props {
            let (lits, ranges) = self.props()?;
            self.written_props(lits, ranges)?
        } else {
            Vec::new()
        };
        self.expect(&Tok::RParen)?;
        let slot = base + items.len();
        self.created(var, base, items);
        items.push(InsertItem::Node { labels, props });
        Ok(slot)
    }

    /// A property map to write, as expressions.
    pub(super) fn written_props(
        &mut self,
        lits: Vec<(String, Value)>,
        ranges: PropExprs,
    ) -> Result<Vec<(String, Expr)>, String> {
        let mut out: Vec<(String, Expr)> =
            lits.into_iter().map(|(k, v)| (k, Expr::Lit(v))).collect();
        for (k, range) in ranges {
            out.push((k, self.parse_captured_where(range)?));
        }
        for (k, _) in &out {
            crate::store::validate_prop_key(k)?;
        }
        Ok(out)
    }

    /// `_MERGE (v:L {…})` or `_MERGE (a)-[e:E {…}]->(b)`, and what to do when it was created or was there.
    fn merge_stage(&mut self) -> Result<Stage, String> {
        let base = self.slots;
        let (start_var, start) = self.merge_end()?;
        let edge = if starts_rel(self.peek()) {
            let mut rel = self.rel(false)?;
            let (end_var, end) = self.merge_end()?;
            if rel.label_expr.is_some() || rel.etypes.len() != 1 || rel.etypes[0] == "!" {
                return Err("E_INVALID_GRAPH_OP: a _MERGE edge must carry exactly one type".into());
            }
            if rel.where_range.is_some() {
                return Err(
                    "E_INVALID_GRAPH_OP: a _MERGE edge does not take an inline WHERE".into(),
                );
            }
            let props = self.written_props(
                std::mem::take(&mut rel.props),
                std::mem::take(&mut rel.prop_ranges),
            )?;
            for (var, slot) in [(start_var, base), (end_var, base + 1), (rel.var, base + 2)] {
                if let Some(v) = var {
                    self.scope.insert(v, slot);
                }
            }
            self.slots = base + 3;
            let edge = MergeEdge {
                dir: rel.dir,
                etype: rel.etypes.remove(0),
                props,
            };
            Some((edge, end))
        } else {
            if matches!(start, MergeEnd::Bound(_)) {
                return Err("E_INVALID_GRAPH_OP: a _MERGE node needs a label and its key".into());
            }
            if let Some(v) = start_var {
                self.scope.insert(v, base);
            }
            self.slots = base + 1;
            None
        };
        let mut on_create = Vec::new();
        if self.eat_kw("_ON_CREATE") {
            if !self.eat_kw("SET") {
                return Err("expected SET after _ON_CREATE".into());
            }
            self.set_items(&mut on_create)?;
        }
        let on_update = if self.eat_kw("_ON_UPDATE_NOTHING") {
            MergeFound::Nothing
        } else if self.eat_kw("_ON_UPDATE") {
            if !self.eat_kw("SET") {
                return Err("expected SET after _ON_UPDATE".into());
            }
            let mut ops = Vec::new();
            self.set_items(&mut ops)?;
            let filter = if self.eat_kw("WHERE") {
                Some(self.bool_pred()?)
            } else {
                None
            };
            MergeFound::Set { ops, filter }
        } else {
            MergeFound::Clobber
        };
        let merge = Box::new(Merge {
            start,
            edge,
            on_create,
            on_update,
        });
        Ok(Stage::Merge { base, merge })
    }

    /// A node of a `_MERGE`: a bare bound variable, or one label and the key.
    fn merge_end(&mut self) -> Result<(Option<String>, MergeEnd), String> {
        self.expect(&Tok::LParen)?;
        let var = if self.at_var() && !self.peek_kw("IS") {
            Some(self.var("a variable")?)
        } else {
            None
        };
        if self.eat(&Tok::RParen) {
            let slot = var.as_ref().and_then(|v| self.scope.get(v)).copied();
            return match slot {
                Some(slot) => Ok((var, MergeEnd::Bound(slot))),
                None => Err("E_INVALID_GRAPH_OP: a _MERGE node needs a label and its key".into()),
            };
        }
        if !self.eat(&Tok::Colon) && !self.eat_kw("IS") {
            return Err("expected a label in a _MERGE node".into());
        }
        let label = self.name("a label name")?;
        let props = if self.peek() == Some(&Tok::LBrace) {
            let (lits, ranges) = self.props()?;
            self.written_props(lits, ranges)?
        } else {
            Vec::new()
        };
        self.expect(&Tok::RParen)?;
        Ok((var, MergeEnd::Keyed { label, props }))
    }

    /// A statement that starts with a write, when nothing but a `RETURN` follows it: the plans made for that.
    pub(super) fn lone_write(&mut self) -> Result<Plan, String> {
        let plan = if self.eat_kw("_MERGE") {
            self.merge()?
        } else {
            self.eat_kw("INSERT");
            self.insert()?
        };
        let tail = match &plan {
            Plan::InsertReturn { tail, .. } => Some(&**tail),
            Plan::Merge { tail, .. } => tail.as_deref(),
            _ => None,
        };
        if self.pos != self.toks.len() || matches!(tail, Some(Plan::Staged(_))) {
            return Err("more follows the write".into());
        }
        Ok(plan)
    }
}

/// A set operator between two queries.
pub(super) fn combined(left: Plan, right: Plan, op: crate::ir::CombineOp, all: bool) -> Plan {
    if matches!((&left, &right), (Plan::Staged(_), _) | (_, Plan::Staged(_))) {
        return Plan::Staged(vec![Stage::Combine {
            left: stages_of(left),
            right: stages_of(right),
            all,
            op,
        }]);
    }
    Plan::Union {
        left: Box::new(left),
        right: Box::new(right),
        all,
        op,
    }
}

pub(super) fn stages_of(plan: Plan) -> Vec<Stage> {
    match plan {
        Plan::Staged(stages) => stages,
        read => vec![Stage::Read(read)],
    }
}

/// A whole statement that is a read, one write, and at most a `RETURN` over the same rows, as the plan made for that
/// shape; any other as it is.
pub(super) fn settled(plan: Plan) -> Plan {
    let Plan::Staged(mut stages) = plan else {
        return plan;
    };
    let fits = match stages.as_slice() {
        [Stage::Read(_), Stage::Update(_)] => true,
        [Stage::Read(_), Stage::Update(_), Stage::Read(tail)] => reads_rows_only(tail),
        [Stage::Read(_), Stage::Insert { base, items }] => items.iter().all(|i| {
            let (InsertItem::Node { props, .. } | InsertItem::Edge { props, .. }) = i;
            props
                .iter()
                .all(|(_, e)| crate::opt::max_slot(e).is_none_or(|s| s < *base))
        }),
        _ => false,
    };
    if !fits {
        return Plan::Staged(stages);
    }
    let tail = (stages.len() == 3).then(|| stages.pop()).flatten();
    match (stages.pop(), stages.pop(), tail) {
        (Some(Stage::Update(ops)), Some(Stage::Read(input)), None) => Plan::Update {
            input: Box::new(input),
            ops,
        },
        (Some(Stage::Update(ops)), Some(Stage::Read(input)), Some(Stage::Read(tail))) => {
            Plan::UpdateReturn {
                input: Box::new(input),
                ops,
                tail: Box::new(tail),
            }
        }
        (Some(Stage::Insert { base, items }), Some(Stage::Read(input)), _) => {
            insert_from(input, base, items)
        }
        _ => unreachable!("`fits` says the stages are these"),
    }
}

/// Only the operators of a `RETURN`, over the written rows.
fn reads_rows_only(plan: &Plan) -> bool {
    match plan {
        Plan::Row => true,
        Plan::Project { input, .. }
        | Plan::Aggregate { input, .. }
        | Plan::Distinct { input }
        | Plan::Filter { input, .. }
        | Plan::OrderPage { input, .. } => reads_rows_only(input),
        _ => false,
    }
}

fn insert_from(input: Plan, base: usize, items: Vec<InsertItem>) -> Plan {
    let mut nodes: Vec<crate::ir::InsertNodeExpr> = Vec::new();
    let mut edges: Vec<crate::ir::InsertEdgeExpr> = Vec::new();
    let mut at: HashMap<usize, usize> = HashMap::new();
    for (i, item) in items.into_iter().enumerate() {
        match item {
            InsertItem::Node { labels, props } => {
                at.insert(base + i, nodes.len());
                nodes.push(crate::ir::InsertNodeExpr {
                    labels,
                    props,
                    bound: None,
                });
            }
            InsertItem::Edge {
                from,
                to,
                etype,
                props,
            } => {
                let mut end = |slot: usize| {
                    *at.entry(slot).or_insert_with(|| {
                        nodes.push(crate::ir::InsertNodeExpr {
                            labels: Vec::new(),
                            props: Vec::new(),
                            bound: Some(slot),
                        });
                        nodes.len() - 1
                    })
                };
                let (from, to) = (end(from), end(to));
                edges.push(crate::ir::InsertEdgeExpr {
                    from,
                    to,
                    etype,
                    props,
                });
            }
        }
    }
    Plan::InsertFrom {
        input: Box::new(input),
        nodes,
        edges,
    }
}
