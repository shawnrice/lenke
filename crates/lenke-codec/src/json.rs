//! A small, strict, dependency-free JSON parser — the read side of the crate's
//! JSON surfaces (ndjson decode, pg-json / graphson decode), replacing
//! `serde_json`. Acceptance/rejection matches `serde_json`: RFC 8259 with a
//! 128-deep nesting cap, no trailing content, no trailing commas, no leading
//! zeros, and strings reject lone surrogates and unescaped control chars.
//! Object keys are de-duplicated last-value-wins (like `serde_json::Map`) and
//! kept in first-seen order.

use std::borrow::Cow;

/// A parsed JSON value — the slice of `serde_json::Value` the decoders consume.
///
/// Strings BORROW from the input document whenever they can. A JSON string that
/// contains no escape needs no transformation, and those are the overwhelming
/// majority: ids, labels, property keys and most values arrive clean, so the
/// parser hands out a slice of the caller's buffer instead of allocating and
/// copying. Only a string carrying an escape has to be rebuilt, and it says so
/// by being `Cow::Owned`.
///
/// This is where the allocation actually was. A decoder building an owned record
/// out of an owned tree paid for every string twice — once into the tree, once
/// copying out — and both were freed again immediately afterwards.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Json<'a> {
    Null,
    Bool(bool),
    Num(f64),
    Str(Cow<'a, str>),
    Arr(Vec<Self>),
    Obj(Vec<(Cow<'a, str>, Self)>),
}

impl<'a> Json<'a> {
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s),
            _ => None,
        }
    }
    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Num(n) => Some(*n),
            _ => None,
        }
    }
    // as_bool is used by the pg-text / csv codecs (added next).
    #[allow(dead_code)]
    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub(crate) fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Arr(a) => Some(a),
            _ => None,
        }
    }
    pub(crate) fn as_object(&self) -> Option<&[(Cow<'a, str>, Self)]> {
        match self {
            Self::Obj(o) => Some(o),
            _ => None,
        }
    }
    /// The value bound to `key` in an object (last-wins on duplicate keys —
    /// but the parser already de-duplicated, so at most one match); `None`
    /// for non-objects or a missing key.
    pub(crate) fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Obj(o) => o.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

/// Recognize a single-key tagged-temporal object `{"@<kind>":"<iso>"}` (the wire
/// form emitted by the JSON-family codecs), returning `(tag, iso)` with the `@`
/// stripped. `None` if `pairs` isn't that shape — the caller then treats the
/// object as a map. The ISO string is NOT validated here (the host validates when
/// it turns the neutral `Value::Temporal` back into its own `Value`), matching the
/// neutral model's boundary contract.
pub(crate) fn temporal_from_pairs(pairs: &[(Cow<'_, str>, Json<'_>)]) -> Option<(String, String)> {
    let (tag, iso) = temporal_from_pairs_ref(pairs)?;
    Some((tag.to_string(), iso.to_string()))
}

/// Borrowed twin of [`temporal_from_pairs`]: the `(tag, iso)` slices point into the
/// parsed tree, for the streaming decode path that never owns the strings.
pub(crate) fn temporal_from_pairs_ref<'a>(
    pairs: &'a [(Cow<'a, str>, Json<'a>)],
) -> Option<(&'a str, &'a str)> {
    let [(k, v)] = pairs else { return None };
    let tag = k.strip_prefix('@')?;
    if !crate::model::is_temporal_tag(tag) {
        return None;
    }
    Some((tag, v.as_str()?))
}

/// A record key that LOOKS like a tagged temporal: one or more leading `@` followed by
/// a recognised tag (`@date`, `@@date`, …). ONLY these collide with the temporal wire
/// form, so only these are escaped — a `@`-leading key like `@user` is left alone.
fn is_temporal_shaped(k: &str) -> bool {
    let bare = k.trim_start_matches('@');
    bare.len() < k.len() && crate::model::is_temporal_tag(bare)
}

/// Escape a temporal-shaped record key for the JSON wire: one extra `@`, so a record
/// like `{"@date": "…"}` cannot be read back as a tagged temporal (`temporal_from_pairs`
/// only matches a single RECOGNISED tag, so `@@date` falls through to the map path).
/// Every other key is returned unchanged. Inverse of [`unescape_record_key`]; mirrors
/// the TS `escapeRecordKey`, keeping the wire byte-identical.
pub(crate) fn escape_record_key(k: &str) -> Cow<'_, str> {
    if is_temporal_shaped(k) {
        Cow::Owned(format!("@{k}"))
    } else {
        Cow::Borrowed(k)
    }
}

