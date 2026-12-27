//! A graph as BLOCKS: a few thousand elements at a time, each property a column. It is the quick way to write a base out
//! and to add it to another, because nothing is parsed and columns are copied whole. A block is made and added in about
//! a millisecond, so a host can do other work in between.
//!
//! ```text
//! block   = length of the rest u32 | 0 | in all: nodes u32, edges u32
//!                                      | known: numbers, strings | numbers, ids: strings | sets | columns     nodes
//!         | length of the rest u32 | 1 | from: numbers | to: numbers | ids: strings      | sets | columns     edges
//! numbers = count u32 | u32 each
//! strings = numbers, where each string ends | length u32 | all of them as UTF-8
//! sets    = count u32 | (count u32 | label each) each | numbers, the set of each row
//! columns = count u32 | (key | kind u8 | state u8 of each row | the values of rows in state 1) each
//! ```
//!
//! All integers are little-endian. A node is numbered by its slot in the graph that was written, and an edge names its
//! nodes by that number. `known` are nodes that the reader has already: the first half of the graph, when this is the
//! rest. `in all` is how large the graph gets, or 0 for not known: tables that grow a step at a time are copied each
//! time, and with many nodes one of those steps takes tens of milliseconds. A row's state is 0 without the property, 1 with a value and 2 with a null. An edge's set has its type first.

#[cfg(test)]
pub(crate) mod tests;

use std::collections::HashMap;

use super::{
    resolve_path, validate_label, validate_prop_key, Adj, Column, EdgeIds, EdgeMap, OrdVal, Store,
    U32Map, CSR_STEPS,
};
use crate::binary::{Reader, Writer};
use crate::gstr::GStr;
use crate::ndjson::Without;
use crate::value::{group_key, Value};

const NODES: u8 = 0;
const EDGES: u8 = 1;

const NUM: u8 = 0;
const STR: u8 = 1;
const BOOL: u8 = 2;
/// Any other value, or values of several kinds.
const ANY: u8 = 3;

const ABSENT: u8 = 0;
const VALUE: u8 = 1;
const NULL: u8 = 2;

/// No more than this many elements get their space at once, because a damaged number must not ask for all memory.
const RESERVE: usize = 1 << 22;

/// Slots looked at for one block. Passing over nodes that are not wanted takes time as well.
const SLOTS: u32 = 1 << 14;

// ------------------------------------------------------------------- writing ---

/// Half of a graph: the nodes that have one of some labels and the edges among them, or everything else.
struct Only {
    /// By label id, whether it is one of them.
    labels: Vec<bool>,
    rest: bool,
}

impl Only {
    fn is_first(&self, store: &Store, node: u32) -> bool {
        let ids = store.label_ids_of(node);
        ids.iter().any(|l| self.labels[*l as usize])
    }
}

/// About how many bytes a value takes.
fn weight(v: &Value) -> usize {
    match v {
        Value::Str(s) => 4 + s.len(),
        Value::List(items) => 5 + items.iter().map(weight).sum::<usize>(),
        Value::Record(fields) => {
            let field = |(k, v): &(GStr, Value)| 4 + k.len() + weight(v);
            5 + fields.iter().map(field).sum::<usize>()
        }
        Value::Map(pairs) => {
            let pair = |(k, v): &(Value, Value)| weight(k) + weight(v);
            5 + pairs.iter().map(pair).sum::<usize>()
        }
        _ => 9,
    }
}

fn numbers(w: &mut Writer, list: &[u32]) {
    w.u32(list.len());
    for n in list {
        w.u32(*n as usize);
    }
}

fn strings<'a>(w: &mut Writer, list: impl Iterator<Item = &'a str> + Clone) {
    let mut end = 0;
    let ends: Vec<u32> = list
        .clone()
        .map(|s| {
            end += s.len() as u32;
            end
        })
        .collect();
    numbers(w, &ends);
    w.u32(end as usize);
    for s in list {
        w.bytes(s.as_bytes());
    }
}

