//! GQL front-end: parse a subset of ISO-GQL into the neutral IR ([`crate::ir`]).
//!
//! This is a thin compiler — it produces a `Plan` and knows nothing about
//! execution. Correctness is defined by the IR it emits: the tests assert that a
//! parsed query runs to the same rows as the hand-built plan for that query, so
//! the parser is right exactly when it reproduces the already-tested IR.
//!
//! Subset so far (grows per iteration):
//! `MATCH (a[:L]) [ -[:R]-> (b) ]* [WHERE <pred>] RETURN <item> [, <item>]*`
//! — a node, a chain of directed/undirected relationship hops, a three-valued
//! WHERE (comparisons, AND/OR/NOT, parens), and a projection of `var` / `var.key`
//! / literal items with optional `AS alias`. Aggregation, ORDER/SKIP/LIMIT,
//! DISTINCT, comma-joins, and variable-length join in later iterations.

use crate::gstr::GStr;
use std::collections::{HashMap, HashSet};

use crate::ir::{AggFn, CastTarget, CompareOp, Dir, Expr, PathMode, PathPart, Plan, TxKind};
use crate::value::Value;

mod bodies;
mod projection;
mod writes;
use projection::apply_items;

/// Whether `e`'s type is STATICALLY known to be non-boolean — a value that can never be
/// a truth value, decided from the expression shape alone (no row data). A non-bool /
/// non-null literal, arithmetic, a list / record / map constructor, a non-boolean CAST,
/// a path or path accessor, and the count/collect/scalar-aggregate subqueries are all
/// definitely non-boolean. Everything dynamic — a property, parameter, function result,
/// field/subscript, `CASE` result, or a comparison/connective (already boolean) — is NOT
/// flagged here; a dynamic value is type-checked per row by `exec::as_truth` instead.
fn definitely_non_bool(e: &Expr) -> bool {
    match e {
        Expr::Lit(v) => !matches!(v, Value::Bool(_) | Value::Null),
        Expr::Arith { .. }
        | Expr::List { .. }
        | Expr::Record { .. }
        | Expr::MapLit { .. }
        | Expr::Path
        | Expr::PathAccess { .. }
        | Expr::GremlinPath { .. }
        | Expr::CountSubquery { .. }
        | Expr::CollectSubquery { .. }
        | Expr::AggSubquery { .. } => true,
        Expr::Cast { target, .. } => !matches!(target, CastTarget::Boolean),
        _ => false,
    }
}

/// Static (plan-time) boolean-context type check, matching Postgres and the pure-TS
/// engine: a value whose type is statically known to be non-boolean is rejected wherever
/// a truth value is required — a `WHERE` / `FILTER` / `HAVING` / per-repetition / edge
/// predicate, an `AND` / `OR` / `XOR` / `NOT` operand, or a `CASE WHEN` condition —
/// regardless of whether any row would reach it. This fires even on an empty match, and
/// is what makes `WHERE 0` / `WHERE (x AND {a: 1})` a plan-time `E_INVALID_VALUE` in both
/// engines. It closes the differential-fuzzer divergence where a selective seek narrowed
/// the rows to zero before `as_truth` could reject a sibling non-boolean conjunct at
/// runtime: the reject now happens before execution, independent of the seek. A
/// dynamically-typed operand (a bare property, `NOT n.s`, a function result) is left to
/// the per-row `as_truth` check — the engine is schemaless, so its type is unknowable
/// here. `bool_ctx` marks whether `e` sits in a boolean position.
fn check_bool_ctx(e: &Expr, bool_ctx: bool) -> Result<(), String> {
    if bool_ctx && definitely_non_bool(e) {
        return Err(crate::exec::TRUTH_TYPE_ERR.to_string());
    }
    match e {
        Expr::And(a, b) | Expr::Or(a, b) | Expr::Xor(a, b) => {
            check_bool_ctx(a, true)?;
            check_bool_ctx(b, true)?;
        }
        Expr::Not(x) => check_bool_ctx(x, true)?,
        Expr::Compare { left, right, .. } | Expr::Arith { left, right, .. } => {
            check_bool_ctx(left, false)?;
            check_bool_ctx(right, false)?;
        }
        Expr::In { needle, haystack } => {
            check_bool_ctx(needle, false)?;
            check_bool_ctx(haystack, false)?;
        }
        Expr::Call { args, .. } => {
            for a in args {
                check_bool_ctx(a, false)?;
            }
        }
        Expr::Case {
            branches,
            otherwise,
        } => {
            for (cond, val) in branches {
                check_bool_ctx(cond, true)?;
                check_bool_ctx(val, false)?;
            }
            if let Some(o) = otherwise {
                check_bool_ctx(o, false)?;
            }
        }
        Expr::List { items } => {
            for it in items {
                check_bool_ctx(it, false)?;
            }
        }
        Expr::Record { fields } => {
            for (_, v) in fields {
                check_bool_ctx(v, false)?;
            }
        }
        Expr::MapLit { entries, .. } => {
            for (_, v) in entries {
                check_bool_ctx(v, false)?;
            }
        }
        Expr::Field { base, .. } | Expr::Cast { expr: base, .. } => check_bool_ctx(base, false)?,
        Expr::Index { base, index, .. } => {
            check_bool_ctx(base, false)?;
            check_bool_ctx(index, false)?;
        }
        Expr::IsNull { expr, .. } => check_bool_ctx(expr, false)?,
        _ => {}
    }
    Ok(())
}

/// A parsed node pattern head: its optional variable, the SEED label (a single
/// positive label used for `Scan`, or `None`), inline property map (empty when
/// absent), the token span of an optional inline `WHERE` predicate, and a residual
/// LABEL predicate — `Some` only for a compound label expression (`:A&B`, `:A|B`,
/// `:!A`) that the seed label does not fully cover, applied as a filter on the slot.
type ParsedNode = (
    Option<String>,
    Option<String>,
    Vec<(String, Value)>,
    Option<(usize, usize)>,
    Option<LabelExpr>,
    // Correlated inline-property expressions `{k: <expr>}` (see `props`), captured as
    // token spans and lowered to `k = <expr>` filters once the node's slot is bound.
    PropExprs,
);

/// Correlated inline-property values `{k: <expr>}` captured as `(key, token-span)`
/// pairs — parsed to filters later (see `props` / `apply_prop_exprs`).
type PropExprs = Vec<(String, (usize, usize))>;

/// An inline pattern condition not lowered yet, as its token span (see `Parser::late_conds`).
#[derive(Clone)]
enum LateCond {
    /// `{key: <expr>}` on the element in this slot of the pattern's own slot space.
    Prop {
        slot: usize,
        key: String,
        value: (usize, usize),
    },
    /// An inline `WHERE`.
    Where((usize, usize)),
}

/// A parsed node in a context that does not carry correlated inline-property
/// expressions (see `node_plain`) — `ParsedNode` without its trailing `prop_exprs`.
type PlainNode = (
    Option<String>,
    Option<String>,
    Vec<(String, Value)>,
    Option<(usize, usize)>,
    Option<LabelExpr>,
);

/// A boolean label expression (`%` = any, a label, `!`/`&`/`|`), parsed from a node's
/// `:…` (or `IS …`) label position. Lowered per-slot to a predicate over the node's
/// label set. `%` and a bare positive label need no residual filter (a bare label is
/// the seed `Scan`, `%` scans all); the compound forms do.
enum LabelExpr {
    Any,
    Label(String),
    Not(Box<LabelExpr>),
    And(Box<LabelExpr>, Box<LabelExpr>),
    Or(Box<LabelExpr>, Box<LabelExpr>),
}

impl LabelExpr {
    /// A single positive label to seed the `Scan` on — `Label(L)`, or the first one
    /// found down a conjunction chain (`A & …` seeds on `A`); `None` otherwise.
    fn seed_label(&self) -> Option<String> {
        match self {
            LabelExpr::Label(l) => Some(l.clone()),
            LabelExpr::And(a, b) => a.seed_label().or_else(|| b.seed_label()),
            _ => None,
        }
    }
    /// As an edge's type list (see `Rel::etypes`): `A|B|C`, `!(A|B|C)` with its `"!"` mark, or any type. `None` for an
    /// expression a list cannot say.
    fn edge_types(&self) -> Option<Vec<String>> {
        fn any_of(le: &LabelExpr, out: &mut Vec<String>) -> bool {
            match le {
                LabelExpr::Label(l) => {
                    out.push(l.clone());
                    true
                }
                LabelExpr::Or(a, b) => any_of(a, out) && any_of(b, out),
                _ => false,
            }
        }
        let (mut out, positive) = match self {
            LabelExpr::Any => return Some(Vec::new()),
            LabelExpr::Not(x) => (vec!["!".to_string()], &**x),
            other => (Vec::new(), other),
        };
        any_of(positive, &mut out).then_some(out)
    }

    /// `Some(self)` when a residual per-slot filter is needed — every compound form.
    /// A bare label is covered by the seed `Scan`; `%` scans everything.
    fn needs_filter(self) -> Option<LabelExpr> {
        match self {
            LabelExpr::Any | LabelExpr::Label(_) => None,
            other => Some(other),
        }
    }
}

/// Wrap a plan in `count(*)`, so an UNCORRELATED `COUNT { … }` is a COUNT and not a row tally.
///
/// `Expr::UncorrelatedCount` was evaluated as `pull(body).rows()` — which materializes every row
/// to learn how many there are. The identical query written at the top level
/// (`MATCH … RETURN count(*)`) reaches the degree products instead and never walks a path: at
/// 200,000 vertices / 1,000,000 edges, `COUNT { (:P)-[:K]->(b)-[:K]->(c) }` cost ~58ms of body
/// time against 2.8ms for the same pattern counted at the top level, because 5,000,000 rows were
/// built to be counted (item 501).
///
/// Counting inside the plan also has to come BEFORE `optimized_body`, since it is the
/// `Aggregate` node that the `count(*)` fast paths match on.
fn counted(body: Plan) -> Plan {
    Plan::Aggregate {
        input: Box::new(body),
        keys: Vec::new(),
        aggs: vec![crate::ir::Agg {
            func: crate::ir::AggFn::Count,
            arg: None,
            distinct: false,
            name: "c".into(),
            frac: None,
            null_on_empty: false,
            numeric_only: false,
            empty_no_row: false,
        }],
    }
}

/// Optimize a self-contained (UNCORRELATED) subquery body.
///
/// `opt` rewrites the plan it is handed and never descends into a `Plan` nested inside an `Expr`
/// (item 500), so a subquery body reached exec exactly as the parser emitted it: stacked
/// `Filter`s rather than one `And`, a pre-canonical label test, no seed, and — the expensive one
/// — no shape the `count(*)` degree products can match. Measured at 200,000 vertices / 1,000,000
/// edges, body cost with the 200,000-row egress of the enclosing projection subtracted:
///
/// ```text
///   COUNT { (:P)-[:K]->(b)-[:K]->(c) }     ~58ms   the same query at top level: 2.8ms
///   COUNT { (b:P) WHERE b.age = 42 }       ~12ms   the same query at top level: 0.2ms
///   COUNT { (:P)-[:K]->(b) }               ~11ms   the same query at top level: 0.5ms
/// ```
///
/// An UNCORRELATED body is a complete plan over the store — no `Row` leaf standing in for the
/// outer row, no provenance column, no outer slots — so optimizing it is exactly optimizing a
/// top-level query, which is why this is safe to do here and a CORRELATED body is not (that one
/// is still open; its `Row` leaf and outer-slot references are a different contract).
///
/// Blind to indexes, because the parser has no store: a seedable predicate still becomes a
/// scan-fallback seek, which is what `optimize` does without an oracle.
fn optimized_body(body: Plan) -> Plan {
    crate::opt::optimize(body)
}

/// `Row`-relative output width of a CORRELATED subquery body, with `Plan::Row` standing for the
/// outer row plus its provenance column (`row_width`). `None` for any shape whose width is not
/// plainly readable — the callers below then claim nothing.
fn body_width(p: &Plan, row_width: usize) -> Option<usize> {
    Some(match p {
        Plan::Row => row_width,
        Plan::Expand {
            input, bind_edge, ..
        } => body_width(input, row_width)? + usize::from(*bind_edge) + 1,
        Plan::VarLength { input, .. } | Plan::ShortestPath { input, .. } => {
            body_width(input, row_width)? + 1
        }
        Plan::Filter { input, .. } | Plan::Distinct { input } => body_width(input, row_width)?,
        _ => return None,
    })
}

/// Is `slot` a NODE endpoint that the BODY ITSELF appended?
///
/// Deliberately narrower than `opt::slot_is_node`, which it mirrors, because the contract here is
/// different: a correlated body's `Plan::Row` stands for the whole outer row, whose columns may
/// be anything the outer query projected — a number, a list, a map. So an outer slot is never
/// claimed (`slot < row_width` refuses), and a body slot is claimed only on an EXACT endpoint
/// match. Both guards, not one: if `row_width` were ever under-counted, the exact-endpoint match
/// still cannot land on an outer column.
fn body_node_slot(p: &Plan, slot: usize, row_width: usize) -> bool {
    if slot < row_width {
        return false;
    }
    match p {
        Plan::Expand {
            input, bind_edge, ..
        } => match body_width(input, row_width) {
            // The endpoint node is the LAST appended slot; a bound edge sits one before it, and
            // an edge is NOT a node — `IsLabeled` would answer its TYPE wrongly.
            Some(w) if slot == w + usize::from(*bind_edge) => true,
            _ => body_node_slot(input, slot, row_width),
        },
        Plan::VarLength { input, .. } | Plan::ShortestPath { input, .. } => {
            match body_width(input, row_width) {
                Some(w) if slot == w => true,
                _ => body_node_slot(input, slot, row_width),
            }
        }
        Plan::Filter { input, .. } | Plan::Distinct { input } => {
            body_node_slot(input, slot, row_width)
        }
        _ => false,
    }
}

/// `'L' IN labels(slot)` → `IsLabeled { slot, [L] }` inside a correlated body, recursing through
/// the boolean combinators. The same rewrite `opt::normalize_pred` does for a top-level plan,
/// and the same node gate — but reachable, because `opt` never descends into a `Plan` nested
/// inside an `Expr` (item 500).
fn canon_label_pred(e: Expr, input: &Plan, row_width: usize) -> Expr {
    match e {
        Expr::In { needle, haystack } => {
            if let (Expr::Lit(Value::Str(l)), Expr::Call { name, args }) =
                (needle.as_ref(), haystack.as_ref())
            {
                if name == "labels" && args.len() == 1 {
                    if let Expr::Slot(s) = args[0] {
                        if body_node_slot(input, s, row_width) {
                            return Expr::IsLabeled {
                                slot: s,
                                labels: vec![l.to_string()],
                            };
                        }
                    }
                }
            }
            Expr::In { needle, haystack }
        }
        Expr::Not(a) => Expr::Not(Box::new(canon_label_pred(*a, input, row_width))),
        Expr::And(a, b) => Expr::And(
            Box::new(canon_label_pred(*a, input, row_width)),
            Box::new(canon_label_pred(*b, input, row_width)),
        ),
        Expr::Or(a, b) => Expr::Or(
            Box::new(canon_label_pred(*a, input, row_width)),
            Box::new(canon_label_pred(*b, input, row_width)),
        ),
        other => other,
    }
}

/// Canonicalize the LABEL tests in a correlated subquery body's filters.
///
/// `opt` rewrites only the plan it is handed and never descends into a `Plan` nested inside an
/// `Expr` (item 500), so a correlated body kept GQL's raw spelling of `(b:L)` —
/// `'L' IN labels(slot)`, which BUILDS a `Value::List` of the node's labels and hashes a string
/// per row. `IsLabeled` is the same question answered against the label buckets: a tautology
/// short-circuit, a membership bitset, or a binary search, and no per-row allocation.
///
/// Measured at 200,000 vertices / 1,000,000 edges, `COUNT { (x)-[:KNOWS]->(b:Half) WHERE
/// b.age > 50 }` cost 186.1 ms against 17.9 for the same body with the label dropped and 22.2
/// for one with TWO property filters — so the cost is the label test alone, not the filter
/// count. The top-level twin of the same query is 3.3 ms (item 521).
///
/// Only `Filter` and `Expand` are walked. Anything else ends the walk, which is the conservative
/// answer: this rewrite reshapes nothing and introduces no seed, so a body it declines is
/// exactly the body that ran before.
fn canon_body_labels(body: Plan, row_width: usize) -> Plan {
    match body {
        Plan::Filter { input, pred } => {
            let input = canon_body_labels(*input, row_width);
            let pred = canon_label_pred(pred, &input, row_width);
            Plan::Filter {
                input: Box::new(input),
                pred,
            }
        }
        Plan::Expand {
            input,
            from,
            dir,
            edge_label,
            bind_edge,
            double_loops,
        } => Plan::Expand {
            input: Box::new(canon_body_labels(*input, row_width)),
            from,
            dir,
            edge_label,
            bind_edge,
            double_loops,
        },
        other => other,
    }
}

/// The label predicate for a NON-seed node (a landing node — it has no `Scan` to
/// carry a seed label, so the WHOLE label constraint is a filter). `None` when the
/// node is unlabelled or `:%` (any). Combines the seed label and the compound
/// residual that `node()` split apart.
fn landing_label_filter(
    label: Option<String>,
    label_expr: Option<LabelExpr>,
    slot: usize,
) -> Option<Expr> {
    if let Some(le) = label_expr {
        Some(lower_label_expr(&le, slot)) // compound already includes the seed label
    } else {
        label.map(|l| lower_label_expr(&LabelExpr::Label(l), slot))
    }
}

/// Lower a label expression to a boolean predicate over the element in `slot`: a label
/// `L` → `'L' IN labels(slot)`, `%` → TRUE, with the boolean operators.
fn lower_label_expr(le: &LabelExpr, slot: usize) -> Expr {
    lower_label_of(le, &Expr::Slot(slot))
}

/// [`lower_label_expr`] over the element an expression yields.
fn lower_label_of(le: &LabelExpr, element: &Expr) -> Expr {
    let go = |x: &LabelExpr| Box::new(lower_label_of(x, element));
    match le {
        LabelExpr::Any => Expr::Lit(Value::Bool(true)),
        LabelExpr::Label(l) => Expr::In {
            needle: Box::new(Expr::Lit(Value::Str(l.clone().into()))),
            haystack: Box::new(Expr::Call {
                name: "labels".into(),
                args: vec![element.clone()],
            }),
        },
        LabelExpr::Not(x) => Expr::Not(go(x)),
        LabelExpr::And(a, b) => Expr::And(go(a), go(b)),
        LabelExpr::Or(a, b) => Expr::Or(go(a), go(b)),
    }
}

/// The ISO/IEC 39075 reserved words (verbatim from the now-removed lenke-core's list) — none may be a
/// bare identifier (a variable or label name). See [`Parser::var`] and [`Parser::name`].
const RESERVED_WORDS: &str = "abs acos all all_different and any array as asc ascending asin at atan \
atan2 avg big bigint binary bool boolean both btrim by byte_length bytes call cardinality case cast \
ceil ceiling char char_length character_length characteristics close coalesce collect_list commit \
copy cos cosh cot count create current_date current_graph current_property_graph current_schema \
current_time current_timestamp date datetime day dec decimal degrees delete desc descending detach \
distinct double drop duration duration_between element_id else end except exists exp false filter \
finish float float16 float32 float64 float128 float256 floor for from group having home_graph \
home_property_graph home_schema hour if implies in insert int integer int8 integer8 int16 integer16 \
int32 integer32 int64 integer64 int128 integer128 int256 integer256 intersect interval is leading \
left let like limit list ln local local_datetime local_time local_timestamp log log10 lower ltrim \
match max min minute mod month next nodetach normalize not nothing null nulls nullif octet_length of \
offset optional or order otherwise parameter parameters path path_length paths percentile_cont \
percentile_disc power precision property_exists radians real record remove replace reset return \
right rollback rtrim same schema second select session session_user set signed sin sinh size skip \
small smallint sqrt start stddev_pop stddev_samp string sum tan tanh then time timestamp trailing \
trim true typed ubigint uint uint8 uint16 uint32 uint64 uint128 uint256 union unknown unsigned upper \
use usmallint value varbinary varchar variable when where with xor year yield zoned zoned_datetime \
zoned_time abstract aggregate aggregates alter catalog clear clone constraint current_role \
current_user data directory dryrun exact existing function gqlstatus grant instant infinity number \
numeric on open partition procedure product project query records reference rename revoke substring \
system_user temporal unique unit values whitespace";

/// Is `word` (case-insensitive) an ISO reserved word, hence not a bare identifier?
fn is_reserved_word(word: &str) -> bool {
    use std::collections::HashSet;
    use std::sync::OnceLock;
    static R: OnceLock<HashSet<&'static str>> = OnceLock::new();
    R.get_or_init(|| RESERVED_WORDS.split(' ').collect())
        .contains(word.to_ascii_lowercase().as_str())
}

fn reserved_error(word: &str, what: &str) -> String {
    format!(
        "`{word}` is a reserved word and can't be used bare as {what}; \
         quote it as a delimited identifier with backticks: `{word}`"
    )
}

/// Bind `name` to `slot`, or, where it is bound already, say which two slots must hold the same element.
fn bind_or_repeat(
    scope: &mut HashMap<String, usize>,
    name: &str,
    slot: usize,
) -> Option<(usize, usize)> {
    if let Some(&before) = scope.get(name) {
        return Some((slot, before));
    }
    scope.insert(name.to_string(), slot);
    None
}

/// `slot a = slot b`: a variable a pattern names twice is one element.
fn same_element(a: usize, b: usize) -> Expr {
    Expr::Compare {
        op: CompareOp::Eq,
        left: Box::new(Expr::Slot(a)),
        right: Box::new(Expr::Slot(b)),
    }
}

/// `<element in slot>.key = value`.
fn prop_eq(slot: usize, key: String, value: Expr) -> Expr {
    Expr::Compare {
        op: CompareOp::Eq,
        left: Box::new(Expr::Prop { slot, key }),
        right: Box::new(value),
    }
}

/// Turn a node's inline properties `{k: v, …}` into ONE conjunctive filter on its slot — the
/// exact lowering of `WHERE slot.k = v AND …`. Sharing this single form is what makes
/// `(n:L {k: v})` and `MATCH (n:L) WHERE n.k = v` optimize to the same plan (and seed the same
/// index), so the two spellings cannot cost differently.
///
/// ONE `Filter` holding an `And`, not a CHAIN of filters, and that is the whole point for more
/// than one property: `seed_from_conjuncts` flattens an `And` and ranks the conjuncts by
/// SELECTIVITY, while a chain gives it one comparison at a time and the seed falls to whichever
/// filter sits where the optimizer looks. Measured at item 489: `(n:Person {dept: 'eng', age:
/// 30})` cost 0.089 ms against 0.019 for `WHERE n.dept = 'eng' AND n.age = 30` — the same
/// question, 4.7x apart, with this function's own doc comment claiming they shared a plan.
fn node_prop_filters(plan: Plan, slot: usize, props: Vec<(String, Value)>) -> Plan {
    let conj = props
        .into_iter()
        // `{k: null}` is `k = null` like every other value: UNKNOWN, so it matches nothing (owner
        // ruling Q7, item 3711). It used to lower to `IS NULL` and matched a stored null AND an
        // absent key, the one place a pattern erased the stored-null/absent distinction. Edge
        // inline properties always lowered this way. `property_exists(n, k) AND n.k IS NULL`
        // isolates a stored null; `n.k IS NULL` keeps the old reading.
        .map(|(k, val)| Expr::Compare {
            op: CompareOp::Eq,
            left: Box::new(Expr::Prop { slot, key: k }),
            right: Box::new(Expr::Lit(val)),
        })
        .reduce(|a, b| Expr::And(Box::new(a), Box::new(b)));

    match conj {
        Some(f) => plan.filter(f),
        None => plan,
    }
}

/// The direction an ISO `<abbreviated edge pattern>` carries on its own (audit item 166).
///
/// The three "or" forms collapse to `Dir::Both` because `~` already carries no direction in this
/// engine, so left-or-undirected, undirected-or-right and left-or-right are each `In ∪ Out` over
/// a store where every edge is directed — see the pairing table in `Parser::rel`.
fn abbreviated_dir(open: &Tok) -> Result<Dir, String> {
    match open {
        Tok::RArrow => Ok(Dir::Out),                       // `->`  pointing right
        Tok::LArrow => Ok(Dir::In),                        // `<-`  pointing left
        Tok::Tilde                                         // `~`   undirected
        | Tok::Minus                                       // `-`   any direction
        | Tok::LTilde                                      // `<~`  left or undirected
        | Tok::TildeR                                      // `~>`  undirected or right
        | Tok::LrArrow => Ok(Dir::Both),                   // `<->` left or right
        // Unreachable via `rel`, which only ever passes a delimiter it just consumed; kept as a
        // loud error rather than a silent default so a new delimiter token cannot acquire a
        // direction by accident.
        other => Err(format!("`{other:?}` is not an edge-pattern delimiter")),
    }
}

/// Does a relationship pattern start here? Any of the seven ISO edge-pattern delimiters opens
/// one, abbreviated or bracketed.
///
/// One predicate because the three-token form of this test was duplicated at EIGHT call sites,
/// and adding the four missing delimiters in item 166 would otherwise have meant getting all
/// eight right by hand — a shape where one miss is a silently unreachable production.
fn starts_rel(t: Option<&Tok>) -> bool {
    matches!(
        t,
        Some(
            Tok::Minus
                | Tok::LArrow
                | Tok::Tilde
                | Tok::RArrow
                | Tok::LrArrow
                | Tok::LTilde
                | Tok::TildeR
        )
    )
}

/// An accessor over a path that is a VALUE (`Expr::Path` evaluated: `{vertices, edges, length}`).
fn path_value_part(part: PathPart, path: &Expr) -> Expr {
    let field = |key: &str| Expr::Field {
        base: Box::new(path.clone()),
        key: key.into(),
    };
    let arith = |op, left, right| Expr::Arith {
        op,
        left: Box::new(left),
        right: Box::new(right),
    };
    match part {
        PathPart::Nodes => field("vertices"),
        PathPart::Relationships => field("edges"),
        PathPart::Length => field("length"),
        PathPart::Cardinality => arith(
            crate::ir::ArithOp::Add,
            arith(
                crate::ir::ArithOp::Mul,
                field("length"),
                Expr::Lit(Value::Num(2.0)),
            ),
            Expr::Lit(Value::Num(1.0)),
        ),
        PathPart::Elements => Expr::Call {
            name: "_path_elements".into(),
            args: vec![path.clone()],
        },
    }
}

/// An `OPTIONAL MATCH` that is one step of the plan (see `Parser::optional_step`).
enum OptionalStep {
    Scan {
        label: Option<String>,
        filters: Vec<(String, Expr)>,
        node_slot: usize,
    },
    Hop {
        from: usize,
        dir: Dir,
        edge_label: Vec<String>,
        bind_edge: bool,
        landing_pred: Option<Box<Expr>>,
    },
}

impl OptionalStep {
    fn over(self, plan: Plan) -> Plan {
        let input = Box::new(plan);
        match self {
            Self::Scan {
                label,
                filters,
                node_slot,
            } => Plan::OptionalScan {
                input,
                label,
                filters,
                node_slot,
            },
            Self::Hop {
                from,
                dir,
                edge_label,
                bind_edge,
                landing_pred,
            } => Plan::OptionalExpand {
                input,
                from,
                dir,
                edge_label,
                // GQL OPTIONAL MATCH lands NULL for a node with no match.
                keep_source: false,
                bind_edge,
                landing_pred,
            },
        }
    }
}

/// A group variable's list read whole: its elements, where the slot holds their bare ids. What reads only its
/// length, or passes it on with its kind, takes the slot back (`group_slot`).
fn group_elements(kind: crate::ir::ElemKind, list: Expr) -> Expr {
    let name = match kind {
        crate::ir::ElemKind::Node => "_group_nodes",
        crate::ir::ElemKind::Edge => "_group_edges",
        crate::ir::ElemKind::Plain => return list,
    };
    Expr::Call {
        name: name.into(),
        args: vec![list],
    }
}

/// Items a statement passes on to the next: a group variable stays the list it is.
fn carried(items: Vec<RetItem>) -> Vec<RetItem> {
    items
        .into_iter()
        .map(|it| match it {
            RetItem::Key(name, e) => {
                let slot = group_slot(&e).cloned();
                RetItem::Key(name, slot.unwrap_or(e))
            }
            it => it,
        })
        .collect()
}

/// The slot `group_elements` was made from.
fn group_slot(e: &Expr) -> Option<&Expr> {
    match e {
        Expr::Call { name, args } if name == "_group_nodes" || name == "_group_edges" => {
            args.first().filter(|a| matches!(a, Expr::Slot(_)))
        }
        _ => None,
    }
}

/// A parsed relationship pattern `-[var:Type {props}]->`: direction, edge type,
/// an optional bound variable, and inline properties (a match filter in a
/// pattern, edge properties to write in an INSERT).
struct Rel {
    dir: Dir,
    /// The edge types: EMPTY for an UNTYPED relationship (`-->`, `-[r]->`, `-[]->`)
    /// which traverses edges of ANY type, one entry for `-[:T]->`, or several for a
    /// disjunction `-[:A|B]->` (matches an edge whose type is any of them).
    etypes: Vec<String>,
    var: Option<String>,
    props: Vec<(String, Value)>,
    /// Inline edge property EXPRESSIONS (`-[:R {w: date('…'), n: a.n}]->`), populated
    /// only in an INSERT context (`rel(insert_ctx = true)`). Empty otherwise.
    prop_exprs: Vec<(String, Expr)>,
    /// The same in a MATCH, where they are conditions on the edge: their token spans, as a node's.
    prop_ranges: PropExprs,
    /// A label expression `etypes` cannot say (`-[:R&S]->`): a condition on the edge.
    label_expr: Option<LabelExpr>,
    /// Token span of an inline `WHERE pred` on the edge (`-[e:T WHERE pred]->`),
    /// re-parsed once the edge is bound to a slot; `None` when absent.
    where_range: Option<(usize, usize)>,
}

impl Rel {
    /// Does it ask more of an edge than one of its types?
    fn has_condition(&self) -> bool {
        !self.props.is_empty()
            || !self.prop_ranges.is_empty()
            || self.label_expr.is_some()
            || self.where_range.is_some()
    }
}

/// Aggregate outputs referenced inside a projection expression use a slot at this
/// base + local index (`count(*) + 1` → `Slot(AGG_SLOT_BASE) + 1`), distinguishing
/// them from ordinary binding slots so `apply_items` can rewrite them to the real
/// post-aggregation column once the group schema is assembled.
///
/// It is only a sentinel far above any real per-query binding slot (a query has dozens,
/// never millions) and is never serialized, so its exact value is immaterial — but it
/// MUST fit in `usize` on every target. `1 << 28` clears real slots by a factor of
/// hundreds of millions while still fitting 32-bit `usize` (wasm32); `1 << 40` did not,
/// and const-overflowed the wasm build.
const AGG_SLOT_BASE: usize = 1 << 28;

/// Default expression-complexity ceiling when a graph does not configure one (see
/// [`Parser::max_depth`] and the `operatorChain` limit). This is ONE unified guard:
/// nesting (`((…))`, `NOT`/unary chains) and flat left-nested operator chains
/// (`a AND b AND …`) both charge the same counter, because native builds a
/// left-nested `Expr` tree that a later recursive optimize/exec/`Drop` walks to that
/// depth — so a long flat chain overflows the stack exactly like deep nesting.
///
/// 1024 is far above any legitimate query (real expressions nest a handful deep) yet
/// safely below the stack-overflow threshold on the SMALLEST recursive path any engine
/// runs — the TS `@lenke/gql` parser's recursive descent faults (`RangeError`) at
/// ~1900-deep nesting, the wasm build's shadow-stack at ~3830, cargo's 2 MB test
/// threads around ~2100; the guard must fire (a clean coded error) BEFORE any of those,
/// so the cap sits ~2× under the tightest. The graph's `limits.operatorChain` overrides
/// it (a higher value trades safety margin for longer chains and is honored only up to
/// the runtime's structural ceiling — raising it past a runtime's recursion limit can
/// fault before the configured cap is reached). MUST match the TS parser's default so
/// the two engines accept/reject the same queries.
pub(crate) const DEFAULT_MAX_EXPR_DEPTH: usize = 1024;

/// A parsed RETURN item: a keyed expression (a grouping key / plain projection), a
/// bare aggregate, or an expression that CONTAINS aggregates (`count(*) + 1`) — the
/// last carries the hoisted aggregates and an expression that references them by
/// `AGG_SLOT_BASE`-offset slots.
enum RetItem {
    Key(String, Expr),
    Agg(crate::ir::Agg),
    AggExpr {
        name: String,
        expr: Expr,
        aggs: Vec<crate::ir::Agg>,
    },
}

