//! Stacked transactions (docs/design/transactions.md): several open at once, over a base of confirmed data.
//!
//! An open transaction is a GUESS. Every read sees it, and it never becomes part of the base: it is rolled back, or it
//! is dropped when the base has the real data. All of them share ONE store transaction, whose undo log holds their
//! writes in order. Removing one, or writing to the base, undoes back to it and reruns the statements above it.

use crate::exec::{Executed, Rows};
use crate::ir::Plan;
use crate::ndjson::{field, json_str_array, json_string, params_from_obj, req, Json};
use crate::store::{validate_label, validate_prop_key, Savepoint, Store};
use crate::value::Value;

/// The surface language of a recorded statement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    Gql,
    Gremlin,
}

/// One write, kept so it can be rerun. The host's clock is among the parameters, so a rerun reads the same time.
#[derive(Clone)]
struct Statement {
    lang: Lang,
    text: String,
    params: Vec<(String, Value)>,
}

#[derive(Clone)]
struct Open {
    token: u64,
    /// Where its writes start in the store's undo log, and the version then. Stale while the base is being written.
    mark: (Savepoint, u64),
    statements: Vec<Statement>,
    /// Its last rerun failed, so none of it is applied. It keeps its place and is tried again at the next rerun.
    hidden: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Idle,
    /// The last of `open` is taking statements.
    Begin,
    /// `open` is undone and a plain transaction is open on the base.
    Base,
}

/// The stack of a store built with [`enable`].
#[derive(Clone)]
pub struct Stack {
    open: Vec<Open>,
    next_token: u64,
    phase: Phase,
    /// A guess's statement is executing: the only write allowed outside the base.
    executing: bool,
}

/// Why a statement failed. The two have different default error codes.
#[derive(Debug)]
pub enum RunError {
    Parse(String),
    Exec(String),
}

impl RunError {
    #[must_use]
    pub fn message(&self) -> &str {
        match self {
            RunError::Parse(e) | RunError::Exec(e) => e,
        }
    }
}

/// The external ids a transaction created and changed. A node's deletion does not list the edges that went with it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Touched {
    pub created_nodes: Vec<String>,
    pub created_edges: Vec<String>,
    pub changed_nodes: Vec<String>,
    pub changed_edges: Vec<String>,
    /// The nodes at the ends of the created edges, themselves created or not.
    pub attached_nodes: Vec<String>,
}

const NEEDS_ID: &str =
    "E_INVALID_GRAPH_OP: an element inserted by an open transaction needs a string `id` property: \
     an id assigned by the engine would change every time the transaction is rerun";

impl Stack {
    /// Whether a write may run now.
    #[must_use]
    pub fn writable(&self) -> bool {
        self.executing || self.phase == Phase::Base
    }

    /// Whether the base is being written: schema changes and bulk loads belong there only.
    #[must_use]
    pub fn in_base(&self) -> bool {
        self.phase == Phase::Base
    }

    fn expect(&self, phase: Phase, what: &str) -> Result<(), String> {
        if self.phase == phase {
            return Ok(());
        }
        Err(format!(
            "E_INVALID_GRAPH_OP: {what} {}",
            match self.phase {
                Phase::Idle => "is only possible inside base()",
                Phase::Begin => "is not possible while begin() is running",
                Phase::Base => "is not possible while base() is running",
            }
        ))
    }
}

fn stack(store: &mut Store) -> Result<&mut Stack, String> {
    store.stack_mut().ok_or_else(|| {
        "E_INVALID_GRAPH_OP: this graph was not created with stacked transactions".to_string()
    })
}

/// Refuse an insert without a string `id` when it would be rerun.
pub(crate) fn check_insert_id(store: &Store) -> Result<(), String> {
    if store.stack().is_some_and(|s| s.executing) {
        return Err(NEEDS_ID.into());
    }
    Ok(())
}

