//! The engine's own binary snapshot format — a compact, versioned serialization of
//! a whole graph (schema + nodes + edges + props). The fast/small counterpart to
//! the NDJSON snapshot, for browser-local persistence between sessions.
//!
//! Layout (all integers little-endian; a `str` is a `u32` length then its UTF-8
//! bytes; a `value` is a tag byte then its payload):
//!
//! ```text
//!   magic    "LNKB"          4 bytes
//!   version  u16             the format version (currently 1)
//!   flags    u16             reserved, 0
//!   constraints  u32 n, each (str label, u32 k, k×str key)
//!   required     u32 n, each (str label, str key)
//!   nodes        u32 n, each (str id, u32 l, l×str label, u32 p, p×(str key, value))
//!   edges        u32 n, each (opt-str id, str from, str to, u32 l, l×str label,
//!                             u32 p, p×(str key, value))
//!   value tags   0 null · 1 bool(u8) · 2 num(f64) · 3 str · 4 list(u32 n, n×value)
//!                5 record(u32 n, n×(str,value)) · 6 temporal(str tag, str iso)
//!                7 map(u32 n, n×(value,value))
//! ```
//!
//! The header lets a future bump be recognized: [`from_binary`] REJECTS a version
//! it does not know rather than mis-decoding older/newer data. Decode funnels
//! through the shared [`crate::ndjson::build_store`], so fidelity matches NDJSON.

use crate::gstr::GStr;
use crate::ndjson::{build_store, StagedNdjson};
use crate::schema_op::SchemaError;
use crate::store::Store;
use crate::value::{make_record, Value};
use std::borrow::Cow;
use std::sync::Arc;

/// Snapshot magic — the first four bytes of every binary snapshot.
const MAGIC: &[u8; 4] = b"LNKB";
/// The current binary format version (bump on any layout change). v2 appends the
/// type / cardinality / edge-unique / edge-required / validator / invariant
/// constraint sections after the edges; a v1 file (unique + required only) still
/// loads.
const VERSION: u16 = 2;

// ------------------------------------------------------------------- writer ---

pub(crate) struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    pub(crate) fn new() -> Self {
        Self { buf: Vec::new() }
    }
    pub(crate) fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }
    pub(crate) fn bytes(&mut self, v: &[u8]) {
        self.buf.extend_from_slice(v);
    }
    pub(crate) fn len(&self) -> usize {
        self.buf.len()
    }
    /// Fill in a number that was not known when its place was written.
    pub(crate) fn set_u32(&mut self, at: usize, v: usize) {
        self.buf[at..at + 4].copy_from_slice(&(v as u32).to_le_bytes());
    }
    pub(crate) fn finish(self) -> Vec<u8> {
        self.buf
    }
    fn u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub(crate) fn u32(&mut self, v: usize) {
        self.buf.extend_from_slice(&(v as u32).to_le_bytes());
    }
    pub(crate) fn f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub(crate) fn str(&mut self, s: &str) {
        self.u32(s.len());
        self.buf.extend_from_slice(s.as_bytes());
    }
    fn opt_str(&mut self, s: Option<&str>) {
        match s {
            Some(x) => {
                self.buf.push(1);
                self.str(x);
            }
            None => self.buf.push(0),
        }
    }
    pub(crate) fn value(&mut self, v: &Value) {
        match v {
            Value::Null => self.buf.push(0),
            Value::Node(_) | Value::Edge(_) => {
                unreachable!("element ref is never a stored property value")
            }
            Value::Bool(b) => {
                self.buf.push(1);
                self.buf.push(u8::from(*b));
            }
            Value::Num(x) => {
                self.buf.push(2);
                self.f64(*x);
            }
            Value::Str(s) => {
                self.buf.push(3);
                self.str(s);
            }
            Value::List(items) => {
                self.buf.push(4);
                self.u32(items.len());
                for it in items.iter() {
                    self.value(it);
                }
            }
            Value::Record(fields) => {
                self.buf.push(5);
                self.u32(fields.len());
                for (k, val) in fields.iter() {
                    self.str(k);
                    self.value(val);
                }
            }
            Value::Temporal(t) => {
                self.buf.push(6);
                self.str(t.tag());
                self.str(&t.format());
            }
            Value::Map(pairs) => {
                self.buf.push(7);
                self.u32(pairs.len());
                for (k, val) in pairs.iter() {
                    self.value(k);
                    self.value(val);
                }
            }
        }
    }
}

