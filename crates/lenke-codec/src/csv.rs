//! CSV codec over the neutral model — a faithful port of the now-removed
//! lenke-core's `codec::csv`, retyped to [`GraphData`]/[`Value`]. A Neo4j-`admin-import`-style
//! pair of typed CSVs (nodes + edges) joined by a `=== EDGES ===` sentinel line.
//!
//! **nodes** columns: `id`, `:LABEL` (label set, `;`-joined), then one typed
//! column per property key (`key:string|integer|float|boolean|<temporal>`, lists
//! as `key:integer[]`). **edges** columns: `id`, `:START_ID`, `:END_ID`, `:TYPE`,
//! then the same typed property columns.
//!
//! Faithfully ported hard parts: null / empty-string / absent are three distinct
//! on-wire states (absent = empty unquoted cell; null = `\N`; present `""` =
//! quoted empty); a heterogeneous cell carries an inline `\T<code>:` type
//! override; RFC-4180 quoting; list elements escape `;`/`\`; spreadsheet-formula
//! neutralization. Temporal cells decode to `Value::Temporal{tag, iso}` WITHOUT
//! validating the ISO string — the host validates when it builds its graph.

use crate::model::{GraphData, Value};
use crate::{is_intish, js_number};
use std::borrow::Cow;

use crate::decstream::{DecVal, GraphSink};
use crate::CodeResult;
use std::collections::{HashMap, HashSet};

const NULL_TOKEN: &str = "\\N";
const LIST_SEP: char = ';';
const OVERRIDE_PREFIX: &str = "\\T";
const NULL_ELEMENT_CODE: &str = "n";
const EDGES_MARKER: &str = "=== EDGES ===";
/// The marker between the nodes and edges sections. Public because a streaming caller encodes
/// the two sections separately and has to join them; a generic wrapper that hid it could not be
/// written without fighting higher-ranked lifetimes on the two emit callbacks.
pub const SEPARATOR: &str = "\n=== EDGES ===\n";

// --------------------------------------------------------------- column types ---

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scalar {
    Str,
    Int,
    Float,
    Bool,
    Date,
    Time,
    DateTime,
    ZonedTime,
    ZonedDateTime,
    Duration,
}

impl Scalar {
    fn as_str(self) -> &'static str {
        match self {
            Self::Str => "string",
            Self::Int => "integer",
            Self::Float => "float",
            Self::Bool => "boolean",
            Self::Date => "date",
            Self::Time => "localtime",
            Self::DateTime => "datetime",
            Self::ZonedTime => "zoned_time",
            Self::ZonedDateTime => "zoned_datetime",
            Self::Duration => "duration",
        }
    }
    fn from_str(s: &str) -> Self {
        match s {
            "integer" => Self::Int,
            "float" => Self::Float,
            "boolean" => Self::Bool,
            "date" => Self::Date,
            "localtime" => Self::Time,
            "datetime" => Self::DateTime,
            "zoned_time" => Self::ZonedTime,
            "zoned_datetime" => Self::ZonedDateTime,
            "duration" => Self::Duration,
            _ => Self::Str,
        }
    }
    fn code(self) -> char {
        match self {
            Self::Str => 's',
            Self::Int => 'i',
            Self::Float => 'f',
            Self::Bool => 'b',
            Self::Date => 'd',
            Self::Time => 'l',
            Self::DateTime => 't',
            Self::ZonedTime => 'w',
            Self::ZonedDateTime => 'z',
            Self::Duration => 'u',
        }
    }
    fn from_code(c: &str) -> Self {
        match c {
            "i" => Self::Int,
            "f" => Self::Float,
            "b" => Self::Bool,
            "d" => Self::Date,
            "l" => Self::Time,
            "t" => Self::DateTime,
            "w" => Self::ZonedTime,
            "z" => Self::ZonedDateTime,
            "u" => Self::Duration,
            _ => Self::Str,
        }
    }
    /// The kind tag for a temporal scalar type, or `None` for a non-temporal type.
    fn temporal_tag(self) -> Option<&'static str> {
        match self {
            Self::Date => Some("date"),
            Self::Time => Some("localtime"),
            Self::DateTime => Some("datetime"),
            Self::ZonedTime => Some("zoned_time"),
            Self::ZonedDateTime => Some("zoned_datetime"),
            Self::Duration => Some("duration"),
            _ => None,
        }
    }
    /// A temporal kind tag → its scalar type (the inverse of [`temporal_tag`]).
    fn from_temporal_tag(tag: &str) -> Self {
        match tag {
            "localtime" => Self::Time,
            "datetime" => Self::DateTime,
            "zoned_time" => Self::ZonedTime,
            "zoned_datetime" => Self::ZonedDateTime,
            "duration" => Self::Duration,
            _ => Self::Date, // "date"
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct ColType {
    scalar: Scalar,
    list: bool,
}

fn scalar_of(v: &Value) -> Scalar {
    match v {
        Value::Bool(_) => Scalar::Bool,
        Value::Num(x) => {
            if is_intish(*x) {
                Scalar::Int
            } else {
                Scalar::Float
            }
        }
        Value::Temporal { tag, .. } => Scalar::from_temporal_tag(tag),
        _ => Scalar::Str,
    }
}

/// The scalar type to attribute to a list element (null / nested list → string).
fn scalar_of_element(el: &Value) -> Scalar {
    match el {
        Value::Null | Value::List(_) => Scalar::Str,
        other => scalar_of(other),
    }
}

fn infer_column(v: &Value) -> ColType {
    match v {
        Value::List(elems) => {
            let scalar = match elems.first() {
                Some(first) if !matches!(first, Value::Null | Value::List(_)) => scalar_of(first),
                _ => Scalar::Str,
            };
            ColType { scalar, list: true }
        }
        other => ColType {
            scalar: scalar_of(other),
            list: false,
        },
    }
}

fn column_header(key: &str, t: ColType) -> String {
    format!(
        "{}:{}{}",
        guard_field(key),
        t.scalar.as_str(),
        if t.list { "[]" } else { "" }
    )
}

fn header_line(cells: &[String]) -> String {
    cells
        .iter()
        .map(|c| quote_field(c))
        .collect::<Vec<_>>()
        .join(",")
}

/// Leading chars a spreadsheet reads as a formula (`= + - @`, plus TAB/CR).
fn starts_with_formula(s: &str) -> bool {
    matches!(s.chars().next(), Some('=' | '+' | '-' | '@' | '\t' | '\r'))
}

fn parse_header(header: &str) -> (String, ColType) {
    let colon = header.rfind(':').unwrap_or(header.len());
    let key = unguard_field(&header[..colon]);
    let mut type_part = if colon < header.len() {
        &header[colon + 1..]
    } else {
        ""
    };
    let list = type_part.ends_with("[]");
    if list {
        type_part = &type_part[..type_part.len() - 2];
    }
    (
        key,
        ColType {
            scalar: Scalar::from_str(type_part),
            list,
        },
    )
}

fn type_code(t: ColType) -> String {
    format!("{}{}", t.scalar.code(), if t.list { "[]" } else { "" })
}

// ------------------------------------------------ scalar (de)serialization ---

fn num_str(x: f64) -> String {
    if x.is_finite() {
        js_number(x)
    } else {
        "null".to_string()
    }
}

/// One scalar's raw (pre-quoting) text, of the given column scalar type.
fn scalar_to_raw(scalar: Scalar, v: &Value) -> String {
    if scalar == Scalar::Bool {
        return match v {
            Value::Bool(true) => "true".to_string(),
            _ => "false".to_string(),
        };
    }
    match v {
        Value::Num(x) => num_str(*x),
        Value::Str(s) => s.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Temporal { iso, .. } => iso.to_string(),
        _ => String::new(),
    }
}

fn raw_to_scalar(scalar: Scalar, raw: &str) -> Value {
    if let Some(tag) = scalar.temporal_tag() {
        // The ISO string is not validated here — the host validates on build.
        return Value::Temporal {
            tag: tag.to_string(),
            iso: raw.to_string(),
        };
    }
    match scalar {
        Scalar::Bool => Value::Bool(raw == "true"),
        // A foreign "inf"/"-inf"/"nan" parses in Rust but is NaN under JS Number();
        // filter to finite so both decoders agree (our encoder never writes these).
        Scalar::Int | Scalar::Float => Value::Num(
            raw.parse::<f64>()
                .ok()
                .filter(|n| n.is_finite())
                .unwrap_or(f64::NAN),
        ),
        _ => Value::Str(raw.to_string()),
    }
}

fn escape_element(s: &str) -> String {
    s.replace('\\', "\\\\").replace(';', "\\;")
}

/// Prefix a raw field that would otherwise read as an escape or spreadsheet
/// formula (a leading `\` or a formula char); `unguard_field` strips one leading `\`.
fn guard_field(s: &str) -> Cow<'_, str> {
    if s.starts_with('\\') || starts_with_formula(s) {
        Cow::Owned(format!("\\{s}"))
    } else {
        // The OVERWHELMINGLY common case, and it used to allocate: `s.to_string()` ran once per
        // fixed field, so four times per edge row — 3,200,000 `String`s on the bench fixture, all
        // of them a copy of a borrow the caller already held. Byte-identical by construction: the
        // guarded branch is untouched and this one returns the same text (item 705).
        Cow::Borrowed(s)
    }
}

fn unguard_field(s: &str) -> String {
    s.strip_prefix('\\').unwrap_or(s).to_string()
}

/// Neutralize an already-escaped label / string list element (only a leading
/// formula char needs guarding; the body already doubled a leading `\`).
fn guard_element(escaped: String) -> String {
    if starts_with_formula(&escaped) {
        format!("\\{escaped}")
    } else {
        escaped
    }
}

/// Split a list cell on unescaped `;`, unescaping `\;` and `\\` inline.
fn split_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(n) = chars.next() {
                cur.push(n);
            }
        } else if c == LIST_SEP {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    out.push(cur);
    out
}