/// Make `store` stacked, for good. From here on it only takes writes through this module, enforces no declared
/// constraint, and keeps a hash index on `id`, without which every rerun of a `{id: $id}` match would scan its label.
pub fn enable(store: &mut Store) -> Result<(), String> {
    if store.in_transaction() {
        return Err("E_INVALID_GRAPH_OP: a transaction is already active".into());
    }
    if store.stack().is_none() {
        store.create_index("id");
        store.set_stack(Some(Box::new(Stack {
            open: Vec::new(),
            next_token: 1,
            phase: Phase::Idle,
            executing: false,
        })));
    }
    Ok(())
}

/// Open a transaction on top of the others and return its token. It takes statements through [`run`] until [`end`].
pub fn begin(store: &mut Store) -> Result<u64, String> {
    let st = stack(store)?;
    st.expect(Phase::Idle, "begin()")?;
    let token = st.next_token;
    st.next_token += 1;
    st.phase = Phase::Begin;
    push(store, token, Vec::new());
    Ok(token)
}

fn push(store: &mut Store, token: u64, statements: Vec<Statement>) {
    if !store.in_transaction() {
        store.begin();
    }
    let mark = (store.savepoint(), store.version());
    store.stack_mut().expect("a stacked store").open.push(Open {
        token,
        mark,
        statements,
        hidden: false,
    });
}

/// Run one statement of the transaction [`begin`] opened, and pass its result to `render`. A write is kept for reruns.
/// A failed statement changes nothing and is not kept.
pub fn run<T>(
    store: &mut Store,
    lang: Lang,
    text: &str,
    params: Vec<(String, Value)>,
    render: impl FnOnce(&Store, Executed) -> Result<T, String>,
) -> Result<T, RunError> {
    stack(store)
        .and_then(|s| {
            if s.phase == Phase::Begin {
                Ok(())
            } else {
                Err("E_INVALID_GRAPH_OP: the transaction is no longer taking statements".into())
            }
        })
        .map_err(RunError::Exec)?;
    let mark = (store.savepoint(), store.version());
    let done = apply(store, lang, text, &params).and_then(|out| {
        let write = matches!(out, Executed::Rows(_));
        render(store, out)
            .map(|t| (t, write))
            .map_err(RunError::Exec)
    });
    match done {
        Ok((t, write)) => {
            if write {
                let st = store.stack_mut().expect("a stacked store");
                let top = st.open.last_mut().expect("begin() pushed one");
                top.statements.push(Statement {
                    lang,
                    text: text.to_string(),
                    params,
                });
            }
            Ok(t)
        }
        Err(e) => {
            // A write that fails undoes itself; this is for one that panicked, or whose result could not be rendered.
            store.undo_forward(mark.0, mark.1);
            Err(e)
        }
    }
}

/// Parse and execute one statement as part of a guess.
fn apply(
    store: &mut Store,
    lang: Lang,
    text: &str,
    params: &[(String, Value)],
) -> Result<Executed, RunError> {
    let plan = caught(|| match lang {
        Lang::Gql => {
            let depth = store.limits().operator_chain as usize;
            crate::parse_cache::parse_for_run(text, params, depth)
        }
        Lang::Gremlin if params.is_empty() => crate::parse_cache::parse_gremlin_for_run(text),
        Lang::Gremlin => {
            Err("E_NOT_IMPLEMENTED: Gremlin query parameters are not implemented yet".into())
        }
    })
    .map_err(RunError::Parse)?;
    if matches!(plan, Plan::TxControl { .. }) {
        return Err(RunError::Exec(tx_control_refused()));
    }
    store.stack_mut().expect("a stacked store").executing = true;
    let out = caught(|| crate::exec::run_query(plan, store));
    store.stack_mut().expect("a stacked store").executing = false;
    out.map_err(RunError::Exec)
}

/// A panic inside a statement fails that statement, not the host.
fn caught<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f))
        .unwrap_or_else(|_| Err("query evaluation panicked".into()))
}

