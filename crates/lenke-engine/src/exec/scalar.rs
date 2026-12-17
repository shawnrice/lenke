//! The scalar function library — every `Expr::Call`, dispatched by `call_scalar`.
//!
//! `call_scalar_checked` is the entry that validates arity and argument types; `call_scalar` is
//! the raw dispatch. The families are temporal (`date_part`, `temporal_ctor`, `duration_between`,
//! `temporal_arith`), string (`str_map`, `substring`, `regex_match`, the `utf16_*` helpers),
//! numeric (`scalar_num_fn`, `unary_num_fn`, `to_number`) and list/set (`list_set_op`).
//!
//! Two standing rules. STRING INDEXING IS UTF-16, because that is what the TypeScript engine
//! does and the two must agree to the byte. And the numeric model is ONE type, f64: a bigint is
//! `E_INVALID_VALUE`, and NaN/Inf/undefined render as null. Any new function needs an entry in
//! the TS/native differential harness, not just a unit test — a last-ulp `power()` difference is
//! the one deviation currently open, and libm constants are not foldable, so never assert engine
//! math against a plain Rust literal computation (the compiler folds it at build time and glibc
//! has moved a result by 1 ulp).

use super::*;
use crate::batch::Col;
use crate::gstr::GStr;
use crate::value::{self, Value};

/// A Gremlin value's type as a fault names it — the TS engine's `gremlinTypeName` (`executor/runtime.ts`), name for
/// name: the `by('k')` fault (Q3) and the `min()`/`max()` cross-type fault (Q2) read the same in both engines.
pub(crate) fn gremlin_type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::List(_) => "a list",
        Value::Temporal(_) => "a temporal value",
        Value::Str(_) => "a string",
        Value::Num(_) => "a number",
        Value::Bool(_) => "a boolean",
        _ => "an unsupported value",
    }
}

/// The class a Gremlin `min()`/`max()` value is comparable WITHIN (owner ruling 2026-12-13, Q2), as TinkerPop's
/// `ClassCastException` draws it: numbers, strings, booleans, and one temporal kind each. The TS twin is
/// `comparableClass` (`executor/aggregation.ts`).
pub(crate) fn comparable_class(v: &Value) -> u8 {
    use crate::temporal::TemporalKind as K;
    match v {
        Value::Num(_) => 0,
        Value::Str(_) => 1,
        Value::Bool(_) => 2,
        Value::List(_) => 3,
        Value::Record(_) | Value::Map(_) => 4,
        Value::Node(_) | Value::Edge(_) => 5,
        Value::Null => 6,
        Value::Temporal(t) => match t.kind() {
            K::Date => 10,
            K::Time => 11,
            K::DateTime => 12,
            K::ZonedTime => 13,
            K::ZonedDateTime => 14,
            K::Duration => 15,
        },
    }
}

/// The cross-type `min()`/`max()` fault, its two type names in SORTED order: which one a fold met first is walk
/// order, which is not contracted. The same text as the TS engine's `assertMutuallyComparable`.
pub(crate) fn cross_type_error(a: &Value, b: &Value) -> String {
    let mut names = [gremlin_type_name(a), gremlin_type_name(b)];
    names.sort_unstable();
    format!(
        "min()/max() cannot compare across types (got {} and {})",
        names[0], names[1]
    )
}

/// The GQL type of a value, as a type error names it: `requires a number (got a string)` (owner ruling 2026-12-13,
/// Q6). KEEP IN LOCKSTEP with the TS `typeName` (`packages/gql/src/executor/scalars.ts`): the two engines name every
/// type the same, so a faulting query reads the same in both. A temporal is named by its kind; a record and a map are
/// both `a map`, which is what the user wrote.
pub(crate) fn type_name(v: &Value) -> &'static str {
    use crate::temporal::TemporalKind as K;
    match v {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Num(_) => "a number",
        Value::Str(_) => "a string",
        Value::List(_) => "a list",
        Value::Record(_) | Value::Map(_) => "a map",
        Value::Node(_) => "a node",
        Value::Edge(_) => "an edge",
        Value::Temporal(t) => match t.kind() {
            K::Date => "a date",
            K::Time => "a local time",
            K::DateTime => "a local datetime",
            K::ZonedTime => "a zoned time",
            K::ZonedDateTime => "a zoned datetime",
            K::Duration => "a duration",
        },
    }
}

/// Dispatch a scalar function over its already-evaluated argument row. Arity is
/// enforced by the parser, so indexing `args` here is safe. NULL / wrong-type
/// arguments yield NULL (no coercion, no throw).
/// The fallible wrapper around [`call_scalar`]: nearly every scalar function is
/// total, but a temporal component accessor of a kind that lacks that component
/// (`_year` of a time, `_hour` of a date) FAULTS with `E_INVALID_VALUE`. A non-null
/// NON-temporal argument (a number or string — never coerced) is ALSO a data
/// exception (matching the TS engine); only a NULL arg yields NULL (nullish propagation).
pub(super) fn call_scalar_checked(name: &str, args: &[Value]) -> Result<Value, String> {
    // Gremlin `by('k')` on a value that is not an Element or a Map RAISES, as TinkerPop does (owner ruling 2026-12-13,
    // Q3). Lowered by `gremlin::guarded_by_key` as `_gremlin_by_key(value, value.k, 'k')`: the property read is
    // passed through for an element or a map, and anything else faults with TinkerPop's wording and the TS engine's
    // type names (`gremlinTypeName` in `executor/runtime.ts`).
    // `_gremlin_by_present(value, presence, 'k')` is the guarded twin of the absent-key gate (`key_present_gate`):
    // the presence test for an element or a map, the same raise as `_gremlin_by_key` for anything else.
    if name == "_gremlin_by_key" || name == "_gremlin_by_present" {
        return match &args[0] {
            Value::Node(_) | Value::Edge(_) | Value::Record(_) | Value::Map(_) => {
                Ok(args[1].clone())
            }
            other => {
                let key = match &args[2] {
                    Value::Str(k) => k.to_string(),
                    _ => String::new(),
                };
                let got = gremlin_type_name(other);
                Err(format!(
                    "E_INVALID_VALUE: The by(\"{key}\") modulator can only be applied to a traverser that is an \
                     Element or a Map (got {got})"
                ))
            }
        };
    }
    // Gremlin `math()`: every variable must resolve to a NUMBER, as in TinkerPop 3.7.3 (`The variable _ for math() step
    // must resolve to a Number`), so a stored null, a string or a boolean RAISES rather than answering null (owner ruling
    // 2026-12-17). Lowered by `gremlin::MathParser` as `_gremlin_math_num(read, 'name')` around each variable read; the
    // TS twin is `mathNumber` (`executor/misc.ts`).
    if name == "_gremlin_math_num" {
        return match &args[0] {
            Value::Num(_) => Ok(args[0].clone()),
            other => {
                let var = match &args[1] {
                    Value::Str(k) => k.to_string(),
                    _ => String::new(),
                };
                Err(format!(
                    "E_INVALID_VALUE: The variable {var} for math() step must resolve to a Number (got {})",
                    gremlin_type_name(other)
                ))
            }
        };
    }
    if matches!(
        name,
        "_year" | "_month" | "_day" | "_hour" | "_minute" | "_second"
    ) {
        return match &args[0] {
            Value::Temporal(t) => date_part(name.trim_start_matches('_'), *t)
                .map(|n| Value::Num(n as f64))
                .ok_or_else(|| {
                    format!(
                        "E_INVALID_VALUE: {} is undefined for this temporal kind",
                        name.trim_start_matches('_')
                    )
                }),
            Value::Null => Ok(Value::Null),
            other => Err(format!(
                "E_INVALID_VALUE: {}() requires a temporal value (got {})",
                name.trim_start_matches('_'),
                type_name(other)
            )),
        };
    }
    // Numeric scalar functions take numbers only — a non-null, non-numeric argument
    // (a string, bool, temporal, list) is a data exception, never coerced (the same
    // SQL rule as arithmetic and the temporal accessors above). `sqrt('1e300')`
    // throws rather than silently returning NULL or coercing the string. A NULL arg
    // still propagates to NULL inside `call_scalar`. Unlike an arithmetic OPERATOR
    // (which propagates null before type-checking), a named function VALIDATES its
    // non-null arguments even beside a null: `atan2(null, duration)` is a type error.
    if matches!(
        name,
        "abs"
            | "sign"
            | "floor"
            | "ceil"
            | "ceiling"
            | "sqrt"
            | "exp"
            | "ln"
            | "log10"
            | "sin"
            | "cos"
            | "tan"
            | "asin"
            | "acos"
            | "atan"
            | "sinh"
            | "cosh"
            | "tanh"
            | "cot"
            | "degrees"
            | "radians"
            | "round"
            | "log"
            | "power"
            | "mod"
            | "atan2"
    ) {
        if let Some(bad) = args
            .iter()
            .find(|a| !a.is_null() && !matches!(a, Value::Num(_)))
        {
            return Err(format!(
                "E_INVALID_VALUE: {name}() requires a number (got {})",
                type_name(bad)
            ));
        }
    }
    // String / byte scalar functions take strings — a non-null, non-string argument is a
    // data exception, never coerced (the same rule as the numeric functions above; only a
    // NULL arg propagates to NULL). Mixed-arity fns type each position: `left`/`right`/
    // `substring` take a string then number(s); the rest are all-string. `reverse`/`size`/
    // `cardinality` are polymorphic over a string OR a list, so they fault only on neither.
    {
        let (str_pos, num_pos): (&[usize], &[usize]) = match name {
            "upper" | "lower" | "char_length" | "character_length" | "byte_length"
            | "octet_length" => (&[0], &[]),
            "trim" | "btrim" | "ltrim" | "rtrim" => (&[0, 1], &[]),
            "split" | "starts_with" | "ends_with" | "contains" | "regex_match" => (&[0, 1], &[]),
            "replace" => (&[0, 1, 2], &[]),
            "left" | "right" => (&[0], &[1]),
            "substring" => (&[0], &[1, 2]),
            _ => (&[], &[]),
        };
        for &i in str_pos {
            if let Some(a) = args.get(i) {
                if !a.is_null() && !matches!(a, Value::Str(_)) {
                    return Err(format!(
                        "E_INVALID_VALUE: {name}() requires a string (got {})",
                        type_name(a)
                    ));
                }
            }
        }
        for &i in num_pos {
            if let Some(a) = args.get(i) {
                if !a.is_null() && !matches!(a, Value::Num(_)) {
                    return Err(format!(
                        "E_INVALID_VALUE: {name}() requires a number (got {})",
                        type_name(a)
                    ));
                }
            }
        }
        if matches!(name, "reverse" | "size" | "cardinality") {
            if let Some(bad) = args
                .first()
                .filter(|a| !a.is_null() && !matches!(a, Value::Str(_) | Value::List(_)))
            {
                return Err(format!(
                    "E_INVALID_VALUE: {name}() requires a string or list (got {})",
                    type_name(bad)
                ));
            }
        }
        // `||` concatenation (lowered to `concat`): operands must be homogeneous and
        // concatenable — all strings OR all lists. A NULL operand makes the whole result
        // NULL (handled in the fold); a non-null operand that is neither a string nor a
        // list, or a string/list mix, is a data exception — never JS-string-coerced.
        if name == "concat" {
            let non_null: Vec<&Value> = args.iter().filter(|a| !a.is_null()).collect();
            let all_str = non_null.iter().all(|a| matches!(a, Value::Str(_)));
            let all_list = non_null.iter().all(|a| matches!(a, Value::List(_)));
            if !non_null.is_empty() && !all_str && !all_list {
                return Err(
                    "E_INVALID_VALUE: || requires all operands to be strings or all lists \
                     (values are not coerced)"
                        .into(),
                );
            }
        }
    }
    // `to_boolean(NaN)` / `CAST(NaN AS BOOLEAN)` is an invalid conversion — a NaN is a live
    // value in GQL (only nulled at JSON egress), so it faults at the conversion rather than
    // becoming a null that trips a type error at a later consumer. (`Inf` → true, nonzero.)
    if matches!(name, "to_boolean" | "toboolean")
        && matches!(args.first(), Some(Value::Num(x)) if x.is_nan())
    {
        return Err("E_INVALID_VALUE: cannot convert NaN to a boolean".into());
    }
    Ok(call_scalar(name, args))
}

