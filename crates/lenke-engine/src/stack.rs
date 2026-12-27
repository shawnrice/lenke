//! Stacked transactions (docs/design/transactions.md): several open at once, over a base of confirmed data.
//!
//! An open transaction is a GUESS. Every read sees it, and it never becomes part of the base: it is rolled back, or it
//! is dropped when the base has the real data. All of them share ONE store transaction, whose undo log holds their
//! writes in order. Removing one, or writing to the base, undoes back to it and reruns the statements above it.

use crate::exec::{Executed, Rows};
use crate::ir::Plan;
use crate::ndjson::{field, json_str_array, json_string, params_from_obj, req, Json, Without};
use crate::store::blocks::Places;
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

/// A base being prepared beside the one that is shown, a few elements at a time, to replace it in one step.
struct NextBase {
    store: Store,
    /// The version it started from. An epoch above it belongs to something that differs from the shown base.
    since: u64,
    /// The node and edge slots that were put. The sweep deletes the others.
    seen: (Vec<bool>, Vec<bool>),
    /// How far the sweep is: edge slots first, then node slots.
    swept: (u32, u32),
    /// It keeps all that the base had, so there is nothing to sweep. Holds what [`next_add`] is to pass over.
    keep: Option<Without>,
    /// Where the nodes in the blocks read so far are.
    places: Places,
    /// Steps of [`Store::tidy`] that are done.
    tidied: usize,
}

/// What belongs to one store and not to its clones.
#[derive(Default)]
struct Own {
    next: Option<Box<NextBase>>,
    /// A replaced base, kept until the host has time to free it.
    replaced: Option<Box<Store>>,
}

impl Clone for Own {
    fn clone(&self) -> Self {
        Self::default()
    }
}