/// The distinct label lists, and which one each row has. Neighbouring rows mostly have the same.
fn sets<'a>(w: &mut Writer, rows: impl Iterator<Item = Vec<&'a str>>) {
    let mut known: HashMap<Vec<&str>, u32> = HashMap::new();
    let mut list: Vec<Vec<&str>> = Vec::new();
    let mut of_row: Vec<u32> = Vec::new();
    for labels in rows {
        let set = match of_row.last() {
            Some(last) if list[*last as usize] == labels => *last,
            _ => *known.entry(labels).or_insert_with_key(|labels| {
                list.push(labels.clone());
                list.len() as u32 - 1
            }),
        };
        of_row.push(set);
    }
    w.u32(list.len());
    for labels in &list {
        w.u32(labels.len());
        for l in labels {
            w.str(l);
        }
    }
    numbers(w, &of_row);
}

/// A column's rows, if any of them has the property.
fn node_column(w: &mut Writer, key: &str, col: &Column, rows: &[u32]) -> bool {
    let (present, nulls) = col.presence_bits();
    let state = |r: &u32| {
        let r = *r as usize;
        if nulls.get(r) == Some(&true) || (present[r] && !col.has_value_at(r)) {
            NULL
        } else if present[r] {
            VALUE
        } else {
            ABSENT
        }
    };
    let states: Vec<u8> = rows.iter().map(state).collect();
    if states.iter().all(|s| *s == ABSENT) {
        return false;
    }
    w.str(key);
    let valued = || {
        let of = rows.iter().zip(&states).filter(|(_, s)| **s == VALUE);
        of.map(|(r, _)| *r as usize)
    };
    let mut head = |kind: u8| {
        w.u8(kind);
        w.bytes(&states);
    };
    match col {
        Column::Num { data, .. } => {
            head(NUM);
            valued().for_each(|r| w.f64(data[r]));
        }
        Column::Str { data, .. } => {
            head(STR);
            strings(
                w,
                valued().map(|r| &*data[r]).collect::<Vec<_>>().into_iter(),
            );
        }
        Column::Dict { dict, codes, .. } => {
            head(STR);
            let text = valued().map(|r| &*dict[codes[r] as usize]);
            strings(w, text.collect::<Vec<_>>().into_iter());
        }
        Column::Bool { data, .. } => {
            head(BOOL);
            valued().for_each(|r| w.u8(u8::from(data[r])));
        }
        Column::Temporal { .. } | Column::Gen { .. } => {
            head(ANY);
            valued().for_each(|r| w.value(&col.read(r)));
        }
    }
    true
}

fn edge_column(w: &mut Writer, key: &str, map: &EdgeMap, rows: &[u32]) -> bool {
    let cells: Vec<Option<&Value>> = rows.iter().map(|e| map.get(e)).collect();
    if cells.iter().all(Option::is_none) {
        return false;
    }
    w.str(key);
    let valued = || cells.iter().flatten().filter(|v| !v.is_null());
    let kind = if valued().all(|v| matches!(v, Value::Num(_))) {
        NUM
    } else if valued().all(|v| matches!(v, Value::Str(_))) {
        STR
    } else if valued().all(|v| matches!(v, Value::Bool(_))) {
        BOOL
    } else {
        ANY
    };
    w.u8(kind);
    for cell in &cells {
        w.u8(cell.map_or(ABSENT, |v| if v.is_null() { NULL } else { VALUE }));
    }
    if kind == STR {
        let text = valued().filter_map(|v| match v {
            Value::Str(s) => Some(&**s),
            _ => None,
        });
        strings(w, text.collect::<Vec<_>>().into_iter());
        return true;
    }
    for v in valued() {
        match v {
            Value::Num(x) if kind == NUM => w.f64(*x),
            Value::Bool(b) if kind == BOOL => w.u8(u8::from(*b)),
            v => w.value(v),
        }
    }
    true
}