/// Does the (non-null) value `v` match the IS TYPED scalar category `category`?
/// `integer` requires an integral finite number; `float` any number. Replicates
/// the now-removed lenke-core's `category_matches`/`value_is_typed_ty`.
fn scalar_is_typed(category: &str, v: &Value) -> bool {
    match category {
        "any" => true,
        "null" => false, // v is non-null here
        "bool" => matches!(v, Value::Bool(_)),
        "string" => matches!(v, Value::Str(_)),
        "integer" => matches!(v, Value::Num(n) if n.is_finite() && n.fract() == 0.0),
        "float" => matches!(v, Value::Num(_)),
        "list" => matches!(v, Value::List(_)),
        "record" => matches!(v, Value::Record(_)),
        "date" | "local_time" | "local_datetime" | "zoned_time" | "zoned_datetime" | "duration" => {
            use crate::temporal::TemporalKind as K;
            if let Value::Temporal(t) = v {
                let want = match category {
                    "date" => K::Date,
                    "local_time" => K::Time,
                    "local_datetime" => K::DateTime,
                    "zoned_time" => K::ZonedTime,
                    "zoned_datetime" => K::ZonedDateTime,
                    _ => K::Duration,
                };
                t.kind() == want
            } else {
                false
            }
        }
        _ => false,
    }
}

/// Does the record value `v` conform to a CLOSED record type `schema` (a `Record`
/// of field → descriptor `List[category, not_null, nested_schema_or_null]`)? Closed:
/// every field of `v` must be declared; every declared field must be present-and-
/// typed or absent-and-nullable; a null field value is allowed only when nullable;
/// a `record`-category field recurses into its nested schema (or, for an open
/// `RECORD` with no schema, only checks the value is a record).
fn record_matches_schema(v: &Value, schema: &[(GStr, Value)]) -> bool {
    let Value::Record(fields) = v else {
        return false;
    };
    // No undeclared field.
    for (k, _) in fields.iter() {
        if !schema.iter().any(|(sk, _)| sk == k) {
            return false;
        }
    }
    for (sk, desc) in schema.iter() {
        let Value::List(d) = desc else {
            return false;
        };
        let category = match &d[0] {
            Value::Str(s) => s.as_ref(),
            _ => return false,
        };
        let field_not_null = matches!(d[1], Value::Bool(true));
        let nested = &d[2];
        match fields.iter().find(|(fk, _)| fk == sk) {
            None => {
                if field_not_null {
                    return false; // required field absent
                }
            }
            Some((_, fv)) => {
                if fv.is_null() {
                    if field_not_null {
                        return false;
                    }
                } else if category == "record" {
                    match nested {
                        Value::Record(sub) => {
                            if !record_matches_schema(fv, sub) {
                                return false;
                            }
                        }
                        // Open `RECORD` (no `{…}`): only require a record value.
                        _ => {
                            if !matches!(fv, Value::Record(_)) {
                                return false;
                            }
                        }
                    }
                } else if !scalar_is_typed(category, fv) {
                    return false;
                }
            }
        }
    }
    true
}