/// The stack of a store built with [`enable`].
#[derive(Clone)]
pub struct Stack {
    open: Vec<Open>,
    next_token: u64,
    phase: Phase,
    /// A guess's statement is executing: the only write allowed outside the base.
    executing: bool,
    own: Own,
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
            own: Own::default(),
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
        if store.has_writes() {
            // What is being prepared started from a base that is no longer the one shown.
            store.stack_mut().expect("a stacked store").own.next = None;
        }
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

// ----------------------------------------------------- replacing the whole base ---
//
// A full copy of the server's data can take seconds to write. So it is written to a copy of the base in parts, between
// which the host can do other work, and swapped in at once. An error drops the copy, so it needs no undo log.

const NO_NEXT: &str =
    "E_INVALID_GRAPH_OP: no new base is being prepared, or the base was written since it was begun";

/// Start preparing a new base. It begins as the base is now, so that what does not differ is not written. With `keep` the
/// base is only added to.
pub(crate) fn next_begin(store: &mut Store, keep: Option<Without>) -> Result<(), String> {
    let st = stack(store)?;
    st.expect(Phase::Idle, "replacing the base")?;
    st.own = Own::default();
    let mut next = store.clone();
    flatten(&mut next, true)?;
    next.keep_edge_ids();
    let since = next.version();
    let own = &mut stack(store)?.own;
    own.next = Some(Box::new(NextBase {
        store: next,
        since,
        seen: (Vec::new(), Vec::new()),
        swept: (0, 0),
        keep,
        places: Places::default(),
        tidied: 0,
    }));
    Ok(())
}

/// Put elements in the new base.
pub fn next_put(store: &mut Store, items: &[Json], skip_dangling: bool) -> Result<(), String> {
    let own = &mut stack(store)?.own;
    let mut next = own.next.take().ok_or(NO_NEXT)?;
    if next.swept != (0, 0) {
        return Err("E_INVALID_GRAPH_OP: the new base takes no more elements".into());
    }
    next.tidied = 0;
    for item in items {
        if skip_dangling && dangling(&next.store, item) {
            continue;
        }
        let Some((node, slot)) = write_element(&mut next.store, item, &mut Vec::new())? else {
            return Err(bad("a new base takes only `put`".into()));
        };
        let seen = if node {
            &mut next.seen.0
        } else {
            &mut next.seen.1
        };
        let slot = slot as usize;
        if seen.len() <= slot {
            seen.resize(slot + 1, false);
        }
        seen[slot] = true;
    }
    stack(store)?.own.next = Some(next);
    Ok(())
}

/// Add whole blocks to a new base that keeps what was there. It must have none of these elements yet, other than those it
/// was begun `without`, which are passed over.
pub fn next_add(store: &mut Store, blocks: &[u8]) -> Result<(), String> {
    let own = &mut stack(store)?.own;
    let mut next = own.next.take().ok_or(NO_NEXT)?;
    let Some(without) = &next.keep else {
        return Err("E_INVALID_GRAPH_OP: the new base was not begun to add to the old one".into());
    };
    next.tidied = 0;
    next.store
        .add_blocks(blocks, &mut next.places, without)
        .map_err(bad)?;
    stack(store)?.own.next = Some(next);
    Ok(())
}

/// Delete elements that were not put, looking at no more than `slots` of them. Whether that was the last. A base that keeps
/// what was there is instead made quick to read, one step at a time.
pub fn next_sweep(store: &mut Store, slots: u32) -> Result<bool, String> {
    let own = &mut stack(store)?.own;
    let mut next = own.next.take().ok_or(NO_NEXT)?;
    if next.keep.is_some() {
        let done = next.store.tidy(next.tidied);
        next.tidied += 1;
        own.next = Some(next);
        return Ok(done);
    }
    let unseen = |seen: &[bool], slot: u32| !seen.get(slot as usize).is_some_and(|s| *s);
    let st = &mut next.store;
    let (edges, nodes) = (st.edge_slots(), st.node_count() as u32);
    if next.swept.0 < edges {
        let to = edges.min(next.swept.0.saturating_add(slots));
        for e in next.swept.0..to {
            if unseen(&next.seen.1, e) && st.edge_is_live(e) {
                let (u, v) = st.edge_endpoints(e).expect("a live edge has endpoints");
                st.delete_edge(u, v, e);
            }
        }
        next.swept.0 = to;
    } else {
        let to = nodes.min(next.swept.1.saturating_add(slots));
        let gone: Vec<u32> = (next.swept.1..to)
            .filter(|n| unseen(&next.seen.0, *n) && st.is_alive(*n))
            .collect();
        // The edges left are ones that were put, and deleting the node would drop them without a sign.
        for n in &gone {
            if let Some(a) = st.out(*n).first().or_else(|| st.inc(*n).first()) {
                return Err(format!(
                    "E_MISSING_VERTEX: edge '{}': its node '{}' does not exist",
                    st.edge_ext_id_ref(a.eid).unwrap_or(""),
                    st.node_ext_id_ref(*n).unwrap_or("")
                ));
            }
        }
        st.delete_nodes(&gone);
        next.swept.1 = to;
    }
    let done = next.swept == (edges, nodes);
    stack(store)?.own.next = Some(next);
    Ok(done)
}

/// Show the new base instead of the old, dropping the transactions in `settles` and rerunning the others on top.
pub fn next_end(store: &mut Store, settles: &[u64]) -> Result<(), String> {
    let st = stack(store)?;
    st.expect(Phase::Idle, "replacing the base")?;
    let next = st.own.next.take().ok_or(NO_NEXT)?;
    if next.keep.is_none()
        && next.swept != (next.store.edge_slots(), next.store.node_count() as u32)
    {
        return Err("E_INVALID_GRAPH_OP: the new base has not been swept to its end".into());
    }
    base_begin(store)?;
    store.close_empty_transaction();
    let st = stack(store)?;
    st.phase = Phase::Idle;
    let mut open = std::mem::take(&mut st.open);
    open.retain(|o| !settles.contains(&o.token));
    let unused = if next.store.version() == next.since {
        next.store
    } else {
        let stack = store.take_stack();
        let old = store.replace_data(next.store, next.since);
        store.set_stack(stack);
        old
    };
    // Freeing it takes a while too.
    self::stack(store)?.own.replaced = Some(Box::new(unused));
    rerun(store, open);
    Ok(())
}

/// Drop what is being prepared and what was replaced.
pub fn next_free(store: &mut Store) -> Result<(), String> {
    stack(store)?.own = Own::default();
    Ok(())
}

// ------------------------------------------------------ writing the base by id ---

/// Apply `[{op, type, id, …}]` to the base, all or none. `put` replaces an element, `merge` sets only what it is given
/// and creates what is missing, `delete` removes it (and a node's edges) and accepts one that is already gone. With
/// `skip_dangling` an edge that names a node that does not exist is left out, and otherwise it is an error.
///
/// Returns the edges at nodes whose labels changed. Nothing about them did, but a reader that picks edges by the labels of
/// their nodes now sees others.
pub fn write_elements(
    store: &mut Store,
    items: &[Json],
    skip_dangling: bool,
) -> Result<Vec<String>, String> {
    stack(store)?.expect(Phase::Base, "put(), merge() and delete()")?;
    let mark = store.savepoint();
    let mut relabeled = Vec::new();
    let done = items.iter().try_for_each(|item| {
        if skip_dangling && dangling(store, item) {
            return Ok(());
        }
        write_element(store, item, &mut relabeled).map(|_| ())
    });
    if done.is_err() {
        store.rollback_to(mark);
    }
    done.map(|()| relabeled)
}

/// Whether it names an endpoint that does not exist.
fn dangling(store: &Store, item: &Json) -> bool {
    let Json::Obj(f) = item else { return false };
    ["from", "to"]
        .iter()
        .any(|end| matches!(field(f, end), Some(Json::Str(id)) if store.node_by_ext(id).is_none()))
}

/// Some elements of the base as NDJSON, by id, nodes first. One that does not exist is left out.
pub fn read_elements(
    store: &mut Store,
    nodes: &[String],
    edges: &[String],
) -> Result<String, String> {
    stack(store)?.expect(Phase::Base, "read()")?;
    Ok(crate::ndjson::elements(store, nodes, edges))
}

fn bad(e: String) -> String {
    if e.starts_with("E_") {
        e
    } else {
        format!("E_INVALID_VALUE: {e}")
    }
}

/// Write one element. For a `put`, which it is without an `op`, whether it is a node, and its slot.
///
/// The edges of a node whose labels it changes are added to `relabeled`.
fn write_element(
    store: &mut Store,
    item: &Json,
    relabeled: &mut Vec<String>,
) -> Result<Option<(bool, u32)>, String> {
    let Json::Obj(f) = item else {
        return Err(bad("an element must be an object".into()));
    };
    let text = |k: &str| {
        req(f, k)
            .and_then(json_string)
            .map_err(|e| bad(format!("element `{k}`: {e}")))
    };
    let op = match field(f, "op") {
        Some(_) => text("op")?,
        None => "put".into(),
    };
    let id = text("id")?;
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
        return Ok(None);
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
        let n = write_node(store, &id, labels, &props, put, relabeled);
        return Ok(put.then_some((true, n)));
    }
    let end = |k: &str| match field(f, k) {
        Some(j) => json_string(j)
            .map(Some)
            .map_err(|e| bad(format!("element `{k}`: {e}"))),
        None => Ok(None),
    };
    let e = write_edge(store, &id, labels, props, (end("from")?, end("to")?), put)?;
    Ok(put.then_some((false, e)))
}

