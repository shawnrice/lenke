//! `MATCH` in any position, and the bodies of subqueries (item 3779).
//!
//! A subquery (`EXISTS { … }`, `COUNT { … }`, `VALUE { … }`, `CALL (x) { … }`) and the right side of an `OPTIONAL MATCH`
//! are the same statements as anywhere else, over a table that already has rows. So they are lowered by the same code:
//! the body's plan starts from `Plan::Row`, the outer row, whose columns keep their slots, and its own bindings land
//! after them. Slot `outer_width` is the executor's: it holds the outer row's number.
use super::*;

/// What a nested statement list may rebind, to be put back when it ends.
#[derive(Clone)]
pub(super) struct Bindings {
    scope: HashMap<String, usize>,
    slots: usize,
    path_vars: HashSet<String>,
    path_values: HashSet<usize>,
    group_node_slots: HashSet<usize>,
    group_edge_slots: HashSet<usize>,
    group_var_depth: HashMap<usize, u8>,
    late_conds: Option<Vec<LateCond>>,
    lets: Vec<(String, Expr)>,
    having_aggs: Option<Vec<crate::ir::Agg>>,
    having_base: usize,
    correlated: bool,
    no_next: bool,
    top: bool,
    path_mode: PathMode,
    explicit_mode: bool,
    explicit_mode_all: bool,
    fixed_mode: Option<FixedMode>,
    suppress_in: bool,
    depth: usize,
}

/// One hop as written, for a chain that is read from a node other than its first.
type Hop = (Rel, Option<(u32, u32)>);

impl Parser {
    pub(super) fn bindings(&self) -> Bindings {
        Bindings {
            scope: self.scope.clone(),
            slots: self.slots,
            path_vars: self.path_vars.clone(),
            path_values: self.path_values.clone(),
            group_node_slots: self.group_node_slots.clone(),
            group_edge_slots: self.group_edge_slots.clone(),
            group_var_depth: self.group_var_depth.clone(),
            late_conds: self.late_conds.clone(),
            lets: self.lets.clone(),
            having_aggs: self.having_aggs.clone(),
            having_base: self.having_base,
            correlated: self.correlated,
            no_next: self.no_next,
            top: self.top,
            path_mode: self.path_mode,
            explicit_mode: self.explicit_mode,
            explicit_mode_all: self.explicit_mode_all,
            fixed_mode: self.fixed_mode.clone(),
            suppress_in: self.suppress_in,
            depth: self.depth,
        }
    }

    pub(super) fn restore(&mut self, b: Bindings) {
        self.scope = b.scope;
        self.slots = b.slots;
        self.path_vars = b.path_vars;
        self.path_values = b.path_values;
        self.group_node_slots = b.group_node_slots;
        self.group_edge_slots = b.group_edge_slots;
        self.group_var_depth = b.group_var_depth;
        self.late_conds = b.late_conds;
        self.lets = b.lets;
        self.having_aggs = b.having_aggs;
        self.having_base = b.having_base;
        self.correlated = b.correlated;
        self.no_next = b.no_next;
        self.top = b.top;
        self.path_mode = b.path_mode;
        self.explicit_mode = b.explicit_mode;
        self.explicit_mode_all = b.explicit_mode_all;
        self.fixed_mode = b.fixed_mode;
        self.suppress_in = b.suppress_in;
        self.depth = b.depth;
    }

    /// Run `f`; when it refuses, put the parser back where it was, so another reading can be tried.
    pub(super) fn attempt<T>(
        &mut self,
        f: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let (pos, saved) = (self.pos, self.bindings());
        let reads = (self.walk_reads.len(), self.table_reads.len());
        let out = f(self);
        if out.is_err() {
            self.pos = pos;
            self.restore(saved);
            self.walk_reads.truncate(reads.0);
            self.table_reads.truncate(reads.1);
        }
        out
    }

    /// Start a body that sees `scope` of the outer row. Returns what to put back after it.
    fn enter_correlated(&mut self, scope: HashMap<String, usize>) -> Bindings {
        let saved = self.bindings();
        self.slots += 1; // the outer row's number
        self.scope = scope;
        // The outer path is the outer row's walk, which a body's row does not carry.
        self.path_vars = HashSet::new();
        self.late_conds = None;
        self.having_aggs = None;
        self.correlated = true;
        self.reset_modes();
        self.fixed_mode = None;
        self.suppress_in = false;
        saved
    }

    /// Start a body that sees nothing of the outer row: a query of its own, in its own slots.
    pub(super) fn enter_fresh(&mut self) -> Bindings {
        let saved = self.bindings();
        self.fresh_arm();
        self.having_aggs = None;
        self.correlated = false;
        self.no_next = false;
        self.top = false;
        self.fixed_mode = None;
        self.suppress_in = false;
        saved
    }

    /// Forget every binding, as at the start of a query or of a set operator's next side.
    pub(super) fn fresh_arm(&mut self) {
        self.scope = HashMap::new();
        self.slots = 0;
        self.path_vars = HashSet::new();
        self.path_values = HashSet::new();
        self.group_node_slots = HashSet::new();
        self.group_edge_slots = HashSet::new();
        self.group_var_depth = HashMap::new();
        self.late_conds = None;
        self.lets = Vec::new();
        self.reset_modes();
    }

    /// The path mode governs one MATCH's own hops, not those of a subquery after it.
    pub(super) fn reset_modes(&mut self) {
        self.path_mode = PathMode::Trail;
        self.explicit_mode = false;
        self.explicit_mode_all = false;
    }

    /// `WALK` / `TRAIL` / `SIMPLE` / `ACYCLIC` before a pattern. A pattern starts with `(`, so a bare word here is a mode.
    fn path_mode_word(&mut self) {
        for (word, mode) in [
            ("WALK", PathMode::Walk),
            ("TRAIL", PathMode::Trail),
            ("SIMPLE", PathMode::Simple),
            ("ACYCLIC", PathMode::Acyclic),
        ] {
            if self.eat_kw(word) {
                self.path_mode = mode;
                self.explicit_mode = true;
                return;
            }
        }
    }

