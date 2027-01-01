use crate::exec::{run, Rows};
use crate::store::{Builder, Store};
use crate::value::Value;

fn s(x: &str) -> Value {
    Value::Str(x.into())
}
fn n(x: f64) -> Value {
    Value::Num(x)
}

/// Run a GQL write through the same path real usage does (optimize then execute).
#[cfg(test)]
fn exec_gql(st: &mut Store, sql: &str) {
    let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
    crate::exec::execute(&p, st).unwrap();
}

/// The three property states — present-value / present-null / absent — must stay
/// distinguishable, read correctly, and survive transitions. Pins the semantics for
/// the typed-column `nulls` bit: `has_prop` distinguishes present-null (true) from
/// absent (false); both read NULL; a value written over a null restores it; REMOVE of
/// a present-null makes it absent.
#[test]
fn present_null_tristate_and_transitions() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:P {id:'v', age: 10}), (:P {id:'z', age: 20}), (:P {id:'a', age: 30})",
    );
    exec_gql(&mut st, "MATCH (n:P {id:'z'}) SET n.age = null"); // z: present-null
    exec_gql(&mut st, "MATCH (n:P {id:'a'}) REMOVE n.age"); // a: absent
                                                            // ids by creation order: v=0, z=1, a=2.
    assert!(st.has_prop(0, "age"));
    assert!(matches!(st.prop(0, "age"), Value::Num(x) if x == 10.0));
    assert!(st.has_prop(1, "age"), "present-null IS present");
    assert!(st.prop(1, "age").is_null(), "present-null reads NULL");
    assert!(!st.has_prop(2, "age"), "REMOVEd is absent");
    assert!(st.prop(2, "age").is_null());

    // A real value written over a present-null restores both value and presence.
    exec_gql(&mut st, "MATCH (n:P {id:'z'}) SET n.age = 99");
    assert!(st.has_prop(1, "age"));
    assert!(matches!(st.prop(1, "age"), Value::Num(x) if x == 99.0));
    // REMOVE of a (re-nulled) present-null yields absent, distinct from the stored null.
    exec_gql(&mut st, "MATCH (n:P {id:'z'}) SET n.age = null");
    assert!(st.has_prop(1, "age"));
    exec_gql(&mut st, "MATCH (n:P {id:'z'}) REMOVE n.age");
    assert!(!st.has_prop(1, "age"), "REMOVE of a present-null -> absent");
}

/// A present-null must survive an NDJSON round-trip AS a present-null — not collapse
/// to absent (which would silently turn `has('k')` false). The distinct-from-absent
/// invariant has to hold through serialization, whatever column form backs it.
#[test]
fn present_null_survives_ndjson_roundtrip() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:P {id:'v', age: 10}), (:P {id:'z', age: 20}), (:P {id:'a', age: 30})",
    );
    exec_gql(&mut st, "MATCH (n:P {id:'z'}) SET n.age = null"); // present-null
    exec_gql(&mut st, "MATCH (n:P {id:'a'}) REMOVE n.age"); // absent

    let nd = crate::ndjson::to_ndjson(&st);
    // The present-null serializes as an explicit null; the absent node omits `age`.
    assert!(
        nd.contains("\"age\":null"),
        "present-null emits an explicit null: {nd}"
    );
    let st2 = crate::ndjson::from_ndjson(&nd).unwrap();
    // Dense ids are assigned in file order, which `to_ndjson` emits in id order.
    assert!(matches!(st2.prop(0, "age"), Value::Num(x) if x == 10.0));
    assert!(
        st2.has_prop(1, "age") && st2.prop(1, "age").is_null(),
        "present-null round-trips as a present null, not absent"
    );
    assert!(!st2.has_prop(2, "age"), "absent round-trips as absent");
}

/// Rollback restores the exact state a `SET k = null` overwrote — the value AND its
/// presence come back. And rolling back a `SET value` over a present-null restores the
/// null. The undo log must treat the null write like any other cell write.
#[test]
fn present_null_survives_rollback() {
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:P {id:'v', age: 10})"); // node 0, present value

    st.begin();
    st.set_prop(0, "age", Value::Null); // present-null inside the txn
    assert!(st.prop(0, "age").is_null());
    st.rollback();
    assert!(
        matches!(st.prop(0, "age"), Value::Num(x) if x == 10.0),
        "rollback restores the value a SET null overwrote"
    );

    // The reverse: a present-null, then SET a value, rolled back -> the null returns.
    st.set_prop(0, "age", Value::Null);
    assert!(st.has_prop(0, "age") && st.prop(0, "age").is_null());
    st.begin();
    st.set_prop(0, "age", Value::Num(7.0));
    st.rollback();
    assert!(
        st.has_prop(0, "age") && st.prop(0, "age").is_null(),
        "rollback restores a present null"
    );
}

/// A present-null interacts with constraints like the TS engine: a REQUIRED key must be
/// present AND non-null, so `SET k = null` on it is rejected (a present-null is not a
/// value); a UNIQUE key EXEMPTS nulls, so two present-nulls don't collide. Verifies
/// the write-path enforcement end to end.
#[test]
fn present_null_and_constraints() {
    let try_gql = |st: &mut Store, sql: &str| -> Result<(), String> {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
        crate::exec::execute(&p, st).map(|_| ())
    };

    // REQUIRED: setting the key to null is rejected; the prior value is rolled back.
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:User {id:'a', email: 'a@x'})");
    st.create_required_constraint("User", "email").unwrap();
    assert!(
        try_gql(&mut st, "MATCH (n:User {id:'a'}) SET n.email = null").is_err(),
        "SET a required key to null must be rejected (present-null is not 'present, non-null')"
    );
    assert!(
        matches!(st.prop(0, "email"), Value::Str(v) if &*v == "a@x"),
        "the rejected write rolled back — the value survives"
    );

    // UNIQUE: nulls are exempt — two present-nulls under a unique key are allowed.
    let mut st2 = Builder::default().build();
    exec_gql(
        &mut st2,
        "INSERT (:U {id:'b', k: 'v1'}), (:U {id:'c', k: 'v2'})",
    );
    st2.create_unique_constraint("U", &["k"]).unwrap();
    assert!(try_gql(&mut st2, "MATCH (n:U {id:'b'}) SET n.k = null").is_ok());
    assert!(
        try_gql(&mut st2, "MATCH (n:U {id:'c'}) SET n.k = null").is_ok(),
        "two present-nulls do NOT violate a unique constraint (nulls exempt)"
    );
}

/// `SET n:Label` / `REMOVE n:Label` (and the `IS` spelling) mutate a node's
/// label set; the change is re-checked against the constraints on the new label
/// — adding `:Acct` to a node with no email violates Acct's required-email, and
/// the whole statement rolls back.
#[test]
fn set_and_remove_label() {
    let try_gql = |st: &mut Store, sql: &str| -> Result<(), String> {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
        crate::exec::execute(&p, st).map(|_| ())
    };

    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:Person {name: 'P'})");

    // SET adds a label (the original label stays).
    exec_gql(&mut st, "MATCH (p:Person {name: 'P'}) SET p:Staff");
    assert!(st.is_labeled(0, "Staff"));
    assert!(st.is_labeled(0, "Person"));
    // A repeat SET is idempotent, and the node is now seekable by the new label.
    exec_gql(&mut st, "MATCH (p:Staff) SET p:Staff");
    assert_eq!(st.nodes_with_label("Staff").len(), 1);

    // REMOVE (the `IS` spelling) strips it.
    exec_gql(&mut st, "MATCH (p:Person {name: 'P'}) REMOVE p IS Staff");
    assert!(!st.is_labeled(0, "Staff"));
    assert!(st.nodes_with_label("Staff").is_empty());

    // Adding a label whose required constraint the node cannot satisfy is
    // rejected, and the label add rolls back.
    st.create_required_constraint("Acct", "email").unwrap();
    assert!(try_gql(&mut st, "MATCH (p:Person {name: 'P'}) SET p:Acct").is_err());
    assert!(
        !st.is_labeled(0, "Acct"),
        "the rejected label add rolled back"
    );
}

/// Characterization of PRESENT-NULL semantics — the executable spec a future
/// typed-column `nulls` bitset must preserve. Today a stored null forces the column
/// to `Gen` (the correct oracle); every assertion here must STILL hold once a null
/// keeps the column typed. The landmine these guard against: a typed fast-path that
/// reads `data[i]` when `present[i]` — without checking the null bit — would surface
/// the placeholder (0.0), so `min`/`= 0`/`count` would silently go wrong.
#[test]
fn present_null_semantics_characterization() {
    use crate::exec::execute;
    let q = |st: &mut Store, sql: &str| {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
        execute(&p, st).unwrap();
    };
    let mut st = Builder::default().build();
    // ids 0..3 by creation order: a=0 b=1 c=2 d=3.
    q(
            &mut st,
            "INSERT (:P {id:'a', age: 10}), (:P {id:'b', age: 20}), (:P {id:'c', age: 99}), (:P {id:'d', age: 0})",
        );
    q(&mut st, "MATCH (n:P {id:'c'}) SET n.age = null"); // c: PRESENT null
    q(&mut st, "MATCH (n:P {id:'d'}) REMOVE n.age"); // d: ABSENT

    // --- presence: present-null IS present and distinct from absent ---
    assert!(
        st.has_prop(2, "age"),
        "a stored null is PRESENT (has('age') true)"
    );
    assert!(!st.has_prop(3, "age"), "a REMOVEd value is ABSENT");
    assert!(
        st.prop(2, "age").is_null(),
        "present-null reads NULL, not 99/0"
    );
    assert!(st.prop(3, "age").is_null(), "absent reads NULL");

    // --- query results: a present-null must NOT surface the placeholder 0.0 ---
    let one = |st: &Store, sql: &str| -> f64 {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
        match &run(&p, st).rows[0][0] {
            Value::Num(x) => *x,
            other => panic!("expected a number, got {other:?} for `{sql}`"),
        }
    };
    // count(expr) skips BOTH present-null and absent → only a,b.
    assert_eq!(one(&st, "MATCH (n:P) RETURN count(n.age) AS c"), 2.0);
    assert_eq!(one(&st, "MATCH (n:P) RETURN count(*) AS c"), 4.0);
    // min/sum skip nulls: min is 10, NOT 0 (the placeholder). This is THE leak catcher.
    assert_eq!(one(&st, "MATCH (n:P) RETURN min(n.age) AS m"), 10.0);
    assert_eq!(one(&st, "MATCH (n:P) RETURN sum(n.age) AS s"), 30.0);
    // equality against the placeholder value must NOT match a present-null.
    assert_eq!(
        one(&st, "MATCH (n:P) WHERE n.age = 0 RETURN count(*) AS c"),
        0.0
    );
    // IS NULL is true for BOTH present-null and absent (3VL); IS NOT NULL neither.
    assert_eq!(
        one(&st, "MATCH (n:P) WHERE n.age IS NULL RETURN count(*) AS c"),
        2.0
    );
    assert_eq!(
        one(
            &st,
            "MATCH (n:P) WHERE n.age IS NOT NULL RETURN count(*) AS c"
        ),
        2.0
    );

    // --- an index seek must also exclude the present-null (not seek it under 0) ---
    st.create_index("age");
    let idx_plan = crate::opt::optimize_indexed(
        super::parse("MATCH (n:P) WHERE n.age = 0 RETURN count(*) AS c").unwrap(),
        &st,
    );
    match &run(&idx_plan, &st).rows[0][0] {
        Value::Num(x) => assert_eq!(*x, 0.0, "indexed `= 0` must not return a present-null"),
        other => panic!("{other:?}"),
    }
}

/// The typed-vs-`Gen` EQUIVALENCE harness — the centerpiece guard for any change to
/// how a typed column stores values (e.g. adding a `nulls` bit). `Gen` is the boxed,
/// always-correct oracle; a typed column carrying the SAME values must produce
/// identical results under EVERY query shape. Running the battery below over a
/// column and its `force_gen` twin catches any typed fast-path (vectorized filter,
/// index seek, aggregate, string search, group/distinct) that reads a value wrong —
/// exactly the class of bug a mishandled null bit would introduce. Extend the fixture
/// with `SET k = null` once the typed column can hold a present null.
#[test]
fn typed_and_gen_columns_agree() {
    use crate::exec::execute;
    let exec_gql = |st: &mut Store, sql: &str| {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
        execute(&p, st).unwrap();
    };
    let build = |exec_gql: &dyn Fn(&mut Store, &str)| -> Store {
        let mut st = Builder::default().build();
        exec_gql(
            &mut st,
            "INSERT (:P {id:'a', age: 10, city:'oslo', vip: true}), \
                 (:P {id:'b', age: 20, city:'bergen', vip: false}), \
                 (:P {id:'c', age: 30, city:'oslo', vip: true}), \
                 (:P {id:'d', age: 20, city:'oslo', vip: false})",
        );
        // A STORED PRESENT NULL on each typed column — with the `nulls` side map the
        // column stays typed, so the typed-vs-Gen agreement must hold WITH nulls in
        // the mix (a present-null reads NULL, is skipped by aggregates, doesn't match
        // a value, but IS present for `PROPERTY_EXISTS`).
        exec_gql(&mut st, "MATCH (n:P {id:'c'}) SET n.age = null");
        exec_gql(&mut st, "MATCH (n:P {id:'b'}) SET n.city = null");
        exec_gql(&mut st, "MATCH (n:P {id:'d'}) SET n.vip = null");
        st.create_index("age");
        st.create_index("city");
        st
    };
    // One query per typed read fast-path the change could break.
    let queries = [
        "MATCH (n:P) RETURN n.age AS x, n.id AS t ORDER BY x, t", // materialize + order
        "MATCH (n:P) WHERE n.age > 15 RETURN n.id AS x ORDER BY x", // vectorized compare
        "MATCH (n:P) WHERE n.age = 20 RETURN n.id AS x ORDER BY x", // numeric index seek
        "MATCH (n:P) WHERE n.city = 'oslo' RETURN n.id AS x ORDER BY x", // string index seek
        "MATCH (n:P) WHERE n.city STARTS WITH 'os' RETURN n.id AS x ORDER BY x", // string search
        "MATCH (n:P) WHERE n.vip = true RETURN n.id AS x ORDER BY x", // bool
        "MATCH (n:P) RETURN min(n.age) AS a, max(n.age) AS b, sum(n.age) AS c, count(n.age) AS d",
        "MATCH (n:P) RETURN n.city AS x, count(*) AS c GROUP BY n.city ORDER BY x", // group by
        "MATCH (n:P) RETURN DISTINCT n.age AS x ORDER BY x",                        // distinct
        "MATCH (n:P) WHERE n.age IS NULL RETURN n.id AS x ORDER BY x", // present-null + absent
        "MATCH (n:P) WHERE PROPERTY_EXISTS(n, age) RETURN n.id AS x ORDER BY x", // presence
    ];
    for keys in [
        &["age"][..],
        &["city"][..],
        &["vip"][..],
        &["age", "city", "vip"][..],
    ] {
        let typed = build(&exec_gql);
        let mut boxed = build(&exec_gql);
        for k in keys {
            boxed.force_gen(k);
        }
        let repr = |r: &Rows| -> Vec<Vec<String>> {
            r.rows
                .iter()
                .map(|row| row.iter().map(|c| format!("{c:?}")).collect())
                .collect()
        };
        for query in queries {
            let tp = crate::opt::optimize_indexed(super::parse(query).unwrap(), &typed);
            let bp = crate::opt::optimize_indexed(super::parse(query).unwrap(), &boxed);
            assert_eq!(
                repr(&run(&tp, &typed)),
                repr(&run(&bp, &boxed)),
                "typed vs Gen diverged on `{query}` (Gen-forced keys: {keys:?})"
            );
        }
    }
}

fn social() -> Store {
    let mut b = Builder::default();
    let a = b.node(&["Person"], &[("name", s("alice")), ("age", n(30.0))]);
    let bob = b.node(&["Person"], &[("name", s("bob")), ("age", n(25.0))]);
    let c = b.node(&["Person"], &[("name", s("carol")), ("age", n(40.0))]);
    let proj = b.node(&["Project"], &[("name", s("graphdb"))]);
    b.edge(a, bob, "KNOWS");
    b.edge(a, c, "KNOWS");
    b.edge(bob, c, "KNOWS");
    b.edge(a, proj, "WORKS_ON");
    b.build()
}

/// Rows as a sorted multiset of `col=value;` strings — order-independent
/// comparison, since result order is unspecified without ORDER BY.
fn bag(rows: &Rows) -> Vec<String> {
    let mut out: Vec<String> = rows
        .rows
        .iter()
        .map(|r| {
            rows.names
                .iter()
                .zip(r)
                .map(|(k, v)| format!("{k}={v:?};"))
                .collect::<String>()
        })
        .collect();
    out.sort();
    out
}

/// The parser is correct iff parse->run reproduces the hand-built plan.
fn assert_same(query: &str, hand: &crate::ir::Plan, store: &Store) {
    let parsed = super::parse(query).unwrap_or_else(|e| panic!("parse `{query}`: {e}"));
    assert_eq!(
        bag(&run(&parsed, store)),
        bag(&run(hand, store)),
        "parsed plan differs for `{query}`"
    );
}

/// A `$name` param query returns the SAME rows as the equivalent inlined-literal
/// query, across every position params appear (WHERE, inline prop, IN, UNWIND,
/// LIMIT). The value is typed, so it is never spliced into the query text.
#[test]
fn query_params_match_inlined_literals() {
    let store = social();
    let same = |pq: &str, params: &[(String, Value)], lit: &str| {
        let a = bag(&run(&super::parse_with_params(pq, params).unwrap(), &store));
        let b = bag(&run(&super::parse(lit).unwrap(), &store));
        assert_eq!(a, b, "`{pq}` vs `{lit}`");
    };
    same(
        "MATCH (n:Person) WHERE n.age = $a RETURN n.name AS x",
        &[("a".into(), n(30.0))],
        "MATCH (n:Person) WHERE n.age = 30 RETURN n.name AS x",
    );
    same(
        "MATCH (n:Person {name: $nm}) RETURN n.age AS a",
        &[("nm".into(), s("alice"))],
        "MATCH (n:Person {name: 'alice'}) RETURN n.age AS a",
    );
    same(
        "MATCH (n:Person) WHERE n.name IN $names RETURN n.name AS x",
        &[("names".into(), Value::List(vec![s("alice"), s("carol")]))],
        "MATCH (n:Person) WHERE n.name IN ['alice', 'carol'] RETURN n.name AS x",
    );
    same(
        "MATCH (n:Person) RETURN n.name AS x ORDER BY n.name LIMIT $k",
        &[("k".into(), n(2.0))],
        "MATCH (n:Person) RETURN n.name AS x ORDER BY n.name LIMIT 2",
    );
}

/// The ISO niladic now-functions read the injected `$__now` clock: the timestamp
/// forms as a DATETIME, `current_date` as a DATE, `current_time`/`local_time` as a
/// time-of-day; an unsupplied clock → null. The engine never reads a wall clock.
#[test]
fn niladic_now_functions_read_injected_clock() {
    use crate::temporal::Temporal;
    let store = Builder::default().build();
    let run_p = |q: &str, params: &[(String, Value)]| -> Value {
        let plan = super::parse_with_params(q, params).unwrap();
        run(&plan, &store).rows[0][0].clone()
    };
    let now = Value::Temporal(Temporal::parse("datetime", "2026-07-12T10:30:45").unwrap());
    let p = vec![("__now".to_string(), now)];
    assert!(matches!(
        run_p("RETURN current_timestamp AS t", &p),
        Value::Temporal(Temporal::DateTime(_))
    ));
    assert!(matches!(
        run_p("RETURN local_timestamp AS t", &p),
        Value::Temporal(Temporal::DateTime(_))
    ));
    assert!(matches!(
        run_p("RETURN current_date AS t", &p),
        Value::Temporal(Temporal::Date(_))
    ));
    assert!(matches!(
        run_p("RETURN current_time AS t", &p),
        Value::Temporal(Temporal::Time(_))
    ));
    // `local_time()` (empty parens) is the niladic form; `local_time('…')` the ctor.
    assert!(matches!(
        run_p("RETURN local_time() AS t", &p),
        Value::Temporal(Temporal::Time(_))
    ));
    assert!(matches!(
        run_p("RETURN local_time('13:47:09') AS t", &[]),
        Value::Temporal(Temporal::Time(_))
    ));
    // No clock supplied → null.
    assert!(matches!(
        run_p("RETURN current_timestamp AS t", &[]),
        Value::Null
    ));
}

/// For a scalar / inline-prop param, substitution produces the EXACT same plan as
/// inlining the literal — so the param path is byte-identical to the literal path
/// by construction, index seeding included. (Compared via derived `Debug`; `Plan`
/// is not `PartialEq`.)
#[test]
fn scalar_param_yields_identical_plan() {
    let same_plan = |pq: &str, params: &[(String, Value)], lit: &str| {
        let a = format!("{:?}", super::parse_with_params(pq, params).unwrap());
        let b = format!("{:?}", super::parse(lit).unwrap());
        assert_eq!(a, b, "param plan != literal plan for `{pq}`");
    };
    same_plan(
        "MATCH (n:Person) WHERE n.age = $a RETURN n",
        &[("a".into(), n(30.0))],
        "MATCH (n:Person) WHERE n.age = 30 RETURN n",
    );
    same_plan(
        "MATCH (n:Person {name: $nm}) RETURN n",
        &[("nm".into(), s("alice"))],
        "MATCH (n:Person {name: 'alice'}) RETURN n",
    );
}

#[test]
fn unbound_param_is_a_parse_error() {
    let err = super::parse_with_params("MATCH (n) WHERE n.k = $missing RETURN n", &[]).unwrap_err();
    // A supplied-but-unbound `$param` carries the E_MISSING_PARAMETER wire code (the
    // FFI routes the prefix), not a bare syntax error — matching TS.
    assert!(
        err.starts_with("E_MISSING_PARAMETER:"),
        "expected the E_MISSING_PARAMETER prefix, got: {err}"
    );
    assert!(err.contains("missing"), "unhelpful error: {err}");
}

/// A well-formed JSON param whose VALUE is outside the param model — a malformed
/// tagged temporal (`{"@date":"nope"}`) — is a VALUE error, not a JSON-syntax one,
/// so `params_from_obj` rejects it (the FFI maps this to E_INVALID_VALUE).
#[test]
fn malformed_tagged_temporal_param_is_a_value_error() {
    let obj = crate::ndjson::parse_json(r#"{"x":{"@date":"nope"}}"#).unwrap();
    assert!(crate::ndjson::params_from_obj(&obj).is_err());
}

/// A string param carrying query-like text is a plain VALUE — matched literally,
/// never parsed as syntax. This is the safety guarantee: no injection surface.
#[test]
fn string_param_is_a_value_not_injected_syntax() {
    let store = social();
    let rows = bag(&run(
        &super::parse_with_params(
            "MATCH (n:Person) WHERE n.name = $nm RETURN n.name AS x",
            &[("nm".into(), s("alice' OR '1'='1"))],
        )
        .unwrap(),
        &store,
    ));
    assert!(
        rows.is_empty(),
        "injection-looking string matched: {rows:?}"
    );
}

/// Inline node-property maps `(n:L {k: v, …})` are a match filter — the same
/// rows as the `WHERE` spelling, on the seed node AND a hop's landing node.
#[test]
fn inline_property_maps_match_where() {
    let store = social();
    let same = |inline: &str, wher: &str| {
        let a = bag(&run(&super::parse(inline).unwrap(), &store));
        let b = bag(&run(&super::parse(wher).unwrap(), &store));
        assert_eq!(a, b, "`{inline}` vs `{wher}`");
    };
    // Seed node, single and multi-property.
    same(
        "MATCH (n:Person {name: 'alice'}) RETURN n.age AS a",
        "MATCH (n:Person) WHERE n.name = 'alice' RETURN n.age AS a",
    );
    same(
        "MATCH (n:Person {name: 'alice', age: 30}) RETURN n.name AS x",
        "MATCH (n:Person) WHERE n.name = 'alice' AND n.age = 30 RETURN n.name AS x",
    );
    // Landing node of a hop.
    same(
            "MATCH (a:Person {name: 'alice'})-[:KNOWS]->(b {name: 'carol'}) RETURN b.age AS a",
            "MATCH (a:Person)-[:KNOWS]->(b) WHERE a.name = 'alice' AND b.name = 'carol' RETURN b.age AS a",
        );
    // Empty map is a no-op filter (all rows).
    same(
        "MATCH (n:Person {}) RETURN n.name AS x",
        "MATCH (n:Person) RETURN n.name AS x",
    );
    // A non-matching constraint yields nothing.
    assert!(bag(&run(
        &super::parse("MATCH (n:Person {name: 'nobody'}) RETURN n.name AS x").unwrap(),
        &store
    ))
    .is_empty());
}

/// A CORRELATED inline-property value `(b {k: a.k})` — an expression, not a
/// literal — lowers to the filter `b.k = a.k`, the exact equivalent of the
/// `(b WHERE b.k = a.k)` spelling (equivalent spellings cost the same).
#[test]
fn inline_property_expression_matches_where() {
    // A chain where a hop lands on a node whose age equals the source's.
    let mut b = Builder::default();
    let a = b.node(&["P"], &[("age", n(30.0))]);
    let same_age = b.node(&["P"], &[("age", n(30.0))]);
    let diff_age = b.node(&["P"], &[("age", n(40.0))]);
    b.edge(a, same_age, "R");
    b.edge(a, diff_age, "R");
    let store = b.build();
    let same = |inline: &str, wher: &str| {
        let x = bag(&run(&super::parse(inline).unwrap(), &store));
        let y = bag(&run(&super::parse(wher).unwrap(), &store));
        assert_eq!(x, y, "`{inline}` vs `{wher}`");
    };
    // Landing correlated on the source: only the same-age neighbour matches.
    same(
        "MATCH (a:P)-[:R]->(b {age: a.age}) RETURN b.age AS x",
        "MATCH (a:P)-[:R]->(b) WHERE b.age = a.age RETURN b.age AS x",
    );
    // An arithmetic expression in the value position.
    same(
        "MATCH (a:P)-[:R]->(b {age: a.age + 10}) RETURN b.age AS x",
        "MATCH (a:P)-[:R]->(b) WHERE b.age = a.age + 10 RETURN b.age AS x",
    );
    // A constant expression on the ANCHOR node (nothing bound before it).
    same(
        "MATCH (a:P {age: 20 + 20}) RETURN a.age AS x",
        "MATCH (a:P) WHERE a.age = 40 RETURN a.age AS x",
    );
}

/// A literal `{k: null}` is `k = null` (UNKNOWN, matches nothing; owner ruling Q7, item 3711), and
/// a plain literal value stays literal — the expression path must not swallow them.
#[test]
fn inline_literal_and_null_props_unchanged() {
    let mut b = Builder::default();
    b.node(&["P"], &[("age", n(1.0))]);
    b.node(&["P"], &[("age", Value::Null)]);
    let store = b.build();
    let count = |q: &str| bag(&run(&super::parse(q).unwrap(), &store)).len();
    // `{age: null}` matches nothing, not even the stored null (Q7).
    assert_eq!(count("MATCH (n:P {age: null}) RETURN n.age AS x"), 0);
    // `{age: 1}` matches the numeric node only.
    assert_eq!(count("MATCH (n:P {age: 1}) RETURN n.age AS x"), 1);
}

/// A plain INSERT evaluates a CONSTANT property expression (`duration('P1D')`,
/// arithmetic) like TS — but a reference to an unbound variable (nothing is bound
/// in a plain INSERT) is still an error, now the precise "unknown variable" one.
#[test]
fn insert_constant_expr_ok_unbound_var_rejected() {
    // A constant expression is accepted and stored.
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:Z {id: 'z', d: duration('P1D'), n: 1 + 1})",
    );
    assert!(matches!(st.prop(0, "n"), Value::Num(x) if x == 2.0));
    assert!(matches!(st.prop(0, "d"), Value::Temporal(_)));
    // A reference to an unbound variable is rejected (nothing is bound here).
    let e = super::parse("INSERT (x:P {age: y.age})").unwrap_err();
    assert!(
        e.contains("unknown variable"),
        "expected an unbound-variable rejection, got: {e}"
    );
}

/// An INSERT relationship also evaluates a constant property expression
/// (`-[:R {at: date('…')}]->`), not only bare literals.
#[test]
fn insert_edge_constant_expr_prop() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:P {id: 'a'})-[:R {w: 1 + 2, at: date('2020-01-01')}]->(:P {id: 'b'})",
    );
    assert_eq!(st.edge_count(), 1);
    assert!(matches!(st.edge_prop(0, "w"), Value::Num(x) if x == 3.0));
    assert!(matches!(st.edge_prop(0, "at"), Value::Temporal(_)));
}

#[test]
fn single_node_return_property() {
    use crate::ir::{Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        // Unaliased `p.name` is named `p.name` (the expression text), like the TS engine.
        "p.name".into(),
        Expr::Prop {
            slot: 0,
            key: "name".into(),
        },
    )]);
    assert_same("MATCH (p:Person) RETURN p.name", &hand, &store);
}

#[test]
fn cast_parses_target_and_runs() {
    use crate::ir::{CastTarget, Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "a".into(),
        Expr::Cast {
            target: CastTarget::String,
            expr: Box::new(Expr::Prop {
                slot: 0,
                key: "age".into(),
            }),
        },
    )]);
    assert_same(
        "MATCH (p:Person) RETURN CAST(p.age AS STRING) AS a",
        &hand,
        &store,
    );
}

#[test]
fn cast_integer_alias_and_bad_type() {
    use crate::ir::{CastTarget, Expr, Plan};
    let store = social();
    // The `INT` alias parses to the same `Integer` target as `INTEGER`.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "a".into(),
        Expr::Cast {
            target: CastTarget::Integer,
            expr: Box::new(Expr::Prop {
                slot: 0,
                key: "age".into(),
            }),
        },
    )]);
    assert_same(
        "MATCH (p:Person) RETURN CAST(p.age AS INT) AS a",
        &hand,
        &store,
    );
    // An unknown target type is a parse error, not a silent fallback.
    assert!(super::parse("MATCH (p:Person) RETURN CAST(p.age AS WIDGET) AS a").is_err());
}

/// A store with all three null states on `P.age`: present non-null, absent,
/// and present-null. These are what separate `IS NULL` (a value test) from
/// `PROPERTY_EXISTS` (a presence test).
fn null_states() -> Store {
    let mut b = Builder::default();
    b.node(&["P"], &[("name", s("has")), ("age", n(30.0))]);
    b.node(&["P"], &[("name", s("absent"))]);
    b.node(&["P"], &[("name", s("null"))]);
    let mut st = b.build();
    st.set_prop(2, "age", Value::Null); // node 2: present, but Null
    st
}

/// The set of `name` values a query returns, sorted — order is unspecified.
fn names(store: &Store, query: &str) -> Vec<String> {
    let out = run(&super::parse(query).unwrap(), store);
    let mut got: Vec<String> = out
        .rows
        .iter()
        .map(|r| match &r[0] {
            Value::Str(x) => x.to_string(),
            other => format!("{other:?}"),
        })
        .collect();
    got.sort();
    got
}

#[test]
fn is_null_is_a_value_test() {
    use crate::ir::{Expr, Plan};
    let st = null_states();
    // IS NULL is TRUE for both absent and present-null; IS NOT NULL only for
    // the present non-null. (A definite predicate — no row is UNKNOWN.)
    assert_eq!(
        names(&st, "MATCH (p:P) WHERE p.age IS NULL RETURN p.name"),
        vec!["absent", "null"]
    );
    assert_eq!(
        names(&st, "MATCH (p:P) WHERE p.age IS NOT NULL RETURN p.name"),
        vec!["has"]
    );
    // Parse cross-check against the hand-built plan.
    let hand = Plan::Scan {
        label: Some("P".into()),
    }
    .filter(Expr::IsNull {
        expr: Box::new(Expr::Prop {
            slot: 0,
            key: "age".into(),
        }),
        negated: false,
    })
    .project(vec![(
        "name".into(),
        Expr::Prop {
            slot: 0,
            key: "name".into(),
        },
    )]);
    assert_same(
        "MATCH (p:P) WHERE p.age IS NULL RETURN p.name AS name",
        &hand,
        &st,
    );
}

#[test]
fn property_exists_is_a_presence_test() {
    use crate::ir::{Expr, Plan};
    let st = null_states();
    // PROPERTY_EXISTS is TRUE wherever the value is PRESENT — including the
    // present-null — and FALSE only for the absent node. This is the case
    // `IS NOT NULL` cannot express: "null" appears here but not above.
    assert_eq!(
        names(
            &st,
            "MATCH (p:P) WHERE PROPERTY_EXISTS(p, age) RETURN p.name"
        ),
        vec!["has", "null"]
    );
    let hand = Plan::Scan {
        label: Some("P".into()),
    }
    .filter(Expr::PropertyExists {
        slot: 0,
        key: "age".into(),
    })
    .project(vec![(
        "name".into(),
        Expr::Prop {
            slot: 0,
            key: "name".into(),
        },
    )]);
    assert_same(
        "MATCH (p:P) WHERE PROPERTY_EXISTS(p, age) RETURN p.name AS name",
        &hand,
        &st,
    );
}

#[test]
fn with_aggregate_then_having_filter() {
    use crate::ir::{AggFn, CompareOp, Dir, Expr, Plan};
    let store = social();
    // KNOWS out-degree: alice=2 (bob,carol), bob=1 (carol), carol=0. WITH
    // aggregates the degree, then WHERE filters it (HAVING) — which a single
    // RETURN cannot do. Only alice survives n >= 2.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .aggregate(
        vec![("a".into(), Expr::Slot(0))],
        vec![crate::ir::Agg {
            func: AggFn::Count,
            arg: Some(Expr::Slot(1)),
            distinct: false,
            name: "n".into(),
            frac: None,
            null_on_empty: false,
            numeric_only: false,
            empty_no_row: false,
        }],
    )
    .filter(Expr::Compare {
        op: CompareOp::Ge,
        left: Box::new(Expr::Slot(1)),
        right: Box::new(Expr::Lit(Value::Num(2.0))),
    })
    .project(vec![
        (
            "name".into(),
            Expr::Prop {
                slot: 0,
                key: "name".into(),
            },
        ),
        ("n".into(), Expr::Slot(1)),
    ]);
    let q = "MATCH (a:Person)-[:KNOWS]->(b) WITH a, count(b) AS n WHERE n >= 2 \
                 RETURN a.name AS name, n";
    assert_same(q, &hand, &store);
    // And the concrete answer: alice with degree 2.
    let out = run(&super::parse(q).unwrap(), &store);
    assert_eq!(out.rows.len(), 1);
    assert!(crate::value::equals(&col(&out, 0, "name"), &s("alice")));
    assert_eq!(num(&col(&out, 0, "n")), 2.0);
}

#[test]
fn with_carries_a_node_into_a_continuing_match() {
    use crate::ir::{CompareOp, Dir, Expr, Plan};
    let store = social();
    // Carry `a`, filter it (HAVING), then continue the pattern FROM `a`. Only
    // alice(30)/carol(40) pass age>=30; alice KNOWS bob,carol and carol knows
    // no one out, so the endpoints are bob and carol.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![("a".into(), Expr::Slot(0))])
    .filter(Expr::Compare {
        op: CompareOp::Ge,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "age".into(),
        }),
        right: Box::new(Expr::Lit(Value::Num(30.0))),
    })
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .project(vec![(
        "name".into(),
        Expr::Prop {
            slot: 1,
            key: "name".into(),
        },
    )]);
    let q = "MATCH (a:Person) WITH a WHERE a.age >= 30 \
                 MATCH (a)-[:KNOWS]->(b) RETURN b.name AS name";
    assert_same(q, &hand, &store);
    assert_eq!(names(&store, q), vec!["bob", "carol"]);
}

#[test]
fn with_order_by_alias_and_limit_pages() {
    let store = social();
    // WITH projects age+name, pages by age DESC LIMIT 2 (carol 40, alice 30 —
    // bob 25 is dropped), then RETURN name. The surviving set is {alice,carol}.
    let q = "MATCH (p:Person) WITH p.age AS age, p.name AS name \
                 ORDER BY age DESC LIMIT 2 RETURN name";
    assert_eq!(names(&store, q), vec!["alice", "carol"]);
}

#[test]
fn continuing_match_from_fresh_variable_cross_joins() {
    // A continuing MATCH whose first node is a FRESH variable is a new independent
    // pattern cross-joined with the working table (valid ISO), not an error.
    assert!(
        super::parse("MATCH (a:Person) WITH a MATCH (z)-[:KNOWS]->(y) RETURN y.name AS name")
            .is_ok()
    );
}

#[test]
fn exists_correlated_subpattern() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    // Who has an outgoing KNOWS? alice (bob,carol) and bob (carol); carol has
    // none. EXISTS is a definite predicate over the correlated node `p`.
    let body = Plan::Row.expand(0, Dir::Out, &["KNOWS".to_string()]);
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Exists {
        body: Box::new(body),
        outer_width: 1,
    })
    .project(vec![(
        "name".into(),
        Expr::Prop {
            slot: 0,
            key: "name".into(),
        },
    )]);
    let q = "MATCH (p:Person) WHERE EXISTS { (p)-[:KNOWS]->(x) } RETURN p.name AS name";
    assert_same(q, &hand, &store);
    assert_eq!(names(&store, q), vec!["alice", "bob"]);
}

#[test]
fn exists_with_inner_where_on_body_var() {
    let store = social();
    // The sub-pattern's WHERE filters the reached node: only a KNOWS target
    // younger than 30 counts. alice knows bob(25) → yes; bob knows only
    // carol(40) → no; carol knows no one → no. So only alice qualifies.
    let q = "MATCH (p:Person) WHERE EXISTS { (p)-[:KNOWS]->(x) WHERE x.age < 30 } \
                 RETURN p.name AS name";
    assert_eq!(names(&store, q), vec!["alice"]);
}

#[test]
fn exists_where_correlates_on_the_outer_row() {
    let store = social();
    // The sub-WHERE references the OUTER node `p`: does p know someone older?
    // alice(30) knows carol(40) → yes; bob(25) knows carol(40) → yes;
    // carol(40) knows no one → no.
    let q = "MATCH (p:Person) WHERE EXISTS { (p)-[:KNOWS]->(x) WHERE x.age > p.age } \
                 RETURN p.name AS name";
    assert_eq!(names(&store, q), vec!["alice", "bob"]);
}

#[test]
fn not_exists_negates_the_predicate() {
    let store = social();
    // EXISTS is a definite Bool, so NOT composes cleanly: the Persons with NO
    // outgoing KNOWS. Only carol (alice and bob both know someone).
    let q = "MATCH (p:Person) WHERE NOT EXISTS { (p)-[:KNOWS]->(x) } RETURN p.name AS name";
    assert_eq!(names(&store, q), vec!["carol"]);
}

#[test]
fn exists_uncorrelated_body_is_accepted() {
    // An EXISTS body that binds NEITHER endpoint to an outer variable is a valid
    // UNCORRELATED existence check (run once) — not an error.
    assert!(super::parse(
        "MATCH (p:Person) WHERE EXISTS { (z)-[:KNOWS]->(x) } RETURN p.name AS name",
    )
    .is_ok());
}

/// COUNT / EXISTS correlated on the pattern's ENDPOINT with an ANONYMOUS start node
/// (`(:Person)-[:KNOWS]->(p)`) — a reverse expansion from the bound landing. KNOWS:
/// alice→bob, alice→carol, bob→carol, so in-degree is alice 0, bob 1, carol 2.
/// (Previously rejected with "must start from a bound variable".)
#[test]
fn count_exists_endpoint_anchor_anonymous_start() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN p.name AS name, \
                 COUNT { (:Person)-[:KNOWS]->(p) } AS indeg ORDER BY name",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "indeg")), 0.0); // alice
    assert_eq!(num(&col(&out, 1, "indeg")), 1.0); // bob
    assert_eq!(num(&col(&out, 2, "indeg")), 2.0); // carol
                                                  // A bare `()` start (no label) reverse-anchors the same way.
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN p.name AS name, \
                 COUNT { ()-[:KNOWS]->(p) } AS indeg ORDER BY name",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 2, "indeg")), 2.0); // carol
                                                  // EXISTS endpoint-anchor: who is known by at least one Person? (not alice)
    let q = "MATCH (p:Person) WHERE EXISTS { (:Person)-[:KNOWS]->(p) } RETURN p.name AS name";
    assert_eq!(names(&store, q), vec!["bob", "carol"]);
}

#[test]
fn call_inline_lateral_join() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    // For each Person, expand KNOWS in a subquery and yield the friend's name
    // — a lateral join. carol knows no one, so she drops out (inner join).
    let call = Plan::CallInline {
        input: Box::new(Plan::Scan {
            label: Some("Person".into()),
        }),
        // Slot 1 is the exec-seeded provenance column; the body's expanded node `x`
        // lands at slot 2 (`outer_width + 1`).
        body: Box::new(Plan::Row.expand(0, Dir::Out, &["KNOWS".to_string()])),
        yields: vec![(
            "friend".into(),
            Expr::Prop {
                slot: 2,
                key: "name".into(),
            },
        )],
        outer_width: 1,
        optional: false,
        parts: Vec::new(),
    };
    let hand = call.project(vec![
        (
            "name".into(),
            Expr::Prop {
                slot: 0,
                key: "name".into(),
            },
        ),
        ("friend".into(), Expr::Slot(1)),
    ]);
    let q = "MATCH (p:Person) CALL (p) { MATCH (p)-[:KNOWS]->(x) RETURN x.name AS friend } \
                 RETURN p.name AS name, friend";
    assert_same(q, &hand, &store);
    assert_eq!(
        bag(&run(&super::parse(q).unwrap(), &store)),
        vec![
            "name=Str(\"alice\");friend=Str(\"bob\");",
            "name=Str(\"alice\");friend=Str(\"carol\");",
            "name=Str(\"bob\");friend=Str(\"carol\");",
        ]
    );
}

/// A single `COUNT(...)` aggregate RETURN in a correlated `CALL (p) { … }` is a
/// per-outer-row count with LEFT semantics: an outer row whose sub-pattern matches
/// nothing still survives with count 0.
#[test]
fn call_inline_correlated_count() {
    let store = social(); // alice KNOWS bob & carol; bob KNOWS carol; carol knows none
    let out = run(
        &super::parse(
            "MATCH (p:Person) CALL (p) { MATCH (p)-[:KNOWS]->(f) RETURN count(f) AS c } \
                 RETURN p.name AS name, c ORDER BY name",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&out),
        vec![
            "name=Str(\"alice\");c=Num(2.0);",
            "name=Str(\"bob\");c=Num(1.0);",
            "name=Str(\"carol\");c=Num(0.0);", // no KNOWS → survives with 0
        ]
    );
}

/// `CALL () { … }` — an UNCORRELATED empty-scope subquery — runs once and
/// cross-joins the outer table. An aggregate body yields a single row (so each
/// outer row survives). An outer variable is unknown in the body, which may bind the
/// name itself (item 3778: it read as NULL there, bound by the body or not).
#[test]
fn call_inline_uncorrelated_empty_scope() {
    let store = social(); // 4 nodes: alice, bob, carol, graphdb
    let total = run(
        &super::parse(
            "MATCH (p:Person {name: 'alice'}) \
                 CALL () { MATCH (n) RETURN count(n) AS total } RETURN total",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(total.rows.len(), 1);
    assert!(matches!(total.rows[0][0], crate::value::Value::Num(x) if x == 4.0));
    let err = super::parse(
        "MATCH (a:Person) WHERE a.name = 'alice' \
             CALL () { MATCH (b:Person)-[:KNOWS]->(c) WHERE c = a RETURN c.name AS cn } \
             RETURN cn",
    )
    .unwrap_err();
    assert_eq!(err, "unknown variable `a`");
    let own = run(
        &super::parse(
            "MATCH (a:Person) CALL () { MATCH (a:Person) RETURN a.name AS n } \
                 RETURN count(n) AS c",
        )
        .unwrap(),
        &store,
    );
    assert!(matches!(own.rows[0][0], crate::value::Value::Num(x) if x == 9.0));
}

/// The ISO `<variable scope clause>` — the `(scope)` — is OPTIONAL, so a bare
/// `CALL { … }` is the uncorrelated inline call, identical to `CALL () { … }`. It
/// works both after a MATCH and as a top-level statement (seeded from one unit row),
/// and the body's `<simple linear query statement>` (the MATCH part) is optional too,
/// so a bare `RETURN` body is legal.
#[test]
fn call_inline_bare_braces_and_matchless_body() {
    let store = social(); // 4 nodes: alice, bob, carol, graphdb
                          // Bare `CALL { … }` after a MATCH — no `(scope)` — is the uncorrelated form.
    let after = run(
        &super::parse(
            "MATCH (p:Person {name: 'alice'}) \
                 CALL { MATCH (n) RETURN count(n) AS total } RETURN total",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(after.rows.len(), 1);
    assert!(matches!(after.rows[0][0], crate::value::Value::Num(x) if x == 4.0));

    // Top-level bare `CALL { … } RETURN` — seeded from a single unit row.
    let top = run(
        &super::parse("CALL { MATCH (n) RETURN count(n) AS total } RETURN total").unwrap(),
        &store,
    );
    assert_eq!(top.rows.len(), 1);
    assert!(matches!(top.rows[0][0], crate::value::Value::Num(x) if x == 4.0));

    // A MATCH-less body — a bare `RETURN` — is a valid subquery body.
    let matchless = run(
        &super::parse("CALL { RETURN 1 AS y } RETURN y").unwrap(),
        &store,
    );
    assert_eq!(matchless.rows.len(), 1);
    assert!(matches!(matchless.rows[0][0], crate::value::Value::Num(x) if x == 1.0));

    // A bare name after CALL is still the (deferred/unknown) named-procedure form.
    assert!(super::parse("CALL nope() YIELD x RETURN x").is_err());
}

#[test]
fn call_inline_subquery_where() {
    let store = social();
    // The subquery's WHERE filters the reached node: only friends older than 30
    // (carol) count. alice and bob both know carol; carol knows no one.
    let q = "MATCH (p:Person) CALL (p) { MATCH (p)-[:KNOWS]->(x) WHERE x.age > 30 \
                 RETURN x.name AS friend } RETURN p.name AS name, friend";
    assert_eq!(
        bag(&run(&super::parse(q).unwrap(), &store)),
        vec![
            "name=Str(\"alice\");friend=Str(\"carol\");",
            "name=Str(\"bob\");friend=Str(\"carol\");",
        ]
    );
}

#[test]
fn call_inline_yield_correlates_on_outer() {
    let store = social();
    // The yield expression mixes the subquery node and the OUTER node: the age
    // gap x.age - p.age. alice(30)->bob(25)=-5, alice->carol(40)=10,
    // bob(25)->carol(40)=15. carol knows no one.
    let q = "MATCH (p:Person) CALL (p) { MATCH (p)-[:KNOWS]->(x) \
                 RETURN x.age - p.age AS gap } RETURN gap";
    let out = run(&super::parse(q).unwrap(), &store);
    let mut gaps: Vec<f64> = out
        .rows
        .iter()
        .map(|r| match r[0] {
            Value::Num(x) => x,
            ref o => panic!("expected Num, got {o:?}"),
        })
        .collect();
    gaps.sort_by(|a, b| a.partial_cmp(b).expect("no NaN"));
    assert_eq!(gaps, vec![-5.0, 10.0, 15.0]);
}

#[test]
fn call_named_form_is_deferred() {
    // The named-procedure form has no catalog yet (the algorithms it calls are
    // a later phase); it is a clear error, not a silent no-op.
    let err = super::parse("MATCH (p:Person) CALL foo() RETURN p.name AS name").unwrap_err();
    assert!(
        err.contains("named-procedure CALL is deferred"),
        "got: {err}"
    );
}

#[test]
fn call_inline_unbound_scope_errors() {
    let err = super::parse(
        "MATCH (p:Person) CALL (z) { MATCH (z)-[:KNOWS]->(x) RETURN x.name AS f } \
             RETURN p.name AS name",
    )
    .unwrap_err();
    assert!(err.contains("not bound"), "got: {err}");
}

/// A straight chain a→b→c→d over LINK edges (node ids 0,1,2,3). Shortest
/// paths have distinct, checkable lengths — unlike the dense `social()`.
fn chain() -> Store {
    let mut b = Builder::default();
    let a = b.node(&["N"], &[("name", s("a"))]);
    let bb = b.node(&["N"], &[("name", s("b"))]);
    let c = b.node(&["N"], &[("name", s("c"))]);
    let d = b.node(&["N"], &[("name", s("d"))]);
    b.edge(a, bb, "LINK");
    b.edge(bb, c, "LINK");
    b.edge(c, d, "LINK");
    b.build()
}

/// The `id` field of each element map in a path-accessor result list. `chain()`
/// nodes/edges carry no external id, so the rendered id is the dense-id fallback
/// ("0".."3" for nodes, "e0".."e2" for edges).
fn elem_ids(list: &Value) -> Vec<String> {
    let Value::List(items) = list else {
        panic!("not a list: {list:?}")
    };
    items
        .iter()
        .map(|e| match e {
            Value::Map(m) => match m
                .iter()
                .find(|(k, _)| matches!(k, Value::Str(s) if &**s == "id"))
                .map(|(_, v)| v)
            {
                Some(Value::Str(s)) => s.to_string(),
                o => panic!("id not a string: {o:?}"),
            },
            o => panic!("not an element map: {o:?}"),
        })
        .collect()
}

#[test]
fn any_shortest_path_length() {
    use crate::ir::{Dir, Expr, PathPart, Plan};
    let store = chain();
    // Shortest LINK paths from `a`: the `*` quantifier admits the zero-length
    // path to `a` itself (len 0), then b at 1 hop, c at 2, d at 3.
    let q = "MATCH p = ANY SHORTEST (x)-[:LINK]->*(y) WHERE x.name = 'a' \
                 RETURN y.name AS y, path_length(p) AS len";
    assert_eq!(
        bag(&run(&super::parse(q).unwrap(), &store)),
        vec![
            "y=Str(\"a\");len=Num(0.0);",
            "y=Str(\"b\");len=Num(1.0);",
            "y=Str(\"c\");len=Num(2.0);",
            "y=Str(\"d\");len=Num(3.0);",
        ]
    );
    // Parse cross-check against the hand-built ShortestPath plan (all sources).
    // `*` is min 0 (the seed is a zero-length path to itself).
    let hand = Plan::Scan { label: None }
        .shortest_path(
            0,
            Dir::Out,
            &["LINK".to_string()],
            0,
            None,
            crate::ir::ShortestSelector::Any,
            None,
        )
        .project(vec![(
            "len".into(),
            Expr::PathAccess {
                part: PathPart::Length,
            },
        )]);
    assert_same(
        "MATCH p = ANY SHORTEST (x)-[:LINK]->*(y) RETURN path_length(p) AS len",
        &hand,
        &store,
    );
}

#[test]
fn any_shortest_nodes_reconstructs_the_chain() {
    let store = chain();
    // The full path a→b→c→d is reconstructed (BFS predecessors), so nodes(p)
    // is the node-id chain [0,1,2,3], not just the endpoint.
    let q = "MATCH p = ANY SHORTEST (x)-[:LINK]->*(y) \
                 WHERE x.name = 'a' AND y.name = 'd' RETURN nodes(p) AS ns";
    let out = run(&super::parse(q).unwrap(), &store);
    assert_eq!(out.rows.len(), 1);
    // nodes(p) materializes the four vertices in chain order.
    assert_eq!(elem_ids(&out.rows[0][0]), vec!["0", "1", "2", "3"]);
}

#[test]
fn any_shortest_edges_are_the_traversed_edges() {
    let store = chain();
    // Edges are created a→b, b→c, c→d (ids 0,1,2). The shortest path a→d
    // traverses all three, in order — edges(p) recovers them. (`edges` is the ISO
    // name; the Cypher-ism `relationships` is not accepted.)
    let q = "MATCH p = ANY SHORTEST (x)-[:LINK]->*(y) \
                 WHERE x.name = 'a' AND y.name = 'd' RETURN edges(p) AS es";
    let out = run(&super::parse(q).unwrap(), &store);
    assert_eq!(out.rows.len(), 1);
    // edges(p) materializes the three traversed edges, in order.
    assert_eq!(elem_ids(&out.rows[0][0]), vec!["e0", "e1", "e2"]);
}

#[test]
fn relationships_is_not_an_iso_function() {
    // The Cypher spelling `relationships` is NOT a GQL function — ISO uses `edges`.
    let err = super::parse("MATCH p = (a)-[:LINK]->(b) RETURN relationships(p) AS x").unwrap_err();
    assert!(err.contains("E_UNKNOWN_FUNCTION"), "got: {err}");
}

#[test]
fn any_shortest_elements_interleave_nodes_and_edges() {
    let store = chain();
    // elements(p) for a→d is n0,e0,n1,e1,n2,e2,n3 = 0,0,1,1,2,2,3 (node ids
    // 0..3, edge ids 0..2). Nodes and edges are both Num here, so compare the
    // flat sequence.
    let q = "MATCH p = ANY SHORTEST (x)-[:LINK]->*(y) \
                 WHERE x.name = 'a' AND y.name = 'd' RETURN elements(p) AS els";
    let out = run(&super::parse(q).unwrap(), &store);
    assert_eq!(out.rows.len(), 1);
    // elements(p) interleaves n0,e0,n1,e1,n2,e2,n3 — each a full element map.
    assert_eq!(
        elem_ids(&out.rows[0][0]),
        vec!["0", "e0", "1", "e1", "2", "e2", "3"]
    );
}

#[test]
fn path_accessor_requires_a_path_variable() {
    // A path accessor on a non-path expression is a clear parse error.
    let err = super::parse("MATCH (a:Person) RETURN edges(a.name) AS x").unwrap_err();
    assert!(err.contains("path variable"), "got: {err}");
}

#[test]
fn named_path_over_plain_pattern_is_accepted() {
    // A named path does NOT require a shortest-path selector: `MATCH p = <plain
    // pattern>` binds the pattern's (WALK/TRAIL) lineage, readable via
    // path_length(p)/nodes(p)/edges(p). Both a fixed hop and a var-length body
    // parse.
    assert!(super::parse("MATCH p = (a)-[:LINK]->(b) RETURN p").is_ok());
    assert!(super::parse("MATCH p = (a)-[:LINK]->{1,3}(b) RETURN path_length(p) AS n").is_ok());
}

#[test]
fn any_shortest_requires_a_quantifier() {
    let err =
        super::parse("MATCH p = ANY SHORTEST (a)-[:LINK]->(b) RETURN a.name AS a").unwrap_err();
    assert!(err.contains("quantifier"), "got: {err}");
}

#[test]
fn temporal_literals_render_and_compare() {
    let store = social();
    // The three zone-less literals parse and round-trip to their ISO form.
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN DATE '2024-01-15' AS d, TIME '13:45:06' AS t, \
                 DATETIME '2024-01-15T09:00:00' AS dt",
        )
        .unwrap(),
        &store,
    );
    let iso = |v: &Value| match v {
        Value::Temporal(t) => t.format(),
        o => panic!("expected Temporal, got {o:?}"),
    };
    assert_eq!(iso(&col(&out, 0, "d")), "2024-01-15");
    assert_eq!(iso(&col(&out, 0, "t")), "13:45:06");
    assert_eq!(iso(&col(&out, 0, "dt")), "2024-01-15T09:00:00");

    // Date ordering as a constant predicate: earlier < later keeps all rows,
    // the reverse keeps none, and equality holds.
    let count = |q: &str| run(&super::parse(q).unwrap(), &store).rows.len();
    assert_eq!(
        count("MATCH (p:Person) WHERE DATE '2024-01-01' < DATE '2024-06-01' RETURN p.name"),
        3
    );
    assert_eq!(
        count("MATCH (p:Person) WHERE DATE '2024-06-01' < DATE '2024-01-01' RETURN p.name"),
        0
    );
    assert_eq!(
        count("MATCH (p:Person) WHERE DATE '2024-01-01' = DATE '2024-01-01' RETURN p.name"),
        3
    );
    // A malformed literal is a parse error.
    assert!(super::parse("MATCH (p:Person) RETURN DATE '2024-13-01' AS d").is_err());
}

#[test]
fn duration_and_zoned_literals() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN DURATION 'P1Y2M' AS d, \
                 ZONED DATETIME '2024-01-15T12:00:00+01:00' AS z, \
                 ZONED TIME '13:45:00Z' AS zt",
        )
        .unwrap(),
        &store,
    );
    let iso = |v: &Value| match v {
        Value::Temporal(t) => t.format(),
        o => panic!("expected Temporal, got {o:?}"),
    };
    assert_eq!(iso(&col(&out, 0, "d")), "P14M"); // 1Y2M = 14 months, canonical
    assert_eq!(iso(&col(&out, 0, "z")), "2024-01-15T12:00:00+01:00");
    assert_eq!(iso(&col(&out, 0, "zt")), "13:45:00Z");
    // A malformed duration literal is a parse error.
    assert!(super::parse("MATCH (p:Person) RETURN DURATION 'nope' AS d").is_err());
}

#[test]
fn temporal_component_accessors() {
    let store = social();
    // Component accessors carry the leading-underscore extension sigil (`_year`);
    // the bare ISO spelling `year()` is NOT a function (unknown-function error).
    assert!(super::parse("RETURN year(DATE '2024-03-15') AS y").is_err());
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN _year(DATE '2024-03-15') AS y, \
                 _month(DATE '2024-03-15') AS mo, _day(DATE '2024-03-15') AS d, \
                 _hour(TIME '13:45:06') AS h, _minute(TIME '13:45:06') AS mi, \
                 _second(TIME '13:45:06') AS se, _year(DATETIME '2020-07-04T09:30:00') AS dty",
        )
        .unwrap(),
        &store,
    );
    for (name, want) in [
        ("y", 2024.0),
        ("mo", 3.0),
        ("d", 15.0),
        ("h", 13.0),
        ("mi", 45.0),
        ("se", 6.0),
        ("dty", 2020.0),
    ] {
        assert_eq!(num(&col(&out, 0, name)), want, "{name}");
    }
    // A component undefined for the kind FAULTS with E_INVALID_VALUE (year of a
    // time, hour of a date) — matching the TS engine, which errors rather than NULLs.
    for q in [
        "MATCH (p:Person) RETURN _year(TIME '01:02:03') AS y",
        "MATCH (p:Person) RETURN _hour(DATE '2024-01-01') AS h",
    ] {
        let err = crate::exec::try_run(&super::parse(q).unwrap(), &store);
        assert!(
            matches!(&err, Err(e) if e.contains("E_INVALID_VALUE")),
            "expected fault for `{q}`, got {err:?}"
        );
    }
}

#[test]
fn temporal_constructors_and_coercion() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN \
                 date('2024-03-15') AS d1, \
                 datetime('2024-03-15') AS d2, \
                 date(DATETIME '2024-03-15T09:30:00') AS d3, \
                 datetime(DATE '2024-03-15') AS d4, \
                 local_time(DATETIME '2024-03-15T09:30:45') AS d5, \
                 duration('P1Y2M') AS d6",
        )
        .unwrap(),
        &store,
    );
    let iso = |v: &Value| match v {
        Value::Temporal(t) => t.format(),
        o => panic!("expected Temporal, got {o:?}"),
    };
    assert_eq!(iso(&col(&out, 0, "d1")), "2024-03-15"); // parse
    assert_eq!(iso(&col(&out, 0, "d2")), "2024-03-15T00:00:00"); // date-str → midnight
    assert_eq!(iso(&col(&out, 0, "d3")), "2024-03-15"); // datetime → date part
    assert_eq!(iso(&col(&out, 0, "d4")), "2024-03-15T00:00:00"); // date → midnight
    assert_eq!(iso(&col(&out, 0, "d5")), "09:30:45"); // datetime → time part
    assert_eq!(iso(&col(&out, 0, "d6")), "P14M"); // 1Y2M canonical
                                                  // A malformed constructor argument is NULL, not an error.
    let out2 = run(
        &super::parse("MATCH (p:Person) RETURN date('garbage') AS d").unwrap(),
        &store,
    );
    assert!(col(&out2, 0, "d").is_null());
}

#[test]
fn duration_between_is_exact() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN \
                 duration_between(DATE '2020-01-15', DATE '2020-04-20') AS a, \
                 duration_between(DATETIME '2020-01-01T00:00:00', \
                 DATETIME '2020-01-01T01:01:01') AS b, \
                 duration_between(DATE '2020-01-01', DATETIME '2020-01-01T00:00:00') AS c",
        )
        .unwrap(),
        &store,
    );
    let iso = |v: &Value| match v {
        Value::Temporal(t) => t.format(),
        o => panic!("expected Temporal, got {o:?}"),
    };
    assert_eq!(iso(&col(&out, 0, "a")), "P96D"); // 96 days (2020 is a leap year)
    assert_eq!(iso(&col(&out, 0, "b")), "PT3661S"); // 1h1m1s
    assert!(col(&out, 0, "c").is_null()); // cross-kind → NULL
}

#[test]
fn temporal_arithmetic() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN \
                 DATE '2024-01-31' + DURATION 'P1M' AS clamp_leap, \
                 DATE '2023-01-31' + DURATION 'P1M' AS clamp, \
                 DATE '2024-01-15' + DURATION 'P10D' AS plus_days, \
                 DATETIME '2024-01-15T10:00:00' + DURATION 'PT3661S' AS dt_plus, \
                 DATE '2024-04-20' - DATE '2024-01-15' AS span, \
                 DURATION 'P1M' + DURATION 'P2D' AS dsum, \
                 DURATION 'P2D' * 3 AS dscale",
        )
        .unwrap(),
        &store,
    );
    let iso = |v: &Value| match v {
        Value::Temporal(t) => t.format(),
        o => panic!("expected Temporal, got {o:?}"),
    };
    assert_eq!(iso(&col(&out, 0, "clamp_leap")), "2024-02-29"); // Jan31+1M → Feb29 (leap)
    assert_eq!(iso(&col(&out, 0, "clamp")), "2023-02-28"); // non-leap → Feb28
    assert_eq!(iso(&col(&out, 0, "plus_days")), "2024-01-25");
    assert_eq!(iso(&col(&out, 0, "dt_plus")), "2024-01-15T11:01:01"); // +1h1m1s
    assert_eq!(iso(&col(&out, 0, "span")), "P96D"); // Jan15→Apr20, leap year
    assert_eq!(iso(&col(&out, 0, "dsum")), "P1M2D");
    assert_eq!(iso(&col(&out, 0, "dscale")), "P6D");

    // A non-integer duration scale is NULL (no meaningful fractional month).
    let out2 = run(
        &super::parse("MATCH (p:Person) RETURN DURATION 'P2D' * 1.5 AS d").unwrap(),
        &store,
    );
    assert!(col(&out2, 0, "d").is_null());
}

#[test]
fn temporal_arithmetic_overflow_throws() {
    let store = social();
    // Adding ~8.3M years leaves the representable i32-day date range: a THROWN
    // fault (E_INVALID_VALUE via the fallible pipeline), not a silent null.
    let plan =
        super::parse("MATCH (p:Person) RETURN DATE '2024-01-01' + DURATION 'P100000000M' AS d")
            .unwrap();
    let err = crate::exec::try_run(&plan, &store).unwrap_err();
    assert!(err.contains("E_INVALID_VALUE"), "got: {err}");
}

#[test]
fn record_literal_and_field_access() {
    use crate::ir::{CompareOp, Expr, Plan};
    let store = social();
    // Build a record from a matched node, carry it through WITH, read fields.
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name = 'alice' \
                 WITH {name: p.name, age: p.age} AS r RETURN r.name AS n, r.age AS a, \
                 r.missing AS m",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 1);
    assert!(crate::value::equals(&col(&out, 0, "n"), &s("alice")));
    assert_eq!(num(&col(&out, 0, "a")), 30.0);
    assert!(col(&out, 0, "m").is_null()); // absent field → NULL

    // A returned record has its keys sorted (canonical), whatever the literal
    // order; cross-checked against the hand-built Record plan.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Compare {
        op: CompareOp::Eq,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "name".into(),
        }),
        right: Box::new(Expr::Lit(Value::Str("alice".into()))),
    })
    .project(vec![(
        "r".into(),
        Expr::Record {
            fields: vec![
                ("b".into(), Expr::Lit(Value::Num(2.0))),
                ("a".into(), Expr::Lit(Value::Num(1.0))),
            ],
        },
    )]);
    let q = "MATCH (p:Person) WHERE p.name = 'alice' RETURN {b: 2, a: 1} AS r";
    assert_same(q, &hand, &store);
    let out2 = run(&super::parse(q).unwrap(), &store);
    match &col(&out2, 0, "r") {
        Value::Record(f) => {
            assert_eq!(f[0].0.as_ref(), "a"); // sorted
            assert_eq!(f[1].0.as_ref(), "b");
        }
        o => panic!("expected a Record, got {o:?}"),
    }
}

#[test]
fn field_access_on_a_record_literal() {
    use crate::ir::{Expr, Plan};
    let store = social();
    // `{lit}.field` and a chained `.outer.inner` on nested record literals.
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name = 'alice' RETURN \
                 {a: 1, b: 2}.b AS x, {outer: {inner: 7}}.outer.inner AS y, \
                 {a: 1}.missing AS m",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "x")), 2.0);
    assert_eq!(num(&col(&out, 0, "y")), 7.0);
    assert!(col(&out, 0, "m").is_null()); // absent field → NULL

    // Cross-check `{a: 1}.a` against the hand-built Field(Record) plan.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Compare {
        op: crate::ir::CompareOp::Eq,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "name".into(),
        }),
        right: Box::new(Expr::Lit(Value::Str("alice".into()))),
    })
    .project(vec![(
        "x".into(),
        Expr::Field {
            base: Box::new(Expr::Record {
                fields: vec![("a".into(), Expr::Lit(Value::Num(1.0)))],
            }),
            key: "a".into(),
        },
    )]);
    assert_same(
        "MATCH (p:Person) WHERE p.name = 'alice' RETURN {a: 1}.a AS x",
        &hand,
        &store,
    );
}

#[test]
fn nested_field_access_on_a_stored_record() {
    let mut store = social();
    // Store a record property, then read nested fields via `n.rec.field`.
    crate::exec::execute(
        &super::parse(
            "MATCH (p:Person) WHERE p.name = 'alice' \
                 SET p.meta = {city: 'NYC', zip: 10001}",
        )
        .unwrap(),
        &mut store,
    )
    .unwrap();
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name = 'alice' \
                 RETURN p.meta.city AS c, p.meta.zip AS z, p.meta.absent AS a",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 1);
    assert!(crate::value::equals(&col(&out, 0, "c"), &s("NYC")));
    assert_eq!(num(&col(&out, 0, "z")), 10001.0);
    assert!(col(&out, 0, "a").is_null()); // absent nested field → NULL
}

#[test]
fn stored_dates_round_trip_and_filter() {
    let mut store = social();
    // Store birthdates on two Persons, then find those born before 2000.
    for (who, born) in [("alice", "1990-05-01"), ("bob", "2005-03-03")] {
        let q = format!("MATCH (p:Person) WHERE p.name = '{who}' SET p.born = DATE '{born}'");
        crate::exec::execute(&super::parse(&q).unwrap(), &mut store).unwrap();
    }
    // alice(1990) qualifies; bob(2005) does not; carol has no `born` (NULL,
    // so the comparison is UNKNOWN and she is filtered out).
    assert_eq!(
        names(
            &store,
            "MATCH (p:Person) WHERE p.born < DATE '2000-01-01' RETURN p.name AS name"
        ),
        vec!["alice"]
    );
    // The stored date reads back as its ISO string.
    let out = run(
        &super::parse("MATCH (p:Person) WHERE p.name = 'alice' RETURN p.born AS born").unwrap(),
        &store,
    );
    match &col(&out, 0, "born") {
        Value::Temporal(t) => assert_eq!(t.format(), "1990-05-01"),
        o => panic!("expected Temporal, got {o:?}"),
    }
}

#[test]
fn cdc_observes_a_committed_insert() {
    use crate::store::Change;
    let mut store = Builder::default().build();
    crate::exec::execute(
        &super::parse("INSERT (:P {name: 'a'}), (:P {name: 'b'})").unwrap(),
        &mut store,
    )
    .unwrap();
    // The INSERT is txn-wrapped, so its two node adds surface as CDC changes.
    assert_eq!(
        store.last_commit_changes(),
        &[Change::NodeAdded(0), Change::NodeAdded(1)]
    );
}

#[test]
fn required_constraint_rejects_insert_without_the_key() {
    let mut store = Builder::default().build();
    store.create_required_constraint("User", "email").unwrap();
    // INSERT carrying the required key succeeds.
    crate::exec::execute(
        &super::parse("INSERT (:User {email: 'a@x'})").unwrap(),
        &mut store,
    )
    .unwrap();
    // INSERT missing it is rejected and rolled back (node count unchanged).
    let before = store.node_count();
    let err = crate::exec::execute(
        &super::parse("INSERT (:User {name: 'b'})").unwrap(),
        &mut store,
    )
    .unwrap_err();
    assert!(err.contains("E_REQUIRED"), "got: {err}");
    assert_eq!(store.node_count(), before);
}

/// A directed triangle a→b→c→a (ids 0,1,2) + an isolated node d (3).
fn triangle_store() -> Store {
    let mut b = Builder::default();
    let a = b.node(&["N"], &[]);
    let bb = b.node(&["N"], &[]);
    let c = b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.edge(a, bb, "R");
    b.edge(bb, c, "R");
    b.edge(c, a, "R");
    b.build()
}

#[test]
fn call_degree_procedure_yield_and_default() {
    use crate::ir::{Expr, Plan};
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    // Out-degrees: each triangle node 1, the isolated node 0.
    let want = vec![(0.0, 1.0), (1.0, 1.0), (2.0, 1.0), (3.0, 0.0)];
    assert_eq!(rows_of("CALL degree() YIELD node, degree"), want);
    // No YIELD → the default [node, <result>] columns.
    assert_eq!(rows_of("CALL degree()"), want);
    // YIELD renames the output columns.
    let out = run(
        &super::parse("CALL degree() YIELD node AS n, degree AS d").unwrap(),
        &store,
    );
    assert_eq!(out.names, vec!["n".to_string(), "d".to_string()]);

    // Parse→run matches the hand-built plan (CallProcedure under a Project).
    let hand = Plan::CallProcedure {
        name: "degree".into(),
        config: vec![],
    }
    .project(vec![
        ("node".into(), Expr::Slot(0)),
        ("degree".into(), Expr::Slot(1)),
    ]);
    assert_same("CALL degree()", &hand, &store);
}

#[test]
fn call_closeness_procedure_yields_centrality() {
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    // Directed OUT triangle: each member Σdist=3 → 1/3; the isolated node → 0.
    let want = vec![
        (0.0, 1.0 / 3.0),
        (1.0, 1.0 / 3.0),
        (2.0, 1.0 / 3.0),
        (3.0, 0.0),
    ];
    assert_eq!(rows_of("CALL closeness() YIELD node, centrality"), want);
    // Default columns (no YIELD) are [node, centrality].
    assert_eq!(rows_of("CALL closeness()"), want);
    let out = run(&super::parse("CALL closeness()").unwrap(), &store);
    assert_eq!(
        out.names,
        vec!["node".to_string(), "centrality".to_string()]
    );
}

#[test]
fn call_scc_procedure_yields_component_id() {
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, String)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), str_val(&r[1])))
            .collect()
    };
    // The directed triangle {0,1,2} is one SCC (rep 0 → ext id "0"); the isolated
    // node is {3} (rep 3 → ext id "3").
    let want = vec![
        (0.0, "0".to_string()),
        (1.0, "0".to_string()),
        (2.0, "0".to_string()),
        (3.0, "3".to_string()),
    ];
    assert_eq!(
        rows_of("CALL strongly_connected_components() YIELD node, componentId"),
        want
    );
    assert_eq!(rows_of("CALL strongly_connected_components()"), want);
    let out = run(
        &super::parse("CALL strongly_connected_components()").unwrap(),
        &store,
    );
    assert_eq!(
        out.names,
        vec!["node".to_string(), "componentId".to_string()]
    );
}

#[test]
fn call_on_cycle_procedure_yields_on_cycle_flag() {
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, bool)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| {
                let b = match &r[1] {
                    Value::Bool(b) => *b,
                    other => panic!("onCycle should be a Bool, got {other:?}"),
                };
                (node_id(&r[0]), b)
            })
            .collect()
    };
    // The triangle members are on a cycle (Bool true, matching the TS engine's `onCycle`
    // type); the isolated node is not (Bool false).
    let want = vec![(0.0, true), (1.0, true), (2.0, true), (3.0, false)];
    assert_eq!(rows_of("CALL on_cycle() YIELD node, onCycle"), want);
    assert_eq!(rows_of("CALL on_cycle()"), want);
    let out = run(&super::parse("CALL on_cycle()").unwrap(), &store);
    assert_eq!(out.names, vec!["node".to_string(), "onCycle".to_string()]);
}

#[test]
fn call_betweenness_procedure_yields_centrality() {
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    // Directed triangle: each member is the sole intermediary of one 2-hop path
    // → 1.0; the isolated node → 0.0.
    let want = vec![(0.0, 1.0), (1.0, 1.0), (2.0, 1.0), (3.0, 0.0)];
    assert_eq!(rows_of("CALL betweenness() YIELD node, centrality"), want);
    assert_eq!(rows_of("CALL betweenness()"), want);
    let out = run(&super::parse("CALL betweenness()").unwrap(), &store);
    assert_eq!(
        out.names,
        vec!["node".to_string(), "centrality".to_string()]
    );
}

#[test]
fn call_shortest_path_procedure_yields_distance() {
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    // OUT from source "0" on the triangle: hop distances 0,1,2 to the three
    // members; the isolated node is unreachable and absent.
    let want = vec![(0.0, 0.0), (1.0, 1.0), (2.0, 2.0)];
    assert_eq!(
        rows_of("CALL shortest_path({source: '0'}) YIELD node, distance"),
        want
    );
    assert_eq!(rows_of("CALL shortest_path({source: '0'})"), want);
    let out = run(
        &super::parse("CALL shortest_path({source: '0'})").unwrap(),
        &store,
    );
    assert_eq!(out.names, vec!["node".to_string(), "distance".to_string()]);
    // A `target` restricts the result to just that vertex's distance.
    assert_eq!(
        rows_of("CALL shortest_path({source: '0', target: '2'}) YIELD node, distance"),
        vec![(2.0, 2.0)]
    );
    // An unreachable target (the isolated node) yields nothing.
    assert!(rows_of("CALL shortest_path({source: '0', target: '3'})").is_empty());
}

#[test]
fn call_shortest_path_astar() {
    // 0→1 (w=10), 0→2 (1), 2→1 (1): A* 0→1 returns the exact shortest distance (2),
    // the same as Dijkstra, guided by the algorithm:'astar' backend.
    let mut bld = Builder::default();
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[]);
    let mut store = bld.build();
    let e0 = store.add_edge(0, 1, "R");
    store.set_edge_prop(e0, "w", Value::Num(10.0));
    let e1 = store.add_edge(0, 2, "R");
    store.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = store.add_edge(2, 1, "R");
    store.set_edge_prop(e2, "w", Value::Num(1.0));

    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    assert_eq!(
        rows_of(
            "CALL shortest_path({source:'0', target:'1', weightProperty:'w', \
                 algorithm:'astar'}) YIELD node, distance"
        ),
        vec![(1.0, 2.0)]
    );
}

#[test]
fn call_shortest_path_weighted() {
    // 0→1 (w=10), 0→2 (w=1), 2→1 (w=1): weighted 0→1 = 2 (light detour), while
    // unweighted 0→1 = 1 (direct edge).
    let mut bld = Builder::default();
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[]);
    let mut store = bld.build();
    let e0 = store.add_edge(0, 1, "R");
    store.set_edge_prop(e0, "w", Value::Num(10.0));
    let e1 = store.add_edge(0, 2, "R");
    store.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = store.add_edge(2, 1, "R");
    store.set_edge_prop(e2, "w", Value::Num(1.0));

    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    assert_eq!(
        rows_of("CALL shortest_path({source: '0', weightProperty: 'w'}) YIELD node, distance"),
        vec![(0.0, 0.0), (1.0, 2.0), (2.0, 1.0)]
    );
    // Same query without the weight → the hop distance to 1 is 1.
    assert_eq!(
        rows_of("CALL shortest_path({source: '0'})"),
        vec![(0.0, 0.0), (1.0, 1.0), (2.0, 1.0)]
    );
}

#[test]
fn call_closeness_weighted() {
    // 0→1 (w=10), 0→2 (1), 2→1 (1): weighted closeness of 0 is 1/3 (Dijkstra
    // sum 3), vs unweighted 1/2 (hop sum 2).
    let mut bld = Builder::default();
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[]);
    let mut store = bld.build();
    let e0 = store.add_edge(0, 1, "R");
    store.set_edge_prop(e0, "w", Value::Num(10.0));
    let e1 = store.add_edge(0, 2, "R");
    store.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = store.add_edge(2, 1, "R");
    store.set_edge_prop(e2, "w", Value::Num(1.0));

    let close0 = |q: &str| -> f64 { num(&run(&super::parse(q).unwrap(), &store).rows[0][1]) };
    assert!(
        (close0("CALL closeness({weightProperty: 'w'}) YIELD node, centrality") - 1.0 / 3.0).abs()
            < 1e-12
    );
    assert!((close0("CALL closeness()") - 1.0 / 2.0).abs() < 1e-12);
}

#[test]
fn call_betweenness_weighted() {
    // Diamond with a heavy 2→3 branch: weighted betweenness routes all 0→3
    // dependency through node 1 (1.0), where unweighted splits it 0.5/0.5.
    let mut bld = Builder::default();
    for _ in 0..4 {
        bld.node(&["N"], &[]);
    }
    let mut store = bld.build();
    let e0 = store.add_edge(0, 1, "R");
    store.set_edge_prop(e0, "w", Value::Num(1.0));
    let e1 = store.add_edge(0, 2, "R");
    store.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = store.add_edge(1, 3, "R");
    store.set_edge_prop(e2, "w", Value::Num(1.0));
    let e3 = store.add_edge(2, 3, "R");
    store.set_edge_prop(e3, "w", Value::Num(5.0));

    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    assert_eq!(
        rows_of("CALL betweenness({weightProperty: 'w'}) YIELD node, centrality"),
        vec![(0.0, 0.0), (1.0, 1.0), (2.0, 0.0), (3.0, 0.0)]
    );
    assert_eq!(
        rows_of("CALL betweenness()"),
        vec![(0.0, 0.0), (1.0, 0.5), (2.0, 0.5), (3.0, 0.0)]
    );
}

#[test]
fn call_neighbor_aggregate_weighted() {
    // 0→1 (w=1, h=[2]), 0→2 (w=3, h=[4]): weighted mean at 0 is 14/(1+3)=3.5.
    let mut bld = Builder::default();
    let f = |x: f64| Value::List(vec![Value::Num(x)]);
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[("h", f(2.0))]);
    bld.node(&["N"], &[("h", f(4.0))]);
    let mut store = bld.build();
    let e0 = store.add_edge(0, 1, "R");
    store.set_edge_prop(e0, "w", Value::Num(1.0));
    let e1 = store.add_edge(0, 2, "R");
    store.set_edge_prop(e1, "w", Value::Num(3.0));

    let out = run(
        &super::parse(
            "CALL neighbor_aggregate({feature: 'h', op: 'mean', direction: 'out', \
                 weightProperty: 'w'}) YIELD node, vector",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(format!("{:?}", out.rows[0][1]), "List([Num(3.5)])");
}

#[test]
fn call_neighbor_aggregate_gcn() {
    // 0→1, 0→2 (unweighted); h(1)=[2], h(2)=[4]. GCN sum at 0 folds each
    // contributor by 1/sqrt(deg_0·deg_nbr) = 1/sqrt(2).
    let mut bld = Builder::default();
    let f = |x: f64| Value::List(vec![Value::Num(x)]);
    bld.node(&["N"], &[]);
    bld.node(&["N"], &[("h", f(2.0))]);
    bld.node(&["N"], &[("h", f(4.0))]);
    let mut store = bld.build();
    store.add_edge(0, 1, "R");
    store.add_edge(0, 2, "R");

    let out = run(
        &super::parse(
            "CALL neighbor_aggregate({feature: 'h', op: 'sum', direction: 'out', \
                 norm: 'gcn'}) YIELD node, vector",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        format!("{:?}", out.rows[0][1]),
        "List([Num(4.242640687119285)])"
    );
}

#[test]
fn call_personalized_pagerank_yields_score() {
    let store = triangle_store();
    let rows_of = |q: &str| -> Vec<(f64, f64)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), num(&r[1])))
            .collect()
    };
    // Seeding node "0" via the sourceNodes list makes 0 the strict max and leaves
    // the unreachable isolated node at 0; the yield column is `score`.
    let seeded = rows_of("CALL personalized_pagerank({sourceNodes: ['0']}) YIELD node, score");
    assert_eq!(seeded.len(), 4);
    assert!(seeded[0].1 > seeded[1].1 && seeded[0].1 > seeded[2].1);
    assert_eq!(seeded[3], (3.0, 0.0));
    // Default columns are [node, score].
    let out = run(
        &super::parse("CALL personalized_pagerank({sourceNodes: ['0']})").unwrap(),
        &store,
    );
    assert_eq!(out.names, vec!["node".to_string(), "score".to_string()]);
}

#[test]
fn call_neighbor_aggregate_yields_vector() {
    // a(0)=[1,2], b(1)=[3,4]; a→b. OUT-sum at a folds b's vector; b has none.
    let mut bld = Builder::default();
    let vec = |xs: &[f64]| Value::List(xs.iter().map(|&x| Value::Num(x)).collect());
    let a = bld.node(&["N"], &[("h", vec(&[1.0, 2.0]))]);
    let b = bld.node(&["N"], &[("h", vec(&[3.0, 4.0]))]);
    bld.edge(a, b, "R");
    let store = bld.build();

    let out = run(
        &super::parse(
            "CALL neighbor_aggregate({feature: 'h', op: 'sum', direction: 'out'}) \
                 YIELD node, vector",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(out.names, vec!["node".to_string(), "vector".to_string()]);
    // Node a's aggregate is b's feature [3,4]; node b's is the zero vector.
    assert_eq!(out.rows.len(), 2);
    assert_eq!(
        format!("{:?}", out.rows[0][1]),
        "List([Num(3.0), Num(4.0)])"
    );
    assert_eq!(
        format!("{:?}", out.rows[1][1]),
        "List([Num(0.0), Num(0.0)])"
    );
}

#[test]
fn call_peer_pressure_yields_cluster() {
    // Sink 1→0, 2→0, 3→0: node 0 joins cluster 1 (tie to smallest ext id); the
    // sources keep their own cluster. The yield column is `cluster`.
    let mut bld = Builder::default();
    let a = bld.node(&["N"], &[]);
    let x = bld.node(&["N"], &[]);
    let y = bld.node(&["N"], &[]);
    let z = bld.node(&["N"], &[]);
    bld.edge(x, a, "R");
    bld.edge(y, a, "R");
    bld.edge(z, a, "R");
    let store = bld.build();

    let rows_of = |q: &str| -> Vec<(f64, String)> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| (node_id(&r[0]), str_val(&r[1])))
            .collect()
    };
    // Cluster is the rep node's ext id string: node 0 joins cluster "1", sources
    // keep their own ("1"/"2"/"3").
    let want = vec![
        (0.0, "1".to_string()),
        (1.0, "1".to_string()),
        (2.0, "2".to_string()),
        (3.0, "3".to_string()),
    ];
    assert_eq!(rows_of("CALL peer_pressure() YIELD node, cluster"), want);
    assert_eq!(rows_of("CALL peer_pressure()"), want);
    let out = run(&super::parse("CALL peer_pressure()").unwrap(), &store);
    assert_eq!(out.names, vec!["node".to_string(), "cluster".to_string()]);
}

#[test]
fn call_procedure_config_and_components() {
    let store = triangle_store();
    // degree with direction=both: each triangle node 2, isolated 0.
    let both: Vec<f64> = run(
        &super::parse("CALL degree({direction: 'both'}) YIELD degree").unwrap(),
        &store,
    )
    .rows
    .iter()
    .map(|r| num(&r[0]))
    .collect();
    assert_eq!(both, vec![2.0, 2.0, 2.0, 0.0]);
    // connected_components: triangle → component root ext id "0", isolated → "3".
    let comps: Vec<(f64, String)> = run(
        &super::parse("CALL connected_components() YIELD node, componentId").unwrap(),
        &store,
    )
    .rows
    .iter()
    .map(|r| (node_id(&r[0]), str_val(&r[1])))
    .collect();
    assert_eq!(
        comps,
        vec![
            (0.0, "0".to_string()),
            (1.0, "0".to_string()),
            (2.0, "0".to_string()),
            (3.0, "3".to_string()),
        ]
    );
}

#[test]
fn call_procedure_errors() {
    // Unknown procedure and unknown YIELD column are both parse errors.
    assert!(super::parse("CALL bogus()").is_err());
    assert!(super::parse("CALL degree() YIELD nope").is_err());
}

#[test]
fn where_filter_and_alias() {
    use crate::ir::{CompareOp, Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Compare {
        op: CompareOp::Gt,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "age".into(),
        }),
        right: Box::new(Expr::Lit(Value::Num(28.0))),
    })
    .project(vec![(
        "who".into(),
        Expr::Prop {
            slot: 0,
            key: "name".into(),
        },
    )]);
    assert_same(
        "MATCH (p:Person) WHERE p.age > 28 RETURN p.name AS who",
        &hand,
        &store,
    );
}

#[test]
fn one_hop_binds_both() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .project(vec![
        (
            "a".into(),
            Expr::Prop {
                slot: 0,
                key: "name".into(),
            },
        ),
        (
            "b".into(),
            Expr::Prop {
                slot: 1,
                key: "name".into(),
            },
        ),
    ]);
    assert_same(
        "MATCH (a:Person)-[:KNOWS]->(b) RETURN a.name AS a, b.name AS b",
        &hand,
        &store,
    );
}

#[test]
fn two_hops_and_where_conjunction() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    // (a)-[:KNOWS]->(b)-[:KNOWS]->(c) WHERE a.name='alice' AND c.age>=40
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .expand(1, Dir::Out, &["KNOWS".to_string()])
    .filter(Expr::And(
        Box::new(Expr::Compare {
            op: crate::ir::CompareOp::Eq,
            left: Box::new(Expr::Prop {
                slot: 0,
                key: "name".into(),
            }),
            right: Box::new(Expr::Lit(Value::Str("alice".into()))),
        }),
        Box::new(Expr::Compare {
            op: crate::ir::CompareOp::Ge,
            left: Box::new(Expr::Prop {
                slot: 2,
                key: "age".into(),
            }),
            right: Box::new(Expr::Lit(Value::Num(40.0))),
        }),
    ))
    .project(vec![(
        "c".into(),
        Expr::Prop {
            slot: 2,
            key: "name".into(),
        },
    )]);
    assert_same(
        "MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c) \
             WHERE a.name = 'alice' AND c.age >= 40 RETURN c.name AS c",
        &hand,
        &store,
    );
    // and the direct answer, hand-checked: alice->b->c with c.age>=40 is
    // alice->bob->carol and alice->carol->? carol KNOWS nobody, so only carol.
    let out = run(&super::parse("MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(c) WHERE a.name = 'alice' AND c.age >= 40 RETURN c.name AS c").unwrap(), &store);
    assert_eq!(out.rows.len(), 1);
}

#[test]
fn incoming_direction() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Compare {
        op: crate::ir::CompareOp::Eq,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "name".into(),
        }),
        right: Box::new(Expr::Lit(Value::Str("carol".into()))),
    })
    .expand(0, Dir::In, &["KNOWS".to_string()])
    .project(vec![(
        "who".into(),
        Expr::Prop {
            slot: 1,
            key: "name".into(),
        },
    )]);
    assert_same(
        "MATCH (c:Person)<-[:KNOWS]-(who) WHERE c.name = 'carol' RETURN who.name AS who",
        &hand,
        &store,
    );
}

#[test]
fn parse_errors_are_reported_not_panicked() {
    assert!(super::parse("MATCH (p:Person").is_err()); // unclosed
    assert!(super::parse("MATCH (p:Person) RETURN q.name").is_err()); // unknown var
    assert!(super::parse("RETURN 1").is_ok()); // bare RETURN is a valid statement
    assert!(super::parse("RETURN").is_err()); // …but RETURN needs at least one item
    assert!(super::parse("MATCH (p:Person) WHERE p.age > RETURN p.name").is_err());
}

// --- part 2: aggregation, DISTINCT, ORDER/SKIP/LIMIT ---

fn num(v: &Value) -> f64 {
    match v {
        Value::Num(x) => *x,
        other => panic!("expected number, got {other:?}"),
    }
}
// A node-id-valued procedure result (componentId / cluster / label) renders as the
// representative node's EXTERNAL id string (matching the TS engine), not a dense index.
fn str_val(v: &Value) -> String {
    match v {
        Value::Str(s) => s.to_string(),
        other => panic!("expected string, got {other:?}"),
    }
}
fn col(rows: &Rows, r: usize, name: &str) -> Value {
    let i = rows.names.iter().position(|n| n == name).expect("column");
    rows.rows[r][i].clone()
}

/// The numeric id of a NODE-element result map (`{id: "N", labels, properties}`),
/// which is how a node binding now renders (matching the TS engine).
fn node_id(v: &Value) -> f64 {
    match v {
        Value::Map(m) => m
            .iter()
            .find_map(|(k, val)| match (k, val) {
                (Value::Str(k), Value::Str(id)) if &**k == "id" => id.parse().ok(),
                _ => None,
            })
            .expect("node map carries a string id"),
        other => num(other),
    }
}

#[test]
fn scalar_count_star() {
    let store = social();
    let out = run(
        &super::parse("MATCH (p:Person) RETURN count(*) AS c").unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 1);
    assert_eq!(num(&col(&out, 0, "c")), 3.0);
}

#[test]
fn group_count_by_property() {
    let store = social();
    // group people by age bucket... simpler: count Persons by their own name
    // (each unique) is 1 each — instead group by a shared value. Use KNOWS
    // out-degree: (a)-[:KNOWS]->(b) grouped by a.name.
    let out = run(
        &super::parse("MATCH (a:Person)-[:KNOWS]->(b) RETURN a.name AS who, count(*) AS deg")
            .unwrap(),
        &store,
    );
    let mut got: Vec<(String, f64)> = out
        .rows
        .iter()
        .map(|r| match (&r[0], &r[1]) {
            (Value::Str(w), Value::Num(d)) => (w.to_string(), *d),
            _ => panic!("shape"),
        })
        .collect();
    got.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(got, vec![("alice".into(), 2.0), ("bob".into(), 1.0)]);
}

#[test]
fn sum_min_max_avg_match_hand_built() {
    use crate::ir::{Agg, AggFn, Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .aggregate(
        vec![],
        vec![
            Agg {
                func: AggFn::Sum,
                arg: Some(Expr::Prop {
                    slot: 0,
                    key: "age".into(),
                }),
                distinct: false,
                name: "s".into(),
                frac: None,
                null_on_empty: false,
                numeric_only: false,
                empty_no_row: false,
            },
            Agg {
                func: AggFn::Avg,
                arg: Some(Expr::Prop {
                    slot: 0,
                    key: "age".into(),
                }),
                distinct: false,
                name: "a".into(),
                frac: None,
                null_on_empty: false,
                numeric_only: false,
                empty_no_row: false,
            },
        ],
    );
    assert_same(
        "MATCH (p:Person) RETURN sum(p.age) AS s, avg(p.age) AS a",
        &hand,
        &store,
    );
}

#[test]
fn return_distinct() {
    let store = social();
    // distinct set of nodes reachable by KNOWS: {bob, carol}
    let out = run(
        &super::parse("MATCH (a:Person)-[:KNOWS]->(b) RETURN DISTINCT b.name AS who").unwrap(),
        &store,
    );
    let mut got: Vec<String> = out
        .rows
        .iter()
        .map(|r| match &r[0] {
            Value::Str(x) => x.to_string(),
            _ => panic!(),
        })
        .collect();
    got.sort();
    assert_eq!(got, vec!["bob", "carol"]);
}

#[test]
fn order_by_limit_top_k() {
    let store = social();
    // oldest two people by age desc: carol(40), alice(30)
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN p.name AS name, p.age AS age ORDER BY age DESC LIMIT 2",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 2);
    assert_eq!(num(&col(&out, 0, "age")), 40.0);
    assert_eq!(num(&col(&out, 1, "age")), 30.0);
}

#[test]
fn order_by_skip_limit_window() {
    let store = social();
    // ascending age: bob(25), alice(30), carol(40); skip 1 limit 1 -> alice
    let out = run(
        &super::parse(
            "MATCH (p:Person) RETURN p.name AS name, p.age AS age ORDER BY age ASC SKIP 1 LIMIT 1",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 1);
    assert_eq!(num(&col(&out, 0, "age")), 30.0);
}

#[test]
fn order_by_aggregate_alias() {
    let store = social();
    // out-degree desc: alice(2) then bob(1)
    let out = run(
            &super::parse(
                "MATCH (a:Person)-[:KNOWS]->(b) RETURN a.name AS who, count(*) AS deg ORDER BY deg DESC",
            )
            .unwrap(),
            &store,
        );
    assert_eq!(out.rows.len(), 2);
    assert_eq!(num(&col(&out, 0, "deg")), 2.0);
    assert_eq!(num(&col(&out, 1, "deg")), 1.0);
}

#[test]
fn order_by_unknown_column_errors() {
    assert!(super::parse("MATCH (p:Person) RETURN p.name AS name ORDER BY age").is_err());
}

// --- part 3: comma-join and variable-length ---

#[test]
fn comma_join_shared_variable() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    // (a)-[:KNOWS]->(b), (a)-[:WORKS_ON]->(c) sharing a. Only alice has both.
    let left = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()]);
    let right = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["WORKS_ON".to_string()]);
    let hand = Plan::join(left, right, vec![(0, 0)]).project(vec![
        (
            "a".into(),
            Expr::Prop {
                slot: 0,
                key: "name".into(),
            },
        ),
        (
            "b".into(),
            Expr::Prop {
                slot: 1,
                key: "name".into(),
            },
        ),
        (
            "c".into(),
            Expr::Prop {
                slot: 3,
                key: "name".into(),
            },
        ),
    ]);
    assert_same(
        "MATCH (a:Person)-[:KNOWS]->(b), (a:Person)-[:WORKS_ON]->(c) \
             RETURN a.name AS a, b.name AS b, c.name AS c",
        &hand,
        &store,
    );
    // hand-checked: alice KNOWS {bob,carol} x WORKS_ON {graphdb} = 2 rows.
    let out = run(
        &super::parse(
            "MATCH (a:Person)-[:KNOWS]->(b), (a:Person)-[:WORKS_ON]->(c) RETURN c.name AS c",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 2);
}

#[test]
fn var_length_range() {
    use crate::ir::{Dir, Expr, PathMode, Plan};
    let store = social();
    // (a)-[:KNOWS]->{1,2}(b) from alice: b(len1)={bob,carol}, then len2 from
    // those: bob->carol. Trail. Cross-check vs hand-built VarLength.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Compare {
        op: crate::ir::CompareOp::Eq,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "name".into(),
        }),
        right: Box::new(Expr::Lit(Value::Str("alice".into()))),
    })
    .var_length(0, Dir::Out, &["KNOWS".to_string()], 1, 2, PathMode::Trail)
    .project(vec![(
        "b".into(),
        Expr::Prop {
            slot: 1,
            key: "name".into(),
        },
    )]);
    assert_same(
        "MATCH (a:Person)-[:KNOWS]->{1,2}(b) WHERE a.name = 'alice' RETURN b.name AS b",
        &hand,
        &store,
    );
}

#[test]
fn var_length_exact_and_open() {
    let store = social();
    // exact {2}: alice's 2-hop KNOWS endpoints = {carol} (alice->bob->carol).
    let out = run(
        &super::parse(
            "MATCH (a:Person)-[:KNOWS]->{2}(b) WHERE a.name = 'alice' RETURN b.name AS b",
        )
        .unwrap(),
        &store,
    );
    let mut got: Vec<String> = out
        .rows
        .iter()
        .map(|r| match &r[0] {
            Value::Str(x) => x.to_string(),
            _ => panic!(),
        })
        .collect();
    got.sort();
    assert_eq!(got, vec!["carol"]);

    // open {1,} is accepted (capped) and reaches everyone reachable.
    assert!(super::parse(
        "MATCH (a:Person)-[:KNOWS]->{1,}(b) WHERE a.name = 'alice' RETURN b.name AS b"
    )
    .is_ok());
}

#[test]
fn bad_quantifier_errors() {
    assert!(super::parse("MATCH (a:Person)-[:KNOWS]->{3,1}(b) RETURN a.name AS a").is_err());
}

/// The algebraic degree-product count for a bounded OUT var-length must equal the
/// DFS enumeration — on a graph large enough that the formula path FIRES, and
/// with a self-loop that exercises the reused-edge trail correction.
/// The 3-hop edge-product `count(*)` must equal the DFS enumeration — on a graph
/// with a cycle and a self-loop, since a FIXED chain is a WALK (edges may repeat,
/// no trail correction).
#[test]
fn three_hop_product_count_matches_enumeration() {
    use crate::store::Builder;
    let mut b = Builder::default();
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[]); // a=0, b=1, c=2
    b.edge(0, 1, "R");
    b.edge(1, 2, "R");
    b.edge(2, 0, "R"); // 3-cycle
    b.edge(0, 0, "R"); // self-loop
    let st = b.build();
    let q = "MATCH (a:N)-[:R]->()-[:R]->()-[:R]->(d)";
    let count = match &run(
        &super::parse(&format!("{q} RETURN count(*) AS c")).unwrap(),
        &st,
    )
    .rows[0][0]
    {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    let enumerated = run(&super::parse(&format!("{q} RETURN d.z AS d")).unwrap(), &st)
        .rows
        .len();
    assert_eq!(count, enumerated, "product count != enumerated walks");
}

/// Item 298's native half. `try_3hop_product_count` stopped at three hops and FOUR and up fell
/// through to enumerate-and-tally, whose cost is the PATH COUNT: 2223.64ms for an eleven-hop
/// count that `try_nhop_sweep_count` answers in 0.03ms.
///
/// EVERY TEST HERE COMPARES THE SWEEP AGAINST THE ENUMERATION, exactly as
/// `three_hop_product_count_matches_enumeration` does one hop earlier, and for the same reason: a
/// sweep that mis-attributes a way count returns a plausible number, so the only assertion worth
/// making is against the other route. Adding a clause `WHERE` breaks the peel (the base is no
/// longer a bare `Scan`), and projecting a column instead of counting enumerates — so both routes
/// are reachable from one query shape.
///
/// The fixture is IRREGULAR on purpose. A uniform-degree graph hides a mis-weighted sweep, because
/// every wrong attribution lands on a bucket of the same size — the lesson item 290's mutation
/// run recorded when R1, R4 and R5 would have survived a regular fixture.
#[cfg(test)]
fn sweep_fixture() -> crate::store::Store {
    use crate::store::Builder;
    let mut b = Builder::default();
    // 12 nodes, two labels unevenly spread. Each carries `k` (0..3, a gate's selector) and `m`
    // (its own index, for a range gate). `k` is mod FOUR while the `:A` label is mod three, so a
    // label gate and a `{k: 0}` gate select DIFFERENT nodes and cannot be confused for each other.
    for i in 0..12 {
        let mut props = vec![
            ("k", Value::Num(f64::from(i % 4))),
            ("m", Value::Num(f64::from(i))),
        ];
        // `s` is on EVEN nodes only, so a PRESENCE gate is not vacuous: every node carries `k`
        // and `m`, and `n.m IS NOT NULL` would admit all twelve and test nothing.
        if i % 2 == 0 {
            props.push(("s", Value::Num(1.0)));
        }
        if i % 3 == 0 {
            b.node(&["N", "A"], &props);
        } else {
            b.node(&["N"], &props);
        }
    }
    // Degrees 1..4 varying with i, over two edge types, plus a self-loop and a back edge so the
    // chain is a WALK with repeated nodes and edges.
    for i in 0u32..12 {
        for d in 0u32..=(i % 4) {
            b.edge(
                i,
                (i * 5 + d * 7 + 1) % 12,
                if d % 2 == 0 { "R" } else { "S" },
            );
        }
    }
    b.edge(0, 0, "R");
    b.edge(11, 0, "R");
    b.build()
}

#[cfg(test)]
fn count_and_enumerated(st: &crate::store::Store, pattern: &str, last: &str) -> (usize, usize) {
    let count = match &run(
        &super::parse(&format!("MATCH {pattern} RETURN count(*) AS c")).unwrap(),
        st,
    )
    .rows[0][0]
    {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    let enumerated = run(
        &super::parse(&format!("MATCH {pattern} RETURN {last}.z AS d")).unwrap(),
        st,
    )
    .rows
    .len();
    (count, enumerated)
}

/// The depth sweep: four through eight hops, each against its own enumeration. Eight hops over
/// this fixture is well under a million walks, so the enumeration is still a usable oracle.
#[test]
fn n_hop_sweep_count_matches_enumeration_at_every_depth() {
    let st = sweep_fixture();
    for hops in 4..=8 {
        let mut pattern = String::from("(a:N)");
        for _ in 0..hops - 1 {
            pattern.push_str("-[:R]->()");
        }
        pattern.push_str("-[:R]->(d)");
        let (count, enumerated) = count_and_enumerated(&st, &pattern, "d");
        assert_eq!(count, enumerated, "sweep != enumeration at {hops} hops");
        assert!(count > 0, "fixture produced no {hops}-hop walks");
    }
}

/// Per-hop edge types are INDEPENDENT, so a sweep that reused one hop's wanted set for the next
/// would still return a plausible number. Four spellings, each against its enumeration.
#[test]
fn n_hop_sweep_count_honours_a_per_hop_edge_type() {
    let st = sweep_fixture();
    for types in [
        ["R", "R", "R", "S"],
        ["S", "R", "R", "R"],
        ["R", "S", "R", "S"],
        ["S", "S", "S", "S"],
    ] {
        let pattern = format!(
            "(a:N)-[:{}]->()-[:{}]->()-[:{}]->()-[:{}]->(d)",
            types[0], types[1], types[2], types[3]
        );
        let (count, enumerated) = count_and_enumerated(&st, &pattern, "d");
        assert_eq!(count, enumerated, "sweep != enumeration for {types:?}");
    }
}

/// An UNTYPED hop spans every type, which is the `want_etypes` empty-wants route.
#[test]
fn n_hop_sweep_count_handles_an_untyped_hop() {
    let st = sweep_fixture();
    let (count, enumerated) = count_and_enumerated(&st, "(a:N)->()->()->()->(d)", "d");
    assert_eq!(count, enumerated);
    assert!(count > 0);
}

/// An unknown edge type on ANY hop means no walks at all — including the LAST hop, which the
/// sweep answers as a degree sum rather than a pass, so it is a separate code path.
#[test]
fn an_unknown_edge_type_on_any_hop_counts_zero() {
    let st = sweep_fixture();
    for at in 0..5 {
        let pattern = (0..5)
            .map(|i| if i == at { "-[:NOPE]->()" } else { "-[:R]->()" })
            .fold(String::from("(a:N)"), |mut acc, seg| {
                acc.push_str(seg);
                acc
            });
        let count = match &run(
            &super::parse(&format!("MATCH {pattern} RETURN count(*) AS c")).unwrap(),
            &st,
        )
        .rows[0][0]
        {
            Value::Num(x) => *x as usize,
            other => panic!("not a count: {other:?}"),
        };
        assert_eq!(count, 0, "unknown type at hop {at} did not count zero");
    }
}

/// The BASE label narrows which nodes seed the sweep. `:A` is 4 of the 12 nodes, so a sweep that
/// seeded every node would return a strictly larger number.
#[test]
fn the_base_label_narrows_the_seed() {
    let st = sweep_fixture();
    let (narrow, narrow_enum) =
        count_and_enumerated(&st, "(a:A)-[:R]->()-[:R]->()-[:R]->()-[:R]->(d)", "d");
    let (wide, _) = count_and_enumerated(&st, "(a:N)-[:R]->()-[:R]->()-[:R]->()-[:R]->(d)", "d");
    assert_eq!(narrow, narrow_enum, "labelled sweep != enumeration");
    assert!(narrow < wide, "the label did not narrow the seed");
    assert!(narrow > 0);
}

/// An UNLABELLED base seeds every LIVE node, which is the `is_alive` branch — and a deleted node
/// must neither seed the sweep nor be reached by it.
#[test]
fn a_deleted_node_neither_seeds_nor_is_reached() {
    let mut st = sweep_fixture();
    st.delete_node(4);
    let (count, enumerated) =
        count_and_enumerated(&st, "(a)-[:R]->()-[:R]->()-[:R]->()-[:R]->(d)", "d");
    assert_eq!(count, enumerated, "sweep != enumeration after a delete");
    assert!(count > 0);
}

/// Item 302. EACH HOP CARRIES ITS OWN DIRECTION. The first sweep was OUT-only and recorded mixed
/// directions as open; measuring first showed the obvious case needed nothing — a fully REVERSED
/// chain is normalized to a forward one by the optimizer's `orient` rewrite. What needed the work
/// is ALTERNATING arrows, where there is no single orientation to flip to: native grew ~5x a hop
/// there (0.06 / 0.20 / 0.71 / 4.13ms at 4-7 hops, i.e. an enumeration) while the pure-TS sweep
/// stayed flat and was 10x faster. Now 0.02-0.03ms at every depth, 137.7x at seven hops.
///
/// Against the enumeration as always, and across every direction PATTERN rather than just one —
/// a sweep that read the wrong index on, say, only even hops would pass a single alternating
/// shape and fail a different one.
#[test]
fn a_mixed_direction_sweep_matches_enumeration_at_every_depth() {
    let st = sweep_fixture();
    for hops in 4..=7 {
        for (name, flip) in [
            ("alternating from out", 0usize),
            ("alternating from in", 1usize),
        ] {
            let mut pattern = String::from("(a:N)");
            for h in 0..hops {
                if (h + flip) % 2 == 0 {
                    pattern.push_str("-[:R]->");
                } else {
                    pattern.push_str("<-[:R]-");
                }
                if h + 1 == hops {
                    pattern.push_str("(d)");
                } else {
                    pattern.push_str("()");
                }
            }
            let (count, enumerated) = count_and_enumerated(&st, &pattern, "d");
            assert_eq!(
                count, enumerated,
                "sweep != enumeration, {name} at {hops} hops"
            );
        }
    }
}

/// Every hop REVERSED. The optimizer normalizes this to a forward chain, so the peel sees `Out`
/// hops — but that is the optimizer's doing and not this function's, and if that rewrite ever
/// stops firing the peel now handles the shape directly. Both routes must agree with the
/// enumeration either way.
#[test]
fn a_fully_reversed_sweep_matches_enumeration() {
    let st = sweep_fixture();
    for hops in 4..=7 {
        let mut pattern = String::from("(d)");
        for h in 0..hops {
            pattern.push_str("<-[:R]-");
            pattern.push_str(if h + 1 == hops { "(a:N)" } else { "()" });
        }
        let (count, enumerated) = count_and_enumerated(&st, &pattern, "d");
        assert_eq!(
            count, enumerated,
            "reversed sweep != enumeration at {hops} hops"
        );
        assert!(count > 0, "fixture produced no reversed {hops}-hop walks");
    }
}

/// Per-hop edge TYPES and per-hop DIRECTIONS are independent, so they are varied together. A
/// sweep that paired hop i's type with hop j's index would pass each one separately.
#[test]
fn a_mixed_direction_sweep_honours_per_hop_edge_types() {
    let st = sweep_fixture();
    for types in [
        ["R", "S", "R", "S"],
        ["S", "R", "S", "R"],
        ["R", "R", "S", "S"],
    ] {
        for flip in [0usize, 1] {
            let mut pattern = String::from("(a:N)");
            for (h, t) in types.iter().enumerate() {
                if (h + flip) % 2 == 0 {
                    pattern.push_str(&format!("-[:{t}]->"));
                } else {
                    pattern.push_str(&format!("<-[:{t}]-"));
                }
                pattern.push_str(if h + 1 == types.len() { "(d)" } else { "()" });
            }
            let (count, enumerated) = count_and_enumerated(&st, &pattern, "d");
            assert_eq!(
                count, enumerated,
                "sweep != enumeration for {types:?} flip={flip}"
            );
        }
    }
}

/// An UNDIRECTED hop is neither index on its own, so the peel refuses the whole chain — and the
/// general path must still answer it.
#[test]
fn an_undirected_hop_declines_the_whole_sweep() {
    let st = sweep_fixture();
    for at in 0..5 {
        let mut pattern = String::from("(a:N)");
        for h in 0..5 {
            pattern.push_str(if h == at { "-[:R]-" } else { "-[:R]->" });
            pattern.push_str(if h == 4 { "(d)" } else { "()" });
        }
        let (count, enumerated) = count_and_enumerated(&st, &pattern, "d");
        assert_eq!(count, enumerated, "undirected hop {at} != enumeration");
    }
}

/// What the sweep must DECLINE, each still answering correctly through the general path. The gate
/// is `peel_gated_chain`, and every one of these fails it for its own reason.
#[test]
fn the_sweep_declines_what_it_cannot_express() {
    let st = sweep_fixture();
    let count = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    let chain4 = "(a:N)-[:R]->()-[:R]->()-[:R]->()-[:R]->(d)";
    let plain = count(&format!("MATCH {chain4} RETURN count(*) AS c"));

    // `count(x.k)` skips nulls and `count(DISTINCT …)` needs the values; neither is a tally.
    let nulls = count(&format!("MATCH {chain4} RETURN count(d.z) AS c"));
    assert_eq!(nulls, 0, "every `z` is absent, so count(d.z) is 0");
    assert!(plain > 0, "but count(*) counts the walks");

    // A REVERSED hop is not an OUT chain. It must still answer, via enumeration.
    let reversed = count("MATCH (a:N)-[:R]->()-[:R]->()<-[:R]-()-[:R]->(d) RETURN count(*) AS c");
    let reversed_enum = run(
        &super::parse("MATCH (a:N)-[:R]->()-[:R]->()<-[:R]-()-[:R]->(d) RETURN d.z AS d").unwrap(),
        &st,
    )
    .rows
    .len();
    assert_eq!(reversed, reversed_enum, "reversed chain != enumeration");

    // A BOUND EDGE makes the hop append two slots, so the peel refuses it (`bind_edge: false`).
    let bound = count("MATCH (a:N)-[r:R]->()-[:R]->()-[:R]->()-[:R]->(d) RETURN count(*) AS c");
    assert_eq!(bound, plain, "binding an edge changed the walk count");

    // `IS NULL` is not a gate the sweep can express (null is a stored present value here, so it
    // is not `has_prop`), so this clause WHERE declines where a `{k: v}` or a range would now be
    // carried (item 304). Asserted rather than assumed, because it is a route the rest of this
    // file's oracle relies on.
    let filtered = count(&format!(
        "MATCH {chain4} WHERE a.z IS NULL RETURN count(*) AS c"
    ));
    assert_eq!(filtered, plain, "an always-true filter changed the count");
}

#[test]
fn edge_filtered_count_matches_enumeration() {
    use crate::store::Builder;
    use crate::value::Value;
    // A small graph with a numeric edge property `w`; the streaming edge-filtered
    // count must equal the enumerated matching-row count for each predicate.
    let mut b = Builder::default();
    for _ in 0..200 {
        b.node(&["P"], &[]);
    }
    for i in 0u32..200 {
        for d in 0u32..3 {
            b.edge(i, (i * 7 + d * 13 + 1) % 200, "R");
        }
    }
    let mut st = b.build();
    for eid in st.all_edges() {
        st.set_edge_prop(eid, "w", Value::Num(f64::from(eid % 10)));
    }
    let count = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    for wc in ["r.w > 5", "r.w >= 2 AND r.w < 5", "r.w = 3", "3 > r.w"] {
        let c = count(&format!(
            "MATCH (a:P)-[r:R]->(b) WHERE {wc} RETURN count(*) AS c"
        ));
        let rows = run(
            &super::parse(&format!(
                "MATCH (a:P)-[r:R]->(b) WHERE {wc} RETURN r.w AS w"
            ))
            .unwrap(),
            &st,
        )
        .rows
        .len();
        assert_eq!(c, rows, "edge-filtered count != enumerated for `{wc}`");
    }
}

#[test]
fn streaming_num_filtered_count_matches_enumeration() {
    use crate::store::Builder;
    // Includes a NULL age (every 11th) and a NaN age (every 13th) so the count's
    // NULL-gating and NaN-drops-from-ordering rules are exercised; the streaming
    // count must equal the enumerated survivor count for each predicate spelling.
    let mut b = Builder::default();
    for i in 0..3000u32 {
        let mut props = vec![("name", Value::Str(format!("n{i}").into()))];
        let age = if i % 13 == 0 {
            Some(f64::NAN)
        } else if i % 11 == 0 {
            None
        } else {
            Some(f64::from(i % 100))
        };
        if let Some(a) = age {
            props.push(("age", Value::Num(a)));
        }
        b.node(&["P"], &props);
    }
    let st = b.build();
    let cnt = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    // Each: count(*) (streaming) == the enumerated row count (RETURN name).
    for wc in [
        "p.age > 50",
        "50 < p.age", // flipped operands, same predicate
        "p.age >= 10 AND p.age < 20",
        "p.age <= 10 AND p.age >= 5",
        "p.age = 42",
        "p.age <> 42",
    ] {
        let c = cnt(&format!("MATCH (p:P) WHERE {wc} RETURN count(*) AS c"));
        let rows = run(
            &super::parse(&format!("MATCH (p:P) WHERE {wc} RETURN p.name AS n")).unwrap(),
            &st,
        )
        .rows
        .len();
        assert_eq!(c, rows, "streaming count != enumerated for `{wc}`");
    }
}

#[test]
fn string_concat_operator() {
    use crate::store::Builder;
    let mut b = Builder::default();
    b.node(
        &["P"],
        &[("name", Value::Str("ab".into())), ("age", Value::Num(7.0))],
    );
    let st = b.build();
    let one = |q: &str| -> Value { run(&super::parse(q).unwrap(), &st).rows[0][0].clone() };
    // string || string, chain, null propagation, list concat.
    assert!(
        matches!(one("MATCH (p:P) RETURN p.name || '!' AS x"), Value::Str(ref s) if &**s == "ab!")
    );
    assert!(
        matches!(one("MATCH (p:P) RETURN 'a' || 'b' || 'c' AS x"), Value::Str(ref s) if &**s == "abc")
    );
    // `||` no longer JS-coerces a numeric operand — mixing a string with a number is a
    // type error (use to_string()), never "ab-7".
    assert!(crate::exec::try_run(
        &super::parse("MATCH (p:P) RETURN p.name || '-' || p.age AS x").unwrap(),
        &st
    )
    .unwrap_err()
    .contains("E_INVALID_VALUE"));
    assert!(matches!(
        one("MATCH (p:P) RETURN p.missing || 'x' AS x"),
        Value::Null
    ));
    assert!(matches!(
        one("MATCH (p:P) RETURN 'x' || p.missing AS x"),
        Value::Null
    ));
    assert!(
        matches!(one("MATCH (p:P) RETURN [1, 2] || [3] AS x"), Value::List(ref v) if v.len() == 3)
    );
    // Precedence: `||` binds looser than `+`. Strict typing means `(1+2) || 3`
    // (num||num) can no longer COERCE to "33" — but the PARSE still groups `+` under
    // `||`, which is what precedence is about. Assert the structure, not a coerced
    // value: the projected expr is a `concat` whose FIRST operand is the `1 + 2` add.
    let plan = super::parse("MATCH (p:P) RETURN 1 + 2 || 3 AS x").unwrap();
    let crate::ir::Plan::Project { items, .. } = &plan else {
        panic!("expected a Project: {plan:?}")
    };
    let crate::ir::Expr::Call { name, args } = &items[0].1 else {
        panic!("expected a concat call: {plan:?}")
    };
    assert_eq!(name, "concat");
    assert!(
        matches!(&args[0], crate::ir::Expr::Arith { .. }),
        "`+` must bind tighter than `||`: {plan:?}"
    );
    // A lone `|` is not an operator.
    assert!(super::parse("MATCH (p:P) RETURN p.age | 1 AS x").is_err());
}

#[test]
fn low_card_num_distinct_matches_hashing() {
    use crate::store::Builder;
    use std::collections::BTreeSet;
    // Columns exercising: low-card ints (age), a NULL every 5th (age absent),
    // high-card ints past the trivial range (uniq), and non-integers (frac, must
    // fall back to hashing). The bitset path must agree with the hashing path on
    // BOTH count(DISTINCT) and the DISTINCT value SET.
    let mut b = Builder::default();
    for i in 0..2000u32 {
        let mut props = vec![
            ("uniq", Value::Num(f64::from(i))),
            ("frac", Value::Num(f64::from(i % 9) + 0.25)),
        ];
        // age covers every value 0..49; the NULL condition (i%7) is independent of
        // the value so the present ages are still the full {0..49}.
        if i % 7 != 0 {
            props.push(("age", Value::Num(f64::from(i % 50))));
        }
        b.node(&["N"], &props);
    }
    let st = b.build();
    let count = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    let set = |q: &str| -> BTreeSet<String> {
        run(&super::parse(q).unwrap(), &st)
            .rows
            .iter()
            .map(|r| format!("{:?}", r[0]))
            .collect()
    };
    // count(DISTINCT k) == the size of the DISTINCT value set, for every column.
    for k in ["age", "uniq", "frac"] {
        let c = count(&format!("MATCH (n:N) RETURN count(DISTINCT n.{k}) AS c"));
        let s = set(&format!("MATCH (n:N) RETURN DISTINCT n.{k} AS v"));
        // The DISTINCT set includes a NULL for `age` (absent every 5th node), which
        // count(DISTINCT) excludes — so the set is one larger exactly there.
        let extra = usize::from(k == "age");
        assert_eq!(c + extra, s.len(), "count vs set mismatch for {k}");
    }
    // Concrete expected values: age = {0..49} plus NULL.
    let age = set("MATCH (n:N) RETURN DISTINCT n.age AS v");
    assert_eq!(age.len(), 51);
    assert!(age.contains("Null"));
    assert_eq!(count("MATCH (n:N) RETURN count(DISTINCT n.age) AS c"), 50);
}

#[test]
fn varlen_degree_formula_matches_enumeration() {
    use crate::store::Builder;
    // 1000 nodes, degree 4 → est_paths (1000·4²=16k) > 2·(V+E) (~10k), so the
    // formula fires for {1,2}/{2,2}; a self-loop on node 0 tests the correction.
    let mut b = Builder::default();
    for _ in 0..1000 {
        b.node(&["N"], &[]);
    }
    for i in 0u32..1000 {
        for d in 0u32..4 {
            b.edge(i, (i * 7 + d * 13 + 1) % 1000, "R");
        }
    }
    b.edge(0, 0, "R"); // self-loop → reused-edge trail exclusion
    let st = b.build();
    let count = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    // The count(*) (formula) must equal the enumerated row count (RETURN b).
    for (lo, hi) in [(1u32, 1u32), (1, 2), (2, 2)] {
        let formula = count(&format!(
            "MATCH (a:N)-[:R]->{{{lo},{hi}}}(b) RETURN count(*) AS c"
        ));
        let enumerated = run(
            &super::parse(&format!(
                "MATCH (a:N)-[:R]->{{{lo},{hi}}}(b) RETURN b.z AS b"
            ))
            .unwrap(),
            &st,
        )
        .rows
        .len();
        assert_eq!(formula, enumerated, "mismatch for {{{lo},{hi}}}");
    }
}

#[test]
fn varlen_distinct_count_bfs_matches_enumeration() {
    use crate::store::Builder;
    use std::collections::HashSet;
    // A graph with cycles and a self-loop, so shortest-distance reachability and
    // the walk-enumerated endpoint SET are non-trivially exercised.
    let mut b = Builder::default();
    for i in 0..300 {
        b.node(&["N"], &[("k", Value::Num(f64::from(i)))]); // unique per-node key
    }
    for i in 0u32..300 {
        for d in 0u32..3 {
            b.edge(i, (i * 7 + d * 11 + 1) % 300, "R");
        }
    }
    b.edge(0, 0, "R"); // self-loop
    let st = b.build();
    let count = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    // min≤1 fires the cumulative shortest-distance BFS; min≥2 fires the per-level
    // set-expansion (N^h(src), not the distance-h set — a walk may revisit). Both
    // regimes must equal the DISTINCT set of endpoints the enumerating path emits.
    // IN and BOTH exercise reverse hops; the self-loop stresses revisits.
    for (lo, hi) in [
        (0u32, 2u32),
        (1, 1),
        (1, 3),
        (1, 4),
        (2, 2),
        (2, 3),
        (3, 3),
        (2, 4),
    ] {
        for dir in ["->", "<-", "-"] {
            let (l, r) = match dir {
                "->" => ("-[:R]", "->"),
                "<-" => ("<-[:R]", "-"),
                _ => ("-[:R]", "-"),
            };
            let pat = format!("(a:N){l}{r}{{{lo},{hi}}}(b)");
            let fast = count(&format!("MATCH {pat} RETURN count(DISTINCT b) AS c"));
            let rows = run(
                &super::parse(&format!("MATCH {pat} RETURN b.k AS b")).unwrap(),
                &st,
            )
            .rows;
            let enumerated: HashSet<String> = rows.iter().map(|r| format!("{:?}", r[0])).collect();
            assert_eq!(
                fast,
                enumerated.len(),
                "BFS distinct != enumerated distinct for {pat}"
            );
        }
    }
}

/// Cardinality-driven anchor flip: a selective indexed `=` on the traversal
/// TARGET seeds the target and walks reverse edges instead of scanning every
/// source. The result multiset must equal the forward walk — INCLUDING excluding
/// a non-source-label node reached in reverse (`bot` is not a `Person`).
#[test]
fn anchor_flip_matches_forward_and_respects_source_label() {
    use crate::store::{Builder, Store};
    let mut b = Builder::default();
    // ids 0..3 in insertion order.
    b.node(&["Person"], &[("name", Value::Str("p1".into()))]); // 0
    b.node(&["Person"], &[("name", Value::Str("p2".into()))]); // 1
    b.node(&["Bot"], &[("name", Value::Str("bot".into()))]); // 2 (not Person)
    b.node(&["Person"], &[("name", Value::Str("target".into()))]); // 3
    b.edge(0, 3, "R");
    b.edge(1, 3, "R");
    b.edge(2, 3, "R"); // bot -> target
    let mut st = b.build();
    let q = "MATCH (a:Person)-[:R]->(b) WHERE b.name = 'target' RETURN a.name AS a";
    let names = |st: &Store| {
        let mut v: Vec<String> = run(&super::parse(q).unwrap(), st)
            .rows
            .iter()
            .map(|r| match &r[0] {
                Value::Str(s) => s.to_string(),
                o => format!("{o:?}"),
            })
            .collect();
        v.sort();
        v
    };
    // Forward (no index): only the two Person sources reach the target.
    let forward = names(&st);
    assert_eq!(forward, vec!["p1".to_string(), "p2".to_string()]);
    // With an index on `name` the anchor flips (target count 1 < Person count 3);
    // it must give the SAME set — `bot`, reached walking reverse, is excluded.
    st.create_index("name");
    assert_eq!(names(&st), forward);
}

/// A write immediately followed by a traversal must NOT cost more as the graph
/// grows — the shape that repacked the read-side adjacency snapshot on every write
/// in the old engine (the mistake this guards against). Ported from the now-removed
/// lenke-core's `interleaved_write_and_traverse_is_independent_of_graph_size`: run the
/// write+traverse cycle at 2k and 32k vertices and assert the cost scales
/// sub-linearly (16x more vertices, `< 6x` time). If a read after a write rebuilds
/// the whole adjacency instead of reading the delta, the ratio tracks graph size.
///
/// Timing-based, so MIN over reps (a single ~1ms sample against a 6x bound is below
/// this repo's noise floor); the minimum is the closest thing to an
/// interference-free run. `#[ignore]`d because it flakes under the CPU contention of
/// the full parallel `cargo test` run (as the now-removed lenke-core's own copy notes: "failed 2 of 8 with
/// the box loaded") — a scaling assertion needs an isolated harness. Run it alone:
///   cargo test -p lenke-engine --release --lib \
///     interleaved_write_and_traverse_is_independent_of_graph_size -- --ignored --exact
#[test]
#[ignore = "timing/scaling guard — run isolated in release (see doc comment)"]
fn interleaved_write_and_traverse_is_independent_of_graph_size() {
    use crate::exec::execute;
    use std::time::Instant;

    const REPS: usize = 9;

    // Mirror real usage (the FFI's `lnk_query`): optimize the plan against the store
    // so index seeds are chosen, THEN execute. A raw `execute(parse(q))` skips the
    // optimizer and scans — which would scale with graph size for reasons unrelated
    // to the write-side snapshot this test guards.
    let q = |st: &mut Store, s: &str| {
        let plan = crate::opt::optimize_indexed(super::parse(s).unwrap(), st);
        execute(&plan, st).unwrap();
    };
    let mut st = Builder::default().build();
    st.create_index("id");
    q(&mut st, "INSERT (:Dept {id: 'D0'})");

    let grow_to = |st: &mut Store, upto: usize, from: usize| {
        for i in from..upto {
            q(st, &format!("INSERT (:Emp {{id: 'e{i}'}})"));
            q(
                    st,
                    &format!(
                        "MATCH (s:Emp {{id: 'e{i}'}}), (t:Dept {{id: 'D0'}}) INSERT (s)-[:IN_DEPT]->(t)"
                    ),
                );
        }
    };

    // One property write, then one traversal off the SAME anchor — the shape that
    // repacked. The write is a property SET (does not touch adjacency), so a correct
    // engine reads the unchanged adjacency; a broken one rebuilds it per cycle.
    let travq = "MATCH (s:Emp {id: 'e0'})-[r:IN_DEPT]->(t) RETURN t.id AS x";
    let cycle = |st: &mut Store, i: usize| {
        q(st, &format!("MATCH (s:Emp {{id: 'e0'}}) SET s.w = {i}"));
        let plan = crate::opt::optimize_indexed(super::parse(travq).unwrap(), st);
        let _ = run(&plan, st);
    };

    let time = |st: &mut Store| {
        for i in 0..20 {
            cycle(st, i); // warm up
        }
        let mut best = f64::INFINITY;
        for _ in 0..REPS {
            let t = Instant::now();
            for i in 0..100 {
                cycle(st, i);
            }
            best = best.min(t.elapsed().as_secs_f64());
        }
        best
    };

    grow_to(&mut st, 2_000, 0);
    let small = time(&mut st);
    grow_to(&mut st, 32_000, 2_000);
    let large = time(&mut st);

    let ratio = large / small.max(f64::MIN_POSITIVE);
    assert!(
        ratio < 6.0,
        "interleaved write+traverse scaled with graph size: 16x more vertices cost \
             {ratio:.1}x more time ({small:.4}s -> {large:.4}s, min of {REPS}). A read after \
             a write is rebuilding the whole adjacency snapshot instead of reading the delta."
    );
}

/// The CSR adjacency cache must PAY FOR ITSELF: the engine WITH the cache must never
/// be slower than the engine WITHOUT it. Twin of the scaling guard above — that one
/// proves a write does not trigger a rebuild (no churn); this one proves the cache's
/// upkeep (building it, and flipping it stale on every write) never costs MORE than
/// simply not having a cache and always reading the per-node adjacency `Vec`s.
///
/// Runs two serving workloads — a read-heavy full traversal and an interleaved
/// write+traverse — each timed with the cache ON and OFF (`set_csr_enabled`), min over
/// reps. If the cache were a net loss (its bookkeeping outweighing its read speedup),
/// cache-ON would be the slower number. `#[ignore]`d: a timing guard, like its twin —
/// run isolated in release:
///   cargo test -p lenke-engine --release --lib cache_is_never_a_net_loss \
///     -- --ignored
#[test]
#[ignore = "timing guard — run isolated in release (see doc comment)"]
fn cache_is_never_a_net_loss() {
    use crate::exec::execute;
    use std::time::Instant;

    const REPS: usize = 9;

    // A mesh with real, MULTI-TYPE adjacency: 4k nodes, each with one out-edge of
    // each of 4 types. A single-type hop (`-[:A]->`) then reads 1/4 of the adjacency —
    // the shape the typed-CSR partition is built to win (touch only the A edges,
    // instead of scanning all four per node and filtering). Without the cache the hop
    // scans every edge and filters, so this is where the cache should pay off.
    let mut b = Builder::default();
    const N: u32 = 4_000;
    const TYPES: [&str; 4] = ["A", "B", "C", "D"];
    for i in 0..N {
        b.node(&["P"], &[("id", s(&format!("p{i}"))), ("w", n(0.0))]);
    }
    for i in 0..N {
        for (d, ty) in TYPES.iter().enumerate() {
            b.edge(i, (i + d as u32 + 1) % N, ty);
        }
    }
    let mut st = b.build();
    st.create_index("id");

    let readq = crate::opt::optimize_indexed(
        super::parse("MATCH (a:P)-[:A]->(b) RETURN count(*) AS c").unwrap(),
        &st,
    );
    let setq = "MATCH (s:P {id: 'p0'}) SET s.w = 1";
    let anchorq = "MATCH (s:P {id: 'p0'})-[:A]->(t) RETURN t.id AS x";

    // Time `f` after a warm-up, min over reps — the interference-free estimate.
    let bench = |st: &mut Store, f: &dyn Fn(&mut Store)| {
        for _ in 0..5 {
            f(st);
        }
        let mut best = f64::INFINITY;
        for _ in 0..REPS {
            let t = Instant::now();
            for _ in 0..50 {
                f(st);
            }
            best = best.min(t.elapsed().as_secs_f64());
        }
        best
    };
    let read_only = |st: &mut Store| {
        let _ = run(&readq, st);
    };
    // Interleaved serving: a property write (does NOT change adjacency, so with the
    // cache ON the CSR stays fresh and the traversal reads it) then a traversal.
    let interleave = |st: &mut Store| {
        let plan = crate::opt::optimize_indexed(super::parse(setq).unwrap(), st);
        execute(&plan, st).unwrap();
        let tp = crate::opt::optimize_indexed(super::parse(anchorq).unwrap(), st);
        let _ = run(&tp, st);
    };

    let measure = |st: &mut Store, f: &dyn Fn(&mut Store)| {
        st.set_csr_enabled(true);
        let on = bench(st, f);
        st.set_csr_enabled(false);
        let off = bench(st, f);
        st.set_csr_enabled(true); // leave it as the default for the next measurement
        (on, off)
    };

    let (read_on, read_off) = measure(&mut st, &read_only);
    let (inter_on, inter_off) = measure(&mut st, &interleave);
    eprintln!(
            "read:  on={read_on:.5} off={read_off:.5} ({:.2}x)   interleave: on={inter_on:.5} off={inter_off:.5} ({:.2}x)",
            read_on / read_off,
            inter_on / inter_off,
        );

    // The cache must never make a workload SLOWER than no cache. A small slack absorbs
    // timing noise; a genuine net-loss cache (e.g. a rebuild churned on every read)
    // would blow well past it.
    assert!(
        read_on <= read_off * 1.10,
        "CSR cache made the read-heavy traversal SLOWER than no cache: \
             on={read_on:.5}s vs off={read_off:.5}s (min of {REPS})"
    );
    assert!(
        inter_on <= inter_off * 1.10,
        "the CSR cache machinery cost MORE than not having it on the interleaved \
             write+traverse workload: on={inter_on:.5}s vs off={inter_off:.5}s (min of {REPS}). \
             The cache's upkeep is outweighing its read speedup."
    );
}

/// The raw string-search filter fast path (STARTS WITH / ENDS WITH / CONTAINS)
/// must match the boxed `str_bool` for a dict-encoded (low-cardinality) column
/// and for a row missing the property (→ UNKNOWN → dropped).
#[test]
fn string_search_fast_path_dict_and_null() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    // `city` is low-cardinality → dict-encoded; one node omits it entirely.
    execute(
        &super::parse(
            "INSERT (:P {city: 'oslo'}), (:P {city: 'bergen'}), (:P {city: 'oslo'}), (:P {n: 1})",
        )
        .unwrap(),
        &mut st,
    )
    .unwrap();
    let count = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x as i64,
        other => panic!("not a count: {other:?}"),
    };
    assert_eq!(
        count("MATCH (p:P) WHERE p.city STARTS WITH 'os' RETURN count(*) AS c"),
        2
    );
    assert_eq!(
        count("MATCH (p:P) WHERE p.city ENDS WITH 'en' RETURN count(*) AS c"),
        1
    );
    assert_eq!(
        count("MATCH (p:P) WHERE p.city CONTAINS 'o' RETURN count(*) AS c"),
        2
    ); // oslo, oslo (bergen has no 'o')
       // The property-less node is UNKNOWN, never matched.
    assert_eq!(
        count("MATCH (p:P) WHERE p.city STARTS WITH '' RETURN count(*) AS c"),
        3
    );
}

/// A scalar / grouped aggregate over a traversal streams the source in blocks
/// into running accumulators (no full endpoint multiset). The result must equal
/// the materializing path — checked here on a hand-built chain graph.
#[test]
fn streaming_aggregate_over_traversal_is_exact() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    // a(1)->b(2)->c(3), a(1)->d(4); scores 2,3,4 reachable at 1..2 hops from a.
    execute(
        &super::parse(
            "INSERT (a:P {g: 0, s: 1})-[:R]->(b:P {g: 1, s: 2})-[:R]->(c:P {g: 1, s: 3}), \
                 (a)-[:R]->(d:P {g: 0, s: 4})",
        )
        .unwrap(),
        &mut st,
    )
    .unwrap();
    let one = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x,
        other => panic!("not a number: {other:?}"),
    };
    // Scalar over a 1..2-hop reach from a: endpoints b(2), d(4) at hop 1; c(3) at
    // hop 2 → {2,4,3}. min=2, max=4, sum=9, count=3.
    let base = "MATCH (a:P {s: 1})-[:R]->{1,2}(x)";
    assert_eq!(one(&format!("{base} RETURN min(x.s) AS v")), 2.0);
    assert_eq!(one(&format!("{base} RETURN max(x.s) AS v")), 4.0);
    assert_eq!(one(&format!("{base} RETURN sum(x.s) AS v")), 9.0);
    assert_eq!(one(&format!("{base} RETURN count(*) AS v")), 3.0);
    // Grouped by a property: g=1 for {b,c}=(2,3), g=0 for {d}=(4). sums 5 and 4.
    let rows = run(
        &super::parse("MATCH (p:P)-[:R]->(q) RETURN q.g AS g, sum(q.s) AS v").unwrap(),
        &st,
    );
    let mut got: Vec<(i64, i64)> = rows
        .rows
        .iter()
        .map(|r| match (&r[0], &r[1]) {
            (Value::Num(g), Value::Num(v)) => (*g as i64, *v as i64),
            _ => panic!(),
        })
        .collect();
    got.sort();
    // q.g over edges a->b(1), b->c(1), a->d(0): group 1 sums s of {b,c}=2+3=5;
    // group 0 sums s of {d}=4.
    assert_eq!(got, vec![(0, 4), (1, 5)]);
}

/// `DISTINCT … LIMIT k` streams with incremental dedup and stops at `k` distinct
/// rows — it must equal the first `k` of the full distinct (first-seen order) and
/// never exceed the total distinct count.
#[test]
fn streaming_distinct_limit_equals_full_prefix() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    // Nodes with ages cycling 0..4 so there are exactly 5 distinct target ages.
    let mut q = String::from("INSERT ");
    for i in 0..20 {
        if i > 0 {
            q.push_str(", ");
        }
        q.push_str(&format!("(:P {{age: {}}})", i % 5));
    }
    execute(&super::parse(&q).unwrap(), &mut st).unwrap();
    // Give every P a self-ish edge so a hop exists (chain them a->a+1).
    execute(
        &super::parse("MATCH (a:P), (b:P) WHERE a.age = 0 AND b.age = 1 CREATE (a)-[:R]->(b)")
            .unwrap_or_else(|_| super::parse("MATCH (p:P) RETURN p.age AS a").unwrap()),
        &mut st,
    )
    .ok();
    let rows = |query: &str| {
        let mut v: Vec<String> = run(&super::parse(query).unwrap(), &st)
            .rows
            .iter()
            .map(|r| format!("{r:?}"))
            .collect();
        v.sort();
        v
    };
    // Over a plain scan (streamable): DISTINCT age has 5 values.
    let full = rows("MATCH (p:P) RETURN DISTINCT p.age AS x");
    assert_eq!(full.len(), 5);
    // LIMIT 3 yields exactly 3 distinct rows, all a subset of the full set.
    let lim = rows("MATCH (p:P) RETURN DISTINCT p.age AS x LIMIT 3");
    assert_eq!(lim.len(), 3);
    assert!(lim.iter().all(|r| full.contains(r)));
    // LIMIT beyond the total returns exactly the full distinct set.
    let big = rows("MATCH (p:P) RETURN DISTINCT p.age AS x LIMIT 999");
    assert_eq!(big, full);
}

/// A bare `LIMIT`/`SKIP` (no ORDER BY) over a filtered/expanded chain streams the
/// source in blocks and stops early — and must return EXACTLY the same rows the
/// full materialize-then-slice would (the block order preserves scan order).
#[test]
fn streaming_limit_equals_full_prefix() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    // A chain of nodes 0->1->…; each has age = id, so a filter + expand + limit
    // is non-trivial and the count fast-paths don't apply.
    execute(
        &super::parse(
            "INSERT (a:P {age: 1})-[:R]->(b:P {age: 2})-[:R]->(c:P {age: 3}), \
                 (d:P {age: 4})-[:R]->(e:P {age: 5}), (f:P {age: 6})-[:R]->(g:P {age: 7})",
        )
        .unwrap(),
        &mut st,
    )
    .unwrap();
    let rows = |q: &str| {
        run(&super::parse(q).unwrap(), &st)
            .rows
            .iter()
            .map(|r| format!("{r:?}"))
            .collect::<Vec<_>>()
    };
    let base = "MATCH (a:P)-[:R]->(b) WHERE b.age > 2 RETURN b.age AS x";
    let full = rows(base);
    assert!(full.len() >= 2, "need enough rows to slice");
    // LIMIT streams; it must equal the full result's prefix.
    let lim = rows(&format!("{base} LIMIT 2"));
    assert_eq!(lim, full[..2].to_vec());
    // SKIP + LIMIT streams to skip+limit then slices — equal to the full window.
    let win = rows(&format!("{base} SKIP 1 LIMIT 2"));
    let end = 3.min(full.len());
    assert_eq!(win, full[1..end].to_vec());
    // A LIMIT larger than the result returns everything (no truncation).
    let big = rows(&format!("{base} LIMIT 10000"));
    assert_eq!(big, full);
}

/// The vectorized finite→finite unary numeric functions (abs/floor/ceil/round/
/// sign) must produce exactly what the boxed `scalar_num_fn` does, so an
/// aggregate over them is correct. Known inputs, hand-computed sums.
#[test]
fn vectorized_unary_num_fns_are_exact() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    // `p.v - 5` yields -3 / 2.5 / 0 (a raw Num column via the Arith fast path),
    // which the unary functions then vectorize.
    execute(
        &super::parse("INSERT (:P {v: 2.0}), (:P {v: 7.5}), (:P {v: 5.0})").unwrap(),
        &mut st,
    )
    .unwrap();
    let s = |q: &str| match &run(&super::parse(q).unwrap(), &st).rows[0][0] {
        Value::Num(x) => *x,
        other => panic!("not a number: {other:?}"),
    };
    assert_eq!(s("MATCH (p:P) RETURN sum(abs(p.v - 5)) AS s"), 5.5); // 3 + 2.5 + 0
    assert_eq!(s("MATCH (p:P) RETURN sum(floor(p.v - 5)) AS s"), -1.0); // -3 + 2 + 0
    assert_eq!(s("MATCH (p:P) RETURN sum(ceil(p.v - 5)) AS s"), 0.0); // -3 + 3 + 0
    assert_eq!(s("MATCH (p:P) RETURN sum(sign(p.v - 5)) AS s"), 0.0); // -1 + 1 + 0
    assert_eq!(s("MATCH (p:P) RETURN sum(round(p.v - 5)) AS s"), 0.0); // -3 + 3(2.5→3) + 0
}

/// The `count(*)`-over-VarLength fast path must equal the materializing path's
/// row count for every quantifier / direction — including trail exclusion on the
/// cycles in `social`. Guards `try_varlen_count`.
#[test]
fn varlen_count_matches_materialized() {
    let store = social();
    let count_star = |q: &str| match &run(&super::parse(q).unwrap(), &store).rows[0][0] {
        Value::Num(x) => *x as usize,
        other => panic!("not a count: {other:?}"),
    };
    let materialized = |q: &str| run(&super::parse(q).unwrap(), &store).rows.len();
    for (ct, mt) in [
        (
            "MATCH (a:Person)-[:KNOWS]->{1,2}(b) RETURN count(*) AS c",
            "MATCH (a:Person)-[:KNOWS]->{1,2}(b) RETURN b.name AS b",
        ),
        (
            "MATCH (a:Person)-[:KNOWS]->{1,3}(b) RETURN count(*) AS c",
            "MATCH (a:Person)-[:KNOWS]->{1,3}(b) RETURN b.name AS b",
        ),
        (
            "MATCH (a:Person)-[:KNOWS]->{2}(b) RETURN count(*) AS c",
            "MATCH (a:Person)-[:KNOWS]->{2}(b) RETURN b.name AS b",
        ),
        (
            "MATCH (a:Person)<-[:KNOWS]-{1,2}(b) RETURN count(*) AS c",
            "MATCH (a:Person)<-[:KNOWS]-{1,2}(b) RETURN b.name AS b",
        ),
    ] {
        assert_eq!(count_star(ct), materialized(mt), "mismatch for `{ct}`");
    }
    // Unknown edge type → zero paths, and the fast path must agree.
    assert_eq!(
        count_star("MATCH (a:Person)-[:NOPE]->{1,2}(b) RETURN count(*) AS c"),
        0
    );
}

/// `NOT p` over compares / AND / OR is pushed into the raw filter fast paths by
/// inversion; each form must return the SAME rows as its hand-inverted twin.
#[test]
fn not_pushdown_equals_inverted() {
    let store = social();
    let rows = |q: &str| {
        let mut v: Vec<String> = run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| match &r[0] {
                Value::Str(s) => s.to_string(),
                other => format!("{other:?}"),
            })
            .collect();
        v.sort();
        v
    };
    // NOT (compare)
    assert_eq!(
        rows("MATCH (p:Person) WHERE NOT p.age > 30 RETURN p.name AS n"),
        rows("MATCH (p:Person) WHERE p.age <= 30 RETURN p.name AS n"),
    );
    // NOT (a AND b) ≡ NOT a OR NOT b
    assert_eq!(
        rows("MATCH (p:Person) WHERE NOT (p.age >= 20 AND p.age < 40) RETURN p.name AS n"),
        rows("MATCH (p:Person) WHERE p.age < 20 OR p.age >= 40 RETURN p.name AS n"),
    );
    // NOT (a OR b) ≡ NOT a AND NOT b
    assert_eq!(
        rows("MATCH (p:Person) WHERE NOT (p.age < 25 OR p.age > 60) RETURN p.name AS n"),
        rows("MATCH (p:Person) WHERE p.age >= 25 AND p.age <= 60 RETURN p.name AS n"),
    );
}

/// A shared-start LINEAR comma pattern `…, (b)-[:R]->(c)` (b bound, c new) folds
/// into a chained expansion — no hash Join — and returns exactly what the join
/// spelling would. Guards the `join/tri` optimization.
#[test]
fn comma_join_linear_folds_to_chain() {
    use crate::ir::{Dir, Expr, Plan};
    let store = social();
    let q = "MATCH (a:Person)-[:KNOWS]->(b), (b)-[:KNOWS]->(c) RETURN c.name AS c";
    let plan = super::parse(q).unwrap();
    // The fold fired: the plan is a chain of Expands, with no Join operator.
    assert!(
        !format!("{plan:?}").contains("Join"),
        "expected the linear comma pattern to fold into a chain, got a Join"
    );
    // …and it equals the same shape written as one chained MATCH.
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .expand(1, Dir::Out, &["KNOWS".to_string()])
    .project(vec![(
        "c".into(),
        Expr::Prop {
            slot: 2,
            key: "name".into(),
        },
    )]);
    assert_same(q, &hand, &store);
}

/// A cycle-CLOSING comma pattern `(a)-[:R]->(b), (b)-[:R]->(a)` closes correctly:
/// the repeated landing variable `a` becomes an equality join (not a rebind), so
/// every returned `a` genuinely sits on a real 2-cycle. (The plan may fold to a
/// chained expand + equality now that the repeat is handled, rather than a Join.)
#[test]
fn comma_join_cycle_close_keeps_join() {
    let store = social();
    let q = "MATCH (a:Person)-[:KNOWS]->(b), (b)-[:KNOWS]->(a) RETURN a.name AS a";
    let plan = super::parse(q).unwrap();
    // Every returned `a` must genuinely sit on a 2-cycle a->b->a.
    let out = run(&plan, &store);
    for row in &out.rows {
        let Value::Str(name) = &row[0] else {
            panic!("expected a name")
        };
        let back = run(
            &super::parse(&format!(
                "MATCH (a:Person)-[:KNOWS]->(b)-[:KNOWS]->(a2) \
                     WHERE a.name = '{name}' AND a2.name = '{name}' RETURN a.name AS a"
            ))
            .unwrap(),
            &store,
        );
        assert!(!back.rows.is_empty(), "{name} is not on a real 2-cycle");
    }
}

// --- part 3.5: arithmetic (E1) ---

/// Precedence: `2 + 3 * 4` = 14 (multiply binds tighter).
#[test]
fn arithmetic_precedence() {
    let store = social();
    let out = run(
        &super::parse("MATCH (p:Person) RETURN 2 + 3 * 4 AS x").unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "x")), 14.0);
}

/// Parsed `p.age * 2 + 1` matches the hand-built nested Arith plan.
#[test]
fn arithmetic_parse_matches_hand() {
    use crate::ir::{ArithOp, Expr, Plan};
    let store = social();
    let mul = Expr::Arith {
        op: ArithOp::Mul,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "age".into(),
        }),
        right: Box::new(Expr::Lit(n(2.0))),
    };
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "x".into(),
        Expr::Arith {
            op: ArithOp::Add,
            left: Box::new(mul),
            right: Box::new(Expr::Lit(n(1.0))),
        },
    )]);
    assert_same("MATCH (p:Person) RETURN p.age * 2 + 1 AS x", &hand, &store);
}

/// Arithmetic in WHERE: `p.age % 2 = 0` keeps even ages (alice 30, carol 40).
#[test]
fn arithmetic_in_where() {
    let store = social();
    let out = run(
        &super::parse("MATCH (p:Person) WHERE p.age % 2 = 0 RETURN p.name AS name").unwrap(),
        &store,
    );
    let mut got: Vec<String> = out
        .rows
        .iter()
        .map(|r| match &r[0] {
            Value::Str(x) => x.to_string(),
            _ => panic!(),
        })
        .collect();
    got.sort();
    assert_eq!(got, vec!["alice", "carol"]);
}

/// Unary minus: `-p.age` for alice(30) is -30.
#[test]
fn unary_minus() {
    let store = social();
    let out = run(
        &super::parse("MATCH (p:Person) WHERE p.name = 'alice' RETURN -p.age AS x").unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "x")), -30.0);
}

// --- part 3.6: scalar functions (E2) ---

/// Numeric functions compute; hand-checked on alice(age 30).
#[test]
fn scalar_numeric_functions() {
    let store = social();
    let q = "MATCH (p:Person) WHERE p.name = 'alice' \
                 RETURN abs(-p.age) AS a, floor(p.age / 4) AS f, ceil(p.age / 4) AS c, \
                        round(p.age / 4) AS r, sqrt(p.age - 5) AS s, sign(p.age - 100) AS g";
    let out = run(&super::parse(q).unwrap(), &store);
    assert_eq!(num(&col(&out, 0, "a")), 30.0); // abs(-30)
    assert_eq!(num(&col(&out, 0, "f")), 7.0); // floor(7.5)
    assert_eq!(num(&col(&out, 0, "c")), 8.0); // ceil(7.5)
    assert_eq!(num(&col(&out, 0, "r")), 8.0); // round(7.5) -> 8
    assert_eq!(num(&col(&out, 0, "s")), 5.0); // sqrt(25)
    assert_eq!(num(&col(&out, 0, "g")), -1.0); // sign(30-100)
}

/// A numeric fn on a NULL/non-numeric/negative-sqrt argument yields NULL.
#[test]
fn scalar_fn_null_and_domain() {
    let store = social();
    // proj node has no age → abs(age) is NULL for it.
    let out = run(
        &super::parse("MATCH (n) RETURN abs(n.age) AS a").unwrap(),
        &store,
    );
    assert_eq!(out.rows.iter().filter(|r| r[0].is_null()).count(), 1);
    // sqrt of a negative KEEPS NaN (a real signal), matching the TS engine — it is
    // coerced to null only at JSON egress, not in the result value (K4).
    let out = run(
        &super::parse("MATCH (p:Person) WHERE p.name='alice' RETURN sqrt(0 - p.age) AS s").unwrap(),
        &store,
    );
    assert!(matches!(col(&out, 0, "s"), crate::value::Value::Num(x) if x.is_nan()));
}

/// `_is_nan` / `_is_infinite` / `_is_finite` — TOTAL boolean classifiers over the
/// IEEE-754 special values (leading-underscore extensions). True iff the argument IS
/// that kind; false for everything else (a finite number, null, a string). Never NULL,
/// never a fault — GQL has no NaN/Infinity literal or `IS NAN`, so these are the way to
/// test for the non-finite values that only render as null at JSON egress.
#[test]
fn nonfinite_classifiers() {
    use crate::value::Value;
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name='alice' RETURN \
                 _is_nan(sqrt(0 - p.age)) AS a, _is_nan(p.age) AS b, _is_nan(1e400) AS c, \
                 _is_infinite(1e400) AS d, _is_infinite(0 - 1e400) AS e, _is_infinite(p.age) AS f, \
                 _is_finite(p.age) AS g, _is_finite(1e400) AS h, _is_finite(sqrt(0 - p.age)) AS i, \
                 _is_nan(null) AS j, _is_infinite(null) AS k, _is_finite('x') AS l",
        )
        .unwrap(),
        &store,
    );
    let t = |k: &str| matches!(col(&out, 0, k), Value::Bool(true));
    assert!(t("a")); // sqrt(-30) is NaN
    assert!(!t("b") && !t("c")); // a finite / an infinity is not NaN
    assert!(t("d") && t("e")); // ±1e400 overflow to ±∞
    assert!(!t("f")); // a finite is not infinite
    assert!(t("g")); // a finite is finite
    assert!(!t("h") && !t("i")); // ∞ / NaN are not finite
                                 // Total: null / non-number → the DEFINITE boolean false, never null.
    assert!(matches!(col(&out, 0, "j"), Value::Bool(false)));
    assert!(matches!(col(&out, 0, "k"), Value::Bool(false)));
    assert!(matches!(col(&out, 0, "l"), Value::Bool(false)));
}

/// A stored ±Infinity (an overflowing property literal) is a DISTINCT present value
/// (Model B): `IS NULL` is false, it orders (−∞ < finite < +∞), aggregates count it,
/// and it renders null only at egress. (`sum` NaN-poisons on +∞ + −∞.)
#[test]
fn stored_infinity_is_a_value() {
    use crate::value::Value;
    let mut b = crate::store::Builder::default();
    b.node(
        &["N"],
        &[("k", Value::Num(1.0)), ("v", Value::Num(f64::INFINITY))],
    );
    b.node(
        &["N"],
        &[("k", Value::Num(2.0)), ("v", Value::Num(f64::NEG_INFINITY))],
    );
    b.node(&["N"], &[("k", Value::Num(3.0)), ("v", Value::Num(2.5))]);
    let store = b.build();
    // IS NULL is false for the ±∞ rows — they are present values.
    let out = run(
        &super::parse("MATCH (n:N) WHERE n.v IS NULL RETURN count(*) AS c").unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "c")), 0.0);
    // Ordered: −∞ (k=2), 2.5 (k=3), +∞ (k=1).
    let out = run(
        &super::parse("MATCH (n:N) RETURN n.k AS k ORDER BY n.v, n.k").unwrap(),
        &store,
    );
    let ks: Vec<f64> = (0..out.rows.len())
        .map(|i| num(&col(&out, i, "k")))
        .collect();
    assert_eq!(ks, vec![2.0, 3.0, 1.0]);
    // Aggregate: count all 3; sum = +∞ + −∞ = NaN.
    let out = run(
        &super::parse("MATCH (n:N) RETURN count(n.v) AS c, sum(n.v) AS s").unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "c")), 3.0);
    assert!(matches!(col(&out, 0, "s"), Value::Num(x) if x.is_nan()));
    // `_is_finite` filters to just the finite row.
    let out = run(
        &super::parse("MATCH (n:N) WHERE _is_finite(n.v) RETURN n.k AS k").unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 1);
    assert_eq!(num(&col(&out, 0, "k")), 3.0);
}

/// `CONTAINS` / `STARTS WITH` / `ENDS WITH` infix predicates desugar to the
/// scalar functions and filter three-valued (a NULL operand drops the row).
#[test]
fn string_infix_predicates() {
    let mut b = crate::store::Builder::default();
    b.node(&["N"], &[("s", crate::value::Value::Str("carol".into()))]);
    b.node(&["N"], &[("s", crate::value::Value::Str("bob".into()))]);
    b.node(&["N"], &[]); // s absent → NULL
    let store = b.build();
    let names = |q: &str| -> Vec<String> {
        let mut v: Vec<String> = run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| match &r[0] {
                crate::value::Value::Str(x) => x.to_string(),
                o => format!("{o:?}"),
            })
            .collect();
        v.sort();
        v
    };
    assert_eq!(
        names("MATCH (n:N) WHERE n.s CONTAINS 'o' RETURN n.s AS s"),
        vec!["bob", "carol"]
    );
    assert_eq!(
        names("MATCH (n:N) WHERE n.s STARTS WITH 'ca' RETURN n.s AS s"),
        vec!["carol"]
    );
    assert_eq!(
        names("MATCH (n:N) WHERE n.s ENDS WITH 'ob' RETURN n.s AS s"),
        vec!["bob"]
    );
    // NULL operand → UNKNOWN → dropped (the s-absent node never matches).
    assert_eq!(
        names("MATCH (n:N) WHERE n.s CONTAINS 'zzz' RETURN n.s AS s"),
        Vec::<String>::new()
    );
}

/// `coalesce` returns the first non-null argument.
#[test]
fn coalesce_first_non_null() {
    let store = social();
    // proj has name but no age: coalesce(age, 99) = 99 for proj, real age else.
    let out = run(
        &super::parse("MATCH (n) WHERE n.name = 'graphdb' RETURN coalesce(n.age, 99) AS x")
            .unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "x")), 99.0);
    let out = run(
        &super::parse("MATCH (p:Person) WHERE p.name='alice' RETURN coalesce(p.age, 99) AS x")
            .unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "x")), 30.0);
}

/// Parsed `abs(p.age)` matches the hand-built Call plan.
#[test]
fn scalar_fn_parse_matches_hand() {
    use crate::ir::{Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "a".into(),
        Expr::Call {
            name: "abs".into(),
            args: vec![Expr::Prop {
                slot: 0,
                key: "age".into(),
            }],
        },
    )]);
    assert_same("MATCH (p:Person) RETURN abs(p.age) AS a", &hand, &store);
}

#[test]
fn scalar_fn_errors() {
    assert!(super::parse("MATCH (p:Person) RETURN nope(p.age) AS x").is_err()); // unknown fn
    assert!(super::parse("MATCH (p:Person) RETURN abs(p.age, 1) AS x").is_err()); // arity
    assert!(super::parse("MATCH (p:Person) RETURN coalesce() AS x").is_err());
    // arity
}

// --- part 3.7: CASE (E3) ---

/// Searched CASE picks the first true branch; ELSE otherwise. Ages 30/25/40:
/// >=40 → "old", >=30 → "mid", else "young".
#[test]
fn case_branch_selection() {
    let store = social();
    let q = "MATCH (p:Person) RETURN p.name AS name, \
                 CASE WHEN p.age >= 40 THEN 'old' WHEN p.age >= 30 THEN 'mid' ELSE 'young' END AS band";
    let out = run(&super::parse(q).unwrap(), &store);
    let mut got: Vec<(String, String)> = out
        .rows
        .iter()
        .map(|r| match (&r[0], &r[1]) {
            (Value::Str(a), Value::Str(b)) => (a.to_string(), b.to_string()),
            _ => panic!("shape"),
        })
        .collect();
    got.sort();
    assert_eq!(
        got,
        vec![
            ("alice".into(), "mid".into()), // 30
            ("bob".into(), "young".into()), // 25
            ("carol".into(), "old".into()), // 40
        ]
    );
}

/// No ELSE and no matching branch → NULL; a NULL/false condition is skipped
/// (proj has no age, so `p.age >= 30` is UNKNOWN → skipped → NULL, no ELSE).
#[test]
fn case_no_else_and_null_condition() {
    let store = social();
    let out = run(
        &super::parse("MATCH (n) RETURN CASE WHEN n.age >= 30 THEN 'y' END AS x").unwrap(),
        &store,
    );
    // alice(30),carol(40) → 'y'; bob(25) → NULL; proj(no age) → NULL.
    let ys = out
        .rows
        .iter()
        .filter(|r| matches!(&r[0], Value::Str(s) if &**s == "y"))
        .count();
    let nulls = out.rows.iter().filter(|r| r[0].is_null()).count();
    assert_eq!(ys, 2);
    assert_eq!(nulls, 2);
}

/// Parsed CASE matches the hand-built `Expr::Case`.
#[test]
fn case_parse_matches_hand() {
    use crate::ir::{CompareOp, Expr, Plan};
    let store = social();
    let cond = Expr::Compare {
        op: CompareOp::Ge,
        left: Box::new(Expr::Prop {
            slot: 0,
            key: "age".into(),
        }),
        right: Box::new(Expr::Lit(n(30.0))),
    };
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "x".into(),
        Expr::Case {
            branches: vec![(cond, Expr::Lit(s("sr")))],
            otherwise: Some(Box::new(Expr::Lit(s("jr")))),
        },
    )]);
    assert_same(
        "MATCH (p:Person) RETURN CASE WHEN p.age >= 30 THEN 'sr' ELSE 'jr' END AS x",
        &hand,
        &store,
    );
}

#[test]
fn case_errors() {
    // The simple form is now supported (desugars to searched CASE).
    assert!(super::parse("MATCH (p:Person) RETURN CASE p.age WHEN 30 THEN 'x' END AS y").is_ok());
    assert!(super::parse("MATCH (p:Person) RETURN CASE WHEN p.age >= 30 THEN 'x' AS y").is_err());
    // no END
}

/// The simple CASE form `CASE <subject> WHEN <v> THEN …` desugars to searched
/// CASE (`WHEN subject = v`); a NULL subject matches no branch (3VL) → ELSE.
#[test]
fn simple_case_form() {
    let store = social();
    let val =
        |q: &str| -> String { format!("{:?}", run(&super::parse(q).unwrap(), &store).rows[0][0]) };
    assert_eq!(
        val("RETURN CASE 5 WHEN 1 THEN 'a' WHEN 5 THEN 'b' ELSE 'c' END AS r"),
        "Str(\"b\")"
    );
    assert_eq!(
        val("RETURN CASE 42 WHEN 1 THEN 'a' ELSE 'c' END AS r"),
        "Str(\"c\")"
    );
    // A NULL subject never equals a WHEN value → falls to ELSE.
    assert_eq!(
            val("MATCH (p:Person) WHERE p.name = 'alice' RETURN CASE p.nope WHEN 1 THEN 'a' ELSE 'none' END AS r"),
            "Str(\"none\")"
        );
}

/// `ORDER BY … NULLS FIRST|LAST` overrides the default null placement (last).
#[test]
fn order_by_nulls_first_last() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"age\":30}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"age\":null}}\n",
        "{\"id\":\"c\",\"labels\":[\"P\"],\"props\":{\"age\":40}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let col0 = |q: &str| -> Vec<String> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| format!("{:?}", r[0]))
            .collect()
    };
    // ASC NULLS FIRST puts the null ahead of 30, 40.
    assert_eq!(
        col0("MATCH (n:P) RETURN n.age AS age ORDER BY n.age ASC NULLS FIRST"),
        vec!["Null", "Num(30.0)", "Num(40.0)"]
    );
    // DESC NULLS LAST keeps the null after 40, 30.
    assert_eq!(
        col0("MATCH (n:P) RETURN n.age AS age ORDER BY n.age DESC NULLS LAST"),
        vec!["Num(40.0)", "Num(30.0)", "Null"]
    );
}

/// String-literal backslash escapes decode to their characters; `\\uXXXX` /
/// `\\UXXXXXX` are code points; a malformed unicode escape is a syntax error.
#[test]
fn string_escapes() {
    let store = social();
    let val = |q: &str| -> String {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Str(ref s) => s.to_string(),
            ref o => panic!("want str, got {o:?}"),
        }
    };
    assert_eq!(val(r"RETURN '\n' AS r"), "\n");
    assert_eq!(val(r"RETURN '\t' AS r"), "\t");
    assert_eq!(val(r"RETURN '\\' AS r"), "\\");
    assert_eq!(val(r"RETURN '\'' AS r"), "'");
    assert_eq!(val(r"RETURN '\u0041' AS r"), "A");
    assert_eq!(val(r"RETURN '\U01F600' AS r"), "\u{1F600}");
    // A malformed \u escape is rejected (agreeing with the TS engine).
    assert!(super::parse(r"RETURN '\uH' AS x").is_err());
}

/// `x IS [NOT] LABELED L` tests the element's label set (the keyword form of
/// the `x:L` predicate).
#[test]
fn is_labeled_predicate() {
    let store = social();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    let total = n("MATCH (x) RETURN count(*) AS c");
    let persons = n("MATCH (x) WHERE x IS LABELED Person RETURN count(*) AS c");
    assert!(persons > 0.0 && persons <= total);
    // IS NOT LABELED is the complement.
    assert_eq!(
        n("MATCH (x) WHERE x IS NOT LABELED Person RETURN count(*) AS c"),
        total - persons
    );
    // Agrees with the `x:Label` predicate form.
    assert_eq!(persons, n("MATCH (x) WHERE x:Person RETURN count(*) AS c"));
}

/// Node label algebra: conjunction `:A&B`, disjunction `:A|B`, negation `:!A`,
/// wildcard `:%`, and the `IS L` introducer, over multi-label nodes.
#[test]
fn node_label_algebra() {
    let nd = concat!(
        "{\"id\":\"pa\",\"labels\":[\"Person\",\"Admin\"],\"props\":{}}\n",
        "{\"id\":\"p\",\"labels\":[\"Person\"],\"props\":{}}\n",
        "{\"id\":\"s\",\"labels\":[\"Software\"],\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    assert_eq!(n("MATCH (x:Person&Admin) RETURN count(*) AS c"), 1.0); // only pa
    assert_eq!(n("MATCH (x:Person|Software) RETURN count(*) AS c"), 3.0); // pa, p, s
    assert_eq!(n("MATCH (x:!Software) RETURN count(*) AS c"), 2.0); // pa, p
    assert_eq!(n("MATCH (x:%) RETURN count(*) AS c"), 3.0); // any label
    assert_eq!(n("MATCH (x IS Person) RETURN count(*) AS c"), 2.0); // pa, p (= :Person)
}

/// A landing (non-seed) node's label constrains the hop, as the TS engine does — in a
/// plain MATCH and inside a COUNT{}/EXISTS{} subquery body.
#[test]
fn landing_node_label() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"N\"],\"props\":{\"name\":\"a\"}}\n",
        "{\"id\":\"t\",\"labels\":[\"N\",\"Target\"],\"props\":{}}\n",
        "{\"id\":\"x\",\"labels\":[\"N\"],\"props\":{}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"t\",\"type\":\"R\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"x\",\"type\":\"R\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    // Plain MATCH: a -> Target lands only on `t` (1), not `x`.
    assert_eq!(n("MATCH (a)-[:R]->(b:Target) RETURN count(*) AS c"), 1.0);
    // Without the label, both neighbours count.
    assert_eq!(n("MATCH (a)-[:R]->(b) RETURN count(*) AS c"), 2.0);
    // The same constraint inside a COUNT{} subquery body.
    assert_eq!(
        n("MATCH (a {name:'a'}) RETURN COUNT { (a)-[:R]->(:Target) } AS c"),
        1.0
    );
}

/// The cross-type total order (Num < Str < Bool < Temporal < compound < Null,
/// matching the TS engine) drives ORDER BY / min / max over a mixed-type column.
#[test]
fn mixed_type_total_order() {
    let nd = concat!(
        "{\"id\":\"1\",\"labels\":[\"X\"],\"props\":{\"v\":2}}\n",
        "{\"id\":\"2\",\"labels\":[\"X\"],\"props\":{\"v\":\"a\"}}\n",
        "{\"id\":\"3\",\"labels\":[\"X\"],\"props\":{\"v\":1}}\n",
        "{\"id\":\"4\",\"labels\":[\"X\"],\"props\":{\"v\":true}}\n",
        "{\"id\":\"5\",\"labels\":[\"X\"],\"props\":{\"v\":\"b\"}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let col0 = |q: &str| -> Vec<String> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| format!("{:?}", r[0]))
            .collect()
    };
    // ORDER BY asc: numbers, then strings, then bool.
    assert_eq!(
        col0("MATCH (n:X) RETURN n.v AS v ORDER BY n.v"),
        vec![
            "Num(1.0)",
            "Num(2.0)",
            "Str(\"a\")",
            "Str(\"b\")",
            "Bool(true)"
        ]
    );
    // min = the smallest number; max = the bool (highest rank present).
    assert_eq!(col0("MATCH (n:X) RETURN min(n.v) AS m"), vec!["Num(1.0)"]);
    assert_eq!(col0("MATCH (n:X) RETURN max(n.v) AS m"), vec!["Bool(true)"]);
}

/// `ORDER BY` over a group-key EXPRESSION works under implicit grouping — the
/// key column is ordered even though the bindings are gone post-aggregation.
#[test]
fn grouped_order_by_group_key() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"city\":\"z\"}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"city\":\"a\"}}\n",
        "{\"id\":\"c\",\"labels\":[\"P\"],\"props\":{\"city\":\"a\"}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    // Group by city, count, ORDER BY the group-key expression n.city.
    let rows: Vec<String> = run(
        &super::parse("MATCH (n:P) RETURN n.city, count(*) AS c ORDER BY n.city").unwrap(),
        &store,
    )
    .rows
    .iter()
    .map(|r| format!("{:?},{:?}", r[0], r[1]))
    .collect();
    assert_eq!(rows, vec!["Str(\"a\"),Num(2.0)", "Str(\"z\"),Num(1.0)"]);
}

/// `TIMESTAMP '…'` is the TS engine's alias for a (local) DATETIME literal.
#[test]
fn timestamp_is_datetime_alias() {
    let store = social();
    let val = |q: &str| format!("{:?}", run(&super::parse(q).unwrap(), &store).rows[0][0]);
    // TIMESTAMP parses and compares equal to the same DATETIME literal.
    assert_eq!(
        val("RETURN TIMESTAMP '2021-06-15T08:30:00' = DATETIME '2021-06-15T08:30:00' AS x"),
        "Bool(true)"
    );
    assert_eq!(
        val("RETURN TIMESTAMP '2021-06-15T08:30:00.5' >= DATETIME '2021-06-15T08:30:00' AS x"),
        "Bool(true)"
    );
}

/// An aggregate nested in a projection expression (`count(*) + 1`) hoists the
/// aggregate into the group and projects the surrounding arithmetic over it.
#[test]
fn aggregate_in_projection_expression() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"T\"],\"props\":{}}\n",
        "{\"id\":\"b\",\"labels\":[\"T\"],\"props\":{}}\n",
        "{\"id\":\"c\",\"labels\":[\"T\"],\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    assert_eq!(n("MATCH (t:T) RETURN count(*) + 1 AS c"), 4.0);
    assert_eq!(n("MATCH (t:T) RETURN count(*) * 2 - 1 AS c"), 5.0);
    // A bare aggregate is unaffected.
    assert_eq!(n("MATCH (t:T) RETURN count(*) AS c"), 3.0);
}

/// A label EXPRESSION in a WHERE predicate (`x:A|B`, `x:A&B`, `x:!A`) lowers via
/// the shared label-expression lowering, like the pattern-position label algebra.
#[test]
fn label_expr_in_predicate() {
    let nd = concat!(
        "{\"id\":\"pa\",\"labels\":[\"Person\",\"Admin\"],\"props\":{}}\n",
        "{\"id\":\"p\",\"labels\":[\"Person\"],\"props\":{}}\n",
        "{\"id\":\"s\",\"labels\":[\"Software\"],\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    assert_eq!(
        n("MATCH (x) WHERE x:Person|Software RETURN count(*) AS c"),
        3.0
    );
    assert_eq!(
        n("MATCH (x) WHERE x:Person&Admin RETURN count(*) AS c"),
        1.0
    );
    assert_eq!(n("MATCH (x) WHERE x:!Software RETURN count(*) AS c"), 2.0);
    // A single label is unchanged.
    assert_eq!(n("MATCH (x) WHERE x:Person RETURN count(*) AS c"), 2.0);
}

/// A reverse-correlated COUNT/EXISTS subquery — the outer variable is the hop's
/// LANDING (`COUNT { (m)-[:R]->(n) }`), so the body traverses from the bound
/// endpoint backward. In-degree, incoming direction, and a local-node label all
/// resolve correctly.
#[test]
fn reverse_correlated_subquery() {
    let nd = concat!(
        "{\"id\":\"n0\",\"labels\":[\"Node\"],\"props\":{\"name\":\"n0\"}}\n",
        "{\"id\":\"n1\",\"labels\":[\"Node\"],\"props\":{\"name\":\"n1\"}}\n",
        "{\"id\":\"n2\",\"labels\":[\"Node\"],\"props\":{\"name\":\"n2\"}}\n",
        "{\"id\":\"e1\",\"from\":\"n0\",\"to\":\"n1\",\"type\":\"R\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"n0\",\"to\":\"n1\",\"type\":\"R\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"n0\",\"to\":\"n2\",\"type\":\"R\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    // in-degree of n1 = 2.
    assert_eq!(
        n("MATCH (n:Node) WHERE n.name='n1' RETURN COUNT { (m)-[:R]->(n) } AS c"),
        2.0
    );
    // out-degree of n0 via incoming arrow at the local node = 3.
    assert_eq!(
        n("MATCH (n:Node) WHERE n.name='n0' RETURN COUNT { (m)<-[:R]-(n) } AS c"),
        3.0
    );
    // local-node label filter narrows the reverse hop.
    assert_eq!(
        n("MATCH (n:Node) WHERE n.name='n1' RETURN COUNT { (m:Node)-[:R]->(n) } AS c"),
        2.0
    );
}

/// A single-edge parenthesized subpath group `((x)-[e:R]->(y)){n,m}(t)` lowers
/// to a variable-length hop to the endpoint (endpoint-only; group vars ignored).
#[test]
fn subpath_group_single_edge() {
    // chain a -> b -> c -> d
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"N\"],\"props\":{\"id\":\"a\"}}\n",
        "{\"id\":\"b\",\"labels\":[\"N\"],\"props\":{\"id\":\"b\"}}\n",
        "{\"id\":\"c\",\"labels\":[\"N\"],\"props\":{\"id\":\"c\"}}\n",
        "{\"id\":\"d\",\"labels\":[\"N\"],\"props\":{\"id\":\"d\"}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"R\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"b\",\"to\":\"c\",\"type\":\"R\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"c\",\"to\":\"d\",\"type\":\"R\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let ids = |q: &str| -> Vec<String> {
        let mut v: Vec<String> = run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| format!("{:?}", r[0]))
            .collect();
        v.sort();
        v
    };
    // 1..2 reps from a: b (1), c (2).
    assert_eq!(
        ids("MATCH (s:N {id:'a'}) ((x)-[e:R]->(y)){1,2} (t) RETURN t.id AS id"),
        vec!["Str(\"b\")", "Str(\"c\")"]
    );
    // Anonymous inner nodes + exact {2}: only c.
    assert_eq!(
        ids("MATCH (s:N {id:'a'}) (()-[:R]->()){2} (t) RETURN t.id AS id"),
        vec!["Str(\"c\")"]
    );
    // Unanchored group: every 1-rep landing = b, c, d.
    assert_eq!(
        ids("MATCH ((x)-[:R]->(y)){1,1} (t) RETURN t.id AS id"),
        vec!["Str(\"b\")", "Str(\"c\")", "Str(\"d\")"]
    );
}

// --- part 3.8: string functions (E4a) ---

/// upper/lower/trim/length/substring/replace on alice's name — hand-computed.
#[test]
fn string_functions() {
    let store = social();
    let q = "MATCH (p:Person) WHERE p.name = 'alice' RETURN \
                 upper(p.name) AS u, char_length(p.name) AS l, substring(p.name, 1, 3) AS sub, \
                 replace(p.name, 'a', 'A') AS rep";
    let out = run(&super::parse(q).unwrap(), &store);
    assert!(matches!(col(&out, 0, "u"), Value::Str(x) if &*x == "ALICE"));
    assert_eq!(num(&col(&out, 0, "l")), 5.0); // "alice"
    assert!(matches!(col(&out, 0, "sub"), Value::Str(x) if &*x == "ali")); // ISO 1-based [1,4)
    assert!(matches!(col(&out, 0, "rep"), Value::Str(x) if &*x == "Alice"));
}

/// String predicates return Bool; a non-string / null argument yields NULL.
#[test]
fn string_predicates_and_null() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name='alice' \
                 RETURN starts_with(p.name,'al') AS s, contains(p.name,'zz') AS c",
        )
        .unwrap(),
        &store,
    );
    assert!(matches!(col(&out, 0, "s"), Value::Bool(true)));
    assert!(matches!(col(&out, 0, "c"), Value::Bool(false)));
    // upper() of a number is now a TYPE ERROR (not a silent NULL) — no implicit coercion.
    assert!(crate::exec::try_run(
        &super::parse("MATCH (p:Person) RETURN upper(p.age) AS bad").unwrap(),
        &store
    )
    .unwrap_err()
    .contains("E_INVALID_VALUE"));
}

/// substring past the end clamps; a negative index is NULL.
#[test]
fn substring_edges() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name='alice' \
                 RETURN substring(p.name, 3) AS tail, substring(p.name, 10) AS past",
        )
        .unwrap(),
        &store,
    );
    assert!(matches!(col(&out, 0, "tail"), Value::Str(x) if &*x == "ice")); // ISO 1-based, from unit 2
    assert!(matches!(col(&out, 0, "past"), Value::Str(x) if x.is_empty())); // clamped
                                                                            // A start <= 0 shrinks the window from the front (SQL semantics), so it
                                                                            // returns the whole string — matching the TS engine, NOT NULL.
    let neg = run(
        &super::parse("MATCH (p:Person) WHERE p.name='alice' RETURN substring(p.name, -1) AS x")
            .unwrap(),
        &store,
    );
    assert!(matches!(col(&neg, 0, "x"), Value::Str(s) if &*s == "alice"));
}

/// An OPTIONAL-MISS node reaching `IS [NOT] NULL` — the `u32::MAX` sentinel. Item 405's
/// presence fast path reads the property column by the node id, so the sentinel must be tested
/// BEFORE it indexes the column, which it would run far past. Nothing in the suite produced that
/// shape: deleting the guard left all 1,122 tests green, and the mutant SURVIVED. It is a panic
/// waiting for an OPTIONAL query, not a wrong answer, which is why no answer-comparing test
/// found it.
#[test]
fn an_optional_miss_reaching_is_null_does_not_index_by_the_sentinel() {
    let store = social(); // carol has no outgoing KNOWS, so her `b` is the miss
                          // The predicate is PROJECTED rather than filtered: `WHERE` inside OPTIONAL MATCH is not
                          // supported yet, and projecting it routes the sentinel through the same `IsNull` arm.
    let q = "MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(b) \
             RETURN a.name AS an, b.name IS NULL AS gone, b.name IS NOT NULL AS here";
    let out = run(&super::parse(q).unwrap(), &store);
    let mut seen: Vec<String> = out
        .rows
        .iter()
        .map(|r| format!("{:?}|{:?}|{:?}", r[0], r[1], r[2]))
        .collect();
    seen.sort();

    // Every row must be a definite TRUE/FALSE pair, never NULL, and the two must disagree —
    // which a polarity flip cannot satisfy and an unguarded sentinel cannot reach at all.
    assert_eq!(seen.len(), 4, "expected 4 rows, got {seen:?}");
    assert!(
        seen.iter()
            .any(|r| r.starts_with("Str(\"carol\")|Bool(true)|Bool(false)")),
        "carol's optional miss must read NULL: {seen:?}"
    );
    assert_eq!(
        seen.iter()
            .filter(|r| r.contains("Bool(false)|Bool(true)"))
            .count(),
        3,
        "the three matched rows must read NOT NULL: {seen:?}"
    );
}

/// OPTIONAL MATCH is a left-outer hop: a node with no matching neighbour survives
/// with the optional variable NULL; `count(x)` skips those nulls.
#[test]
fn optional_match_left_outer() {
    let store = social(); // alice-KNOWS->bob, alice-KNOWS->carol, bob-KNOWS->carol
    let q = "MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(b) RETURN a.name AS an, b.name AS bn";
    let out = run(&super::parse(q).unwrap(), &store);
    // carol has no outgoing KNOWS → one row (carol, null).
    let mut pairs: Vec<(String, Option<String>)> = out
        .rows
        .iter()
        .map(|r| {
            let a = match &r[0] {
                Value::Str(s) => s.to_string(),
                o => format!("{o:?}"),
            };
            let b = match &r[1] {
                Value::Str(s) => Some(s.to_string()),
                Value::Null => None,
                o => Some(format!("{o:?}")),
            };
            (a, b)
        })
        .collect();
    pairs.sort();
    assert_eq!(
        pairs,
        vec![
            ("alice".into(), Some("bob".into())),
            ("alice".into(), Some("carol".into())),
            ("bob".into(), Some("carol".into())),
            ("carol".into(), None), // left-outer: kept with NULL
        ]
    );
    // count(x) over the optional skips the null (carol → 0).
    let counts = run(
        &super::parse(
            "MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(b) RETURN a.name AS an, count(b) AS c",
        )
        .unwrap(),
        &store,
    );
    let carol = counts
        .rows
        .iter()
        .find(|r| matches!(&r[0], Value::Str(s) if &**s == "carol"))
        .unwrap();
    assert!(matches!(carol[1], Value::Num(x) if x == 0.0));
}

/// `UNION` concatenates two query arms' rows and dedups; `UNION ALL` keeps dups;
/// the result's column names come from the LEFT arm.
#[test]
fn union_and_union_all() {
    let mut b = Builder::default();
    b.node(&["P"], &[("v", s("a"))]);
    b.node(&["P"], &[("v", s("a"))]); // duplicate value
    b.node(&["Q"], &[("v", s("b"))]);
    let store = b.build();
    let vals = |q: &str| -> Vec<String> {
        let mut v: Vec<String> = run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| match &r[0] {
                Value::Str(s) => s.to_string(),
                o => format!("{o:?}"),
            })
            .collect();
        v.sort();
        v
    };
    // UNION dedups: {a, a} ∪ {b} → [a, b].
    assert_eq!(
        vals("MATCH (p:P) RETURN p.v AS x UNION MATCH (q:Q) RETURN q.v AS x"),
        vec!["a", "b"]
    );
    // UNION ALL keeps every row: a, a, b.
    assert_eq!(
        vals("MATCH (p:P) RETURN p.v AS x UNION ALL MATCH (q:Q) RETURN q.v AS x"),
        vec!["a", "a", "b"]
    );
    // Column names come from the LEFT arm even if the right differs.
    assert_eq!(
        run(
            &super::parse("MATCH (p:P) RETURN p.v AS x UNION MATCH (q:Q) RETURN q.v AS y").unwrap(),
            &store
        )
        .names,
        vec!["x".to_string()]
    );
}

/// `collect_list(x)` gathers a group's values into a list in row order, SKIPPING
/// nulls (the TS engine's semantics — distinct from Gremlin fold, which keeps them).
#[test]
fn collect_list_aggregate_skips_nulls() {
    let mut b = Builder::default();
    // dept eng: ages 1, (null), 3 ; dept ops: age 5
    b.node(&["P"], &[("d", s("eng")), ("age", n(1.0))]);
    b.node(&["P"], &[("d", s("eng"))]); // no age → null, dropped by collect_list
    b.node(&["P"], &[("d", s("eng")), ("age", n(3.0))]);
    b.node(&["P"], &[("d", s("ops")), ("age", n(5.0))]);
    let store = b.build();
    let out = run(
        &super::parse("MATCH (p:P) RETURN p.d AS d, collect_list(p.age) AS ages ORDER BY d")
            .unwrap(),
        &store,
    );
    // Groups ordered by d: eng then ops. eng's list is [1, 3] (null skipped).
    let list = |r: usize| match &out.rows[r][1] {
        Value::List(v) => v
            .iter()
            .map(|x| match x {
                Value::Num(n) => *n,
                _ => f64::NAN,
            })
            .collect::<Vec<_>>(),
        _ => panic!("expected a list"),
    };
    assert_eq!(list(0), vec![1.0, 3.0]);
    assert_eq!(list(1), vec![5.0]);
    // `collect` is a superset alias for the same thing.
    assert!(super::parse("MATCH (p:P) RETURN collect(p.age) AS a").is_ok());
}

/// ORDER BY can sort by an UNPROJECTED expression (`ORDER BY n.age` when only
/// `n.name` is returned) — projected as a hidden column, sorted, then dropped.
#[test]
fn order_by_unprojected_expression() {
    let mut b = Builder::default();
    for (nm, age) in [("c", 3.0), ("a", 1.0), ("b", 2.0)] {
        b.node(&["P"], &[("name", s(nm)), ("age", n(age))]);
    }
    let store = b.build();
    let names = |q: &str| -> Vec<String> {
        run(&super::parse(q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| match &r[0] {
                Value::Str(s) => s.to_string(),
                o => format!("{o:?}"),
            })
            .collect()
    };
    // Sort by the unprojected age; only name is returned.
    assert_eq!(
        names("MATCH (p:P) RETURN p.name AS nm ORDER BY p.age"),
        vec!["a", "b", "c"]
    );
    assert_eq!(
        names("MATCH (p:P) RETURN p.name AS nm ORDER BY p.age DESC"),
        vec!["c", "b", "a"]
    );
    // The output is exactly the returned column (hidden sort column dropped).
    assert_eq!(
        run(
            &super::parse("MATCH (p:P) RETURN p.name AS nm ORDER BY p.age").unwrap(),
            &store
        )
        .names,
        vec!["nm".to_string()]
    );
}

/// `RETURN r` (a bound edge) renders the TS engine's edge element map —
/// `{id, from, to, labels, properties}`.
#[test]
fn return_edge_renders_element_map() {
    let store = social();
    let out = run(
        &super::parse("MATCH (a:Person {name:'alice'})-[r:KNOWS]->(b) RETURN r").unwrap(),
        &store,
    );
    let Value::Map(m) = &out.rows[0][0] else {
        panic!("expected an edge map, got {:?}", out.rows[0][0]);
    };
    let keys: Vec<&str> = m
        .iter()
        .map(|(k, _)| match k {
            Value::Str(s) => s.as_ref(),
            _ => "?",
        })
        .collect();
    assert_eq!(keys, vec!["id", "from", "to", "labels", "properties"]);
    // labels is a list carrying the edge type.
    assert!(matches!(&m[3].1, Value::List(l) if matches!(&l[0], Value::Str(s) if &**s == "KNOWS")));
}

/// `RETURN *` projects every bound variable, in slot (declaration) order, each
/// column named for its variable.
#[test]
fn return_star_expands_bound_vars() {
    let store = social();
    // Two bound node vars → two columns, `a` then `b`, both node maps.
    let out = run(
        &super::parse("MATCH (a:Person {name:'alice'})-[:KNOWS]->(b) RETURN *").unwrap(),
        &store,
    );
    assert_eq!(out.names, vec!["a".to_string(), "b".to_string()]);
    assert!(out
        .rows
        .iter()
        .all(|r| matches!(&r[0], Value::Map(_)) && matches!(&r[1], Value::Map(_))));
    // `*` composes with an explicit item.
    let out2 = run(
        &super::parse("MATCH (n:Person) RETURN *, n.name AS nm").unwrap(),
        &store,
    );
    assert_eq!(out2.names, vec!["n".to_string(), "nm".to_string()]);
}

/// `RETURN n` (a bare node binding) renders the element MAP the TS engine produces —
/// `{id, labels(sorted), properties(sorted)}` — not the bare node id.
#[test]
fn return_node_renders_element_map() {
    let store = social();
    let out = run(
        &super::parse("MATCH (p:Person {name:'alice'}) RETURN p").unwrap(),
        &store,
    );
    let Value::Map(m) = &out.rows[0][0] else {
        panic!("expected a node map, got {:?}", out.rows[0][0]);
    };
    // Top-level keys, in order.
    let keys: Vec<&str> = m
        .iter()
        .map(|(k, _)| match k {
            Value::Str(s) => s.as_ref(),
            _ => "?",
        })
        .collect();
    assert_eq!(keys, vec!["id", "labels", "properties"]);
    // labels is a List; properties is a Map carrying name='alice'.
    assert!(
        matches!(&m[1].1, Value::List(l) if matches!(&l[0], Value::Str(s) if &**s == "Person"))
    );
    let Value::Map(props) = &m[2].1 else {
        panic!("properties must be a map")
    };
    assert!(props
            .iter()
            .any(|(k, v)| matches!((k, v), (Value::Str(k), Value::Str(v)) if &**k == "name" && &**v == "alice")));
}

/// An untyped relationship `-[r]->` / `-[]->` traverses edges of ANY type;
/// `alice` has one KNOWS and one WORKS_ON out-edge, so untyped sees both while a
/// `:KNOWS` hop sees only one.
#[test]
fn untyped_relationship_traverses_all_types() {
    let store = social();
    let names = |q: &str| {
        let out = run(&super::parse(q).unwrap(), &store);
        let i = out.names.iter().position(|n| n == "n").expect("column n");
        let mut v: Vec<String> = out
            .rows
            .iter()
            .filter_map(|r| match &r[i] {
                Value::Str(s) => Some(s.to_string()),
                _ => None,
            })
            .collect();
        v.sort();
        v
    };
    // Bare-variable and empty-bracket untyped forms both traverse everything.
    assert_eq!(
        names("MATCH (a:Person {name:'alice'})-[r]->(b) RETURN b.name AS n"),
        vec!["bob", "carol", "graphdb"],
    );
    assert_eq!(
        names("MATCH (a:Person {name:'alice'})-[]->(b) RETURN b.name AS n"),
        vec!["bob", "carol", "graphdb"],
    );
    // A typed hop is narrower.
    assert_eq!(
        names("MATCH (a:Person {name:'alice'})-[:KNOWS]->(b) RETURN b.name AS n"),
        vec!["bob", "carol"],
    );
}

/// Parsed `upper(p.name)` matches the hand-built Call.
#[test]
fn string_fn_parse_matches_hand() {
    use crate::ir::{Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "u".into(),
        Expr::Call {
            name: "upper".into(),
            args: vec![Expr::Prop {
                slot: 0,
                key: "name".into(),
            }],
        },
    )]);
    assert_same("MATCH (p:Person) RETURN upper(p.name) AS u", &hand, &store);
}

#[test]
fn string_fn_arity_errors() {
    assert!(super::parse("MATCH (p:Person) RETURN upper(p.name, 1) AS x").is_err());
    assert!(super::parse("MATCH (p:Person) RETURN replace(p.name, 'a') AS x").is_err());
}

// --- part 3.9: list literal + list functions (E4b) ---

/// A list literal can hold non-constant elements; size/head/last read it.
#[test]
fn list_literal_and_functions() {
    let store = social();
    let q = "MATCH (p:Person) WHERE p.name='alice' RETURN \
                 size([p.age, 1, 2]) AS n, head([p.age, 1, 2]) AS h, last([p.age, 1, 2]) AS t";
    let out = run(&super::parse(q).unwrap(), &store);
    assert_eq!(num(&col(&out, 0, "n")), 3.0);
    assert_eq!(num(&col(&out, 0, "h")), 30.0); // p.age (alice)
    assert_eq!(num(&col(&out, 0, "t")), 2.0);
}

/// Empty list: size 0, head/last NULL. A list fn on a non-list is NULL.
#[test]
fn empty_list_and_non_list() {
    let store = social();
    let out = run(
        &super::parse(
            "MATCH (p:Person) WHERE p.name='alice' \
                 RETURN size([]) AS z, head([]) AS h",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(num(&col(&out, 0, "z")), 0.0);
    assert!(col(&out, 0, "h").is_null());
    // size() of a number is now a TYPE ERROR — it is polymorphic over string|list only.
    assert!(crate::exec::try_run(
        &super::parse("MATCH (p:Person) RETURN size(p.age) AS bad").unwrap(),
        &store
    )
    .unwrap_err()
    .contains("E_INVALID_VALUE"));
}

/// Parsed `[p.age, 1]` matches the hand-built `Expr::List`.
#[test]
fn list_literal_parse_matches_hand() {
    use crate::ir::{Expr, Plan};
    let store = social();
    let hand = Plan::Scan {
        label: Some("Person".into()),
    }
    .project(vec![(
        "xs".into(),
        Expr::List {
            items: vec![
                Expr::Prop {
                    slot: 0,
                    key: "age".into(),
                },
                Expr::Lit(n(1.0)),
            ],
        },
    )]);
    assert_same("MATCH (p:Person) RETURN [p.age, 1] AS xs", &hand, &store);
}

// --- part 4: INSERT (write statements) ---

/// Parsed INSERT matches the hand-built `Plan::Insert`: execute both onto
/// fresh stores and confirm they answer the same query identically (and that
/// the insert actually happened).
#[test]
fn insert_parse_matches_hand_plan() {
    use crate::exec::execute;
    use crate::ir::{InsertEdge, InsertNode, Plan};
    let hand = Plan::Insert {
        nodes: vec![
            InsertNode {
                labels: vec!["Person".into()],
                props: vec![("name".into(), s("x")), ("age".into(), n(1.0))],
            },
            InsertNode {
                labels: vec!["Person".into()],
                props: vec![("name".into(), s("y"))],
            },
        ],
        edges: vec![InsertEdge {
            from: 0,
            to: 1,
            etype: "KNOWS".into(),
            props: vec![],
        }],
    };
    let query = "INSERT (a:Person {name: 'x', age: 1})-[:KNOWS]->(b:Person {name: 'y'})";
    let mut st_p = Builder::default().build();
    let mut st_h = Builder::default().build();
    execute(&super::parse(query).unwrap(), &mut st_p).unwrap();
    execute(&hand, &mut st_h).unwrap();
    let probe = "MATCH (a:Person)-[:KNOWS]->(b) RETURN a.name AS a, b.name AS b, a.age AS age";
    let pp = super::parse(probe).unwrap();
    assert_eq!(bag(&run(&pp, &st_p)), bag(&run(&pp, &st_h)));
    assert_eq!(run(&pp, &st_p).rows.len(), 1); // the insert happened
}

/// A repeated variable references the same node, not a new one: `(a) … , (a)…`
/// creates ONE `a`.
#[test]
fn insert_reuses_variable() {
    use crate::exec::execute;
    let mut store = Builder::default().build();
    execute(
        &super::parse("INSERT (a:P {name: 'a'}), (a)-[:R]->(b:P {name: 'b'})").unwrap(),
        &mut store,
    )
    .unwrap();
    let edge = run(
        &super::parse("MATCH (x:P)-[:R]->(y) RETURN x.name AS x, y.name AS y").unwrap(),
        &store,
    );
    assert_eq!(edge.rows.len(), 1);
    let cnt = run(
        &super::parse("MATCH (p:P) RETURN count(*) AS c").unwrap(),
        &store,
    );
    assert_eq!(num(&col(&cnt, 0, "c")), 2.0); // a reused, not duplicated
}

#[test]
fn insert_errors() {
    assert!(super::parse("INSERT (a:P)-[:R]-(b:P)").is_err()); // undirected
    assert!(super::parse("INSERT (a:P {n: 1}), (a:P {n: 2})").is_err()); // redefine var
}

// --- part 5: SET / REMOVE (update statements) ---

/// Parsed SET/REMOVE matches the hand-built `Plan::Update`: run both onto
/// fresh copies and confirm the resulting property reads agree.
#[test]
fn update_parse_matches_hand_plan() {
    use crate::exec::execute;
    use crate::ir::{Expr, Plan, SetOp};
    let hand = Plan::Update {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .filter(Expr::Compare {
                op: crate::ir::CompareOp::Eq,
                left: Box::new(Expr::Prop {
                    slot: 0,
                    key: "name".into(),
                }),
                right: Box::new(Expr::Lit(s("alice"))),
            }),
        ),
        ops: vec![
            SetOp::Set {
                slot: 0,
                key: "age".into(),
                value: Expr::Lit(n(41.0)),
            },
            SetOp::Remove {
                slot: 0,
                key: "name".into(),
            },
        ],
    };
    let query = "MATCH (p:Person) WHERE p.name = 'alice' SET p.age = 41 REMOVE p.name";
    let mut st_p = social();
    let mut st_h = social();
    execute(&super::parse(query).unwrap(), &mut st_p).unwrap();
    execute(&hand, &mut st_h).unwrap();
    // Compare the whole Person table (age + name) between the two stores.
    let probe = "MATCH (p:Person) RETURN p.age AS age, p.name AS name";
    let pp = super::parse(probe).unwrap();
    assert_eq!(bag(&run(&pp, &st_p)), bag(&run(&pp, &st_h)));
}

/// SET only touches WHERE-matched rows; others are unchanged (hand-computed:
/// only alice's age becomes 100).
#[test]
fn update_respects_where() {
    use crate::exec::execute;
    let mut store = social();
    execute(
        &super::parse("MATCH (p:Person) WHERE p.name = 'alice' SET p.age = 100").unwrap(),
        &mut store,
    )
    .unwrap();
    let out = run(
        &super::parse("MATCH (p:Person) RETURN p.name AS name, p.age AS age").unwrap(),
        &store,
    );
    let mut got: Vec<(String, f64)> = out
        .rows
        .iter()
        .map(|r| match (&r[0], &r[1]) {
            (Value::Str(nm), Value::Num(a)) => (nm.to_string(), *a),
            _ => panic!("shape"),
        })
        .collect();
    got.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        got,
        vec![
            ("alice".into(), 100.0),
            ("bob".into(), 25.0),
            ("carol".into(), 40.0)
        ]
    );
}

/// The null policy: `SET x = null` STORES a present null (has_prop true, reads
/// null); `REMOVE x` makes it absent (has_prop false). Distinct operations.
#[test]
fn set_null_stores_remove_deletes() {
    use crate::exec::execute;
    let mut store = social();
    // node 0 = alice. SET a present null on 'age', remove 'name'.
    execute(
        &super::parse("MATCH (p:Person) WHERE p.name = 'alice' SET p.age = null").unwrap(),
        &mut store,
    )
    .unwrap();
    assert!(store.has_prop(0, "age")); // present…
    assert!(store.prop(0, "age").is_null()); // …but null
    execute(
        &super::parse("MATCH (p:Person) WHERE p.age = 25 REMOVE p.age").unwrap(),
        &mut store,
    )
    .unwrap();
    // bob (age 25) had age removed → absent
    assert!(!store.has_prop(1, "age"));
}

#[test]
fn update_errors_on_unknown_var() {
    assert!(super::parse("MATCH (p:Person) SET q.age = 1").is_err());
}

// --- part 6: _MERGE (keyed upsert) ---

fn user_store() -> Store {
    let mut st = Builder::default().build();
    st.create_unique_constraint("User", &["email"]).unwrap();
    st
}
fn merge(store: &mut Store, q: &str) -> Result<(), String> {
    crate::exec::execute(&super::parse(q).unwrap(), store).map(|_| ())
}

/// Create path: absent key → node created with all pattern props.
#[test]
fn merge_creates_when_absent() {
    let mut st = user_store();
    merge(&mut st, "_MERGE (u:User {email: 'a', name: 'A'})").unwrap();
    assert_eq!(st.nodes_with_label("User").len(), 1);
    assert!(matches!(st.prop(0, "email"), Value::Str(x) if &*x == "a"));
    assert!(matches!(st.prop(0, "name"), Value::Str(x) if &*x == "A"));
}

/// Idempotence + default clobber: a second _MERGE on the same key updates the
/// SAME node, clobbering the non-key payload to the new pattern value.
#[test]
fn merge_is_idempotent_and_clobbers_payload() {
    let mut st = user_store();
    merge(&mut st, "_MERGE (u:User {email: 'a', name: 'A'})").unwrap();
    merge(&mut st, "_MERGE (u:User {email: 'a', name: 'B'})").unwrap();
    assert_eq!(st.nodes_with_label("User").len(), 1); // no duplicate
    assert!(matches!(st.prop(0, "name"), Value::Str(x) if &*x == "B")); // clobbered
}

/// `_ON_CREATE SET` fires only on create; `_ON_UPDATE SET` REPLACES the
/// default clobber (so the pattern payload is NOT re-clobbered on update).
#[test]
fn merge_on_create_and_on_update_dispositions() {
    let mut st = user_store();
    merge(
        &mut st,
        "_MERGE (u:User {email: 'a', name: 'A'}) _ON_CREATE SET u.created = true",
    )
    .unwrap();
    assert!(matches!(st.prop(0, "created"), Value::Bool(true)));
    // update with a new name, but _ON_UPDATE replaces the default: name stays
    // 'A', only seen is written; created stays (on_create didn't re-fire).
    merge(
        &mut st,
        "_MERGE (u:User {email: 'a', name: 'C'}) _ON_UPDATE SET u.seen = 1",
    )
    .unwrap();
    assert!(matches!(st.prop(0, "name"), Value::Str(x) if &*x == "A")); // NOT clobbered
    assert!(matches!(st.prop(0, "seen"), Value::Num(x) if x == 1.0));
    assert!(matches!(st.prop(0, "created"), Value::Bool(true))); // survived
}

/// A WHERE-gated `_ON_UPDATE` whose predicate is false is a no-op (not an
/// error): the existing value is left untouched.
#[test]
fn merge_on_update_where_gate_false_is_noop() {
    let mut st = user_store();
    merge(&mut st, "_MERGE (u:User {email: 'a', name: 'A'})").unwrap();
    merge(&mut st, "MATCH (u:User) SET u.version = 5").ok(); // seed a version
                                                             // incoming version 3 is not newer → gate false → name unchanged.
    merge(
        &mut st,
        "_MERGE (u:User {email: 'a'}) _ON_UPDATE SET u.name = 'Z' WHERE u.version < 3",
    )
    .unwrap();
    assert!(matches!(st.prop(0, "name"), Value::Str(x) if &*x == "A"));
}

/// `_ON_UPDATE_NOTHING` leaves the existing node untouched.
#[test]
fn merge_on_update_nothing() {
    let mut st = user_store();
    merge(&mut st, "_MERGE (u:User {email: 'a', name: 'A'})").unwrap();
    merge(
        &mut st,
        "_MERGE (u:User {email: 'a', name: 'X'}) _ON_UPDATE_NOTHING",
    )
    .unwrap();
    assert!(matches!(st.prop(0, "name"), Value::Str(x) if &*x == "A"));
}

/// `_MERGE` on a label with no applicable unique constraint errors.
#[test]
fn merge_without_constraint_errors() {
    let mut st = Builder::default().build(); // no constraint
    assert!(merge(&mut st, "_MERGE (u:User {email: 'a'})").is_err());
}

/// A two-label store (`User.id`, `Team.id` unique) with one vertex of each,
/// for the edge-form `_MERGE` tests.
fn edge_merge_store() -> Store {
    let mut st = Builder::default().build();
    st.create_unique_constraint("User", &["id"]).unwrap();
    st.create_unique_constraint("Team", &["id"]).unwrap();
    merge_all(&mut st, "INSERT (:User {id: 'u1'}), (:Team {id: 't1'})");
    st
}
fn merge_all(store: &mut Store, q: &str) {
    crate::exec::execute(&super::parse(q).unwrap(), store).unwrap();
}

/// Edge `_MERGE`: absent → the edge is created between the two key-matched
/// endpoints with its inline props, then `_ON_CREATE` fires on the edge.
#[test]
fn merge_edge_creates_between_key_matched_endpoints() {
    let mut st = edge_merge_store();
    merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER {since: 1}]->(t:Team {id:'t1'}) \
             _ON_CREATE SET m.role = 'admin'",
    )
    .unwrap();
    assert_eq!(st.edge_count(), 1);
    assert!(matches!(st.edge_prop(0, "since"), Value::Num(x) if x == 1.0));
    assert!(matches!(st.edge_prop(0, "role"), Value::Str(x) if &*x == "admin"));
}

/// Idempotent + default clobber of edge props; `_ON_CREATE` does NOT re-fire.
#[test]
fn merge_edge_is_idempotent_and_clobbers_props() {
    let mut st = edge_merge_store();
    merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER {since: 1}]->(t:Team {id:'t1'}) \
             _ON_CREATE SET m.role = 'admin'",
    )
    .unwrap();
    merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER {since: 2}]->(t:Team {id:'t1'})",
    )
    .unwrap();
    assert_eq!(st.edge_count(), 1); // no duplicate edge
    assert!(matches!(st.edge_prop(0, "since"), Value::Num(x) if x == 2.0)); // clobbered
    assert!(matches!(st.edge_prop(0, "role"), Value::Str(x) if &*x == "admin"));
    // on_create kept
}

/// `_ON_UPDATE SET … WHERE p` gates the edge update; a false gate is a no-op.
#[test]
fn merge_edge_on_update_where_gate() {
    let mut st = edge_merge_store();
    merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER {v: 1}]->(t:Team {id:'t1'})",
    )
    .unwrap();
    // Gate true → applies.
    merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER]->(t:Team {id:'t1'}) \
             _ON_UPDATE SET m.v = 9 WHERE m.v < 9",
    )
    .unwrap();
    assert!(matches!(st.edge_prop(0, "v"), Value::Num(x) if x == 9.0));
    // Gate false → no-op.
    merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER]->(t:Team {id:'t1'}) \
             _ON_UPDATE SET m.v = 2 WHERE m.v < 2",
    )
    .unwrap();
    assert!(matches!(st.edge_prop(0, "v"), Value::Num(x) if x == 9.0));
}

/// A missing endpoint (its key matches no vertex) is an error, not a silent
/// create — and it leaves no edge behind.
#[test]
fn merge_edge_missing_endpoint_errors() {
    let mut st = edge_merge_store();
    assert!(merge(
        &mut st,
        "_MERGE (u:User {id:'u1'})-[m:MEMBER]->(t:Team {id:'nope'})"
    )
    .is_err());
    assert_eq!(st.edge_count(), 0);
}

// --- part 7: relationship variables & edge properties (B5c) ---

/// INSERT writes inline edge properties; a bound relationship variable reads
/// them back (`r.weight`) alongside the landed node (`b.name`).
#[test]
fn insert_edge_props_then_read_via_rel_var() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    execute(
        &super::parse("INSERT (a:P {name: 'a'})-[:R {weight: 0.5}]->(b:P {name: 'b'})").unwrap(),
        &mut st,
    )
    .unwrap();
    let out = run(
        &super::parse("MATCH (a:P)-[r:R]->(b) RETURN r.weight AS w, b.name AS who").unwrap(),
        &st,
    );
    assert_eq!(out.rows.len(), 1);
    assert_eq!(num(&col(&out, 0, "w")), 0.5);
    assert!(matches!(col(&out, 0, "who"), Value::Str(x) if &*x == "b"));
}

/// An edge property present on SOME edges must not use the all-present raw
/// `Col::Num` fast path — the reader falls back to the null-carrying column, so
/// the missing cell reads NULL (and is dropped by a numeric filter).
#[test]
fn edge_property_partly_present_reads_null() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    execute(
        &super::parse(
            "INSERT (a:P {name: 'a'})-[:R {w: 0.5}]->(b:P {name: 'b'}), \
                 (a)-[:R]->(c:P {name: 'c'})",
        )
        .unwrap(),
        &mut st,
    )
    .unwrap();
    // Projection: the w-less edge reads NULL, not a panic or a stale 0.
    let out = run(
        &super::parse("MATCH (a:P)-[r:R]->(b) RETURN b.name AS who, r.w AS w").unwrap(),
        &st,
    );
    let mut got: Vec<(String, Value)> = out
        .rows
        .iter()
        .map(|r| match (&r[0], &r[1]) {
            (Value::Str(s), w) => (s.to_string(), w.clone()),
            _ => panic!(),
        })
        .collect();
    got.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(got[0].0, "b");
    assert_eq!(num(&got[0].1), 0.5);
    assert_eq!(got[1].0, "c");
    assert!(got[1].1.is_null());
    // Filter: `r.w > 0.4` keeps only the present-and-matching edge.
    let out = run(
        &super::parse("MATCH (a:P)-[r:R]->(b) WHERE r.w > 0.4 RETURN count(*) AS c").unwrap(),
        &st,
    );
    assert_eq!(num(&col(&out, 0, "c")), 1.0);
}

/// WHERE on an edge property filters edges: only the 0.5 edge passes `> 0.4`.
#[test]
fn where_on_edge_property() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    execute(
        &super::parse(
            "INSERT (a:P {name: 'a'})-[:R {w: 0.5}]->(b:P {name: 'b'}), \
                 (a)-[:R {w: 0.2}]->(c:P {name: 'c'})",
        )
        .unwrap(),
        &mut st,
    )
    .unwrap();
    let out = run(
        &super::parse("MATCH (a:P)-[r:R]->(b) WHERE r.w > 0.4 RETURN b.name AS who").unwrap(),
        &st,
    );
    let got: Vec<String> = out
        .rows
        .iter()
        .map(|r| match &r[0] {
            Value::Str(x) => x.to_string(),
            _ => panic!(),
        })
        .collect();
    assert_eq!(got, vec!["b"]);
}

/// SET on a bound relationship writes an EDGE property.
#[test]
fn set_edge_property_via_rel_var() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    execute(
        &super::parse("INSERT (a:P {name: 'a'})-[:R {w: 1}]->(b:P {name: 'b'})").unwrap(),
        &mut st,
    )
    .unwrap();
    execute(
        &super::parse("MATCH (a:P)-[r:R]->(b) SET r.w = 9").unwrap(),
        &mut st,
    )
    .unwrap();
    let out = run(
        &super::parse("MATCH (a:P)-[r:R]->(b) RETURN r.w AS w").unwrap(),
        &st,
    );
    assert_eq!(num(&col(&out, 0, "w")), 9.0);
}

/// An inline edge property in a MATCH pattern is a match filter on the edge.
#[test]
fn inline_edge_prop_is_a_match_filter() {
    use crate::exec::execute;
    let mut st = Builder::default().build();
    execute(
        &super::parse(
            "INSERT (a:P {name: 'a'})-[:R {w: 0.5}]->(b:P {name: 'b'}), \
                 (a)-[:R {w: 0.2}]->(c:P {name: 'c'})",
        )
        .unwrap(),
        &mut st,
    )
    .unwrap();
    let out = run(
        &super::parse("MATCH (a:P)-[r:R {w: 0.5}]->(b) RETURN b.name AS who").unwrap(),
        &st,
    );
    let got: Vec<String> = out
        .rows
        .iter()
        .map(|r| match &r[0] {
            Value::Str(x) => x.to_string(),
            _ => panic!(),
        })
        .collect();
    assert_eq!(got, vec!["b"]);
}

/// A bound relationship read lowers to `expand_edge` — cross-check vs the hand
/// plan (edge at slot 1, node at slot 2).
#[test]
fn rel_var_read_matches_hand_plan() {
    use crate::exec::execute;
    use crate::ir::{Expr, Plan};
    let mut st = Builder::default().build();
    execute(
        &super::parse("INSERT (a:P {name: 'a'})-[:R {w: 0.5}]->(b:P {name: 'b'})").unwrap(),
        &mut st,
    )
    .unwrap();
    let hand = Plan::Scan {
        label: Some("P".into()),
    }
    .expand_edge(0, crate::ir::Dir::Out, &["R".to_string()])
    .project(vec![(
        "w".into(),
        Expr::Prop {
            slot: 1,
            key: "w".into(),
        },
    )]);
    assert_same("MATCH (a:P)-[r:R]->(b) RETURN r.w AS w", &hand, &st);
}

/// Inline element-pattern predicate `(n WHERE …)` — the ISO inline WHERE inside a node
/// pattern — now works in the parser positions that used to reject it (byte-identical to
/// the TS engine; see the differential fuzzer, which generates these). Each is a plain
/// filter equivalent to a trailing WHERE.
#[test]
fn inline_where_on_continuing_match_start() {
    let store = social();
    // The bound start `p` re-referenced with an inline WHERE filters the working table:
    // only alice(30)/carol(40) pass age>28; alice KNOWS bob+carol, carol knows no one.
    let r = run(
        &super::parse(
            "MATCH (p:Person) MATCH (p WHERE p.age > 28)-[:KNOWS]->(x:Person) RETURN x.name AS n",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(bag(&r), vec!["n=Str(\"bob\");", "n=Str(\"carol\");"]);
}

#[test]
fn inline_where_on_call_subquery_start() {
    let store = social();
    let r = run(
        &super::parse(
            "MATCH (p:Person) CALL (p) { MATCH (p WHERE p.age > 28)-[:KNOWS]->(x) \
             RETURN x.name AS xn } RETURN p.name AS pn, xn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&r),
        vec![
            "pn=Str(\"alice\");xn=Str(\"bob\");",
            "pn=Str(\"alice\");xn=Str(\"carol\");",
        ]
    );
}

#[test]
fn inline_where_on_shortest_path_source() {
    let store = social();
    // Sources with age>28 (alice, carol) seed the shortest walk; only alice reaches anyone.
    let r = run(
        &super::parse(
            "MATCH sp = ANY SHORTEST (a:Person WHERE a.age > 28)-[:KNOWS]->+(b:Person) \
             RETURN a.name AS an, b.name AS bn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&r),
        vec![
            "an=Str(\"alice\");bn=Str(\"bob\");",
            "an=Str(\"alice\");bn=Str(\"carol\");",
        ]
    );
}

#[test]
fn inline_where_on_shortest_path_endpoint() {
    let store = social();
    // Endpoints with age>28 (only carol); reachable from alice and bob.
    let r = run(
        &super::parse(
            "MATCH sp = ANY SHORTEST (a:Person)-[:KNOWS]->+(b:Person WHERE b.age > 28) \
             RETURN a.name AS an, b.name AS bn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&r),
        vec![
            "an=Str(\"alice\");bn=Str(\"carol\");",
            "an=Str(\"bob\");bn=Str(\"carol\");",
        ]
    );
}

#[test]
fn mixed_direction_and_edge_type_subpath_group() {
    // A quantified subpath group whose hops disagree on direction / edge type now works
    // (routed to the per-hop nested-group machinery), byte-identical to TS. Fixture:
    // n1 -E-> n2 -E,F-> n3.
    let nd = "\
{\"type\":\"node\",\"id\":\"1\",\"labels\":[\"T\"],\"properties\":{\"n\":3.0}}
{\"type\":\"node\",\"id\":\"2\",\"labels\":[\"T\"],\"properties\":{\"n\":7.0}}
{\"type\":\"node\",\"id\":\"3\",\"labels\":[\"T\"],\"properties\":{\"n\":5.0}}
{\"type\":\"edge\",\"id\":\"e1\",\"labels\":[\"E\"],\"from\":\"1\",\"to\":\"2\",\"properties\":{}}
{\"type\":\"edge\",\"id\":\"e2\",\"labels\":[\"E\",\"F\"],\"from\":\"2\",\"to\":\"3\",\"properties\":{}}
";
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let count = |q: &str| {
        let rows = run(&super::parse(q).unwrap(), &store);
        assert_eq!(rows.rows.len(), 1, "expected one count row");
        match rows.rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("expected count, got {o:?}"),
        }
    };
    // Mixed EDGE TYPES: x -E-> m -F-> y. Only n1-E->n2-F->n3 qualifies (one rep).
    assert_eq!(
        count("MATCH (a:T)((x)-[:E]->(m)-[:F]->(y)){1,2}(b) RETURN count(*) AS c"),
        1.0
    );
    // Mixed DIRECTIONS with no satisfying trail → zero (parses + runs, not rejected).
    assert_eq!(
        count("MATCH (a:T)((x)-[:E]->(m)<-[:F]-(y)){1,1}(b) RETURN count(*) AS c"),
        0.0
    );
}

#[test]
fn compound_label_on_call_fresh_scan_start() {
    // A compound label expression (`:A&B`) on a CALL fresh-scan start node now works
    // (byte-identical to TS); it seeds one label and residual-filters the rest.
    let nd = "\
{\"type\":\"node\",\"id\":\"1\",\"labels\":[\"T\"],\"properties\":{\"n\":3.0}}
{\"type\":\"node\",\"id\":\"2\",\"labels\":[\"T\",\"U\"],\"properties\":{\"n\":5.0}}
";
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    // Each outer T (2 of them) cross-joins the single T&U node (n=5).
    let r = run(
        &super::parse("MATCH (a:T) CALL (a) { MATCH (q:T&U) RETURN q.n AS qn } RETURN qn AS x")
            .unwrap(),
        &store,
    );
    assert_eq!(bag(&r), vec!["x=Num(5.0);", "x=Num(5.0);"]);
}

#[test]
fn optional_uncorrelated_call_null_fills() {
    let nd = "\
{\"type\":\"node\",\"id\":\"1\",\"labels\":[\"T\"],\"properties\":{\"n\":3.0}}
{\"type\":\"node\",\"id\":\"2\",\"labels\":[\"T\"],\"properties\":{\"n\":7.0}}
";
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    // Non-empty body cross-joins (2 outer × 2 body = 4 rows).
    let full = run(
        &super::parse(
            "MATCH (n:T) OPTIONAL CALL { MATCH (z:T) RETURN z.n AS zn } RETURN n.n AS x, zn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(full.rows.len(), 4);
    // Empty body ⇒ each outer row KEPT with a NULL yield (the OPTIONAL contract).
    let empty = run(
        &super::parse(
            "MATCH (n:T) OPTIONAL CALL { MATCH (z:NOPE) RETURN z.n AS zn } RETURN n.n AS x, zn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&empty),
        vec!["x=Num(3.0);zn=Null;", "x=Num(7.0);zn=Null;"]
    );
}

#[test]
fn inline_where_on_optional_match_landing() {
    let store = social();
    // OPTIONAL MATCH landing predicate: a source whose neighbours all FAIL it null-fills
    // (the left-outer contract) rather than dropping. alice KNOWS bob(25)+carol(40); with
    // `WHERE m.age > 30` only carol passes, so alice → carol. bob KNOWS carol (passes) →
    // bob → carol. carol knows no one → carol → null. (A plain post-filter would wrongly
    // drop alice's non-matching bob row AND every no-match source.)
    let r = run(
        &super::parse(
            "MATCH (p:Person) OPTIONAL MATCH (p)-[:KNOWS]->(m WHERE m.age > 30) \
             RETURN p.name AS pn, m.name AS mn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&r),
        vec![
            "pn=Str(\"alice\");mn=Str(\"carol\");",
            "pn=Str(\"bob\");mn=Str(\"carol\");",
            "pn=Str(\"carol\");mn=Null;",
        ]
    );
}

#[test]
fn inline_where_on_optional_match_landing_all_miss_null_fills() {
    let store = social();
    // The critical case: a source HAS neighbours but NONE satisfy the predicate → the
    // source is KEPT with a null landing (not dropped). No one KNOWS anyone older than 99.
    let r = run(
        &super::parse(
            "MATCH (p:Person) OPTIONAL MATCH (p)-[:KNOWS]->(m WHERE m.age > 99) \
             RETURN p.name AS pn, m.name AS mn",
        )
        .unwrap(),
        &store,
    );
    assert_eq!(
        bag(&r),
        vec![
            "pn=Str(\"alice\");mn=Null;",
            "pn=Str(\"bob\");mn=Null;",
            "pn=Str(\"carol\");mn=Null;",
        ]
    );
}

/// A relationship variable on a variable-length pattern binds the LIST of the walk's
/// edges (the edge trail). The flat `-[r:R]->{n,m}` spelling now produces the SAME result
/// as the equivalent subpath group `((x)-[r:R]->(m)){n,m}` — equivalent spellings must
/// cost the same (CLAUDE.md). Byte-identical to the TS engine (a rel-var over a var-length
/// hop binds the edge list there too; see the @lenke/gql tests).
#[test]
fn rel_var_on_varlength_binds_edge_list() {
    // v1 -R(w=5)-> v2 -R(w=7)-> v3, all label P.
    let nd = "\
{\"type\":\"node\",\"id\":\"1\",\"labels\":[\"P\"],\"properties\":{}}
{\"type\":\"node\",\"id\":\"2\",\"labels\":[\"P\"],\"properties\":{}}
{\"type\":\"node\",\"id\":\"3\",\"labels\":[\"P\"],\"properties\":{}}
{\"type\":\"edge\",\"id\":\"10\",\"from\":\"1\",\"to\":\"2\",\"labels\":[\"R\"],\"properties\":{\"w\":5.0}}
{\"type\":\"edge\",\"id\":\"11\",\"from\":\"2\",\"to\":\"3\",\"labels\":[\"R\"],\"properties\":{\"w\":7.0}}
";
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    // Each probe must give the SAME rows for the flat and the subpath-group spelling.
    for probe in [
        "RETURN size(r) AS x", // edge-list length: 1 or 2 per walk
        "RETURN r[0].w AS x",  // first edge's weight
        "RETURN r.w AS x",     // a bare property read on a LIST is null (both engines)
    ] {
        let flat = bag(&run(
            &super::parse(&format!("MATCH (a:P)-[r:R]->{{1,2}}(b) {probe}")).unwrap(),
            &store,
        ));
        let grp = bag(&run(
            &super::parse(&format!("MATCH (a:P)((x)-[r:R]->(m)){{1,2}}(b) {probe}")).unwrap(),
            &store,
        ));
        assert_eq!(
            flat, grp,
            "flat vs subpath-group spelling diverged on `{probe}`"
        );
    }
    // Concrete: the walks are v1→v2 (size 1), v1→v2→v3 (size 2), v2→v3 (size 1).
    let sizes = bag(&run(
        &super::parse("MATCH (a:P)-[r:R]->{1,2}(b) RETURN size(r) AS x").unwrap(),
        &store,
    ));
    assert_eq!(sizes, vec!["x=Num(1.0);", "x=Num(1.0);", "x=Num(2.0);"]);
}

/// Parsed `_MERGE` matches the hand-built `Plan::Merge` (create + on_update):
/// run both onto fresh constrained stores, confirm identical resulting props.
#[test]
fn merge_parse_matches_hand_plan() {
    use crate::exec::execute;
    use crate::ir::{Expr, MergeUpdate, Plan};
    let hand = Plan::Merge {
        label: "User".into(),
        props: vec![("email".into(), s("a")), ("name".into(), s("A"))],
        on_create: vec![("created".into(), Expr::Lit(Value::Bool(true)))],
        on_update: MergeUpdate::Set {
            assigns: vec![("seen".into(), Expr::Lit(n(1.0)))],
            filter: None,
        },
        tail: None,
    };
    let query = "_MERGE (u:User {email: 'a', name: 'A'}) _ON_CREATE SET u.created = true \
                     _ON_UPDATE SET u.seen = 1";
    let mut st_p = user_store();
    let mut st_h = user_store();
    execute(&super::parse(query).unwrap(), &mut st_p).unwrap();
    execute(&hand, &mut st_h).unwrap();
    let probe = "MATCH (u:User) RETURN u.email AS e, u.name AS nm, u.created AS c";
    let pp = super::parse(probe).unwrap();
    assert_eq!(bag(&run(&pp, &st_p)), bag(&run(&pp, &st_h)));
}

/// `_MERGE (…) RETURN <items>` binds the merged node at slot 0 and projects it — the
/// keyed-upsert twin of `INSERT … RETURN`. The CREATE path returns the created node's
/// values; a second `_MERGE` on the same key (the clobber UPDATE path) returns the
/// updated values, and the store still holds exactly one node (upsert, not insert).
#[test]
fn merge_return_projects_merged_node() {
    use crate::exec::execute;
    let mut st = user_store();

    // CREATE path: the returned row equals reading the created node back.
    let created = execute(
        &super::parse("_MERGE (u:User {email: 'a', name: 'A'}) RETURN u.email, u.name").unwrap(),
        &mut st,
    )
    .unwrap();
    assert_eq!(created.rows.len(), 1);
    let probe = super::parse("MATCH (u:User {email: 'a'}) RETURN u.email, u.name").unwrap();
    assert_eq!(bag(&created), bag(&run(&probe, &st)));

    // UPDATE path (same key, clobber non-key payload): RETURN sees the NEW value.
    let updated = execute(
        &super::parse("_MERGE (u:User {email: 'a', name: 'A2'}) RETURN u.name").unwrap(),
        &mut st,
    )
    .unwrap();
    assert_eq!(updated.rows.len(), 1);
    let probe2 = super::parse("MATCH (u:User {email: 'a'}) RETURN u.name").unwrap();
    assert_eq!(bag(&updated), bag(&run(&probe2, &st)));
    assert_eq!(st.nodes_with_label("User").len(), 1);
}

/// `INSERT (n:…) RETURN n.…` binds the created node into scope so the trailing
/// projection reads it — the engine's first write-then-return path. The
/// returned row equals reading the same node back from the mutated store.
#[test]
fn insert_return_binds_created_node() {
    use crate::exec::execute;
    let mut st = social();
    let out = execute(
        &super::parse("INSERT (n:Person {name: 'z'}) RETURN n.name").unwrap(),
        &mut st,
    )
    .unwrap();
    // Exactly one projected row for the one created node.
    assert_eq!(out.rows.len(), 1);
    // …and it matches reading that node back (proving the bind, not a constant).
    let probe = super::parse("MATCH (n:Person {name: 'z'}) RETURN n.name").unwrap();
    assert_eq!(bag(&out), bag(&run(&probe, &st)));
}

/// The projection may read several properties of the created node.
#[test]
fn insert_return_projects_multiple_props() {
    use crate::exec::execute;
    let mut st = social();
    let out = execute(
        &super::parse("INSERT (n:Person {name: 'newbie', age: 99}) RETURN n.name, n.age").unwrap(),
        &mut st,
    )
    .unwrap();
    assert_eq!(out.rows.len(), 1);
    let probe = super::parse("MATCH (n:Person {name: 'newbie'}) RETURN n.name, n.age").unwrap();
    assert_eq!(bag(&out), bag(&run(&probe, &st)));
}

/// `&`-separated labels create a multi-labelled node (`n:Person&Admin`): the
/// created node answers a MATCH on EITHER label.
#[test]
fn insert_return_multi_label_ampersand() {
    use crate::exec::execute;
    let mut st = social();
    let out = execute(
        &super::parse("INSERT (n:Person&Admin {name: 'root'}) RETURN n.name").unwrap(),
        &mut st,
    )
    .unwrap();
    assert_eq!(out.rows.len(), 1);
    // The node carries BOTH labels — reachable via Admin and via Person.
    let by_admin = super::parse("MATCH (n:Admin) RETURN n.name").unwrap();
    assert_eq!(bag(&out), bag(&run(&by_admin, &st)));
    let by_person = super::parse("MATCH (n:Person {name: 'root'}) RETURN n.name").unwrap();
    assert_eq!(bag(&run(&by_person, &st)), bag(&run(&by_admin, &st)));
}

// --- intermediate-frontier guard ------------------------------------------------
// The `intermediate` frontier ceiling is a native-only anti-runaway bound (the lazy
// pure-TS engine has no materialized frontier, so it ignores it). It must be ENFORCED:
// a multi-segment MATCH whose interim frontier exceeds the limit trips a catchable
// `E_RESOURCE_EXHAUSTED`, not an allocator abort. On the 32-bit wasm build (the CLI) an
// unbounded such allocation aborts the whole module and kills the REPL; enforcing the
// declared ceiling turns it into an error the host can report. Being an anti-runaway
// bound, a query UNDER the limit returns exactly what an unbounded run would.

/// A complete bipartite `A -> B` (`k*k` edges): one Expand materializes a `k*k`-row
/// frontier — the knob under test, in miniature.
fn guard_bipartite(k: usize) -> Store {
    let mut b = Builder::default();
    let a: Vec<_> = (0..k)
        .map(|i| b.node(&["A"], &[("i", n(i as f64))]))
        .collect();
    let bs: Vec<_> = (0..k)
        .map(|i| b.node(&["B"], &[("j", n(i as f64))]))
        .collect();
    for &x in &a {
        for &y in &bs {
            b.edge(x, y, "R");
        }
    }
    b.build()
}

/// A hub `A0 -> {B} -> {C}` whose SINGLE source explodes across a two-hop body — the
/// shape that overruns one block of the streaming `LIMIT` path.
fn guard_hub(b_count: usize, c_per_b: usize) -> Store {
    let mut b = Builder::default();
    let a = b.node(&["A"], &[("i", n(0.0))]);
    let bs: Vec<_> = (0..b_count)
        .map(|i| b.node(&["B"], &[("j", n(i as f64))]))
        .collect();
    for &y in &bs {
        b.edge(a, y, "R");
        for k in 0..c_per_b {
            let c = b.node(&["C"], &[("k", n(k as f64))]);
            b.edge(y, c, "R2");
        }
    }
    b.build()
}

fn guard_try(store: &Store, q: &str) -> Result<Rows, String> {
    crate::exec::try_run(&super::parse(q).unwrap(), store)
}

#[test]
fn intermediate_guard_trips_over_the_limit() {
    let mut st = guard_bipartite(40); // a 1600-row single-hop frontier
    st.set_limit(crate::store::ConfigId::LimitsIntermediate, 500);
    let err = guard_try(&st, "MATCH (a:A)-[:R]->(b:B) RETURN a.i").unwrap_err();
    assert!(err.contains("E_RESOURCE_EXHAUSTED"), "got: {err}");
    assert!(
        err.contains("1600"),
        "reports the actual frontier size: {err}"
    );
}

#[test]
fn intermediate_guard_passes_under_the_limit() {
    let st = guard_bipartite(40); // default 50M >> 1600
    let rows = run(
        &super::parse("MATCH (a:A)-[:R]->(b:B) RETURN a.i").unwrap(),
        &st,
    );
    assert_eq!(rows.rows.len(), 1600);
}

/// The guard watches the FRONTIER, not the result: a query whose WHERE prunes the
/// 1600-row interim down to a single row still trips, because the allocation that would
/// OOM the wasm module happens before the filter runs. (The former-teammates shape: a
/// huge cross-product, a tiny answer.)
#[test]
fn intermediate_guard_sees_the_frontier_not_the_result() {
    let mut st = guard_bipartite(40);
    st.set_limit(crate::store::ConfigId::LimitsIntermediate, 500);
    let err = guard_try(
        &st,
        "MATCH (a:A)-[:R]->(b:B) WHERE a.i = 0 AND b.j = 0 RETURN a.i",
    )
    .unwrap_err();
    assert!(err.contains("E_RESOURCE_EXHAUSTED"), "got: {err}");
}

#[test]
fn intermediate_guard_limit_is_configurable() {
    let q = "MATCH (a:A)-[:R]->(b:B) RETURN a.i"; // 1600-row frontier
    let mut st = guard_bipartite(40);
    st.set_limit(crate::store::ConfigId::LimitsIntermediate, 2_000);
    assert!(guard_try(&st, q).is_ok(), "2000 > 1600 admits the query");
    st.set_limit(crate::store::ConfigId::LimitsIntermediate, 1_000);
    assert!(guard_try(&st, q).is_err(), "1000 < 1600 trips the guard");
}

/// The streaming keyless-`LIMIT` path (`pull_capped_stream` -> `pull_body`) is guarded
/// too: one source whose two-hop body explodes within a single block trips before the
/// block completes, even though `LIMIT 1` keeps only one row.
#[test]
fn intermediate_guard_covers_the_streaming_path() {
    let mut st = guard_hub(50, 50); // A0 -> 50 B -> 2500 (b,c) rows for the one source
    st.set_limit(crate::store::ConfigId::LimitsIntermediate, 500);
    let err = guard_try(
        &st,
        "MATCH (a:A)-[:R]->(b:B)-[:R2]->(c:C) RETURN a.i LIMIT 1",
    )
    .unwrap_err();
    assert!(
        err.contains("E_RESOURCE_EXHAUSTED"),
        "streaming path guarded: {err}"
    );
}

#[test]
fn deeply_nested_expressions_reject_instead_of_overflowing_the_stack() {
    // A pathological nesting depth is rejected with a resource error rather than
    // overflowing the stack (SIGSEGV). Covers the three self-recursive descents that
    // do not funnel through a single point: nested list literals / parens (`expr`),
    // `NOT` chains (`not_expr`), and unary `-` chains (`unary`).
    //
    // The guard MECHANISM is exercised at a LOW explicit cap via
    // `parse_with_params_limited`, not at the default: reaching the default 1024 needs
    // ~1024 live recursion frames, which is close enough to cargo's ~2 MB test-thread
    // stack ceiling to be flaky. The real runtimes have the headroom for the default
    // (measured: TS descent faults ~1900, wasm ~3830, the bun 8 MB main stack ~32768),
    // and the cap is set ~2× under the tightest so it fires cleanly; here we prove the
    // same logic cheaply. `cap + 50` over a `cap` of 128 recurses only ~129 deep.
    let cap = 128;
    let over = cap + 50;
    let cases = [
        format!("RETURN {}1{}", "[".repeat(over), "]".repeat(over)),
        format!("RETURN {}1{}", "(".repeat(over), ")".repeat(over)),
        format!("RETURN {}true", "NOT ".repeat(over)),
        // Spaced so the lexer sees unary Minus tokens, not the `--` line comment.
        format!("RETURN {}1", "- ".repeat(over)),
    ];
    for q in &cases {
        let err = super::parse_with_params_limited(q, &[], cap).unwrap_err();
        assert!(
            err.contains("E_RESOURCE_EXHAUSTED") && err.contains("complexity"),
            "expected a nesting-depth rejection, got: {err}",
        );
    }
    // A modest nest (under the cap) still parses.
    let ok = format!("RETURN {}1{}", "[".repeat(100), "]".repeat(100));
    assert!(
        super::parse_with_params_limited(&ok, &[], cap).is_ok(),
        "depth 100 should parse fine under a 128 cap",
    );

    // FLAT operator chains build a left-nested tree that a later recursive optimize/exec/
    // Drop pass walks — so they charge the SAME unified counter, not just recursive
    // nesting. The iterative precedence loops (`add_expr`/`mul_expr`/`or_expr`/`and_expr`)
    // never re-enter `nest`, so without an explicit `deepen` charge a long chain SIGSEGVs.
    let flat = [
        format!("RETURN {} AS x", vec!["1"; over].join(" + ")),
        format!("RETURN {} AS x", vec!["1"; over].join(" * ")),
        format!("RETURN {} AS x", vec!["true"; over].join(" AND ")),
        format!("RETURN {} AS x", vec!["true"; over].join(" OR ")),
    ];
    for q in &flat {
        let err = super::parse_with_params_limited(q, &[], cap).unwrap_err();
        assert!(
            err.contains("E_RESOURCE_EXHAUSTED"),
            "expected a depth rejection for a flat chain, got: {err}",
        );
    }
    // A modest flat chain still parses.
    assert!(
        super::parse_with_params_limited(
            &format!("RETURN {} AS x", vec!["1"; 50].join(" + ")),
            &[],
            cap
        )
        .is_ok(),
        "a 50-long chain should parse fine",
    );

    // The default ceiling is the shared cross-engine contract value (mirrors the TS
    // `DEFAULT_CONFIG.limits.operatorChain`); `parse` uses it when unconfigured.
    assert_eq!(super::DEFAULT_MAX_EXPR_DEPTH, 1024);
}

/// `OPTIONAL` over a match BLOCK is valid ISO GQL that this engine does not implement,
/// and it must say so — not accuse the user of a syntax error.
///
/// The ISO grammar admits three operands after `OPTIONAL`:
///
/// ```text
/// <optional operand> ::= <simple match statement>
///                      | <left brace> <match statement block> <right brace>
///                      | <left paren> <match statement block> <right paren>
/// ```
///
/// Only the first is built. The old message was "expected MATCH after OPTIONAL", which
/// is wrong twice over: `{` IS what the grammar expects there, and the user had made no
/// mistake.
///
/// The code is `E_NOT_IMPLEMENTED`, not `E_UNSUPPORTED`. The vocabulary distinguishes
/// them — "recognized but not yet implemented" against "a feature that isn't supported"
/// — and the difference tells a reader whether to work around it forever or wait.
#[test]
fn optional_over_a_match_block_says_not_implemented() {
    for q in [
        "MATCH (a:Person) OPTIONAL { MATCH (a)-[:KNOWS]->(x) } RETURN a.name AS n",
        "MATCH (a:Person) OPTIONAL ( MATCH (a)-[:KNOWS]->(x) ) RETURN a.name AS n",
        "OPTIONAL { MATCH (a:Person) } RETURN a.name AS n",
    ] {
        let err = super::parse(q).expect_err("the block form is not implemented");
        assert!(
            err.starts_with("E_NOT_IMPLEMENTED: "),
            "expected a NOT_IMPLEMENTED code for {q}, got: {err}"
        );
        assert!(
            err.contains("valid ISO GQL"),
            "the message should say the query is well-formed: {err}"
        );
    }

    // The implemented form still parses, and a genuine syntax error still reads as one.
    super::parse("MATCH (a:Person) OPTIONAL MATCH (a)-[:KNOWS]->(x) RETURN a.name AS n")
        .expect("the single-statement form is implemented");
    let plain = super::parse("MATCH (a:Person) OPTIONAL RETURN a.name AS n")
        .expect_err("OPTIONAL with no operand is a syntax error");
    assert_eq!(plain, "expected MATCH after OPTIONAL");
}

/// The two error codes are not interchangeable, and the parser has to pick correctly:
/// a recognized-but-unbuilt construct is `E_NOT_IMPLEMENTED`, a malformed one is
/// `E_SYNTAX`. Confusing them tells the user to do the wrong thing — work around it
/// forever, or go hunt for a typo that is not there.
#[test]
fn unbuilt_constructs_are_not_implemented_rather_than_syntax_errors() {
    // Valid ISO / valid Gremlin the engine recognizes and has not built.
    // (A trailing `WHERE` on `OPTIONAL MATCH` was one of these until item 3699 built it: it null-pads, by owner
    // ruling 2026-12-09. `optional_where_null_pads` below pins it.)
    let q = "MATCH (a:Person) OPTIONAL { MATCH (a)-[:KNOWS]->(x) } RETURN a.name AS n";
    let err = super::parse(q).expect_err("not built");
    assert!(
        err.starts_with("E_NOT_IMPLEMENTED: "),
        "expected NOT_IMPLEMENTED for {q}, got: {err}"
    );

    // A genuine mistake stays a syntax error — the distinction is only useful if it
    // holds in both directions.
    for q in [
        "MATCH (a:Person) RETRUN a.name AS n",
        "MATCH (a:Person) OPTIONAL RETURN a.name AS n",
    ] {
        let err = super::parse(q).expect_err("malformed");
        assert!(
            !err.starts_with("E_NOT_IMPLEMENTED: "),
            "a real syntax error must not claim to be unimplemented: {q} -> {err}"
        );
    }
}

/// Owner ruling 2026-12-09 (item 3699): a trailing `WHERE` on `OPTIONAL MATCH` belongs to the optional pattern, so
/// an anchor whose candidates all fail it keeps its row with the optional variables NULL; nothing is dropped.
#[test]
fn optional_where_null_pads() {
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (a:T {n: 3})-[:E {w: 2}]->(b:T {n: 7})");
    let rows = |st: &Store, sql: &str| -> Vec<Vec<Value>> {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
        run(&p, st)
            .rows
            .into_iter()
            .map(<[Value]>::to_vec)
            .collect()
    };
    let opt = |w: &str| {
        format!("MATCH (t:T) OPTIONAL MATCH (t)-[r:E]->(n) WHERE {w} RETURN t.n AS x, n.n AS y")
    };
    // Every anchor survives whatever the predicate says.
    for w in ["n.n = 7", "n.n = 999", "false", "t.n > 5", "r.w = 9"] {
        assert_eq!(rows(&st, &opt(w)).len(), 2, "{w}");
    }
    // And the predicate does decide which candidate survives: a failing one leaves `n` NULL on both rows,
    // a passing one keeps the match on the anchor that has it.
    let ys = |w: &str| -> usize {
        rows(&st, &opt(w))
            .iter()
            .filter(|r| !r[1].is_null())
            .count()
    };
    assert_eq!(ys("false"), 0);
    assert_eq!(ys("n.n = 999"), 0);
    assert_eq!(ys("n.n = 7"), 1);
    assert_eq!(ys("r.w = 2"), 1);
}

// ---------------------------------------------------------------------------
// ISO `<abbreviated edge pattern>` (audit item 166)
// ---------------------------------------------------------------------------

/// A two-vertex, one-edge store: `a -[:E]-> b`, plus an isolated `c` so a Both-direction
/// pattern cannot be confused with "every vertex pair".
fn arrow_fixture() -> Store {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:L {id:'a'}), (:L {id:'b'}), (:L {id:'c'})",
    );
    exec_gql(
        &mut st,
        "MATCH (x:L {id:'a'}), (y:L {id:'b'}) INSERT (x)-[:E]->(y)",
    );
    st
}

fn arrow_count(st: &Store, sql: &str) -> f64 {
    let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
    match &run(&p, st).rows[0][0] {
        Value::Num(x) => *x,
        other => panic!("expected a number, got {other:?} for `{sql}`"),
    }
}

/// All seven ISO abbreviated edge patterns parse and give the direction the grammar names.
///
/// Every one raised `E_SYNTAX` before item 166 — the whole `<abbreviated edge pattern>`
/// production was missing — while the TS engine answered all seven.
#[test]
fn every_abbreviated_edge_pattern_parses_with_its_direction() {
    let st = arrow_fixture();
    // One directed edge a->b, so: right = 1, left = 1 (seen from b), and anything that
    // admits BOTH orientations = 2.
    for (abbrev, want) in [
        ("->", 1.0),  // pointing right
        ("<-", 1.0),  // pointing left
        ("~", 2.0),   // undirected
        ("-", 2.0),   // any direction
        ("<~", 2.0),  // left or undirected
        ("~>", 2.0),  // undirected or right
        ("<->", 2.0), // left or right
    ] {
        let sql = format!("MATCH (x:L){abbrev}(y:L) RETURN count(*) AS c");
        assert_eq!(arrow_count(&st, &sql), want, "`{abbrev}` direction");
    }
}

/// WHICH vertex an abbreviated hop binds — not how many it finds.
///
/// A mutant swapping `<-` to `Dir::Out` SURVIVED all 960 tests, and the reason is structural
/// rather than a thin fixture: `count(*)` over `(x)->(y)` and over `(x)<-(y)` both count EDGES,
/// so the two directions are indistinguishable by count at any size or shape. Only a bound
/// endpoint tells them apart, which is what this test reads.
#[test]
fn an_abbreviated_hop_binds_the_endpoint_its_direction_names() {
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:L {id:'a'}), (:L {id:'b'})");
    exec_gql(
        &mut st,
        "MATCH (x:L {id:'a'}), (y:L {id:'b'}) INSERT (x)-[:E]->(y)",
    );

    let ids = |sql: &str| -> Vec<String> {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), &st);
        run(&p, &st)
            .rows
            .iter()
            .map(|r| match &r[0] {
                Value::Str(s) => s.to_string(),
                other => panic!("expected a string id, got {other:?} for `{sql}`"),
            })
            .collect()
    };

    // From `a`, the OUT hop lands on `b`; the IN hop finds nothing, because nothing points at
    // `a`. Swap the two directions and both assertions flip.
    assert_eq!(
        ids("MATCH (x:L {id:'a'})->(y:L) RETURN y.id AS i"),
        vec!["b".to_string()],
        "`->` from a lands on b"
    );
    assert!(
        ids("MATCH (x:L {id:'a'})<-(y:L) RETURN y.id AS i").is_empty(),
        "`<-` from a finds nothing: no edge points at a"
    );
    // And the mirror from `b`, so neither assertion can pass by the fixture being one-sided.
    assert_eq!(
        ids("MATCH (x:L {id:'b'})<-(y:L) RETURN y.id AS i"),
        vec!["a".to_string()],
        "`<-` from b lands on a"
    );
    assert!(
        ids("MATCH (x:L {id:'b'})->(y:L) RETURN y.id AS i").is_empty(),
        "`->` from b finds nothing"
    );
    // A Both-direction abbreviated hop sees it from either end.
    assert_eq!(
        ids("MATCH (x:L {id:'a'})-(y:L) RETURN y.id AS i"),
        vec!["b".to_string()]
    );
    assert_eq!(
        ids("MATCH (x:L {id:'b'})-(y:L) RETURN y.id AS i"),
        vec!["a".to_string()]
    );
}

/// Each abbreviated form must agree with its FULL-bracket equivalent — the repo's
/// equivalent-spellings rule, which item 165 found violated ACROSS engines rather than
/// within one.
#[test]
fn an_abbreviated_pattern_agrees_with_its_full_spelling() {
    let st = arrow_fixture();
    for (abbrev, full) in [
        ("->", "-[]->"),
        ("<-", "<-[]-"),
        ("~", "~[]~"),
        ("-", "-[]-"),
        ("<~", "<~[]~"),
        ("~>", "~[]~>"),
        ("<->", "<-[]->"),
    ] {
        let a = arrow_count(
            &st,
            &format!("MATCH (x:L){abbrev}(y:L) RETURN count(*) AS c"),
        );
        let f = arrow_count(&st, &format!("MATCH (x:L){full}(y:L) RETURN count(*) AS c"));
        assert_eq!(a, f, "`{abbrev}` must equal `{full}`");
    }
}

/// The three FULL forms that were missing alongside the abbreviated ones: the
/// "or"-direction pairings. `<~[…]~`, `~[…]~>` and `<-[…]->` all raised `E_SYNTAX`.
#[test]
fn the_or_direction_full_edge_patterns_parse() {
    let st = arrow_fixture();
    for full in ["<~[]~", "~[]~>", "<-[]->"] {
        let sql = format!("MATCH (x:L){full}(y:L) RETURN count(*) AS c");
        assert_eq!(arrow_count(&st, &sql), 2.0, "`{full}` is Both");
    }
}

/// An abbreviated pattern carries no variable, type or properties, so a bracket after
/// `->`, `<->` or `~>` is malformed rather than a direction to resolve.
#[test]
fn an_abbreviated_only_delimiter_cannot_open_a_bracket() {
    for q in [
        "MATCH (x:L)->[r:E]->(y:L) RETURN count(*) AS c",
        "MATCH (x:L)<->[:E]-(y:L) RETURN count(*) AS c",
        "MATCH (x:L)~>[:E]~(y:L) RETURN count(*) AS c",
    ] {
        let err = super::parse(q).expect_err("an abbreviated-only delimiter cannot take a bracket");
        assert!(
            !err.starts_with("E_NOT_IMPLEMENTED: "),
            "a malformed pattern is a syntax error, not unimplemented: {q} -> {err}"
        );
    }
}

/// `-->` and `--` are Cypher, not ISO. They must not become reachable by accident now that
/// `-` opens an abbreviated pattern — `--` is in fact the ISO SIMPLE COMMENT INTRODUCER, so
/// the tail of such a query is a comment and the statement loses its RETURN.
#[test]
fn cypher_arrow_spellings_are_still_refused() {
    for q in [
        "MATCH (x:L)-->(y:L) RETURN count(*) AS c",
        "MATCH (x:L)--(y:L) RETURN count(*) AS c",
        "MATCH (x:L)<--(y:L) RETURN count(*) AS c",
        "MATCH (x:L)<-->(y:L) RETURN count(*) AS c",
    ] {
        super::parse(q).expect_err("a Cypher arrow spelling is not ISO");
    }
}

/// Adding `<->`, `<~` and `~>` to the lexer must not have stolen characters from the
/// comparison operators that start the same way. `<>` / `<=` / `<` share a prefix with
/// `<-` and `<->`, and this is the arm item 166 edited.
#[test]
fn the_new_delimiters_did_not_break_the_comparison_operators() {
    let st = arrow_fixture();
    for (wc, want) in [
        ("x.id <> 'a'", 2.0),
        ("x.id <= 'b'", 2.0),
        ("x.id < 'c'", 2.0),
        ("x.id >= 'b'", 2.0),
        ("x.id > 'a'", 2.0),
        ("x.id = 'a'", 1.0),
    ] {
        let sql = format!("MATCH (x:L) WHERE {wc} RETURN count(*) AS c");
        assert_eq!(arrow_count(&st, &sql), want, "`{wc}` still lexes");
    }
}

/// An abbreviated pattern works where a full one does: chained hops, and with a label on
/// each node. A single-hop-only implementation would pass the tests above.
#[test]
fn abbreviated_patterns_chain_and_carry_node_labels() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:L {id:'a'}), (:L {id:'b'}), (:L {id:'c'})",
    );
    exec_gql(
        &mut st,
        "MATCH (x:L {id:'a'}), (y:L {id:'b'}) INSERT (x)-[:E]->(y)",
    );
    exec_gql(
        &mut st,
        "MATCH (y:L {id:'b'}), (z:L {id:'c'}) INSERT (y)-[:E]->(z)",
    );

    // a->b->c as one chain of abbreviated hops.
    assert_eq!(
        arrow_count(&st, "MATCH (x:L)->(y:L)->(z:L) RETURN count(*) AS c"),
        1.0
    );
    // Mixed spellings in ONE pattern must agree with the all-abbreviated form.
    assert_eq!(
        arrow_count(&st, "MATCH (x:L)-[]->(y:L)->(z:L) RETURN count(*) AS c"),
        1.0
    );
    assert_eq!(
        arrow_count(&st, "MATCH (x:L)->(y:L)-[]->(z:L) RETURN count(*) AS c"),
        1.0
    );
}

/// An abbreviated hop is UNTYPED, so it traverses an edge of any type — the same
/// semantics as `-[]->`, not "no edges".
#[test]
fn an_abbreviated_hop_is_untyped() {
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:L {id:'a'}), (:L {id:'b'})");
    exec_gql(
        &mut st,
        "MATCH (x:L {id:'a'}), (y:L {id:'b'}) INSERT (x)-[:OTHER]->(y)",
    );
    // `:OTHER` is the only edge type present; an untyped hop must still find it.
    assert_eq!(
        arrow_count(&st, "MATCH (x:L)->(y:L) RETURN count(*) AS c"),
        1.0
    );
    assert_eq!(
        arrow_count(&st, "MATCH (x:L)-[:OTHER]->(y:L) RETURN count(*) AS c"),
        1.0
    );
    assert_eq!(
        arrow_count(&st, "MATCH (x:L)-[:NOPE]->(y:L) RETURN count(*) AS c"),
        0.0
    );
}

// ---------------------------------------------------------------------------
// A CALL/EXISTS body's filter rejects a non-boolean, as every other filter does
// (audit item 169)
// ---------------------------------------------------------------------------

/// A truth-valued predicate is a truth value WHEREVER it sits. `pull_body`'s `Plan::Filter`
/// arm derived its own keep-set with `value_at(i).is_true()`, which reads a non-boolean as
/// `false` where the main arm rejects it — so a predicate that is boolean for some rows and
/// not others silently dropped the offending rows inside a subquery body.
///
/// The divergence registry calls this shape the "`CALL`-body laziness bug" and refuses to
/// absorb it. It was never laziness: it was a missing truth-type check.
#[test]
fn a_non_boolean_predicate_in_a_call_body_is_rejected() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:T {id:'a', x: -1}), (:T {id:'b', x: 4}), (:T {id:'c', x: 2})",
    );
    exec_gql(
        &mut st,
        "MATCH (p:T {id:'a'}), (q:T {id:'b'}) INSERT (p)-[:E]->(q)",
    );
    exec_gql(
        &mut st,
        "MATCH (p:T {id:'c'}), (q:T {id:'b'}) INSERT (p)-[:E]->(q)",
    );

    // Boolean for `x > 0` and a NUMBER otherwise, so vertex `a` (x = -1) is the row that must
    // raise. Before item 169 this returned the `c` row and no error.
    for q in [
        "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m) WHERE CASE WHEN n.x > 0 THEN true ELSE 1.0 END RETURN m.x AS mx } RETURN mx AS x",
        "MATCH (n:T) CALL (n) { MATCH (n WHERE CASE WHEN n.x > 0 THEN true ELSE 1.0 END)-[:E]->(m) RETURN m.x AS mx } RETURN mx AS x",
        "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m WHERE CASE WHEN n.x > 0 THEN true ELSE 1.0 END) RETURN m.x AS mx } RETURN mx AS x",
    ] {
        let p = crate::opt::optimize_indexed(super::parse(q).unwrap(), &st);
        let err = crate::exec::try_run(&p, &st)
            .err()
            .unwrap_or_else(|| panic!("a non-boolean predicate must be rejected: {q}"));
        assert!(
            err.contains("E_INVALID_VALUE"),
            "expected a data exception for {q}, got: {err}"
        );
    }
}

/// An UNCONDITIONALLY non-boolean predicate in a subquery body was already rejected (the
/// result was empty rather than wrong), and must stay rejected — the fix must not have
/// narrowed to only the per-row case.
#[test]
fn an_always_non_boolean_predicate_in_a_call_body_is_still_rejected() {
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:T {id:'a', x: 1}), (:T {id:'b', x: 2})");
    exec_gql(
        &mut st,
        "MATCH (p:T {id:'a'}), (q:T {id:'b'}) INSERT (p)-[:E]->(q)",
    );

    let q = "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m) WHERE cos(0.0) RETURN m.x AS mx } RETURN mx AS x";
    let p = crate::opt::optimize_indexed(super::parse(q).unwrap(), &st);
    assert!(
        crate::exec::try_run(&p, &st).is_err(),
        "a constant non-boolean predicate must be rejected in a subquery body too"
    );
}

/// A BOOLEAN predicate in a subquery body still filters, and still filters CORRECTLY — the
/// fix replaced the keep-set derivation, so the rows it keeps are the thing most at risk.
#[test]
fn a_boolean_predicate_in_a_call_body_still_filters() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:T {id:'a', x: 1}), (:T {id:'b', x: 2}), (:T {id:'c', x: 3})",
    );
    exec_gql(
        &mut st,
        "MATCH (p:T {id:'a'}), (q:T {id:'b'}) INSERT (p)-[:E]->(q)",
    );
    exec_gql(
        &mut st,
        "MATCH (p:T {id:'a'}), (q:T {id:'c'}) INSERT (p)-[:E]->(q)",
    );

    let count = |sql: &str| -> f64 {
        let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), &st);
        match &run(&p, &st).rows[0][0] {
            Value::Num(x) => *x,
            other => panic!("expected a number, got {other:?}"),
        }
    };

    // `a` has two out-edges, to x=2 and x=3. The body filter keeps one of them.
    assert_eq!(
        count(
            "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m) WHERE m.x > 2 RETURN m.x AS mx } RETURN count(*) AS c"
        ),
        1.0
    );
    assert_eq!(
        count(
            "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m) WHERE m.x > 1 RETURN m.x AS mx } RETURN count(*) AS c"
        ),
        2.0
    );
    assert_eq!(
        count(
            "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m) WHERE m.x > 9 RETURN m.x AS mx } RETURN count(*) AS c"
        ),
        0.0
    );
    // A three-valued UNKNOWN (a null operand) drops the row rather than raising, which is what
    // `filter_keep` does everywhere else — the semantics the body now shares.
    assert_eq!(
        count(
            "MATCH (n:T) CALL (n) { MATCH (n)-[:E]->(m) WHERE m.nope > 1 RETURN m.x AS mx } RETURN count(*) AS c"
        ),
        0.0
    );
}

/// The same check in an EXISTS body, which shares `pull_body`.
#[test]
fn a_non_boolean_predicate_in_an_exists_body_is_rejected() {
    let mut st = Builder::default().build();
    exec_gql(&mut st, "INSERT (:T {id:'a', x: 1}), (:T {id:'b', x: 2})");
    exec_gql(
        &mut st,
        "MATCH (p:T {id:'a'}), (q:T {id:'b'}) INSERT (p)-[:E]->(q)",
    );

    let q = "MATCH (n:T) WHERE EXISTS { MATCH (n)-[:E]->(m) WHERE cos(0.0) } RETURN n.x AS x";
    let p = crate::opt::optimize_indexed(super::parse(q).unwrap(), &st);
    assert!(
        crate::exec::try_run(&p, &st).is_err(),
        "an EXISTS body shares `pull_body`, so it must reject a non-boolean too"
    );
}

// ───────────────────────────────────────── the IN-list desugaring boundary ───

/// `IN <list literal>` desugared into an OR-chain of ANY length, which is linear in the list PER
/// ROW; the param spelling of the same question keeps `Expr::In` and gets `in_set`'s hashed
/// membership, which is flat. So the two prices diverged with length — measured on 200,000
/// vertices with an unindexed key:
///
/// | items | inline (OR-chain) | param (`in_set`) |
/// | ----- | ----------------- | ---------------- |
/// |    32 |  5.08 ms          | 5.08 ms          |
/// |   100 | 15.25 ms          | 5.75 ms          |
/// |   500 | 73.21 ms          | 6.14 ms          |
///
/// Capped at `IN_CHAIN_MAX` (32, the same line `opt::normalize_pred` draws for a `Lit(List)`), a
/// long all-literal list now folds to `Lit(List)` and both spellings land at 1.00x.
///
/// The FOLD is what makes the cap safe: capping alone left an inline `Expr::List` as the haystack,
/// which `in_set` declines, so `eval` broadcast it across the batch — 172.98ms at 33 items against
/// the OR-chain's 5.18, which is item 185's original defect re-created. Measured, not reasoned.
fn in_shape(src: &str) -> crate::ir::Expr {
    let plan = crate::gql::parse(src).expect("parses");

    fn find(p: &crate::ir::Plan) -> Option<crate::ir::Expr> {
        match p {
            crate::ir::Plan::Filter { input, pred } => find(input).or_else(|| Some(pred.clone())),
            crate::ir::Plan::Project { input, .. }
            | crate::ir::Plan::Aggregate { input, .. }
            | crate::ir::Plan::Expand { input, .. } => find(input),
            _ => None,
        }
    }

    find(&plan).expect("a Filter predicate")
}

fn list_of(n: usize) -> String {
    (0..n).map(|i| i.to_string()).collect::<Vec<_>>().join(", ")
}

#[test]
fn a_short_in_list_still_desugars_to_an_or_chain() {
    // 32 is the last length the chain wins at, so it must KEEP the chain.
    assert!(
        matches!(
            in_shape(&format!(
                "MATCH (n:Person) WHERE n.age IN [{}] RETURN n.name AS x",
                list_of(32)
            )),
            crate::ir::Expr::Or(_, _)
        ),
        "32 items must stay an OR-chain"
    );
}

#[test]
fn a_long_all_literal_in_list_folds_to_a_constant_list() {
    let pred = in_shape(&format!(
        "MATCH (n:Person) WHERE n.age IN [{}] RETURN n.name AS x",
        list_of(33)
    ));
    let crate::ir::Expr::In { haystack, .. } = &pred else {
        panic!("33 items must stay an `In`, got {pred:?}")
    };
    // `Lit(List)` and NOT `Expr::List` — the distinction `in_set` turns on.
    assert!(
        matches!(haystack.as_ref(), crate::ir::Expr::Lit(Value::List(v)) if v.len() == 33),
        "the haystack must be folded to a constant list, got {haystack:?}"
    );
}

#[test]
fn a_long_in_list_with_a_non_literal_keeps_the_or_chain() {
    // `in_set` needs a CONSTANT list, so a list the parser cannot fold must keep the chain —
    // linear beats broadcast.
    let mut items = list_of(40);
    items.push_str(", n.age");

    assert!(
        matches!(
            in_shape(&format!(
                "MATCH (n:Person) WHERE n.age IN [{items}] RETURN n.name AS x"
            )),
            crate::ir::Expr::Or(_, _)
        ),
        "a non-literal element must keep the OR-chain"
    );
}

/// An INFINITE literal is FOLDED, because `in_set` accepts it — `Inf == Inf` under `equals` and
/// `group_key` agrees, so only NaN disagrees. The first version of this test asserted the
/// opposite, using `(0.0 / 0.0)`: that is an `Arith`, not a literal, so it was really a duplicate
/// of the non-literal case above and left this path untested. A mutant widening the guard to
/// every literal survived until it was fixed, which is how the error was found.
#[test]
fn a_long_in_list_with_an_infinite_literal_is_still_folded() {
    let mut items = list_of(40);
    items.push_str(", 1e400");

    let pred = in_shape(&format!(
        "MATCH (n:Person) WHERE n.age IN [{items}] RETURN n.name AS x"
    ));
    let crate::ir::Expr::In { haystack, .. } = &pred else {
        panic!("an infinite literal must not force the OR-chain, got {pred:?}")
    };

    assert!(
        matches!(haystack.as_ref(), crate::ir::Expr::Lit(Value::List(v)) if v.len() == 41),
        "the haystack must still fold, got {haystack:?}"
    );
}

/// The ANSWER must not move across the desugaring boundary, and a NULL element is the case a
/// membership test cannot see: `in_set` carries it as `has_null`, so a non-match stays UNKNOWN
/// rather than becoming FALSE. Asserted against the 31-item answer — always an OR-chain — so the
/// comparison is to a spelling the cap cannot have changed.
#[test]
fn the_answer_is_unchanged_across_the_desugaring_boundary() {
    let store = social();
    let run_gql = |src: &str| {
        let plan = crate::opt::optimize(crate::gql::parse(src).expect("parses"));
        bag(&run(&plan, &store))
    };
    // alice 30, bob 25, carol 40. The list is ALWAYS `25, 30` plus filler from 1000 upward, so
    // the match set is alice+bob at EVERY length — otherwise lengthening the list would change
    // the answer by itself (a `0..n` filler pulls in 25, then 30, then 40) and the assertion
    // below would be false by construction rather than by a bug. The first version of this test
    // used `0..n` and failed for exactly that reason.
    let ages = |n: usize| {
        let mut v = vec!["25".to_string(), "30".to_string()];
        v.extend((0..n.saturating_sub(2)).map(|i| (1000 + i).to_string()));
        v.join(", ")
    };

    let base = run_gql(&format!(
        "MATCH (p:Person) WHERE p.age IN [{}] RETURN p.name AS x",
        ages(31)
    ));
    assert_eq!(
        base,
        vec!["x=Str(\"alice\");", "x=Str(\"bob\");"],
        "the 25/30 list matches alice and bob at every length"
    );

    for n_items in [32usize, 33, 64, 100] {
        assert_eq!(
            run_gql(&format!(
                "MATCH (p:Person) WHERE p.age IN [{}] RETURN p.name AS x",
                ages(n_items)
            )),
            base,
            "{n_items} items must answer as 31 does"
        );

        // A NULL element must not turn a non-match into a match, at either side of the cap.
        assert_eq!(
            run_gql(&format!(
                "MATCH (p:Person) WHERE p.age IN [null, {}] RETURN p.name AS x",
                ages(n_items)
            )),
            base,
            "{n_items} items with a NULL must answer as 31 does"
        );

        // And the NEGATED spelling, where UNKNOWN stays dropped while FALSE is kept — the
        // distinction a plain count cannot see (`in-param-list-seeds`).
        assert_eq!(
            run_gql(&format!(
                "MATCH (p:Person) WHERE NOT (p.age IN [{}]) RETURN p.name AS x",
                ages(n_items)
            )),
            run_gql(&format!(
                "MATCH (p:Person) WHERE NOT (p.age IN [{}]) RETURN p.name AS x",
                ages(31)
            )),
            "{n_items} items negated must answer as 31 does"
        );
    }
}

// ---------------------------------------------------------------------------------------------
// Item 304: an INLINE constraint at any position of a long chain, in NATIVE.
//
// Every assertion here is an EXACT count checked against the enumeration of the same pattern, for
// the reason item 298's mutation run recorded: a gate that admits too much returns a plausible
// number and a gate that admits too little returns a smaller plausible one, so `>= 0` or
// `> baseline` is an interval the mutant lives in. The exact numbers were read off the fixture
// once and printed before being baked in — item 303's TS twin had two assertions comparing 0
// against 0 for want of that step.
// ---------------------------------------------------------------------------------------------

/// A 5-hop `R` chain whose position `at` carries `gate`; `at == 0` is the base node, `at == -1`
/// means no gate at all.
#[cfg(test)]
fn gated_five(at: i32, gate: &str) -> String {
    let mut p = format!("(a:N{})", if at == 0 { gate } else { "" });
    for h in 1..=5 {
        p.push_str(&format!("-[:R]->(n{h}"));
        if h == at {
            p.push_str(gate);
        }
        p.push(')');
    }
    p
}

/// The whole family at once: a `{k: 0}` gate at each of the six positions of a five-hop chain,
/// each against its own enumeration. Position 0 is the seed-time gate, 1..4 are the per-pass
/// `0 -> w` gates, and 5 is the extra pass the gated LAST position gets.
#[test]
fn an_inline_gate_at_every_position_matches_enumeration() {
    let st = sweep_fixture();
    let (ungated, ungated_enum) = count_and_enumerated(&st, &gated_five(-1, ""), "n5");
    assert_eq!((ungated, ungated_enum), (155, 155));
    for (at, want) in [26usize, 31, 29, 31, 36, 37].into_iter().enumerate() {
        let (count, enumerated) =
            count_and_enumerated(&st, &gated_five(at as i32, " {k: 0}"), "n5");
        assert_eq!(
            count, enumerated,
            "sweep != enumeration with a gate at {at}"
        );
        assert_eq!(count, want, "gate at {at}");
        assert!(count < ungated, "the gate at {at} admitted everything");
    }
}

/// The gated LAST position is its own code path — an ungated end is a weighted sum of DEGREES and
/// a degree cannot say which of a vertex's edges land somewhere that passes, so the sweep gives it
/// a PASS of its own and sums the surviving way counts. A mutant that skips the extra pass
/// answers the UNGATED number, which is what the second assertion is for.
#[test]
fn a_gate_on_the_last_position_gets_its_own_pass() {
    let st = sweep_fixture();
    let (gated, gated_enum) = count_and_enumerated(&st, &gated_five(5, " {k: 0}"), "n5");
    let (ungated, _) = count_and_enumerated(&st, &gated_five(-1, ""), "n5");
    assert_eq!((gated, gated_enum), (37, 37));
    assert_eq!(ungated, 155, "the control moved");
    assert_ne!(gated, ungated, "the last position's gate was ignored");
}

/// A gate that admits NOTHING must count zero — at an interior position and at the last one,
/// which are different code paths. The discriminator is the 155 above: the gate is applied at all.
#[test]
fn a_gate_that_admits_nothing_counts_zero() {
    let st = sweep_fixture();
    for at in [3, 5] {
        let (count, enumerated) = count_and_enumerated(&st, &gated_five(at, " {k: 99}"), "n5");
        assert_eq!((count, enumerated), (0, 0), "an empty gate at {at}");
    }
}

/// Two gates at different positions, over per-hop edge types — a gate carried to the wrong
/// position, or one position's gate reused for the next, returns a plausible number here.
#[test]
fn two_gates_at_different_positions_and_per_hop_types() {
    let st = sweep_fixture();
    let (count, enumerated) = count_and_enumerated(
        &st,
        "(a:N)-[:R]->(n1 {k: 0})-[:R]->(n2)-[:S]->(n3 {k: 1})-[:R]->(n4)-[:R]->(n5)",
        "n5",
    );
    assert_eq!((count, enumerated), (10, 10));
}

/// Gates on a MIXED-direction chain (item 302's arrows), including one on the last position: the
/// gate is applied to the FAR end of the edge in whichever adjacency list it was read from, so a
/// mutant that gates the NEAR end is wrong only where the directions differ.
#[test]
fn gates_on_a_mixed_direction_chain_match_enumeration() {
    let st = sweep_fixture();
    let (count, enumerated) = count_and_enumerated(
        &st,
        "(a:N)-[:R]->(n1)<-[:R]-(n2 {k: 2})-[:R]->(n3)<-[:R]-(n4)-[:R]->(n5 {k: 0})",
        "n5",
    );
    assert_eq!((count, enumerated), (3, 3));
}

/// A gate at an UNTYPED hop's landing node — the `want_etypes` empty-wants route, which is a
/// different inner loop from a typed hop's.
#[test]
fn a_gate_on_an_untyped_chain_matches_enumeration() {
    let st = sweep_fixture();
    let (count, enumerated) = count_and_enumerated(
        &st,
        "(a:N)->(n1 {k: 0})->(n2)->(n3)->(n4 {k: 2})->(n5)",
        "n5",
    );
    assert_eq!((count, enumerated), (39, 39));
}

/// A gate on the base of an UNLABELLED chain, which seeds through the `is_alive` branch — and a
/// DELETED node must neither seed the sweep nor be reached by it even when the gate would admit
/// it.
#[test]
fn a_base_gate_seeds_an_unlabelled_chain() {
    let st = sweep_fixture();
    let (count, enumerated) = count_and_enumerated(
        &st,
        "(a {k: 0})-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5)",
        "n5",
    );
    assert_eq!((count, enumerated), (26, 26));

    let mut dead = sweep_fixture();
    // Node 3 is a `{k: 3}` node, node 0 and node 4 are `{k: 0}` seeds.
    dead.delete_node(0);
    let (after, after_enum) = count_and_enumerated(
        &dead,
        "(a {k: 0})-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5)",
        "n5",
    );
    assert_eq!(after, after_enum, "deleted-node sweep != enumeration");
    assert!(
        after < count,
        "deleting a seed did not narrow the gated count"
    );
}

/// The SPELLING claim for this family, which is the reason the gate's position is derived from
/// its predicate's slot rather than from where the optimizer put the `Filter`: an inline
/// `{k: 1}`, a clause `WHERE n3.k = 1`, and the two of them conjoined must all answer the same —
/// and the sweep must answer all of them, not just the spelling it happens to be handed.
#[test]
fn a_clause_where_gate_answers_as_the_inline_spelling_does() {
    let st = sweep_fixture();
    let base = "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5)";
    // `n3.m > 5` and its flipped spelling, which the gate normalizes rather than declines.
    for q in [
        format!("{base} WHERE n3.m > 5"),
        format!("{base} WHERE 5 < n3.m"),
    ] {
        let (count, enumerated) = count_and_enumerated(&st, &q, "n5");
        assert_eq!((count, enumerated), (73, 73), "{q}");
    }
    // The same conjunction as one `AND`, as two stacked filters (inline plus clause), and on the
    // LAST position.
    let (and_count, and_enum) =
        count_and_enumerated(&st, &format!("{base} WHERE n3.m > 5 AND n3.k = 1"), "n5");
    let (stacked, stacked_enum) = count_and_enumerated(
        &st,
        "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3 {k: 1})-[:R]->(n4)-[:R]->(n5) WHERE n3.m > 5",
        "n5",
    );
    assert_eq!((and_count, and_enum), (8, 8));
    assert_eq!(
        (stacked, stacked_enum),
        (8, 8),
        "stacked filters != one AND"
    );
    let (last, last_enum) = count_and_enumerated(&st, &format!("{base} WHERE n5.m > 5"), "n5");
    assert_eq!((last, last_enum), (70, 70));
}

/// What the gate DECLINES, each for its own reason, and each still answered correctly by the
/// general matcher. A disjunction is not a conjunction of per-node tests; a correlation names two
/// slots at once; `IS NULL` is not `has_prop` in an engine where null is a stored value, so
/// `IS NOT NULL` is declined rather than approximated.
#[test]
fn a_gate_the_sweep_cannot_express_declines_and_still_answers() {
    let st = sweep_fixture();
    let base = "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5)";
    for (q, want) in [
        (format!("{base} WHERE n3.k = 0 OR n3.k = 1"), 63usize),
        // The same question as an `IN` list, which lowers to the same `Or` — so the two
        // spellings decline TOGETHER, which is the property that matters.
        (format!("{base} WHERE n3.k IN [0, 1]"), 63),
        (format!("{base} WHERE n3.m = n1.m"), 9),
        (format!("{base} WHERE n3.s IS NOT NULL"), 87),
        (format!("{base} WHERE n5.s IS NOT NULL"), 84),
    ] {
        let (count, enumerated) = count_and_enumerated(&st, &q, "n5");
        assert_eq!(count, enumerated, "declined sweep != enumeration for {q}");
        assert_eq!(count, want, "{q}");
    }
}

/// Depth and gates together: a seven-hop chain gated at the last position and at an interior one.
/// A gate placed by its slot cannot drift with the depth, which is what this checks.
#[test]
fn a_gate_at_seven_hops_matches_enumeration() {
    let st = sweep_fixture();
    let (last, last_enum) = count_and_enumerated(
        &st,
        "(a:N)-[:R]->()-[:R]->()-[:R]->()-[:R]->()-[:R]->()-[:R]->()-[:R]->(n5 {k: 0})",
        "n5",
    );
    assert_eq!((last, last_enum), (106, 106));
    let (mid, mid_enum) = count_and_enumerated(
        &st,
        "(a:N)-[:R]->()-[:R]->()-[:R]->(m3 {k: 0})-[:R]->()-[:R]->()-[:R]->()-[:R]->(n5)",
        "n5",
    );
    assert_eq!((mid, mid_enum), (86, 86));
}

/// A conjunction naming TWO positions splits into two gates, one per position. Nothing reached
/// this shape at first and a mutant that conflated the two slots — gating `n3` on `n1`'s
/// predicate — survived the whole suite; the fix was not to decline the shape but to split it,
/// which is the same pushdown a single gate already gets.
#[test]
fn a_conjunction_over_two_positions_splits_into_two_gates() {
    let st = sweep_fixture();
    let base = "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5)";
    for (q, want) in [
        (format!("{base} WHERE n1.k = 0 AND n3.k = 1"), 6usize),
        // One of the two on the LAST position, which takes the extra pass.
        (format!("{base} WHERE n1.k = 0 AND n5.k = 1"), 6),
        // Three positions, one of them a range.
        (
            format!("{base} WHERE n1.k = 0 AND n3.m > 5 AND n5.k = 2"),
            8,
        ),
    ] {
        let (count, enumerated) = count_and_enumerated(&st, &q, "n5");
        assert_eq!(count, enumerated, "split sweep != enumeration for {q}");
        assert_eq!(count, want, "{q}");
    }
}

/// A NULL literal is declined, and that guard is load-bearing rather than belt-and-braces. `k =
/// null` is UNKNOWN for every node, so carrying it would still answer 0 — but `k <> null` would
/// admit EVERYTHING, which is the 155 this asserts against. A mutant that drops the guard
/// survived until this test existed.
#[test]
fn a_null_literal_is_not_a_gate() {
    let st = sweep_fixture();
    let base = "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5)";
    let (ungated, _) = count_and_enumerated(&st, base, "n5");
    assert_eq!(ungated, 155, "the control moved");
    for q in [
        format!("{base} WHERE n3.k <> null"),
        format!("{base} WHERE n3.k = null"),
    ] {
        let (count, enumerated) = count_and_enumerated(&st, &q, "n5");
        assert_eq!((count, enumerated), (0, 0), "{q}");
    }
}

/// Item 306 lowered the sweep's floor for a GATED chain — three hops at any position, two hops
/// when the END is constrained, which is the one position a degree product cannot carry. These
/// are the shallow depths the arm now answers, each against its own enumeration.
///
/// The ungated shallow chains are NOT asserted here to take any particular route: the products
/// answer them and the answer is the same number either way, so the routing is a perf claim that
/// `bun run bench` settles and a test cannot. What a test can do is pin that the sweep is EXACT
/// at a depth it never ran at before, where the extra pass for a gated last position and the
/// `hops - 1` degree tail are one hop apart.
#[test]
fn a_gated_shallow_chain_matches_enumeration() {
    let st = sweep_fixture();
    // (hops, the count per gate position 0..=hops, the ungated control, a clause gate on the end)
    for (hops, want, ungated, clause_end) in [
        (1usize, &[4usize, 5][..], 20usize, 9usize),
        (2, &[5, 8, 7][..], 33, 14),
        (3, &[9, 11, 12, 13][..], 55, 24),
    ] {
        let mut plain = String::from("(a:N)");

        for h in 1..=hops {
            plain.push_str(&format!("-[:R]->(n{h})"));
        }

        let last = format!("n{hops}");
        let (c, e) = count_and_enumerated(&st, &plain, &last);
        assert_eq!((c, e), (ungated, ungated), "{hops} hops ungated");

        for (at, &w) in want.iter().enumerate() {
            let mut p = format!("(a:N{})", if at == 0 { " {k: 0}" } else { "" });

            for h in 1..=hops {
                p.push_str(&format!(
                    "-[:R]->(n{h}{})",
                    if h == at { " {k: 0}" } else { "" }
                ));
            }

            let (count, enumerated) = count_and_enumerated(&st, &p, &last);
            assert_eq!(count, enumerated, "{hops} hops, gate at {at}");
            assert_eq!(count, w, "{hops} hops, gate at {at}");
            assert!(count < ungated, "the gate at {at} admitted everything");
        }

        // And the CLAUSE spelling of a gate on the end, which is the shape the products refuse
        // and the reason this depth was a cliff at all.
        let (count, enumerated) =
            count_and_enumerated(&st, &format!("{plain} WHERE {last}.m > 5"), &last);
        assert_eq!(count, enumerated, "{hops} hops, clause gate on the end");
        assert_eq!(count, clause_end, "{hops} hops, clause gate on the end");
    }
}

/// Item 309: an END-gated chain is READ BACKWARDS, so its gate seeds instead of costing an extra
/// pass over an unnarrowed frontier. These are the shapes a REVERSAL breaks and the forward tests
/// cannot see — per-hop EDGE TYPES must reverse with the hops, per-hop DIRECTIONS must each flip,
/// each LABEL must stay with its own node, and the base label must be DROPPED only when every
/// slot carries it. Each has an ungated twin, so the gate is known to have done something.
#[test]
fn an_end_gated_chain_read_backwards_matches_enumeration() {
    let st = sweep_fixture();
    let end = " {k: 0}";

    for (name, pattern, want) in [
        // `:N` is on every node, so it is DROPPED rather than demoted and the flip fires.
        (
            "the universal base label",
            format!("(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3{end})"),
            13,
        ),
        // `:A` is 4 of 12, so there is a seek to lose and the chain stays FORWARD. The answer is
        // the same either way, which is the point: the guard is a perf decision and this pins
        // that taking it or not cannot change the count.
        (
            "a selective base label",
            format!("(a:A)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3{end})"),
            4,
        ),
        (
            "per-hop edge types",
            format!("(a:N)-[:R]->(n1)-[:S]->(n2)-[:R]->(n3{end})"),
            4,
        ),
        (
            "per-hop directions",
            format!("(a:N)-[:R]->(n1)<-[:R]-(n2)-[:R]->(n3{end})"),
            25,
        ),
        // An interior label must stay on its own position when the chain turns round.
        (
            "an interior label",
            format!("(a:N)-[:R]->(n1)-[:R]->(n2:A)-[:R]->(n3{end})"),
            7,
        ),
        (
            "five hops",
            format!("(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)-[:R]->(n5{end})"),
            37,
        ),
    ] {
        let last = if pattern.contains("n5") { "n5" } else { "n3" };
        let (count, enumerated) = count_and_enumerated(&st, &pattern, last);
        assert_eq!(count, enumerated, "reversed sweep != enumeration: {name}");
        assert_eq!(count, want, "{name}");
    }

    // The ungated twins, so every number above is known to be narrower than its own control.
    for (pattern, want) in [
        ("(a:A)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3)", 18),
        ("(a:N)-[:R]->(n1)-[:S]->(n2)-[:R]->(n3)", 28),
        ("(a:N)-[:R]->(n1)<-[:R]-(n2)-[:R]->(n3)", 72),
    ] {
        let (count, enumerated) = count_and_enumerated(&st, pattern, "n3");
        assert_eq!(
            (count, enumerated),
            (want, want),
            "the control moved: {pattern}"
        );
    }

    // The CLAUSE spelling of an end gate takes the same flip.
    let (count, enumerated) = count_and_enumerated(
        &st,
        "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3) WHERE n3.m > 5",
        "n3",
    );
    assert_eq!((count, enumerated), (24, 24));

    // A DELETED node with the universal label still in its bucket: the universality test counts
    // SLOTS, so the label is still dropped — which is sound only because a deleted node has no
    // edges either way, and this is what pins that.
    let mut dead = sweep_fixture();
    dead.delete_node(4);
    let (count, enumerated) = count_and_enumerated(
        &dead,
        &format!("(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3{end})"),
        "n3",
    );
    assert_eq!(
        count, enumerated,
        "reversed sweep != enumeration after a delete"
    );
    assert_eq!(count, 11);
}

/// A fixture for ONE claim: the reversal may DROP a base label only when every LIVE node carries
/// it, and `nodes_with_label(l).len() == live_node_count()` is how that is decided.
///
/// 13 nodes, twelve carrying `N` and one (slot 12) carrying only `Z`, with walks of its own — so
/// dropping the label changes the ANSWER and not merely the route. Delete the `Z` node and the
/// label becomes universal, which is the other side of the same test.
#[cfg(test)]
fn coincidence_fixture() -> crate::store::Store {
    use crate::store::Builder;
    let mut b = Builder::default();

    for i in 0..12 {
        b.node(
            &["N"],
            &[
                ("k", Value::Num(f64::from(i % 4))),
                ("m", Value::Num(f64::from(i))),
            ],
        );
    }

    // The one node OUTSIDE the label, with walks of its own so dropping the label changes the
    // answer rather than merely the route.
    b.node(&["Z"], &[("k", Value::Num(0.0)), ("m", Value::Num(99.0))]);

    for i in 0u32..12 {
        for d in 0u32..=(i % 4) {
            b.edge(i, (i * 5 + d * 7 + 1) % 12, "R");
        }
    }

    for d in 0u32..4 {
        b.edge(12, d % 12, "R");
    }

    b.build()
}

/// The base label may be DROPPED by the reversal only when every LIVE node carries it. Here one
/// live node does not, so the label stays — and the discriminator is the UNLABELLED start, which
/// answers 17 where the labelled one answers 15. A mutant that drops the label regardless returns
/// the 17.
#[test]
fn a_live_node_outside_the_base_label_keeps_the_label() {
    let st = coincidence_fixture();
    assert_eq!(st.nodes_with_label("N").len(), 12);
    assert_eq!(st.live_node_count(), 13, "nothing is deleted yet");

    let gated = "(a:N)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3 {k: 0})";
    let (count, enumerated) = count_and_enumerated(&st, gated, "n3");
    assert_eq!(count, enumerated);
    assert_eq!(count, 15, "the `:N` seed");

    let (wide, wide_enum) =
        count_and_enumerated(&st, "(a)-[:R]->(n1)-[:R]->(n2)-[:R]->(n3 {k: 0})", "n3");
    assert_eq!(wide, wide_enum);
    assert_eq!(
        wide, 17,
        "the unlabelled seed reaches the `:Z` node's walks too"
    );

    // DELETE the one node outside the label and it becomes universal, so the flip may now drop
    // it. Same answer, which is the whole claim: the test decides a ROUTE, never a count.
    let mut dead = coincidence_fixture();
    dead.delete_node(12);
    assert_eq!(dead.nodes_with_label("N").len(), dead.live_node_count());

    let (after, after_enum) = count_and_enumerated(&dead, gated, "n3");
    assert_eq!(after, after_enum);
    assert_eq!(after, 15, "dropping a universal label changed the answer");
}

/// The invariant the universality test rests on, pinned directly: a DELETED node leaves its label
/// buckets, so a bucket holds only live nodes and `|bucket| == |live|` forces `bucket == live`.
/// If this ever stopped holding, the reversal would drop a label test that is not vacuous and the
/// answer would be a silent superset — which is why it is asserted here and not inferred from
/// `is_labeled`'s doc comment.
#[test]
fn a_deleted_node_leaves_its_label_bucket() {
    let mut st = sweep_fixture();
    assert_eq!(st.nodes_with_label("N").len(), 12);
    assert!(st.is_labeled(4, "N"));

    st.delete_node(4);

    assert_eq!(
        st.nodes_with_label("N").len(),
        11,
        "the bucket still lists a deleted node"
    );
    assert!(!st.is_labeled(4, "N"));
    assert_eq!(st.nodes_with_label("N").len(), st.live_node_count());
}

/// A MULTI-LABEL gate on the end position must NOT be promoted to a base-label seek: the reversal
/// promotes a SINGLE-label test on the new seed position into a bucket seek, and taking the first
/// of several alternatives instead would seed the `A` bucket and miss every node that is `N` but
/// not `A`.
///
/// Getting a multi-label gate to this arm at all took two steps, and both are the point:
///
///  - GQL cannot express one. `(n:A|N)` lowers to an `Or` of two `IsLabeled`s, which the gate
///    refuses. Gremlin's `hasLabel('A','N')` IS one `IsLabeled` naming both, so the test is a
///    Gremlin one even though it lives here — the arm under test is `exec`'s, shared by both
///    surface languages, and this file owns the fixture.
///  - a chain whose ONLY filter is a label never reaches this arm: `chain_width` sees through an
///    `IsLabeled` filter, so an earlier arm answers it, at three hops and at five. **Verified by
///    instrumenting the arm rather than assumed** — an earlier revision of this test asserted
///    the right answers for queries that never reached the code it was named after, which is a
///    test that checks nothing while being believed. The `has('k',0)` on an interior position is
///    what makes the earlier arms decline and this one reply.
#[test]
fn a_multi_label_end_gate_is_not_promoted_to_a_seek() {
    let st = sweep_fixture();
    let count = |g: &str| -> f64 {
        match &run(&crate::gremlin::parse(g).unwrap(), &st).rows[0][0] {
            Value::Num(x) => *x,
            other => panic!("not a count: {other:?}"),
        }
    };
    let chain = "g.V().hasLabel('N').out('R').has('k',0).out('R').out('R').out('R')";

    // `A|N` covers every node here, so the multi-label gate decides nothing and the answer is the
    // ungated one — which is exactly what makes promoting only `A` catchable: that would seed 4
    // nodes of 12 and answer the single-label number instead.
    assert_eq!(count(&format!("{chain}.hasLabel('A','N').count()")), 19.0);
    assert_eq!(
        count(&format!("{chain}.count()")),
        19.0,
        "the ungated control"
    );
    // A single-label gate IS promoted, and must narrow.
    assert_eq!(count(&format!("{chain}.hasLabel('A').count()")), 10.0);

    // Independent derivations, by ENUMERATION of the GQL spellings of the same three questions.
    for (pattern, want) in [
        (
            "(a:N)-[:R]->(n1 {k: 0})-[:R]->(n2)-[:R]->(n3)-[:R]->(n4:A|N)",
            19,
        ),
        (
            "(a:N)-[:R]->(n1 {k: 0})-[:R]->(n2)-[:R]->(n3)-[:R]->(n4)",
            19,
        ),
        (
            "(a:N)-[:R]->(n1 {k: 0})-[:R]->(n2)-[:R]->(n3)-[:R]->(n4:A)",
            10,
        ),
    ] {
        let (c, e) = count_and_enumerated(&st, pattern, "n4");
        assert_eq!(c, e, "sweep != enumeration: {pattern}");
        assert_eq!(c, want, "{pattern}");
    }
}

/// A correlated `COUNT { … }` over an UNFILTERED hop chain is answered by DEGREES rather than by
/// materializing every path (item 496). Every assertion here is made TWICE: once in the spelling
/// that reaches the degree chain, and once with a UNIVERSAL label on the landing node, which puts
/// a `Filter` in the body so it declines to the general materializing path. Every node carries
/// `N`, so the two spellings must agree — the declining twin is the oracle, because a degree
/// product that multiplies the wrong factors still returns a plausible number.
#[test]
fn degree_count_subquery_agrees_with_the_general_path() {
    // a =T=> b (twice), a -S-> c, b -T-> c, c -T-> c (self-loop), d -T-> a, z isolated.
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"N\"],\"props\":{\"name\":\"a\"}}\n",
        "{\"id\":\"b\",\"labels\":[\"N\"],\"props\":{\"name\":\"b\"}}\n",
        "{\"id\":\"c\",\"labels\":[\"N\"],\"props\":{\"name\":\"c\"}}\n",
        "{\"id\":\"d\",\"labels\":[\"N\"],\"props\":{\"name\":\"d\"}}\n",
        "{\"id\":\"z\",\"labels\":[\"N\"],\"props\":{\"name\":\"z\"}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"a\",\"to\":\"c\",\"type\":\"S\",\"props\":{}}\n",
        "{\"id\":\"e4\",\"from\":\"b\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e5\",\"from\":\"c\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e6\",\"from\":\"d\",\"to\":\"a\",\"type\":\"T\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    // `body` carries `{}` where the landing node goes, so each case is written once and asked
    // both ways: bare (the degree chain) and `:N` (a Filter, so the general path).
    let both = |start: &str, body: &str, want: f64| {
        let bare = body.replace("{}", "");
        // The `{}` placeholder marks the node the label goes on (usually the last, but the
        // self-join cases put it on the middle), so the variable to predicate on is whatever
        // precedes it — the declining twin needs a predicate ON a node the body binds.
        let at = body.find("{}").expect("the {} placeholder");
        let open = body[..at]
            .rfind('(')
            .expect("a node opens before the placeholder");
        let far_var = &body[open + 1..at];
        let fast = format!("MATCH (u:N) WHERE u.name='{start}' RETURN COUNT {{ {bare} }} AS c");
        let labelled = format!(
            "MATCH (u:N) WHERE u.name='{start}' RETURN COUNT {{ {} }} AS c",
            body.replace("{}", ":N")
        );
        // ITEM 500 CHANGED WHAT THIS TEST PROVES. The `:N` spelling used to be the DECLINING
        // twin; now a bare label on the LAST landing is itself answered by the degree chain
        // (a different branch of it — a walk with a membership test rather than a degree
        // read), so it is no longer an independent path. An instrumented run confirmed it:
        // the chain fired 19 times across these cases before item 500 and 38 after.
        //
        // So the twin is now a sub-`WHERE`, which is not a label test and still declines. Every
        // node carries `N` and no node is named `zz`, so all three spellings must agree.
        let slow = format!(
            "MATCH (u:N) WHERE u.name='{start}' RETURN COUNT {{ {bare} WHERE {far_var}.name <> 'zz' }} AS c"
        );
        assert_eq!(n(&labelled), want, "label branch: {labelled}");
        assert_eq!(n(&fast), want, "degree chain: {fast}");
        assert_eq!(n(&slow), want, "general path: {slow}");
    };

    // ONE hop: type, direction, untyped, a type UNION, an unknown type, and degree 0.
    both("a", "(u)-[:T]->(x{})", 2.0); // the duplicate edge counts twice
    both("a", "(u)-[]->(x{})", 3.0);
    both("a", "(u)-[:T|S]->(x{})", 3.0);
    both("a", "(u)-[:NOPE]->(x{})", 0.0);
    both("a", "(u)<-[:T]-(x{})", 1.0); // e6, from d
    both("c", "(u)<-[:T]-(x{})", 2.0); // e4 and the self-loop
    both("c", "(u)<-[]-(x{})", 3.0);
    both("z", "(u)-[:T]->(x{})", 0.0);
    // UNDIRECTED at the self-loop: GQL traverses it ONCE, so out {e5} + in {e4} = 2.
    both("c", "(u)-[:T]-(x{})", 2.0);
    both("b", "(u)-[:T]-(x{})", 3.0); // in e1, e2; out e4

    // TWO hops, including a reversed first leg and two DIFFERENT types.
    both("a", "(u)-[:T]->(x)-[:T]->(y{})", 2.0); // 2 x outdeg_T(b)=1
    both("d", "(u)-[:T]->(x)-[:T]->(y{})", 2.0); // 1 x outdeg_T(a)=2
    both("b", "(u)-[:T]->(x)-[:T]->(y{})", 1.0); // 1 x the self-loop
    both("a", "(u)-[:S]->(x)-[:T]->(y{})", 1.0);
    both("a", "(u)-[:T]->(x)-[:S]->(y{})", 0.0); // b has no S edge
    both("c", "(u)<-[:T]-(x)-[:T]->(y{})", 2.0); // from b: 1; from c (self-loop): 1
    both("z", "(u)-[:T]->(x)-[:T]->(y{})", 0.0);

    // THREE hops — the deepest the degree chain takes.
    both("d", "(u)-[:T]->(x)-[:T]->(y)-[:T]->(w{})", 2.0);
    both("b", "(u)-[:T]->(x)-[:T]->(y)-[:T]->(w{})", 1.0);
    // A body that RE-EXPANDS a bound position is a self-join, not a degree: the second hop lands
    // on `u` rather than on a fresh variable, so the slot chain does not hold and the degree
    // chain must refuse it. `c` has the self-loop, so the right answer is not 0 and a chain that
    // ignored the repeat would say 1 x outdeg_T(c) = 1 for the WRONG reason.
    both("c", "(u)-[:T]->(x{})-[:T]->(u)", 1.0);
    both("a", "(u)-[:T]->(x{})-[:T]->(u)", 0.0);
    // One hop back onto the anchor is the SELF-LOOP count, not the out-degree.
    both("c", "(u)-[:T]->(u{})", 1.0);
    both("a", "(u)-[:T]->(u{})", 0.0);
    // FOUR hops is past the cap, so this one is the general path either way — the assertion is
    // that the cap DECLINES rather than answering with a truncated chain.
    both("d", "(u)-[:T]->(x)-[:T]->(y)-[:T]->(w)-[:T]->(v{})", 2.0);
}

/// `VALUE { MATCH (u)-[:T]->(x) RETURN max(x.age) }` — a correlated scalar subquery whose RETURN
/// is an AGGREGATE other than `count(*)`. Item 498: this PANICKED (`index out of bounds` in
/// `Batch::slot`) rather than answering or erroring.
#[test]
fn value_subquery_returning_an_aggregate() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"age\":1}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"age\":5}}\n",
        "{\"id\":\"c\",\"labels\":[\"P\"],\"props\":{\"age\":9}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let out = run(
        &super::parse(
            "MATCH (u:P) RETURN u.age AS a, \
             VALUE { MATCH (u)-[:T]->(x) RETURN max(x.age) } AS m ORDER BY a",
        )
        .unwrap(),
        &store,
    );
    let got: Vec<String> = out
        .rows
        .iter()
        .map(|r| format!("{:?}/{:?}", r[0], r[1]))
        .collect();
    // `a` reaches b (5) and c (9), so its max is 9; b and c reach nothing, so theirs is NULL.
    assert_eq!(
        got,
        vec!["Num(1.0)/Num(9.0)", "Num(5.0)/Null", "Num(9.0)/Null"]
    );

    // Every aggregate, against the PURE-TS engine's answers for the same fixture (run through
    // `packages/native` and recorded here): the empty group is 0 for SUM and NULL for the rest,
    // which is what the `AggSubquery` arm already did for the `CALL` lowering.
    let agg = |f: &str| -> Vec<String> {
        let q = format!(
            "MATCH (u:P) RETURN u.age AS a, \
             VALUE {{ MATCH (u)-[:T]->(x) RETURN {f}(x.age) }} AS m ORDER BY a"
        );
        run(&super::parse(&q).unwrap(), &store)
            .rows
            .iter()
            .map(|r| format!("{:?}", r[1]))
            .collect()
    };
    assert_eq!(agg("sum"), vec!["Num(14.0)", "Num(0.0)", "Num(0.0)"]);
    assert_eq!(agg("avg"), vec!["Num(7.0)", "Null", "Null"]);
    assert_eq!(agg("min"), vec!["Num(5.0)", "Null", "Null"]);
    assert_eq!(agg("max"), vec!["Num(9.0)", "Null", "Null"]);

    // `count(*)` keeps its own lowering (a degree), and agrees.
    let cnt = run(
        &super::parse(
            "MATCH (u:P) RETURN u.age AS a, \
             VALUE { MATCH (u)-[:T]->(x) RETURN count(*) } AS m ORDER BY a",
        )
        .unwrap(),
        &store,
    );
    let cnt: Vec<String> = cnt.rows.iter().map(|r| format!("{:?}", r[1])).collect();
    assert_eq!(cnt, vec!["Num(2.0)", "Num(0.0)", "Num(0.0)"]);

    // An aggregate NESTED inside a larger expression does not start with an aggregate token, so
    // it is parsed by the general `expr()` — which is where the enclosing item's hoisting is
    // still switched on. This is the shape the save/restore around the body exists for, and
    // without it the hoisted `max` indexes a slot the outer batch does not have.
    let nested = super::parse(
        "MATCH (u:P) RETURN u.age AS a, \
         VALUE { MATCH (u)-[:T]->(x) RETURN abs(max(x.age)) } AS m ORDER BY a",
    );
    match nested {
        // Whatever it does, it must not take the OUTER projection's aggregate path: running it
        // is the assertion, since the failure mode was a panic rather than a wrong value.
        Ok(plan) => {
            let _ = run(&plan, &store);
        }
        Err(e) => assert!(!e.is_empty()),
    }

    // What it REFUSES, loudly, where it used to panic or silently drop a tail.
    for (q, want) in [
        (
            "MATCH (u:P) RETURN VALUE { MATCH (u)-[:T]->(x) RETURN max(DISTINCT x.age) } AS m",
            "DISTINCT",
        ),
        (
            "MATCH (u:P) RETURN VALUE { MATCH (u)-[:T]->(x) RETURN max(x.age) + 1 } AS m",
            "bare aggregate",
        ),
        (
            "MATCH (u:P) RETURN VALUE { MATCH (u)-[:T]->(x) RETURN collect(x.age) } AS m",
            "not supported",
        ),
    ] {
        let err = super::parse(q).map(|_| String::new()).unwrap_or_else(|e| e);
        assert!(err.contains(want), "want {want:?} in {err:?} for {q}");
    }
}

/// Item 500: a bare LABEL on the last landing is answered by the degree chain too — the last hop
/// walks and tests membership instead of reading a degree. Which positions that covers, and
/// which it must still refuse, with a declining twin for each.
#[test]
fn degree_count_subquery_with_a_landing_label() {
    // a -> m1 (:P:H), a -> m2 (:P); m1 -> t1 (:H), m1 -> t2 (:P); m2 -> t1.
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"name\":\"a\"}}\n",
        "{\"id\":\"m1\",\"labels\":[\"P\",\"H\"],\"props\":{\"name\":\"m1\"}}\n",
        "{\"id\":\"m2\",\"labels\":[\"P\"],\"props\":{\"name\":\"m2\"}}\n",
        "{\"id\":\"t1\",\"labels\":[\"H\"],\"props\":{\"name\":\"t1\"}}\n",
        "{\"id\":\"t2\",\"labels\":[\"P\"],\"props\":{\"name\":\"t2\"}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"m1\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"m2\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"m1\",\"to\":\"t1\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e4\",\"from\":\"m1\",\"to\":\"t2\",\"type\":\"S\",\"props\":{}}\n",
        "{\"id\":\"e5\",\"from\":\"m2\",\"to\":\"t1\",\"type\":\"T\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?}"),
        }
    };
    // Every case against a DECLINING twin: the same body with a sub-`WHERE` on the far node,
    // which is not a label test and so falls to the general materializing path. No node is
    // named `zz`, so the predicate keeps everything.
    let both = |body: &str, far_var: &str, want: f64| {
        let fast = format!("MATCH (u:P) WHERE u.name='a' RETURN COUNT {{ {body} }} AS c");
        let slow = format!(
            "MATCH (u:P) WHERE u.name='a' RETURN COUNT {{ {body} WHERE {far_var}.name <> 'zz' }} AS c"
        );
        assert_eq!(n(&fast), want, "label branch: {fast}");
        assert_eq!(n(&slow), want, "general path: {slow}");
    };

    // ONE hop: the label selects, a multi-labelled node matches either of its labels, and an
    // UNKNOWN label matches nothing (never everything).
    both("(u)-[:T]->(x:H)", "x", 1.0);
    both("(u)-[:T]->(x:P)", "x", 2.0);
    both("(u)-[:T]->(x:ZZZ)", "x", 0.0);
    both("(u)-[:T]->(x)", "x", 2.0);
    // The TYPE still selects underneath the label.
    both("(u)-[:S]->(x:P)", "x", 0.0);
    // And the DIRECTION: nothing points at `a`.
    both("(u)<-[:T]-(x:P)", "x", 0.0);

    // TWO hops with the label on the END — the walk is the last hop only.
    both("(u)-[:T]->(x)-[:T]->(y:H)", "y", 2.0); // m1->t1 and m2->t1
    both("(u)-[:T]->(x)-[:T]->(y:P)", "y", 0.0); // t2 is reached by S, not T
    both("(u)-[:T]->(x)-[:S]->(y:P)", "y", 1.0); // m1 -S-> t2

    // A label on a MIDDLE position is a filter the chain must REFUSE: a degree cannot say which
    // of a vertex's edges land somewhere that passes, and the slot check is what enforces it.
    // The answers still have to be right, by the general path.
    both("(u)-[:T]->(x:H)-[:T]->(y)", "y", 1.0); // only m1 is :H, and it has one T out-edge
    both("(u)-[:T]->(x:H)-[:T]->(y:H)", "y", 1.0);
    both("(u)-[:T]->(x:P)-[:T]->(y)", "y", 2.0);
}

/// An UNCORRELATED subquery body is a self-contained plan, so item 501 does two things to it:
/// `COUNT { … }` is counted INSIDE the plan (not by materializing a row per match and tallying),
/// and the body is optimized, which `opt` never does for it (item 500).
///
/// The oracle throughout is the SAME question asked at the top level, which is a different code
/// path entirely — the body is uncorrelated, so it has a top-level twin by construction.
#[test]
fn uncorrelated_subquery_bodies_are_counted_and_optimized() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\",\"H\"],\"props\":{\"age\":1}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"age\":2}}\n",
        "{\"id\":\"c\",\"labels\":[\"P\"],\"props\":{\"age\":2}}\n",
        "{\"id\":\"d\",\"labels\":[\"Q\"],\"props\":{\"age\":3}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"b\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"a\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let one = |q: &str| -> Value {
        let out = run(&super::parse(q).unwrap(), &store);
        assert!(!out.rows.is_empty(), "no rows for {q}");
        out.rows[0][0].clone()
    };
    let num = |q: &str| -> f64 {
        match one(q) {
            Value::Num(x) => x,
            o => panic!("want num, got {o:?} for {q}"),
        }
    };
    // The subquery is uncorrelated, so it has a TOP-LEVEL twin asking the same thing through a
    // different path. Both are asserted, and against a hand value.
    let both = |body: &str, want: f64| {
        let sub = format!("MATCH (u:P) WHERE u.age = 1 RETURN COUNT {{ {body} }} AS c");
        let top = format!("MATCH {body} RETURN count(*) AS c");
        assert_eq!(num(&sub), want, "subquery: {sub}");
        assert_eq!(num(&top), want, "top level: {top}");
    };

    both("(x:P)", 3.0);
    both("(x:Q)", 1.0);
    both("(x:ZZZ)", 0.0); // an unknown label matches nothing
    both("(x:P)-[:T]->(y)", 3.0);
    both("(x:P)-[:T]->(y)-[:T]->(z)", 1.0); // only a->b->c
    both("(x:P {age: 2})", 2.0); // the seedable equality — the half `optimize` earns
    both("(x:P)-[:T]->(y:P {age: 2})", 3.0);
    both("(x:H)", 1.0);

    // A body whose count is ZERO must still broadcast 0 to every outer row, not drop the row.
    let out = run(
        &super::parse("MATCH (u:P) RETURN u.age AS a, COUNT { MATCH (z:ZZZ) } AS c").unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 3);
    for r in &out.rows {
        match r[1] {
            Value::Num(x) => assert_eq!(x, 0.0),
            ref o => panic!("want 0, got {o:?}"),
        }
    }

    // The sibling uncorrelated forms are NOT counted in the plan and must keep working: EXISTS
    // is a row test and VALUE returns the body's own single value.
    assert_eq!(
        num("MATCH (u:P) WHERE u.age = 1 AND EXISTS { MATCH (z:Q) } RETURN u.age AS a"),
        1.0
    );
    let out = run(
        &super::parse("MATCH (u:P) WHERE EXISTS { MATCH (z:ZZZ) } RETURN u.age AS a").unwrap(),
        &store,
    );
    assert_eq!(out.rows.len(), 0);
    assert_eq!(
        num("MATCH (u:P) WHERE u.age = 1 RETURN VALUE { MATCH (z:Q) RETURN z.age } AS v"),
        3.0
    );
    // And the VALUE spelling of the count agrees with the COUNT spelling (item 499's pair, here
    // in its uncorrelated form).
    assert_eq!(
        num("MATCH (u:P) WHERE u.age = 1 RETURN VALUE { MATCH (z:P) RETURN count(*) } AS v"),
        3.0
    );
}

/// What an OPTIONAL hop COUNTS: Σ max(degree, 1), since a source with no matching neighbour
/// still yields one row — and what it must FILTER, which is the bug this pins.
///
/// `OPTIONAL MATCH (u)-[:T]->(x:Q)` discarded the landing LABEL entirely: `node_plain`'s label
/// was bound to `_lbl2` and never used, so every neighbour matched and rows came back whose
/// `x` is not a `:Q`. The TS engine filters them, so the two engines disagreed (item 508).
///
/// Each count is also asked through a DECLINING TWIN — the same body with an inline landing
/// predicate that passes everything (`x WHERE x.name <> 'zz'`), which is a different route
/// through the same question. A trailing `WHERE` inside `OPTIONAL MATCH` is not supported at
/// all here, so the inline form is the only twin available.
#[test]
fn optional_hop_count_and_its_landing_filter() {
    // a -> b, a -> c (both T); b -> b (S); d and z have no out-edges at all.
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"name\":\"a\"}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"name\":\"b\"}}\n",
        "{\"id\":\"c\",\"labels\":[\"Q\"],\"props\":{\"name\":\"c\"}}\n",
        "{\"id\":\"d\",\"labels\":[\"P\"],\"props\":{\"name\":\"d\"}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"b\",\"to\":\"b\",\"type\":\"S\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?} for {q}"),
        }
    };
    // `body` names the landing variable `x`, so the twin can predicate on it.
    let both = |body: &str, want: f64| {
        let fast = format!("MATCH (u:P) OPTIONAL MATCH {body} RETURN count(*) AS c");
        // The INLINE landing predicate, not a trailing `WHERE` — native does not support a
        // `WHERE` inside `OPTIONAL MATCH` at all ("E_NOT_IMPLEMENTED"), and the inline form is
        // exactly what sets `landing_pred`, which is the thing the fast path refuses.
        let slow = format!(
            "MATCH (u:P) OPTIONAL MATCH {} RETURN count(*) AS c",
            body.replace("(x)", "(x WHERE x.name <> 'zz')")
        );

        assert_eq!(n(&fast), want, "degree sum: {fast}");
        assert_eq!(n(&slow), want, "general path: {slow}");
    };

    // Three `:P` sources (a, b, d). `a` has two T out-edges, `b` and `d` none — so 2 + 1 + 1.
    both("(u)-[:T]->(x)", 4.0);
    // Untyped: `b` now has one (its S self-loop), so 2 + 1 + 1 is unchanged by coincidence —
    // use the S type alone to separate them: only `b` matches, so 1 + 1 + 1.
    both("(u)-[:S]->(x)", 3.0);
    both("(u)-[]->(x)", 4.0);
    // An unknown type matches nothing, so EVERY source null-fills: one row each.
    both("(u)-[:NOPE]->(x)", 3.0);
    // Reversed: `b` and `c` are pointed at, but `c` is not `:P`; sources are a, b, d, so
    // in-degrees 0, 1, 0 -> 1 + 1 + 1.
    both("(u)<-[:T]-(x)", 3.0);
    // Undirected at a self-loop: GQL traverses it once, so `b` has one S edge either way.
    both("(u)-[:S]-(x)", 3.0);

    // The LANDING LABEL: only `c` is `:Q`, reached once from `a`; `b` has a T edge but to a
    // `:P`, so it null-fills like `d`. 1 + 1 + 1. This read 4 before the fix — `a` counted
    // BOTH its T edges — and the TS engine has always said 3.
    assert_eq!(
        n("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x:Q) RETURN count(*) AS c"),
        3.0
    );
    // And the rows themselves, which is where a dropped label is visible rather than merely
    // mis-counted.
    let rows = run(
        &super::parse("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x:Q) RETURN u.name AS u, x.name AS x")
            .unwrap(),
        &store,
    );
    let mut got: Vec<String> = rows
        .rows
        .iter()
        .map(|r| format!("{:?}/{:?}", r[0], r[1]))
        .collect();

    got.sort();
    assert_eq!(
        got,
        vec![
            "Str(\"a\")/Str(\"c\")",
            "Str(\"b\")/Null",
            "Str(\"d\")/Null"
        ]
    );
    // A COMPOUND label expression is carried too, not just a bare name — `node_plain` returns
    // the two separately and dropping either one answers wrongly.
    assert_eq!(
        n("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x:!P) RETURN count(*) AS c"),
        3.0
    );
    assert_eq!(
        n("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x:P|Q) RETURN count(*) AS c"),
        4.0
    );
    // An inline PROPERTY and a label together, both carried.
    assert_eq!(
        n("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x:Q {name: 'c'}) RETURN count(*) AS c"),
        3.0
    );
    assert_eq!(
        n("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x:Q {name: 'zz'}) RETURN count(*) AS c"),
        3.0
    );

    // `count(DISTINCT …)` over an optional hop counts ENDPOINTS, and a null-filled row has
    // none — a different question from the floored sum, and the arm declines it.
    assert_eq!(
        n("MATCH (u:P) OPTIONAL MATCH (u)-[:T]->(x) RETURN count(DISTINCT x) AS c"),
        2.0
    );

    // A DEEP chain feeding the optional hop takes the other arm of the same fast path (a
    // per-node count array rather than a materialized frontier), and the floor applies there
    // too: `a` has two T out-edges, so two rows reach `m` in {b, c}, and neither has a T
    // out-edge — so both null-fill, for 2.
    assert_eq!(
        n("MATCH (u:P)-[:T]->(m) OPTIONAL MATCH (m)-[:T]->(x) RETURN count(*) AS c"),
        2.0
    );
    // The same chain where the middles DO have out-edges, via the S type: `b -S-> b`, so the
    // `b` row contributes 1 and the `c` row null-fills.
    assert_eq!(
        n("MATCH (u:P)-[:T]->(m) OPTIONAL MATCH (m)-[:S]->(x) RETURN count(*) AS c"),
        2.0
    );
    // TWO hops feeding the optional one, which is what actually reaches the deep arm — one hop
    // takes the shallow one, and a test that only exercised the shallow arm left the deep
    // arm's floor untested (its mutant survived until this case existed). `a -T-> b -S-> b`
    // is the single row in, and `b` has no T out-edge, so it null-fills: 1, not 0.
    assert_eq!(
        n("MATCH (u:P)-[:T]->(m)-[:S]->(w) OPTIONAL MATCH (w)-[:T]->(x) RETURN count(*) AS c"),
        1.0
    );

    // The non-optional twin is the control the floor must not reach: 2 + 0 + 0.
    assert_eq!(
        n("MATCH (u:P) MATCH (u)-[:T]->(x) RETURN count(*) AS c"),
        2.0
    );
}

/// `count(*)` over an UNWIND is Σ the list lengths — the input rows evaluated once each, not one
/// row per element (item 519). ISO's rule is the arithmetic: a LIST contributes its length, NULL
/// contributes 0, and any other scalar contributes 1 as a one-element singleton.
///
/// Each count is also asked as `count(*) + 0`, an aggregate EXPRESSION that declines the fast
/// path, so the general `unwind_rows` answers the same question — the two routes must agree.
#[test]
fn unwind_count_is_the_sum_of_the_list_lengths() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"tags\":[1,2,3]}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"tags\":[9]}}\n",
        "{\"id\":\"c\",\"labels\":[\"P\"],\"props\":{\"tags\":[]}}\n",
        "{\"id\":\"d\",\"labels\":[\"P\"],\"props\":{\"tags\":\"solo\"}}\n",
        "{\"id\":\"e\",\"labels\":[\"P\"],\"props\":{}}\n",
        "{\"id\":\"q\",\"labels\":[\"Q\"],\"props\":{\"tags\":[1,2,3,4]}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?} for {q}"),
        }
    };
    let both = |q: &str, want: f64| {
        assert_eq!(n(q), want, "fast path: {q}");

        let twin = q.replace("count(*)", "count(*) + 0");

        assert_eq!(n(&twin), want, "general path: {twin}");
    };

    // 3 + 1 + 0 (empty) + 1 (a scalar is a singleton) + 0 (the key is missing) = 5.
    both("MATCH (n:P) FOR t IN n.tags RETURN count(*) AS c", 5.0);
    both("MATCH (n:Q) FOR t IN n.tags RETURN count(*) AS c", 4.0);
    // Unlabelled: every vertex.
    both("MATCH (n) FOR t IN n.tags RETURN count(*) AS c", 9.0);
    // A key nothing carries is zero, not one per row.
    both("MATCH (n:P) FOR t IN n.nope RETURN count(*) AS c", 0.0);

    // A ROW-INVARIANT list is evaluated once and multiplied — five `:P` rows times three.
    both("MATCH (n:P) FOR x IN [1, 2, 3] RETURN count(*) AS c", 15.0);
    both("MATCH (n:P) FOR x IN [] RETURN count(*) AS c", 0.0);
    // A different length, so the multiplication is pinned rather than just the shape.
    both("MATCH (n:P) FOR x IN [1, 2] RETURN count(*) AS c", 10.0);

    // `count(t)` counts the ELEMENTS that are non-null, which is a different question: the
    // scalar and the three-element list contribute, the empty list and the missing key do not.
    assert_eq!(n("MATCH (n:P) FOR t IN n.tags RETURN count(t) AS c"), 5.0);
}

/// A correlated subquery body's LABEL test is canonicalized to `IsLabeled` (item 521).
///
/// `opt` never descends into a `Plan` nested inside an `Expr` (item 500), so a correlated body
/// kept GQL's raw `'L' IN labels(slot)` — a `Value::List` built and a string hashed per row.
/// `COUNT { (x)-[:T]->(b:Q) WHERE b.n > 1 }` cost 186.1 ms at 200,000 vertices against 17.9 for
/// the same body with the label dropped.
///
/// The answer must not move, so every case is asked THREE ways: as the subquery, as the
/// top-level pattern that means the same thing (which `opt` has always canonicalized), and —
/// for the shapes the rewrite must REFUSE — with the plan asserted to still hold the raw call.
/// A rewrite whose answers agree is not yet evidence that it fired, so the plan text is read
/// directly in every case.
#[test]
fn a_correlated_body_label_test_is_canonicalized() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"n\":1}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\",\"Q\"],\"props\":{\"n\":2}}\n",
        "{\"id\":\"c\",\"labels\":[\"Q\"],\"props\":{\"n\":3}}\n",
        "{\"id\":\"d\",\"labels\":[\"R\"],\"props\":{\"n\":4}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"a\",\"to\":\"d\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e4\",\"from\":\"b\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let plan = |q: &str| format!("{:?}", super::parse(q).unwrap());
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?} for {q}"),
        }
    };

    // THE SHAPE THAT MOTIVATED IT. `a` has three `:T` out-edges, landing on `:P,:Q`, `:Q`
    // and `:R`; two of those are `:Q`, and one of the two has `n > 1`.
    let q = "MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[:T]->(b:Q) WHERE b.n > 1 } AS c";
    assert_eq!(n(q), 2.0);
    assert!(
        plan(q).contains("IsLabeled"),
        "the rewrite did not fire: {}",
        plan(q)
    );
    assert!(
        !plan(q).contains("\"labels\""),
        "a raw labels() call survived: {}",
        plan(q)
    );
    // The top-level spelling of the same question — the equivalent-spellings rule.
    assert_eq!(
        n("MATCH (x:P)-[:T]->(b:Q) WHERE x.n = 1 AND b.n > 1 RETURN count(*) AS c"),
        2.0
    );

    // EXISTS and VALUE reach the same body builder, so both must be canonicalized too.
    let e = "MATCH (x:P) WHERE EXISTS { (x)-[:T]->(b:Q) WHERE b.n > 2 } RETURN count(*) AS c";
    assert_eq!(n(e), 2.0); // both `a` and `b` reach `c` (`:Q`, n = 3)
    assert!(
        plan(e).contains("IsLabeled"),
        "EXISTS body not canonicalized"
    );

    let v = "MATCH (x:P) WHERE x.n = 1 RETURN VALUE { MATCH (x)-[:T]->(b:Q) RETURN max(b.n) } AS m";
    assert_eq!(n(v), 3.0);
    assert!(
        plan(v).contains("IsLabeled"),
        "VALUE body not canonicalized"
    );

    // A label on the LANDING of a two-hop body: the slot must be the one the SECOND hop
    // appended, which is what makes the endpoint match (and not the middle) load-bearing.
    let two = "MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[:T]->(m)-[:T]->(w:Q) } AS c";
    assert_eq!(n(two), 1.0); // a -> b -> c, and c is :Q
    assert!(
        plan(two).contains("IsLabeled"),
        "two-hop body not canonicalized"
    );
    // Its MIDDLE twin asks a different question, and must still answer it. This one is also
    // the only case that reaches a filter sitting BELOW an `Expand`, so it is what says the
    // walk recurses through the hop rather than stopping at the outermost node.
    let mid = "MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[:T]->(m:Q)-[:T]->(w) } AS c";
    assert_eq!(n(mid), 1.0); // a -> b(:Q) -> c
    assert!(
        !plan(mid).contains("\"labels\""),
        "a filter under a hop was not reached: {}",
        plan(mid)
    );

    // A NEGATED label, and a label under OR — the combinators the predicate walk recurses
    // through. `a`'s three neighbours: `:P,:Q`, `:Q`, `:R`.
    let neg =
        "MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[:T]->(b) WHERE NOT b IS LABELED Q } AS c";
    assert_eq!(n(neg), 1.0);
    let alt = "MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[:T]->(b) WHERE b IS LABELED Q OR b.n = 4 } AS c";
    assert_eq!(n(alt), 3.0);
    // Both spellings answer the same either way, so the ANSWER cannot say whether the walk
    // recursed — only the plan can. Without these two, dropping the `Not` arm is invisible.
    for q in [neg, alt] {
        assert!(
            plan(q).contains("IsLabeled"),
            "the combinator was not walked: {}",
            plan(q)
        );
        assert!(
            !plan(q).contains("\"labels\""),
            "a raw labels() call survived: {}",
            plan(q)
        );
    }

    // THE REFUSALS. A BOUND EDGE's label test means its TYPE, which `IsLabeled` (node labels)
    // would answer wrongly — the edge sits one slot BELOW the endpoint, so the exact-endpoint
    // match declines it and the raw call survives in the plan.
    let edge =
        "MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[r:T]->(b) WHERE r IS LABELED T } AS c";
    assert_eq!(n(edge), 3.0);
    assert!(
        !plan(edge).contains("IsLabeled"),
        "an EDGE label test was rewritten as a node test: {}",
        plan(edge)
    );
    // …and it is the SAME spelling the node case rewrites, so the refusal is about the slot
    // and not about the edge arriving as some other expression the walk never sees.
    assert!(
        plan(edge).contains("\"labels\""),
        "the edge test is not a labels() call, so refusing it proves nothing: {}",
        plan(edge)
    );
    // And the edge test still answers its own question: no `:T` edge is labelled `Q`.
    assert_eq!(
        n("MATCH (x:P) WHERE x.n = 1 RETURN COUNT { (x)-[r:T]->(b) WHERE r IS LABELED Q } AS c"),
        0.0
    );

    // An OUTER slot is never claimed, whatever it holds. The body correlates on `x`, and the
    // rewrite must not reach back past the body's own appended slots.
    assert_eq!(
        n("MATCH (x:P) WHERE x IS LABELED P AND x.n = 1 RETURN COUNT { (x)-[:T]->(b:Q) } AS c"),
        2.0
    );
}

/// The SAME canonicalization, for the OTHER correlated body: a `CALL (x) { … }` arm (item 522).
///
/// Item 521 patched `correlated_subquery_body`, which `EXISTS` / `COUNT` / `VALUE` share. A CALL
/// arm is built by `call_arm` and never passed through it, so it kept the raw `'L' IN
/// labels(slot)`: `CALL (x) { MATCH (x)-[:KNOWS]->(b:Half) WHERE b.age > 50 RETURN b }` cost
/// 171.4 ms at 200,000 vertices against 8.1 for the same arm with the label dropped.
///
/// The arm's body is PROVENANCE-TAGGED — slot `outer_width` holds the per-outer-row id — so the
/// `Plan::Row` leaf stands for `outer_width + 1` columns, one more than a bare outer row. Get
/// that wrong and the endpoint match silently never fires, so every case reads the plan.
#[test]
fn a_call_arm_label_test_is_canonicalized() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"n\":1}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\",\"Q\"],\"props\":{\"n\":2}}\n",
        "{\"id\":\"c\",\"labels\":[\"Q\"],\"props\":{\"n\":3}}\n",
        "{\"id\":\"d\",\"labels\":[\"R\"],\"props\":{\"n\":4}}\n",
        "{\"id\":\"e1\",\"from\":\"a\",\"to\":\"b\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e2\",\"from\":\"a\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e3\",\"from\":\"a\",\"to\":\"d\",\"type\":\"T\",\"props\":{}}\n",
        "{\"id\":\"e4\",\"from\":\"b\",\"to\":\"c\",\"type\":\"T\",\"props\":{}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let plan = |q: &str| format!("{:?}", super::parse(q).unwrap());
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?} for {q}"),
        }
    };
    // Reads the plan as well as the answer, because both spellings answer the same — only the
    // plan can say the rewrite fired (item 521's finding, and the reason this test exists at
    // all rather than relying on the CALL cases the suite already had).
    let fired = |q: &str| {
        assert!(
            !plan(q).contains("\"labels\""),
            "a raw labels() call survived: {}",
            plan(q)
        );
    };

    // THE YIELDING FORM. `a` reaches `b` (`:P,:Q`, n = 2) and `c` (`:Q`, n = 3); `b` reaches
    // `c`. With `n > 1` that is 2 + 1 = 3 rows.
    let y = "MATCH (x:P) CALL (x) { MATCH (x)-[:T]->(b:Q) WHERE b.n > 1 RETURN b } \
             RETURN count(*) AS c";
    assert_eq!(n(y), 3.0);
    fired(y);

    // THE SCALAR-AGGREGATE FORM, which leaves `CallInline` entirely and becomes a
    // `CountSubquery` / `AggSubquery` in a projection — a different construction site reading
    // the same arm.
    let agg = "MATCH (x:P) WHERE x.n = 1 CALL (x) { MATCH (x)-[:T]->(b:Q) RETURN count(*) AS k } \
               RETURN k AS c";
    assert_eq!(n(agg), 2.0);
    fired(agg);
    let mx = "MATCH (x:P) WHERE x.n = 1 CALL (x) { MATCH (x)-[:T]->(b:Q) RETURN max(b.n) AS k } \
              RETURN k AS c";
    assert_eq!(n(mx), 3.0);
    fired(mx);

    // A UNION TAIL: every arm goes through `call_arm`, so the second one is canonicalized too.
    // `:Q` neighbours of `a` are b and c; `:R` neighbours are d. UNION ALL keeps all three.
    let u = "MATCH (x:P) WHERE x.n = 1 \
             CALL (x) { MATCH (x)-[:T]->(b:Q) RETURN b UNION ALL MATCH (x)-[:T]->(b:R) RETURN b } \
             RETURN count(*) AS c";
    assert_eq!(n(u), 3.0);
    fired(u);

    // A label BETWEEN two hops inside the arm — the filter sits below an `Expand`, so this is
    // what says the walk recurses here too.
    let two = "MATCH (x:P) WHERE x.n = 1 CALL (x) { MATCH (x)-[:T]->(m:Q)-[:T]->(w) RETURN w } \
               RETURN count(*) AS c";
    assert_eq!(n(two), 1.0); // a -> b(:Q) -> c
    fired(two);

    // THE REFUSAL. A bound edge's label test means its TYPE; it sits one slot below the
    // endpoint and must survive as a raw call.
    let edge = "MATCH (x:P) WHERE x.n = 1 \
                CALL (x) { MATCH (x)-[r:T]->(b) WHERE r IS LABELED T RETURN b } \
                RETURN count(*) AS c";
    assert_eq!(n(edge), 3.0);
    assert!(
        !plan(edge).contains("IsLabeled"),
        "an EDGE label test was rewritten as a node test: {}",
        plan(edge)
    );
    assert!(
        plan(edge).contains("\"labels\""),
        "the edge test is not a labels() call, so refusing it proves nothing: {}",
        plan(edge)
    );
}

/// `percentile_cont`/`percentile_disc` with an OUT-OF-RANGE fraction (item 530).
///
/// The `cont` branch indexed `nums[rn.ceil()]` with `rn = frac * (n - 1)` and nothing clamped
/// `frac`, so `percentile_cont(n.age, 2)` over two rows PANICKED — `index out of bounds: the len
/// is 2 but the index is 2` — and surfaced as `query evaluation panicked` rather than an error.
/// The `disc` branch survived on its own `.min(n - 1)`.
///
/// The TS engine clamps the fraction when it lowers the literal, so the fix is the same clamp at
/// the point of USE here: above 1 is the maximum, below 0 the minimum. Found by pricing the
/// aggregate enum; nothing generated an out-of-range fraction.
#[test]
fn an_out_of_range_percentile_fraction_is_clamped() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"n\":40}}\n",
        "{\"id\":\"b\",\"labels\":[\"P\"],\"props\":{\"n\":10}}\n",
        "{\"id\":\"c\",\"labels\":[\"P\"],\"props\":{\"n\":20}}\n",
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let n = |q: &str| -> f64 {
        match run(&super::parse(q).unwrap(), &store).rows[0][0] {
            Value::Num(x) => x,
            ref o => panic!("want num, got {o:?} for {q}"),
        }
    };
    let p = |f: &str, cont: bool| -> f64 {
        let name = if cont {
            "percentile_cont"
        } else {
            "percentile_disc"
        };

        n(&format!("MATCH (x:P) RETURN {name}(x.n, {f}) AS m"))
    };

    // In range first, so the clamp is read against a working scale: 10 / 20 / 40 sorted.
    assert_eq!(p("0", true), 10.0);
    assert_eq!(p("0.5", true), 20.0);
    assert_eq!(p("1", true), 40.0);
    assert_eq!(p("0", false), 10.0);
    assert_eq!(p("1", false), 40.0);

    // ABOVE one: the maximum, both branches. These are the two that panicked.
    for f in ["1.0001", "1.5", "2", "100"] {
        assert_eq!(p(f, true), 40.0, "cont at {f}");
        assert_eq!(p(f, false), 40.0, "disc at {f}");
    }

    // BELOW zero: the minimum, both branches.
    for f in ["-0.0001", "-1", "-100"] {
        assert_eq!(p(f, true), 10.0, "cont at {f}");
        assert_eq!(p(f, false), 10.0, "disc at {f}");
    }

    // A SINGLE row is the edge the interpolation divides by (`n - 1` is 0), so it is checked
    // rather than left to the three-row case.
    let one = crate::ndjson::from_ndjson("{\"id\":\"z\",\"labels\":[\"Q\"],\"props\":{\"n\":7}}\n")
        .unwrap();
    for f in ["0", "0.5", "1", "2", "-1"] {
        for name in ["percentile_cont", "percentile_disc"] {
            let q = format!("MATCH (x:Q) RETURN {name}(x.n, {f}) AS m");

            match run(&super::parse(&q).unwrap(), &one).rows[0][0] {
                Value::Num(x) => assert_eq!(x, 7.0, "{q}"),
                ref o => panic!("want num, got {o:?} for {q}"),
            }
        }
    }
}

/// Item 2592: the GQL arity sweep. The parser spells every list the same way —
/// `loop { <element> ; if !self.eat(&Tok::Comma) { break } }` — so "does a test spell
/// the MULTI-element form?" is mechanical, and truncating the parsed vector to ONE
/// element is the arity mutant. Nine sites, FIVE survived with zero failures, all
/// wrong answers: `sort_keys` (a `WITH`/`HAVING` ORDER BY), `standalone_sort_keys`
/// (a statement-position ORDER BY), `optional_match`'s inline filter map, and both
/// `_MERGE` assignment lists. The four that were caught: `order_keys` (the
/// RETURN-position ORDER BY, 1), the ordinary inline property map (38), `return_items`
/// (113), the `CALL … YIELD` column list (17).
///
/// THE TIE IS THE WHOLE POINT. A multi-key ORDER BY whose first key is unique cannot
/// see the second key at all, so each row below ties on the first key and is asserted
/// against the SINGLE-key order with `assert_ne!` — without that the test would pass
/// against a parser that read one key.
#[test]
fn a_with_order_by_reads_every_sort_key() {
    let mut st = Builder::default().build();
    // Insertion order disagrees with name order INSIDE each `g` group.
    exec_gql(
        &mut st,
        "INSERT (:P {g: 1, name: 'b'}), (:P {g: 2, name: 'd'}), \
         (:P {g: 1, name: 'a'}), (:P {g: 2, name: 'c'})",
    );
    let seq = |st: &Store, q: &str| -> Vec<String> {
        let p = crate::opt::optimize_indexed(super::parse(q).unwrap(), st);
        run(&p, st)
            .rows
            .iter()
            .map(|r| format!("{:?}", r[0]))
            .collect()
    };
    let want: Vec<String> = ["a", "b", "c", "d"]
        .iter()
        .map(|x| format!("{:?}", s(x)))
        .collect();

    // `WITH … ORDER BY` goes through `sort_keys` (keys are OUTPUT aliases).
    let two = seq(
        &st,
        "MATCH (p:P) WITH p.g AS g, p.name AS name ORDER BY g, name RETURN name",
    );
    assert_eq!(two, want);
    // The fixture's own property: one key alone does NOT produce that order, so the
    // row above is really about the second key. (What the one-key order IS stays
    // unasserted — a tie's order is implementation-dependent.)
    let one = seq(
        &st,
        "MATCH (p:P) WITH p.g AS g, p.name AS name ORDER BY g RETURN name",
    );
    assert_ne!(one, want, "the first key alone must not settle the order");

    // A statement-position ORDER BY goes through `standalone_sort_keys` (full
    // expressions over the bindings, no output aliases).
    let standalone = seq(
        &st,
        "MATCH (p:P) ORDER BY p.g, p.name RETURN p.name AS name",
    );
    assert_eq!(standalone, want);
    let standalone_one = seq(&st, "MATCH (p:P) ORDER BY p.g RETURN p.name AS name");
    assert_ne!(standalone_one, want);
}

/// Item 2592: `OPTIONAL MATCH (m:M {a: 1, b: 2})` must apply BOTH inline filters.
/// Truncating that list to one failed nothing: no test anywhere spelled a two-key
/// inline filter map on an OPTIONAL MATCH. The decoy row is the node that satisfies
/// the FIRST key only — without it the second filter is unobservable.
#[test]
fn an_optional_match_applies_every_inline_filter() {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:P {name: 'p'}), (:M {a: 1, b: 2, tag: 'both'}), (:M {a: 1, b: 9, tag: 'first only'})",
    );
    let tags = |st: &Store, q: &str| -> Vec<String> {
        let p = crate::opt::optimize_indexed(super::parse(q).unwrap(), st);
        let out = run(&p, st);
        let mut v: Vec<String> = out.rows.iter().map(|r| format!("{:?}", r[0])).collect();
        v.sort();
        v
    };
    // Both keys: only the `both` node matches, so ONE row.
    assert_eq!(
        tags(
            &st,
            "MATCH (p:P) OPTIONAL MATCH (m:M {a: 1, b: 2}) RETURN m.tag AS tag"
        ),
        vec![format!("{:?}", s("both"))]
    );
    // The first key alone matches TWO — the control that makes the row above mean
    // "every filter was read" rather than "the pattern matched something".
    assert_eq!(
        tags(
            &st,
            "MATCH (p:P) OPTIONAL MATCH (m:M {a: 1}) RETURN m.tag AS tag"
        )
        .len(),
        2
    );
}

/// Item 2592: a `_MERGE` write list — `_ON_CREATE SET u.x = 1, u.y = 2` — must apply
/// every assignment. `assign_list` (the node form) and `assign_list_slotted` (the edge
/// form, which keeps each target's slot) both survived truncation to one assignment
/// with zero failures: every existing row writes exactly one property. Each arm has
/// TWO call sites, create and update, and both are exercised here.
#[test]
fn a_merge_write_list_applies_every_assignment() {
    let mut st = Builder::default().build();
    // `_MERGE` requires a unique constraint on the keyed label (and on the edge
    // form's other endpoint), exactly as the existing merge tests declare.
    st.create_unique_constraint("User", &["email"]).unwrap();
    st.create_unique_constraint("Team", &["id"]).unwrap();
    let pair = |st: &Store, q: &str| -> String {
        let p = crate::opt::optimize_indexed(super::parse(q).unwrap(), st);
        let out = run(&p, st);
        format!("{:?}/{:?}", out.rows[0][0], out.rows[0][1])
    };

    exec_gql(
        &mut st,
        "_MERGE (u:User {email: 'a'}) _ON_CREATE SET u.x = 1, u.y = 2",
    );
    assert_eq!(
        pair(&st, "MATCH (u:User) RETURN u.x AS x, u.y AS y"),
        format!("{:?}/{:?}", n(1.0), n(2.0)),
        "the create arm must write both"
    );
    exec_gql(
        &mut st,
        "_MERGE (u:User {email: 'a'}) _ON_UPDATE SET u.x = 3, u.y = 4",
    );
    assert_eq!(
        pair(&st, "MATCH (u:User) RETURN u.x AS x, u.y AS y"),
        format!("{:?}/{:?}", n(3.0), n(4.0)),
        "the update arm must write both"
    );

    // The edge form, through `assign_list_slotted`. Both endpoints must already
    // exist — an edge `_MERGE` keys on them rather than creating them.
    exec_gql(&mut st, "INSERT (:Team {id: 't1'})");
    exec_gql(
        &mut st,
        "_MERGE (u:User {email: 'a'})-[m:MEMBER]->(t:Team {id: 't1'}) \
         _ON_CREATE SET m.role = 'admin', m.rank = 1",
    );
    assert_eq!(
        pair(
            &st,
            "MATCH ()-[m:MEMBER]->() RETURN m.role AS role, m.rank AS rank"
        ),
        format!("{:?}/{:?}", s("admin"), n(1.0)),
        "the edge create arm must write both"
    );
    exec_gql(
        &mut st,
        "_MERGE (u:User {email: 'a'})-[m:MEMBER]->(t:Team {id: 't1'}) \
         _ON_UPDATE SET m.role = 'owner', m.rank = 2",
    );
    assert_eq!(
        pair(
            &st,
            "MATCH ()-[m:MEMBER]->() RETURN m.role AS role, m.rank AS rank"
        ),
        format!("{:?}/{:?}", s("owner"), n(2.0)),
        "the edge update arm must write both"
    );
}

/// Owner ruling Q4 (item 3712): an unaliased COMPUTED item is named by its source text as written
/// (`col<i>` before), a variable and a property keep `n` / `n.k`, and two items with one name raise.
#[test]
fn unaliased_computed_columns_are_named_by_source_text() {
    let named = |q: &str, want: &str| {
        let plan = format!("{:?}", super::parse(q).unwrap());
        assert!(
            plan.contains(&format!("{want:?}")),
            "{q}: expected a column named {want:?} in {plan}"
        );
    };
    named("RETURN 1 + 2", "1 + 2");
    named("RETURN 1+2", "1+2");
    named("MATCH (n:P) RETURN count(*)", "count(*)");
    named("MATCH (n:P) RETURN count(*) + 1", "count(*) + 1");
    named("MATCH (n:P) RETURN upper( n.s ) -- c\n", "upper( n.s )");
    named("MATCH (n:P) RETURN n.k /* c */", "n.k");
    named("MATCH (n:P) RETURN abs(n.k) /* c */", "abs(n.k)");
    named("MATCH (n:P) RETURN n.k AS x, n.k + 1", "n.k + 1");
    for (q, name) in [
        ("RETURN 1, 1", "1"),
        ("MATCH (n:P) RETURN n.k, n.k", "n.k"),
        ("MATCH (n:P) RETURN n.k AS a, n.s AS a", "a"),
        ("MATCH (n:P) RETURN count(*), count(*)", "count(*)"),
    ] {
        let err = super::parse(q).unwrap_err();
        assert_eq!(
            err,
            format!("Multiple result columns named '{name}'; rename one with AS"),
            "{q}"
        );
    }
}

/// Owner ruling Q10 (item 3713): the static boolean-context check applies to EVERY inline WHERE
/// (node, edge, quantified endpoint and sub-path, subquery bodies), not only to a clause WHERE.
#[test]
fn a_statically_non_boolean_inline_where_is_rejected_at_parse() {
    for q in [
        "MATCH (n:T WHERE 1) RETURN n",
        "MATCH (n:T WHERE n.n - 1) RETURN n",
        "MATCH (n:T WHERE CAST(n.n AS STRING)) RETURN n",
        "MATCH (a:T)-[e:E WHERE 'x']->(b) RETURN a",
        "MATCH (a:T)-[:E]->(b:T WHERE [1]) RETURN a",
        "MATCH (a:T)-[:E]->{1,2}(b:T WHERE 2) RETURN a",
        "MATCH (a:T) ((x)-[e:E]->(y) WHERE 3){1,2} (b) RETURN a",
        "MATCH (a:T) RETURN COUNT { MATCH (a)-[:E]->(b WHERE 1) } AS c",
    ] {
        let err = super::parse(q).unwrap_err();
        assert!(err.contains("boolean"), "{q}: {err}");
    }
    // A dynamic or boolean inline WHERE still parses.
    for q in [
        "MATCH (n:T WHERE n.n > 1) RETURN n",
        "MATCH (n:T WHERE n.s) RETURN n",
        "MATCH (n:T WHERE CAST(n.n AS BOOLEAN)) RETURN n",
        "MATCH (a:T)-[e:E WHERE e.w = 1]->(b) RETURN a",
    ] {
        assert!(super::parse(q).is_ok(), "{q}");
    }
    // A property VALUE is not a boolean context.
    assert!(super::parse("MATCH (a:T)-[:E]->(b {n: a.n + 1}) RETURN a").is_ok());
}

/// ISO's quoted names and text (item 3777). The answers are compared with the TS engine's in
/// `packages/native/src/test/parity/quoted-names.test.ts`; this pins the lexer and the error wording.
#[test]
fn quoted_sequences_read_as_iso_writes_them() {
    for (src, want) in [
        ("'a'", "a"),
        ("'it''s'", "it's"),
        (r#""say ""hi""""#, r#"say "hi""#),
        ("`a``b`", "a`b"),
        (r"'\t\u00e9\U01F600\`\q'", "\té😀`q"),
        (r"@'a\nb'", r"a\nb"),
        (r"@`a\`", r"a\"),
    ] {
        let (toks, spans, chars) = super::lex(src).unwrap();
        let [super::Tok::Str(got) | super::Tok::DStr(got) | super::Tok::Quoted(got)] = &toks[..]
        else {
            panic!("{src}: {toks:?}");
        };
        assert_eq!(got, want, "{src}");
        assert_eq!(spans, [(0, chars.len())], "{src}");
    }
    for bad in [
        "'a",
        "`a",
        "\"a",
        "'a\\",
        r"'\u12'",
        r"'\u+123'",
        r"'\U110000'",
        "@a",
        "@",
    ] {
        assert!(super::lex(bad).is_err(), "{bad}");
    }
}

#[test]
fn a_reserved_word_needs_quotes_as_a_name_but_not_as_a_property() {
    for q in [
        "INSERT (:Project)",
        "MATCH (n:Project) RETURN n",
        "MATCH ()-[:Project]->() RETURN 1 AS x",
        "MATCH (n) RETURN n.id AS project",
        "MATCH project = (a)-[]->(b) RETURN a",
        "MATCH (project) RETURN 1 AS x",
        "RETURN {project: 1} AS r",
        "FOR x IN [1] RETURN project.id AS id",
    ] {
        let err = super::parse(q).unwrap_err();
        assert!(err.contains("with backticks: `"), "{q}: {err}");
        let quoted = q
            .replace("Project", "`Project`")
            .replace("project", "`project`");
        // Quoted, the last one is an unknown variable, which is no longer about the word.
        let quoted = super::parse(&quoted).map_err(|e| e.contains("backticks"));
        assert_ne!(quoted.map(|_| ()), Err(true), "{q}");
    }
    assert!(super::parse("MATCH (n {project: 1}) SET n.order = 2").is_ok());
}

/// The optimized answer of a read, as sorted one-column numbers.
#[cfg(test)]
fn numbers(st: &Store, sql: &str) -> Vec<f64> {
    let p = crate::opt::optimize_indexed(super::parse(sql).unwrap(), st);
    let mut out: Vec<f64> = run(&p, st)
        .rows
        .iter()
        .map(|r| match r[0] {
            Value::Num(x) => x,
            ref other => panic!("{sql}: {other:?}"),
        })
        .collect();
    out.sort_by(f64::total_cmp);
    out
}

/// 1 -> 2 -> 3 -> 4, `k` 1 1 2 2, `w` 1 2 3.
#[cfg(test)]
fn path_of_four() -> Store {
    let mut st = Builder::default().build();
    exec_gql(
        &mut st,
        "INSERT (:P {id: 1, k: 1})-[:E {w: 1}]->(:P {id: 2, k: 1})-[:E {w: 2}]->(:P {id: 3, k: 2})\
         -[:E {w: 3}]->(:P {id: 4, k: 2})",
    );
    st
}

/// ISO's `<simple query statement>`s in any order, and any of them first (item 3778). `FOR … MATCH … WHERE` panicked in
/// the optimizer, which took the unit row for zero columns wide.
#[test]
fn any_statement_may_lead() {
    let st = path_of_four();
    for (sql, want) in [
        ("LET y = 3 RETURN y + 1 AS x", vec![4.0]),
        (
            "LET y = 1 MATCH (n:P) WHERE n.k = y RETURN n.id AS x",
            vec![1.0, 2.0],
        ),
        ("FILTER 1 = 2 RETURN 5 AS x", vec![]),
        (
            "FILTER 1 = 1 MATCH (n:P) WHERE n.k = 2 RETURN n.id AS x",
            vec![3.0, 4.0],
        ),
        ("LIMIT 0 RETURN 5 AS x", vec![]),
        ("OFFSET 0 LIMIT 1 RETURN 5 AS x", vec![5.0]),
        ("ORDER BY 1 RETURN 5 AS x", vec![5.0]),
        (
            "FOR y IN [1, 2] MATCH (n:P) WHERE n.k = y RETURN n.id AS x",
            vec![1.0, 2.0, 3.0, 4.0],
        ),
        (
            "MATCH (n:P) ORDER BY n.id LIMIT 2 MATCH (n)-[:E]->(m) RETURN m.id AS x",
            vec![2.0, 3.0],
        ),
        (
            "MATCH (n:P) WITH n ORDER BY n.id * -1 LIMIT 1 RETURN n.id AS x",
            vec![4.0],
        ),
    ] {
        assert_eq!(numbers(&st, sql), want, "{sql}");
    }
}

/// A condition inside a continuing MATCH's pattern may read a variable bound before it, on any of its elements, and the
/// join must still pair the right slots (item 3778; the panic it caused was item 157's class).
#[test]
fn continuing_match_conditions_read_earlier_variables() {
    let st = path_of_four();
    for (sql, want) in [
        (
            "MATCH (a:P) MATCH (b:P {k: a.k}) RETURN count(*) AS x",
            vec![8.0],
        ),
        (
            "MATCH (a:P) MATCH (b:P)-[:E]->(c {k: b.k}) RETURN count(*) AS x",
            vec![8.0],
        ),
        (
            "MATCH (a:P) MATCH (b:P)-[:E]->(c {k: a.k}) RETURN count(*) AS x",
            vec![6.0],
        ),
        (
            "MATCH (a:P) MATCH (b:P)-[:E]->(c WHERE c.k = a.k AND c.id > b.id) RETURN count(*) AS x",
            vec![6.0],
        ),
        (
            "MATCH (a:P) MATCH (b:P)-[e:E WHERE e.w = a.id]->(c) RETURN count(*) AS x",
            vec![3.0],
        ),
        (
            "MATCH (a:P) MATCH (b:P)-[:E]->(a {k: b.k}) RETURN a.id AS x",
            vec![2.0, 4.0],
        ),
    ] {
        assert_eq!(numbers(&st, sql), want, "{sql}");
    }
}

/// A path variable lives on across a `CALL { … }` that does not see it, a set operation in the body included.
#[test]
fn a_path_variable_survives_an_unscoped_call() {
    let st = path_of_four();
    for body in [
        "MATCH (c:P {id: 1}) RETURN c.id AS n",
        "RETURN 1 AS n UNION RETURN 1 AS n",
    ] {
        let sql = format!(
            "MATCH p = (a:P {{id: 1}})-[:E]->{{1,3}}(b) CALL {{ {body} }} RETURN path_length(p) AS x"
        );
        assert_eq!(numbers(&st, &sql), vec![1.0, 2.0, 3.0], "{sql}");
    }
}

/// A name set earlier in the same `LET` is read like any variable: its fields, subscripts, and an element's properties.
#[test]
fn a_let_name_has_fields() {
    let st = path_of_four();
    for (sql, want) in [
        ("LET q = {a: {b: 3}}, r = q.a.b RETURN r AS x", vec![3.0]),
        ("RETURN LET q = [4, 5] IN q[1] END AS x", vec![5.0]),
        (
            "MATCH (n:P) LET m = n, r = m.k RETURN r AS x",
            vec![1.0, 1.0, 2.0, 2.0],
        ),
        (
            "MATCH (n:P {id: 3}) RETURN {a: n.id} AS r NEXT RETURN r.a AS x",
            vec![3.0],
        ),
    ] {
        assert_eq!(numbers(&st, sql), want, "{sql}");
    }
}
