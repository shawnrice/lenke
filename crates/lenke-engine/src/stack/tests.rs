//! The model: a graph rebuilt from nothing after every step, by replaying the base's writes and then each open
//! transaction once. It never undoes anything, so it cannot share a mistake with the code under test.

use super::*;
use crate::store::blocks::tests::{blocks, read as read_blocks};
use crate::store::Builder;
use std::collections::BTreeMap;

fn params(p: &[(&str, Value)]) -> Vec<(String, Value)> {
    p.iter()
        .map(|(k, v)| ((*k).to_string(), v.clone()))
        .collect()
}

fn stacked() -> Store {
    let mut st = Builder::default().build();
    enable(&mut st).unwrap();
    st
}

/// The graph as sorted lines: walk order is not part of the contract.
fn lines(st: &Store) -> Vec<String> {
    let mut v: Vec<String> = crate::ndjson::to_ndjson(st)
        .lines()
        .map(|l| {
            // Property key order is not part of it either, and a put can create columns in another order.
            let Ok(Json::Obj(f)) = crate::ndjson::parse_json(l) else {
                panic!("{l}")
            };
            let mut parts: Vec<String> = Vec::new();
            for (k, j) in &f {
                if k == "properties" {
                    let props: BTreeMap<String, String> = params_from_obj(j)
                        .unwrap()
                        .into_iter()
                        .map(|(k, v)| (k, format!("{v:?}")))
                        .collect();
                    parts.push(format!("{props:?}"));
                } else {
                    parts.push(match j {
                        Json::Arr(_) => format!("{k}={:?}", json_str_array(j).unwrap()),
                        _ => format!("{k}={}", json_string(j).unwrap()),
                    });
                }
            }
            parts.join(" ")
        })
        .collect();
    v.sort();
    v
}

fn base_lines(st: &Store) -> Vec<String> {
    let mut copy = st.clone();
    flatten(&mut copy, true).unwrap();
    assert!(!copy.in_transaction() && !copy.is_stacked());
    let all = lines(&copy);
    let mut light = st.clone_as(true);
    flatten(&mut light, true).unwrap();
    assert_eq!(lines(&light), all);
    all
}

fn gql(st: &mut Store, text: &str) -> Result<Vec<Vec<Value>>, RunError> {
    run(st, Lang::Gql, text, Vec::new(), rows)
        .map(|r| r.rows.iter().map(<[Value]>::to_vec).collect())
}

/// `begin(fn)` with every statement in `texts`; the first failure discards it, as an uncaught throw does.
fn guess(st: &mut Store, texts: &[&str]) -> Option<u64> {
    let token = begin(st).unwrap();
    let ok = texts.iter().all(|t| gql(st, t).is_ok());
    end(st, ok).unwrap();
    ok.then_some(token)
}

fn read(st: &Store, text: &str) -> Vec<Vec<Value>> {
    let plan = crate::gql::parse(text).unwrap();
    crate::exec::try_run(&crate::opt::optimize_indexed(plan, st), st)
        .unwrap()
        .rows
        .iter()
        .map(<[Value]>::to_vec)
        .collect()
}

fn json(text: &str) -> Vec<Json> {
    match crate::ndjson::parse_json(text).unwrap() {
        Json::Arr(v) => v,
        _ => panic!("{text}"),
    }
}

fn base(st: &mut Store, elements: &str, settles: &[u64]) -> Result<(), String> {
    base_begin(st).unwrap();
    let done = write_elements(st, &json(elements), false).map(|_| ());
    base_end(st, done.is_ok(), settles).unwrap();
    done
}

fn shown(v: &[Vec<Value>]) -> String {
    format!("{v:?}")
}