fn call_scalar(name: &str, args: &[Value]) -> Value {
    match name {
        // variadic
        "coalesce" => args
            .iter()
            .find(|v| !v.is_null())
            .cloned()
            .unwrap_or(Value::Null),
        // `x IS [NOT] TYPED <type> [NOT NULL]` desugars here: args are (value,
        // category, not_null). A NULL value conforms to any nullable type (so it is
        // `!not_null`); else the value's runtime type must match the category —
        // replicated from the now-removed lenke-core's `category_matches`/`value_is_typed_ty`.
        "__is_typed" => {
            let v = &args[0];
            let category = match &args[1] {
                Value::Str(s) => s.as_ref(),
                _ => return Value::Null,
            };
            let not_null = matches!(args[2], Value::Bool(true));
            if v.is_null() {
                return Value::Bool(!not_null);
            }
            Value::Bool(scalar_is_typed(category, v))
        }
        // `x IS [NOT] TYPED RECORD { f :: TYPE [NOT NULL], … }` — a CLOSED record type.
        // arg[1] encodes the schema as a `Record` mapping each field to a descriptor
        // `List[category, not_null, nested_schema_or_null]`. A closed record conforms
        // iff it carries NO undeclared field and every declared field is present-and-
        // typed or absent-and-nullable (recursively for nested records).
        "__is_typed_record" => {
            let v = &args[0];
            let not_null = matches!(args[2], Value::Bool(true));
            if v.is_null() {
                return Value::Bool(!not_null);
            }
            let Value::Record(schema) = &args[1] else {
                return Value::Null;
            };
            Value::Bool(record_matches_schema(v, schema))
        }
        // `a || b || …` — left-associative concat (the parser folds a `||` run into
        // one call). Matches the TS engine's `concat_step` fold: ANY null operand → NULL; two
        // lists concatenate element-wise; otherwise both sides JS-string-coerce (via
        // `to_string_fn`) and join.
        "concat" => {
            let mut acc = args.first().cloned().unwrap_or(Value::Null);
            for r in &args[1..] {
                acc = concat_step(&acc, r);
            }
            acc
        }
        // Non-finite CLASSIFIERS (leading-underscore extensions): TOTAL boolean
        // predicates — true iff the argument IS that kind of IEEE-754 value, false for
        // everything else (finite / null / string / any non-matching number). Never null,
        // never throw. GQL has no NaN/Infinity literal or `IS NAN` predicate, so these are
        // the way to test for the special values that are otherwise only visible via
        // comparisons/ordering. (Non-finite renders as null only at JSON egress.)
        "_is_nan" => Value::Bool(matches!(&args[0], Value::Num(x) if x.is_nan())),
        "_is_infinite" => Value::Bool(matches!(&args[0], Value::Num(x) if x.is_infinite())),
        "_is_finite" => Value::Bool(matches!(&args[0], Value::Num(x) if x.is_finite())),
        // numeric constants (0 args)
        "e" => Value::Num(std::f64::consts::E),
        "pi" => Value::Num(std::f64::consts::PI),
        // numeric (1 arg)
        "abs" | "sign" | "floor" | "ceil" | "ceiling" | "sqrt" | "exp" | "ln" | "log10" | "sin"
        | "cos" | "tan" | "asin" | "acos" | "atan" | "sinh" | "cosh" | "tanh" | "cot"
        | "degrees" | "radians" => scalar_num_fn(name, &args[0]),
        // `round(x)` rounds to an integer; `round(x, digits)` to `digits` decimal
        // places (negative rounds left of the point). Half away from zero, matching
        // the TS engine; the `(x*f).round()/f` form is bit-identical (do not reformulate).
        "round" => match value::num_of(&args[0]) {
            Some(x) => {
                let d = args.get(1).and_then(value::num_of);
                // A NON-FINITE digit count makes the whole result NaN, which renders as null.
                // It has to be named: the TS engine gets there by arithmetic — `Math.trunc(NaN)`
                // is NaN, `10 ** NaN` is NaN, and NaN/NaN is NaN — whereas Rust's `as i32`
                // SATURATES, turning NaN into 0 digits and an infinity into `i32::MAX`. So
                // `round(3, <nan>)` answered 3 here and null there. Every FINITE count already
                // agrees, including ones past `i32` range, because both sides reach an infinite
                // or zero factor and divide to NaN.
                //
                // Only the NaN half of this test is load-bearing, and the mutation says so:
                // narrowing it to `is_nan()` leaves the suite green, because an INFINITE count
                // saturates to `i32::MAX`/`i32::MIN`, whose factor is infinite or zero, and that
                // divides to NaN by itself. `!is_finite()` is kept because it states the rule —
                // a non-finite count is not a digit count — instead of relying on that
                // coincidence.
                if d.is_some_and(|dv| !dv.is_finite()) {
                    Value::Num(f64::NAN)
                } else {
                    let digits = d.map_or(0, |dv| dv.trunc() as i32);
                    let f = 10f64.powi(digits);
                    Value::Num((x * f).round() / f)
                }
            }
            None => Value::Null,
        },
        // numeric (2 args). `log(a, b)` is log-base-a of b = ln(b)/ln(a) (matches
        // the TS engine's argument order); `mod` is the fn form of `%` (NaN on a zero
        // divisor — it does NOT throw like the `%` OPERATOR, which the TS engine reserves for
        // the operator); `atan2(y, x)` is the two-argument arctangent. NaN/Inf
        // results are KEPT (K4), coerced only at JSON egress.
        "log" | "power" | "mod" | "atan2" => {
            match (value::num_of(&args[0]), value::num_of(&args[1])) {
                (Some(x), Some(y)) => Value::Num(match name {
                    "log" => y.ln() / x.ln(),
                    "power" => x.powf(y),
                    // atan2 is the one math fn whose result distinguishes the sign of a zero
                    // operand (`atan2(-0, -1) = -PI` vs `atan2(+0, -1) = +PI`). We treat -0
                    // and +0 as one value everywhere, so fold -0 to +0 on both inputs (the
                    // pure-TS engine does the same). Every other fn collapses -0 to 0 or null
                    // at egress already.
                    "atan2" => (x + 0.0).atan2(y + 0.0),
                    _ => x % y,
                }),
                _ => Value::Null,
            }
        }
        // nullif(a, b): NULL when a == b (value-contract equality), else a.
        "nullif" => {
            if !args[0].is_null() && !args[1].is_null() && value::equals(&args[0], &args[1]) {
                Value::Null
            } else {
                args[0].clone()
            }
        }
        // Cast FUNCTIONS: NULL on a failed/inapplicable conversion (unlike `CAST`,
        // which throws — and unlike `CAST`, these do NOT coerce a Bool to a number).
        "to_integer" | "tointeger" => to_number(&args[0], true),
        "to_float" | "tofloat" => to_number(&args[0], false),
        "to_string" | "tostring" => to_string_fn(&args[0]),
        "to_boolean" | "toboolean" => to_boolean_fn(&args[0]),
        // `to_list`: a list → itself; a string → its UTF-16 code-unit chars (the JS
        // `split('')` model, kept for byte-identity); a non-nullish scalar → a
        // singleton list; null / non-finite number → null. Matches the TS engine's ToList.
        "to_list" | "tolist" => match &args[0] {
            Value::List(_) => args[0].clone(),
            Value::Str(s) => Value::List(
                s.encode_utf16()
                    .map(|u| Value::Str(GStr::from(String::from_utf16_lossy(&[u]).as_str())))
                    .collect(),
            ),
            Value::Num(n) if !n.is_finite() => Value::Null,
            Value::Null => Value::Null,
            other => Value::List(vec![other.clone()]),
        },
        // string (1 arg → string/number)
        "upper" => str_map(&args[0], str::to_uppercase),
        "lower" => str_map(&args[0], str::to_lowercase),
        // `trim` is both-sides; a 2nd (char-set) arg from the SQL-spec form is
        // honored by routing through btrim (identical to the TS engine's Trim).
        "trim" => trim_fn("btrim", args),
        // ltrim/rtrim/btrim: 1 arg trims WHITESPACE from that side; a 2nd string
        // arg is the set of characters to strip instead.
        "ltrim" | "rtrim" | "btrim" => trim_fn(name, args),
        // reverse is polymorphic: a string reverses by char, a list by element;
        // anything else is NULL (matches the TS engine, e.g. reverse(number) → NULL).
        // reverse: a string reverses by UTF-16 unit (JS model — a surrogate pair
        // reversed decodes lossily to U+FFFD, byte-identical to the TS engine), a list by
        // element; anything else is NULL.
        "reverse" => match &args[0] {
            Value::Str(s) => {
                let mut units: Vec<u16> = s.encode_utf16().collect();
                units.reverse();
                Value::Str(String::from_utf16_lossy(&units).into())
            }
            Value::List(v) => Value::List(v.iter().rev().cloned().collect()),
            _ => Value::Null,
        },
        // left/right(s, n): the first / last n UTF-16 units (n ≥ len → the whole
        // string; n ≤ 0 → empty).
        "left" | "right" => match (&args[0], value::num_of(&args[1])) {
            (Value::Str(s), Some(k)) => {
                let units = utf16_len(s);
                let take = (k.max(0.0) as usize).min(units);
                let out = if name == "left" {
                    utf16_slice(s, 0, take)
                } else {
                    utf16_slice(s, units - take, take)
                };
                Value::Str(out)
            }
            _ => Value::Null,
        },
        // split(s, delim) → a list of substrings. An EMPTY delimiter splits into one
        // element per UTF-16 unit (JS model), matching the TS engine — NOT Rust's `split("")`.
        //
        // AT THE ALLOCATOR FLOOR, and item 783's by-inspection reading of it was wrong (item 804).
        // 783 priced this at 49 ns/row — five times the next worst string function — and said "its
        // body is already a single `Vec` and one `GStr` a piece, so that cost is the allocation
        // itself". The allocation is real but it is the `Vec`'s, not the parts':  a `GStr` of 12
        // bytes or fewer is stored ENTIRELY INLINE, and every part of a split like `naïve-7-ßé`
        // is under that, so the part strings allocate NOTHING.
        //
        // REJECTED LEVER — `Vec::with_capacity(s.matches(d).count() + 1)` in place of `collect`.
        // `str::Split` is not an `ExactSizeIterator` and its `size_hint` is `(0, None)`, so
        // `collect` starts at zero and grows; counting the delimiter first buys an exact
        // allocation. Measured by `examples/scalarfn_bench`, three ORDER-ALTERNATED rounds at 1M
        // rows: 50.04/49.16/49.40 ns/row before against 51.54/49.05/49.83 after, with every other
        // string function and both `count` controls flat. Nothing.
        //
        // WHY it bought nothing, measured rather than reasoned: the `split/1part` row in that
        // example splits on `zz`, which occurs in no fixture string, so it builds exactly ONE part
        // in one `Vec` of capacity 1 — and it costs **42.4 ns/row** against this row's 49.6. The
        // other two-argument string functions (`replace/3`, `substring/3`) cost ~10 ns through the
        // same dispatch, so ~32 ns is this arm's own per-row list construction and teardown, FLAT
        // in the part count; the extra 0.7 parts this fixture averages cost ~10 ns each. Exact
        // capacity can only remove growth, and growth was never the term.
        //
        // What would remove it is not a tick: an inline representation for a short `Value::List`,
        // the way `GStr` inlines a short string. That changes `Value`'s layout, which the
        // cross-engine byte-identity contract runs through, and it pays only for small lists.
        "split" => match (&args[0], &args[1]) {
            (Value::Str(s), Value::Str(d)) => {
                let parts: Vec<Value> = if d.is_empty() {
                    s.encode_utf16()
                        .map(|u| Value::Str(String::from_utf16_lossy(&[u]).into()))
                        .collect()
                } else {
                    s.split(d.as_ref()).map(|p| Value::Str(p.into())).collect()
                };
                Value::List(parts)
            }
            _ => Value::Null,
        },
        // Length of a string in UTF-16 code units (JS `.length` model), matching
        // the TS engine; `byte_length`/`octet_length` count UTF-8 bytes. (`length` is NOT an ISO
        // GQL function — the standard has CHAR_LENGTH/OCTET_LENGTH/PATH_LENGTH/CARDINALITY
        // — so it is rejected as unknown, not aliased here.)
        /*
         * SHADOWED, and item 2572 names the router rather than guessing. These four string arms
         * (`upper`, `lower`, `char_length`, `byte_length` and their aliases) are unreachable in
         * three links:
         *   1. `evaluator.rs`, inside `if args.len() == 1`, consults `unary_str_fn(name)` — the
         *      4-arm columnar table below — and RETURNS `eval_unary_str`, so the general per-row
         *      path is never reached for these names;
         *   2. `eval_unary_str` serves a `Value::Str` cell from the COLUMNAR closure and a
         *      `Value::Null` cell with null, delegating only NON-string, non-null cells onward;
         *   3. `call_scalar_checked` — the ONLY caller of `call_scalar` — type-checks first and
         *      returns `Err("…requires a string…")` for a non-string argument.
         * So a string never arrives here, a null never arrives here, and a non-string faults
         * before dispatch. Measured: a LITERAL argument routes columnar too. Keep them as the
         * non-columnar fallback, or delete them — that is owner decision 14; until then a mutant
         * here legitimately survives, and `the_length_functions_distinguish_code_units_from_bytes`
         * plus `the_columnar_string_table_decides_the_route` pin what IS reachable.
         */
        "char_length" | "character_length" => match &args[0] {
            Value::Str(s) => Value::Num(utf16_len(s) as f64),
            _ => Value::Null,
        },
        "byte_length" | "octet_length" => match &args[0] {
            Value::Str(s) => Value::Num(s.len() as f64),
            _ => Value::Null,
        },
        // string predicates (2 args → bool)
        "starts_with" => str_bool(&args[0], &args[1], |s, sub| s.starts_with(sub)),
        "ends_with" => str_bool(&args[0], &args[1], |s, sub| s.ends_with(sub)),
        "contains" => str_bool(&args[0], &args[1], |s, sub| s.contains(sub)),
        "regex_match" => regex_match(&args[0], &args[1]),
        // replace(s, from[, to]) — `to` defaults to "" (the TS engine); an EMPTY search
        // returns the string unchanged (the TS engine), NOT Rust's insert-everywhere.
        "replace" => match (&args[0], &args[1]) {
            (Value::Str(s), Value::Str(f)) => {
                let t = match args.get(2) {
                    Some(Value::Str(t)) => t.to_string(),
                    Some(v) if !v.is_null() => return Value::Null,
                    _ => String::new(),
                };
                if f.is_empty() {
                    Value::Str(s.clone())
                } else {
                    Value::Str(s.replace(f.as_ref(), &t).into())
                }
            }
            _ => Value::Null,
        },
        // substring(s, start[, len]) — ISO 1-based, UTF-16-unit indexed
        "substring" => substring(args),
        // `size` (and its ISO/SQL alias `cardinality`) is polymorphic over a collection OR
        // a string (UTF-16 units), like the TS engine; a non-collection non-string is NULL.
        "size" | "cardinality" => match &args[0] {
            Value::List(v) => Value::Num(v.len() as f64),
            Value::Str(s) => Value::Num(utf16_len(s) as f64),
            _ => Value::Null,
        },
        "head" => match &args[0] {
            Value::List(v) => v.first().cloned().unwrap_or(Value::Null),
            _ => Value::Null,
        },
        // tail: all but the first element (empty list → empty).
        "tail" => match &args[0] {
            Value::List(v) => Value::List(v.iter().skip(1).cloned().collect()),
            _ => Value::Null,
        },
        // append(list, x) → the list with x appended.
        "append" => match &args[0] {
            Value::List(v) => {
                let mut out = v.clone();
                out.push(args[1].clone());
                Value::List(out)
            }
            _ => Value::Null,
        },
        // list_contains(list, x) → 1.0 if any element equals x, else 0.0 (a NUMBER,
        // not a bool — matching the TS engine; `null` matches `null` via `equals`).
        "list_contains" => match &args[0] {
            Value::List(v) => Value::Num(f64::from(v.iter().any(|e| value::equals(e, &args[1])))),
            _ => Value::Null,
        },
        // list_sort(list, [order], [nullOrder]) — the value contract's total order,
        // reversed for `'desc'`, with absolute null placement (`'first'`/`'last'`,
        // default last). Mirrors ORDER BY / the TS engine's compare_sort byte-for-byte. A
        // stored list never holds NaN (it becomes null at ingest), so `is_null`
        // covers every nullish element.
        "list_sort" => {
            match &args[0] {
                Value::List(v) => {
                    let descending = matches!(args.get(1), Some(Value::Str(s)) if s.eq_ignore_ascii_case("desc"));
                    let nulls_first = matches!(args.get(2), Some(Value::Str(s)) if s.eq_ignore_ascii_case("first"));
                    let mut out = v.clone();
                    out.sort_by(|x, y| {
                        use std::cmp::Ordering;
                        match (x.is_null(), y.is_null()) {
                            (true, true) => Ordering::Equal,
                            (true, false) => {
                                if nulls_first {
                                    Ordering::Less
                                } else {
                                    Ordering::Greater
                                }
                            }
                            (false, true) => {
                                if nulls_first {
                                    Ordering::Greater
                                } else {
                                    Ordering::Less
                                }
                            }
                            (false, false) => {
                                let o = value::cmp_total(x, y);
                                if descending {
                                    o.reverse()
                                } else {
                                    o
                                }
                            }
                        }
                    });
                    Value::List(out)
                }
                _ => Value::Null,
            }
        }
        // Set algebra over lists — all DEDUPED (by value equality), matching the TS engine.
        // union: a's elements then b's, deduped. intersection: elements of a also
        // in b, deduped. difference: elements of a not in b, deduped.
        "list_union" | "difference" | "intersection" => match (&args[0], &args[1]) {
            (Value::List(a), Value::List(b)) => Value::List(list_set_op(name, a, b)),
            _ => Value::Null,
        },
        // range(start, end[, step]) — INCLUSIVE of both ends; default step 1; a
        // zero step is NULL; a start past end with the wrong sign yields an empty
        // list (matches the TS engine).
        "range" => {
            let step = if args.len() == 3 {
                value::as_num(&args[2]).map(f64::trunc)
            } else {
                Some(1.0)
            };
            match (
                value::as_num(&args[0]).map(f64::trunc),
                value::as_num(&args[1]).map(f64::trunc),
                step,
            ) {
                (Some(a), Some(b), Some(st)) if st != 0.0 => {
                    // COUNT-driven, not comparison-driven: `cur += st` stops advancing
                    // once `cur` reaches 2^53 (a no-op in f64), so a `while cur <= b`
                    // loop never terminates even when the count is tiny — e.g.
                    // range(9007199254740992, 9007199254740994) has just 3 elements.
                    // Compute the count up front (matching the TS engine), and cap the
                    // allocation. The emitted values still come from repeated addition.
                    let count = ((b - a) / st).floor() + 1.0;
                    if count.is_nan() || count <= 0.0 {
                        Value::List(Vec::new())
                    } else {
                        let n = if count > 10_000_001.0 {
                            10_000_001
                        } else {
                            count as usize
                        };
                        let mut out = Vec::with_capacity(n);
                        let mut cur = a;
                        for _ in 0..n {
                            out.push(Value::Num(cur));
                            cur += st;
                        }
                        Value::List(out)
                    }
                }
                _ => Value::Null,
            }
        }
        "last" => match &args[0] {
            Value::List(v) => v.last().cloned().unwrap_or(Value::Null),
            _ => Value::Null,
        },
        // Temporal component accessors (1 arg → number, or NULL when the component
        // is undefined for that kind). Core spells these with the leading-underscore
        // extension sigil (`_year`); the bare ISO name is not in the grammar.
        "_year" | "_month" | "_day" | "_hour" | "_minute" | "_second" => match &args[0] {
            Value::Temporal(t) => date_part(name.trim_start_matches('_'), *t)
                .map_or(Value::Null, |n| Value::Num(n as f64)),
            _ => Value::Null,
        },
        // Temporal constructors: parse a string, or coerce between kinds.
        "date" => temporal_ctor(&args[0], "date"),
        "local_time" => temporal_ctor(&args[0], "localtime"),
        "datetime" | "local_datetime" => temporal_ctor(&args[0], "datetime"),
        "zoned_time" => temporal_ctor(&args[0], "zoned_time"),
        "zoned_datetime" => temporal_ctor(&args[0], "zoned_datetime"),
        "duration" => temporal_ctor(&args[0], "duration"),
        // The exact span from a to b (b - a), in fixed units; cross-kind → NULL.
        "duration_between" => match (&args[0], &args[1]) {
            (Value::Temporal(x), Value::Temporal(y)) => duration_between(*x, *y),
            _ => Value::Null,
        },
        // Path accessors (nodes/relationships/path_length/elements) are not scalar
        // Call functions — they read the lineage sidecar via `Expr::PathAccess`.
        _ => Value::Null, // parser rejects unknown names; defensive
    }
}