/// Write the columns that `put` does not pass over, after their number.
fn columns<T>(w: &mut Writer, cols: &[T], mut put: impl FnMut(&mut Writer, &T) -> bool) {
    let at = w.len();
    w.u32(0);
    let written = cols.iter().filter(|c| put(w, c)).count();
    w.set_u32(at, written);
}

/// The block of about `max` bytes that starts at place `at`, and where the next one starts (`None` after the last). The
/// blocks in order, from 0, are the whole graph. The store must not be written in between.
///
/// With `only` as `(labels, false)`, the whole is the nodes that have one of the labels and the edges among them, and
/// with `(labels, true)` it is everything else.
///
/// A place is a node slot, twice: `0..n` for the nodes, then `n..2n` for their outgoing edges.
#[must_use]
pub fn block(
    store: &Store,
    at: u32,
    max: usize,
    only: Option<(&[String], bool)>,
) -> (Vec<u8>, Option<u32>) {
    let only = only.map(|(labels, rest)| Only {
        labels: store
            .label_names_table()
            .iter()
            .map(|l| labels.contains(l))
            .collect(),
        rest,
    });
    let n = store.node_count() as u32;
    let mut w = Writer::new();
    w.u32(0);
    let next = if at < n {
        nodes(store, &mut w, at, max, only.as_ref())
    } else {
        n + edges(store, &mut w, at - n, max, only.as_ref())
    };
    let length = w.len() - 4;
    w.set_u32(0, length);
    (w.finish(), (next < n.saturating_mul(2)).then_some(next))
}

fn nodes(store: &Store, w: &mut Writer, at: u32, max: usize, only: Option<&Only>) -> u32 {
    let keys = store.prop_keys();
    let cols: Vec<(&String, &Column)> = keys
        .iter()
        .filter_map(|k| store.column(k).map(|c| (k, c)))
        .collect();
    let stop = (store.node_count() as u32).min(at.saturating_add(SLOTS));
    let (mut known, mut rows, mut size, mut at) = (Vec::new(), Vec::new(), 0, at);
    while at < stop && size < max {
        if store.is_alive(at) {
            let first = only.is_some_and(|o| o.is_first(store, at));
            size += 12 + store.node_ext_id_ref(at).map_or(0, str::len);
            if first == only.is_some_and(|o| !o.rest) {
                rows.push(at);
                let r = at as usize;
                for (_, col) in &cols {
                    size += match col {
                        Column::Str { data, .. } => 5 + data[r].len(),
                        Column::Dict { dict, codes, .. } => {
                            5 + dict.get(codes[r] as usize).map_or(0, |s| s.len())
                        }
                        Column::Gen { data, .. } => 1 + weight(&data[r]),
                        _ => 9,
                    };
                }
            } else if first {
                known.push(at);
            }
        }
        at += 1;
    }
    w.u8(NODES);
    let is_whole = only.is_none_or(|o| o.rest);
    for count in [store.live_node_count(), store.live_edge_count()] {
        w.u32(if is_whole { count } else { 0 });
    }
    for list in [&known, &rows] {
        numbers(w, list);
        let id = |n: &u32| store.node_ext_id_ref(*n).unwrap_or("");
        strings(w, list.iter().map(id));
    }
    let names = store.label_names_table();
    let of = |n: &u32| {
        let ids = store.label_ids_of(*n).iter();
        ids.map(|l| names[*l as usize].as_str()).collect()
    };
    sets(w, rows.iter().map(of));
    columns(w, &cols, |w, (key, col)| node_column(w, key, col, &rows));
    at
}