pub(crate) fn tx_control_refused() -> String {
    "E_INVALID_GRAPH_OP: a stacked graph takes writes through begin() and base(), not through its own transactions"
        .into()
}

/// Stop taking statements. `keep` leaves the transaction open and reports what it touched; otherwise nothing is kept.
pub fn end(store: &mut Store, keep: bool) -> Result<Touched, String> {
    let st = stack(store)?;
    if st.phase != Phase::Begin {
        return Err("E_INVALID_GRAPH_OP: no transaction is taking statements".into());
    }
    st.phase = Phase::Idle;
    let mark = st.open.last().expect("begin() pushed one").mark;
    if keep {
        return Ok(store.touched_since(mark.0));
    }
    st.open.pop();
    store.undo_forward(mark.0, mark.1);
    close_if_empty(store);
    Ok(Touched::default())
}

/// Roll back one transaction and rerun the ones after it. A token that is no longer open is a no-op: the base may have
/// settled it first.
pub fn rollback(store: &mut Store, token: u64) -> Result<(), String> {
    let st = stack(store)?;
    st.expect(Phase::Idle, "rollback()")?;
    let Some(at) = st.open.iter().position(|o| o.token == token) else {
        return Ok(());
    };
    let later = st.open.split_off(at + 1);
    let gone = st.open.pop().expect("position found it");
    store.undo_forward(gone.mark.0, gone.mark.1);
    rerun(store, later);
    Ok(())
}

/// Undo every open transaction and open a plain one on the base. Paired with [`base_end`].
pub fn base_begin(store: &mut Store) -> Result<(), String> {
    let st = stack(store)?;
    st.expect(Phase::Idle, "base()")?;
    st.phase = Phase::Base;
    if let Some(mark) = st.open.first().map(|o| o.mark) {
        store.undo_forward(mark.0, mark.1);
        store.close_empty_transaction();
    }
    store.begin();
    Ok(())
}

/// Finish [`base_begin`]. `commit` keeps the base's writes and drops the transactions in `settles`; otherwise the base
/// is as it was and `settles` is ignored. Either way every transaction still open is rerun.
pub fn base_end(store: &mut Store, commit: bool, settles: &[u64]) -> Result<(), String> {
    let st = stack(store)?;
    if st.phase != Phase::Base {
        return Err("E_INVALID_GRAPH_OP: base() is not running".into());
    }
    st.phase = Phase::Idle;
    let mut open = std::mem::take(&mut st.open);
    if commit {
        store.commit();
        open.retain(|o| !settles.contains(&o.token));
    } else {
        store.rollback();
    }
    rerun(store, open);
    Ok(())
}

/// Apply `list` again, in order, on top of what is there. All or nothing for each: one failed statement hides it.
fn rerun(store: &mut Store, list: Vec<Open>) {
    for o in list {
        push(store, o.token, Vec::new());
        let ok = o
            .statements
            .iter()
            .all(|s| apply(store, s.lang, &s.text, &s.params).is_ok());
        let st = store.stack_mut().expect("a stacked store");
        let top = st.open.last_mut().expect("just pushed");
        top.statements = o.statements;
        top.hidden = !ok;
        let mark = top.mark;
        if !ok {
            store.undo_forward(mark.0, mark.1);
        }
    }
    close_if_empty(store);
}

fn close_if_empty(store: &mut Store) {
    if store.stack().is_some_and(|s| s.open.is_empty()) {
        store.close_empty_transaction();
    }
}

/// The tokens of the transactions whose last rerun failed.
pub fn hidden(store: &Store) -> Vec<u64> {
    store.stack().map_or_else(Vec::new, |s| {
        s.open
            .iter()
            .filter(|o| o.hidden)
            .map(|o| o.token)
            .collect()
    })
}