/// Extract a calendar/clock component from a temporal value. `None` when the
/// component is undefined for that kind (`year`/`month`/`day` of a time-only
/// value, or `hour`/`minute`/`second` of a date). Zoned values decompose in their
/// stored offset (the local wall clock), as they render; euclidean division so
/// pre-epoch instants floor correctly. Ported from the now-removed lenke-core for agreement.
fn date_part(func: &str, t: crate::temporal::Temporal) -> Option<i64> {
    use crate::temporal::{civil_from_days, Temporal};
    const SPD: i64 = 86_400;
    match func {
        "year" | "month" | "day" => {
            let days = match t {
                Temporal::Date(x) => i64::from(x.days),
                Temporal::DateTime(x) => x.secs.div_euclid(SPD),
                Temporal::ZonedDateTime(x) => (x.secs + i64::from(x.offset) * 60).div_euclid(SPD),
                _ => return None,
            };
            let (y, m, d) = civil_from_days(days);
            Some(match func {
                "year" => y,
                "month" => i64::from(m),
                _ => i64::from(d),
            })
        }
        "hour" | "minute" | "second" => {
            let tod = match t {
                Temporal::Time(x) => i64::from(x.secs),
                Temporal::DateTime(x) => x.secs.rem_euclid(SPD),
                Temporal::ZonedTime(x) => {
                    (i64::from(x.secs) + i64::from(x.offset) * 60).rem_euclid(SPD)
                }
                Temporal::ZonedDateTime(x) => (x.secs + i64::from(x.offset) * 60).rem_euclid(SPD),
                _ => return None,
            };
            Some(match func {
                "hour" => tod / 3600,
                "minute" => (tod / 60) % 60,
                _ => tod % 60,
            })
        }
        _ => None,
    }
}

/// Temporal constructor: build a temporal of `kind` from a string (parsed) or
/// coerce another temporal into it (`date(datetime)` → the date part,
/// `datetime(date)` → midnight, `local_time(datetime)` → the time-of-day). A
/// bare `YYYY-MM-DD` string to a datetime target coerces to midnight. Anything
/// with no sensible conversion → NULL. Ported from the now-removed lenke-core for agreement.
pub(crate) fn temporal_ctor(v: &Value, kind: &str) -> Value {
    use crate::temporal::{Date, DateTime, Temporal, Time};
    const SPD: i64 = 86_400;
    match v {
        // A date-only string to a datetime target → midnight.
        Value::Str(s) if kind == "datetime" && !s.contains(['T', ' ']) => Date::parse(s)
            .map(|d| {
                Value::Temporal(Temporal::DateTime(DateTime {
                    secs: i64::from(d.days) * SPD,
                    nanos: 0,
                }))
            })
            .unwrap_or(Value::Null),
        Value::Str(s) => Temporal::parse(kind, s)
            .map(Value::Temporal)
            .unwrap_or(Value::Null),
        Value::Temporal(t) => match (kind, t) {
            ("date", Temporal::Date(_))
            | ("localtime", Temporal::Time(_))
            | ("datetime", Temporal::DateTime(_))
            | ("duration", Temporal::Duration(_)) => Value::Temporal(*t),
            ("date", Temporal::DateTime(dt)) => Value::Temporal(Temporal::Date(Date {
                days: dt.secs.div_euclid(SPD) as i32,
            })),
            ("localtime", Temporal::DateTime(dt)) => Value::Temporal(Temporal::Time(Time {
                secs: u32::try_from(dt.secs.rem_euclid(SPD)).expect("0..86_400"),
                nanos: dt.nanos,
            })),
            ("datetime", Temporal::Date(d)) => Value::Temporal(Temporal::DateTime(DateTime {
                secs: i64::from(d.days) * SPD,
                nanos: 0,
            })),
            _ => Value::Null, // e.g. duration(date) — no sensible conversion
        },
        _ => Value::Null,
    }
}

/// The EXACT span from `a` to `b` (b − a), in fixed units only: whole days for
/// two dates, seconds+nanos for two datetimes. Any cross-kind pair (or a
/// duration operand) → NULL. Ported from the now-removed lenke-core.
fn duration_between(a: crate::temporal::Temporal, b: crate::temporal::Temporal) -> Value {
    use crate::temporal::{Duration, Temporal};
    match (a, b) {
        (Temporal::Date(x), Temporal::Date(y)) => Value::Temporal(Temporal::Duration(Duration {
            months: 0,
            days: i64::from(y.days) - i64::from(x.days),
            secs: 0,
            nanos: 0,
        })),
        (Temporal::DateTime(x), Temporal::DateTime(y)) => {
            let mut secs = y.secs - x.secs;
            let mut nanos = i64::from(y.nanos) - i64::from(x.nanos);
            if nanos < 0 {
                nanos += 1_000_000_000;
                secs -= 1;
            }
            Value::Temporal(Temporal::Duration(Duration {
                months: 0,
                days: 0,
                secs,
                nanos: u32::try_from(nanos).expect("0..1e9 after carry"),
            }))
        }
        _ => Value::Null,
    }
}