impl RetItem {
    fn name(&self) -> String {
        match self {
            Self::Key(n, _) => n.clone(),
            Self::Agg(a) => a.name.clone(),
            Self::AggExpr { name, .. } => name.clone(),
        }
    }
    fn has_agg(&self) -> bool {
        matches!(self, Self::Agg(_) | Self::AggExpr { .. })
    }
}

/// Map an aggregate function name (case-insensitive) to its `AggFn`.
/// `left IN [items]` desugared to `left = i0 OR left = i1 OR …`. An empty list is
/// a constant FALSE (`1 = 0`), so `x IN []` never matches; a non-empty list keeps
/// the `=` operator's three-valued semantics (a NULL element/operand → UNKNOWN).
/// The longest list literal `IN` desugars into an OR-chain, above which it stays an `Expr::In`
/// so the evaluator's hashed `in_set` serves it. Deliberately the SAME 32 that
/// `opt::normalize_pred` uses for a `Lit(List)` haystack: the two spellings must cross over at
/// the same length or they are two prices for one question.
const IN_CHAIN_MAX: usize = 32;

/// Is this expression a literal that `in_set` will actually accept as a set element?
///
/// Folding a long list to `Lit(List)` only pays if `in_set` then takes it, so this predicate
/// MIRRORS `in_set`'s element filter exactly — `Bool`, `Str`, `Null` (carried as `has_null`, which
/// is what preserves the FALSE-vs-UNKNOWN distinction a membership test cannot otherwise see) and
/// any `Num` that is not NaN. If the two ever disagree the fold is wrong in one direction or the
/// other: too strict keeps a chain `in_set` would have hashed, too loose folds a list `in_set`
/// declines, and `eval` then BROADCASTS the haystack across the batch (item 185's defect).
///
/// NOT `is_finite`, which was the first version here and is over-strict: `in_set` accepts
/// INFINITY because `equals` compares `Num`s with `==`, so `Inf == Inf` is true and `group_key`
/// agrees. Only NaN disagrees, and `in_set`'s own comment records that a mutant accepting
/// non-finites "changed no answer". `1e400` is a reachable way to write an infinite literal; a
/// NaN literal has no GQL spelling, so that half of this test is defensive.
fn is_in_set_lit(e: &Expr) -> bool {
    match e {
        Expr::Lit(v) => match v {
            crate::value::Value::Bool(_)
            | crate::value::Value::Str(_)
            | crate::value::Value::Null => true,
            crate::value::Value::Num(x) => !x.is_nan(),
            _ => false,
        },
        _ => false,
    }
}

fn in_chain(left: &Expr, items: Vec<Expr>) -> Expr {
    let eq = |item: Expr| Expr::Compare {
        op: CompareOp::Eq,
        left: Box::new(left.clone()),
        right: Box::new(item),
    };
    let mut it = items.into_iter();
    match it.next() {
        None => Expr::Compare {
            op: CompareOp::Eq,
            left: Box::new(Expr::Lit(crate::value::Value::Num(1.0))),
            right: Box::new(Expr::Lit(crate::value::Value::Num(0.0))),
        },
        Some(first) => it.fold(eq(first), |acc, item| {
            Expr::Or(Box::new(acc), Box::new(eq(item)))
        }),
    }
}

fn agg_fn(name: &str) -> Option<AggFn> {
    Some(match name.to_ascii_uppercase().as_str() {
        "COUNT" => AggFn::Count,
        "SUM" => AggFn::Sum,
        "MIN" => AggFn::Min,
        "MAX" => AggFn::Max,
        "AVG" => AggFn::Avg,
        // The TS engine's list aggregate is `collect_list` (SKIPS nulls); `collect` is a
        // superset alias. Distinct from Gremlin fold's null-keeping `Collect`.
        "COLLECT_LIST" | "COLLECT" => AggFn::CollectList,
        "STDDEV_POP" => AggFn::StddevPop,
        "STDDEV_SAMP" => AggFn::StddevSamp,
        "PERCENTILE_CONT" => AggFn::PercentileCont,
        "PERCENTILE_DISC" => AggFn::PercentileDisc,
        _ => return None,
    })
}

/// Parse a GQL query into a plan, or an error message.
pub fn parse(query: &str) -> Result<Plan, String> {
    parse_with_params(query, &[])
}

/// Parse a GQL query, substituting each `$name` with the supplied parameter value
/// at parse time. An unbound `$name` is a parse error. The values are typed, so
/// they are never spliced into the query text (no injection), and the planner sees
/// literals (so `WHERE k = $p` / `{k: $p}` still seed an index).
pub fn parse_with_params(query: &str, params: &[(String, Value)]) -> Result<Plan, String> {
    parse_internal(query, params, false, DEFAULT_MAX_EXPR_DEPTH)
}

/// Like [`parse_with_params`] but with an explicit expression-complexity ceiling —
/// the query path passes the graph's `limits.operatorChain` so a per-graph
/// `maxOperatorChain` is honored (both nesting and flat operator chains).
pub fn parse_with_params_limited(
    query: &str,
    params: &[(String, Value)],
    max_depth: usize,
) -> Result<Plan, String> {
    parse_internal(query, params, false, max_depth)
}

/// Parse a query in PREPARED mode: each `$name` becomes an unbound
/// [`Expr::Param`](crate::ir::Expr::Param) instead of being substituted, so the
/// parsed plan can be cached and bound to different values per run (see
/// [`crate::bind::bind_params`]). Params in `LIMIT`/`SKIP` and literal-only
/// positions (INSERT / procedure config) are not supported in prepared mode.
pub fn parse_prepared(query: &str) -> Result<Plan, String> {
    // Prepared statements are parsed graph-independently (once, then run against any
    // graph), so there is no per-graph limit to read here — use the safe default.
    parse_internal(query, &[], true, DEFAULT_MAX_EXPR_DEPTH)
}

/// Like [`parse_prepared`] but with an explicit expression-complexity ceiling — the
/// per-`prepare` `maxOperatorChain`. Prepared statements are graph-independent, so this
/// override (not the run-graph's limit) is what a prepared statement is checked against.
pub fn parse_prepared_limited(query: &str, max_depth: usize) -> Result<Plan, String> {
    parse_internal(query, &[], true, max_depth)
}

fn parse_internal(
    query: &str,
    params: &[(String, Value)],
    prepared: bool,
    max_depth: usize,
) -> Result<Plan, String> {
    let (toks, spans, chars) = lex(query)?;
    let mut p = Parser {
        toks,
        spans,
        chars,
        pos: 0,
        scope: HashMap::new(),
        slots: 0,
        path_vars: HashSet::new(),
        path_values: HashSet::new(),
        correlated: false,
        late_from: None,
        group_node_slots: HashSet::new(),
        group_edge_slots: HashSet::new(),
        group_var_depth: HashMap::new(),
        late_conds: None,
        walk: None,
        walk_reads: Vec::new(),
        table_reads: Vec::new(),
        table_lists: None,
        path_reads: HashSet::new(),
        reads_made: 0,
        named_path: false,
        lets: Vec::new(),
        suppress_in: false,
        path_mode: PathMode::Trail,
        explicit_mode: false,
        explicit_mode_all: false,
        fixed_mode: None,
        having_aggs: None,
        having_base: 0,
        params: params.iter().cloned().collect(),
        prepared,
        no_next: false,
        top: false,
        depth: 0,
        max_depth,
    };
    // ISO transaction-control command (`START TRANSACTION`/`COMMIT`/`ROLLBACK`)? A
    // linear query never begins with a bare START/COMMIT/ROLLBACK, so there is no
    // ambiguity. It is a standalone statement — no UNION tail.
    if p.peek_kw("START") || p.peek_kw("COMMIT") || p.peek_kw("ROLLBACK") {
        let plan = p.parse_tx_control()?;
        if p.pos != p.toks.len() {
            return Err(format!("unexpected trailing input at token {}", p.pos));
        }
        return Ok(plan);
    }
    p.top = !p.set_operator_ahead();
    let plan = writes::settled(p.query_expression()?);
    if p.pos != p.toks.len() {
        return Err(format!("unexpected trailing input at token {}", p.pos));
    }
    Ok(plan)
}

// --- lexer -------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    LParen,
    RParen,
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Colon,
    Dot,
    Comma,
    Star,
    Minus,
    Plus,
    Slash,
    Percent,
    Concat,  // ||
    RArrow,  // ->
    LArrow,  // <-
    Tilde,   // ~ (undirected relationship delimiter)
    LrArrow, // <-> (ISO `<left minus right>`: left or right)
    LTilde,  // <~ (ISO `<left arrow tilde>`: left or undirected)
    TildeR,  // ~> (ISO `<tilde right arrow>`: undirected or right)
    Pipe,    // | (edge-type disjunction in `[:A|B]`)
    Amp,     // & (multi-label conjunction in `INSERT (n:A&B)`)
    Bang,    // ! (label negation in `(n:!A)`)
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Ident(String),
    /// A name in backticks: any word, never a keyword.
    Quoted(String),
    Str(String),
    /// `"…"`: a name where a label, property, map key or alias stands, and text everywhere else (ISO's
    /// `<double quoted character sequence>` is both). Only the parser knows the position, so it decides.
    DStr(String),
    Num(f64),
    /// A query parameter reference `$name` (the name, without the `$`).
    Param(String),
}

/// The token stream plus each token's `[start, end)` CHAR span in the source (owner ruling Q4,
/// item 3712: an unaliased computed column is named by its exact source text) and the chars.
type Lexed = (Vec<Tok>, Vec<(usize, usize)>, Vec<char>);

/// Read the quoted sequence whose opening quote is `b[open]`: text in `'…'` or `"…"`, or a name in backticks or `"…"`.
/// Returns what it says and the index past the closing quote. ISO gives all three the same rules: the quote itself is
/// written doubled, and a backslash starts an escape, unless an `@` stands before the opening quote. The escapes are the
/// simple set (`\\ \' \" \` \t \n \r \b \f`), `\uXXXX` (4 hex) / `\UXXXXXX` (6 hex) code points, and any other `\x` → `x`
/// (drop the backslash), as in the TS engine's lexer.
fn lex_quoted(b: &[char], open: usize) -> Result<(String, usize), String> {
    let Some(&quote @ ('\'' | '"' | '`')) = b.get(open) else {
        return Err("expected a quote after `@`".into());
    };
    let raw = open > 0 && b[open - 1] == '@';
    let mut t = String::new();
    let mut i = open + 1;
    while let Some(&ch) = b.get(i) {
        if ch == quote {
            if b.get(i + 1) != Some(&quote) {
                return Ok((t, i + 1));
            }
            t.push(quote);
            i += 2;
        } else if ch == '\\' && !raw {
            let Some(&esc) = b.get(i + 1) else {
                return Err("unterminated string escape".into());
            };
            i += 2;
            t.push(match esc {
                't' => '\t',
                'n' => '\n',
                'r' => '\r',
                'b' => '\u{0008}',
                'f' => '\u{000C}',
                'u' | 'U' => {
                    let width = if esc == 'u' { 4 } else { 6 };
                    let cp = b
                        .get(i..i + width)
                        .filter(|w| w.iter().all(char::is_ascii_hexdigit))
                        .and_then(|w| u32::from_str_radix(&w.iter().collect::<String>(), 16).ok())
                        .and_then(char::from_u32)
                        .ok_or_else(|| {
                            format!("invalid \\{esc} escape (expected {width} hex digits)")
                        })?;
                    i += width;
                    cp
                }
                other => other, // a quote, a backslash, or an unknown escape: drop the backslash
            });
        } else {
            t.push(ch);
            i += 1;
        }
    }
    Err(if quote == '`' {
        "unterminated delimited identifier".into()
    } else {
        "unterminated string literal".into()
    })
}