    /// The match mode before a `MATCH`'s first pattern, which holds for all of them. A path mode is each pattern's own.
    fn match_mode(&mut self) {
        self.reset_modes();
        if self.eat_kw("REPEATABLE") {
            self.element_words("ELEMENTS", "ELEMENT");
            self.path_mode = PathMode::Walk;
        } else if self.eat_kw("DIFFERENT") {
            self.element_words("EDGES", "EDGE");
        } else {
            return;
        }
        self.explicit_mode = true;
        self.explicit_mode_all = true;
    }

    /// `ELEMENTS`, or `ELEMENT [BINDINGS]`.
    fn element_words(&mut self, plural: &str, singular: &str) {
        if !self.eat_kw(plural) && self.eat_kw(singular) {
            self.eat_kw("BINDINGS");
        }
    }

    /// `MATCH <pattern>, … [WHERE]`, the keyword consumed: over the rows of `plan`, or on its own without one.
    pub(super) fn match_step(&mut self, plan: Option<Plan>) -> Result<Plan, String> {
        let outer_late = self.late_conds.replace(Vec::new());
        self.match_mode();
        let (mut plan, mut any) = self.patterns(plan)?;
        plan = self.apply_late(plan)?;
        self.late_conds = outer_late;
        self.reset_modes();
        // Here and not after the `WHERE`, whose own subqueries may read it.
        if self.path_read_in_subquery() {
            if std::mem::take(&mut any) {
                plan = plan.distinct();
            }
            plan = self.settle_path(plan);
        }
        if self.eat_kw("WHERE") {
            plan = plan.filter(self.bool_pred()?);
        }
        Ok(if any { plan.distinct() } else { plan })
    }