fn edges(store: &Store, w: &mut Writer, at: u32, max: usize, only: Option<&Only>) -> u32 {
    let keys = store.edge_prop_keys();
    let cols: Vec<(&String, &EdgeMap)> = keys
        .iter()
        .filter_map(|k| store.edge_prop_map(k).map(|m| (k, m)))
        .collect();
    let stop = (store.node_count() as u32).min(at.saturating_add(SLOTS));
    let (mut from, mut to, mut rows): (Vec<u32>, Vec<u32>, Vec<u32>) = Default::default();
    let (mut size, mut at) = (0, at);
    while at < stop && size < max {
        if store.is_alive(at) {
            let starts_first = only.is_some_and(|o| o.is_first(store, at));
            for a in store.out(at) {
                let first = starts_first && only.is_some_and(|o| o.is_first(store, a.nbr));
                if first != only.is_some_and(|o| !o.rest) {
                    continue;
                }
                from.push(at);
                to.push(a.nbr);
                rows.push(a.eid);
                size += 16 + store.edge_ext_id_ref(a.eid).map_or(0, str::len);
                for (_, map) in &cols {
                    size += map.get(&a.eid).map_or(1, weight);
                }
            }
        }
        at += 1;
    }
    w.u8(EDGES);
    numbers(w, &from);
    numbers(w, &to);
    let id = |e: &u32| store.edge_ext_id_ref(*e).unwrap_or("");
    strings(w, rows.iter().map(id));
    let types = store.etype_names_by_id();
    sets(
        w,
        rows.iter().map(|e| {
            let (first, more) = store.edge_label_ids(*e);
            let ids = first.iter().chain(more);
            ids.filter_map(|t| types[*t as usize]).collect()
        }),
    );
    columns(w, &cols, |w, (key, map)| edge_column(w, key, map, &rows));
    at
}

// ------------------------------------------------------------------- reading ---

/// Where the nodes of the graph that was written are in the one that is read into. In pages, because a damaged number must
/// not make it huge.
#[derive(Default)]
pub(crate) struct Places(U32Map<Box<[u32; PAGE]>>);

const PAGE: usize = 1 << 10;
/// Not read, and not known either.
const NOWHERE: u32 = u32::MAX;
/// Deleted since the blocks were written, so its edges are too.
const GONE: u32 = u32::MAX - 1;

impl Places {
    fn set(&mut self, from: u32, to: u32) {
        let page = self.0.entry(from / PAGE as u32);
        page.or_insert_with(|| Box::new([NOWHERE; PAGE]))[from as usize % PAGE] = to;
    }

    fn get(&self, from: u32) -> u32 {
        let page = self.0.get(&(from / PAGE as u32));
        page.map_or(NOWHERE, |p| p[from as usize % PAGE])
    }
}

fn damaged(what: &str) -> String {
    format!("the block is damaged: {what}")
}

fn read_numbers(r: &mut Reader) -> Result<Vec<u32>, String> {
    let n = r.count()?;
    let bytes = r.take(n.checked_mul(4).ok_or_else(|| damaged("too long"))?)?;
    let (numbers, _) = bytes.as_chunks();
    Ok(numbers.iter().map(|b| u32::from_le_bytes(*b)).collect())
}

fn read_strings<'a>(r: &mut Reader<'a>, rows: usize) -> Result<Vec<&'a str>, String> {
    let ends = read_numbers(r)?;
    let text = r.str()?;
    if ends.len() != rows {
        return Err(damaged("not one string for each row"));
    }
    let mut at = 0;
    ends.iter()
        .map(|end| {
            let s = text.get(at..*end as usize);
            at = *end as usize;
            s.ok_or_else(|| damaged("a string that is not in the text"))
        })
        .collect()
}

/// The label lists, and the one of each row.
type Sets<'a> = (Vec<Vec<&'a str>>, Vec<u32>);

fn read_sets<'a>(r: &mut Reader<'a>, rows: usize) -> Result<Sets<'a>, String> {
    let n = r.count()?;
    let mut list = Vec::with_capacity(n);
    for _ in 0..n {
        let labels = (0..r.count()?)
            .map(|_| r.str())
            .collect::<Result<Vec<_>, _>>()?;
        labels.iter().try_for_each(|l| validate_label(l))?;
        list.push(labels);
    }
    let of_row = read_numbers(r)?;
    if of_row.len() != rows || of_row.iter().any(|s| *s as usize >= n) {
        return Err(damaged("a row without its labels"));
    }
    Ok((list, of_row))
}