/// Strip the single `@` that [`escape_record_key`] prepended, for a temporal-shaped key.
pub(crate) fn unescape_record_key(k: &str) -> &str {
    if is_temporal_shaped(k) {
        &k[1..]
    } else {
        k
    }
}

const MAX_DEPTH: usize = 128;

/// Parse a complete JSON document. `Err(())` on any malformed input (the callers
/// map it to their own `InvalidJson`-style error).
pub(crate) fn parse(s: &str) -> Result<Json<'_>, ()> {
    let mut p = Parser {
        b: s.as_bytes(),
        i: 0,
        depth: 0,
    };
    p.ws();
    let v = p.value()?;
    p.ws();
    if p.i != p.b.len() {
        return Err(()); // trailing content
    }
    Ok(v)
}

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
    depth: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }
    fn bump(&mut self) -> Option<u8> {
        let c = self.peek();
        if c.is_some() {
            self.i += 1;
        }
        c
    }
    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn value(&mut self) -> Result<Json<'a>, ()> {
        self.ws();
        match self.peek().ok_or(())? {
            b'n' => self.lit("null", Json::Null),
            b't' => self.lit("true", Json::Bool(true)),
            b'f' => self.lit("false", Json::Bool(false)),
            b'"' => Ok(Json::Str(self.string()?)),
            b'[' => self.array(),
            b'{' => self.object(),
            b'-' | b'0'..=b'9' => self.number(),
            _ => Err(()),
        }
    }

    fn lit(&mut self, kw: &str, val: Json<'a>) -> Result<Json<'a>, ()> {
        if self.b[self.i..].starts_with(kw.as_bytes()) {
            self.i += kw.len();
            Ok(val)
        } else {
            Err(())
        }
    }

    fn array(&mut self) -> Result<Json<'a>, ()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(());
        }
        self.i += 1; // '['
        let mut out = Vec::new();
        self.ws();
        if self.peek() == Some(b']') {
            self.i += 1;
            self.depth -= 1;
            return Ok(Json::Arr(out));
        }
        loop {
            out.push(self.value()?);
            self.ws();
            match self.bump() {
                Some(b',') => continue,
                Some(b']') => break,
                _ => return Err(()),
            }
        }
        self.depth -= 1;
        Ok(Json::Arr(out))
    }

    fn object(&mut self) -> Result<Json<'a>, ()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(());
        }
        self.i += 1; // '{'
        let mut out: Vec<(Cow<'a, str>, Json<'a>)> = Vec::new();
        self.ws();
        if self.peek() == Some(b'}') {
            self.i += 1;
            self.depth -= 1;
            return Ok(Json::Obj(out));
        }
        loop {
            self.ws();
            if self.peek() != Some(b'"') {
                return Err(()); // keys must be strings
            }
            let key = self.string()?;
            self.ws();
            if self.bump() != Some(b':') {
                return Err(());
            }
            let val = self.value()?;
            match out.iter_mut().find(|(k, _)| *k == key) {
                Some(e) => e.1 = val, // duplicate key: last wins (serde_json::Map)
                None => out.push((key, val)),
            }
            self.ws();
            match self.bump() {
                Some(b',') => continue,
                Some(b'}') => break,
                _ => return Err(()),
            }
        }
        self.depth -= 1;
        Ok(Json::Obj(out))
    }

    fn number(&mut self) -> Result<Json<'a>, ()> {
        let start = self.i;
        if self.peek() == Some(b'-') {
            self.i += 1;
        }
        // Integer part: a lone `0`, or `1-9` followed by any digits (no leading 0s).
        match self.peek() {
            Some(b'0') => self.i += 1,
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.i += 1;
                }
            }
            _ => return Err(()),
        }
        // Fraction.
        if self.peek() == Some(b'.') {
            self.i += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.i += 1;
            }
        }
        // Exponent.
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.i += 1;
            }
        }
        // The slice is ASCII by construction, so from_utf8 never fails.
        let text = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;
        text.parse::<f64>().map(Json::Num).map_err(|_| ())
    }

    fn string(&mut self) -> Result<Cow<'a, str>, ()> {
        self.i += 1; // opening quote
                     // Scan the first run of ordinary bytes. If it ends at the closing quote,
                     // the string needed no transformation and can be handed back as a slice of
                     // the caller's buffer — no allocation, no copy. That is the common case by
                     // a wide margin: ids, labels, keys and most values carry no escape.
        let start = self.i;
        while let Some(c) = self.peek() {
            if c == b'"' || c == b'\\' || c < 0x20 {
                break;
            }
            self.i += 1;
        }

        let first = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;

        if self.peek() == Some(b'"') {
            self.i += 1;

            return Ok(Cow::Borrowed(first));
        }

        // An escape (or an unescaped control char, which is an error). From here
        // the string has to be rebuilt, so it becomes owned.
        let mut out = String::with_capacity(first.len() + 16);

        out.push_str(first);
        loop {
            match self.bump().ok_or(())? {
                b'"' => return Ok(Cow::Owned(out)),
                b'\\' => self.escape(&mut out)?,
                _ => return Err(()), // an unescaped control char (< 0x20)
            }

            let start = self.i;

            while let Some(c) = self.peek() {
                if c == b'"' || c == b'\\' || c < 0x20 {
                    break;
                }
                self.i += 1;
            }
            out.push_str(std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?);
        }
    }

    fn escape(&mut self, out: &mut String) -> Result<(), ()> {
        match self.bump().ok_or(())? {
            b'"' => out.push('"'),
            b'\\' => out.push('\\'),
            b'/' => out.push('/'),
            b'b' => out.push('\u{08}'),
            b'f' => out.push('\u{0c}'),
            b'n' => out.push('\n'),
            b'r' => out.push('\r'),
            b't' => out.push('\t'),
            b'u' => {
                let hi = self.hex4()?;
                let ch = if (0xD800..=0xDBFF).contains(&hi) {
                    // High surrogate: must be followed by `\uXXXX` low surrogate.
                    if self.bump() != Some(b'\\') || self.bump() != Some(b'u') {
                        return Err(());
                    }
                    let lo = self.hex4()?;
                    if !(0xDC00..=0xDFFF).contains(&lo) {
                        return Err(());
                    }
                    let cp = 0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00);
                    char::from_u32(cp).ok_or(())?
                } else if (0xDC00..=0xDFFF).contains(&hi) {
                    return Err(()); // lone low surrogate
                } else {
                    char::from_u32(hi).ok_or(())?
                };
                out.push(ch);
            }
            _ => return Err(()),
        }
        Ok(())
    }

    fn hex4(&mut self) -> Result<u32, ()> {
        let mut v = 0u32;
        for _ in 0..4 {
            let d = match self.bump().ok_or(())? {
                c @ b'0'..=b'9' => (c - b'0') as u32,
                c @ b'a'..=b'f' => (c - b'a' + 10) as u32,
                c @ b'A'..=b'F' => (c - b'A' + 10) as u32,
                _ => return Err(()),
            };
            v = v * 16 + d;
        }
        Ok(v)
    }
}