    /// The patterns of a `MATCH`, and whether the only one asked for `ANY` path. One whose repeated part reads what a
    /// later one binds is matched after that.
    fn patterns(&mut self, mut plan: Option<Plan>) -> Result<(Plan, bool), String> {
        let mut waiting: Vec<usize> = Vec::new();
        let mut any = false;
        loop {
            let end = self.pattern_end();
            if self.toks.get(end) == Some(&Tok::Comma) && self.has_quantifier(end) {
                let start = self.pos;
                match self.attempt(|p| p.next_pattern(plan.clone(), any)) {
                    Ok(next) => (plan, any) = (Some(next.0), next.1),
                    Err(e) if e.starts_with("unknown variable") => {
                        waiting.push(start);
                        self.pos = end;
                    }
                    Err(e) => return Err(e),
                }
            } else {
                let next = self.next_pattern(plan, any)?;
                (plan, any) = (Some(next.0), next.1);
            }
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        let end = self.pos;
        for start in waiting {
            self.pos = start;
            let next = self.next_pattern(plan, any)?;
            (plan, any) = (Some(next.0), next.1);
            self.pos = end;
        }
        plan.map(|plan| (plan, any))
            .ok_or_else(|| "a MATCH needs a pattern".into())
    }

    fn next_pattern(&mut self, plan: Option<Plan>, any: bool) -> Result<(Plan, bool), String> {
        if !self.explicit_mode_all {
            self.reset_modes();
        }
        let Some(plan) = plan else {
            return self.first_pattern();
        };
        let plan = if any { plan.distinct() } else { plan };
        let plan = self.settle_path(plan);
        Ok((self.step_pattern(plan)?, false))
    }

    /// The token after the pattern at the cursor: its comma, or what follows the last one.
    fn pattern_end(&self) -> usize {
        let mut depth = 0i32;
        let mut begun = false;
        for (i, t) in self.toks.iter().enumerate().skip(self.pos) {
            match t {
                Tok::LParen | Tok::LBracket | Tok::LBrace => {
                    depth += 1;
                    begun = true;
                }
                Tok::RParen | Tok::RBracket | Tok::RBrace => depth -= 1,
                _ => {}
            }
            if depth < 0 || begun && depth == 0 && matches!(t, Tok::Comma | Tok::Ident(_)) {
                return i;
            }
        }
        self.toks.len()
    }

    /// Is there a quantifier between the cursor and token `end`?
    fn has_quantifier(&self, end: usize) -> bool {
        (self.pos + 1..end).any(|i| {
            matches!(self.toks[i], Tok::Star | Tok::Plus | Tok::LBrace)
                && matches!(
                    self.toks[i - 1],
                    Tok::RParen | Tok::RBracket | Tok::Minus | Tok::RArrow
                )
        })
    }

    /// The first pattern of a query, in slots from 0. Also whether it asked for `ANY` path.
    fn first_pattern(&mut self) -> Result<(Plan, bool), String> {
        self.named_path = false;
        if let Some(name) = self.path_head()? {
            self.path_vars.insert(name);
            self.named_path = true;
        }
        let (shortest, any) = self.path_selector()?;
        let (plan, scope, slots) = match shortest {
            Some(selector) => self.shortest_pattern(selector)?,
            None => self.pattern()?,
        };
        self.scope = scope;
        self.slots = slots;
        if any && self.binds_groups() {
            return Ok((self.one_per_ends(plan, slots), false));
        }
        Ok((plan, any))
    }

    fn binds_groups(&self) -> bool {
        !self.group_node_slots.is_empty() || !self.group_edge_slots.is_empty()
    }

    /// `ANY`: one path between two nodes, whatever its group variables hold.
    fn one_per_ends(&self, plan: Plan, width: usize) -> Plan {
        if !self.binds_groups() {
            return plan.distinct();
        }
        let is_group =
            |s: &usize| self.group_node_slots.contains(s) || self.group_edge_slots.contains(s);
        plan.distinct_by((0..width).filter(|s| !is_group(s)).collect())
    }

    /// `p =` before a pattern.
    fn path_head(&mut self) -> Result<Option<String>, String> {
        if !self.at_var() || self.toks.get(self.pos + 1) != Some(&Tok::Eq) {
            return Ok(None);
        }
        let name = self.var("a path variable")?;
        self.expect(&Tok::Eq)?;
        Ok(Some(name))
    }

    /// What may stand between `p =` and the pattern: a shortest-path selector, whether it is `ANY`, and a path mode.
    fn path_selector(&mut self) -> Result<(Option<crate::ir::ShortestSelector>, bool), String> {
        let shortest = self.parse_shortest_selector()?;
        let any = shortest.is_none() && self.parse_bare_selector() == Some(true);
        if !self.explicit_mode {
            self.path_mode_word();
        }
        Ok((shortest, any))
    }

    /// Apply the inline conditions that had to wait, in the order written: every name of the statement is bound now.
    pub(super) fn apply_late(&mut self, mut plan: Plan) -> Result<Plan, String> {
        for cond in self.late_conds.take().unwrap_or_default() {
            let pred = match cond {
                LateCond::Prop { slot, key, value } => {
                    prop_eq(slot, key, self.parse_captured_where(value)?)
                }
                LateCond::Where(range) => self.parse_captured_pred(range)?,
            };
            plan = plan.filter(pred);
        }
        Ok(plan)
    }

    /// One pattern over the rows of `plan`. From a variable that is already bound it walks on from there; otherwise it
    /// is matched on its own and joined on the names it shares.
    fn step_pattern(&mut self, plan: Plan) -> Result<Plan, String> {
        let named = self.path_head()?;
        self.named_path = named.is_some();
        let (shortest, any) = self.path_selector()?;
        let group = self.is_subpath_group_start();
        if named.is_some() && group && !self.subpath_group_is_quantified() {
            return Err("a named path over an unquantified subpath group is not supported".into());
        }
        let path = named.filter(|name| self.read_later(name));
        if path.is_none() && shortest.is_none() && !any && !group {
            let start = self.pos;
            let node = self.node()?;
            if let Some(from) = node.0.as_ref().and_then(|v| self.scope.get(v)).copied() {
                if !self.group_ahead(start) {
                    let plan = self.constrain(plan, from, node)?;
                    let plan = self.present(plan, from, start);
                    return self.walk_from(plan, from);
                }
                // A group binds its variables anew. Where one of them is bound already, the two lists are joined.
                let walked = self.attempt(|p| {
                    let before = p.scope.clone();
                    let plan = p.constrain(plan.clone(), from, node)?;
                    let plan = p.present(plan, from, start);
                    let plan = p.walk_from(plan, from)?;
                    if before.iter().any(|(v, s)| p.scope.get(v) != Some(s)) {
                        return Err("a group variable is bound twice".into());
                    }
                    Ok(plan)
                });
                if walked.is_ok() {
                    return walked;
                }
            }
            self.pos = start;
            // In a subquery body the outer row is what makes the match small, so a chain that only ENDS at one of its
            // variables is walked from there. `SIMPLE` tells its first and last node apart, so a written mode is not.
            if self.correlated && !self.explicit_mode {
                let at = self.bound_node_ahead()?;
                self.pos = start;
                if let Some(at) = at {
                    let before = self.late_from.replace(start);
                    let plan = self.walk_around(plan, at);
                    self.late_from = before;
                    return plan;
                }
            }
        }
        self.joined_pattern(plan, path, shortest, any)
    }

    /// Keep the rows whose node `slot`, where the pattern at token `start` is anchored, is not null: a null matches
    /// nothing. An edge drops such a row by itself, so only a pattern that can match without one needs the test, and
    /// only after an `OPTIONAL`.
    fn present(&self, plan: Plan, slot: usize, start: usize) -> Plan {
        let mut depth = 0i32;
        let mut edges = false;
        let mut quantified = false;
        for t in &self.toks[start..] {
            match t {
                Tok::LBrace | Tok::Star | Tok::Plus if depth == 0 => quantified = true,
                Tok::Comma | Tok::Ident(_) | Tok::RBrace | Tok::RParen if depth == 0 => break,
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                Tok::RParen | Tok::RBracket | Tok::RBrace => depth -= 1,
                t => edges |= depth == 0 && starts_rel(Some(t)),
            }
            if quantified {
                break;
            }
        }
        let optional =
            |t: &Tok| matches!(t, Tok::Ident(word) if word.eq_ignore_ascii_case("OPTIONAL"));
        if (edges && !quantified) || !self.toks[..start].iter().any(optional) {
            return plan;
        }
        plan.filter(Expr::IsNull {
            expr: Box::new(Expr::Slot(slot)),
            negated: true,
        })
    }

    /// Does the pattern that starts at token `start` contain a `((…)…)` group?
    fn group_ahead(&self, start: usize) -> bool {
        let mut depth = 0i32;
        for (i, t) in self.toks.iter().enumerate().skip(start) {
            match t {
                Tok::LParen if depth == 0 && self.toks.get(i + 1) == Some(&Tok::LParen) => {
                    return true
                }
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                Tok::RParen | Tok::RBracket | Tok::RBrace if depth == 0 => return false,
                Tok::RParen | Tok::RBracket | Tok::RBrace => depth -= 1,
                Tok::Comma | Tok::Ident(_) if depth == 0 => return false,
                _ => {}
            }
        }
        false
    }

    /// Match a pattern in its own slots and join it to `plan` on the names both bind.
    fn joined_pattern(
        &mut self,
        plan: Plan,
        path: Option<String>,
        shortest: Option<crate::ir::ShortestSelector>,
        any: bool,
    ) -> Result<Plan, String> {
        let held = self.late_conds.replace(Vec::new());
        let node_groups = std::mem::take(&mut self.group_node_slots);
        let edge_groups = std::mem::take(&mut self.group_edge_slots);
        let depths = std::mem::take(&mut self.group_var_depth);
        let lists = self
            .table_lists
            .replace(node_groups.union(&edge_groups).copied().collect());
        let outer_reads = std::mem::take(&mut self.table_reads);
        let lowered = match shortest {
            Some(selector) => self.shortest_pattern(selector),
            None => self.pattern(),
        };
        self.table_lists = lists;
        let reads = std::mem::replace(&mut self.table_reads, outer_reads);
        let (mut own, mut own_scope, mut own_width) = lowered?;
        if any {
            own = self.one_per_ends(own, own_width);
        }
        let width = self.slots;
        if let Some(name) = path {
            if self.read_later(&name) {
                own = own.map_slot(own_width, Expr::Path, true);
                self.path_values.insert(width + own_width);
                own_scope.insert(name, own_width);
                own_width += 1;
            }
        }
        // The pattern's own slots now come after the working table's.
        let shift = |s: usize| width + s;
        let own_nodes = std::mem::replace(&mut self.group_node_slots, node_groups);
        self.group_node_slots
            .extend(own_nodes.into_iter().map(shift));
        let own_edges = std::mem::replace(&mut self.group_edge_slots, edge_groups);
        self.group_edge_slots
            .extend(own_edges.into_iter().map(shift));
        let own_depths = std::mem::replace(&mut self.group_var_depth, depths);
        self.group_var_depth
            .extend(own_depths.into_iter().map(|(s, d)| (shift(s), d)));
        let own_late = std::mem::replace(&mut self.late_conds, held).unwrap_or_default();
        self.late_conds
            .get_or_insert_with(Vec::new)
            .extend(own_late.into_iter().map(|c| match c {
                LateCond::Prop { slot, key, value } => LateCond::Prop {
                    slot: shift(slot),
                    key,
                    value,
                },
                other => other,
            }));

        let on: Vec<(usize, usize)> = own_scope
            .iter()
            .filter_map(|(v, &r)| self.scope.get(v).map(|&l| (l, r)))
            .collect();
        for (v, &r) in &own_scope {
            self.scope.entry(v.clone()).or_insert(width + r);
        }
        self.slots = width + own_width;
        if self.correlated {
            // The optimizer does not go into a body; this side of it is a query of its own.
            own = optimized_side(own, own_width);
        }
        if !reads.is_empty() {
            // A walk of this pattern has a condition that reads the working table, so it runs for each row of that.
            let body = Plan::join(Plan::Row, optimized_side(own, own_width), Vec::new());
            let plan = for_each_row(plan, width, body, own_width, reads);
            return Ok(on
                .into_iter()
                .fold(plan, |plan, (l, r)| plan.filter(same_element(l, width + r))));
        }
        Ok(Plan::join(plan, own, on))
    }

    /// Hold a node already bound at `slot` to what this pattern says of it: a label, properties, an inline `WHERE`.
    fn constrain(&mut self, mut plan: Plan, slot: usize, node: ParsedNode) -> Result<Plan, String> {
        let (_, label, props, where_range, label_expr, prop_exprs) = node;
        if let Some(pred) = landing_label_filter(label, label_expr, slot) {
            plan = plan.filter(pred);
        }
        plan = node_prop_filters(plan, slot, props);
        if prop_exprs.is_empty() && where_range.is_none() {
            return Ok(plan);
        }
        let (scope, slots) = (self.scope.clone(), self.slots);
        plan = self.apply_prop_exprs(plan, slot, prop_exprs, &scope, slots)?;
        if let Some(r) = where_range {
            plan = self.apply_inline_where(plan, r, &scope, slots)?;
        }
        Ok(plan)
    }

    /// The rest of a chain whose first node is bound at `from`, in the working table's slots.
    fn walk_from(&mut self, plan: Plan, from: usize) -> Result<Plan, String> {
        self.in_table_slots(from, |p, scope, slots| {
            p.extend_chain(plan, scope, slots, from)
        })
    }

    /// Lower hops with the working table's own scope and slots, under the pattern's written path mode.
    fn in_table_slots(
        &mut self,
        from: usize,
        f: impl FnOnce(&mut Self, &mut HashMap<String, usize>, &mut usize) -> Result<Plan, String>,
    ) -> Result<Plan, String> {
        let mut scope = std::mem::take(&mut self.scope);
        let mut slots = self.slots;
        let out = self.under_fixed_mode(from, |p| f(p, &mut scope, &mut slots));
        self.scope = scope;
        self.slots = slots;
        out
    }

    /// Item 3700: while a pattern is lowered under a WRITTEN restrictive mode, record the slots of its elements, and
    /// hold them to the mode afterwards.
    pub(super) fn under_fixed_mode(
        &mut self,
        from: usize,
        f: impl FnOnce(&mut Self) -> Result<Plan, String>,
    ) -> Result<Plan, String> {
        let outer_fixed = self.fixed_mode.take();
        if self.explicit_mode && self.path_mode != PathMode::Walk {
            self.fixed_mode = Some(FixedMode {
                mode: self.path_mode,
                edges: Vec::new(),
                nodes: vec![from],
                quantified: false,
            });
        }
        let lowered = f(self);
        let fixed = std::mem::replace(&mut self.fixed_mode, outer_fixed);
        let plan = lowered?;
        Ok(match fixed.and_then(|f| f.distinctness()) {
            Some(pred) => plan.filter(pred),
            None => plan,
        })
    }

    /// Which node of the chain at the cursor is already bound, when the chain can be walked both ways from it: 1 for
    /// the second node, and so on. Leaves the cursor wherever it got to.
    fn bound_node_ahead(&mut self) -> Result<Option<usize>, String> {
        self.node()?;
        let mut at = 0;
        loop {
            if self.is_subpath_group_start() || !starts_rel(self.peek()) {
                return Ok(None);
            }
            let rel = self.rel(false)?;
            // A list of edges is in the order walked, and a per-hop condition may read the hop's source.
            let one_way =
                rel.var.is_some() || rel.where_range.is_some() || !rel.prop_ranges.is_empty();
            if self.opt_quantifier()?.is_some() && one_way {
                return Ok(None);
            }
            if self.is_subpath_group_start() {
                return Ok(None);
            }
            let node = self.node()?;
            at += 1;
            if node.0.is_some_and(|v| self.scope.contains_key(&v)) {
                return Ok(Some(at));
            }
        }
    }

    /// Walk the chain at the cursor from its `at`-th node, which is bound: on to the end, then back to the start.
    /// `bound_node_ahead` read it this far already.
    fn walk_around(&mut self, plan: Plan, at: usize) -> Result<Plan, String> {
        let start = self.pos;
        let mut nodes = Vec::with_capacity(at + 1);
        let mut hops: Vec<Hop> = Vec::with_capacity(at);
        nodes.push(self.node()?);
        for _ in 0..at {
            let rel = self.rel(false)?;
            hops.push((rel, self.opt_quantifier()?));
            nodes.push(self.node()?);
        }
        let Some(root) = nodes.pop() else {
            return Err("empty chain".into());
        };
        let Some(from) = root.0.as_ref().and_then(|v| self.scope.get(v)).copied() else {
            return Err("the chain's root is not bound".into());
        };
        let plan = self.constrain(plan, from, root)?;
        let plan = self.present(plan, from, start);
        let written_before = nodes
            .iter()
            .filter_map(|n| n.0.as_ref())
            .chain(hops.iter().filter_map(|(rel, _)| rel.var.as_ref()));
        let before_first = self.walk_ahead_reads(written_before);
        self.in_table_slots(from, |p, scope, slots| {
            let mut plan = plan;
            if !before_first {
                plan = p.extend_chain(plan, scope, slots, from)?;
            }
            let mut at = from;
            while let (Some((mut rel, quant)), Some(node)) = (hops.pop(), nodes.pop()) {
                rel.dir = match rel.dir {
                    Dir::Out => Dir::In,
                    Dir::In => Dir::Out,
                    Dir::Both => Dir::Both,
                };
                (plan, at) = p.hop_step(plan, scope, slots, at, rel, quant, node)?;
            }
            if before_first {
                plan = p.extend_chain(plan, scope, slots, from)?;
            }
            Ok(plan)
        })
    }

    /// Does the rest of this pattern have a quantified part, and read one of `names` anywhere? Its conditions are tested
    /// during the walk, so what they read must be bound before it.
    fn walk_ahead_reads<'a>(&self, mut names: impl Iterator<Item = &'a String>) -> bool {
        // The cursor is between a node and a hop, or at the end of the pattern.
        let end = match self.peek() {
            t if starts_rel(t) || self.is_subpath_group_start() => self.pattern_end(),
            _ => return false,
        };
        self.has_quantifier(end) && names.any(|name| (self.pos..end).any(|i| self.names(i, name)))
    }