/// One property of the rows, in the form a store keeps it.
fn read_column(r: &mut Reader, rows: usize) -> Result<Column, String> {
    let kind = r.u8()?;
    let states = r.take(rows)?;
    let present: Vec<bool> = states.iter().map(|s| *s == VALUE).collect();
    let nulls: Vec<bool> = states.iter().map(|s| *s == NULL).collect();
    let values = present.iter().filter(|p| **p).count();
    Ok(match kind {
        NUM => {
            let bytes = r.take(values.checked_mul(8).ok_or_else(|| damaged("too long"))?)?;
            let (numbers, _) = bytes.as_chunks();
            let numbers = numbers.iter().map(|b| f64::from_le_bytes(*b));
            let data = spread(&present, numbers, 0.0);
            Column::Num {
                data,
                present,
                nulls,
            }
        }
        STR => {
            let text = read_strings(r, values)?;
            let data = spread(&present, text.into_iter().map(GStr::from), GStr::from(""));
            Column::Str {
                data,
                present,
                nulls,
            }
        }
        BOOL => {
            let bytes = r.take(values)?;
            let data = spread(&present, bytes.iter().map(|b| *b != 0), false);
            Column::Bool {
                data,
                present,
                nulls,
            }
        }
        ANY => {
            let values = (0..values)
                .map(|_| r.value())
                .collect::<Result<Vec<_>, _>>()?;
            let data = spread(&present, values.into_iter(), Value::Null);
            // It keeps a null as a value.
            let present = states.iter().map(|s| *s != ABSENT).collect();
            Column::Gen { data, present }
        }
        _ => return Err(damaged("an unknown kind of column")),
    })
}

/// The values, each at its row, and `none` at the others.
fn spread<T: Clone>(present: &[bool], mut values: impl Iterator<Item = T>, none: T) -> Vec<T> {
    let value = |p: &bool| if *p { values.next() } else { None }.unwrap_or_else(|| none.clone());
    present.iter().map(value).collect()
}

fn read_columns<'a>(r: &mut Reader<'a>, rows: usize) -> Result<Vec<(&'a str, Column)>, String> {
    let n = r.count()?;
    let mut cols = Vec::with_capacity(n);
    for _ in 0..n {
        let key = r.str()?;
        validate_prop_key(key)?;
        cols.push((key, read_column(r, rows)?));
    }
    Ok(cols)
}

impl Column {
    /// Append the rows of another column, but not those in `skip`, which is empty or as long as they are.
    fn append(&mut self, more: Self, skip: &[bool]) {
        self.decode_dict();
        match (&mut *self, more) {
            (
                Self::Num {
                    data,
                    present,
                    nulls,
                },
                Self::Num {
                    data: d,
                    present: p,
                    nulls: n,
                },
            ) if skip.is_empty() => {
                data.extend(d);
                present.extend(p);
                nulls.extend(n);
            }
            (
                Self::Str {
                    data,
                    present,
                    nulls,
                },
                Self::Str {
                    data: d,
                    present: p,
                    nulls: n,
                },
            ) if skip.is_empty() => {
                data.extend(d);
                present.extend(p);
                nulls.extend(n);
            }
            (_, more) => {
                for i in 0..more.len() {
                    if skip.get(i) == Some(&true) {
                        continue;
                    }
                    if more.present_at(i) {
                        self.push_value(more.read(i));
                    } else {
                        self.push_absent();
                    }
                }
            }
        }
    }

    /// A value of the kind that this column has.
    fn sample(&self) -> Value {
        match self {
            Self::Num { .. } => Value::Num(0.0),
            Self::Str { .. } => Value::Str(GStr::from("")),
            Self::Bool { .. } => Value::Bool(false),
            _ => (0..self.len())
                .map(|i| self.read(i))
                .find(|v| !v.is_null())
                .unwrap_or(Value::Null),
        }
    }
}