// ------------------------------------------------------------------- reader ---

pub(crate) struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    pub(crate) fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.pos.checked_add(n).ok_or("binary: length overflow")?;
        if end > self.buf.len() {
            return Err("binary: unexpected end of input".into());
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }
    pub(crate) fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    pub(crate) fn at_end(&self) -> bool {
        self.pos == self.buf.len()
    }
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    pub(crate) fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    /// A number that is not the length of what follows.
    pub(crate) fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    /// An element count read from the input, BOUNDED BY THE BYTES THAT REMAIN.
    ///
    /// Item 2539: every `Vec::with_capacity(n)` in `from_binary` is fed from here, and `n` came
    /// straight off the wire. A single corrupted byte in a length prefix therefore reserved
    /// whatever that u32 said — measured, one flipped byte asked for **376 GB**, and an
    /// allocation failure in Rust is an ABORT, not a catchable panic, so `catch_unwind` cannot
    /// contain it and the process simply dies. For a database that loads snapshots from disk that
    /// is a robustness defect, not a cosmetic one: no error, nothing to catch, no survivor.
    ///
    /// The bound needs no format knowledge. Every element costs AT LEAST ONE BYTE to encode (the
    /// shortest is an empty string: a 4-byte length, so one byte is already generous), so a count
    /// larger than the remaining input cannot describe real data. Rejecting it turns an abort into
    /// an ordinary decode error, and the check is a comparison — it costs nothing on a good
    /// snapshot, where the count is always far below the remaining size.
    ///
    /// This deliberately does NOT cap the capacity and carry on: a count that cannot be satisfied
    /// means the bytes are corrupt, and a truncated-but-plausible read would invent a graph.
    pub(crate) fn count(&mut self) -> Result<usize, String> {
        let n = self.u32()? as usize;
        let remaining = self.buf.len().saturating_sub(self.pos);

        if n > remaining {
            return Err(format!(
                "binary: element count {n} exceeds the {remaining} bytes remaining — corrupt or truncated snapshot"
            ));
        }

        Ok(n)
    }
    /// BORROWED from the input buffer. The binary format carries an explicit length and no
    /// escapes, so unlike the NDJSON parser's `string_cow` there is no owned fallback at all —
    /// every string in a snapshot is a plain slice of the bytes handed in. This used to compute
    /// that slice and then call `str::to_string` on it, which is the same waste item 330 found
    /// on the JSON side (audit item 332).
    pub(crate) fn str(&mut self) -> Result<&'a str, String> {
        let n = self.count()?;
        let bytes = self.take(n)?;
        std::str::from_utf8(bytes).map_err(|_| "binary: invalid UTF-8 string".to_string())
    }
    fn opt_str(&mut self) -> Result<Option<Cow<'a, str>>, String> {
        if self.u8()? == 1 {
            Ok(Some(Cow::Borrowed(self.str()?)))
        } else {
            Ok(None)
        }
    }
    /// `Cow` rather than `&'a str` so the result drops straight into a staged record, whose
    /// NDJSON sibling does need the owned arm for escapes.
    fn str_list(&mut self) -> Result<Vec<Cow<'a, str>>, String> {
        let n = self.count()?;
        (0..n).map(|_| Ok(Cow::Borrowed(self.str()?))).collect()
    }
    /// `str_list` appending into a caller-owned arena, returning the span it filled.
    fn str_list_into(
        &mut self,
        out: &mut Vec<Cow<'a, str>>,
    ) -> Result<crate::ndjson::Span, String> {
        let n = self.count()?;
        let start = out.len() as u32;
        for _ in 0..n {
            out.push(Cow::Borrowed(self.str()?));
        }
        Ok((start, n as u32))
    }
    /// `props` appending into a caller-owned arena, returning the span it filled.
    fn props_into(
        &mut self,
        out: &mut Vec<(Cow<'a, str>, Value)>,
    ) -> Result<crate::ndjson::Span, String> {
        let n = self.count()?;
        let start = out.len() as u32;
        for _ in 0..n {
            let k = Cow::Borrowed(self.str()?);
            out.push((k, self.value()?));
        }
        Ok((start, n as u32))
    }
    pub(crate) fn value(&mut self) -> Result<Value, String> {
        Ok(match self.u8()? {
            0 => Value::Null,
            1 => Value::Bool(self.u8()? != 0),
            2 => Value::Num(self.f64()?),
            3 => Value::Str(GStr::from(self.str()?)),
            4 => {
                let n = self.count()?;
                Value::List((0..n).map(|_| self.value()).collect::<Result<_, _>>()?)
            }
            5 => {
                let n = self.count()?;
                let pairs: Vec<(GStr, Value)> = (0..n)
                    .map(|_| Ok((GStr::from(self.str()?), self.value()?)))
                    .collect::<Result<_, String>>()?;
                make_record(pairs)
            }
            6 => {
                let tag = self.str()?;
                let iso = self.str()?;
                crate::temporal::Temporal::parse(tag, iso)
                    .map(Value::Temporal)
                    .map_err(|e| format!("binary: bad temporal value: {e}"))?
            }
            7 => {
                let n = self.count()?;
                let pairs: Vec<(Value, Value)> = (0..n)
                    .map(|_| Ok((self.value()?, self.value()?)))
                    .collect::<Result<_, String>>()?;
                Value::Map(Arc::new(pairs))
            }
            t => return Err(format!("binary: unknown value tag {t}")),
        })
    }
}

