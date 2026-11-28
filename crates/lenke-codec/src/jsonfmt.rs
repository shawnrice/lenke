//! Serde-free JSON serialization primitives — one number formatter, one string
//! escaper, one value writer — byte-identical to the TS engine's `jsonfmt` (so the
//! shared codecs emit exactly what the now-removed lenke-core did before they moved here).

use crate::model::Value;
use std::fmt::Write as _;

/// Append `s` as a JSON string literal (quotes included), standard escape set.
/// Matches `serde_json` / JS `JSON.stringify`.
pub fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    // Fast path: nothing to escape (ids/names/most values) → one bulk copy, no
    // per-char match. Only `"`, `\`, and control bytes (< 0x20) escape, and each is a
    // single byte in UTF-8, so scanning bytes is exact.
    if s.bytes().all(|b| b >= 0x20 && b != b'"' && b != b'\\') {
        out.push_str(s);
        out.push('"');
        return;
    }
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Format a finite `f64` exactly as JS `Number.prototype.toString` (ECMA-262):
/// fixed for `-6 < n <= 21`, exponential outside, `-0` → `0`. Allocating wrapper
/// over [`push_js_number`] for callers that need an owned `String`.
#[must_use]
pub fn js_number(x: f64) -> String {
    let mut out = String::new();
    push_js_number(&mut out, x);
    out
}

/// A fixed 32-byte scratch that `write!` can target with no heap allocation — big
/// enough for any `{:e}`-formatted `f64` (≤17 mantissa digits + `.` + `e±NNN`).
struct Scratch {
    buf: [u8; 32],
    len: usize,
}
impl std::fmt::Write for Scratch {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let b = s.as_bytes();
        let end = self.len + b.len();
        if end > self.buf.len() {
            return Err(std::fmt::Error);
        }
        self.buf[self.len..end].copy_from_slice(b);
        self.len = end;
        Ok(())
    }
}

/// Write `x` as its JS `Number.toString` form straight into `out` — the hot-path
/// twin of [`js_number`] with NO per-number allocation. Byte-identical (proven in
/// tests): the shortest decimal (`{:e}`) and the exponent digits both land in stack
/// buffers, and the ECMA-262 fixed/exponential formatting is the same.
pub fn push_js_number(out: &mut String, x: f64) {
    if x == 0.0 {
        out.push('0');
        return;
    }
    let neg = x < 0.0;
    let mut sci = Scratch {
        buf: [0; 32],
        len: 0,
    };
    let _ = write!(sci, "{:e}", x.abs());
    // ASCII by construction (digits, '.', 'e', '-', '+').
    let sci_s = unsafe { std::str::from_utf8_unchecked(&sci.buf[..sci.len]) };
    let (mant, exp_str) = sci_s.split_once('e').expect("{:e} always has an 'e'");
    let exp: i32 = exp_str.parse().expect("valid base-10 exponent");
    // Significant digits with the '.' removed, into a stack buffer (≤17 for f64).
    let mut dig = [0u8; 24];
    let mut dn = 0;
    for &c in mant.as_bytes() {
        if c != b'.' {
            dig[dn] = c;
            dn += 1;
        }
    }
    let digits = unsafe { std::str::from_utf8_unchecked(&dig[..dn]) };
    let k = dn as i32;
    let n = exp + 1;

    if neg {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        let e = n - 1;
        out.push(if e >= 0 { '+' } else { '-' });
        push_u32(out, e.unsigned_abs());
    }
}

/// Append `v`'s decimal digits with no allocation (a tiny itoa for the exponent).
fn push_u32(out: &mut String, v: u32) {
    if v == 0 {
        out.push('0');
        return;
    }
    let mut b = [0u8; 10];
    let mut i = 0;
    let mut v = v;
    while v > 0 {
        b[i] = b'0' + (v % 10) as u8;
        i += 1;
        v /= 10;
    }
    while i > 0 {
        i -= 1;
        out.push(b[i] as char);
    }
}