impl Store {
    /// Add the elements in some whole blocks, but those in `without`. The store must not have any of them yet, and no open
    /// transaction. After an error some of them have been added.
    pub(crate) fn add_blocks(
        &mut self,
        bytes: &[u8],
        places: &mut Places,
        without: &Without,
    ) -> Result<(), String> {
        debug_assert!(self.undo.is_none() && !self.loading);
        let mut all = Reader::new(bytes);
        while !all.at_end() {
            let length = all.count()?;
            let mut r = Reader::new(all.take(length)?);
            self.touch();
            self.invalidate_csr();
            match r.u8()? {
                NODES => self.add_node_block(&mut r, places, without)?,
                EDGES => self.add_edge_block(&mut r, places, without)?,
                _ => return Err(damaged("neither nodes nor edges")),
            }
            if !r.at_end() {
                return Err(damaged("something is left over"));
            }
        }
        Ok(())
    }

    /// Space for a graph of this many elements.
    fn reserve_in_all(&mut self, nodes: usize, edges: usize) {
        let more = nodes.saturating_sub(self.node_ext.len());
        self.ext_to_node.reserve(more);
        self.node_ext.reserve(more);
        self.out_adj.reserve(more);
        self.in_adj.reserve(more);
        let more = edges.saturating_sub(self.edge_ext.len());
        self.edge_ext.reserve(more);
        self.edge_ends.reserve(more);
        self.edge_etype.reserve(more);
        if let Some(ids) = self.edge_ids() {
            ids.map.reserve(edges.saturating_sub(ids.map.len()));
        }
    }

    fn add_node_block(
        &mut self,
        r: &mut Reader,
        places: &mut Places,
        without: &Without,
    ) -> Result<(), String> {
        let (nodes, edges) = (r.u32()? as usize, r.u32()? as usize);
        self.reserve_in_all(nodes.min(RESERVE), edges.min(RESERVE));
        let known = read_numbers(r)?;
        let known_ids = read_strings(r, known.len())?;
        let numbers = read_numbers(r)?;
        let ids = read_strings(r, numbers.len())?;
        let (sets, of_row) = read_sets(r, ids.len())?;
        let cols = read_columns(r, ids.len())?;

        // One that was changed since is there already, if it still exists.
        let there = |store: &Self, id: &str| {
            if without.gone.contains(id) {
                GONE
            } else {
                store.node_by_ext(id).unwrap_or(NOWHERE)
            }
        };
        for (number, id) in known.iter().zip(known_ids) {
            places.set(*number, there(self, id));
        }
        let mut skip = Vec::new();
        if !without.nodes.is_empty() {
            skip = ids.iter().map(|id| without.nodes.contains(*id)).collect();
            if !skip.contains(&true) {
                skip = Vec::new();
            }
        }

        let label_ids: Vec<Vec<u32>> = sets
            .iter()
            .map(|labels| labels.iter().map(|l| self.label_id_of(l)).collect())
            .collect();
        let mut having: U32Map<Vec<u32>> = U32Map::default();

        let first = self.node_count as u32;
        for (row, id) in ids.iter().enumerate() {
            if skip.get(row) == Some(&true) {
                places.set(numbers[row], there(self, id));
                continue;
            }
            let slot = self.node_count as u32;
            let ext = GStr::from(*id);
            self.node_ext.push(ext.clone());
            if self
                .ext_to_node
                .insert(ext, slot)
                .is_some_and(|n| self.is_alive(n))
            {
                return Err(format!("element '{id}' is there twice"));
            }
            places.set(
                numbers[row],
                if without.gone.contains(*id) {
                    GONE
                } else {
                    slot
                },
            );
            self.node_count += 1;
            self.deleted.push(false);
            self.stamp_appended_seq();
            self.out_adj.push(Vec::new());
            self.in_adj.push(Vec::new());
            if self.edge_type_index {
                self.out_type_idx.push(U32Map::default());
                self.in_type_idx.push(U32Map::default());
            }
            if let Some(ix) = &mut self.interval {
                ix.by_lo.push(Vec::new());
                ix.by_hi.push(Vec::new());
            }
            let set = &label_ids[of_row[row] as usize];
            for l in set {
                having.entry(*l).or_default().push(slot);
            }
            self.node_labels.resize(slot as usize, Vec::new());
            self.node_labels.push(set.clone());
        }
        for (l, nodes) in having {
            // Slots only go up, so the list stays sorted.
            let label = self.label_names[l as usize].clone();
            self.by_label.entry(label).or_default().extend(nodes);
        }
        for label in sets.iter().flatten() {
            self.bump_epoch(label);
        }

        for (key, col) in cols {
            self.bump_epoch(key);
            if !self.props.contains_key(key) {
                let own = Column::new_absent(&col.sample(), first as usize);
                self.props.insert(key.to_string(), own);
            }
            let own = self.props.get_mut(key).expect("present or just inserted");
            own.append(col, &skip);
            self.index_from(key, first, nodes);
        }
        for own in self.props.values_mut() {
            while own.len() < self.node_count {
                own.push_absent();
            }
        }
        Ok(())
    }

