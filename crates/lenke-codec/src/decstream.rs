//! Streaming DECODE: the mirror of [`stream`](crate::stream). A format decoder
//! walks the parsed JSON tree (which it keeps alive for the whole walk) and pushes
//! each element to a [`GraphSink`] as BORROWED views, instead of first building an
//! owned [`GraphData`](crate::GraphData) that the host then copies into its store.
//!
//! Why: `from_graph_data(deserialize(input))` materialized every value twice — once
//! as the codec's owned `Value` inside a `GraphData`, then again as the host's own
//! value — so a decode allocated a `String` per property before the host had even
//! seen it. A `DecVal` borrows the parsed tree, so a scalar property is handed over
//! with no allocation and the host makes exactly one value (its own).

use crate::json::{self, Json};
use crate::model::{GraphData, Value};
use crate::CodeResult;

/// A decoded property value BORROWED from the parsed JSON tree. Scalars borrow with
/// no allocation; the host sink turns each into its own value type as it inserts.
/// A nested list/map recurses, still borrowing every leaf string.
pub enum DecVal<'a> {
    Null,
    Bool(bool),
    Num(f64),
    Str(&'a str),
    Temporal { tag: &'a str, iso: &'a str },
    List(Vec<DecVal<'a>>),
    Map(Vec<(&'a str, DecVal<'a>)>),
}

/// The host implements this to receive decoded elements and build its graph
/// directly. `Err` aborts the decode with that [`CodecError`] (a strict missing
/// endpoint, a malformed temporal — whatever the host enforces). Endpoint order is
/// the document's; the host resolves `from`/`to` against the nodes it has seen.
pub trait GraphSink {
    fn node(&mut self, id: &str, labels: &[&str], props: &[(&str, DecVal<'_>)]) -> CodeResult<()>;
    fn edge(
        &mut self,
        id: Option<&str>,
        from: &str,
        to: &str,
        labels: &[&str],
        props: &[(&str, DecVal<'_>)],
    ) -> CodeResult<()>;
}

/// An owned [`Value`] viewed as a BORROWED [`DecVal`], and the reverse.
///
/// These two let a codec that already has an owned `decode` gain a streaming `decode_into`
/// without a second parser: the row walker becomes the only one, `decode_into` hands the sink
/// borrowed views of values it built for THAT ROW, and `decode` drives the same walker through
/// [`GraphDataSink`]. What disappears is the whole-document `Vec<Node>` and the second traversal
/// the engine's `from_graph_data` made over it — which for csv was ~60ms of a 119ms decode.
pub(crate) fn value_to_decval(v: &Value) -> DecVal<'_> {
    match v {
        Value::Null => DecVal::Null,
        Value::Bool(b) => DecVal::Bool(*b),
        Value::Num(n) => DecVal::Num(*n),
        Value::Str(s) => DecVal::Str(s),
        Value::Temporal { tag, iso } => DecVal::Temporal { tag, iso },
        Value::List(items) => DecVal::List(items.iter().map(value_to_decval).collect()),
        Value::Map(pairs) => DecVal::Map(
            pairs
                .iter()
                .map(|(k, x)| (k.as_str(), value_to_decval(x)))
                .collect(),
        ),
    }
}

pub(crate) fn decval_to_value(v: &DecVal<'_>) -> Value {
    match v {
        DecVal::Null => Value::Null,
        DecVal::Bool(b) => Value::Bool(*b),
        DecVal::Num(n) => Value::Num(*n),
        DecVal::Str(s) => Value::Str((*s).to_string()),
        DecVal::Temporal { tag, iso } => Value::Temporal {
            tag: (*tag).to_string(),
            iso: (*iso).to_string(),
        },
        DecVal::List(items) => Value::List(items.iter().map(decval_to_value).collect()),
        DecVal::Map(pairs) => Value::Map(
            pairs
                .iter()
                .map(|(k, x)| ((*k).to_string(), decval_to_value(x)))
                .collect(),
        ),
    }
}

/// A [`GraphSink`] that collects into a [`GraphData`], so one streaming walker can serve both
/// the streaming and the owned entry point. Never errors.
#[derive(Default)]
pub(crate) struct GraphDataSink {
    pub data: GraphData,
}

impl GraphSink for GraphDataSink {
    fn node(&mut self, id: &str, labels: &[&str], props: &[(&str, DecVal<'_>)]) -> CodeResult<()> {
        self.data.nodes.push(crate::model::Node {
            id: id.to_string(),
            labels: labels.iter().map(|l| (*l).to_string()).collect(),
            props: props
                .iter()
                .map(|(k, v)| ((*k).to_string(), decval_to_value(v)))
                .collect(),
        });

        Ok(())
    }

    fn edge(
        &mut self,
        id: Option<&str>,
        from: &str,
        to: &str,
        labels: &[&str],
        props: &[(&str, DecVal<'_>)],
    ) -> CodeResult<()> {
        self.data.edges.push(crate::model::Edge {
            id: id.map(str::to_string),
            from: from.to_string(),
            to: to.to_string(),
            labels: labels.iter().map(|l| (*l).to_string()).collect(),
            props: props
                .iter()
                .map(|(k, v)| ((*k).to_string(), decval_to_value(v)))
                .collect(),
        });

        Ok(())
    }
}

/// A parsed JSON value as a BORROWED [`DecVal`] — the streaming twin of
/// `json_to_value`. A non-finite number → `Null`; a single-key `{"@date":…}` → a
/// tagged temporal; any other object → a map. Leaf strings point into the tree.
pub(crate) fn json_to_decval<'a>(j: &'a Json<'a>) -> DecVal<'a> {
    match j {
        Json::Null => DecVal::Null,
        Json::Bool(b) => DecVal::Bool(*b),
        Json::Num(n) => {
            if n.is_finite() {
                DecVal::Num(*n)
            } else {
                DecVal::Null
            }
        }
        Json::Str(s) => DecVal::Str(s.as_ref()),
        Json::Arr(a) => DecVal::List(a.iter().map(json_to_decval).collect()),
        Json::Obj(pairs) => match json::temporal_from_pairs_ref(pairs) {
            Some((tag, iso)) => DecVal::Temporal { tag, iso },
            None => DecVal::Map(
                pairs
                    .iter()
                    .map(|(k, v)| (json::unescape_record_key(k.as_ref()), json_to_decval(v)))
                    .collect(),
            ),
        },
    }
}

/// Decode `input` in a STREAMING format, pushing elements to `sink`. Only formats
/// with a borrowed decoder route here (pg-json today; graphson next) — the host
/// keeps the owned-`GraphData` path for the rest, where the copy is unavoidable
/// anyway (csv is columnar). Returns `false` if `format` has no streaming decoder,
/// so the host can fall back without a second format table.
pub fn deserialize_into(
    input: &str,
    format: &str,
    sink: &mut dyn GraphSink,
) -> Option<CodeResult<()>> {
    match format {
        "pg-json" => Some(crate::pg_json::decode_into(input, sink)),
        "graphson" => Some(crate::graphson::decode_into(input, sink)),
        "pg-text" => Some(crate::pg_text::decode_into(input, sink)),
        "csv" => Some(crate::csv::decode_into(input, sink)),
        // Every textual format now streams; nothing falls back to the `GraphData` bridge.
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /*
     * Item 2561: `value_to_decval` and `decval_to_value` are exact inverses, and the ONLY thing
     * exercising them is a composition (csv's streaming decode runs a value through both). So the
     * mutant table splits perfectly:
     *
     *     tag/iso swapped, value_to_decval ONLY       codec 1  engine 0   caught
     *     tag/iso swapped, decval_to_value ONLY       codec 1  engine 0   caught
     *     tag/iso swapped in BOTH                     codec 0  engine 0   SURVIVED
     *     Bool negated, value_to_decval ONLY          codec 1  engine 0   caught
     *     Bool negated, decval_to_value ONLY          codec 1  engine 0   caught
     *     Bool negated in BOTH                        codec 0  engine 0   SURVIVED
     *     every Str becomes empty, value_to_decval    codec 7  engine 0   caught
     *
     * A boolean negation and a tag/iso transposition are SELF-INVERSE, so applying either to both
     * halves composes to the identity and cancels by construction. No round trip can see it, and a
     * transposed temporal hands every consumer the ISO string as the kind tag.
     *
     * Note the engine column: `decval_to_value` is called 5 times in the ENGINE's `codec.rs` and
     * nowhere else outside this file, yet no engine test notices any of these — not even emptying
     * every string. Pinning the pair here closes the drift for both callers.
     *
     * So each arm is asserted LITERALLY, in both directions, never against the other half.
     */

    /// A `DecVal` rendered as a plain string. `DecVal` derives neither `Debug` nor `PartialEq`, and
    // a renderer local to the test keeps the expectations outside the code under test.
    fn describe(v: &DecVal<'_>) -> String {
        match v {
            DecVal::Null => "null".to_string(),
            DecVal::Bool(b) => format!("bool:{b}"),
            DecVal::Num(n) => format!("num:{n}"),
            DecVal::Str(s) => format!("str:{s}"),
            DecVal::Temporal { tag, iso } => format!("temporal:tag={tag},iso={iso}"),
            DecVal::List(items) => {
                let inner: Vec<String> = items.iter().map(describe).collect();
                format!("list[{}]", inner.join("|"))
            }
            DecVal::Map(pairs) => {
                let inner: Vec<String> = pairs
                    .iter()
                    .map(|(k, x)| format!("{k}={}", describe(x)))
                    .collect();
                format!("map{{{}}}", inner.join("|"))
            }
        }
    }

    fn temporal(tag: &str, iso: &str) -> Value {
        Value::Temporal {
            tag: tag.to_string(),
            iso: iso.to_string(),
        }
    }

    #[test]
    fn every_owned_variant_borrows_to_the_literal_shape() {
        // (the owned value, exactly what the borrowed view must render as)
        let rows: Vec<(Value, &str)> = vec![
            (Value::Null, "null"),
            (Value::Bool(true), "bool:true"),
            (Value::Bool(false), "bool:false"),
            (Value::Num(42.0), "num:42"),
            (Value::Num(-3.5), "num:-3.5"),
            (Value::Str("ann".to_string()), "str:ann"),
            (Value::Str(String::new()), "str:"),
            // The transposition a both-sides mutant hides: the TAG is the kind, the ISO is the
            // instant, and they are not interchangeable.
            (
                temporal("date", "2024-01-15"),
                "temporal:tag=date,iso=2024-01-15",
            ),
            (
                temporal("duration", "PT1H"),
                "temporal:tag=duration,iso=PT1H",
            ),
            (
                Value::List(vec![Value::Num(1.0), Value::Bool(true), Value::Null]),
                "list[num:1|bool:true|null]",
            ),
            (Value::List(Vec::new()), "list[]"),
            (
                Value::Map(vec![
                    ("k".to_string(), Value::Num(2.0)),
                    ("b".to_string(), Value::Bool(false)),
                ]),
                "map{k=num:2|b=bool:false}",
            ),
            (Value::Map(Vec::new()), "map{}"),
            // Nesting, so the recursive arms cannot drift either.
            (
                Value::List(vec![Value::Map(vec![(
                    "t".to_string(),
                    temporal("localtime", "10:30:00"),
                )])]),
                "list[map{t=temporal:tag=localtime,iso=10:30:00}]",
            ),
        ];

        for (owned, expected) in &rows {
            assert_eq!(
                describe(&value_to_decval(owned)),
                *expected,
                "the borrowed view of {owned:?} is wrong",
            );
        }

        // Anti-vacuity: the renderings must be distinct, or a `describe` collapsing everything to
        // one string would satisfy every row above.
        let mut seen: Vec<&str> = rows.iter().map(|(_, e)| *e).collect();
        seen.sort_unstable();
        let before = seen.len();
        seen.dedup();
        assert_eq!(seen.len(), before, "two rows expect the same rendering");
    }

    #[test]
    fn every_borrowed_variant_owns_back_to_the_literal_value() {
        // Built as `DecVal` DIRECTLY — not via `value_to_decval` — so this direction is asserted on
        // its own rather than against its inverse.
        assert_eq!(decval_to_value(&DecVal::Null), Value::Null);
        assert_eq!(decval_to_value(&DecVal::Bool(true)), Value::Bool(true));
        assert_eq!(decval_to_value(&DecVal::Bool(false)), Value::Bool(false));
        assert_eq!(decval_to_value(&DecVal::Num(42.0)), Value::Num(42.0));
        assert_eq!(
            decval_to_value(&DecVal::Str("ann")),
            Value::Str("ann".to_string()),
        );
        assert_eq!(
            decval_to_value(&DecVal::Temporal {
                tag: "date",
                iso: "2024-01-15",
            }),
            temporal("date", "2024-01-15"),
            "the tag and the iso must not be transposed",
        );
        assert_eq!(
            decval_to_value(&DecVal::List(vec![DecVal::Num(1.0), DecVal::Null])),
            Value::List(vec![Value::Num(1.0), Value::Null]),
        );
        assert_eq!(
            decval_to_value(&DecVal::Map(vec![
                ("k", DecVal::Num(2.0)),
                (
                    "t",
                    DecVal::Temporal {
                        tag: "duration",
                        iso: "PT1H"
                    }
                ),
            ])),
            Value::Map(vec![
                ("k".to_string(), Value::Num(2.0)),
                ("t".to_string(), temporal("duration", "PT1H")),
            ]),
        );

        // The control: a temporal built the WRONG way round does NOT equal the right one, so the
        // row above is a real constraint rather than a tautology.
        assert_ne!(
            decval_to_value(&DecVal::Temporal {
                tag: "2024-01-15",
                iso: "date",
            }),
            temporal("date", "2024-01-15"),
        );
    }
}