/// Temporal `+`/`-`/`*` when either operand is temporal: instant ± duration
/// (anchored — months clamped, then days, then time), instant − instant (the
/// exact span), duration ± duration (component-wise), duration × integer. An
/// undefined combination is `Ok(Null)`; a result outside the representable
/// range is a THROWN fault (`Err`) — not a silent null. Ported from the now-removed lenke-core.
pub(super) fn temporal_arith(
    op: crate::ir::ArithOp,
    lv: &Value,
    rv: &Value,
) -> Result<Value, String> {
    use crate::ir::ArithOp::{Add, Mul, Sub};
    use crate::temporal::Temporal as T;
    use Value::Temporal as VT;
    let dur = |r: Option<crate::temporal::Duration>| {
        r.map(|d| VT(T::Duration(d)))
            .ok_or_else(|| "E_INVALID_VALUE: duration component out of range".to_string())
    };
    let inst = |r: Option<T>| {
        r.map(VT)
            .ok_or_else(|| "E_INVALID_VALUE: temporal result out of range".to_string())
    };
    match (op, lv, rv) {
        // duration ± duration (component-wise).
        (Add, VT(T::Duration(a)), VT(T::Duration(b))) => dur(a.add(b)),
        (Sub, VT(T::Duration(a)), VT(T::Duration(b))) => dur(a.add(&b.negate())),
        // instant ± duration (either order for +; dur±dur already handled above).
        (Add, VT(t), VT(T::Duration(d))) | (Add, VT(T::Duration(d)), VT(t)) => {
            inst(t.add_duration(d))
        }
        (Sub, VT(t), VT(T::Duration(d))) => inst(t.add_duration(&d.negate())),
        // instant − instant → the exact span from b to a (a − b).
        (Sub, VT(a), VT(b)) => Ok(duration_between(*b, *a)),
        // duration × INTEGER (either order); a non-integer factor is NULL.
        (Mul, VT(T::Duration(d)), Value::Num(n)) | (Mul, Value::Num(n), VT(T::Duration(d))) => {
            if n.is_finite() && n.fract() == 0.0 {
                dur(d.scale(*n as i64))
            } else {
                Ok(Value::Null)
            }
        }
        _ => Ok(Value::Null),
    }
}

/// Map a string value through `f`; NULL/non-string yields NULL.
fn str_map(v: &Value, f: impl Fn(&str) -> String) -> Value {
    match v {
        Value::Str(s) => Value::Str(f(s).into()),
        _ => Value::Null,
    }
}

/// A two-string predicate; NULL/non-string operand yields NULL.
/// Apply a comparison as a plain bool (UNKNOWN → false). For the shortestPath
/// target filter, where a non-matching/incomparable destination is simply excluded.
pub(super) fn cmp_apply(op: CompareOp, a: &Value, b: &Value) -> bool {
    match op {
        CompareOp::Eq => value::equals(a, b),
        CompareOp::Ne => !value::equals(a, b),
        CompareOp::Lt => value::cmp_partial(a, b).is_some_and(std::cmp::Ordering::is_lt),
        CompareOp::Le => value::cmp_partial(a, b).is_some_and(std::cmp::Ordering::is_le),
        CompareOp::Gt => value::cmp_partial(a, b).is_some_and(std::cmp::Ordering::is_gt),
        CompareOp::Ge => value::cmp_partial(a, b).is_some_and(std::cmp::Ordering::is_ge),
    }
}

fn str_bool(a: &Value, b: &Value, f: impl Fn(&str, &str) -> bool) -> Value {
    match (a, b) {
        (Value::Str(s), Value::Str(sub)) => Value::Bool(f(s, sub)),
        _ => Value::Null,
    }
}

thread_local! {
    /// Compiled-regex cache for the Gremlin `regex()` predicate, bounded like the TS engine's.
    static REGEX_CACHE: std::cell::RefCell<std::collections::HashMap<String, regex::Regex>> =
        std::cell::RefCell::new(std::collections::HashMap::new());
}

/// `regex_match(value, pattern)` → Gremlin `regex(pattern)`: true when `value` is a
/// string the pattern finds a match in. A non-string is false; an invalid pattern
/// (already rejected at parse time) is false. Byte-identical to the TS engine's `regex_is_match`
/// — same `regex` crate, same bounded thread-local cache.
fn regex_match(v: &Value, pat: &Value) -> Value {
    let (Value::Str(s), Value::Str(p)) = (v, pat) else {
        return Value::Bool(false);
    };
    REGEX_CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if !cache.contains_key(p.as_ref()) {
            if cache.len() >= 1000 {
                cache.clear();
            }
            match regex::Regex::new(p) {
                Ok(re) => {
                    cache.insert(p.to_string(), re);
                }
                Err(_) => return Value::Bool(false),
            }
        }
        Value::Bool(cache.get(p.as_ref()).is_some_and(|re| re.is_match(s)))
    })
}

/// Slice `s` by UTF-16 code UNITS `[start, start+len)` (JS `String.slice` /
/// `.length` model), decoding back to UTF-8. A slice that splits a surrogate pair
/// yields U+FFFD there (lossy) — byte-identical to the TS engine
/// (`utf16_slice`). The whole string model here counts UTF-16 units, NOT `chars()`,
/// so `size('😀')` is 2 (a surrogate pair), matching the TS engine.
fn utf16_slice(s: &str, start: usize, len: usize) -> GStr {
    // ASCII FAST PATH (item 767). The general arm below allocates TWICE per call — a
    // `Vec<u16>` from `encode_utf16().collect()` and then a `String` from
    // `from_utf16_lossy` — and the caller converts that into a `GStr`, so a one-row
    // `substring` is up to three heap allocations. For ASCII none of them are needed: one
    // ASCII byte is exactly one UTF-16 unit, so a UNIT index IS a byte index, the slice is
    // already valid UTF-8, and it can be borrowed.
    //
    // This is NOT the fast path item 765 refuted. That one was in `utf16_len`, where the
    // work is COUNTING and `encode_utf16().count()` is already cheap (30.33 -> 30.09 ns, no
    // effect). Here the work is ALLOCATING, which is a different cost; `substring` measured
    // 118.88 ns a row against 12.31 for a vectorized one-argument string function.
    //
    // RETURNS A `GStr`, NOT A `Cow<str>`. The first version returned a `Cow` and borrowed on
    // the ASCII arm, which cost the NON-ASCII rows 0.92x and 0.95x over three alternated
    // rounds — an enum discriminant and a failed `is_ascii` on the one path that cannot use
    // the fast arm. Returning the `GStr` the callers want anyway leaves that path as it was.
    if s.is_ascii() {
        let end = start.saturating_add(len).min(s.len());
        let start = start.min(end);

        return GStr::from(&s[start..end]);
    }

    let units: Vec<u16> = s.encode_utf16().collect();
    let end = start.saturating_add(len).min(units.len());
    let start = start.min(end);

    GStr::from(String::from_utf16_lossy(&units[start..end]).as_str())
}

/// Length of `s` in UTF-16 code units — the JS `.length` model the TS engine uses.
fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        return s.len();
    }

    s.encode_utf16().count()
}

/// `substring(s, start[, len])` — ISO/SQL **1-based** start, indexed by UTF-16 code
/// UNIT (matching the TS engine exactly). A `start <= 0` shrinks the window from the
/// front (SQL semantics); an omitted `len` runs to the end. NULL for a null string
/// or start.
fn substring(args: &[Value]) -> Value {
    if args[0].is_null() || args[1].is_null() {
        return Value::Null;
    }
    let Value::Str(s) = &args[0] else {
        return Value::Null;
    };
    // 1-based → 0-based offset; a start <= 0 shrinks the window from the front.
    let zero_start = value::num_of(&args[1]).unwrap_or(0.0) - 1.0;
    let from = zero_start.max(0.0) as usize;
    let count = match args.get(2) {
        Some(z) if !z.is_null() => {
            let end = (zero_start + value::num_of(z).unwrap_or(0.0)).max(0.0) as usize;
            end.saturating_sub(from)
        }
        _ => usize::MAX,
    };
    Value::Str(utf16_slice(s, from, count))
}

/// Apply a unary numeric scalar function. A NULL / non-numeric argument yields
/// NULL; a computed NaN/Inf result (e.g. `sqrt(-1)`, `ln(0)`) is KEPT (IEEE, like
/// the TS engine — coerced to null only at JSON egress). `sign(0)` is 0 and `sign(NaN)`
/// is NaN (unlike `f64::signum`, which is ±1 for both); rounding is f64's
/// round-half-away-from-zero.
/// The finite→finite unary numeric functions, as raw `f64 -> f64` closures that
/// match [`scalar_num_fn`] EXACTLY. Restricted to functions that cannot introduce
/// NaN/Inf from a finite input (`sqrt`/`ln`/`exp`/… can, so they are excluded):
/// the result column then keeps the all-finite invariant of a stored `Num` column,
/// and the vectorized path is byte-identical to the boxed one. `None` = not eligible.
pub(super) fn unary_finite_num_fn(name: &str) -> Option<fn(f64) -> f64> {
    // The RESTRICTION is the list; the BODIES come from `unary_num_fn` (item 459). Written with
    // its own copy of each body first, which left `sign`'s NaN guard duplicated — and mutation
    // said so: flipping that guard was caught in neither copy, because the `s///` hit the first
    // and the test routed through the second. **Two copies of a body make a mutant land on
    // whichever the tool reaches first, and a surviving mutant then means nothing.** One body,
    // one list.
    if !matches!(
        name,
        "abs" | "floor" | "ceil" | "ceiling" | "round" | "sign"
    ) {
        return None;
    }

    unary_num_fn(name)
}