/// Turn a CLONE of a stacked store into an ordinary one: its base alone, or everything a read sees.
pub fn flatten(copy: &mut Store, base_only: bool) -> Result<(), String> {
    let st = stack(copy)?;
    if base_only {
        st.expect(Phase::Idle, "copyBase()")?;
        if let Some(mark) = st.open.first().map(|o| o.mark) {
            copy.undo_forward(mark.0, mark.1);
            copy.close_empty_transaction();
        }
    }
    copy.set_stack(None);
    copy.keep_visible();
    Ok(())
}

// ------------------------------------------------------ writing the base by id ---

/// Apply `[{op, type, id, …}]` to the base, all or none. `put` replaces an element, `merge` sets only what it is given
/// and creates what is missing, `delete` removes it (and a node's edges) and accepts one that is already gone.
pub fn write_elements(store: &mut Store, items: &[Json]) -> Result<(), String> {
    stack(store)?.expect(Phase::Base, "put(), merge() and delete()")?;
    let mark = store.savepoint();
    let done = items.iter().try_for_each(|item| write_element(store, item));
    if done.is_err() {
        store.rollback_to(mark);
    }
    done
}

fn bad(e: String) -> String {
    if e.starts_with("E_") {
        e
    } else {
        format!("E_INVALID_VALUE: {e}")
    }
}

fn write_element(store: &mut Store, item: &Json) -> Result<(), String> {
    let Json::Obj(f) = item else {
        return Err(bad("an element must be an object".into()));
    };
    let text = |k: &str| {
        req(f, k)
            .and_then(json_string)
            .map_err(|e| bad(format!("element `{k}`: {e}")))
    };
    let (op, id) = (text("op")?, text("id")?);
    let node = match text("type")?.as_str() {
        "node" => true,
        "edge" => false,
        other => {
            return Err(bad(format!(
                "element `type` must be 'node' or 'edge', got '{other}'"
            )))
        }
    };
    if op == "delete" {
        if node {
            if let Some(n) = store.node_by_ext(&id) {
                store.delete_node(n);
            }
        } else if let Some(e) = store.edge_by_ext(&id) {
            let (u, v) = store.edge_endpoints(e).expect("a live edge has endpoints");
            store.delete_edge(u, v, e);
        }
        return Ok(());
    }
    let put = op == "put";
    let labels = match field(f, "labels") {
        Some(j) => Some(json_str_array(j).map_err(|e| bad(format!("element `labels`: {e}")))?),
        None if put => Some(Vec::new()),
        None => None,
    };
    for l in labels.iter().flatten() {
        validate_label(l)?;
    }
    let mut props = match field(f, "properties") {
        Some(j) => params_from_obj(j).map_err(bad)?,
        None => Vec::new(),
    };
    for (k, v) in &props {
        validate_prop_key(k)?;
        if k == "id" && !matches!(v, Value::Str(s) if **s == *id) {
            return Err(bad(format!(
                "element '{id}' has an `id` property that is not its id"
            )));
        }
    }
    // The `id` property is what `{id: $id}` matches, so every element written here has it, as an INSERT's does.
    if !props.iter().any(|(k, _)| k == "id") {
        props.push(("id".into(), Value::Str(id.as_str().into())));
    }
    if node {
        write_node(store, &id, labels, &props, put);
        return Ok(());
    }
    let end = |k: &str| match field(f, k) {
        Some(j) => json_string(j)
            .map(Some)
            .map_err(|e| bad(format!("element `{k}`: {e}"))),
        None => Ok(None),
    };
    write_edge(store, &id, labels, props, (end("from")?, end("to")?), put)
}