/// A finite number, or `null` for NaN/±Infinity.
pub fn push_num(out: &mut String, x: f64) {
    if x.is_finite() {
        push_js_number(out, x);
    } else {
        out.push_str("null");
    }
}

/// The JSON tagged form of a temporal: `{"@<tag>":"<iso>"}`.
pub fn push_temporal(out: &mut String, tag: &str, iso: &str) {
    out.push_str("{\"@");
    out.push_str(tag);
    out.push_str("\":");
    push_json_str(out, iso);
    out.push('}');
}

/// Emit a neutral [`Value`] as a JSON value (the one writer for every codec).
pub fn push_value(out: &mut String, v: &Value) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Num(x) => push_num(out, *x),
        Value::Str(s) => push_json_str(out, s),
        Value::Temporal { tag, iso } => push_temporal(out, tag, iso),
        Value::List(a) => {
            out.push('[');
            for (i, e) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_value(out, e);
            }
            out.push(']');
        }
        Value::Map(pairs) => {
            out.push('{');
            for (i, (k, e)) in pairs.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                // Escape a `@`-leading key so the map is not read back as a temporal.
                push_json_str(out, &crate::json::escape_record_key(k));
                out.push(':');
                push_value(out, e);
            }
            out.push('}');
        }
    }
}

#[cfg(test)]
mod primitive_tests {
    use super::*;
    use crate::model::Value;

    /*
     * Item 2557: these primitives are what BOTH value writers delegate to — `push_value` here and
     * `push_value_ref` in `stream`. That is why `stream`'s byte-identity test cannot see a defect
     * in any of them: it compares the two writers against EACH OTHER, and both call the same
     * broken primitive, so the bytes still match.
     *
     * Measured, with each mutant run against the codec crate AND its engine consumer:
     *
     *     the escape fast path forgets the backslash   codec 0  engine 0   SURVIVED
     *     a newline is emitted RAW                     codec 0  engine 0   SURVIVED
     *     a non-finite emits `0` instead of `null`     codec 0  engine 0   SURVIVED
     *     a map key is not @-escaped                   codec 0  engine 0   SURVIVED
     *     a temporal loses its `@` sigil               codec 0  engine 1   consumer only
     *
     * Reachability is proven for every one — panicking in `push_json_str` fails 4 codec + 7 engine
     * tests, `push_num` 4 + 6, `push_value` 2 + 5, `push_temporal` 1 + 4 — so none of these is an
     * unreached line. The first two emit text that is not JSON at all; the third is a wrong VALUE
     * where `null` is the documented answer; the fourth makes a map key read back as a temporal.
     *
     * The oracle is an independent JSON reader (python's `json` at authoring time, `serde_json` in
     * the assertion), never this module's own notion of correctness.
     */
    fn json_value(v: &Value) -> String {
        let mut out = String::new();
        push_value(&mut out, v);
        out
    }

    /// Every string this escaper emits must be JSON that decodes back to the SAME string. The two
    /// escaping mutants both break exactly this and nothing else noticed.
    #[test]
    fn every_escaped_string_decodes_back_to_itself() {
        let cases: [&str; 18] = [
            "",
            "plain",
            "a backslash: \\",
            "a quote: \"",
            "both: \\\"",
            "a newline: \n",
            "a carriage return: \r",
            "a tab: \t",
            "a backspace: \u{08}",
            "a form feed: \u{0c}",
            "a NUL: \u{00}",
            "a bell: \u{07}",
            "unit separator: \u{1f}",
            // 0x20 is the first byte the fast path may pass through untouched.
            "a space: ",
            "trailing backslash\\",
            "\\\\double",
            "mixed \\ \" \n end",
            "unicode: héllo ☃ 𝄞",
        ];

        for case in cases {
            let mut out = String::new();
            push_json_str(&mut out, case);

            let decoded: String = serde_json::from_str(&out)
                .unwrap_or_else(|e| panic!("not valid JSON for {case:?}: {out} ({e})"));

            assert_eq!(decoded, case, "escaping changed the value: {out}");
        }
    }