    /// Is a set operator between this query and another ahead, outside every bracket?
    pub(super) fn set_operator_ahead(&self) -> bool {
        let mut depth = 0i32;
        self.toks[self.pos..].iter().any(|t| {
            match t {
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                Tok::RParen | Tok::RBracket | Tok::RBrace => depth -= 1,
                Tok::Ident(s) if depth == 0 => {
                    return ["UNION", "EXCEPT", "INTERSECT"]
                        .iter()
                        .any(|kw| s.eq_ignore_ascii_case(kw))
                }
                _ => {}
            }
            false
        })
    }

    /// Is `name` written anywhere after the cursor, other than as a property? Too many is only slower.
    pub(super) fn read_later(&self, name: &str) -> bool {
        (self.pos..self.toks.len()).any(|i| self.names(i, name) || self.all_names(i))
    }

    /// Is token `i` the `*` of a `RETURN *`, which reads every name?
    fn all_names(&self, i: usize) -> bool {
        self.toks[i] == Tok::Star
            && match self.toks.get(i.wrapping_sub(1)) {
                Some(Tok::Comma) => true,
                Some(Tok::Ident(kw)) => ["RETURN", "WITH", "DISTINCT", "ALL", "SELECT"]
                    .iter()
                    .any(|k| kw.eq_ignore_ascii_case(k)),
                _ => false,
            }
    }