#[test]
fn a_rollback_leaves_the_later_transactions_applied() {
    let mut st = stacked();
    base(
        &mut st,
        r#"[{"op":"put","type":"node","id":"t1","labels":["Task"],"properties":{"status":"todo","n":1}}]"#,
        &[],
    )
    .unwrap();
    let a = guess(
        &mut st,
        &["MATCH (t:Task {id:'t1'}) SET t.status = 'review', t.n = t.n + 10"],
    )
    .unwrap();
    let b = guess(
        &mut st,
        &["MATCH (t:Task {id:'t1'}) SET t.status = 'done', t.n = t.n + 1"],
    )
    .unwrap();
    let q = "MATCH (t:Task) RETURN t.status, t.n";
    assert_eq!(shown(&read(&st, q)), r#"[[Str("done"), Num(12.0)]]"#);
    rollback(&mut st, a).unwrap();
    assert_eq!(shown(&read(&st, q)), r#"[[Str("done"), Num(2.0)]]"#);
    // The call behind `b` succeeded and the server had more to say. The guess is dropped, not folded in.
    base(
        &mut st,
        r#"[{"op":"merge","type":"node","id":"t1","properties":{"status":"done","n":7}}]"#,
        &[b],
    )
    .unwrap();
    assert_eq!(shown(&read(&st, q)), r#"[[Str("done"), Num(7.0)]]"#);
    assert!(!st.in_transaction(), "nothing is open");
    // Settled by the feed first, then its call fails late: nothing to roll back.
    rollback(&mut st, b).unwrap();
    assert_eq!(shown(&read(&st, q)), r#"[[Str("done"), Num(7.0)]]"#);
}

#[test]
fn a_transaction_that_cannot_rerun_is_hidden_whole_and_comes_back() {
    let mut st = stacked();
    let a = guess(&mut st, &["INSERT (:P {id:'mine'})"]).unwrap();
    let b = guess(
        &mut st,
        &[
            "INSERT (:P {id:'other'})",
            "MATCH (p:P {id:'mine'}) SET p.k = 1",
            "INSERT (:P {id:'x'})",
        ],
    )
    .unwrap();
    let put = r#"[{"op":"put","type":"node","id":"x","labels":["P"]}]"#;
    base(&mut st, put, &[]).unwrap();
    assert_eq!(hidden(&st), vec![b], "the id is taken");
    assert_eq!(
        lines(&st).len(),
        2,
        "all of it is undone, not half: {:?}",
        lines(&st)
    );
    base(&mut st, r#"[{"op":"delete","type":"node","id":"x"}]"#, &[a]).unwrap();
    assert!(hidden(&st).is_empty(), "tried again");
    assert_eq!(lines(&st).len(), 2);
}

#[test]
fn an_insert_needs_a_string_id_and_the_base_does_not() {
    let mut st = stacked();
    for bad in [
        "INSERT (:P)",
        "INSERT (:P {id: 5})",
        "INSERT (:P {id:'a'})-[:R]->(:P {id:'b'})",
    ] {
        begin(&mut st).unwrap();
        let e = gql(&mut st, bad).unwrap_err();
        assert!(
            e.message().contains("needs a string `id`"),
            "{bad}: {}",
            e.message()
        );
        end(&mut st, false).unwrap();
    }
    base_begin(&mut st).unwrap();
    st.create_unique_constraint("P", &["id"]).unwrap();
    let plan = crate::gql::parse("INSERT (:P)").unwrap();
    run_query(&mut st, plan).unwrap();
    base_end(&mut st, true, &[]).unwrap();
    assert_eq!(st.live_node_count(), 1);
    // `_MERGE` and Gremlin's addE create elements too, and by the id they are given.
    begin(&mut st).unwrap();
    gql(&mut st, "_MERGE (:P {id:'m'})").unwrap();
    gql(&mut st, "INSERT (:P {id:'n'})").unwrap();
    assert!(gql(&mut st, "_MERGE (:P {id:'m'})-[:R]->(:P {id:'n'})").is_err());
    gql(&mut st, "_MERGE (:P {id:'m'})-[:R {id:'r'}]->(:P {id:'n'})").unwrap();
    let add = |st: &mut Store, t: &str| run(st, Lang::Gremlin, t, Vec::new(), rows).map(|_| ());
    assert!(add(&mut st, "g.V('m').addE('S').to(V('n'))").is_err());
    add(&mut st, "g.V('m').addE('S').to(V('n')).property('id','s')").unwrap();
    assert!(add(&mut st, "g.addV('P')").is_err());
    add(&mut st, "g.addV('P').property('id','o')").unwrap();
    let t = end(&mut st, true).unwrap();
    assert_eq!(t.created_nodes, ["m", "n", "o"]);
    assert_eq!(t.created_edges, ["r", "s"]);
}

fn run_query(st: &mut Store, plan: Plan) -> Result<(), String> {
    crate::exec::run_query(plan, st).map(|_| ())
}

#[test]
fn a_direct_write_is_refused_everywhere_but_in_the_base() {
    let mut st = stacked();
    let write = || crate::gql::parse("INSERT (:P {id:'a'})").unwrap();
    let texts = ["START TRANSACTION", "COMMIT", "ROLLBACK"];
    let refused = |st: &mut Store| {
        for t in texts {
            let e = run_query(st, crate::gql::parse(t).unwrap()).unwrap_err();
            assert!(e.starts_with("E_INVALID_GRAPH_OP"), "{t}: {e}");
        }
    };
    assert!(run_query(&mut st, write()).is_err());
    refused(&mut st);
    begin(&mut st).unwrap();
    assert!(
        run_query(&mut st, write()).is_err(),
        "it would not be rerun"
    );
    refused(&mut st);
    assert!(gql(&mut st, "COMMIT").is_err());
    assert!(
        begin(&mut st).is_err() && base_begin(&mut st).is_err() && rollback(&mut st, 1).is_err()
    );
    assert!(write_elements(&mut st, &[], false).is_err());
    end(&mut st, true).unwrap();
    base_begin(&mut st).unwrap();
    refused(&mut st);
    assert!(begin(&mut st).is_err() && rollback(&mut st, 1).is_err());
    run_query(&mut st, write()).unwrap();
    base_end(&mut st, true, &[]).unwrap();
    assert_eq!(st.live_node_count(), 1);
    assert!(st.drop_vertex_index("id").is_err());
    // An ordinary graph has none of it.
    let mut plain = Builder::default().build();
    assert!(begin(&mut plain).is_err() && base_begin(&mut plain).is_err());
}

#[test]
fn declared_constraints_are_recorded_and_not_enforced() {
    let mut st = stacked();
    base(
        &mut st,
        r#"[{"op":"put","type":"node","id":"a","labels":["P"],"properties":{"k":1}},
            {"op":"put","type":"node","id":"b","labels":["P"],"properties":{"k":1}},
            {"op":"put","type":"edge","id":"e","from":"a","to":"b","labels":["R"],"properties":{"w":1}},
            {"op":"put","type":"edge","id":"f","from":"a","to":"b","labels":["R"],"properties":{"w":1}}]"#,
        &[],
    )
    .unwrap();
    base_begin(&mut st).unwrap();
    // Every one of these is broken by the data already there.
    for op in [
        r#"{"op":"unique","on":"vertex","label":"P","key":"k"}"#,
        r#"{"op":"required","on":"vertex","label":"P","key":"zz"}"#,
        r#"{"op":"type","on":"vertex","label":"P","key":"k","type":"string"}"#,
        r#"{"op":"unique","on":"edge","etype":"R","key":"w"}"#,
        r#"{"op":"required","on":"edge","etype":"R","key":"zz"}"#,
        r#"{"op":"type","on":"edge","etype":"R","key":"w","type":"string"}"#,
        r#"{"op":"cardinality","label":"P","edgeType":"R","direction":"out","min":5,"max":9}"#,
        r#"{"op":"validator","label":"P","var":"p","predicate":"p.k > 5"}"#,
        r#"{"op":"invariant","name":"i","query":"MATCH (p:P) RETURN count(p) > 9 AS ok"}"#,
    ] {
        if let Err(e) = crate::exec::apply_schema_op(&mut st, op) {
            panic!("{op}: {}", e.message());
        }
    }
    base_end(&mut st, true, &[]).unwrap();
    assert_eq!(st.unique_constraints().len(), 1);
    assert_eq!(
        st.validators().len() + st.invariants().len() + st.cardinality_constraints().len(),
        3
    );
    guess(&mut st, &["INSERT (:P {id:'c', k:1})"]).expect("a guess is not checked");
    base(
        &mut st,
        r#"[{"op":"put","type":"node","id":"d","labels":["P"],"properties":{"k":1}}]"#,
        &[],
    )
    .unwrap();
}

#[test]
fn writing_the_base_by_id() {
    let mut st = stacked();
    let ok = |st: &mut Store, e: &str| base(st, e, &[]).unwrap();
    ok(
        &mut st,
        r#"[{"op":"put","type":"node","id":"a","labels":["A","B"],"properties":{"x":1,"y":2}},
            {"op":"merge","type":"node","id":"b","properties":{"x":1}},
            {"op":"put","type":"edge","id":"e","from":"a","to":"b","labels":["R","S"],"properties":{"w":1,"v":2}}]"#,
    );
    let first = lines(&st);
    assert_eq!(first.len(), 3);
    assert!(
        first.iter().all(|l| l.contains("\"id\": ")),
        "every element has its `id` property: {first:?}"
    );
    // put replaces; merge keeps what it is not given.
    ok(
        &mut st,
        r#"[{"op":"put","type":"node","id":"a","labels":["B","C"],"properties":{"y":3}}]"#,
    );
    assert_eq!(
        shown(&read(&st, "MATCH (n:C) RETURN labels(n), n.x, n.y")),
        r#"[[List([Str("B"), Str("C")]), Null, Num(3.0)]]"#
    );
    ok(
        &mut st,
        r#"[{"op":"merge","type":"node","id":"a","properties":{"x":9}}]"#,
    );
    assert_eq!(
        shown(&read(&st, "MATCH (n:C) RETURN labels(n), n.x, n.y")),
        r#"[[List([Str("B"), Str("C")]), Num(9.0), Num(3.0)]]"#
    );
    ok(
        &mut st,
        r#"[{"op":"merge","type":"edge","id":"e","properties":{"v":5}}]"#,
    );
    let edge = "MATCH (x)-[r]->(y) RETURN x.id, y.id, type(r), r.w, r.v, element_id(r)";
    assert_eq!(
        shown(&read(&st, edge)),
        r#"[[Str("a"), Str("b"), Str("R"), Num(1.0), Num(5.0), Str("e")]]"#
    );
    // A merge that moves the edge keeps its properties; a put does not.
    ok(
        &mut st,
        r#"[{"op":"merge","type":"edge","id":"e","from":"b","to":"a"}]"#,
    );
    assert_eq!(
        shown(&read(&st, edge)),
        r#"[[Str("b"), Str("a"), Str("R"), Num(1.0), Num(5.0), Str("e")]]"#
    );
    ok(
        &mut st,
        r#"[{"op":"put","type":"edge","id":"e","from":"b","to":"a","labels":["T"],"properties":{"v":6}}]"#,
    );
    assert_eq!(
        shown(&read(&st, edge)),
        r#"[[Str("b"), Str("a"), Str("T"), Null, Num(6.0), Str("e")]]"#
    );
    ok(
        &mut st,
        r#"[{"op":"put","type":"edge","id":"e","from":"b","to":"a","labels":["T"],"properties":{"w":7}}]"#,
    );
    assert_eq!(
        shown(&read(&st, edge)),
        r#"[[Str("b"), Str("a"), Str("T"), Num(7.0), Null, Str("e")]]"#
    );
    let before = lines(&st);
    let open = guess(&mut st, &["MATCH (n {id:'a'}) SET n.x = 100"]).unwrap();
    for (bad, code) in [
        (
            r#"[{"op":"put","type":"node","id":"q"},{"op":"put","type":"edge","id":"z","from":"a","to":"nope","labels":["R"]}]"#,
            "E_MISSING_VERTEX",
        ),
        (
            r#"[{"op":"put","type":"edge","id":"e","labels":["R"]}]"#,
            "E_INVALID_VALUE",
        ),
        (
            r#"[{"op":"merge","type":"edge","id":"new","labels":["R"]}]"#,
            "E_INVALID_VALUE",
        ),
        (
            r#"[{"op":"put","type":"edge","id":"new","from":"a","to":"b"}]"#,
            "E_INVALID_VALUE",
        ),
        (
            r#"[{"op":"put","type":"node","id":"a","properties":{"id":"other"}}]"#,
            "E_INVALID_VALUE",
        ),
        (
            r#"[{"op":"put","type":"thing","id":"a"}]"#,
            "E_INVALID_VALUE",
        ),
        (
            r#"[{"op":"put","type":"node","id":"a","labels":[""]}]"#,
            "E_INVALID_VALUE",
        ),
    ] {
        let e = base(&mut st, bad, &[open]).unwrap_err();
        assert!(e.starts_with(code), "{bad}: {e}");
        assert_eq!(base_lines(&st), before, "{bad} changed the base");
        assert_ne!(lines(&st), before, "a failed base settles nothing");
    }
    ok(
        &mut st,
        r#"[{"op":"delete","type":"node","id":"b"},{"op":"delete","type":"node","id":"b"},{"op":"delete","type":"edge","id":"e"}]"#,
    );
    assert_eq!(base_lines(&st).len(), 1);
}

#[test]
fn an_unchanged_element_from_the_feed_moves_no_epoch() {
    let mut st = stacked();
    let e = r#"[{"op":"put","type":"node","id":"a","labels":["A"],"properties":{"x":1}},
        {"op":"put","type":"node","id":"b","labels":["A"]},
        {"op":"put","type":"edge","id":"e","from":"a","to":"b","labels":["R"],"properties":{"w":1}}]"#;
    base(&mut st, e, &[]).unwrap();
    let v = (st.version(), st.epoch("x"), st.epoch("w"), st.epoch("A"));
    base(&mut st, e, &[]).unwrap();
    assert_eq!(
        v,
        (st.version(), st.epoch("x"), st.epoch("w"), st.epoch("A"))
    );
}

#[test]
fn a_statement_that_fails_leaves_nothing_and_a_read_is_not_rerun() {
    let mut st = stacked();
    let put = |s: &str| {
        format!(
            r#"[{{"op":"put","type":"node","id":"a","labels":["P"],"properties":{{"s":"{s}"}}}}]"#
        )
    };
    base(&mut st, &put("1"), &[]).unwrap();
    let before = lines(&st);
    // The caller catches each failure and goes on, so only the statement itself may be undone.
    begin(&mut st).unwrap();
    let unrendered = run(
        &mut st,
        Lang::Gql,
        "INSERT (:P {id:'x'})",
        Vec::new(),
        |_, _| Err::<(), _>("no carrier".to_string()),
    );
    assert!(unrendered.is_err());
    assert_eq!(lines(&st), before);
    gql(&mut st, "MATCH (p:P) RETURN CAST(p.s AS INT) AS n").unwrap();
    gql(&mut st, "INSERT (:P {id:'y'})").unwrap();
    end(&mut st, true).unwrap();
    // The read would raise now. The transaction's write would not.
    base(&mut st, &put("not a number"), &[]).unwrap();
    assert!(gql_read_fails(
        &st,
        "MATCH (p:P) RETURN CAST(p.s AS INT) AS n"
    ));
    assert_eq!(hidden(&st), Vec::<u64>::new());
    assert_eq!(lines(&st).len(), 2);

    // The same for a call that writes several elements to the base.
    base_begin(&mut st).unwrap();
    let half = r#"[{"op":"delete","type":"node","id":"a"},
        {"op":"put","type":"edge","id":"e","from":"a","to":"a","labels":["R"]}]"#;
    assert!(write_elements(&mut st, &json(half), false).is_err());
    base_end(&mut st, true, &[]).unwrap();
    assert_eq!(lines(&st).len(), 2, "the delete went with the failed call");
}

fn gql_read_fails(st: &Store, text: &str) -> bool {
    crate::exec::try_run(&crate::gql::parse(text).unwrap(), st).is_err()
}

#[test]
fn a_transaction_reports_what_it_touched() {
    let mut st = stacked();
    base(
        &mut st,
        r#"[{"op":"put","type":"node","id":"a","labels":["P"]},{"op":"put","type":"node","id":"b","labels":["P"]},
            {"op":"put","type":"edge","id":"e","from":"a","to":"b","labels":["R"]}]"#,
        &[],
    )
    .unwrap();
    guess(&mut st, &["MATCH (n {id:'b'}) SET n.k = 1"]).unwrap();
    begin(&mut st).unwrap();
    for t in [
        "INSERT (:P {id:'c'})",
        "MATCH (c {id:'c'}) SET c.k = 1",
        "MATCH (a {id:'a'}) SET a.k = 1",
        "MATCH (a {id:'a'}), (c {id:'c'}) INSERT (a)-[:R {id:'f'}]->(c)",
        "MATCH ()-[r:R {id:'e'}]->() SET r.w = 1",
        "INSERT (:P {id:'gone'})",
        "MATCH (g {id:'gone'}) DELETE g",
    ] {
        gql(&mut st, t).unwrap();
    }
    let t = end(&mut st, true).unwrap();
    assert_eq!(
        t,
        Touched {
            created_nodes: vec!["c".into()],
            created_edges: vec!["f".into()],
            changed_nodes: vec!["a".into()],
            changed_edges: vec!["e".into()],
            attached_nodes: vec!["a".into(), "c".into()],
        }
    );

    // Writes that change nothing still count, and undo cleanly.
    let before = lines(&st);
    for (text, nodes, edges) in [
        ("MATCH (a {id:'a'}) SET a.k = 1", vec!["a"], vec![]),
        ("MATCH (a {id:'a'}) SET a:P", vec!["a"], vec![]),
        ("MATCH (a:P {id:'a'}) REMOVE a:Q", vec!["a"], vec![]),
        ("MATCH (a {id:'a'}) REMOVE a.none", vec!["a"], vec![]),
        ("MATCH ()-[r:R {id:'e'}]->() SET r.w = 1", vec![], vec!["e"]),
        ("MATCH (a {id:'a'}) RETURN a", vec![], vec![]),
    ] {
        let token = begin(&mut st).unwrap();
        gql(&mut st, text).unwrap();
        let t = end(&mut st, true).unwrap();
        assert_eq!(
            (t.changed_nodes, t.changed_edges),
            (
                nodes.iter().map(ToString::to_string).collect(),
                edges.iter().map(ToString::to_string).collect()
            ),
            "{text}"
        );
        rollback(&mut st, token).unwrap();
        assert_eq!(lines(&st), before, "{text}");
    }
}