// -------------------------------------------------------------------- codec ---

/// Serialize a whole graph to the binary snapshot format (see the module docs).
/// Full-fidelity: schema, node/edge external ids, all labels, and all props.
#[must_use]
pub fn to_binary(store: &Store) -> Vec<u8> {
    let mut w = Writer::new();
    w.buf.extend_from_slice(MAGIC);
    w.u16(VERSION);
    w.u16(0); // flags (reserved)

    let mut uniques = store.unique_constraints();
    uniques.sort();
    w.u32(uniques.len());
    for (label, keys) in &uniques {
        w.str(label);
        w.u32(keys.len());
        for k in keys {
            w.str(k);
        }
    }

    let mut required = store.required_constraints();
    required.sort();
    w.u32(required.len());
    for (label, key) in &required {
        w.str(label);
        w.str(key);
    }

    // Live nodes, id order (matches to_ndjson).
    let node_keys = store.prop_keys();
    let live: Vec<u32> = (0..u32::try_from(store.node_count()).unwrap_or(u32::MAX))
        .filter(|&id| store.is_alive(id))
        .collect();
    w.u32(live.len());
    for &id in &live {
        // BORROWED accessors throughout (item 720). `node_ext_id` is `.cloned()` and
        // `labels_of` allocates a `Vec<String>`, and every value here is handed straight to
        // `w.str`, which takes a `&str` — so each clone existed only to be lent. The edge loop
        // below already used `edge_labels_of_refs`, which is the asymmetry that made this
        // visible: the same function borrowed on one side and cloned on the other.
        //
        // The bytes written are identical. `binary_round_trips_via_ndjson_equality` is NOT what
        // pins that, which mutation had to show: it compares two `to_ndjson` outputs, and the
        // NDJSON writer mints an absent edge id, so dropping every edge id here survived it.
        // `a_binary_round_trip_keeps_edge_ids_and_label_order` reads the store directly and is
        // the test this change leans on (item 720).
        w.str(store.node_ext_id_ref(id).unwrap_or(""));
        let labels = store.labels_of_refs(id);
        w.u32(labels.len());
        for l in &labels {
            w.str(l);
        }
        let present: Vec<&String> = node_keys.iter().filter(|k| store.has_prop(id, k)).collect();
        w.u32(present.len());
        for k in present {
            w.str(k);
            w.value(&store.prop(id, k));
        }
    }

    // Edges via out-adjacency (matches to_ndjson's enumeration).
    let edge_keys = store.edge_prop_keys();
    let mut edges: Vec<(u32, u32, u32)> = Vec::new(); // (eid, from, to)
    for &from in &live {
        for a in store.out(from) {
            edges.push((a.eid, from, a.nbr));
        }
    }
    w.u32(edges.len());
    for (eid, from, to) in &edges {
        w.opt_str(store.edge_ext_id_ref(*eid));
        w.str(store.node_ext_id_ref(*from).unwrap_or(""));
        w.str(store.node_ext_id_ref(*to).unwrap_or(""));
        let labels = store.edge_labels_of_refs(*eid);
        w.u32(labels.len());
        for l in &labels {
            w.str(l);
        }
        let present: Vec<&String> = edge_keys
            .iter()
            .filter(|k| store.has_edge_prop(*eid, k))
            .collect();
        w.u32(present.len());
        for k in present {
            w.str(k);
            w.value(&store.edge_prop(*eid, k));
        }
    }

    // v2 constraint sections (order: v-type, e-type, e-unique, e-required,
    // cardinality, validators, invariants). A NOT-NULL type is written as a flag.
    let write_types = |w: &mut Writer, rules: Vec<(String, String, String, bool)>| {
        w.u32(rules.len());
        for (target, key, ty, not_null) in rules {
            w.str(&target);
            w.str(&key);
            w.str(&ty);
            w.u8(u8::from(not_null));
        }
    };
    let mut v_type = store.type_constraints();
    v_type.sort();
    write_types(&mut w, v_type);
    let mut e_type = store.edge_type_constraints();
    e_type.sort();
    write_types(&mut w, e_type);

    let mut e_unique = store.edge_unique_constraints();
    e_unique.sort();
    w.u32(e_unique.len());
    for (etype, keys) in &e_unique {
        w.str(etype);
        w.u32(keys.len());
        for k in keys {
            w.str(k);
        }
    }
    let mut e_required = store.edge_required_constraints();
    e_required.sort();
    w.u32(e_required.len());
    for (etype, key) in &e_required {
        w.str(etype);
        w.str(key);
    }

    let mut cardinality = store.cardinality_constraints();
    cardinality.sort();
    w.u32(cardinality.len());
    for (label, etype, direction, min, max) in &cardinality {
        w.str(label);
        w.str(etype);
        w.u8(*direction);
        w.u32(*min as usize);
        match max {
            Some(m) => {
                w.u8(1);
                w.u32(*m as usize);
            }
            None => w.u8(0),
        }
    }

    let mut validators = store.validators();
    validators.sort();
    w.u32(validators.len());
    for (target, var, src) in &validators {
        w.str(target);
        w.str(var);
        w.str(src);
    }
    let mut invariants = store.invariants();
    invariants.sort();
    w.u32(invariants.len());
    for (name, src) in &invariants {
        w.str(name);
        w.str(src);
    }
    w.buf
}