fn lex(s: &str) -> Result<Lexed, String> {
    // Both vectors are sized up front because both were measured GROWING: audit item 317 counted
    // the allocations of one `parse` and found the char pre-pass reallocating 3 times and the
    // token vector 4 times, 7 of the 19 allocations the lexer makes. `s.len()` is bytes and so an
    // exact fit for ASCII and a safe over-reserve otherwise; one token per 4 bytes is a close
    // middle for GQL (the 57-byte serving query lexes to 18), and the `+ 8` keeps a short query
    // from reserving nothing. Both are transient, so an over-reserve costs a wider memset and
    // never a second allocation.
    let mut b: Vec<char> = Vec::with_capacity(s.len());
    b.extend(s.chars());
    let mut i = 0;
    let mut out = Vec::with_capacity(s.len() / 4 + 8);
    let mut spans: Vec<(usize, usize)> = Vec::with_capacity(s.len() / 4 + 8);
    // Every token arm advances `i` past its token and `continue`s, so at the loop head `i` is the
    // END of whatever was just pushed and `tok_start` its start. An arm pushing two tokens gives
    // both the same span, which only widens a column name, never shortens one.
    let mut tok_start = 0;
    while i < b.len() {
        while spans.len() < out.len() {
            spans.push((tok_start, i));
        }
        let c = b[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        // Comments, checked before any operator: `--` and `//` run to end of line,
        // `/* … */` is a block. `--` is UNCONDITIONALLY a comment (GQL has no `--`
        // edge — undirected uses `~`), so this must precede the `-` and `/` arms.
        if (c == '-' && b.get(i + 1) == Some(&'-')) || (c == '/' && b.get(i + 1) == Some(&'/')) {
            i += 2;
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && b.get(i + 1) == Some(&'*') {
            i += 2;
            while i < b.len() && !(b[i] == '*' && b.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            if i >= b.len() {
                return Err("unterminated block comment".into());
            }
            i += 2; // past the closing `*/`
            continue;
        }
        tok_start = i;
        match c {
            '(' => out.push(Tok::LParen),
            ')' => out.push(Tok::RParen),
            '[' => out.push(Tok::LBracket),
            ']' => out.push(Tok::RBracket),
            '{' => out.push(Tok::LBrace),
            '}' => out.push(Tok::RBrace),
            ':' => out.push(Tok::Colon),
            // A `.` immediately followed by a digit is a leading-dot float (`.5`);
            // it falls through to the numeric arm below. A bare `.` is the accessor.
            '.' if !matches!(b.get(i + 1), Some(d) if d.is_ascii_digit()) => out.push(Tok::Dot),
            ',' => out.push(Tok::Comma),
            '*' => out.push(Tok::Star),
            '+' => out.push(Tok::Plus),
            '/' => out.push(Tok::Slash),
            '%' => out.push(Tok::Percent),
            '~' => {
                if b.get(i + 1) == Some(&'>') {
                    out.push(Tok::TildeR);
                    i += 1;
                } else {
                    out.push(Tok::Tilde);
                }
            }
            '|' => {
                if b.get(i + 1) == Some(&'|') {
                    out.push(Tok::Concat);
                    i += 1;
                } else {
                    // A bare `|` is the edge-type-disjunction separator (`[:A|B]`).
                    out.push(Tok::Pipe);
                }
            }
            '&' => out.push(Tok::Amp),
            '!' => out.push(Tok::Bang),
            '$' => {
                // A query parameter `$name` — the name uses the bare-identifier char set, or is quoted.
                let start = i + 1;
                let quote = start + usize::from(b.get(start) == Some(&'@'));
                if matches!(b.get(quote), Some('`' | '"')) {
                    let (text, next) = lex_quoted(&b, quote)?;
                    out.push(Tok::Param(text));
                    i = next;
                    continue;
                }
                let mut j = start;
                while j < b.len() && (b[j].is_alphanumeric() || b[j] == '_') {
                    j += 1;
                }
                if j == start {
                    return Err("expected a parameter name after `$`".into());
                }
                out.push(Tok::Param(b[start..j].iter().collect()));
                i = j;
                continue;
            }
            '=' => out.push(Tok::Eq),
            '-' => {
                if b.get(i + 1) == Some(&'>') {
                    out.push(Tok::RArrow);
                    i += 1;
                } else {
                    out.push(Tok::Minus);
                }
            }
            '<' => match b.get(i + 1) {
                Some('>') => {
                    out.push(Tok::Ne);
                    i += 1;
                }
                Some('=') => {
                    out.push(Tok::Le);
                    i += 1;
                }
                // `<->` before `<-`: the longer token wins, or `<->` would lex as `<-` plus a
                // stray `>` (which is what it did until audit item 166).
                Some('-') if b.get(i + 2) == Some(&'>') => {
                    out.push(Tok::LrArrow);
                    i += 2;
                }
                Some('-') => {
                    out.push(Tok::LArrow);
                    i += 1;
                }
                Some('~') => {
                    out.push(Tok::LTilde);
                    i += 1;
                }
                _ => out.push(Tok::Lt),
            },
            '>' => {
                if b.get(i + 1) == Some(&'=') {
                    out.push(Tok::Ge);
                    i += 1;
                } else {
                    out.push(Tok::Gt);
                }
            }
            '\'' | '"' | '`' | '@' => {
                let open = i + usize::from(c == '@');
                let (text, next) = lex_quoted(&b, open)?;
                out.push(match b[open] {
                    '\'' => Tok::Str(text),
                    '"' => Tok::DStr(text),
                    _ => Tok::Quoted(text),
                });
                i = next;
                continue;
            }
            _ if c.is_ascii_digit() || c == '.' => {
                // Radix prefixes `0x`/`0o`/`0b` — an integer in that base (value as
                // f64, matching the TS engine). Else a decimal.
                if c == '0' && i + 1 < b.len() {
                    let radix = match b[i + 1].to_ascii_lowercase() {
                        'x' => Some(16u32),
                        'o' => Some(8),
                        'b' => Some(2),
                        _ => None,
                    };
                    if let Some(radix) = radix {
                        let start = i + 2;
                        let mut j = start;
                        while j < b.len() && b[j].is_digit(radix) {
                            j += 1;
                        }
                        let digits: String = b[start..j].iter().collect();
                        let v = u64::from_str_radix(&digits, radix)
                            .map_err(|_| format!("bad radix literal `{}`", digits))?;
                        out.push(Tok::Num(v as f64));
                        i = j;
                        continue;
                    }
                }
                // Decimal: integer part, optional `.fraction`, optional `e[+/-]exp`.
                // Underscores are permitted inside digit runs (`1_000`) and stripped
                // before parsing; a leading-dot float (`.5`) has no integer part.
                // Matches the TS engine's lexer exactly.
                let start = i;
                while i < b.len() && (b[i].is_ascii_digit() || b[i] == '_') {
                    i += 1;
                }
                if i < b.len() && b[i] == '.' {
                    i += 1;
                    while i < b.len() && (b[i].is_ascii_digit() || b[i] == '_') {
                        i += 1;
                    }
                }
                if i < b.len() && (b[i] == 'e' || b[i] == 'E') {
                    i += 1;
                    if i < b.len() && (b[i] == '+' || b[i] == '-') {
                        i += 1;
                    }
                    while i < b.len() && (b[i].is_ascii_digit() || b[i] == '_') {
                        i += 1;
                    }
                }
                let text: String = b[start..i].iter().collect();
                let cleaned: String = text.chars().filter(|&ch| ch != '_').collect();
                let n: f64 = cleaned
                    .parse()
                    .map_err(|_| format!("bad number `{text}`"))?;
                out.push(Tok::Num(n));
                continue; // i already advanced past the number
            }
            _ if c.is_alphabetic() || c == '_' => {
                let start = i;
                while i < b.len() && (b[i].is_alphanumeric() || b[i] == '_') {
                    i += 1;
                }
                out.push(Tok::Ident(b[start..i].iter().collect()));
                continue;
            }
            other => return Err(format!("unexpected character `{other}`")),
        }
        i += 1;
    }
    while spans.len() < out.len() {
        spans.push((tok_start, i));
    }
    Ok((out, spans, b))
}

// --- parser ------------------------------------------------------------------

/// The parsed shape of a quantified subpath group `((x)-[e1]->(m)…){n,m}`: its
/// uniform hop direction/edge-type, the quantifier bounds (in REPETITIONS), the hop
/// count `k`, the inner variable names per position (`node_vars` len `k+1`,
/// `edge_vars` len `k`), and an optional single-hop per-rep predicate.
struct SubpathGroup {
    dir: Dir,
    etypes: Vec<String>,
    min: u32,
    max: u32,
    k: u32,
    node_vars: Vec<Option<String>>,
    edge_vars: Vec<Option<String>>,
    per_rep_pred: Option<Expr>,
    /// An INNER quantifier on a single-hop endpoint-only body — `( ()-[:R]->{a,b}()
    /// ){c,d}`. The whole thing reaches the same endpoints as a var-length over the
    /// combined bounds `[a*c, b*d]`, so the caller desugars it to one `var_length`.
    inner_quant: Option<(u32, u32)>,
}

/// What a walk's condition may read beside the walk's own step.
struct WalkOuter {
    /// The names of the row the walk starts from, in its slots.
    scope: HashMap<String, usize>,
    /// The names of the working table, where the pattern has slots of its own.
    table: HashMap<String, usize>,
    /// The `LET … IN` names around the pattern.
    lets: Vec<(String, Expr)>,
}

struct Parser {
    toks: Vec<Tok>,
    /// Each token's `[start, end)` char span, parallel to `toks` (see `lex`).
    spans: Vec<(usize, usize)>,
    /// The query's chars, which `spans` index.
    chars: Vec<char>,
    pos: usize,
    /// variable name -> slot index.
    scope: HashMap<String, usize>,
    /// number of bound slots so far (the next slot to assign).
    slots: usize,
    /// Names bound to the current row's PATH (a `MATCH p = ANY SHORTEST …`). They
    /// resolve to `Expr::Path` rather than a slot, since the path is the lineage
    /// sidecar — one per row — not a batch column.
    path_vars: HashSet<String>,
    /// Slots that hold a path as a VALUE: every path but the row's own walk, which is not in a column (see
    /// `settle_path`).
    path_values: HashSet<usize>,
    /// Where to look for elements still to be bound, when it is not simply after a condition: a chain walked from its
    /// middle binds the ones written before it last (see `walk_around`).
    late_from: Option<usize>,
    /// Inside a subquery body that reads the outer row (see `gql::bodies`).
    correlated: bool,
    /// Slots holding a group-variable NODE list (`x`/`y` of a quantified subpath
    /// group) resp. EDGE list (`e`) — so `x[i]`/`e[i]` can tag the element kind and
    /// `x[i].prop` resolves the node/edge property. See `Plan::RepeatGroup`.
    group_node_slots: HashSet<usize>,
    group_edge_slots: HashSet<usize>,
    /// The list-nesting DEPTH of a group-variable slot (1 = flat `x[i]`, 2 = a nested
    /// group's `x[i][j]`). Absent → 1. Decides which subscript level yields the typed
    /// element in `field_chain` (only the `depth`-th subscript is a node/edge).
    group_var_depth: HashMap<usize, u8>,
    /// `Some` while a continuing MATCH's own pattern is lowered in its own slot space (see `match_continue`): the
    /// inline conditions that also read a variable bound BEFORE it, held until the join puts both in one scope.
    late_conds: Option<Vec<LateCond>>,
    /// Set while a condition INSIDE a walk is lowered (see `walk_condition`).
    walk: Option<WalkOuter>,
    /// What the walk conditions lowered so far read of the row their pattern has matched, until the walk takes it.
    walk_reads: Vec<(String, Expr)>,
    /// The same, of the working table, while a pattern is lowered in its own slots (see `joined_pattern`).
    table_reads: Vec<(String, Expr)>,
    /// `Some` in such a pattern: the table's slots that hold group lists.
    table_lists: Option<HashSet<usize>>,
    /// Those of them that are a path.
    path_reads: HashSet<String>,
    /// Numbers the names of those reads.
    reads_made: usize,
    /// Does the pattern being lowered name its path?
    named_path: bool,
    /// `LET name = expr IN …` local bindings (a stack for nesting). A reference to
    /// such a name in an expression inlines its bound `Expr` (substitution), so LET
    /// needs no runtime concept — the body is a plain expression once parsed.
    lets: Vec<(String, Expr)>,
    /// While parsing a `LET` binding value, the top-level `IN` is the LET separator,
    /// NOT the membership operator — so `LET x = 2 + 3 IN body` binds `2+3`, not
    /// `2+3 IN body`. This suppresses the `IN`-membership handling in `cmp_expr`.
    suppress_in: bool,
    /// The path mode of the pattern currently being parsed, set per `match_body()`
    /// from a leading mode keyword (`WALK`/`TRAIL`/`SIMPLE`/`ACYCLIC`, default
    /// `Trail`) and read at the `var_length` build. See [`PathMode`].
    path_mode: PathMode,
    /// Item 3700: the MATCH's restrictive path mode was WRITTEN (`TRAIL` / `SIMPLE` / `ACYCLIC`, or a match mode),
    /// so a fixed-length pattern enforces it too. `explicit_mode_all` is a match mode (every pattern); a path-mode
    /// keyword applies to the first pattern only, as the pure-TS parser reads it.
    explicit_mode: bool,
    explicit_mode_all: bool,
    /// The fixed-length pattern being lowered under an explicit restrictive mode: its edge and node slots, and whether
    /// a quantifier made it variable-length (whose walker enforces the mode itself).
    fixed_mode: Option<FixedMode>,
    /// While parsing a `HAVING` predicate, aggregate calls in expression position
    /// (`count(*) > 1`) are HOISTED into this list and replaced with a `Slot` into
    /// the post-aggregation schema (see `select_with_having`). `None` everywhere
    /// else — an aggregate outside HAVING/return-items is an error.
    having_aggs: Option<Vec<crate::ir::Agg>>,
    /// Post-aggregation schema index of the FIRST hoisted HAVING aggregate
    /// (`keys.len() + select_aggs.len()`); the i-th lands at `having_base + i`.
    having_base: usize,
    /// Query parameters (`$name` → value), supplied by the caller. A `$name` is
    /// substituted to its `Value` at parse time (see `lookup_param`), so the value
    /// is typed — never spliced into query text (no injection) — and the planner
    /// sees a literal (index seeding on `WHERE k = $p` / `{k: $p}` still fires).
    params: HashMap<String, Value>,
    /// PREPARED mode: emit each `$name` as an unbound [`crate::ir::Expr::Param`]
    /// instead of substituting it, so the plan can be cached and bound per run. Set
    /// by [`parse_prepared`]; the `params` map is empty then.
    prepared: bool,
    /// Set while parsing a UNION arm: a `NEXT` pipeline boundary combined with a set
    /// operator is a documented limitation (both engines reject it), so `query_tail`
    /// refuses to consume `NEXT` here rather than silently re-associating the union.
    no_next: bool,
    /// The query being read is the whole statement, not a side of a set operator or a body.
    top: bool,
    /// Current expression-nesting depth, bounded by [`Parser::max_depth`] via
    /// [`Parser::nest`]/[`Parser::deepen`]. A recursive-descent parser recurses once per
    /// nested `(…)`/`[…]`/`NOT`/unary-`-`/`!`, and a flat operator chain deepens the
    /// left-nested [`crate::ir::Expr`] tree by one per operand — so an unbounded query
    /// string (`RETURN [[[[…]]]]` or `a AND a AND …`) would otherwise overflow the native
    /// stack (SIGSEGV) or trap the wasm REPL. The `Expr` tree is also walked recursively by
    /// `optimize`/`exec`/`Drop`, so the cap protects them too.
    depth: usize,
    /// The ceiling `depth` is checked against — the graph's `limits.operatorChain`, or
    /// [`DEFAULT_MAX_EXPR_DEPTH`] when unconfigured. One knob for nesting AND flat chains.
    max_depth: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn bump(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos).cloned();
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    /// Run `f` one expression-nesting level deeper, rejecting past [`Parser::max_depth`]
    /// before the stack overflows. Wraps each self-recursive descent (`expr`, `NOT`,
    /// unary `-`, `!`); the depth is decremented on every non-fatal return so sibling
    /// breadth (a wide list) never accumulates — only genuine nesting does.
    fn nest<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T, String>) -> Result<T, String> {
        self.depth += 1;
        if self.depth > self.max_depth {
            self.depth -= 1;

            return Err(format!(
                "E_RESOURCE_EXHAUSTED: expression complexity exceeds the maximum depth of {}",
                self.max_depth
            ));
        }
        let r = f(self);
        self.depth -= 1;

        r
    }

    /// Charge ONE level of left-recursive tree depth for a flat operator chain
    /// (`a OP b OP c …`). Each appended operand deepens the left-nested `Expr` tree by
    /// one, which a later recursive optimize / exec / `Drop` pass walks to that depth —
    /// so a long flat chain overflows the stack exactly like deep nesting unless it is
    /// counted here too (the iterative loops never re-enter `nest`). The caller MUST
    /// release the charge (`self.depth -= charged`) once the chain's subtree is fully
    /// parsed, so sibling breadth doesn't accumulate — mirroring `nest`. On the error
    /// path the whole parse is abandoned, so a leaked charge is harmless.
    fn deepen(&mut self) -> Result<(), String> {
        self.depth += 1;
        if self.depth > self.max_depth {
            self.depth -= 1;

            return Err(format!(
                "E_RESOURCE_EXHAUSTED: expression complexity exceeds the maximum depth of {}",
                self.max_depth
            ));
        }

        Ok(())
    }

    fn eat(&mut self, t: &Tok) -> bool {
        if self.peek() == Some(t) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, t: &Tok) -> Result<(), String> {
        if self.eat(t) {
            Ok(())
        } else {
            Err(format!("expected {t:?} at token {}", self.pos))
        }
    }

    /// Whether the next token is the keyword `kw` (case-insensitive), without
    /// consuming it.
    fn peek_kw(&self, kw: &str) -> bool {
        matches!(self.peek(), Some(Tok::Ident(s)) if s.eq_ignore_ascii_case(kw))
    }

    /// Consume the next token if it is an identifier equal (case-insensitive) to
    /// `kw` — the keyword test (keywords are not reserved, just matched here).
    fn eat_kw(&mut self, kw: &str) -> bool {
        if let Some(Tok::Ident(s)) = self.peek() {
            if s.eq_ignore_ascii_case(kw) {
                self.pos += 1;
                return true;
            }
        }
        false
    }

    /// Parse an ISO GQL transaction-control command:
    ///   `START TRANSACTION [READ ONLY | READ WRITE]` | `COMMIT [WORK]` | `ROLLBACK [WORK]`
    /// Mirrors the TS engine's grammar — the access mode is optional (default READ WRITE), and
    /// `WORK` is an optional ISO noise word on COMMIT/ROLLBACK. The single-program
    /// combined form (`START TRANSACTION <stmts> … COMMIT` in one query) is NOT parsed,
    /// matching the TS engine: issue the commands as separate statements.
    fn parse_tx_control(&mut self) -> Result<Plan, String> {
        if self.eat_kw("START") {
            if !self.eat_kw("TRANSACTION") {
                return Err("expected TRANSACTION after START".to_string());
            }
            // Optional `READ ONLY | READ WRITE` access mode.
            let read_only = if self.eat_kw("READ") {
                if self.eat_kw("ONLY") {
                    true
                } else if self.eat_kw("WRITE") {
                    false
                } else {
                    return Err("expected ONLY or WRITE after READ".to_string());
                }
            } else {
                false
            };
            return Ok(Plan::TxControl {
                kind: TxKind::Start,
                read_only,
            });
        }
        let kind = if self.eat_kw("COMMIT") {
            TxKind::Commit
        } else if self.eat_kw("ROLLBACK") {
            TxKind::Rollback
        } else {
            return Err("expected START TRANSACTION, COMMIT, or ROLLBACK".to_string());
        };
        self.eat_kw("WORK"); // optional ISO noise word
        Ok(Plan::TxControl {
            kind,
            read_only: false,
        })
    }

    fn ident(&mut self) -> Result<String, String> {
        match self.bump() {
            Some(Tok::Ident(s)) => Ok(s),
            other => Err(format!("expected an identifier, got {other:?}")),
        }
    }

    /// Whether a variable's name comes next: a bare word, or one in backticks.
    fn at_var(&self) -> bool {
        matches!(self.peek(), Some(Tok::Ident(_) | Tok::Quoted(_)))
    }

    /// A variable's name. ISO gives a variable no quoted form; both engines take backticks as an extension, and not
    /// double quotes, because `"x"` where a value stands is text. `what` names the role in an error.
    fn var(&mut self, what: &str) -> Result<String, String> {
        match self.bump() {
            Some(Tok::Ident(s)) if is_reserved_word(&s) => Err(reserved_error(&s, what)),
            Some(Tok::Ident(s) | Tok::Quoted(s)) => Ok(s),
            other => Err(format!("expected {what}, got {other:?}")),
        }
    }

    /// A name that is not a variable: a label, an edge type, an alias, a record field, a procedure or its output
    /// column. An ISO reserved word must be quoted here (`MATCH (n:Match)` is rejected, as in the TS engine).
    fn name(&mut self, what: &str) -> Result<String, String> {
        match self.peek() {
            Some(Tok::DStr(_)) => self.member_name(),
            _ => self.var(what),
        }
    }

    /// A property name (`n.count`, `{count: 5}`), where a reserved word needs no quotes, like `obj.count` in JS.
    fn member_name(&mut self) -> Result<String, String> {
        match self.bump() {
            Some(Tok::Ident(s) | Tok::Quoted(s) | Tok::DStr(s)) => Ok(s),
            other => Err(format!("expected a property name, got {other:?}")),
        }
    }

    // query := MATCH pattern [WHERE expr]
    //          RETURN [DISTINCT] items [ORDER BY keys] [SKIP n] [LIMIT n]
    fn query(&mut self) -> Result<Plan, String> {
        if self.at_write() {
            if self.top && (self.peek_kw("INSERT") || self.peek_kw("_MERGE")) {
                if let Ok(plan) = self.attempt(Self::lone_write) {
                    return Ok(plan);
                }
            }
            self.slots = 1; // the unit row's one dummy column
            return self.query_tail(Plan::Row);
        }
        // A top-level `CALL`. The inline subquery form `CALL [(scope)] { … }` may stand
        // alone as a statement (seeded from a single unit row — the ISO scope clause is
        // optional, so both `CALL { … }` and `CALL () { … }` are accepted); a bare
        // procedure name is the named-procedure call invoking a built-in graph algorithm.
        if self.eat_kw("CALL") {
            if matches!(self.peek(), Some(Tok::LBrace) | Some(Tok::LParen)) {
                // Seed from a single unit row, exactly like a top-level `FOR`/`RETURN`:
                // `Plan::Row` occupies slot 0, so the subquery's output columns (the
                // cross-join right side) land at slot 1 onward.
                self.slots = 1;
                let plan = self.call_inline(Plan::Row, false)?;
                return self.query_tail(plan);
            }
            let plan = self.call_procedure(None, false)?;
            // A complete statement by itself.
            if matches!(self.peek(), None | Some(Tok::RBrace)) {
                return Ok(plan);
            }
            return self.query_tail(plan);
        }
        // A leading `FOR <var> IN <list>` — a list-unwind that seeds the query (no
        // prior MATCH), rooted at one unit row. `Plan::Row` materializes as a single
        // dummy column, so the first binding lands at slot 1 (past it).
        if self.eat_kw("FOR") {
            self.slots = 1;
            let plan = self.for_clause(Plan::Row)?;
            return self.query_tail(plan);
        }
        // A leading `OPTIONAL MATCH <pattern>` with no prior MATCH: the pattern's
        // matches, OR — if it matches nothing — one all-NULL row (the ISO left-outer
        // against the implicit single unit row). `NullPadIfEmpty` supplies that row.
        if self.peek_kw("OPTIONAL") {
            self.eat_kw("OPTIONAL");
            if !self.eat_kw("MATCH") {
                return Err(self.optional_not_match_err());
            }
            let plan = self.match_step(None)?;
            let width = self.slots;
            let plan = Plan::NullPadIfEmpty {
                input: Box::new(plan),
                width,
            };
            return self.query_tail(plan);
        }
        // ISO's `<simple query statement>` is any of MATCH, LET, FOR, FILTER and the ORDER BY / OFFSET / LIMIT
        // statement, and any of them may come first (item 3778). Like a leading `FOR`, they start from the one unit
        // row, whose dummy column takes slot 0.
        if self.peek_kw("LET") || self.peek_kw("FILTER") || self.at_page_statement() {
            self.slots = 1;
            return self.query_tail(Plan::Row);
        }
        // A bare `RETURN <items>` with no MATCH — a "return statement" (ISO GQL primary
        // query). It projects its items over ONE unit row (`Plan::Row`), so literals,
        // arithmetic, function calls and `count(*)` (= 1) evaluate with no bindings.
        if self.peek_kw("RETURN") || self.peek_kw("FINISH") {
            return self.query_tail(Plan::Row);
        }
        // `SELECT items [FROM MATCH …]` — the SQL-style projection, pure sugar for
        // MATCH…RETURN.
        if self.peek_kw("SELECT") {
            return self.select_statement();
        }
        if !self.eat_kw("MATCH") {
            return Err(
                "expected MATCH, LET, FOR, FILTER, ORDER BY, LIMIT, INSERT, CALL, RETURN, or FINISH"
                    .into(),
            );
        }
        let plan = self.match_step(None)?;
        self.query_tail(plan)
    }

    /// A BARE `ALL` / `ANY` path selector (NOT `… SHORTEST`, which `parse_shortest_
    /// selector` owns). Returns `Some(true)` for `ANY` (dedup one path per endpoint),
    /// `Some(false)` for `ALL` (the default — every path), `None` for neither.
    fn parse_bare_selector(&mut self) -> Option<bool> {
        let next_is_shortest = matches!(self.toks.get(self.pos + 1), Some(Tok::Ident(s))
            if s.eq_ignore_ascii_case("SHORTEST"));
        if next_is_shortest {
            return None;
        }
        if self.peek_kw("ALL") {
            self.eat_kw("ALL");
            Some(false)
        } else if self.peek_kw("ANY") {
            self.eat_kw("ANY");
            Some(true)
        } else {
            None
        }
    }

    /// At ISO's `<order by and page statement>`? `SKIP` does not start one (only ORDER, OFFSET and LIMIT do), as in the
    /// TS engine; it is a synonym of OFFSET after a projection.
    fn at_page_statement(&self) -> bool {
        self.peek_kw("ORDER") || self.peek_kw("OFFSET") || self.peek_kw("LIMIT")
    }

    /// `ORDER BY <keys> [OFFSET n] [LIMIT n]` as a STATEMENT: sort and page the rows bound so far. It is a step like any
    /// other, so it may repeat and any statement may follow it (`… LIMIT 2 MATCH …`).
    fn page_statement(&mut self, plan: Plan) -> Result<Plan, String> {
        let keys = if self.eat_kw("ORDER") {
            if !self.eat_kw("BY") {
                return Err("expected BY after ORDER".into());
            }
            self.standalone_sort_keys()?
        } else {
            Vec::new()
        };
        let skip = if self.eat_kw("OFFSET") || self.eat_kw("SKIP") {
            Some(self.usize_lit()?)
        } else {
            None
        };
        let limit = if self.eat_kw("LIMIT") {
            Some(self.usize_lit()?)
        } else {
            None
        };
        Ok(plan.order_page(keys, skip, limit))
    }

    /// The clauses after the first `MATCH … [WHERE]`: chained parts
    /// (`WITH`/continuing `MATCH`/`CALL`), then the write tail (`SET`/`REMOVE`) or
    /// the read tail (`RETURN` + `ORDER BY`/`SKIP`/`LIMIT`). Shared by the ordinary
    /// and the named-path (`ANY SHORTEST`) entry points.
    fn query_tail(&mut self, mut plan: Plan) -> Result<Plan, String> {
        // Chained query parts: a `WITH` projection boundary (which rebinds scope
        // to its carried columns) or a continuing `MATCH` (which extends the
        // working table from a carried variable). Loops until the tail clause.
        //
        // A write in between ends the plan so far: it is a stage, the write is the next one, and what follows is read from
        // the rows they leave (`Plan::Staged`).
        let mut stages: Vec<crate::ir::Stage> = Vec::new();
        loop {
            if let Plan::Staged(more) = plan {
                // A `CALL` whose body writes.
                stages.extend(more);
                plan = Plan::Row;
            }
            if self.at_write() {
                plan = self.settle_path(plan);
                if stages.is_empty() || !matches!(plan, Plan::Row) {
                    stages.push(crate::ir::Stage::Read(plan));
                }
                self.write_statement(&mut stages)?;
                plan = Plan::Row;
                // From here on there are rows to start from, as in a subquery body.
                self.correlated = true;
            } else if self.eat_kw("WITH") {
                plan = self.with_clause(plan)?;
            } else if self.peek_kw("RETURN") && !self.no_next && self.scan_for_next() {
                // `RETURN … NEXT …` (ISO statement composition): the RETURN is a
                // PIPELINE boundary, not the terminal projection — its columns become
                // the next statement's driving table. It behaves exactly as a `WITH`
                // (elements stay handles, so `NEXT MATCH (person)…` can re-traverse a
                // carried node), so route it through `with_clause`, then an optional
                // `YIELD` selects/renames the piped columns, and the loop continues
                // into the next part (FILTER / MATCH / LET / RETURN).
                self.eat_kw("RETURN");
                plan = self.with_clause(plan)?;
                if !self.eat_kw("NEXT") {
                    return Err("expected NEXT after a pipelined RETURN".into());
                }
                if self.eat_kw("YIELD") {
                    plan = self.next_yield(plan)?;
                }
            } else if self.eat_kw("LET") {
                plan = self.let_clause(plan)?;
            } else if self.eat_kw("OPTIONAL") {
                // `OPTIONAL CALL (…) { … }` is a LEFT-outer correlated subquery;
                // `OPTIONAL MATCH …` is the single-hop left join.
                if self.eat_kw("CALL") {
                    plan = self.call_inline(plan, true)?;
                } else {
                    plan = self.optional_match(plan)?;
                }
            } else if self.eat_kw("MATCH") {
                plan = self.match_step(Some(plan))?;
            } else if self.eat_kw("CALL") {
                plan = self.call_inline(plan, false)?;
            } else if self.eat_kw("FOR") {
                plan = self.settle_path(plan);
                plan = self.for_clause(plan)?;
            } else if self.eat_kw("FILTER") {
                // `FILTER [WHERE] <cond>` — the ISO standalone filtering statement: a
                // predicate over the current bindings, no projection.
                self.eat_kw("WHERE");
                plan = plan.filter(self.bool_pred()?);
            } else if self.at_page_statement() {
                plan = self.page_statement(plan)?;
            } else {
                break;
            }
        }
        if self.eat_kw("FINISH") {
            // What the reads before it find is not asked for.
            return Ok(if stages.is_empty() {
                Plan::Row
                    .project(Vec::new())
                    .order_page(Vec::new(), None, Some(0))
            } else {
                Plan::Staged(stages)
            });
        }
        if !self.eat_kw("RETURN") {
            if !stages.is_empty() {
                // A statement that writes may end without a RETURN.
                return Ok(Plan::Staged(stages));
            }
            return Err("expected RETURN, SET, REMOVE, WITH, INSERT, MATCH, or FINISH".into());
        }
        let distinct = self.eat_kw("DISTINCT");
        let items = self.return_items()?;
        let plan = self.project_and_page(plan, distinct, &items, false)?;
        if stages.is_empty() {
            return Ok(plan);
        }
        stages.push(crate::ir::Stage::Read(plan));
        Ok(Plan::Staged(stages))
    }

    /// Scan forward from the cursor for a bracket-depth-0 `FROM` — the boundary
    /// between a SELECT's item list and its `FROM MATCH` — returning its token
    /// index, or `None` if the SELECT has no FROM (a constant projection). Nested
    /// parens/brackets/braces (e.g. `count(*)`, `TRIM(x FROM y)`) are skipped; a
    /// depth-0 `UNION` ends the scan (the FROM would belong to a later arm).
    fn scan_for_from(&self) -> Option<usize> {
        let mut depth = 0i32;
        let mut i = self.pos;
        while let Some(t) = self.toks.get(i) {
            match t {
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                Tok::RParen | Tok::RBracket | Tok::RBrace => depth -= 1,
                Tok::Ident(s) if depth == 0 && s.eq_ignore_ascii_case("FROM") => return Some(i),
                Tok::Ident(s) if depth == 0 && s.eq_ignore_ascii_case("UNION") => return None,
                _ => {}
            }
            i += 1;
        }
        None
    }

    /// Whether a bracket-depth-0 `NEXT` follows the cursor within this linear query —
    /// the marker that the RETURN about to be parsed is a PIPELINE boundary (its output
    /// feeds the next statement), not the terminal projection. A depth-0 `UNION` stops
    /// the scan: `UNION` binds tighter than `NEXT`, so the RETURN belongs to the union
    /// arm, and the whole union is the NEXT operand.
    fn scan_for_next(&self) -> bool {
        let mut depth = 0i32;
        let mut i = self.pos;
        while let Some(t) = self.toks.get(i) {
            match t {
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                // The end of the body this RETURN is in.
                Tok::RBrace if depth == 0 => return false,
                Tok::RParen | Tok::RBracket | Tok::RBrace => depth -= 1,
                Tok::Ident(s) if depth == 0 && s.eq_ignore_ascii_case("NEXT") => return true,
                Tok::Ident(s) if depth == 0 && s.eq_ignore_ascii_case("UNION") => return false,
                _ => {}
            }
            i += 1;
        }
        false
    }

    /// `YIELD col [AS alias], …` after `NEXT`: select (and optionally rename) the piped
    /// columns, rebinding scope to exactly the yielded ones.
    fn next_yield(&mut self, plan: Plan) -> Result<Plan, String> {
        let mut items: Vec<RetItem> = Vec::new();
        loop {
            let col = self.name("a YIELD column")?;
            let slot = *self
                .scope
                .get(&col)
                .ok_or_else(|| format!("YIELD: unknown column `{col}`"))?;
            let name = if self.eat_kw("AS") {
                self.var("a YIELD alias")?
            } else {
                col
            };
            items.push(RetItem::Key(name, Expr::Slot(slot)));
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        self.move_kinds(&items);
        let (plan, out_names) = apply_items(plan, &items)?;
        self.scope = out_names
            .iter()
            .enumerate()
            .map(|(i, n)| (n.clone(), i))
            .collect();
        self.slots = out_names.len();
        Ok(plan)
    }

    /// `SELECT [DISTINCT] items [FROM [<graph>] MATCH pattern [WHERE]] [GROUP BY g]
    /// [ORDER BY o] [OFFSET/LIMIT]` — pure sugar for MATCH…RETURN. The items are
    /// written BEFORE the FROM that binds their variables, so parse FROM MATCH first
    /// (populating scope), then rewind to parse the items. GROUP BY is handled by
    /// the implicit grouping in `apply_items` (which keys by the non-aggregate
    /// items); explicit HAVING is a later phase.
    fn select_statement(&mut self) -> Result<Plan, String> {
        self.eat_kw("SELECT");
        let distinct = self.eat_kw("DISTINCT");
        let items_start = self.pos;
        let (plan, items) = if let Some(from_pos) = self.scan_for_from() {
            self.pos = from_pos;
            self.eat_kw("FROM");
            // An optional graph reference (CURRENT_GRAPH / HOME_GRAPH / …) may precede
            // MATCH — lenke is single-graph, so consume and ignore a lone ident here.
            if !self.peek_kw("MATCH") && matches!(self.peek(), Some(Tok::Ident(_))) {
                self.pos += 1;
            }
            if !self.eat_kw("MATCH") {
                return Err("expected MATCH after FROM in a SELECT".into());
            }
            let plan = self.match_step(None)?;
            let after_match = self.pos;
            // Rewind to parse the items against the now-populated binding scope.
            self.pos = items_start;
            let items = self.return_items()?;
            if self.pos != from_pos {
                return Err("unexpected tokens in the SELECT list before FROM".into());
            }
            self.pos = after_match;
            (plan, items)
        } else {
            // No FROM: a constant projection over one unit row (no bindings).
            self.scope = HashMap::new();
            self.slots = 0;
            let items = self.return_items()?;
            (Plan::Row, items)
        };
        self.project_and_page(plan, distinct, &items, true)
    }

    /// Parse and hoist an aggregate call encountered in a HAVING predicate: `func`
    /// is its `AggFn` (its name is already consumed; `(` is next). Records the `Agg`
    /// in `having_aggs` and returns a `Slot` into the post-aggregation schema.
    fn hoist_having_agg(&mut self, func: AggFn) -> Result<Expr, String> {
        self.pos -= 1; // `aggregate_call` takes the name too
                       // No aggregate inside an aggregate.
        let outer = self.having_aggs.take();
        let call = self.aggregate_call();
        self.having_aggs = outer;
        let (arg, distinct, frac) = call?;
        let aggs = self.having_aggs.as_mut().expect("in HAVING");
        let idx = aggs.len();
        aggs.push(crate::ir::Agg {
            func,
            arg,
            distinct,
            name: format!("__h{idx}"),
            frac,
            null_on_empty: false,
            numeric_only: false,
            empty_no_row: false,
        });
        let hoisted = Expr::Slot(self.having_base + idx);
        self.field_chain(hoisted)
    }

    /// Parse a shortest-path SELECTOR if one is present: `ANY SHORTEST` → Any,
    /// `ALL SHORTEST` → All, `SHORTEST 1` → Any, `SHORTEST 1 GROUP[S]` → All. Returns
    /// `None` (consuming nothing) when the next tokens are not a selector. `SHORTEST k`
    /// for k ≠ 1 is an error here.
    ///
    /// A bare `ANY`/`ALL` without `SHORTEST` is NOT — this returns `None` for it and
    /// [`Self::parse_bare_selector`] owns it. This line used to claim both were errors;
    /// item 614 ran the query on both engines and they accept it and agree (9 rows where
    /// enumerate-all gives 10).
    fn parse_shortest_selector(&mut self) -> Result<Option<crate::ir::ShortestSelector>, String> {
        use crate::ir::ShortestSelector;
        let next_is = |p: &Self, kw: &str| matches!(p.toks.get(p.pos + 1), Some(Tok::Ident(s)) if s.eq_ignore_ascii_case(kw));
        if self.peek_kw("ANY") && next_is(self, "SHORTEST") {
            self.pos += 2;
            return Ok(Some(ShortestSelector::Any));
        }
        if self.peek_kw("ALL") && next_is(self, "SHORTEST") {
            self.pos += 2;
            return Ok(Some(ShortestSelector::All));
        }
        if self.eat_kw("SHORTEST") {
            let k = self.usize_lit()?;
            if k == 0 {
                return Err("SHORTEST k requires k >= 1".into());
            }
            let group = self.eat_kw("GROUP") || self.eat_kw("GROUPS");
            return match k {
                1 if group => Ok(Some(ShortestSelector::All)),
                1 => Ok(Some(ShortestSelector::Any)),
                _ => Ok(Some(ShortestSelector::ShortestK { k: k as u32, group })),
            };
        }
        Ok(None)
    }

    /// The pattern after a shortest-path selector: `(a[:L] [{props}])-[:R]->*(b …)`.
    /// Seed label+props seed the `Scan`; the endpoint's props filter above the hop
    /// (its label is ignored, as elsewhere for a landing node); a same-variable
    /// endpoint (`…*(a)`) adds a `seed == endpoint` equality. `*` → min 0 (the seed
    /// is a zero-length path to itself), `+` → min 1. Inline WHERE / bound edge stay
    /// rejected. Binds seed→slot 0, endpoint→slot 1.
    fn shortest_pattern(
        &mut self,
        selector: crate::ir::ShortestSelector,
    ) -> Result<(Plan, HashMap<String, usize>, usize), String> {
        let mut scope: HashMap<String, usize> = HashMap::new();
        let (va, la, va_props, va_where, va_le, va_exprs) = self.node()?;
        if let Some(v) = &va {
            scope.insert(v.clone(), 0);
        }
        if self.peek() == Some(&Tok::LParen) {
            return Err(
                "E_NOT_IMPLEMENTED: a shortest path over a repeated sub-path `((…)…){n,m}` is not supported yet".into(),
            );
        }
        let rel = self.rel(false)?;
        // `*` → min 0 unbounded, `+` → min 1 unbounded, `{n,m}` → a bounded hop range.
        let (min, max) = if self.eat(&Tok::Star) {
            (0, None)
        } else if self.eat(&Tok::Plus) {
            (1, None)
        } else if let Some((lo, hi)) = self.opt_quantifier()? {
            (lo, Some(hi))
        } else {
            return Err("a shortest path requires a `*`, `+`, or `{n,m}` quantifier".into());
        };
        if rel.var.as_ref().is_some_and(|v| self.read_later(v)) {
            return Err(
                "E_NOT_IMPLEMENTED: reading the edge variable of a shortest path is not supported yet; name the path \
                 and use `edges(p)`"
                    .into(),
            );
        }
        let (vb, lb, vb_props, vb_where, vb_le, vb_exprs) = self.node()?;
        // A per-hop edge condition (`-[e:R WHERE e.w > 5]->*`) filters which edges the
        // path may traverse — parsed against a SCALAR mini-scope (the edge at slot
        // 0), independent of the outer bindings, since it is evaluated per edge.
        let edge_pred = self.edge_pred_from_rel(&rel, &scope)?.map(Box::new);
        // Seed node: label + inline props + an inline `WHERE` seed the scan (slot 0). The
        // source predicate (ISO element-pattern predicate `(a WHERE …)`) is a plain filter
        // on the seed — resolved against the seed's scope (`a` at slot 0).
        let mut plan = node_prop_filters(Plan::Scan { label: la }, 0, va_props);
        if let Some(r) = va_where {
            plan = self.apply_inline_where(plan, r, &scope, 1)?;
        }
        plan = self.apply_prop_exprs(plan, 0, va_exprs, &scope, 1)?;
        if let Some(le) = va_le {
            plan = plan.filter(lower_label_expr(&le, 0));
        }
        plan = self.walk_over(plan, 1, 1, |input| {
            input.shortest_path(0, rel.dir, &rel.etypes, min, max, selector, edge_pred)
        })?;
        // Endpoint node at slot 1: inline props AND its LABEL filter it. The label used to be
        // dropped here — the comment said "its label is ignored (as for any landing node in
        // this subset)" — which made `MATCH ANY SHORTEST (a:P)-[:E]->{1,3}(b:P)` return every
        // reachable node rather than the `:P` ones, against both the TS engine and the same
        // pattern WITHOUT the selector, which filters correctly in both engines (item 435).
        //
        // `landing_label_filter` is the helper this always needed: a shortest-path endpoint has
        // no `Scan` to carry a seed label, so the whole constraint is a filter, which is exactly
        // what it is for.
        //
        // A post-filter is the right PLACE as well as the right answer: `ShortestPath` emits one
        // representative per reachable target at its shortest distance, and dropping the
        // non-matching targets afterwards leaves each surviving target at that same distance —
        // which is what `ANY SHORTEST … (b:L)` asks for. Restricting the BFS instead would
        // compute the same set.
        plan = node_prop_filters(plan, 1, vb_props);
        if let Some(pred) = landing_label_filter(lb, vb_le, 1) {
            plan = plan.filter(pred);
        }
        // A same-variable endpoint closes back on the seed: constrain slot 1 == slot 0.
        if let Some(v) = &vb {
            if scope.get(v) == Some(&0) {
                plan = plan.filter(Expr::Compare {
                    op: CompareOp::Eq,
                    left: Box::new(Expr::Slot(0)),
                    right: Box::new(Expr::Slot(1)),
                });
            } else {
                scope.insert(v.clone(), 1);
            }
        }
        // An inline `WHERE` on the endpoint node — a plain filter on slot 1, resolved
        // against the scope now holding both `a` (0) and the endpoint var (1).
        if let Some(r) = vb_where {
            plan = self.apply_inline_where(plan, r, &scope, 2)?;
        }
        plan = self.apply_prop_exprs(plan, 1, vb_exprs, &scope, 2)?;
        Ok((plan, scope, 2))
    }

    /// Parse an optional `NULLS FIRST|LAST` after a sort key's ASC/DESC. The default
    /// (no clause) is `false` (nulls sort LAST, both directions — matching the TS engine).
    fn parse_nulls_order(&mut self) -> Result<bool, String> {
        if self.eat_kw("NULLS") {
            if self.eat_kw("FIRST") {
                Ok(true)
            } else if self.eat_kw("LAST") {
                Ok(false)
            } else {
                Err("expected FIRST or LAST after NULLS".into())
            }
        } else {
            Ok(false)
        }
    }

    /// Parse a statement-position ORDER BY key list (a standalone sort BEFORE the
    /// RETURN): each key is a full expression over the current bindings with an
    /// optional ASC/DESC. Simpler than `order_keys` — the rows are the bindings, so
    /// no hidden output column is needed.
    fn standalone_sort_keys(&mut self) -> Result<Vec<crate::ir::SortKey>, String> {
        let mut keys = Vec::new();
        loop {
            let expr = self.expr()?;
            let descending = if self.eat_kw("DESC") {
                true
            } else {
                self.eat_kw("ASC");
                false
            };
            let nulls_first = self.parse_nulls_order()?;
            keys.push(crate::ir::SortKey {
                expr,
                descending,
                nulls_first,
            });
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        Ok(keys)
    }

    fn usize_lit(&mut self) -> Result<usize, String> {
        match self.bump() {
            Some(Tok::Num(n)) if n >= 0.0 && n.fract() == 0.0 => Ok(n as usize),
            Some(Tok::Param(name)) if self.prepared => Err(format!(
                "parameter `${name}` in LIMIT/SKIP is not supported in a prepared statement"
            )),
            Some(Tok::Param(name)) => match self.lookup_param(&name)? {
                Value::Num(n) if n >= 0.0 && n.fract() == 0.0 => Ok(n as usize),
                _ => Err(format!("parameter `${name}` is not a non-negative integer")),
            },
            other => Err(format!("expected a non-negative integer, got {other:?}")),
        }
    }

    // merge := _MERGE '(' [var] ':' Label [ '{' props '}' ] ')'
    //          [ _ON_CREATE SET assign_list ]
    //          [ _ON_UPDATE SET assign_list [WHERE expr] | _ON_UPDATE_NOTHING ]
    // The sigil'd container owns the upsert semantics; the pattern and SET/WHERE
    // inside stay bare (they are standalone-valid GQL). See gql-extensions.md §1.
    fn merge(&mut self) -> Result<Plan, String> {
        self.expect(&Tok::LParen)?;
        let var = if self.at_var() {
            Some(self.var("a variable")?)
        } else {
            None
        };
        // v1: exactly one label (the upsert target's).
        self.expect(&Tok::Colon)?;
        let label = self.name("a label name")?;
        let props = if matches!(self.peek(), Some(Tok::LBrace)) {
            self.literal_props("a _MERGE key")?
        } else {
            Vec::new()
        };
        self.expect(&Tok::RParen)?;

        // An edge form `(a:A {..})-[m:R {..}]->(b:B {..})` — upsert the single edge
        // between the two key-matched endpoints. Detected by an edge delimiter after
        // the first node.
        if starts_rel(self.peek()) {
            return self.merge_edge(var, label, props);
        }

        // Bind the merged node at slot 0 so _ON_CREATE/_ON_UPDATE SET and WHERE
        // resolve `var.key`.
        self.scope = HashMap::new();
        if let Some(v) = &var {
            self.scope.insert(v.clone(), 0);
        }
        self.slots = 1;

        let on_create = if self.eat_kw("_ON_CREATE") {
            if !self.eat_kw("SET") {
                return Err("expected SET after _ON_CREATE".into());
            }
            self.assign_list()?
        } else {
            Vec::new()
        };

        let on_update = if self.eat_kw("_ON_UPDATE_NOTHING") {
            crate::ir::MergeUpdate::Nothing
        } else if self.eat_kw("_ON_UPDATE") {
            if !self.eat_kw("SET") {
                return Err("expected SET after _ON_UPDATE".into());
            }
            let assigns = self.assign_list()?;
            let filter = if self.eat_kw("WHERE") {
                Some(self.bool_pred()?)
            } else {
                None
            };
            crate::ir::MergeUpdate::Set { assigns, filter }
        } else {
            crate::ir::MergeUpdate::Clobber
        };

        // `_MERGE (…) RETURN <items> [ORDER BY/OFFSET/LIMIT]` — a read-after-write tail
        // over the merged node (bound at slot 0, above). Mirrors `INSERT … RETURN`;
        // query_tail also supplies ORDER BY/OFFSET/LIMIT on the single-row result.
        let tail = if self.peek_kw("RETURN")
            || self.peek_kw("ORDER")
            || self.peek_kw("OFFSET")
            || self.peek_kw("LIMIT")
        {
            Some(Box::new(self.query_tail(Plan::Row)?))
        } else {
            None
        };

        Ok(Plan::Merge {
            label,
            props,
            on_create,
            on_update,
            tail,
        })
    }

    /// The `_MERGE` edge form, entered once the first node's `-`/`<-`/`~` delimiter
    /// is seen. `start_*` is that first node. Parses the relationship and the second
    /// node, binds start/end/edge at slots 0/1/2, then the dispositions (slot-aware,
    /// since a disposition may target either endpoint or the edge).
    fn merge_edge(
        &mut self,
        start_var: Option<String>,
        start_label: String,
        start_props: Vec<(String, crate::value::Value)>,
    ) -> Result<Plan, String> {
        let rel = self.rel(false)?;
        self.expect(&Tok::LParen)?;
        let end_var = if self.at_var() {
            Some(self.var("a variable")?)
        } else {
            None
        };
        self.expect(&Tok::Colon)?;
        let end_label = self.name("a label name")?;
        let end_props = if matches!(self.peek(), Some(Tok::LBrace)) {
            self.literal_props("a _MERGE key")?
        } else {
            Vec::new()
        };
        self.expect(&Tok::RParen)?;

        // Exactly one plain edge type (no `|`-disjunction, no `!`-negation).
        if rel.etypes.len() != 1 || rel.etypes[0] == "!" {
            return Err("E_INVALID_GRAPH_OP: a _MERGE edge must carry exactly one type".into());
        }
        let etype = rel.etypes[0].clone();
        if rel.where_range.is_some() {
            return Err("E_INVALID_GRAPH_OP: a _MERGE edge does not take an inline WHERE".into());
        }

        // Slots: start = 0, end = 1, edge = 2 — for the disposition expressions.
        self.scope = HashMap::new();
        if let Some(v) = &start_var {
            self.scope.insert(v.clone(), 0);
        }
        if let Some(v) = &end_var {
            self.scope.insert(v.clone(), 1);
        }
        if let Some(v) = &rel.var {
            self.scope.insert(v.clone(), 2);
        }
        self.slots = 3;

        let on_create = if self.eat_kw("_ON_CREATE") {
            if !self.eat_kw("SET") {
                return Err("expected SET after _ON_CREATE".into());
            }
            self.assign_list_slotted()?
        } else {
            Vec::new()
        };

        let on_update = if self.eat_kw("_ON_UPDATE_NOTHING") {
            crate::ir::MergeEdgeUpdate::Nothing
        } else if self.eat_kw("_ON_UPDATE") {
            if !self.eat_kw("SET") {
                return Err("expected SET after _ON_UPDATE".into());
            }
            let assigns = self.assign_list_slotted()?;
            let filter = if self.eat_kw("WHERE") {
                Some(self.bool_pred()?)
            } else {
                None
            };
            crate::ir::MergeEdgeUpdate::Set { assigns, filter }
        } else {
            crate::ir::MergeEdgeUpdate::Clobber
        };

        Ok(Plan::MergeEdge {
            start_label,
            start_props,
            end_label,
            end_props,
            dir: rel.dir,
            etype,
            edge_props: rel.props,
            on_create,
            on_update,
        })
    }

    // assign_list_slotted := var '.' key '=' expr ( ',' … )* — like `assign_list`
    // but KEEPS each assignment's target slot (edge `_MERGE` writes span the two
    // endpoints and the edge).
    fn assign_list_slotted(&mut self) -> Result<Vec<(usize, String, Expr)>, String> {
        let mut out = Vec::new();
        loop {
            let (slot, key) = self.slot_dot_key()?;
            self.expect(&Tok::Eq)?;
            let value = self.expr()?;
            out.push((slot, key, value));
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        Ok(out)
    }

    // assign_list := var '.' key '=' expr ( ',' var '.' key '=' expr )*
    // The `var` is the merged node (slot 0); its slot is inherent, so only the
    // (key, value) pair is kept.
    fn assign_list(&mut self) -> Result<Vec<(String, Expr)>, String> {
        let mut out = Vec::new();
        loop {
            let (_slot, key) = self.slot_dot_key()?;
            self.expect(&Tok::Eq)?;
            let value = self.expr()?;
            out.push((key, value));
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        Ok(out)
    }

    // Read a bound variable and its slot; if a `:Label` / `IS Label` follows,
    // consume the label and return it (`Some`) — the caller emits a label op.
    // Otherwise the next token is a `.key` the caller reads (`None`).
    fn slot_label(&mut self) -> Result<(usize, Option<String>), String> {
        let var = self.var("a variable")?;
        let slot = *self
            .scope
            .get(&var)
            .ok_or_else(|| format!("unknown variable `{var}`"))?;
        if self.eat(&Tok::Colon) || self.eat_kw("IS") {
            Ok((slot, Some(self.name("a label name")?)))
        } else {
            Ok((slot, None))
        }
    }

    // A bound `var.key` reference (the target of a SET/REMOVE).
    fn slot_dot_key(&mut self) -> Result<(usize, String), String> {
        let var = self.var("a variable")?;
        let slot = *self
            .scope
            .get(&var)
            .ok_or_else(|| format!("unknown variable `{var}`"))?;
        self.expect(&Tok::Dot)?;
        let key = self.member_name()?;
        Ok((slot, key))
    }

    // insert := INSERT insert_path ( ',' insert_path )*
    // Creates new nodes and the edges among them. Variables are scoped to this
    // INSERT: first mention defines the node (labels + props), later mentions
    // reference it (bare `(x)`). Edges must be directed and carry no properties
    // yet (the store has no edge-property model).
    fn insert(&mut self) -> Result<Plan, String> {
        // Parse each property as an EXPRESSION (a literal lifts to `Expr::Lit`), so a
        // plain INSERT accepts a constant expression — `duration('P1D')`, `1 + 1`,
        // `date('2020-01-01')` — exactly as TS does. A plain INSERT has no enclosing
        // bindings (`self.scope` is empty here), so every property is constant and no
        // node resolves to a bound slot.
        let mut nodes: Vec<crate::ir::InsertNodeExpr> = Vec::new();
        let mut edges: Vec<crate::ir::InsertEdgeExpr> = Vec::new();
        let mut var_to_idx: HashMap<String, usize> = HashMap::new();
        loop {
            self.insert_path_expr(&mut nodes, &mut edges, &mut var_to_idx)?;
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        // `INSERT (…) RETURN …`: the created nodes are bound into scope so a
        // following projection can read them. Each node keeps the slot equal to
        // its creation index (the same index `var_to_idx` records), so the tail's
        // `Expr::Prop{slot}` lines up with the seeded row the executor builds. The
        // RETURN path reads the created nodes by slot from the literal plan, so a
        // (rare) constant expression here is not yet supported.
        if self.peek_kw("RETURN")
            || self.peek_kw("ORDER")
            || self.peek_kw("OFFSET")
            || self.peek_kw("LIMIT")
        {
            let Some((nodes, edges)) = crate::ir::lower_insert_literal(&nodes, &edges) else {
                return Err(
                    "an INSERT … RETURN property value must be a literal (evaluate a constant \
                     expression in a plain INSERT, or via FOR/MATCH … INSERT)"
                        .into(),
                );
            };
            self.scope = var_to_idx;
            self.slots = nodes.len();
            let tail = self.query_tail(Plan::Row)?;
            return Ok(Plan::InsertReturn {
                nodes,
                edges,
                tail: Box::new(tail),
            });
        }
        // Keep the constant-literal fast path (`Plan::Insert`) when every value is a
        // literal; otherwise evaluate the constant expressions ONCE over a single
        // empty row (`InsertFrom` has a store at exec time, so `duration()` and a
        // host-wired clock resolve correctly).
        if let Some((nodes, edges)) = crate::ir::lower_insert_literal(&nodes, &edges) {
            return Ok(Plan::Insert { nodes, edges });
        }
        Ok(Plan::InsertFrom {
            input: Box::new(Plan::Row),
            nodes,
            edges,
        })
    }

    /// One `(a)-[:R]->(b)…` path of a lone `INSERT` (see `gql::writes` for one among other statements).
    fn insert_path_expr(
        &mut self,
        nodes: &mut Vec<crate::ir::InsertNodeExpr>,
        edges: &mut Vec<crate::ir::InsertEdgeExpr>,
        var_to_idx: &mut HashMap<String, usize>,
    ) -> Result<(), String> {
        let mut prev = self.insert_node_expr(nodes, var_to_idx)?;
        while starts_rel(self.peek()) {
            let rel = self.rel(true)?;
            if rel.where_range.is_some() {
                return Err("inline WHERE on an INSERT relationship is not supported".into());
            }
            let next = self.insert_node_expr(nodes, var_to_idx)?;
            let (from, to) = match rel.dir {
                Dir::Out => (prev, next),
                Dir::In => (next, prev),
                Dir::Both => return Err("INSERT requires a directed relationship".into()),
            };
            let etype =
                match rel.etypes.as_slice() {
                    [t] => t.clone(),
                    [] => return Err("INSERT of a relationship requires an edge type".into()),
                    _ => return Err(
                        "INSERT of a relationship requires a single edge type, not a disjunction"
                            .into(),
                    ),
                };
            // Literal inline props lift to `Expr::Lit`; captured expression props
            // (`{w: date('…'), n: a.n}`) are already `Expr`. Together they form the
            // edge template, evaluated per row (a constant folds once).
            let props: Vec<(String, Expr)> = rel
                .props
                .into_iter()
                .map(|(k, v)| (k, Expr::Lit(v)))
                .chain(rel.prop_exprs)
                .collect();
            crate::store::validate_label(&etype)?;
            for (k, _) in &props {
                crate::store::validate_prop_key(k)?;
            }
            edges.push(crate::ir::InsertEdgeExpr {
                from,
                to,
                etype,
                props,
            });
            prev = next;
        }
        Ok(())
    }

    /// One `(v :Labels {k: <expr>, …})` node of a row-driven INSERT. A property value
    /// may be any expression over the input row's bindings (a literal is lifted to
    /// `Expr::Lit`); a repeated variable re-references the same template.
    fn insert_node_expr(
        &mut self,
        nodes: &mut Vec<crate::ir::InsertNodeExpr>,
        var_to_idx: &mut HashMap<String, usize>,
    ) -> Result<usize, String> {
        self.expect(&Tok::LParen)?;
        let var = if self.at_var() {
            Some(self.var("a variable")?)
        } else {
            None
        };
        let mut labels = Vec::new();
        while self.eat(&Tok::Colon) {
            labels.push(self.name("a label name")?);
            while self.eat(&Tok::Amp) {
                labels.push(self.name("a label name")?);
            }
        }
        let props = if matches!(self.peek(), Some(Tok::LBrace)) {
            self.insert_expr_props()?
        } else {
            Vec::new()
        };
        for label in &labels {
            crate::store::validate_label(label)?;
        }
        self.expect(&Tok::RParen)?;
        if let Some(v) = &var {
            if let Some(&idx) = var_to_idx.get(v) {
                if !labels.is_empty() || !props.is_empty() {
                    return Err(format!("variable `{v}` is already defined in this INSERT"));
                }
                return Ok(idx);
            }
            // A bare `(v)` naming a variable BOUND by an enclosing MATCH references that
            // matched node — `MATCH (a),(b) INSERT (a)-[:E]->(b)` connects them, it does not
            // create fresh nodes. Labels/properties on a bound reference are not supported.
            if labels.is_empty() && props.is_empty() {
                if let Some(&slot) = self.scope.get(v) {
                    let idx = nodes.len();
                    nodes.push(crate::ir::InsertNodeExpr {
                        labels,
                        props,
                        bound: Some(slot),
                    });
                    var_to_idx.insert(v.clone(), idx);
                    return Ok(idx);
                }
            }
        }
        let idx = nodes.len();
        nodes.push(crate::ir::InsertNodeExpr {
            labels,
            props,
            bound: None,
        });
        if let Some(v) = var {
            var_to_idx.insert(v, idx);
        }
        Ok(idx)
    }

    /// A `{k: <expr>, …}` property map for a row-driven INSERT: literals and full
    /// expressions alike, each returned as an `Expr` (a literal as `Expr::Lit`). The
    /// expressions resolve against the CURRENT scope (the FOR/MATCH bindings).
    fn insert_expr_props(&mut self) -> Result<Vec<(String, Expr)>, String> {
        let (lits, exprs) = self.props()?;
        self.written_props(lits, exprs)
    }

    // props := '{' [ key ':' literal ( ',' key ':' literal )* ] '}'
    /// After an inline `WHERE` inside a pattern element (`(v:L WHERE pred)` or
    /// `-[e:T WHERE pred]->`), capture the predicate's token span WITHOUT parsing.
    /// The element's variable isn't bound to a slot until `pattern`/`extend_chain`
    /// assigns one, so the expression can't resolve `v.k` yet; `parse_captured_where`
    /// parses the span once the binding exists. The span runs to the element's own
    /// closing `)`/`]` — the first unmatched closer at bracket-depth 0.
    fn capture_inline_where(&mut self) -> (usize, usize) {
        let start = self.pos;
        let mut depth = 0i32;
        while let Some(t) = self.toks.get(self.pos) {
            match t {
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                Tok::RParen | Tok::RBracket | Tok::RBrace => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                _ => {}
            }
            self.pos += 1;
        }
        (start, self.pos)
    }

    /// Parse a captured inline-`WHERE` span (see `capture_inline_where`) as a
    /// predicate expression, with `self.scope` already carrying the element's
    /// binding. Restores the cursor afterward so pattern parsing continues where
    /// it left off.
    /// Does a captured condition mention a name that is not among `own` (the pattern's bindings so far) but is bound
    /// before this pattern, or by an element after the condition?
    ///
    /// Used to decide WHERE such a condition can be applied. One reading only its own variables filters right there,
    /// which prunes before the next hop; any other can only be evaluated once every name it reads is bound.
    ///
    /// Scanning tokens rather than parsing is deliberate: the span cannot be parsed until the decision is made. A map
    /// key or a function argument can look like a variable, and then the condition is applied later than it had to be:
    /// slower, never wrong. The error is one-sided by construction.
    fn captured_reads_outer(&self, range: (usize, usize), own: &HashMap<String, usize>) -> bool {
        (range.0..range.1).any(|i| match &self.toks[i] {
            Tok::Ident(n) | Tok::Quoted(n) => {
                self.names(i, n)
                    && !own.contains_key(n)
                    && (self.scope.contains_key(n)
                        || self.bound_later(n, self.late_from.unwrap_or(range.1)))
            }
            _ => false,
        })
    }

    /// A captured INLINE `WHERE` (node, edge, quantified sub-path, endpoint): parsed like any
    /// captured span, then held to the same static boolean-context check as a clause `WHERE`
    /// (owner ruling Q10, item 3713). A captured property VALUE uses `parse_captured_where`.
    fn parse_captured_pred(&mut self, range: (usize, usize)) -> Result<Expr, String> {
        let e = self.parse_captured_where(range)?;
        check_bool_ctx(&e, true)?;
        Ok(e)
    }

    fn parse_captured_where(&mut self, range: (usize, usize)) -> Result<Expr, String> {
        let saved = self.pos;
        // A subquery in the condition lowers its own patterns, in its own slot space.
        let late = self.late_conds.take();
        self.pos = range.0;
        let e = self.expr()?;
        if self.pos != range.1 {
            return Err("unexpected tokens in inline WHERE predicate".into());
        }
        self.pos = saved;
        self.late_conds = late;
        Ok(e)
    }

    /// Inline property map `{k: v, …}`. A value is a plain LITERAL when
    /// `literal_value` consumes it whole (the next token is a `,` or `}`); anything
    /// else — `{n: a.n}`, `{n: $p + 1}` — is a correlated EXPRESSION whose token span
    /// is CAPTURED here and lowered later (once the element's slot is bound) as the
    /// filter `k = <expr>`, the exact equivalent of an inline `WHERE k = <expr>`. The
    /// two return vectors keep literals (seedable) and expressions apart; a position
    /// that only permits literals (INSERT / _MERGE / CALL config) rejects a non-empty
    /// expression vector.
    fn props(&mut self) -> Result<(Vec<(String, Value)>, PropExprs), String> {
        self.expect(&Tok::LBrace)?;
        let mut lits = Vec::new();
        let mut exprs = Vec::new();
        if self.eat(&Tok::RBrace) {
            return Ok((lits, exprs));
        }
        loop {
            let key = self.member_name()?;
            self.expect(&Tok::Colon)?;
            let save = self.pos;
            match self.literal_value() {
                Ok(v) if matches!(self.peek(), Some(Tok::Comma) | Some(Tok::RBrace)) => {
                    lits.push((key, v));
                }
                _ => {
                    self.pos = save;
                    exprs.push((key, self.capture_prop_value()));
                }
            }
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        self.expect(&Tok::RBrace)?;
        Ok((lits, exprs))
    }

    /// A property map in a position that permits ONLY literal values (INSERT / _MERGE
    /// / CALL config) — a correlated `{k: <expr>}` is rejected with a context message.
    fn literal_props(&mut self, ctx: &str) -> Result<Vec<(String, Value)>, String> {
        let (lits, exprs) = self.props()?;
        if !exprs.is_empty() {
            return Err(format!(
                "{ctx} property values must be literals, not expressions"
            ));
        }
        Ok(lits)
    }

    /// Capture the token span of a non-literal inline-property VALUE: from the cursor
    /// to the first top-level `,` (next property) or `}` (map close), tracking bracket
    /// depth so a nested `(…)`/`[…]`/`{…}` inside the value does not end it. Parsed as
    /// an expression later by `parse_captured_where`, like an inline WHERE.
    fn capture_prop_value(&mut self) -> (usize, usize) {
        let start = self.pos;
        let mut depth = 0i32;
        while let Some(t) = self.toks.get(self.pos) {
            match t {
                Tok::LParen | Tok::LBracket | Tok::LBrace => depth += 1,
                Tok::RParen | Tok::RBracket => depth -= 1,
                Tok::RBrace => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                Tok::Comma if depth == 0 => break,
                _ => {}
            }
            self.pos += 1;
        }
        (start, self.pos)
    }

    /// Lower captured inline-property expressions (see `props`) into `k = <expr>`
    /// filters over the element at `slot`, with `scope` carrying every binding so a
    /// correlated value (`(b {n: a.n})`) resolves the outer variable. A no-op when
    /// `exprs` is empty (the common case — no cursor or scope is touched then).
    fn apply_prop_exprs(
        &mut self,
        mut plan: Plan,
        slot: usize,
        exprs: PropExprs,
        scope: &HashMap<String, usize>,
        slots: usize,
    ) -> Result<Plan, String> {
        for (key, value) in exprs {
            if self.reads_earlier_variable(value, scope) {
                self.hold(LateCond::Prop { slot, key, value });
                continue;
            }
            let val = self.in_scope_of(scope, slots, |p| p.parse_captured_where(value))?;
            plan = plan.filter(prop_eq(slot, key, val));
        }
        Ok(plan)
    }

    /// Apply an element's inline `WHERE`, with `scope` (every binding of the pattern so far) in scope.
    fn apply_inline_where(
        &mut self,
        plan: Plan,
        range: (usize, usize),
        scope: &HashMap<String, usize>,
        slots: usize,
    ) -> Result<Plan, String> {
        if self.reads_earlier_variable(range, scope) {
            self.hold(LateCond::Where(range));
            return Ok(plan);
        }
        let pred = self.in_scope_of(scope, slots, |p| p.parse_captured_pred(range))?;
        Ok(plan.filter(pred))
    }

    /// Run `f` with `scope` and its width `slots` as the parser's, then put the caller's back. Leaving the pattern's
    /// scope behind made a second `MATCH` join the wrong slots (items 157 and 3778); leaving the caller's width gave a
    /// subquery inside an inline condition the wrong columns (item 3779).
    fn in_scope_of<T>(
        &mut self,
        scope: &HashMap<String, usize>,
        slots: usize,
        f: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let saved = std::mem::replace(&mut self.scope, scope.clone());
        let saved_slots = std::mem::replace(&mut self.slots, slots);
        let out = f(self);
        self.scope = saved;
        self.slots = saved_slots;
        out
    }

    /// Lower a condition that is tested at each step of a walk. `mini` holds what a step has: its own nodes and edges.
    /// Any other name is read once, before the walk, as a parameter (see `Plan::EachRow`): `outer` has the names of the
    /// walk's own row.
    fn walk_condition<T>(
        &mut self,
        mini: &HashMap<String, usize>,
        width: usize,
        outer: &HashMap<String, usize>,
        f: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let walk = WalkOuter {
            scope: outer.clone(),
            table: self.scope.clone(),
            lets: std::mem::take(&mut self.lets),
        };
        let before = self.walk.replace(walk);
        let out = self.in_scope_of(mini, width, f);
        if let Some(walk) = std::mem::replace(&mut self.walk, before) {
            self.lets = walk.lets;
        }
        out
    }

    /// `name` in a walk's condition, where the walk itself does not bind it.
    fn walk_read(
        &mut self,
        name: &str,
        value: impl FnOnce(Expr) -> Result<Expr, String>,
    ) -> Result<Expr, String> {
        let unknown = || format!("unknown variable `{name}`");
        let walk = self.walk.as_ref().ok_or_else(unknown)?;
        let local = walk.lets.iter().rev().find(|(n, _)| n == name);
        let mut is_path = false;
        let (of, table) = match (local, walk.scope.get(name), walk.table.get(name)) {
            (Some((_, e)), ..) => (e.clone(), self.table_lists.is_some()),
            (None, Some(&slot), _) => {
                is_path = self.table_lists.is_none() && self.path_values.contains(&slot);
                (self.whole_variable(slot), false)
            }
            (None, None, Some(&slot)) => {
                if self.table_lists.as_ref().is_some_and(|l| l.contains(&slot)) {
                    return Err(format!(
                        "E_NOT_IMPLEMENTED: reading the list `{name}` in the condition of a quantified pattern is not \
                         supported yet"
                    ));
                }
                is_path = self.path_values.contains(&slot);
                (Expr::Slot(slot), true)
            }
            (None, None, None) => return Err(unknown()),
        };
        self.reads_made += 1;
        let param = format!("\0read{}", self.reads_made);
        let read = (param.clone(), value(of)?);
        if is_path && matches!(read.1, Expr::Slot(_)) {
            self.path_reads.insert(param.clone());
        }
        if table {
            self.table_reads.push(read);
        } else {
            self.walk_reads.push(read);
        }
        Ok(Expr::Param(param))
    }

    /// The walk that `make` puts on a plan, over the `base` columns of `plan`. It adds `added` columns.
    fn walk_over(
        &mut self,
        plan: Plan,
        base: usize,
        added: usize,
        make: impl FnOnce(Plan) -> Plan,
    ) -> Result<Plan, String> {
        let reads = std::mem::take(&mut self.walk_reads);
        if reads.is_empty() {
            return Ok(make(plan));
        }
        if self.named_path {
            return Err(
                "E_NOT_IMPLEMENTED: in a named path, a condition on a quantified part can read only that part and the \
                 node it starts from"
                    .into(),
            );
        }
        Ok(bodies::for_each_row(
            plan,
            base,
            make(Plan::Row),
            added,
            reads,
        ))
    }

    /// Must this inline condition wait for the join (see `late_conds`)?
    fn reads_earlier_variable(&self, range: (usize, usize), own: &HashMap<String, usize>) -> bool {
        self.late_conds.is_some() && self.captured_reads_outer(range, own)
    }

    fn hold(&mut self, cond: LateCond) {
        self.late_conds.get_or_insert_with(Vec::new).push(cond);
    }

    // A literal property value: number, string, the keyword true/false/null, or a
    // `[...]` list of literal values (used e.g. by `CALL personalized_pagerank(
    // {sourceNodes: ['a', 'b']})`; a list is a first-class stored property value).
    /// Resolve a `$name` parameter to its value. A missing binding carries the
    /// `E_MISSING_PARAMETER` wire code (the FFI routes the prefix) — a supplied-but-
    /// unbound param is a missing parameter, not a syntax error, matching TS.
    fn lookup_param(&self, name: &str) -> Result<Value, String> {
        self.params
            .get(name)
            .cloned()
            .ok_or_else(|| format!("E_MISSING_PARAMETER: unbound parameter `${name}`"))
    }

    fn literal_value(&mut self) -> Result<Value, String> {
        if self.peek() == Some(&Tok::LBracket) {
            self.bump();
            let mut items = Vec::new();
            if !self.eat(&Tok::RBracket) {
                loop {
                    items.push(self.literal_value()?);
                    if !self.eat(&Tok::Comma) {
                        break;
                    }
                }
                self.expect(&Tok::RBracket)?;
            }
            return Ok(Value::List(items));
        }
        // A record/map literal `{k: <literal>, …}` (empty `{}` allowed) — a constant
        // record value, so it is seedable in an INSERT / _MERGE / CALL-config
        // position (a field whose value is a non-literal EXPRESSION makes the whole
        // record non-literal, which `props` then routes to the expression path).
        if self.peek() == Some(&Tok::LBrace) {
            self.bump();
            let mut fields: Vec<(GStr, Value)> = Vec::new();
            if !self.eat(&Tok::RBrace) {
                loop {
                    let key = self.name("a record field name")?;
                    self.expect(&Tok::Colon)?;
                    fields.push((key.into(), self.literal_value()?));
                    if !self.eat(&Tok::Comma) {
                        break;
                    }
                }
                self.expect(&Tok::RBrace)?;
            }
            return Ok(crate::value::make_record(fields));
        }
        // A leading `-` on a numeric literal (`{n: -0.0}`, `-3`): negate the number.
        if self.eat(&Tok::Minus) {
            return match self.bump() {
                Some(Tok::Num(n)) => Ok(Value::Num(-n)),
                other => Err(format!("expected a number after `-`, got {other:?}")),
            };
        }
        match self.bump() {
            Some(Tok::Num(n)) => Ok(Value::Num(n)),
            Some(Tok::Str(s) | Tok::DStr(s)) => Ok(Value::Str(s.into())),
            // In prepared mode a `$name` is not a literal — return Err so the caller
            // (props) re-parses it via the expression path into an `Expr::Param`.
            Some(Tok::Param(name)) if !self.prepared => self.lookup_param(&name),
            Some(Tok::Ident(s)) if s.eq_ignore_ascii_case("true") => Ok(Value::Bool(true)),
            Some(Tok::Ident(s)) if s.eq_ignore_ascii_case("false") => Ok(Value::Bool(false)),
            Some(Tok::Ident(s)) if s.eq_ignore_ascii_case("null") => Ok(Value::Null),
            other => Err(format!("expected a literal value, got {other:?}")),
        }
    }

    // pattern := node ( rel [quantifier] node )*
    // Parsed in its OWN slot space (0-based), returning (plan, var->slot, width);
    // sharing across comma-patterns is resolved by name at join time.
    fn pattern(&mut self) -> Result<(Plan, HashMap<String, usize>, usize), String> {
        let mut scope: HashMap<String, usize> = HashMap::new();
        let mut slots = 0usize;
        if self.is_subpath_group_start() {
            if self.subpath_group_is_quantified() {
                // Unanchored QUANTIFIED subpath group `((x)-[:R]->(y)){n,m} (t)` —
                // synthesize an anonymous seed node (scan every node), matching the TS engine,
                // then chain from it (the group lowers to a var_length hop).
                let from = slots;
                slots += 1;
                let plan =
                    self.extend_chain(Plan::Scan { label: None }, &mut scope, &mut slots, from)?;
                return Ok((plan, scope, slots));
            }
            // A NAMED path may not bind an unquantified subpath group (ISO: a group
            // is a path factor only when quantified) — the TS engine rejects it, so match that
            // rather than binding a lineage the reference engine would not.
            if !self.path_vars.is_empty() {
                return Err(
                    "a named path over an unquantified subpath group is not supported".into(),
                );
            }
            // An UNQUANTIFIED group `(( <pattern> [WHERE p] ))` is just a scoping
            // paren: unwrap the outer `(`, parse the inner pattern inline, apply the
            // group's trailing WHERE over the inner scope, then close the group.
            self.expect(&Tok::LParen)?;
            let plan = self.grouped_subpattern(&mut scope, &mut slots)?;
            return Ok((plan, scope, slots));
        }
        let (var, label, props, where_range, label_expr, prop_exprs) = self.node()?;
        if let Some(v) = var {
            scope.insert(v, slots);
        }
        let from = slots;
        slots += 1;
        // Inline props on the seed node become filters over the Scan — the same
        // shape a `WHERE` produces, so the optimizer's index-seeding sees both alike.
        let mut seed = node_prop_filters(Plan::Scan { label }, from, props);
        // A compound label expression (`:A&B`, `:A|B`, `:!A`) applies a residual
        // predicate on top of the seed `Scan`.
        if let Some(le) = label_expr {
            seed = seed.filter(lower_label_expr(&le, from));
        }
        if let Some(r) = where_range {
            seed = self.apply_inline_where(seed, r, &scope, slots)?;
        }
        seed = self.apply_prop_exprs(seed, from, prop_exprs, &scope, slots)?;
        let plan =
            self.under_fixed_mode(from, |p| p.extend_chain(seed, &mut scope, &mut slots, from))?;
        Ok((plan, scope, slots))
    }

    /// Parse the body of an UNQUANTIFIED subpath group — the outer `(` already
    /// consumed: an inner leading node (labels/props/inline-WHERE all allowed), its
    /// hop tail, and the group's trailing `WHERE` (a predicate over the whole inner
    /// scope), then the closing `)`. The group is a scoping paren, so its bindings
    /// join the enclosing pattern's `scope`/`slots` directly.
    fn grouped_subpattern(
        &mut self,
        scope: &mut HashMap<String, usize>,
        slots: &mut usize,
    ) -> Result<Plan, String> {
        let (var, label, props, where_range, label_expr, prop_exprs) = self.node()?;
        if let Some(v) = var {
            scope.insert(v, *slots);
        }
        let from = *slots;
        *slots += 1;
        let mut seed = node_prop_filters(Plan::Scan { label }, from, props);
        if let Some(le) = label_expr {
            seed = seed.filter(lower_label_expr(&le, from));
        }
        if let Some(r) = where_range {
            seed = self.apply_inline_where(seed, r, scope, *slots)?;
        }
        seed = self.apply_prop_exprs(seed, from, prop_exprs, scope, *slots)?;
        let mut plan = self.extend_chain(seed, scope, slots, from)?;
        if self.eat_kw("WHERE") {
            let pred = self.in_scope_of(scope, *slots, Self::bool_pred)?;
            plan = plan.filter(pred);
        }
        self.expect(&Tok::RParen)?;
        Ok(plan)
    }

    /// Parse the `( rel [quantifier] node )*` tail of a pattern, extending `plan`
    /// (and `scope`/`slots`) hop by hop from the node in slot `from`. Shared by
    /// the initial `pattern` (which starts from a fresh `Scan`) and a continuing
    /// `MATCH` after `WITH` (which starts from a carried node's slot), so both
    /// spell a hop identically.
    fn extend_chain(
        &mut self,
        mut plan: Plan,
        scope: &mut HashMap<String, usize>,
        slots: &mut usize,
        mut from: usize,
    ) -> Result<Plan, String> {
        while starts_rel(self.peek()) || self.is_subpath_group_start() {
            if self.is_subpath_group_start() {
                // A subpath group is lowered by the walkers, which enforce the mode themselves (item 3700).
                if let Some(f) = &mut self.fixed_mode {
                    f.quantified = true;
                }
            }
            // A parenthesized subpath group `((x)-[e:R]->(y)){n,m} (t)`. A SINGLE-edge
            // group with no per-rep predicate and no downstream group-variable use is
            // exactly a variable-length hop (same edge-distinct/path-mode reachability
            // to the endpoint), so it lowers to `var_length`. The endpoint `(t)` that
            // follows is parsed and bound like any landing node.
            if self.is_subpath_group_start() {
                // A NESTED subpath group (an inner quantifier inside the outer group)
                // routes to the general nested parser producing a `Plan::NestedGroup`;
                // a flat single-level group stays on `parse_subpath_group`.
                if self.subpath_group_is_nested() {
                    let (p, nf) = self.parse_nested_group(plan, scope, slots, from)?;
                    plan = p;
                    from = nf;
                    continue;
                }
                // A FLAT group whose hops disagree on direction or edge type
                // (`((x)-[:E]->(m)<-[:E]-(y)){n,m}`) is NOT a uniform `RepeatGroup`, but the
                // general nested-group machinery represents each hop independently
                // (`GElem::Hop` carries its own dir/etypes). `parse_subpath_group` reports
                // the mismatch; on that signal, rewind and re-parse via `parse_nested_group`.
                let saved_pos = self.pos;
                let g = match self.parse_subpath_group(scope, from) {
                    Ok(g) => g,
                    Err(e) if e.contains("mixed hop") => {
                        self.walk_reads.clear();
                        self.pos = saved_pos;
                        let (p, nf) = self.parse_nested_group(plan, scope, slots, from)?;
                        plan = p;
                        from = nf;
                        continue;
                    }
                    Err(e) => return Err(e),
                };
                let k = g.k;
                // The endpoint `(t)` is OPTIONAL — `((x)-[e]->(y)){2}` (anonymous
                // landing) is valid when only the group variables are used.
                let (v2, v2_label, v2_props, v2_where, v2_le, v2_exprs) =
                    if matches!(self.peek(), Some(Tok::LParen)) {
                        self.node()?
                    } else {
                        (None, None, Vec::new(), None, None, Vec::new())
                    };
                let node_slot = *slots;
                // `(a)((x)-[:E]->(y)){1,2}(a)` ends where it began: an equality, as after a plain hop.
                let repeat = v2.and_then(|v| bind_or_repeat(scope, &v, node_slot));
                *slots += 1;
                // An endpoint-only NESTED group `( ()-[:R]->{a,b}() ){1} (t)` — a
                // SINGLE outer repetition — reaches exactly the same endpoints (once
                // each) as one var-length `{a,b}`, so it desugars. With MORE than one
                // outer rep the same endpoint is reached once per rep-DECOMPOSITION (a
                // multiplicity a flat var-length cannot reproduce), so that stays
                // unsupported.
                if let Some((imin, imax)) = g.inner_quant {
                    if g.min != 1 || g.max != 1 {
                        return Err("a multi-repetition nested subpath group is not \
                                    supported yet"
                            .into());
                    }
                    plan = plan.var_length(from, g.dir, &g.etypes, imin, imax, self.path_mode);
                    from = node_slot;
                    if let Some((a, b)) = repeat {
                        plan = plan.filter(same_element(a, b));
                    }
                    if let Some(pred) = landing_label_filter(v2_label, v2_le, from) {
                        plan = plan.filter(pred);
                    }
                    plan = node_prop_filters(plan, from, v2_props);
                    plan = self.apply_prop_exprs(plan, from, v2_exprs, scope, *slots)?;
                    if let Some(r) = v2_where {
                        plan = self.apply_inline_where(plan, r, scope, *slots)?;
                    }
                    continue;
                }
                // Each NAMED inner variable becomes a GROUP variable — a list column
                // appended after the endpoint. Node variables at unit positions 0..=k
                // (`NodeAt`), edge variables at 0..k (`EdgeAt`); a node group var and
                // an edge group var are tracked so `x[i].prop` resolves. Interleave in
                // position order (node p, edge p, node p+1, …) — the order does not
                // matter to the executor (each carries its position) but keeps slots tidy.
                let mut group_binds: Vec<(crate::ir::GroupPos, usize)> = Vec::new();
                for p in 0..=k as usize {
                    if let Some(n) = g.node_vars[p].clone() {
                        let s = *slots;
                        *slots += 1;
                        scope.insert(n, s);
                        self.group_node_slots.insert(s);
                        group_binds.push((crate::ir::GroupPos::NodeAt(p as u32), s));
                    }
                    if p < k as usize {
                        if let Some(n) = g.edge_vars[p].clone() {
                            let s = *slots;
                            *slots += 1;
                            scope.insert(n, s);
                            self.group_edge_slots.insert(s);
                            group_binds.push((crate::ir::GroupPos::EdgeAt(p as u32), s));
                        }
                    }
                }
                // `min`/`max` are in REPETITIONS; a rep spans `k` hops → the var-length
                // hop bounds are `min*k..=max*k`. No group vars, no per-rep filter, and
                // a single hop → the endpoint-only var_length lowering; otherwise a
                // RepeatGroup (group lists, multi-hop, and/or a per-repetition WHERE).
                let (hop_min, hop_max) = (g.min * k, g.max * k);
                plan = if group_binds.is_empty() && g.per_rep_pred.is_none() && k == 1 {
                    plan.var_length(from, g.dir, &g.etypes, hop_min, hop_max, self.path_mode)
                } else {
                    let mode = self.path_mode;
                    self.walk_over(plan, node_slot, *slots - node_slot, |input| {
                        Plan::RepeatGroup {
                            input: Box::new(input),
                            from,
                            dir: g.dir,
                            edge_label: g.etypes,
                            min: hop_min,
                            max: hop_max,
                            mode,
                            endpoint_slot: node_slot,
                            group_binds,
                            k,
                            path_need: crate::ir::PathNeed::Full,
                            per_rep_pred: g.per_rep_pred.map(Box::new),
                        }
                    })?
                };
                from = node_slot;
                if let Some((a, b)) = repeat {
                    plan = plan.filter(same_element(a, b));
                }
                if let Some(pred) = landing_label_filter(v2_label, v2_le, from) {
                    plan = plan.filter(pred);
                }
                plan = node_prop_filters(plan, from, v2_props);
                plan = self.apply_prop_exprs(plan, from, v2_exprs, scope, *slots)?;
                if let Some(r) = v2_where {
                    plan = self.apply_inline_where(plan, r, scope, *slots)?;
                }
                continue;
            }
            let rel = self.rel(false)?;
            let quant = self.opt_quantifier()?;
            let node = self.node()?;
            (plan, from) = self.hop_step(plan, scope, slots, from, rel, quant, node)?;
        }
        Ok(plan)
    }

    /// One hop `-[rel]-> [quantifier] (node)` from the node in slot `from`. Returns the plan and the landing node's slot.
    #[allow(clippy::too_many_arguments)]
    fn hop_step(
        &mut self,
        mut plan: Plan,
        scope: &mut HashMap<String, usize>,
        slots: &mut usize,
        mut from: usize,
        rel: Rel,
        quant: Option<(u32, u32)>,
        node: ParsedNode,
    ) -> Result<(Plan, usize), String> {
        let (v2, v2_label, v2_props, v2_where, v2_le, v2_prop_exprs) = node;
        // A relationship variable, inline edge properties, or an inline edge
        // WHERE require binding the edge as a slot (edge at `slots`, node at
        // `slots+1`) so `e.k` can resolve. So does an explicit TRAIL on a fixed
        // pattern (item 3700), whose edge slots it compares.
        // `(slot, slot)` of an edge variable this hop meets again: the two are one edge.
        let mut repeat_edge: Option<(usize, usize)> = None;
        let trail_edges = self
            .fixed_mode
            .as_ref()
            .is_some_and(|f| f.mode == PathMode::Trail);
        let bind = rel.var.is_some()
            || !rel.props.is_empty()
            || rel.where_range.is_some()
            || !rel.prop_ranges.is_empty()
            || rel.label_expr.is_some()
            || trail_edges;
        if quant.is_some() {
            if let Some(f) = &mut self.fixed_mode {
                f.quantified = true;
            }
        }
        if let Some((min, max)) = quant {
            let node_slot = *slots;
            // A landing variable ALREADY in scope is a repeated pattern variable
            // (`(a)…(a)`, or a `WHERE EXISTS { (a)-[…]->+(b) }` correlated on both
            // ends) — the two positions must be the SAME node, an equality join
            // added after the hop rather than a rebind.
            let repeat_eq = v2.and_then(|v| bind_or_repeat(scope, &v, node_slot));
            *slots += 1;
            if bind {
                // A per-hop edge filter on a var-length hop → a RepeatGroup (k=1)
                // whose per_rep_pred tests each edge (the edge at scalar slot 1).
                // Covers inline edge PROPERTIES (`-[:R {k:v}]->{n,m}`) and an inline
                // edge WHERE (`-[e:R WHERE …]->{n,m}`).
                let mut pred: Option<Expr> = None;
                let and = |p: Option<Expr>, cmp: Expr| {
                    Some(match p {
                        None => cmp,
                        Some(prev) => Expr::And(Box::new(prev), Box::new(cmp)),
                    })
                };
                for (k, val) in rel.props {
                    pred = and(pred, prop_eq(1, k, Expr::Lit(val)));
                }
                if let Some(le) = &rel.label_expr {
                    pred = and(pred, lower_label_expr(le, 1));
                }
                if rel.where_range.is_some() || !rel.prop_ranges.is_empty() {
                    let mut mini: HashMap<String, usize> = HashMap::new();
                    if let Some(ev) = &rel.var {
                        mini.insert(ev.clone(), 1);
                    }
                    // The hop SOURCE is visible to a per-hop condition: any outer
                    // variable bound at `from` (the anchor `a` in `(a)-[e WHERE
                    // a.k = …]->{…}`) maps to a dedicated mini-slot (3) that
                    // `rep_pred_ok` fills with the path source. Any other is read
                    // before the walk (see `walk_condition`).
                    // The landing node's name is not bound yet: it is another's or none.
                    let mut outer = scope.clone();
                    outer.retain(|_, sl| *sl < node_slot);
                    for (name, &sl) in &outer {
                        if sl == from {
                            mini.insert(name.clone(), 3);
                        }
                    }
                    for (k, value) in rel.prop_ranges {
                        let value = self
                            .walk_condition(&mini, 4, &outer, |p| p.parse_captured_where(value))?;
                        pred = and(pred, prop_eq(1, k, value));
                    }
                    if let Some(r) = rel.where_range {
                        let w =
                            self.walk_condition(&mini, 4, &outer, |p| p.parse_captured_pred(r))?;
                        pred = and(pred, w);
                    }
                }
                // A relationship variable on the var-length hop binds to the LIST of
                // the path's edges (the edge trail) — exactly the group-edge-var of the
                // equivalent subpath-group spelling `((x)-[r:R]->(m)){n,m}`. A single
                // flat hop is a k=1 group, so bind `r` at a new slot as `EdgeAt(0)` and
                // register it as a group-edge slot (so `r[i]`/`r[i].w`/`size(r)` resolve).
                // Equivalent spellings must produce the same plan — see CLAUDE.md.
                let mut group_binds: Vec<(crate::ir::GroupPos, usize)> = Vec::new();
                if let Some(ev) = &rel.var {
                    let edge_slot = *slots;
                    *slots += 1;
                    repeat_edge = bind_or_repeat(scope, ev, edge_slot);
                    self.group_edge_slots.insert(edge_slot);
                    group_binds.push((crate::ir::GroupPos::EdgeAt(0), edge_slot));
                }
                let mode = self.path_mode;
                plan = self.walk_over(plan, node_slot, *slots - node_slot, |input| {
                    Plan::RepeatGroup {
                        input: Box::new(input),
                        from,
                        dir: rel.dir,
                        edge_label: rel.etypes,
                        min,
                        max,
                        mode,
                        endpoint_slot: node_slot,
                        group_binds,
                        k: 1,
                        path_need: crate::ir::PathNeed::Full,
                        per_rep_pred: pred.map(Box::new),
                    }
                })?;
            } else {
                // The leading path mode (default TRAIL) selects the reuse semantics.
                plan = plan.var_length(from, rel.dir, &rel.etypes, min, max, self.path_mode);
            }
            from = node_slot;
            if let Some((here, before)) = repeat_eq {
                plan = plan.filter(same_element(here, before));
            }
        } else if bind {
            let edge_slot = *slots;
            if let Some(rv) = &rel.var {
                repeat_edge = bind_or_repeat(scope, rv, edge_slot);
            }
            let node_slot = *slots + 1;
            if let Some(f) = &mut self.fixed_mode {
                f.edges.push(edge_slot);
                f.nodes.push(node_slot);
            }
            // A landing variable already in scope is a repeated pattern variable
            // (a self-loop `(u)-[r]->(u)`) — an equality join, not a rebind.
            let repeat_eq = v2.and_then(|v| bind_or_repeat(scope, &v, node_slot));
            *slots += 2;
            plan = plan.expand_edge(from, rel.dir, &rel.etypes);
            // Inline edge props are a match filter on the bound edge.
            for (k, val) in rel.props {
                plan = plan.filter(Expr::Compare {
                    op: CompareOp::Eq,
                    left: Box::new(Expr::Prop {
                        slot: edge_slot,
                        key: k,
                    }),
                    right: Box::new(Expr::Lit(val)),
                });
            }
            // Inline edge `WHERE` — an arbitrary predicate on the bound edge
            // (and any variable bound so far), applied with both the edge and
            // the landing node in scope.
            if let Some(le) = &rel.label_expr {
                plan = plan.filter(lower_label_expr(le, edge_slot));
            }
            plan = self.apply_prop_exprs(plan, edge_slot, rel.prop_ranges, scope, *slots)?;
            if let Some(r) = rel.where_range {
                plan = self.apply_inline_where(plan, r, scope, *slots)?;
            }
            from = node_slot;
            if let Some((here, before)) = repeat_eq {
                plan = plan.filter(same_element(here, before));
            }
        } else {
            let node_slot = *slots;
            if let Some(f) = &mut self.fixed_mode {
                f.nodes.push(node_slot);
            }
            let repeat_eq = v2.and_then(|v| bind_or_repeat(scope, &v, node_slot));
            *slots += 1;
            plan = plan.expand(from, rel.dir, &rel.etypes);
            from = node_slot;
            if let Some((here, before)) = repeat_eq {
                plan = plan.filter(same_element(here, before));
            }
        }
        if let Some((here, before)) = repeat_edge {
            plan = plan.filter(same_element(here, before));
        }
        // The landing node's LABEL constrains it (as the TS engine does) — a filter on the
        // node's label set, since a landing node has no seed `Scan`.
        if let Some(pred) = landing_label_filter(v2_label, v2_le, from) {
            plan = plan.filter(pred);
        }
        // Inline props on the landing node filter it, exactly as a WHERE would.
        // (`from` is now that node's slot in every branch above.)
        plan = node_prop_filters(plan, from, v2_props);
        // A correlated inline-property expression `(b {n: a.n})` — lowered to the
        // filter `b.n = a.n`, the exact equivalent of `(b WHERE b.n = a.n)`, with
        // every outer binding in scope.
        plan = self.apply_prop_exprs(plan, from, v2_prop_exprs, scope, *slots)?;
        // Inline `WHERE` on the landing node — an arbitrary predicate, applied
        // with the node (and everything bound so far) in scope.
        if let Some(r) = v2_where {
            plan = self.apply_inline_where(plan, r, scope, *slots)?;
        }
        Ok((plan, from))
    }
    /// True when the cursor is at a parenthesized subpath group `((…)…`: a `(`
    /// immediately followed by another `(` (a node pattern always opens with a single
    /// `(`, so `((` can only be a group).
    fn is_subpath_group_start(&self) -> bool {
        matches!(self.peek(), Some(Tok::LParen))
            && matches!(self.toks.get(self.pos + 1), Some(Tok::LParen))
    }

    /// At a subpath-group start (`self.pos` on the outer `(`), is the group NESTED —
    /// i.e. does an INNER quantifier (`{n…}` / `*` / `+`) appear inside it, before the
    /// outer `)`? A `{` counts only when followed by a digit (a quantifier, not a
    /// node/edge property map) and outside `[...]` edge brackets. Nested groups route
    /// to `parse_nested_group`; flat groups stay on `parse_subpath_group`.
    fn subpath_group_is_nested(&self) -> bool {
        let mut pdepth = 0i32;
        let mut bdepth = 0i32;
        let mut i = self.pos;
        let mut started = false;
        while let Some(t) = self.toks.get(i) {
            match t {
                Tok::LParen => {
                    pdepth += 1;
                    started = true;
                }
                Tok::RParen => {
                    pdepth -= 1;
                    if started && pdepth == 0 {
                        return false; // outer group closed with no inner quantifier
                    }
                }
                Tok::LBracket => bdepth += 1,
                Tok::RBracket => bdepth -= 1,
                Tok::Star | Tok::Plus if pdepth >= 1 && bdepth == 0 => return true,
                Tok::LBrace
                    if pdepth >= 1
                        && bdepth == 0
                        && matches!(self.toks.get(i + 1), Some(Tok::Num(_))) =>
                {
                    return true
                }
                _ => {}
            }
            i += 1;
        }
        false
    }

    /// At a subpath-group start (`self.pos` on the group's outer `(`), does a
    /// quantifier (`{n,m}` / `*` / `+`) follow the group's matching `)`? A quantified
    /// group is a repeated hop (lowers to var_length); an unquantified one is just a
    /// scoping paren around a sub-pattern. Scans balanced parens to the group close.
    fn subpath_group_is_quantified(&self) -> bool {
        let mut depth = 0usize;
        let mut i = self.pos;
        while let Some(t) = self.toks.get(i) {
            match t {
                Tok::LParen => depth += 1,
                Tok::RParen => {
                    depth -= 1;
                    if depth == 0 {
                        return matches!(
                            self.toks.get(i + 1),
                            Some(Tok::LBrace | Tok::Star | Tok::Plus)
                        );
                    }
                }
                _ => {}
            }
            i += 1;
        }
        false
    }

    /// Parse a subpath group `((x)-[e1:R]->(m)…-[ek:R]->(y)){n,m}` — one or more hops
    /// per repetition unit (all hops must share direction and edge type). Returns the
    /// unit's shape and its inner variable NAMES per position (each, when named,
    /// becomes a GROUP variable — a list across repetitions; see `Plan::RepeatGroup`).
    /// Inner-node labels/properties and a bound edge's props stay rejected; a per-rep
    /// `WHERE` is single-hop only (multi-hop needs both edges bound per rep).
    fn parse_subpath_group(
        &mut self,
        outer: &HashMap<String, usize>,
        from: usize,
    ) -> Result<SubpathGroup, String> {
        self.expect(&Tok::LParen)?; // the group's own opening paren
        let bad_inner =
            |n: &PlainNode| n.1.is_some() || n.4.is_some() || !n.2.is_empty() || n.3.is_some();
        let first = self.node_plain()?;
        if bad_inner(&first) {
            return Err(
                "E_NOT_IMPLEMENTED: a label/property/WHERE on a subpath-group inner node is not supported yet".into(),
            );
        }
        let mut node_vars: Vec<Option<String>> = vec![first.0.clone()];
        let mut edge_vars: Vec<Option<String>> = Vec::new();
        let mut dir: Option<Dir> = None;
        let mut etypes: Option<Vec<String>> = None;
        // One or more hops, each `-[e:R]->(n)`; all hops must agree on direction and
        // edge type (a mixed-type/-direction unit is not supported).
        // A PER-HOP edge predicate (`-[e:R WHERE e.w > 2]->` or an inline `-[:R {w: 9}]->`)
        // on hop `p`, built over mini-scope slot `2p + 1` — the slot `rep_pred_ok` puts that
        // hop's edge in. These are ANDed with each other and with the group's own per-rep
        // `WHERE` below, so the group needs no new evaluation machinery: a per-hop predicate
        // IS a per-repetition conjunct that happens to read one edge (audit item 248).
        //
        // They were refused outright until then, while the NESTED parser supported them via
        // `edge_pred_from_rel` and `nested.rs`' `do_hop` already evaluated them — so the only
        // thing missing was this lowering, and the TS engine answered queries native refused.
        //
        // Lowered only when the whole repetition is known: the condition may read any of its nodes (item 3779).
        let mut conditioned: Vec<(usize, Rel)> = Vec::new();
        loop {
            let rel = self.rel(false)?;
            match dir {
                None => dir = Some(rel.dir),
                Some(d) if d == rel.dir => {}
                _ => {
                    return Err("a subpath group with mixed hop directions is not supported".into())
                }
            }
            match &etypes {
                None => etypes = Some(rel.etypes.clone()),
                Some(e) if *e == rel.etypes => {}
                _ => {
                    return Err("a subpath group with mixed hop edge types is not supported".into())
                }
            }
            edge_vars.push(rel.var.clone());
            let named = rel.var.is_some();
            if rel.has_condition() {
                conditioned.push((2 * edge_vars.len() - 1, rel));
            }
            // An INNER quantifier — `( ()-[:R]->{a,b}() ){c,d}` (a var-length inside
            // the group). Two supported shapes:
            //  - FIXED `{m,m}` (anonymous edge): each rep is exactly `m` hops, so it is
            //    a `k = m` unit — the source and target may be named group variables;
            //    the `m-1` intermediates are anonymous.
            //  - VARIABLE `{a,b}` but ANONYMOUS endpoints: an endpoint-only nested
            //    group, desugared to a var-length by the caller (single outer rep only).
            if let Some((imin, imax)) = self.opt_quantifier()? {
                let n = self.node_plain()?;
                if bad_inner(&n) {
                    return Err(
                        "a label/property/WHERE on a subpath-group inner node is not \
                                supported yet"
                            .into(),
                    );
                }
                // Both shapes below return EARLY, past the point where `conditioned` is folded
                // into the per-rep predicate — and the `{m,m}` one rewrites `edge_vars` so a
                // single parsed edge var stands for all `m` hops, which makes "which slot does
                // this predicate address" ambiguous rather than merely unimplemented. Refuse
                // loudly instead of dropping it silently, which is what returning here would
                // do (audit item 248).
                if !conditioned.is_empty() {
                    return Err(
                        "E_NOT_IMPLEMENTED: an edge property / per-hop WHERE on a QUANTIFIED \
                         subpath-group body is not supported yet"
                            .into(),
                    );
                }
                if node_vars.len() != 1 || named {
                    return Err("E_NOT_IMPLEMENTED: a quantified subpath-group body with a bound inner edge \
                                or a preceding hop is not supported yet"
                        .into());
                }
                if imin == imax && imin >= 1 {
                    // `k = m` unit: source at position 0, target at position m, the
                    // intermediates anonymous. The single parsed (anonymous) edge var
                    // stands for all `m` hops.
                    let k = imin;
                    edge_vars = vec![None; k as usize];
                    node_vars = vec![first.0.clone()];
                    for _ in 1..k {
                        node_vars.push(None);
                    }
                    node_vars.push(n.0.clone());
                    self.expect(&Tok::RParen)?;
                    let (min, max) = self
                        .opt_quantifier()?
                        .ok_or("a subpath group requires a `{n,m}` / `*` / `+` quantifier")?;
                    return Ok(SubpathGroup {
                        dir: dir.expect("at least one hop"),
                        etypes: etypes.expect("at least one hop"),
                        min,
                        max,
                        k,
                        node_vars,
                        edge_vars,
                        per_rep_pred: None,
                        inner_quant: None,
                    });
                }
                if first.0.is_some() || n.0.is_some() {
                    return Err(
                        "E_NOT_IMPLEMENTED: a variable-length subpath-group body with bound inner \
                                variables is not supported yet"
                            .into(),
                    );
                }
                node_vars.push(n.0.clone());
                self.expect(&Tok::RParen)?;
                let (min, max) = self
                    .opt_quantifier()?
                    .ok_or("a subpath group requires a `{n,m}` / `*` / `+` quantifier")?;
                return Ok(SubpathGroup {
                    dir: dir.expect("at least one hop"),
                    etypes: etypes.expect("at least one hop"),
                    min,
                    max,
                    k: 1,
                    node_vars,
                    edge_vars,
                    per_rep_pred: None,
                    inner_quant: Some((imin, imax)),
                });
            }
            let n = self.node_plain()?;
            if bad_inner(&n) {
                return Err(
                    "E_NOT_IMPLEMENTED: a label/property/WHERE on a subpath-group inner node is not supported yet"
                        .into(),
                );
            }
            node_vars.push(n.0.clone());
            if !starts_rel(self.peek()) {
                break;
            }
        }
        let k = edge_vars.len() as u32;
        // A PER-REPETITION `WHERE`, evaluated at each rep boundary over the rep's
        // SCALAR variables — node at unit position `p` (0..=k) at mini-scope slot
        // `2p`, edge at position `p` (0..k) at slot `2p+1`. So a single hop is
        // x=0/e=1/y=2; a two-hop unit is x=0/e1=1/m=2/e2=3/y=4. Independent of the
        // group list bindings.
        let named = |vars: &[Option<String>], first: usize| {
            vars.iter()
                .enumerate()
                .filter_map(|(p, v)| Some((v.clone()?, 2 * p + first)))
                .collect::<Vec<_>>()
        };
        // The slot after the repetition's own is the node the whole walk starts from (see `rep_pred_ok`).
        let source = 2 * k as usize + 1;
        let mini: HashMap<String, usize> = outer
            .iter()
            .filter(|(_, &slot)| slot == from)
            .map(|(name, _)| (name.clone(), source))
            .chain(named(&node_vars, 0))
            .chain(named(&edge_vars, 1))
            .collect();
        let width = source + 1;
        let mut hop_preds: Vec<Expr> = Vec::new();
        for (slot, rel) in &conditioned {
            hop_preds.extend(self.edge_pred_in(rel, *slot, &mini, width, outer)?);
        }
        let per_rep_pred = if self.eat_kw("WHERE") {
            Some(self.walk_condition(&mini, width, outer, Self::bool_pred)?)
        } else {
            None
        };
        // The per-hop predicates join the per-rep one. Order is `hop1 AND … AND hopk AND
        // <WHERE>`: `And` is not short-circuiting here (both engines evaluate to a value and
        // combine), so the order is not answer-load-bearing, but it is fixed so the rendered
        // plan is stable.
        let per_rep_pred = hop_preds
            .into_iter()
            .chain(per_rep_pred)
            .reduce(|a, b| Expr::And(Box::new(a), Box::new(b)));
        self.expect(&Tok::RParen)?; // close the group
        let (min, max) = self
            .opt_quantifier()?
            .ok_or("a subpath group requires a `{n,m}` / `*` / `+` quantifier")?;
        Ok(SubpathGroup {
            dir: dir.expect("at least one hop"),
            etypes: etypes.expect("at least one hop"),
            min,
            max,
            k,
            node_vars,
            edge_vars,
            per_rep_pred,
            inner_quant: None,
        })
    }

    /// Parse a NESTED subpath group — the two-level shapes the flat parser rejects:
    ///   family 3: `( ((x)-[e:R]->(y)){a,b} ){c,d} (t)` — a group inside a group;
    ///             x/e/y bind as LIST-OF-LISTS (depth 2).
    ///   family 4: `( (x)-[e:R]->{lo,hi}(y) ){c,d} (t)` — a quantified inner hop;
    ///             x/y bind once per OUTER rep (depth 1), e is a list-of-lists (depth 2).
    /// Builds a `Plan::NestedGroup` over a `GUnit` and binds each named inner variable
    /// as a group list at its nesting depth. Returns the extended plan and the new
    /// `from` (the endpoint slot). `self.pos` is on the outer `(`.
    /// Build a nested inner hop's PER-HOP edge predicate from its inline props
    /// (`{k:v}` → `e.k = v`) and inline `WHERE` — both over the edge at mini-scope
    /// slot 0 (the shape `edge_pred_ok` evaluates). `None` when the hop is unfiltered.
    fn edge_pred_from_rel(
        &mut self,
        rel: &Rel,
        outer: &HashMap<String, usize>,
    ) -> Result<Option<Expr>, String> {
        let own = rel.var.iter().map(|ev| (ev.clone(), 0)).collect();
        self.edge_pred_in(rel, 0, &own, 1, outer)
    }

    /// As [`Self::edge_pred_from_rel`], over the edge at mini-scope slot `slot`, where the condition may read every
    /// name in `scope`.
    ///
    /// A nested inner hop evaluates its predicate alone, so slot 0 is the edge. A SUBPATH
    /// GROUP evaluates all of a repetition's conjuncts together in `rep_pred_ok`'s mini-batch,
    /// where node position `p` is at `2p` and edge position `p` at `2p + 1` — so hop `p`'s
    /// predicate is just a per-repetition conjunct at `2p + 1`, and the group needs no new
    /// evaluation machinery at all (audit item 248).
    fn edge_pred_in(
        &mut self,
        rel: &Rel,
        slot: usize,
        scope: &HashMap<String, usize>,
        slots: usize,
        outer: &HashMap<String, usize>,
    ) -> Result<Option<Expr>, String> {
        let and = |p: Option<Expr>, c: Expr| {
            Some(match p {
                None => c,
                Some(prev) => Expr::And(Box::new(prev), Box::new(c)),
            })
        };
        let mut pred: Option<Expr> = None;
        for (k, val) in &rel.props {
            pred = and(
                pred,
                Expr::Compare {
                    op: CompareOp::Eq,
                    left: Box::new(Expr::Prop {
                        slot,
                        key: k.clone(),
                    }),
                    right: Box::new(Expr::Lit(val.clone())),
                },
            );
        }
        if let Some(le) = &rel.label_expr {
            pred = and(pred, lower_label_expr(le, slot));
        }
        for (k, value) in &rel.prop_ranges {
            let value =
                self.walk_condition(scope, slots, outer, |p| p.parse_captured_where(*value))?;
            pred = and(pred, prop_eq(slot, k.clone(), value));
        }
        if let Some(r) = rel.where_range {
            let w = self.walk_condition(scope, slots, outer, |p| p.parse_captured_pred(r))?;
            pred = and(pred, w);
        }
        Ok(pred)
    }

    fn parse_nested_group(
        &mut self,
        plan: Plan,
        scope: &mut HashMap<String, usize>,
        slots: &mut usize,
        from: usize,
    ) -> Result<(Plan, usize), String> {
        use crate::ir::{GElem, GUnit};
        // What a condition of the group may read beside the group's own variables.
        let outer = scope.clone();
        // A parsed body element before slot assignment (variable NAMES, not slots).
        enum Seg {
            Hop {
                edge: Option<String>,
                target: Option<String>,
                dir: Dir,
                etypes: Vec<String>,
                epred: Option<Expr>,
            },
            Sub {
                inner: Vec<Seg>,
                start: Option<String>,
                min: u32,
                max: u32,
                target: Option<String>,
                /// The INNER unit's own per-repetition `WHERE`, captured here and lowered
                /// once the inner positions are known — `( (x)-[e]->(y) WHERE x.n <> 1 )
                /// {1,2}`. A parse error before audit item 252.
                where_range: Option<(usize, usize)>,
            },
        }
        let bad_inner =
            |n: &PlainNode| n.1.is_some() || n.4.is_some() || !n.2.is_empty() || n.3.is_some();
        let noinner = "a label/property/WHERE on a nested subpath-group inner node is not \
                       supported yet";
        self.expect(&Tok::LParen)?; // outer group `(`
                                    // family 3 iff the body is itself a group (`( (( …`).
        let family3 = matches!(self.peek(), Some(Tok::LParen))
            && matches!(self.toks.get(self.pos + 1), Some(Tok::LParen));

        // Parse the outer body into (outer-start var, element sequence). Family 3 is a
        // single inner GROUP `((…)…){a,b}` → one Sub; the general form is a hop
        // sequence `<node> (<rel> [quant] <node>)+` where a quantified hop is a Sub.
        let (outer_start, segs): (Option<String>, Vec<Seg>) = if family3 {
            self.expect(&Tok::LParen)?; // inner group `(`
            let x = self.node_plain()?;
            if bad_inner(&x) {
                return Err(noinner.into());
            }
            let mut inner: Vec<Seg> = Vec::new();
            loop {
                let rel = self.rel(false)?;
                let n = self.node_plain()?;
                if bad_inner(&n) {
                    return Err(noinner.into());
                }
                let epred = self.edge_pred_from_rel(&rel, &outer)?;
                inner.push(Seg::Hop {
                    edge: rel.var,
                    target: n.0,
                    dir: rel.dir,
                    etypes: rel.etypes,
                    epred,
                });
                if !starts_rel(self.peek()) {
                    break;
                }
            }
            // The INNER unit's own per-rep `WHERE`, between its body and its `)`. Captured
            // rather than parsed here, because its mini-scope depends on the inner positions
            // which are only assigned at lowering (audit item 252).
            let inner_where = if self.eat_kw("WHERE") {
                Some(self.capture_inline_where())
            } else {
                None
            };
            self.expect(&Tok::RParen)?; // inner group `)`
            let (imin, imax) = self
                .opt_quantifier()?
                .ok_or("the inner group of a nested subpath needs a quantifier")?;
            (
                None,
                vec![Seg::Sub {
                    inner,
                    start: x.0,
                    min: imin,
                    max: imax,
                    target: None,
                    where_range: inner_where,
                }],
            )
        } else {
            let start = self.node_plain()?;
            if bad_inner(&start) {
                return Err(noinner.into());
            }
            let mut segs: Vec<Seg> = Vec::new();
            loop {
                let rel = self.rel(false)?;
                let epred = self.edge_pred_from_rel(&rel, &outer)?;
                if let Some((imin, imax)) = self.opt_quantifier()? {
                    // A quantified hop `-[e]->{lo,hi}` — a Sub with a bare single-hop inner.
                    let n = self.node_plain()?;
                    if bad_inner(&n) {
                        return Err(noinner.into());
                    }
                    segs.push(Seg::Sub {
                        inner: vec![Seg::Hop {
                            edge: rel.var,
                            target: None,
                            dir: rel.dir,
                            etypes: rel.etypes,
                            epred,
                        }],
                        start: None,
                        min: imin,
                        max: imax,
                        target: n.0,
                        // A quantified HOP `-[e]->{lo,hi}` has no body to put a `WHERE`
                        // after; its edge predicate is `epred`, already on the hop.
                        where_range: None,
                    });
                } else {
                    let n = self.node_plain()?;
                    if bad_inner(&n) {
                        return Err(noinner.into());
                    }
                    segs.push(Seg::Hop {
                        edge: rel.var,
                        target: n.0,
                        dir: rel.dir,
                        etypes: rel.etypes,
                        epred,
                    });
                }
                if !starts_rel(self.peek()) {
                    break;
                }
            }
            (start.0, segs)
        };

        // An optional PER-REP `WHERE` (after the body, before the outer `)`), then the
        // outer `)` and the outer quantifier.
        let perrep_range = if self.eat_kw("WHERE") {
            Some(self.capture_inline_where())
        } else {
            None
        };
        self.expect(&Tok::RParen)?; // outer group `)`
        let (omin, omax) = self
            .opt_quantifier()?
            .ok_or("a nested subpath group needs an outer quantifier")?;

        // The endpoint `(t)` (optional). The executor's output columns are `[input…,
        // endpoint, binds…]`, so the endpoint slot comes FIRST, then one bind slot per
        // named group variable.
        let (tvar, t_label, t_props, t_where, t_le) = if matches!(self.peek(), Some(Tok::LParen)) {
            self.node_plain()?
        } else {
            (None, None, Vec::new(), None, None)
        };
        let node_slot = *slots;
        *slots += 1;
        let repeat = tvar.and_then(|v| bind_or_repeat(scope, &v, node_slot));

        // Assign a slot to each NAMED group variable (endpoint-first already done). A
        // variable's list-nesting depth = its enclosing quantifiers: 1 for an
        // outer-level variable, 2 for one inside a Sub. `assign` records the slot into
        // `scope`, the node/edge sets, `group_var_depth`, and `bind_slots` (ascending).
        let mut bind_slots: Vec<usize> = Vec::new();
        let mut assign =
            |this: &mut Self, name: &Option<String>, is_edge: bool, depth: u8| -> Option<usize> {
                let n = name.clone()?;
                let s = *slots;
                *slots += 1;
                scope.insert(n, s);
                if is_edge {
                    this.group_edge_slots.insert(s);
                } else {
                    this.group_node_slots.insert(s);
                }
                this.group_var_depth.insert(s, depth);
                bind_slots.push(s);
                Some(s)
            };
        let outer_start_slot = assign(self, &outer_start, false, 1);

        // Build the GUnit from the skeleton, assigning slots as we go.
        let mut elems: Vec<GElem> = Vec::with_capacity(segs.len());
        for seg in &segs {
            match seg {
                Seg::Hop {
                    edge,
                    target,
                    dir,
                    etypes,
                    epred,
                } => {
                    let eslot = assign(self, edge, true, 1);
                    let tslot = assign(self, target, false, 1);
                    elems.push(GElem::Hop {
                        dir: *dir,
                        etypes: etypes.clone(),
                        edge_slot: eslot,
                        target_slot: tslot,
                        edge_pred: epred.clone().map(Box::new),
                    });
                }
                Seg::Sub {
                    inner,
                    start,
                    min,
                    max,
                    target,
                    where_range,
                } => {
                    let sub_start = assign(self, start, false, 2);
                    let mut inner_elems: Vec<GElem> = Vec::with_capacity(inner.len());
                    for h in inner {
                        let Seg::Hop {
                            edge,
                            target,
                            dir,
                            etypes,
                            epred,
                        } = h
                        else {
                            unreachable!("a Sub's inner is flat (hops only)")
                        };
                        let eslot = assign(self, edge, true, 2);
                        let tslot = assign(self, target, false, 2);
                        inner_elems.push(GElem::Hop {
                            dir: *dir,
                            etypes: etypes.clone(),
                            edge_slot: eslot,
                            target_slot: tslot,
                            edge_pred: epred.clone().map(Box::new),
                        });
                    }
                    let sub_target = assign(self, target, false, 1);
                    // The INNER unit's per-rep `WHERE`, over ITS repetition's mini-scope:
                    // node position `p` at slot `2p`, edge position `p` at `2p + 1` — the
                    // shape `rep_ok`/`rep_pred_ok` build, one nesting level down.
                    let inner_per_rep = match where_range {
                        None => None,
                        Some(r) => {
                            let mut mini: HashMap<String, usize> = HashMap::new();
                            if let Some(n) = start.as_ref() {
                                mini.insert(n.clone(), 0);
                            }
                            for (p, h) in inner.iter().enumerate() {
                                let Seg::Hop { edge, target, .. } = h else {
                                    unreachable!("a Sub's inner is flat (hops only)")
                                };
                                if let Some(n) = edge.as_ref() {
                                    mini.insert(n.clone(), 2 * p + 1);
                                }
                                if let Some(n) = target.as_ref() {
                                    mini.insert(n.clone(), 2 * p + 2);
                                }
                            }
                            let width = 2 * inner.len() + 1;
                            let pred = self.walk_condition(&mini, width, &outer, |p| {
                                p.parse_captured_pred(*r)
                            })?;
                            Some(Box::new(pred))
                        }
                    };
                    elems.push(GElem::Sub {
                        unit: Box::new(GUnit {
                            start_slot: sub_start,
                            elems: inner_elems,
                            per_rep: inner_per_rep,
                        }),
                        min: *min,
                        max: *max,
                        target_slot: sub_target,
                    });
                }
            }
        }
        let unit = GUnit {
            start_slot: outer_start_slot,
            elems,
            // The OUTERMOST unit's per-rep `WHERE` rides on `Plan::NestedGroup` instead,
            // because the driver evaluates it where it already knows the outer rep boundary.
            per_rep: None,
        };

        // The PER-REP `WHERE` sees each variable ONE nesting level shallower (the
        // per-rep view). Parse it with the group depths temporarily decremented.
        let per_rep_pred = if let Some(r) = perrep_range {
            let saved: Vec<(usize, u8)> = bind_slots
                .iter()
                .map(|&s| (s, self.group_var_depth[&s]))
                .collect();
            for &s in &bind_slots {
                let d = self.group_var_depth[&s];
                self.group_var_depth.insert(s, d.saturating_sub(1));
            }
            let mini = scope
                .iter()
                .filter(|(_, s)| bind_slots.contains(s))
                .map(|(name, &s)| (name.clone(), s))
                .collect();
            let pred = self.walk_condition(&mini, *slots, &outer, |p| p.parse_captured_pred(r))?;
            for (s, d) in saved {
                self.group_var_depth.insert(s, d);
            }
            Some(pred)
        } else {
            None
        };

        let mode = self.path_mode;
        let mut plan = self.walk_over(plan, node_slot, *slots - node_slot, |input| {
            Plan::NestedGroup {
                input: Box::new(input),
                from,
                unit,
                min: omin,
                max: omax,
                mode,
                endpoint_slot: node_slot,
                bind_slots,
                path_need: crate::ir::PathNeed::Full,
                per_rep_pred: per_rep_pred.map(Box::new),
            }
        })?;
        if let Some((a, b)) = repeat {
            plan = plan.filter(same_element(a, b));
        }
        if let Some(pred) = landing_label_filter(t_label, t_le, node_slot) {
            plan = plan.filter(pred);
        }
        plan = node_prop_filters(plan, node_slot, t_props);
        if let Some(r) = t_where {
            plan = self.apply_inline_where(plan, r, scope, *slots)?;
        }
        Ok((plan, node_slot))
    }

    /// The error for a bare `OPTIONAL` that is not followed by `MATCH`.
    ///
    /// ISO allows `OPTIONAL` over a match BLOCK as well as a single match statement:
    ///
    /// ```text
    /// <optional operand> ::= <simple match statement>
    ///                      | <left brace> <match statement block> <right brace>
    ///                      | <left paren> <match statement block> <right paren>
    /// ```
    ///
    /// Only the single-statement form is implemented. Saying "expected MATCH" for the
    /// block forms is actively wrong — `{` IS what the grammar expects there, so the
    /// message accused the user of a typo they had not made.
    ///
    /// `E_NOT_IMPLEMENTED` rather than `E_SYNTAX`, because the query is well-formed;
    /// and rather than `E_UNSUPPORTED`, because the vocabulary distinguishes them:
    /// `E_UNSUPPORTED` is "a feature that isn't supported", `E_NOT_IMPLEMENTED` is
    /// "recognized but not yet implemented". This is the latter — valid ISO the engine
    /// intends to accept, just unbuilt. The difference is what a reader should do with
    /// it: work around it forever, or wait for it.
    ///
    /// The distinction is not cosmetic. `OPTIONAL { MATCH a MATCH b }` is ONE
    /// left-outer over the joint pattern, which two consecutive `OPTIONAL MATCH`es do
    /// not express — those are two independent left-outers.
    fn optional_not_match_err(&self) -> String {
        if matches!(self.peek(), Some(Tok::LBrace) | Some(Tok::LParen)) {
            "E_NOT_IMPLEMENTED: OPTIONAL over a braced or parenthesized match block \
             is valid ISO GQL but is not implemented yet; use a single \
             `OPTIONAL MATCH …` statement (note that two consecutive OPTIONAL MATCHes \
             are two independent left-outers, not one over the joint pattern)"
                .to_string()
        } else {
            "expected MATCH after OPTIONAL".to_string()
        }
    }

    /// `OPTIONAL MATCH`, `OPTIONAL` consumed. One hop from a bound node, or one node on its own, is a step of the plan;
    /// any other pattern is matched as a body per outer row.
    fn optional_match(&mut self, plan: Plan) -> Result<Plan, String> {
        if !self.eat_kw("MATCH") {
            return Err(self.optional_not_match_err());
        }
        let plan = self.settle_path(plan);
        match self.attempt(Self::optional_step) {
            Ok(step) => Ok(step.over(plan)),
            Err(_) => self.optional_match_general(plan),
        }
    }

    /// The `OPTIONAL MATCH`es that are one step of the plan. Refuses every other.
    fn optional_step(&mut self) -> Result<OptionalStep, String> {
        // Parse the leading node MANUALLY so its inline props may be EXPRESSIONS
        // (`{name: name}` correlates on a bound variable) — `node()` only takes
        // literal props. A FRESH variable with a label and NO following relationship is
        // a left-outer correlated SCAN (`Plan::OptionalScan`, the FOR-driven form); a
        // BOUND variable followed by a hop is the left-outer expand below.
        self.expect(&Tok::LParen)?;
        let var = if self.at_var() {
            Some(self.var("a variable")?)
        } else {
            None
        };
        let label = if self.eat(&Tok::Colon) {
            Some(self.name("a label name")?)
        } else {
            None
        };
        let mut filters: Vec<(String, Expr)> = Vec::new();
        if matches!(self.peek(), Some(Tok::LBrace)) {
            self.expect(&Tok::LBrace)?;
            if !self.eat(&Tok::RBrace) {
                loop {
                    let key = self.member_name()?;
                    self.expect(&Tok::Colon)?;
                    filters.push((key, self.expr()?));
                    if !self.eat(&Tok::Comma) {
                        break;
                    }
                }
                self.expect(&Tok::RBrace)?;
            }
        }
        self.expect(&Tok::RParen)?;
        let general = || "not one step".to_string();
        let bound = var.as_ref().and_then(|v| self.scope.get(v)).copied();
        if !starts_rel(self.peek()) {
            if bound.is_some()
                || matches!(self.peek(), Some(Tok::Comma | Tok::LParen))
                || self.peek_kw("WHERE")
            {
                return Err(general());
            }
            let node_slot = self.slots;
            if let Some(v) = var {
                self.scope.insert(v, node_slot);
            }
            self.slots += 1;
            return Ok(OptionalStep::Scan {
                label,
                filters,
                node_slot,
            });
        }

        let Some(from) = bound else {
            return Err(general());
        };
        if label.is_some() || !filters.is_empty() {
            return Err(general());
        }
        let rel = self.rel(false)?;
        let conditioned =
            !rel.props.is_empty() || !rel.prop_ranges.is_empty() || rel.where_range.is_some();
        let (v2, lbl2, v2_props, v2_where, v2_le) = self.node_plain()?;
        let rebinds = |v: &Option<String>| v.as_ref().is_some_and(|v| self.scope.contains_key(v));
        if conditioned
            || rel.label_expr.is_some()
            || rebinds(&v2)
            || rebinds(&rel.var)
            || starts_rel(self.peek())
            || matches!(self.peek(), Some(Tok::Comma | Tok::LParen))
        {
            return Err(general());
        }
        // A bound edge variable binds the edge at `slots` and the landing node at
        // `slots+1` (matching a plain bound-edge hop); otherwise just the node.
        let bind_edge = rel.var.is_some();
        if bind_edge {
            let edge_slot = self.slots;
            if let Some(rv) = &rel.var {
                self.scope.insert(rv.clone(), edge_slot);
            }
            self.slots += 1;
        }
        let node_slot = self.slots;
        if let Some(nv) = v2 {
            self.scope.insert(nv, node_slot);
        }
        self.slots += 1;
        // Inline props / an inline `WHERE` on the LANDING node (ISO element-pattern
        // predicate) become a LANDING PREDICATE applied inside the optional expand: a
        // source whose neighbours all fail it null-fills (a plain filter would wrongly
        // drop it). Props are `k = v` equalities; the WHERE resolves against the scope now
        // holding the landing var at `node_slot`. A trailing `WHERE` inside OPTIONAL MATCH
        // is still deferred (it filters the whole optional row, not the landing).
        let mut landing_pred: Option<Expr> = None;
        let and = |acc: Option<Expr>, e: Expr| {
            Some(match acc {
                None => e,
                Some(p) => Expr::And(Box::new(p), Box::new(e)),
            })
        };
        // The LANDING LABEL is an element-pattern predicate like the others, and it was being
        // DISCARDED — `node_plain`'s label and label-expression were bound to `_lbl2`/`_v2_le`
        // and never used, so `OPTIONAL MATCH (u)-[:T]->(x:Q)` matched every neighbour and
        // returned rows whose `x` is not a `:Q` at all. The TS engine filters them; this
        // engine did not (item 508). Written first because that is where it appears.
        if let Some(e) = landing_label_filter(lbl2, v2_le, node_slot) {
            landing_pred = and(landing_pred, e);
        }
        for (k, val) in v2_props {
            landing_pred = and(
                landing_pred,
                Expr::Compare {
                    op: CompareOp::Eq,
                    left: Box::new(Expr::Prop {
                        slot: node_slot,
                        key: k,
                    }),
                    right: Box::new(Expr::Lit(val)),
                },
            );
        }
        if let Some(r) = v2_where {
            landing_pred = and(landing_pred, self.parse_captured_pred(r)?);
        }
        // A trailing `WHERE` on the OPTIONAL MATCH belongs to the optional pattern (ISO nests the
        // `<graph pattern where clause>` inside `<optional operand>`): it decides which candidate
        // matches survive, and an anchor with none NULL-PADS, exactly as an inline landing `WHERE`
        // does. Owner ruling 2026-12-09 (item 3699); this used to raise E_NOT_IMPLEMENTED. The
        // candidate batch carries the source columns, the bound edge and the landing node, so the
        // predicate may read any of them.
        if self.eat_kw("WHERE") {
            landing_pred = and(landing_pred, self.bool_pred()?);
        }
        Ok(OptionalStep::Hop {
            from,
            dir: rel.dir,
            edge_label: rel.etypes,
            bind_edge,
            landing_pred: landing_pred.map(Box::new),
        })
    }

    /// A `WITH` boundary: project/aggregate the working table (exactly as `RETURN`
    /// would), then rebind scope so the carried output columns are a fresh slot
    /// space (`name -> column index`) for the following part. `ORDER BY/SKIP/LIMIT`
    /// ride the projection; a trailing `WHERE` is a post-projection (HAVING)
    /// filter, matching the TS engine's `WITH … WHERE`.
    /// `LET name = expr [, name = expr]*` — the ISO additive-binding clause: ADD the
    /// new bindings to the working table, carrying every existing binding forward
    /// (unlike WITH, which projects only its listed items). Distinct from the `LET …
    /// IN … END` *expression* (parsed in `expr`), which this never reaches: here the
    /// binding value runs to the next clause, with no `IN`/`END`.
    fn let_clause(&mut self, plan: Plan) -> Result<Plan, String> {
        // Bindings are SEQUENTIAL, left-to-right (ISO): a later binding sees the
        // earlier ones in the SAME LET (`LET x = p.age, y = x + 1`). Each parsed
        // binding is pushed onto the inline-`lets` stack so a following reference
        // substitutes it (`y`'s expr becomes `p.age + 1`); the stack is truncated
        // after the loop, since the LET-clause names become COLUMNS, not inline locals.
        let let_base = self.lets.len();
        let mut new_binds: Vec<(String, Expr)> = Vec::new();
        loop {
            let name = self.var("a LET variable")?;
            self.expect(&Tok::Eq)?;
            let e = self.expr()?;
            self.lets.push((name.clone(), e.clone()));
            new_binds.push((name, e));
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        self.lets.truncate(let_base);
        // Pass every existing binding through, in slot order (a HashMap iteration is
        // unordered — the slot index is the stable key), then append the new ones.
        let mut existing: Vec<(usize, String)> =
            self.scope.iter().map(|(n, &s)| (s, n.clone())).collect();
        existing.sort();
        let mut items: Vec<RetItem> = existing
            .iter()
            .map(|(s, n)| RetItem::Key(n.clone(), Expr::Slot(*s)))
            .collect();
        for (n, e) in new_binds {
            items.push(RetItem::Key(n, e));
        }
        let items = carried(items);
        self.move_kinds(&items);
        let (plan, out_names) = apply_items(plan, &items)?;
        let mut scope = HashMap::new();
        for (i, name) in out_names.iter().enumerate() {
            scope.insert(name.clone(), i);
        }
        self.scope = scope;
        self.slots = out_names.len();
        Ok(plan)
    }

    /// `FOR <var> IN <list> [WITH ORDINALITY|OFFSET <ord>]` — ISO list unwind. The
    /// `FOR` keyword is already consumed. Binds `var` (and the optional ordinal) into
    /// scope and appends a `Plan::Unwind`. `WITH ORDINALITY`/`WITH OFFSET` here is
    /// part of the FOR (not the separate WITH clause), so only that spelling is eaten.
    fn for_clause(&mut self, plan: Plan) -> Result<Plan, String> {
        let var = self.var("a variable")?;
        if !self.eat_kw("IN") {
            return Err("expected IN after the FOR variable".into());
        }
        let list = self.expr()?;
        let var_slot = self.slots;
        self.slots += 1;
        self.scope.insert(var, var_slot);
        let ordinal = if self.peek_kw("WITH")
            && matches!(self.toks.get(self.pos + 1), Some(Tok::Ident(s))
                if s.eq_ignore_ascii_case("ORDINALITY") || s.eq_ignore_ascii_case("OFFSET"))
        {
            self.eat_kw("WITH");
            let one_based = self.eat_kw("ORDINALITY");
            if !one_based {
                self.eat_kw("OFFSET");
            }
            let ord_var = self.var("an ORDINALITY/OFFSET variable")?;
            let ord_slot = self.slots;
            self.slots += 1;
            self.scope.insert(ord_var, ord_slot);
            Some((ord_slot, one_based))
        } else {
            None
        };
        Ok(Plan::Unwind {
            input: Box::new(plan),
            list: Box::new(list),
            var_slot,
            ordinal,
        })
    }

    fn with_clause(&mut self, plan: Plan) -> Result<Plan, String> {
        let distinct = self.eat_kw("DISTINCT");
        let items = carried(self.return_items()?);
        let (before, at) = (self.bindings(), self.pos);
        self.enter_outputs(distinct, &items);
        // The scope is the projected columns now, so a key is any expression over them (`WITH n ORDER BY n.age`). One
        // that reads what the projection drops is sorted before it does.
        let sorts = if self.eat_kw("ORDER") {
            if !self.eat_kw("BY") {
                return Err("expected BY after ORDER".into());
            }
            self.standalone_sort_keys().ok()
        } else if self.peek_kw("GROUP") {
            None
        } else {
            Some(Vec::new())
        };
        let mut plan = if let Some(keys) = sorts {
            let mut plan = apply_items(plan, &items)?.0;
            if distinct {
                plan = plan.distinct();
            }
            let (skip, limit) = self.skip_limit()?;
            if !keys.is_empty() || skip.is_some() || limit.is_some() {
                plan = plan.order_page(keys, skip, limit);
            }
            plan
        } else {
            self.restore(before);
            self.pos = at;
            let plan = self.project_and_page(plan, distinct, &items, false)?;
            self.enter_outputs(distinct, &items);
            plan
        };
        if self.eat_kw("WHERE") {
            plan = plan.filter(self.bool_pred()?);
        }
        Ok(plan)
    }

    /// Bind what a `WITH` list returns, and nothing else.
    fn enter_outputs(&mut self, distinct: bool, items: &[RetItem]) {
        // `WITH e AS hops`, where `e` is a list of edges or a path, must keep `hops` one, so a later `hops[i].amt` or
        // `nodes(hops)` still reads it.
        self.move_kinds(items);
        // The row's own walk survives a plain projection, and stays readable under its name; past any other it is the
        // value the projection made of it.
        let keeps =
            |it: &RetItem| matches!(it, RetItem::Key(n, Expr::Path) if self.path_vars.contains(n));
        if distinct || items.iter().any(RetItem::has_agg) || !items.iter().any(keeps) {
            self.path_vars.clear();
        }
        self.scope = items
            .iter()
            .enumerate()
            .map(|(i, it)| (it.name(), i))
            .collect();
        self.slots = items.len();
    }

    /// An inline correlated subquery `CALL (scope) { MATCH … [WHERE] RETURN … }`.
    /// The subquery imports only the named `scope` variables, continues its pattern
    /// from one of them, and its `RETURN` columns are appended to each outer row
    /// (a lateral join). The named-procedure form (`CALL name(cfg) YIELD …`) is
    /// deferred to the algorithms phase — its catalog is those procedures.
    fn call_inline(&mut self, plan: Plan, optional: bool) -> Result<Plan, String> {
        let plan = self.settle_path(plan);
        // The ISO `<variable scope clause>` — the `(scope)` — is OPTIONAL: a bare
        // `CALL { … }` is the uncorrelated inline call (empty scope), exactly like
        // `CALL () { … }`. A bare name is the named-procedure call.
        if !self.eat(&Tok::LParen) {
            if self.peek() == Some(&Tok::LBrace) {
                return self.call_uncorrelated(plan, optional);
            }
            return self.call_procedure(Some(plan), optional);
        }
        let mut scope_vars: Vec<String> = Vec::new();
        if self.peek() != Some(&Tok::RParen) {
            loop {
                scope_vars.push(self.var("a scoped variable")?);
                if !self.eat(&Tok::Comma) {
                    break;
                }
            }
        }
        self.expect(&Tok::RParen)?;
        if scope_vars.is_empty() {
            return self.call_uncorrelated(plan, optional);
        }
        self.nest(|p| p.call_correlated(plan, &scope_vars, optional))
    }

    /// A top-level named-procedure call `CALL name(config) [YIELD col [AS a], …]`.
    /// The procedure (a built-in graph algorithm) produces `[node, <result>]`; a
    /// YIELD selects/renames those columns (default = both). The result flows on to
    /// any following clause (RETURN/WITH/…), or the CALL is a complete statement.
    /// After other statements (`input`) its rows are cross-joined with theirs, and `OPTIONAL` keeps theirs when it has none.
    fn call_procedure(&mut self, input: Option<Plan>, optional: bool) -> Result<Plan, String> {
        let before = (std::mem::take(&mut self.scope), self.slots);
        let name = self.name("a procedure name")?;
        let result_col = crate::algo::procedure_result_col(&name)
            .ok_or_else(|| format!("unknown procedure `{name}`"))?;
        self.expect(&Tok::LParen)?;
        let config = if matches!(self.peek(), Some(Tok::LBrace)) {
            self.literal_props("a CALL config")?
        } else {
            Vec::new()
        };
        self.expect(&Tok::RParen)?;
        // The procedure's output columns: node at slot 0, result at slot 1.
        self.scope = HashMap::from([("node".to_string(), 0), (result_col.to_string(), 1)]);
        self.slots = 2;

        let items: Vec<(String, Expr)> = if self.eat_kw("YIELD") {
            let mut ys = Vec::new();
            loop {
                let col = self.name("a YIELD column")?;
                let slot = *self
                    .scope
                    .get(&col)
                    .ok_or_else(|| format!("YIELD `{col}` is not a procedure output"))?;
                let alias = if self.eat_kw("AS") {
                    self.var("a YIELD alias")?
                } else {
                    col
                };
                ys.push((alias, Expr::Slot(slot)));
                if !self.eat(&Tok::Comma) {
                    break;
                }
            }
            ys
        } else {
            vec![
                ("node".into(), Expr::Slot(0)),
                (result_col.to_string(), Expr::Slot(1)),
            ]
        };
        if let Some((_, Value::Str(key))) = config.iter().find(|(k, _)| k == "writeProperty") {
            let key = key.to_string();
            return Ok(self.writing_procedure(input, before, name, config, key, items, optional));
        }
        // Rebind scope to the (aliased) yielded columns for any following clause.
        self.scope = items
            .iter()
            .enumerate()
            .map(|(i, (n, _))| (n.clone(), i))
            .collect();
        self.slots = items.len();
        let plan = Plan::CallProcedure { name, config }.project(items);
        let Some(input) = input else {
            return Ok(plan);
        };
        let (width, outer) = (self.slots, before.1);
        let columns = std::mem::replace(&mut self.scope, before.0);
        for (name, slot) in columns {
            self.scope.insert(name, outer + slot);
        }
        self.slots = outer + width;
        let right = if optional {
            Plan::NullPadIfEmpty {
                input: Box::new(plan),
                width,
            }
        } else {
            plan
        };
        Ok(Plan::join(input, right, Vec::new()))
    }

    /// A named procedure told to store its result on the nodes, which makes the statement one that writes. It used to
    /// ignore that (item 3779).
    #[allow(clippy::too_many_arguments)]
    fn writing_procedure(
        &mut self,
        input: Option<Plan>,
        (scope, slots): (HashMap<String, usize>, usize),
        name: String,
        config: Vec<(String, Value)>,
        key: String,
        items: Vec<(String, Expr)>,
        optional: bool,
    ) -> Plan {
        let alone = input.is_none();
        // `Plan::Row` has one column.
        let base = if alone { 1 } else { slots };
        self.scope = scope;
        self.slots = base + items.len();
        let mut columns = Vec::new();
        let mut returned = Vec::new();
        for (i, (alias, from)) in items.into_iter().enumerate() {
            self.scope.insert(alias.clone(), base + i);
            returned.push((alias, Expr::Slot(base + i)));
            columns.push(matches!(from, Expr::Slot(1)));
        }
        let mut stages = vec![
            crate::ir::Stage::Read(input.unwrap_or(Plan::Row)),
            crate::ir::Stage::Procedure {
                base,
                name,
                config,
                key,
                columns,
                optional,
            },
        ];
        if alone && matches!(self.peek(), None | Some(Tok::RBrace)) {
            stages.push(crate::ir::Stage::Read(Plan::Row.project(returned)));
        }
        Plan::Staged(stages)
    }

    /// An optional `{n}` / `{n,m}` / `{n,}` quantifier after a relationship. An
    /// open upper bound is capped at `MAX_VARLEN` hops for this subset.
    fn opt_quantifier(&mut self) -> Result<Option<(u32, u32)>, String> {
        // Abbreviations: `+` == `{1,}` (one or more), `*` == `{0,}` (zero or more) —
        // the ISO shorthands for an unbounded quantifier. In this position (after a
        // relationship, before a node) `+`/`*` are unambiguously quantifiers.
        if self.eat(&Tok::Plus) {
            return Ok(Some((1, MAX_VARLEN)));
        }
        if self.eat(&Tok::Star) {
            return Ok(Some((0, MAX_VARLEN)));
        }
        if !self.eat(&Tok::LBrace) {
            return Ok(None);
        }
        let min = self.u32_lit()?;
        let max = if self.eat(&Tok::Comma) {
            if matches!(self.peek(), Some(Tok::Num(_))) {
                self.u32_lit()?
            } else {
                MAX_VARLEN // `{n,}` — open upper bound, capped
            }
        } else {
            min // `{n}` — exact
        };
        self.expect(&Tok::RBrace)?;
        if min > max {
            return Err(format!("quantifier {{{min},{max}}} has min > max"));
        }
        Ok(Some((min, max)))
    }

    fn u32_lit(&mut self) -> Result<u32, String> {
        match self.bump() {
            Some(Tok::Num(n)) if n >= 0.0 && n.fract() == 0.0 => Ok(n as u32),
            other => Err(format!("expected a non-negative integer, got {other:?}")),
        }
    }

    /// `node()` for the contexts that do NOT support a correlated inline-property
    /// expression `{k: <expr>}` — everything except a pattern's anchor and hop-landing
    /// nodes. A captured expression here is an explicit error, never a silent drop.
    fn node_plain(&mut self) -> Result<PlainNode, String> {
        let (v, l, p, w, le, exprs) = self.node()?;
        if !exprs.is_empty() {
            return Err(
                "an inline property expression is only supported on a MATCH pattern node; use an inline WHERE here".into(),
            );
        }
        Ok((v, l, p, w, le))
    }

    /// The variable of a node or an edge, if it has one.
    fn element_var(&mut self) -> Result<Option<String>, String> {
        if !self.at_var() || self.peek_kw("WHERE") || self.peek_kw("IS") {
            return Ok(None);
        }
        let name = self.var("a variable")?;
        let slot = self.scope.get(&name);
        if self.path_vars.contains(&name) || slot.is_some_and(|s| self.path_values.contains(s)) {
            return Err(format!("variable `{name}` is already defined, as a path"));
        }
        if slot.is_none() {
            if let Some(walk) = &self.walk {
                if walk.scope.contains_key(&name) || walk.table.contains_key(&name) {
                    return Err(format!(
                        "E_NOT_IMPLEMENTED: a subquery in the condition of a quantified pattern cannot match from \
                         `{name}`, which is outside that pattern's own step"
                    ));
                }
            }
        }
        Ok(Some(name))
    }

    // node := '(' [var] [':' Label] ')'
    fn node(&mut self) -> Result<ParsedNode, String> {
        self.expect(&Tok::LParen)?;
        // An identifier here is the node variable; the label (if any) follows ':'.
        let var = self.element_var()?;
        // The label: `:LabelExpr` or the `IS LabelExpr` introducer. A bare positive
        // label is the seed `Scan` label; a compound expression (`:A&B`, `:A|B`,
        // `:!A`, `:%`) yields a residual per-slot filter (`label_expr`).
        let (label, label_expr) = if self.eat(&Tok::Colon) || self.eat_kw("IS") {
            let le = self.parse_label_expr()?;
            (le.seed_label(), le.needs_filter())
        } else {
            (None, None)
        };
        // Inline property map `(n:Label {k: v, …})`: a match filter on the node,
        // the exact equivalent of `WHERE n.k = v AND …`. It lowers to the SAME `Eq`
        // filters (see `node_prop_filters`), so the two spellings optimize to the
        // same plan and seed the same index — equivalent spellings cost the same.
        let (props, prop_exprs) = if matches!(self.peek(), Some(Tok::LBrace)) {
            self.props()?
        } else {
            (Vec::new(), Vec::new())
        };
        // Inline `WHERE pred` after the label/props: an arbitrary predicate on the
        // node, equivalent to a trailing `WHERE`. Captured now, parsed once the
        // node's slot exists (see `capture_inline_where`).
        let where_range = if self.eat_kw("WHERE") {
            Some(self.capture_inline_where())
        } else {
            None
        };
        self.expect(&Tok::RParen)?;
        Ok((var, label, props, where_range, label_expr, prop_exprs))
    }

    /// Parse a boolean label expression: `factor ('&' factor)* ('|' …)*` with `!`
    /// negation and `%` wildcard, `!` binding tighter than `&` tighter than `|`.
    fn parse_label_expr(&mut self) -> Result<LabelExpr, String> {
        let mut left = self.label_and()?;
        while self.eat(&Tok::Pipe) {
            left = LabelExpr::Or(Box::new(left), Box::new(self.label_and()?));
        }
        Ok(left)
    }

    fn label_and(&mut self) -> Result<LabelExpr, String> {
        let mut left = self.label_factor()?;
        while self.eat(&Tok::Amp) {
            left = LabelExpr::And(Box::new(left), Box::new(self.label_factor()?));
        }
        Ok(left)
    }

    fn label_factor(&mut self) -> Result<LabelExpr, String> {
        if self.eat(&Tok::Bang) {
            return Ok(LabelExpr::Not(Box::new(self.nest(Self::label_factor)?)));
        }
        if self.eat(&Tok::Percent) {
            return Ok(LabelExpr::Any);
        }
        if self.eat(&Tok::LParen) {
            let e = self.nest(Self::parse_label_expr)?;
            self.expect(&Tok::RParen)?;
            return Ok(e);
        }
        Ok(LabelExpr::Label(self.name("a label name")?))
    }

    // rel := '-' '[' ':' R ']' '->'   (out)
    //      | '-' '[' ':' R ']' '-'    (both)
    //      | '<-' '[' ':' R ']' '-'   (in)
    // rel := ('-' | '~' | '<-') '[' [var] ':' Type [ '{' props '}' ] ']' ('->' | '-' | '~')
    // Captures an optional relationship VARIABLE and inline edge PROPERTIES. `~` is
    // the undirected delimiter: like `-`, it carries NO direction, so `~[...]~`
    // (and any `-`/`~` mix) is `Dir::Both`, exactly as the TS engine resolves it.
    fn rel(&mut self, insert_ctx: bool) -> Result<Rel, String> {
        let open = match self.peek() {
            Some(
                t @ (Tok::LArrow
                | Tok::Minus
                | Tok::Tilde
                | Tok::RArrow
                | Tok::LrArrow
                | Tok::LTilde
                | Tok::TildeR),
            ) => {
                let t = t.clone();
                self.pos += 1;
                t
            }
            _ => {
                return Err(format!(
                    "expected `-`, `~`, `<-`, `->`, `<->`, `<~`, or `~>` at token {}",
                    self.pos
                ))
            }
        };
        // An ABBREVIATED edge pattern — no brackets, so no variable, no type and no
        // properties, and the direction comes from this one token (audit item 166):
        //
        //   <abbreviated edge pattern> ::=
        //       <left arrow> | <tilde> | <right arrow> | <left arrow tilde>
        //     | <tilde right arrow> | <left minus right> | <minus sign>
        //
        // All seven raised `E_SYNTAX` here until item 166, while the TS engine answered every
        // one and agreed with its own full-bracket spelling — the equivalent-spellings rule,
        // violated across engines rather than within one.
        if !matches!(self.peek(), Some(Tok::LBracket)) {
            return Ok(Rel {
                dir: abbreviated_dir(&open)?,
                etypes: Vec::new(),
                var: None,
                props: Vec::new(),
                prop_exprs: Vec::new(),
                prop_ranges: Vec::new(),
                label_expr: None,
                where_range: None,
            });
        }
        self.expect(&Tok::LBracket)?;
        let var = self.element_var()?;
        // `:Type` is OPTIONAL — `-[r]->` / `-[]->` is an UNTYPED hop (any edge type),
        // matching the TS engine's bracketed untyped relationship. (The TS engine's BARE `-->` has
        // different semantics — it matches nothing — so it is deliberately NOT
        // accepted here, to avoid a silent result divergence.)
        // `:Type` with an optional `|`-disjunction (`:A|B|C`) — an edge matches if
        // its type is ANY of them. Empty = untyped (any type).
        // A leading `!` NEGATES the type set (`:!T` / `:!(A|B|C)`) — the hop matches
        // any edge whose type is NOT one of the named ones. Encoded as a "!" sentinel
        // first element, which `want_etypes` resolves to the complement id set.
        let (mut etypes, mut label_expr) = (Vec::new(), None);
        if self.eat(&Tok::Colon) || self.eat_kw("IS") {
            let le = self.parse_label_expr()?;
            match le.edge_types() {
                Some(types) => etypes = types,
                None if insert_ctx => return Err("an INSERT edge takes one label".into()),
                None => label_expr = Some(le),
            }
        }
        let mut prop_exprs = Vec::new();
        let mut prop_ranges = Vec::new();
        let props = if matches!(self.peek(), Some(Tok::LBrace)) {
            let (lits, exprs) = self.props()?;
            if !exprs.is_empty() {
                if insert_ctx {
                    // An INSERT edge CREATES the relationship, so a property expression
                    // (`-[:R {w: date('…'), n: a.n}]->`) is evaluated and stored — parse
                    // each captured span against the current (MATCH/FOR) scope.
                    for (k, range) in exprs {
                        prop_exprs.push((k, self.parse_captured_where(range)?));
                    }
                } else {
                    // A MATCH edge property is a FILTER, not a creation: it waits for the edge's slot.
                    prop_ranges = exprs;
                }
            }
            lits
        } else {
            Vec::new()
        };
        // Inline `WHERE pred` on the edge, equivalent to a trailing `WHERE`.
        let where_range = if self.eat_kw("WHERE") {
            Some(self.capture_inline_where())
        } else {
            None
        };
        self.expect(&Tok::RBracket)?;
        // The opening and closing delimiters TOGETHER give the direction. ISO pairs each
        // abbreviated form with a full one, and three of the seven were missing here until
        // audit item 166 — `<~[…]~`, `~[…]~>` and `<-[…]->`:
        //
        //   <-[…]-   left              <~[…]~   left or undirected
        //   ~[…]~    undirected        ~[…]~>   undirected or right
        //   -[…]->   right             <-[…]->  left or right
        //   -[…]-    any direction
        //
        // The three "or" forms all resolve to `Dir::Both`, and that follows from a convention
        // this engine already had rather than being a new choice: `~` carries NO direction and
        // already means `Both` here, so left-or-undirected, undirected-or-right and
        // left-or-right are each `In ∪ Out` over a store where every edge is directed. The TS
        // engine resolves all three to `Both` too, which is what keeps the two byte-identical.
        //
        // The `-`/`~` MIXES (`-[…]~`, `~[…]->`) are not ISO pairs but were already accepted
        // here, so they stay accepted: tightening them unilaterally would diverge from TS,
        // which accepts them as well. That is a separate question from this item.
        let dir = match open {
            Tok::LArrow => {
                if self.eat(&Tok::RArrow) {
                    Dir::Both // `<-[…]->` — left or right
                } else if self.eat(&Tok::Minus) || self.eat(&Tok::Tilde) {
                    Dir::In
                } else {
                    return Err(format!(
                        "expected `-`, `~`, or `->` to close a relationship at token {}",
                        self.pos
                    ));
                }
            }
            Tok::LTilde => {
                if self.eat(&Tok::Tilde) || self.eat(&Tok::Minus) {
                    Dir::Both // `<~[…]~` — left or undirected
                } else {
                    return Err(format!(
                        "expected `~` to close a `<~` relationship at token {}",
                        self.pos
                    ));
                }
            }
            Tok::Minus | Tok::Tilde => {
                if self.eat(&Tok::RArrow) {
                    Dir::Out
                } else if self.eat(&Tok::TildeR) || self.eat(&Tok::Minus) || self.eat(&Tok::Tilde) {
                    // `~[…]~>` is undirected-or-right; `~[…]~` and `-[…]-` carry no direction at
                    // all. All three are `Both` here, which is why they share this arm (and why
                    // clippy rejected spelling them as two).
                    Dir::Both
                } else {
                    return Err(format!("malformed relationship at token {}", self.pos));
                }
            }
            // `->[…]`, `<->[…]`, `~>[…]`: these forms are ABBREVIATED-only in ISO, so a
            // bracket after one is malformed rather than a direction we have to name.
            _ => {
                return Err(format!(
                    "`->`, `<->` and `~>` cannot open a bracketed relationship at token {}",
                    self.pos
                ))
            }
        };
        Ok(Rel {
            dir,
            etypes,
            var,
            props,
            prop_exprs,
            prop_ranges,
            label_expr,
            where_range,
        })
    }

    // items := item ( ',' item )*
    // item  := aggregate [AS name] | expr [AS name]
    fn return_items(&mut self) -> Result<Vec<RetItem>, String> {
        let mut items = Vec::new();
        loop {
            // `*` expands to EVERY bound variable, projected in slot (declaration)
            // order — each column named after its variable. Composes with more items
            // (`RETURN *, count(*)`).
            if self.eat(&Tok::Star) {
                let mut vars: Vec<(usize, String)> =
                    self.scope.iter().map(|(k, &s)| (s, k.clone())).collect();
                vars.sort_by_key(|&(s, _)| s);
                if vars.is_empty() && self.path_vars.is_empty() {
                    return Err("RETURN * requires at least one bound variable".into());
                }
                for (slot, name) in vars {
                    items.push(RetItem::Key(name, self.whole_variable(slot)));
                }
                let mut paths: Vec<&String> = self.path_vars.iter().collect();
                paths.sort();
                items.extend(
                    paths
                        .into_iter()
                        .map(|name| RetItem::Key(name.clone(), Expr::Path)),
                );
                if !self.eat(&Tok::Comma) {
                    break;
                }
                continue;
            }
            let first = self.pos;
            let item = if let Some(func) = self.peek_agg() {
                let save = self.pos;
                let (agg_arg, distinct, frac) = self.aggregate_call()?;
                // A bare aggregate is followed by `AS`/`,`/a tail keyword; an operator
                // means the aggregate is embedded in a larger expression (`count(*)+1`),
                // which we re-parse with aggregate hoisting into a `RetItem::AggExpr`.
                if is_operator_continuation(self.peek()) {
                    self.pos = save;
                    let (expr, aggs) = self.with_aggregates(0, Self::expr)?;
                    let name = if self.eat_kw("AS") {
                        self.name("an alias name")?
                    } else {
                        self.item_name(&expr, first)
                    };
                    RetItem::AggExpr { name, expr, aggs }
                } else {
                    let name = if self.eat_kw("AS") {
                        self.name("an alias name")?
                    } else {
                        self.source_text(first)
                    };
                    RetItem::Agg(crate::ir::Agg {
                        func,
                        arg: agg_arg,
                        distinct,
                        name,
                        frac,
                        null_on_empty: false,
                        numeric_only: false,
                        empty_no_row: false,
                    })
                }
            } else {
                // HOISTING IS ON FOR EVERY ITEM, not only for the ones that START with an
                // aggregate (item 436). The branch above catches `max(a.k)` and `max(a.k) + 1`
                // because `peek_agg` looks at the item's FIRST token — so `abs(min(a.k))`,
                // `size(collect(a.k))` and `coalesce(max(a.k), 0)` fell here, where `min` is
                // parsed as a scalar function and fails with "unknown function `min`". The TS
                // engine answers all three, which makes it a cross-engine divergence of the
                // kind item 435 was.
                //
                // The hoisting machinery is unchanged: it is exactly what the `count(*) + 1`
                // path above already uses. Enabling it here is inert when the item contains no
                // aggregate — `having_aggs` comes back empty and the item is a plain `Key`,
                // byte-for-byte what it was.
                let (e, aggs) = self.with_aggregates(0, Self::expr)?;
                let name = if self.eat_kw("AS") {
                    self.name("an alias name")?
                } else {
                    self.item_name(&e, first)
                };

                if aggs.is_empty() {
                    RetItem::Key(name, e)
                } else {
                    RetItem::AggExpr {
                        name,
                        expr: e,
                        aggs,
                    }
                }
            };
            items.push(item);
            if !self.eat(&Tok::Comma) {
                break;
            }
        }
        // Owner ruling Q4 (item 3712): two items may not share a column name. It used to keep one
        // and drop the other silently. Same message as the TS engine.
        let mut seen: HashSet<String> = HashSet::with_capacity(items.len());
        for it in &items {
            let name = it.name();
            if !seen.insert(name.clone()) {
                return Err(format!(
                    "Multiple result columns named '{name}'; rename one with AS"
                ));
            }
        }
        Ok(items)
    }

    /// The exact source text of the tokens from `first` up to (not including) the cursor.
    fn source_text(&self, first: usize) -> String {
        let start = self.spans.get(first).map_or(0, |s| s.0);
        let end = self
            .pos
            .checked_sub(1)
            .and_then(|last| self.spans.get(last))
            .map_or(start, |s| s.1);
        self.chars[start..end.max(start)].iter().collect()
    }

    /// If the next tokens are `aggName (` return the aggregate function.
    fn peek_agg(&self) -> Option<AggFn> {
        if let Some(Tok::Ident(s)) = self.peek() {
            if self.toks.get(self.pos + 1) == Some(&Tok::LParen) {
                return agg_fn(s);
            }
        }
        None
    }

    // aggregate_call := aggName '(' ( '*' | [DISTINCT] expr ) ')'
    // returns (arg, distinct); arg is None only for `count(*)`.
    fn aggregate_call(&mut self) -> Result<(Option<Expr>, bool, Option<f64>), String> {
        let func = self.peek_agg();
        self.pos += 1; // the aggregate name (already validated by peek_agg)
        self.expect(&Tok::LParen)?;
        if self.eat(&Tok::Star) {
            self.expect(&Tok::RParen)?;
            return Ok((None, false, None));
        }
        let distinct = self.eat_kw("DISTINCT");
        let arg = self.expr()?;
        // A second argument is the ordered-set fraction of
        // `percentile_cont(x, f)`/`percentile_disc(x, f)` — a constant in [0, 1].
        let frac = if self.eat(&Tok::Comma) {
            match self.expr()? {
                Expr::Lit(Value::Num(f)) => Some(f),
                _ => return Err("percentile fraction must be a numeric constant".into()),
            }
        } else if matches!(func, Some(AggFn::PercentileCont | AggFn::PercentileDisc)) {
            return Err("E_INVALID_VALUE: a percentile needs a numeric literal fraction".into());
        } else {
            None
        };
        self.expect(&Tok::RParen)?;
        Ok((Some(arg), distinct, frac))
    }

    // Expression precedence: OR < AND < NOT < comparison < primary.
    fn expr(&mut self) -> Result<Expr, String> {
        // One nesting level per `expr` (re)entry — every `(…)`, `[…]`, function arg,
        // `LET` body, `CASE`, and `IN`-list funnels back through here.
        self.nest(|p| p.or_expr())
    }

    /// Parse an expression that sits in a BOOLEAN context (`WHERE` / `FILTER` /
    /// `HAVING` / per-repetition / edge / `EXISTS`-body predicate) and reject a
    /// statically-non-boolean value at parse time (see [`check_bool_ctx`]).
    fn bool_pred(&mut self) -> Result<Expr, String> {
        let e = self.expr()?;
        check_bool_ctx(&e, true)?;
        Ok(e)
    }

    fn or_expr(&mut self) -> Result<Expr, String> {
        // OR and XOR share one left-associative precedence level (ISO), above AND.
        // Binary left-nesting here is equivalent to the TS engine's flatten-same/nest-on-
        // switch: `a OR b XOR c` parses as `(a OR b) XOR c`.
        let mut left = self.and_expr()?;
        let mut charged = 0usize;
        loop {
            if self.eat_kw("OR") {
                self.deepen()?;
                charged += 1;
                let right = self.and_expr()?;
                left = Expr::Or(Box::new(left), Box::new(right));
            } else if self.eat_kw("XOR") {
                self.deepen()?;
                charged += 1;
                let right = self.and_expr()?;
                left = Expr::Xor(Box::new(left), Box::new(right));
            } else {
                break;
            }
        }
        self.depth -= charged;
        Ok(left)
    }

    fn and_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.not_expr()?;
        let mut charged = 0usize;
        while self.eat_kw("AND") {
            self.deepen()?;
            charged += 1;
            let right = self.not_expr()?;
            left = Expr::And(Box::new(left), Box::new(right));
        }
        self.depth -= charged;
        Ok(left)
    }

    fn not_expr(&mut self) -> Result<Expr, String> {
        if self.eat_kw("NOT") {
            // `NOT NOT …` recurses here (not through `expr`), so guard the re-entry.
            Ok(Expr::Not(Box::new(self.nest(|p| p.not_expr())?)))
        } else {
            self.cmp_expr()
        }
    }

    fn cmp_expr(&mut self) -> Result<Expr, String> {
        // Comparison operands are concat expressions (`||` binds tighter than a
        // comparison, looser than `+`/`-` — the ISO precedence the TS engine uses).
        let left = self.concat_expr()?;
        // Postfix `IS [NOT] NULL` — a definite null test, checked before the
        // binary comparison operators (a value is one or the other, not both).
        if self.eat_kw("IS") {
            let negated = self.eat_kw("NOT");
            // `IS [NOT] NULL | UNKNOWN | TRUE | FALSE`. UNKNOWN == NULL for a boolean
            // 3VL value. `x IS TRUE` is TRUE iff x is present and true — exactly
            // `coalesce(x = true, false)` (a NULL/non-bool x → false); `IS NOT TRUE`
            // negates it. All desugar to existing exprs (no new node).
            if self.eat_kw("NULL") || self.peek_kw("UNKNOWN") {
                self.eat_kw("UNKNOWN");
                return Ok(Expr::IsNull {
                    expr: Box::new(left),
                    negated,
                });
            }
            // `x IS [NOT] TYPED <value type> [NOT NULL]` — the ISO value-type
            // predicate. Desugars to `__is_typed(x, '<category>', <not_null>)`; a NULL
            // value conforms to any nullable type. Only the scalar/record/list
            // categories are handled — temporal and closed-record-schema types
            // deliberately parse-error (left to the general path / baseline).
            if self.eat_kw("TYPED") {
                // A CLOSED record type `RECORD { f :: TYPE [NOT NULL], … }` is parsed
                // into a schema Value and checked by `__is_typed_record`. (A bare/ANY
                // `RECORD` — no `{…}` — stays the plain `record` category below.)
                if self.peek_kw("RECORD")
                    && matches!(self.toks.get(self.pos + 1), Some(Tok::LBrace))
                {
                    self.eat_kw("RECORD");
                    let schema = self.parse_record_schema()?;
                    let not_null = self.parse_typed_not_null();
                    let call = Expr::Call {
                        name: "__is_typed_record".into(),
                        args: vec![left, Expr::Lit(schema), Expr::Lit(Value::Bool(not_null))],
                    };
                    return Ok(if negated {
                        Expr::Not(Box::new(call))
                    } else {
                        call
                    });
                }
                let category = self.value_type_category()?;
                let not_null = self.parse_typed_not_null();
                let call = Expr::Call {
                    name: "__is_typed".into(),
                    args: vec![
                        left,
                        Expr::Lit(Value::Str(category.into())),
                        Expr::Lit(Value::Bool(not_null)),
                    ],
                };
                return Ok(if negated {
                    Expr::Not(Box::new(call))
                } else {
                    call
                });
            }
            // `x IS [NOT] LABELED <label>` — a definite label-set membership test,
            // the keyword form of the `x:Label` predicate. Desugars to
            // `'<label>' IN labels(x)` (the label set is never null, so `IS NOT
            // LABELED` is a plain negation).
            if self.eat_kw("LABELED") {
                let pred = lower_label_of(&self.parse_label_expr()?, &left);
                return Ok(if negated {
                    Expr::Not(Box::new(pred))
                } else {
                    pred
                });
            }
            // `e IS [NOT] DIRECTED` — a graph-element predicate (every edge here is
            // directed; a null element yields NULL).
            if self.eat_kw("DIRECTED") {
                return Ok(Expr::GraphPred {
                    op: crate::ir::GraphPredOp::IsDirected,
                    args: vec![left],
                    negated,
                });
            }
            // `a IS [NOT] SOURCE OF e` / `a IS [NOT] DESTINATION OF e`.
            if self.eat_kw("SOURCE") || self.peek_kw("DESTINATION") {
                let is_source = !self.eat_kw("DESTINATION");
                if !self.eat_kw("OF") {
                    return Err("expected OF after IS SOURCE / DESTINATION".into());
                }
                let edge = self.primary()?;
                return Ok(Expr::GraphPred {
                    op: if is_source {
                        crate::ir::GraphPredOp::IsSourceOf
                    } else {
                        crate::ir::GraphPredOp::IsDestinationOf
                    },
                    args: vec![left, edge],
                    negated,
                });
            }
            let want = if self.eat_kw("TRUE") {
                true
            } else if self.eat_kw("FALSE") {
                false
            } else {
                return Err("expected NULL, UNKNOWN, TRUE, or FALSE after IS [NOT]".into());
            };
            let is = Expr::Call {
                name: "coalesce".into(),
                args: vec![
                    Expr::Compare {
                        op: CompareOp::Eq,
                        left: Box::new(left),
                        right: Box::new(Expr::Lit(Value::Bool(want))),
                    },
                    Expr::Lit(Value::Bool(false)),
                ],
            };
            return Ok(if negated { Expr::Not(Box::new(is)) } else { is });
        }
        // `left [NOT] IN <list literal>` — desugars to an OR-chain of equality
        // tests, so its three-valued behavior falls out of the `=` operator (a
        // NULL element or operand makes a non-match UNKNOWN, not false).
        let saved = self.pos;
        let negated_in = !self.suppress_in && self.eat_kw("NOT");
        if !self.suppress_in && self.eat_kw("IN") {
            let rhs = self.concat_expr()?;
            // A SHORT list LITERAL desugars to an OR-chain (more optimizable); any other list
            // expression (a property, param, function result) uses the runtime `Expr::In`. Both
            // are three-valued identically.
            //
            // CAPPED at `IN_CHAIN_MAX`, and the cap is the point. The OR-chain is linear in list
            // length PER ROW, while `Expr::In` over a constant list gets `in_set`'s hashed
            // membership (item 185) and is FLAT. Uncapped, the two spellings of one question
            // diverged with length — measured on 200,000 vertices with an unindexed key:
            //
            //   items   inline (OR-chain)   param (`in_set`)
            //      32   5.04 ms             5.07 ms            1.00x
            //      33   5.18 ms             5.63 ms            0.92x
            //     100  15.13 ms             5.74 ms            2.63x
            //
            // So the OR-chain WINS up to about 32 and loses past it, which is exactly where
            // `normalize_pred` already draws the same line for a `Lit(List)` haystack. Matching
            // the two means a long inline list now reaches `in_set` instead of expanding into
            // hundreds of comparisons evaluated per row.
            let member = match rhs {
                // Short enough for the OR-chain to win, OR not all literals — in which case the
                // chain is the only safe form, because `in_set` needs a CONSTANT list and
                // `eval`ing a non-constant one broadcasts it across the batch.
                Expr::List { items }
                    if items.len() <= IN_CHAIN_MAX || !items.iter().all(is_in_set_lit) =>
                {
                    in_chain(&left, items)
                }
                // A LONG all-literal list: fold it to a `Lit(List)` so the evaluator's hashed
                // `in_set` serves it. Folding is what makes the cap above safe — leaving an
                // inline `Expr::List` here instead measured 172.98ms at 33 items against
                // 5.18ms for the OR-chain, because `in_set` declines a non-`Lit` haystack and
                // `eval` then BROADCASTS the list across the batch (item 185's original defect,
                // 200,000 rows x 100 elements = 20,000,000 `Value` clones).
                Expr::List { items } => Expr::In {
                    needle: Box::new(left),
                    haystack: Box::new(Expr::Lit(crate::value::Value::List(
                        items
                            .into_iter()
                            .map(|it| match it {
                                Expr::Lit(v) => v,
                                _ => unreachable!("guarded by is_in_set_lit above"),
                            })
                            .collect(),
                    ))),
                },
                haystack => Expr::In {
                    needle: Box::new(left),
                    haystack: Box::new(haystack),
                },
            };
            return Ok(if negated_in {
                Expr::Not(Box::new(member))
            } else {
                member
            });
        }
        self.pos = saved; // the NOT (if any) was not part of a NOT IN
                          // String infix predicates `CONTAINS` / `STARTS WITH` / `ENDS WITH` desugar
                          // to their scalar functions — three-valued (a NULL/non-string operand → NULL).
        let str_fn = if self.eat_kw("CONTAINS") {
            Some("contains")
        } else if self.eat_kw("STARTS") {
            if !self.eat_kw("WITH") {
                return Err("expected WITH after STARTS".into());
            }
            Some("starts_with")
        } else if self.eat_kw("ENDS") {
            if !self.eat_kw("WITH") {
                return Err("expected WITH after ENDS".into());
            }
            Some("ends_with")
        } else {
            None
        };
        if let Some(name) = str_fn {
            let right = self.concat_expr()?;
            return Ok(Expr::Call {
                name: name.to_string(),
                args: vec![left, right],
            });
        }
        let op = match self.peek() {
            Some(Tok::Eq) => CompareOp::Eq,
            Some(Tok::Ne) => CompareOp::Ne,
            Some(Tok::Lt) => CompareOp::Lt,
            Some(Tok::Le) => CompareOp::Le,
            Some(Tok::Gt) => CompareOp::Gt,
            Some(Tok::Ge) => CompareOp::Ge,
            _ => return Ok(left),
        };
        self.pos += 1;
        let right = self.concat_expr()?;
        Ok(Expr::Compare {
            op,
            left: Box::new(left),
            right: Box::new(right),
        })
    }

    // concat_expr := add_expr ( '||' add_expr )*  — string/list concatenation, a
    // level between comparison and additive (the ISO precedence). A run of `||`
    // folds into ONE n-ary `concat(...)` call (matching the TS engine's flat Concat node), so
    // the null-propagation and js-string coercion live in the `concat` scalar fn.
    fn concat_expr(&mut self) -> Result<Expr, String> {
        let first = self.add_expr()?;
        if !matches!(self.peek(), Some(Tok::Concat)) {
            return Ok(first);
        }
        let mut args = vec![first];
        while self.eat(&Tok::Concat) {
            args.push(self.add_expr()?);
        }
        Ok(Expr::Call {
            name: "concat".to_string(),
            args,
        })
    }

    // add_expr := mul_expr ( ('+' | '-') mul_expr )*
    fn add_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.mul_expr()?;
        let mut charged = 0usize;
        loop {
            let op = match self.peek() {
                Some(Tok::Plus) => crate::ir::ArithOp::Add,
                Some(Tok::Minus) => crate::ir::ArithOp::Sub,
                _ => break,
            };
            self.pos += 1;
            self.deepen()?;
            charged += 1;
            let right = self.mul_expr()?;
            left = Expr::Arith {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        self.depth -= charged;
        Ok(left)
    }

    // mul_expr := unary ( ('*' | '/' | '%') unary )*
    fn mul_expr(&mut self) -> Result<Expr, String> {
        let mut left = self.unary()?;
        let mut charged = 0usize;
        loop {
            let op = match self.peek() {
                Some(Tok::Star) => crate::ir::ArithOp::Mul,
                Some(Tok::Slash) => crate::ir::ArithOp::Div,
                Some(Tok::Percent) => crate::ir::ArithOp::Rem,
                _ => break,
            };
            self.pos += 1;
            self.deepen()?;
            charged += 1;
            let right = self.unary()?;
            left = Expr::Arith {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        self.depth -= charged;
        Ok(left)
    }

    // unary := '-' unary | primary. Unary minus desugars to `0 - x` so null/
    // non-numeric propagation is the ordinary Arith rule.
    fn unary(&mut self) -> Result<Expr, String> {
        if self.eat(&Tok::Minus) {
            // Unary `- - - …` recurses here (not through `expr`), so guard the re-entry.
            let e = self.nest(|p| p.unary())?;

            // FOLD a negated numeric LITERAL instead of leaving `0 - x` in the tree.
            // The typed comparison fast paths match `prop <op> literal` and decline
            // anything else, so an unfolded negative constant sent every row through
            // the boxed evaluator: `WHERE n.age > -1` measured 7.0x the cost of the
            // equivalent `n.age >= 0` on a scan, and 6.8x on a traversal frontier
            // (19.7ms vs 2.9ms over 1.6M edges) — two spellings of one predicate
            // differing by the plan alone, which is the thing `spelling_probe` exists
            // to catch. Folded as `0.0 - x`, NOT as `-x`, so the constant is bitwise
            // what the evaluator produced before — in particular `-0.0` folds to
            // `+0.0`, preserving the engine's no-negative-zero behaviour.
            if let Expr::Lit(Value::Num(x)) = e {
                return Ok(Expr::Lit(Value::Num(0.0 - x)));
            }

            Ok(Expr::Arith {
                op: crate::ir::ArithOp::Sub,
                left: Box::new(Expr::Lit(Value::Num(0.0))),
                right: Box::new(e),
            })
        } else {
            self.primary()
        }
    }

    // primary := '(' expr ')' | literal | var '.' key | var
    fn primary(&mut self) -> Result<Expr, String> {
        // `!expr` — the tight-binding unary NOT (like C's `!`, tighter than the
        // comparison operators, unlike the keyword `NOT` which sits above them). So
        // `!(1=2) = true` parses as `(!(1=2)) = true`.
        if self.eat(&Tok::Bang) {
            // `!!!…` recurses here (not through `expr`), so guard the re-entry.
            return Ok(Expr::Not(Box::new(self.nest(|p| p.primary())?)));
        }
        // `LET name = expr [, name = expr]* IN body END` — local bindings. Each
        // binding is pushed onto `self.lets` (later bindings may reference earlier
        // ones), the body is parsed with them in scope (a reference inlines the bound
        // expr), then they are popped. The body IS the substituted expression.
        if self.peek_kw("LET") {
            self.pos += 1; // LET
            let base = self.lets.len();
            loop {
                let name = self.var("a LET variable")?;
                self.expect(&Tok::Eq)?;
                // The binding value's top-level `IN` is the LET separator, not
                // membership (a parenthesized `IN` is restored inside `primary`).
                let saved = self.suppress_in;
                self.suppress_in = true;
                let val = self.expr()?;
                self.suppress_in = saved;
                self.lets.push((name, val));
                if !self.eat(&Tok::Comma) {
                    break;
                }
            }
            if !self.eat_kw("IN") {
                return Err("expected IN after LET bindings".into());
            }
            let body = self.expr()?;
            if !self.eat_kw("END") {
                return Err("expected END to close LET … IN".into());
            }
            self.lets.truncate(base);
            return Ok(body);
        }
        match self.peek().cloned() {
            Some(Tok::LParen) => {
                self.pos += 1;
                // A parenthesized group restores normal `IN`-membership even inside a
                // LET binding value (`LET x = (a IN [1,2]) IN …`).
                let saved = self.suppress_in;
                self.suppress_in = false;
                let e = self.expr()?;
                self.suppress_in = saved;
                self.expect(&Tok::RParen)?;
                self.field_chain(e)
            }
            Some(Tok::LBracket) => {
                // A list literal `[a, b, …]` (empty `[]` allowed). In expression
                // position `[` always starts a list — rel-pattern brackets only
                // occur inside `-[:R]-`, which the pattern parser handles.
                self.pos += 1;
                let mut items = Vec::new();
                if self.peek() != Some(&Tok::RBracket) {
                    loop {
                        items.push(self.expr()?);
                        if !self.eat(&Tok::Comma) {
                            break;
                        }
                    }
                }
                self.expect(&Tok::RBracket)?;
                self.field_chain(Expr::List { items })
            }
            Some(Tok::LBrace) => {
                // A record literal `{k: expr, …}` (empty `{}` allowed). In
                // expression position `{` always starts a record — inline node
                // props `(a {k: v})` are handled by the pattern parser, not here.
                self.pos += 1;
                let mut fields = Vec::new();
                if self.peek() != Some(&Tok::RBrace) {
                    loop {
                        let key = self.name("a record field name")?;
                        self.expect(&Tok::Colon)?;
                        fields.push((key, self.expr()?));
                        if !self.eat(&Tok::Comma) {
                            break;
                        }
                    }
                }
                self.expect(&Tok::RBrace)?;
                self.field_chain(Expr::Record { fields })
            }
            Some(Tok::Num(n)) => {
                self.pos += 1;
                Ok(Expr::Lit(Value::Num(n)))
            }
            Some(Tok::Str(s) | Tok::DStr(s)) => {
                self.pos += 1;
                Ok(Expr::Lit(Value::Str(s.into())))
            }
            Some(Tok::Param(name)) => {
                // In prepared mode `$name` is an unbound Param (bound per run); a
                // direct query substitutes it to its typed value now. Either way a
                // field chain may follow (`$rec.k`, `$list[0]`) → route through it.
                self.pos += 1;
                let e = if self.prepared {
                    Expr::Param(name)
                } else {
                    Expr::Lit(self.lookup_param(&name)?)
                };
                self.field_chain(e)
            }
            Some(Tok::Ident(s)) => {
                self.pos += 1;
                // keyword literals first
                if s.eq_ignore_ascii_case("true") {
                    return Ok(Expr::Lit(Value::Bool(true)));
                }
                if s.eq_ignore_ascii_case("false") {
                    return Ok(Expr::Lit(Value::Bool(false)));
                }
                if s.eq_ignore_ascii_case("null") {
                    return Ok(Expr::Lit(Value::Null));
                }
                // Searched CASE.
                if s.eq_ignore_ascii_case("case") {
                    return self.case_expr();
                }
                // CAST(<expr> AS <TYPE>) — parsed before the generic call form
                // because of its `AS TYPE` tail.
                if s.eq_ignore_ascii_case("cast") {
                    return self.cast_expr();
                }
                // PROPERTY_EXISTS(<var>, <key>) — the second arg is a bare
                // property NAME, not an expression, so it can't ride `call`.
                if s.eq_ignore_ascii_case("property_exists") {
                    return self.property_exists_expr();
                }
                // EXISTS { <pattern> [WHERE <pred>] } — a correlated subquery, so
                // it takes `{ … }`, not the `(args)` of a scalar call.
                if s.eq_ignore_ascii_case("exists") {
                    return self.exists_expr();
                }
                // COUNT { <pattern> } — the correlated count subquery (braces), as
                // opposed to the `count(*)`/`count(x)` aggregate (parens).
                if s.eq_ignore_ascii_case("count") && matches!(self.peek(), Some(Tok::LBrace)) {
                    return self.count_subquery_expr();
                }
                // VALUE { MATCH <pattern> RETURN count(*) } — a correlated scalar
                // subquery (only the count(*) shape, which is a degree).
                if s.eq_ignore_ascii_case("value") && matches!(self.peek(), Some(Tok::LBrace)) {
                    return self.value_count_subquery_expr();
                }
                // `ALL_DIFFERENT(a, b, …)` / `SAME(a, b, …)` — graph-element identity
                // predicates over their element arguments.
                if (s.eq_ignore_ascii_case("all_different") || s.eq_ignore_ascii_case("same"))
                    && matches!(self.peek(), Some(Tok::LParen))
                {
                    let op = if s.eq_ignore_ascii_case("same") {
                        crate::ir::GraphPredOp::Same
                    } else {
                        crate::ir::GraphPredOp::AllDifferent
                    };
                    self.expect(&Tok::LParen)?;
                    let mut args = Vec::new();
                    if self.peek() != Some(&Tok::RParen) {
                        loop {
                            args.push(self.expr()?);
                            if !self.eat(&Tok::Comma) {
                                break;
                            }
                        }
                    }
                    self.expect(&Tok::RParen)?;
                    if args.len() < 2 {
                        return Err("ALL_DIFFERENT/SAME require at least two arguments".into());
                    }
                    return Ok(Expr::GraphPred {
                        op,
                        args,
                        negated: false,
                    });
                }
                // Two-word zoned literal `ZONED TIME '…'` / `ZONED DATETIME '…'`.
                if s.eq_ignore_ascii_case("zoned") {
                    if let Some(Tok::Ident(kind)) = self.peek().cloned() {
                        let ztag = match kind.to_ascii_uppercase().as_str() {
                            "TIME" => Some("zoned_time"),
                            "DATETIME" => Some("zoned_datetime"),
                            _ => None,
                        };
                        if let Some(ztag) = ztag {
                            if let Some(Tok::Str(lit) | Tok::DStr(lit)) =
                                self.toks.get(self.pos + 1).cloned()
                            {
                                self.pos += 2; // consume TIME/DATETIME and the string
                                let t = crate::temporal::Temporal::parse(ztag, &lit)
                                    .map_err(|e| format!("invalid ZONED {kind} literal: {e}"))?;
                                return Ok(Expr::Lit(Value::Temporal(t)));
                            }
                        }
                    }
                }
                // Typed temporal literal `DATE '…'` / `TIME '…'` / `DATETIME '…'` /
                // `DURATION '…'`: a temporal keyword directly followed by a string.
                // (A bare `date` not followed by a string stays an ordinary
                // variable/property.)
                if let Some(tag) = temporal_tag(&s) {
                    if let Some(Tok::Str(lit) | Tok::DStr(lit)) = self.peek() {
                        let lit = lit.clone();
                        self.pos += 1;
                        let t = crate::temporal::Temporal::parse(tag, &lit)
                            .map_err(|e| format!("invalid {s} literal: {e}"))?;
                        return Ok(Expr::Lit(Value::Temporal(t)));
                    }
                }
                // Inside a HAVING predicate, an aggregate call in expression position
                // (`count(*) > 1`) is hoisted into `having_aggs` and replaced by a
                // reference to its post-aggregation output column.
                if self.having_aggs.is_some() && self.peek() == Some(&Tok::LParen) {
                    if let Some(func) = agg_fn(&s) {
                        return self.hoist_having_agg(func);
                    }
                }
                // ISO niladic current-datetime functions read the reserved `$__now`
                // clock param the host injects; absent → null. The engine stays pure —
                // it never reads a wall clock itself. A DATE `$__now` coerces to a
                // midnight datetime for the timestamp forms (via `temporal_ctor`). A
                // bare name or an empty `()` is the now-function; `local_time(arg)` is
                // the constructor, which falls through to the call path below.
                if let Some(kind) = current_temporal_kind(&s) {
                    let niladic = self.peek() != Some(&Tok::LParen)
                        || self.toks.get(self.pos + 1) == Some(&Tok::RParen);
                    if niladic {
                        if self.eat(&Tok::LParen) {
                            self.expect(&Tok::RParen)?;
                        }
                        let val = self
                            .params
                            .get("__now")
                            .map_or(Value::Null, |v| crate::exec::temporal_ctor(v, kind));
                        return Ok(Expr::Lit(val));
                    }
                }
                // A scalar function call `name(args…)`. (Aggregates are handled in
                // return_items, never reached here.) A call may be subscripted /
                // field-accessed (`edges(p)[0].w`), so route through `field_chain`.
                if self.peek() == Some(&Tok::LParen) {
                    let call = self.call(&s)?;
                    return self.field_chain(call);
                }
                if is_reserved_word(&s) {
                    return Err(reserved_error(&s, "a variable"));
                }
                self.variable_ref(s)
            }
            Some(Tok::Quoted(s)) => {
                self.pos += 1;
                if self.peek() == Some(&Tok::LParen) {
                    return Err("a function name cannot be quoted".into());
                }
                self.variable_ref(s)
            }
            other => Err(format!("expected an expression, got {other:?}")),
        }
    }

    /// A variable in expression position, its name already consumed: with what may follow it, a label test (`x:Person`),
    /// a property (`x.k`) or a subscript (`x[0]`).
    fn variable_ref(&mut self, s: String) -> Result<Expr, String> {
        // A `LET`-bound local name inlines its bound expression (innermost
        // binding wins), before any graph-variable resolution. One that only renames a
        // variable reads like that variable; any other may be a record or a list (`LET q = {…}, r = q.a`).
        let local = self.lets.iter().rev().find(|(n, _)| n == &s);
        // A path variable resolves to the current row's path (lineage),
        // not a slot — there is exactly one path per row.
        if local.is_none() && self.path_vars.contains(&s) {
            if self.walk.is_some() {
                return Err(format!(
                    "the path `{s}` is not complete where a condition inside it is tested"
                ));
            }
            return self.field_chain(Expr::Path);
        }
        let slot = match local.map(|(_, e)| e.clone()) {
            Some(Expr::Slot(slot)) => slot,
            Some(e) => return self.field_chain(e),
            None => match self.scope.get(&s) {
                Some(&slot) => slot,
                None => {
                    if self.walk.is_some() && self.eat(&Tok::Colon) {
                        let label = self.parse_label_expr()?;
                        return self.walk_read(&s, |of| match of {
                            Expr::Slot(slot) => Ok(lower_label_expr(&label, slot)),
                            _ => Err(format!("`{s}` has no labels")),
                        });
                    }
                    let key = if self.walk.is_some() && self.eat(&Tok::Dot) {
                        Some(self.member_name()?)
                    } else {
                        None
                    };
                    let read = self.walk_read(&s, |of| {
                        Ok(match (key, of) {
                            (None, of) => of,
                            (Some(key), Expr::Slot(slot)) => Expr::Prop { slot, key },
                            (Some(key), of) => Expr::Field {
                                base: Box::new(of),
                                key,
                            },
                        })
                    })?;
                    return self.field_chain(read);
                }
            },
        };
        // `x:LabelExpr` — a boolean label predicate in expression position
        // (`WHERE x:Person`, `WHERE x:Person|Software`, `x:A&B`, `x:!A`).
        // Lowered via the shared label-expression lowering to a predicate
        // over `labels(x)` (a single label is `'Label' IN labels(x)`).
        if self.eat(&Tok::Colon) {
            let le = self.parse_label_expr()?;
            return Ok(lower_label_expr(&le, slot));
        }
        if self.eat(&Tok::Dot) {
            // The FIRST `.key` stays a `Prop` (the shape the optimizer
            // seeks on); any further `.key` are record-field accesses on
            // the value it produced (e.g. `n.meta.city`).
            let key = self.member_name()?;
            self.field_chain(Expr::Prop { slot, key })
        } else {
            // A bare variable may still be subscripted (`x[0]` — a group
            // variable list), so route through `field_chain` (a no-op when
            // nothing follows).
            self.field_chain(Expr::Slot(slot))
        }
    }

    /// What a variable in `slot` is by itself.
    fn whole_variable(&self, slot: usize) -> Expr {
        let kind = if self.group_node_slots.contains(&slot) {
            crate::ir::ElemKind::Node
        } else if self.group_edge_slots.contains(&slot) {
            crate::ir::ElemKind::Edge
        } else {
            crate::ir::ElemKind::Plain
        };
        group_elements(kind, Expr::Slot(slot))
    }

    /// Consume trailing `.field` accessors on a non-variable base (a record/paren
    /// expression), building nested `Expr::Field`. (A bare variable handles its
    /// own single `.prop` in `primary`, keeping that the optimizer's `Prop` shape.)
    fn field_chain(&mut self, mut base: Expr) -> Result<Expr, String> {
        // A group-variable list yields its typed element (node/edge) only at its FULL
        // nesting depth: a depth-1 `x[i]` is a node, but a depth-2 `x[i][j]` indexes an
        // inner list first (Plain) and the SECOND subscript is the node. Track the
        // group root's kind+depth and how many subscripts have been applied.
        let mut group: Option<(u8, crate::ir::ElemKind, u8)> = match &base {
            Expr::Slot(s) if self.group_node_slots.contains(s) => Some((
                self.group_var_depth.get(s).copied().unwrap_or(1),
                crate::ir::ElemKind::Node,
                0,
            )),
            Expr::Slot(s) if self.group_edge_slots.contains(s) => Some((
                self.group_var_depth.get(s).copied().unwrap_or(1),
                crate::ir::ElemKind::Edge,
                0,
            )),
            _ => None,
        };
        loop {
            if self.eat(&Tok::Dot) {
                let key = self.member_name()?;
                base = Expr::Field {
                    base: Box::new(base),
                    key,
                };
                group = None; // a `.field` ends the group-index chain
            } else if self.eat(&Tok::LBracket) {
                // Subscript `base[index]`. On a group-variable list the subscript at the
                // variable's full depth yields the typed element (so `.prop` resolves the
                // node/edge property); shallower subscripts index inner lists (Plain).
                let index = self.expr()?;
                self.expect(&Tok::RBracket)?;
                let elem = match &mut group {
                    Some((depth, kind, applied)) => {
                        *applied += 1;
                        if *applied == *depth {
                            *kind
                        } else {
                            crate::ir::ElemKind::Plain
                        }
                    }
                    None => crate::ir::ElemKind::Plain,
                };
                // A CONSTANT STRING SUBSCRIPT IS A FIELD ACCESS — canonicalized here, at the one
                // place the IR is built, rather than taught to each consumer (item 958).
                //
                // `base['k']` and `base.k` are the same read: item 956 ran both over every base
                // kind a segment can meet — record `Str("hit")`/`Str("hit")`, and scalar, absent,
                // number and list all `Null`/`Null` — so emitting `Field` cannot change an
                // answer. What it changes is cost. Before this, the bracket spelling missed
                // `fused_prop_field` (item 896) and `prop_path`'s seeding, because both match on
                // `Expr::Field`: measured at 200,000 nodes, `p.meta['city']` **8864.9 us against
                // `p.meta.city`'s 4786.9 — 1.85x** on the identical `Filter { Scan }` route.
                //
                // WHY HERE AND NOT IN THE EVALUATOR. Item 957 built exactly that — four lines
                // calling `fused_prop_field` from the `Expr::Index` arm — and it worked (1.01x,
                // a 1.62x win) but made the DOTTED arm, which it cannot logically reach,
                // regress **1.07x disjoint** on alternated rounds. Growing a match arm costs the
                // alignment toll that `fused_prop_field`'s own note and `exec::pull` both record.
                // Canonicalizing adds nothing to any hot arm, and it makes the two spellings
                // produce the IDENTICAL plan — this repo's own standard, and the reason the
                // bracket form now inherits every future `Field` improvement for free.
                //
                // `elem` MUST be `Plain`: a `Node`/`Edge` elem is a group-variable element read,
                // not a field read, and item 956's mutant proved folding it CHANGES THE ANSWER.
                base = match (&elem, &index) {
                    (crate::ir::ElemKind::Plain, Expr::Lit(crate::value::Value::Str(k))) => {
                        Expr::Field {
                            base: Box::new(base),
                            key: k.to_string(),
                        }
                    }
                    _ => Expr::Index {
                        base: Box::new(base),
                        index: Box::new(index),
                        elem,
                    },
                };
            } else {
                break;
            }
        }
        Ok(match group {
            Some((depth, kind, applied)) if applied < depth => group_elements(kind, base),
            _ => base,
        })
    }

    // case := CASE [subject] (WHEN expr THEN expr)+ [ELSE expr] END
    // WHEN/THEN/ELSE/END are contextual keywords. The SEARCHED form has no subject
    // (`WHEN <cond>`); the SIMPLE form has one (`CASE <e> WHEN <v>`), which desugars
    // to searched `WHEN e = v THEN …`. A NULL subject makes every `e = v` UNKNOWN, so
    // no branch matches and it falls to ELSE — 3VL, matching the TS engine.
    fn case_expr(&mut self) -> Result<Expr, String> {
        let subject = if self.peek_kw("WHEN") {
            None
        } else {
            Some(self.expr()?)
        };
        if !self.peek_kw("WHEN") {
            return Err("expected WHEN in CASE".into());
        }
        let mut branches = Vec::new();
        while self.eat_kw("WHEN") {
            let when = self.expr()?;
            if !self.eat_kw("THEN") {
                return Err("expected THEN in CASE".into());
            }
            let cond = match &subject {
                None => when,
                Some(subj) => Expr::Compare {
                    op: CompareOp::Eq,
                    left: Box::new(subj.clone()),
                    right: Box::new(when),
                },
            };
            branches.push((cond, self.expr()?));
        }
        let otherwise = if self.eat_kw("ELSE") {
            Some(Box::new(self.expr()?))
        } else {
            None
        };
        if !self.eat_kw("END") {
            return Err("expected END to close CASE".into());
        }
        Ok(Expr::Case {
            branches,
            otherwise,
        })
    }

    // cast := CAST '(' expr AS TYPE ')'. The engine has one numeric type, so
    // INTEGER and its aliases map to `Integer` (truncating) and the float/number
    // spellings to `Float`; the coercion table itself lives in `value::cast`.
    fn cast_expr(&mut self) -> Result<Expr, String> {
        self.expect(&Tok::LParen)?;
        let expr = Box::new(self.expr()?);
        if !self.eat_kw("AS") {
            return Err("expected AS in CAST(expr AS TYPE)".into());
        }
        // Read the target type name, joining the two-word `LOCAL`/`ZONED` temporal
        // forms (`LOCAL DATETIME` → `local_datetime`, `ZONED TIME` → `zoned_time`),
        // matching the TS engine's `read_type_name`.
        let mut ty = self.ident()?;
        let lead = ty.to_ascii_lowercase();
        if (lead == "local" || lead == "zoned")
            && matches!(self.peek(), Some(Tok::Ident(w))
                if matches!(w.to_ascii_lowercase().as_str(), "datetime" | "time"))
        {
            let w = self.ident()?;
            ty = format!("{lead}_{}", w.to_ascii_lowercase());
        }
        // A TEMPORAL cast DESUGARS to the matching temporal constructor function
        // (`CAST(x AS DATE)` → `date(x)`), exactly as the TS engine does — `TIMESTAMP` is a
        // DATETIME alias. A scalar cast keeps the throwing `CastTarget` path below.
        let temporal_fn = match ty.to_ascii_lowercase().as_str() {
            "date" => Some("date"),
            "datetime" | "timestamp" => Some("datetime"),
            "local_datetime" => Some("local_datetime"),
            "local_time" => Some("local_time"),
            "zoned_time" => Some("zoned_time"),
            "zoned_datetime" => Some("zoned_datetime"),
            "duration" => Some("duration"),
            _ => None,
        };
        if let Some(fname) = temporal_fn {
            self.expect(&Tok::RParen)?;
            return Ok(Expr::Call {
                name: fname.to_string(),
                args: vec![*expr],
            });
        }
        let target = match ty.to_ascii_uppercase().as_str() {
            "INTEGER" | "INT" => CastTarget::Integer,
            "FLOAT" | "DOUBLE" | "REAL" | "NUMBER" | "NUMERIC" => CastTarget::Float,
            "STRING" | "VARCHAR" | "TEXT" | "CHAR" => CastTarget::String,
            "BOOL" | "BOOLEAN" => CastTarget::Boolean,
            "LIST" => CastTarget::List,
            other => return Err(format!("unknown CAST target type `{other}`")),
        };
        self.expect(&Tok::RParen)?;
        Ok(Expr::Cast { target, expr })
    }

    // property_exists := PROPERTY_EXISTS '(' var ',' key ')'. Both operands are
    // bare names: the variable resolves to a slot, the key stays a literal
    // property name. Presence-not-value — see `Expr::PropertyExists`.
    fn property_exists_expr(&mut self) -> Result<Expr, String> {
        self.expect(&Tok::LParen)?;
        let var = self.var("a variable")?;
        self.expect(&Tok::Comma)?;
        let key = self.member_name()?;
        self.expect(&Tok::RParen)?;
        match self.scope.get(&var) {
            Some(&slot) => Ok(Expr::PropertyExists { slot, key }),
            None => self.walk_read(&var, |of| match of {
                Expr::Slot(slot) => Ok(Expr::PropertyExists { slot, key }),
                _ => Err("property_exists takes a variable".into()),
            }),
        }
    }

    // exists := EXISTS '{' node ( rel [quant] node )* [WHERE pred] '}'
    // A correlated existence check: the pattern's first node must be a variable
    // already bound in the outer scope (the correlation), and the body extends
    // from it. A trailing WHERE is a sub-pattern predicate over the body scope.
    fn exists_expr(&mut self) -> Result<Expr, String> {
        // An UNCORRELATED body (references no outer variable) is a self-contained
        // existence check — `EXISTS { MATCH (x:N) MATCH (y:M) }` — run once.
        if self.subquery_is_uncorrelated() {
            let body = self.fresh_body(|_, body| Ok(body))?;
            return Ok(Expr::UncorrelatedExists {
                body: Box::new(optimized_body(body)),
            });
        }
        let (body, outer_width) = self.correlated_body(|_, body, _| Ok(body))?;
        Ok(Expr::Exists {
            body: Box::new(body),
            outer_width,
        })
    }

    /// True when the subquery body at `self.pos` (a `{`) references NO variable bound
    /// in the OUTER scope — i.e. it is self-contained (uncorrelated). Scans the
    /// balanced-brace body for any identifier that names an outer binding.
    fn subquery_is_uncorrelated(&self) -> bool {
        let mut depth = 0usize;
        let mut i = self.pos;
        while let Some(t) = self.toks.get(i) {
            match t {
                Tok::LBrace => depth += 1,
                Tok::RBrace => {
                    depth -= 1;
                    if depth == 0 {
                        return true;
                    }
                }
                Tok::Ident(s) | Tok::Quoted(s)
                    if self.scope.contains_key(s) || self.lets.iter().any(|(n, _)| n == s) =>
                {
                    return false
                }
                _ => {}
            }
            i += 1;
        }
        true
    }

    // count_subquery := COUNT '{' node ( rel [quant] node )* [WHERE pred] '}' — the
    // number of sub-matches per outer row (distinct from the `count(*)` aggregate,
    // which takes `(…)`). Same correlated body as EXISTS.
    /// Trailing `NOT NULL` modifier on an IS TYPED type — but not if the `NOT` begins
    /// a separate clause. Returns whether a `NOT NULL` was consumed.
    fn parse_typed_not_null(&mut self) -> bool {
        if self.peek_kw("NOT") {
            let save = self.pos;
            self.eat_kw("NOT");
            if self.eat_kw("NULL") {
                return true;
            }
            self.pos = save;
        }
        false
    }

    /// Parse a closed record schema `{ f :: TYPE [NOT NULL], … }` (the opening
    /// `RECORD` keyword already consumed) into a `Value::Record` mapping each field to
    /// a descriptor `List[category, not_null, nested_schema_or_null]`, the shape
    /// `record_matches_schema` checks. A field type may itself be a nested `RECORD
    /// { … }`. An empty `{}` is a closed record with no fields.
    fn parse_record_schema(&mut self) -> Result<Value, String> {
        self.expect(&Tok::LBrace)?;
        let mut fields: Vec<(GStr, Value)> = Vec::new();
        if !matches!(self.peek(), Some(Tok::RBrace)) {
            loop {
                let name = self.name("a record field name")?;
                self.expect(&Tok::Colon)?;
                self.expect(&Tok::Colon)?;
                let (category, nested): (&'static str, Value) = if self.peek_kw("RECORD")
                    && matches!(self.toks.get(self.pos + 1), Some(Tok::LBrace))
                {
                    self.eat_kw("RECORD");
                    ("record", self.parse_record_schema()?)
                } else {
                    (self.value_type_category()?, Value::Null)
                };
                let not_null = self.parse_typed_not_null();
                let desc = Value::List(vec![
                    Value::Str(category.into()),
                    Value::Bool(not_null),
                    nested,
                ]);
                fields.push((name.into(), desc));
                if !self.eat(&Tok::Comma) {
                    break;
                }
            }
        }
        self.expect(&Tok::RBrace)?;
        Ok(crate::value::make_record(fields))
    }

    /// Parse the `<value type>` of an `IS TYPED` predicate into the category string
    /// `scalar_is_typed` understands: the scalar/record/list vocabulary AND all six
    /// temporal categories (`DATE`, `DURATION`, and the two-word `LOCAL TIME` /
    /// `LOCAL DATETIME` / `ZONED TIME` / `ZONED DATETIME`). Only a closed
    /// `RECORD { … }` schema returns an error here — that case is left unhandled
    /// rather than answered wrong. An unrecognised keyword also errors, which is why
    /// `scalar_is_typed`'s `_ =>` arm cannot be reached through this parser.
    ///
    /// Item 2569 corrected this comment: it used to claim a temporal type errored too,
    /// which made six fully-wired arms look unreachable and so untestable.
    fn value_type_category(&mut self) -> Result<&'static str, String> {
        let ty = self.ident()?;
        Ok(match ty.to_ascii_uppercase().as_str() {
            "ANY" => {
                if self.peek_kw("RECORD") {
                    self.eat_kw("RECORD");
                    "record"
                } else {
                    "any"
                }
            }
            "RECORD" => {
                if matches!(self.peek(), Some(Tok::LBrace)) {
                    return Err("IS TYPED closed RECORD schema is not supported".into());
                }
                "record"
            }
            "INTEGER" | "INT" => "integer",
            "FLOAT" => "float",
            "STRING" => "string",
            "BOOLEAN" | "BOOL" => "bool",
            "LIST" => "list",
            "NULL" => "null",
            "DATE" => "date",
            "DURATION" => "duration",
            // Two-word temporal types: `LOCAL TIME`/`LOCAL DATETIME`, `ZONED
            // TIME`/`ZONED DATETIME`.
            "LOCAL" | "ZONED" => {
                let zoned = ty.eq_ignore_ascii_case("ZONED");
                let unit = self.ident()?;
                match (zoned, unit.to_ascii_uppercase().as_str()) {
                    (false, "TIME") => "local_time",
                    (false, "DATETIME") => "local_datetime",
                    (true, "TIME") => "zoned_time",
                    (true, "DATETIME") => "zoned_datetime",
                    _ => return Err(format!("IS TYPED {ty} {unit} is not supported")),
                }
            }
            other => return Err(format!("IS TYPED {other} is not supported")),
        })
    }

    fn count_subquery_expr(&mut self) -> Result<Expr, String> {
        if self.subquery_is_uncorrelated() {
            let body = self.fresh_body(|_, body| Ok(body))?;
            return Ok(Expr::UncorrelatedCount {
                body: Box::new(optimized_body(counted(body))),
            });
        }
        let (body, outer_width) = self.correlated_body(|_, body, _| Ok(body))?;
        Ok(Expr::CountSubquery {
            body: Box::new(body),
            outer_width,
        })
    }

    // value := VALUE '{' MATCH <pattern> RETURN <expr> '}' — a correlated scalar
    // subquery. `RETURN count(*)` lowers to a CountSubquery (a degree); any other
    // scalar expression (`RETURN b.name`) becomes a ScalarSubquery: the body's single
    // value per outer row (NULL when the body matches nothing).
    fn value_count_subquery_expr(&mut self) -> Result<Expr, String> {
        // An UNCORRELATED body is a self-contained query — build the whole thing
        // (pattern + RETURN projection/aggregate) and run it once.
        if self.subquery_is_uncorrelated() {
            let body = self.fresh_body(|p, body| {
                let items = p.value_return()?;
                Ok(apply_items(body, &items)?.0)
            })?;
            return Ok(Expr::UncorrelatedScalar {
                body: Box::new(optimized_body(body)),
            });
        }
        self.value_subquery()
    }

    // call := name '(' [ expr (',' expr)* ] ')'  — a scalar function.
    // Validates the name and arity here so `eval` only sees well-formed calls.
    fn call(&mut self, name: &str) -> Result<Expr, String> {
        self.expect(&Tok::LParen)?;
        // `TRIM` has the SQL spec grammar `TRIM([LEADING|TRAILING|BOTH] [char] FROM
        // src)` (as well as the plain `TRIM(src)`), which the generic comma-arg loop
        // can't parse — special-case it into the ordinary ltrim/rtrim/trim calls.
        if name.eq_ignore_ascii_case("trim") {
            return self.trim_call();
        }
        let mut args = Vec::new();
        if self.peek() != Some(&Tok::RParen) {
            loop {
                args.push(self.expr()?);
                if !self.eat(&Tok::Comma) {
                    break;
                }
            }
        }
        self.expect(&Tok::RParen)?;
        let lname = name.to_ascii_lowercase();
        if matches!(lname.as_str(), "size" | "cardinality") {
            if let Some(list) = args.first().and_then(group_slot).cloned() {
                args = vec![list];
            }
        }
        // Path accessors read the lineage sidecar, not a value — route them to
        // `Expr::PathAccess`. Their sole argument must be a path variable.
        // `cardinality` is POLYMORPHIC (list/string via the normal path below), but ISO
        // also defines it over a PATH — the count of nodes + edges. Route only the
        // path form to the accessor; a list/string arg falls through.
        let part = path_part(&lname).or((lname == "cardinality").then_some(PathPart::Cardinality));
        if let Some(part) = part {
            match args.as_slice() {
                [Expr::Path] => return Ok(Expr::PathAccess { part }),
                [value] if self.is_path_value(value) => return Ok(path_value_part(part, value)),
                _ if part == PathPart::Cardinality => {}
                _ => return Err(format!("{lname}() takes a path variable")),
            }
        }
        let arity_ok = match lname.as_str() {
            // 0 args (numeric constants)
            "e" | "pi" => args.is_empty(),
            // 1 arg
            "abs" | "sign" | "floor" | "ceil" | "ceiling" | "sqrt" | "exp" | "ln" | "log10"
            | "sin" | "cos" | "tan" | "asin" | "acos" | "atan" | "sinh" | "cosh" | "tanh"
            | "cot" | "degrees" | "radians" | "upper" | "lower" | "trim" | "size"
            | "cardinality" | "head" | "last"
            // Temporal component accessors carry the leading-underscore extension sigil
            // (`_year`), matching the TS engine; the bare ISO spellings are NOT in the grammar.
            | "_year" | "_month" | "_day" | "_hour" | "_minute" | "_second"
            // Non-finite CLASSIFIERS (leading-underscore extensions — NOT ISO). Total
            // boolean predicates over the IEEE-754 special values that GQL has no
            // literal or predicate for: `_is_nan`/`_is_infinite`/`_is_finite`. Never
            // null, never throw — a non-number argument is simply not that kind.
            | "_is_nan" | "_is_infinite" | "_is_finite" | "date"
            | "local_time" | "datetime" | "local_datetime" | "zoned_time" | "zoned_datetime"
            | "duration" | "to_integer" | "tointeger" | "to_float" | "tofloat" | "to_string"
            | "tostring" | "to_boolean" | "toboolean" | "char_length" | "character_length"
            | "byte_length" | "octet_length" | "reverse" | "tail" | "keys" | "labels" | "type"
            | "property_names" | "element_id" | "to_list" | "tolist" => args.len() == 1,
            // `round(x)` or `round(x, digits)`
            "round" => args.len() == 1 || args.len() == 2,
            // `list_sort(list)` / `(list, order)` / `(list, order, nullOrder)`
            "list_sort" => (1..=3).contains(&args.len()),
            // list algebra (2 args)
            "append" | "list_contains" | "list_union" | "difference" | "intersection" => {
                args.len() == 2
            }
            // 1 or 2 args (bare form trims whitespace; a 2nd arg is the char set)
            "ltrim" | "rtrim" | "btrim" => args.len() == 1 || args.len() == 2,
            // 2 args
            "starts_with" | "ends_with" | "contains" | "duration_between" | "nullif" | "log"
            | "power" | "mod" | "left" | "right" | "split" | "atan2" => args.len() == 2,
            // 2 or 3 args
            "range" => args.len() == 2 || args.len() == 3,
            // 3 args
            "replace" => args.len() == 3,
            // 2 or 3 args
            "substring" => args.len() == 2 || args.len() == 3,
            // variadic (≥1)
            "coalesce" => !args.is_empty(),
            // Prefixed so the FFI codes it `E_UNKNOWN_FUNCTION` (more specific than the
            // generic parse `E_SYNTAX`), matching the pure-TS engine — a caught error tells
            // the host it was an unknown name, not a malformed query.
            _ => return Err(format!("E_UNKNOWN_FUNCTION: unknown function `{name}`")),
        };
        if !arity_ok {
            return Err(format!(
                "{lname}() called with the wrong number of arguments"
            ));
        }
        Ok(Expr::Call { name: lname, args })
    }

    /// Parse the SQL-spec `TRIM` body — the `(` is already consumed. A leading
    /// `LEADING`/`TRAILING`/`BOTH` (default BOTH) selects the side and desugars to
    /// `ltrim`/`rtrim`/`trim`; an optional trim character precedes `FROM src`. So
    /// `TRIM(LEADING 'x' FROM s)` → `ltrim(s, 'x')` and `TRIM(s)` → `trim(s)`. The
    /// char, when present, is the SECOND argument, matching the TS engine.
    fn trim_call(&mut self) -> Result<Expr, String> {
        let fname = if self.eat_kw("LEADING") {
            "ltrim"
        } else if self.eat_kw("TRAILING") {
            "rtrim"
        } else {
            self.eat_kw("BOTH");
            "trim"
        };
        let args = if self.eat_kw("FROM") {
            // `TRIM([side] FROM src)` — whitespace trim, no char set.
            vec![self.expr()?]
        } else {
            let e1 = self.expr()?;
            if self.eat_kw("FROM") {
                // `TRIM([side] char FROM src)` — char is the 2nd arg.
                vec![self.expr()?, e1]
            } else {
                // Plain `TRIM(src)`.
                vec![e1]
            }
        };
        self.expect(&Tok::RParen)?;
        Ok(Expr::Call {
            name: fname.into(),
            args,
        })
    }
}

/// An open upper bound (`+`, `*`, `{n,}`) is genuinely unbounded — matching the TS engine's
/// transitive-closure semantics. Enumeration terminates anyway in Trail mode (a trail
/// can't repeat an edge, so its length is bounded by the edge count), and the trail
/// LIMIT is the anti-runaway guard: a closure too large to enumerate fails LOUDLY with
/// `E_RESOURCE_EXHAUSTED` rather than being silently truncated to a wrong answer (which a
/// hard 32-hop cap here did — it returned a subset of the real result set).
const MAX_VARLEN: u32 = u32::MAX;

/// Is the token an infix operator that would continue an expression after a parsed
/// aggregate (`count(*) <op> …`)? Used to tell a bare aggregate item from one
/// embedded in a larger projection expression.
fn is_operator_continuation(t: Option<&Tok>) -> bool {
    match t {
        Some(
            Tok::Plus
            | Tok::Minus
            | Tok::Star
            | Tok::Slash
            | Tok::Percent
            | Tok::Concat
            | Tok::Eq
            | Tok::Ne
            | Tok::Lt
            | Tok::Le
            | Tok::Gt
            | Tok::Ge
            | Tok::Dot
            | Tok::LBracket,
        ) => true,
        // Keyword operators (`OR`/`AND`/`XOR`/`IN`/`IS`).
        Some(Tok::Ident(s)) => {
            matches!(
                s.to_ascii_uppercase().as_str(),
                "OR" | "AND" | "XOR" | "IN" | "IS"
            )
        }
        _ => false,
    }
}

/// A default output-column name for an un-aliased item, resolving a bare variable
/// reference (`Expr::Slot`) back to the variable's name — so `WITH a` / `RETURN a`
/// carries the column under `a`, not `col0`. Falls back to `default_name` for
/// anything not tied to a single bound name.
impl Parser {
    fn item_name(&self, e: &Expr, first: usize) -> String {
        if let Expr::Slot(n) = e {
            if let Some((name, _)) = self.scope.iter().find(|(_, &slot)| slot == *n) {
                return name.clone();
            }
        }
        // An unaliased property access is named `binding.key` (the expression text,
        // e.g. `n.id`), matching the TS engine — not the bare property key `id`. Resolve the
        // binding's name from its slot; fall back to `default_name` for an unnamed slot.
        if let Expr::Prop { slot, key } = e {
            if let Some((var, _)) = self.scope.iter().find(|(_, &s)| s == *slot) {
                return format!("{var}.{key}");
            }
        }
        // A bare bound path (`RETURN p`) takes the path variable's name. There is
        // exactly one path per row (the lineage), so the single declared path var is it.
        if matches!(e, Expr::Path) {
            if let Some(name) = self.path_vars.iter().next() {
                return name.clone();
            }
        }
        // Owner ruling Q4 (item 3712): any other unaliased item is named by its source text as
        // written (`z.k + 1`, `count(*)`), as in TS, not `col<i>`.
        self.source_text(first)
    }
}

/// Map a temporal-literal keyword to its `Temporal` kind tag, or `None`. `TIME`
/// and `DATETIME` are the LOCAL (zone-less) forms.
fn temporal_tag(kw: &str) -> Option<&'static str> {
    Some(match kw.to_ascii_uppercase().as_str() {
        "DATE" => "date",
        "TIME" => "localtime",
        // `TIMESTAMP` is the TS engine's alias for a (local) DATETIME literal.
        "DATETIME" | "TIMESTAMP" => "datetime",
        "DURATION" => "duration",
        _ => return None,
    })
}

/// Map an ISO niladic current-datetime function to the temporal kind it reads the
/// `$__now` clock as: `current_timestamp`/`local_timestamp` → a local `datetime`,
/// `current_date` → a `date`, `current_time`/`local_time` → a local time-of-day
/// (`localtime`; null for a DATE `$__now`). Kept in step with the pure-TS desugaring
/// so the two engines stay byte-identical.
///
/// `local_time` is only niladic when argumentless — `local_time('13:47:09')` is the
/// constructor, which reaches this path with a `(`; the caller resolves the niladic
/// form from a bare identifier, so a constructor call never lands here.
fn current_temporal_kind(name: &str) -> Option<&'static str> {
    Some(match name {
        "current_timestamp" | "local_timestamp" => "datetime",
        "current_date" => "date",
        "current_time" | "local_time" => "localtime",
        _ => return None,
    })
}

/// Does `text` possibly invoke a niladic current-datetime function?
///
/// A now-function folds the host's `$__now` clock into the plan **at parse time** —
/// `Expr::Lit(temporal_ctor(now, kind))`, just above — so the plan of such a query is NOT a
/// function of the query text alone: two parses of identical text differ when the clock differs,
/// and a prepared parse (which runs with no params) folds it to `Lit(Null)` leaving no
/// `Expr::Param` for `bind_params` to fill. **Nothing may cache such a plan** — see
/// [`crate::parse_cache`], which refuses these texts outright.
///
/// Deliberately a case-insensitive SUBSTRING scan, so it can over-report and cannot
/// under-report: a property named `current_date` costs its query a cache slot and nothing else,
/// where a missed now-function would serve a stale clock. Kept in step with
/// [`current_temporal_kind`], which is the authority on the names.
pub(crate) fn text_may_read_clock(text: &str) -> bool {
    const NOW_FNS: [&str; 5] = [
        "current_timestamp",
        "local_timestamp",
        "current_date",
        "current_time",
        "local_time",
    ];

    let lower = text.to_ascii_lowercase();

    NOW_FNS.iter().any(|f| lower.contains(f))
}

/// Map a path-accessor function name to its `PathPart`, or `None` if it is not one.
/// The ISO GQL name for the edge list is `edges`; the Cypher-ism `relationships` is NOT
/// accepted (it is a non-ISO alias — use `edges`), so it falls through to an unknown
/// function, matching pure-TS.
fn path_part(name: &str) -> Option<PathPart> {
    Some(match name {
        "nodes" => PathPart::Nodes,
        "edges" => PathPart::Relationships,
        "path_length" => PathPart::Length,
        "elements" => PathPart::Elements,
        _ => return None,
    })
}

#[cfg(test)]
mod tests;

/// Item 3700: a fixed-length pattern lowered under a WRITTEN restrictive path mode (owner ruling 2026-12-09), and the
/// slots its distinctness predicate compares. A plain `MATCH` counts walks on a fixed-length pattern; `TRAIL`
/// forbids a repeated edge, `ACYCLIC` a repeated node, `SIMPLE` a repeated node except a closing `start == end`.
#[derive(Clone)]
struct FixedMode {
    mode: PathMode,
    edges: Vec<usize>,
    nodes: Vec<usize>,
    quantified: bool,
}

impl FixedMode {
    /// The pairwise `<>` conjunction the mode needs, or `None` when there is nothing to enforce (a quantified
    /// pattern, whose walker enforces it, or too few elements).
    fn distinctness(&self) -> Option<Expr> {
        if self.quantified {
            return None;
        }
        let (slots, skip_closing) = match self.mode {
            PathMode::Walk => return None,
            PathMode::Trail => (&self.edges, false),
            PathMode::Acyclic => (&self.nodes, false),
            PathMode::Simple => (&self.nodes, true),
        };
        let last = slots.len().saturating_sub(1);
        let mut pred: Option<Expr> = None;
        for i in 0..slots.len() {
            for j in (i + 1)..slots.len() {
                if skip_closing && i == 0 && j == last {
                    continue;
                }
                let ne = Expr::Compare {
                    op: CompareOp::Ne,
                    left: Box::new(Expr::Slot(slots[i])),
                    right: Box::new(Expr::Slot(slots[j])),
                };
                pred = Some(match pred {
                    None => ne,
                    Some(p) => Expr::And(Box::new(p), Box::new(ne)),
                });
            }
        }
        pred
    }
}