fn write_node(
    store: &mut Store,
    id: &str,
    labels: Option<Vec<String>>,
    props: &[(String, Value)],
    put: bool,
    relabeled: &mut Vec<String>,
) -> u32 {
    let Some(n) = store.node_by_ext(id) else {
        let labels = labels.unwrap_or_default();
        let lrefs: Vec<&str> = labels.iter().map(String::as_str).collect();
        let prefs: Vec<(&str, Value)> =
            props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        return store.add_node_with_id(id, &lrefs, &prefs);
    };
    if let Some(want) = labels {
        let have = store.labels_of(n);
        for l in have.iter().filter(|l| !want.contains(l)) {
            store.remove_label(n, l);
        }
        for l in want.iter().filter(|l| !have.contains(l)) {
            store.add_label(n, l);
        }
        if have.iter().any(|l| !want.contains(l)) || want.iter().any(|l| !have.contains(l)) {
            let edges = store.out(n).iter().chain(store.inc(n).iter());
            relabeled.extend(
                edges.filter_map(|a| store.edge_ext_id_ref(a.eid).map(ToString::to_string)),
            );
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
    n
}

fn write_edge(
    store: &mut Store,
    id: &str,
    labels: Option<Vec<String>>,
    mut props: Vec<(String, Value)>,
    (from, to): (Option<String>, Option<String>),
    put: bool,
) -> Result<u32, String> {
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
            return Ok(e);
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
    Ok(e)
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
    let settles = || match field(f, "settles") {
        Some(Json::Arr(list)) => list.iter().map(token).collect::<Result<Vec<_>, _>>(),
        _ => Ok(Vec::new()),
    };
    let ids = |f: &[(String, Json)], k: &str| match field(f, k) {
        Some(list) => json_str_array(list).map_err(|e| ex(bad(format!("`{k}`: {e}")))),
        None => Ok(Vec::new()),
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
        "baseEnd" => base_end(store, flag("commit"), &settles()?)
            .map(|()| after(store))
            .map_err(ex),
        op @ ("write" | "nextPut") => match field(f, "elements") {
            Some(Json::Arr(items)) if op == "write" => {
                write_elements(store, items, flag("skipDangling")).map(|edges| {
                    let mut out = "{\"relabeled\":".to_string();
                    crate::ndjson::encode_str_array(&mut out, &edges);
                    out.push('}');
                    out
                })
            }
            Some(Json::Arr(items)) => next_put(store, items, flag("skipDangling")).map(|()| none()),
            _ => Err(bad("`elements` must be an array".into())),
        }
        .map_err(ex),
        "read" => read_elements(store, &ids(f, "nodes")?, &ids(f, "edges")?).map_err(ex),
        "nextBegin" => {
            let without = match field(f, "without") {
                Some(Json::Obj(w)) => Without {
                    nodes: ids(w, "nodes")?.into_iter().collect(),
                    edges: ids(w, "edges")?.into_iter().collect(),
                    gone: ids(w, "gone")?.into_iter().collect(),
                },
                _ => Without::default(),
            };
            next_begin(store, flag("keep").then_some(without))
                .map(|()| none())
                .map_err(ex)
        }
        "nextSweep" => {
            let slots = match field(f, "slots") {
                Some(Json::Num(n)) if *n >= 1.0 => *n as u32,
                _ => return Err(ex(bad("`slots` must be a positive number".into()))),
            };
            next_sweep(store, slots)
                .map(|done| format!("{{\"done\":{done}}}"))
                .map_err(ex)
        }
        "nextEnd" => next_end(store, &settles()?)
            .map(|()| after(store))
            .map_err(ex),
        "nextFree" => next_free(store).map(|()| none()).map_err(ex),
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