/// A small deterministic generator, so a failing seed replays.
struct Rng(u64);
impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % n
    }
}

#[test]
fn a_new_base_is_swapped_in_whole_and_moves_only_what_differs() {
    const A: &str = r#"{"op":"put","type":"node","id":"a","labels":["T"],"properties":{"k":1}}"#;
    const B: &str = r#"{"op":"put","type":"node","id":"b","labels":["U"],"properties":{"m":1}}"#;
    const E: &str = r#"{"op":"put","type":"edge","id":"e","from":"a","to":"b","labels":["R"]}"#;
    let all = |list: &[&str]| json(&format!("[{}]", list.join(",")));
    let mut st = stacked();
    base(&mut st, &format!("[{A},{B},{E}]"), &[]).unwrap();
    let g = guess(&mut st, &["MATCH (b {id:'b'}) SET b.guess = 1"]).unwrap();
    let tokens = ["T", "k", "U", "m", "R", "id", "guess"];
    let epochs = |st: &Store| tokens.map(|t| st.epoch(t));

    // The same data: nothing moves but what the guess writes again.
    let before = (epochs(&st), lines(&st));
    next_begin(&mut st, None).unwrap();
    next_put(&mut st, &all(&[A, B, E]), false).unwrap();
    sweep(&mut st, 1).unwrap();
    next_end(&mut st, &[]).unwrap();
    assert_eq!(lines(&st), before.1);
    assert_eq!(epochs(&st)[..6], before.0[..6]);

    // One label's data differs, and another's does not.
    let before = epochs(&st);
    next_begin(&mut st, None).unwrap();
    next_put(&mut st, &all(&[&A.replace(":1}", ":2}"), B, E]), false).unwrap();
    sweep(&mut st, 100).unwrap();
    assert_eq!(epochs(&st), before, "nothing shows yet");
    next_end(&mut st, &[g]).unwrap();
    let after = epochs(&st);
    assert!(after[1] > before[1] && after[6] > before[6]);
    assert_eq!(
        [after[0], after[2], after[3], after[4]],
        [before[0], before[2], before[3], before[4]]
    );
    assert_eq!(after[1], st.version());

    // What was not put is gone, with its epochs moved.
    let before = epochs(&st);
    next_begin(&mut st, None).unwrap();
    next_put(&mut st, &all(&[A]), false).unwrap();
    sweep(&mut st, 1).unwrap();
    next_end(&mut st, &[]).unwrap();
    assert_eq!(st.live_node_count(), 1);
    assert!(epochs(&st)[2..5]
        .iter()
        .zip(&before[2..5])
        .all(|(a, b)| a > b));
    next_free(&mut st).unwrap();
}