fn element_to_raw(elem_scalar: Scalar, el: &Value) -> String {
    if matches!(el, Value::Null) {
        return escape_element(&format!("{OVERRIDE_PREFIX}{NULL_ELEMENT_CODE}:"));
    }
    let actual = scalar_of_element(el);
    let raw = scalar_to_raw(actual, el);
    if actual == elem_scalar {
        // A genuine string whose value begins with the override prefix `\T` would, once
        // escaped, be indistinguishable from a real type-override on decode. Emit it as
        // an explicit `\Ts:` string-code override, which decodes back to the literal.
        // (The TS csv codec has the matching branch, so the wire stays byte-identical.)
        if actual == Scalar::Str && raw.starts_with(OVERRIDE_PREFIX) {
            return escape_element(&format!("{OVERRIDE_PREFIX}{}:{}", Scalar::Str.code(), raw));
        }
        let body = escape_element(&raw);
        if actual == Scalar::Str {
            guard_element(body)
        } else {
            body
        }
    } else {
        escape_element(&format!("{OVERRIDE_PREFIX}{}:{}", actual.code(), raw))
    }
}

fn raw_to_element(elem_scalar: Scalar, part: &str) -> Value {
    if let Some(rest) = part.strip_prefix(OVERRIDE_PREFIX) {
        if let Some(colon) = rest.find(':') {
            let code = &rest[..colon];
            if code == NULL_ELEMENT_CODE {
                return Value::Null;
            }
            return raw_to_scalar(Scalar::from_code(code), &rest[colon + 1..]);
        }
    }
    raw_to_scalar(elem_scalar, part)
}

fn value_to_raw(t: ColType, v: &Value) -> String {
    if t.list {
        if let Value::List(elems) = v {
            return elems
                .iter()
                .map(|el| element_to_raw(t.scalar, el))
                .collect::<Vec<_>>()
                .join(";");
        }
        return String::new();
    }
    scalar_to_raw(t.scalar, v)
}

fn raw_to_value(t: ColType, raw: &str) -> Value {
    if t.list {
        if raw.is_empty() {
            return Value::List(Vec::new());
        }
        return Value::List(
            split_list(raw)
                .iter()
                .map(|p| raw_to_element(t.scalar, p))
                .collect(),
        );
    }
    raw_to_scalar(t.scalar, raw)
}

// ---------------------------------------------------------- cell (de)coding ---

struct Encoded {
    raw: String,
    force_quote: bool,
}

fn encode_cell(column: ColType, v: &Value) -> Encoded {
    if matches!(v, Value::Null) {
        return Encoded {
            raw: NULL_TOKEN.to_string(),
            force_quote: false,
        };
    }
    let actual = infer_column(v);
    if actual == column {
        if column.scalar == Scalar::Str && !column.list {
            let s = match v {
                Value::Str(s) => s.to_string(),
                _ => String::new(),
            };
            let raw = if s.starts_with('\\') || starts_with_formula(&s) {
                format!("\\{s}")
            } else {
                s
            };
            return Encoded {
                raw,
                force_quote: true,
            };
        }
        let raw = value_to_raw(column, v);
        let force = raw.is_empty();
        return Encoded {
            raw,
            force_quote: force,
        };
    }
    let raw = format!(
        "{OVERRIDE_PREFIX}{}:{}",
        type_code(actual),
        value_to_raw(actual, v)
    );
    Encoded {
        raw,
        force_quote: false,
    }
}