/// Load a graph from the binary snapshot format. Rejects a bad magic or a version
/// this build does not know (rather than mis-decoding).
pub fn from_binary(bytes: &[u8]) -> Result<Store, String> {
    let mut r = Reader::new(bytes);
    if r.take(4)? != MAGIC {
        return Err("binary: bad magic (not a lenke binary snapshot)".into());
    }
    let version = r.u16()?;
    if version != 1 && version != 2 {
        return Err(format!(
            "binary: unsupported snapshot version {version} (this build reads version {VERSION})"
        ));
    }
    let _flags = r.u16()?;

    let nc = r.count()?;
    let mut constraints = Vec::with_capacity(nc);
    for _ in 0..nc {
        let label = Cow::Borrowed(r.str()?);
        constraints.push((label, r.str_list()?));
    }
    let rq = r.count()?;
    let mut required = Vec::with_capacity(rq);
    for _ in 0..rq {
        required.push((Cow::Borrowed(r.str()?), Cow::Borrowed(r.str()?)));
    }
    // One arena per kind, exactly as the NDJSON staging path builds them (item 333): a
    // record holds a `(start, len)` span rather than two `Vec`s of its own.
    let mut labels_arena: Vec<Cow<'_, str>> = Vec::new();
    let mut props_arena: Vec<(Cow<'_, str>, Value)> = Vec::new();
    let nn = r.count()?;
    let mut nodes = Vec::with_capacity(nn);
    for _ in 0..nn {
        let ext = Cow::Borrowed(r.str()?);
        let lsp = r.str_list_into(&mut labels_arena)?;
        let psp = r.props_into(&mut props_arena)?;
        nodes.push((ext, lsp, psp));
    }
    let ne = r.count()?;
    let mut edges = Vec::with_capacity(ne);
    for _ in 0..ne {
        let ext = r.opt_str()?;
        let from = Cow::Borrowed(r.str()?);
        let to = Cow::Borrowed(r.str()?);
        let lsp = r.str_list_into(&mut labels_arena)?;
        let psp = r.props_into(&mut props_arena)?;
        edges.push((from, to, ext, lsp, psp));
    }

    // v2 constraint sections (absent in a v1 file). Read before building so the
    // reader position is consistent, then apply after the data is loaded (each
    // re-validates against it — which passes, the snapshot having been valid).
    let extra = if version >= 2 {
        Some(read_v2_constraints(&mut r)?)
    } else {
        None
    };

    let mut store = build_store(
        StagedNdjson {
            constraints,
            required,
            nodes,
            edges,
            labels: labels_arena,
            props: props_arena,
        },
        1,
    )?;
    if let Some(x) = extra {
        x.apply(&mut store)?;
    }
    Ok(store)
}

/// The v2-only constraint sections of a binary snapshot.
struct V2Constraints {
    v_type: Vec<(String, String, String, bool)>,
    e_type: Vec<(String, String, String, bool)>,
    e_unique: Vec<(String, Vec<String>)>,
    e_required: Vec<(String, String)>,
    cardinality: Vec<(String, String, u8, u32, Option<u32>)>,
    validators: Vec<(String, String, String)>,
    invariants: Vec<(String, String)>,
}

fn read_v2_constraints(r: &mut Reader) -> Result<V2Constraints, String> {
    let read_types = |r: &mut Reader| -> Result<Vec<(String, String, String, bool)>, String> {
        let n = r.count()?;
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            out.push((
                r.str()?.to_string(),
                r.str()?.to_string(),
                r.str()?.to_string(),
                r.u8()? != 0,
            ));
        }
        Ok(out)
    };
    let v_type = read_types(r)?;
    let e_type = read_types(r)?;

    let n = r.count()?;
    let mut e_unique = Vec::with_capacity(n);
    for _ in 0..n {
        e_unique.push((
            r.str()?.to_string(),
            r.str_list()?.into_iter().map(Cow::into_owned).collect(),
        ));
    }
    let n = r.count()?;
    let mut e_required = Vec::with_capacity(n);
    for _ in 0..n {
        e_required.push((r.str()?.to_string(), r.str()?.to_string()));
    }
    let n = r.count()?;
    let mut cardinality = Vec::with_capacity(n);
    for _ in 0..n {
        let label = r.str()?;
        let etype = r.str()?;
        let direction = r.u8()?;
        let min = r.count()? as u32;
        let max = if r.u8()? != 0 {
            Some(r.count()? as u32)
        } else {
            None
        };
        cardinality.push((label.to_string(), etype.to_string(), direction, min, max));
    }
    let n = r.count()?;
    let mut validators = Vec::with_capacity(n);
    for _ in 0..n {
        validators.push((
            r.str()?.to_string(),
            r.str()?.to_string(),
            r.str()?.to_string(),
        ));
    }
    let n = r.count()?;
    let mut invariants = Vec::with_capacity(n);
    for _ in 0..n {
        invariants.push((r.str()?.to_string(), r.str()?.to_string()));
    }
    Ok(V2Constraints {
        v_type,
        e_type,
        e_unique,
        e_required,
        cardinality,
        validators,
        invariants,
    })
}