/// EVERY unary numeric function as a raw `f64 -> f64`, resolved ONCE (audit item 459).
///
/// [`unary_finite_num_fn`] covers only the six that cannot make a NaN or an infinity from a
/// finite input, because its caller builds a `Col::Num` and a stored numeric column is
/// all-finite. This one covers all twenty-one, for the caller that keeps a BOXED output and so
/// has no such invariant to protect — it removes the dispatch, not the boxing.
///
/// Why that is worth a function: the generic scalar path matches the function NAME as a STRING
/// against dozens of arms ONCE PER ROW. Bypassing that for `sqrt` alone measured 32.4 -> 12.5 ms
/// at 1,000,000 rows, **2.6x**, with the per-row boxing and the boxed output both still in
/// place — so the dispatch is ~20 ns a row, the dominant part of the ~27 ns fixed overhead item
/// 457 priced.
///
/// [`scalar_num_fn`] DELEGATES to this, so the two callers cannot drift: there is one body per
/// function and both read it from here. The comments on the subtle ones live with the bodies.
/// Apply a resolved unary numeric function down a column, with a BOXED output (item 459).
///
/// Its own function, and `#[inline(never)]`, because inline in `eval`'s `Expr::Call` arm it cost
/// the shapes it never runs: `power` 45.9-47.1 -> 47.8-48.5 ms and `coalesce` 3.50-3.63 -> 3.78
/// -3.88, consistently in direction over three rounds each. Neither takes this arm — `power` and
/// `coalesce` have two arguments — so that was code layout alone, the same effect item 453
/// measured at 1.4x on a three-bound count and `ts-closure-size-is-load-bearing` records on the
/// other engine.
#[inline(never)]
///
/// REFUTED, with numbers, at item 784: do NOT add a typed-slice arm here.
///
/// [`eval_binary_num`] has had one since item 759 — `if let (Col::Num(xs), Col::Num(ys))`, reading
/// the `f64` slices and skipping the per-row `Value` boxing — and this function never got the
/// twin. It is the clearest "grep the pattern elsewhere" hit in this file, and it is worth zero:
///
/// ```text
///                        200k          1M
///   count(abs(a.n))     4.3  / 4.3    4.4 / 4.5     typed arm / without it
///   max(abs(a.n))       7.0  / 7.5    7.3 / 7.5     overlapping spreads
///   CONTROL char_length 6.3  / 6.3    8.7 / 8.6     a STRING argument, unreachable
///   CONTROL count(a.s)  0.6  / 0.6    0.6 / 0.6     no call at all
/// ```
///
/// Three alternated rounds, each arm rebuilt and GREPPED to confirm it was the code it claimed.
///
/// AND THE ARM IS REACHED — checked with a panic probe inside it, because "the arm is free" and
/// "the arm never fires" are the same null otherwise (item 339). It fires on `abs(a.n)` and the
/// timings do not move.
///
/// WHY, and it generalizes: a `Value::Num` box is a register-level enum construction, not an
/// allocation, so for a `Col::Num` input LLVM sees straight through `value_at` → `Value::Num(x)`
/// → `num_of` → `Some(x)` and elides the whole round trip. The boxing this arm removes was
/// already gone. That is also the mechanism behind item 783's result one tick earlier — `size` on
/// the general dispatch costs what `char_length` costs on the vectorized path — so the two
/// refutations are one finding: **in this file, what costs is an ALLOCATION, not a `Value`.**
///
/// Which leaves item 759's 3.33x/3.55x needing a different explanation than the typed arm it was
/// credited to. That item changed two things at once (the table entry AND the arm), so its win is
/// attributable to the table entry; nothing here re-measures that, and it is recorded as an open
/// question rather than a conclusion.
pub(super) fn eval_unary_num(f: fn(f64) -> f64, name: &str, c: Col) -> Result<Col, String> {
    let n = c.len();
    let mut out: Vec<Value> = Vec::with_capacity(n);

    for i in 0..n {
        // Only a `Num` takes the fast arm. A NULL propagates to NULL, and anything else is a
        // DATA EXCEPTION rather than a null — `sqrt('1e300')` THROWS, a named function
        // validating its non-null arguments where an arithmetic operator would propagate. The
        // first version used `num_of` and returned NULL there, which is a silent behaviour
        // change and exactly what `a_raising_predicate_still_raises_when_it_is_reached` exists
        // to catch; it did, on the first run.
        //
        // The error is not re-spelled: the one row that needs it calls `call_scalar_checked`, so
        // the message and the condition stay defined in one place.
        let v = super::evaluator::element_value_at(&c, i);

        match value::num_of(&v) {
            // THROUGH `num_of`, NOT the raw `f64` (item 460). It collapses -0.0 to +0.0,
            // because the numeric model has no negative zero — and `cot` is the function whose
            // own comment names that case: `cot(-0)` is +Inf under the policy and -Inf under
            // IEEE. Reading `Value::Num(x)` directly, as item 459's first version did, skipped
            // the collapse and made `0.0 <= cot(0.0 * n.x)` answer FALSE for every negative `x`
            // where the TS engine answers TRUE. Shipped, then caught by the differential fuzzer
            // the same tick.
            Some(x) => out.push(Value::Num(f(x))),
            // `num_of` returns `None` for a NULL *and* for a non-numeric, which these two arms
            // must keep apart: a NULL propagates, anything else is a DATA EXCEPTION —
            // `sqrt('1e300')` THROWS, a named function validating its non-null arguments where
            // an arithmetic operator would propagate.
            None if matches!(v, Value::Null) => out.push(Value::Null),
            None => out.push(call_scalar_checked(name, std::slice::from_ref(&v))?),
        }
    }

    Ok(Col::Gen(out))
}

pub(super) fn unary_num_fn(name: &str) -> Option<fn(f64) -> f64> {
    Some(match name {
        "abs" => f64::abs,
        // NaN is not a number, so it has no sign — `sign(NaN)` stays NaN (→ null at egress),
        // matching JS `Math.sign(NaN)`. Without this guard NaN falls through both `> 0` and
        // `< 0` (both false for NaN) to the `0.0` else-arm, a wrong answer.
        "sign" => |x: f64| {
            if x.is_nan() {
                f64::NAN
            } else if x > 0.0 {
                1.0
            } else if x < 0.0 {
                -1.0
            } else {
                0.0
            }
        },
        "floor" => f64::floor,
        "ceil" | "ceiling" => f64::ceil,
        "round" => f64::round,
        "sqrt" => f64::sqrt,
        "exp" => f64::exp,
        "ln" => f64::ln,
        "log10" => f64::log10,
        "sin" => f64::sin,
        "cos" => f64::cos,
        "tan" => f64::tan,
        "asin" => f64::asin,
        "acos" => f64::acos,
        "atan" => f64::atan,
        "sinh" => f64::sinh,
        "cosh" => f64::cosh,
        "tanh" => f64::tanh,
        "cot" => |x: f64| 1.0 / x.tan(),
        // Multiply-then-divide, NOT `to_degrees`/`to_radians`: the latter pre-round the 180/PI
        // (resp. PI/180) constant and land one ULP off the TS engine's byte-exact `(n*180)/PI`
        // / `(n*PI)/180`.
        "degrees" => |x: f64| (x * 180.0) / std::f64::consts::PI,
        "radians" => |x: f64| (x * std::f64::consts::PI) / 180.0,
        _ => return None,
    })
}

fn scalar_num_fn(name: &str, v: &Value) -> Value {
    let Some(x) = value::num_of(v) else {
        return Value::Null;
    };
    let Some(f) = unary_num_fn(name) else {
        return Value::Null; // parser rejects unknown names; defensive
    };

    // NaN/Inf are KEPT (K4) — a computed NaN (`sqrt(-1)`, `ln(-1)`) is a real signal, coerced to
    // null only at the JSON egress boundary, matching the TS engine.
    Value::Num(f(x))
}

/// `to_integer`/`to_float` FUNCTION and the `CAST(x AS INTEGER|FLOAT)` it backs: a Num
/// (truncated for integer), a BOOLEAN (`true`→1, `false`→0 — the ISO-GQL/Ultipa explicit
/// conversion), or a parseable finite string. A list/record/temporal is NULL. (These are
/// EXPLICIT conversions, so a bool converts; the implicit paths — arithmetic, `sum`, … —
/// still never coerce a bool.)
fn to_number(v: &Value, integer: bool) -> Value {
    let n = match v {
        Value::Num(x) => *x,
        Value::Bool(b) => f64::from(u8::from(*b)),
        // A string that parses to a NON-finite value (`'1e1000'` → inf, `'nan'`) is
        // NULL — the fn form never yields inf/NaN, matching the TS engine's `.filter(is_finite)`.
        Value::Str(s) => match s.trim().parse::<f64>() {
            Ok(x) if x.is_finite() => x,
            _ => return Value::Null,
        },
        _ => return Value::Null,
    };
    if integer {
        if n.is_finite() {
            Value::Num(n.trunc())
        } else {
            Value::Null
        }
    } else {
        Value::Num(n)
    }
}

/// `to_string` FUNCTION: NULL→NULL, finite Num→its egress text, Bool→"true"/
/// "false", Str→itself, Temporal→its ISO form; a non-finite number is NULL.
/// One step of the `||` fold, matching the TS engine's `concat_step`: null propagates, two
/// lists concatenate, otherwise both operands JS-string-coerce and join.
fn concat_step(l: &Value, r: &Value) -> Value {
    if l.is_null() || r.is_null() {
        return Value::Null;
    }
    if let (Value::List(a), Value::List(b)) = (l, r) {
        return Value::List(a.iter().chain(b.iter()).cloned().collect());
    }
    match (to_string_fn(l), to_string_fn(r)) {
        (Value::Str(a), Value::Str(b)) => Value::Str(format!("{a}{b}").into()),
        // A non-stringable operand (e.g. a map) → NULL, as the TS engine's js_str-of-unknown does.
        _ => Value::Null,
    }
}

fn to_string_fn(v: &Value) -> Value {
    match v {
        Value::Null => Value::Null,
        Value::Str(s) => Value::Str(s.clone()),
        Value::Bool(b) => Value::Str((if *b { "true" } else { "false" }).into()),
        // Finite number as text, formatted like JS `Number.toString` (`-0` → "0",
        // exponential past the 1e21 / 1e-6 thresholds) — NOT Rust's `{}` (which is decimal
        // at all magnitudes and would give a different STRING for e.g. 1e-7).
        Value::Num(x) if x.is_finite() => Value::Str(crate::json::js_number(*x).into()),
        Value::Temporal(t) => Value::Str(t.format().into()),
        // A LIST joins its elements' string form (a null element → "", like JS
        // `Array.join`); a RECORD/MAP renders as its canonical JSON — matching the TS engine's
        // `js_str`, which serializes composites rather than returning NULL.
        Value::List(_) | Value::Record(_) | Value::Map(_) => {
            Value::Str(crate::json::js_str(v).into())
        }
        _ => Value::Null,
    }
}