    /// Is token `i` the variable `name`, as far as the token before it tells?
    pub(super) fn names(&self, i: usize, name: &str) -> bool {
        matches!(&self.toks[i], Tok::Ident(n) | Tok::Quoted(n) if n == name)
            && (i == 0 || self.toks[i - 1] != Tok::Dot)
    }

    /// Is the path variable read inside a `{ … }` after the cursor? A subquery's rows do not carry the outer row's walk.
    fn path_read_in_subquery(&self) -> bool {
        let Some(name) = self.path_vars.iter().next() else {
            return false;
        };
        let mut depth = 0i32;
        for i in self.pos..self.toks.len() {
            match self.toks[i] {
                Tok::LBrace => depth += 1,
                Tok::RBrace => depth -= 1,
                _ if depth > 0 && self.names(i, name) => return true,
                _ => {}
            }
        }
        false
    }

    /// Is `name` bound by a pattern element after token `from`: `(name`, `[name` or `name = (`?
    pub(super) fn bound_later(&self, name: &str, from: usize) -> bool {
        (from..self.toks.len())
            .any(|i| self.names(i, name) && matches!(self.toks[i - 1], Tok::LParen | Tok::LBracket))
    }

    /// The path variable reads the row's own walk, which further matching would add to. Before any, keep the path as a
    /// value in a column of its own.
    pub(super) fn settle_path(&mut self, plan: Plan) -> Plan {
        let Some(name) = self.path_vars.iter().next().cloned() else {
            return plan;
        };
        self.path_vars.clear();
        if !self.read_later(&name) {
            return plan;
        }
        let slot = self.slots;
        self.slots += 1;
        self.scope.insert(name, slot);
        self.path_values.insert(slot);
        plan.map_slot(slot, Expr::Path, true)
    }

    /// Group lists and path values keep their kind when a projection moves them.
    pub(super) fn move_kinds(&mut self, items: &[RetItem]) {
        let moved: Vec<(usize, &Expr)> = items
            .iter()
            .enumerate()
            .filter_map(|(i, it)| match it {
                RetItem::Key(_, e) => Some((i, e)),
                _ => None,
            })
            .collect();
        let inner = self.bindings();
        self.group_node_slots.clear();
        self.group_edge_slots.clear();
        self.group_var_depth.clear();
        self.path_values.clear();
        for (i, e) in moved {
            match e {
                Expr::Slot(s) => self.take_kinds(&inner, std::iter::once((*s, i))),
                Expr::Path => {
                    self.path_values.insert(i);
                }
                _ => {}
            }
        }
    }

    /// Does this expression read a path that is a value?
    pub(super) fn is_path_value(&self, e: &Expr) -> bool {
        match e {
            Expr::Slot(s) => self.path_values.contains(s),
            Expr::Param(name) => self.path_reads.contains(name),
            _ => false,
        }
    }