impl V2Constraints {
    /// Re-declare every section on a freshly-loaded store (data already present).
    fn apply(self, store: &mut Store) -> Result<(), String> {
        for (target, key, ty, not_null) in &self.v_type {
            let spec = if *not_null {
                format!("{ty} NOT NULL")
            } else {
                ty.clone()
            };
            store.create_type_constraint(target, key, &spec, false)?;
        }
        for (target, key, ty, not_null) in &self.e_type {
            let spec = if *not_null {
                format!("{ty} NOT NULL")
            } else {
                ty.clone()
            };
            store.create_type_constraint(target, key, &spec, true)?;
        }
        for (etype, keys) in &self.e_unique {
            let refs: Vec<&str> = keys.iter().map(String::as_str).collect();
            store.create_edge_unique_constraint(etype, &refs)?;
        }
        for (etype, key) in &self.e_required {
            store.create_edge_required_constraint(etype, key)?;
        }
        for (label, etype, direction, min, max) in &self.cardinality {
            store.create_cardinality_constraint(label, etype, *direction, *min, *max)?;
        }
        for (target, var, src) in &self.validators {
            crate::exec::declare_validator(store, target, var, src)
                .map_err(SchemaError::message)?;
        }
        for (name, src) in &self.invariants {
            crate::exec::declare_invariant(store, name, src).map_err(SchemaError::message)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ndjson::{from_ndjson, to_ndjson};

    fn fixture() -> Store {
        from_ndjson(
            "{\"schema\":\"unique\",\"label\":\"P\",\"keys\":[\"email\"]}\n\
             {\"id\":\"1\",\"labels\":[\"P\"],\"props\":{\"email\":\"a@x\",\"age\":30}}\n\
             {\"id\":\"2\",\"labels\":[\"P\"],\"props\":{\"email\":\"b@x\"}}\n\
             {\"from\":\"1\",\"to\":\"2\",\"id\":\"e0\",\"type\":\"KNOWS\",\"props\":{\"since\":2020}}\n",
        )
        .unwrap()
    }

    #[test]
    fn binary_round_trips_via_ndjson_equality() {
        let st = fixture();
        let bytes = to_binary(&st);
        assert_eq!(&bytes[0..4], MAGIC);
        let back = from_binary(&bytes).unwrap();
        // Same logical content: the NDJSON dump of the reload matches the original's.
        assert_eq!(to_ndjson(&back), to_ndjson(&st));
        // The unique constraint survived (schema round-trips).
        assert_eq!(back.unique_constraints(), st.unique_constraints());
    }

    /// Edge EXTERNAL IDS and node LABEL ORDER survive the binary round trip, read off the store
    /// rather than through `to_ndjson`.
    ///
    /// Found by mutation at item 720. `binary_round_trips_via_ndjson_equality` compares
    /// `to_ndjson(&back)` with `to_ndjson(&st)`, and that oracle is BLIND to losing an edge id:
    /// writing `None` for every edge survives it, because the NDJSON writer MINTS an id where one
    /// is absent and so fills the gap on both sides. Reversing the label order survives too.
    ///
    /// That is item 705's lesson in a second place — a round trip cannot see a defect its own
    /// inverse repairs — and it matters here because `to_binary`/`from_binary` are exposed over
    /// the FFI, so losing every edge id would be silent data loss on a user-reachable path.
    ///
    /// THE LABEL ASSERTION PINS THE READ, NOT THE WRITE, and the distinction is measured rather
    /// than assumed: reversing the written order still survives this test, because `from_binary`
    /// inserts labels into the label BUCKETS and `labels_of_refs` sorts on the way out — so the
    /// stream's order is unobservable by construction. That mutant is EQUIVALENT, not an
    /// uncovered case. What this does pin is that a reload presents labels in canonical order.
    #[test]
    fn a_binary_round_trip_keeps_edge_ids_and_label_order() {
        let st = from_ndjson(
            "{\"id\":\"n1\",\"labels\":[\"Zed\",\"Alpha\",\"Mid\"],\"props\":{}}\n\
             {\"id\":\"n2\",\"labels\":[\"P\"],\"props\":{}}\n\
             {\"from\":\"n1\",\"to\":\"n2\",\"id\":\"my-edge\",\"type\":\"R\",\"props\":{}}\n",
        )
        .unwrap();
        let back = from_binary(&to_binary(&st)).unwrap();

        // THE EDGE ID, off the store. The fixture's id is not a dense-id string, so a minted
        // replacement cannot coincide with it.
        let eid = back
            .out(back.node_by_ext("n1").expect("n1 reloads"))
            .first()
            .expect("the edge reloads")
            .eid;

        assert_eq!(
            back.edge_ext_id_ref(eid),
            Some("my-edge"),
            "the edge's external id must survive the binary round trip"
        );

        // LABEL ORDER: declared Zed/Alpha/Mid, stored and emitted in canonical sorted order.
        assert_eq!(
            back.labels_of_refs(back.node_by_ext("n1").expect("n1 reloads")),
            vec!["Alpha", "Mid", "Zed"],
            "labels must come back in canonical sorted order"
        );
    }

    #[test]
    fn empty_graph_round_trips() {
        let st = Store::default();
        let back = from_binary(&to_binary(&st)).unwrap();
        assert_eq!(back.node_count(), 0);
        assert_eq!(back.edge_count(), 0);
    }

    #[test]
    fn all_constraint_kinds_round_trip() {
        // Build a graph and declare every constraint kind, then binary round-trip.
        let mut st = from_ndjson(
            "{\"id\":\"1\",\"labels\":[\"P\"],\"props\":{\"email\":\"a@x\",\"age\":30}}\n\
             {\"id\":\"2\",\"labels\":[\"P\"],\"props\":{\"email\":\"b@x\",\"age\":25}}\n\
             {\"from\":\"1\",\"to\":\"2\",\"id\":\"e0\",\"type\":\"KNOWS\",\"props\":{\"since\":2020}}\n",
        )
        .unwrap();
        st.create_unique_constraint("P", &["email"]).unwrap();
        st.create_required_constraint("P", "email").unwrap();
        st.create_type_constraint("P", "age", "number", false)
            .unwrap();
        st.create_edge_unique_constraint("KNOWS", &["since"])
            .unwrap();
        st.create_edge_required_constraint("KNOWS", "since")
            .unwrap();
        st.create_type_constraint("KNOWS", "since", "number", true)
            .unwrap();
        st.create_cardinality_constraint("P", "KNOWS", 0, 0, Some(5))
            .unwrap();
        crate::exec::declare_validator(&mut st, "P", "p", "p.age >= 0").unwrap();
        crate::exec::declare_invariant(&mut st, "nonneg", "MATCH (p:P) RETURN p.age >= 0").unwrap();

        let back = from_binary(&to_binary(&st)).unwrap();
        assert_eq!(to_ndjson(&back), to_ndjson(&st));
        assert_eq!(back.unique_constraints(), st.unique_constraints());
        assert_eq!(back.required_constraints(), st.required_constraints());
        assert_eq!(back.type_constraints(), st.type_constraints());
        assert_eq!(back.edge_type_constraints(), st.edge_type_constraints());
        assert_eq!(back.edge_unique_constraints(), st.edge_unique_constraints());
        assert_eq!(
            back.edge_required_constraints(),
            st.edge_required_constraints()
        );
        assert_eq!(back.cardinality_constraints(), st.cardinality_constraints());
        assert_eq!(back.validators(), st.validators());
        assert_eq!(back.invariants(), st.invariants());
    }

    #[test]
    fn bad_magic_is_rejected() {
        // Store is not Debug, so unwrap_err() is unavailable — take the Err directly.
        assert!(from_binary(b"XXXX\x01\x00\x00\x00")
            .err()
            .unwrap()
            .contains("magic"));
    }

    #[test]
    fn unknown_version_is_rejected_not_misdecoded() {
        let mut bytes = to_binary(&fixture());
        bytes[4] = 0xFF; // corrupt the version field
        bytes[5] = 0xFF;
        assert!(from_binary(&bytes).err().unwrap().contains("version"));
    }

    /*
     * Item 2539: the decoder must not ABORT on corrupt bytes.
     *
     * `truncated_input_errors_cleanly` above chops the input at exactly ONE point (`len - 5`). A
     * decoder has a length prefix per section, so one cut exercises one branch. Sweeping EVERY
     * prefix and every single-byte corruption found what one point could not: `count()` returned a
     * u32 straight off the wire into eleven `Vec::with_capacity(n)` calls, and a single flipped
     * byte asked for **376 GB**.
     *
     * ## WHY THAT WAS WORSE THAN A PANIC, AND WHAT THIS TEST CAN SEE
     *
     * An allocation failure in Rust is an ABORT (SIGABRT), not an unwind. `catch_unwind` below
     * cannot contain it, no `Result` is produced, and the process dies — so before the fix this
     * test did not fail with a message, it killed the test binary outright (signal 6). For a
     * database that loads snapshots from disk that is a robustness defect with no survivor.
     *
     * So be precise about what the assertions prove. The `catch_unwind` arms catch a PANIC. The
     * absence of an abort is NOT asserted by any line here — it is evidenced by this test
     * REACHING its assertions at all. That is why the fix is a bound rather than a bigger
     * `catch_unwind`: no amount of catching makes an abort recoverable.
     *
     * (The 16 GB cgroup cap this repo runs tests under is also why the original finding surfaced
     * as a clean allocation failure instead of swapping the machine — see CLAUDE.md.)
     */
    /*
     * The bound's RULE, tested on `count()` ITSELF — and the two earlier attempts are why.
     *
     * Attempt 1, the prefix/corruption sweep below, catches the SYMPTOM: with the bound removed it
     * aborts the test binary (376 GB). But WEAKENING the bound a million-fold leaves the sweep
     * green, because a bound that is still finite does not abort at this fixture size. The sweep
     * cannot tell a correct bound from a merely survivable one.
     *
     * Attempt 2 inflated the first count inside a real snapshot and asserted the error text said
     * "exceeds … remaining". **That also survived the weakened bound** — because with the first
     * count let through, the decoder walks into garbage and a LATER `count()` trips the bound and
     * produces the very same message. The assertion could not attribute the rejection to the site
     * under test: exactly the trap of asserting that a gate "returned something" rather than what
     * it decided.
     *
     * So test the function. `Reader` is private and this module is its sibling, so `count()` can
     * be called on a buffer built to make the answer unambiguous.
     */
    #[test]
    fn count_rejects_any_value_larger_than_the_bytes_that_remain() {
        // 4 bytes of count followed by exactly 6 bytes of payload.
        let framed = |n: u32| {
            let mut v = n.to_le_bytes().to_vec();
            v.extend_from_slice(&[0u8; 6]);
            v
        };

        // ACCEPTED: at or below the 6 bytes that remain. The boundary itself is the control that
        // separates a correct bound from an off-by-one.
        for n in [0u32, 1, 5, 6] {
            let bytes = framed(n);
            let mut r = Reader::new(&bytes);

            assert_eq!(
                r.count()
                    .expect("a count within the remaining bytes is valid"),
                n as usize,
                "count {n} should be accepted with 6 bytes remaining",
            );
        }

        // REJECTED: one past the remaining bytes, and every magnitude above it.
        for n in [7u32, 8, 100_000, u32::MAX] {
            let bytes = framed(n);
            let mut r = Reader::new(&bytes);
            let err = r.count().expect_err(&format!(
                "count {n} must be rejected with only 6 bytes remaining"
            ));

            assert!(
                err.contains("exceeds") && err.contains("remaining"),
                "count {n} was rejected for the wrong reason: {err}",
            );
        }
    }

    #[test]
    fn no_prefix_or_single_byte_corruption_can_panic_the_decoder() {
        // A richer graph than `fixture()` so more length prefixes exist to corrupt: several
        // nodes, several edges, multi-label elements and properties of each kind.
        let mut b = crate::store::Builder::default();
        let a = b.node(&["Person", "Admin"], &[("age", Value::Num(30.0))]);
        let c = b.node(&["Person"], &[("name", Value::Str("ann".into()))]);
        let d = b.node(&["Org"], &[]);
        b.edge(a, c, "KNOWS");
        b.edge(c, d, "WORKS_AT");
        b.edge(a, d, "FOUNDED");
        let bytes = to_binary(&b.build());

        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));

        let mut prefix_panics: Vec<String> = Vec::new();
        let mut decoded_prefixes = 0usize;

        for cut in 0..=bytes.len() {
            let slice = &bytes[..cut];

            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| from_binary(slice))) {
                Ok(Ok(_)) => decoded_prefixes += 1,
                Ok(Err(_)) => {}
                Err(_) => prefix_panics.push(format!("prefix of length {cut}")),
            }
        }

        let mut corrupt_panics: Vec<String> = Vec::new();

        for i in 0..bytes.len() {
            for v in [0x00u8, 0xff, bytes[i] ^ 0x01] {
                let mut corrupt = bytes.clone();
                corrupt[i] = v;

                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| from_binary(&corrupt)))
                    .is_err()
                {
                    corrupt_panics.push(format!("byte {i} set to {v:#04x}"));
                }
            }
        }

        std::panic::set_hook(prev);

        assert!(
            prefix_panics.is_empty(),
            "{} of {} prefixes panicked, e.g. {:?}",
            prefix_panics.len(),
            bytes.len() + 1,
            &prefix_panics[..prefix_panics.len().min(5)],
        );
        assert!(
            corrupt_panics.is_empty(),
            "{} of {} single-byte corruptions panicked, e.g. {:?}",
            corrupt_panics.len(),
            bytes.len() * 3,
            &corrupt_panics[..corrupt_panics.len().min(5)],
        );

        // The CONTROL: the complete input is the only prefix that may decode. If this reads 0 the
        // sweep proved nothing — a decoder that rejects everything passes both asserts above.
        assert_eq!(
            decoded_prefixes, 1,
            "exactly one prefix (the whole snapshot) should decode, got {decoded_prefixes}",
        );
    }

    #[test]
    fn truncated_input_errors_cleanly() {
        let bytes = to_binary(&fixture());
        // Chop the body: header intact, data cut short — must Err, not panic.
        assert!(from_binary(&bytes[..bytes.len() - 5]).is_err());
    }
}