/// `to_boolean` FUNCTION: a Bool passes through; the strings "true"/"false"
/// (trimmed, case-insensitive) convert; anything else is NULL.
fn to_boolean_fn(v: &Value) -> Value {
    match v {
        Value::Bool(b) => Value::Bool(*b),
        // A number coerces like C truthiness: nonzero → true, zero → false.
        Value::Num(x) => Value::Bool(*x != 0.0),
        Value::Str(s) => {
            let t = s.trim();
            if t.eq_ignore_ascii_case("true") {
                Value::Bool(true)
            } else if t.eq_ignore_ascii_case("false") {
                Value::Bool(false)
            } else {
                Value::Null
            }
        }
        _ => Value::Null,
    }
}

/// Set algebra over two lists, all producing a DEDUPED result (by the value
/// contract's `equals`, so `null` collapses with `null`): `list_union` = a then
/// the b-elements not already present; `intersection` = a-elements also in b;
/// `difference` = a-elements not in b. Order follows first appearance in `a`
/// (then `b` for union). O(n·m) — lists are small.
fn list_set_op(name: &str, a: &[Value], b: &[Value]) -> Vec<Value> {
    let contains = |xs: &[Value], v: &Value| xs.iter().any(|x| value::equals(x, v));
    let mut out: Vec<Value> = Vec::new();
    let push_unique = |out: &mut Vec<Value>, v: &Value| {
        if !contains(out, v) {
            out.push(v.clone());
        }
    };
    match name {
        "intersection" => {
            for v in a {
                if contains(b, v) {
                    push_unique(&mut out, v);
                }
            }
        }
        "difference" => {
            for v in a {
                if !contains(b, v) {
                    push_unique(&mut out, v);
                }
            }
        }
        _ => {
            // union: everything in a, then b's new elements, deduped throughout.
            for v in a.iter().chain(b.iter()) {
                push_unique(&mut out, v);
            }
        }
    }
    out
}

/// `ltrim`/`rtrim`/`btrim`: strip whitespace (1 arg) or a given char set (2 args)
/// from the left / right / both ends of a string. Non-string → NULL.
fn trim_fn(name: &str, args: &[Value]) -> Value {
    let Value::Str(s) = &args[0] else {
        return Value::Null;
    };
    // A 2nd string arg is the set of chars to strip; otherwise strip whitespace.
    let set: Option<Vec<char>> = match args.get(1) {
        None => None,
        Some(Value::Str(cs)) => Some(cs.chars().collect()),
        Some(_) => return Value::Null, // a non-string char set
    };
    let strip = |c: char| {
        set.as_ref()
            .map_or_else(|| c.is_whitespace(), |v| v.contains(&c))
    };
    let trimmed = match name {
        "ltrim" => s.trim_start_matches(strip),
        "rtrim" => s.trim_end_matches(strip),
        _ => s.trim_matches(strip), // btrim
    };
    Value::Str(trimmed.into())
}

/// The two-argument numeric functions, as a function pointer — the binary twin of
/// [`unary_num_fn`]. `None` for everything else, including a name that is numeric at
/// another arity (`round(x, digits)` is NOT here: its second argument is a digit COUNT with
/// its own non-finite rule, so it stays in the general dispatch).
///
/// The argument order of `log` is the surface order, not the maths one: `log(base, x)` is
/// `ln(x) / ln(base)`, which the TS engine spells the same way. Both operands reach `f`
/// through [`value::num_of`], which collapses `-0.0` to `+0.0` (item 460) — so the `+ 0.0`
/// that `atan2` carries in the general dispatch is already done and is kept only as a
/// statement of the rule.
pub(super) fn binary_num_fn(name: &str) -> Option<fn(f64, f64) -> f64> {
    Some(match name {
        "log" => |x: f64, y: f64| y.ln() / x.ln(),
        "power" => |x: f64, y: f64| x.powf(y),
        // atan2 is the one math fn whose result distinguishes the sign of a zero operand
        // (`atan2(-0, -1) = -PI` vs `atan2(+0, -1) = +PI`). `num_of` has already folded -0 to
        // +0 on both inputs, as the pure-TS engine does.
        "atan2" => |x: f64, y: f64| (x + 0.0).atan2(y + 0.0),
        // The fn form of `%`. A zero divisor is NaN and does NOT throw — that is the
        // OPERATOR's behaviour, which the TS engine reserves for the operator.
        "mod" => |x: f64, y: f64| x % y,
        // `round(x, digits)`, which this table excluded until item 785 on the grounds that its
        // second argument is a digit COUNT with its own non-finite rule. That rule is a value
        // rule, and a value rule fits in an `fn(f64, f64) -> f64` — so the exclusion cost 2.7x
        // for nothing: the general dispatch measured 35.3 ns a row at 200k against `power`'s 13.2
        // in this table, and `mod`'s 10.0.
        //
        // The body is the general dispatch's expression, unchanged and in its order: a NON-FINITE
        // digit count makes the whole result NaN (which renders as null), because Rust's `as i32`
        // SATURATES where the TS engine reaches NaN by arithmetic — `round(3, <nan>)` answered 3
        // here and null there before that was named. Only the NaN half is load-bearing, and the
        // general arm's comment records the mutation that says so; `!is_finite()` is kept in both
        // places because it states the rule rather than relying on an infinite count saturating
        // to `i32::MAX` and dividing to NaN by itself.
        //
        // The ONE-argument spelling stays in `unary_num_fn` as `f64::round`, which is this
        // expression at `digits = 0` (`(x * 1.0).round() / 1.0`). The tables are separated by
        // arity, so both spellings are claimed and neither shadows the other.
        "round" => |x: f64, d: f64| {
            if d.is_finite() {
                let f = 10f64.powi(d.trunc() as i32);
                (x * f).round() / f
            } else {
                f64::NAN
            }
        },
        _ => return None,
    })
}

/// A two-argument numeric function over two argument COLUMNS, with the name resolved once
/// (item 759) — the binary twin of [`eval_unary_num`].
///
/// These four fell through to the general per-row path, which rebuilds a `Vec<Value>`
/// argument buffer for every row and reads each operand back out of it. Measured on
/// `count(power(a.age, 2))` at 200,000 rows: 44.04 ns a row against the vectorized floor of
/// 4.09 (`count(abs(a.age))`). The general path's cost is that buffer round trip, NOT the
/// name dispatch — hoisting the name match alone out of the row loop measured ZERO (see the
/// rejected-refactor note on item 759 in the audit).
///
/// The output stays BOXED, for the same reason [`eval_unary_num`] does: every one of these
/// can make a NaN or an infinity out of finite input (`power(0, -1)`, `log(1, 2)`,
/// `mod(x, 0)`), and a `Col::Num` is all-finite by invariant.
///
/// A row that is not two numbers delegates to [`call_scalar_checked`], so the NULL-versus-
/// `E_INVALID_VALUE` decision — including that a non-null non-numeric argument beside a null
/// is a type error rather than a null — stays defined in exactly one place.
pub(super) fn eval_binary_num(
    f: fn(f64, f64) -> f64,
    name: &str,
    a: Col,
    b: Col,
) -> Result<Col, String> {
    let n = a.len().min(b.len());
    let mut out: Vec<Value> = Vec::with_capacity(n);

    // Both operands TYPED: read the `f64` slices and skip two `Value` boxings a row. A
    // `Col::Num` holds no null and no non-number, so the delegation below is unreachable for
    // it, and `zero_folded` is `num_of`'s own expression rather than a `+ 0.0` that means the
    // same for every input a stored column can hold: `x + 0.0` is free to canonicalize a
    // NaN's payload, and `num_of` leaves it alone.
    //
    // THE FOLD IS UNREACHABLE HERE, and is kept anyway because it states the rule. `atan2` is
    // the one function in this family whose result can see the sign of a zero operand, and
    // mutation says no path delivers one: replacing `zero_folded` with the identity leaves all
    // 1,224 tests green, including `signed_zero_folds_in_atan2` and
    // `a_negative_zero_literal_beside_a_column_still_folds_in_atan2` — both of which a panic
    // probe confirms DO reach this arm. A `-0.0` literal is already folded by the time it is
    // broadcast, and so is a `-0.0` stored through ndjson. Same precedent as `round`'s
    // `!is_finite()` digit-count guard, which is also redundant today and also kept.
    let zero_folded = |x: f64| if x == 0.0 { 0.0 } else { x };

    if let (Col::Num(xs), Col::Num(ys)) = (&a, &b) {
        for i in 0..n {
            out.push(Value::Num(f(zero_folded(xs[i]), zero_folded(ys[i]))));
        }

        return Ok(Col::Gen(out));
    }

    for i in 0..n {
        let x = super::evaluator::element_value_at(&a, i);
        let y = super::evaluator::element_value_at(&b, i);

        match (value::num_of(&x), value::num_of(&y)) {
            (Some(p), Some(q)) => out.push(Value::Num(f(p, q))),
            _ => out.push(call_scalar_checked(name, &[x, y])?),
        }
    }

    Ok(Col::Gen(out))
}

