//! A minimal typed columnar graph store — enough for the first execution slice
//! (scan a label, read a property, filter, project). Nodes only for now; edges,
//! adjacency, indexes, and temporal columns join in later slices.
//!
//! Properties are stored in TYPED columns (`Column`), not boxed values, so a
//! numeric property arrives at the batch layer as an unboxed `f64` run. That is
//! the whole point of the columnar model, present from the first slice rather
//! than retrofitted.

use crate::exec::fnv::Map as FnvMap;
use crate::exec::fnv::Set as FnvSet;
use crate::gstr::GStr;

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use crate::value::Value;

/// A well-formed label (node label / edge type): non-empty and free of the `::`
/// sequence. GraphSON joins a node's labels with `::`, so a `::` inside one label is
/// ambiguous there (and bare GQL cannot name it); an empty label collapses to "no
/// labels" in GraphSON/CSV. Enforced wherever a label enters the graph (codec ingest,
/// GQL `INSERT`) so a name that will not round-trip cannot be stored. The TS engine's
/// `validateLabel` mirrors this; the Gremlin write steps guard via `check_write_name`.
/// The `E_INVALID_VALUE:` prefix routes to the wire code (see `ffi.rs`).
pub fn validate_label(label: &str) -> Result<(), String> {
    if label.is_empty() {
        return Err("E_INVALID_VALUE: a label / edge type must be non-empty".to_string());
    }
    if label.contains("::") {
        return Err(format!(
            "E_INVALID_VALUE: a label / edge type cannot contain '::' (the GraphSON multi-label separator): {label:?}"
        ));
    }

    Ok(())
}

/// A well-formed property key: non-empty (an empty key has no CSV column header nor
/// pg-text `key:value` form). Enforced at the same boundaries as [`validate_label`].
pub fn validate_prop_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("E_INVALID_VALUE: a property key must be non-empty".to_string());
    }

    Ok(())
}

/// See [`Store::rebuild_csr_step`].
const CSR_STEPS: usize = 4;

/// Identity hasher for dense `u32` keys (edge ids). Edge ids are assigned
/// sequentially, so hashing an id to itself spreads the SwissTable buckets nearly
/// perfectly while skipping SipHash's per-probe mixing — the edge-property map is
/// probed once per edge on every edge-property read, and that hashing dominated
/// (a `HashMap<u32,_>` probe measured ~65ns; identity hashing removes the mix).
/// `write` keeps a correct (if unused) byte fallback so a non-`u32` key can never
/// silently mis-hash.
#[derive(Default)]
pub struct U32Hasher(u64);
impl std::hash::Hasher for U32Hasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = self.0.rotate_left(8) ^ u64::from(b);
        }
    }
    fn write_u32(&mut self, n: u32) {
        self.0 = u64::from(n);
    }
    fn write_u64(&mut self, n: u64) {
        self.0 = n;
    }
}
type U32BuildHasher = std::hash::BuildHasherDefault<U32Hasher>;
/// One edge-property key's per-eid values, identity-hashed (see [`U32Hasher`]).
pub type EdgeMap = HashMap<u32, Value, U32BuildHasher>;
/// A `u32`-keyed map identity-hashed like [`EdgeMap`] — for the per-node edge-type
/// buckets and edge extra-labels, probed per node/edge on the hot traversal + ingest
/// paths (the same ~65ns-per-SipHash-probe win the edge-property map already takes).
type U32Map<V> = HashMap<u32, V, U32BuildHasher>;

/// Above this many indexes (or ranges), `index_on_base` / `is_range_indexed` read a SET instead of
/// scanning the vector (item 922).
///
/// Chosen from the break-even, not by taste. A `SET` on an UNINDEXED key, 20,000 writes, min of 3:
/// the scan costs about 0.32 ns per index (22.6 ns at 0 rising to 44.0 at 64) and the set is a flat
/// ~27 ns whatever the count, so the two cross near twelve. Below that the scan is cheaper and the
/// set form measured 18% WORSE at one index and 14% at four; above it the scan keeps climbing and
/// the set does not.
const INDEX_SET_MIN: usize = 12;

/// Rows [`Store::bool_eq_fraction`] reads before it stops counting and starts estimating.
///
/// 4096 keeps the whole walk inside a few cache lines' worth of work and makes the statistic
/// O(1) in the graph size, which is the point — the exact count it replaces was O(N) and ran on
/// every execution (item 990). The sampling error at the threshold it feeds is ~0.4% (one sigma
/// at p = 0.06 over 4096 draws), an order of magnitude finer than the 2% cost difference between
/// the two routes anywhere near that threshold.
const BOOL_FRACTION_SAMPLE_ROWS: usize = 4096;

/// A stride near `n`'s golden-ratio section, forced coprime with `n`.
///
/// Coprime means the walk `i += step (mod n)` visits distinct indices for the whole sample rather
/// than cycling early, and the golden ratio is the classical low-discrepancy choice: successive
/// samples interleave rather than clumping. Both matter because a naive `n / SAMPLE` stride
/// ALIASES against periodic data — `seekcross_948`'s own columns are `(i * 97) % 100`, so a
/// stride sharing a factor with 100 would sample a biased slice of the period and could report
/// 0% or 100% for a column that is neither.
fn coprime_golden_step(n: usize) -> usize {
    const fn gcd(mut a: usize, mut b: usize) -> usize {
        while b != 0 {
            (a, b) = (b, a % b);
        }
        a
    }
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_precision_loss,
        clippy::cast_sign_loss
    )]
    let mut step = ((n as f64) * 0.618_033_988_749_894_8) as usize | 1;
    step = step.max(1).min(n - 1);
    // n >= 2 here (callers check the small case), so a coprime stride always exists; 1 is the
    // backstop and is itself coprime with everything.
    let mut guard = 0;
    while gcd(step, n) != 1 && guard < 64 {
        step = if step + 2 < n { step + 2 } else { 1 };
        guard += 1;
    }
    if gcd(step, n) == 1 {
        step
    } else {
        1
    }
}

/// How many distinct label ids a small delete batch's victims may carry before `delete_nodes`
/// stops tracking them on the stack and falls back to sweeping every bucket (item 923).
///
/// `TARGETED_MAX` victims with one or two labels each fits easily; the cap exists so the capture
/// needs no allocation on a path whose whole cost is a few hundred nanoseconds.
const VICTIM_LABELS_MAX: usize = 16;

/// How many DISTINCT labels the store must hold before a small delete bothers to look up which
/// buckets its victims are actually in, rather than sweeping them all (item 923).
///
/// Below this the sweep visits almost nothing and the lookup is pure overhead. Chosen from the
/// break-even: the capture costs a fixed ~10-20 ns and each avoided bucket visit is a
/// `binary_search` worth about 7 ns, so it pays once it skips three or four buckets.
const LABEL_CAPTURE_MIN: usize = 4;

/// A `Value` ordered by the value contract's total order (`cmp_total`) — the key
/// type for a range index's `BTreeMap`. It DELEGATES to `cmp_total`; it does not
/// restate ordering. `Eq` is "compares equal under `cmp_total`", so values the
/// total order ties (two NaNs, `-0.0`/`0.0`) share a bucket, exactly as grouping
/// does.
#[derive(Clone)]
struct OrdVal(Value);

impl PartialEq for OrdVal {
    fn eq(&self, other: &Self) -> bool {
        crate::value::cmp_total(&self.0, &other.0) == Ordering::Equal
    }
}
impl Eq for OrdVal {}
impl PartialOrd for OrdVal {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for OrdVal {
    fn cmp(&self, other: &Self) -> Ordering {
        crate::value::cmp_total(&self.0, &other.0)
    }
}

/// A range index on one node property `key`: values ordered by `cmp_total` ->
/// node ids. Holds only NON-NULL present values (a null never passes a range
/// predicate — the operand makes it UNKNOWN — so excluding it keeps the seek in
/// step with a scan+filter).
#[derive(Clone)]
struct RangeIndex {
    key: String,
    map: BTreeMap<OrdVal, Vec<u32>>,
}

/// One indexed interval: an out-edge's `[lo, hi]` (read from two numeric edge
/// props at build time), plus the edge id and its neighbour. Copied inline so an
/// overlap seek never touches the boxed edge-property map — the whole point of the
/// index (the boxed post-filter is what `examples/interval_bench` measures as the
/// cost).
#[derive(Clone, Copy)]
struct Iv {
    lo: f64,
    hi: f64,
    eid: u32,
    nbr: u32,
}

/// The opt-in edge INTERVAL index for one `(lo_key, hi_key)` pair over OUT-edges.
/// Per source node its intervals are held BOTH sorted by `lo` ascending and by
/// `hi` ascending, so an overlap query `[qlo, qhi]` (an edge overlaps iff
/// `lo <= qhi AND hi >= qlo`) can SEED from whichever axis is more selective and
/// post-filter the other — the RI-tree-lite rule from the bitemporal index (seed
/// from the selective axis; never materialize and intersect both stabs).
#[derive(Clone)]
struct IntervalIndex {
    lo_key: String,
    hi_key: String,
    by_lo: Vec<Vec<Iv>>,
    by_hi: Vec<Vec<Iv>>,
}

/// A typed property column, indexed by node id. `present[i]` is false where node
/// `i` does not carry this property (reads as `Value::Null`). One variant per
/// value type; a heterogeneous property falls to `Gen`.
#[derive(Clone, Debug)]
pub enum Column {
    // Every TYPED variant carries a `nulls` bitset parallel to `present`: a STORED
    // present-null (`SET k = null`) is `present[i] = false, nulls[i] = true`. So a value
    // read (`read`, the gather fast path — both gated on `present`) sees NULL exactly as
    // for an absent slot, but PRESENCE (`present_at` = `present || nulls`) counts it — the
    // column NEVER de-opts to `Gen` on a null, and `has('k')` still sees it. `Gen` needs
    // no `nulls` bit: it stores a `Value::Null` in `data` directly (present = true).
    Num {
        data: Vec<f64>,
        present: Vec<bool>,
        nulls: Vec<bool>,
    },
    Str {
        data: Vec<GStr>,
        present: Vec<bool>,
        nulls: Vec<bool>,
    },
    /// A DICTIONARY-encoded string column: `codes[i]` indexes `dict` (the distinct
    /// values, in first-appearance order), so a low-cardinality column (a `dept` of
    /// five values across 100k rows) stores one small `dict` plus a `u32` per row.
    /// DISTINCT / GROUP BY / equality over it dedup and match on the `u32` code
    /// instead of hashing string content — that is the whole point. Produced ONLY by
    /// [`materialize`] when the cardinality stays under a cap; reads yield the SAME
    /// `Value::Str` as an equivalent `Str` column, and any typed write decodes it
    /// back to `Str` first (writes are the cold path), so it is a pure read encoding.
    Dict {
        dict: Vec<GStr>,
        codes: Vec<u32>,
        present: Vec<bool>,
        nulls: Vec<bool>,
    },
    Bool {
        data: Vec<bool>,
        present: Vec<bool>,
        nulls: Vec<bool>,
    },
    /// A homogeneous temporal column: every present value is the SAME kind
    /// (`kind`). A temporal of a DIFFERENT kind — or a non-temporal — written to it
    /// promotes it to `Gen`, matching the TS engine's one-kind-per-column model.
    Temporal {
        kind: crate::temporal::TemporalKind,
        data: Vec<crate::temporal::Temporal>,
        present: Vec<bool>,
        nulls: Vec<bool>,
    },
    Gen {
        data: Vec<Value>,
        present: Vec<bool>,
    },
}

impl Column {
    fn with_capacity_num(n: usize) -> Self {
        Self::Num {
            data: vec![0.0; n],
            present: vec![false; n],
            nulls: vec![false; n],
        }
    }

    /// Read node `i`'s value from this column (NULL if absent OR a stored present-null;
    /// both gate on `present`, which a present-null clears). The per-node accessor
    /// operators use when they hold a `&Column` directly.
    #[must_use]
    pub fn read(&self, i: usize) -> Value {
        let idx = i;
        match self {
            Self::Num { data, present, .. } if present[idx] => Value::Num(data[idx]),
            Self::Str { data, present, .. } if present[idx] => Value::Str(data[idx].clone()),
            Self::Dict {
                dict,
                codes,
                present,
                ..
            } if present[idx] => Value::Str(dict[codes[idx] as usize].clone()),
            Self::Bool { data, present, .. } if present[idx] => Value::Bool(data[idx]),
            Self::Temporal { data, present, .. } if present[idx] => Value::Temporal(data[idx]),
            Self::Gen { data, present } if present[idx] => data[idx].clone(),
            _ => Value::Null,
        }
    }

    /// The number of node slots this column holds (== `node_count`).
    fn len(&self) -> usize {
        match self {
            Self::Num { present, .. }
            | Self::Str { present, .. }
            | Self::Dict { present, .. }
            | Self::Bool { present, .. }
            | Self::Temporal { present, .. }
            | Self::Gen { present, .. } => present.len(),
        }
    }

    /// A fresh column sized for `n` nodes, all absent, whose type matches `v`'s —
    /// or `Gen` for a value with no unboxed column form (`Null`, `List`).
    fn new_absent(v: &Value, n: usize) -> Self {
        match v {
            Value::Num(_) => Self::Num {
                data: vec![0.0; n],
                present: vec![false; n],
                nulls: vec![false; n],
            },
            Value::Str(_) => Self::Str {
                data: vec![GStr::from(""); n],
                present: vec![false; n],
                nulls: vec![false; n],
            },
            Value::Bool(_) => Self::Bool {
                data: vec![false; n],
                present: vec![false; n],
                nulls: vec![false; n],
            },
            // A temporal seeds a homogeneous typed column of its kind; absent slots
            // hold the value itself as a harmless placeholder (present-gated).
            Value::Temporal(t) => Self::Temporal {
                kind: t.kind(),
                data: vec![*t; n],
                present: vec![false; n],
                nulls: vec![false; n],
            },
            // Records/maps (and null/list) have no typed column form yet — Gen.
            Value::Node(_) | Value::Edge(_) => {
                unreachable!("element ref is never a stored property value")
            }
            Value::Null | Value::List(_) | Value::Record(_) | Value::Map(_) => Self::Gen {
                data: vec![Value::Null; n],
                present: vec![false; n],
            },
        }
    }

    /// Append one absent slot — what every existing column does when a node is
    /// added, so all columns stay length `node_count`.
    fn push_absent(&mut self) {
        match self {
            Self::Num {
                data,
                present,
                nulls,
            } => {
                data.push(0.0);
                present.push(false);
                nulls.push(false);
            }
            Self::Str {
                data,
                present,
                nulls,
            } => {
                data.push(GStr::from(""));
                present.push(false);
                nulls.push(false);
            }
            Self::Dict {
                codes,
                present,
                nulls,
                ..
            } => {
                codes.push(0);
                present.push(false);
                nulls.push(false);
            }
            Self::Bool {
                data,
                present,
                nulls,
            } => {
                data.push(false);
                present.push(false);
                nulls.push(false);
            }
            Self::Temporal {
                kind,
                data,
                present,
                nulls,
            } => {
                data.push(kind.zero());
                present.push(false);
                nulls.push(false);
            }
            Self::Gen { data, present } => {
                data.push(Value::Null);
                present.push(false);
            }
        }
    }

    /// Append `v` as a NEW present cell — the bulk-load append that skips the
    /// `push_absent` + `set` two-step (which grows the column then overwrites the
    /// slot). Produces exactly the same column state; a present-null and a temporal
    /// take the grow-then-`set` path so their (fiddly) logic stays in one place, and
    /// a type mismatch promotes to `Gen` first, just like `set`.
    fn push_value(&mut self, v: Value) {
        self.decode_dict();
        if !self.accepts(&v) {
            *self = self.to_gen();
        }
        match (&mut *self, v) {
            (
                Self::Num {
                    data,
                    present,
                    nulls,
                },
                Value::Num(x),
            ) => {
                data.push(x);
                present.push(true);
                nulls.push(false);
            }
            (
                Self::Str {
                    data,
                    present,
                    nulls,
                },
                Value::Str(s),
            ) => {
                data.push(s);
                present.push(true);
                nulls.push(false);
            }
            (
                Self::Bool {
                    data,
                    present,
                    nulls,
                },
                Value::Bool(b),
            ) => {
                data.push(b);
                present.push(true);
                nulls.push(false);
            }
            (Self::Gen { data, present }, val) => {
                data.push(val);
                present.push(true);
            }
            (col, val) => {
                // Present-null / temporal: grow then set — reuses `set`'s logic.
                col.push_absent();
                let i = col.len() - 1;
                col.set(i, val);
            }
        }
    }

    /// Whether this column can store `v` without a type change. A typed column ACCEPTS a
    /// `Null` (stored as a present-null via the `nulls` bit — no de-opt). A temporal
    /// column accepts its OWN kind; a different temporal kind promotes to `Gen`.
    pub(crate) fn accepts(&self, v: &Value) -> bool {
        match (self, v) {
            (Self::Num { .. }, Value::Num(_) | Value::Null)
            | (Self::Str { .. }, Value::Str(_) | Value::Null)
            | (Self::Dict { .. }, Value::Str(_) | Value::Null)
            | (Self::Bool { .. }, Value::Bool(_) | Value::Null)
            | (Self::Temporal { .. }, Value::Null)
            | (Self::Gen { .. }, _) => true,
            (Self::Temporal { kind, .. }, Value::Temporal(t)) => t.kind() == *kind,
            _ => false,
        }
    }

    /// Rebuild as a `Gen` column preserving present values — the promotion a typed
    /// column undergoes when a value of another type is written to it.
    fn to_gen(&self) -> Self {
        let n = self.len();
        let mut data = vec![Value::Null; n];
        let mut present = vec![false; n];
        for i in 0..n {
            if self.present_at(i) {
                data[i] = self.read(i);
                present[i] = true;
            }
        }
        Self::Gen { data, present }
    }

    /// Whether node `i` carries a PRESENT property here — a typed value OR a stored
    /// present-null (`present || nulls`). The SINGLE source of truth for presence, so
    /// every `has('k')` / `PropertyExists` / `hasKey` counts a stored null. (A VALUE read
    /// gates on `present` alone, so a present-null reads NULL.)
    #[must_use]
    pub fn present_at(&self, i: usize) -> bool {
        match self {
            Self::Num { present, nulls, .. }
            | Self::Str { present, nulls, .. }
            | Self::Dict { present, nulls, .. }
            | Self::Bool { present, nulls, .. }
            | Self::Temporal { present, nulls, .. } => present[i] || nulls[i],
            Self::Gen { present, .. } => present[i],
        }
    }

    /// The two bit vectors `present_at` reads, hoisted ONCE for a caller that asks per element.
    ///
    /// Returns `(present, nulls)`, where `nulls` is EMPTY for a `Gen` column (which keeps its null
    /// in `data`, and whose `present` bit is already the presence answer). So a caller's per-element
    /// test is `present[i] || (!nulls.is_empty() && nulls[i])`, which is `present_at(i)` without
    /// re-matching the column variant on every element — the same reason item 934 hoists keys and
    /// predicates into dense arrays instead of reading them off a `Step` per row.
    #[must_use]
    pub fn presence_bits(&self) -> (&[bool], &[bool]) {
        match self {
            Self::Num { present, nulls, .. }
            | Self::Str { present, nulls, .. }
            | Self::Dict { present, nulls, .. }
            | Self::Bool { present, nulls, .. }
            | Self::Temporal { present, nulls, .. } => (present, nulls),
            Self::Gen { present, .. } => (present, &[]),
        }
    }

    /// Does cell `i` hold a NON-NULL value? The question `count(<expr>)` asks, answered
    /// without boxing the cell — which for a `Str`/`Dict` column means no `Arc` clone per
    /// row just to discover that the value exists.
    ///
    /// This is NOT [`present_at`](Self::present_at): that one counts a stored present-null,
    /// because `has('k')` / `PropertyExists` must. A value READ gates on `present` alone (a
    /// present-null reads NULL), so for every typed variant the `present` bit IS this
    /// question; only `Gen` keeps its null in `data` and has to look.
    #[must_use]
    pub fn has_value_at(&self, i: usize) -> bool {
        match self {
            Self::Num { present, .. }
            | Self::Str { present, .. }
            | Self::Dict { present, .. }
            | Self::Bool { present, .. }
            | Self::Temporal { present, .. } => present[i],
            Self::Gen { data, present } => present[i] && !data[i].is_null(),
        }
    }

    /// Replace a `Dict` encoding with the equivalent `Str` column in place — the
    /// one-time cost a dictionary-encoded column pays on its first value write, so
    /// every mutator below can assume the plain `Str` representation. A no-op on any
    /// other variant.
    fn decode_dict(&mut self) {
        let Self::Dict {
            dict,
            codes,
            present,
            nulls,
        } = self
        else {
            return;
        };
        let dict = std::mem::take(dict);
        let codes = std::mem::take(codes);
        let present = std::mem::take(present);
        let nulls = std::mem::take(nulls);
        let data: Vec<GStr> = codes
            .iter()
            .zip(&present)
            .map(|(&c, &p)| {
                if p {
                    dict[c as usize].clone()
                } else {
                    GStr::from("")
                }
            })
            .collect();
        *self = Self::Str {
            data,
            present,
            nulls,
        };
    }

    /// Dictionary-encode this column in place if it is a low-cardinality `Str`
    /// column (a categorical `city`/`dept`/`status`) — the forward of [`decode_dict`].
    /// A no-op on any other variant, or a `Str` column too high-cardinality to pay
    /// (see [`dict_encode`]). Incremental `add_node_with_id` builds plain `Str`
    /// columns; a bulk loader runs this once so categorical columns get the same
    /// code-based encoding the `materialize` path already gives, which turns GROUP BY
    /// / DISTINCT / equality over them into `u32`-code work instead of string hashing.
    fn try_dict_encode(&mut self, cap: usize) {
        if let Self::Str {
            data,
            present,
            nulls,
        } = self
        {
            let data = std::mem::take(data);
            let present = std::mem::take(present);
            let nulls = std::mem::take(nulls);
            *self =
                dict_encode(data, present, nulls, cap).unwrap_or_else(|(data, present, nulls)| {
                    Self::Str {
                        data,
                        present,
                        nulls,
                    }
                });
        }
    }

    /// Set node `i` to `v`, marking it present. The caller guarantees the column
    /// `accepts` `v` (promoting to `Gen` first if not).
    fn set(&mut self, i: usize, v: Value) {
        // A dictionary column is a read encoding — decode to `Str` before mutating,
        // so it never has to grow its dict on the write path.
        self.decode_dict();
        // A stored NULL keeps a typed column TYPED: clear the value bit, set the null
        // bit (so `read` yields NULL but `present_at` still counts it). `Gen` stores the
        // `Value::Null` in `data` directly.
        if matches!(v, Value::Null) {
            match self {
                Self::Num { present, nulls, .. }
                | Self::Str { present, nulls, .. }
                | Self::Bool { present, nulls, .. }
                | Self::Temporal { present, nulls, .. } => {
                    present[i] = false;
                    nulls[i] = true;
                }
                Self::Gen { data, present } => {
                    data[i] = Value::Null;
                    present[i] = true;
                }
                Self::Dict { .. } => unreachable!("decoded to Str above"),
            }
            return;
        }
        match (self, v) {
            (
                Self::Num {
                    data,
                    present,
                    nulls,
                },
                Value::Num(x),
            ) => {
                data[i] = x;
                present[i] = true;
                nulls[i] = false;
            }
            (
                Self::Str {
                    data,
                    present,
                    nulls,
                },
                Value::Str(s),
            ) => {
                data[i] = s;
                present[i] = true;
                nulls[i] = false;
            }
            (
                Self::Bool {
                    data,
                    present,
                    nulls,
                },
                Value::Bool(b),
            ) => {
                data[i] = b;
                present[i] = true;
                nulls[i] = false;
            }
            (
                Self::Temporal {
                    data,
                    present,
                    nulls,
                    ..
                },
                Value::Temporal(t),
            ) => {
                data[i] = t;
                present[i] = true;
                nulls[i] = false;
            }
            (Self::Gen { data, present }, v) => {
                data[i] = v;
                present[i] = true;
            }
            _ => unreachable!("column must accept the value (promote to Gen first)"),
        }
    }

    /// Mark node `i` absent — a removed property reads as NULL AND stops being present
    /// (distinct from a stored present-null, which stays present).
    fn set_absent(&mut self, i: usize) {
        match self {
            Self::Num { present, nulls, .. }
            | Self::Str { present, nulls, .. }
            | Self::Dict { present, nulls, .. }
            | Self::Bool { present, nulls, .. }
            | Self::Temporal { present, nulls, .. } => {
                present[i] = false;
                nulls[i] = false;
            }
            Self::Gen { present, .. } => present[i] = false,
        }
    }

    /// Drop the last node slot — the inverse of `push_absent`, used when a
    /// transaction rolls back the node that a logged `add_node` appended.
    fn pop_last(&mut self) {
        match self {
            Self::Num {
                data,
                present,
                nulls,
            } => {
                data.pop();
                present.pop();
                nulls.pop();
            }
            Self::Str {
                data,
                present,
                nulls,
            } => {
                data.pop();
                present.pop();
                nulls.pop();
            }
            Self::Dict {
                codes,
                present,
                nulls,
                ..
            } => {
                codes.pop();
                present.pop();
                nulls.pop();
            }
            Self::Bool {
                data,
                present,
                nulls,
            } => {
                data.pop();
                present.pop();
                nulls.pop();
            }
            Self::Temporal {
                data,
                present,
                nulls,
                ..
            } => {
                data.pop();
                present.pop();
                nulls.pop();
            }
            Self::Gen { data, present } => {
                data.pop();
                present.pop();
            }
        }
    }
}

/// One entry in a transaction's undo log — the inverse of a single mutation,
/// captured with just enough prior state to reverse it exactly. Applied in
/// reverse order on rollback, with logging disabled so undos do not re-log.
/// One change a committed transaction made — the unit of the observation-only CDC
/// stream. Recorded alongside the undo log (a write that changes nothing is not reported) and handed to
/// observers AFTER commit, so it can never veto a write. Ids reference the store's
/// dense node ids / monotonic edge ids.
#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    NodeAdded(u32),
    NodeDeleted(u32),
    NodeProp {
        node: u32,
        // Shared with the undo record's key (item 2738): one allocation per run of same-key writes, not per row.
        key: std::sync::Arc<str>,
    },
    /// A node gained or lost a label (`SET n:Label` / `REMOVE n:Label`). Treated
    /// like a node change for CDC scoping — the node's current label set/props are
    /// re-read.
    NodeLabel(u32),
    EdgeAdded(u32),
    EdgeDeleted(u32),
    EdgeProp {
        eid: u32,
        // Shared with the undo record's key, as `NodeProp`'s (item 2739).
        key: std::sync::Arc<str>,
    },
}

/// The edge property cells an eager delete dropped (`Store::eager_edge_cells`), kept so a rollback
/// can put them back: grouped by key, so a delete clones each key once rather than once per cell.
/// Held BESIDE the undo log (`Store::undo_cells`), not in its records: a field in `RestoreNode`
/// grew every `Undo` from 104 to 128 bytes, and every write in a transaction logs one, which cost
/// ~5% on a batch delete with no edge properties at all (item 3724).
type EdgeCells = Vec<(String, Vec<(u32, Value)>)>;

#[derive(Clone)]
enum Undo {
    /// Undo `add_node`: pop the last (highest-id) node. Adds grow `node_count`
    /// monotonically, so reverse-order undo always pops the current top.
    AddNode,
    /// Undo an `add_node` that REUSED the freed slot `id` (item 3725): tombstone it again and
    /// hand it back to the free list, which is where it came from.
    AddNodeAt { id: u32 },
    /// Nothing to undo: a stacked transaction wrote a label that was already so (see [`Store::touched_since`]).
    Wrote { node: u32 },
    /// Undo `add_edge`: delete the edge by its id from both endpoints.
    AddEdge { u: u32, v: u32, eid: u32 },
    /// Undo `add_label`: strip the label from the node again.
    AddLabel { node: u32, label: String },
    /// Undo `remove_label`: restore the label membership.
    RemoveLabel { node: u32, label: String },
    /// Undo `set_prop`/`remove_prop`: restore the cell to its prior state.
    RestoreCell {
        node: u32,
        // Shared, not owned: a statement writing one key on N rows records N cells, and owning the key cost an
        // allocation per row (item 2737). `undo_key` hands out the same `Arc` while the key repeats.
        key: std::sync::Arc<str>,
        prev_present: bool,
        prev_value: Value,
    },
    /// Undo `set_edge_prop`/`remove_edge_prop`: restore the edge cell (`None` =
    /// was absent).
    RestoreEdgeCell {
        eid: u32,
        // Shared, as `RestoreCell`'s (item 2739).
        key: std::sync::Arc<str>,
        prev: Option<Value>,
    },
    /// Undo `delete_edge`: re-insert the exact adjacency entries removed, each
    /// tagged `(node, is_out, adj)` so it goes back to the right list.
    RestoreEdge { entries: Vec<(u32, bool, Adj)> },
    /// Undo `delete_node`: un-tombstone and restore its adjacency (both its own
    /// lists and the neighbours' mirrors), label memberships, and properties.
    RestoreNode {
        id: u32,
        out: Vec<Adj>,
        inc: Vec<Adj>,
        labels: Vec<String>,
        props: Vec<(String, bool, Value)>,
    },
}

/// A point in the open transaction to undo back to (see [`Store::savepoint`]).
#[derive(Clone, Copy, Debug, Default)]
pub struct Savepoint {
    undo: usize,
    changes: usize,
}

/// The DECLARATIVE schema captured the first time a schema op runs inside a transaction,
/// so `rollback` can revert it — a `createIndex` / constraint / validator / invariant run
/// in a transaction reverts with the rest of the transaction (see [`Store::rollback`]).
///
/// Only NAMES / CONFIG are captured, never index bucket DATA: the declarative registries
/// and an index's IDENTITY (its path / interval keys / the edge-type flag) are mutated
/// ONLY by schema ops, never by data writes, so a lazy capture at the first schema op is
/// exact. A pre-existing index's bucket data is maintained across the rollback by the data
/// undos; an index CREATED in the tx is dropped, and one DROPPED in the tx is rebuilt from
/// the (already-restored) data.
#[derive(Clone)]
struct SchemaSnapshot {
    unique: Vec<(String, Vec<String>)>,
    required: Vec<(String, String)>,
    e_unique: Vec<(String, Vec<String>)>,
    e_required: Vec<(String, String)>,
    v_type: Vec<TypeRule>,
    e_type: Vec<TypeRule>,
    cardinality: Vec<CardRule>,
    validators: Vec<ValidatorRule>,
    invariants: Vec<InvariantRule>,
    /// Hash-index identities (the dotted paths) — bucket data is excluded.
    index_paths: Vec<Vec<String>>,
    /// RANGE-index identities (the keys) — bucket data excluded, exactly as `index_paths`
    /// excludes it (item 1005).
    ///
    /// This field did not exist until 1005, so `restore_schema` reverted a tx-created HASH index
    /// and left a tx-created RANGE index standing — found incidentally at item 922, left as "a
    /// semantics change needing its own decision", and decided since: a rollback that leaves an
    /// index behind is a bug.
    range_keys: Vec<String>,
    /// The interval index's `(lo, hi)` keys, or `None` if there was none.
    interval_keys: Option<(String, String)>,
    /// Whether the opt-in edge-type index was active.
    edge_type_index: bool,
}

/// One adjacency entry: the neighbour node, the edge's interned type id, and the
/// edge's identity (`eid`). A directed edge appears once in its source's `out`
/// and once in its target's `in`, both with the SAME `eid` — so trail semantics
/// (no edge reused within one path) can dedup on `eid` regardless of direction.
#[derive(Clone, Copy, Debug)]
pub struct Adj {
    pub nbr: u32,
    pub etype: u32,
    pub eid: u32,
}

/// A scalar / list / open-record property type for a TYPE constraint. The names
/// mirror the scalar set the TS engine's `PropType` accepts (its closed-record
/// `record { … }` specs are a later addition here). `AnyRecord` is `any record`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PropType {
    String,
    Number,
    Boolean,
    Date,
    LocalTime,
    DateTime,
    ZonedTime,
    ZonedDateTime,
    Duration,
    List,
}

impl PropType {
    /// Parse a scalar type keyword. `None` for anything else (a record keyword is
    /// handled by [`TypeSpec::parse`]).
    fn from_name(s: &str) -> Option<Self> {
        Some(match s {
            "string" => Self::String,
            "number" => Self::Number,
            "boolean" => Self::Boolean,
            "date" => Self::Date,
            "localtime" => Self::LocalTime,
            "datetime" => Self::DateTime,
            "zoned_time" => Self::ZonedTime,
            "zoned_datetime" => Self::ZonedDateTime,
            "duration" => Self::Duration,
            "list" => Self::List,
            _ => return None,
        })
    }
    fn to_name(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Number => "number",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::LocalTime => "localtime",
            Self::DateTime => "datetime",
            Self::ZonedTime => "zoned_time",
            Self::ZonedDateTime => "zoned_datetime",
            Self::Duration => "duration",
            Self::List => "list",
        }
    }
}

/// A declared property TYPE: a scalar, a closed `record { field :: type, … }` (an
/// exact field set, each field itself a `TypeSpec`, so records nest), or the open
/// `any record`. Mirrors the TS engine's `TypeSpec`.
#[derive(Clone, PartialEq, Eq)]
pub enum TypeSpec {
    Scalar(PropType),
    /// A closed record: sorted `(name, type, not_null)` fields. A field is optional
    /// (absent or null both satisfy it) unless `not_null`. Closed on extras.
    Record(Vec<(String, TypeSpec, bool)>),
    /// The open record type — matches any record value regardless of shape.
    AnyRecord,
}

impl TypeSpec {
    /// Parse a constraint type name (scalar / `record { … }` / `any record`),
    /// optionally suffixed with a top-level ` NOT NULL`. `None` on malformed input.
    fn parse_with_not_null(s: &str) -> Option<(Self, bool)> {
        let mut p = TypeParser {
            s: s.as_bytes(),
            i: 0,
        };
        let t = p.parse_type()?;
        let not_null = if p.eat_kw("not") {
            if !p.eat_kw("null") {
                return None;
            }
            true
        } else {
            false
        };
        p.skip_ws();
        (p.i == p.s.len()).then_some((t, not_null))
    }

    /// The canonical name for the schema dump (round-trips through `parse`).
    fn to_name(&self) -> String {
        match self {
            Self::Scalar(t) => t.to_name().to_string(),
            Self::Record(fields) => {
                let inner: Vec<String> = fields
                    .iter()
                    .map(|(k, t, nn)| {
                        format!("{k}::{}{}", t.to_name(), if *nn { " NOT NULL" } else { "" })
                    })
                    .collect();
                format!("record{{{}}}", inner.join(","))
            }
            Self::AnyRecord => "any record".to_string(),
        }
    }
}

/// A tiny recursive-descent parser for a constraint type expression (ported from
/// the now-removed lenke-core's `TypeParser`).
struct TypeParser<'a> {
    s: &'a [u8],
    i: usize,
}

impl TypeParser<'_> {
    fn skip_ws(&mut self) {
        while self.i < self.s.len() && self.s[self.i].is_ascii_whitespace() {
            self.i += 1;
        }
    }
    fn ident(&mut self) -> Option<String> {
        self.skip_ws();
        let start = self.i;
        while self.i < self.s.len()
            && (self.s[self.i].is_ascii_alphanumeric() || self.s[self.i] == b'_')
        {
            self.i += 1;
        }
        (self.i > start).then(|| String::from_utf8_lossy(&self.s[start..self.i]).into_owned())
    }
    fn eat(&mut self, c: u8) -> bool {
        self.skip_ws();
        if self.i < self.s.len() && self.s[self.i] == c {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn eat_kw(&mut self, word: &str) -> bool {
        let save = self.i;
        if self.ident().is_some_and(|w| w.eq_ignore_ascii_case(word)) {
            true
        } else {
            self.i = save;
            false
        }
    }
    fn parse_type(&mut self) -> Option<TypeSpec> {
        let word = self.ident()?;
        if word.eq_ignore_ascii_case("any") {
            return self.eat_kw("record").then_some(TypeSpec::AnyRecord);
        }
        if word.eq_ignore_ascii_case("record") {
            self.skip_ws();
            return if self.i < self.s.len() && self.s[self.i] == b'{' {
                self.parse_record()
            } else {
                Some(TypeSpec::AnyRecord)
            };
        }
        PropType::from_name(&word).map(TypeSpec::Scalar)
    }
    fn parse_record(&mut self) -> Option<TypeSpec> {
        if !self.eat(b'{') {
            return None;
        }
        let mut fields: Vec<(String, TypeSpec, bool)> = Vec::new();
        self.skip_ws();
        if !self.eat(b'}') {
            loop {
                let name = self.ident()?;
                if !self.eat(b':') {
                    return None;
                }
                self.eat(b':'); // optional second colon (`::`)
                let ty = self.parse_type()?;
                let not_null = if self.eat_kw("not") {
                    if !self.eat_kw("null") {
                        return None;
                    }
                    true
                } else {
                    false
                };
                match fields.binary_search_by(|(k, _, _)| k.as_str().cmp(&name)) {
                    Ok(i) => fields[i] = (name, ty, not_null), // duplicate → last wins
                    Err(i) => fields.insert(i, (name, ty, not_null)),
                }
                if self.eat(b',') {
                    continue;
                }
                if self.eat(b'}') {
                    break;
                }
                return None;
            }
        }
        Some(TypeSpec::Record(fields))
    }
}

/// The scalar [`PropType`] a value satisfies, or `None` for a value EXEMPT from a
/// scalar constraint (`Null` and a record/map). Mirrors the TS engine's `value_type`.
fn value_prop_type(v: &Value) -> Option<PropType> {
    Some(match v {
        Value::Node(_) | Value::Edge(_) => {
            unreachable!("element ref is never a stored property value")
        }
        Value::Null | Value::Record(_) | Value::Map(_) => return None,
        Value::Str(_) => PropType::String,
        Value::Num(_) => PropType::Number,
        Value::Bool(_) => PropType::Boolean,
        Value::List(_) => PropType::List,
        Value::Temporal(t) => match t.tag() {
            "localtime" => PropType::LocalTime,
            "datetime" => PropType::DateTime,
            "zoned_time" => PropType::ZonedTime,
            "zoned_datetime" => PropType::ZonedDateTime,
            "duration" => PropType::Duration,
            _ => PropType::Date,
        },
    })
}

/// Whether `v` satisfies `spec`. A top-level `Null` always passes here (the
/// property's own nullability is the separate `not_null` check, applied by the
/// caller); a record/map is exempt from a scalar type. A closed record is checked
/// closed-on-extras with each field optional unless `NOT NULL`. Mirrors the TS engine's
/// `value_matches`.
fn value_matches(v: &Value, spec: &TypeSpec) -> bool {
    if matches!(v, Value::Null) {
        return true;
    }
    match spec {
        TypeSpec::Scalar(ty) => value_prop_type(v).is_none_or(|got| got == *ty),
        TypeSpec::AnyRecord => matches!(v, Value::Record(_) | Value::Map(_)),
        TypeSpec::Record(fields) => {
            let Value::Record(pairs) = v else {
                return false;
            };
            // No extra fields: every present key must be a declared field.
            if pairs.iter().any(|(vk, _)| {
                fields
                    .binary_search_by(|(fk, _, _)| fk.as_str().cmp(vk))
                    .is_err()
            }) {
                return false;
            }
            fields.iter().all(|(fk, ft, not_null)| {
                match pairs.binary_search_by(|(vk, _)| vk.as_ref().cmp(fk.as_str())) {
                    Ok(i) => {
                        let fv = &pairs[i].1;
                        if matches!(fv, Value::Null) {
                            !not_null
                        } else {
                            value_matches(fv, ft)
                        }
                    }
                    Err(_) => !not_null,
                }
            })
        }
    }
}

/// Parse a type-constraint spec (scalar / `record{…}` / `any record`), optionally
/// suffixed ` NOT NULL`. `Err` (`E_INVALID_VALUE`) on malformed input, matching the TS engine.
fn parse_type_spec(spec: &str) -> Result<(TypeSpec, bool), String> {
    TypeSpec::parse_with_not_null(spec).ok_or_else(|| {
        "E_INVALID_VALUE: unknown or malformed type name for a type constraint".to_string()
    })
}

/// Whether a value participates in a unique/index set (a scalar). A null, list, or
/// record is exempt (mirrors the TS engine's index-backed edge uniqueness).
fn is_indexable(v: &Value) -> bool {
    matches!(
        v,
        Value::Str(_) | Value::Num(_) | Value::Bool(_) | Value::Temporal(_)
    )
}

/// A declared TYPE constraint: a property `key` on a vertex label OR edge type
/// (`target`) must be of `ty` (and non-null when `not_null`).
#[derive(Clone)]
struct TypeRule {
    target: String,
    key: String,
    ty: TypeSpec,
    not_null: bool,
}

/// A declared CARDINALITY constraint: a `label` vertex's degree of `etype` edges
/// in `direction` (0 = out, 1 = in) must lie in `min..=max` (`max: None` = ∞).
#[derive(Clone)]
struct CardRule {
    label: String,
    etype: String,
    direction: u8,
    min: u32,
    max: Option<u32>,
}

/// A declared VALIDATOR: a predicate `pred` (parsed from `src`, with the element
/// bound to `var`) that must not be definitely-false for any element carrying
/// `target` (a vertex label or edge type). SQL-`CHECK` semantics: only `false`
/// fails; `null`/unknown passes.
#[derive(Clone)]
struct ValidatorRule {
    target: String,
    var: String,
    src: String,
    /// The composed check queries (vertex + edge form of `MATCH (var:target) WHERE
    /// NOT (src) RETURN var LIMIT 1`) — a non-empty result is a violation. Built by
    /// the exec layer at declaration, run by it on every write.
    checks: Vec<crate::ir::Plan>,
}

/// A declared INVARIANT: a whole-graph GQL query (`plan`, from `src`) that must
/// not yield a boolean-`false` cell.
#[derive(Clone)]
struct InvariantRule {
    name: String,
    src: String,
    /// The parsed whole-graph query; run by the exec layer on every write — any
    /// boolean-`false` cell in the result is a violation.
    plan: crate::ir::Plan,
}

/// The graph. Nodes are dense ids `0..node_count`. Labels and properties are
/// looked up by name; a label bucket (`by_label`) is the seed for a scan.
/// Resource ceilings — ANTI-RUNAWAY bounds, not semantics. A query under the ceiling
/// behaves identically whatever the ceiling is; tripping one is a loud
/// `E_RESOURCE_EXHAUSTED`, never a truncated result. Mirrors the TS engine's `GraphLimits`
/// (same fields, same defaults) so the columnar engine enforces the SAME guards at the
/// SAME thresholds as the shipped row engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GraphLimits {
    /// Ceiling on `range(start, end [, step])` element count.
    pub range: u64,
    /// The STALL guard (owner ruling Q9, item 3717): max hops a variable-length / `repeat`
    /// expansion may take from ONE source. Counted whether or not the walk emits rows, because
    /// a `count(*)` over a dense cyclic graph can run effectively forever with flat memory.
    /// The TS engine's `trailHops`.
    pub trail_hops: u64,
    /// The OOM guard (owner ruling Q9): max rows one variable-length expansion may MATERIALIZE,
    /// summed over its sources. Only paths that hold rows count against it. The TS engine's
    /// `trailRows`.
    pub trail_rows: u64,
    /// Ceiling on the intermediate frontier a fixed-length multi-segment scan may
    /// materialize before the trailing hop/LIMIT prunes it, in ROWS.
    ///
    /// Checked AFTER the frontier exists (see `guard_intermediate`), so it bounds what a
    /// LATER operator may gather — not what producing the frontier itself costs. Its
    /// companion [`Self::intermediate_cells`] is the predictive half.
    pub intermediate: u64,
    /// Ceiling on the intermediate frontier in CELLS — rows times output WIDTH — checked
    /// INCREMENTALLY while `expand` grows it, so the runaway stops before the allocation
    /// rather than after.
    ///
    /// Two things [`Self::intermediate`] cannot do on its own, both learned from an OOM that
    /// took a 61 GB box into its swapfile (2026-10-10):
    ///
    /// **WIDTH.** A row cap is blind to how wide the row is. A 6-hop `MATCH` materializes a
    /// 7-slot frontier, so 12.5M rows is 87.5M cells and some 2 GB once `expand`'s gathers and
    /// clones are counted — while sailing under a 50M-ROW ceiling. Cells is the portable unit
    /// for that (the columns are fixed-width `u32`/`f64`/`i64` on 32- and 64-bit alike, which is
    /// the same argument `intermediate` makes for rows, carried one dimension further). Bytes
    /// would NOT be portable: `keep` is a `Vec<usize>`, 4 bytes on wasm32 and 8 on x86-64.
    ///
    /// **WHEN.** `guard_intermediate` inspects a batch that already exists — Rust evaluates
    /// `guard_intermediate(expand(...))`'s argument first — so the allocation that exhausts the
    /// machine has already happened by the time the row count is read. This one is tested once
    /// per SOURCE ROW inside the expansion loop, so it trips while `keep`/`nbrs` are still
    /// growing and before the per-slot gathers and the `nbrs`/`eids` clones, which are the bulk.
    /// Overshoot is bounded by one vertex's degree.
    ///
    /// The default, 200M cells, is ~800 MB of column data and ~1.2 GB peak through the
    /// expansion. It is deliberately NOT derived from available RAM: a query that fails on a
    /// small box and succeeds on a large one is a divergence, and this repo's guards are
    /// declared so every target trips at the same place.
    pub intermediate_cells: u64,
    /// Ceiling on operator-chain length (parser-applied; `E_SYNTAX` when tripped).
    pub operator_chain: u64,
    /// Max DISTINCT values a string property column may hold and still be
    /// dictionary-encoded (interned to `u32` codes). A performance/memory knob, not a
    /// semantic one: encoded and plain columns read byte-identically. Raise it when you
    /// KNOW a high-cardinality column still repeats heavily (e.g. 50k cities over 10M
    /// rows) so it earns the encoding the default 4096 ceiling would skip; the ≥2×
    /// repetition guard still protects a genuinely-unique column from encoding.
    pub dict_max_distinct: u64,
}

impl Default for GraphLimits {
    fn default() -> Self {
        Self {
            range: 1_000_000,
            trail_hops: 1_000_000,
            trail_rows: 1_000_000,
            intermediate: 50_000_000,
            intermediate_cells: 200_000_000,
            operator_chain: 1_024,
            dict_max_distinct: 4096,
        }
    }
}

/// Stable wire ids for [`GraphLimits`] knobs — the FFI limit setter is ONE export keyed
/// by id (append-only), matching the TS engine's `ConfigId` so the same host code drives both
/// engines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum ConfigId {
    LimitsRange = 0,
    /// The pre-Q9 single knob, kept as an ALIAS: setting it sets BOTH
    /// [`ConfigId::LimitsTrailHops`] and [`ConfigId::LimitsTrailRows`].
    LimitsTrail = 1,
    LimitsIntermediate = 2,
    LimitsOperatorChain = 3,
    LimitsDictMaxDistinct = 4,
    /// The predictive width-aware companion to [`ConfigId::LimitsIntermediate`]. Native-only,
    /// like `LimitsDictMaxDistinct` — the pure-TS engine has no vectorized frontier — so it
    /// takes the next wire id without being surfaced in the TS `GraphLimits`.
    LimitsIntermediateCells = 6,
    /// Max worker threads the graph algorithms may use (opt-in multicore; 1 = serial,
    /// the default). NOT a resource ceiling — a compute knob — but rides the same
    /// id-keyed setter so it needs no new FFI export. See [`Store::effective_parallelism`].
    Parallelism = 5,
    /// [`GraphLimits::trail_hops`], the per-source hop budget (owner ruling Q9, item 3717).
    LimitsTrailHops = 7,
    /// [`GraphLimits::trail_rows`], the per-expansion materialized-row cap (owner ruling Q9).
    LimitsTrailRows = 8,
}

impl ConfigId {
    #[must_use]
    pub const fn from_u32(v: u32) -> Option<Self> {
        match v {
            0 => Some(Self::LimitsRange),
            1 => Some(Self::LimitsTrail),
            2 => Some(Self::LimitsIntermediate),
            3 => Some(Self::LimitsOperatorChain),
            4 => Some(Self::LimitsDictMaxDistinct),
            5 => Some(Self::Parallelism),
            6 => Some(Self::LimitsIntermediateCells),
            7 => Some(Self::LimitsTrailHops),
            8 => Some(Self::LimitsTrailRows),
            _ => None,
        }
    }
}

/// Edges by external id. Every live edge's id is a key. An entry whose edge is dead means that no live edge has the id,
/// unless `twice`.
#[derive(Clone, Default)]
struct EdgeIds {
    /// The lowest of the live edges with an id, or one that was deleted.
    map: FnvMap<GStr, u32>,
    /// Whether two live edges have ever had one id, which a document can do and an INSERT cannot. When the first of them is
    /// deleted, the entry does not say where the other is.
    twice: bool,
}

/// Adjacency is per-node out/in lists (a simple layout for now; a CSR pack is a
/// later optimization that changes nothing above this module).
#[derive(Default)]
pub struct Store {
    node_count: usize,
    /// Resource ceilings (default [`GraphLimits::default`]); set via [`Store::set_limit`].
    limits: GraphLimits,
    /// Opt-in multicore for the graph algorithms: the max worker threads they may use.
    /// `0`/`1` = serial (the default; `Store::default` gives 0, read as 1 via
    /// [`Store::effective_parallelism`]). Set via [`Store::set_limit`]/[`ConfigId::Parallelism`].
    /// A compute knob, not a ceiling; ignored on builds without the `parallel` feature (wasm).
    parallelism: u32,
    /// label name -> the sorted node ids carrying it (the scan seed).
    by_label: FnvMap<String, Vec<u32>>,
    /// The FORWARD direction of `by_label`: node id -> the label ids it carries, as indices into
    /// `label_names`. Length == node_count, so it is pushed with every other per-node vector.
    ///
    /// Without it, reading one node's labels meant probing EVERY bucket with a binary search —
    /// O(the GRAPH's distinct label count) per node, which item 721 measured at 3.4x between a
    /// one-label and a forty-label graph for the same 500 rows, and which no bench fixture could
    /// see because every one gives a node a single label. `by_label` STAYS: it is the label-scan
    /// seed and this does not replace it (item 724).
    ///
    /// NOT kept sorted. `labels_of_refs` resolves the names and sorts THOSE, which is the
    /// canonical order its callers already rely on — sorting ids here would order by intern
    /// sequence instead, and that is the byte-identity surface this change had to get right.
    node_labels: Vec<Vec<u32>>,
    /// Append-only label dictionary: `label_names[id]` is the name, and `label_id` is its inverse.
    /// A label name, once interned, keeps its id for the life of the store.
    label_names: Vec<String>,
    label_id: FnvMap<String, u32>,
    /// property name -> its typed column (length == node_count).
    props: FnvMap<String, Column>,
    /// Cached SORTED property-key list for element-map materialization. Property keys
    /// are only ever ADDED to `props` (a removed value keeps its column), so `props.len()`
    /// changing is exactly the key SET changing — the cache self-invalidates on a length
    /// mismatch, needing no write-path hook. Avoids the per-node `prop_keys()` clone+sort.
    prop_keys_cache: std::sync::RwLock<(usize, std::sync::Arc<[std::sync::Arc<str>]>)>,
    edge_prop_keys_cache: std::sync::RwLock<(usize, std::sync::Arc<[std::sync::Arc<str>]>)>,
    /// Cached forward node→min-label map (see `min_label_map`), keyed on `node_count`.
    /// Labels are immutable once a node is created and `by_label` only grows as nodes
    /// are added, so a `node_count` mismatch is exactly "a node was added" — the one
    /// event that can change the map — and the cache self-invalidates with no write hook.
    #[allow(clippy::type_complexity)]
    min_label_cache:
        std::sync::RwLock<Option<(usize, std::sync::Arc<(Vec<std::sync::Arc<str>>, Vec<u32>)>)>>,
    /// edge-type name -> interned id, and the reverse.
    etype_ids: FnvMap<String, u32>,
    /// LIVE edges per PRIMARY edge type, maintained at every adjacency mutation.
    ///
    /// `rebuild_csr` partitions `out_adj` on `a.etype`, so `out_typed_flat(t)?.len()` is this same
    /// number — but only while the overlay is FRESH, and ONE adjacency write demotes it for the
    /// rest of the session. Items 680/851/852 priced that at 85x on a typed count and refused both
    /// automatic repairs: lazy-on-read is structurally excluded (the accessors return borrows into
    /// the `Vec`s a rebuild replaces) and rebuild-at-commit loses at a 6-27 stale-read break-even.
    /// This is the one design they leave standing — O(1) per write, which is what the TS engine
    /// already does with `edgesByLabel` maintained on insert and removal.
    ///
    /// Indexed by type id and grown on demand by [`Self::bump_etype_count`], so the three
    /// interning sites need no change. [`Self::recomputed_etype_counts`] is the oracle a test
    /// compares this against after every mutation KIND — which is what turns a missed site into a
    /// loud failure instead of a silently wrong count (item 1117 enumerated nine such sites, two
    /// of them moving a whole `Vec` rather than an entry).
    etype_counts: Vec<usize>,
    /// Reads served since the overlay went stale, for [`Self::rearm_before`]. One that passes a tenth of the edges is a
    /// tenth of a read.
    stale_reads: f64,
    /// The steps of [`Self::rebuild_csr_step`] that are done.
    rebuilt_steps: usize,
    /// Per-type SELF-LOOP count, computed on demand and dropped by `invalidate_csr` — item 1155.
    ///
    /// `None` means stale. Lazy rather than MAINTAINED, and that is the whole design decision: a
    /// maintained count would need a delta at each of the eight sites `bump_etype_count` is called
    /// from, every one of which has to get `node == adj.nbr` right, and item 1131 rejected a
    /// maintained count on exactly that surface argument. This hangs off `invalidate_csr`, which
    /// item 1122 established is called by EVERY adjacency write (7 callers) — so it is ONE site,
    /// its correctness argument is "cleared by the same thing that clears the CSR", and the worst
    /// case is one O(E) pass per write-epoch, which is what the query it serves already cost.
    etype_loops: std::sync::RwLock<Option<Vec<usize>>>,
    /// The highest `version` ever handed out. A rollback puts `version` back but not this, and the next write counts on
    /// from here, so a number is never given to two different data states (item 3749) and `version` alone can key a
    /// cache, here (`count_memo`) and in a host.
    last_version: u64,
    /// The `version` of the last edge delete, read by [`epoch`](Store::epoch) for every edge property key and secondary
    /// edge type. Finding which of those the deleted edge had means probing each key's map at a scattered eid, which
    /// is what made a delete cost 3-4x (item 3723), and moving one too many epochs only reruns a live query.
    edge_delete_version: u64,
    /// Stacked transactions (`crate::stack`), for a store built with them.
    stack: Option<Box<crate::stack::Stack>>,
    /// Item 2794: keyless `count(*)` results of pure topology chains, keyed by the chain's plan text and stamped with
    /// the `version` they were computed at; a stale stamp is a miss. Interior mutability for the same
    /// reason as `etype_loops`: every reader holds `&Store`. Bounded — cleared whole past `COUNT_MEMO_CAP` entries.
    count_memo: std::sync::RwLock<FnvMap<String, (u64, f64)>>,
    /// per-node outgoing / incoming adjacency, indexed by node id.
    out_adj: Vec<Vec<Adj>>,
    in_adj: Vec<Vec<Adj>>,
    /// next edge id to hand out — monotonic, so an out/in pair shares one id and
    /// ids stay unique across incremental writes.
    next_eid: u32,
    /// The next number `add_node` / `add_edge` mint an external id from (`"<n>"` / `"e<n>"`), item 3722.
    ///
    /// NOT the slot count. Minting from `node_count` collided after a reload: a snapshot is compacted, so a store
    /// that deleted node `"0"` reloads with two slots and mints `"2"` while a node `"2"` already exists — two nodes
    /// with one id, silently. These counters never go down (a rolled-back insert does not return its number), and
    /// every external id in the minted form, whoever supplied it, pushes them past it (`note_minted_form`).
    ///
    /// LAZILY: a mint first scans the ids appended since the last mint (`*_mint_seen` is how far it got), so an
    /// insert that supplies its own id pays nothing. Noting each id as it was inserted cost +3% on an edge-heavy
    /// NDJSON decode, where every edge id has the minted form.
    node_mint: u64,
    edge_mint: u64,
    node_mint_seen: usize,
    edge_mint_seen: usize,
    /// Deleted edges whose property cells are LEFT in place until a bulk sweep (item 3724).
    ///
    /// Dropping a deleted edge's cells at the delete cost 3-4x on `DETACH DELETE` when edges carry properties (item
    /// 3723): one probe of a per-key hash map at a random eid per cell, plus the undo copy, and every GQL write is a
    /// transaction. Nothing reads those cells after the delete: a later statement matches live edges only, the
    /// constraint checks test liveness, and the host names edges by external id (`edge_by_ext` tests liveness). The
    /// one reader is a `DELETE ... RETURN` tail over the same rows, which drops them eagerly (`eager_edge_cells`).
    /// The rest go in `sweep_dead_edge_cells`: one sequential pass per key once this list is long enough, and only
    /// outside a transaction, so a rollback still finds every cell.
    ///
    /// A LIST, not a bitmap: a push is a sequential write where a bit set at a random eid is a scattered one, and with
    /// no edge property in the store nothing is pushed at all. It stays exact under rollback because each delete's
    /// undo record (`RestoreEdge` one eid, `RestoreNode` its `out` then `inc`) is pushed in the same order as its
    /// eids, so replaying the log in reverse finds them on top and takes them back. Skipping the push when no edge
    /// carries a property keeps that pairing, because edge property keys are never removed: a store that has never
    /// had one has never pushed, so the replay pops an empty list. The one delete that runs DURING a replay, undoing
    /// an `add_edge`, pushes nothing (`delete_edge_inner`'s `replay`): its eid on top would be taken back by the
    /// record below it.
    edge_dead: Vec<u32>,
    /// Deleted node slots an insert reuses, LOWEST first (item 3725, owner ruling Q11). Before this every insert appended,
    /// so a store under create-and-delete churn grew with every node ever created (item 2865: ~250 B RSS per churned
    /// node+edge pair against a constant live set). Lowest first, because the label buckets are sorted by slot and a
    /// reused slot is inserted at its sorted place: handing out ascending slots keeps a batch of reuses near the end.
    free_nodes: std::collections::BinaryHeap<std::cmp::Reverse<u32>>,
    /// Slots deleted inside the open transaction. Free only at COMMIT: a rollback restores a deleted node IN PLACE
    /// (`Undo::RestoreNode`), so its slot must not have been handed out. Each push is paired with that record and
    /// replay pops it.
    freed_in_tx: Vec<u32>,
    /// The INSERTION sequence of each slot's node, EMPTY until a slot is first reused (item 3725). Values that rank
    /// nodes "first inserted first" — a connected component's representative, Dijkstra's tie order, the f64 sum order
    /// PageRank and betweenness pin to match TS — read slot order as insertion order, which is exact until a slot is
    /// reused: a reused slot is LOW and its node NEW. So the first reuse materialises `0..node_count` (the sequence
    /// slot order already implied) and every later insert stamps `next_node_seq`. A store that never reuses pays
    /// nothing. Read through [`insertion_seq`](Store::insertion_seq) and
    /// [`live_in_insertion_order`](Store::live_in_insertion_order).
    node_seq: Vec<u64>,
    next_node_seq: u64,
    /// Set around an `UpdateReturn`'s write: its tail reads the rows the write deleted, and a deleted edge reads as
    /// having no properties (as TS answers, and as a deleted node's cleared columns already do), so this statement's
    /// deletes drop their edges' cells at once, recording them for a rollback.
    eager_edge_cells: bool,
    /// The cells each eager delete dropped, with the index of its undo record: replay restores them right after that
    /// record (see `EdgeCells`). Empty outside a transaction and in every statement that does not read its deletes.
    undo_cells: Vec<(usize, EdgeCells)>,
    /// edge type id per eid (indexed by eid; grows 1:1 with `next_eid`). A DELETED eid's entry
    /// lingers and is never reused. Only undoing an insert gives a slot back (`pop_last_edge`).
    /// The reverse of an `Adj`'s `etype`, needed by `type(edge)` which has only an
    /// eid in hand, not an adjacency entry.
    edge_etype: Vec<u32>,
    /// Per-edge (by eid) flag: does this edge carry SECONDARY labels? Lets a type
    /// filter skip the `edge_extra` HashMap probe for the overwhelming majority of
    /// edges (single-label) whose primary type simply did not match — a scattered
    /// `bool` read instead of a SipHash-of-`u32` + bucket chase. Parallel to
    /// `edge_etype` (grows and shrinks with it). Empty ⇒ treated as all-false.
    edge_has_extra: Vec<bool>,
    /// SECONDARY edge labels (eid -> the labels past the first), mirroring the TS engine's
    /// `e_extra`. An edge's *type* is its first label (`edge_etype`); a multi-label
    /// edge — `-[:X:Y]->` / an ndjson `"labels":["X","Y"]` — carries the rest here.
    /// SPARSE: empty unless some edge has >1 label, so a single-label graph pays
    /// nothing and `edge_has_label` stays the single `u32` compare it replaced.
    edge_extra: U32Map<Vec<u32>>,
    /// Every edge-type id that has EVER appeared as a SECONDARY label (item 1004).
    ///
    /// The per-type CSR partitions key an edge by its PRIMARY type only, so
    /// `out_typed_flat(t).len()` is the exact count of type `t` exactly when no edge carries `t`
    /// as a secondary. The old guard asked the GLOBAL question — "is ANY edge multi-label" — and
    /// so refused the O(1) count for every type in the graph as soon as one unrelated edge gained
    /// a second label: `MATCH (p:P)-[:KNOWS]->() RETURN count(*)` measured 0.3 us on single-label
    /// edges against 368.6 with `["KNOWS","X"]` on every edge, ~1200x, even though `KNOWS` is the
    /// PRIMARY there and its partition is complete.
    ///
    /// MONOTONE — ids are added and never removed. Deleting the last edge that carried `t`
    /// secondarily leaves `t` in here, so the fast path stays declined for it: conservative,
    /// never wrong, and it keeps this free of the delete and rollback paths entirely.
    secondary_etypes: FnvSet<u32>,
    /// `(src, dst)` node ids per eid (indexed by eid, 1:1 with `next_eid`, like
    /// `edge_etype`). Lets an edge be rendered as the TS engine's
    /// `{id, from, to, labels, properties}` map from its eid alone, without scanning
    /// adjacency for its endpoints.
    edge_ends: Vec<(u32, u32)>,
    /// PRESERVED external ids — the stable, user-facing identity of each element,
    /// carried verbatim through ingest → store → egress (and returned by
    /// `element_id`). Ingest uses the id from the file; a created element (INSERT /
    /// addV / addE / Builder) is minted one. Indexed by dense node id / eid.
    node_ext: Vec<GStr>,
    edge_ext: Vec<GStr>,
    /// external node id → dense id, for resolving edge endpoints on ingest and
    /// looking a node up by its stable id. A tombstoned node keeps its entry.
    ext_to_node: FnvMap<GStr, u32>,
    /// external EDGE id → eid — the twin of `ext_to_node`, which edges did not have.
    /// `None` until something asks for an edge BY ID, so a graph that never does pays
    /// one `is_some` branch per `add_edge` and nothing else.
    ///
    /// Every live edge has its id here, and a deleted one may (see [`EdgeIds`]). `RwLock` because the read path has only
    /// `&self` — the same pattern as `prop_keys_cache`.
    ext_to_edge: std::sync::RwLock<Option<EdgeIds>>,
    /// tombstones, indexed by node id. A deleted node keeps its id slot until an
    /// insert reuses it (`free_nodes`, item 3725) and is skipped by every scan and
    /// carries no edges or properties. `deleted.len() == node_count`.
    deleted: Vec<bool>,
    /// how many entries of `deleted` are `true`, maintained on every write to it, so
    /// [`Self::live_node_count`] is O(1). It used to count the bitmap on each call, which
    /// is fine once a query but not once a ROW: the row evaluator's `hasLabel` asks for it
    /// to spot a label covering the whole graph, and a 100k-bool scan there cost 3us a
    /// call. `deleted` is written in exactly five places (two pushes, one set, one pop,
    /// one init); each maintains this.
    deleted_count: usize,
    /// the active transaction's undo log, or `None` outside a transaction
    /// (autocommit — mutations apply directly and record nothing).
    undo: Option<Vec<Undo>>,
    /// The last property key an undo `RestoreCell` recorded, reused while the key repeats (item 2737).
    undo_key: Option<std::sync::Arc<str>>,
    /// the active transaction's change list (observation-only CDC), `Some` exactly
    /// when a transaction is open; moved to `last_commit` on commit, dropped on
    /// rollback. Shorter than the undo log when a write changed nothing (item 3695).
    changes: Option<Vec<Change>>,
    /// the change list of the MOST RECENT committed transaction — what an observer
    /// reads after a write. Empty until the first commit.
    last_commit: Vec<Change>,
    /// The nodes touched since they were last asked for, once a query is watched (`crate::watch`).
    touched: Option<crate::watch::Touched>,
    watches: crate::watch::Watches,
    /// whether the currently-open transaction was started `READ ONLY` (via GQL
    /// `START TRANSACTION READ ONLY`). A write statement consults it and is rejected;
    /// set on START, cleared on COMMIT/ROLLBACK. Meaningless outside a transaction.
    tx_read_only: bool,
    /// `version` + `epochs` captured at `begin`, restored on `rollback`. The undo replay
    /// re-`touch()`es every reverted cell, which would otherwise leave the reactive
    /// change counters ADVANCED after a rolled-back transaction (spuriously invalidating
    /// every subscriber even though nothing effectively changed). `Some` only inside a
    /// transaction. Matches the pure-TS engine, which likewise leaves them untouched.
    tx_snapshot: Option<(u64, FnvMap<String, u64>, u64)>,
    /// The declarative schema captured at the FIRST schema op inside a transaction (see
    /// [`SchemaSnapshot`]), restored on `rollback` so a `createIndex` / constraint /
    /// validator / invariant declared in a transaction reverts with it. `None` until a
    /// schema op runs in an open transaction (data-only transactions never allocate it).
    tx_schema: Option<Box<SchemaSnapshot>>,
    /// declared unique constraints as `(label, keys)` — at most one live node per
    /// label may carry a given key tuple. Enforced by the write statements, not
    /// the store primitives (which stay infallible for rollback).
    unique: Vec<(String, Vec<String>)>,
    /// declared required-property constraints as `(label, key)` — every live node
    /// with `label` must carry a PRESENT value for `key` (present-null counts, per
    /// the null-first-class policy; only absence violates). Enforced by the write
    /// statements, like `unique`.
    required: Vec<(String, String)>,
    /// declared edge unique constraints as `(edge type, keys)` — at most one live
    /// edge of the type may carry a given key tuple (null/list values exempt).
    e_unique: Vec<(String, Vec<String>)>,
    /// declared edge required constraints as `(edge type, key)`.
    e_required: Vec<(String, String)>,
    /// declared vertex TYPE constraints (scalar/list/open-record + NOT NULL).
    v_type: Vec<TypeRule>,
    /// declared edge TYPE constraints (`target` is the edge type).
    e_type: Vec<TypeRule>,
    /// declared cardinality constraints (edge-degree bounds per vertex).
    cardinality: Vec<CardRule>,
    /// declared validators (a per-element predicate; `target` is a label or type).
    validators: Vec<ValidatorRule>,
    /// declared invariants (a whole-graph query that must hold after a write).
    invariants: Vec<InvariantRule>,
    /// edge properties: key -> (eid -> value). Boxed (not columnar) — edges are a
    /// less hot path than node scans, and eids are sparse after deletes. A deleted
    /// edge's props are left behind (eids are never reused, so a dead eid is never
    /// read); reclaiming them is a later tidy.
    edge_props: FnvMap<String, EdgeMap>,
    /// hash indexes on a node property `key`: value's group-key bytes -> node ids
    /// (any label; the seek intersects with the label). Maintained on writes
    /// through the primitives, so a transaction rollback (which replays the
    /// primitives) keeps them consistent.
    indexes: Vec<Index>,
    /// range indexes on a node property `key` (ordered by `cmp_total`).
    ranges: Vec<RangeIndex>,
    /// `index_on_base` / `is_range_indexed` as SETS rather than scans (item 922).
    ///
    /// Every `SET` asks "is this key indexed?" before it writes, and both answers used to be a
    /// LINEAR SCAN with a string compare per entry — so the per-write cost grew with the number of
    /// indexes in the store, including indexes on keys that have nothing to do with the one being
    /// written. Measured on `setindexcount_922`, a `SET` on an UNINDEXED key:
    ///
    ///   indexes      0      1      4     16     64
    ///   before    22.9   22.9   24.4   30.3   43.2 ns   (1.88x)
    ///   control   72.2   72.1   73.1   72.4   74.4 ns   (`add_edge`, flat)
    ///
    /// Derived state, so it is REBUILT by `refresh_index_key_sets` at every site that mutates
    /// `indexes` or `ranges` — and the readers `debug_assert` the set against the scan it replaced,
    /// so a mutation site added later without a refresh is caught rather than silently leaving an
    /// index unmaintained. The first grep for mutation sites found four and MISSED a fifth (the
    /// multi-line `retain` in `restore_schema`), which is why the invariant is also a real test:
    /// `debug_assert` is compiled OUT of `cargo test --release`, the project's own test command, so
    /// the assert alone would never have run. See
    /// `derived_index_key_sets_agree_with_the_vectors_at_every_mutation_site`.
    index_bases: FnvSet<String>,
    /// See `INDEX_SET_MIN` — below it the readers scan instead.
    range_keys: FnvSet<String>,
    /// OPT-IN edge-type index: `edge_type_index` is false and the vectors empty
    /// unless [`create_edge_type_index`](Store::create_edge_type_index) was called
    /// (so a graph that does not need it pays nothing — see `examples/expand_bench`
    /// for why the win is confined to high-degree, many-type nodes). When on,
    /// `out_type_idx[node]`/`in_type_idx[node]` map an edge-type id to that node's
    /// adjacency of that type, so a type-filtered hop seeks the bucket instead of
    /// scanning the whole adjacency. Kept correct across writes/deletes/rollback by
    /// a per-node rebuild whenever a node's flat adjacency changes (the flat lists
    /// stay the source of truth), with an O(1) push on the `add_edge` hot path.
    edge_type_index: bool,
    out_type_idx: Vec<U32Map<Vec<Adj>>>,
    in_type_idx: Vec<U32Map<Vec<Adj>>>,
    /// OPT-IN edge interval index (`None` unless `create_interval_index` was
    /// called). Built from edge props at creation and maintained through the
    /// mutation primitives; an interval-key edge-prop change triggers a full
    /// rebuild (rare — intervals are typically bulk-loaded before the index).
    interval: Option<IntervalIndex>,
    /// CSR READ OVERLAY of the adjacency. `out_adj`/`in_adj` (per-node `Vec`s) stay
    /// the source of truth for writes/rollback; this flattens them into one
    /// contiguous array per direction (offset `off[v]..off[v+1]` is node `v`'s
    /// slice) so a traversal streams cache-friendly memory instead of chasing a
    /// scattered `Vec` pointer per node. Built at load and rebuilt on demand; any
    /// adjacency write clears `csr_fresh`, and `out`/`inc` then fall back to the
    /// per-node `Vec`s (correct, just no CSR speedup until the next rebuild). The
    /// flat arrays are built in `out_adj` order, so a CSR slice is byte-identical to
    /// the `Vec` slice — order-sensitive summations/traversals are unaffected.
    csr_out_off: Vec<u32>,
    csr_out: Vec<Adj>,
    csr_in_off: Vec<u32>,
    csr_in: Vec<Adj>,
    csr_fresh: bool,
    /// When true, `rebuild_csr` is a no-op and the overlay stays stale, so every
    /// adjacency read falls back to the per-node `Vec`s — i.e. the engine runs WITHOUT
    /// the CSR cache. A measurement knob (see the `cache_is_never_a_net_loss` guard): it
    /// lets a test time the SAME workload with and without the cache to prove the caching
    /// machinery never costs more than not having it. Not exposed on the public/FFI
    /// surface; defaults to false (cache on).
    csr_disabled: bool,
    /// PER-TYPE CSR partition of the adjacency, indexed by etype id: `csr_out_typed[t]`
    /// is `(off, adj)` where node `v`'s type-`t` OUT edges are `adj[off[v]..off[v+1]]`,
    /// in the SAME order as they appear in `out_adj[v]` (so a single-type hop iterates a
    /// contiguous slice byte-identically to the flat scan filtering `etype == t`, but
    /// touches only the matching edges — a sparse type no longer pays for the dense
    /// types' degree). Built alongside the flat CSR in `rebuild_csr` and gated by the
    /// same `csr_fresh`; a stale overlay makes the accessor return `None` and the caller
    /// falls back to the flat scan. Untyped/disjunction hops keep the flat CSR (its
    /// out_adj order, which a type-grouped concat would not preserve).
    csr_out_typed: Vec<(Vec<u32>, Vec<Adj>)>,
    csr_in_typed: Vec<(Vec<u32>, Vec<Adj>)>,
    /// TYPED READ OVERLAY of the numeric edge properties. `edge_props` (the boxed
    /// eid→Value maps) stays the source of truth for writes / egress / codecs /
    /// rollback; this densifies each HOMOGENEOUSLY-NUMERIC edge key into a raw
    /// `Vec<f64>` + present bitset indexed by eid, so an edge-property filter /
    /// projection reads a contiguous `f64` (no per-edge hash probe + `Value` unbox —
    /// the cost that dominated `edge/wfilter`/`wproj`). Built at load and rebuilt on
    /// demand; any edge-property write clears `edge_num_fresh`, and readers then fall
    /// back to the boxed `edge_prop` (correct, just no speedup until the next
    /// rebuild). A key with any non-numeric present value is omitted (readers use the
    /// boxed path for it). Values are the SAME as `edge_prop`, so nothing observable
    /// changes — it is a pure read encoding, like the CSR overlay.
    edge_num: HashMap<String, (Vec<f64>, Vec<bool>)>,
    edge_num_fresh: bool,
    /// A mutation counter, bumped by every data mutation primitive (see [`Store::touch`]) and
    /// restored by a rollback (see `last_version`). NOT part of any query result, codec, or ordering — pure
    /// out-of-band metadata for host-side change detection (`useSyncExternalStore`),
    /// so it never affects cross-engine byte-identity. Read via [`Store::version`].
    version: u64,
    /// True during a bulk load ([`begin_bulk`]/[`end_bulk`]): per-element
    /// `touch`/`bump_epoch` is deferred and reconciled once at the end.
    loading: bool,
    /// True while `ext_to_node` inserts are deferred (bulk load). The map is rebuilt
    /// from `node_ext` in one reserved pass by [`materialize_ext`] on the first
    /// lookup / at `end_bulk` — a big graph's reverse map spills cache, so building it
    /// once beats insert-by-insert interleaved with the rest of the load.
    ext_deferred: bool,
    /// Per-TOKEN change epochs: a label / edge-type / property-key name → the
    /// [`version`](Store::version) at which a change last touched it. The FINE
    /// invalidation signal behind global `version` — a React subscription watches
    /// only the tokens its query reads, so an unrelated mutation does not
    /// re-render it. Also metadata (never in a result), read via [`Store::epoch`].
    epochs: FnvMap<String, u64>,
}

// Store holds two derived caches behind `RwLock` (which is not `Clone`), so `Clone`
// is hand-written: every data field is cloned; the caches clone their current value
// (identical `props` / `node_count` keep it valid). A missing field is a compile
// error, so this stays complete as the struct grows.
/// A clone of a field, or nothing when the copy is `light`.
fn heavy<T: Clone + Default>(field: &T, light: bool) -> T {
    if light {
        T::default()
    } else {
        field.clone()
    }
}

impl Clone for Store {
    fn clone(&self) -> Self {
        self.clone_as(false)
    }
}

impl Store {
    /// A clone. A `light` one leaves out what only makes reading quick, with the indexes: at 300k nodes that is over half
    /// of the time. It answers the same, only slower, and is for a copy that is written out once.
    pub(crate) fn clone_as(&self, light: bool) -> Self {
        Self {
            node_count: self.node_count,
            limits: self.limits,
            parallelism: self.parallelism,
            by_label: self.by_label.clone(),
            node_labels: self.node_labels.clone(),
            label_names: self.label_names.clone(),
            label_id: self.label_id.clone(),
            props: self.props.clone(),
            prop_keys_cache: std::sync::RwLock::new(
                self.prop_keys_cache
                    .read()
                    .expect("prop_keys_cache poisoned")
                    .clone(),
            ),
            edge_prop_keys_cache: std::sync::RwLock::new(
                self.edge_prop_keys_cache
                    .read()
                    .expect("edge_prop_keys_cache poisoned")
                    .clone(),
            ),
            min_label_cache: std::sync::RwLock::new(
                self.min_label_cache
                    .read()
                    .expect("min_label_cache poisoned")
                    .clone(),
            ),
            etype_ids: self.etype_ids.clone(),
            etype_counts: self.etype_counts.clone(),
            // Without the overlay, the steps that were done are not.
            stale_reads: if light { 0.0 } else { self.stale_reads },
            rebuilt_steps: if light { 0 } else { self.rebuilt_steps },
            // A CLONE DROPS THE CACHE rather than copying it (item 1155). Copying would be
            // correct, since a clone's adjacency is identical, but `None` is correct too and
            // cannot be wrong if the clone diverges — and this is the explicit-field `Clone`
            // the comment above keeps complete on purpose, so the choice is recorded here.
            etype_loops: std::sync::RwLock::new(None),
            last_version: self.last_version,
            edge_delete_version: self.edge_delete_version,
            stack: self.stack.clone(),
            count_memo: std::sync::RwLock::new(FnvMap::default()), // a cache: the clone recomputes
            out_adj: self.out_adj.clone(),
            in_adj: self.in_adj.clone(),
            next_eid: self.next_eid,
            node_mint: self.node_mint,
            edge_mint: self.edge_mint,
            node_mint_seen: self.node_mint_seen,
            edge_mint_seen: self.edge_mint_seen,
            edge_dead: self.edge_dead.clone(),
            eager_edge_cells: self.eager_edge_cells,
            undo_cells: self.undo_cells.clone(),
            free_nodes: self.free_nodes.clone(),
            freed_in_tx: self.freed_in_tx.clone(),
            node_seq: self.node_seq.clone(),
            next_node_seq: self.next_node_seq,
            edge_etype: self.edge_etype.clone(),
            edge_has_extra: self.edge_has_extra.clone(),
            edge_extra: self.edge_extra.clone(),
            secondary_etypes: self.secondary_etypes.clone(),
            edge_ends: self.edge_ends.clone(),
            node_ext: self.node_ext.clone(),
            edge_ext: self.edge_ext.clone(),
            ext_to_node: self.ext_to_node.clone(),
            ext_to_edge: std::sync::RwLock::new(if light {
                None
            } else {
                let ids = self.ext_to_edge.read().expect("ext_to_edge poisoned");
                ids.clone()
            }),
            deleted: self.deleted.clone(),
            deleted_count: self.deleted_count,
            undo: self.undo.clone(),
            undo_key: self.undo_key.clone(),
            changes: self.changes.clone(),
            last_commit: self.last_commit.clone(),
            touched: None,
            watches: self.watches.clone(),
            tx_read_only: self.tx_read_only,
            tx_snapshot: self.tx_snapshot.clone(),
            tx_schema: self.tx_schema.clone(),
            unique: self.unique.clone(),
            required: self.required.clone(),
            e_unique: self.e_unique.clone(),
            e_required: self.e_required.clone(),
            v_type: self.v_type.clone(),
            e_type: self.e_type.clone(),
            cardinality: self.cardinality.clone(),
            validators: self.validators.clone(),
            invariants: self.invariants.clone(),
            edge_props: self.edge_props.clone(),
            indexes: heavy(&self.indexes, light),
            ranges: heavy(&self.ranges, light),
            index_bases: heavy(&self.index_bases, light),
            range_keys: heavy(&self.range_keys, light),
            edge_type_index: self.edge_type_index && !light,
            out_type_idx: heavy(&self.out_type_idx, light),
            in_type_idx: heavy(&self.in_type_idx, light),
            interval: heavy(&self.interval, light),
            csr_out_off: heavy(&self.csr_out_off, light),
            csr_out: heavy(&self.csr_out, light),
            csr_in_off: heavy(&self.csr_in_off, light),
            csr_in: heavy(&self.csr_in, light),
            csr_fresh: self.csr_fresh && !light,
            csr_disabled: self.csr_disabled,
            csr_out_typed: heavy(&self.csr_out_typed, light),
            csr_in_typed: heavy(&self.csr_in_typed, light),
            edge_num: self.edge_num.clone(),
            edge_num_fresh: self.edge_num_fresh,
            version: self.version,
            loading: self.loading,
            ext_deferred: self.ext_deferred,
            epochs: self.epochs.clone(),
        }
    }
}

impl Store {
    /// Bump the mutation counter. Called by every data-mutation primitive.
    fn touch(&mut self) {
        if self.loading {
            return; // deferred; end_bulk() bumps once and reconciles the epochs
        }
        self.advance_version(1);
    }

    /// Move `version` past every number handed out so far, by `writes`.
    fn advance_version(&mut self, writes: usize) {
        self.last_version = self.last_version.wrapping_add(writes as u64);
        self.version = self.last_version;
        if let (Some(t), None) = (&mut self.touched, &self.changes) {
            t.all = true; // no change list, so nothing says what this touches
        }
    }

    /// Enter bulk-load mode: per-element version/epoch upkeep is deferred (a load
    /// runs no queries, so nothing needs invalidating mid-load). MUST be paired with
    /// [`end_bulk`].
    pub fn begin_bulk(&mut self) {
        self.loading = true;
        self.ext_deferred = true;
    }

    /// Leave bulk-load mode and reconcile: bump the version ONCE and stamp every
    /// token a load could have touched (prop keys, labels, edge types, edge-prop
    /// keys) with it, so a host observing `version`/`epoch` sees the whole load as a
    /// single change (the host fingerprint is the HIGHEST of the dep epochs, so one
    /// stamp per token is enough — see packages/native/src/store.ts).
    pub fn end_bulk(&mut self) {
        self.loading = false;
        self.materialize_ext();
        self.advance_version(1);
        let v = self.version;
        let tokens: Vec<String> = self
            .props
            .keys()
            .chain(self.by_label.keys())
            .chain(self.etype_ids.keys())
            .chain(self.edge_props.keys())
            .cloned()
            .collect();
        for t in tokens {
            self.epochs.insert(t, v);
        }
    }

    /// Stamp `token`'s change epoch with the current version. Call AFTER `touch`
    /// (so `version` is already bumped) with each token a mutation names.
    fn bump_epoch(&mut self, token: &str) {
        if self.loading {
            return; // deferred; end_bulk() stamps every loaded token
        }
        let v = self.version;
        // Avoid a String alloc when the token is already tracked (the common case).
        if let Some(e) = self.epochs.get_mut(token) {
            *e = v;
        } else {
            self.epochs.insert(token.to_string(), v);
        }
    }

    /// The memoized keyless count of `key` (item 2794), if it was computed at the current `version`.
    pub(crate) fn memo_count(&self, key: &str) -> Option<f64> {
        let guard = self
            .count_memo
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match guard.get(key) {
            Some(&(v, c)) if v == self.version => {
                #[cfg(test)]
                COUNT_MEMO_HITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Some(c)
            }
            _ => None,
        }
    }

    /// Record a keyless count for `key` at the current `version` (item 2794).
    pub(crate) fn put_memo_count(&self, key: String, count: f64) {
        const COUNT_MEMO_CAP: usize = 256;
        let mut guard = self
            .count_memo
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.len() >= COUNT_MEMO_CAP {
            guard.clear();
        }
        guard.insert(key, (self.version, count));
    }

    /// The mutation version — changes on every data mutation, for host-side change detection. Not
    /// observable in query results (see the field). NOT monotonic: a `rollback()` restores it to its
    /// pre-transaction value, because the data is back too. But a number names ONE data state for good: the write after
    /// a rollback takes a number above any the transaction used (`last_version`), so a cache may key on it.
    #[must_use]
    pub fn version(&self) -> u64 {
        self.version
    }

    /// The change epoch of one token (a label / edge-type / property-key name): the
    /// `version` at which a change last touched it, or 0 if never. A subscriber to
    /// `token` re-reads when this rises. See the `epochs` field.
    #[must_use]
    pub fn epoch(&self, token: &str) -> u64 {
        let own = self.epochs.get(token).copied().unwrap_or(0);
        if self.edge_delete_version > own
            && (self.edge_props.contains_key(token)
                || self
                    .etype_ids
                    .get(token)
                    .is_some_and(|t| self.secondary_etypes.contains(t)))
        {
            return self.edge_delete_version;
        }
        own
    }

    /// Keys carrying a hash (equality) node index, each rendered as a dotted path.
    #[must_use]
    pub fn hash_index_keys(&self) -> Vec<String> {
        self.indexes.iter().map(|i| i.path.join(".")).collect()
    }

    /// Keys carrying a range (ordered) node index.
    #[must_use]
    pub fn range_index_keys(&self) -> Vec<String> {
        self.ranges.iter().map(|r| r.key.clone()).collect()
    }

    /// The edge interval index's `(lo_key, hi_key)`, if one exists.
    #[must_use]
    pub fn interval_index_keys(&self) -> Option<(String, String)> {
        self.interval
            .as_ref()
            .map(|iv| (iv.lo_key.clone(), iv.hi_key.clone()))
    }
}

/// A hash index on a node property PATH. `path` is `["age"]` for a plain property
/// or `["meta", "city"]` for a dotted record-field path; the index keys on the
/// value found by descending record fields (`resolve_path`). A plain index
/// (length-1 path) behaves exactly as before.
#[derive(Clone)]
struct Index {
    path: Vec<String>,
    map: HashMap<Vec<u8>, Vec<u32>>,
}

impl Index {
    /// The base (top-level) property whose column drives this index's upkeep.
    fn base(&self) -> &str {
        &self.path[0]
    }
}

/// Descend record fields `sub` from `v`; an empty `sub` returns `v` (a plain
/// index). A non-record along the way, or a missing field, resolves to `Null`.
///
/// Generic over the segment type so the index-maintenance callers can keep passing their
/// `Vec<String>` paths while the per-row scan path passes borrowed `&str` segments it never
/// had to allocate (audit item 359).
///
/// The ONE-segment arm is not a micro-optimization for its own sake: `sub` is a single field
/// for `meta.city`, by far the common shape, and the general loop has to `clone` `v` before it
/// can rebind `cur` in the loop body. That clone is an `Arc` bump and a drop per row on the
/// scan path, for a value the one-level case never needs to own.
fn resolve_path<S: AsRef<str>>(v: &Value, sub: &[S]) -> Value {
    match sub {
        [] => v.clone(),
        [k] => match v {
            Value::Record(fields) => crate::value::record_field(fields, k.as_ref()),
            _ => Value::Null,
        },
        _ => {
            let mut cur = v.clone();
            for k in sub {
                cur = match &cur {
                    Value::Record(fields) => crate::value::record_field(fields, k.as_ref()),
                    _ => Value::Null,
                };
            }
            cur
        }
    }
}

impl Store {
    #[must_use]
    pub fn node_count(&self) -> usize {
        self.node_count
    }

    /// The active resource ceilings (see [`GraphLimits`]).
    #[must_use]
    pub fn limits(&self) -> GraphLimits {
        self.limits
    }

    /// Override one resource ceiling, keyed by its stable [`ConfigId`] — the single entry
    /// point a host (or the FFI) uses to configure limits, matching the TS engine's keyed setter.
    pub fn set_limit(&mut self, id: ConfigId, value: u64) {
        match id {
            ConfigId::LimitsRange => self.limits.range = value,
            ConfigId::LimitsTrail => {
                self.limits.trail_hops = value;
                self.limits.trail_rows = value;
            }
            ConfigId::LimitsTrailHops => self.limits.trail_hops = value,
            ConfigId::LimitsTrailRows => self.limits.trail_rows = value,
            ConfigId::LimitsIntermediate => self.limits.intermediate = value,
            ConfigId::LimitsIntermediateCells => self.limits.intermediate_cells = value,
            ConfigId::LimitsOperatorChain => self.limits.operator_chain = value,
            ConfigId::LimitsDictMaxDistinct => self.limits.dict_max_distinct = value,
            // Not a limit — a compute knob — but rides the same keyed setter. Saturate
            // to u32; 0 is unreachable here (the FFI setter rejects value == 0).
            ConfigId::Parallelism => self.parallelism = u32::try_from(value).unwrap_or(u32::MAX),
        }
    }

    /// The configured algorithm worker-thread count, floored at 1 (so an unset store
    /// runs serial). `1` means the serial path; a value > 1 opts into the bounded
    /// dedicated pool. On a build without the `parallel` feature this is still returned
    /// but the algorithms ignore anything above 1.
    #[must_use]
    pub fn effective_parallelism(&self) -> u32 {
        self.parallelism.max(1)
    }

    /// The interned id for an edge-type name, or `None` if no edge ever used it
    /// (so a hop on it matches nothing).
    #[must_use]
    pub fn etype_id(&self, name: &str) -> Option<u32> {
        self.etype_ids.get(name).copied()
    }

    /// Live edges whose PRIMARY edge type is `etype` — ALWAYS current.
    ///
    /// `out_typed_flat(etype)?.len()` is the same number, but only while the CSR overlay is fresh;
    /// one adjacency write demotes it for the session (items 680/851/852). This is maintained at
    /// every mutation instead, so a count after a write costs the same as a count after a load.
    #[must_use]
    pub fn live_etype_count(&self, etype: u32) -> usize {
        self.etype_counts.get(etype as usize).copied().unwrap_or(0)
    }

    /// How many LIVE edges of `etype` are self-loops — item 1155.
    ///
    /// The undirected 1-hop count is `2*|E_t|` when a self-loop is doubled and
    /// `2*|E_t| - loops(t)` when it is counted once (GQL's `-[:T]-` against Gremlin's `both(T)`;
    /// item 1154 has the TinkerPop ground truth). This supplies the subtrahend.
    ///
    /// Computed from the OUT adjacency, which is the side `live_etype_count` already follows, so
    /// the two agree by construction: a self-loop appears exactly once in its node's out list.
    /// Cached until the next adjacency write.
    ///
    /// INTERIOR MUTABILITY, because every caller holds `&Store`: `exec::pull` threads an immutable
    /// store all the way down, so a `&mut self` accessor could not be reached from a fast path at
    /// all. `prop_keys_cache` next to it is the same shape and the same reason.
    #[must_use]
    pub fn live_etype_loops(&self, etype: u32) -> usize {
        {
            let guard = self
                .etype_loops
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);

            if let Some(v) = guard.as_ref() {
                return v.get(etype as usize).copied().unwrap_or(0);
            }
        }

        let mut v: Vec<usize> = Vec::new();

        for node in 0..self.node_count() {
            if !self.is_alive(node as u32) {
                continue;
            }

            for adj in &self.out_adj[node] {
                if adj.nbr as usize == node {
                    let i = adj.etype as usize;

                    if v.len() <= i {
                        v.resize(i + 1, 0);
                    }

                    v[i] += 1;
                }
            }
        }

        let answer = v.get(etype as usize).copied().unwrap_or(0);

        *self
            .etype_loops
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(v);

        answer
    }

    /// Reads counted since the overlay went stale — the perf gate's only observable, so the test
    /// for `rearm_if_warranted` can see that a FRESH overlay counts nothing.
    ///
    /// Without this, dropping the `csr_fresh` guard rebuilds every `REARM_AFTER` queries on a store
    /// that needs no rebuild at all — answer-neutral, so no result-based test can see it, and its
    /// mutant SURVIVED until this existed. The rule this follows is the one the audit records as
    /// "a perf gate needs its own test".
    #[cfg(test)]
    pub(crate) fn stale_reads(&self) -> f64 {
        self.stale_reads
    }

    /// Per-type live counts recomputed from `out_adj` — the ORACLE for the maintained ones.
    ///
    /// Each live edge has exactly one `out_adj` entry, so this tally IS the invariant. Only a test
    /// calls it: the maintained counts are updated at nine sites (item 1117) and two of those move
    /// a whole `Vec`, so the way a missed site becomes visible is a comparison against this after
    /// every mutation KIND rather than a reading of the code.
    #[cfg(test)]
    pub(crate) fn recomputed_etype_counts(&self) -> Vec<usize> {
        let mut out = vec![0usize; self.etype_ids.len()];

        for adj in &self.out_adj {
            for a in adj {
                if let Some(c) = out.get_mut(a.etype as usize) {
                    *c += 1;
                }
            }
        }

        out
    }

    /// Add `delta` live edges to `etype`'s count, growing the table on demand.
    ///
    /// Grow-on-demand is what keeps the three interning sites out of this change: a type id is
    /// `etype_ids.len()` at the moment it is minted, so the first edge of a new type extends the
    /// table by exactly one.
    fn bump_etype_count(&mut self, etype: u32, delta: isize) {
        let i = etype as usize;

        if self.etype_counts.len() <= i {
            self.etype_counts.resize(i + 1, 0);
        }

        let slot = &mut self.etype_counts[i];

        *slot = if delta >= 0 {
            *slot + delta.unsigned_abs()
        } else {
            // Saturating rather than wrapping: an under-count is a wrong answer and a panic in a
            // release build is worse, so the test oracle above is what catches a missed increment.
            slot.saturating_sub(delta.unsigned_abs())
        };
    }

    /// Every interned edge-type id — the universe an edge-label NEGATION (`-[:!T]->`)
    /// complements against. Order is unspecified (a membership set for the caller).
    #[must_use]
    pub fn all_etype_ids(&self) -> Vec<u32> {
        self.etype_ids.values().copied().collect()
    }

    /// How many distinct edge types are interned. A hop whose wanted-type set has
    /// this many DISTINCT ids matches every edge, so a count can read raw degrees
    /// instead of type-checking each edge (see exec's `matching_degree`).
    #[must_use]
    pub fn num_etypes(&self) -> usize {
        self.etype_ids.len()
    }

    /// A node's outgoing adjacency.
    #[must_use]
    pub fn out(&self, node: u32) -> &[Adj] {
        if self.csr_fresh {
            let v = node as usize;
            if v + 1 < self.csr_out_off.len() {
                let (a, b) = (
                    self.csr_out_off[v] as usize,
                    self.csr_out_off[v + 1] as usize,
                );
                return &self.csr_out[a..b];
            }
            return &[];
        }
        self.out_adj.get(node as usize).map_or(&[], Vec::as_slice)
    }

    /// A node's incoming adjacency.
    #[must_use]
    pub fn inc(&self, node: u32) -> &[Adj] {
        if self.csr_fresh {
            let v = node as usize;
            if v + 1 < self.csr_in_off.len() {
                let (a, b) = (self.csr_in_off[v] as usize, self.csr_in_off[v + 1] as usize);
                return &self.csr_in[a..b];
            }
            return &[];
        }
        self.in_adj.get(node as usize).map_or(&[], Vec::as_slice)
    }

    /// (Re)build the CSR read overlay from the per-node adjacency, preserving each
    /// node's neighbour ORDER exactly (so a CSR slice equals the `Vec` slice). O(V+E)
    /// — called once after a load, and on demand after a batch of writes. Marks the
    /// overlay fresh, so subsequent `out`/`inc` use the contiguous arrays.
    pub fn rebuild_csr(&mut self) {
        (0..CSR_STEPS).for_each(|step| self.rebuild_csr_step(step));
    }

    /// One of [`CSR_STEPS`] about equal steps of [`rebuild_csr`], for a host that has other work in between. All must run,
    /// in order, without a write in between.
    pub(crate) fn rebuild_csr_step(&mut self, step: usize) {
        self.csr_fresh = false;
        // Cache disabled (a measurement mode): leave the overlay stale so every read
        // falls back to the per-node `Vec`s — the engine's behaviour WITHOUT the CSR.
        if self.csr_disabled {
            return;
        }
        let n = self.out_adj.len();
        let flat = |adjs: &[Vec<Adj>], off: &mut Vec<u32>, all: &mut Vec<Adj>| {
            off.clear();
            all.clear();
            off.reserve(n + 1);
            off.push(0);
            for adj in adjs {
                all.extend_from_slice(adj);
                off.push(u32::try_from(all.len()).expect("edge count exceeds u32"));
            }
        };
        // Per-type partitions: one (off, adj) per etype id, filled in out_adj/in_adj order.
        //
        // COST, AND WHY RE-ARMING THIS ON A WRITE IS NOT A FREE WIN (items 851/852). Nothing
        // outside the LOAD paths calls this, so one `add_edge` leaves the overlay stale for the
        // session — a demotion item 851 measured at 1.8x to 10.7x depending on edge density AND
        // the queried type's selectivity. The obvious fix, rebuilding here at a write boundary,
        // was then priced at 50,000 nodes (min of 5, each arm from a loaded store):
        //
        //   epv  types   fresh   stale   rebuild   BREAK-EVEN in reads
        //     2      2     161     295       860          6.4
        //     2     50     163     304      3764         26.8
        //    10     50     160     574      8237         19.9
        //    50     50     159    1483     21579         16.3
        //
        // So a rebuild costs 6 to 27 stale reads. It wins only where that many reads follow a
        // write with no write between them — the bulk-update-then-serve shape — and loses on any
        // workload with frequent small write batches. An UNCONDITIONAL commit hook is therefore
        // the wrong change, and the policy it would need depends on a future read count the store
        // does not have.
        //
        // The loop below is also where the rebuild's second term lives: `for t in &mut typed`
        // pushes an offset for EVERY type at EVERY node, including types with no edge there, so
        // the offset arrays are O(types x nodes) per direction. That is the dominant term at low
        // density (860 -> 3764 us for 25x the types at the same edge count) and it is a property
        // of the dense per-type offset LAYOUT, not of this loop — shrinking it means a sparse
        // layout, which is item 825's class of decision rather than a tick.
        let ntypes = self.etype_ids.len();
        let build_typed = |adjs: &[Vec<Adj>]| -> Vec<(Vec<u32>, Vec<Adj>)> {
            // Each partition sized EXACTLY from a counting pass (item 2752): grown by `push`, each held up to half
            // its capacity as doubling slack — resident for the store's life, since the overlay is only rebuilt at
            // load. The count is one more pass over the adjacency, the allocation is one per type.
            let mut counts = vec![0usize; ntypes];
            for adj in adjs {
                for a in adj {
                    if let Some(c) = counts.get_mut(a.etype as usize) {
                        *c += 1;
                    }
                }
            }
            let mut typed: Vec<(Vec<u32>, Vec<Adj>)> = counts
                .iter()
                .map(|&c| {
                    let mut off = Vec::with_capacity(n + 1);
                    off.push(0u32);
                    (off, Vec::with_capacity(c))
                })
                .collect();
            for adj in adjs {
                for a in adj {
                    if let Some(t) = typed.get_mut(a.etype as usize) {
                        t.1.push(*a);
                    }
                }
                for t in &mut typed {
                    t.0.push(u32::try_from(t.1.len()).expect("edge count exceeds u32"));
                }
            }
            typed
        };
        match step {
            0 => flat(&self.out_adj, &mut self.csr_out_off, &mut self.csr_out),
            1 => flat(&self.in_adj, &mut self.csr_in_off, &mut self.csr_in),
            2 => self.csr_out_typed = build_typed(&self.out_adj),
            _ => {
                self.csr_in_typed = build_typed(&self.in_adj);
                self.csr_fresh = true;
            }
        }
    }

    /// Turn the CSR adjacency cache on or off (a measurement knob — see the
    /// `cache_is_never_a_net_loss` guard). Disabling drops the overlay so every read uses
    /// the per-node `Vec`s; enabling rebuilds it. Test-only: not a public/FFI setting.
    #[cfg(test)]
    pub(crate) fn set_csr_enabled(&mut self, on: bool) {
        self.csr_disabled = !on;
        if on {
            self.rebuild_csr();
        } else {
            self.csr_fresh = false;
        }
    }

    /// Force property `key`'s column to the boxed `Gen` representation, preserving every
    /// present value. Test-only reference oracle: `Gen` is the always-correct slow path,
    /// so a typed column and its `force_gen` twin must give byte-identical query results.
    /// The equivalence harness (`typed_and_gen_columns_agree`) runs a query battery over
    /// both — the single check that catches a typed fast-path mishandling a value (e.g. a
    /// future `nulls` bit surfacing the placeholder instead of NULL).
    #[cfg(test)]
    pub(crate) fn force_gen(&mut self, key: &str) {
        if let Some(col) = self.props.get_mut(key) {
            if !matches!(col, Column::Gen { .. }) {
                *col = col.to_gen();
            }
        }
    }

    /// Node `v`'s OUT edges of type `etype`, a contiguous slice in out_adj order — the
    /// per-type CSR fast path for a single-type hop. `None` when the overlay is stale (the
    /// caller falls back to the flat scan) or the etype id is unknown.
    #[inline]
    #[must_use]
    pub fn out_typed_csr(&self, v: u32, etype: u32) -> Option<&[Adj]> {
        if !self.csr_fresh {
            return None;
        }
        let (off, adj) = self.csr_out_typed.get(etype as usize)?;
        let i = v as usize;
        if i + 1 < off.len() {
            Some(&adj[off[i] as usize..off[i + 1] as usize])
        } else {
            Some(&[])
        }
    }

    /// ALL out-edges of type `etype` across every source, contiguous in (source, out_adj)
    /// order — the whole per-type partition. Lets a hop whose source set is the entire graph
    /// count/scan the type's edges directly (5x fewer than the node count for a sparse type)
    /// without walking every source's offset. `None` if the overlay is stale or the etype is
    /// unknown.
    #[inline]
    #[must_use]
    pub fn out_typed_flat(&self, etype: u32) -> Option<&[Adj]> {
        if !self.csr_fresh {
            return None;
        }
        self.csr_out_typed
            .get(etype as usize)
            .map(|(_, adj)| adj.as_slice())
    }

    /// Node `v`'s IN edges of type `etype`, a contiguous slice in in_adj order. The
    /// in-side twin of [`out_typed_csr`].
    #[inline]
    #[must_use]
    pub fn in_typed_csr(&self, v: u32, etype: u32) -> Option<&[Adj]> {
        if !self.csr_fresh {
            return None;
        }
        let (off, adj) = self.csr_in_typed.get(etype as usize)?;
        let i = v as usize;
        if i + 1 < off.len() {
            Some(&adj[off[i] as usize..off[i + 1] as usize])
        } else {
            Some(&[])
        }
    }

    /// Drop the CSR overlay (an adjacency write happened); `out`/`inc` fall back to
    /// the per-node `Vec`s until the next [`Self::rebuild_csr`].
    fn invalidate_csr(&mut self) {
        self.csr_fresh = false;
        // Item 1155: the per-type self-loop count is derived from the adjacency, so it goes
        // stale with the CSR. One line here is the whole maintenance surface.
        *self
            .etype_loops
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        // Reads since THIS write, not since the last rebuild — a fresh write restarts the count,
        // so a steady stream of small writes never accumulates its way to a rebuild.
        self.stale_reads = 0.0;
        self.rebuilt_steps = 0;
    }

    /// Re-arm the CSR overlay once enough reads have been served on a stale one.
    ///
    /// THE DESIGN ITEM 852's OBJECTION LEFT OPEN. That item refused an unconditional
    /// rebuild-at-commit hook because "the policy it would need depends on a future read count the
    /// store does not have" — true, but the store CAN know the PAST count, and reads since the last
    /// write are the standard proxy for reads after it.
    ///
    /// The threshold comes from item 1121's sweep, which put the break-even at **1.97-2.23 reads**
    /// across a 10x fixture range (a rebuild costs ~2x what one stale read of a filtered typed
    /// query costs). With `REARM_AFTER = 2` a workload with ONE read per write never rebuilds at
    /// all, two or three reads roughly break even, and anything read-heavier wins — while the
    /// rebuild is answer-neutral, so this is a route choice and not a semantic one.
    ///
    /// Why this is not the lazy-on-read item 851 excluded: that wanted to rebuild inside
    /// `out_typed_csr`/`out_typed_flat`, which take `&self` and return borrows into the very `Vec`s
    /// a rebuild replaces. This runs at the QUERY BOUNDARY, where the caller already holds `&mut`,
    /// before any accessor has handed out a borrow.
    ///
    /// Those reads were of a whole edge type. One that seeks a node and walks its few edges gains next to nothing, so
    /// [`crate::watch::share_of_edges`] says how much of a read it is (item 3775). A host with many such reads after each
    /// write rebuilt everything for them each time: 20 ms and more at 700,000 edges.
    ///
    /// Algorithms do not ask for it. They pass every edge whatever its type, so they gain nothing (item 1166).
    pub(crate) fn rearm_before(&mut self, plan: &crate::ir::Plan) {
        if !self.csr_fresh && !self.csr_disabled {
            self.rearm_after(crate::watch::share_of_edges(self, plan));
        }
    }

    #[cfg(test)]
    pub(crate) fn rearm_if_warranted(&mut self) {
        self.rearm_after(1.0);
    }

    /// Count a read, `share` of a whole one.
    fn rearm_after(&mut self, share: f64) {
        /// Reads on a stale overlay before a rebuild pays for itself (item 1121: break-even
        /// 1.97-2.23).
        const REARM_AFTER: f64 = 4.0;
        /// With this many edges a rebuild takes 5 ms or more in wasm, which a host's other work would wait for.
        const STEPWISE_FROM: usize = 100_000;

        if self.csr_fresh || self.csr_disabled || share == 0.0 {
            return;
        }

        self.stale_reads += share;

        if self.stale_reads >= REARM_AFTER && self.edge_ext.len() >= STEPWISE_FROM {
            // One step a read. A write in between starts the count again, and so the steps.
            self.rebuild_csr_step(self.rebuilt_steps);
            self.rebuilt_steps += 1;
        } else if self.stale_reads >= REARM_AFTER {
            self.rebuild_csr();
            // NO reset here, and its absence is deliberate: a mutant that ADDED one survived, which
            // is the measurement saying the line cannot matter. `rebuild_csr` sets `csr_fresh`, so
            // the guard above returns early on every later call, and the only way back to a stale
            // overlay is `invalidate_csr`, which resets the count itself. A line no test can
            // justify is a line that reads as load-bearing and is not.
        }
    }

    /// Every LIVE node id — the scan universe when no label narrows it. Deleted
    /// ids are skipped (tombstoned), so a whole-graph scan never yields them.
    #[must_use]
    pub fn all_nodes(&self) -> Vec<u32> {
        (0..self.node_count as u32)
            .filter(|&i| !self.deleted[i as usize])
            .collect()
    }

    /// Every LIVE edge id, in id order — the source for Gremlin `g.E()`. Each edge
    /// appears exactly once as an out-edge (mirroring the TS engine's `g.E()` == `g.V().outE()`
    /// desugar), and `delete_edge` retains-out the adjacency entry, so iterating
    /// `out_adj` already reflects liveness with no separate tombstone check.
    #[must_use]
    pub fn all_edges(&self) -> Vec<u32> {
        let mut eids: Vec<u32> = self
            .out_adj
            .iter()
            .flat_map(|adj| adj.iter().map(|a| a.eid))
            .collect();
        eids.sort_unstable();
        eids
    }

    /// The live edges whose PRIMARY type is one of `tids`, ascending by eid — [`all_edges`](Self::all_edges)
    /// filtered to those types, without collecting and sorting every edge (item 2746). Read from the per-type CSR
    /// partitions while the overlay is fresh (only the matching edges are touched), else from one pass over the
    /// adjacency comparing type ids. A caller wanting LABEL semantics must first rule out a named type ever being
    /// carried as a SECONDARY label (`type_ever_secondary`), which this does not see.
    #[must_use]
    pub fn edges_of_types(&self, tids: &[u32]) -> Vec<u32> {
        let mut eids: Vec<u32> = Vec::new();
        if self.csr_fresh {
            for &t in tids {
                if let Some(adj) = self.out_typed_flat(t) {
                    eids.extend(adj.iter().map(|a| a.eid));
                }
            }
        } else {
            for adj in &self.out_adj {
                eids.extend(
                    adj.iter()
                        .filter(|a| tids.contains(&a.etype))
                        .map(|a| a.eid),
                );
            }
        }
        eids.sort_unstable();
        eids
    }

    /// How many edges [`all_edges`](Self::all_edges) would return, WITHOUT building or sorting
    /// the vector.
    ///
    /// Exactly `all_edges().len()` by construction: that function flat-maps `out_adj` and a sort
    /// does not change a length. So this is an equivalence, not an estimate — which matters
    /// because `edge_count()` is the TOTAL EVER CREATED and would over-count after a delete.
    ///
    /// O(#TYPES, not #NODES) — item 1158. This was `out_adj.iter().map(Vec::len).sum()`, an
    /// O(nodes) pass, and item 1157 measured the untyped hop-count arm paying **36.6us for it
    /// against 0.4us** for the single-type arm beside it — 90x for what reads like an O(1) fact.
    /// The function directly below (`live_node_count`) is documented as O(1) *because* it is
    /// maintained, so the asymmetry was visible in the source and simply unpriced.
    ///
    /// Item 1118's `etype_counts` already holds the pieces: every live edge has exactly ONE out
    /// adjacency entry and exactly ONE primary type, so the two sums are the same number. A
    /// handful of types replaces a pass over every node.
    ///
    /// The equality is ORACLED, not asserted in prose:
    /// `the_per_type_counts_sum_to_the_live_edge_count_after_every_mutation` compares this against
    /// the adjacency scan after a load, an insert, an insert of a NEW type, a delete, a delete of a
    /// self-loop, a node delete (item 1118's whole-`Vec` `mem::take` arm) and a node add. That test
    /// was written BEFORE this change, while both formulas were still present to compare.
    #[must_use]
    pub fn live_edge_count(&self) -> usize {
        self.etype_counts.iter().sum()
    }

    /// Whether node `id` is live (not tombstoned). Scans that iterate the id space
    /// directly consult this to skip deleted nodes.
    #[must_use]
    pub fn is_alive(&self, id: u32) -> bool {
        !self.deleted[id as usize]
    }

    /// The number of LIVE nodes — `count(*)` over an unlabelled scan without
    /// materializing the id vector. O(1): the tombstone count is maintained on every
    /// write to the bitmap (see `deleted_count`), because this is asked per ROW on the
    /// row evaluator's `hasLabel` path, not just once a query.
    #[must_use]
    pub fn live_node_count(&self) -> usize {
        self.node_count - self.deleted_count
    }

    /// Recount the tombstone bitmap from scratch. Only for the invariant test that the
    /// cached `deleted_count` still agrees with the bitmap it summarizes — a cached
    /// counter is wrong the moment a write path forgets to maintain it, and this store
    /// writes `deleted` in six places (two pushes, a set, an UNSET on transaction undo,
    /// a pop, and the initializer).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn recount_live_nodes(&self) -> usize {
        self.node_count - self.deleted.iter().filter(|&&d| d).count()
    }

    /// The node ids carrying `label`, or an empty slice for an unknown label
    /// (which matches nothing — never "everything").
    #[must_use]
    pub fn nodes_with_label(&self, label: &str) -> &[u32] {
        self.by_label.get(label).map_or(&[], Vec::as_slice)
    }

    /// Whether node `id` carries `label`. A binary search of the label bucket, which
    /// is kept SORTED ascending (ids are pushed in increasing insertion order and
    /// `retain` on delete preserves order) — O(log |label|), so a per-node label
    /// test costs a search, not the whole-bucket scan `labels_of` does.
    #[must_use]
    pub fn is_labeled(&self, id: u32, label: &str) -> bool {
        self.by_label
            .get(label)
            .is_some_and(|bucket| bucket.binary_search(&id).is_ok())
    }

    /// A node's value for `key`, or `Null` if the key or the node's entry is
    /// absent. The typed read; the batch layer's bulk gather uses the column
    /// directly (see `column`).
    #[must_use]
    pub fn prop(&self, node: u32, key: &str) -> Value {
        self.props
            .get(key)
            .map_or(Value::Null, |c| c.read(node as usize))
    }

    /// A node's property BY REFERENCE, for the boxed (`Gen`) columns only — the ones whose
    /// stored `Value` can be a list, record or map.
    ///
    /// [`prop`] returns an OWNED `Value`, so reading a list property CLONES the whole list. That
    /// is fine when the caller wants the list, and item 645 showed the clone can even pay for
    /// itself by compacting it before a scan. It is NOT fine when the caller wants ONE ELEMENT:
    /// `n.tags[0]` then copies the list to read a single value, which item 641 measured at 191x
    /// a plain property read (1360 ns/row against 7.1 at length 64) and named this accessor as
    /// the way out.
    ///
    /// `None` for a typed column (`Num`/`Str`/`Dict`/`Bool`/`Temporal`), which holds no `Value`
    /// to reference, and for an absent or null-at-this-node property. A caller that needs those
    /// cases falls back to [`prop`] — this is a fast path, not a replacement.
    #[must_use]
    pub fn prop_ref(&self, node: u32, key: &str) -> Option<&Value> {
        match self.props.get(key)? {
            Column::Gen { data, present } if present[node as usize] => Some(&data[node as usize]),
            _ => None,
        }
    }

    /// Read a node's value at a (possibly dotted) property PATH: the base property,
    /// then descend record sub-fields. A plain key reads exactly like [`prop`]. The
    /// scan-fallback twin of a dotted [`index_lookup`].
    ///
    /// Splits `dotted_key` on every call, so **a caller in a per-row loop wants
    /// [`prop_path_parts`] instead** — the split depends on the KEY, not on the node. This used
    /// to allocate a `Vec<String>` per node (one `Vec` plus one owned `String` per segment:
    /// 600,000 allocations for a 200,000-node scan of `meta.city`), which was the whole of
    /// audit item 359.
    #[must_use]
    pub fn prop_path(&self, node: u32, dotted_key: &str) -> Value {
        // `&str` segments, not owned `String`s: nothing here needs to own them.
        let parts: Vec<&str> = dotted_key.split('.').collect();
        self.prop_path_parts(node, &parts)
    }

    /// [`prop_path`] with the path already split — the form a per-row loop should call.
    ///
    /// `parts` must be non-empty; `parts[0]` is the base property and the rest are record
    /// sub-fields. Splitting once per QUERY instead of once per ROW is item 359's change.
    ///
    /// # Panics
    /// Panics if `parts` is empty.
    #[must_use]
    pub fn prop_path_parts(&self, node: u32, parts: &[&str]) -> Value {
        // Read the BASE property by reference when the column can give one (item 893).
        //
        // `prop` returns an OWNED `Value`, and a record/map property lives in a `Gen` column, so
        // reading one costs an `Arc` refcount BUMP and a matching DROP — two atomics per row — to
        // hand back a record this function then throws away after reading ONE field out of it.
        // `prop_ref` borrows instead, so the only clone left is the field actually wanted.
        //
        // This is the same shape item 641 found for `n.tags[0]` (a list property cloned whole to
        // read one element, 191x a plain read) and `prop_ref` is the accessor that item added for
        // it. Item 359 fixed the per-row path SPLIT here; this is the per-row base-value clone.
        //
        // `prop_ref` is `None` for a typed column (`Num`/`Str`/`Dict`/`Bool`/`Temporal`) and for
        // an absent or null-at-this-node property, so the fallback keeps those cases exactly as
        // they were — a typed base with sub-fields still resolves to `Null`, via `resolve_path`.
        if let Some(base) = self.prop_ref(node, parts[0]) {
            return resolve_path(base, &parts[1..]);
        }

        resolve_path(&self.prop(node, parts[0]), &parts[1..])
    }

    /// The BOXED (`Gen`) column behind `key`, as `(data, present)` — the handle a per-row loop
    /// should hold instead of re-deriving it per row (item 894).
    ///
    /// [`prop_ref`] and [`prop_path_parts`] both begin with `self.props.get(key)`, a HashMap
    /// lookup that HASHES the key string. Called from inside a scan's filter closure that is a
    /// hash of a constant, once per node — 200,000 hashes of `"meta"` to scan 200,000 nodes.
    /// Resolving the column once and indexing it per row removes that.
    ///
    /// `None` for a typed column (`Num`/`Str`/`Dict`/`Bool`/`Temporal`), which holds no `Value`
    /// to reference, and for an absent property; the caller keeps its general path for those.
    ///
    /// Fourth item in the family the audit names: a key is constant across a scan, and
    /// splitting it (359), owning it (331), parsing it (332) or — here — HASHING it per row is
    /// the recurring bug.
    #[must_use]
    pub fn gen_column(&self, key: &str) -> Option<(&[Value], &[bool])> {
        match self.props.get(key)? {
            Column::Gen { data, present } => Some((data, present)),
            _ => None,
        }
    }

    /// Resolve record sub-fields against an already-read base value.
    ///
    /// The per-row half of [`prop_path_parts`], exposed so a caller holding a hoisted
    /// [`gen_column`] can do it without going back through the property map. `sub` is the path
    /// AFTER the base segment; empty means "the base itself".
    #[must_use]
    pub fn resolve_sub(base: &Value, sub: &[&str]) -> Value {
        resolve_path(base, sub)
    }

    /// The typed column for `key`, for a bulk gather. `None` = no such property.
    #[must_use]
    pub fn column(&self, key: &str) -> Option<&Column> {
        self.props.get(key)
    }

    /// What fraction of the column carries a BOOL `key` equal to `value` — EXACT below
    /// [`BOOL_FRACTION_SAMPLE_ROWS`] rows and a bounded strided SAMPLE above it (items 988, 990).
    ///
    /// Prices the no-index equality seed, which has no bucket to measure — `index_bucket_len`
    /// answers `None` there, so before this the planner seeded UNCONDITIONALLY on the strength of
    /// one measured point that has since reversed (item 988). Counting a `Vec<bool>` is the
    /// cheapest statistic this store can produce and needs no new state.
    ///
    /// `None` means **not applicable** (no such column, not `Bool`, or a non-`Bool` literal) and
    /// leaves the caller on its existing behaviour. There is deliberately no second `None` for
    /// "too many": a fraction above the caller's threshold is an ordinary answer, and collapsing
    /// the two would make an unselective predicate seed — the exact defect this prices.
    ///
    /// # Why BOUNDED work, and not the exact count item 989 shipped
    ///
    /// Item 989 counted the whole column with the match count saturated at a cap. That bounds the
    /// UNSELECTIVE case only: proving a column SELECTIVE means reading all of it, which measured
    /// 81.6 us at 200,000 rows. Item 986 called that acceptable because `parse_cache` holds the
    /// optimized plan — and item 990 checked, which 986 and 989 did not: the cache stores
    /// `parse_prepared_limited`, a PARSE, while `exec::run_query` calls `optimize_indexed` on
    /// every execution. So the walk was a PER-EXECUTION cost on exactly the queries the gate goes
    /// on to seed, where there is no execution win to pay for it.
    ///
    /// A sample is bounded for both halves and, unlike the exact count, does not grow with the
    /// graph. It is deterministic — same column, same answer — so it cannot make two runs plan
    /// differently, and byte-identity is untouched.
    ///
    /// The estimate can of course disagree with the exact fraction near the threshold. That is
    /// where it matters LEAST: at the break-even the two routes are within 2% of each other
    /// (0.98x at 6%, 1.04x at 8% — item 988), so a wrong call there costs about nothing, while
    /// the cliff it exists to prevent is 3.22x and nowhere near the boundary.
    ///
    /// The count is over the column, which is indexed by node id and so may include deleted
    /// nodes. That biases the estimate UPWARD and therefore toward declining a seek, never toward
    /// taking one it should not; intersecting with liveness per row would cost more than the
    /// decision is worth.
    #[must_use]
    pub fn bool_eq_fraction(&self, key: &str, value: &Value) -> Option<f64> {
        let Value::Bool(want) = value else {
            return None;
        };
        let Some(Column::Bool { data, present, .. }) = self.props.get(key) else {
            return None;
        };
        let n = data.len();
        if n == 0 {
            return None;
        }
        let hit = |i: usize| present[i] && data[i] == *want;

        // Small enough that the sample would cost what the exact count costs.
        if n <= BOOL_FRACTION_SAMPLE_ROWS {
            let m = (0..n).filter(|i| hit(*i)).count();
            return Some(m as f64 / n as f64);
        }

        // A STRIDED walk, not a prefix and not a cap. A prefix is wrong whenever the column is
        // clustered, and a cap on the MATCH count only bounds the unselective case — the
        // selective one is what cost 81 us, because proving a column selective means reading all
        // of it (item 990).
        //
        // The stride is near the golden ratio of `n` and forced coprime, so the walk visits
        // `BOOL_FRACTION_SAMPLE_ROWS` DISTINCT indices spread across the whole id space. A plain
        // `n / SAMPLE` stride aliases against any data period sharing a factor with it — this
        // fixture's own `(i * 97) % 100` is exactly such a column, which is how the hazard was
        // noticed rather than discovered later.
        let step = coprime_golden_step(n);
        let mut idx = 0usize;
        let mut m = 0usize;
        for _ in 0..BOOL_FRACTION_SAMPLE_ROWS {
            if hit(idx) {
                m += 1;
            }
            idx += step;
            if idx >= n {
                idx -= n;
            }
        }
        Some(m as f64 / BOOL_FRACTION_SAMPLE_ROWS as f64)
    }

    /// Is a SCAN of `key` unusually cheap — i.e. is the column DICTIONARY-encoded, so a
    /// predicate compares `u32` codes rather than values?
    ///
    /// This is a COST question, not a correctness one: the planner's seek-vs-scan threshold
    /// stands in for "how cheap is a scan of this column", and that varies by encoding.
    /// Measured at 200,000 nodes over 100 distinct values (audit item 407): a dict scan is flat
    /// at ~140us where a raw-f64 scan is ~374us, so the break-even selectivity for a seek moves
    /// from ~15% to ~3%.
    #[must_use]
    pub fn scan_is_cheap(&self, key: &str) -> bool {
        matches!(self.props.get(key), Some(Column::Dict { .. }))
    }

    // --- Enumeration (for egress / snapshot) -----------------------------

    /// All node-property keys, sorted — a deterministic field order for dumps.
    #[must_use]
    pub fn prop_keys(&self) -> Vec<String> {
        let mut k: Vec<String> = self.props.keys().cloned().collect();
        k.sort();
        k
    }

    /// The sorted property keys as shared `Arc<str>`, cached (see `prop_keys_cache`).
    /// The hot path for materializing node element maps — one refcount bump per node
    /// instead of cloning+sorting the whole key list each time.
    #[must_use]
    pub fn prop_keys_arc(&self) -> std::sync::Arc<[std::sync::Arc<str>]> {
        let len = self.props.len();
        {
            let g = self
                .prop_keys_cache
                .read()
                .expect("prop_keys_cache poisoned");
            if g.0 == len {
                return std::sync::Arc::clone(&g.1);
            }
        }
        let mut keys: Vec<std::sync::Arc<str>> = self
            .props
            .keys()
            .map(|k| std::sync::Arc::from(k.as_str()))
            .collect();
        keys.sort();
        let arc: std::sync::Arc<[std::sync::Arc<str>]> = keys.into();
        let mut g = self
            .prop_keys_cache
            .write()
            .expect("prop_keys_cache poisoned");
        *g = (len, std::sync::Arc::clone(&arc));
        arc
    }

    /// The sorted EDGE-property keys as shared `Arc<str>`, cached — the edge twin of
    /// [`prop_keys_arc`](Self::prop_keys_arc), for materializing edge element maps.
    /// `edge_prop_keys` allocates a `String` per key and sorts, which on that path ran per ROW.
    ///
    /// Keyed on the key COUNT, exactly as the node cache is: a rename that removed one key and
    /// added another in the same breath would keep the count and serve a stale list. That is the
    /// node cache's existing bargain, mirrored rather than re-litigated here.
    #[must_use]
    pub fn edge_prop_keys_arc(&self) -> std::sync::Arc<[std::sync::Arc<str>]> {
        let len = self.edge_props.len();
        {
            let g = self
                .edge_prop_keys_cache
                .read()
                .expect("edge_prop_keys_cache poisoned");
            if g.0 == len {
                return std::sync::Arc::clone(&g.1);
            }
        }
        let mut keys: Vec<std::sync::Arc<str>> = self
            .edge_props
            .keys()
            .map(|k| std::sync::Arc::from(k.as_str()))
            .collect();
        keys.sort();
        let arc: std::sync::Arc<[std::sync::Arc<str>]> = keys.into();
        let mut g = self
            .edge_prop_keys_cache
            .write()
            .expect("edge_prop_keys_cache poisoned");
        *g = (len, std::sync::Arc::clone(&arc));
        arc
    }

    /// All edge-property keys, sorted.
    #[must_use]
    pub fn edge_prop_keys(&self) -> Vec<String> {
        let mut k: Vec<String> = self.edge_props.keys().cloned().collect();
        k.sort();
        k
    }

    /// The lexicographically SMALLEST label node `id` carries (Gremlin `label()` — a
    /// vertex's single label) as a BORROWED name, without allocating/sorting the whole
    /// label list the way `labels_of(id).first()` did. The caller interns the `Arc`
    /// (few distinct labels), so `V().label()` over a big frontier does one allocation
    /// per label, not per row. `min` via a bucket binary-search per label.
    #[must_use]
    pub fn min_label_name(&self, id: u32) -> Option<&str> {
        self.by_label
            .iter()
            .filter(|(_, ids)| ids.binary_search(&id).is_ok())
            .map(|(l, _)| l.as_str())
            .min()
    }

    /// A forward node → min-label mapping for the WHOLE store, built in one pass:
    /// `(names, code_of)` where `names` are the distinct labels interned once in
    /// ascending order and `code_of[id]` indexes them (`u32::MAX` = unlabelled).
    ///
    /// [`min_label_name`] answers one node by probing every label bucket with a
    /// binary search — O(labels · log n) per node with cache-hostile random access,
    /// which is the cost of a whole-frontier `V().label()`. Inverting the buckets
    /// once (a sequential scan per bucket, ascending label order so the FIRST bucket
    /// to claim a node is its min) turns that whole column into O(total membership)
    /// build + O(1) per row. Callers processing a large node frontier use this
    /// instead of the per-node probe.
    /// The map is a derived read-only index, so it is CACHED (keyed on `node_count`,
    /// see `min_label_cache`) — a repeated `V().label()` against a stable store rebuilds
    /// it once, not per call. Returned as an `Arc` so a cache hit is a refcount bump.
    #[must_use]
    pub fn min_label_map(&self) -> Arc<(Vec<Arc<str>>, Vec<u32>)> {
        let n = self.node_count();
        {
            let g = self
                .min_label_cache
                .read()
                .expect("min_label_cache poisoned");
            if let Some((cached_n, map)) = g.as_ref() {
                if *cached_n == n {
                    return Arc::clone(map);
                }
            }
        }
        let mut buckets: Vec<(&String, &Vec<u32>)> = self.by_label.iter().collect();
        buckets.sort_by(|a, b| a.0.cmp(b.0));
        let names: Vec<Arc<str>> = buckets.iter().map(|(l, _)| Arc::from(l.as_str())).collect();
        let mut code_of = vec![u32::MAX; n];
        for (code, (_, ids)) in buckets.iter().enumerate() {
            // Iterate the bucket in its native (ascending id) order — a sequential
            // read — and claim only nodes no earlier (smaller) label already took.
            for &id in ids.iter() {
                let slot = &mut code_of[id as usize];
                if *slot == u32::MAX {
                    *slot = code as u32;
                }
            }
        }
        let map = Arc::new((names, code_of));
        *self
            .min_label_cache
            .write()
            .expect("min_label_cache poisoned") = Some((n, Arc::clone(&map)));
        map
    }

    /// The labels carried by node `id`, sorted. Each label bucket is kept SORTED
    /// ascending (see `is_labeled`), so membership is a BINARY SEARCH — a linear
    /// `contains` here made per-node materialization (element maps in fold/valueMap/
    /// path/id) O(total label membership), which dominated those shapes.
    #[must_use]
    pub fn labels_of(&self, id: u32) -> Vec<String> {
        // The owned twin of `labels_of_refs`, off the same forward map (item 724).
        self.labels_of_refs(id)
            .into_iter()
            .map(String::from)
            .collect()
    }

    /// The declared unique constraints as `(label, keys)` — for snapshot/schema
    /// egress.
    #[must_use]
    pub fn unique_constraints(&self) -> Vec<(String, Vec<String>)> {
        self.unique.clone()
    }

    /// The interned edge-type id's name (the reverse of `etype_id`).
    #[must_use]
    pub fn etype_name(&self, etype: u32) -> Option<String> {
        self.etype_ids
            .iter()
            .find(|(_, &id)| id == etype)
            .map(|(name, _)| name.clone())
    }

    /// The type name of edge `eid` (for `type(edge)`), or `None` if the eid is out
    /// of range. Looks up the eid's interned etype then its name.
    #[must_use]
    pub fn edge_type_name(&self, eid: u32) -> Option<String> {
        let etype = *self.edge_etype.get(eid as usize)?;
        self.etype_name(etype)
    }

    /// Whether edge `eid` carries type id `t` — its primary type OR (on a multi-label
    /// edge) one of its secondary types. The id-keyed, allocation-free counterpart of
    /// `edge_labels_of(...).contains(name)`, for hot edge sweeps (e.g. weighted PageRank).
    #[must_use]
    pub fn edge_carries_type(&self, eid: u32, t: u32) -> bool {
        if self.edge_etype.get(eid as usize) == Some(&t) {
            return true;
        }
        self.edge_extra.get(&eid).is_some_and(|ex| ex.contains(&t))
    }

    /// The interned edge-type id's name, BORROWED (`&str`) — the allocation-free twin
    /// of [`etype_name`](Self::etype_name), which clones the `String` out of the map.
    #[must_use]
    pub fn etype_name_ref(&self, etype: u32) -> Option<&str> {
        self.etype_ids
            .iter()
            .find(|(_, &id)| id == etype)
            .map(|(name, _)| name.as_str())
    }

    /// Edge `eid`'s TYPE id and any secondary label ids, borrowed — the index into
    /// [`etype_names_by_id`](Self::etype_names_by_id).
    ///
    /// For callers that render MANY rows, this is what
    /// [`edge_labels_of_refs`](Self::edge_labels_of_refs) costs them to avoid (item 1069): that
    /// one allocates a `Vec` per call AND resolves each id through
    /// [`etype_name_ref`](Self::etype_name_ref), which is a LINEAR SCAN of `etype_ids`.
    #[must_use]
    pub(crate) fn edge_label_ids(&self, eid: u32) -> (Option<u32>, &[u32]) {
        (
            self.edge_etype.get(eid as usize).copied(),
            self.edge_extra.get(&eid).map(Vec::as_slice).unwrap_or(&[]),
        )
    }

    /// Every edge-type name, indexed by type id — the inverse of `etype_ids`, built once.
    ///
    /// `etype_name_ref` answers the same question with a linear scan, which is fine for one
    /// lookup and is O(T) per label per row for a render loop.
    #[must_use]
    pub(crate) fn etype_names_by_id(&self) -> Vec<Option<&str>> {
        let len = self
            .etype_ids
            .values()
            .copied()
            .max()
            .map_or(0, |m| m as usize + 1);
        let mut out = vec![None; len];

        for (name, &id) in &self.etype_ids {
            if let Some(slot) = out.get_mut(id as usize) {
                *slot = Some(name.as_str());
            }
        }

        out
    }

    /// All of edge `eid`'s labels BORROWED as `&str` — the allocation-light twin of
    /// [`edge_labels_of`](Self::edge_labels_of), which clones a `String` per label only
    /// for the caller to copy the bytes again into a `GStr`. Same order (type first,
    /// then secondary labels); callers that want canonical order still sort.
    ///
    /// This is the edge twin of [`labels_of_refs`](Self::labels_of_refs) (item 340),
    /// which the node side got and the edge side did not.
    #[must_use]
    pub fn edge_labels_of_refs(&self, eid: u32) -> Vec<&str> {
        let mut out = Vec::new();
        if let Some(&t) = self.edge_etype.get(eid as usize) {
            if let Some(name) = self.etype_name_ref(t) {
                out.push(name);
            }
        }
        if let Some(extra) = self.edge_extra.get(&eid) {
            for &tid in extra {
                if let Some(name) = self.etype_name_ref(tid) {
                    out.push(name);
                }
            }
        }
        out
    }

    /// All of edge `eid`'s labels — its type (first) then any secondary labels
    /// (multi-label edges), in that order.
    #[must_use]
    pub fn edge_labels_of(&self, eid: u32) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(t) = self.edge_type_name(eid) {
            out.push(t);
        }
        if let Some(extra) = self.edge_extra.get(&eid) {
            for &tid in extra {
                if let Some(name) = self.etype_name(tid) {
                    out.push(name);
                }
            }
        }
        out
    }

    /// A node's preserved external id (for `element_id`), or `None` out of range.
    #[must_use]
    pub fn node_ext_id(&self, id: u32) -> Option<GStr> {
        self.node_ext.get(id as usize).cloned()
    }

    /// A node's external id BORROWED (`&str`), skipping the `GStr` clone — for the
    /// streaming codecs, which write it straight to the output buffer.
    #[must_use]
    pub fn node_ext_id_ref(&self, id: u32) -> Option<&str> {
        self.node_ext.get(id as usize).map(|g| &**g)
    }

    /// An edge's external id BORROWED (`&str`). See [`node_ext_id_ref`](Self::node_ext_id_ref).
    #[must_use]
    pub fn edge_ext_id_ref(&self, eid: u32) -> Option<&str> {
        self.edge_ext.get(eid as usize).map(|g| &**g)
    }

    /// This node's label names, BORROWED and in intern order, with no allocation (item 772).
    ///
    /// [`labels_of_refs`](Self::labels_of_refs) allocates a `Vec<&str>` to sort, and every
    /// caller that wants `Value`s then allocates a second `Vec` — two allocations per rendered
    /// element where one would do. A caller that sorts the `Value`s itself can use this: `GStr`
    /// orders by `as_bytes().cmp()`, which is exactly `&str`'s byte order, so sorting either
    /// representation gives the same sequence.
    ///
    /// INTERN ORDER, NOT SORTED — the caller must sort. The forward map holds intern order and
    /// the canonical order every consumer relies on is by NAME (item 724), so this is only safe
    /// for a caller that does its own sort.
    /// A node's label IDS, borrowed — the index into [`label_names_table`](Self::label_names_table).
    ///
    /// For callers that render MANY rows: the names table can be turned into `Value`s once and
    /// cloned per row, where mapping through [`label_names_of`](Self::label_names_of) rebuilds a
    /// `GStr` from a `&str` per label per row, copying its bytes and heap-allocating past
    /// `INLINE_CAP` (item 1068, the labels half of item 391's hoist).
    #[must_use]
    pub(crate) fn label_ids_of(&self, id: u32) -> &[u32] {
        self.node_labels
            .get(id as usize)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Every label name, indexed by label id.
    #[must_use]
    pub(crate) fn label_names_table(&self) -> &[String] {
        &self.label_names
    }

    pub fn label_names_of(&self, id: u32) -> impl Iterator<Item = &str> + '_ {
        self.node_labels
            .get(id as usize)
            .map(|lids| lids.as_slice())
            .unwrap_or(&[])
            .iter()
            .map(|&lid| self.label_names[lid as usize].as_str())
    }

    /// A node's labels in canonical (sorted) order, BORROWED as `&str` — the
    /// allocation-light twin of [`labels_of`](Self::labels_of) (a small `Vec<&str>`
    /// of pointers, no per-label `String` clone) for the streaming codecs.
    ///
    /// ~~PRICED AND OPEN (item 721)~~ **FIXED AT 724** — this reads the forward `node_labels` map
    /// now. What follows is the history, kept because the 3.4x it records is what justified the
    /// storage change. Previously this and `labels_of` swept EVERY label bucket with a binary
    /// search, so reading one node's labels is O(the GRAPH's distinct label count) where the TS
    /// engine's per-element label box is O(1). `label_read_cost_by_label_count` measures 50.89 µs
    /// at 1 label against 171.56 at 40, for the same 500 rows — 3.4x, and linear in the label
    /// count. NO BENCH FIXTURE COULD SEE IT: every one gives each node a single label.
    ///
    /// The fix is a per-node label list (what TS has), which needs a label dictionary and four
    /// write paths, and whose byte-identity surface is the canonical SORTED order these return.
    /// A contained attempt — a `min_label_ref` for the three `labels_of(..).first()` sites in
    /// `json_out.rs` — measured NULL, and **item 723 found why: those sites are on the GREMLIN
    /// `elementMap` path and the harness measured the GQL one, so the change never ran.** It was
    /// also a DUPLICATE of `min_label_name` below (item 722).
    ///
    /// WHICH ACCESSOR SERVES WHICH PATH (item 723), because two ticks aimed at the wrong file:
    /// GQL `RETURN n` renders ALL labels through `labels_of_refs` (`render.rs` 331/412) — that is
    /// where the 3.4x is, and `min_label_map` CANNOT serve it, because the map yields one label a
    /// node. The four MIN-label sites (`render.rs` 278, `json_out.rs` x3) are the map's case, and
    /// `evaluator.rs` holds the only correct frontier gate for it.
    #[must_use]
    pub fn labels_of_refs(&self, id: u32) -> Vec<&str> {
        let mut ls: Vec<&str> = self
            .node_labels
            .get(id as usize)
            .map(|lids| {
                lids.iter()
                    .map(|&lid| self.label_names[lid as usize].as_str())
                    .collect()
            })
            .unwrap_or_default();

        // Sorted by NAME, which is the canonical order every caller relies on — the forward map
        // holds intern order, so this sort is load-bearing rather than tidiness (item 724).
        ls.sort_unstable();
        ls
    }

    /// The bucket sweep `labels_of_refs` used to be, kept ONLY so a test can assert the forward
    /// map agrees with it. Not a public path — every caller uses the forward map now (item 724).
    #[cfg(test)]
    #[must_use]
    pub(crate) fn labels_of_refs_by_sweep(&self, id: u32) -> Vec<&str> {
        let mut ls: Vec<&str> = self
            .by_label
            .iter()
            .filter(|(_, ids)| ids.binary_search(&id).is_ok())
            .map(|(l, _)| l.as_str())
            .collect();

        ls.sort_unstable();
        ls
    }

    /// The `(src, dst)` node ids of edge `eid`, or `None` if the eid is unknown.
    #[must_use]
    pub fn edge_endpoints(&self, eid: u32) -> Option<(u32, u32)> {
        self.edge_ends.get(eid as usize).copied()
    }

    /// An edge's preserved external id (for `element_id`), or `None` out of range.
    #[must_use]
    pub fn edge_ext_id(&self, eid: u32) -> Option<GStr> {
        self.edge_ext.get(eid as usize).cloned()
    }

    /// The dense id of the live node with external id `ext`, or `None`.
    #[must_use]
    pub fn node_by_ext(&self, ext: &str) -> Option<u32> {
        self.ext_to_node
            .get(ext)
            .copied()
            .filter(|&id| !self.deleted[id as usize])
    }

    /// Is `eid` still in its source's out-adjacency? Edge liveness is NOT a tombstone
    /// bit: a deleted edge is retained out of both endpoints' adjacency lists, and the
    /// adjacency IS the live set — which is why [`all_edges`](Self::all_edges) is built
    /// from it rather than from an eid-indexed vector. O(out-degree of the source).
    pub(crate) fn edge_is_live(&self, eid: u32) -> bool {
        let Some(&(from, _)) = self.edge_ends.get(eid as usize) else {
            return false;
        };
        self.out_adj
            .get(from as usize)
            .is_some_and(|adj| adj.iter().any(|a| a.eid == eid))
    }

    /// **The one place the insert policy of [`EdgeIds`] lives**: `eid` is live now, or is about to be.
    fn note_edge_ext(ids: &mut EdgeIds, ext: &GStr, eid: u32, live: impl Fn(u32) -> bool) {
        match ids.map.entry(ext.clone()) {
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert(eid);
            }
            std::collections::hash_map::Entry::Occupied(mut o) => {
                let had = *o.get();
                if had == eid {
                    return;
                }
                if live(had) {
                    ids.twice = true;
                    o.insert(had.min(eid));
                } else if !ids.twice {
                    o.insert(eid);
                }
            }
        }
    }

    /// [`note_edge_ext`](Self::note_edge_ext) for an edge of this store, if the map has been built.
    fn note_live_edge(&mut self, eid: u32) {
        let mut ids = self
            .ext_to_edge
            .get_mut()
            .expect("ext_to_edge poisoned")
            .take();
        if let Some(ids) = ids.as_mut() {
            let ext = &self.edge_ext[eid as usize];
            Self::note_edge_ext(ids, ext, eid, |e| self.edge_is_live(e));
        }
        *self.ext_to_edge.get_mut().expect("ext_to_edge poisoned") = ids;
    }

    /// Whether a lookup of a deleted edge's id has to look at every edge.
    #[cfg(test)]
    pub(crate) fn edge_ids_shared(&self) -> bool {
        let ids = self.ext_to_edge.read().expect("ext_to_edge poisoned");
        ids.as_ref().is_some_and(|ids| ids.twice)
    }

    /// Build `ext_to_edge` if this is the first edge-id lookup, from the live edges in ascending order.
    fn ensure_ext_to_edge(&self) {
        if self
            .ext_to_edge
            .read()
            .expect("ext_to_edge poisoned")
            .is_some()
        {
            return;
        }
        let mut w = self.ext_to_edge.write().expect("ext_to_edge poisoned");
        if w.is_some() {
            return; // another caller built it between dropping the read lock and here
        }
        let mut live = vec![false; self.edge_ext.len()];
        for a in self.out_adj.iter().flat_map(|adj| adj.iter()) {
            live[a.eid as usize] = true;
        }
        let mut ids = EdgeIds::default();
        ids.map.reserve(self.edge_ext.len());
        for (eid, ext) in self.edge_ext.iter().enumerate().filter(|(e, _)| live[*e]) {
            Self::note_edge_ext(&mut ids, ext, eid as u32, |_| true);
        }
        *w = Some(ids);
    }

    /// The once-per-store path: build the reverse map, then read it. Deliberately `#[cold]`
    /// and out of line so it contributes nothing to `edge_by_ext`'s hot-path code size.
    #[cold]
    #[inline(never)]
    fn build_then_get_edge_ext(&self, ext: &str) -> Option<u32> {
        self.ensure_ext_to_edge();
        self.ext_to_edge
            .read()
            .expect("ext_to_edge poisoned")
            .as_ref()
            .and_then(|ids| ids.map.get(ext).copied())
    }

    /// The eid of a LIVE edge whose external id is `ext`, or None.
    ///
    /// An O(1) probe of the lazily-built `ext_to_edge` reverse map, plus an O(out-degree) liveness check. The INSERT
    /// identity path calls this once per edge carrying an explicit string `id`, so a scan here makes inserting N of them
    /// O(N·E): item 615 measured 16.0x for a 16x graph.
    ///
    /// It still scans when two live edges have ever shared an id and the first of them is dead. Until item 3762 it did so
    /// for every id that had been deleted, so an edge that was moved, or deleted and looked up again, cost O(E) each time.
    #[must_use]
    pub fn edge_by_ext(&self, ext: &str) -> Option<u32> {
        // ONE read-lock acquisition on the built path. `ensure_ext_to_edge` takes a read lock
        // of its own just to test `is_some()` and return, so calling it and then reading paid
        // for TWO acquisitions per lookup forever, not only on the first call. Item 2398
        // measured this lookup's fixed overhead at ~70 ns against an 11 ns `node_by_ext`.
        let hit = {
            let guard = self.ext_to_edge.read().expect("ext_to_edge poisoned");
            match guard.as_ref() {
                Some(ids) => ids.map.get(ext).copied(),
                // Out of line and `#[cold]`, which is load-bearing: the first version of this
                // change inlined the BUILD here and measured 1.17x SLOWER at out-degree 1024
                // while winning 1.16x at degree 1 -- a bigger `edge_by_ext` costs the adjacency
                // scan more than the saved lock buys, the same toll
                // `pull-alignment-is-load-bearing` records for `exec::pull`.
                None => {
                    drop(guard);
                    self.build_then_get_edge_ext(ext)
                }
            }
        };
        // Every live edge's id is in the map, so an absent one is authoritative.
        let eid = hit?;
        if self.edge_is_live(eid) {
            return Some(eid);
        }
        let shared = self
            .ext_to_edge
            .read()
            .expect("ext_to_edge poisoned")
            .as_ref()
            .is_some_and(|ids| ids.twice);
        if !shared {
            return None;
        }
        self.all_edges()
            .into_iter()
            .find(|&e| self.edge_ext_id_ref(e).is_some_and(|x| x == ext))
    }

    // --- Unique constraints ----------------------------------------------
    //
    // A unique constraint declares that at most one live node with `label` may
    // carry a given tuple of `keys` values. Enforced by the write STATEMENTS
    // (execute) after a mutation, not by the store primitives — those stay
    // infallible so rollback can always run. Key equality uses the value
    // contract's grouping (`group_key_into`), so two absent/NULL keys collide
    // (consistent with lenke's first-class-null policy, not SQL's distinct NULLs).

    /// Declare a unique constraint on `(label, keys)`. Errors if the CURRENT data
    /// already violates it (you cannot declare a constraint the graph breaks).
    pub fn create_unique_constraint(&mut self, label: &str, keys: &[&str]) -> Result<(), String> {
        let keys: Vec<String> = keys.iter().map(|s| (*s).to_string()).collect();
        if !self.is_stacked() {
            self.check_label_unique(label, &keys)?;
        }
        // A UNIQUE CONSTRAINT IS INDEX-BACKED (owner ruling 2026-12-13, item 2767 lever 2), as the TS engine's
        // `createUniqueConstraint` is and as other databases do: without an index on the key, every write statement
        // to the label re-validated the WHOLE label (`check_label_unique_touched` falls back to the scan), ~6 ns per
        // member per statement. The index is an ordinary, VISIBLE hash index on the first key — the one the touched
        // check seeks — created only if absent, after the data check passes (a refused declaration leaves nothing
        // behind), rolled back with the constraint by `restore_schema`, and kept when the constraint is dropped,
        // exactly as TS keeps it.
        if let Some(k0) = keys.first() {
            if !self.has_hash_index(k0) {
                self.create_index(k0);
            }
        }
        self.unique.push((label.to_string(), keys));
        Ok(())
    }

    /// Check every unique constraint on `label` against the live nodes; `Err`
    /// names the first violated one. Write statements call this after mutating a
    /// constrained label.
    pub fn check_unique_for_label(&self, label: &str) -> Result<(), String> {
        for (l, keys) in &self.unique {
            if l == label {
                self.check_label_unique(l, keys)?;
            }
        }
        Ok(())
    }

    /// The keys of a unique constraint on `label` all of which appear in `have` —
    /// the `_MERGE` conflict-target inference. `None` if no such constraint.
    #[cfg(test)]
    pub(crate) fn unique_indexed_checks() -> usize {
        UNIQUE_INDEXED_CHECKS.with(std::cell::Cell::get)
    }

    /// The required constraints on `label`, checked on the TOUCHED members only (item 2769). A required key is a
    /// per-node predicate — present and non-NULL — so it can only change for a node whose properties or labels
    /// changed, and every such change is in the change list; the rest of the label was valid before (each constraint
    /// is checked when declared). The full-label scan this replaces cost O(label) per write statement. Same error.
    fn check_required_for_touched(&self, label: &str, touched: &[u32]) -> Result<(), String> {
        for (l, key) in &self.required {
            if l != label {
                continue;
            }
            for &id in touched {
                if self.is_alive(id) && self.is_labeled(id, label) && self.prop(id, key).is_null() {
                    return Err(format!(
                        "E_REQUIRED: required constraint on {label}({key}) violated"
                    ));
                }
            }
        }
        Ok(())
    }

    /// The node type constraints on `label`, checked on the TOUCHED members only (item 2769) — per-node, so the same
    /// argument as `check_required_for_touched`. Same predicate and error as `check_target_type`'s write-time arm.
    fn check_type_for_touched_nodes(&self, label: &str, touched: &[u32]) -> Result<(), String> {
        for rule in &self.v_type {
            if rule.target != label {
                continue;
            }
            for &id in touched {
                if !self.is_alive(id) || !self.is_labeled(id, label) {
                    continue;
                }
                let v = self.prop(id, &rule.key);
                let ok =
                    !(rule.not_null && matches!(v, Value::Null)) && value_matches(&v, &rule.ty);
                if !ok {
                    return Err(
                        "E_TYPE: write violates a type constraint (a value is not of the declared type)"
                            .to_string(),
                    );
                }
            }
        }
        Ok(())
    }

    /// `check_unique_for_label`, checking only the TOUCHED nodes where it can (item 2768). The label satisfied every
    /// unique constraint before these changes — each is validated when declared, and every later write statement and
    /// commit checks it — so a new duplicate must involve a touched node. With a hash index on the constraint's first
    /// key, each touched member's check is one bucket lookup (live nodes, the same `group_key` equality as the scan)
    /// filtered to the label and compared on the full key tuple. Without such an index, or when the touched nodes are
    /// a large share of the label (a bulk write, where one pass over the label is cheaper), it is the full scan.
    /// (One difference from the scan, by construction: on a store that ALREADY held a duplicate — only reachable by
    /// loading such a snapshot — the scan rejects every write to the label, this rejects only writes touching it.)
    fn check_unique_for_label_touched(&self, label: &str, touched: &[u32]) -> Result<(), String> {
        for (l, keys) in &self.unique {
            if l != label {
                continue;
            }
            match self.check_label_unique_touched(l, keys, touched) {
                Some(result) => result?,
                None => self.check_label_unique(l, keys)?,
            }
        }
        Ok(())
    }

    /// The index-backed half of `check_unique_for_label_touched`; `None` = not applicable here, scan instead.
    fn check_label_unique_touched(
        &self,
        label: &str,
        keys: &[String],
        touched: &[u32],
    ) -> Option<Result<(), String>> {
        let k0 = keys.first()?;
        if !self.has_hash_index(k0)
            || touched.len().saturating_mul(4) > self.nodes_with_label(label).len()
        {
            return None;
        }
        #[cfg(test)]
        UNIQUE_INDEXED_CHECKS.with(|c| c.set(c.get() + 1));
        let tuple = |id: u32| -> Option<Vec<u8>> {
            let mut buf = Vec::new();
            for k in keys {
                let v = self.prop(id, k);
                if !is_indexable(&v) {
                    return None; // a NULL (or unindexable) component is exempt, as in the scan
                }
                crate::value::group_key_into(&v, &mut buf);
            }
            Some(buf)
        };
        for &n in touched {
            if !self.is_alive(n) || !self.is_labeled(n, label) {
                continue;
            }
            let Some(mine) = tuple(n) else {
                continue;
            };
            let bucket = self.index_lookup(k0, &self.prop(n, k0))?;
            for m in bucket {
                if m != n && self.is_labeled(m, label) && tuple(m).as_ref() == Some(&mine) {
                    return Some(Err(format!(
                        "E_UNIQUE: unique constraint on {label}({}) violated",
                        keys.join(", ")
                    )));
                }
            }
        }
        Some(Ok(()))
    }

    /// TEST ONLY: drop a hash index even though it backs a unique constraint, so a test can hold the full-label scan
    /// as an oracle against the index-backed check (a unique constraint now creates its index, item 2767 lever 2).
    #[cfg(test)]
    pub(crate) fn drop_hash_index_unchecked(&mut self, key: &str) {
        let path: Vec<String> = key.split('.').map(String::from).collect();
        self.indexes.retain(|i| i.path != path);
        self.refresh_index_key_sets();
    }

    #[must_use]
    pub fn unique_keys_for(&self, label: &str, have: &[String]) -> Option<Vec<String>> {
        self.unique
            .iter()
            .filter(|(l, _)| l == label)
            .map(|(_, keys)| keys)
            .find(|keys| keys.iter().all(|k| have.contains(k)))
            .cloned()
    }

    /// Infer the `_MERGE` conflict target: the one unique constraint on `label`
    /// whose keys are all present in `have`. Errors if there is none (the merge
    /// has no key) or more than one (ambiguous — the pattern must disambiguate).
    pub fn infer_merge_key(&self, label: &str, have: &[String]) -> Result<Vec<String>, String> {
        let covered: Vec<&Vec<String>> = self
            .unique
            .iter()
            .filter(|(l, keys)| l == label && keys.iter().all(|k| have.contains(k)))
            .map(|(_, keys)| keys)
            .collect();
        match covered.as_slice() {
            [] => Err(format!(
                "E_INVALID_GRAPH_OP: _MERGE on `{label}` has no applicable unique constraint"
            )),
            [one] => Ok((*one).clone()),
            _ => Err(format!(
                "E_INVALID_GRAPH_OP: _MERGE on `{label}` is ambiguous — the pattern touches several unique constraints"
            )),
        }
    }

    fn check_label_unique(&self, label: &str, keys: &[String]) -> Result<(), String> {
        let mut seen: crate::exec::fnv::Set<Vec<u8>> = crate::exec::fnv::Set::default();
        for &id in self.nodes_with_label(label) {
            // A tuple with ANY non-indexable value (null/list/record) is EXEMPT (SQL/the TS engine
            // semantics: `null != null`), so it never collides — including two stored
            // present-nulls. Matches the edge-unique check. Skip it entirely.
            if keys.iter().any(|k| !is_indexable(&self.prop(id, k))) {
                continue;
            }
            let mut buf = Vec::new();
            for k in keys {
                crate::value::group_key_into(&self.prop(id, k), &mut buf);
            }
            if !seen.insert(buf) {
                return Err(format!(
                    "E_UNIQUE: unique constraint on {label}({}) violated",
                    keys.join(", ")
                ));
            }
        }
        Ok(())
    }

    // --- Required-property constraints ------------------------------------
    //
    // A required constraint declares that every live node with `label` carries a
    // PRESENT, NON-NULL value for `key` — both an absent key and a stored present-null
    // violate (the TS engine's rule). Enforced by the write statements after a mutation, like
    // `unique`.

    /// The declared required constraints as `(label, key)` — for snapshot/schema.
    #[must_use]
    pub fn required_constraints(&self) -> Vec<(String, String)> {
        self.required.clone()
    }

    /// Declare a required-property constraint on `(label, key)`. Errors if the
    /// CURRENT data already violates it (a labelled node missing the property).
    pub fn create_required_constraint(&mut self, label: &str, key: &str) -> Result<(), String> {
        if !self.is_stacked() {
            self.check_label_required(label, key)?;
        }
        self.required.push((label.to_string(), key.to_string()));
        Ok(())
    }

    /// Check every required constraint on `label` against the live nodes; `Err`
    /// names the first violated one. Write statements call this after mutating a
    /// constrained label.
    pub fn check_required_for_label(&self, label: &str) -> Result<(), String> {
        for (l, key) in &self.required {
            if l == label {
                self.check_label_required(l, key)?;
            }
        }
        Ok(())
    }

    fn check_label_required(&self, label: &str, key: &str) -> Result<(), String> {
        for &id in self.nodes_with_label(label) {
            // A required value must be PRESENT and NON-NULL (the TS engine's rule). `prop` reads
            // NULL for both an absent key AND a stored present-null, so this rejects both
            // — a `SET k = null` no longer slips past a required constraint.
            if self.prop(id, key).is_null() {
                return Err(format!(
                    "E_REQUIRED: required constraint on {label}({key}) violated"
                ));
            }
        }
        Ok(())
    }

    // --- Deferred constraint checks (the write-path enforcement hook) ------
    //
    // A write STATEMENT runs inside a transaction (begin → mutate → commit); the
    // store primitives stay infallible so rollback can always replay them. After
    // the mutations, the statement calls `run_deferred_checks` ONCE — it derives
    // the touched set from the open transaction's CDC change list and re-checks
    // every constraint that could be affected, mirroring the TS engine's commit-time
    // `run_deferred_checks`. On the first violation it returns the coded message
    // and the caller rolls the whole statement back.

    /// Re-check every constraint the open transaction's changes could have
    /// violated. `Ok(())` outside a transaction or when nothing changed.
    pub fn run_deferred_checks(&self) -> Result<(), String> {
        let Some(changes) = &self.changes else {
            return Ok(());
        };
        if changes.is_empty() {
            return Ok(());
        }

        // Touched, still-live node labels + edge types (an add or a property write
        // can violate; a delete removes the element, so it cannot). First-seen
        // order, deduped.
        let mut labels: Vec<String> = Vec::new();
        let mut etypes: Vec<String> = Vec::new();
        // The touched nodes themselves, for the index-backed unique check (item 2768).
        let mut touched: Vec<u32> = Vec::new();
        // ... and the touched edges, for the per-edge required / type checks (item 2770).
        let mut touched_edges: Vec<u32> = Vec::new();
        // Nodes whose degree, or whose membership of a label, a change may have moved — the only nodes the cardinality
        // re-check needs to read (item 2772). A node DELETE removes its edges without recording them, so its
        // neighbours are unknown afterwards: it forces the full re-check (`node_deleted`).
        let mut degree_nodes: Vec<u32> = Vec::new();
        let mut node_deleted = false;
        for c in changes {
            match c {
                Change::NodeAdded(n) | Change::NodeProp { node: n, .. } | Change::NodeLabel(n) => {
                    if matches!(c, Change::NodeAdded(_) | Change::NodeLabel(_)) {
                        degree_nodes.push(*n);
                    }
                    if self.is_alive(*n) {
                        touched.push(*n);
                        for l in self.labels_of(*n) {
                            if !labels.contains(&l) {
                                labels.push(l);
                            }
                        }
                    }
                }
                Change::EdgeAdded(eid) | Change::EdgeProp { eid, .. } => {
                    touched_edges.push(*eid);
                    if let (Change::EdgeAdded(_), Some(&(u, v))) =
                        (c, self.edge_ends.get(*eid as usize))
                    {
                        degree_nodes.push(u);
                        degree_nodes.push(v);
                    }
                    if let Some(t) = self.edge_type_name(*eid) {
                        if !etypes.contains(&t) {
                            etypes.push(t);
                        }
                    }
                }
                Change::EdgeDeleted(eid) => {
                    // `edge_ends` is append-only, so a deleted edge's endpoints are still readable.
                    if let Some(&(u, v)) = self.edge_ends.get(*eid as usize) {
                        degree_nodes.push(u);
                        degree_nodes.push(v);
                    }
                }
                Change::NodeDeleted(_) => node_deleted = true,
            }
        }

        // Vertex constraints on every touched label.
        touched.sort_unstable();
        touched.dedup();
        for l in &labels {
            self.check_unique_for_label_touched(l, &touched)?;
            self.check_required_for_touched(l, &touched)?;
            self.check_type_for_touched_nodes(l, &touched)?;
        }
        // Edge constraints on every touched edge type.
        for t in &etypes {
            self.check_edge_unique_for_touched(t, &touched_edges)?;
            self.check_edge_required_for_touched(t, &touched_edges)?;
            self.check_type_for_touched_edges(t, &touched_edges)?;
        }
        // Cardinality: an edge add/delete shifts its endpoints' degrees, and a node that is new to a constrained label
        // can break a MIN — so only `degree_nodes` can have become violating (item 2772). A node delete forces the full
        // re-check: it drops its edges unrecorded, so a NEIGHBOUR's degree can fall below its MIN (before item 2772
        // this case was not re-checked at all, and the TS engine rejected what this engine accepted). A bulk write
        // also takes the full pass, which is cheaper there.
        if !self.cardinality.is_empty() {
            if node_deleted {
                self.check_all_cardinality()?;
            } else if !degree_nodes.is_empty() {
                degree_nodes.sort_unstable();
                degree_nodes.dedup();
                self.check_cardinality_for_nodes(&degree_nodes)?;
            }
        }
        // Validators and invariants (predicate / whole-graph query) need the query
        // evaluator, so exec runs them after this via `enforce_expr_constraints`.
        Ok(())
    }

    // --- Edge unique / required constraints -------------------------------

    /// The declared edge unique constraints as `(edge type, keys)`.
    #[must_use]
    pub fn edge_unique_constraints(&self) -> Vec<(String, Vec<String>)> {
        self.e_unique.clone()
    }

    /// Declare an edge unique constraint on `(etype, keys)` — at most one live edge
    /// of `etype` may carry a given tuple of non-null scalar values. Null/list
    /// values are exempt (matching the TS engine, whose edge unique is index-backed). Errors
    /// if the CURRENT data already violates it.
    pub fn create_edge_unique_constraint(
        &mut self,
        etype: &str,
        keys: &[&str],
    ) -> Result<(), String> {
        let keys: Vec<String> = keys.iter().map(|s| (*s).to_string()).collect();
        if !self.is_stacked() {
            self.check_etype_unique(etype, &keys)?;
        }
        self.e_unique.push((etype.to_string(), keys));
        Ok(())
    }

    /// The edge unique constraints on `etype`, judged by the TOUCHED edges (item 2771). The type satisfied every
    /// edge unique constraint before these changes (validated when declared, checked by every write since), so a new
    /// duplicate must involve a touched edge: one pass over the type COUNTS how many live edges carry each touched
    /// edge's key tuple, and two is a violation. Unlike the full scan, which inserted an owned key for EVERY edge into
    /// a hash set, nothing is allocated per edge — the tuple is built in one reused buffer and only looked up. When
    /// the touched edges are a large share of the type (a bulk write) the full scan runs instead. Same error. (The
    /// same stated difference as item 2768: a pre-existing duplicate from a loaded snapshot is reported only when a
    /// write touches it.)
    fn check_edge_unique_for_touched(&self, etype: &str, touched: &[u32]) -> Result<(), String> {
        let Some(tid) = self.etype_id(etype) else {
            return Ok(());
        };
        for (t, keys) in &self.e_unique {
            if t != etype {
                continue;
            }
            if touched.len().saturating_mul(4) > self.live_etype_count(tid) {
                self.check_etype_unique(t, keys)?;
                continue;
            }
            let tuple_into = |eid: u32, buf: &mut Vec<u8>| -> bool {
                buf.clear();
                for k in keys {
                    let v = self.edge_prop(eid, k);
                    if !is_indexable(&v) {
                        return false; // a NULL (or unindexable) component is exempt, as in the scan
                    }
                    crate::value::group_key_into(&v, buf);
                }
                true
            };
            let mut counts: crate::exec::fnv::Map<Vec<u8>, u32> = crate::exec::fnv::Map::default();
            let mut buf = Vec::new();
            for &eid in touched {
                if self.edge_is_live(eid)
                    && self.edge_etype.get(eid as usize) == Some(&tid)
                    && tuple_into(eid, &mut buf)
                {
                    counts.entry(buf.clone()).or_insert(0);
                }
            }
            if counts.is_empty() {
                continue;
            }
            for adj in &self.out_adj {
                for a in adj {
                    if a.etype != tid || !tuple_into(a.eid, &mut buf) {
                        continue;
                    }
                    if let Some(c) = counts.get_mut(&buf) {
                        *c += 1;
                        if *c > 1 {
                            return Err(format!(
                                "E_UNIQUE: edge unique constraint on {etype}({}) violated",
                                keys.join(", ")
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    #[cfg(test)] // the full scan, kept as the test ORACLE for the touched-edge check (item 2771)
    fn check_edge_unique_for_type(&self, etype: &str) -> Result<(), String> {
        for (t, keys) in &self.e_unique {
            if t == etype {
                self.check_etype_unique(t, keys)?;
            }
        }
        Ok(())
    }

    fn check_etype_unique(&self, etype: &str, keys: &[String]) -> Result<(), String> {
        let mut seen: crate::exec::fnv::Set<Vec<u8>> = crate::exec::fnv::Set::default();
        for eid in self.edges_of_type(etype) {
            let vals: Vec<Value> = keys.iter().map(|k| self.edge_prop(eid, k)).collect();
            // A null/list/record value is exempt (not part of the uniqueness set).
            if vals.iter().any(|v| !is_indexable(v)) {
                continue;
            }
            let mut buf = Vec::new();
            for v in &vals {
                crate::value::group_key_into(v, &mut buf);
            }
            if !seen.insert(buf) {
                return Err(format!(
                    "E_UNIQUE: edge unique constraint on {etype}({}) violated",
                    keys.join(", ")
                ));
            }
        }
        Ok(())
    }

    /// The declared edge required constraints as `(edge type, key)`.
    #[must_use]
    pub fn edge_required_constraints(&self) -> Vec<(String, String)> {
        self.e_required.clone()
    }

    /// Declare an edge required constraint on `(etype, key)` — every live edge of
    /// `etype` must carry a PRESENT value for `key`. Errors if data already breaks it.
    pub fn create_edge_required_constraint(
        &mut self,
        etype: &str,
        key: &str,
    ) -> Result<(), String> {
        if !self.is_stacked() {
            self.check_etype_required(etype, key)?;
        }
        self.e_required.push((etype.to_string(), key.to_string()));
        Ok(())
    }

    /// The edge required constraints on `etype`, checked on the TOUCHED edges only (item 2770). Per-edge, like the
    /// node case (item 2769): an edge's own property is the only input, and every write to one is in the change list.
    /// The scan it replaces walked EVERY edge in the store (`edges_of_type` filters `all_edges`), for every statement.
    fn check_edge_required_for_touched(&self, etype: &str, touched: &[u32]) -> Result<(), String> {
        for (t, key) in &self.e_required {
            if t != etype {
                continue;
            }
            for &eid in touched {
                if self.edge_is_live(eid)
                    && self.edge_type_name(eid).as_deref() == Some(etype)
                    && self.edge_prop(eid, key).is_null()
                {
                    return Err(format!(
                        "E_REQUIRED: edge required constraint on {etype}({key}) violated"
                    ));
                }
            }
        }
        Ok(())
    }

    /// The edge type constraints on `etype`, on the TOUCHED edges only (item 2770). Same predicate and error as
    /// `check_target_type`'s write-time edge arm.
    fn check_type_for_touched_edges(&self, etype: &str, touched: &[u32]) -> Result<(), String> {
        for rule in &self.e_type {
            if rule.target != etype {
                continue;
            }
            for &eid in touched {
                if !self.edge_is_live(eid) || self.edge_type_name(eid).as_deref() != Some(etype) {
                    continue;
                }
                let v = self.edge_prop(eid, &rule.key);
                let ok =
                    !(rule.not_null && matches!(v, Value::Null)) && value_matches(&v, &rule.ty);
                if !ok {
                    return Err(
                        "E_TYPE: write violates a type constraint (a value is not of the declared type)"
                            .to_string(),
                    );
                }
            }
        }
        Ok(())
    }

    #[cfg(test)] // the full scan, kept as the test ORACLE for the touched-element check (items 2769-2770)
    fn check_edge_required_for_type(&self, etype: &str) -> Result<(), String> {
        for (t, key) in &self.e_required {
            if t == etype {
                self.check_etype_required(t, key)?;
            }
        }
        Ok(())
    }

    fn check_etype_required(&self, etype: &str, key: &str) -> Result<(), String> {
        for eid in self.edges_of_type(etype) {
            // Present AND non-null (the TS engine's rule): `edge_prop` reads NULL for an absent key
            // and for a stored present-null, so both violate.
            if self.edge_prop(eid, key).is_null() {
                return Err(format!(
                    "E_REQUIRED: edge required constraint on {etype}({key}) violated"
                ));
            }
        }
        Ok(())
    }

    /// The live edge ids whose PRIMARY type is `etype` (an edge's first label).
    /// Live edges whose PRIMARY type is `etype`, ascending by id. Resolves the name to its id ONCE and filters the
    /// out-adjacency on `Adj::etype` (item 2771) — the same edges in the same order as filtering `all_edges()` by
    /// `edge_type_name`, which built and sorted a list of EVERY edge and allocated a `String` per edge to compare.
    /// (`Adj::etype` is the primary type: it is pushed alongside `edge_etype` at creation, and neither changes.)
    fn edges_of_type(&self, etype: &str) -> Vec<u32> {
        let Some(t) = self.etype_id(etype) else {
            return Vec::new();
        };
        let mut eids: Vec<u32> = self
            .out_adj
            .iter()
            .flat_map(|adj| adj.iter().filter(|a| a.etype == t).map(|a| a.eid))
            .collect();
        eids.sort_unstable();
        eids
    }

    // --- Type constraints (vertex + edge) ---------------------------------

    /// The declared vertex type constraints as `(label, key, type_name, not_null)`.
    #[must_use]
    pub fn type_constraints(&self) -> Vec<(String, String, String, bool)> {
        self.v_type
            .iter()
            .map(|r| (r.target.clone(), r.key.clone(), r.ty.to_name(), r.not_null))
            .collect()
    }

    /// The declared edge type constraints as `(edge type, key, type_name, not_null)`.
    #[must_use]
    pub fn edge_type_constraints(&self) -> Vec<(String, String, String, bool)> {
        self.e_type
            .iter()
            .map(|r| (r.target.clone(), r.key.clone(), r.ty.to_name(), r.not_null))
            .collect()
    }

    /// Declare a type constraint on `(target, key)`: a vertex label's or edge type's
    /// property must be of `type_name` (a scalar name, `list`, or `record`/`any
    /// record`, optionally suffixed ` NOT NULL`). `edge` selects the namespace.
    /// Errors `E_INVALID_VALUE` on an unknown name, `E_TYPE` if data already breaks it.
    pub fn create_type_constraint(
        &mut self,
        target: &str,
        key: &str,
        type_name: &str,
        edge: bool,
    ) -> Result<(), String> {
        let (ty, not_null) = parse_type_spec(type_name)?;
        if !self.is_stacked() {
            self.check_target_type(target, key, &ty, not_null, edge, true)?;
        }
        let rule = TypeRule {
            target: target.to_string(),
            key: key.to_string(),
            ty,
            not_null,
        };
        if edge {
            self.e_type.push(rule);
        } else {
            self.v_type.push(rule);
        }
        Ok(())
    }

    #[cfg(test)] // the full scan, kept as the test ORACLE for the touched-element check (items 2769-2770)
    fn check_type_for_target(&self, target: &str, edge: bool) -> Result<(), String> {
        let rules = if edge { &self.e_type } else { &self.v_type };
        for r in rules {
            if r.target == target {
                self.check_target_type(target, &r.key, &r.ty, r.not_null, edge, false)?;
            }
        }
        Ok(())
    }

    /// Check `key` on every element carrying `target` against type `ty`/`not_null`.
    /// `declaring` picks the message (existing-data vs write violation).
    fn check_target_type(
        &self,
        target: &str,
        key: &str,
        ty: &TypeSpec,
        not_null: bool,
        edge: bool,
        declaring: bool,
    ) -> Result<(), String> {
        let value_of = |id: u32| -> Value {
            if edge {
                self.edge_prop(id, key)
            } else {
                self.prop(id, key)
            }
        };
        let ids: Vec<u32> = if edge {
            self.edges_of_type(target)
        } else {
            self.nodes_with_label(target).to_vec()
        };
        for id in ids {
            let v = value_of(id);
            // The property's own nullability (`not_null`) is checked separately from
            // the type match (a top-level null is type-exempt).
            let ok = !(not_null && matches!(v, Value::Null)) && value_matches(&v, ty);
            if !ok {
                return Err(if declaring {
                    "E_TYPE: existing data already violates the type constraint being declared"
                        .to_string()
                } else {
                    "E_TYPE: write violates a type constraint (a value is not of the declared type)"
                        .to_string()
                });
            }
        }
        Ok(())
    }

    // --- Cardinality constraints ------------------------------------------

    /// The declared cardinality constraints as `(label, etype, direction, min, max)`.
    #[must_use]
    pub fn cardinality_constraints(&self) -> Vec<(String, String, u8, u32, Option<u32>)> {
        self.cardinality
            .iter()
            .map(|r| (r.label.clone(), r.etype.clone(), r.direction, r.min, r.max))
            .collect()
    }

    /// The declared validators as `(target, var, predicate source)` — for the dump.
    #[must_use]
    pub fn validators(&self) -> Vec<(String, String, String)> {
        self.validators
            .iter()
            .map(|r| (r.target.clone(), r.var.clone(), r.src.clone()))
            .collect()
    }

    /// The declared invariants as `(name, query source)` — for the dump.
    #[must_use]
    pub fn invariants(&self) -> Vec<(String, String)> {
        self.invariants
            .iter()
            .map(|r| (r.name.clone(), r.src.clone()))
            .collect()
    }

    /// Store a validator (`target` = a vertex label or edge type, `var` = the bound
    /// name, `src` = the predicate). `checks` are the composed check queries the
    /// exec layer built (it does the declaration-time evaluation before calling).
    pub(crate) fn declare_validator(
        &mut self,
        target: &str,
        var: &str,
        src: &str,
        checks: Vec<crate::ir::Plan>,
    ) {
        self.validators.push(ValidatorRule {
            target: target.to_string(),
            var: var.to_string(),
            src: src.to_string(),
            checks,
        });
    }

    /// Store an invariant (replacing any prior one of the same `name`). The exec
    /// layer parses `plan` and runs the declaration-time check before calling.
    pub(crate) fn declare_invariant(&mut self, name: &str, src: &str, plan: crate::ir::Plan) {
        self.invariants.retain(|r| r.name != name);
        self.invariants.push(InvariantRule {
            name: name.to_string(),
            src: src.to_string(),
            plan,
        });
    }

    /// Every validator check query — a non-empty result from any is a violation.
    #[must_use]
    pub(crate) fn validator_check_plans(&self) -> Vec<&crate::ir::Plan> {
        self.validators
            .iter()
            .flat_map(|r| r.checks.iter())
            .collect()
    }

    /// Every invariant as `(name, query plan)` — a boolean-`false` cell is a violation.
    #[must_use]
    pub(crate) fn invariant_plans(&self) -> Vec<(&str, &crate::ir::Plan)> {
        self.invariants
            .iter()
            .map(|r| (r.name.as_str(), &r.plan))
            .collect()
    }

    /// Declare a cardinality constraint: a `label` vertex's `etype`-edge degree in
    /// `direction` (0 out / 1 in) must lie in `min..=max` (`max: None` = ∞).
    /// Re-declaring the same `(label, etype, direction)` replaces the bounds.
    pub fn create_cardinality_constraint(
        &mut self,
        label: &str,
        etype: &str,
        direction: u8,
        min: u32,
        max: Option<u32>,
    ) -> Result<(), String> {
        if !self.is_stacked() {
            self.check_cardinality_rule(label, etype, direction, min, max, true)?;
        }
        if let Some(r) = self
            .cardinality
            .iter_mut()
            .find(|r| r.label == label && r.etype == etype && r.direction == direction)
        {
            r.min = min;
            r.max = max;
        } else {
            self.cardinality.push(CardRule {
                label: label.to_string(),
                etype: etype.to_string(),
                direction,
                min,
                max,
            });
        }
        Ok(())
    }

    /// The cardinality rules, judged on `nodes` only (item 2772): each live member of a rule's label must have its
    /// typed degree inside the bound. Same predicate and error as `check_cardinality_rule`'s write-time arm; when the
    /// nodes are a large share of a rule's label, that full pass runs instead.
    fn check_cardinality_for_nodes(&self, nodes: &[u32]) -> Result<(), String> {
        for r in &self.cardinality {
            if nodes.len().saturating_mul(4) > self.nodes_with_label(&r.label).len() {
                self.check_cardinality_rule(&r.label, &r.etype, r.direction, r.min, r.max, false)?;
                continue;
            }
            let tid = self.etype_id(&r.etype);
            for &id in nodes {
                if !self.is_alive(id) || !self.is_labeled(id, &r.label) {
                    continue;
                }
                let adj = if r.direction == 1 {
                    self.inc(id)
                } else {
                    self.out(id)
                };
                let degree = match tid {
                    Some(t) => adj.iter().filter(|a| a.etype == t).count() as u32,
                    None => 0,
                };
                if degree < r.min || r.max.is_some_and(|m| degree > m) {
                    return Err("E_CARDINALITY: write violates a cardinality constraint (a vertex's edge degree is outside its declared min..max bound)".to_string());
                }
            }
        }
        Ok(())
    }

    fn check_all_cardinality(&self) -> Result<(), String> {
        for r in &self.cardinality {
            self.check_cardinality_rule(&r.label, &r.etype, r.direction, r.min, r.max, false)?;
        }
        Ok(())
    }

    fn check_cardinality_rule(
        &self,
        label: &str,
        etype: &str,
        direction: u8,
        min: u32,
        max: Option<u32>,
        declaring: bool,
    ) -> Result<(), String> {
        let tid = self.etype_id(etype);
        for &id in self.nodes_with_label(label) {
            let adj = if direction == 1 {
                self.inc(id)
            } else {
                self.out(id)
            };
            let degree = match tid {
                Some(t) => adj.iter().filter(|a| a.etype == t).count() as u32,
                None => 0,
            };
            if degree < min || max.is_some_and(|m| degree > m) {
                return Err(if declaring {
                    "E_CARDINALITY: existing data already violates the cardinality constraint being declared".to_string()
                } else {
                    "E_CARDINALITY: write violates a cardinality constraint (a vertex's edge degree is outside its declared min..max bound)".to_string()
                });
            }
        }
        Ok(())
    }

    // --- Mutation ---------------------------------------------------------
    //
    // The write path. Nodes get the next dense id; every existing property column
    // grows one absent slot so all columns stay length `node_count`. Edges take a
    // monotonic `eid` shared by their out/in entries. Properties are set into a
    // typed column, promoting it to `Gen` on a type change. These are the store
    // primitives the language write statements (Phase B) and transactions (A3)
    // build on; they do not enforce constraints — that is a later, higher layer.

    /// After a bulk load, dictionary-encode every eligible categorical `Str` property
    /// column. Incremental adds build plain `Str` columns; a bulk loader
    /// ([`crate::ndjson::from_ndjson`]) calls this ONCE at the end so a low-cardinality
    /// `city`/`dept`/`status` gets the code-based encoding that makes GROUP BY /
    /// DISTINCT / equality match on a `u32` code instead of hashing string content. A
    /// high-cardinality column (`name`, an id) is left as `Str` by `dict_encode`'s cap.
    pub fn dict_encode_columns(&mut self) {
        let cap = self.limits.dict_max_distinct as usize;
        for col in self.props.values_mut() {
            col.try_dict_encode(cap);
        }
    }

    /// Add a node with `labels` and `(key, value)` properties; returns its id.
    pub fn add_node(&mut self, labels: &[&str], props: &[(&str, Value)]) -> u32 {
        // touch()/epoch bumps happen in add_node_with_id (the leaf ingest also calls).
        // A created node mints its external id from a counter that never goes down
        // (item 3722), not from its slot, which a later insert may reuse (item 3725).
        // Ingest supplies the file's id via `add_node_with_id`.
        // Formatted on the STACK (item 2747): it was a `to_string()` and an `Arc` per node, both dropped at once —
        // `add_node_with_id` takes a `&str` and stores a `GStr`, inline for an id this short.
        let mut buf = [0u8; 24];
        // `min`: a rolled-back insert pops its slot, so the array can be shorter than the scan got.
        for ext in &self.node_ext[self.node_mint_seen.min(self.node_ext.len())..] {
            note_minted_form(&mut self.node_mint, ext, "");
        }
        self.node_mint_seen = self.node_ext.len();
        let ext = synth_id(&mut buf, "", self.node_mint);
        self.add_node_with_id(ext, labels, props)
    }

    /// Add a node carrying an explicit external id (used by ingest, which preserves
    /// the id from the file). Returns the dense id.
    /// Rebuild `ext_to_node` from `node_ext` in one reserved pass if its inserts were
    /// deferred during a bulk load; a no-op otherwise. Called before any external-id
    /// lookup and at `end_bulk`.
    pub fn materialize_ext(&mut self) {
        if !self.ext_deferred {
            return;
        }
        self.ext_deferred = false;
        self.ext_to_node.clear();
        self.ext_to_node.reserve(self.node_ext.len());
        for i in 0..self.node_ext.len() {
            if !self.deleted[i] {
                let g = self.node_ext[i].clone();
                self.ext_to_node.insert(g, i as u32);
            }
        }
    }

    /// Bulk-load node insert. A single pass over the columns gives each ONE push
    /// (the node's value, or absent) — no per-property hashmap lookup and no
    /// push-absent-then-overwrite that [`add_node_with_id`] pays. Skips per-property
    /// index upkeep, so it delegates to [`add_node_with_id`] when any index exists (a
    /// fresh decode has none). Byte-identical result to `add_node_with_id`.
    pub fn add_node_bulk(&mut self, ext: &str, labels: &[&str], props: &[(&str, Value)]) -> u32 {
        // The fast path assumes no index to maintain and a small property set.
        if !self.indexes.is_empty() || props.len() > 64 {
            return self.add_node_with_id(ext, labels, props);
        }
        self.touch();
        if !self.loading {
            for l in labels {
                self.bump_epoch(l);
            }
            for (k, _) in props {
                self.bump_epoch(k);
            }
        }
        self.invalidate_csr();
        let id = self.node_count as u32;
        self.node_count += 1;
        let gid = GStr::from(ext);
        if self.ext_deferred {
            self.node_ext.push(gid); // reverse map rebuilt in bulk by materialize_ext
        } else {
            self.node_ext.push(gid.clone());
            self.ext_to_node.insert(gid, id);
        }
        // One pass over existing columns: push this node's value, or absent — no
        // per-property hashmap lookup, no overwrite. `matched` marks props that landed
        // in an existing column so the rest can create theirs.
        let mut matched: u64 = 0;
        for (key, col) in &mut self.props {
            if let Some(pos) = props.iter().position(|(k, _)| *k == key.as_str()) {
                col.push_value(props[pos].1.clone());
                matched |= 1u64 << pos;
            } else {
                col.push_absent();
            }
        }
        // Props with no column yet: create it, absent for the `id` prior nodes.
        for (i, (k, v)) in props.iter().enumerate() {
            if matched & (1u64 << i) == 0 {
                let mut col = Column::new_absent(v, id as usize);
                col.push_value((*v).clone());
                self.props.insert((*k).to_string(), col);
            }
        }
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
        self.deleted.push(false);
        self.stamp_appended_seq();
        for l in labels {
            if let Some(bucket) = self.by_label.get_mut(*l) {
                bucket.push(id);
            } else {
                self.by_label.entry((*l).to_string()).or_default().push(id);
            }
            self.forward_add_label(id, l);
        }
        if let Some(log) = &mut self.undo {
            log.push(Undo::AddNode);
        }
        self.record_change(Change::NodeAdded(id));
        id
    }

    pub fn add_node_with_id(&mut self, ext: &str, labels: &[&str], props: &[(&str, Value)]) -> u32 {
        if let Some(std::cmp::Reverse(slot)) = self.free_nodes.pop() {
            return self.reuse_node_slot(slot, ext, labels, props);
        }
        self.touch();
        for l in labels {
            self.bump_epoch(l);
        }
        for (k, _) in props {
            self.bump_epoch(k);
        }
        self.invalidate_csr(); // a new node changes the adjacency shape
        let id = self.node_count as u32;
        self.node_count += 1;
        // Build the id's `GStr` ONCE and share it between the dense array and the
        // reverse map (a long id would otherwise allocate twice).
        let gid = GStr::from(ext);
        if self.ext_deferred {
            self.node_ext.push(gid); // reverse map rebuilt in bulk by materialize_ext
        } else {
            self.node_ext.push(gid.clone());
            self.ext_to_node.insert(gid, id);
        }
        // Keep every existing column the same length as the node set.
        for col in self.props.values_mut() {
            col.push_absent();
        }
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
        self.deleted.push(false);
        self.stamp_appended_seq();
        for l in labels {
            // ids are handed out increasing, so appending keeps the bucket sorted.
            // Borrow-lookup first so an EXISTING label bucket costs no key alloc
            // (the label repeats across most nodes; `entry` would alloc every time).
            if let Some(bucket) = self.by_label.get_mut(*l) {
                bucket.push(id);
            } else {
                self.by_label.entry((*l).to_string()).or_default().push(id);
            }
            self.forward_add_label(id, l);
        }
        for (k, v) in props {
            // Apply the initial props directly; the single AddNode undo (which
            // pops the whole node) reverses them, so they are not logged twice.
            self.apply_set_prop(id, k, v.clone());
        }
        if let Some(log) = &mut self.undo {
            log.push(Undo::AddNode);
        }
        self.record_change(Change::NodeAdded(id));
        id
    }

    /// An appended slot's insertion sequence, once the store tracks one (see `node_seq`).
    #[inline]
    fn stamp_appended_seq(&mut self) {
        if !self.node_seq.is_empty() {
            self.node_seq.push(self.next_node_seq);
            self.next_node_seq += 1;
        }
    }

    /// Give slot `id` the next insertion sequence, materialising the sequence first (see `node_seq`).
    fn stamp_restored_seq(&mut self, id: u32) {
        if self.node_seq.is_empty() {
            self.node_seq = (0..self.node_count as u64).collect();
            self.next_node_seq = self.node_count as u64;
        }
        self.node_seq[id as usize] = self.next_node_seq;
        self.next_node_seq += 1;
    }

    /// Insert into the freed slot `id` (item 3725): the append path's work, written in place.
    ///
    /// What a delete already left empty stays as it is: the property cells (`set_absent`), the
    /// adjacency (taken), the per-node edge-type maps and interval entries (rebuilt empty), the
    /// forward label map (emptied) and every label bucket and index (the node was swept out).
    /// What it left behind is overwritten here: the external id (and its stale lookup entry), the
    /// tombstone, and the insertion sequence.
    fn reuse_node_slot(
        &mut self,
        id: u32,
        ext: &str,
        labels: &[&str],
        props: &[(&str, Value)],
    ) -> u32 {
        self.touch();
        for l in labels {
            self.bump_epoch(l);
        }
        for (k, _) in props {
            self.bump_epoch(k);
        }
        self.invalidate_csr();
        let i = id as usize;
        debug_assert!(self.deleted[i], "a free slot holds a live node");
        self.stamp_restored_seq(id);
        // The mint scans only APPENDED ids (`node_mint_seen`), so an id written in place is noted here.
        note_minted_form(&mut self.node_mint, ext, "");
        let gid = GStr::from(ext);
        if !self.ext_deferred {
            // The previous occupant's entry was left at its delete (item 3723 priced removing it
            // there); here it would resolve to the new node, so it goes now.
            if self.ext_to_node.get(&self.node_ext[i]) == Some(&id) {
                self.ext_to_node.remove(&self.node_ext[i]);
            }
            self.ext_to_node.insert(gid.clone(), id);
        }
        self.node_ext[i] = gid;
        self.deleted[i] = false;
        self.deleted_count -= 1;
        for l in labels {
            // A sorted insert, not a push: the slot is below the bucket's tail.
            self.apply_add_label(id, l);
        }
        for (k, v) in props {
            // As the append path: the single undo record clears the whole node, so these are not logged.
            self.apply_set_prop(id, k, v.clone());
        }
        if let Some(log) = &mut self.undo {
            log.push(Undo::AddNodeAt { id });
        }
        self.record_change(Change::NodeAdded(id));
        id
    }

    /// The inverse of [`reuse_node_slot`](Self::reuse_node_slot), run by a rollback: everything
    /// the transaction did to the node after the insert has been undone already (replay runs in
    /// reverse), so what is left is the insert's own labels and properties.
    fn unreuse_node_slot(&mut self, id: u32) {
        self.invalidate_csr();
        let i = id as usize;
        debug_assert!(
            self.out_adj[i].is_empty() && self.in_adj[i].is_empty(),
            "a rolled-back insert still has edges"
        );
        self.index_drop_node(id);
        for l in self.labels_of(id) {
            self.apply_remove_label(id, &l);
        }
        for col in self.props.values_mut() {
            col.set_absent(i);
        }
        if !self.ext_deferred && self.ext_to_node.get(&self.node_ext[i]) == Some(&id) {
            self.ext_to_node.remove(&self.node_ext[i]);
        }
        self.deleted[i] = true;
        self.deleted_count += 1;
        self.free_nodes.push(std::cmp::Reverse(id));
    }

    /// Node `v`'s insertion sequence: lower = inserted earlier, among live nodes (see `node_seq`).
    #[must_use]
    #[inline]
    pub fn insertion_seq(&self, v: u32) -> u64 {
        if self.node_seq.is_empty() {
            u64::from(v)
        } else {
            self.node_seq[v as usize]
        }
    }

    /// Each live node's RANK in insertion order, indexed by slot (`u32::MAX` for a dead slot), or
    /// `None` while slot order still is insertion order — the dense tie key the weighted searches
    /// break ties by (see `node_seq`).
    #[must_use]
    pub fn insertion_rank(&self) -> Option<Vec<u32>> {
        if self.node_seq.is_empty() {
            return None;
        }
        let mut rank = vec![u32::MAX; self.node_count];
        for (r, v) in self.live_in_insertion_order().into_iter().enumerate() {
            rank[v as usize] = r as u32;
        }
        Some(rank)
    }

    /// Every live node in INSERTION order: `all_nodes` (slot order) until a slot has been reused,
    /// then sorted by `insertion_seq`. For the algorithms, whose values read "first inserted" from
    /// iteration order (see `node_seq`).
    #[must_use]
    pub fn live_in_insertion_order(&self) -> Vec<u32> {
        let mut v = self.all_nodes();
        if !self.node_seq.is_empty() {
            v.sort_unstable_by_key(|&n| self.node_seq[n as usize]);
        }
        v
    }

    /// Add a directed edge `from -[label]-> to`; returns its `eid` (shared by the
    /// out and in adjacency entries). Interns the edge type if new. The returned
    /// eid lets the caller attach edge properties to the new edge.
    pub fn add_edge(&mut self, from: u32, to: u32, label: &str) -> u32 {
        // A created edge mints its external id as `e<eid>`; ingest supplies the
        // file's id via `add_edge_with_id`.
        // As `add_node` (item 2747): `e<eid>` on the stack, not a `format!` and an `Arc` per edge.
        let mut buf = [0u8; 24];
        for ext in &self.edge_ext[self.edge_mint_seen.min(self.edge_ext.len())..] {
            note_minted_form(&mut self.edge_mint, ext, "e");
        }
        self.edge_mint_seen = self.edge_ext.len();
        let ext = synth_id(&mut buf, "e", self.edge_mint);
        self.add_edge_with_id(ext, from, to, label)
    }

    /// Pre-reserve the edge-indexed vectors and each node's adjacency for a bulk load of
    /// `additional` edges with the given per-node out/in degrees — so the insert loop does
    /// no incremental reallocation. `outdeg`/`indeg` are indexed by dense node id. A no-op
    /// beyond capacity hints, so it never changes results.
    pub fn reserve_for_edges(&mut self, additional: usize, outdeg: &[u32], indeg: &[u32]) {
        self.edge_etype.reserve(additional);
        self.edge_has_extra.reserve(additional);
        self.edge_ends.reserve(additional);
        self.edge_ext.reserve(additional);
        for (i, &d) in outdeg.iter().enumerate() {
            if let Some(adj) = self.out_adj.get_mut(i) {
                adj.reserve_exact(d as usize);
            }
        }
        for (i, &d) in indeg.iter().enumerate() {
            if let Some(adj) = self.in_adj.get_mut(i) {
                adj.reserve_exact(d as usize);
            }
        }
    }

    /// Add an edge carrying an explicit external id (used by ingest). Returns the
    /// eid.
    pub fn add_edge_with_id(&mut self, ext: &str, from: u32, to: u32, label: &str) -> u32 {
        self.touch();
        self.bump_epoch(label);
        self.invalidate_csr();
        self.invalidate_edge_num(); // next_eid grows; the eid-indexed overlay is stale
        assert!(
            (from as usize) < self.node_count && (to as usize) < self.node_count,
            "edge endpoint out of range"
        );
        // Resolve the edge-type id WITHOUT allocating a key when the type already exists
        // (the common case in a bulk load — every edge shares a handful of types). `entry`
        // would force a `label.to_string()` on every call, even a hit.
        let etype = match self.etype_ids.get(label) {
            Some(&t) => t,
            None => {
                let next = self.etype_ids.len() as u32;
                self.etype_ids.insert(label.to_string(), next);
                next
            }
        };
        let eid = self.next_eid;
        self.next_eid += 1;
        debug_assert_eq!(
            self.edge_etype.len() as u32,
            eid,
            "edge_etype indexed by eid"
        );
        self.edge_etype.push(etype);
        self.edge_has_extra.push(false); // no secondary labels until set_edge_extra_labels
        self.edge_ends.push((from, to));
        debug_assert_eq!(self.edge_ext.len() as u32, eid, "edge_ext indexed by eid");
        self.edge_ext.push(GStr::from(ext));
        // Keep the reverse map current, but only if something has already built it: unbuilt (the overwhelmingly common
        // case — nothing has asked for an edge by id) this is one branch and no work, which is what keeps bulk ingest flat.
        self.note_live_edge(eid);
        self.out_adj[from as usize].push(Adj {
            nbr: to,
            etype,
            eid,
        });
        self.in_adj[to as usize].push(Adj {
            nbr: from,
            etype,
            eid,
        });
        self.bump_etype_count(etype, 1);
        if self.edge_type_index {
            // Hot path: a single append to each endpoint's type bucket — O(1), not
            // a per-node rebuild.
            self.out_type_idx[from as usize]
                .entry(etype)
                .or_default()
                .push(Adj {
                    nbr: to,
                    etype,
                    eid,
                });
            self.in_type_idx[to as usize]
                .entry(etype)
                .or_default()
                .push(Adj {
                    nbr: from,
                    etype,
                    eid,
                });
        }
        if self.interval.is_some() {
            // The new edge carries no interval props yet (they arrive via
            // set_edge_prop, which rebuilds); reindexing now keeps `from`'s buckets
            // consistent and picks the edge up once its props are set.
            self.reindex_node_interval(from);
        }
        if let Some(log) = &mut self.undo {
            log.push(Undo::AddEdge {
                u: from,
                v: to,
                eid,
            });
        }
        self.record_change(Change::EdgeAdded(eid));
        eid
    }

    /// Attach SECONDARY labels to an edge (the labels past its first/type). Ingest
    /// of a multi-label `"labels":[…]` edge calls this after `add_edge_with_id`;
    /// `extra_names` is the label list with the first (already the edge type)
    /// dropped. Names are interned like an edge type. A no-op for an empty list, so
    /// a single-label graph never touches `edge_extra`.
    pub fn set_edge_extra_labels(&mut self, eid: u32, extra_names: &[&str]) {
        if extra_names.is_empty() {
            return;
        }
        let ids: Vec<u32> = extra_names
            .iter()
            .map(|name| {
                let next = self.etype_ids.len() as u32;
                *self.etype_ids.entry((*name).to_string()).or_insert(next)
            })
            .collect();
        for name in extra_names {
            self.bump_epoch(name);
        }
        for id in &ids {
            self.secondary_etypes.insert(*id);
        }
        self.edge_extra.insert(eid, ids);
        if let Some(flag) = self.edge_has_extra.get_mut(eid as usize) {
            *flag = true;
        }
    }

    /// Does edge `eid` carry label `tid`? Checks the primary type then, only when
    /// some edge in the graph is multi-label, the secondary set. Mirrors the TS engine's
    /// `edge_has_label`: the `is_empty` guard keeps a single-label graph at one
    /// `u32` compare.
    #[must_use]
    pub fn edge_has_label(&self, eid: u32, tid: u32) -> bool {
        self.edge_etype.get(eid as usize).is_some_and(|&t| t == tid)
            || (self
                .edge_has_extra
                .get(eid as usize)
                .copied()
                .unwrap_or(false)
                && self
                    .edge_extra
                    .get(&eid)
                    .is_some_and(|extra| extra.contains(&tid)))
    }

    /// As [`edge_has_label`](Self::edge_has_label), for a caller that ALREADY holds
    /// the edge's primary type (`first`, mirrored on every `Adj`). Mirrors the TS engine's
    /// `edge_type_matches`: starting from `first` (already in a register) skips the
    /// random `edge_etype[eid]` re-read `edge_has_label` does — a cache miss per edge
    /// to learn something the caller had. The now-removed lenke-core measured that re-read at 4.3x on a
    /// per-row correlated edge count; an adjacency type-filter is the same hot loop.
    #[must_use]
    pub fn edge_type_matches(&self, first: u32, eid: u32, tid: u32) -> bool {
        first == tid
            || (self
                .edge_has_extra
                .get(eid as usize)
                .copied()
                .unwrap_or(false)
                && self
                    .edge_extra
                    .get(&eid)
                    .is_some_and(|extra| extra.contains(&tid)))
    }

    /// Has edge type `t` ever appeared as a SECONDARY label? (item 1004)
    ///
    /// The per-type question the CSR partitions actually need, where
    /// [`Store::has_multi_label_edges`] asks the global one. A partition for `t` is complete
    /// unless some edge carries `t` behind its primary, so this is what gates reading its length
    /// as a count.
    #[must_use]
    pub fn type_ever_secondary(&self, t: u32) -> bool {
        self.secondary_etypes.contains(&t)
    }

    /// Whether ANY edge carries more than one label — lets an adjacency walk keep
    /// its single-`u32`-compare fast path when no edge is multi-label.
    #[must_use]
    pub fn has_multi_label_edges(&self) -> bool {
        !self.edge_extra.is_empty()
    }

    /// Create the opt-in edge-type index and build it from the current adjacency.
    /// Idempotent; after this a type-filtered hop seeks a per-node type bucket
    /// rather than scanning the whole adjacency (see the field docs and
    /// `examples/expand_bench`). Subsequent writes maintain it.
    pub fn create_edge_type_index(&mut self) {
        self.edge_type_index = true;
        self.out_type_idx = vec![U32Map::default(); self.node_count];
        self.in_type_idx = vec![U32Map::default(); self.node_count];
        for node in 0..self.node_count as u32 {
            self.reindex_node_etypes(node);
        }
    }

    /// Whether the opt-in edge-type index is active.
    #[must_use]
    pub fn has_edge_type_index(&self) -> bool {
        self.edge_type_index
    }

    /// Node `node`'s outgoing adjacency of edge-type `etype` (empty if none, or if
    /// the index is off — callers gate on [`has_edge_type_index`](Store::has_edge_type_index)).
    #[must_use]
    pub fn out_typed(&self, node: u32, etype: u32) -> &[Adj] {
        self.out_type_idx
            .get(node as usize)
            .and_then(|m| m.get(&etype))
            .map_or(&[], Vec::as_slice)
    }

    /// Node `node`'s incoming adjacency of edge-type `etype`.
    #[must_use]
    pub fn in_typed(&self, node: u32, etype: u32) -> &[Adj] {
        self.in_type_idx
            .get(node as usize)
            .and_then(|m| m.get(&etype))
            .map_or(&[], Vec::as_slice)
    }

    /// Rebuild one node's type buckets from its (authoritative) flat adjacency. A
    /// no-op when the index is off. Called after any adjacency change other than
    /// the `add_edge` hot path, so the index needs no per-edge delta bookkeeping.
    /// Drop one entry, by `eid`, from `node`'s `etype` bucket in the OUT (`is_out`)
    /// or IN type index. A no-op when the index is off.
    ///
    /// Equivalent to [`reindex_node_etypes`](Store::reindex_node_etypes) once the same
    /// entry has been removed from the flat adjacency, and far cheaper. A bucket is the
    /// subsequence of the adjacency carrying that etype, IN ADJACENCY ORDER, and `retain`
    /// preserves relative order on both sides — so removing by eid leaves exactly what a
    /// full rebuild would, without touching the other direction or reallocating a `Vec`
    /// per etype. The only reads are [`out_typed`](Store::out_typed) /
    /// [`in_typed`](Store::in_typed), which look up ONE key, so the hash order a rebuild
    /// would otherwise reshuffle is unobservable. Emptied keys are removed to keep the map
    /// identical to a rebuild's (`out_typed` cannot tell an absent key from an empty
    /// bucket, so this is housekeeping, not correctness).
    ///
    /// This mirrors the incremental APPEND that `add_edge` already does on its hot path.
    /// Append one adjacency entry to `node`'s `etype` bucket in the OUT (`is_out`) or IN
    /// type index. A no-op when the index is off. The restore counterpart of
    /// [`drop_etype_entry`](Store::drop_etype_entry).
    ///
    /// Equivalent to [`reindex_node_etypes`](Store::reindex_node_etypes) once the same entry
    /// has been PUSHED onto the flat adjacency, because a bucket is the subsequence of the
    /// adjacency carrying that etype in adjacency order: an entry appended at the end of the
    /// adjacency belongs at the end of its etype's bucket. Callers must therefore push onto
    /// the adjacency and call this in the SAME order (item 676).
    fn push_etype_entry(&mut self, node: u32, is_out: bool, adj: Adj) {
        if !self.edge_type_index {
            return;
        }
        let i = node as usize;
        let m = if is_out {
            &mut self.out_type_idx[i]
        } else {
            &mut self.in_type_idx[i]
        };
        m.entry(adj.etype).or_default().push(adj);
    }

    fn drop_etype_entry(&mut self, node: u32, is_out: bool, etype: u32, eid: u32) {
        if !self.edge_type_index {
            return;
        }
        let i = node as usize;
        let m = if is_out {
            &mut self.out_type_idx[i]
        } else {
            &mut self.in_type_idx[i]
        };
        if let Some(b) = m.get_mut(&etype) {
            // The same single-removal shape as the adjacency above (item 717); the bucket is this
            // node's degree IN THIS TYPE, so a hub with one dominant type pays the full scan.
            if let Some(at) = b.iter().position(|a| a.eid == eid) {
                b.remove(at);
            }
            if b.is_empty() {
                m.remove(&etype);
            }
        }
    }

    fn reindex_node_etypes(&mut self, node: u32) {
        if !self.edge_type_index {
            return;
        }
        let i = node as usize;
        let mut om: U32Map<Vec<Adj>> = U32Map::default();
        for a in &self.out_adj[i] {
            om.entry(a.etype).or_default().push(*a);
        }
        let mut im: U32Map<Vec<Adj>> = U32Map::default();
        for a in &self.in_adj[i] {
            im.entry(a.etype).or_default().push(*a);
        }
        self.out_type_idx[i] = om;
        self.in_type_idx[i] = im;
    }

    // --- opt-in edge interval index (G4) ---

    /// Create the opt-in interval index over OUT-edges for the numeric edge props
    /// `(lo_key, hi_key)` and build it from the current edges. Replaces any prior
    /// interval index. After this, [`for_each_overlap`](Store::for_each_overlap)
    /// seeks a node's edges whose `[lo, hi]` overlaps a query interval instead of
    /// scanning the adjacency and reading the boxed props.
    pub fn create_interval_index(&mut self, lo_key: &str, hi_key: &str) {
        self.interval = Some(IntervalIndex {
            lo_key: lo_key.to_string(),
            hi_key: hi_key.to_string(),
            by_lo: vec![Vec::new(); self.node_count],
            by_hi: vec![Vec::new(); self.node_count],
        });
        for node in 0..self.node_count as u32 {
            self.reindex_node_interval(node);
        }
    }

    /// Whether an interval index on exactly `(lo_key, hi_key)` is active.
    #[must_use]
    pub fn has_interval_index(&self, lo_key: &str, hi_key: &str) -> bool {
        self.interval
            .as_ref()
            .is_some_and(|ix| ix.lo_key == lo_key && ix.hi_key == hi_key)
    }

    /// Whether `key` is one of the active interval index's axes (so a change to it
    /// invalidates the index).
    /// Whether undoing `rec` could change anything the INTERVAL index reads.
    ///
    /// That index covers the two numeric interval keys on OUT-edges, keyed per node, so a
    /// NODE property or a label cannot reach it, and nor can an edge property under a key
    /// it is not built on. Everything else moves a node or an adjacency entry and is
    /// treated as reaching it — the default is conservative on purpose, so a new `Undo`
    /// variant forces the rebuild until someone proves it safe to skip.
    ///
    /// Used to skip `rebuild_interval`, a WHOLE-GRAPH rebuild, when a transaction never
    /// touched the index: rolling back an unrelated node SET was O(V) and cost 15.2 ms at
    /// 200,000 nodes (item 677). Scanning the log is O(the transaction), not O(the graph).
    fn undo_touches_interval(&self, rec: &Undo) -> bool {
        match rec {
            Undo::AddLabel { .. }
            | Undo::RemoveLabel { .. }
            | Undo::RestoreCell { .. }
            | Undo::Wrote { .. } => false,
            Undo::RestoreEdgeCell { key, .. } => self.interval_uses_key(key),
            Undo::AddNode
            | Undo::AddNodeAt { .. }
            | Undo::AddEdge { .. }
            | Undo::RestoreEdge { .. }
            | Undo::RestoreNode { .. } => true,
        }
    }

    fn interval_uses_key(&self, key: &str) -> bool {
        self.interval
            .as_ref()
            .is_some_and(|ix| ix.lo_key == key || ix.hi_key == key)
    }

    /// Call `f(eid, nbr)` for each OUT-edge of `node` whose interval `[lo, hi]`
    /// overlaps `[qlo, qhi]` (i.e. `lo <= qhi && hi >= qlo`), seeking via the
    /// interval index. Seeds from whichever axis is the more selective (fewer
    /// candidates) and post-filters the other — never intersecting both. A no-op if
    /// no interval index is active or `node` is out of range.
    pub fn for_each_overlap(&self, node: u32, qlo: f64, qhi: f64, mut f: impl FnMut(u32, u32)) {
        let Some(ix) = &self.interval else { return };
        let Some(by_lo) = ix.by_lo.get(node as usize) else {
            return;
        };
        let by_hi = &ix.by_hi[node as usize];
        // # with lo <= qhi (a prefix of by_lo); # with hi >= qlo (a suffix of by_hi).
        let n_lo = by_lo.partition_point(|iv| iv.lo <= qhi);
        let n_hi = by_hi.len() - by_hi.partition_point(|iv| iv.hi < qlo);
        if n_lo <= n_hi {
            for iv in &by_lo[..n_lo] {
                if iv.hi >= qlo {
                    f(iv.eid, iv.nbr);
                }
            }
        } else {
            for iv in &by_hi[by_hi.len() - n_hi..] {
                if iv.lo <= qhi {
                    f(iv.eid, iv.nbr);
                }
            }
        }
    }

    /// Rebuild one source node's interval buckets from its current out-edges and
    /// their (boxed) props. An edge missing either numeric interval prop is skipped
    /// (it cannot be range-sought). No-op when the index is off.
    fn reindex_node_interval(&mut self, node: u32) {
        if self.interval.is_none() {
            return;
        }
        let (lo_key, hi_key) = {
            let ix = self.interval.as_ref().unwrap();
            (ix.lo_key.clone(), ix.hi_key.clone())
        };
        let i = node as usize;
        let mut ivs: Vec<Iv> = Vec::new();
        for a in &self.out_adj[i] {
            if let (Value::Num(lo), Value::Num(hi)) = (
                self.edge_prop(a.eid, &lo_key),
                self.edge_prop(a.eid, &hi_key),
            ) {
                ivs.push(Iv {
                    lo,
                    hi,
                    eid: a.eid,
                    nbr: a.nbr,
                });
            }
        }
        let mut by_lo = ivs.clone();
        by_lo.sort_by(|a, b| a.lo.total_cmp(&b.lo));
        let mut by_hi = ivs;
        by_hi.sort_by(|a, b| a.hi.total_cmp(&b.hi));
        let ix = self.interval.as_mut().unwrap();
        ix.by_lo[i] = by_lo;
        ix.by_hi[i] = by_hi;
    }

    /// Rebuild the whole interval index (used after an interval-key edge-prop change,
    /// where the affected source node is not cheaply known from the eid).
    fn rebuild_interval(&mut self) {
        if self.interval.is_none() {
            return;
        }
        // Resize per-node vectors in case node_count changed, then reindex all.
        {
            let n = self.node_count;
            let ix = self.interval.as_mut().unwrap();
            ix.by_lo = vec![Vec::new(); n];
            ix.by_hi = vec![Vec::new(); n];
        }
        for node in 0..self.node_count as u32 {
            self.reindex_node_interval(node);
        }
    }

    /// Whether node `node` carries a present value for `key` (distinct from a
    /// present `Null`, which `prop` cannot tell from absence).
    #[must_use]
    pub fn has_prop(&self, node: u32, key: &str) -> bool {
        // Presence is `present_at` — a typed value OR a stored present-null (the column's
        // `nulls` bit). Single source of truth, so every presence check counts a null.
        self.props
            .get(key)
            .is_some_and(|c| c.present_at(node as usize))
    }

    /// `key` as the store's shared `Arc`, reused while the key repeats (items 2737, 2738).
    fn shared_key(&mut self, key: &str) -> std::sync::Arc<str> {
        match &self.undo_key {
            Some(k) if **k == *key => k.clone(),
            _ => {
                let k: std::sync::Arc<str> = std::sync::Arc::from(key);
                self.undo_key = Some(k.clone());
                k
            }
        }
    }

    /// Owner ruling 2026-12-09 (item 3695): a write that leaves a property UNCHANGED is not a change, so it records no
    /// [`Change`] (the CDC feed). The pure-TS engine's `isSameStoredValue` rule, exactly: bit-identical numbers (`-0`
    /// over `0` IS a change; a NaN over a NaN is not), equal strings / booleans / nulls, and lists equal element-wise
    /// under the same rule. Anything else (a map, a record, a temporal) counts as a change: a missed suppression is one
    /// redundant record, a false one would drop a real change. Callers evaluate it only while changes are collected.
    pub(crate) fn same_stored(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Null, Value::Null) => true,
            (Value::Bool(x), Value::Bool(y)) => x == y,
            (Value::Num(x), Value::Num(y)) => {
                x.to_bits() == y.to_bits() || (x.is_nan() && y.is_nan())
            }
            (Value::Str(x), Value::Str(y)) => x == y,
            (Value::List(x), Value::List(y)) => {
                x.len() == y.len() && x.iter().zip(y).all(|(p, q)| Self::same_stored(p, q))
            }
            _ => false,
        }
    }

    /// Record a node-property change (only while a transaction is open), its key shared (item 2738).
    fn record_node_prop(&mut self, node: u32, key: &str) {
        if self.changes.is_some() {
            let key = self.shared_key(key);
            if let Some(ch) = &mut self.changes {
                ch.push(Change::NodeProp { node, key });
            }
        }
    }

    /// The undo record restoring node `node`'s `key` cell, or `None` outside a transaction. Its key is
    /// `undo_key`'s shared `Arc` (item 2737).
    fn restore_cell(&mut self, node: u32, key: &str) -> Option<Undo> {
        self.undo.as_ref()?;
        let key_arc = self.shared_key(key);
        Some(Undo::RestoreCell {
            node,
            key: key_arc,
            prev_present: self.has_prop(node, key),
            prev_value: self.prop(node, key),
        })
    }

    /// Set node `node`'s `key` to `value`, creating the column if new and
    /// promoting it to `Gen` if `value`'s type differs from the column's.
    pub fn set_prop(&mut self, node: u32, key: &str, value: Value) {
        self.touch();
        self.bump_epoch(key);
        let unchanged = self.changes.is_some()
            && self.has_prop(node, key)
            && Self::same_stored(&self.prop(node, key), &value);
        let rec = self.restore_cell(node, key);
        self.apply_set_prop(node, key, value);
        if let (Some(rec), Some(log)) = (rec, self.undo.as_mut()) {
            log.push(rec);
        }
        if !unchanged {
            self.record_node_prop(node, key);
        }
    }

    /// Set `key` on each `(node, value)` in order — exactly [`set_prop`] per write (an undo record taken before
    /// the write, the column promoted to `Gen` when a value's type differs, a change record after), with the
    /// per-KEY work done once: the column lookup, the version bump (by the write count, so it ends where N
    /// `touch`es would) and the epoch stamp (item 2738). A key under a property or range index, and bulk-load
    /// mode, take `set_prop` per write — index upkeep reads the old value per row.
    pub fn set_props(&mut self, key: &str, writes: Vec<(u32, Value)>) {
        let Some(first) = writes.first() else {
            return;
        };
        if self.loading || self.index_on_base(key) || self.is_range_indexed(key) {
            for (node, value) in writes {
                self.set_prop(node, key, value);
            }
            return;
        }
        self.advance_version(writes.len());
        let karc = (self.undo.is_some() || self.changes.is_some()).then(|| self.shared_key(key));
        let n = self.node_count;
        if !self.props.contains_key(key) {
            self.props
                .insert(key.to_string(), Column::new_absent(&first.1, n));
        }
        let col = self.props.get_mut(key).expect("present or just inserted");
        let (undo, changes) = (&mut self.undo, &mut self.changes);
        for (node, value) in writes {
            let i = node as usize;
            if let (Some(log), Some(k)) = (undo.as_mut(), &karc) {
                let prev_present = col.present_at(i);
                log.push(Undo::RestoreCell {
                    node,
                    key: k.clone(),
                    prev_present,
                    prev_value: if prev_present {
                        col.read(i)
                    } else {
                        Value::Null
                    },
                });
            }
            let unchanged =
                changes.is_some() && col.present_at(i) && Self::same_stored(&col.read(i), &value);
            if !col.accepts(&value) {
                *col = col.to_gen();
            }
            col.set(i, value);
            if let (Some(ch), Some(k), false) = (changes.as_mut(), &karc, unchanged) {
                ch.push(Change::NodeProp {
                    node,
                    key: k.clone(),
                });
            }
        }
        self.bump_epoch(key);
    }

    /// The value stored in the node's typed/`Gen` COLUMN (ignoring the present-null side
    /// map) — the value that participates in the property indexes. `None` when the column
    /// slot is absent (including a present-null, which lives in the side map, not the
    /// column, and is deliberately NOT seek-indexed).
    fn column_value(&self, node: u32, key: &str) -> Option<Value> {
        self.props
            .get(key)
            .and_then(|c| c.present_at(node as usize).then(|| c.read(node as usize)))
    }

    fn apply_set_prop(&mut self, node: u32, key: &str, value: Value) {
        // Index upkeep: capture the OLD indexed value (from the COLUMN — `column_value`
        // reads NULL for absent AND a present-null, so neither is treated as an old index
        // entry) before writing, and the new one. A NULL is never seek-indexed
        // (`WHERE k = null` matches nothing), so it is excluded from both indexes — but a
        // NULL that REPLACES a value still drops that value's old entry.
        let care = self.index_on_base(key) || self.is_range_indexed(key);
        let old = care.then(|| self.column_value(node, key)).flatten();
        let new_for_index = (care && !value.is_null()).then(|| value.clone());

        let n = self.node_count;
        // `entry(key.to_string())` allocated on EVERY set, including the overwhelmingly
        // common one where the column already exists and the owned key is dropped
        // immediately. Look up first and only pay for the key when creating the column —
        // the idiom `bump_epoch` already uses, applied here (audit item 331). The create
        // path costs a second lookup, which happens once per key for the store's life.
        if !self.props.contains_key(key) {
            self.props
                .insert(key.to_string(), Column::new_absent(&value, n));
        }
        let col = self.props.get_mut(key).expect("present or just inserted");
        if !col.accepts(&value) {
            *col = col.to_gen();
        }
        // A typed column ACCEPTS a NULL (via `accepts`), so this stores a present-null in
        // its `nulls` bit — no de-opt. `Gen` stores the `Value::Null` in `data` directly.
        col.set(node as usize, value);

        match (new_for_index, &old) {
            // THE SAME STORED VALUE IS ALREADY INDEXED EXACTLY THIS WAY: a bit-identical value has the same grouping
            // bytes (and resolves every dotted sub-path the same), so removing and re-adding the entry is pure cost —
            // a `Vec` retain over the bucket plus a push, per row. Skipped (item 3704). It matters more since a unique
            // constraint creates its index: a same-value bulk SET on the key read 0.64 ms unindexed and 5.3 indexed.
            (Some(nv), Some(old)) if Self::same_stored(old, &nv) => {}
            (Some(nv), _) => {
                self.reindex_node(key, node, old.as_ref(), Some(&nv));
                if self.is_range_indexed(key) {
                    if let Some(old) = &old {
                        self.range_remove(key, old, node);
                    }
                    self.range_add(key, &nv, node);
                }
            }
            // A NULL replacing a value: remove the old entry, add nothing.
            (None, Some(old)) => {
                self.reindex_node(key, node, Some(old), None);
                if self.is_range_indexed(key) {
                    self.range_remove(key, old, node);
                }
            }
            (None, None) => {}
        }
    }

    /// Remove node `node`'s `key` — it reads as NULL again. (Distinct from setting
    /// it to a stored `Null`; that distinction is a Phase-E concern.)
    pub fn remove_prop(&mut self, node: u32, key: &str) {
        self.touch();
        self.bump_epoch(key);
        // Removing an absent key is a no-op: no change record (owner ruling 2026-12-09, item 3695).
        let present = self.changes.is_some() && self.has_prop(node, key);
        let rec = self.restore_cell(node, key);
        self.apply_remove_prop(node, key);
        if let (Some(rec), Some(log)) = (rec, self.undo.as_mut()) {
            log.push(rec);
        }
        if present {
            self.record_node_prop(node, key);
        }
    }

    /// Remove `key` from each node in order — exactly [`remove_prop`] per node (an undo record of the prior cell,
    /// the cell made absent, a change record), with the per-KEY work once: the column lookup, the version advanced
    /// by the count, the epoch stamped at the end (item 2741). A key under a property or range index, and bulk-load
    /// mode, take `remove_prop` per node — index upkeep reads each old value.
    pub fn remove_props(&mut self, key: &str, nodes: Vec<u32>) {
        if nodes.is_empty() {
            return;
        }
        if self.loading || self.index_on_base(key) || self.is_range_indexed(key) {
            for node in nodes {
                self.remove_prop(node, key);
            }
            return;
        }
        self.advance_version(nodes.len());
        let karc = (self.undo.is_some() || self.changes.is_some()).then(|| self.shared_key(key));
        let mut col = self.props.get_mut(key);
        let (undo, changes) = (&mut self.undo, &mut self.changes);
        for node in nodes {
            let i = node as usize;
            if let (Some(log), Some(k)) = (undo.as_mut(), &karc) {
                let prev_present = col.as_ref().is_some_and(|c| c.present_at(i));
                log.push(Undo::RestoreCell {
                    node,
                    key: k.clone(),
                    prev_present,
                    prev_value: match &col {
                        Some(c) if prev_present => c.read(i),
                        _ => Value::Null,
                    },
                });
            }
            let present = col.as_ref().is_some_and(|c| c.present_at(i));
            if let Some(c) = col.as_mut() {
                c.set_absent(i);
            }
            if let (Some(ch), Some(k), true) = (changes.as_mut(), &karc, present) {
                ch.push(Change::NodeProp {
                    node,
                    key: k.clone(),
                });
            }
        }
        self.bump_epoch(key);
    }

    /// Remove `key` from each edge in order — exactly [`remove_edge_prop`] per edge (an undo record of the prior
    /// value, the map entry dropped, the typed overlay's cell cleared, a change record), with the key's map, its
    /// overlay entry and the shared key looked up once, the version advanced by the count and the epoch stamped at
    /// the end (item 2741). A key that is an interval axis takes `remove_edge_prop` per edge (each re-indexes).
    pub fn remove_edge_props(&mut self, key: &str, eids: Vec<u32>) {
        if eids.is_empty() {
            return;
        }
        if self.interval_uses_key(key) {
            for eid in eids {
                self.remove_edge_prop(eid, key);
            }
            return;
        }
        if !self.loading {
            self.advance_version(eids.len());
        }
        let karc = (self.undo.is_some() || self.changes.is_some()).then(|| self.shared_key(key));
        let mut map = self.edge_props.get_mut(key);
        let mut overlay = if self.edge_num_fresh {
            self.edge_num.get_mut(key)
        } else {
            None
        };
        let (undo, changes) = (&mut self.undo, &mut self.changes);
        for eid in eids {
            if let (Some(log), Some(k)) = (undo.as_mut(), &karc) {
                log.push(Undo::RestoreEdgeCell {
                    eid,
                    key: k.clone(),
                    prev: map.as_ref().and_then(|m| m.get(&eid)).cloned(),
                });
            }
            let was_present = map.as_ref().is_some_and(|m| m.contains_key(&eid));
            if let Some(m) = map.as_mut() {
                m.remove(&eid);
            }
            if let Some((_, present)) = overlay.as_mut() {
                if let Some(p) = present.get_mut(eid as usize) {
                    *p = false;
                }
            }
            if let (Some(ch), Some(k), true) = (changes.as_mut(), &karc, was_present) {
                ch.push(Change::EdgeProp {
                    eid,
                    key: k.clone(),
                });
            }
        }
        self.bump_epoch(key);
    }

    /// Add `label` to a node's label set (`SET n:Label`). Idempotent — a no-op if
    /// already present. Transaction-logged so a rollback strips it again; a caller
    /// wanting constraint enforcement runs the deferred checks after.
    pub fn add_label(&mut self, node: u32, label: &str) {
        if self.is_labeled(node, label) {
            self.note_label_unchanged(node);
            return;
        }
        self.touch();
        self.bump_epoch(label);
        self.apply_add_label(node, label);
        if let Some(log) = &mut self.undo {
            log.push(Undo::AddLabel {
                node,
                label: label.to_string(),
            });
        }
        self.record_change(Change::NodeLabel(node));
    }

    /// Remove `label` from a node's label set (`REMOVE n:Label`). Idempotent — a
    /// no-op if the node does not carry it. Transaction-logged.
    pub fn remove_label(&mut self, node: u32, label: &str) {
        if !self.is_labeled(node, label) {
            self.note_label_unchanged(node);
            return;
        }
        self.touch();
        self.bump_epoch(label);
        self.apply_remove_label(node, label);
        if let Some(log) = &mut self.undo {
            log.push(Undo::RemoveLabel {
                node,
                label: label.to_string(),
            });
        }
        self.record_change(Change::NodeLabel(node));
    }

    fn note_label_unchanged(&mut self, node: u32) {
        if self.is_stacked() {
            if let Some(log) = &mut self.undo {
                log.push(Undo::Wrote { node });
            }
        }
    }

    /// Insert `node` into `label`'s bucket (kept sorted for `has_label`'s binary
    /// search). The label→min-label cache is keyed on `node_count` only, so a
    /// membership change under a stable count must invalidate it by hand.
    /// Intern a label name and return its id, appending to the dictionary on first sight.
    fn label_id_of(&mut self, label: &str) -> u32 {
        if let Some(&id) = self.label_id.get(label) {
            return id;
        }

        let id = u32::try_from(self.label_names.len()).unwrap_or(u32::MAX);

        self.label_names.push(label.to_string());
        self.label_id.insert(label.to_string(), id);
        id
    }

    /// Record that `node` carries `label` in the FORWARD map (`by_label` is the caller's job).
    /// Idempotent, so a double-add cannot duplicate an entry — which is what
    /// `labels_of_refs` would otherwise surface as a repeated label.
    fn forward_add_label(&mut self, node: u32, label: &str) {
        let lid = self.label_id_of(label);
        let i = node as usize;

        if i >= self.node_labels.len() {
            self.node_labels.resize(i + 1, Vec::new());
        }

        if !self.node_labels[i].contains(&lid) {
            self.node_labels[i].push(lid);
        }
    }

    /// The forward half of `apply_remove_label`.
    fn forward_remove_label(&mut self, node: u32, label: &str) {
        if let Some(&lid) = self.label_id.get(label) {
            if let Some(ls) = self.node_labels.get_mut(node as usize) {
                if let Some(at) = ls.iter().position(|&x| x == lid) {
                    ls.remove(at);
                }
            }
        }
    }

    fn apply_add_label(&mut self, node: u32, label: &str) {
        let bucket = self.by_label.entry(label.to_string()).or_default();
        if let Err(pos) = bucket.binary_search(&node) {
            bucket.insert(pos, node);
        }
        self.forward_add_label(node, label);
        self.invalidate_min_label();
    }

    fn apply_remove_label(&mut self, node: u32, label: &str) {
        if let Some(bucket) = self.by_label.get_mut(label) {
            if let Ok(pos) = bucket.binary_search(&node) {
                bucket.remove(pos);
            }
        }
        self.forward_remove_label(node, label);
        self.invalidate_min_label();
    }

    fn invalidate_min_label(&self) {
        *self
            .min_label_cache
            .write()
            .expect("min_label_cache poisoned") = None;
    }

    fn apply_remove_prop(&mut self, node: u32, key: &str) {
        // A REMOVE makes the key ABSENT — `set_absent` clears BOTH the value bit and the
        // null bit, so it is distinct from a stored present-null (which `has('k')` sees).
        // Drop the node from the index(es) for its OLD (column) value, if indexed.
        let old = ((self.index_on_base(key) || self.is_range_indexed(key))
            && self.column_value(node, key).is_some())
        .then(|| self.column_value(node, key))
        .flatten();
        if let Some(col) = self.props.get_mut(key) {
            col.set_absent(node as usize);
        }
        if let Some(old) = &old {
            self.reindex_node(key, node, Some(old), None);
            if self.is_range_indexed(key) {
                self.range_remove(key, old, node);
            }
        }
    }

    // --- Edge properties -------------------------------------------------
    //
    // Keyed by the edge's `eid` (shared by its out/in adjacency entries), so a
    // property is one value per edge regardless of direction. Undo-logged like
    // node properties.

    /// Read edge `eid`'s `key` (NULL if absent).
    #[must_use]
    pub fn edge_prop(&self, eid: u32, key: &str) -> Value {
        self.edge_props
            .get(key)
            .and_then(|m| m.get(&eid))
            .cloned()
            .unwrap_or(Value::Null)
    }

    /// The raw per-eid map for one edge-property `key`, if any edge carries it.
    /// Lets a reader resolve the key ONCE and probe many eids against that single
    /// inner map (the exec edge-column fast path), instead of re-hashing `key` per
    /// edge through [`Self::edge_prop`].
    #[must_use]
    pub fn edge_prop_map(&self, key: &str) -> Option<&EdgeMap> {
        self.edge_props.get(key)
    }

    /// The dense numeric READ overlay for edge-property `key` — `(data, present)`
    /// indexed by eid — or `None` when the overlay is stale (an edge write happened),
    /// the key is absent, or the key is not homogeneously numeric. When present,
    /// `data[eid]`/`present[eid]` read the SAME value as [`Self::edge_prop`] with no
    /// hash probe or `Value` unbox. Callers fall back to `edge_prop` on `None`.
    #[must_use]
    pub fn edge_num_column(&self, key: &str) -> Option<(&[f64], &[bool])> {
        if !self.edge_num_fresh {
            return None;
        }
        self.edge_num
            .get(key)
            .map(|(d, p)| (d.as_slice(), p.as_slice()))
    }

    /// Rebuild the numeric edge-property overlay from the boxed `edge_props` source of
    /// truth: one dense `Vec<f64>` + present bitset per HOMOGENEOUSLY-NUMERIC key,
    /// indexed by eid. A key with any non-numeric present value is omitted. Called at
    /// load; a write invalidates it (readers fall back until the next rebuild).
    pub fn rebuild_edge_num(&mut self) {
        let n = self.next_eid as usize;
        self.edge_num.clear();
        for (key, map) in &self.edge_props {
            if map.values().all(|v| matches!(v, Value::Num(_))) {
                let mut data = vec![0.0f64; n];
                let mut present = vec![false; n];
                for (&eid, v) in map {
                    if let Value::Num(x) = v {
                        let i = eid as usize;
                        if i < n {
                            data[i] = *x;
                            present[i] = true;
                        }
                    }
                }
                self.edge_num.insert(key.clone(), (data, present));
            }
        }
        self.edge_num_fresh = true;
    }

    fn invalidate_edge_num(&mut self) {
        self.edge_num_fresh = false;
    }

    /// Keep the numeric edge overlay in step with a `set_edge_prop` (called AFTER the
    /// boxed map is updated). A no-op when the overlay is stale. A Num write updates
    /// or (on a key's first appearance / re-promotion) full-builds that key's dense
    /// arrays from the boxed map; a non-Num write demotes the key (readers fall back
    /// to the boxed path for it). Keeps `edge_num_column` byte-identical to
    /// `edge_prop`.
    fn edge_num_on_set(&mut self, eid: u32, key: &str) {
        if !self.edge_num_fresh {
            return;
        }
        let n = self.next_eid as usize;
        edge_num_step(&mut self.edge_num, self.edge_props.get(key), key, eid, n);
    }

    /// Keep the overlay in step with a `remove_edge_prop` (the key reads NULL again).
    fn edge_num_on_remove(&mut self, eid: u32, key: &str) {
        if !self.edge_num_fresh {
            return;
        }
        if let Some((_, present)) = self.edge_num.get_mut(key) {
            if let Some(p) = present.get_mut(eid as usize) {
                *p = false;
            }
        }
    }

    /// Whether edge `eid` carries a present value for `key`.
    #[must_use]
    pub fn has_edge_prop(&self, eid: u32, key: &str) -> bool {
        self.edge_props
            .get(key)
            .is_some_and(|m| m.contains_key(&eid))
    }

    /// The undo record restoring edge `eid`'s `key` cell, or `None` outside a transaction; its key shared (item 2739).
    fn restore_edge_cell(&mut self, eid: u32, key: &str) -> Option<Undo> {
        self.undo.as_ref()?;
        let key_arc = self.shared_key(key);
        Some(Undo::RestoreEdgeCell {
            eid,
            key: key_arc,
            prev: self.edge_props.get(key).and_then(|m| m.get(&eid)).cloned(),
        })
    }

    /// Record an edge-property change (only while a transaction is open), its key shared (item 2739).
    fn record_edge_prop(&mut self, eid: u32, key: &str) {
        if self.changes.is_some() {
            let key = self.shared_key(key);
            if let Some(ch) = &mut self.changes {
                ch.push(Change::EdgeProp { eid, key });
            }
        }
    }

    /// Set `key` on each `(eid, value)` in order — exactly [`set_edge_prop`] per write (an undo record of the
    /// prior value, the map write, the typed overlay's step, a change record), with the key's map and the shared
    /// key looked up once (item 2739). A key that is an interval axis takes `set_edge_prop` per write, since each
    /// write re-indexes its source node.
    pub fn set_edge_props(&mut self, key: &str, writes: Vec<(u32, Value)>) {
        if writes.is_empty() {
            return;
        }
        if self.interval_uses_key(key) {
            for (eid, value) in writes {
                self.set_edge_prop(eid, key, value);
            }
            return;
        }
        // One `touch` per write, as `set_edge_prop` does (deferred in bulk-load mode), and the epoch once (item 2740).
        if !self.loading {
            self.advance_version(writes.len());
        }
        self.bump_epoch(key);
        let karc = (self.undo.is_some() || self.changes.is_some()).then(|| self.shared_key(key));
        if !self.edge_props.contains_key(key) {
            self.edge_props.insert(key.to_string(), EdgeMap::default());
        }
        let n = self.next_eid as usize;
        let fresh = self.edge_num_fresh;
        let map = self
            .edge_props
            .get_mut(key)
            .expect("present or just inserted");
        let (undo, changes, edge_num) = (&mut self.undo, &mut self.changes, &mut self.edge_num);
        for (eid, value) in writes {
            if let (Some(log), Some(k)) = (undo.as_mut(), &karc) {
                log.push(Undo::RestoreEdgeCell {
                    eid,
                    key: k.clone(),
                    prev: map.get(&eid).cloned(),
                });
            }
            let unchanged = changes.is_some()
                && map
                    .get(&eid)
                    .is_some_and(|old| Self::same_stored(old, &value));
            map.insert(eid, value);
            if fresh {
                edge_num_step(edge_num, Some(map), key, eid, n);
            }
            if let (Some(ch), Some(k), false) = (changes.as_mut(), &karc, unchanged) {
                ch.push(Change::EdgeProp {
                    eid,
                    key: k.clone(),
                });
            }
        }
    }

    /// Set edge `eid`'s `key` to `value`.
    pub fn set_edge_prop(&mut self, eid: u32, key: &str, value: Value) {
        // Version and epoch, as `remove_edge_prop` always did: without them an edge SET left a `deps: null` live
        // query AND one declaring the key serving the old rows (item 2740).
        self.touch();
        self.bump_epoch(key);
        let unchanged = self.changes.is_some()
            && self
                .edge_props
                .get(key)
                .and_then(|m| m.get(&eid))
                .is_some_and(|old| Self::same_stored(old, &value));
        let rec = self.restore_edge_cell(eid, key);
        // Same as `apply_set_prop`: look the key up before paying to own it (item 331).
        if let Some(m) = self.edge_props.get_mut(key) {
            m.insert(eid, value);
        } else {
            self.edge_props
                .entry(key.to_string())
                .or_default()
                .insert(eid, value);
        }
        self.edge_num_on_set(eid, key); // keep the typed read overlay in step
        if let (Some(rec), Some(log)) = (rec, self.undo.as_mut()) {
            log.push(rec);
        }
        // An interval-axis change moves an edge's interval. The index is out-edge /
        // source-partitioned (`by_lo[node]` holds NODE's out-edges), so ONLY the edge's
        // source node's buckets change — reindex just that node (O(source degree))
        // instead of rebuilding the whole index (O(V+E)). `edge_endpoints` gives the
        // source in O(1), so the write cost tracks the edge's fan-out, not the graph
        // size — matching `add_edge`, which already reindexes incrementally. (A hot
        // bitemporal workload updating edge validity intervals no longer repacks the
        // entire interval index on every write.)
        if self.interval_uses_key(key) {
            if let Some((from, _)) = self.edge_endpoints(eid) {
                self.reindex_node_interval(from);
            }
        }
        if !unchanged {
            self.record_edge_prop(eid, key);
        }
    }

    // --- Property indexes ------------------------------------------------
    //
    // A hash index on a node property `key`, mapping a value's grouping bytes to
    // the node ids carrying it. Built from current data on create and maintained
    // by the mutation primitives (so rollback, which replays them, stays
    // consistent). Index equality is grouping (group_key) — the seek layer maps
    // that to predicate `=` (NaN/null match nothing) so results match a scan.

    /// Create a hash index on a node property PATH (idempotent). `key` is a plain
    /// property (`age`) or a dotted record-field path (`meta.city`). Builds from
    /// the current live nodes that carry the base property, keying on the resolved
    /// (descended) value.
    pub fn create_index(&mut self, key: &str) {
        let path: Vec<String> = key.split('.').map(String::from).collect();
        if self.indexes.iter().any(|i| i.path == path) {
            return;
        }
        let sub = &path[1..];
        let mut map: HashMap<Vec<u8>, Vec<u32>> = HashMap::new();
        if let Some(col) = self.props.get(&path[0]) {
            for (id, &dead) in self.deleted.iter().enumerate().take(self.node_count) {
                if !dead && col.present_at(id) {
                    let v = resolve_path(&col.read(id), sub);
                    // A NULL IS NOT SEEK-INDEXED, and this build path was the one place that did
                    // not know it (audit item 368). `apply_set_prop` states the policy in its own
                    // comment — "A NULL is never seek-indexed (`WHERE k = null` matches nothing),
                    // so it is excluded from both indexes" — and `create_range_index`, the twin
                    // builder twenty lines down, already skips nulls. Only the HASH builder
                    // indexed them.
                    //
                    // The effect was that an index's contents depended on WRITE ORDER relative to
                    // its creation: a null present at build time got a bucket, a null written
                    // afterwards did not. No seek could observe it — `index_seek_ids` returns
                    // empty for a null value before consulting the index at all — but any reader
                    // of the buckets themselves could, and `index_distinct_count` (item 367) is
                    // the first one. It over-reported by one per null-holding value.
                    if v.is_null() {
                        continue;
                    }

                    map.entry(crate::value::group_key(&v))
                        .or_default()
                        .push(id as u32);
                }
            }
        }
        self.indexes.push(Index { path, map });
        self.refresh_index_key_sets();
    }

    /// Drop the vertex index(es) on `key` — the hash index on that exact path
    /// AND/OR the range index on that key. Idempotent: a no-op (still `Ok`) if no
    /// such index exists. REFUSED if `key` backs a unique constraint — drop the
    /// constraint first (mirrors the TS engine, which keeps a unique constraint's
    /// backing index an invariant).
    pub fn drop_vertex_index(&mut self, key: &str) -> Result<(), String> {
        if key == "id" && self.is_stacked() {
            return Err("E_INVALID_GRAPH_OP: a stacked graph keeps its index on `id`".to_string());
        }
        if self
            .unique
            .iter()
            .any(|(_, keys)| keys.iter().any(|k| k == key))
        {
            return Err(
                "E_INVALID_GRAPH_OP: cannot drop the vertex index; it backs a unique constraint — \
                 drop the constraint first"
                    .to_string(),
            );
        }
        let path: Vec<String> = key.split('.').map(String::from).collect();
        self.indexes.retain(|i| i.path != path);
        self.ranges.retain(|r| r.key != key);
        self.refresh_index_key_sets();
        Ok(())
    }

    /// Drop the edge interval index if `key` is one of its `[lo, hi]` keys.
    /// Idempotent (a no-op otherwise). REFUSED if `key` backs an edge unique
    /// constraint (mirrors the TS engine).
    pub fn drop_edge_index(&mut self, key: &str) -> Result<(), String> {
        if self
            .e_unique
            .iter()
            .any(|(_, keys)| keys.iter().any(|k| k == key))
        {
            return Err(
                "E_INVALID_GRAPH_OP: cannot drop the edge index; it backs a unique constraint — \
                 drop the constraint first"
                    .to_string(),
            );
        }
        if let Some(iv) = &self.interval {
            if iv.lo_key == key || iv.hi_key == key {
                self.interval = None;
            }
        }
        Ok(())
    }

    /// Whether any hash index is driven by the base property `base` (so a write to
    /// it must maintain that index).
    #[must_use]
    fn index_on_base(&self, base: &str) -> bool {
        // BELOW THE THRESHOLD THE SCAN WINS, measured rather than assumed. The set is a flat ~4 ns
        // hash of a `String` key; the scan is ~0.32 ns per index. A first version used the set
        // unconditionally and was 18% WORSE at one index and 14% at four — the common case — for a
        // win only a 64-index store sees. Same shape as `TARGETED_MAX` in `delete_nodes`: a guard
        // that pays for itself only past a size, so it is gated on that size.
        let hit = if self.indexes.len() <= INDEX_SET_MIN {
            self.indexes.iter().any(|i| i.base() == base)
        } else {
            self.index_bases.contains(base)
        };

        debug_assert_eq!(
            hit,
            self.indexes.iter().any(|i| i.base() == base),
            "index_bases is stale for {base:?} — a site that mutates `indexes` is missing its \
             refresh_index_key_sets() call"
        );
        hit
    }

    /// Whether a HASH index exists on the exact (possibly dotted) property path
    /// `key` — what an `IndexSeek` on that key would actually use. The planner reads
    /// this to seed a real index rather than a scan-fallback `IndexSeek`.
    #[must_use]
    pub fn has_hash_index(&self, key: &str) -> bool {
        self.indexes
            .iter()
            .any(|i| i.path.iter().map(String::as_str).eq(key.split('.')))
    }

    /// Whether a RANGE index exists on property `key` — what a `RangeSeek` on that
    /// key would actually use.
    #[must_use]
    pub fn has_range_index(&self, key: &str) -> bool {
        self.is_range_indexed(key)
    }

    /// Candidate node ids (ANY label) whose property PATH `key` groups equal to
    /// `value`, or `None` if no index exists on that path. Deleted ids filtered.
    #[must_use]
    pub fn index_lookup(&self, key: &str, value: &Value) -> Option<Vec<u32>> {
        let path: Vec<String> = key.split('.').map(String::from).collect();
        let idx = self.indexes.iter().find(|i| i.path == path)?;
        let gk = crate::value::group_key(value);
        Some(
            idx.map
                .get(&gk)
                .map(|ids| {
                    ids.iter()
                        .copied()
                        .filter(|&id| !self.deleted[id as usize])
                        .collect()
                })
                .unwrap_or_default(),
        )
    }

    /// How many DISTINCT values of the (possibly dotted) property path `key` the hash index on
    /// it holds, or `None` if there is no such index.
    ///
    /// Exact, which is the whole point and what item 367 had to fix: the map's key count is the
    /// distinct-value count only if an emptied bucket drops its KEY, and before 367 it did not —
    /// a value whose every holder had been deleted still occupied an entry. `index_drop_node` now
    /// removes the entry, so this is `count(DISTINCT key)` over the live nodes carrying it, in
    /// O(1) against a scan of every row.
    ///
    /// It counts the PRESENT, NON-NULL values: a node without the property is in no bucket, and a
    /// NULL is not seek-indexed either (`WHERE k = null` matches nothing), so neither counts.
    ///
    /// **Item 367 asserted the opposite here** — that a stored NULL "counts as a distinct value" —
    /// and recorded it as a precondition a caller would have to subtract. That was wrong about the
    /// policy and, at the time, accidentally right about the behaviour: `apply_set_prop` excluded
    /// nulls but `create_index` did not, so the count over-reported for a null that was present
    /// when the index was built. Item 368 fixed the builder; the exclusion is now uniform, and
    /// `a_null_is_not_a_distinct_indexed_value` is what holds it.
    #[must_use]
    pub fn index_distinct_count(&self, key: &str) -> Option<usize> {
        self.indexes
            .iter()
            .find(|i| i.path.iter().map(String::as_str).eq(key.split('.')))
            .map(|i| i.map.len())
    }

    /// The size of the hash-index bucket for `key = value` — an EXACT selectivity
    /// for an `=` seek, O(1) (the bucket `Vec`'s length; it may count a few
    /// tombstoned ids, which is fine for an estimate). `None` if no index on `key`.
    #[must_use]
    pub fn index_bucket_len(&self, key: &str, value: &Value) -> Option<usize> {
        let path: Vec<String> = key.split('.').map(String::from).collect();
        if let Some(idx) = self.indexes.iter().find(|i| i.path == path) {
            let gk = crate::value::group_key(value);
            return Some(idx.map.get(&gk).map_or(0, Vec::len));
        }
        // No hash index, but a RANGE index prices a point probe just as well: its bucket for
        // one key IS the equality bucket (item 402's `Eq` arm in `range_lookup`). Without this
        // the planner could not PRICE a seek it is now able to EXECUTE, so a multi-value seed
        // over a range-indexed key stayed a scan (item 404).
        let ix = self.ranges.iter().find(|i| i.key == key)?;
        Some(ix.map.get(&OrdVal(value.clone())).map_or(0, Vec::len))
    }

    /// Total edges ever created (O(1), monotonic). Used as
    /// `avg_degree = edge_count / node_count` for a fan-out estimate; a few deleted
    /// edges lingering only nudge the estimate, which never affects correctness.
    #[must_use]
    pub fn edge_count(&self) -> usize {
        self.next_eid as usize
    }

    /// The EXACT number of distinct present values in a low-cardinality
    /// (dict-encoded) column — the group count for a grouping key, `dict.len()`,
    /// O(1). `None` for an absent or non-dict column (a high-cardinality string /
    /// numeric column has no cheap exact distinct count — that is where estimation,
    /// not counting, is unavoidable).
    #[must_use]
    pub fn distinct_count(&self, key: &str) -> Option<usize> {
        match self.column(key)? {
            Column::Dict { dict, .. } => Some(dict.len()),
            _ => None,
        }
    }

    /// Update every hash index whose BASE is `base` for a node whose base value
    /// changed from `old` to `new` (`None` = absent on that side).
    fn reindex_node(&mut self, base: &str, node: u32, old: Option<&Value>, new: Option<&Value>) {
        let matching: Vec<usize> = self
            .indexes
            .iter()
            .enumerate()
            .filter(|(_, i)| i.base() == base)
            .map(|(j, _)| j)
            .collect();
        for j in matching {
            let sub = self.indexes[j].path[1..].to_vec();
            if let Some(old) = old {
                let og = crate::value::group_key(&resolve_path(old, &sub));
                if let Some(bucket) = self.indexes[j].map.get_mut(&og) {
                    // One node holds ONE value per key, so it has at most one entry in one
                    // value's bucket: `position` + `remove` is the same removal as `retain` with
                    // the scan stopped at the match and the tail moved by one `ptr::copy`
                    // (item 716, the same route item 715 took for the adjacency mirror). Order is
                    // preserved, because a seek yields bucket members in order and that becomes
                    // ROW order.
                    // PRICED AND OPEN, NOT BUILT (item 716): `swap_remove` here is O(1) instead of
                    // O(bucket) and would remove the whole remaining cost of this path. It
                    // SURVIVED mutation against both the full Rust suite and all seven
                    // byte-identity fuzzers, so nothing currently pins bucket order — unlike the
                    // adjacency at item 715, where the same mutant was CAUGHT because the CSR is
                    // built from `out_adj`. Two silent oracles may mean unobservable or may mean
                    // untested, and bucket order drives which row a SEEK emits FIRST, so whether
                    // that is contractually free is a decision about the row-order contract
                    // rather than a tuning call. Not taken here.
                    if let Some(at) = bucket.iter().position(|&x| x == node) {
                        bucket.remove(at);
                    }
                    // Drop the emptied KEY, the same as `index_drop_node` (item 368). Item 367
                    // added that pruning to the DELETE path and missed this one — the SET path —
                    // which is the twin asymmetry this repo keeps finding (items 333, 335, 349,
                    // 360) and this time it was one item old. A node whose indexed value CHANGES
                    // leaves its old value behind with an empty bucket exactly as a deleted one
                    // did, so the distinct count over-reported after an update as well as after a
                    // delete.
                    if bucket.is_empty() {
                        self.indexes[j].map.remove(&og);
                    }
                }
            }
            if let Some(new) = new {
                let ng = crate::value::group_key(&resolve_path(new, &sub));
                self.indexes[j].map.entry(ng).or_default().push(node);
            }
        }
    }

    /// Remove node `id`'s entries from every index (used by delete/pop).
    fn index_drop_node(&mut self, id: u32) {
        // For each hash index whose base the node carries, the group key of the
        // node's resolved (descended) value — then drop it from that index.
        let removals: Vec<(usize, Vec<u8>)> = self
            .indexes
            .iter()
            .enumerate()
            .filter(|(_, ix)| self.has_prop(id, ix.base()))
            .map(|(j, ix)| {
                let v = resolve_path(&self.prop(id, ix.base()), &ix.path[1..]);
                (j, crate::value::group_key(&v))
            })
            .collect();
        for (j, gk) in removals {
            if let Some(bucket) = self.indexes[j].map.get_mut(&gk) {
                // See `apply_set_prop`'s note: one entry per node per value (item 716).
                if let Some(at) = bucket.iter().position(|&x| x == id) {
                    bucket.remove(at);
                }
                // DROP THE EMPTY ENTRY, not just the id (audit item 367). The `retain` above
                // already pruned the id, so a bucket never holds a deleted node — but the KEY
                // survived with an empty `Vec`, which made `map.len()` count values that no live
                // node carries any more. That is why the distinct-value count this map obviously
                // holds was not usable as an answer: it was an over-estimate, and an
                // over-estimate is a WRONG count rather than a slow one.
                //
                // The cost is one `is_empty()` per (index, deleted node) pair and an occasional
                // `remove` — measured on `delete:width` and `bench:usage`'s delete rows before
                // this was taken, since making every DELETE pay to make a cardinality query cheap
                // is the wrong trade if the delete cost is real.
                if bucket.is_empty() {
                    self.indexes[j].map.remove(&gk);
                }
            }
        }
        // Range indexes hold non-null values only.
        let range_removals: Vec<(String, Value)> = self
            .ranges
            .iter()
            .filter(|ix| self.has_prop(id, &ix.key))
            .filter_map(|ix| {
                let v = self.prop(id, &ix.key);
                (!v.is_null()).then(|| (ix.key.clone(), v))
            })
            .collect();
        for (k, v) in range_removals {
            self.range_remove(&k, &v, id);
        }
    }

    /// Create a range index on node property `key` (idempotent). Built from the
    /// current live nodes carrying a NON-NULL value for it.
    pub fn create_range_index(&mut self, key: &str) {
        if self.ranges.iter().any(|i| i.key == key) {
            return;
        }
        let mut map: BTreeMap<OrdVal, Vec<u32>> = BTreeMap::new();
        if let Some(col) = self.props.get(key) {
            for (id, &dead) in self.deleted.iter().enumerate().take(self.node_count) {
                if !dead && col.present_at(id) {
                    let v = col.read(id);
                    if !v.is_null() {
                        map.entry(OrdVal(v)).or_default().push(id as u32);
                    }
                }
            }
        }
        self.ranges.push(RangeIndex {
            key: key.to_string(),
            map,
        });
        self.refresh_index_key_sets();
    }

    #[must_use]
    fn is_range_indexed(&self, key: &str) -> bool {
        let hit = if self.ranges.len() <= INDEX_SET_MIN {
            self.ranges.iter().any(|i| i.key == key)
        } else {
            self.range_keys.contains(key)
        };

        debug_assert_eq!(
            hit,
            self.ranges.iter().any(|i| i.key == key),
            "range_keys is stale for {key:?} — a site that mutates `ranges` is missing its \
             refresh_index_key_sets() call"
        );
        hit
    }

    /// Rebuild the derived key sets from `indexes` and `ranges`.
    ///
    /// Called from every site that mutates either vector. A full rebuild rather than an
    /// incremental update because creating or dropping an index is RARE and off the hot path,
    /// while an incremental update would have to be correct at five call sites instead of one.
    fn refresh_index_key_sets(&mut self) {
        self.index_bases = self.indexes.iter().map(|i| i.base().to_string()).collect();
        self.range_keys = self.ranges.iter().map(|i| i.key.clone()).collect();
    }

    fn range_add(&mut self, key: &str, value: &Value, node: u32) {
        if value.is_null() {
            return;
        }
        if let Some(ix) = self.ranges.iter_mut().find(|i| i.key == key) {
            ix.map.entry(OrdVal(value.clone())).or_default().push(node);
        }
    }

    fn range_remove(&mut self, key: &str, value: &Value, node: u32) {
        if value.is_null() {
            return;
        }
        if let Some(ix) = self.ranges.iter_mut().find(|i| i.key == key) {
            if let Some(bucket) = ix.map.get_mut(&OrdVal(value.clone())) {
                // The RANGE twin of the two above (item 716).
                if let Some(at) = bucket.iter().position(|&x| x == node) {
                    bucket.remove(at);
                }
                // Drop the emptied KEY — the RANGE twin of items 367 and 368, and the third
                // instance of this bug in three items. Unlike the hash index, both write paths
                // (delete via `index_drop_node`, set via `apply_set_prop`) route through here, so
                // one guard covers both.
                //
                // It matters MORE here than it did for the hash index. A stale hash key only
                // inflated a distinct COUNT; a stale range key is an ORDERED position, so the
                // map's first and last keys stop being the live minimum and maximum. `range_lookup`
                // is safe either way (an empty bucket contributes no ids and deleted ids are
                // filtered), but any reader of the KEYS is not — and `min`/`max` answered from this
                // index is exactly that reader.
                if bucket.is_empty() {
                    ix.map.remove(&OrdVal(value.clone()));
                }
            }
        }
    }

    /// The live MINIMUM and MAXIMUM of range-indexed property `key`, or `None` if there is no
    /// range index on it (or it holds no values).
    ///
    /// O(log n) from the `BTreeMap`'s first and last keys, against the O(live nodes) column scan
    /// `try_scan_num_agg` does — the range twin of [`index_distinct_count`]'s relationship to
    /// `try_scan_distinct_count`.
    ///
    /// Exact only because `range_remove` drops an emptied bucket's KEY (item 370): a stale key is
    /// an ordered position, so without that the first and last keys stop being the live extremes
    /// and this would be WRONG rather than slow. NULLs never enter a range index (`range_add`
    /// returns early on one), which is what `min`/`max` want — ISO/SQL both ignore nulls.
    ///
    /// Returns the VALUES, not ids: a caller wanting the holders should seek.
    #[must_use]
    pub fn range_min_max(&self, key: &str) -> Option<(Value, Value)> {
        let ix = self.ranges.iter().find(|i| i.key == key)?;
        let (lo, _) = ix.map.first_key_value()?;
        let (hi, _) = ix.map.last_key_value()?;

        Some((lo.0.clone(), hi.0.clone()))
    }

    /// Candidate node ids (ANY label) whose `key` satisfies `prop <op> value`
    /// under `cmp_total`, or `None` if no range index exists on `key`. `op` is one
    /// of `Lt`/`Le`/`Gt`/`Ge`. A null `value` matches nothing. Deleted filtered.
    #[must_use]
    pub fn range_lookup(
        &self,
        key: &str,
        op: crate::ir::CompareOp,
        value: &Value,
        upper: Option<(crate::ir::CompareOp, &Value)>,
    ) -> Option<Vec<u32>> {
        use crate::ir::CompareOp::{Eq, Ge, Gt, Le, Lt};
        use std::ops::Bound::{Excluded, Included, Unbounded};
        let ix = self.ranges.iter().find(|i| i.key == key)?;
        if value.is_null() {
            return Some(Vec::new());
        }
        let k = OrdVal(value.clone());
        // An UPPER bound closes the range into an interval (item 1026). It replaces the
        // `Unbounded` end a single-bound form leaves open, so the map walks only the interval
        // instead of a whole tail — which is the point: each bound alone can be half the index
        // while their intersection is a handful of keys (items 1024/1025).
        let close = |other: std::ops::Bound<OrdVal>| -> std::ops::Bound<OrdVal> {
            match upper {
                Some((Lt | Gt, v)) => Excluded(OrdVal(v.clone())),
                Some((Le | Ge, v)) => Included(OrdVal(v.clone())),
                _ => other,
            }
        };
        // AN EMPTY OR INVERTED INTERVAL MUST NOT REACH `range`, which PANICS when the start bound
        // exceeds the end (`k >= 10 AND k < 5`, and also `k >= 5 AND k < 5`, whose bounds are
        // Included(5)..Excluded(5)). The rewrite fuzzer found this on its first run after the
        // interval seed landed — generated plans reach `range_lookup` directly, so a planner that
        // only ever emits sane pairs is not the guarantee this needs.
        if let Some((_, uv)) = upper {
            let lo_hi = match op {
                Gt | Ge => Some((value, uv)),
                Lt | Le => Some((uv, value)),
                _ => None,
            };

            if let Some((lo, hi)) = lo_hi {
                let ord = OrdVal(lo.clone()).cmp(&OrdVal(hi.clone()));

                // Equal endpoints are empty unless BOTH are inclusive.
                let both_inclusive = matches!(op, Ge | Le) && matches!(upper, Some((Ge | Le, _)));

                if ord == std::cmp::Ordering::Greater
                    || (ord == std::cmp::Ordering::Equal && !both_inclusive)
                {
                    return Some(Vec::new());
                }
            }
        }
        let bounds: (std::ops::Bound<OrdVal>, std::ops::Bound<OrdVal>) = match op {
            Gt => (Excluded(k), close(Unbounded)),
            Ge => (Included(k), close(Unbounded)),
            Lt => (close(Unbounded), Excluded(k)),
            Le => (close(Unbounded), Included(k)),
            // A POINT PROBE is a degenerate range, and the map's key order already agrees
            // with equality on the domain that reaches here: `cmp_num_total` ties -0.0 with
            // 0.0 exactly as `equals` does, cross-type values differ by rank so they never
            // collide, and null/NaN are refused before the lookup. Without this arm a key
            // holding ONLY a range index fell to a typed column scan for `k = v` (audit 402).
            Eq => (Included(k.clone()), Included(k)),
            _ => return Some(Vec::new()), // not a seekable op (`Ne`)
        };
        Some(
            ix.map
                .range(bounds)
                .flat_map(|(_, ids)| ids.iter().copied())
                .filter(|&id| !self.deleted[id as usize])
                .collect(),
        )
    }

    /// How many ids a range seek on `key <op> value` would return, giving up (as
    /// `None`) once the count passes `cap`.
    ///
    /// The cap is what makes this safe to call while PLANNING. An exact count walks
    /// the BTree entries in range, which is O(distinct values in range) — fine for a
    /// selective bound, O(the whole index) for one that matches everything, and the
    /// unselective case is precisely the one a planner asks about. Aborting early
    /// bounds the work to the cap, the same early-abort probe `dict_encode` uses to
    /// decide cardinality without counting it.
    ///
    /// `None` therefore means "no index, or more than `cap`" — both of which a caller
    /// should read as "not selective enough to be worth it". Deleted ids are counted,
    /// so the result is an upper bound.
    /// The capped count for an INTERVAL — two bounds on one key (item 1026).
    ///
    /// Not expressible as two `range_count_capped` calls: each bound alone can cover half the
    /// index while their intersection is a handful of keys, which is exactly why the planner
    /// declined these (items 1024/1025). Delegates the walk to `range_count_capped` by handing it
    /// the lower bound and stopping at the upper, so the NaN rule and the cap semantics are
    /// defined in one place.
    #[must_use]
    pub fn range_count_in_capped(
        &self,
        key: &str,
        lo: (crate::ir::CompareOp, &Value),
        hi: (crate::ir::CompareOp, &Value),
        cap: usize,
    ) -> Option<usize> {
        use crate::ir::CompareOp::{Ge, Gt, Le, Lt};
        use std::ops::Bound::{Excluded, Included};
        let ix = self.ranges.iter().find(|i| i.key == key)?;
        if lo.1.is_null() || hi.1.is_null() {
            return Some(0);
        }
        let lob = match lo.0 {
            Gt => Excluded(OrdVal(lo.1.clone())),
            Ge => Included(OrdVal(lo.1.clone())),
            _ => return None,
        };
        let hib = match hi.0 {
            Lt => Excluded(OrdVal(hi.1.clone())),
            Le => Included(OrdVal(hi.1.clone())),
            _ => return None,
        };
        // Same panic guard as `range_lookup`: an inverted or empty interval must not reach `range`.
        let ord = OrdVal(lo.1.clone()).cmp(&OrdVal(hi.1.clone()));
        let both_inclusive = matches!(lo.0, Ge) && matches!(hi.0, Le);

        if ord == std::cmp::Ordering::Greater
            || (ord == std::cmp::Ordering::Equal && !both_inclusive)
        {
            return Some(0);
        }
        let mut n = 0usize;

        for (k, ids) in ix.map.range((lob, hib)) {
            // Same NaN rule as `range_count_capped`, and for the same reason: the index orders by
            // the TOTAL order where NaN sorts above every number, while the filter this estimate
            // stands in for drops every NaN comparison.
            if matches!(&k.0, Value::Num(x) if x.is_nan()) {
                continue;
            }

            n += ids.len();

            if n > cap {
                return Some(n);
            }
        }

        Some(n)
    }

    #[must_use]
    pub fn range_count_capped(
        &self,
        key: &str,
        op: crate::ir::CompareOp,
        value: &Value,
        cap: usize,
    ) -> Option<usize> {
        use crate::ir::CompareOp::{Ge, Gt, Le, Lt};
        use std::ops::Bound::{Excluded, Included, Unbounded};
        let ix = self.ranges.iter().find(|i| i.key == key)?;
        if value.is_null() {
            return Some(0);
        }
        let k = OrdVal(value.clone());
        let bounds: (std::ops::Bound<OrdVal>, std::ops::Bound<OrdVal>) = match op {
            Gt => (Excluded(k), Unbounded),
            Ge => (Included(k), Unbounded),
            Lt => (Unbounded, Excluded(k)),
            Le => (Unbounded, Included(k)),
            _ => return Some(0), // not a range op
        };
        let mut n = 0usize;
        for (k, ids) in ix.map.range(bounds) {
            // SKIP NaN. The index is ordered by the TOTAL order, where NaN sorts above every
            // number, so an upward-unbounded range (`> 5`, `>= 5`) sweeps every NaN entry into
            // the count — while the filter this estimate stands in for uses IEEE semantics,
            // under which every comparison against NaN is FALSE and those rows are dropped. The
            // seek itself already excludes them, so counting them only made the ESTIMATE
            // disagree with both: on a fixture where 1/11 of a column is NaN the true keep was
            // 1051/8182 = 12.9%, under the 15.4% crossover, but the inflated count crossed the
            // cap and the planner declined a seek it should have taken.
            if matches!(&k.0, Value::Num(x) if x.is_nan()) {
                continue;
            }
            n += ids.len();
            if n > cap {
                return None;
            }
        }
        Some(n)
    }

    /// Two-sided range seek: the ids whose `key` falls in the interval bounded by
    /// `lo` below and `hi` above. Seeds the exact intersection of two bounds on the
    /// same key (`k >= a AND k < b`) in one BTree walk. A contradictory or empty
    /// interval (`a > b`, or a null endpoint — nulls are not range-comparable)
    /// returns an empty set rather than panicking in `BTreeMap::range`.
    pub fn range_between(
        &self,
        key: &str,
        lo: std::ops::Bound<&Value>,
        hi: std::ops::Bound<&Value>,
    ) -> Option<Vec<u32>> {
        use std::ops::Bound::{Excluded, Included, Unbounded};
        let ix = self.ranges.iter().find(|i| i.key == key)?;
        let null_end =
            |b: std::ops::Bound<&Value>| matches!(b, Included(v) | Excluded(v) if v.is_null());
        if null_end(lo) || null_end(hi) {
            return Some(Vec::new());
        }
        let conv = |b: std::ops::Bound<&Value>| match b {
            Included(v) => Included(OrdVal(v.clone())),
            Excluded(v) => Excluded(OrdVal(v.clone())),
            Unbounded => Unbounded,
        };
        let lb = conv(lo);
        let ub = conv(hi);
        // Empty-interval guard: BTreeMap::range panics when start > end, or when
        // start == end with either side excluded.
        let empty = match (&lb, &ub) {
            (Included(a), Included(b)) => a > b,
            (Included(a), Excluded(b))
            | (Excluded(a), Included(b))
            | (Excluded(a), Excluded(b)) => a >= b,
            _ => false,
        };
        if empty {
            return Some(Vec::new());
        }
        Some(
            ix.map
                .range((lb, ub))
                .flat_map(|(_, ids)| ids.iter().copied())
                .filter(|&id| !self.deleted[id as usize])
                .collect(),
        )
    }

    /// Remove edge `eid`'s `key` (reads NULL again).
    pub fn remove_edge_prop(&mut self, eid: u32, key: &str) {
        self.touch();
        self.bump_epoch(key);
        // Removing an absent key is a no-op: no change record (owner ruling 2026-12-09, item 3695).
        let present = self.changes.is_some() && self.has_edge_prop(eid, key);
        let rec = self.restore_edge_cell(eid, key);
        if let Some(m) = self.edge_props.get_mut(key) {
            m.remove(&eid);
        }
        self.edge_num_on_remove(eid, key); // keep the typed read overlay in step
        if let (Some(rec), Some(log)) = (rec, self.undo.as_mut()) {
            log.push(rec);
        }
        // Removing an interval axis takes the edge OUT of the index, which is exactly as
        // local as `set_edge_prop`'s move: the index is out-edge / source-partitioned, so
        // only the edge's source node's buckets change. That fix landed on `set_edge_prop`
        // and missed its twin here, which rebuilt the WHOLE index (O(V+E)) per removal —
        // 4.8 ms at 200,000 nodes for an edge whose source had out-degree 4 (item 678).
        if self.interval_uses_key(key) {
            // No endpoints means the edge is already gone, and its buckets went with
            // it — same reasoning as `set_edge_prop`, which also just skips.
            if let Some((from, _)) = self.edge_endpoints(eid) {
                self.reindex_node_interval(from);
            }
        }
        if present {
            self.record_edge_prop(eid, key);
        }
    }

    /// Delete the edge identified by `eid` between endpoints `u` and `v`. The eid
    /// is unique and shared by the edge's out/in entries; removing it from both
    /// endpoints' out AND in lists deletes the edge regardless of which endpoint
    /// was its source (so it is safe to call with the endpoints in either order,
    /// e.g. from a hop matched via incoming adjacency). A no-op if already gone.
    pub fn delete_edge(&mut self, u: u32, v: u32, eid: u32) {
        self.delete_edge_inner(u, v, eid, false);
        self.maybe_sweep_dead_edge_cells();
    }

    /// [`delete_edge`](Self::delete_edge) without the sweep, which is also the inverse of a logged
    /// `add_edge` (`replay`): a sweep in the middle of a rollback would drop cells a later record
    /// restores, and a push there would break the list's push/pop pairing (see `edge_dead`). The
    /// replayed delete has nothing to reclaim: its cells were set in the same transaction, and
    /// their own records, replayed first, removed them.
    fn delete_edge_inner(&mut self, u: u32, v: u32, eid: u32, replay: bool) {
        self.touch();
        if let Some(t) = self.edge_type_name(eid) {
            self.bump_epoch(&t);
        }
        self.invalidate_csr();
        self.invalidate_edge_num();
        let logging = self.undo.is_some();
        let mut removed: Vec<(u32, bool, Adj)> = Vec::new();
        // Captured off the adjacency entry as it is dropped, so the type-index update below
        // needs no second scan and no `edge_etype` lookup. `None` means the eid was not
        // present at either endpoint, i.e. this call was the documented no-op.
        let mut dropped_etype: Option<u32> = None;
        for node in [u, v] {
            if let Some(adj) = self.out_adj.get_mut(node as usize) {
                // ONE scan, stopped at the match (item 717). This was two full passes over the
                // node's adjacency when logging — a `filter` to capture the undo entry and then a
                // `retain` to drop it — and both ran to the end of a hub's 50,000 entries for an
                // eid that occurs once. `position` finds it, the entry is read before removal, and
                // `remove` moves the tail with one `ptr::copy`, which preserves order for the
                // reason item 671 gives (the CSR and the per-type partitions are built in
                // `out_adj` order, and item 715's mutation proved a test pins it).
                if let Some(at) = adj.iter().position(|a| a.eid == eid) {
                    let entry = adj[at];

                    dropped_etype = Some(entry.etype);

                    if logging {
                        removed.push((node, true, entry));
                    }

                    adj.remove(at);
                }
            }
            if let Some(adj) = self.in_adj.get_mut(node as usize) {
                // ONE scan, stopped at the match (item 717). This was two full passes over the
                // node's adjacency when logging — a `filter` to capture the undo entry and then a
                // `retain` to drop it — and both ran to the end of a hub's 50,000 entries for an
                // eid that occurs once. `position` finds it, the entry is read before removal, and
                // `remove` moves the tail with one `ptr::copy`, which preserves order for the
                // reason item 671 gives (the CSR and the per-type partitions are built in
                // `out_adj` order, and item 715's mutation proved a test pins it).
                if let Some(at) = adj.iter().position(|a| a.eid == eid) {
                    let entry = adj[at];

                    dropped_etype = Some(entry.etype);

                    if logging {
                        removed.push((node, false, entry));
                    }

                    adj.remove(at);
                }
            }
        }
        // ONE decrement for the edge, not one per endpoint: `dropped_etype` is set by whichever
        // branches found it, and a live edge has exactly one `out_adj` entry.
        let mut cells = Vec::new();
        if let Some(et) = dropped_etype {
            self.edge_delete_version = self.version;
            self.bump_etype_count(et, -1);
            // No edge property anywhere means no cell to reclaim, so no bookkeeping (see `edge_dead`).
            if !replay && !self.edge_props.is_empty() {
                self.edge_dead.push(eid);
                if self.eager_edge_cells {
                    self.drop_edge_cells(&[eid], &mut cells);
                }
            }
        }
        if self.edge_type_index {
            // Drop the one entry from each bucket it could be in rather than rebuilding both
            // endpoints' whole type maps, which cost 17.8x on a hub edge (item 675) — the same
            // mechanism and the same fix as item 674, on the hotter path.
            //
            // All FOUR combinations, because this method is deliberately direction-agnostic
            // ("safe to call with the endpoints in either order"): the edge may be u->v or
            // v->u, and `drop_etype_entry` is a no-op where the eid is absent. A self-loop
            // (u == v) just makes two of the four redundant no-ops.
            if let Some(et) = dropped_etype {
                self.drop_etype_entry(u, true, et, eid);
                self.drop_etype_entry(u, false, et, eid);
                self.drop_etype_entry(v, true, et, eid);
                self.drop_etype_entry(v, false, et, eid);
            }
        }
        if self.interval.is_some() {
            // The interval index is on OUT-edges; the deleted eid was an out-edge
            // of whichever endpoint is its source, so reindex both to be safe.
            self.reindex_node_interval(u);
            self.reindex_node_interval(v);
        }
        if let Some(log) = &mut self.undo {
            if !cells.is_empty() {
                self.undo_cells.push((log.len(), cells));
            }
            log.push(Undo::RestoreEdge { entries: removed });
        }
        self.record_change(Change::EdgeDeleted(eid));
    }

    /// Set by `UpdateReturn` around its write (see `eager_edge_cells`).
    pub(crate) fn set_eager_edge_cells(&mut self, on: bool) {
        self.eager_edge_cells = on;
    }

    /// Drop every property cell of the deleted edges `eids` now, into `keep` for a rollback. Only for
    /// a statement that reads its own deletes (`eager_edge_cells`), which always runs in a statement
    /// transaction: one hash probe per cell, which is what made doing this on every delete cost 3-4x
    /// (item 3723).
    fn drop_edge_cells(&mut self, eids: &[u32], keep: &mut EdgeCells) {
        for (k, m) in &mut self.edge_props {
            let got: Vec<(u32, Value)> = eids
                .iter()
                .filter_map(|&e| Some((e, m.remove(&e)?)))
                .collect();
            if !got.is_empty() {
                keep.push((k.clone(), got));
            }
        }
    }

    /// After replaying undo record `at`: put back the cells its eager delete dropped, if it dropped any.
    fn restore_undo_cells(&mut self, at: usize) {
        if self.undo_cells.last().is_some_and(|&(j, _)| j == at) {
            let (_, cells) = self.undo_cells.pop().expect("checked");
            self.restore_edge_cells(cells);
        }
    }

    /// Put back the edge property cells an eager delete dropped.
    fn restore_edge_cells(&mut self, cells: EdgeCells) {
        for (k, got) in cells {
            let m = self.edge_props.entry(k).or_default();
            for (eid, v) in got {
                m.insert(eid, v);
            }
        }
    }

    /// Reclaim deleted edges' property cells in bulk once there are enough of them (item 3724): when
    /// the edges deleted since the last sweep reach half the live edges (and at least `SWEEP_MIN`),
    /// one `retain` per key drops every cell of a listed eid. That bounds the dead cells to about
    /// half the live ones, and a sweep scans ~3 cells per cell it frees, sequentially, where
    /// dropping each at its delete was a random probe. Never inside a transaction: a rollback must
    /// find every cell it restores.
    fn maybe_sweep_dead_edge_cells(&mut self) {
        const SWEEP_MIN: usize = 4096;
        if self.undo.is_some() || self.edge_dead.len() < SWEEP_MIN.max(self.live_edge_count() / 2) {
            return;
        }
        self.sweep_dead_edge_cells();
    }

    /// The sweep itself; see [`maybe_sweep_dead_edge_cells`](Self::maybe_sweep_dead_edge_cells).
    fn sweep_dead_edge_cells(&mut self) {
        if !self.edge_props.is_empty() {
            let mut dead = vec![0u64; self.next_eid as usize / 64 + 1];
            for &e in &self.edge_dead {
                dead[(e / 64) as usize] |= 1u64 << (e % 64);
            }
            let is_dead = |e: u32| dead[(e / 64) as usize] & (1u64 << (e % 64)) != 0;
            for m in self.edge_props.values_mut() {
                m.retain(|&e, _| !is_dead(e));
            }
        }
        self.edge_dead.clear();
    }

    /// Delete node `id`: tombstone it (its slot is reusable once the delete commits,
    /// item 3725), detach every
    /// incident edge from the neighbour's mirror list, drop its adjacency, remove
    /// it from every label bucket, and clear its properties. After this it is
    /// absent from all scans and traversals. A no-op if already deleted.
    pub fn delete_node(&mut self, id: u32) {
        self.delete_nodes(&[id]);
    }

    /// Delete every node in `ids`, sweeping each label bucket ONCE for the whole batch instead
    /// of once per node.
    ///
    /// The bucket maintenance is what made a batch quadratic. `delete_node_inner` does the work
    /// that is genuinely per-node — detach the adjacency, drop from the property indexes, clear
    /// the properties, tombstone — and the label buckets are `retain`ed afterwards, once.
    ///
    /// Measured at item 443, deleting a tenth of the nodes with `MATCH (a:P) DETACH DELETE a`:
    /// the per-deleted-node cost used to be LINEAR IN THE TOTAL NODE COUNT (1.29, 2.34, 4.33,
    /// 8.43 us a node at 5k/10k/20k/40k nodes — item 442's sweep D), because every delete
    /// `retain`ed every bucket and a deleted node is a member of the biggest one. Restricting
    /// each delete to its OWN labels' buckets would NOT have fixed that, which is worth saying
    /// because item 442 proposed exactly that: the node is in `:Univ`, so its own bucket IS the
    /// whole node set and the scan is the same size. Only batching removes the repetition.
    pub fn delete_nodes(&mut self, ids: &[u32]) {
        self.delete_nodes_inner(ids);
        self.maybe_sweep_dead_edge_cells();
    }

    fn delete_nodes_inner(&mut self, ids: &[u32]) {
        if ids.is_empty() {
            return;
        }
        for &id in ids {
            self.delete_node_inner(id);
        }
        // ONE pass per bucket for the whole batch. `deleted[x]` is already set for every node in
        // `ids`, and any node deleted by an EARLIER call was removed from the buckets then, so
        // testing the tombstone is exactly "is this one of the ids just deleted".
        //
        // Disjoint field borrows: `deleted` is read while `by_label` is mutated.
        let deleted = &self.deleted;

        // A SMALL batch only touches the buckets its victims actually belong to, and skipping the
        // rest is the difference between O(1) and O(total nodes) for a single delete (item 663).
        //
        // The sweep below is right for a BATCH and degenerate for a batch of one: deleting one
        // `Tmp` node rewrote the 20,000-entry `User` bucket too, with a scattered `deleted[]`
        // probe per element, even though the victim was never in it. Measured as a clean O(V) —
        // per-delete cost flat at ~0.33 ns PER NODE across 1k/10k/50k/200k, with degree held at
        // zero so nothing else could scale:
        //
        //   1,000 nodes   0.410 us     50,000    16.340 us
        //  10,000         3.350       200,000    65.180
        //
        // A node belongs only to its own labels' buckets, so membership is a binary search per
        // (bucket, victim) — the buckets are sorted, which `labels_of` already relies on.
        //
        // THE THRESHOLD IS NOT COSMETIC. The guard costs O(labels x ids x log n), so for a large
        // batch it is pure waste on top of a sweep that would have touched nearly every bucket
        // anyway — and item 443 recorded that per-node bucket removal made a BATCH delete
        // O(deleted x total). Small batches take the targeted path; everything else keeps the
        // sweep that item earned.
        const TARGETED_MAX: usize = 8;

        // The forward map's half of the sweep, BEFORE the branch (item 724). A tombstoned node
        // keeps its slot until an insert reuses it, so its entry is EMPTIED rather than removed —
        // the vector is indexed by id and shortening it would misalign every later node; a reuse
        // then starts from that empty entry.
        //
        // Above the branch because the targeted path RETURNS, and putting this after it meant the
        // small-batch delete left the forward map holding a dead node's labels.
        // `the_forward_label_map_agrees_with_the_bucket_sweep` caught that on its first run.
        //
        // OVER `ids`, NOT OVER `deleted` (item 820). Scanning the tombstone vector made this
        // O(NODES EVER CREATED) on every call, including a batch of one — the same shape item 663
        // fixed for the bucket sweep below and this loop reintroduced, at the same ~0.38 ns a node.
        // Measured with the LIVE set pinned at 20,000 and only the churn varied: one delete cost
        // 14.9 us on a fresh store and 377.7 us after 1,000,000 create-and-delete pairs, linear in
        // the churn, with the append half FLAT at 278-734 ns throughout.
        //
        // Equivalent because `deleted[i]` is set in exactly ONE place — `delete_node_inner`, whose
        // only caller is this function — so every tombstoned node's labels were cleared by the very
        // call that tombstoned it, and re-clearing them is a no-op repeated V times. A rollback
        // (`Undo::RestoreNode`) clears the tombstone AND restores the labels, so a node deleted
        // again afterwards is cleared by its own later call.
        // CAPTURED BEFORE THE CLEAR BELOW DESTROYS IT (item 923). The targeted arm needs to know
        // which buckets the victims are actually in, and `node_labels` is exactly that — but the
        // clear immediately after this runs first, so the loop that wants the answer used to find it
        // already gone and had to visit EVERY bucket instead.
        //
        // Stack-only: a victim carries one or two labels and there are at most `TARGETED_MAX`
        // victims, so a fixed array covers the real cases without an allocation on a path whose
        // whole cost is a few hundred nanoseconds. On overflow `labels_known` goes false and the
        // code falls back to sweeping every bucket, which is correct and merely slower.
        let mut victim_lids = [0u32; VICTIM_LABELS_MAX];
        let mut n_lids = 0;
        // AND ONLY WHEN THERE ARE ENOUGH LABELS FOR IT TO PAY. The capture is a fixed ~10-20 ns and
        // each bucket visit it avoids is a `binary_search` worth about 7 ns (sweep F: 0.72 us over
        // ~100 buckets), so it breaks even around three or four labels. Below that the old sweep
        // already visits almost nothing and the capture is pure overhead — measured, not assumed:
        // a first version captured unconditionally and left sweep E, whose fixture gives every node
        // the SAME single label, 2-6% slower across all four of its rows.
        //
        // `by_label.len()` is the number of DISTINCT labels and is O(1) to read. Third instance of
        // this shape in the store now, after `TARGETED_MAX` and `INDEX_SET_MIN`: a guard that pays
        // for itself only past a size gets gated on that size.
        let mut labels_known = ids.len() <= TARGETED_MAX && self.by_label.len() > LABEL_CAPTURE_MIN;

        if labels_known {
            'capture: for &id in ids {
                let Some(ls) = self.node_labels.get(id as usize) else {
                    continue;
                };

                for &lid in ls {
                    if n_lids == VICTIM_LABELS_MAX {
                        labels_known = false;
                        break 'capture;
                    }

                    victim_lids[n_lids] = lid;
                    n_lids += 1;
                }
            }
        }

        // SKIPPED FOR THE COMMON CASE, because it was costing the common case. One victim with one
        // label needs no sort and no dedup, and sweep E's fixture — every node carrying the SAME
        // single label — measured 2-6% SLOWER with the sort and dedup run unconditionally, since
        // there PRE and POST visit the very same one bucket and this was pure added work.
        if labels_known && n_lids > 1 {
            victim_lids[..n_lids].sort_unstable();
            let deduped = {
                let mut w = 0;
                for r in 0..n_lids {
                    if r == 0 || victim_lids[r] != victim_lids[w - 1] {
                        victim_lids[w] = victim_lids[r];
                        w += 1;
                    }
                }
                w
            };

            n_lids = deduped;
        }

        for &id in ids {
            if let Some(ls) = self.node_labels.get_mut(id as usize) {
                ls.clear();
            }
        }

        if ids.len() <= TARGETED_MAX {
            // REMOVE AT THE FOUND POSITION rather than `retain`ing the whole bucket (item 920).
            // The `binary_search` that decides whether this bucket is touched at all ALREADY
            // yields the victim's index, and item 663's skip meant the one bucket the victim IS
            // in still paid a full scan: `retain` visits every entry, calls a closure on each and
            // probes a SCATTERED `deleted[x]` per element, where the removal needs one contiguous
            // memmove. Same O(bucket), far smaller constant — and exactly the trade item 715
            // already made on the adjacency path for the same reason ("`retain` compares all D
            // entries and shifts; `position` + `remove` ... only one").
            //
            // Measured on `detach_442` sweep E, one delete at a time, degree 0, the victim's own
            // label holding every node. Min of three ORDER-ALTERNATED rounds, each arm rebuilt
            // from its own pristine copy with the source marker asserted first:
            //
            //   nodes      before      after     gain
            //   5,000       1.91 us    0.16 us   11.9x
            //   10,000      3.80       0.25      15.2x
            //   50,000     18.75       0.91      20.6x
            //   200,000    75.03       3.45      21.7x
            //
            // The gain GROWS with the label because both forms are O(bucket) and only the
            // constant changed, so this moves the cost down rather than off the curve. The
            // remaining 3.45 us at 200,000 is the memmove; removing the linear term needs a
            // different bucket representation, and the scans that read these buckets are the hot
            // path, so that is a storage decision and not this change.
            //
            // THE CONTROL IS SWEEPS A-D, not sweep E's small-label arm. A victim in a 200-entry
            // `:Tmp` bucket still has that bucket rewritten, so the change REACHES it (0.13 ->
            // 0.10 us) and it cannot be a control — it only shows the effect is bucket-sized.
            // Sweeps A-D go through `delete_nodes` with a batch above `TARGETED_MAX`, which takes
            // the full sweep below and is genuinely unreachable from here: all 13 rows read
            // 0.967-1.000x, i.e. flat to 3% AGAINST the change.
            //
            // `remove` PRESERVES the sort order the bucket relies on, which is why this is not
            // item 715's refuted `swap_remove`.
            //
            // `hits` is collected BEFORE any removal because a removal shifts every later index,
            // and it is walked in DESCENDING order for the same reason. The `pos != last` skip is
            // load-bearing: `ids` may hold the SAME id twice (a node matched by several rows — see
            // `node_deletes` in `write.rs`), both lookups find the one position, and removing it
            // twice would take an innocent neighbour with it. `retain` was immune to that by
            // construction, so the duplicate guard is new work this form has to do.
            //
            // Unlike `retain` this trusts the invariant that a bucket holds no OTHER tombstoned
            // node — the same reliance item 715 took on, and the same reason: `deleted[i]` is set
            // only in `delete_node_inner`, whose only caller is this function, so a tombstoned
            // node was removed from its buckets by the very call that tombstoned it.
            let mut hits = [0usize; TARGETED_MAX];

            // ONLY THE VICTIMS' OWN BUCKETS (item 923). This loop used to run over
            // `self.by_label.values_mut()` — every distinct label in the store — doing a
            // `binary_search` in each to discover what `node_labels` already knew. With the node
            // count FIXED at 20,000 and one label per node, `detach_442` sweep F measured one
            // delete at a time:
            //
            //   labels      1     10     100    1000
            //   before   0.42   0.19    0.73    4.01 us    (`add_edge` control flat at 0.08)
            //
            // Non-monotonic because two terms compete: item 920's memmove is over a bucket of N/L
            // entries and FALLS as labels rise, while this loop is over L and RISES. The minimum is
            // near ten labels; past that the loop dominates, 21x from 10 to 1000.
            if labels_known {
                for &lid in &victim_lids[..n_lids] {
                    let Some(name) = self.label_names.get(lid as usize) else {
                        continue;
                    };
                    let Some(bucket) = self.by_label.get_mut(name.as_str()) else {
                        continue;
                    };
                    let mut n = 0;

                    for &id in ids {
                        if let Ok(pos) = bucket.binary_search(&id) {
                            hits[n] = pos;
                            n += 1;
                        }
                    }

                    if n == 0 {
                        continue;
                    }

                    hits[..n].sort_unstable_by(|a, b| b.cmp(a));
                    let mut last = usize::MAX;

                    for &pos in &hits[..n] {
                        if pos != last {
                            bucket.remove(pos);
                            last = pos;
                        }
                    }
                }

                return;
            }

            for bucket in self.by_label.values_mut() {
                let mut n = 0;

                for &id in ids {
                    if let Ok(pos) = bucket.binary_search(&id) {
                        hits[n] = pos;
                        n += 1;
                    }
                }

                if n == 0 {
                    continue;
                }

                hits[..n].sort_unstable_by(|a, b| b.cmp(a));
                let mut last = usize::MAX;

                for &pos in &hits[..n] {
                    if pos != last {
                        bucket.remove(pos);
                        last = pos;
                    }
                }
            }

            return;
        }

        for bucket in self.by_label.values_mut() {
            bucket.retain(|&x| !deleted[x as usize]);
        }
    }

    fn delete_node_inner(&mut self, id: u32) {
        self.touch();
        let node_labels = self.labels_of(id);
        for l in &node_labels {
            self.bump_epoch(l);
        }
        self.invalidate_csr();
        self.invalidate_edge_num(); // deletes incident edges
        let i = id as usize;
        if self.deleted[i] {
            return;
        }
        // Drop the node from any property indexes (reads its props, still present).
        self.index_drop_node(id);
        // Capture the full prior state BEFORE mutating, if a transaction is open.
        let (labels, props) = if self.undo.is_some() {
            // From the FORWARD map (item 2742), not `b.contains(&id)` over every bucket: that was a linear scan of
            // every label bucket PER deleted node — 20,000 deletes from a graph with two 20,000-node buckets cost
            // 53 ms. Same set (`the_forward_label_map_agrees_with_the_bucket_sweep`), and the order is not observed:
            // the restore re-adds each label with a sorted bucket insert, and `labels_of_refs` sorts by name.
            let labels = node_labels;
            // PRESENT cells only (item 2744). Capturing every column cloned every key and read every cell per deleted
            // node — O(store width), 1.7 us a node at 52 columns. An absent cell's record only replayed
            // `apply_remove_prop` onto a cell the delete itself left absent, and every later write to this node is
            // undone before this record replays, so dropping it is exact.
            let props = self
                .props
                .iter()
                .filter(|(_, c)| c.present_at(i))
                .map(|(k, c)| (k.clone(), true, c.read(i)))
                .collect();
            (labels, props)
        } else {
            (Vec::new(), Vec::new())
        };

        // Detach each incident edge's mirror entry on the neighbour, by eid.
        //
        // `position` + `remove` rather than `retain` (item 715). Both are O(D) in the
        // NEIGHBOUR's degree and both preserve order — which is the constraint items 670/671
        // established, where `swap_remove` was refuted because `out_adj` order is load-bearing for
        // byte-identity and `binary_search_by_key` because `Undo::RestoreEdge` appends out of
        // eid order, leaving the list unsorted. A LINEAR find is what correctness requires, and
        // this is one. The difference is the constant: `retain` compares all D entries and shifts
        // survivors one at a time, while this stops comparing at the match and moves the tail with
        // a single `ptr::copy`.
        //
        // An eid identifies ONE mirror entry per direction, so removing the first is removing the
        // only one. `retain` would additionally clean up a DUPLICATE mirror if the invariant were
        // ever violated; that is not a case any path produces, and `mirror_entries_are_unique_per
        // _direction` pins it rather than leaving the difference unexamined.
        let out = std::mem::take(&mut self.out_adj[i]);
        // This node's own OUT entries go with the take — one per edge it is the SOURCE of.
        for a in &out {
            self.bump_etype_count(a.etype, -1);
        }
        for a in &out {
            // Not a SELF-LOOP's: its in-entry is in this node's OWN in-list, which leaves whole with
            // the take below and so lands in the undo record. Removing it here first lost it from
            // that record, and a rolled-back `DETACH DELETE` restored the node with its loop
            // missing from the in-list (in-degree one short; found by the churn fuzzer, item 3725).
            if a.nbr == id {
                continue;
            }
            let adj = &mut self.in_adj[a.nbr as usize];

            if let Some(at) = adj.iter().position(|m| m.eid == a.eid) {
                adj.remove(at);
            }
        }
        let inc = std::mem::take(&mut self.in_adj[i]);
        for a in &inc {
            let et = a.etype;
            let adj = &mut self.out_adj[a.nbr as usize];

            if let Some(at) = adj.iter().position(|m| m.eid == a.eid) {
                adj.remove(at);
                // Only when one was actually removed. A SELF-LOOP is in both `out` and `inc`, and
                // its entry left with the take above — so this finds nothing and must not
                // decrement again, which is the double-count the comment below describes.
                self.bump_etype_count(et, -1);
            }
        }
        // A self-loop appears in both `out` and `inc`; its mirror was in this
        // node's own lists, already emptied by the takes above — nothing dangling.

        // The edges went too, so their types changed, as in `delete_edge` (item 3754).
        if !(out.is_empty() && inc.is_empty()) {
            self.edge_delete_version = self.version;
            let mut types: Vec<u32> = Vec::new();
            for a in out.iter().chain(&inc) {
                if !types.contains(&a.etype) {
                    types.push(a.etype);
                }
            }
            for t in types {
                if let Some(name) = self.etype_name(t) {
                    self.bump_epoch(&name);
                }
            }
        }

        // Every incident edge is deleted with the node (see `edge_dead`; item 3724).
        // `out` then `inc`, the order `RestoreNode` matches them in; a self-loop is in both and is
        // pushed twice, which the match expects and the sweep does not mind. Nothing when no edge
        // carries a property: no cell to reclaim.
        let mut cells = Vec::new();
        if !self.edge_props.is_empty() {
            let first = self.edge_dead.len();
            self.edge_dead.extend(out.iter().map(|a| a.eid));
            self.edge_dead.extend(inc.iter().map(|a| a.eid));
            if self.eager_edge_cells {
                let eids = self.edge_dead[first..].to_vec();
                self.drop_edge_cells(&eids, &mut cells);
            }
        }

        // The label buckets are NOT touched here — `delete_nodes` sweeps them once for the
        // whole batch. Doing it per node made a batch delete O(deleted x total nodes), because a
        // node is a member of the largest bucket and so every delete rewrote it (item 443).
        //
        // Between this line and that sweep the buckets hold tombstoned ids. Nothing reads them in
        // between: `delete_nodes` is the only caller and it sweeps before returning.
        // Clear its properties.
        //
        // THIS LOOP IS THE WHOLE OF `del_node`'s KEY-COUNT DEPENDENCE (item 837). Items 823 and
        // 825 both measured that dependence and both left it unattributed; 825 ruled out "the
        // `push_absent` shape (that is per-insert)", which is right about `push_absent` and misses
        // its `set_absent` twin here. Ablated — the loop emptied, everything else identical — a
        // 20,000-node one-at-a-time delete goes FLAT in K: 3798/3801/3816/3806 ns at K =
        // 4/52/202/502, against 3816/3915/4231/4909 with the loop. So the lever is worth 1.11x at
        // K=202 and 1.29x at K=502, at 2.2 ns per distinct key per delete, with `add_edge` flat at
        // 101-105 as the control.
        //
        // REJECTED, and the test says why: `delete_node_tombstones_and_cleans_up` asserts
        // `st.prop(b, "name").is_null()` on the DELETED node — "a deleted node has no properties"
        // is a public-API observable, not internal tidiness, so dropping the clear is a semantic
        // change and not an optimization. (It is also the only one of 1,225 tests that notices,
        // which is worth knowing: the surface query paths cannot reach a deleted slot, because
        // `all_nodes` filters `!deleted` and `delete_nodes` sweeps the label buckets, and a slot is
        // reused only after the delete commits. The exposure is an id held ACROSS the delete.)
        //
        // The obvious alternative — drop the loop and have `prop`/`has_prop` answer null when
        // `deleted[i]` — preserves the semantics exactly and makes this O(1) in K. It is refused on
        // the asymmetry: it moves a per-DELETE cost onto the per-READ property path, which item
        // 216/224/230 worked on precisely because it is the hot one, and reads outnumber deletes by
        // orders of magnitude in every fixture here. Measure it before believing otherwise.
        for (key, col) in &mut self.props {
            if col.present_at(i) && !self.loading {
                // `bump_epoch`, on the one field it writes: `props` is borrowed.
                if let Some(e) = self.epochs.get_mut(key) {
                    *e = self.version;
                } else {
                    self.epochs.insert(key.clone(), self.version);
                }
            }
            col.set_absent(i);
        }
        // Unconditional: the early return above already bailed if `deleted[i]` was set,
        // so this transition is always false -> true.
        self.deleted_count += 1;
        self.deleted[i] = true;
        // Reusable at once outside a transaction; at COMMIT inside one (see `freed_in_tx`).
        if self.undo.is_some() {
            self.freed_in_tx.push(id);
        } else {
            self.free_nodes.push(std::cmp::Reverse(id));
        }

        if self.edge_type_index {
            // Node i's buckets go empty, and each neighbour lost exactly ONE mirror per
            // incident edge — so drop that one entry instead of rebuilding the neighbour's
            // whole type map, which cost 8.3x on a hub-leaf delete (item 673, fixed at 674).
            self.out_type_idx[i] = U32Map::default();
            self.in_type_idx[i] = U32Map::default();
            for a in &out {
                if a.nbr != id {
                    self.drop_etype_entry(a.nbr, false, a.etype, a.eid);
                }
            }
            for a in &inc {
                if a.nbr != id {
                    self.drop_etype_entry(a.nbr, true, a.etype, a.eid);
                }
            }
        }
        if self.interval.is_some() {
            // Interval index is on OUT-edges: id's own out-edges are gone, and each
            // IN-neighbour (an edge `nbr -> id`) lost one of ITS out-edges.
            self.reindex_node_interval(id);
            for a in &inc {
                if a.nbr != id {
                    self.reindex_node_interval(a.nbr);
                }
            }
        }

        if let Some(log) = &mut self.undo {
            if !cells.is_empty() {
                self.undo_cells.push((log.len(), cells));
            }
            log.push(Undo::RestoreNode {
                id,
                out,
                inc,
                labels,
                props,
            });
        }
        // A node deletion cascades its incident edges; the CDC stream reports it as
        // one NodeDeleted (the edges are implied), keeping 1:1 with the undo.
        self.record_change(Change::NodeDeleted(id));
    }

    // --- Transactions ----------------------------------------------------
    //
    // An undo log makes a group of mutations atomic. `begin` opens it; every
    // mutation then records its inverse; `commit` discards the log (changes
    // stand); `rollback` applies the inverses in reverse. `savepoint`/`rollback_to`
    // give per-statement atomicity within a transaction (a statement rolls back
    // to its savepoint on failure without abandoning the whole transaction).
    // Constraint checks and event buffering are deferred to Phase H.

    /// Whether a transaction is currently open. A write statement consults this to
    /// pick per-statement atomicity via a SAVEPOINT (already in a transaction) vs an
    /// implicit single-statement `begin`/`commit` (standalone) — so a GQL write runs
    /// the same inside an explicit `transaction()` as it does on its own.
    #[must_use]
    pub fn in_transaction(&self) -> bool {
        self.undo.is_some()
    }

    /// Whether the open transaction is READ ONLY (a write must be rejected). See
    /// [`set_tx_read_only`](Self::set_tx_read_only).
    #[must_use]
    pub fn tx_read_only(&self) -> bool {
        self.tx_read_only
    }

    /// Record the open transaction's READ ONLY access mode. Set true by
    /// `START TRANSACTION READ ONLY`; cleared (false) on COMMIT / ROLLBACK.
    pub fn set_tx_read_only(&mut self, read_only: bool) {
        self.tx_read_only = read_only;
    }

    /// Open a transaction. Panics if one is already open (no nesting yet).
    pub fn begin(&mut self) {
        assert!(self.undo.is_none(), "nested transactions are not supported");
        self.undo = Some(Vec::new());
        self.changes = Some(Vec::new());
        // Capture the reactive counters so a rollback can restore them: the undo replay
        // re-touches every reverted cell, which would otherwise leave them advanced.
        self.tx_snapshot = Some((self.version, self.epochs.clone(), self.edge_delete_version));
    }

    /// Commit: the changes stand, the undo log is discarded, and the transaction's
    /// change list becomes the observable `last_commit` (CDC).
    pub fn commit(&mut self) {
        self.note_touched(0);
        self.undo = None;
        self.tx_snapshot = None; // the forward version/epoch bumps stand
        self.tx_schema = None; // the schema declarations stand
        self.last_commit = self.changes.take().unwrap_or_default();
        self.undo_cells.clear();
        // The transaction's deleted slots can be reused now (see `freed_in_tx`).
        for id in self.freed_in_tx.drain(..) {
            self.free_nodes.push(std::cmp::Reverse(id));
        }
        // Deletes are final now, so their edges' cells can go (`edge_dead`).
        self.maybe_sweep_dead_edge_cells();
    }

    /// An independent copy of what a read sees now, with no transaction open (item 3750). `Clone` carries an open
    /// transaction along with everything else, which a host cannot see and so cannot close.
    #[must_use]
    pub fn copy_visible(&self, light: bool) -> Self {
        let mut copy = self.clone_as(light);
        copy.keep_visible();
        copy
    }

    /// Close whatever transaction is open and keep its writes, without that being a commit of this store's own.
    pub(crate) fn keep_visible(&mut self) {
        if self.in_transaction() {
            // `commit` also makes the slots it freed reusable.
            let last = std::mem::take(&mut self.last_commit);
            self.commit();
            self.last_commit = last;
            self.tx_read_only = false;
        }
    }

    // --- Stacked transactions (`crate::stack`) -----------------------------

    #[must_use]
    pub fn stack(&self) -> Option<&crate::stack::Stack> {
        self.stack.as_deref()
    }

    pub(crate) fn stack_mut(&mut self) -> Option<&mut crate::stack::Stack> {
        self.stack.as_deref_mut()
    }

    pub(crate) fn set_stack(&mut self, stack: Option<Box<crate::stack::Stack>>) {
        self.stack = stack;
    }

    /// Whether the store takes stacked transactions, and so enforces no declared constraint.
    #[must_use]
    pub fn is_stacked(&self) -> bool {
        self.stack.is_some()
    }

    /// Undo back to `mark` as a CHANGE of the data, not as if nothing had happened: reads saw the undone writes. So
    /// `version` goes up, and so does the epoch of every token written since `version` was the one given.
    pub(crate) fn undo_forward(&mut self, mark: Savepoint, version: u64) {
        if self.savepoint().undo == mark.undo {
            return;
        }
        self.rollback_to(mark);
        self.advance_version(1);
        let now = self.version;
        for e in self
            .epochs
            .values_mut()
            .chain(std::iter::once(&mut self.edge_delete_version))
            .filter(|e| **e > version)
        {
            *e = now;
        }
    }

    /// Whether the open transaction has written anything, schema included.
    pub(crate) fn has_writes(&self) -> bool {
        self.savepoint().undo > 0 || self.tx_schema.is_some()
    }

    pub(crate) fn take_stack(&mut self) -> Option<Box<crate::stack::Stack>> {
        self.stack.take()
    }

    /// The number of edge slots, live or not.
    pub(crate) fn edge_slots(&self) -> u32 {
        self.next_eid
    }

    /// Become `next`, which was cloned from this store at version `since` and then written, and return what this store
    /// was. Reads see one change: the epoch of every token `next` wrote goes up, and that of the others stays.
    pub(crate) fn replace_data(&mut self, mut next: Self, since: u64) -> Self {
        next.last_version = next.last_version.max(self.last_version);
        next.advance_version(1);
        let now = next.version;
        for (token, e) in &mut next.epochs {
            *e = if *e > since {
                now
            } else {
                self.epochs.get(token).copied().unwrap_or(*e)
            };
        }
        // A token only guesses have used, which `next` has never heard of.
        for (token, e) in &self.epochs {
            if !next.epochs.contains_key(token) {
                next.epochs.insert(token.clone(), *e);
            }
        }
        next.edge_delete_version = if next.edge_delete_version > since {
            now
        } else {
            self.edge_delete_version
        };
        next.limits = self.limits;
        next.parallelism = self.parallelism;
        next.watches = std::mem::take(&mut self.watches);
        next.touched = self.touched.take().map(|_| crate::watch::Touched {
            all: true,
            ..Default::default()
        });
        std::mem::replace(self, next)
    }

    /// Close a transaction whose every write has been undone. Neither a commit nor a rollback: `version` stays.
    pub(crate) fn close_empty_transaction(&mut self) {
        debug_assert!(
            self.savepoint().undo == 0 && self.freed_in_tx.is_empty() && self.undo_cells.is_empty(),
            "a transaction closed with writes in it"
        );
        self.undo = None;
        self.changes = None;
        self.tx_snapshot = None;
        self.maybe_sweep_dead_edge_cells();
    }

    /// The external ids of what the open transaction created and wrote to since `mark`. A write that left a value as it
    /// was counts, unlike in the change list: sent to a server together with a later write, it could arrive last.
    pub(crate) fn touched_since(&self, mark: Savepoint) -> crate::stack::Touched {
        use std::collections::BTreeMap;
        // The last of created / changed / deleted wins, except that a change to a created element leaves it created.
        #[derive(Clone, Copy, PartialEq)]
        enum How {
            Created,
            Changed,
            CreatedAndDeleted,
        }
        fn note(m: &mut BTreeMap<u32, How>, id: u32, added: bool, deleted: bool) {
            let was = m.get(&id).copied();
            let now = match was {
                Some(How::Created) if deleted => How::CreatedAndDeleted,
                Some(h) => h,
                None if added => How::Created,
                None => How::Changed,
            };
            m.insert(id, now);
        }
        let (mut nodes, mut edges) = (BTreeMap::new(), BTreeMap::new());
        for c in self.changes.iter().flatten().skip(mark.changes) {
            match c {
                Change::NodeAdded(n) => note(&mut nodes, *n, true, false),
                Change::NodeDeleted(n) => note(&mut nodes, *n, false, true),
                Change::NodeProp { node: n, .. } | Change::NodeLabel(n) => {
                    note(&mut nodes, *n, false, false);
                }
                Change::EdgeAdded(e) => note(&mut edges, *e, true, false),
                Change::EdgeDeleted(e) => note(&mut edges, *e, false, true),
                Change::EdgeProp { eid, .. } => note(&mut edges, *eid, false, false),
            }
        }
        for u in self.undo.iter().flatten().skip(mark.undo) {
            match u {
                Undo::RestoreCell { node, .. } | Undo::Wrote { node } => {
                    note(&mut nodes, *node, false, false);
                }
                Undo::RestoreEdgeCell { eid, .. } => note(&mut edges, *eid, false, false),
                _ => {}
            }
        }
        let pick = |m: &BTreeMap<u32, How>, how: How, ext: &dyn Fn(u32) -> Option<String>| {
            m.iter()
                .filter(|(_, h)| **h == how)
                .filter_map(|(id, _)| ext(*id))
                .collect::<Vec<String>>()
        };
        let node = |id: u32| self.node_ext_id_ref(id).map(str::to_string);
        let ends: std::collections::BTreeSet<u32> = edges
            .iter()
            .filter(|(_, h)| **h == How::Created)
            .filter_map(|(e, _)| self.edge_endpoints(*e))
            .flat_map(|(u, v)| [u, v])
            .collect();
        let edge = |id: u32| self.edge_ext_id_ref(id).map(str::to_string);
        crate::stack::Touched {
            created_nodes: pick(&nodes, How::Created, &node),
            created_edges: pick(&edges, How::Created, &edge),
            changed_nodes: pick(&nodes, How::Changed, &node),
            changed_edges: pick(&edges, How::Changed, &edge),
            attached_nodes: ends.into_iter().filter_map(node).collect(),
        }
    }

    /// Capture the declarative schema the FIRST time a schema op runs inside a
    /// transaction, so [`rollback`](Store::rollback) can revert it. A no-op outside a
    /// transaction, or once already captured for the current one. Only names/config are
    /// copied (see [`SchemaSnapshot`]); a data-only transaction never calls this.
    pub fn snapshot_schema_for_tx(&mut self) {
        if self.undo.is_none() || self.tx_schema.is_some() {
            return;
        }
        self.tx_schema = Some(Box::new(SchemaSnapshot {
            unique: self.unique.clone(),
            required: self.required.clone(),
            e_unique: self.e_unique.clone(),
            e_required: self.e_required.clone(),
            v_type: self.v_type.clone(),
            e_type: self.e_type.clone(),
            cardinality: self.cardinality.clone(),
            validators: self.validators.clone(),
            invariants: self.invariants.clone(),
            index_paths: self.indexes.iter().map(|i| i.path.clone()).collect(),
            range_keys: self.ranges.iter().map(|i| i.key.clone()).collect(),
            interval_keys: self.interval_index_keys(),
            edge_type_index: self.edge_type_index,
        }));
    }

    /// Restore the declarative schema captured by [`snapshot_schema_for_tx`]: overwrite the
    /// declarative registries, drop hash indexes created in the transaction (and rebuild any
    /// dropped in it from the now-restored data), and revert the interval / edge-type index.
    fn restore_schema(&mut self, snap: SchemaSnapshot) {
        self.unique = snap.unique;
        self.required = snap.required;
        self.e_unique = snap.e_unique;
        self.e_required = snap.e_required;
        self.v_type = snap.v_type;
        self.e_type = snap.e_type;
        self.cardinality = snap.cardinality;
        self.validators = snap.validators;
        self.invariants = snap.invariants;

        // Hash indexes: keep the ones that existed before the tx (their buckets are kept
        // consistent by the data undos), drop the ones created in it, and rebuild any the
        // tx dropped from the restored data.
        self.indexes
            .retain(|i| snap.index_paths.iter().any(|p| p == &i.path));
        self.refresh_index_key_sets();
        for path in &snap.index_paths {
            if !self.indexes.iter().any(|i| &i.path == path) {
                self.create_index(&path.join("."));
            }
        }

        // Range indexes: the same three cases as the hash indexes above — keep what predates the
        // tx, drop what the tx created, rebuild what it dropped. `create_range_index` builds the
        // BTreeMap from the RESTORED column data, so a rebuilt index is correct by construction
        // rather than by replaying undos into it (item 1005).
        self.ranges
            .retain(|i| snap.range_keys.iter().any(|k| k == &i.key));
        self.refresh_index_key_sets();
        for key in &snap.range_keys {
            if !self.ranges.iter().any(|i| &i.key == key) {
                self.create_range_index(key);
            }
        }

        // Interval index: recreate/clear to match the snapshot; the caller rebuilds its
        // data (the `interval.is_some()` rebuild below) after this returns.
        if self.interval_index_keys() != snap.interval_keys {
            match snap.interval_keys {
                Some((lo, hi)) => self.create_interval_index(&lo, &hi),
                None => self.interval = None,
            }
        }

        // Edge-type index: rebuild it from the restored adjacency if the tx dropped it,
        // or tear it down if the tx created it.
        if self.edge_type_index != snap.edge_type_index {
            if snap.edge_type_index {
                self.create_edge_type_index();
            } else {
                self.edge_type_index = false;
                self.out_type_idx = Vec::new();
                self.in_type_idx = Vec::new();
            }
        }
    }

    /// Roll back every change since `begin`, in reverse, and close the
    /// transaction. A no-op outside a transaction. The change list is dropped (a
    /// rolled-back transaction is observed to have changed nothing).
    pub fn rollback(&mut self) {
        // A query may have been watched, or found unaffected, while the writes could be seen.
        self.note_undone(Savepoint::default());
        self.changes = None;
        // Decided BEFORE the undos run, while the log is still intact.
        let mut interval_touched = false;
        if let Some(log) = self.undo.take() {
            if self.interval.is_some() {
                interval_touched = log.iter().any(|rec| self.undo_touches_interval(rec));
            }
            // `undo` is now None, so the inverse mutations below do not re-log.
            for (at, rec) in log.into_iter().enumerate().rev() {
                self.apply_undo(rec);
                self.restore_undo_cells(at);
            }
        }
        // Revert any schema op (index / constraint / validator / invariant) declared in the
        // transaction, BEFORE the interval rebuild — so a tx-created interval index is
        // cleared (skipping the rebuild) and a tx-dropped one is recreated (then rebuilt).
        let schema_reverted = self.tx_schema.is_some();
        if let Some(snap) = self.tx_schema.take() {
            self.restore_schema(*snap);
        }
        // The interval index depends on edge PROPS as well as adjacency, both of
        // which are restored by the undos above in an order that per-record index
        // maintenance can't safely track — so rebuild it once against the fully
        // restored graph. (The edge-type index depends only on adjacency, which
        // each undo record reindexes as it restores it.)
        //
        // But only if this transaction could have REACHED it. The rebuild is O(V + E),
        // so paying it for a rolled-back node-prop SET made that O(1) operation O(V) —
        // 15.2 ms at 200,000 nodes (item 677).
        //
        // `schema_reverted` is deliberate insurance, NOT load-bearing, and mutation says
        // so: removing it changes no answer. `restore_schema` above already leaves the
        // index consistent on its own — it either recreates it with
        // `create_interval_index` (which reindexes every node) or clears it to `None`. It
        // is kept because that is a coupling the skip silently depends on: make
        // `restore_schema` allocate without building, and without this the index would be
        // left empty.
        if self.interval.is_some() && (interval_touched || schema_reverted) {
            self.rebuild_interval();
        }
        // Restore the reactive counters to their pre-transaction values (LAST, so neither
        // the undo replay nor the interval rebuild leaves them advanced) — a rolled-back
        // transaction is observed to have changed nothing, so it must invalidate nothing.
        if let Some((version, epochs, edge_delete_version)) = self.tx_snapshot.take() {
            self.version = version;
            self.epochs = epochs;
            self.edge_delete_version = edge_delete_version;
        }
        // `last_version` stays: the next write must not land on a number used inside this transaction (item 3749).
    }

    /// The change list of the most recent committed transaction — the
    /// observation-only CDC stream. Read after a write; cannot veto it.
    #[must_use]
    pub fn last_commit_changes(&self) -> &[Change] {
        &self.last_commit
    }

    /// The DISTINCT content-derived scopes the last commit touched, plus a
    /// fail-open flag. The scope of a NODE change is its `scope_key` property (the
    /// host assigns what that means — e.g. `"room"`/`"tenant"`); a change with no
    /// derivable scope (an edge change, or a deleted/absent node) sets the flag,
    /// meaning "relevant to ALL clients." A subscriber to scope `S` treats the
    /// commit as relevant iff `open || scopes contains S`. This is an OPTIMIZATION,
    /// not a security boundary (fail-open): the host owns the scope-key authority
    /// (the engine derives, it does not mint one). Scopes are `cmp_total`-sorted.
    #[must_use]
    pub fn touched_scopes(&self, scope_key: &str) -> (Vec<Value>, bool) {
        let mut seen: crate::exec::fnv::Set<Vec<u8>> = crate::exec::fnv::Set::default();
        let mut scopes: Vec<Value> = Vec::new();
        let mut open = false;
        for ch in &self.last_commit {
            let node = match ch {
                Change::NodeAdded(n)
                | Change::NodeProp { node: n, .. }
                | Change::NodeLabel(n)
                | Change::NodeDeleted(n) => Some(*n),
                Change::EdgeAdded(_) | Change::EdgeDeleted(_) | Change::EdgeProp { .. } => None,
            };
            match node {
                Some(n) => {
                    let v = self.prop(n, scope_key);
                    if v.is_null() {
                        open = true; // absent/deleted scope → visible to all
                    } else if seen.insert(crate::value::group_key(&v)) {
                        scopes.push(v);
                    }
                }
                None => open = true, // an edge change has no node scope → fail-open
            }
        }
        scopes.sort_by(crate::value::cmp_total);
        (scopes, open)
    }

    /// [`touched_scopes`](Store::touched_scopes) rendered as the CDC command's JSON
    /// result: `{"scopes":[…],"open":<bool>}`. A subscriber to scope `S` treats the
    /// last commit as relevant iff `open || scopes` contains `S`.
    pub fn last_write_scope_json(&self, scope_key: &str) -> String {
        let (scopes, open) = self.touched_scopes(scope_key);
        let mut out = String::from("{\"scopes\":[");
        for (i, v) in scopes.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            crate::ndjson::encode_value(&mut out, v);
        }
        out.push_str("],\"open\":");
        out.push_str(if open { "true" } else { "false" });
        out.push('}');
        out
    }

    /// Record a change into the active transaction's list (no-op outside a txn).
    /// NOT 1:1 with the undo log: a write that leaves a value unchanged is undone but not reported (item 3695).
    fn record_change(&mut self, c: Change) {
        if let Some(ch) = &mut self.changes {
            ch.push(c);
        }
    }

    /// Add the nodes that the open transaction's changes from `from` on touch to `touched`.
    fn note_touched(&mut self, from: usize) {
        let (Some(t), Some(changes)) = (&mut self.touched, &self.changes) else {
            return;
        };
        for c in changes.iter().skip(from) {
            match c {
                Change::NodeAdded(n)
                | Change::NodeDeleted(n)
                | Change::NodeLabel(n)
                | Change::NodeProp { node: n, .. } => {
                    t.nodes.insert(*n);
                }
                Change::EdgeAdded(e) | Change::EdgeDeleted(e) | Change::EdgeProp { eid: e, .. } => {
                    match self.edge_ends.get(*e as usize) {
                        Some((u, v)) => t.nodes.extend([*u, *v]),
                        None => t.all = true,
                    }
                }
            }
        }
    }

    /// The same before those changes are undone. A deleted node then comes back with its edges, of which its change says
    /// nothing, and whoever reads the node at the other end did not visit this one.
    fn note_undone(&mut self, mark: Savepoint) {
        self.note_touched(mark.changes);
        let (Some(t), Some(log)) = (&mut self.touched, &self.undo) else {
            return;
        };
        for u in log.iter().skip(mark.undo) {
            if let Undo::RestoreNode { out, inc, .. } = u {
                t.nodes.extend(out.iter().chain(inc).map(|a| a.nbr));
            }
        }
    }

    /// The nodes touched since the last call, or since the first watch. What an open transaction wrote is in every
    /// answer, for nothing says which of it is new.
    pub(crate) fn take_touched(&mut self) -> crate::watch::Touched {
        self.note_touched(0);
        self.touched
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default()
    }

    pub(crate) fn watches_mut(&mut self) -> &mut crate::watch::Watches {
        self.touched.get_or_insert_with(Default::default);
        &mut self.watches
    }

    #[cfg(test)]
    pub(crate) fn is_watched(&self) -> bool {
        self.touched.is_some()
    }

    /// Stop collecting what is touched, until [`watches_mut`](Self::watches_mut) is next used.
    pub(crate) fn stop_watching(&mut self) {
        self.touched = None;
    }

    /// A mark for per-statement atomicity: where the undo log and the change list are now. Zero outside a transaction.
    #[must_use]
    pub fn savepoint(&self) -> Savepoint {
        Savepoint {
            undo: self.undo.as_ref().map_or(0, Vec::len),
            changes: self.changes.as_ref().map_or(0, Vec::len),
        }
    }

    /// Undo every change recorded after `mark`, keeping the transaction open and
    /// the changes up to `mark`. Used to roll back a single failed statement.
    pub fn rollback_to(&mut self, mark: Savepoint) {
        self.note_undone(mark);
        // The undone statement's changes vanish from the CDC stream too. By the list's OWN length: cutting it at the
        // undo log's left some behind, and one naming a node whose slot was popped aborted the commit (item 3752).
        if let Some(ch) = &mut self.changes {
            ch.truncate(mark.changes);
        }
        let mark = mark.undo;
        let mut interval_touched = false;
        if let Some(mut log) = self.undo.take() {
            let mut undone = Vec::new();
            while log.len() > mark {
                undone.push(log.pop().expect("len > mark"));
            }
            let top = mark + undone.len();
            if self.interval.is_some() {
                interval_touched = undone.iter().any(|rec| self.undo_touches_interval(rec));
            }
            // `undo` is None while applying, so these inverses do not re-log.
            for (k, rec) in undone.into_iter().enumerate() {
                self.apply_undo(rec);
                self.restore_undo_cells(top - 1 - k);
            }
            self.undo = Some(log);
        }
        // Rebuild the interval index against the restored graph (see `rollback`), and
        // only when the undone statement could have reached it. This path is per FAILED
        // STATEMENT, so an unconditional whole-graph rebuild here is paid once per
        // statement inside a long transaction (item 677). No schema check is needed:
        // `rollback_to` does not revert schema ops.
        if self.interval.is_some() && interval_touched {
            self.rebuild_interval();
        }
    }

    /// Run `f` in a transaction: commit if it returns `Ok`, roll back if `Err`.
    /// (Does not catch panics — an unwinding closure leaves the log un-applied;
    /// panic-safety is a later concern.)
    pub fn transaction<T, E>(
        &mut self,
        f: impl FnOnce(&mut Store) -> Result<T, E>,
    ) -> Result<T, E> {
        self.begin();
        match f(self) {
            Ok(v) => {
                self.commit();
                Ok(v)
            }
            Err(e) => {
                self.rollback();
                Err(e)
            }
        }
    }

    /// Apply one undo record. The caller has taken the log out (`self.undo` is
    /// `None`), so the primitive mutations invoked here do not re-log.
    fn apply_undo(&mut self, rec: Undo) {
        // Rollback replays adjacency changes; conservatively drop the overlay (a
        // prop-only undo also clears it — harmless, just forces one rebuild).
        self.invalidate_csr();
        self.invalidate_edge_num();
        match rec {
            Undo::AddNode => self.pop_last_node(),
            Undo::Wrote { .. } => {}
            Undo::AddNodeAt { id } => self.unreuse_node_slot(id),
            Undo::AddEdge { u, v, eid } => {
                self.delete_edge_inner(u, v, eid, true);
                self.pop_last_edge(eid);
            }
            Undo::AddLabel { node, label } => self.apply_remove_label(node, &label),
            Undo::RemoveLabel { node, label } => self.apply_add_label(node, &label),
            Undo::RestoreCell {
                node,
                key,
                prev_present,
                prev_value,
            } => {
                if prev_present {
                    self.apply_set_prop(node, &key, prev_value);
                } else {
                    self.apply_remove_prop(node, &key);
                }
            }
            Undo::RestoreEdgeCell { eid, key, prev } => match prev {
                Some(v) => {
                    if let Some(m) = self.edge_props.get_mut(&*key) {
                        m.insert(eid, v);
                    } else {
                        self.edge_props
                            .entry(key.to_string())
                            .or_default()
                            .insert(eid, v);
                    }
                }
                None => {
                    if let Some(m) = self.edge_props.get_mut(&*key) {
                        m.remove(&eid);
                    }
                }
            },
            Undo::RestoreEdge { entries } => {
                // Take back the eid the delete pushed (see `edge_dead`). A delete that pushed nothing
                // found no edge property in the store, and keys are never removed, so nothing has
                // ever been pushed and the pop finds the list empty.
                if let Some(&(_, _, adj)) = entries.first() {
                    let top = self.edge_dead.pop();
                    debug_assert!(
                        top.is_none_or(|e| e == adj.eid),
                        "edge_dead out of step with the undo log"
                    );
                }
                // Push the entry back onto the adjacency and onto its type bucket in the
                // SAME order, which is what makes the incremental push match a rebuild.
                // Rebuilding each touched node's whole map made rolling back ONE edge
                // delete O(hub degree) where the restore itself is O(1) — 1136x at degree
                // 200,000 (item 676).
                for (node, is_out, adj) in entries {
                    if is_out {
                        self.note_live_edge(adj.eid);
                        self.out_adj[node as usize].push(adj);
                        // The OUT entry is the one the count follows, so only this arm bumps.
                        self.bump_etype_count(adj.etype, 1);
                    } else {
                        self.in_adj[node as usize].push(adj);
                    }
                    self.push_etype_entry(node, is_out, adj);
                }
            }
            Undo::RestoreNode {
                id,
                out,
                inc,
                labels,
                props,
            } => {
                let i = id as usize;
                // Take back the `out` then `inc` eids the delete pushed (see `edge_dead`; as for
                // `RestoreEdge`, a delete that pushed nothing finds the list empty).
                let keep = self.edge_dead.len().saturating_sub(out.len() + inc.len());
                debug_assert!(
                    self.edge_dead.is_empty()
                        || self.edge_dead[keep..]
                            .iter()
                            .eq(out.iter().chain(&inc).map(|a| &a.eid)),
                    "edge_dead out of step with the undo log"
                );
                self.edge_dead.truncate(keep);
                if self.deleted[i] {
                    self.deleted_count -= 1;
                }
                self.deleted[i] = false;
                // The slot the delete marked free at commit (see `freed_in_tx`).
                let freed = self.freed_in_tx.pop();
                debug_assert_eq!(freed, Some(id), "freed_in_tx out of step with the undo log");
                // A restored node counts as RE-INSERTED (item 3725): the TS engine undoes a removal
                // by adding the vertex again, at the END of its insertion order, and the values
                // that rank by insertion (a component's representative, Dijkstra's ties, PageRank's
                // sum order) follow it there. Restoring edges already works this way in both
                // engines: each goes back on the END of its adjacency lists.
                self.stamp_restored_seq(id);
                // The id resolves to this node again (item 3723). A delete leaves the lookup entry
                // in place, but a transaction that deleted this node and then inserted a NEW node
                // under the same id moved the entry to that node, and popping it on the way back
                // here removed the entry outright: the restored node was unreachable by id and the
                // id was free to be taken twice. `or_insert`, because an entry that is still there
                // is either this node's own or (a document that repeated the id) the later copy's,
                // which the lookup already answered before the transaction. (While the lookup is
                // deferred for a bulk load this entry is harmless: `materialize_ext` rebuilds it.)
                self.ext_to_node
                    .entry(self.node_ext[i].clone())
                    .or_insert(id);
                for a in out.iter().chain(&inc) {
                    self.note_live_edge(a.eid);
                }
                // Restore mirrors on OTHER nodes; self-loops live in id's own
                // lists and are restored by the assignments below.
                for a in &out {
                    if a.nbr != id {
                        let m = Adj {
                            nbr: id,
                            etype: a.etype,
                            eid: a.eid,
                        };
                        self.in_adj[a.nbr as usize].push(m);
                        self.push_etype_entry(a.nbr, false, m);
                    }
                }
                for a in &inc {
                    if a.nbr != id {
                        let m = Adj {
                            nbr: id,
                            etype: a.etype,
                            eid: a.eid,
                        };
                        self.out_adj[a.nbr as usize].push(m);
                        // A neighbour's OUT entry for an edge INTO the restored node.
                        self.bump_etype_count(m.etype, 1);
                        self.push_etype_entry(a.nbr, true, m);
                    }
                }
                // THE WHOLE-`Vec` RESTORE, which a per-push hook misses (item 1117): the node's
                // entire OUT list comes back by assignment, one entry per edge it was the source
                // of, so the count has to walk it.
                for a in &out {
                    self.bump_etype_count(a.etype, 1);
                }
                self.out_adj[i] = out;
                self.in_adj[i] = inc;
                if self.edge_type_index {
                    // Only id itself is rebuilt: its ENTIRE adjacency was just assigned
                    // wholesale above, so a rebuild is both correct and O(its own degree),
                    // which is its own data and unavoidable. The neighbours each regained
                    // exactly ONE mirror per restored edge and were updated incrementally
                    // in the loops above — rebuilding them made rolling back a hub-leaf
                    // delete O(HUB degree) (item 676).
                    self.reindex_node_etypes(id);
                }
                for l in labels {
                    // Re-insert in SORTED position (not push): a delete removed this
                    // id from the middle, so appending would leave the bucket
                    // unsorted, breaking both the id-order scan seed and the
                    // binary-search label intersection in `index_seek_ids`. Adds are
                    // monotonic and deletes retain order, so this keeps buckets sorted.
                    let pos_name = l.clone();
                    let bucket = self.by_label.entry(l).or_default();
                    let pos = bucket.partition_point(|&x| x < id);
                    bucket.insert(pos, id);
                    self.forward_add_label(id, &pos_name);
                }
                for (k, present, value) in props {
                    if present {
                        self.apply_set_prop(id, &k, value);
                    } else {
                        self.apply_remove_prop(id, &k);
                    }
                }
            }
        }
    }

    /// Give back the slot of edge `eid`, just undone (item 3751). The undo log replays in reverse, so it is always the
    /// highest one, like [`pop_last_node`](Self::pop_last_node)'s. The records after the insert have already taken
    /// back everything else keyed by the eid: its property cells and its `edge_dead` entry.
    fn pop_last_edge(&mut self, eid: u32) {
        debug_assert_eq!(eid + 1, self.next_eid, "an edge undone out of order");
        debug_assert!(
            self.edge_props.values().all(|m| !m.contains_key(&eid))
                && !self.edge_dead.contains(&eid),
            "edge {eid} was undone with state still keyed by it"
        );
        if eid + 1 != self.next_eid {
            return; // keep the slot, as before, rather than give away another edge's
        }
        self.next_eid = eid;
        self.edge_etype.pop();
        self.edge_ends.pop();
        // The labels are not logged (nothing else undoes them), so they go with the slot.
        if self.edge_has_extra.pop() == Some(true) {
            self.edge_extra.remove(&eid);
        }
        // A slot appended here next must be scanned by the next mint, as for a node (item 3722).
        self.edge_mint_seen = self.edge_mint_seen.min(eid as usize);
        if let Some(ext) = self.edge_ext.pop() {
            if let Some(m) = self
                .ext_to_edge
                .get_mut()
                .expect("ext_to_edge poisoned")
                .as_mut()
            {
                // An earlier edge with the same id keeps its entry.
                if m.map.get(&ext) == Some(&eid) {
                    m.map.remove(&ext);
                }
            }
        }
    }

    /// Pop the last (highest-id) node — the inverse of a logged `add_node`.
    fn pop_last_node(&mut self) {
        self.invalidate_csr();
        debug_assert!(self.node_count > 0);
        let id = (self.node_count - 1) as u32;
        // Drop it from any indexes while its props still exist.
        self.index_drop_node(id);
        // O(1) PER BUCKET, not a full scan (item 664). `pop_last_node` removes the HIGHEST id,
        // and the buckets are sorted ascending — `add_node` appends the new id and every other
        // path preserves order, which `has_label`'s binary search already depends on. So if this
        // id is in a bucket at all it is necessarily the LAST element.
        //
        // The `retain` this replaces scanned every bucket in full to drop one id, which made
        // rolling back a transaction O(inserted x total nodes). Measured before the change, 200
        // inserts rolled back against a graph of:
        //
        //     1,000 nodes     51.270 us      0.2564 us per inserted
        //    10,000          384.790         1.9240
        //    50,000         1838.130         9.1906
        //   200,000         7371.781        36.8589
        //
        // The per-inserted column tracks the node count, which is the signature of the quadratic.
        // The guard is CONSERVATIVE by construction: it pops only when the last element IS this
        // id, so it can never remove the wrong one. A violated sort order would leave a stale
        // entry — the pre-fix behaviour — rather than corrupt the bucket. The assert makes the
        // assumption fail loudly in tests instead of silently degrading.
        for b in self.by_label.values_mut() {
            debug_assert!(
                b.last() == Some(&id) || !b.contains(&id),
                "by_label bucket holds the highest id {id} out of sorted position"
            );

            if b.last() == Some(&id) {
                b.pop();
            }
        }
        for col in self.props.values_mut() {
            col.pop_last();
        }
        // Normally empty by now (a delete detaches first), but this path also rolls back an
        // `add_node`, so it drops whatever is there rather than assuming.
        if let Some(adj) = self.out_adj.last() {
            let gone: Vec<u32> = adj.iter().map(|a| a.etype).collect();

            for et in gone {
                self.bump_etype_count(et, -1);
            }
        }
        self.out_adj.pop();
        self.in_adj.pop();
        // The forward label map is per-node, so it pops with the rest (item 724). It may be
        // SHORTER than `node_count` — an unlabelled node never gets an entry — so pop only when
        // the entry is this node's.
        if self.node_labels.len() > id as usize {
            self.node_labels.pop();
        }
        if self.edge_type_index {
            self.out_type_idx.pop();
            self.in_type_idx.pop();
        }
        if let Some(ix) = &mut self.interval {
            ix.by_lo.pop();
            ix.by_hi.pop();
        }
        // A slot appended here next must be scanned by the next mint (item 3722).
        self.node_mint_seen = self
            .node_mint_seen
            .min(self.node_ext.len().saturating_sub(1));
        if let Some(ext) = self.node_ext.pop() {
            self.ext_to_node.remove(&ext);
        }
        if !self.node_seq.is_empty() {
            self.node_seq.pop();
        }
        // Undo replay runs in reverse, so a node added AND deleted inside the transaction
        // has its `RestoreNode` undo clear the tombstone before this pop reaches it, which
        // makes `Some(true)` unreachable today. Guarded anyway so the counter does not
        // depend on that ordering — the cost is one comparison on a rollback.
        if self.deleted.pop() == Some(true) {
            self.deleted_count -= 1;
        }
        self.node_count -= 1;
    }
}

/// Builds a `Store`. Node ids are assigned in insertion order.
#[derive(Default)]
pub struct Builder {
    node_count: usize,
    by_label: FnvMap<String, Vec<u32>>,
    // Collected as (node, value) pairs per key, materialized into typed columns
    // at `build()` — so the builder stays simple and the store stays typed.
    props: HashMap<String, Vec<(u32, Value)>>,
    etype_ids: FnvMap<String, u32>,
    edges: Vec<(u32, u32, u32)>, // (from, to, etype)
}

impl Builder {
    /// Add a node with `labels` and `(key, value)` properties; returns its id.
    pub fn node(&mut self, labels: &[&str], props: &[(&str, Value)]) -> u32 {
        let id = self.node_count as u32;
        self.node_count += 1;
        for l in labels {
            self.by_label.entry((*l).to_string()).or_default().push(id);
        }
        for (k, v) in props {
            self.props
                .entry((*k).to_string())
                .or_default()
                .push((id, v.clone()));
        }
        id
    }

    /// Add a directed edge `from -[label]-> to`.
    pub fn edge(&mut self, from: u32, to: u32, label: &str) {
        let next = self.etype_ids.len() as u32;
        let etype = *self.etype_ids.entry(label.to_string()).or_insert(next);
        self.edges.push((from, to, etype));
    }

    #[must_use]
    pub fn build(self) -> Store {
        let n = self.node_count;
        let props = self
            .props
            .into_iter()
            .map(|(k, pairs)| (k, materialize(pairs, n)))
            .collect();
        let mut out_adj = vec![Vec::new(); n];
        let mut in_adj = vec![Vec::new(); n];
        let edge_count = self.edges.len() as u32;
        // Builder-created elements mint external ids (dense id string for nodes,
        // `e<eid>` for edges) — the same scheme `add_node`/`add_edge` use.
        let node_ext: Vec<GStr> = (0..n).map(|i| GStr::from(i.to_string().as_str())).collect();
        let ext_to_node: FnvMap<GStr, u32> = node_ext
            .iter()
            .enumerate()
            .map(|(i, e)| (e.clone(), i as u32))
            .collect();
        let edge_ext: Vec<GStr> = (0..edge_count)
            .map(|e| GStr::from(format!("e{e}").as_str()))
            .collect();
        let mut edge_etypes: Vec<u32> = Vec::with_capacity(self.edges.len());
        let mut edge_ends: Vec<(u32, u32)> = Vec::with_capacity(self.edges.len());
        for (eid, (from, to, etype)) in self.edges.into_iter().enumerate() {
            let eid = eid as u32;
            edge_etypes.push(etype); // index == eid (edges laid down in order)
            edge_ends.push((from, to));
            out_adj[from as usize].push(Adj {
                nbr: to,
                etype,
                eid,
            });
            in_adj[to as usize].push(Adj {
                nbr: from,
                etype,
                eid,
            });
        }
        // The FORWARD label map, inverted from the buckets in one pass (item 724). Built here
        // rather than maintained during `Builder::node` because the Builder's own `by_label` is
        // the only place the labels live until now.
        let mut label_names: Vec<String> = Vec::with_capacity(self.by_label.len());
        let mut label_id: FnvMap<String, u32> = FnvMap::default();
        let mut node_labels: Vec<Vec<u32>> = vec![Vec::new(); n];

        for (name, ids) in &self.by_label {
            let lid = u32::try_from(label_names.len()).unwrap_or(u32::MAX);

            label_names.push(name.clone());
            label_id.insert(name.clone(), lid);

            for &id in ids {
                if let Some(ls) = node_labels.get_mut(id as usize) {
                    ls.push(lid);
                }
            }
        }

        // Every builder edge is live and laid down exactly once, so the per-type counts are a
        // tally over the etypes — the same number `out_adj`'s partitions would give.
        let mut etype_counts = vec![0usize; self.etype_ids.len()];

        for &t in &edge_etypes {
            if let Some(c) = etype_counts.get_mut(t as usize) {
                *c += 1;
            }
        }

        let mut st = Store {
            node_count: n,
            limits: GraphLimits::default(),
            parallelism: 0,
            by_label: self.by_label,
            node_labels,
            label_names,
            label_id,
            props,
            prop_keys_cache: std::sync::RwLock::default(),
            edge_prop_keys_cache: std::sync::RwLock::default(),
            min_label_cache: std::sync::RwLock::default(),
            etype_ids: self.etype_ids,
            etype_counts,
            stale_reads: 0.0,
            rebuilt_steps: 0,
            etype_loops: std::sync::RwLock::new(None),
            last_version: 0,
            edge_delete_version: 0,
            stack: None,
            count_memo: std::sync::RwLock::new(FnvMap::default()),
            out_adj,
            in_adj,
            // Incremental edges continue the id sequence the build laid down.
            next_eid: edge_count,
            // The builder names node `i` `"i"` and edge `k` `"e<k>"`, so minting continues after them.
            node_mint: n as u64,
            edge_mint: u64::from(edge_count),
            node_mint_seen: n,
            edge_mint_seen: edge_count as usize,
            edge_dead: Vec::new(),
            eager_edge_cells: false,
            undo_cells: Vec::new(),
            free_nodes: std::collections::BinaryHeap::new(),
            freed_in_tx: Vec::new(),
            node_seq: Vec::new(),
            next_node_seq: 0,
            edge_etype: edge_etypes,
            edge_extra: U32Map::default(),
            secondary_etypes: FnvSet::default(),
            // Builder edges are single-label (`edge_extra` empty), so no edge carries
            // secondary labels; a later set_edge_extra_labels flips the bit.
            edge_has_extra: vec![false; edge_count as usize],
            edge_ends,
            node_ext,
            edge_ext,
            ext_to_node,
            // Lazy: a built graph that never looks an edge up by id never builds it.
            ext_to_edge: std::sync::RwLock::new(None),
            deleted: vec![false; n],
            deleted_count: 0,
            undo: None,
            undo_key: None,
            changes: None,
            last_commit: Vec::new(),
            touched: None,
            watches: crate::watch::Watches::default(),
            tx_read_only: false,
            tx_snapshot: None,
            tx_schema: None,
            unique: Vec::new(),
            required: Vec::new(),
            e_unique: Vec::new(),
            e_required: Vec::new(),
            v_type: Vec::new(),
            e_type: Vec::new(),
            cardinality: Vec::new(),
            validators: Vec::new(),
            invariants: Vec::new(),
            edge_props: FnvMap::default(),
            indexes: Vec::new(),
            ranges: Vec::new(),
            index_bases: FnvSet::default(),
            range_keys: FnvSet::default(),
            // The edge-type index is opt-in; bulk build never turns it on (the
            // caller runs `create_edge_type_index` after load if it wants it).
            edge_type_index: false,
            out_type_idx: Vec::new(),
            in_type_idx: Vec::new(),
            interval: None,
            csr_out_off: Vec::new(),
            csr_out: Vec::new(),
            csr_in_off: Vec::new(),
            csr_in: Vec::new(),
            csr_fresh: false,
            csr_disabled: false,
            csr_out_typed: Vec::new(),
            csr_in_typed: Vec::new(),
            edge_num: HashMap::new(),
            edge_num_fresh: false,
            version: 0,
            loading: false,
            ext_deferred: false,
            epochs: FnvMap::default(),
        };
        // Flatten the freshly-built adjacency into the CSR read overlay, and densify
        // the numeric edge properties into the typed read overlay.
        st.rebuild_csr();
        st.rebuild_edge_num();
        st
    }
}

/// Attempt to dictionary-encode a string column. `Ok(Column::Dict)` when the number
/// of DISTINCT present values stays under a cap (a categorical column — `dept`,
/// `city`, `status`); `Err((data, present))` hands the buffers back for a plain
/// `Str` column when the cardinality is too high for the encoding to pay (`name`, an
/// id, free text). The probe aborts the moment the dict crosses the cap, so a
/// high-cardinality column costs only the capped prefix, not a full scan.
#[allow(clippy::type_complexity)]
fn dict_encode(
    data: Vec<GStr>,
    present: Vec<bool>,
    nulls: Vec<bool>,
    cap: usize,
) -> Result<Column, (Vec<GStr>, Vec<bool>, Vec<bool>)> {
    // FNV over the string bytes — the build-time distinct-count lookup is the whole
    // cost of encoding, so the hasher matters; std's SipHash is DoS-hardened overkill
    // for interning our own ingested values.
    let mut dict: Vec<GStr> = Vec::new();
    let mut lookup: crate::exec::fnv::Map<GStr, u32> = crate::exec::fnv::Map::default();
    let mut codes = vec![0u32; data.len()];
    for (i, s) in data.iter().enumerate() {
        if !present[i] {
            continue;
        }
        let code = if let Some(&c) = lookup.get(s) {
            c
        } else {
            if dict.len() >= cap {
                return Err((data, present, nulls));
            }
            let c = dict.len() as u32;
            dict.push(s.clone());
            lookup.insert(s.clone(), c);
            c
        };
        codes[i] = code;
    }
    // Encode only when the values actually REPEAT (distinct ≤ half the rows). An
    // effectively-unique column (`name`, an email, free text) would spend a `u32`
    // per row AND a full dict for no dedup benefit and a slower indirected read, so
    // it stays `Str`. `dept`/`city`/`status`-shaped columns clear this easily.
    if dict.is_empty() || dict.len() * 2 > data.len() {
        return Err((data, present, nulls));
    }
    Ok(Column::Dict {
        dict,
        codes,
        present,
        nulls,
    })
}

/// Turn `(node, value)` pairs into the tightest typed column. Homogeneous
/// numeric/string/bool columns unbox; anything mixed falls to `Gen`.
fn materialize(pairs: Vec<(u32, Value)>, n: usize) -> Column {
    let all = |f: &dyn Fn(&Value) -> bool| pairs.iter().all(|(_, v)| f(v));
    if all(&|v| matches!(v, Value::Num(_))) {
        let mut col = Column::with_capacity_num(n);
        if let Column::Num { data, present, .. } = &mut col {
            for (i, v) in pairs {
                if let Value::Num(x) = v {
                    data[i as usize] = x;
                    present[i as usize] = true;
                }
            }
        }
        col
    } else if all(&|v| matches!(v, Value::Str(_))) {
        let mut data: Vec<GStr> = vec![GStr::from(""); n];
        let mut present = vec![false; n];
        for (i, v) in pairs {
            if let Value::Str(s) = v {
                data[i as usize] = s;
                present[i as usize] = true;
            }
        }
        // The config knob governs the bulk-load re-encode (`dict_encode_columns`); this
        // query-time build path uses the default ceiling.
        dict_encode(data, present, vec![false; n], 4096).unwrap_or_else(|(data, present, nulls)| {
            Column::Str {
                data,
                present,
                nulls,
            }
        })
    } else if all(&|v| matches!(v, Value::Bool(_))) {
        let mut data = vec![false; n];
        let mut present = vec![false; n];
        for (i, v) in pairs {
            if let Value::Bool(b) = v {
                data[i as usize] = b;
                present[i as usize] = true;
            }
        }
        Column::Bool {
            data,
            present,
            nulls: vec![false; n],
        }
    } else if let Some(kind) = homogeneous_temporal_kind(&pairs) {
        let mut data = vec![kind.zero(); n];
        let mut present = vec![false; n];
        for (i, v) in pairs {
            if let Value::Temporal(t) = v {
                data[i as usize] = t;
                present[i as usize] = true;
            }
        }
        Column::Temporal {
            kind,
            data,
            present,
            nulls: vec![false; n],
        }
    } else {
        let mut data = vec![Value::Null; n];
        let mut present = vec![false; n];
        for (i, v) in pairs {
            data[i as usize] = v;
            present[i as usize] = true;
        }
        Column::Gen { data, present }
    }
}

/// The single temporal kind shared by every pair, or `None` if any pair is
/// non-temporal or the kinds are mixed (→ a `Gen` column).
fn homogeneous_temporal_kind(pairs: &[(u32, Value)]) -> Option<crate::temporal::TemporalKind> {
    let mut kind = None;
    for (_, v) in pairs {
        let Value::Temporal(t) = v else {
            return None;
        };
        match kind {
            None => kind = Some(t.kind()),
            Some(k) if k == t.kind() => {}
            Some(_) => return None, // mixed kinds fall back to Gen
        }
    }
    kind
}

pub mod blocks;
#[cfg(test)]
mod tests;

/// `Store::edge_num_on_set`'s step over the fields it reads, so `set_edge_props` runs the SAME code per write
/// (item 2739): drop the key's overlay on a non-numeric value, update the cell when the overlay exists, or build
/// it from the map (which includes this write) when every present value is numeric.
fn edge_num_step(
    edge_num: &mut HashMap<String, (Vec<f64>, Vec<bool>)>,
    map: Option<&EdgeMap>,
    key: &str,
    eid: u32,
    n: usize,
) {
    let Some(Value::Num(x)) = map.and_then(|m| m.get(&eid)) else {
        edge_num.remove(key); // a non-numeric present value → not an overlay key
        return;
    };
    if let Some((data, present)) = edge_num.get_mut(key) {
        data[eid as usize] = *x;
        present[eid as usize] = true;
        return;
    }
    // First value for this key (or a re-promotion): build its arrays from the boxed
    // map, which now includes this write — only when EVERY present value is Num.
    if let Some(map) = map {
        if map.values().all(|v| matches!(v, Value::Num(_))) {
            let mut data = vec![0.0f64; n];
            let mut present = vec![false; n];
            for (&e, v) in map {
                if let Value::Num(x) = v {
                    data[e as usize] = *x;
                    present[e as usize] = true;
                }
            }
            edge_num.insert(key.to_string(), (data, present));
        }
    }
}

/// If `ext` is in the form the store mints (`prefix` then a decimal number with no leading zero), move `mint` past
/// that number, so a later mint cannot reproduce an id already in use (item 3722). A short scan that rejects at the
/// first non-digit, so an ordinary string id costs a comparison or two.
#[inline]
fn note_minted_form(mint: &mut u64, ext: &str, prefix: &str) {
    let Some(digits) = ext.strip_prefix(prefix) else {
        return;
    };
    let b = digits.as_bytes();
    if b.is_empty()
        || b.len() > 19
        || (b.len() > 1 && b[0] == b'0')
        || !b.iter().all(u8::is_ascii_digit)
    {
        return;
    }
    let n = b
        .iter()
        .fold(0u64, |acc, &d| acc * 10 + u64::from(d - b'0'));
    if n >= *mint {
        *mint = n + 1;
    }
}

/// `prefix` then `n` in decimal, written into `buf` (item 2747) — the synthesized external id of an inserted node
/// (`""`) or edge (`"e"`), without a heap `String`. `buf` holds any `u64` behind a prefix of up to 4 bytes.
fn synth_id<'b>(buf: &'b mut [u8; 24], prefix: &str, mut n: u64) -> &'b str {
    let mut digits = [0u8; 20];
    let mut d = digits.len();
    loop {
        d -= 1;
        digits[d] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    let p = prefix.len();
    buf[..p].copy_from_slice(prefix.as_bytes());
    let tail = &digits[d..];
    buf[p..p + tail.len()].copy_from_slice(tail);
    std::str::from_utf8(&buf[..p + tail.len()]).expect("ASCII digits")
}

#[cfg(test)]
thread_local! {
    /// How many unique checks took the index-backed touched-node path (item 2768).
    static UNIQUE_INDEXED_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// How many keyless chain counts `memo_count` answered from the memo (item 2794).
#[cfg(test)]
pub(crate) static COUNT_MEMO_HITS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