    /// A literal pin on the two forms a reader would not predict, so the table above cannot be
    /// satisfied by an escaper that is merely self-consistent.
    #[test]
    fn the_control_escapes_use_the_short_forms_and_lowercase_hex() {
        let mut out = String::new();
        push_json_str(&mut out, "\u{08}\u{0c}\n\r\t");
        assert_eq!(out, r#""\b\f\n\r\t""#);

        let mut other = String::new();
        push_json_str(&mut other, "\u{00}\u{1f}");
        assert_eq!(other, r#""\u0000\u001f""#);
    }

    /// `push_num`'s documented contract: a finite number, or **`null`** for NaN/±Infinity. A
    /// mutant emitting `0` survived both crates, and `0` is a legitimate value — so this asserts
    /// the token.
    #[test]
    fn a_non_finite_number_is_the_null_token_not_a_zero() {
        for x in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut out = String::new();
            push_num(&mut out, x);
            assert_eq!(out, "null", "{x:?} must render as the null token");
        }

        // The control: an ORDINARY number is NOT turned into `null`, so a render-everything-null
        // mutant cannot pass the row above.
        let mut zero = String::new();
        push_num(&mut zero, 0.0);
        assert_eq!(zero, "0");

        let mut ordinary = String::new();
        push_num(&mut ordinary, 2.5);
        assert_eq!(ordinary, "2.5");
    }

    /// A temporal's `@` sigil is what tells a reader this object is a temporal and not a map. It
    /// was pinned only in the engine, so the codec could not be changed safely on its own.
    #[test]
    fn a_temporal_carries_the_at_sigil_and_its_iso_is_a_json_string() {
        assert_eq!(
            json_value(&Value::Temporal {
                tag: "date".to_string(),
                iso: "2024-01-15".to_string(),
            }),
            r#"{"@date":"2024-01-15"}"#,
        );

        // The control: an ordinary single-key MAP must NOT gain a sigil, or the two shapes would
        // be indistinguishable in the other direction.
        assert_eq!(
            json_value(&Value::Map(vec![(
                "date".to_string(),
                Value::Str("2024-01-15".to_string()),
            )])),
            r#"{"date":"2024-01-15"}"#,
        );
    }

    /// A map key that LOOKS like a temporal tag is escaped so the document does not read back as a
    /// temporal. Dropping the escape survived both crates.
    #[test]
    fn a_map_key_that_looks_like_a_temporal_is_escaped_and_still_round_trips() {
        let encoded = json_value(&Value::Map(vec![("@date".to_string(), Value::Num(1.0))]));

        // Whatever the escape spelling is, the key must not be the bare sigil form — that is
        // exactly the collision the escape exists to prevent.
        assert_ne!(
            encoded, r#"{"@date":1}"#,
            "the @-leading key was not escaped"
        );

        let decoded: serde_json::Value = serde_json::from_str(&encoded)
            .unwrap_or_else(|e| panic!("not valid JSON: {encoded} ({e})"));
        let obj = decoded.as_object().expect("an object");

        assert_eq!(obj.len(), 1, "one key: {encoded}");
        assert!(
            !obj.contains_key("@date"),
            "the key is still the temporal spelling: {encoded}",
        );

        // And the escape's real partner recovers the original key, so the pair is a round trip
        // rather than a one-way mangling.
        let (key, value) = obj.iter().next().expect("the one key");

        assert_eq!(
            crate::json::unescape_record_key(key),
            "@date",
            "the escaped key does not unescape back: {encoded}",
        );
        assert_eq!(value.as_f64(), Some(1.0), "the value changed: {encoded}");
    }
}

#[cfg(test)]
mod jsnum_tests {
    use super::*;