/// The one-argument STRING functions, as a function pointer over a borrowed `&str` — the
/// string twin of [`unary_num_fn`]. `None` for everything else, including a name that is a
/// string function at another arity (`left`, `substring`, `replace`) or polymorphic over a
/// list (`reverse`, `size`, `cardinality`).
///
/// The bodies are the SAME expressions the general dispatch uses, read off a `&str` instead of
/// a `Value::Str`: `str_map`'s `Value::Str(f(s).into())` and the two length arms.
///
/// REFUTED, with numbers, at item 783: do NOT extend this table.
///
/// The obvious next step is the TRIM FAMILY — `trim`, `btrim`, `ltrim` and `rtrim` are
/// one-argument string functions at this arity, sitting on the general per-row dispatch while
/// `upper` and `lower` are here. (`reverse` and `size` are NOT candidates — the paragraph above
/// excludes them for being polymorphic over lists, which is exactly what makes `size` the control
/// this refutation needed.) Item 765 measured such a move at 2.4x, so it reads like a free repeat. It is
/// not: that 2.4x was against a 30.33 ns/row baseline, and the work since has compressed this whole
/// family to ~6-10 ns, taking the headroom with it.
///
/// Measured by `examples/scalarfn_bench` (added for this), `count(f(a.s))` over the same rows,
/// min of 9 at 200k and 5 at 1M:
///
/// ```text
///                        200k        1M      output shape          dispatch
///   char_length        6.2 ns     8.7 ns    Num                    VECTORIZED (here)
///   size               6.4        8.8       Num                    general
///   upper              7.5        9.7       a new String           VECTORIZED (here)
///   trim / btrim       7.7        9.9       a new String           general
///   ltrim / rtrim      7.8        9.9       a new String           general
///   reverse            7.8        9.9       a new String           general
/// ```
///
/// `size` IS the decisive measurement and the reason it is in that example's list: it is on the
/// general dispatch and returns a `Num` without allocating an output string, which is exactly
/// `char_length`'s shape here. The two land 0.2 ns apart — 3%, under this repo's noise floor. So
/// membership in this table is worth ~0.2 ns a row, and the 1.5 ns step that separates the two
/// bands is the OUTPUT STRING ALLOCATION, which every candidate name does and which being in this
/// table cannot avoid.
///
/// Without `size` the pair `upper` 7.5 against `trim` 7.7 has two readings — the fast path buys
/// nothing, or it is not firing at all — and nothing in the pair distinguishes them (item 339).
/// That is why the refutation needed a third measurement rather than an explanation.
///
/// What this says about where scalar work should go: not at the dispatch, which items 759 and 765
/// already took, but at the output column. A function returning `Num` or `Bool` is 1.5 ns cheaper
/// per row than one returning a string, and `split` — which returns a LIST — is 49 ns at 1M, five
/// times the next worst. Its body is already a single `Vec` and one `GStr` a piece, so that cost is
/// the allocation itself, not waste around it.
pub(super) fn unary_str_fn(name: &str) -> Option<fn(&str) -> Value> {
    Some(match name {
        "upper" => |s: &str| Value::Str(s.to_uppercase().into()),
        "lower" => |s: &str| Value::Str(s.to_lowercase().into()),
        "char_length" | "character_length" => |s: &str| Value::Num(utf16_len(s) as f64),
        "byte_length" | "octet_length" => |s: &str| Value::Num(s.len() as f64),
        _ => return None,
    })
}

/// A one-argument string function over an argument COLUMN, reading `&str` straight out of a
/// `Col::Str` (item 765) — the string twin of [`eval_unary_num`].
///
/// These six fell through to the general per-row path, which materializes each argument with
/// `Col::value_at` — and `Col::Str(v) => Value::Str(v[i].clone())` CLONES the `GStr` into a
/// `Value` that the arm then immediately derefs and drops. Measured at 200,000 rows:
/// `count(char_length(a.s))` cost **30.33 ns a row** over a 12-byte column while
/// `count(abs(a.n))`, which is vectorized and produces the same boxed output, cost 4.14. The
/// output column is identical either way, so that gap is the input boxing.
///
/// A `Col::Str` holds NO null and no non-string — a column with nulls is a `Col::Gen` — so the
/// fast arm needs neither a null check nor an error path, and every other column kind falls
/// through to the general loop, which keeps `call_scalar_checked` as the single definition of
/// the NULL-versus-`E_INVALID_VALUE` decision.
///
/// REJECTED while measuring this (item 765): an ASCII fast path in `utf16_len`
/// (`if s.is_ascii() { return s.len(); }`, which is exactly equal because one ASCII byte is one
/// UTF-16 unit). It measured 30.33 -> 30.09 ns a row, which is noise. A panic probe confirms
/// `utf16_len` IS on this path, so that is a real refutation and not an unreachable null:
/// `encode_utf16().count()` over a short ASCII string is already cheap, and the cost was never
/// the counting.
pub(super) fn eval_unary_str(f: fn(&str) -> Value, name: &str, c: Col) -> Result<Col, String> {
    let n = c.len();
    let mut out: Vec<Value> = Vec::with_capacity(n);

    if let Col::Str(xs) = &c {
        for x in xs {
            out.push(f(x));
        }

        return Ok(Col::Gen(out));
    }

    for i in 0..n {
        let v = super::evaluator::element_value_at(&c, i);

        match &v {
            Value::Str(s) => out.push(f(s)),
            Value::Null => out.push(Value::Null),
            _ => out.push(call_scalar_checked(name, std::slice::from_ref(&v))?),
        }
    }

    Ok(Col::Gen(out))
}

/// The two-argument string PREDICATES, as a function pointer over two borrowed `&str` — the
/// binary twin of [`unary_str_fn`]. `regex_match` is deliberately absent: it compiles (or
/// looks up) a regex rather than scanning, so it has a different cost profile and a cache of
/// its own.
///
/// The bodies are the SAME closures the general dispatch passes to `str_bool`.
pub(super) fn binary_str_pred_fn(name: &str) -> Option<fn(&str, &str) -> bool> {
    Some(match name {
        "starts_with" => |s: &str, sub: &str| s.starts_with(sub),
        "ends_with" => |s: &str, sub: &str| s.ends_with(sub),
        "contains" => |s: &str, sub: &str| s.contains(sub),
        _ => return None,
    })
}

/// `nullif(x, y)` over two argument COLUMNS, with a typed arm for two `Col::Num` (item 787).
///
/// WHY A NAMED FUNCTION AND NOT A TABLE ENTRY. `nullif` returns a NULL, so it cannot join
/// [`binary_num_fn`] (`fn(f64, f64) -> f64`), and the obvious alternative — a second table of
/// `fn(f64, f64) -> Value` — would be a table with ONE entry whose convention differs from every
/// other arm in this file. The next name added to it would inherit the convention and not the
/// exception, which is exactly the trap below. So the exception lives in a function named for the
/// one function that needs it.
///
/// THE EXCEPTION: THE OPERANDS ARE RAW, NOT FOLDED. Every other arm here receives its operands
/// through [`value::num_of`] or `zero_folded`, which collapses `-0.0` to `+0.0` because the
/// numeric model has no negative zero. `nullif` must NOT: the general dispatch returns
/// `args[0].clone()`, the RAW first argument, so a stored `-0.0` has to come back as `-0.0`. An
/// arm fed folded operands would answer `0.0` there — no row count changes, and nothing in the
/// suite looks at the sign of a zero returned by `nullif`, so it would be silent.
///
/// The COMPARISON needs no such care and that asymmetry is the whole subtlety: `value::equals` on
/// two `Value::Num` is plain `f64 ==`, under which `-0.0 == 0.0` is already true and `NaN` equals
/// nothing — so folding would not have changed which rows null out, only what the surviving rows
/// carry.
///
/// A `Col::Num` holds no null, so the general arm's two `is_null` tests are satisfied by
/// construction and are not re-spelled. Measured at 200,000 rows: `count(nullif(a.n, 7))` 28.4 ns
/// a row on the general dispatch, where a table-claimed two-argument numeric costs 10-16
/// (item 786).
pub(super) fn eval_nullif(a: Col, b: Col) -> Result<Col, String> {
    let n = a.len().min(b.len());
    let mut out: Vec<Value> = Vec::with_capacity(n);

    if let (Col::Num(xs), Col::Num(ys)) = (&a, &b) {
        for i in 0..n {
            // RAW on both sides — see the doc above. `xs[i] == ys[i]` IS `value::equals`'s own
            // numeric arm.
            out.push(if xs[i] == ys[i] {
                Value::Null
            } else {
                Value::Num(xs[i])
            });
        }

        return Ok(Col::Gen(out));
    }

    // Any other column kind keeps `call_scalar_checked` as the single definition — `nullif` is
    // polymorphic (it works on strings, lists, temporals) and only the numeric case is lifted.
    for i in 0..n {
        let x = super::evaluator::element_value_at(&a, i);
        let y = super::evaluator::element_value_at(&b, i);
        out.push(call_scalar_checked("nullif", &[x, y])?);
    }

    Ok(Col::Gen(out))
}

/// A two-argument string predicate over two argument COLUMNS (item 766), reading `&str` out of
/// each and writing a `Col::Bool`.
///
/// TWO savings, and the second is only available to a PREDICATE:
///
/// - the per-row `Value` boxing of both arguments, as item 765 removed for one argument;
/// - the OUTPUT column. Every other vectorized arm in this file must return `Col::Gen` because
///   its function can produce a null, a NaN or an infinity. A predicate over two `Col::Str`
///   columns cannot: a `Col::Str` holds no null and no non-string, so every row yields a real
///   bool and the result is a `Col::Bool` — one byte a row instead of a `Value`.
///
/// Measured at 200,000 rows: `count(starts_with(a.s, '0'))` cost 38.00 ns a row against the
/// 12.31 that item 765's one-argument arm now costs for `char_length` over the same column.
///
/// The literal's BROADCAST was measured and is NOT the cost: `starts_with(a.s, a.t)` with two
/// real slot columns reads 40.22 against the literal form's 38.00, so building
/// `Col::Str(vec![s; n])` once per call is about 2 ns a row and not worth a special case.
///
/// Any other column kind falls through to the general loop, which keeps `call_scalar_checked`
/// as the single definition of the NULL-versus-`E_INVALID_VALUE` decision.
pub(super) fn eval_binary_str_pred(
    f: fn(&str, &str) -> bool,
    name: &str,
    a: Col,
    b: Col,
) -> Result<Col, String> {
    let n = a.len().min(b.len());

    if let (Col::Str(xs), Col::Str(ys)) = (&a, &b) {
        let mut flags: Vec<bool> = Vec::with_capacity(n);

        for i in 0..n {
            flags.push(f(&xs[i], &ys[i]));
        }

        return Ok(Col::Bool(flags));
    }

    let mut out: Vec<Value> = Vec::with_capacity(n);

    for i in 0..n {
        let x = super::evaluator::element_value_at(&a, i);
        let y = super::evaluator::element_value_at(&b, i);

        match (&x, &y) {
            (Value::Str(s), Value::Str(sub)) => out.push(Value::Bool(f(s, sub))),
            _ => out.push(call_scalar_checked(name, &[x, y])?),
        }
    }

    Ok(Col::Gen(out))
}