/// `None` = absent (key not on this element).
fn decode_cell(column: ColType, cell: &Cell) -> Option<Value> {
    let text = &cell.text;
    if !cell.quoted && text.is_empty() {
        return None; // absent
    }
    let sentinel = text.starts_with('\\') && !text.starts_with("\\\\");
    if sentinel && text == NULL_TOKEN {
        return Some(Value::Null);
    }
    if sentinel {
        if let Some(rest) = text.strip_prefix(OVERRIDE_PREFIX) {
            if let Some(colon) = rest.find(':') {
                let mut code = &rest[..colon];
                let list = code.ends_with("[]");
                if list {
                    code = &code[..code.len() - 2];
                }
                let ot = ColType {
                    scalar: Scalar::from_code(code),
                    list,
                };
                return Some(raw_to_value(ot, &rest[colon + 1..]));
            }
        }
    }
    if column.scalar == Scalar::Str && !column.list {
        return Some(Value::Str(
            text.strip_prefix('\\').unwrap_or(text).to_string(),
        ));
    }
    Some(raw_to_value(column, text))
}

// -------------------------------------------------------- RFC-4180 plumbing ---

struct Cell<'a> {
    text: Cow<'a, str>,
    quoted: bool,
}

fn quote_field(raw: &str) -> String {
    let mut out = String::new();
    quote_field_into(&mut out, raw);
    out
}

/// Append `s`, doubling any `"` — the RFC-4180 body of an already-quoted field.
///
/// The caller used to reach for `str::replace`, which ALLOCATES UNCONDITIONALLY: a fresh
/// String per cell even when there was no quote to double, which is the common case. A `Str`
/// column always sets `force_quote`, so on the cross-engine bench's two string columns that
/// was 400,000 Strings per encode for nothing.
fn push_doubling_quotes(out: &mut String, s: &str) {
    if !s.as_bytes().contains(&b'"') {
        out.push_str(s);

        return;
    }
    for ch in s.chars() {
        if ch == '"' {
            out.push_str("\"\"");
        } else {
            out.push(ch);
        }
    }
}

/// One cell's quoted text, straight into `out`.
///
/// Byte-identical to the `encode_cell` + quote pair it replaces, with a fast path for the
/// commonest cell there is: a string in a string column. That path used to allocate TWICE —
/// `scalar_to_raw` cloned the value into `Encoded::raw`, then `replace` cloned it again — and
/// now writes through. Everything else still goes through `encode_cell`, including the
/// `actual != column` mismatch branch.
fn write_cell(out: &mut String, t: ColType, v: &Value) {
    if t.scalar == Scalar::Str && !t.list && !matches!(v, Value::Null) {
        if let Value::Str(text) = v {
            if infer_column(v) == t {
                // `force_quote` is always true here, and the escape prefix goes on BEFORE the
                // quote doubling — a `\\` is not a `"`, so prefix-then-double is the same
                // bytes as the old build-then-double.
                out.push('"');
                if text.starts_with('\\') || starts_with_formula(text) {
                    out.push('\\');
                }
                push_doubling_quotes(out, text);
                out.push('"');

                return;
            }
        }
    }

    let enc = encode_cell(t, v);

    if enc.force_quote {
        out.push('"');
        push_doubling_quotes(out, &enc.raw);
        out.push('"');
    } else {
        quote_field_into(out, &enc.raw);
    }
}

/// `quote_field` straight into an existing buffer.
///
/// The owned form allocated A STRING PER FIELD purely to be appended to `out`, and in the
/// common case — no comma, quote, newline or list separator — that allocation was a verbatim
/// copy (`raw.to_string()`). On the cross-engine bench's 200,000-node CSV encode that is on the
/// order of a million Strings created and dropped for nothing, which is why native's `encode
/// csv` sat at 1.03x against pure TypeScript while every other codec managed 1.8-5.2x, and why
/// the wasm build was actually SLOWER than TypeScript there (0.89x).
///
/// Byte-for-byte the same output: the same `needs` test, the same doubling of `"`, the same
/// surrounding quotes.
fn quote_field_into(out: &mut String, raw: &str) {
    let needs = raw
        .bytes()
        .any(|b| b == b',' || b == b'"' || b == b'\n' || b == b'\r' || b == LIST_SEP as u8);
    if !needs {
        out.push_str(raw);
        return;
    }
    out.push('"');
    for ch in raw.chars() {
        if ch == '"' {
            out.push_str("\"\"");
        } else {
            out.push(ch);
        }
    }
    out.push('"');
}

/// Single-pass RFC-4180 parser. Each cell carries whether it was quoted, and BORROWS the input
/// whenever it can.
///
/// Two things were measured away here, and only the second one mattered:
///
/// - It began with `let chars: Vec<char> = input.chars().collect()`, materializing the whole
///   document as four bytes a character before parsing started — ~25 MB for the 6.2 MB csv the
///   cross-engine bench decodes. Removing it, and appending whole RUNS between structural bytes
///   instead of one `char` at a time, measured FLAT: parse 79.7ms against 80.4ms. Kept anyway
///   because it is the simpler shape and it is what makes the borrowing below possible.
/// - Every cell owned a `String` (`std::mem::take(&mut field)`), so the parse allocated once per
///   CELL — about a million for that document. THAT is the cost.
///
/// A field is borrowable when its content is exactly one contiguous run of the input: an
/// unquoted field, or a quoted one with no `""` escape inside, which is nearly all of them (a
/// `Str` column always quotes, and escapes are rare). A field assembled from several runs — one
/// opening a quote mid-way, one with an escape, one with a `\r` dropped out of it — promotes to
/// an owned `String` at the moment it stops being a single span, so the rare shape still costs
/// exactly what it used to and nothing before that point is wasted.
///
/// Every structural character (`"`, `,`, `\r`, `\n`) is ASCII and a UTF-8 continuation byte is
/// never ASCII, so scanning `input.as_bytes()` and slicing at those positions always lands on a
/// char boundary. Semantics are unchanged, including the two odd ones: a `"` opening mid-field
/// switches on quoting for the rest of that field, and a `\r` outside quotes is dropped wherever
/// it appears.
fn parse_csv(input: &str) -> Vec<Vec<Cell<'_>>> {
    let b = input.as_bytes();
    let n = b.len();
    let mut rows: Vec<Vec<Cell<'_>>> = Vec::new();
    let mut row: Vec<Cell<'_>> = Vec::new();
    // The field under construction: at most one borrowable span, or an owned buffer once it
    // stops being a single span.
    let mut span: Option<(usize, usize)> = None;
    let mut owned: Option<String> = None;
    let mut quoted = false;
    let mut in_quotes = false;
    let mut i = 0usize;

    /// Append a run of the input to the field, borrowing while it is still one span.
    macro_rules! push_run {
        ($from:expr, $to:expr) => {{
            let (from, to) = ($from, $to);
            if from < to {
                if let Some(buf) = owned.as_mut() {
                    buf.push_str(&input[from..to]);
                } else if span.is_none() {
                    span = Some((from, to));
                } else {
                    let (s0, s1) = span.take().unwrap_or((0, 0));
                    let mut buf = String::with_capacity((s1 - s0) + (to - from));
                    buf.push_str(&input[s0..s1]);
                    buf.push_str(&input[from..to]);
                    owned = Some(buf);
                }
            }
        }};
    }

    /// Force the field into an owned buffer — a `""` escape has to be rewritten.
    macro_rules! push_char {
        ($c:expr) => {{
            let buf = owned.get_or_insert_with(|| {
                let (s0, s1) = span.take().unwrap_or((0, 0));
                let mut b = String::with_capacity((s1 - s0) + 1);
                b.push_str(&input[s0..s1]);
                b
            });
            buf.push($c);
        }};
    }

    macro_rules! end_field {
        () => {{
            let text = match owned.take() {
                Some(buf) => Cow::Owned(buf),
                None => match span.take() {
                    Some((s0, s1)) => Cow::Borrowed(&input[s0..s1]),
                    None => Cow::Borrowed(""),
                },
            };
            row.push(Cell { text, quoted });
            quoted = false;
        }};
    }

    while i < n {
        if in_quotes {
            let start = i;
            while i < n && b[i] != b'"' {
                i += 1;
            }
            push_run!(start, i);
            if i < n {
                if b.get(i + 1) == Some(&b'"') {
                    push_char!('"');
                    i += 2;
                } else {
                    in_quotes = false;
                    i += 1;
                }
            }
            continue;
        }

        let start = i;
        while i < n && !matches!(b[i], b'"' | b',' | b'\r' | b'\n') {
            i += 1;
        }
        push_run!(start, i);
        if i >= n {
            break;
        }
        match b[i] {
            b'"' => {
                quoted = true;
                in_quotes = true;
            }
            b',' => end_field!(),
            b'\r' => {}
            _ => {
                // `\n`
                end_field!();
                rows.push(std::mem::take(&mut row));
            }
        }
        i += 1;
    }
    let pending = owned.is_some() || span.is_some();
    if pending || quoted || !row.is_empty() {
        // The trailing field, written out rather than via `end_field!` so the macro's
        // `quoted` reset is not a dead store here — nothing reads it after the loop.
        let text = match owned.take() {
            Some(buf) => Cow::Owned(buf),
            None => match span.take() {
                Some((s0, s1)) => Cow::Borrowed(&input[s0..s1]),
                None => Cow::Borrowed(""),
            },
        };

        row.push(Cell { text, quoted });
        rows.push(row);
    }
    rows
}