fn write_node(
    store: &mut Store,
    id: &str,
    labels: Option<Vec<String>>,
    props: &[(String, Value)],
    put: bool,
) {
    let Some(n) = store.node_by_ext(id) else {
        let labels = labels.unwrap_or_default();
        let lrefs: Vec<&str> = labels.iter().map(String::as_str).collect();
        let prefs: Vec<(&str, Value)> =
            props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        store.add_node_with_id(id, &lrefs, &prefs);
        return;
    };
    if let Some(want) = labels {
        let have = store.labels_of(n);
        for l in have.iter().filter(|l| !want.contains(l)) {
            store.remove_label(n, l);
        }
        for l in want.iter().filter(|l| !have.contains(l)) {
            store.add_label(n, l);
        }
    }
    if put {
        for k in store.prop_keys() {
            if store.has_prop(n, &k) && !props.iter().any(|(p, _)| *p == k) {
                store.remove_prop(n, &k);
            }
        }
    }
    for (k, v) in props {
        // An unchanged value is not written, so a live query that reads it is not rerun.
        if !(store.has_prop(n, k) && Store::same_stored(&store.prop(n, k), v)) {
            store.set_prop(n, k, v.clone());
        }
    }
}

fn write_edge(
    store: &mut Store,
    id: &str,
    labels: Option<Vec<String>>,
    mut props: Vec<(String, Value)>,
    (from, to): (Option<String>, Option<String>),
    put: bool,
) -> Result<(), String> {
    let old = store.edge_by_ext(id);
    let had = old.and_then(|e| store.edge_endpoints(e));
    let node = |ext: Option<&String>, was: Option<u32>, side: &str| match ext {
        Some(x) => store.node_by_ext(x).ok_or_else(|| {
            format!("E_MISSING_VERTEX: edge '{id}': its `{side}` node '{x}' does not exist")
        }),
        None if put => Err(bad(format!("edge '{id}' needs `{side}`"))),
        None => was.ok_or_else(|| {
            bad(format!(
                "edge '{id}' does not exist yet, so it needs `{side}`"
            ))
        }),
    };
    let ends = (
        node(from.as_ref(), had.map(|h| h.0), "from")?,
        node(to.as_ref(), had.map(|h| h.1), "to")?,
    );
    let types = labels.unwrap_or_else(|| old.map_or_else(Vec::new, |e| store.edge_labels_of(e)));
    if types.is_empty() {
        return Err(bad(format!("edge '{id}' needs a type in `labels`")));
    }
    let kept = |store: &Store, e: u32| -> Vec<String> {
        store
            .edge_prop_keys()
            .into_iter()
            .filter(|k| store.has_edge_prop(e, k))
            .collect()
    };
    if let Some(e) = old {
        if had == Some(ends) && store.edge_labels_of(e) == types {
            if put {
                for k in kept(store, e) {
                    if !props.iter().any(|(p, _)| *p == k) {
                        store.remove_edge_prop(e, &k);
                    }
                }
            }
            for (k, v) in props {
                if !(store.has_edge_prop(e, &k) && Store::same_stored(&store.edge_prop(e, &k), &v))
                {
                    store.set_edge_prop(e, &k, v);
                }
            }
            return Ok(());
        }
        // An edge cannot move or change type in place.
        if !put {
            for k in kept(store, e) {
                if !props.iter().any(|(p, _)| *p == k) {
                    let v = store.edge_prop(e, &k);
                    props.push((k, v));
                }
            }
        }
        let (u, v) = had.expect("a live edge has endpoints");
        store.delete_edge(u, v, e);
    }
    let e = store.add_edge_with_id(id, ends.0, ends.1, &types[0]);
    let extra: Vec<&str> = types[1..].iter().map(String::as_str).collect();
    store.set_edge_extra_labels(e, &extra);
    for (k, v) in props {
        store.set_edge_prop(e, &k, v);
    }
    Ok(())
}

// ------------------------------------------------------------- the ABI command ---