#[cfg(test)]
mod tests {

    /*
     * Item 2562: `escape_record_key` and `unescape_record_key` are exact inverses, and neither was
     * mentioned anywhere in this file's tests — their only exercise was item 2557's map-key round
     * trip. The mutant table shows why that is not enough:
     *
     *     escape prepends TWO @ (one side)              codec 1  engine 0   caught
     *     unescape strips TWO chars (one side)          codec 1  engine 0   caught
     *     BOTH use two (consistent)                     codec 0  engine 0   SURVIVED
     *     a bare tag key becomes "shaped" (collision)   codec 1  engine 0   caught
     *     any @-leading key is "shaped"                 codec 0  engine 0   SURVIVED
     *
     * Both survivors change the WIRE and leave the round trip perfect: two `@` on each side still
     * cancels, and escaping `@user` to `@@user` reads back correctly — while the docstring says in
     * as many words that `@user` is left alone.
     *
     * The docstring also claims the wire is byte-identical to the TS `escapeRecordKey`, and that
     * twin really exists: `packages/core/src/core/LenkeRecord.ts`, re-exported from
     * `packages/core/src/index.ts`. So the table below is what THOSE functions returned, captured by
     * importing `@lenke/core` and printing `(key, escape, unescape(escape), unescape(key))` for each
     * row — an outside implementation, not this module's own inverse.
     */
    #[test]
    fn the_record_key_escape_matches_the_typescript_wire() {
        // (key, escape(key), unescape(escape(key)), unescape(key)) as @lenke/core returned them
        const TS: &[(&str, &str, &str, &str)] = &[
            ("date", "date", "date", "date"),
            ("@date", "@@date", "@date", "date"),
            ("@@date", "@@@date", "@@date", "@date"),
            ("@@@date", "@@@@date", "@@@date", "@@date"),
            ("duration", "duration", "duration", "duration"),
            ("@duration", "@@duration", "@duration", "duration"),
            // Not a temporal tag, so untouched by both — the docstring's own example.
            ("@user", "@user", "@user", "@user"),
            ("@@user", "@@user", "@@user", "@@user"),
            ("@id", "@id", "@id", "@id"),
            ("user", "user", "user", "user"),
            ("@localtime", "@@localtime", "@localtime", "localtime"),
            (
                "@zoned_datetime",
                "@@zoned_datetime",
                "@zoned_datetime",
                "zoned_datetime",
            ),
            ("", "", "", ""),
            ("@", "@", "@", "@"),
            ("@@", "@@", "@@", "@@"),
            ("@notatag", "@notatag", "@notatag", "@notatag"),
        ];

        for &(key, escaped, unescaped_escaped, unescaped_raw) in TS {
            assert_eq!(
                escape_record_key(key).as_ref(),
                escaped,
                "escaping {key:?} must emit the bytes TypeScript emits",
            );
            assert_eq!(
                unescape_record_key(escaped),
                unescaped_escaped,
                "unescaping {escaped:?} must return what TypeScript returns",
            );
            // The raw key through `unescape` alone — the direction a decoder actually takes, and
            // the one a consistent both-sides edit hides.
            assert_eq!(
                unescape_record_key(key),
                unescaped_raw,
                "unescaping the raw {key:?} must return what TypeScript returns",
            );
        }

        // Anti-vacuity: the table must contain keys that ARE escaped and keys that are NOT, or a
        // pair of identity functions would satisfy every row.
        let changed = TS.iter().filter(|(k, e, _, _)| k != e).count();

        assert!(changed >= 6, "only {changed} rows actually escape");
        assert!(TS.len() - changed >= 8, "too few untouched rows");
    }