// ---------------------------------------- column-set computation (encode) ---

/// One element's properties as BORROWED pairs. Both drivers — the `GraphData` one and the
/// engine's store one — can produce this, which is what lets a single row writer and a single
/// column discovery serve both without a second implementation of the csv layout.
type Bag<'a> = &'a [(&'a str, &'a Value)];

fn bag_get<'a>(bag: Bag<'a>, key: &str) -> Option<&'a Value> {
    bag.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

/// `types` arrives RESOLVED and positional, zipped with `keys`, rather than as the
/// `HashMap<String, ColType>` it is built in: the map form meant hashing a key string once per
/// cell per row — 600,000 lookups for the bench's 200,000 nodes at three properties each — to
/// re-derive something fixed for the whole encode.
fn write_row(out: &mut String, fixed: &[&str], keys: &[String], types: &[ColType], bag: Bag<'_>) {
    for (i, f) in fixed.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        quote_field_into(out, f);
    }
    for (key, t) in keys.iter().zip(types) {
        out.push(',');
        match bag_get(bag, key) {
            None => {}
            Some(v) => write_cell(out, *t, v),
        }
    }
}

/// Join a label set into a `;`-separated cell, escaping `;`/`\`/formula per label.
fn join_labels<'a>(labels: &'a [&'a str]) -> Cow<'a, str> {
    // ONE label that needs neither escaping nor guarding is the overwhelmingly common shape, and
    // it used to cost four allocations: two `str::replace` in `escape_element` (both allocate
    // unconditionally, whether or not there is anything to replace), the `Vec` from `collect`, and
    // the `join`. ~4,800,000 of them per encode on the bench fixture. BYTE-IDENTICAL for this
    // case by construction: `escape_element` returns the input unchanged when it holds no `\\` and
    // no `;`, `guard_element` returns it unchanged when it does not lead with a formula char, and
    // joining one element is that element. Item 707; the ablation that priced this stage at 18% of
    // the encode is item 706.
    if let [one] = labels {
        if !one.contains('\\') && !one.contains(';') && !starts_with_formula(one) {
            return Cow::Borrowed(one);
        }
    }

    Cow::Owned(
        labels
            .iter()
            .map(|l| guard_element(escape_element(l)))
            .collect::<Vec<_>>()
            .join(";"),
    )
}

/// A row must carry at least the fixed leading columns — `id` + `:LABEL` for a node, and
/// `id` + `:START_ID` + `:END_ID` + `:TYPE` for an edge — before any property columns.
///
/// Item 2538: the decoder read those positions with `.unwrap_or("")`, so a SHORT row was filled
/// with empty strings instead of rejected. Measured against the TS codec, which has exactly this
/// check (`requireFixedColumns`): a node header of `:LABEL` alone with a data row `P` made this
/// engine build a node with `id: "P"` and NO labels — the label silently promoted to the id —
/// where TS raises `E_INVALID_VALUE`. The message and code mirror the TS side deliberately.
///
/// This is the NARROW rule TS applies. It deliberately does NOT validate the header's NAMES: a
/// header row of `a,P` with no data rows is accepted by both engines, and a row with FEWER columns
/// than the header (but at least the fixed prefix) is also accepted by both. Tightening further
/// here would have created a NEW divergence rather than closing one.
fn require_fixed_columns(row: &[Cell], fixed: usize, kind: &str) -> CodeResult<()> {
    if row.len() < fixed {
        return Err(crate::CodecError::new(
            crate::codes::INVALID_VALUE,
            format!(
                "csv: malformed {kind} row — expected at least {fixed} columns, got {}",
                row.len()
            ),
        ));
    }

    Ok(())
}

fn split_labels(text: &str) -> Vec<String> {
    if text.is_empty() {
        Vec::new()
    } else {
        split_list(text)
    }
}

fn prop_cols_from_header(header: &[Cell], fixed: usize) -> Vec<(String, ColType)> {
    header
        .iter()
        .skip(fixed)
        .map(|c| parse_header(&c.text))
        .collect()
}

fn props_from_row(
    row: &[Cell],
    prop_cols: &[(String, ColType)],
    fixed: usize,
) -> Vec<(String, Value)> {
    let mut props: Vec<(String, Value)> = Vec::new();
    for (c, (key, t)) in prop_cols.iter().enumerate() {
        let Some(cell) = row.get(c + fixed) else {
            continue;
        };
        if let Some(v) = decode_cell(*t, cell) {
            props.push((key.clone(), v));
        }
    }
    props
}

// -------------------------------------------------- public nodes / edges ---

/// Phase one of a csv encode: the column set.
///
/// csv is the one format whose header depends on EVERY element — the columns are the first-seen
/// union of all property keys, and each column's type comes from the first non-null value — so
/// an encoder cannot stream in a single pass. It can still avoid materializing anything: the
/// CALLER walks its source twice, feeding this and then [`CsvWriter`].
///
/// A closure-based source was tried first and abandoned: `&[(&str, &Value)]` inside a
/// `dyn FnMut` argument elides to independent higher-ranked lifetimes, and no spelling of the
/// bound would unify across the wrapper and the function it called. A two-phase builder has no
/// such problem, and the layout — fixed cells, label joining, field guarding, header spelling —
/// still lives here rather than in the caller, which is the part that must not be duplicated.
#[derive(Default)]
pub struct CsvColumns {
    keys: Vec<String>,
    types: HashMap<String, ColType>,
    seen: HashSet<String>,
}

impl CsvColumns {
    /// Observe one property of one element.
    pub fn observe(&mut self, key: &str, value: &Value) {
        // BORROW BEFORE YOU CLONE: `HashSet<String>::insert` takes an owned value, so probing
        // with `contains` first means the clone happens once per DISTINCT key rather than once
        // per cell.
        if !self.seen.contains(key) {
            self.seen.insert(key.to_string());
            self.keys.push(key.to_string());
        }
        if !matches!(value, Value::Null) && !self.types.contains_key(key) {
            self.types.insert(key.to_string(), infer_column(value));
        }
    }

    /// Close the column set and start the row writer, emitting the header.
    pub fn writer(mut self, fixed_header: &[&str], hint: usize) -> CsvWriter {
        for key in &self.keys {
            self.types.entry(key.clone()).or_insert(ColType {
                scalar: Scalar::Str,
                list: false,
            });
        }

        let header = {
            let mut h: Vec<String> = fixed_header.iter().map(|x| (*x).to_string()).collect();
            h.extend(self.keys.iter().map(|k| column_header(k, self.types[k])));
            header_line(&h)
        };
        // Resolved ONCE, positionally, instead of a hash lookup per cell per row.
        let coltypes: Vec<ColType> = self.keys.iter().map(|k| self.types[k]).collect();
        let mut out = String::with_capacity(header.len() + hint * 64);

        out.push_str(&header);

        CsvWriter {
            keys: self.keys,
            types: coltypes,
            out,
        }
    }
}

/// Phase two: the rows. Built by [`CsvColumns::writer`], which has already emitted the header.
pub struct CsvWriter {
    keys: Vec<String>,
    types: Vec<ColType>,
    out: String,
}

impl CsvWriter {
    /// One nodes-section row. The id is field-guarded and the labels joined here, so a caller
    /// needs to know neither rule.
    pub fn node_row(&mut self, id: &str, labels: &[&str], props: &[(&str, &Value)]) {
        let gid = guard_field(id);
        let joined = join_labels(labels);

        self.out.push('\n');
        write_row(
            &mut self.out,
            &[&gid, &joined],
            &self.keys,
            &self.types,
            props,
        );
    }

    /// One edges-section row.
    pub fn edge_row(
        &mut self,
        id: &str,
        from: &str,
        to: &str,
        labels: &[&str],
        props: &[(&str, &Value)],
    ) {
        let gid = guard_field(id);
        let gfrom = guard_field(from);
        let gto = guard_field(to);
        let etype = join_labels(labels);

        self.out.push('\n');
        write_row(
            &mut self.out,
            &[&gid, &gfrom, &gto, &etype],
            &self.keys,
            &self.types,
            props,
        );
    }

    /// The finished section.
    pub fn finish(self) -> String {
        self.out
    }
}

/// The fixed columns of each section, so a caller does not spell them.
pub const NODE_FIXED: &[&str] = &["id", ":LABEL"];
pub const EDGE_FIXED: &[&str] = &["id", ":START_ID", ":END_ID", ":TYPE"];

/// Serialize just the nodes section.
pub fn encode_nodes(g: &GraphData) -> String {
    let mut cols = CsvColumns::default();
    for n in &g.nodes {
        for (k, v) in &n.props {
            cols.observe(k, v);
        }
    }

    let mut w = cols.writer(NODE_FIXED, g.nodes.len());
    for n in &g.nodes {
        let labels: Vec<&str> = n.labels.iter().map(String::as_str).collect();
        let props: Vec<(&str, &Value)> = n.props.iter().map(|(k, v)| (k.as_str(), v)).collect();

        w.node_row(&n.id, &labels, &props);
    }

    w.finish()
}

/// Serialize just the edges section.
pub fn encode_edges(g: &GraphData) -> String {
    let mut cols = CsvColumns::default();
    for e in &g.edges {
        for (k, v) in &e.props {
            cols.observe(k, v);
        }
    }

    let mut w = cols.writer(EDGE_FIXED, g.edges.len());
    for e in &g.edges {
        let labels: Vec<&str> = e.labels.iter().map(String::as_str).collect();
        let props: Vec<(&str, &Value)> = e.props.iter().map(|(k, v)| (k.as_str(), v)).collect();

        w.edge_row(
            e.id.as_deref().unwrap_or(""),
            &e.from,
            &e.to,
            &labels,
            &props,
        );
    }

    w.finish()
}

/// Encode neutral graph data to the combined single string.
pub fn encode(g: &GraphData) -> String {
    format!("{}{}{}", encode_nodes(g), SEPARATOR, encode_edges(g))
}

/// Decode the combined single-string form into neutral graph data. Endpoint
/// well-formedness (batch CSV is strict: an edge endpoint must be a declared
/// node) is the host's concern when it builds its graph.
pub fn decode(input: &str) -> GraphData {
    let mut sink = crate::decstream::GraphDataSink::default();
    // Infallible: `decode_into` only propagates the sink's own errors, and this one never errs.
    let _ = decode_into(input, &mut sink);

    sink.data
}

/// Decode straight into a [`GraphSink`], with no `GraphData` in between.
///
/// csv was the LAST format on the engine's `from_graph_data` bridge, in either direction. Staged
/// over the 6.2 MB / 200,000-node document the cross-engine bench decodes, the bridge was ~60ms
/// of a 119ms decode — a second traversal over a `Vec<Node>` that the parse had just built and
/// that nothing else needed.
///
/// `decode` is expressed THROUGH this walker, via `GraphDataSink`, so there is exactly one row
/// walker rather than two implementations of the same row shape that can drift apart. The values
/// handed to the sink are still built owned, per ROW, and viewed through `value_to_decval` — the
/// per-cell allocation is unchanged, and what goes away is the whole-document materialization.
pub fn decode_into(input: &str, sink: &mut dyn GraphSink) -> CodeResult<()> {
    let all_rows = parse_csv(input);
    let split = all_rows
        .iter()
        .position(|r| r.len() == 1 && !r[0].quoted && r[0].text == EDGES_MARKER);
    let (node_rows, edge_rows): (&[Vec<Cell<'_>>], &[Vec<Cell<'_>>]) = match split {
        Some(i) => (&all_rows[..i], &all_rows[i + 1..]),
        None => (&all_rows, &[]),
    };

    if let Some(header) = node_rows.first() {
        let prop_cols = prop_cols_from_header(header, 2);
        for row in node_rows.iter().skip(1) {
            require_fixed_columns(row, 2, "node")?;

            let id = unguard_field(row.first().map(|c| c.text.as_ref()).unwrap_or(""));
            let labels = split_labels(row.get(1).map(|c| c.text.as_ref()).unwrap_or(""));
            let props = props_from_row(row, &prop_cols, 2);
            // Borrowed views over the two locals, taken once both are final.
            let label_refs: Vec<&str> = labels.iter().map(String::as_str).collect();
            let prop_refs: Vec<(&str, DecVal<'_>)> = props
                .iter()
                .map(|(k, v)| (k.as_str(), crate::decstream::value_to_decval(v)))
                .collect();

            sink.node(&id, &label_refs, &prop_refs)?;
        }
    }

    if let Some(header) = edge_rows.first() {
        let prop_cols = prop_cols_from_header(header, 4);
        for row in edge_rows.iter().skip(1) {
            require_fixed_columns(row, 4, "edge")?;

            let id = row
                .first()
                .map(|c| c.text.to_string())
                .filter(|s| !s.is_empty())
                .map(|s| unguard_field(&s));
            let from = unguard_field(row.get(1).map(|c| c.text.as_ref()).unwrap_or(""));
            let to = unguard_field(row.get(2).map(|c| c.text.as_ref()).unwrap_or(""));
            let labels = split_labels(row.get(3).map(|c| c.text.as_ref()).unwrap_or(""));
            let props = props_from_row(row, &prop_cols, 4);
            let label_refs: Vec<&str> = labels.iter().map(String::as_str).collect();
            let prop_refs: Vec<(&str, DecVal<'_>)> = props
                .iter()
                .map(|(k, v)| (k.as_str(), crate::decstream::value_to_decval(v)))
                .collect();

            sink.edge(id.as_deref(), &from, &to, &label_refs, &prop_refs)?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> GraphData {
        crate::pg_json::decode(
            r#"{"nodes":[
              {"id":"a","labels":["P","Q"],"properties":{"n":42,"w":3.5,"ok":true,"name":"ann","tags":["x","y"],"mix":7,"blank":""}},
              {"id":"b","labels":["P"],"properties":{"name":"bo","mix":"hi"}}
            ],"edges":[{"id":"e0","from":"a","to":"b","labels":["KNOWS"],"properties":{"since":2020,"strength":0.9}}]}"#,
        )
        .unwrap()
    }

    fn prop<'a>(g: &'a GraphData, node_id: &str, key: &str) -> Option<&'a Value> {
        let n = g.nodes.iter().find(|n| n.id == node_id)?;
        n.props.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    /*
     * Item 2556: item 2530 ran seven mutants on the TYPESCRIPT csv/pg-text encoders and caught all
     * seven. Re-run here, THREE of csv's quoting triggers survived both suites:
     *
     *     a comma no longer forces a quote      codec 0  engine 0   (TS: 1 FAIL)
     *     LIST_SEP no longer forces a quote     codec 0  engine 0   (TS: 1 FAIL)
     *     a bare CR no longer forces a quote    codec 0  engine 0   (TS: 4 FAIL)
     *     backslash-escape, not RFC doubling    codec 1            caught
     *
     * `quote_field_into` panicking fails 12 codec and 4 engine tests, so the line is heavily
     * reached — these are blind spots, not dead code.
     *
     * Item 2530 explained why its own round trips caught these: both decoders are RFC-4180 strict
     * rather than mirroring the encoder, so a wrong quote decision breaks INVERTIBILITY. The
     * difference is the FIXTURES — no test here round-tripped a string containing a comma, a bare
     * CR, or the list separator. That is 2530's own refinement turned on itself: a mutant hides
     * where the fixture does not span the rule's decision boundary.
     *
     * So each trigger gets a row that asserts the emitted text is QUOTED (the legible failure) AND
     * that `decode` recovers the value intact (the semantic one).
     */
    #[test]
    fn every_character_that_forces_a_quote_is_quoted_and_survives_a_round_trip() {
        // (label, the value, the character that must force the quote)
        let rows: [(&str, &str); 5] = [
            ("a comma", "x,y"),
            ("the list separator", "x;y"),
            ("a bare carriage return", "x\ry"),
            ("a newline", "x\ny"),
            ("a double quote", "x\"y"),
        ];

        for (what, value) in rows {
            let graph = GraphData {
                nodes: vec![crate::model::Node {
                    id: "n".to_string(),
                    labels: vec!["L".to_string()],
                    props: vec![("s".to_string(), Value::Str(value.to_string()))],
                }],
                edges: Vec::new(),
            };

            let text = encode(&graph);

            // The emitted cell must be a QUOTED field. Without this the failure for a dropped
            // trigger is only "the round trip lost a column", which does not say which character.
            assert!(
                text.contains('"'),
                "{what}: a field containing it was emitted with no quoting at all\n{text}",
            );

            let back = decode(&text);

            assert_eq!(
                prop(&back, "n", "s"),
                Some(&Value::Str(value.to_string())),
                "{what}: the value did not survive the round trip\n{text}",
            );
        }
    }

    /// The row above is only meaningful if an ORDINARY field is NOT quoted — otherwise a
    /// `quote_field_into` that quotes everything would pass it while the triggers went untested.
    #[test]
    fn an_ordinary_field_is_not_quoted_by_the_trigger_rule() {
        // `quote_field_into` is the unit under test; a whole-document encode also force-quotes
        // string COLUMNS for other reasons, so the trigger rule is asserted directly.
        assert_eq!(quote_field("plain"), "plain");
        assert_eq!(quote_field("also-plain-123"), "also-plain-123");

        // And each trigger, at the unit level, with the exact RFC form.
        assert_eq!(quote_field("x,y"), "\"x,y\"");
        assert_eq!(quote_field("x;y"), "\"x;y\"");
        assert_eq!(quote_field("x\ry"), "\"x\ry\"");
        assert_eq!(quote_field("x\ny"), "\"x\ny\"");
        // RFC 4180 doubles an embedded quote; it does NOT backslash-escape it.
        assert_eq!(quote_field("x\"y"), "\"x\"\"y\"");
    }

    #[test]
    fn round_trip_heterogeneous() {
        let g = decode(&encode(&sample()));
        assert_eq!(g.nodes.len(), 2);
        assert_eq!(g.edges.len(), 1);
        assert_eq!(prop(&g, "a", "n"), Some(&Value::Num(42.0)));
        assert_eq!(prop(&g, "a", "w"), Some(&Value::Num(3.5)));
        assert_eq!(prop(&g, "a", "ok"), Some(&Value::Bool(true)));
        assert_eq!(prop(&g, "a", "name"), Some(&Value::Str("ann".into())));
        assert_eq!(
            prop(&g, "a", "tags"),
            Some(&Value::List(vec![
                Value::Str("x".into()),
                Value::Str("y".into())
            ]))
        );
        // present empty string survives (≠ absent)
        assert_eq!(prop(&g, "a", "blank"), Some(&Value::Str("".into())));
        // heterogeneous `mix`: int on a, string on b — via the sigil
        assert_eq!(prop(&g, "a", "mix"), Some(&Value::Num(7.0)));
        assert_eq!(prop(&g, "b", "mix"), Some(&Value::Str("hi".into())));
        // absent key stays absent
        assert_eq!(prop(&g, "b", "n"), None);
        // multi-label node
        assert_eq!(g.nodes[0].labels, vec!["P", "Q"]);
    }

    #[test]
    fn null_list_element_round_trips() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"t","labels":["T"],"properties":{"dims":[1,null,2],"oneNull":[null]}}],"edges":[]}"#,
        )
        .unwrap();
        let enc = encode(&g);
        assert!(
            enc.contains("Tn:"),
            "null element should use \\Tn: sigil: {enc}"
        );
        let g2 = decode(&enc);
        assert_eq!(
            prop(&g2, "t", "dims"),
            Some(&Value::List(vec![
                Value::Num(1.0),
                Value::Null,
                Value::Num(2.0)
            ]))
        );
        assert_eq!(
            prop(&g2, "t", "oneNull"),
            Some(&Value::List(vec![Value::Null]))
        );
    }

    #[test]
    fn override_sigil_string_list_element_round_trips() {
        // A string list element whose value begins with the `\T` override prefix must
        // survive: `\Ti:5` (looks like an int override), `\Tn:` (null sigil), `\Ts:x`
        // (string sigil). Alongside a real int override + a real null in another list,
        // so the disambiguation is exercised both ways.
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"t","labels":["T"],"properties":{"sigils":["\\Ti:5","\\Tn:","\\Ts:x","ok"],"real":["\\Ti:5",5,null]}}],"edges":[]}"#,
        )
        .unwrap();
        let g2 = decode(&encode(&g));
        assert_eq!(
            prop(&g2, "t", "sigils"),
            Some(&Value::List(vec![
                Value::Str("\\Ti:5".into()),
                Value::Str("\\Tn:".into()),
                Value::Str("\\Ts:x".into()),
                Value::Str("ok".into()),
            ]))
        );
        assert_eq!(
            prop(&g2, "t", "real"),
            Some(&Value::List(vec![
                Value::Str("\\Ti:5".into()),
                Value::Num(5.0),
                Value::Null,
            ]))
        );
    }

    #[test]
    fn present_null_vs_absent() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"a","labels":[],"properties":{"k":null,"m":1}},{"id":"b","labels":[],"properties":{"m":2}}],"edges":[]}"#,
        )
        .unwrap();
        let g2 = decode(&encode(&g));
        assert_eq!(prop(&g2, "a", "k"), Some(&Value::Null), "present null lost");
        assert_eq!(prop(&g2, "b", "k"), None, "absent became present");
    }

    #[test]
    fn temporal_columns_round_trip() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"e","labels":["Event"],"properties":{"on":{"@date":"2020-02-29"},"took":{"@duration":"P3M10DT90S"}}}],"edges":[]}"#,
        )
        .unwrap();
        let g2 = decode(&encode(&g));
        assert_eq!(
            prop(&g2, "e", "on"),
            Some(&Value::Temporal {
                tag: "date".into(),
                iso: "2020-02-29".into()
            })
        );
        assert_eq!(
            prop(&g2, "e", "took"),
            Some(&Value::Temporal {
                tag: "duration".into(),
                iso: "P3M10DT90S".into()
            })
        );
    }

    /// Columns of DIFFERENT types keep their own type when encoded.
    ///
    /// `write_row` takes the column types POSITIONALLY, zipped with `keys`, instead of hashing
    /// each key per cell. A mis-zip is invisible unless the columns disagree about their type —
    /// reversing the vector passed all 29 existing tests, because their fixtures use columns
    /// that share one type. Here a number, a string and a list sit side by side, so a cell
    /// encoded against the wrong column's type cannot round-trip.
    #[test]
    fn columns_of_different_types_keep_their_own() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"n1","labels":["L"],"properties":{"a_num":7,"b_str":"seven","c_list":[1,2]}}],"edges":[]}"#,
        )
        .unwrap();
        let enc = encode(&g);
        let g2 = decode(&enc);

        // The BYTES, not just the round-trip: a cell encoded against the wrong column's type
        // takes `encode_cell`'s mismatch branch, which writes a self-describing form that
        // still decodes correctly — so a round-trip assertion alone cannot see a mis-zip.
        let body = enc.lines().nth(1).unwrap_or_default();

        assert!(
            body.contains(",7,") && body.contains("seven"),
            "typed cells not in their plain form: {enc}"
        );
        assert_eq!(prop(&g2, "n1", "a_num"), Some(&Value::Num(7.0)), "{enc}");
        assert_eq!(
            prop(&g2, "n1", "b_str"),
            Some(&Value::Str("seven".into())),
            "{enc}"
        );
        assert_eq!(
            prop(&g2, "n1", "c_list"),
            Some(&Value::List(vec![Value::Num(1.0), Value::Num(2.0)])),
            "{enc}"
        );
    }

    /// A field built from SEVERAL runs of the input, which is the one shape that cannot borrow.
    ///
    /// `parse_csv` hands back a `Cow` and borrows whenever a field's content is one contiguous
    /// span — nearly always. The promotion path, where a second run forces an owned `String`,
    /// is the genuinely new logic, and deleting it (keeping only the first run) passed all 31
    /// other tests: nothing here produced a multi-run field. Two inputs do, and both are shapes
    /// the decoder has always accepted from a foreign file:
    ///
    ///   - a quote that OPENS mid-field — `ab"cd"` is one field reading `abcd`, because the
    ///     quote switches on quoting for the rest of it rather than starting a new field;
    ///   - a bare CR outside quotes, which is dropped wherever it appears, so `ef\rgh` is `efgh`
    ///     assembled from the run before it and the run after.
    #[test]
    fn a_field_made_of_several_runs_still_reads_whole() {
        let doc = "id,:LABEL,k:string\nn1,L,ab\"cd\"\nn2,L,ef\rgh\n";
        let g = decode(doc);

        assert_eq!(
            prop(&g, "n1", "k"),
            Some(&Value::Str("abcd".into())),
            "{doc:?}"
        );
        assert_eq!(
            prop(&g, "n2", "k"),
            Some(&Value::Str("efgh".into())),
            "{doc:?}"
        );
    }

    /// A `"` in a FIXED field — an id or a label — round-trips, doubled per RFC 4180.
    ///
    /// `quoting_labels_and_formulas` already puts a quote in a property VALUE, but a value
    /// takes `encode_cell`'s `force_quote` branch, so the doubling loop inside
    /// `quote_field_into` is reached only by the fixed columns. Nothing covered that: breaking
    /// the doubling there (`""` emitted as `"`) passed all 29 codec tests and was caught only
    /// by the random-seeded `codec` fuzzer.
    #[test]
    fn a_quote_in_an_id_or_label_round_trips() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"he said \"hi\"","labels":["lab\"el"],"properties":{"k":1}},{"id":"b","labels":[],"properties":{}}],"edges":[{"id":"e\"1","from":"he said \"hi\"","to":"b","labels":["R\"EL"],"properties":{}}]}"#,
        )
        .unwrap();
        let enc = encode(&g);

        // Doubled, not dropped: a bare `"` inside a quoted field would end the field.
        assert!(
            enc.contains("\"\"hi\"\"\""),
            "embedded quote not doubled: {enc}"
        );

        let g2 = decode(&enc);

        assert!(
            g2.nodes.iter().any(|n| n.id == "he said \"hi\""),
            "id did not survive: {:?}",
            g2.nodes.iter().map(|n| &n.id).collect::<Vec<_>>()
        );
        assert!(
            g2.nodes
                .iter()
                .any(|n| n.labels.iter().any(|l| l == "lab\"el")),
            "label did not survive"
        );
        assert!(
            g2.edges
                .iter()
                .any(|e| e.labels.iter().any(|l| l == "R\"EL")),
            "edge type did not survive"
        );
    }

    #[test]
    fn quoting_labels_and_formulas() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"n1","labels":["has;semi","Plain"],"properties":{"s":"has,comma \"q\" ;semi","name":"=1+2","dash":"-danger"}},{"id":"b","labels":[],"properties":{}}],"edges":[{"from":"n1","to":"b","labels":["REL;X"],"properties":{}}]}"#,
        )
        .unwrap();
        let enc = encode(&g);
        assert!(enc.contains("\"\\=1+2\""), "= not neutralized: {enc}");
        assert!(enc.contains("\"\\-danger\""), "- not neutralized");
        let g2 = decode(&enc);
        assert_eq!(
            prop(&g2, "n1", "s"),
            Some(&Value::Str("has,comma \"q\" ;semi".into()))
        );
        assert_eq!(prop(&g2, "n1", "name"), Some(&Value::Str("=1+2".into())));
        let mut labels = g2
            .nodes
            .iter()
            .find(|n| n.id == "n1")
            .unwrap()
            .labels
            .clone();
        labels.sort();
        assert_eq!(labels, vec!["Plain", "has;semi"]);
        assert_eq!(g2.edges[0].labels, vec!["REL;X"]);
    }

    /// An ID that would read as a spreadsheet FORMULA is neutralized, and the guard is asserted
    /// on the EMITTED TEXT rather than through a round trip.
    ///
    /// Found by mutation at item 705. `quoting_labels_and_formulas` covers the same rule for
    /// property values and labels, but nothing covered it for `id` / `:START_ID` / `:END_ID`, and
    /// a round trip CANNOT: `unguard_field` is the exact inverse of `guard_field`, so dropping the
    /// guard entirely, applying it to every field, or dropping half its condition all survive
    /// encode-then-decode unchanged. Three such mutants survived the whole crate's tests before
    /// this existed. The guard is the defence against a `=`-leading id becoming a live formula in
    /// a spreadsheet, so the literal bytes are the claim.
    #[test]
    fn an_id_that_reads_as_a_formula_is_guarded_in_the_text() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"=cmd","labels":["P"],"properties":{}},{"id":"\\back","labels":["P"],"properties":{}}],"edges":[{"id":"+e","from":"=cmd","to":"\\back","labels":["R"],"properties":{}}]}"#,
        )
        .unwrap();
        let enc = encode(&g);

        // Each guarded id, as a whole cell: prefixed with one backslash and comma-terminated.
        for cell in ["\\=cmd,", "\\\\back,", "\\+e,"] {
            assert!(enc.contains(cell), "id cell {cell:?} not guarded in: {enc}");
        }

        // An id needing NO guard is emitted bare — the other arm of the same branch.
        let plain = crate::pg_json::decode(
            r#"{"nodes":[{"id":"n1","labels":["P"],"properties":{}}],"edges":[]}"#,
        )
        .unwrap();
        assert!(
            encode(&plain).contains("\nn1,"),
            "a plain id must not be guarded"
        );

        // And the guard is reversible, so the ids survive the trip.
        let back = decode(&enc);
        let mut ids: Vec<&str> = back.nodes.iter().map(|n| n.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, vec!["=cmd", "\\back"]);
        assert_eq!(back.edges[0].from, "=cmd");
        assert_eq!(back.edges[0].to, "\\back");
    }

    /// A node with EXACTLY ONE label that still needs escaping or guarding.
    ///
    /// Found by mutation at item 707. `join_labels` borrows the single-label case when it holds no
    /// `\\`, no `;` and no leading formula char — and dropping the backslash clause or the formula
    /// clause from that condition left the whole crate green, because every existing fixture with
    /// a label needing escape work carried TWO labels, which takes the other branch.
    /// `quoting_labels_and_formulas` has `["has;semi", "Plain"]`, so it pins the semicolon clause
    /// and nothing else. This is the fixture rule again: a case where the fast path is not taken
    /// cannot test the fast path's condition.
    #[test]
    fn a_lone_label_is_still_escaped_and_guarded() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"n1","labels":["a\\b"],"properties":{}},{"id":"n2","labels":["=form"],"properties":{}}],"edges":[]}"#,
        )
        .unwrap();
        let enc = encode(&g);

        // A lone backslash label is DOUBLED; a lone formula label is PREFIXED. Asserted on the
        // emitted text, because a round trip alone passes under both mutants.
        assert!(
            enc.contains("a\\\\b"),
            "lone backslash label not escaped: {enc}"
        );
        assert!(
            enc.contains("\\=form"),
            "lone formula label not guarded: {enc}"
        );

        let back = decode(&enc);
        let mut labels: Vec<String> = back.nodes.iter().flat_map(|n| n.labels.clone()).collect();
        labels.sort();
        assert_eq!(labels, vec!["=form", "a\\b"]);
    }

    #[test]
    fn negative_numbers_not_neutralized() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"n1","labels":["N"],"properties":{"balance":-5}}],"edges":[]}"#,
        )
        .unwrap();
        let enc = encode(&g);
        assert!(!enc.contains("\\-5"), "number wrongly neutralized: {enc}");
        assert_eq!(
            prop(&decode(&enc), "n1", "balance"),
            Some(&Value::Num(-5.0))
        );
    }

    #[test]
    fn section_marker_inside_a_value_does_not_split() {
        let g = crate::pg_json::decode(
            r#"{"nodes":[{"id":"a","labels":["N"],"properties":{"note":"x\n=== EDGES ===\ny"}},{"id":"b","labels":["N"],"properties":{}}],"edges":[{"from":"a","to":"b","labels":["R"],"properties":{}}]}"#,
        )
        .unwrap();
        let g2 = decode(&encode(&g));
        assert_eq!(g2.nodes.len(), 2, "premature split dropped a node");
        assert_eq!(g2.edges.len(), 1, "premature split dropped the edge");
        assert_eq!(
            prop(&g2, "a", "note"),
            Some(&Value::Str("x\n=== EDGES ===\ny".into()))
        );
    }
}