    /// Put a property of the nodes from slot `first` on into its indexes. `in_all` is how many nodes there will be.
    fn index_from(&mut self, key: &str, first: u32, in_all: usize) {
        let col = &self.props[key];
        // Without the property it reads as null, which is in no index.
        let values = || (first..col.len() as u32).map(|slot| (slot, col.read(slot as usize)));
        for index in self.indexes.iter_mut().filter(|i| i.base() == key) {
            // With a value for each node, as an id is, it grows as large as the graph.
            if index.map.len() * 2 > first as usize {
                let more = in_all.min(RESERVE).saturating_sub(index.map.len());
                index.map.reserve(more);
            }
            for (slot, value) in values() {
                let value = resolve_path(&value, &index.path[1..]);
                if !value.is_null() {
                    let nodes = index.map.entry(group_key(&value));
                    nodes.or_insert_with(|| Vec::with_capacity(1)).push(slot);
                }
            }
        }
        for index in self.ranges.iter_mut().filter(|i| i.key == key) {
            for (slot, value) in values().filter(|(_, v)| !v.is_null()) {
                index.map.entry(OrdVal(value)).or_default().push(slot);
            }
        }
    }

    fn add_edge_block(
        &mut self,
        r: &mut Reader,
        places: &Places,
        without: &Without,
    ) -> Result<(), String> {
        let from = read_numbers(r)?;
        let to = read_numbers(r)?;
        let ids = read_strings(r, from.len())?;
        let (sets, of_row) = read_sets(r, ids.len())?;
        let cols = read_columns(r, ids.len())?;
        if to.len() != ids.len() || sets.iter().any(Vec::is_empty) {
            return Err(damaged("an edge without an end or a type"));
        }
        self.invalidate_edge_num();
        let types: Vec<u32> = sets.iter().map(|s| self.etype_id_of(s[0])).collect();
        for label in sets.iter().flatten() {
            self.bump_epoch(label);
        }

        let had_twice = self.edge_ids().is_some_and(|ids| ids.twice);
        let mut eids = vec![NOWHERE; ids.len()];
        for (row, id) in ids.iter().enumerate() {
            let (u, v) = (places.get(from[row]), places.get(to[row]));
            if u == GONE || v == GONE || without.edges.contains(*id) {
                continue;
            }
            if u == NOWHERE || v == NOWHERE {
                return Err(format!(
                    "E_MISSING_VERTEX: edge '{id}': one of its nodes does not exist"
                ));
            }
            let set = of_row[row] as usize;
            // The edges of a node come one after the other.
            if row == 0 || from[row - 1] != from[row] {
                let same = from[row..].iter().take_while(|f| **f == from[row]);
                self.out_adj[u as usize].reserve_exact(same.count());
            }
            eids[row] = self.append_edge(id, u, v, types[set]);
            // Known only if edges are kept by id here, as they are in a base that was empty or was written to.
            if !had_twice && self.edge_ids().is_some_and(|ids| ids.twice) {
                return Err(format!("element '{id}' is there twice"));
            }
            if sets[set].len() > 1 {
                self.set_edge_extra_labels(eids[row], &sets[set][1..]);
            }
        }
        for (key, col) in cols {
            self.bump_epoch(key);
            let cells = eids
                .iter()
                .enumerate()
                .filter(|(row, e)| **e != NOWHERE && col.present_at(*row));
            let map = self.edge_props.entry(key.to_string()).or_default();
            map.extend(cells.map(|(row, e)| (*e, col.read(row))));
        }
        if self.interval.is_some() {
            // Once a node, now that its edges have their properties. An edge passed over may name a node that is not here.
            let mut last = NOWHERE;
            for (node, _) in from.iter().zip(&eids).filter(|(_, e)| **e != NOWHERE) {
                let u = places.get(*node);
                if u != last {
                    self.reindex_node_interval(u);
                    last = u;
                }
            }
        }
        Ok(())
    }