    /*
     * Item 2557: the test below compares `push_js_number` against `reference`, which is a
     * TRANSCRIPTION of the same algorithm — deliberately, because it was written to prove the
     * non-allocating rewrite equalled the allocating original, and for THAT question a copy is the
     * right oracle.
     *
     * What it cannot do is check the stated contract: "exactly JS `Number.prototype.toString`
     * (ECMA-262)" — an error PRESENT IN THE ORIGINAL is transcribed into the oracle with it.
     *
     * MEASURED, not reasoned: moving the ECMA small-number bound `-6 < n` to `-5 < n` in BOTH this
     * function and the transcription below leaves the 20,026-value sweep PASSING and fails only
     * `the_formatter_agrees_with_real_javascript`. (Moving `n <= 21` in both arms instead makes the
     * slice `digits[..21]` index out of range, so that edit panics rather than diverging — which is
     * why the demonstration uses the small-number bound.)
     *
     * So `the_formatter_agrees_with_real_javascript` carries a table taken from an actual JS
     * engine — `String(x)` for each value, keyed by the f64's BITS so each input is rebuilt
     * bit-exactly with no parsing in between. It spans the fixed/exponential boundaries the
     * self-referential arm leaves unexamined (1e20 fixed, 1e21 exponential, 1e-6 vs 1e-7).
     */
    #[test]
    fn the_formatter_agrees_with_real_javascript() {
        // (f64 bits, `String(x)` as a real JS engine printed it)
        const JS: &[(u64, &str)] = &[
            (0x0000000000000000_u64, "0"),
            (0x8000000000000000_u64, "0"),
            (0x3ff0000000000000_u64, "1"),
            (0xbff0000000000000_u64, "-1"),
            (0x3fe0000000000000_u64, "0.5"),
            (0xbfe0000000000000_u64, "-0.5"),
            (0x4059000000000000_u64, "100"),
            (0x4004000000000000_u64, "2.5"),
            (0x4045000000000000_u64, "42"),
            (0xbf1a36e2eb1c432d_u64, "-0.0001"),
            (0x40c81cd6e631f8a1_u64, "12345.6789"),
            (0x4415af1d78b58c40_u64, "100000000000000000000"),
            (0x444b1ae4d6e2ef50_u64, "1e+21"),
            (0x4480f0cf064dd592_u64, "1e+22"),
            (0x444b1ae4a9696713_u64, "999999900000000000000"),
            (0x4454542ba12a337c_u64, "1.5e+21"),
            (0x3eb0c6f7a0b5ed8d_u64, "0.000001"),
            (0x3e7ad7f29abcaf48_u64, "1e-7"),
            (0x3ee4f8b588e368f1_u64, "0.00001"),
            (0x42dc12218377de40_u64, "123456789012345"),
            (0x4450bb448ec2f608_u64, "1.2345678901234568e+21"),
            (0x3fb999999999999a_u64, "0.1"),
            (0x3fc999999999999a_u64, "0.2"),
            (0x3fd3333333333333_u64, "0.3"),
            (0x3fd5555555555555_u64, "0.3333333333333333"),
            (0x7fefffffffffffff_u64, "1.7976931348623157e+308"),
            (0x0000000000000001_u64, "5e-324"),
            (0x7fe1ccf385ebc8a0_u64, "1e+308"),
            (0x000730d67819e8d2_u64, "1e-308"),
            (0x3cb0000000000000_u64, "2.220446049250313e-16"),
            (0x433fffffffffffff_u64, "9007199254740991"),
            (0xc33fffffffffffff_u64, "-9007199254740991"),
            (0xb707be40a5cd4931_u64, "-1.330850927496565e-43"),
            (0xc76c58083acd8a16_u64, "-1.1773585288640727e+36"),
            (0x2f60be57ac135f59_u64, "1.7651355767602846e-80"),
            (0x8037d4d53edf828d_u64, "-1.3256644533730995e-307"),
            (0xb8aa162dbe15e1f6_u64, "-9.81270164268583e-36"),
            (0x3e6d016230f9f1cc_u64, "5.402677605030279e-8"),
            (0x8a2525e271786bda_u64, "-8.596521924726901e-260"),
            (0xd131dc8b69ce563f_u64, "-1.355429095480293e+83"),
            (0x30606d5189a4b37e_u64, "1.1349324828179332e-75"),
            (0xde935e6c99e6a0f4_u64, "-3.869738407766827e+147"),
            (0x669de7900462b1c5_u64, "2.0330800678379492e+186"),
            (0xa8728b791b1a26cf_u64, "-7.530506578352988e-114"),
            (0xfc96f1cc9ce1ddb1_u64, "-1.4310504578679167e+292"),
            (0xd7d4e4c7f758f029_u64, "-1.2863324386809782e+115"),
            (0xb7851f554fbbfbaf_u64, "-3.03091511054936e-41"),
            (0x9af667049d01340b_u64, "-8.638083659257388e-179"),
            (0x3f5f46e5d87ba3b7_u64, "0.0019089932047171418"),
            (0x8acd471a0aa1b0ad_u64, "-1.2186844606809689e-256"),
            (0xc0668402d88d3992_u64, "-180.12534740050302"),
            (0x038f88dcc5719643_u64, "1.5800171261951715e-291"),
            (0x1c9afe7c892f7be1_u64, "6.9850758612016305e-171"),
            (0xe98410c82d726020_u64, "-1.9198986307766715e+200"),
            (0x3412515ff24229f2_u64, "7.295512740945536e-58"),
            (0x971ae378565ebce6_u64, "-2.2481760454846315e-197"),
            (0xb5ccfa2e19c70b73_u64, "-1.548988276028221e-49"),
            (0xaae17d47ef42c602_u64, "-3.904324130274493e-102"),
            (0x9b7bc5dbf4c107f5_u64, "-2.7414705491773473e-176"),
            (0x4134d5083875834c_u64, "1365256.2205431042"),
            (0x55166a5290d1a59b_u64, "7.84446880990954e+101"),
            (0x2140e69b861a6147_u64, "1.65218882852056e-148"),
            (0x56969dfc159e182d_u64, "1.3279321907194893e+109"),
            (0x7207184696017ad1_u64, "1.924958001701375e+241"),
            (0x698b1c83038eeec4_u64, "2.5940519174495668e+200"),
            (0xc28449b85114533d_u64, "-2788357186186.405"),
            (0xe1806ad76a444de7_u64, "-4.616265001050876e+161"),
            (0x2d77ed7689f5072a_u64, "1.1746277575839321e-89"),
            (0x94901f10852cf993_u64, "-1.225926183676647e-209"),
            (0x1aa8fa7f1ca9d035_u64, "3.009809417514094e-180"),
            (0x95fbc4ffa4017868_u64, "-8.857096864524024e-203"),
            (0x35c5f65e7603930f_u64, "1.1740054233524843e-49"),
            (0x28587236731e17e7_u64, "2.4817155973532284e-114"),
            (0x90e375cd4154eec9_u64, "-2.567082111488203e-227"),
            (0xfce0c4db2882765a_u64, "-3.346818445789859e+293"),
            (0xd9fd96cf2457c342_u64, "-3.1296079999556397e+125"),
            (0x71847f97e7b5fae9_u64, "6.674009016336726e+238"),
            (0x55afd9a55af11c3c_u64, "5.7069017426447983e+104"),
            (0x9a96f89bb300fe73_u64, "-1.3839643086314643e-180"),
            (0x3d79756779ad6add_u64, "1.447154440814549e-12"),
            (0xf75c66fa043c9b1b_u64, "-9.158175440161931e+266"),
            (0xa0b25b1732dfa9ae_u64, "-3.504741897090193e-151"),
            (0x2a092d66913f422a_u64, "3.4305321420776265e-106"),
            (0xac366ab719797116_u64, "-1.0494846644574837e-95"),
            (0x86a7cb2f74313f38_u64, "-1.3422575154206293e-276"),
            (0x331303775a11868d_u64, "1.1554838806007316e-62"),
            (0x12a77a87ebbc3c5b_u64, "8.31392366707061e-219"),
            (0x3566188cc13bbc8a_u64, "1.8455354918392792e-51"),
            (0x79564c97b142ba2d_u64, "3.0881978612446723e+276"),
            (0x63c53bcce64c4e88_u64, "4.102901283435889e+172"),
            (0x2e4e515bb2fa8eba_u64, "1.2192394502471035e-85"),
        ];

        for &(bits, expected) in JS {
            let x = f64::from_bits(bits);

            assert_eq!(
                js_number(x),
                expected,
                "diverged from JS at bits {bits:#018x} ({x:?})",
            );
        }

        // Anti-vacuity: the table must actually span both formatting regimes, or a formatter that
        // only ever emits fixed notation would pass it.
        let fixed = JS.iter().filter(|(_, s)| !s.contains('e')).count();
        let exponential = JS.len() - fixed;

        assert!(fixed > 10, "only {fixed} fixed-notation rows");
        assert!(exponential > 5, "only {exponential} exponential rows");
    }