/// The `stack` command: `{"op": …}` in, JSON out (see docs/abi.md).
pub fn command(store: &mut Store, input: &str) -> Result<String, RunError> {
    let ex = RunError::Exec;
    let parsed = crate::ndjson::parse_json(input).map_err(|e| ex(bad(e)))?;
    let Json::Obj(f) = &parsed else {
        return Err(ex(bad("the stack payload must be an object".into())));
    };
    let text = |k: &str| req(f, k).and_then(json_string).map_err(|e| ex(bad(e)));
    let flag = |k: &str| matches!(field(f, k), Some(Json::Bool(true)));
    let token = |j: &Json| match j {
        Json::Num(x) if x.fract() == 0.0 && *x > 0.0 => Ok(*x as u64),
        _ => Err(ex(bad(
            "a transaction token must be a positive integer".into()
        ))),
    };
    let none = || "{}".to_string();
    let after = |store: &Store| {
        let list: Vec<String> = hidden(store).iter().map(u64::to_string).collect();
        format!("{{\"hidden\":[{}]}}", list.join(","))
    };
    match text("op")?.as_str() {
        "enable" => enable(store).map(|()| none()).map_err(ex),
        "begin" => begin(store)
            .map(|t| format!("{{\"token\":{t}}}"))
            .map_err(ex),
        "run" => {
            let lang = match text("lang")?.as_str() {
                "gql" => Lang::Gql,
                "gremlin" => Lang::Gremlin,
                other => return Err(ex(bad(format!("unknown language '{other}'")))),
            };
            let params = match field(f, "params") {
                Some(p) => params_from_obj(p).map_err(|e| ex(bad(e)))?,
                None => Vec::new(),
            };
            run(store, lang, &text("text")?, params, |store, out| {
                match (lang, out) {
                    (Lang::Gql, Executed::Rows(r)) => Ok(crate::json::gql_rows_json(&r)),
                    (Lang::Gremlin, Executed::Rows(r)) => Ok(crate::json::gremlin_results_json(&r)),
                    (Lang::Gql, Executed::Read(p)) => crate::exec::try_run_gql_json(&p, store),
                    (Lang::Gremlin, Executed::Read(p)) => {
                        crate::exec::try_run_gremlin_json(&p, store)
                    }
                }
            })
        }
        "end" => end(store, flag("keep"))
            .map(|t| touched_json(&t))
            .map_err(ex),
        "rollback" => {
            let t = token(req(f, "token").map_err(|e| ex(bad(e)))?)?;
            rollback(store, t).map(|()| after(store)).map_err(ex)
        }
        "baseBegin" => base_begin(store).map(|()| none()).map_err(ex),
        "baseEnd" => {
            let settles = match field(f, "settles") {
                Some(Json::Arr(list)) => list.iter().map(token).collect::<Result<Vec<_>, _>>()?,
                _ => Vec::new(),
            };
            base_end(store, flag("commit"), &settles)
                .map(|()| after(store))
                .map_err(ex)
        }
        "write" => match field(f, "elements") {
            Some(Json::Arr(items)) => write_elements(store, items).map(|()| none()).map_err(ex),
            _ => Err(ex(bad("`elements` must be an array".into()))),
        },
        "flatten" => flatten(store, flag("base")).map(|()| none()).map_err(ex),
        other => Err(ex(bad(format!("unknown stack op '{other}'")))),
    }
}

fn touched_json(t: &Touched) -> String {
    let mut out = String::new();
    for (key, nodes, edges) in [
        ("{\"created\"", &t.created_nodes, &t.created_edges),
        (",\"changed\"", &t.changed_nodes, &t.changed_edges),
    ] {
        out.push_str(key);
        out.push_str(":{\"nodes\":");
        crate::ndjson::encode_str_array(&mut out, nodes);
        out.push_str(",\"edges\":");
        crate::ndjson::encode_str_array(&mut out, edges);
        out.push('}');
    }
    out.push_str(",\"attached\":");
    crate::ndjson::encode_str_array(&mut out, &t.attached_nodes);
    out.push('}');
    out
}

/// A statement's materialized rows, for a caller inside the crate.
pub fn rows(store: &Store, out: Executed) -> Result<Rows, String> {
    match out {
        Executed::Rows(r) => Ok(r),
        Executed::Read(p) => crate::exec::try_run(&p, store),
    }
}

#[cfg(test)]
mod tests;