#[test]
fn a_new_base_and_the_transactions_around_it() {
    let put = |k: u64| {
        json(&format!(
            r#"[{{"op":"put","type":"node","id":"a","labels":["T"],"properties":{{"k":{k}}}}}]"#
        ))
    };
    let mut st = stacked();
    base_begin(&mut st).unwrap();
    write_elements(&mut st, &put(1), false).unwrap();
    base_end(&mut st, true, &[]).unwrap();

    // The server now says what a guess said, and the guess goes.
    let g = guess(&mut st, &["MATCH (a {id:'a'}) SET a.k = 2"]).unwrap();
    next_begin(&mut st, None).unwrap();
    next_put(&mut st, &put(2), false).unwrap();
    sweep(&mut st, 9).unwrap();
    next_end(&mut st, &[g]).unwrap();
    assert_eq!(
        shown(&read(&st, "MATCH (a:T) RETURN a.k")),
        shown(&[vec![Value::Num(2.0)]])
    );

    // More happens on the shown base than on the new one, with a property only guesses have.
    next_begin(&mut st, None).unwrap();
    for _ in 0..50 {
        let g = guess(&mut st, &["MATCH (a {id:'a'}) SET a.late = 1"]).unwrap();
        rollback(&mut st, g).unwrap();
    }
    let (version, late) = (st.version(), st.epoch("late"));
    next_put(&mut st, &put(3), false).unwrap();
    sweep(&mut st, 9).unwrap();
    next_end(&mut st, &[]).unwrap();
    assert!(st.version() > version);
    assert_eq!(st.epoch("late"), late);
}