    /// The kinds of the columns `moved` names, `(from, to)`, in the bindings `inner` left behind.
    fn take_kinds(&mut self, inner: &Bindings, moved: impl Iterator<Item = (usize, usize)>) {
        for (from, to) in moved {
            if inner.group_node_slots.contains(&from) {
                self.group_node_slots.insert(to);
            }
            if inner.group_edge_slots.contains(&from) {
                self.group_edge_slots.insert(to);
            }
            if inner.path_values.contains(&from) {
                self.path_values.insert(to);
            }
            if let Some(d) = inner.group_var_depth.get(&from) {
                self.group_var_depth.insert(to, *d);
            }
        }
    }

    /// The body of `EXISTS { … }`, `COUNT { … }` or `VALUE { … }` over the outer row, braces included: `[MATCH]
    /// <patterns> [WHERE]`, once or more, and then what `tail` reads. Returns what `tail` made of it, and the outer
    /// row's width.
    pub(super) fn correlated_body<T>(
        &mut self,
        tail: impl FnOnce(&mut Self, Plan, usize) -> Result<T, String>,
    ) -> Result<(T, usize), String> {
        let outer_width = self.slots;
        let saved = self.enter_correlated(self.scope.clone());
        let body = self.subquery_matches(Some(Plan::Row))?;
        // `opt` does not reach a body inside an `Expr` (item 501), so the one canonicalization its filters cannot do
        // without runs here. See `canon_body_labels`.
        let out = tail(self, canon_body_labels(body, outer_width + 1), outer_width)?;
        self.expect(&Tok::RBrace)?;
        self.restore(saved);
        Ok((out, outer_width))
    }

    /// [`Self::correlated_body`] for a body that reads nothing of the outer row: a query of its own.
    pub(super) fn fresh_body<T>(
        &mut self,
        tail: impl FnOnce(&mut Self, Plan) -> Result<T, String>,
    ) -> Result<T, String> {
        let saved = self.enter_fresh();
        let body = self.subquery_matches(None)?;
        let out = tail(self, body)?;
        self.expect(&Tok::RBrace)?;
        self.restore(saved);
        Ok(out)
    }

    /// `{ [MATCH] <patterns> [WHERE] {MATCH <patterns> [WHERE]}`, or nothing before a `RETURN`.
    fn subquery_matches(&mut self, row: Option<Plan>) -> Result<Plan, String> {
        self.expect(&Tok::LBrace)?;
        if self.peek_kw("RETURN") {
            return Ok(Plan::Row);
        }
        self.eat_kw("MATCH");
        let mut body = self.match_step(row)?;
        while self.eat_kw("MATCH") {
            body = self.match_step(Some(body))?;
        }
        Ok(body)
    }

    /// `OPTIONAL MATCH` in general, the keywords consumed: the whole statement, its `WHERE` included, is matched for
    /// each row, and a row with no match is kept with the new names null.
    pub(super) fn optional_match_general(&mut self, plan: Plan) -> Result<Plan, String> {
        let outer_width = self.slots;
        let outer_scope = self.scope.clone();
        let saved = self.enter_correlated(outer_scope.clone());
        let body = self.match_step(Some(Plan::Row))?;
        let mut new: Vec<(usize, String)> = self
            .scope
            .iter()
            .filter(|(n, _)| !outer_scope.contains_key(*n))
            .map(|(n, &s)| (s, n.clone()))
            .collect();
        new.sort();
        // Every new name is one column after the outer row's, in order.
        let inner = self.bindings();
        self.restore(saved);
        self.take_kinds(
            &inner,
            new.iter()
                .enumerate()
                .map(|(i, (from, _))| (*from, outer_width + i)),
        );
        for (i, (_, name)) in new.iter().enumerate() {
            self.scope.insert(name.clone(), outer_width + i);
        }
        self.slots = outer_width + new.len();
        Ok(Plan::CallInline {
            input: Box::new(plan),
            body: Box::new(canon_body_labels(body, outer_width + 1)),
            yields: new.into_iter().map(|(s, n)| (n, Expr::Slot(s))).collect(),
            outer_width,
            optional: true,
            parts: Vec::new(),
        })
    }

    /// `CALL (x, …) { … }`, its scope clause consumed.
    pub(super) fn call_correlated(
        &mut self,
        plan: Plan,
        scope_vars: &[String],
        optional: bool,
    ) -> Result<Plan, String> {
        let outer_width = self.slots;
        let mut seen: HashMap<String, usize> = HashMap::new();
        for v in scope_vars {
            let slot = self
                .scope
                .get(v)
                .ok_or_else(|| format!("CALL scope variable `{v}` is not bound"))?;
            seen.insert(v.clone(), *slot);
        }
        self.expect(&Tok::LBrace)?;
        // Matches and a plain `RETURN` decide each outer row's rows by that row alone, so they run over all outer rows
        // at once. Any other query runs for each outer row by itself.
        if let Ok(arms) = self.attempt(|p| p.call_row_local(&seen)) {
            return self.call_over_all_rows(plan, arms, optional);
        }
        let mut saved = self.enter_call(seen.clone());
        let mut body = self.query_tail(Plan::Row)?;
        while let Some((op, all)) = self.set_operator() {
            self.slots = outer_width + 1;
            self.enter_arm(seen.clone());
            let right = self.query_tail(Plan::Row)?;
            body = writes::combined(body, right, op, all);
        }
        self.expect(&Tok::RBrace)?;
        let names = call_columns(&body)?;
        for (i, name) in names.iter().enumerate() {
            saved.scope.insert(name.clone(), outer_width + i);
        }
        saved.slots = outer_width + names.len();
        self.restore(saved);
        let width = names.len();
        if let Plan::Staged(body) = body {
            return Ok(called(plan, outer_width, body, width, optional, false));
        }
        Ok(Plan::CallInline {
            input: Box::new(plan),
            body: Box::new(each_row(body, width)),
            yields: names
                .into_iter()
                .enumerate()
                .map(|(i, n)| (n, Expr::Slot(outer_width + 1 + i)))
                .collect(),
            outer_width,
            optional,
            parts: Vec::new(),
        })
    }

    /// Start a `CALL` body: only what the scope clause names is visible.
    fn enter_call(&mut self, seen: HashMap<String, usize>) -> Bindings {
        let saved = self.enter_correlated(HashMap::new());
        self.enter_arm(seen);
        self.no_next = false;
        saved
    }