    // The ORIGINAL allocating implementation, as an oracle.
    fn reference(x: f64) -> String {
        if x == 0.0 {
            return "0".to_string();
        }
        let neg = x < 0.0;
        let sci = format!("{:e}", x.abs());
        let (mant, exp_str) = sci.split_once('e').unwrap();
        let exp: i32 = exp_str.parse().unwrap();
        let digits: String = mant.chars().filter(|c| *c != '.').collect();
        let k = digits.len() as i32;
        let n = exp + 1;
        let mut out = String::new();
        if neg {
            out.push('-');
        }
        if k <= n && n <= 21 {
            out.push_str(&digits);
            out.extend(std::iter::repeat_n('0', (n - k) as usize));
        } else if 0 < n && n <= 21 {
            out.push_str(&digits[..n as usize]);
            out.push('.');
            out.push_str(&digits[n as usize..]);
        } else if -6 < n && n <= 0 {
            out.push_str("0.");
            out.extend(std::iter::repeat_n('0', (-n) as usize));
            out.push_str(&digits);
        } else {
            out.push_str(&digits[..1]);
            if k > 1 {
                out.push('.');
                out.push_str(&digits[1..]);
            }
            out.push('e');
            let e = n - 1;
            out.push(if e >= 0 { '+' } else { '-' });
            out.push_str(&e.abs().to_string());
        }
        out
    }

    #[test]
    fn push_js_number_matches_the_original_across_the_range() {
        let mut xs: Vec<f64> = vec![
            0.0,
            -0.0,
            1.0,
            -1.0,
            0.5,
            -0.5,
            100.0,
            1e21,
            1e-6,
            1e-7,
            9.999999e20,
            1.5e21,
            123456789012345.0,
            0.1,
            0.2,
            0.3,
            1.0 / 3.0,
            f64::MAX,
            f64::MIN_POSITIVE,
            5e-324,
            2.5,
            42.0,
            -0.0001,
            12345.6789,
            1e308,
            1e-308,
        ];
        // A spread of magnitudes and mantissas.
        let mut seed: u64 = 0x1234_5678;
        for _ in 0..20000 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let bits = seed ^ (seed >> 29);
            let x = f64::from_bits(bits);
            if x.is_finite() {
                xs.push(x);
            }
        }
        for &x in &xs {
            assert_eq!(
                js_number(x),
                reference(x),
                "diverged at {x:?} (bits {:#x})",
                x.to_bits()
            );
        }
    }
}