    /// The round trip holds for every row too — but on its own it proves nothing about the SPELLING,
    /// which is why it sits beside the table above rather than instead of it.
    #[test]
    fn escaping_a_record_key_is_always_reversible() {
        for key in [
            "date",
            "@date",
            "@@date",
            "@@@date",
            "@user",
            "@@user",
            "@id",
            "",
            "@",
            "@@",
            "@notatag",
            "@duration",
            "@localtime",
            "user",
        ] {
            let escaped = escape_record_key(key);

            assert_eq!(
                unescape_record_key(escaped.as_ref()),
                key,
                "{key:?} did not survive escape -> unescape",
            );
        }
    }
    use super::*;

    fn ok(s: &str) -> Json<'_> {
        parse(s).unwrap()
    }
    fn bad(s: &str) -> bool {
        parse(s).is_err()
    }

    #[test]
    fn scalars() {
        assert_eq!(ok("null"), Json::Null);
        assert_eq!(ok("true"), Json::Bool(true));
        assert_eq!(ok("false"), Json::Bool(false));
        assert_eq!(ok(" 42 "), Json::Num(42.0));
        assert_eq!(ok("-7"), Json::Num(-7.0));
        assert_eq!(ok("1.5"), Json::Num(1.5));
        assert_eq!(ok("1.5e3"), Json::Num(1500.0));
        assert_eq!(ok("2.5e-3"), Json::Num(0.0025));
        assert_eq!(ok("\"hi\""), Json::Str("hi".into()));
    }

    #[test]
    fn strings_escapes_and_unicode() {
        assert_eq!(ok(r#""a\"b\\c\/d""#), Json::Str("a\"b\\c/d".into()));
        assert_eq!(
            ok(r#""\b\f\n\r\t""#),
            Json::Str("\u{08}\u{0c}\n\r\t".into())
        );
        assert_eq!(ok(r#""Aé""#), Json::Str("A\u{e9}".into()));
        assert_eq!(ok(r#""🦀""#), Json::Str("\u{1F980}".into())); // surrogate pair
        assert_eq!(ok("\"café\u{1F980}\""), Json::Str("café\u{1F980}".into())); // raw UTF-8
    }

    /*
     * Item 2565: this parser is one of TWO hand-written JSON parsers in the repo — the other is in
     * the engine's `ndjson.rs`, found by surveying `fn` names defined in more than one crate. Items
     * 2533-2535 swept that one; mutating this one left two survivors, and both are ACCEPTANCE gaps:
     *
     *     hex4 drops the UPPERCASE A-F arm      codec 0  engine 0   SURVIVED
     *     ws no longer skips a CARRIAGE RETURN  codec 0  engine 0   SURVIVED
     *     hex4 decodes base 10                  codec 1  engine 0   caught
     *     number accepts a leading zero         codec 1  engine 0   caught
     *     number accepts a bare `1.`            codec 1  engine 0   caught
     *
     * The live code is CORRECT — `hex4` lists both digit cases and `ws` includes `\r`. The mutants
     * REMOVE them, so a future edit would make the parser REFUSE valid JSON: an uppercase `\u00E9`
     * escape, or any document indented with CRLF. RFC 8259 allows both, and `parse` is the entry
     * point for every codec decode, so the blast radius is every document a host hands in.
     *
     * `strings_escapes_and_unicode` above is why nothing noticed: it covers `\b\f\n\r\t`, a
     * literal `é`, a literal crab and raw UTF-8 — but not one `\uXXXX` escape.
     *
     * The engine's copy cannot fail either row: its `hex4` is `u32::from_str_radix(h, 16)` and its
     * `ws` is `u8::is_ascii_whitespace`, so it is safe by construction rather than by fixture. No
     * test is added there.
     */
    #[test]
    fn a_unicode_escape_accepts_either_hex_case() {
        // The same code point, written with lowercase and with uppercase hex digits. RFC 8259
        // allows both spellings, so both must decode to the same string.
        assert_eq!(ok(r#""\u00e9""#), Json::Str("\u{e9}".into()));
        assert_eq!(ok(r#""\u00E9""#), Json::Str("\u{e9}".into()));

        // Every digit class in one escape: 0-9, a-f and A-F all appear.
        assert_eq!(ok(r#""\u01aF""#), Json::Str("\u{1af}".into()));
        assert_eq!(ok(r#""\u01Af""#), Json::Str("\u{1af}".into()));

        // A surrogate pair with mixed case in both halves — the path that reads two escapes and
        // combines them, which an uppercase-blind table would reject outright.
        assert_eq!(ok(r#""\ud83d\ude80""#), Json::Str("\u{1F680}".into()));
        assert_eq!(ok(r#""\uD83D\uDE80""#), Json::Str("\u{1F680}".into()));
        assert_eq!(ok(r#""\uD83d\ude80""#), Json::Str("\u{1F680}".into()));

        // The control: a NON-hex digit is still refused, so the rows above pin the digit CLASSES
        // rather than an escape that accepts anything.
        assert!(parse(r#""\u00g9""#).is_err());
        assert!(parse(r#""\u00""#).is_err());
    }

    /*
     * Item 2565, found by the anchor-count assert: `c < 0x20` appears TWICE in `string` — once in
     * the fast-path scan before any escape, and once in the loop that resumes after one. Mutating
     * them separately:
     *
     *     the escape LOOP accepts a raw control char      codec 0   SURVIVED
     *     the fast-path scan                              not isolated — its anchor is ambiguous
     *
     * So the LOOP site was unguarded: a raw control byte inside a string that already contains an
     * escape was accepted, where RFC 8259 forbids an unescaped control character anywhere. No
     * fixture mixes an escape with a raw control byte, which is why nothing reached it. The
     * fast-path site's own verdict was never measured on its own, so this test asserts BOTH sides
     * explicitly rather than relying on one being covered.
     */
    #[test]
    fn a_raw_control_byte_is_refused_on_both_sides_of_an_escape() {
        // Before any escape — the fast-path scan.
        assert!(parse("\"a\u{1}b\"").is_err(), "a raw 0x01 before an escape");

        // AFTER an escape, which is the loop the fast path hands off to.
        assert!(
            parse("\"a\\nb\u{1}c\"").is_err(),
            "a raw 0x01 after an escape"
        );
        assert!(
            parse("\"\\u0041\u{1f}\"").is_err(),
            "a raw 0x1f after a \\u escape"
        );
        assert!(
            parse("\"\\t\u{0}\"").is_err(),
            "a raw NUL after a tab escape"
        );

        // The control: the same strings with the control byte ESCAPED are valid, so these rows pin
        // the rawness rather than refusing the character outright.
        assert_eq!(ok(r#""a\nb\u0001c""#), Json::Str("a\nb\u{1}c".into()));
        assert_eq!(ok(r#""\u0041\u001f""#), Json::Str("A\u{1f}".into()));
    }

    #[test]
    fn every_json_whitespace_byte_is_skipped() {
        // RFC 8259 names exactly four: space, tab, LF and CR. A document carrying each of them in
        // every legal position must parse — a CRLF-indented file is the common case that a parser
        // forgetting `\r` would refuse.
        let crlf = "{\r\n  \"a\" : 1 ,\r\n  \"b\" : [ true , null ]\r\n}";
        let parsed = parse(crlf).expect("a CRLF-indented document is valid JSON");

        assert_eq!(parsed.get("a"), Some(&Json::Num(1.0)));
        assert_eq!(
            parsed.get("b"),
            Some(&Json::Arr(vec![Json::Bool(true), Json::Null])),
        );

        // Each byte on its own, around a bare scalar, so no single row can carry the others.
        for (what, ws) in [("space", " "), ("tab", "\t"), ("LF", "\n"), ("CR", "\r")] {
            let doc = format!("{ws}[{ws}1{ws},{ws}2{ws}]{ws}");

            assert_eq!(
                parse(&doc),
                Ok(Json::Arr(vec![Json::Num(1.0), Json::Num(2.0)])),
                "{what} must be skipped as whitespace",
            );
        }

        // The control: a byte that is NOT JSON whitespace is still a parse error, so the rows above
        // pin the specific set rather than "skip anything unrecognised".
        assert!(
            parse("\u{0b}[1]").is_err(),
            "a vertical tab is not JSON whitespace"
        );
        assert!(
            parse("\u{a0}[1]").is_err(),
            "a non-breaking space is not JSON whitespace"
        );
    }

    #[test]
    fn arrays_and_objects() {
        assert_eq!(ok("[]"), Json::Arr(vec![]));
        assert_eq!(ok("{}"), Json::Obj(vec![]));
        assert_eq!(
            ok("[1,2,3]"),
            Json::Arr(vec![Json::Num(1.0), Json::Num(2.0), Json::Num(3.0)])
        );
        assert_eq!(
            ok(r#"{ "a" : 1 , "b" : [true, null] }"#),
            Json::Obj(vec![
                ("a".into(), Json::Num(1.0)),
                ("b".into(), Json::Arr(vec![Json::Bool(true), Json::Null])),
            ])
        );
        // Duplicate key: last wins.
        assert_eq!(
            ok(r#"{"a":1,"a":2}"#),
            Json::Obj(vec![("a".into(), Json::Num(2.0))])
        );
    }

    #[test]
    fn rejects_malformed() {
        assert!(bad(""));
        assert!(bad("{not json"));
        assert!(bad("[1,2,]")); // trailing comma
        assert!(bad("{\"a\":1,}")); // trailing comma
        assert!(bad("01")); // leading zero
        assert!(bad("1.")); // bare fraction
        assert!(bad("1e")); // bare exponent
        assert!(bad("-")); // lone sign
        assert!(bad("42 43")); // trailing content
        assert!(bad("nul")); // truncated keyword
        assert!(bad("'single'")); // single quotes
        assert!(bad("{a:1}")); // unquoted key
        assert!(bad("\"\\x\"")); // bad escape
        assert!(bad("\"\\ud83e\"")); // lone high surrogate
        assert!(bad("\"\\udd80\"")); // lone low surrogate
        assert!(bad("\"raw\tcontrol\"".replace("\\t", "\t").as_str())); // literal control in string
    }

    #[test]
    fn deep_nesting_is_bounded() {
        let deep = format!("{}1{}", "[".repeat(2000), "]".repeat(2000));
        assert!(bad(&deep));
    }

    #[test]
    fn accessors() {
        let v = ok(r#"{"s":"x","n":5,"xs":[1]}"#);
        assert_eq!(v.get("s").and_then(Json::as_str), Some("x"));
        assert_eq!(v.get("n").and_then(Json::as_f64), Some(5.0));
        assert_eq!(
            v.get("xs").and_then(Json::as_array).map(<[_]>::len),
            Some(1)
        );
        assert!(v.get("missing").is_none());
        assert!(v.as_object().is_some());
    }
}