    fn enter_arm(&mut self, seen: HashMap<String, usize>) {
        // The arm before this one used the same slots for other things.
        let seen_slots: HashSet<usize> = seen.values().copied().collect();
        for kinds in [
            &mut self.group_node_slots,
            &mut self.group_edge_slots,
            &mut self.path_values,
        ] {
            kinds.retain(|s| seen_slots.contains(s));
        }
        self.group_var_depth.retain(|s, _| seen_slots.contains(s));
        self.scope = seen;
        self.lets = Vec::new();
        self.path_vars = HashSet::new();
    }

    /// The arms of a body that is matches and a `RETURN` without an aggregate or paging, up to its `}`. Any other body
    /// is refused, and read again in general.
    fn call_row_local(&mut self, seen: &HashMap<String, usize>) -> Result<Vec<CallArm>, String> {
        let outer_width = self.slots;
        let saved = self.enter_call(seen.clone());
        let mut arms: Vec<CallArm> = Vec::new();
        let mut join = None;
        loop {
            self.slots = outer_width + 1;
            self.enter_arm(seen.clone());
            let mut body = Plan::Row;
            while self.eat_kw("MATCH") {
                body = self.match_step(Some(body))?;
            }
            if !self.eat_kw("RETURN") {
                return Err("not a row-local body".into());
            }
            let items = self.return_items()?;
            let paths = items
                .iter()
                .enumerate()
                .filter(|(_, it)| match it {
                    RetItem::Key(_, Expr::Slot(s)) => self.path_values.contains(s),
                    _ => false,
                })
                .map(|(i, _)| i)
                .collect();
            arms.push(CallArm {
                join,
                body: canon_body_labels(body, outer_width + 1),
                items,
                paths,
            });
            join = self.set_operator();
            if join.is_none() {
                break;
            }
        }
        self.expect(&Tok::RBrace)?;
        let aggregates = |a: &CallArm| a.items.iter().any(RetItem::has_agg);
        let one_reduction = matches!(
            arms.as_slice(),
            [CallArm { items, .. }] if matches!(items.as_slice(), [RetItem::Agg(a)] if reduces_alone(a))
        );
        if !one_reduction && arms.iter().any(aggregates) {
            return Err("not a row-local body".into());
        }
        self.restore(saved);
        Ok(arms)
    }

    fn call_over_all_rows(
        &mut self,
        plan: Plan,
        mut arms: Vec<CallArm>,
        optional: bool,
    ) -> Result<Plan, String> {
        let outer_width = self.slots;
        let rest = arms.split_off(1);
        let Some(first) = arms.pop() else {
            return Err("a CALL subquery needs a RETURN".into());
        };
        // One aggregate is an expression over the outer row: an outer row with no match keeps its row.
        if let (true, [RetItem::Agg(agg)]) = (rest.is_empty(), first.items.as_slice()) {
            let sub = reduction(agg, first.body, outer_width);
            let mut by_slot: Vec<Option<String>> = vec![None; outer_width];
            for (n, &s) in &self.scope {
                if s < outer_width {
                    by_slot[s] = Some(n.clone());
                }
            }
            let mut proj: Vec<(String, Expr)> = by_slot
                .into_iter()
                .enumerate()
                .map(|(i, nm)| (nm.unwrap_or_else(|| format!("col{i}")), Expr::Slot(i)))
                .collect();
            proj.push((agg.name.clone(), sub));
            self.scope.insert(agg.name.clone(), outer_width);
            self.slots = outer_width + 1;
            return Ok(plan.project(proj));
        }
        for i in first.paths {
            self.path_values.insert(outer_width + i);
        }
        let yields = plain_items(first.items)?;
        for (i, (name, value)) in yields.iter().enumerate() {
            // An imported name returned as itself (`RETURN *`) is still the outer row's, which `OPTIONAL` must not null.
            if !matches!(value, Expr::Slot(s) if self.scope.get(name) == Some(s)) {
                self.scope.insert(name.clone(), outer_width + i);
            }
        }
        self.slots = outer_width + yields.len();
        let parts = rest
            .into_iter()
            .map(|a| {
                let (op, all) = a.join.ok_or("a CALL arm without its set operator")?;
                Ok(crate::ir::CallPart {
                    op,
                    all,
                    body: a.body,
                    yields: plain_items(a.items)?,
                })
            })
            .collect::<Result<_, String>>()?;
        Ok(Plan::CallInline {
            input: Box::new(plan),
            body: Box::new(first.body),
            yields,
            outer_width,
            optional,
            parts,
        })
    }

    /// `CALL { … }` or `CALL () { … }`: a query of its own, run once, its rows cross-joined with the outer ones.
    /// `OPTIONAL` keeps the outer rows when it returns none.
    pub(super) fn call_uncorrelated(&mut self, plan: Plan, optional: bool) -> Result<Plan, String> {
        self.expect(&Tok::LBrace)?;
        let mut saved = self.enter_fresh();
        let body = self.nest(|p| p.query_expression())?;
        self.expect(&Tok::RBrace)?;
        let names = call_columns(&body)?;
        let outer_width = saved.slots;
        for (i, name) in names.iter().enumerate() {
            saved.scope.insert(name.clone(), outer_width + i);
        }
        saved.slots += names.len();
        self.restore(saved);
        if let Plan::Staged(body) = body {
            return Ok(called(plan, outer_width, body, names.len(), optional, true));
        }
        let right = if optional {
            Plan::NullPadIfEmpty {
                input: Box::new(body),
                width: names.len(),
            }
        } else {
            body
        };
        Ok(Plan::join(plan, right, Vec::new()))
    }

    /// `<query> {UNION | EXCEPT | INTERSECT [ALL | DISTINCT] <query>}`: each side a query with its own bindings.
    pub(super) fn query_expression(&mut self) -> Result<Plan, String> {
        let mut plan = self.query()?;
        while let Some((op, all)) = self.set_operator() {
            self.fresh_arm();
            self.correlated = false;
            // A set operator combined with NEXT is unsupported (both engines reject it);
            // a UNION arm must not consume a trailing NEXT as its own pipeline boundary.
            self.no_next = true;
            let right = self.query()?;
            plan = writes::combined(plan, right, op, all);
        }
        Ok(plan)
    }