    /// Add an edge of an interned type where there is no open transaction and nobody to tell. The interval index is left to
    /// the caller, because it needs the properties.
    fn append_edge(&mut self, id: &str, from: u32, to: u32, etype: u32) -> u32 {
        let eid = self.next_eid;
        self.next_eid += 1;
        self.edge_etype.push(etype);
        self.edge_has_extra.push(false);
        self.edge_ends.push((from, to));
        self.edge_ext.push(GStr::from(id));
        self.note_live_edge(eid);
        let entry = |nbr| Adj { nbr, etype, eid };
        self.out_adj[from as usize].push(entry(to));
        self.in_adj[to as usize].push(entry(from));
        if self.edge_type_index {
            let add =
                |of: &mut U32Map<Vec<Adj>>, nbr| of.entry(etype).or_default().push(entry(nbr));
            add(&mut self.out_type_idx[from as usize], to);
            add(&mut self.in_type_idx[to as usize], from);
        }
        self.bump_etype_count(etype, 1);
        eid
    }

    fn edge_ids(&mut self) -> Option<&mut EdgeIds> {
        let ids = self.ext_to_edge.get_mut().expect("ext_to_edge poisoned");
        ids.as_mut()
    }

    /// Keep the edges by id from the first one on, if there is none yet. Otherwise the first write to an edge does it for all
    /// of them at once, 50 ms at 750k edges.
    pub(crate) fn keep_edge_ids(&mut self) {
        if self.edge_ext.is_empty() {
            let ids = self.ext_to_edge.get_mut().expect("ext_to_edge poisoned");
            ids.get_or_insert_with(EdgeIds::default);
        }
    }

    fn etype_id_of(&mut self, label: &str) -> u32 {
        if let Some(id) = self.etype_ids.get(label) {
            return *id;
        }
        let id = self.etype_ids.len() as u32;
        self.etype_ids.insert(label.to_string(), id);
        id
    }

    /// One step of making a store that much was added to as quick to read as one that was loaded at once. Whether it was
    /// the last. Call it with 0, 1, 2 and so on, and from 0 again after a write.
    pub(crate) fn tidy(&mut self, step: usize) -> bool {
        const COLUMNS_AT: usize = CSR_STEPS + 1;
        match step {
            0..CSR_STEPS => self.rebuild_csr_step(step),
            CSR_STEPS => self.rebuild_edge_num(),
            _ => {
                let cap = self.limits.dict_max_distinct as usize;
                if let Some(key) = self.prop_keys().get(step - COLUMNS_AT) {
                    if let Some(col) = self.props.get_mut(key) {
                        col.try_dict_encode(cap);
                    }
                }
            }
        }
        step + 1 >= COLUMNS_AT + self.props.len()
    }
}