#[test]
fn a_new_base_that_cannot_be_used_is_dropped() {
    let node = json(r#"[{"op":"put","type":"node","id":"a","labels":["T"]}]"#);
    let edge = json(r#"[{"op":"put","type":"edge","id":"e","from":"a","to":"b","labels":["R"]}]"#);
    let mut st = stacked();
    let gone = |st: &mut Store| {
        assert!(next_put(st, &[], false)
            .unwrap_err()
            .contains("no new base"));
        assert!(next_sweep(st, 1).unwrap_err().contains("no new base"));
        assert!(next_end(st, &[]).unwrap_err().contains("no new base"));
        assert!(!st.in_transaction());
    };
    gone(&mut st);

    // An edge without its node.
    next_begin(&mut st, None).unwrap();
    assert!(next_put(&mut st, &edge, false)
        .unwrap_err()
        .starts_with("E_MISSING_VERTEX"));
    gone(&mut st);

    // The same, but the old base still has the node.
    base(
        &mut st,
        r#"[{"op":"put","type":"node","id":"b","labels":["T"]}]"#,
        &[],
    )
    .unwrap();
    next_begin(&mut st, None).unwrap();
    next_put(&mut st, &node, false).unwrap();
    next_put(&mut st, &edge, false).unwrap();
    let e = sweep(&mut st, 1).unwrap_err();
    assert!(
        e.starts_with("E_MISSING_VERTEX: edge 'e': its node 'b'"),
        "{e}"
    );
    gone(&mut st);

    // Not swept to its end, or put to after that began.
    next_begin(&mut st, None).unwrap();
    assert!(next_end(&mut st, &[]).is_err());
    gone(&mut st);
    next_begin(&mut st, None).unwrap();
    next_put(&mut st, &node, false).unwrap();
    next_sweep(&mut st, 1).unwrap();
    assert!(next_put(&mut st, &node, false).is_err());
    gone(&mut st);
    next_begin(&mut st, None).unwrap();
    assert!(next_put(
        &mut st,
        &json(r#"[{"op":"delete","type":"node","id":"b"}]"#),
        false
    )
    .is_err());
    gone(&mut st);

    // The base was written, or its schema changed, since it was begun.
    next_begin(&mut st, None).unwrap();
    base(&mut st, r#"[{"op":"delete","type":"node","id":"b"}]"#, &[]).unwrap();
    gone(&mut st);
    next_begin(&mut st, None).unwrap();
    base_begin(&mut st).unwrap();
    let index = r#"{"op":"createIndex","on":"vertex","kind":"range","keys":["k"]}"#;
    assert!(crate::exec::apply_schema_op(&mut st, index).is_ok());
    base_end(&mut st, true, &[]).unwrap();
    gone(&mut st);

    // A clone does not carry it along.
    next_begin(&mut st, None).unwrap();
    gone(&mut st.clone());
    begin(&mut st).unwrap();
    assert!(next_begin(&mut st, None).is_err() && next_end(&mut st, &[]).is_err());
}

/// The rest of a graph that was begun with the nodes of some labels.
#[test]
fn a_base_can_be_added_to_out_of_sight() {
    const A: &str = r#"{"type":"node","id":"a","labels":["T"],"properties":{"k":1}}"#;
    const B: &str = r#"{"type":"node","id":"b","labels":["V","W"],"properties":{"s":"x"}}"#;
    const E: &str =
        r#"{"type":"edge","id":"e","from":"a","to":"b","labels":["R","Q"],"properties":{"w":2}}"#;
    let mut st = crate::ndjson::from_ndjson(A).unwrap();
    enable(&mut st).unwrap();
    let g = guess(&mut st, &["MATCH (t:T) SET t.k = 5"]).unwrap();
    let before = lines(&st);
    let epochs = |st: &Store| ["T", "k", "V", "s", "R"].map(|t| st.epoch(t));
    let was = epochs(&st);

    let whole = crate::ndjson::from_ndjson(&[A, B, E].join("\n")).unwrap();
    let rest = blocks(&whole, 1, Some((&["T".to_string()], true)));
    let [known, node, edge, last] = &rest[..] else {
        panic!("{}", rest.len())
    };
    next_begin(&mut st, Some(Without::default())).unwrap();
    next_add(&mut st, known).unwrap();
    next_add(&mut st, &[]).unwrap();
    next_add(&mut st, &[&node[..], edge].concat()).unwrap();
    assert!(!next_sweep(&mut st, 1).unwrap());
    next_add(&mut st, last).unwrap(); // which makes it begin again
                                      // Nothing is swept, but it is made quick to read.
    let mut sweep = || {
        let steps = std::iter::repeat_with(|| next_sweep(&mut st, 1).unwrap());
        steps.take_while(|done| !done).count()
    };
    assert_eq!(sweep(), 6); // four for the adjacency, one for the edges, and then `k` and `s`
    next_put(&mut st, &[], false).unwrap();
    assert!(!next_sweep(&mut st, 1).unwrap());
    assert_eq!(lines(&st), before);
    next_end(&mut st, &[]).unwrap();
    assert_eq!(base_lines(&st), lines(&whole));
    assert_eq!(lines(&st).len(), 3);
    let now = epochs(&st);
    let moved: Vec<bool> = was.iter().zip(&now).skip(2).map(|(a, b)| a != b).collect();
    assert_eq!(moved, [true, true, true]);
    rollback(&mut st, g).unwrap();
    assert_eq!(lines(&st), base_lines(&st));
    // With nothing open, a query of the first labels only is not run again.
    let mut quiet = crate::ndjson::from_ndjson(A).unwrap();
    enable(&mut quiet).unwrap();
    let was = epochs(&quiet);
    next_begin(&mut quiet, Some(Without::default())).unwrap();
    next_add(&mut quiet, &rest.concat()).unwrap();
    next_end(&mut quiet, &[]).unwrap();
    assert_eq!(epochs(&quiet)[..2], was[..2]);

    // Each of these drops it, and the base is as it was.
    let before = lines(&st);
    for (bytes, why) in [
        (rest.concat(), "there twice"),
        ([&known[..], edge].concat(), "does not exist"),
        (vec![1, 0, 0, 0, 9], "damaged"),
        (vec![1], "binary"),
    ] {
        next_begin(&mut st, Some(Without::default())).unwrap();
        let error = next_add(&mut st, &bytes).unwrap_err();
        assert!(error.starts_with("E_") && error.contains(why), "{error}");
        assert!(next_end(&mut st, &[]).is_err());
        assert_eq!(lines(&st), before);
    }
    next_begin(&mut st, None).unwrap();
    assert!(next_add(&mut st, &[]).is_err()); // it would be swept away
}

/// An edge is found by its id at once, however often that id was deleted, moved and brought back by an undo. Compared with
/// looking at every live edge, and with documents in which two edges share an id.
#[test]
fn edges_by_id_match_a_scan() {
    let mut shared = 0;
    for seed in 0..400 {
        let mut r = Rng(seed + 1);
        let mut st = Store::default();
        for i in 0..4 {
            st.add_node_with_id(&format!("n{i}"), &["T"], &[]);
        }
        let unique = seed % 2 == 0;
        let check = |st: &Store| {
            for id in (0..5).map(|i| format!("e{i}")) {
                let scan = st
                    .all_edges()
                    .into_iter()
                    .find(|e| st.edge_ext_id_ref(*e) == Some(&*id));
                assert_eq!(st.edge_by_ext(&id), scan, "seed {seed} {id}");
            }
        };
        let step = |st: &mut Store, r: &mut Rng| {
            let id = format!("e{}", r.below(5));
            let nodes: Vec<u32> = (0..4).filter(|n| st.is_alive(*n)).collect();
            let node = nodes[r.below(nodes.len() as u64) as usize];
            let old = st.edge_by_ext(&id);
            if r.below(12) == 0 && nodes.len() > 1 {
                st.delete_node(node);
            } else if let (Some(e), true) = (old, unique || r.below(2) == 0) {
                let (u, v) = st.edge_endpoints(e).unwrap();
                st.delete_edge(u, v, e);
                if r.below(2) == 0 {
                    st.add_edge_with_id(&id, node, node, "R");
                }
            } else {
                let to = nodes[r.below(nodes.len() as u64) as usize];
                st.add_edge_with_id(&id, node, to, "R");
            }
        };
        for _ in 0..r.below(6) {
            step(&mut st, &mut r); // before the map is built, except where a step looks
        }
        for _ in 0..12 {
            st.begin();
            for _ in 0..r.below(6) {
                step(&mut st, &mut r);
                check(&st);
            }
            if r.below(2) == 0 {
                st.rollback();
            } else {
                st.commit();
            }
            check(&st);
        }
        assert!(!(unique && st.edge_ids_shared())); // no lookup had to scan
        shared += u32::from(st.edge_ids_shared());
    }
    assert!(shared > 100);

    // The first lookup comes after an id has been used again.
    let mut st = Store::default();
    let n = st.add_node_with_id("n", &[], &[]);
    let e = st.add_edge_with_id("e", n, n, "R");
    st.delete_edge(n, n, e);
    let again = st.add_edge_with_id("e", n, n, "R");
    assert_eq!(st.edge_by_ext("e"), Some(again));
    assert!(!st.edge_ids_shared());
}

/// An older document, and the elements that changed after it was written.
#[test]
fn changes_are_read_and_put_back_over_an_older_document() {
    const OLD: &str = r#"{"type":"node","id":"a","labels":["T"],"properties":{"k":1}}
{"type":"node","id":"b","labels":["T"],"properties":{"k":1}}
{"type":"node","id":"c","labels":["V"],"properties":{"k":1}}
{"type":"node","id":"d","labels":["V"],"properties":{"k":1}}
{"type":"node","id":"g","labels":["V"],"properties":{"k":1}}
{"type":"edge","id":"ab","from":"a","to":"b","labels":["R"],"properties":{}}
{"type":"edge","id":"ac","from":"a","to":"c","labels":["R"],"properties":{"w":1}}
{"type":"edge","id":"ad","from":"a","to":"d","labels":["R"],"properties":{"id":"ad"}}
{"type":"edge","id":"da","from":"d","to":"a","labels":["R"],"properties":{"id":"da"}}
{"type":"edge","id":"bg","from":"b","to":"g","labels":["R"],"properties":{"id":"bg"}}
{"type":"edge","id":"gb","from":"g","to":"b","labels":["R"],"properties":{"id":"gb"}}"#;
    let load = |text: &str| {
        let mut st = crate::ndjson::from_ndjson(text).unwrap();
        enable(&mut st).unwrap();
        st
    };
    let write = |st: &mut Store, text: &str, skip: bool| {
        let edges = write_elements(st, &json(text), skip)?;
        Ok::<_, String>(edges)
    };
    let mut now = load(OLD);
    base_begin(&mut now).unwrap();
    assert!(read_elements(&mut now, &[], &[]).unwrap().is_empty());
    let relabeled = write(
        &mut now,
        r#"[{"op":"merge","type":"node","id":"d","labels":["T","V"]},
            {"op":"merge","type":"node","id":"b","labels":[]},
            {"op":"put","type":"node","id":"a","labels":["T"],"properties":{"k":2,"@odd":{"@@date":"x"},"at":{"@date":"2026-01-02"}}},
            {"op":"put","type":"edge","id":"ac","from":"a","to":"c","labels":["Q","R"],"properties":{"w":2}},
            {"op":"delete","type":"node","id":"g"},
            {"op":"put","type":"node","id":"g","labels":["V"]},
            {"op":"put","type":"node","id":"n","labels":["V"]},
            {"op":"delete","type":"edge","id":"ab"}]"#,
        false,
    )
    .unwrap();
    assert_eq!(relabeled, ["da", "ad", "bg", "ab", "gb"]);
    let ids = |list: &[&str]| list.iter().map(ToString::to_string).collect::<Vec<_>>();
    let (nodes, edges) = (
        ids(&["d", "a", "b", "g", "n", "none"]),
        ids(&["ac", "ab", "da", "ad"]),
    );
    let changed = read_elements(&mut now, &nodes, &edges).unwrap();
    base_end(&mut now, true, &[]).unwrap();
    assert!(read_elements(&mut now, &nodes, &edges).is_err()); // a guess could be in it
    assert_eq!(changed.lines().count(), 5 + 3);
    let items = format!("[{}]", changed.trim_end().replace('\n', ","));

    // The first half with the changes over it, then the other half around them.
    let half = |rest: bool| {
        let old = load(OLD);
        blocks(&old, 1 << 16, Some((&ids(&["T"]), rest)))
    };
    let mut st = read_blocks(&half(false)).unwrap();
    enable(&mut st).unwrap();
    let gone = format!(
        "[{}]",
        edges
            .iter()
            .map(|e| format!(r#"{{"op":"delete","type":"edge","id":"{e}"}}"#))
            .collect::<Vec<_>>()
            .join(",")
    );
    base_begin(&mut st).unwrap();
    write(&mut st, &gone, false).unwrap();
    assert!(write(&mut st, &items, false)
        .unwrap_err()
        .contains("'c' does not exist"));
    write(&mut st, &items, true).unwrap();
    base_end(&mut st, true, &[]).unwrap();
    let edges_in = |st: &Store| lines(st).iter().filter(|l| l.contains("=edge")).count();
    assert_eq!(edges_in(&st), 2, "{:?}", lines(&st)); // `ad` and `da` are among the T nodes now

    let without = |nodes: &[String], edges: &[String], gone: &[&str]| {
        Some(Without {
            nodes: nodes.iter().cloned().collect(),
            edges: edges.iter().cloned().collect(),
            gone: gone.iter().map(ToString::to_string).collect(),
        })
    };
    let before = lines(&st);
    // Each of the three is needed.
    for (n, e, g, why) in [
        (&nodes[..0], &edges[..], &["g"][..], "there twice"),
        (&nodes[..], &edges[..0], &["g"], "there twice"),
        (&nodes, &edges, &["none"], ""),
    ] {
        next_begin(&mut st, without(n, e, g)).unwrap();
        match next_add(&mut st, &half(true).concat()) {
            Ok(()) => assert!(why.is_empty()),
            Err(error) => assert!(!why.is_empty() && error.contains(why), "{error}"),
        }
    }
    assert_eq!(lines(&st), before);
    next_begin(&mut st, without(&nodes, &edges, &["g"])).unwrap();
    next_add(&mut st, &half(true).concat()).unwrap();
    next_put(&mut st, &json(&items), false).unwrap();
    next_end(&mut st, &[]).unwrap();
    assert_eq!(base_lines(&st), base_lines(&now));
}

fn statement(r: &mut Rng) -> Written {
    let (a, b, v) = (r.below(6), r.below(6), r.below(4));
    let num = Value::Num(v as f64);
    let q = |t: &str, p: Vec<(String, Value)>| (Lang::Gql, t.to_string(), p);
    let ab = params(&[
        ("a", Value::Str(format!("n{a}").as_str().into())),
        ("b", Value::Str(format!("n{b}").as_str().into())),
        ("v", num),
    ]);
    match r.below(17) {
        0 | 1 => q("INSERT (:T {id: $a, k: $v})", drop(ab, "b")),
        2 => q("INSERT (:T:U {id: $a, k: $v, s: 'new'})", drop(ab, "b")),
        3 => q("MATCH (t:T {id: $a}) SET t.k = $v", drop(ab, "b")),
        4 => q("MATCH (t:T {id: $a}) SET t.k = t.k + 1", only(ab, "a")),
        5 => q(
            "MATCH (t:T) WHERE t.k = $v SET t.s = 'hit', t.k = 9",
            only(ab, "v"),
        ),
        6 => q("MATCH (t:T {id: $a}) DETACH DELETE t", only(ab, "a")),
        7 => q("MATCH (t:T {id: $a}) REMOVE t.k", only(ab, "a")),
        8 => q("MATCH (t:T {id: $a}) SET t:V", only(ab, "a")),
        9 => q("MATCH (t:T:V {id: $a}) REMOVE t:V", only(ab, "a")),
        10 | 11 => {
            let text = format!("MATCH (a:T {{id: $a}}), (b:T {{id: $b}}) INSERT (a)-[:R {{id: 'r{v}', w: $v}}]->(b)");
            q(&text, ab)
        }
        12 => q(
            &format!("MATCH ()-[r:R {{id: 'r{v}'}}]->() SET r.w = r.w + 1"),
            Vec::new(),
        ),
        13 => q(
            &format!("MATCH ()-[r:R {{id: 'r{v}'}}]->() DELETE r"),
            Vec::new(),
        ),
        // Raises when it matches a row, after an earlier statement of the transaction may have written.
        14 => q(
            "MATCH (t:T {id: $a}) SET t.k = CAST(t.s AS INT)",
            only(ab, "a"),
        ),
        15 => q("_MERGE (:T {id: $a, s: 'merged'})", only(ab, "a")),
        _ => (
            Lang::Gremlin,
            format!("g.V('n{a}').addE('Q').to(V('n{b}')).property('id','q{v}')"),
            Vec::new(),
        ),
    }
}

fn drop(p: Vec<(String, Value)>, k: &str) -> Vec<(String, Value)> {
    p.into_iter().filter(|(n, _)| n != k).collect()
}

fn only(p: Vec<(String, Value)>, k: &str) -> Vec<(String, Value)> {
    p.into_iter().filter(|(n, _)| n == k).collect()
}

fn element(r: &mut Rng) -> String {
    let (a, b, v) = (r.below(6), r.below(6), r.below(4));
    let op = ["put", "merge"][r.below(2) as usize];
    match r.below(6) {
        0 | 1 => format!(
            r#"{{"op":"{op}","type":"node","id":"n{a}","labels":["T"],"properties":{{"k":{v},"s":"srv"}}}}"#
        ),
        2 => format!(r#"{{"op":"merge","type":"node","id":"n{a}","properties":{{"k":{v}}}}}"#),
        3 => format!(r#"{{"op":"delete","type":"node","id":"n{a}"}}"#),
        // Often throws: an endpoint is missing.
        4 => format!(
            r#"{{"op":"{op}","type":"edge","id":"r{v}","from":"n{a}","to":"n{b}","labels":["R"],"properties":{{"w":{v}}}}}"#
        ),
        _ => format!(r#"{{"op":"delete","type":"edge","id":"r{v}"}}"#),
    }
}

/// A server's whole data: nodes, then edges between them.
fn full_copy(r: &mut Rng) -> Vec<String> {
    let nodes: Vec<u64> = (0..6).filter(|_| r.below(3) > 0).collect();
    let mut all: Vec<String> = nodes
        .iter()
        .map(|a| {
            let v = r.below(4);
            format!(
                r#"{{"op":"put","type":"node","id":"n{a}","labels":["T"],"properties":{{"k":{v},"s":"srv"}}}}"#
            )
        })
        .collect();
    for v in 0..4 {
        if !nodes.is_empty() && r.below(2) == 0 {
            let mut end = || nodes[r.below(nodes.len() as u64) as usize];
            let (a, b) = (end(), end());
            all.push(format!(
                r#"{{"op":"put","type":"edge","id":"r{v}","from":"n{a}","to":"n{b}","labels":["R"],"properties":{{"w":{v}}}}}"#
            ));
        }
    }
    all
}

fn sweep(st: &mut Store, slots: u32) -> Result<(), String> {
    while !next_sweep(st, slots)? {}
    Ok(())
}

fn elements(list: &[String]) -> Vec<Json> {
    json(&format!("[{}]", list.join(",")))
}

type Written = (Lang, String, Vec<(String, Value)>);

/// What the graph should be: the base's successful writes, and the open transactions in order.
#[derive(Default)]
struct Model {
    base: Vec<Vec<String>>,
    open: Vec<(u64, Vec<Written>)>,
}

/// Everything a transaction starts from: `_MERGE` needs its key, and the edge indexes have their own undo work.
fn schema(st: &mut Store) {
    base_begin(st).unwrap();
    st.create_unique_constraint("T", &["id"]).unwrap();
    st.create_edge_type_index();
    st.create_interval_index("w", "w2");
    st.create_range_index("k");
    base_end(st, true, &[]).unwrap();
}

impl Model {
    fn build(&self) -> (Vec<String>, Vec<String>, Vec<usize>) {
        let mut st = stacked();
        schema(&mut st);
        for b in &self.base {
            base_begin(&mut st).unwrap();
            write_elements(&mut st, &json(&format!("[{}]", b.join(","))), false)
                .expect("it succeeded before");
            base_end(&mut st, true, &[]).unwrap();
        }
        let base = lines(&st);
        let mut hidden = Vec::new();
        for (i, (_, list)) in self.open.iter().enumerate() {
            begin(&mut st).unwrap();
            let ok = list
                .iter()
                .all(|(l, t, p)| run(&mut st, *l, t, p.clone(), rows).is_ok());
            end(&mut st, ok).unwrap();
            if !ok {
                hidden.push(i);
            }
        }
        (lines(&st), base, hidden)
    }
}

/// Live queries as `packages/native`'s store runs them: rerun only when the highest epoch of their tokens moved.
struct Live {
    text: &'static str,
    deps: &'static [&'static str],
    seen: Option<u64>,
    cached: String,
}

impl Live {
    fn check(&mut self, st: &Store, what: &str) {
        let now = self.deps.iter().map(|d| st.epoch(d)).max();
        if now != self.seen {
            self.seen = now;
            self.cached = shown(&read(st, self.text));
        }
        assert_eq!(
            self.cached,
            shown(&read(st, self.text)),
            "a stale live query `{}` after {what}",
            self.text
        );
    }
}

#[test]
fn random_stacks_match_a_graph_built_from_scratch() {
    let seeds: u64 = std::env::var("LENKE_STACK_FUZZ_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(400);
    // How often each thing happened: a fuzzer that never hides a transaction proves nothing about hiding.
    let mut n: BTreeMap<&str, u64> = BTreeMap::new();
    for seed in 0..seeds {
        let r = &mut Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0x5EED);
        let mut st = stacked();
        schema(&mut st);
        let mut model = Model::default();
        let mut live = [
            Live {
                text: "MATCH (t:T) RETURN t.id, t.k, t.s ORDER BY t.id",
                deps: &["T", "id", "k", "s"],
                seen: None,
                cached: String::new(),
            },
            Live {
                text: "MATCH (t:T) WHERE t.k > 1 RETURN count(t) AS c",
                deps: &["T", "k"],
                seen: None,
                cached: String::new(),
            },
            Live {
                text: "MATCH (t:V) RETURN t.id ORDER BY t.id",
                deps: &["V", "id"],
                seen: None,
                cached: String::new(),
            },
            Live {
                text: "MATCH ()-[r:R]->() RETURN r.id, r.w ORDER BY r.id",
                deps: &["R", "id", "w"],
                seen: None,
                cached: String::new(),
            },
            Live {
                text: "MATCH ()-[r]->() WHERE r.w >= 0 RETURN r.w ORDER BY r.w",
                deps: &["w"],
                seen: None,
                cached: String::new(),
            },
        ];
        let mut versions: BTreeMap<u64, Vec<String>> = BTreeMap::new();
        let mut highest = 0;
        for step in 0..14 {
            let what;
            match r.below(9) {
                8 => {
                    let list = full_copy(r);
                    let half = list.len() / 2;
                    next_begin(&mut st, None).unwrap();
                    next_put(&mut st, &elements(&list[..half]), false).unwrap();
                    // Meanwhile calls end, and nothing of the copy shows.
                    if !model.open.is_empty() && r.below(2) == 0 {
                        let (token, _) = model.open.remove(0);
                        rollback(&mut st, token).unwrap();
                        *n.entry("rolled back during a copy").or_default() += 1;
                    }
                    if !model.open.is_empty() && r.below(3) == 0 {
                        let (token, _) = model.open.remove(0);
                        base_begin(&mut st).unwrap();
                        base_end(&mut st, true, &[token]).unwrap();
                    }
                    let (visible, base, _) = model.build();
                    assert_eq!(lines(&st), visible, "seed {seed}: a copy shows early");
                    assert_eq!(base_lines(&st), base, "seed {seed}: a copy shows early");
                    next_put(&mut st, &elements(&list[half..]), false).unwrap();
                    sweep(&mut st, 1 + r.below(4) as u32).unwrap();
                    let settles: Vec<u64> = model
                        .open
                        .iter()
                        .filter(|_| r.below(3) == 0)
                        .map(|o| o.0)
                        .collect();
                    next_end(&mut st, &settles).unwrap();
                    if r.below(2) == 0 {
                        next_free(&mut st).unwrap();
                    }
                    model.open.retain(|o| !settles.contains(&o.0));
                    *n.entry("copied").or_default() += 1;
                    what = format!("copy {list:?} settling {settles:?}");
                    model.base = vec![list];
                }
                0..=3 => {
                    let list: Vec<_> = (0..1 + r.below(3)).map(|_| statement(r)).collect();
                    let token = begin(&mut st).unwrap();
                    let ok = list
                        .iter()
                        .all(|(l, t, p)| run(&mut st, *l, t, p.clone(), rows).is_ok());
                    end(&mut st, ok).unwrap();
                    what = format!("begin {list:?} -> {ok}");
                    *n.entry(if ok { "begun" } else { "begin failed" })
                        .or_default() += 1;
                    if ok {
                        model.open.push((token, list));
                    }
                }
                4 if !model.open.is_empty() => {
                    let i = r.below(model.open.len() as u64) as usize;
                    let (token, _) = model.open.remove(i);
                    rollback(&mut st, token).unwrap();
                    what = format!("rollback of open transaction {i}");
                    *n.entry("rolled back").or_default() += 1;
                }
                _ => {
                    let list: Vec<String> = (0..1 + r.below(3)).map(|_| element(r)).collect();
                    let settles: Vec<u64> = model
                        .open
                        .iter()
                        .filter(|_| r.below(3) == 0)
                        .map(|o| o.0)
                        .collect();
                    base_begin(&mut st).unwrap();
                    let mut ok =
                        write_elements(&mut st, &json(&format!("[{}]", list.join(","))), false)
                            .is_ok();
                    if r.below(6) == 0 {
                        ok = false; // the callback threw after writing
                    }
                    base_end(&mut st, ok, &settles).unwrap();
                    what = format!("base {list:?} settling {settles:?} -> {ok}");
                    *n.entry(if ok { "base" } else { "base failed" })
                        .or_default() += 1;
                    if ok {
                        *n.entry("settled").or_default() += settles.len() as u64;
                        model.open.retain(|o| !settles.contains(&o.0));
                        model.base.push(list);
                    }
                }
            }
            let at = format!("seed {seed} step {step}: {what}");
            let (visible, base, hid) = model.build();
            assert_eq!(lines(&st), visible, "the visible graph, {at}");
            assert_eq!(base_lines(&st), base, "copyBase(), {at}");
            let tokens: Vec<u64> = hid.iter().map(|&i| model.open[i].0).collect();
            assert_eq!(hidden(&st), tokens, "hidden, {at}");
            *n.entry("hidden").or_default() += hid.len() as u64;
            assert_eq!(st.in_transaction(), !model.open.is_empty(), "{at}");
            for l in &mut live {
                l.check(&st, &at);
            }
            // A version names one state, and never goes back.
            assert!(st.version() >= highest, "{at}");
            highest = st.version();
            let was = versions.entry(highest).or_insert_with(|| visible.clone());
            assert_eq!(*was, visible, "one version, two states, {at}");
        }
        // Rerunning a transaction that never closes must not cost memory (item 3751).
        let slots = |st: &Store| (st.node_count(), st.edge_count());
        base_begin(&mut st).unwrap();
        base_end(&mut st, true, &[]).unwrap();
        let before = slots(&st);
        for _ in 0..5 {
            base_begin(&mut st).unwrap();
            base_end(&mut st, true, &[]).unwrap();
        }
        assert_eq!(slots(&st), before, "seed {seed}: a rerun leaks slots");
    }
    if seeds >= 400 {
        for (what, least) in [
            ("copied", 400),
            ("rolled back during a copy", 50),
            ("begun", 800),
            ("begin failed", 200),
            ("rolled back", 150),
            ("base", 400),
            ("base failed", 200),
            ("settled", 150),
            ("hidden", 200),
        ] {
            let got = n.get(what).copied().unwrap_or(0);
            assert!(got >= least, "the fixture must exercise '{what}': {n:?}");
        }
    }
}