    /// The `RETURN` of a `VALUE { … }`: one item, whose value in the body's first row is the answer.
    pub(super) fn value_return(&mut self) -> Result<Vec<RetItem>, String> {
        if !self.eat_kw("RETURN") {
            return Err("a VALUE subquery must end with RETURN <expr>".into());
        }
        let items = self.return_items()?;
        if items.len() != 1 {
            return Err("a VALUE subquery returns one expression".into());
        }
        Ok(items)
    }

    /// `VALUE { … }` over the outer row.
    pub(super) fn value_subquery(&mut self) -> Result<Expr, String> {
        let (expr, _) = self.correlated_body(|p, body, outer_width| {
            let items = p.value_return()?;
            Ok(match items.as_slice() {
                [RetItem::Agg(a)] if reduces_alone(a) => reduction(a, body, outer_width),
                [RetItem::Key(_, e)] => Expr::ScalarSubquery {
                    body: Box::new(body),
                    scalar: Box::new(e.clone()),
                    outer_width,
                },
                // Any other aggregate needs the rows of its own outer row, grouped.
                _ => Expr::ScalarSubquery {
                    body: Box::new(each_row(apply_items(body, &items)?.0, 1)),
                    scalar: Box::new(Expr::Slot(outer_width + 1)),
                    outer_width,
                },
            })
        })?;
        Ok(expr)
    }

    /// `UNION` / `EXCEPT` / `INTERSECT` `[ALL | DISTINCT]`, if one is next.
    pub(super) fn set_operator(&mut self) -> Option<(crate::ir::CombineOp, bool)> {
        use crate::ir::CombineOp;
        let op = if self.eat_kw("UNION") {
            CombineOp::Union
        } else if self.eat_kw("EXCEPT") {
            CombineOp::Except
        } else if self.eat_kw("INTERSECT") {
            CombineOp::Intersect
        } else {
            return None;
        };
        let all = self.eat_kw("ALL");
        if !all {
            self.eat_kw("DISTINCT");
        }
        Some((op, all))
    }
}

/// One side of a `CALL` body (see `call_row_local`).
struct CallArm {
    join: Option<(crate::ir::CombineOp, bool)>,
    body: Plan,
    items: Vec<RetItem>,
    /// Which items are paths.
    paths: Vec<usize>,
}

/// Is this aggregate one the evaluator reduces a body to without grouping it?
fn reduces_alone(a: &crate::ir::Agg) -> bool {
    !a.distinct
        && a.frac.is_none()
        && match a.func {
            AggFn::Count => a.arg.is_none(),
            AggFn::Sum | AggFn::Avg | AggFn::Min | AggFn::Max => a.arg.is_some(),
            _ => false,
        }
}

/// The value of an aggregate that `reduces_alone` over a body's rows for each outer row.
fn reduction(a: &crate::ir::Agg, body: Plan, outer_width: usize) -> Expr {
    match &a.arg {
        None => Expr::CountSubquery {
            body: Box::new(body),
            outer_width,
        },
        Some(arg) => Expr::AggSubquery {
            body: Box::new(body),
            scalar: Box::new(arg.clone()),
            func: a.func,
            outer_width,
        },
    }
}

/// The items of a `RETURN` without aggregates.
fn plain_items(items: Vec<RetItem>) -> Result<Vec<(String, Expr)>, String> {
    items
        .into_iter()
        .map(|it| match it {
            RetItem::Key(name, e) => Ok((name, e)),
            RetItem::Agg(_) | RetItem::AggExpr { .. } => {
                Err("an aggregate in a plain RETURN".into())
            }
        })
        .collect()
}

/// The names a `CALL` body returns. One that writes may return nothing.
fn call_columns(body: &Plan) -> Result<Vec<String>, String> {
    if let Plan::Staged(stages) = body {
        return Ok(crate::ir::stage_names(stages).unwrap_or_default());
    }
    crate::exec::output_names(body).ok_or_else(|| "a CALL subquery needs a RETURN".into())
}

/// A `CALL` whose body writes, which makes the whole statement a staged one.
fn called(
    input: Plan,
    base: usize,
    body: Vec<crate::ir::Stage>,
    width: usize,
    optional: bool,
    fresh: bool,
) -> Plan {
    Plan::Staged(vec![
        crate::ir::Stage::Read(input),
        crate::ir::Stage::Call {
            base,
            body,
            width,
            optional,
            fresh,
        },
    ])
}

/// A pattern of `width` columns, optimized as a query of its own. Alone, nothing reads its group lists and the
/// optimizer drops them, which would move every column after them.
fn optimized_side(own: Plan, width: usize) -> Plan {
    let out = optimized_body(own.clone());
    if crate::opt::width(&out) == width {
        return out;
    }
    let all = (0..width).map(|slot| (format!("col{slot}"), Expr::Slot(slot)));
    optimized_body(own.project(all.collect()))
}

/// `plan`'s `base` columns and the `added` ones that `body` gives for each of its rows alone, with `reads` bound (see
/// `Plan::EachRow`). `body` starts from `Plan::Row`, which is the row and its number; its own columns come after those.
pub(super) fn for_each_row(
    plan: Plan,
    base: usize,
    body: Plan,
    added: usize,
    reads: Vec<(String, Expr)>,
) -> Plan {
    let columns = || (0..added).map(|i| (format!("col{i}"), Expr::Slot(base + 1 + i)));
    Plan::CallInline {
        input: Box::new(plan),
        body: Box::new(Plan::EachRow {
            input: Box::new(Plan::Row),
            body: Box::new(body.project(columns().collect())),
            width: added,
            reads,
        }),
        yields: columns().collect(),
        outer_width: base,
        optional: false,
        parts: Vec::new(),
    }
}

/// `body` over each outer row alone, as a body over all of them (see `Plan::EachRow`).
pub(super) fn each_row(body: Plan, width: usize) -> Plan {
    Plan::EachRow {
        input: Box::new(Plan::Row),
        body: Box::new(body),
        width,
        reads: Vec::new(),
    }
}
