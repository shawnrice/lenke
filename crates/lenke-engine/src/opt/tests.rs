use super::*;
use crate::exec::{run, Rows};
use crate::ir::{CompareOp, Dir, Expr, PathMode, Plan};
use crate::store::{Builder, Store};
use crate::value::Value;

fn s(x: &str) -> Value {
    Value::Str(x.into())
}
fn n(x: f64) -> Value {
    Value::Num(x)
}
fn prop(slot: usize, key: &str) -> Expr {
    Expr::Prop {
        slot,
        key: key.to_string(),
    }
}
fn cmp(op: CompareOp, l: Expr, r: Expr) -> Expr {
    Expr::Compare {
        op,
        left: Box::new(l),
        right: Box::new(r),
    }
}

fn social() -> Store {
    let mut b = Builder::default();
    let a = b.node(&["Person"], &[("name", s("alice")), ("age", n(30.0))]);
    let bob = b.node(&["Person"], &[("name", s("bob")), ("age", n(25.0))]);
    let c = b.node(&["Person"], &[("name", s("carol")), ("age", n(40.0))]);
    b.edge(a, bob, "KNOWS");
    b.edge(a, c, "KNOWS");
    b.edge(bob, c, "KNOWS");
    b.build()
}

fn bag(rows: &Rows) -> Vec<String> {
    let mut out: Vec<String> = rows
        .rows
        .iter()
        .map(|r| r.iter().map(|v| format!("{v:?};")).collect::<String>())
        .collect();
    out.sort();
    out
}

/// Optimizing must never change the answer — the core invariant.
fn assert_rows_preserved(plan: &Plan, store: &Store) -> Plan {
    let before = bag(&run(plan, store));
    let opt = optimize(plan.clone());
    assert_eq!(before, bag(&run(&opt, store)), "optimize changed the rows");
    opt
}

/// The same invariant through the INDEXED optimizer. `assert_rows_preserved` uses `optimize`,
/// whose oracle reports no indexes — fine for a rule that seeds anyway, but a rule that REQUIRES
/// an index (the multi-value seed) declines there and would be tested vacuously.
fn assert_rows_preserved_indexed(plan: &Plan, store: &Store) -> Plan {
    let before = bag(&run(plan, store));
    let opt = optimize_indexed(plan.clone(), store);
    assert_eq!(
        before,
        bag(&run(&opt, store)),
        "optimize_indexed changed the rows"
    );
    opt
}

/// `Scan(label) + Filter(prop = lit)` seeds to `IndexSeek` — for BOTH
/// spellings, which must land on the SAME seek target (the
/// equivalent-spellings-cost-the-same invariant) and preserve the rows.
#[test]
fn scan_filter_eq_seeds_index_both_spellings() {
    let store = social();
    let plan_of = |pred| {
        Plan::Scan {
            label: Some("Person".into()),
        }
        .filter(pred)
        .project(vec![("name".into(), prop(0, "name"))])
    };
    let a = plan_of(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))));
    let b = plan_of(cmp(CompareOp::Eq, Expr::Lit(s("alice")), prop(0, "name")));

    let oa = assert_rows_preserved(&a, &store);
    let ob = assert_rows_preserved(&b, &store);

    // Both spellings become Project{ IndexSeek{Person, name, "alice"} }.
    let target = |p: &Plan| -> (String, String, Value) {
        let Plan::Project { input, .. } = p else {
            panic!("expected Project, got {p:?}")
        };
        let Plan::IndexSeek { label, key, value } = input.as_ref() else {
            panic!("expected IndexSeek under Project, got {input:?}")
        };
        (
            label.clone().expect("seeded with a label"),
            key.clone(),
            value.clone(),
        )
    };
    let (la, ka, va) = target(&oa);
    let (lb, kb, vb) = target(&ob);
    assert_eq!((la.as_str(), ka.as_str()), ("Person", "name"));
    assert_eq!((la, ka), (lb, kb)); // identical target for both spellings
    assert!(matches!(&va, Value::Str(x) if &**x == "alice"));
    assert!(matches!(&vb, Value::Str(x) if &**x == "alice"));
    assert_eq!(bag(&run(&oa, &store)), vec!["Str(\"alice\");"]);
}

/// A dotted record-field equality `n.meta.city = 'NYC'` seeds a dotted
/// `IndexSeek` — both spellings land the SAME target — and gives the right
/// rows both WITH an index (index_lookup) and WITHOUT (the path-resolving scan
/// fallback).
#[test]
fn dotted_field_eq_seeds_index_both_spellings() {
    use crate::value::make_record;
    let build = || {
        let mut b = Builder::default();
        b.node(
            &["Person"],
            &[
                ("name", s("alice")),
                (
                    "meta",
                    make_record(vec![(crate::gstr::GStr::from("city"), s("NYC"))]),
                ),
            ],
        );
        b.node(
            &["Person"],
            &[
                ("name", s("bob")),
                (
                    "meta",
                    make_record(vec![(crate::gstr::GStr::from("city"), s("LA"))]),
                ),
            ],
        );
        b.build()
    };
    let field = Expr::Field {
        base: Box::new(prop(0, "meta")),
        key: "city".into(),
    };
    let plan_of = |pred| {
        Plan::Scan {
            label: Some("Person".into()),
        }
        .filter(pred)
        .project(vec![("name".into(), prop(0, "name"))])
    };
    let a = plan_of(cmp(CompareOp::Eq, field.clone(), Expr::Lit(s("NYC"))));
    let b = plan_of(cmp(CompareOp::Eq, Expr::Lit(s("NYC")), field.clone()));

    let mut store = build();
    store.create_index("meta.city");
    let oa = assert_rows_preserved(&a, &store);
    let ob = assert_rows_preserved(&b, &store);

    let target = |p: &Plan| -> (String, Value) {
        let Plan::Project { input, .. } = p else {
            panic!("expected Project, got {p:?}")
        };
        let Plan::IndexSeek { key, value, .. } = input.as_ref() else {
            panic!("expected a (dotted) IndexSeek, got {input:?}")
        };
        (key.clone(), value.clone())
    };
    let (ka, va) = target(&oa);
    let (kb, _) = target(&ob);
    assert_eq!(ka, "meta.city");
    assert_eq!(ka, kb); // both spellings, same dotted target
    assert!(matches!(&va, Value::Str(x) if &**x == "NYC"));
    assert_eq!(bag(&run(&oa, &store)), vec!["Str(\"alice\");"]);

    // Same seed, NO index: the scan fallback resolves the path and matches.
    let no_index = build();
    let oc = optimize(a.clone());
    assert!(
        matches!(&oc, Plan::Project { input, .. } if matches!(input.as_ref(), Plan::IndexSeek { .. }))
    );
    assert_eq!(bag(&run(&oc, &no_index)), vec!["Str(\"alice\");"]);
}

/// A range filter is NOT seeded (that is D2); an unlabelled scan cannot seek.
/// An unlabelled scan cannot seek (IndexSeek/RangeSeek need a label), so its
/// filter is preserved. (A labelled range filter now seeds — see the range
/// seed test.)
#[test]
fn unlabelled_scan_seeds_too() {
    let store = social();
    let unlabelled = Plan::Scan { label: None }
        .filter(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))))
        .project(vec![("name".into(), prop(0, "name"))]);
    let opt = assert_rows_preserved(&unlabelled, &store);

    // This test asserted the OPPOSITE until 2026-09-17, when the seeks' required
    // label became optional. Requiring one meant `MATCH (n) WHERE n.age > 98` could
    // never touch an index — 303us against 30.6us for the labelled spelling over the
    // same rows — and nothing about the index needed it: both property indexes are
    // keyed by PROPERTY, and the label was only ever a post-filter on the candidates.
    fn seeks(p: &Plan) -> bool {
        match p {
            Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => true,
            Plan::Project { input, .. } | Plan::Filter { input, .. } => seeks(input),
            _ => false,
        }
    }

    assert!(seeks(&opt), "an unlabelled scan should seed: {opt:?}");
}

/// A range filter over a labelled scan seeds to a `RangeSeek`, for BOTH
/// spellings (`age > 28` and `28 < age`), which land the SAME target and
/// preserve rows (equivalent-spellings for ranges).
#[test]
fn range_filter_seeds_both_spellings() {
    // A RangeSeek is only planned when a range index can serve it (else the
    // vectorized Filter path is faster than the seek's scan-and-box fallback),
    // so this fixture builds one on `age`.
    let mut store = social();
    store.create_range_index("age");
    let plan_of = |pred| {
        Plan::Scan {
            label: Some("Person".into()),
        }
        .filter(pred)
        .project(vec![("name".into(), prop(0, "name"))])
    };
    // age > 28  and  28 < age  are the same predicate, different spelling.
    let a = plan_of(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(28.0))));
    let b = plan_of(cmp(CompareOp::Lt, Expr::Lit(n(28.0)), prop(0, "age")));
    // Optimize through the indexed path (both spellings must normalize to the
    // same RangeSeek) and confirm the rows are unchanged from the raw plan.
    let oa = optimize_indexed(a.clone(), &store);
    let ob = optimize_indexed(b.clone(), &store);
    assert_eq!(bag(&run(&a, &store)), bag(&run(&oa, &store)));
    assert_eq!(bag(&run(&b, &store)), bag(&run(&ob, &store)));

    let target = |p: &Plan| -> (String, CompareOp, Value) {
        let Plan::Project { input, .. } = p else {
            panic!("expected Project, got {p:?}")
        };
        let Plan::RangeSeek { key, op, value, .. } = input.as_ref() else {
            panic!("expected RangeSeek under Project, got {input:?}")
        };
        (key.clone(), *op, value.clone())
    };
    let (ka, opa, va) = target(&oa);
    let (kb, opb, vb) = target(&ob);
    assert_eq!(ka, "age");
    assert_eq!(opa, CompareOp::Gt); // both normalize to prop > 28
    assert_eq!((ka, opa), (kb, opb));
    assert!(matches!(va, Value::Num(x) if x == 28.0));
    assert!(matches!(vb, Value::Num(x) if x == 28.0));
    // answer: alice(30), carol(40)
    let mut got = bag(&run(&oa, &store));
    got.sort();
    assert_eq!(got, vec!["Str(\"alice\");", "Str(\"carol\");"]);
}

#[test]
fn pushdown_below_expand() {
    let store = social();
    // Filter on slot 0 (the source) sits above the Expand; it should move
    // below it.
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))));
    let opt = assert_rows_preserved(&plan, &store);
    // Shape: Expand{ input: <pushed-down predicate> }. The pushed filter over
    // Scan(label) then seeds to an IndexSeek — either form proves the
    // predicate moved below the Expand.
    match opt {
        Plan::Expand { input, .. } => {
            assert!(
                matches!(*input, Plan::Filter { .. } | Plan::IndexSeek { .. }),
                "predicate now below expand (as Filter or IndexSeek)"
            );
        }
        other => panic!("expected Expand at top, got {other:?}"),
    }
}

#[test]
fn no_pushdown_when_predicate_reads_the_expanded_slot() {
    let store = social();
    // Filter on slot 1 (the expanded neighbour) cannot move below the Expand.
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(cmp(CompareOp::Ge, prop(1, "age"), Expr::Lit(n(40.0))));
    let opt = assert_rows_preserved(&plan, &store);
    // Shape unchanged: Filter still on top of Expand.
    match opt {
        Plan::Filter { input, .. } => {
            assert!(
                matches!(*input, Plan::Expand { .. }),
                "filter stays above expand"
            );
        }
        other => panic!("expected Filter at top, got {other:?}"),
    }
}

#[test]
fn varlen_split_pushdown_source_below_target_above() {
    let store = social();
    // `a.name = 'alice' AND b.age >= 40` over a var-length hop: the source
    // conjunct (slot 0) pushes below the VarLength; the target conjunct (slot 1,
    // the appended endpoint) stays above. Rows must be unchanged.
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .var_length(0, Dir::Out, &["KNOWS".to_string()], 1, 2, PathMode::Trail)
    .filter(Expr::And(
        Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice")))),
        Box::new(cmp(CompareOp::Ge, prop(1, "age"), Expr::Lit(n(40.0)))),
    ));
    let opt = assert_rows_preserved(&plan, &store);
    // Shape: Filter{target} over VarLength{ input: <pushed source> }.
    match opt {
        Plan::Filter { input, pred } => {
            assert!(!refs_below(&pred, 1), "the residual reads the target slot");
            let Plan::VarLength { input: vin, .. } = *input else {
                panic!("expected VarLength under the residual filter");
            };
            assert!(
                matches!(*vin, Plan::Filter { .. } | Plan::IndexSeek { .. }),
                "the source predicate moved below the VarLength"
            );
        }
        other => panic!("expected a residual Filter on top, got {other:?}"),
    }
}

#[test]
fn shortest_path_source_filter_pushes_down() {
    let store = social();
    // A pure source filter over ShortestPath pushes fully below it (no residual).
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .shortest_path(
        0,
        Dir::Out,
        &["KNOWS".to_string()],
        1,
        None,
        crate::ir::ShortestSelector::Any,
        None,
    )
    .filter(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))));
    let opt = assert_rows_preserved(&plan, &store);
    match opt {
        Plan::ShortestPath { input, .. } => assert!(
            matches!(*input, Plan::Filter { .. } | Plan::IndexSeek { .. }),
            "source predicate now below the ShortestPath"
        ),
        other => panic!("expected ShortestPath at top, got {other:?}"),
    }
}

#[test]
fn adjacent_filters_merge() {
    let store = social();
    // An unlabelled scan used to be the way to keep seeding out of this test, since
    // the seeks once required a label. They no longer do, so the merge is observed
    // through its CONSEQUENCE instead: the two conjuncts must fuse before the seeding
    // rule can take one as the seek and leave the other as a residual. Two filters
    // that never merged would leave the outer one stranded above.
    // One conjunct is an EQUALITY so the merged filter has something worth seeding:
    // a range conjunct alone cannot seed here, because this store has no range index
    // and an unindexed `RangeSeek` falls back to a scan that BOXES every cell —
    // measured 3873.0us against 3456.9us for the `Filter(Scan)` it replaces (E76), so
    // the planner no longer takes that rung.
    let plan = Plan::Scan { label: None }
        .filter(cmp(CompareOp::Ge, prop(0, "age"), Expr::Lit(n(28.0))))
        .filter(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))));
    let opt = assert_rows_preserved(&plan, &store);
    // And the answer: alice is 30, so she passes both.
    assert_eq!(run(&opt, &store).rows.len(), 1);
    // Shape: ONE residual filter, directly over the seek — not two stacked.
    match &opt {
        Plan::Filter { input, pred } => {
            assert!(
                !matches!(pred, Expr::And(..)),
                "one conjunct should have become the seek, leaving a single residual"
            );
            assert!(
                matches!(**input, Plan::IndexSeek { .. }),
                "the merged conjunction seeded, got {input:?}"
            );
        }
        other => panic!("expected a single Filter over a seek, got {other:?}"),
    }
}

#[test]
fn driver_reaches_fixpoint_merge_then_pushdown() {
    let store = social();
    // Two filters (slot 0) above an Expand: the driver must MERGE them, PUSH the
    // merged filter below the Expand, and then SEED from it — three rules, to a
    // fixpoint. (Seeding used to be kept out of this by leaving the scan unlabelled;
    // the seeks no longer require a label, so it is part of what is checked.)
    let plan = Plan::Scan { label: None }
        .expand(0, Dir::Out, &["KNOWS".to_string()])
        .filter(cmp(CompareOp::Le, prop(0, "age"), Expr::Lit(n(100.0))))
        .filter(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))));
    let opt = assert_rows_preserved(&plan, &store);
    match opt {
        Plan::Expand { input, .. } => match *input {
            // Merged, pushed below the hop, and one conjunct consumed by the seek.
            Plan::Filter { input, pred } => {
                assert!(
                    !matches!(pred, Expr::And(..)),
                    "one conjunct should have become the seek"
                );
                assert!(
                    matches!(*input, Plan::IndexSeek { .. }),
                    "expected the pushed filter to seed, got {input:?}"
                );
            }
            other => panic!("expected a residual Filter below Expand, got {other:?}"),
        },
        other => panic!("expected Expand at top, got {other:?}"),
    }
}

#[test]
fn pushdown_into_join_left() {
    let store = social();
    // A filter on a left-side slot pushes into the Join's left input.
    // Unlabelled left scan so the pushed filter stays a Filter (not seeded),
    // which is what this test checks.
    let left = Plan::Scan { label: None }.expand(0, Dir::Out, &["KNOWS".to_string()]);
    let right = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()]);
    // left width is 2 (a, b); a filter on slot 0 (left's a) pushes left.
    let plan = Plan::join(left, right, vec![(0, 0)]).filter(cmp(
        CompareOp::Ge,
        prop(0, "age"),
        Expr::Lit(n(30.0)),
    ));
    let opt = assert_rows_preserved(&plan, &store);
    match opt {
        Plan::Join { left, .. } => {
            // The left input now begins with a Filter somewhere it was pushed
            // to (top of the left subtree, above or below its own expand).
            let has_filter = plan_contains_filter(&left);
            assert!(has_filter, "filter pushed into the left side");
        }
        other => panic!("expected Join at top, got {other:?}"),
    }
}

fn plan_contains_filter(p: &Plan) -> bool {
    match p {
        Plan::Filter { .. } => true,
        Plan::PathRecord { input, .. }
        | Plan::Expand { input, .. }
        | Plan::Unwind { input, .. }
        | Plan::OptionalExpand { input, .. }
        | Plan::IntervalExpand { input, .. }
        | Plan::VarLength { input, .. }
        | Plan::RepeatGroup { input, .. }
        | Plan::NestedGroup { input, .. }
        | Plan::ShortestPath { input, .. }
        | Plan::Aggregate { input, .. }
        | Plan::OrderPage { input, .. }
        | Plan::Project { input, .. }
        | Plan::Update { input, .. }
        | Plan::CallInline { input, .. }
        | Plan::Distinct { input }
        | Plan::Fail { input, .. }
        | Plan::DistinctBy { input, .. }
        | Plan::Tail { input, .. }
        | Plan::Sample { input, .. }
        | Plan::Branch { input, .. }
        | Plan::Reconverge { input, .. }
        | Plan::NullPadIfEmpty { input, .. }
        | Plan::OptionalScan { input, .. }
        | Plan::GroupToMap { input }
        | Plan::AlgoAnnotate { input, .. }
        | Plan::Tree { input, .. }
        | Plan::MapSlot { input, .. }
        | Plan::EdgeVertex { input, .. }
        | Plan::Enumerate { input, .. }
        | Plan::Subgraph { input, .. }
        | Plan::ShortestPathEnum { input, .. }
        | Plan::SortLocal { input, .. } => plan_contains_filter(input),
        Plan::Join { left, right, .. } | Plan::Union { left, right, .. } => {
            plan_contains_filter(left) || plan_contains_filter(right)
        }
        Plan::PerElementBranch {
            input, cond, arms, ..
        } => {
            plan_contains_filter(input)
                || cond.as_deref().is_some_and(plan_contains_filter)
                || arms.iter().any(plan_contains_filter)
        }
        Plan::InsertReturn { tail, .. } => plan_contains_filter(tail),
        Plan::UpdateReturn { input, tail, .. } => {
            plan_contains_filter(input) || plan_contains_filter(tail)
        }
        Plan::AddEdgeStep { input, tail, .. } | Plan::AddVertexStep { input, tail, .. } => {
            plan_contains_filter(input) || plan_contains_filter(tail)
        }
        Plan::Scan { .. }
        | Plan::NodeSeed { .. }
        | Plan::EdgeScan
        | Plan::EdgeSeed { .. }
        | Plan::EdgeEndpointSeed { .. }
        | Plan::Row
        | Plan::IndexSeek { .. }
        | Plan::RangeSeek { .. }
        | Plan::Insert { .. }
        | Plan::InsertFrom { .. }
        | Plan::Merge { .. }
        | Plan::MergeEdge { .. }
        | Plan::AddEdge { .. }
        | Plan::CallProcedure { .. }
        | Plan::EachRow { .. }
        | Plan::Staged(_)
        | Plan::TxControl { .. } => false,
    }
}

/// Optimizing a plan from the GQL front-end preserves rows — the rules fire
/// on either language's output because the IR is neutral.
#[test]
fn optimizes_a_parsed_gql_plan() {
    let store = social();
    let plan = crate::gql::parse(
        "MATCH (a:Person)-[:KNOWS]->(b) WHERE a.name = 'alice' RETURN b.name AS b",
    )
    .unwrap();
    // The WHERE (slot 0) should end up pushed below the Expand.
    let _ = assert_rows_preserved(&plan, &store);
}

/// `count(<bound element>)` over a pure chain canonicalizes to argument-free
/// `count(*)` (same plan → same O(1) fast path), while `count(<property>)` and
/// `count(DISTINCT …)` are left alone. The spelling-perf-cliff guard.
#[test]
fn count_of_bound_element_canonicalizes_to_count_star() {
    let store = social();
    let plan_str = |q: &str| format!("{:?}", optimize(crate::gql::parse(q).unwrap()));

    // count(n) == count(*) and count(b) == count(*) (1-hop), same optimized plan.
    assert_eq!(
        plan_str("MATCH (n:Person) RETURN count(n) AS c"),
        plan_str("MATCH (n:Person) RETURN count(*) AS c"),
    );
    assert_eq!(
        plan_str("MATCH (a:Person)-[:KNOWS]->(b) RETURN count(b) AS c"),
        plan_str("MATCH (a:Person)-[:KNOWS]->(b) RETURN count(*) AS c"),
    );
    // A property count and a DISTINCT element count are NOT count(*).
    assert_ne!(
        plan_str("MATCH (n:Person) RETURN count(n.age) AS c"),
        plan_str("MATCH (n:Person) RETURN count(*) AS c"),
    );
    assert_ne!(
        plan_str("MATCH (n:Person) RETURN count(DISTINCT n) AS c"),
        plan_str("MATCH (n:Person) RETURN count(*) AS c"),
    );

    // And every one of these still returns the SAME rows before/after optimizing.
    for q in [
        "MATCH (n:Person) RETURN count(n) AS c",
        "MATCH (a:Person)-[:KNOWS]->(b) RETURN count(b) AS c",
        "MATCH (n:Person) RETURN count(n.age) AS c",
    ] {
        assert_rows_preserved(&crate::gql::parse(q).unwrap(), &store);
    }
}

/// A multi-predicate `WHERE a = x AND b = y` seeds ONE conjunct into a seek and
/// keeps the rest as a residual filter — so it costs the same as the inline
/// `(n:L {a: x, b: y})` twin (which already seeded), not a full-scan conjunction.
/// The `count(*)`-shaped fixture is the one that showed the 34x gap.
#[test]
fn multi_predicate_where_seeds_a_conjunct() {
    let store = social();
    let seeded = |q: &str| {
        let p = optimize(crate::gql::parse(q).unwrap());
        format!("{p:?}").contains("IndexSeek")
    };
    // Both AND and the inline map seed; a lone equality already did.
    assert!(seeded(
        "MATCH (n:Person) WHERE n.name = 'alice' AND n.age = 30 RETURN count(*) AS c"
    ));
    assert!(seeded(
        "MATCH (n:Person {name: 'alice', age: 30}) RETURN count(*) AS c"
    ));
    // The two spellings optimize to the SAME plan (same seek + residual).
    assert_eq!(
        format!(
            "{:?}",
            optimize(
                crate::gql::parse("MATCH (n:Person {name: 'alice', age: 30}) RETURN n.age AS a")
                    .unwrap()
            )
        ),
        format!(
            "{:?}",
            optimize(
                crate::gql::parse(
                    "MATCH (n:Person) WHERE n.name = 'alice' AND n.age = 30 RETURN n.age AS a"
                )
                .unwrap()
            )
        ),
    );
    // And the rewrite never changes the rows (a 3-conjunct case too).
    for q in [
            "MATCH (n:Person) WHERE n.name = 'alice' AND n.age = 30 RETURN n.name AS x",
            "MATCH (n:Person) WHERE n.age >= 20 AND n.age <= 40 AND n.name = 'carol' RETURN n.name AS x",
        ] {
            assert_rows_preserved(&crate::gql::parse(q).unwrap(), &store);
        }
}

/// The multi-predicate seed is INDEX-AWARE: it seeds the conjunct backed by a
/// real index (so the seek reads the index, not a scan), falling back to the
/// first seekable conjunct only when nothing is indexed. The store-less
/// `optimize` stays blind (unchanged behavior).
#[test]
fn multi_predicate_seed_prefers_the_indexed_conjunct() {
    let fresh = || {
        let mut b = Builder::default();
        for i in 0..40u32 {
            b.node(
                &["Person"],
                &[
                    ("dept", s(if i % 2 == 0 { "eng" } else { "sales" })),
                    ("age", n(f64::from(i % 10))),
                ],
            );
        }
        b.build()
    };
    let q = "MATCH (n:Person) WHERE n.dept = 'eng' AND n.age = 4 RETURN n.age AS a";
    let plan = crate::gql::parse(q).unwrap();
    let seeded_key = |store: &Store| -> Option<String> {
        fn find(p: &Plan) -> Option<String> {
            match p {
                Plan::IndexSeek { key, .. } => Some(key.clone()),
                Plan::Filter { input, .. }
                | Plan::Project { input, .. }
                | Plan::Aggregate { input, .. } => find(input),
                _ => None,
            }
        }
        find(&optimize_indexed(plan.clone(), store))
    };

    // No index → first seekable conjunct (dept).
    let mut plain = fresh();
    assert_eq!(seeded_key(&plain).as_deref(), Some("dept"));
    // Index on age → the seed switches to age (the indexed conjunct).
    plain.create_index("age");
    assert_eq!(seeded_key(&plain).as_deref(), Some("age"));
    // Index on dept instead → seeds dept.
    let mut dept_idx = fresh();
    dept_idx.create_index("dept");
    assert_eq!(seeded_key(&dept_idx).as_deref(), Some("dept"));
    // The store-less path is unchanged (blind): seeds the first conjunct.
    assert!(format!("{:?}", optimize(plan)).contains("key: \"dept\""));
}

/// Gremlin `order().by(k)` + `range(lo, hi)` lowers to two stacked OrderPages;
/// merging the page into the sort must NOT change which rows come back — the
/// delicate case is a TIE at the page boundary, where the surviving rows depend
/// on tie-breaking. A fixture with many equal keys stresses exactly that.
#[test]
fn stacked_orderpage_merge_preserves_rows_under_ties() {
    let mut b = Builder::default();
    // 12 nodes, keys in {0,1,2} — heavy ties, so a top-k boundary lands inside a
    // tie group and the merged vs stacked forms must agree on which rows win.
    for i in 0..12u32 {
        b.node(
            &["P"],
            &[("k", n(f64::from(i % 3))), ("id", n(f64::from(i)))],
        );
    }
    let store = b.build();
    // Gremlin forms that produce stacked OrderPages (sort, then page).
    for q in [
        "g.V().hasLabel('P').order().by('k', desc).range(0, 2).values('id')",
        "g.V().hasLabel('P').order().by('k').range(1, 4).values('id')",
        "g.V().hasLabel('P').order().by('k', desc).range(2, 5).values('id')",
    ] {
        let plan = crate::gremlin::parse(q).unwrap();
        // Sanity: the UNoptimized plan really is two stacked OrderPages. `values`
        // now skips absent properties, so a `Filter` (PropertyExists) sits between
        // the Project and the OrderPages — descend through it.
        let below_project = match &plan {
            Plan::Project { input, .. } => match input.as_ref() {
                Plan::Filter { input, .. } => input.as_ref(),
                other => other,
            },
            other => other,
        };
        assert!(
            matches!(below_project, Plan::OrderPage { input: inner, keys, .. }
                    if keys.is_empty() && matches!(inner.as_ref(), Plan::OrderPage { .. })),
            "expected stacked OrderPages for `{q}`"
        );
        assert_rows_preserved(&plan, &store);
    }
}

// ─────────────────────────────────────────────────────── pattern orientation ───

/// A store whose `age` carries a RANGE index, so the orientation rule has something
/// to seed from. Without one it must decline — reversing a scan into a scan is no
/// improvement, only churn.
fn social_indexed() -> Store {
    let mut store = social();
    store.create_range_index("age");
    store
}

/// An UNLABELLED far node does not reverse, even though the predicate is seekable.
/// Without a label the reversed seed is `Filter <- Scan { None }`, which no seeding
/// rule can turn into a seek — so the reversal buys a pre-filter but pays a residual
/// `IsLabeled` above the hop, and that residual defeats the `count(*)` degree-sum
/// shortcut. Measured, it trades on selectivity and can lose badly: `b.age > 98` (1%
/// pass) went 1652us -> 669us, but `b.age > -1` (100% pass) went 788us -> 3805us.
/// Fire only on a provable win; the speculative case needs a cardinality estimate.
#[test]
fn orient_declines_an_unlabelled_far_node() {
    let store = social_indexed();
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)))),
        ),
        items: vec![("who".into(), prop(0, "name"))],
    };

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);

    assert_eq!(before, bag(&run(&opt, &store)), "the rows changed");

    fn hop_dir(plan: &Plan) -> Option<Dir> {
        match plan {
            Plan::Expand { dir, .. } => Some(*dir),
            Plan::Filter { input, .. }
            | Plan::Project { input, .. }
            | Plan::Aggregate { input, .. } => hop_dir(input),
            _ => None,
        }
    }

    assert_eq!(
        hop_dir(&opt),
        Some(Dir::Out),
        "an unlabelled far node must keep its written direction: {opt:?}"
    );
}

/// Slot indices are NOT global: an `Aggregate` starts a fresh namespace, so `Slot(0)`
/// above one is its first OUTPUT column and must NOT be renamed with the pattern's
/// slots. The first version of this rewrite renamed straight through the boundary and
/// turned `count(*)` into a read of a column that does not exist.
#[test]
fn orient_does_not_rename_across_an_aggregate() {
    let store = social_indexed();
    let plan = Plan::Project {
        input: Box::new(Plan::Aggregate {
            input: Box::new(
                Plan::Scan {
                    label: Some("Person".into()),
                }
                .expand(0, Dir::Out, &["KNOWS".to_string()])
                .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)))),
            ),
            keys: vec![],
            aggs: vec![crate::ir::Agg {
                func: crate::ir::AggFn::Count,
                arg: None,
                distinct: false,
                name: "c".into(),
                frac: None,
                null_on_empty: false,
                numeric_only: false,
                empty_no_row: false,
            }],
        }),
        // Reads the AGGREGATE's output column, not the pattern's slot 0.
        items: vec![("c".into(), Expr::Slot(0))],
    };

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "orientation changed the count"
    );
}

/// With the pattern's slots exposed at the root they are the query's OUTPUT columns,
/// so reversing would return `(b, a)` for a query that asked for `(a, b)`. Caught by
/// this test returning `carol, carol` where the answer is `alice, bob` — a wrong
/// answer, not a crash, which is why the rule now requires a closing projection.
#[test]
fn orient_declines_when_the_pattern_is_the_output() {
    let store = social_indexed();
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0))));

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "orientation changed the rows"
    );
}

/// A predicate that reads BOTH ends cannot be moved to the seed: the far half would
/// arrive before the near slot exists. `max_slot` alone does not catch this (it is a
/// maximum), so the rule checks the swapped predicate instead.
#[test]
fn orient_declines_a_predicate_reading_both_ends() {
    let store = social_indexed();
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(Expr::And(
        Box::new(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)))),
        Box::new(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(20.0)))),
    ));

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan.clone(), &store);
    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "rows must survive either way"
    );

    // Still walking the written direction — the reversal declined.
    fn first_dir(p: &Plan) -> Option<Dir> {
        match p {
            Plan::Expand { dir, .. } => Some(*dir),
            Plan::Filter { input, .. } => first_dir(input),
            _ => None,
        }
    }

    assert_eq!(first_dir(&opt), Some(Dir::Out), "not reversed: {opt:?}");
}

/// With no index there is nothing to seed from, so reversing would trade one scan for
/// another. The rule must leave the plan alone.
#[test]
fn orient_declines_without_an_index() {
    let store = social(); // no range index
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0))));

    let opt = optimize_indexed(plan, &store);

    fn first_dir(p: &Plan) -> Option<Dir> {
        match p {
            Plan::Expand { dir, .. } => Some(*dir),
            Plan::Filter { input, .. } => first_dir(input),
            _ => None,
        }
    }

    assert_eq!(first_dir(&opt), Some(Dir::Out), "not reversed: {opt:?}");
}

/// Does `plan` contain a `RangeSeek` anywhere down its spine?
fn has_range_seek(plan: &Plan) -> bool {
    match plan {
        Plan::RangeSeek { .. } => true,
        Plan::Project { input, .. }
        | Plan::Aggregate { input, .. }
        | Plan::Distinct { input }
        | Plan::Filter { input, .. }
        | Plan::OrderPage { input, .. }
        | Plan::Expand { input, .. } => has_range_seek(input),
        _ => false,
    }
}

/// The ORDERING regression. A pattern written `(a:L)-[:T]->(b:M)` arrives as two
/// STACKED filters, which the local rules merge into one `And`. Orientation used to
/// run BEFORE that merge, so this — the only shape whose reversed seed can become a
/// seek, since `RangeSeek` requires a label — never matched the rewrite at all, and
/// measured 2.7x SLOWER than the same query with `(b)` left unlabelled.
#[test]
fn orient_seeds_when_the_far_node_carries_a_label() {
    let store = social_indexed();
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::IsLabeled {
                slot: 1,
                labels: vec!["Person".into()],
            })
            .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)))),
        ),
        items: vec![("who".into(), prop(0, "name"))],
    };

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);

    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "orientation changed the rows"
    );
    assert!(
        has_range_seek(&opt),
        "the lifted label should let the reversed seed become a seek: {opt:?}"
    );
}

/// `Scan` carries ONE label, so a multi-label check (`:A|B`) cannot be lifted onto it.
/// The reversal may still happen — it just seeds a plain scan and keeps the check as a
/// residual filter. What must NOT happen is lifting one arm and dropping the other,
/// which would silently widen the answer.
#[test]
fn orient_does_not_lift_a_multi_label_check() {
    let store = social_indexed();
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::And(
                Box::new(Expr::IsLabeled {
                    slot: 1,
                    labels: vec!["Person".into(), "Robot".into()],
                }),
                Box::new(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)))),
            )),
        ),
        items: vec![("who".into(), prop(0, "name"))],
    };

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);

    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "orientation changed the rows"
    );
    assert!(
        !has_range_seek(&opt),
        "a two-label check is not liftable onto a one-label Scan: {opt:?}"
    );
}

/// The label may be written on EITHER side of the conjunction — `b:Person AND b.age >
/// 26` and `b.age > 26 AND b:Person` are the same query, and the equivalent-spellings
/// rule says they must cost the same. `lift_seed_label` recurses both arms.
#[test]
fn orient_lifts_the_label_from_either_side_of_the_conjunction() {
    let store = social_indexed();
    let build = |label_first: bool| {
        let lab = Expr::IsLabeled {
            slot: 1,
            labels: vec!["Person".into()],
        };
        let age = cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)));
        let pred = if label_first {
            Expr::And(Box::new(lab), Box::new(age))
        } else {
            Expr::And(Box::new(age), Box::new(lab))
        };

        Plan::Project {
            input: Box::new(
                Plan::Scan {
                    label: Some("Person".into()),
                }
                .expand(0, Dir::Out, &["KNOWS".to_string()])
                .filter(pred),
            ),
            items: vec![("who".into(), prop(0, "name"))],
        }
    };

    let first = optimize_indexed(build(true), &store);
    let second = optimize_indexed(build(false), &store);

    assert!(
        has_range_seek(&first),
        "label first did not seek: {first:?}"
    );
    assert!(
        has_range_seek(&second),
        "label second did not seek: {second:?}"
    );
    assert_eq!(
        bag(&run(&first, &store)),
        bag(&run(&second, &store)),
        "the two spellings disagree on the answer"
    );
}

/// A MIXED conjunction over an `Expand` must split: the conjunct reading only the
/// pre-hop slots goes below (where it can seed a seek), the rest stays above.
///
/// The all-or-nothing guard this replaces made an ordinary query 300x slower for a
/// reason no user could see. Both ends of `(a:L)-[:T]->(b:M) WHERE a.k > v` lower to
/// stacked filters; the merge rule fuses them into one `And`; and from then on the
/// slot-1 label check pinned the slot-0 range predicate above the hop, so the walk
/// ran from every `L`. Writing `(b)` instead of `(b:M)` was 300x faster.
#[test]
fn pushdown_splits_a_mixed_conjunction_below_an_expand() {
    let store = social_indexed();
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::And(
                // Reads the APPENDED slot — must stay above the hop.
                Box::new(Expr::IsLabeled {
                    slot: 1,
                    labels: vec!["Person".into()],
                }),
                // Reads only the pre-hop slot — must go below, and seed.
                Box::new(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(26.0)))),
            )),
        ),
        items: vec![("who".into(), prop(1, "name"))],
    };

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);

    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "the split changed the rows"
    );
    assert!(
        has_range_seek(&opt),
        "the slot-0 conjunct should have pushed below the hop and seeded: {opt:?}"
    );

    // And the slot-1 conjunct must NOT have gone with it.
    fn filter_above_expand(plan: &Plan) -> bool {
        match plan {
            Plan::Filter { input, .. } if matches!(input.as_ref(), Plan::Expand { .. }) => true,
            Plan::Project { input, .. }
            | Plan::Aggregate { input, .. }
            | Plan::Distinct { input }
            | Plan::Filter { input, .. }
            | Plan::Expand { input, .. } => filter_above_expand(input),
            _ => false,
        }
    }

    assert!(
        filter_above_expand(&opt),
        "the label check reads the appended slot and must stay above: {opt:?}"
    );
}

/// The split must not starve the interval-overlap fusion arm, which matches the SAME
/// `Expand` and whose predicate (reading the bound edge slot) is pushable by nothing.
/// The first version of the split dropped its match guard and silently disabled
/// interval seeks for every bitemporal query.
#[test]
fn pushdown_split_leaves_an_unpushable_predicate_for_a_later_arm() {
    let store = social_indexed();
    // Nothing here reads a pre-hop slot, so the pushdown arm must decline entirely
    // and hand the operator on unchanged rather than rebuilding it.
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0))));

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan.clone(), &store);

    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "the split changed the rows"
    );
}

/// A two-hop pattern reverses, and the MIDDLE node's label must survive the reversal.
///
/// This is the test the integration probe structurally cannot be: its fixture labels
/// every node `Person`, so dropping an intermediate `(b:Person)` check changes no
/// answer there. Here `b` is constrained to a label only some nodes carry, so a
/// dropped check shows up immediately as extra rows.
#[test]
fn orient_two_hop_keeps_the_middle_label() {
    let mut b = Builder::default();
    let a1 = b.node(&["Person"], &[("name", s("a1")), ("age", n(10.0))]);
    let hub = b.node(
        &["Person", "Staff"],
        &[("name", s("hub")), ("age", n(11.0))],
    );
    let plain = b.node(&["Person"], &[("name", s("plain")), ("age", n(12.0))]);
    let target = b.node(&["Person"], &[("name", s("target")), ("age", n(99.0))]);
    // Two routes a1 -> ? -> target; only the one through `hub` carries :Staff.
    b.edge(a1, hub, "KNOWS");
    b.edge(hub, target, "KNOWS");
    b.edge(a1, plain, "KNOWS");
    b.edge(plain, target, "KNOWS");
    let mut store = b.build();
    store.create_range_index("age");

    // (a:Person)-[:KNOWS]->(b:Staff)-[:KNOWS]->(c:Person) WHERE c.age > 98
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::IsLabeled {
                slot: 1,
                labels: vec!["Staff".into()],
            })
            .expand(1, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::And(
                Box::new(Expr::IsLabeled {
                    slot: 2,
                    labels: vec!["Person".into()],
                }),
                Box::new(cmp(CompareOp::Gt, prop(2, "age"), Expr::Lit(n(98.0)))),
            )),
        ),
        items: vec![("who".into(), prop(0, "name"))],
    };

    let before = bag(&run(&plan, &store));
    // Exactly one route qualifies — if the middle label were dropped it would be two.
    assert_eq!(before.len(), 1, "fixture: expected one qualifying route");

    let opt = optimize_indexed(plan, &store);
    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "the two-hop reversal changed the rows: {opt:?}"
    );
}

/// Mixed hop directions must each flip independently: `(a)-[:T]->(b)<-[:T]-(c)`
/// reversed is `(c)-[:T]->(b)<-[:T]-(a)`, not both hops pointing one way.
#[test]
fn orient_two_hop_flips_each_direction_independently() {
    let mut b = Builder::default();
    let a1 = b.node(&["Person"], &[("name", s("a1")), ("age", n(10.0))]);
    let mid = b.node(&["Person"], &[("name", s("mid")), ("age", n(11.0))]);
    let c1 = b.node(&["Person"], &[("name", s("c1")), ("age", n(99.0))]);
    let decoy = b.node(&["Person"], &[("name", s("decoy")), ("age", n(99.0))]);
    b.edge(a1, mid, "KNOWS"); // a -> mid
    b.edge(c1, mid, "KNOWS"); // c -> mid, so mid <- c
    b.edge(mid, decoy, "KNOWS"); // wrong direction for the pattern
    let mut store = b.build();
    store.create_range_index("age");

    // (a:Person)-[:KNOWS]->(b)<-[:KNOWS]-(c:Person) WHERE c.age > 98
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .expand(1, Dir::In, &["KNOWS".to_string()])
            .filter(Expr::And(
                Box::new(Expr::IsLabeled {
                    slot: 2,
                    labels: vec!["Person".into()],
                }),
                Box::new(cmp(CompareOp::Gt, prop(2, "age"), Expr::Lit(n(98.0)))),
            )),
        ),
        items: vec![
            ("who".into(), prop(0, "name")),
            ("far".into(), prop(2, "name")),
        ],
    };

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);

    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "mixed directions reversed wrongly: {opt:?}"
    );
}

/// THREE hops orient too, and this is the case that broke when the rename was a
/// single swap: at n = 3 the permutation is 0<->3 AND 1<->2, so the two MIDDLE slots
/// trade places. A swap of the ends alone leaves them crossed — which returns wrong
/// rows whenever the middles are distinguishable, and silently correct ones when they
/// are not. The fixture makes them distinguishable on purpose.
#[test]
fn orient_three_hops_does_not_cross_the_middle_slots() {
    let mut b = Builder::default();
    let a1 = b.node(&["Person"], &[("name", s("a1")), ("age", n(10.0))]);
    // Second hop must land on a :Mid, third on a :Late. Cross them and no row matches.
    let mid = b.node(&["Person", "Mid"], &[("name", s("mid")), ("age", n(11.0))]);
    let late = b.node(
        &["Person", "Late"],
        &[("name", s("late")), ("age", n(12.0))],
    );
    let target = b.node(&["Person"], &[("name", s("target")), ("age", n(99.0))]);
    b.edge(a1, mid, "KNOWS");
    b.edge(mid, late, "KNOWS");
    b.edge(late, target, "KNOWS");
    // A decoy route with the labels the other way round.
    let x = b.node(&["Person", "Late"], &[("name", s("x")), ("age", n(13.0))]);
    let y = b.node(&["Person", "Mid"], &[("name", s("y")), ("age", n(14.0))]);
    b.edge(a1, x, "KNOWS");
    b.edge(x, y, "KNOWS");
    b.edge(y, target, "KNOWS");
    // Filler, so `age > 98` is genuinely SELECTIVE. Orientation is gated on the far
    // predicate's measured share of the graph (`ORIENT_MAX_FRACTION`), and in a
    // six-node fixture one matching node is 17% — above the threshold, so the rewrite
    // would correctly decline and the test would be testing nothing.
    for i in 0..60 {
        b.node(&["Person"], &[("age", n(f64::from(i % 50)))]);
    }
    let mut store = b.build();
    store.create_range_index("age");

    // (a:Person)-[:KNOWS]->(b:Mid)-[:KNOWS]->(c:Late)-[:KNOWS]->(d:Person) WHERE d.age > 98
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::IsLabeled {
                slot: 1,
                labels: vec!["Mid".into()],
            })
            .expand(1, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::IsLabeled {
                slot: 2,
                labels: vec!["Late".into()],
            })
            .expand(2, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::And(
                Box::new(Expr::IsLabeled {
                    slot: 3,
                    labels: vec!["Person".into()],
                }),
                Box::new(cmp(CompareOp::Gt, prop(3, "age"), Expr::Lit(n(98.0)))),
            )),
        ),
        items: vec![("who".into(), prop(0, "name"))],
    };

    let before = bag(&run(&plan, &store));
    // Exactly the :Mid-then-:Late route. The decoy has them reversed and must not count.
    assert_eq!(
        before.len(),
        1,
        "fixture: expected exactly one qualifying route"
    );

    let opt = optimize_indexed(plan, &store);

    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "the three-hop reversal crossed the middle slots: {opt:?}"
    );
    assert!(
        has_range_seek(&opt),
        "three hops should now seed from the far end: {opt:?}"
    );
}

/// Orientation is gated on what the far-side predicate actually SELECTS, not on how
/// it is written. The same pattern, the same index, the same shape — one bound that
/// matches almost nothing and one that matches everything — must plan differently.
///
/// Reversing an unselective predicate is a measured regression (788us -> 3805us for
/// `b.age > -1`): the reversal shrinks nothing and still pays a residual label check
/// above the hop, which defeats the `count(*)` degree-sum shortcut.
#[test]
fn orient_declines_an_unselective_far_predicate() {
    let mut b = Builder::default();
    for i in 0..200 {
        b.node(&["Person"], &[("age", n(f64::from(i % 100)))]);
    }
    for i in 0..200u32 {
        b.edge(i, (i + 7) % 200, "KNOWS");
    }
    let mut store = b.build();
    store.create_range_index("age");

    let pattern = |bound: f64| Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(bound)))),
        ),
        items: vec![("who".into(), prop(0, "age"))],
    };

    // > 98 matches 1% of the graph — worth seeding from.
    let selective = pattern(98.0);
    let before = bag(&run(&selective, &store));
    let opt = optimize_indexed(selective, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "selective: rows changed");
    assert!(
        has_range_seek(&opt),
        "a 1% far predicate should orient and seed: {opt:?}"
    );

    // > -1 matches everything — reversing buys nothing and costs a residual check.
    let unselective = pattern(-1.0);
    let before = bag(&run(&unselective, &store));
    let opt = optimize_indexed(unselective, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "unselective: rows changed");
    assert!(
        !has_range_seek(&opt),
        "a predicate matching the whole graph must not orient: {opt:?}"
    );
}

/// An intermediate predicate that reads its hop's endpoint AND some other slot must
/// not be treated as belonging to that hop.
///
/// FOUND BY `rewrite_fuzz`, in code shipped two days earlier, and it is the same
/// "a maximum is not an only" mistake that `reverse_chain` already documents for the
/// far-side predicate — where a maximum of 0 is sufficient only because 0 is also the
/// minimum. A middle slot has no such luck: a predicate over slots {1, 4} has maximum
/// 4, so `peel_hops` accepted it as hop 4's, and `shift_slot` then renamed it as
/// though slot 1 were not there. The slot-1 conjunct came out reading slot 4 at a
/// point in the chain where only slots 0 and 1 exist — an out-of-bounds column read,
/// which panicked rather than answering wrongly, but only by luck.
///
/// A DISJUNCTION is what makes it reachable. An `And` over two slots is taken apart by
/// the per-conjunct pushdown split long before orientation sees it; an `Or` cannot be
/// split, so it arrives whole.
#[test]
fn orient_declines_an_intermediate_predicate_reading_two_slots() {
    // Big enough that `age > 46` is ~6% of the graph. Orientation is gated on the far
    // predicate selecting under ~15%, so a smaller fixture would make the rewrite
    // decline and the test would guard nothing.
    let mut b = Builder::default();
    for i in 0..100 {
        let mut labels: Vec<&str> = vec!["Node"];
        if i % 2 == 0 {
            labels.push("Half");
        }
        b.node(
            &labels,
            &[("name", s(&format!("n{i}"))), ("age", n(f64::from(i % 50)))],
        );
    }
    for i in 0..100u32 {
        b.edge(i, (i + 1) % 100, "T");
        b.edge(i, (i + 3) % 100, "T");
        b.edge(i, (i + 7) % 100, "T");
    }
    let mut store = b.build();
    store.create_range_index("age");

    // Three hops, with an Or spanning slot 1 and slot 3 sitting where the peeler would
    // otherwise attribute it to the hop that appends slot 3.
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Node".into()),
            }
            .expand(0, Dir::Out, &["T".to_string()])
            .expand(1, Dir::Out, &["T".to_string()])
            .expand(2, Dir::Out, &["T".to_string()])
            // The two-slot `Or`, sitting where the peeler will attribute it to the hop
            // that appends slot 3 — because 3 is its MAXIMUM slot. There must be hops
            // ABOVE it: as the last filter it would merge into the top-level predicate
            // instead, where a different (and correct) guard rejects it, and the bug
            // would not reproduce.
            .filter(Expr::Or(
                Box::new(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(40.0)))),
                Box::new(Expr::IsLabeled {
                    slot: 3,
                    labels: vec!["Half".into()],
                }),
            ))
            .expand(3, Dir::Out, &["T".to_string()])
            .expand(4, Dir::Out, &["T".to_string()])
            .filter(cmp(CompareOp::Gt, prop(5, "age"), Expr::Lit(n(46.0)))),
        ),
        items: vec![("a".into(), prop(0, "name")), ("f".into(), prop(5, "name"))],
    };

    let before = bag(&run(&plan, &store));
    assert!(!before.is_empty(), "fixture: expected some rows to match");

    let opt = optimize_indexed(plan, &store);
    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "a two-slot intermediate predicate was moved as if it read one: {opt:?}"
    );
}

/// A pattern under an `ORDER BY` orients, and the page's SORT KEYS are renamed with it.
///
/// `orient_scan` had no arm for `OrderPage`, so the whole plan declined and a query
/// with a far-side predicate and a sort scanned where the same query without the sort
/// sought. Safe, but a missed optimization on a shape most real queries have.
///
/// Reversing changes the order rows reach the sort, which with tied keys and a stable
/// sort changes their order out of it. That is already true of every seeding rewrite —
/// a `RangeSeek` yields index order where a `Scan` yields id order — so a tie's
/// position was never a property of the query. What must not change is the row set.
#[test]
fn orient_sees_through_an_order_by() {
    let store = social_indexed();
    let plan = Plan::Project {
        input: Box::new(
            Plan::Scan {
                label: Some("Person".into()),
            }
            .expand(0, Dir::Out, &["KNOWS".to_string()])
            .filter(Expr::And(
                Box::new(Expr::IsLabeled {
                    slot: 1,
                    labels: vec!["Person".into()],
                }),
                Box::new(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(26.0)))),
            ))
            .order_page(
                vec![
                    crate::ir::SortKey {
                        expr: prop(0, "name"),
                        descending: false,
                        nulls_first: false,
                    },
                    crate::ir::SortKey {
                        expr: prop(1, "name"),
                        descending: false,
                        nulls_first: false,
                    },
                ],
                None,
                None,
            ),
        ),
        items: vec![("a".into(), prop(0, "name")), ("b".into(), prop(1, "name"))],
    };

    let before = bag(&run(&plan, &store));
    assert!(!before.is_empty(), "fixture: expected rows");

    let opt = optimize_indexed(plan, &store);
    assert_eq!(
        before,
        bag(&run(&opt, &store)),
        "orienting under a sort changed the rows: {opt:?}"
    );
    assert!(
        has_range_seek(&opt),
        "a pattern under ORDER BY should still orient and seed: {opt:?}"
    );

    // And the keys must have moved with the slots they name.
    fn page_keys(p: &Plan) -> Option<&Vec<crate::ir::SortKey>> {
        match p {
            Plan::OrderPage { keys, .. } => Some(keys),
            Plan::Project { input, .. } | Plan::Filter { input, .. } => page_keys(input),
            _ => None,
        }
    }
    let keys = page_keys(&opt).expect("the page survived");
    assert_eq!(keys.len(), 2, "both keys kept: {opt:?}");
}

/// A range index is only seeded when it will actually FILTER. Declaring an index must
/// not make a broad query slower.
///
/// Measured (`simd_index_probe` E40, 200k `Person` rows): `age > 98` (1% pass) is 9.8x
/// faster with the index, 303us -> 31us; `age > 50` (49% pass) is 3.7x SLOWER,
/// 321us -> 1184us — seeking 98,000 rows costs more than scanning 200,000. The engine
/// seeded whenever an index existed, so a user could declare one and quietly lose 4x on
/// their broad queries.
///
/// The threshold is the measured crossover (`SEEK_MAX_FRACTION`): a scan is 1.88 ns per
/// node, a seek 12.2 ns per row returned, so a seek stops paying at 1.88/12.2 = 15.4%.
#[test]
fn a_range_index_is_seeded_only_when_it_is_selective() {
    // Above `SEEK_FLOOR_NODES`, or the rule declines to decide.
    let mut b = Builder::default();
    for i in 0..8_000 {
        b.node(
            &["Person"],
            &[
                ("name", s(&format!("n{i}"))),
                ("age", n(f64::from(i % 100))),
            ],
        );
    }
    let mut store = b.build();
    store.create_range_index("age");

    let q = |bound: f64| {
        Plan::Scan {
            label: Some("Person".into()),
        }
        .filter(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(bound))))
        .project(vec![("who".into(), prop(0, "name"))])
    };

    // 1% of the graph — the index earns its keep.
    let selective = q(98.0);
    let before = bag(&run(&selective, &store));
    let opt = optimize_indexed(selective, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "selective: rows changed");
    assert!(
        has_range_seek(&opt),
        "a 1% predicate should seed the index: {opt:?}"
    );

    // 49% — seeking costs more than scanning, so the filter stays a filter.
    let broad = q(50.0);
    let before = bag(&run(&broad, &store));
    let opt = optimize_indexed(broad, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "broad: rows changed");
    assert!(
        !has_range_seek(&opt),
        "a 49% predicate must not seed: {opt:?}"
    );
}

/// Below the floor the rule declines to decide, keeping the planner's existing
/// behaviour. A full scan of 1,000 nodes is ~1.9us and the worst seek over them ~6us,
/// so choosing differently would churn plans over a difference nobody can measure.
#[test]
fn a_tiny_graph_still_seeds_whatever_the_selectivity() {
    let mut b = Builder::default();
    for i in 0..64 {
        b.node(
            &["Person"],
            &[
                ("name", s(&format!("n{i}"))),
                ("age", n(f64::from(i % 100))),
            ],
        );
    }
    let mut store = b.build();
    store.create_range_index("age");

    // Selects everything — unselective by any measure, and still seeded, because at
    // this size the decision is noise.
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(-1.0))))
    .project(vec![("who".into(), prop(0, "name"))]);

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "rows changed");
    assert!(
        has_range_seek(&opt),
        "below the floor, seed as before: {opt:?}"
    );
}

fn has_index_seek(plan: &Plan) -> bool {
    match plan {
        Plan::IndexSeek { .. } => true,
        Plan::Project { input, .. }
        | Plan::Aggregate { input, .. }
        | Plan::Distinct { input }
        | Plan::Filter { input, .. }
        | Plan::OrderPage { input, .. }
        | Plan::Expand { input, .. } => has_index_seek(input),
        _ => false,
    }
}

/// A store above the floor: `name` is unique, `dept` takes 5 values (20% each).
fn indexed_departments(keys: &[&str]) -> Store {
    let depts = ["eng", "sales", "ops", "legal", "hr"];
    let mut b = Builder::default();
    for i in 0..8_000 {
        b.node(
            &["Person"],
            &[
                ("name", s(&format!("n{i}"))),
                ("dept", s(depts[i % depts.len()])),
                ("age", n(f64::from(i as u32 % 100))),
            ],
        );
    }
    let mut store = b.build();
    for k in keys {
        store.create_index(k);
    }
    store
}

fn eq_plan(key: &str, value: &str) -> Plan {
    Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(cmp(CompareOp::Eq, prop(0, key), Expr::Lit(s(value))))
    .project(vec![("who".into(), prop(0, "name"))])
}

/// The equality twin of [`a_range_index_is_seeded_only_when_it_is_selective`]. It had
/// the same bug for longer and hid it better: `seek_beats_scan` read as a selectivity
/// test but, for `Eq`, `seed_fraction` answers `Some` for ANY bucket size (only the
/// range probe aborts early), so the check was really just "is there an index".
///
/// Measured (`simd_index_probe` E75, 200k `Person` rows): declaring a hash index on a
/// 5-value key made `dept = 'eng'` 2.7x SLOWER (194.7us -> 526.5us) and 2.9x under
/// GROUP BY. The seek materializes 40k scattered ids and binary-searches each against
/// the label bucket; the scan streams the column.
#[test]
fn an_unselective_equality_does_not_seed_its_index() {
    let store = indexed_departments(&["dept", "name"]);

    // 20% of the graph — the bucket costs more than the scan it replaces.
    let broad = eq_plan("dept", "eng");
    let before = bag(&run(&broad, &store));
    let opt = optimize_indexed(broad, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "broad: rows changed");
    assert!(
        !has_index_seek(&opt),
        "a 20% equality must not seed: {opt:?}"
    );

    // One row — the index is the whole point.
    let selective = eq_plan("name", "n4096");
    let before = bag(&run(&selective, &store));
    let opt = optimize_indexed(selective, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "selective: rows changed");
    assert!(
        has_index_seek(&opt),
        "a unique-key equality should seed: {opt:?}"
    );
}

/// With NO index the decision does not arise, and the seed is still taken: an
/// `IndexSeek` with nothing behind it degrades to a typed column scan inside
/// `index_seek_ids`, which is the CHEAPEST of the shapes available here — 194.7us
/// against 291.7us for the `Filter(Scan)` that declining would leave (E75). Declining
/// would also give one predicate two plans depending on whether an index happens to
/// exist on a key it cannot use.
#[test]
fn an_unindexed_equality_still_seeds_as_a_scan_fallback() {
    let store = indexed_departments(&[]);
    let plan = eq_plan("dept", "eng");
    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "rows changed");
    assert!(
        has_index_seek(&opt),
        "no index to consult, so seed as before: {opt:?}"
    );
}

/// The same gate applies to the conjunct picker, which is where the two spellings of
/// one predicate can part company: `WHERE dept = 'eng'` and `WHERE dept = 'eng' AND
/// age > 1` must agree about whether the index is worth seeding.
#[test]
fn an_unselective_equality_conjunct_does_not_seed_either() {
    let store = indexed_departments(&["dept"]);
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::And(
        Box::new(cmp(CompareOp::Eq, prop(0, "dept"), Expr::Lit(s("eng")))),
        Box::new(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(1.0)))),
    ))
    .project(vec![("who".into(), prop(0, "name"))]);

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "rows changed");
    assert!(
        !has_index_seek(&opt),
        "the 20% conjunct must not seed: {opt:?}"
    );
    // And it must not fall through to seeding the UNINDEXED range instead, which is
    // the worse of the two (651.0us against 374.4us as a plain filter, E75).
    assert!(
        !has_range_seek(&opt),
        "no range index, so no range seed: {opt:?}"
    );
}

/// A conjunction of RANGES with no range index behind them seeds nothing. The picker
/// used to have an "any range" rung below its indexed ones, which made
/// `RangeSeek` fall back to a scan that BOXES every cell — measured 3873.0us against
/// 3456.9us for the `Filter(Scan)` it replaced (E76). The single-comparison arm had
/// been gated on `has_range_index` for exactly this reason; the two disagreed.
#[test]
fn an_unindexed_range_conjunction_seeds_nothing() {
    let store = indexed_departments(&[]);
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::And(
        Box::new(cmp(CompareOp::Ge, prop(0, "age"), Expr::Lit(n(28.0)))),
        Box::new(cmp(CompareOp::Le, prop(0, "age"), Expr::Lit(n(35.0)))),
    ))
    .project(vec![("who".into(), prop(0, "name"))]);

    let before = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(before, bag(&run(&opt, &store)), "rows changed");
    assert!(!has_range_seek(&opt), "no range index, no seed: {opt:?}");
    assert!(!has_index_seek(&opt), "and no equality to seed: {opt:?}");
}

/// Within a rung the picker takes the MOST SELECTIVE conjunct, not the first written.
/// Going by position made conjunct ORDER change the plan: `age >= 30 AND age < 40`
/// seeded the 70% bound while `age < 40 AND age >= 30` seeded the 40% one, two
/// spellings of one range measured 1.55x apart (`spelling_probe`, "range AND"). The
/// Gremlin seed layer has ranked by selectivity since
/// `the_more_selective_of_two_filters_seeds`; this path still went by position.
#[test]
fn the_most_selective_indexed_conjunct_seeds_whatever_the_order() {
    let mut store = indexed_departments(&[]);
    store.create_range_index("age");

    // Both bounds are indexed and both are selective enough to seed; `>= 99` takes 1%
    // of the graph against `>= 90`'s 10%, so it must win from either position.
    let seeded_bound = |lo: f64, hi: f64| -> f64 {
        let plan = Plan::Scan {
            label: Some("Person".into()),
        }
        .filter(Expr::And(
            Box::new(cmp(CompareOp::Ge, prop(0, "age"), Expr::Lit(n(lo)))),
            Box::new(cmp(CompareOp::Ge, prop(0, "age"), Expr::Lit(n(hi)))),
        ))
        .project(vec![("who".into(), prop(0, "name"))]);
        let before = bag(&run(&plan, &store));
        let opt = optimize_indexed(plan, &store);
        assert_eq!(before, bag(&run(&opt, &store)), "rows changed");

        fn bound(p: &Plan) -> Option<f64> {
            match p {
                Plan::RangeSeek {
                    value: crate::value::Value::Num(x),
                    ..
                } => Some(*x),
                Plan::Project { input, .. } | Plan::Filter { input, .. } => bound(input),
                _ => None,
            }
        }
        bound(&opt).unwrap_or_else(|| panic!("expected a RangeSeek: {opt:?}"))
    };

    assert_eq!(
        seeded_bound(90.0, 99.0),
        99.0,
        "selective bound written last"
    );
    assert_eq!(
        seeded_bound(99.0, 90.0),
        99.0,
        "selective bound written first"
    );
}

/// A pattern whose selective predicate sits on a MIDDLE node cannot be helped by
/// reversing — whichever end you start from, the predicate is still in the interior. It is
/// helped by SPLITTING: seed the middle, walk backwards to the start, then forwards to the
/// end. Measured 678.8us to 218.8us on 100k nodes x 5 edges (E81).
///
/// This is the third slot-permutation rewrite on this page, and the previous two each
/// shipped a crossed-slot bug that a `count(*)` fixture could not see. So every case here
/// projects ALL the pattern's slots and compares the optimized rows against the raw plan's
/// as a multiset — a crossing changes the pairing, not the count.
#[cfg(test)]
fn split_fixture() -> Store {
    let mut b = Builder::default();
    // Two inbound and two outbound neighbours of the pivot, all distinguishable, so a
    // left/right crossing produces different PAIRS rather than a different row count.
    let pivot = b.node(&["N"], &[("name", s("pivot")), ("age", n(99.0))]);
    let in0 = b.node(&["N"], &[("name", s("in0")), ("age", n(1.0))]);
    let in1 = b.node(&["N"], &[("name", s("in1")), ("age", n(2.0))]);
    let out0 = b.node(&["N"], &[("name", s("out0")), ("age", n(3.0))]);
    let out1 = b.node(&["N"], &[("name", s("out1")), ("age", n(4.0))]);
    // A decoy pivot with the same shape but a non-matching age, so the seek must filter.
    let decoy = b.node(&["N"], &[("name", s("decoy")), ("age", n(5.0))]);
    // Padding, and NOT decoration: orientation fires only when the pivot predicate's share
    // of the graph is under `ORIENT_MAX_FRACTION` (15.4%). One matching node out of six is
    // 16.7%, so the six-node version of this fixture declined every rewrite under test —
    // including the plain far-end reversal, which is how the gate was identified rather
    // than the split being blamed.
    for i in 0..40u32 {
        b.node(&["N"], &[("name", s(&format!("pad{i}"))), ("age", n(0.0))]);
    }
    b.edge(in0, pivot, "R");
    b.edge(in1, pivot, "R");
    b.edge(pivot, out0, "R");
    b.edge(pivot, out1, "R");
    b.edge(in0, decoy, "R");
    b.edge(decoy, out0, "R");
    let mut store = b.build();
    store.create_range_index("age");
    store
}

/// `(a)-[:R]->(b)-[:R]->(c)` with the predicate on `b`, projecting all three.
#[cfg(test)]
fn split_plan() -> Plan {
    Plan::Scan {
        label: Some("N".into()),
    }
    .expand(0, Dir::Out, &["R".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(98.0))))
    .expand(1, Dir::Out, &["R".to_string()])
    // `(c:N)` in the surface syntax. Not incidental: `orient_scan` reaches a pattern
    // through a residual Filter, so a chain with NOTHING above its last hop is rooted at an
    // `Expand` and is not considered at all. See the note at `split_candidates`.
    .filter(Expr::IsLabeled {
        slot: 2,
        labels: vec!["N".into()],
    })
    .project(vec![
        ("a".into(), prop(0, "name")),
        ("b".into(), prop(1, "name")),
        ("c".into(), prop(2, "name")),
    ])
}

#[test]
fn a_middle_predicate_re_seeds_the_pattern_at_the_middle() {
    let store = split_fixture();
    let plan = split_plan();

    // The answer first, independent of any plan: in0/in1 -> pivot -> out0/out1.
    let raw = bag(&run(&plan, &store));
    assert_eq!(raw.len(), 4, "two inbound x two outbound: {raw:?}");

    let opt = optimize_indexed(plan, &store);
    assert_eq!(
        raw,
        bag(&run(&opt, &store)),
        "re-seeding at the middle changed the rows"
    );
    assert!(
        has_range_seek(&opt),
        "the middle predicate should have become the seed: {opt:?}"
    );
    // And the pairing specifically: `a` must be an inbound name and `c` an outbound one.
    for row in &run(&opt, &store).rows {
        let cell = |i: usize| format!("{:?}", row[i]);
        assert!(cell(0).contains("in"), "slot a held {}", cell(0));
        assert_eq!(cell(1), "Str(\"pivot\")", "slot b");
        assert!(cell(2).contains("out"), "slot c held {}", cell(2));
    }
}

/// The split must not disturb the case orientation already handles: a predicate on the FAR
/// end still reverses the whole chain and keeps it LINEAR, because a linear chain is what
/// the count and degree fast paths recognize. `split_candidates` returns the far end first
/// for exactly this reason.
#[test]
fn a_far_predicate_still_reverses_rather_than_splitting() {
    let store = split_fixture();
    let plan = Plan::Scan {
        label: Some("N".into()),
    }
    .expand(0, Dir::Out, &["R".to_string()])
    .expand(1, Dir::Out, &["R".to_string()])
    .filter(cmp(CompareOp::Gt, prop(2, "age"), Expr::Lit(n(98.0))))
    .project(vec![
        ("a".into(), prop(0, "name")),
        ("c".into(), prop(2, "name")),
    ]);
    let raw = bag(&run(&plan, &store));
    let opt = optimize_indexed(plan, &store);
    assert_eq!(raw, bag(&run(&opt, &store)), "rows changed");
    assert!(has_range_seek(&opt), "the far predicate seeds: {opt:?}");

    // Linear means every Expand reads the slot the one below it appended. A split would
    // give the seed two branches, so some `from` would repeat.
    fn froms(p: &Plan, out: &mut Vec<usize>) {
        match p {
            Plan::Expand { input, from, .. } => {
                froms(input, out);
                out.push(*from);
            }
            Plan::Project { input, .. } | Plan::Filter { input, .. } => froms(input, out),
            _ => {}
        }
    }
    let mut got = Vec::new();
    froms(&opt, &mut got);
    assert_eq!(
        got,
        vec![0, 1],
        "the reversed chain should stay linear: {opt:?}"
    );
}

/// A split at a middle slot of a THREE-hop chain: the seed has one hop to its left and two
/// to its right, so the right branch has to keep walking from the slot it just appended
/// rather than from the seed. Getting that wrong crosses `c` and `d`.
#[test]
fn a_split_walks_both_branches_of_a_three_hop_chain() {
    let mut b = Builder::default();
    let start = b.node(&["N"], &[("name", s("start")), ("age", n(1.0))]);
    let pivot = b.node(&["N"], &[("name", s("pivot")), ("age", n(99.0))]);
    let mid = b.node(&["N"], &[("name", s("mid")), ("age", n(2.0))]);
    let end = b.node(&["N"], &[("name", s("end")), ("age", n(3.0))]);
    // Same padding, same reason: one match in four nodes is 25% and would decline.
    for i in 0..40u32 {
        b.node(&["N"], &[("name", s(&format!("pad{i}"))), ("age", n(0.0))]);
    }
    b.edge(start, pivot, "R");
    b.edge(pivot, mid, "R");
    b.edge(mid, end, "R");
    let mut store = b.build();
    store.create_range_index("age");

    let plan = Plan::Scan {
        label: Some("N".into()),
    }
    .expand(0, Dir::Out, &["R".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(98.0))))
    .expand(1, Dir::Out, &["R".to_string()])
    .expand(2, Dir::Out, &["R".to_string()])
    .filter(Expr::IsLabeled {
        slot: 3,
        labels: vec!["N".into()],
    })
    .project(vec![
        ("a".into(), prop(0, "name")),
        ("b".into(), prop(1, "name")),
        ("c".into(), prop(2, "name")),
        ("d".into(), prop(3, "name")),
    ]);

    let raw = bag(&run(&plan, &store));
    assert_eq!(raw.len(), 1, "exactly one path: {raw:?}");
    let opt = optimize_indexed(plan, &store);
    assert_eq!(raw, bag(&run(&opt, &store)), "rows changed");
    assert!(has_range_seek(&opt), "should re-seed: {opt:?}");
    // Named explicitly, because a crossing of the two right-hand slots keeps the row COUNT.
    let row = &run(&opt, &store).rows[0];
    let cells: Vec<String> = row.iter().map(|v| format!("{v:?}")).collect();
    assert_eq!(
        cells,
        vec![
            "Str(\"start\")".to_string(),
            "Str(\"pivot\")".to_string(),
            "Str(\"mid\")".to_string(),
            "Str(\"end\")".to_string()
        ],
        "slots crossed"
    );
}

/// A pattern with NOTHING above its last hop is rooted at an `Expand`, not a `Filter` —
/// which is what `MATCH (a:N)-[:R]->(b:N)-[:R]->(c)` lowers to, the far node carrying no
/// label. Until `orient_scan` grew an arm for that shape it was never considered at all:
/// 648.8us against the 150.4us it gets now, a 4.31x (E81). It ends up FASTER than the
/// labelled spelling, because there is no residual label check above the hop.
#[test]
fn an_expand_rooted_pattern_re_seeds_at_its_middle() {
    let store = split_fixture();
    // No filter above the last hop, so the plan's root below Project is an Expand.
    let plan = Plan::Scan {
        label: Some("N".into()),
    }
    .expand(0, Dir::Out, &["R".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(98.0))))
    .expand(1, Dir::Out, &["R".to_string()])
    .project(vec![
        ("a".into(), prop(0, "name")),
        ("b".into(), prop(1, "name")),
        ("c".into(), prop(2, "name")),
    ]);

    let raw = bag(&run(&plan, &store));
    assert_eq!(raw.len(), 4, "two inbound x two outbound: {raw:?}");
    let opt = optimize_indexed(plan, &store);
    assert_eq!(raw, bag(&run(&opt, &store)), "rows changed");
    assert!(has_range_seek(&opt), "should re-seed: {opt:?}");
    for row in &run(&opt, &store).rows {
        let cell = |i: usize| format!("{:?}", row[i]);
        assert!(cell(0).contains("in"), "slot a held {}", cell(0));
        assert_eq!(cell(1), "Str(\"pivot\")", "slot b");
        assert!(cell(2).contains("out"), "slot c held {}", cell(2));
    }
}

/// The same shape with the pivot one in from the START of a THREE-hop chain: one hop to
/// its left and TWO to its right, so the right branch has to keep walking from the slot it
/// just appended. Getting that wrong crosses the two right-hand slots while keeping the row
/// count, which is why the names are asserted individually.
#[test]
fn an_expand_rooted_split_walks_two_hops_to_its_right() {
    let mut b = Builder::default();
    let start = b.node(&["N"], &[("name", s("start")), ("age", n(1.0))]);
    let pivot = b.node(&["N"], &[("name", s("pivot")), ("age", n(99.0))]);
    let mid = b.node(&["N"], &[("name", s("mid")), ("age", n(2.0))]);
    let end = b.node(&["N"], &[("name", s("end")), ("age", n(3.0))]);
    for i in 0..40u32 {
        b.node(&["N"], &[("name", s(&format!("pad{i}"))), ("age", n(0.0))]);
    }
    b.edge(start, pivot, "R");
    b.edge(pivot, mid, "R");
    b.edge(mid, end, "R");
    let mut store = b.build();
    store.create_range_index("age");

    let plan = Plan::Scan {
        label: Some("N".into()),
    }
    .expand(0, Dir::Out, &["R".to_string()])
    .filter(cmp(CompareOp::Gt, prop(1, "age"), Expr::Lit(n(98.0))))
    .expand(1, Dir::Out, &["R".to_string()])
    .expand(2, Dir::Out, &["R".to_string()])
    .project(vec![
        ("a".into(), prop(0, "name")),
        ("b".into(), prop(1, "name")),
        ("c".into(), prop(2, "name")),
        ("d".into(), prop(3, "name")),
    ]);

    let raw = bag(&run(&plan, &store));
    assert_eq!(raw.len(), 1, "exactly one path: {raw:?}");
    let opt = optimize_indexed(plan, &store);
    assert_eq!(raw, bag(&run(&opt, &store)), "rows changed");
    assert!(has_range_seek(&opt), "should re-seed: {opt:?}");
    let cells: Vec<String> = run(&opt, &store).rows[0]
        .iter()
        .map(|v| format!("{v:?}"))
        .collect();
    assert_eq!(
        cells,
        vec![
            "Str(\"start\")".to_string(),
            "Str(\"pivot\")".to_string(),
            "Str(\"mid\")".to_string(),
            "Str(\"end\")".to_string()
        ],
        "slots crossed"
    );
}

// ───────────────────────────────────────────────── multi-value index seeding ───

/// `social()` with a HASH index on `name`, which is what a multi-value seed requires: unlike the
/// single-value rule it declines without one, because N arms with no index are N column scans.
fn social_hashed() -> Store {
    let mut store = social();
    store.create_index("name");
    store
}

/// The arms of a `UNION ALL` tree, left to right, or `None` if `p` is not one.
fn union_arms(p: &Plan) -> Vec<&Plan> {
    let mut out = Vec::new();

    fn walk<'a>(p: &'a Plan, out: &mut Vec<&'a Plan>) {
        match p {
            Plan::Union {
                left,
                right,
                all: true,
                op: crate::ir::CombineOp::Union,
            } => {
                walk(left, out);
                walk(right, out);
            }
            other => out.push(other),
        }
    }

    walk(p, &mut out);
    out
}

/// The `(key, value)` each arm seeks, panicking if an arm is not an `IndexSeek` on `label`.
fn seek_targets(p: &Plan, label: &str) -> Vec<(String, Value)> {
    union_arms(p)
        .into_iter()
        .map(|arm| {
            let Plan::IndexSeek {
                label: l,
                key,
                value,
            } = arm
            else {
                panic!("expected every arm to be an IndexSeek, got {arm:?}")
            };
            assert_eq!(l.as_deref(), Some(label), "every arm keeps the label");
            (key.clone(), value.clone())
        })
        .collect()
}

fn in_list(key: &str, vals: &[&str]) -> Expr {
    Expr::In {
        needle: Box::new(prop(0, key)),
        haystack: Box::new(Expr::Lit(Value::List(
            vals.iter().map(|v| s(v)).collect::<Vec<_>>(),
        ))),
    }
}

/// `Filter(name IN [..])` over `Scan(label)` seeds ONE `IndexSeek` per value, concatenated with
/// `UNION ALL` — and the rows are preserved, which is the invariant that matters.
///
/// Neither this spelling nor the OR-chain below seeded at all before: `seek_target` matches a
/// single `Compare { op: Eq }`, so an `IN` of any length scanned the whole label. Measured on
/// 200,000 vertices with a hash index: 5.24ms -> 0.07ms for 33 items (75x).
#[test]
fn in_list_over_a_scan_seeds_one_index_seek_per_value() {
    let store = social_hashed();
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(in_list("name", &["alice", "bob"]))
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };
    let targets = seek_targets(input, "Person");

    assert_eq!(targets.len(), 2, "one arm per value: {targets:?}");
    assert!(targets.iter().all(|(k, _)| k == "name"));
    assert_eq!(
        bag(&run(&opt, &store)),
        vec!["Str(\"alice\");", "Str(\"bob\");"]
    );
}

/// The `=`-OR-chain spelling of the same question lands the SAME plan shape. `normalize_pred`
/// rewrites `x IN [literals]` to an OR-chain at 32 items or fewer and leaves `Expr::In` above
/// that, so handling one spelling and not the other would make 32-vs-33 a PLAN boundary — which
/// is the bug class this engine is named after. Measured: both 65-75x, and within 0.95x of each
/// other afterwards.
#[test]
fn an_or_chain_of_equalities_on_one_key_seeds_the_same_way() {
    let store = social_hashed();
    let or_pred = Expr::Or(
        Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice")))),
        Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("bob")))),
    );
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(or_pred)
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert_eq!(seek_targets(input, "Person").len(), 2);
    assert_eq!(
        bag(&run(&opt, &store)),
        vec!["Str(\"alice\");", "Str(\"bob\");"]
    );
}

/// A REPEATED value becomes ONE arm. The arms concatenate without a dedup pass (`all: true`), so
/// a duplicate value would emit its vertex twice — a wrong answer, not a slower one.
#[test]
fn a_repeated_value_seeds_one_arm_and_does_not_double_a_row() {
    let store = social_hashed();
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(in_list("name", &["alice", "alice", "bob", "alice"]))
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert_eq!(
        seek_targets(input, "Person").len(),
        2,
        "three `alice`s are one arm"
    );
    assert_eq!(
        bag(&run(&opt, &store)),
        vec!["Str(\"alice\");", "Str(\"bob\");"],
        "alice appears ONCE"
    );
}

/// A NULL in the list is DROPPED rather than declining the rewrite: `name = null` is UNKNOWN and a
/// `Filter` keeps only TRUE, so a null arm contributes no rows either way.
#[test]
fn a_null_in_the_list_is_dropped_not_declined() {
    let store = social_hashed();
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::In {
        needle: Box::new(prop(0, "name")),
        haystack: Box::new(Expr::Lit(Value::List(vec![
            s("alice"),
            Value::Null,
            s("bob"),
        ]))),
    })
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert_eq!(
        seek_targets(input, "Person").len(),
        2,
        "the null is not an arm"
    );
    assert_eq!(
        bag(&run(&opt, &store)),
        vec!["Str(\"alice\");", "Str(\"bob\");"]
    );
}

/// WITHOUT a hash index the rewrite DECLINES, and that is the one place this rule differs from the
/// single-value seed — which seeds anyway because the seek degrades to a typed column scan that
/// beats `Filter(Scan)`. That argument does not survive multiplication: N arms with no index are N
/// column scans.
#[test]
fn no_hash_index_declines_the_multi_seek() {
    let store = social(); // no index
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(in_list("name", &["alice", "bob"]))
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);
    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert!(
        !matches!(input.as_ref(), Plan::Union { .. }),
        "must stay a Filter(Scan), got {input:?}"
    );
}

/// A RANGE index admits the multi-value seed on the same terms as a hash one, because a point
/// probe is a degenerate range and item 402 taught the executor to serve it. Without this the
/// rung's `has_range_index` arm is a PERF decision no correctness test can see: every mutant of
/// the gate returns the right rows, just by scanning (the same category as item 307's R8). This
/// asserts the PLAN, which is the only thing that can tell the two apart.
#[test]
fn a_range_index_admits_the_multi_seek() {
    let mut store = social();
    store.create_range_index("name");
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(in_list("name", &["alice", "bob"]))
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);
    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };
    let arms = union_arms(input);

    assert_eq!(arms.len(), 2, "expected one seek per value, got {input:?}");
    assert!(
        arms.iter()
            .all(|a| matches!(a, Plan::IndexSeek { key, .. } if key == "name")),
        "every arm must be an IndexSeek on `name`, got {arms:?}"
    );
}

/// The gate is only half the rung: above `SEEK_FLOOR_NODES` (4,096) it also PRICES each arm
/// through `seed_fraction` -> `index_bucket_len`, which answered `None` for a range-only key and
/// so declined everything the gate had just admitted. The test above cannot see that — its
/// fixture is far below the floor, so the pricing loop never runs, and removing the range
/// fallback SURVIVED it. This one is over the floor, where pricing decides.
#[test]
fn a_range_index_admits_the_multi_seek_above_the_pricing_floor() {
    let mut store = Store::default();
    // Over the 4,096-node floor, and selective: two arms of one node each is far inside
    // `SEEK_MAX_FRACTION`, so a correctly priced rung must admit them.
    for i in 0..5_000u32 {
        store.add_node(
            &["Person"],
            &[("uid", crate::value::Value::Num(f64::from(i)))],
        );
    }
    store.create_range_index("uid");

    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::Or(
        Box::new(cmp(CompareOp::Eq, prop(0, "uid"), Expr::Lit(n(77.0)))),
        Box::new(cmp(CompareOp::Eq, prop(0, "uid"), Expr::Lit(n(1234.0)))),
    ))
    .project(vec![("uid".into(), prop(0, "uid"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);
    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert_eq!(
        union_arms(input).len(),
        2,
        "expected one seek per value above the pricing floor, got {input:?}"
    );
}

/// The seek-vs-scan ceiling is ENCODING-AWARE: a dictionary-encoded column is scanned as a `u32`
/// code compare, so its break-even selectivity is ~3% where a raw-f64 column's is ~15% (item
/// 407's two curves). At 8% a dict column's seek LOSES 2.15x, so it must decline — and this is a
/// PERF decision, so only the PLAN can tell a correct router from a wrong one.
#[test]
fn a_dict_column_declines_a_range_seek_the_scan_would_win() {
    let mut store = Store::default();
    // 100 distinct values over 5,000 nodes: over the pricing floor, and low-cardinality enough
    // to dict-encode. `add_node` builds a plain `Str`, so the encode is explicit — the bulk
    // loaders call it for themselves.
    for i in 0..5_000u32 {
        store.add_node(
            &["Person"],
            &[(
                "city",
                crate::value::Value::Str(format!("c{:03}", i % 100).as_str().into()),
            )],
        );
    }
    store.dict_encode_columns();
    store.create_range_index("city");
    assert!(store.scan_is_cheap("city"), "fixture must be dict-encoded");

    // `>= c000 AND < c008` is 8% of the store — inside `SEEK_MAX_FRACTION` and outside the
    // dict ceiling.
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::And(
        Box::new(cmp(CompareOp::Ge, prop(0, "city"), Expr::Lit(s("c000")))),
        Box::new(cmp(CompareOp::Lt, prop(0, "city"), Expr::Lit(s("c008")))),
    ))
    .project(vec![("city".into(), prop(0, "city"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);
    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert!(
        !format!("{input:?}").contains("Seek"),
        "a dict column at 8% must stay a scan, got {input:?}"
    );
}

/// The CONTROL for the rule above, and the half item 407 deliberately did not move: the SAME
/// selectivity on a raw-f64 column must STILL seed, because its scan costs ~2.7x more per row
/// and the seek wins there until ~15%. A global retune would have broken exactly this.
#[test]
fn a_numeric_column_still_seeds_at_the_same_selectivity() {
    let mut store = Store::default();
    for i in 0..5_000u32 {
        store.add_node(
            &["Person"],
            &[("n", crate::value::Value::Num(f64::from(i % 100)))],
        );
    }
    store.create_range_index("n");
    assert!(
        !store.scan_is_cheap("n"),
        "a numeric column is not a cheap scan"
    );

    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(Expr::And(
        Box::new(cmp(CompareOp::Ge, prop(0, "n"), Expr::Lit(n(0.0)))),
        Box::new(cmp(CompareOp::Lt, prop(0, "n"), Expr::Lit(n(8.0)))),
    ))
    .project(vec![("n".into(), prop(0, "n"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);
    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };

    assert!(
        format!("{input:?}").contains("Seek"),
        "a numeric column at 8% must still seed, got {input:?}"
    );
}

/// An OR-chain whose disjuncts read DIFFERENT keys is not one multi-value seek, and declines. A
/// single value still cannot reach this rule either — that is the existing single-`IndexSeek`
/// path, which must keep its own shape.
#[test]
fn a_mixed_key_or_chain_and_a_single_value_both_decline_the_multi_seek() {
    let store = social_hashed();
    let mixed = Expr::Or(
        Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice")))),
        Box::new(cmp(CompareOp::Eq, prop(0, "age"), Expr::Lit(n(25.0)))),
    );
    let plan_of = |pred| {
        Plan::Scan {
            label: Some("Person".into()),
        }
        .filter(pred)
        .project(vec![("name".into(), prop(0, "name"))])
    };

    let opt = assert_rows_preserved_indexed(&plan_of(mixed), &store);
    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };
    assert!(
        !matches!(input.as_ref(), Plan::Union { .. }),
        "a mixed-key OR is not a multi-seek, got {input:?}"
    );

    // One value: the ordinary single `IndexSeek`, NOT a one-armed Union. NOTE it declines for a
    // reason this test does not pin — `normalize_pred` turns a one-element `IN` into a plain
    // `Compare { op: Eq }` and the single-seek branch takes it before `multi_seek` is consulted,
    // so `multi_seek`'s own `< 2` guard is unreachable (mutating it out survives the suite). The
    // assertion is still worth having: it is the OUTCOME that matters, whichever rule delivers it.
    let one = assert_rows_preserved_indexed(&plan_of(in_list("name", &["alice"])), &store);
    let Plan::Project { input, .. } = &one else {
        panic!("expected Project, got {one:?}")
    };
    assert!(
        !matches!(input.as_ref(), Plan::Union { .. }),
        "a single value must not build a Union, got {input:?}"
    );
}

/// A multi-value conjunct seeds too — `Filter(k IN [..] AND other)` over a `Scan` becomes the
/// union of seeks with the OTHER conjunct kept as a residual filter above it.
///
/// Item 261 only rewrote a WHOLE predicate, so one extra conjunct lost the seed entirely:
/// `WHERE k IN [33 items] AND other > 5` with only `k` indexed measured 5.64ms against 0.08ms for
/// the same `IN` alone — a 69x cost for the extra conjunct. Now 0.10ms.
#[test]
fn an_in_list_conjunct_seeds_a_union_and_keeps_the_residual() {
    let store = social_hashed();
    let pred = Expr::And(
        Box::new(in_list("name", &["alice", "bob"])),
        Box::new(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(20.0)))),
    );
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(pred)
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };
    // The residual must survive as a Filter ABOVE the union — dropping it would widen the answer.
    let Plan::Filter {
        input: seeks,
        pred: residual,
    } = input.as_ref()
    else {
        panic!("expected the residual Filter over the seeks, got {input:?}")
    };

    assert!(
        matches!(
            residual,
            Expr::Compare {
                op: CompareOp::Gt,
                ..
            }
        ),
        "the residual is the other conjunct, got {residual:?}"
    );
    assert_eq!(seek_targets(seeks, "Person").len(), 2);
    // alice is 30 and bob 25, so both pass `age > 20`.
    assert_eq!(
        bag(&run(&opt, &store)),
        vec!["Str(\"alice\");", "Str(\"bob\");"]
    );
}

/// The `=`-OR-chain spelling of the same conjunction lands the same plan. Measured 0.93ms -> 0.01ms.
#[test]
fn an_or_chain_conjunct_seeds_a_union_too() {
    let store = social_hashed();
    let pred = Expr::And(
        Box::new(Expr::Or(
            Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice")))),
            Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("bob")))),
        )),
        Box::new(cmp(CompareOp::Gt, prop(0, "age"), Expr::Lit(n(26.0)))),
    );
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(pred)
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };
    let Plan::Filter { input: seeks, .. } = input.as_ref() else {
        panic!("expected the residual Filter over the seeks, got {input:?}")
    };

    assert_eq!(seek_targets(seeks, "Person").len(), 2);
    // Only alice (30) passes `age > 26`; bob is 25 — so the residual is doing its job.
    assert_eq!(bag(&run(&opt, &store)), vec!["Str(\"alice\");"]);
}

/// An INDEXED SINGLE equality still outranks a multi-value conjunct, which is why the new rung
/// sits below it: one selective seek beats a union of them, and keeping that order leaves every
/// plan that already seeded untouched.
#[test]
fn an_indexed_single_equality_still_outranks_a_multi_value_conjunct() {
    let store = social_hashed();
    let pred = Expr::And(
        Box::new(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice")))),
        Box::new(in_list("name", &["alice", "bob"])),
    );
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .filter(pred)
    .project(vec![("name".into(), prop(0, "name"))]);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    let Plan::Project { input, .. } = &opt else {
        panic!("expected Project, got {opt:?}")
    };
    let Plan::Filter { input: seek, .. } = input.as_ref() else {
        panic!("expected a residual Filter, got {input:?}")
    };

    assert!(
        matches!(seek.as_ref(), Plan::IndexSeek { .. }),
        "the single equality must win the pick, got {seek:?}"
    );
    assert_eq!(bag(&run(&opt, &store)), vec!["Str(\"alice\");"]);
}

/// A two-label store for join pushdown: a TINY left side and a bigger right side, plus a
/// label that exists nowhere so a test can make the LEFT input empty on purpose.
fn two_sided() -> Store {
    let mut b = Builder::default();
    b.node(&["Tiny"], &[("k", n(1.0))]);
    b.node(&["Tiny"], &[("k", n(2.0))]);
    b.node(&["User"], &[("k", n(10.0)), ("name", s("u10"))]);
    b.node(&["User"], &[("k", n(20.0)), ("name", s("u20"))]);
    b.node(&["User"], &[("k", n(30.0)), ("name", s("u30"))]);
    b.build()
}

fn cross(left: &str, right: &str) -> Plan {
    Plan::Join {
        left: Box::new(Plan::Scan {
            label: Some(left.to_string()),
        }),
        right: Box::new(Plan::Scan {
            label: Some(right.to_string()),
        }),
        on: vec![],
    }
}

/// Is `plan` a Join whose RIGHT input is a Filter? (i.e. the predicate was pushed right.)
fn right_is_filtered(plan: &Plan) -> bool {
    fn walk(p: &Plan) -> bool {
        match p {
            Plan::Join { right, .. } => matches!(right.as_ref(), Plan::Filter { .. }),
            Plan::Filter { input, .. } | Plan::Project { input, .. } => walk(input),
            Plan::OrderPage { input, .. } => walk(input),
            _ => false,
        }
    }
    walk(plan)
}

/// Does a Filter still sit ABOVE the join anywhere?
fn filter_above_join(plan: &Plan) -> bool {
    match plan {
        Plan::Filter { input, .. } => {
            matches!(input.as_ref(), Plan::Join { .. }) || filter_above_join(input)
        }
        Plan::Project { input, .. } | Plan::OrderPage { input, .. } => filter_above_join(input),
        _ => false,
    }
}

/// A predicate reading only the join's RIGHT slots is pushed into the right input, with its
/// slot index REMAPPED into that input's own space (slot 2 here → slot 0, the left being
/// two slots wide is what makes the remap observable rather than an identity).
#[test]
fn a_right_only_predicate_pushes_into_the_right_input() {
    let store = two_sided();
    // left = Tiny × Tiny (width 2), right = User (slot 2).
    let plan = Plan::Join {
        left: Box::new(cross("Tiny", "Tiny")),
        right: Box::new(Plan::Scan {
            label: Some("User".to_string()),
        }),
        on: vec![],
    };
    let plan = Plan::Filter {
        input: Box::new(plan),
        pred: cmp(CompareOp::Gt, prop(2, "k"), Expr::Lit(n(15.0))),
    };

    let opt = assert_rows_preserved_indexed(&plan, &store);

    assert!(
        right_is_filtered(&opt),
        "the right-only predicate should have pushed into the right input, got {opt:?}"
    );
    assert!(
        !filter_above_join(&opt),
        "nothing should be left filtering above the join, got {opt:?}"
    );
    // The remap: slot 2 in the joined space is slot 0 in the right input's own space.
    fn pushed_pred(p: &Plan) -> Option<&Expr> {
        match p {
            Plan::Join { right, .. } => match right.as_ref() {
                Plan::Filter { pred, .. } => Some(pred),
                _ => None,
            },
            Plan::Project { input, .. } | Plan::OrderPage { input, .. } => pushed_pred(input),
            _ => None,
        }
    }
    let pred = pushed_pred(&opt).expect("a pushed predicate");
    assert_eq!(
        max_slot(pred),
        Some(0),
        "the pushed predicate must read the right input's OWN slot 0, got {pred:?}"
    );
}

/// A LEFT-only predicate keeps going left, which is what already worked — so the new arm
/// must not steal it (the left arm is tried first and `right_pushable` requires every slot
/// to be at or above the boundary).
#[test]
fn a_left_only_predicate_still_pushes_left() {
    let store = two_sided();
    let plan = Plan::Filter {
        input: Box::new(cross("Tiny", "User")),
        pred: cmp(CompareOp::Gt, prop(0, "k"), Expr::Lit(n(1.0))),
    };

    let opt = assert_rows_preserved_indexed(&plan, &store);

    assert!(
        !right_is_filtered(&opt),
        "a left-only predicate must not land on the RIGHT input, got {opt:?}"
    );
}

/// A predicate reading BOTH sides cannot be pushed either way — it must stay above the join.
#[test]
fn a_predicate_reading_both_sides_is_not_pushed() {
    let store = two_sided();
    let plan = Plan::Filter {
        input: Box::new(cross("Tiny", "User")),
        pred: cmp(CompareOp::Lt, prop(0, "k"), prop(1, "k")),
    };

    let opt = assert_rows_preserved_indexed(&plan, &store);

    assert!(
        !right_is_filtered(&opt),
        "a two-sided predicate must not push right, got {opt:?}"
    );
    assert!(
        filter_above_join(&opt),
        "a two-sided predicate must stay above the join, got {opt:?}"
    );
}

/// THE SOUNDNESS CASE, and the only one that distinguishes a correct guard from an unsound
/// one. A RAISING predicate above a join is evaluated on JOINED rows only — so with an
/// EMPTY left input it never runs, and the query is an empty result rather than a fault.
/// Pushed into the right input it would run on every right row and raise. `right_pushable`
/// refuses a raising predicate for exactly this reason; without that check this test faults.
#[test]
fn a_raising_right_predicate_is_not_pushed_past_an_empty_left() {
    let store = two_sided();
    // `Ghost` matches nothing, so the join yields no rows at all.
    let plan = Plan::Filter {
        input: Box::new(cross("Ghost", "User")),
        pred: cmp(
            CompareOp::Gt,
            Expr::Arith {
                op: crate::ir::ArithOp::Div,
                left: Box::new(prop(1, "k")),
                right: Box::new(Expr::Lit(n(0.0))),
            },
            Expr::Lit(n(1.0)),
        ),
    };

    let opt = optimize_indexed(plan.clone(), &store);

    assert!(
        !right_is_filtered(&opt),
        "a RAISING predicate must not be pushed into the right input, got {opt:?}"
    );
    // And the answer is the empty result, not a division fault — in both forms.
    assert_eq!(bag(&run(&plan, &store)), Vec::<String>::new());
    assert_eq!(bag(&run(&opt, &store)), Vec::<String>::new());
}

/// A real join condition (`on` non-empty) is still an INNER join, so a right-only predicate
/// pushes there too — filtering right rows before the match admits exactly the rows
/// filtering after it would.
///
/// Both sides scan `User` so the identity join is actually SATISFIABLE (two disjoint labels
/// would join to nothing and the test would pass on an empty result either way). `on` pairs
/// are `(left slot, right slot IN THE RIGHT'S OWN SPACE)`, which is also the convention the
/// remap relies on: "right slot `j` becomes output slot `left.len() + j`".
#[test]
fn the_push_applies_to_a_join_with_an_on_condition() {
    let store = two_sided();
    let plan = Plan::Filter {
        input: Box::new(Plan::Join {
            left: Box::new(Plan::Scan {
                label: Some("User".to_string()),
            }),
            right: Box::new(Plan::Scan {
                label: Some("User".to_string()),
            }),
            on: vec![(0, 0)],
        }),
        pred: cmp(CompareOp::Gt, prop(1, "k"), Expr::Lit(n(15.0))),
    };

    // Each user joins to itself, then k > 15 keeps u20 and u30 — a non-empty answer, so
    // `assert_rows_preserved_indexed` is comparing something.
    assert_eq!(bag(&run(&plan, &store)).len(), 2);

    let opt = assert_rows_preserved_indexed(&plan, &store);

    assert!(
        right_is_filtered(&opt),
        "an ON condition does not stop the push, got {opt:?}"
    );
}

/// Pushing the predicate off the join makes the two patterns INDEPENDENT again, which is
/// what lets the product-of-counts shortcut fire — the 67x this rewrite actually bought
/// (the LIMIT case it was written for was NOT fixed by it). A plan-shape assertion, since
/// the shortcut itself is priced elsewhere.
#[test]
fn the_pushed_plan_leaves_the_join_unfiltered_so_counts_stay_independent() {
    let store = two_sided();
    let plan = Plan::Filter {
        input: Box::new(cross("Tiny", "User")),
        pred: cmp(CompareOp::Gt, prop(1, "k"), Expr::Lit(n(15.0))),
    };

    let opt = assert_rows_preserved_indexed(&plan, &store);

    match &opt {
        Plan::Join { left, right, .. } => {
            assert!(
                matches!(left.as_ref(), Plan::Scan { .. }),
                "the left input must stay a bare scan, got {left:?}"
            );
            assert!(
                matches!(right.as_ref(), Plan::Filter { .. }),
                "the right input must carry the filter, got {right:?}"
            );
        }
        other => panic!("expected a bare Join at the top, got {other:?}"),
    }
}

/// Item 489: three spellings of ONE multi-predicate filter optimize to the SAME plan, and that
/// plan seeds the SELECTIVE key.
///
/// `spelling_probe` measured them 4.73x apart — `(n:Person {dept: 'eng', age: 30})` and
/// `WHERE n.dept = 'eng' AND n.age = 30` at 0.097 ms against `WHERE n.age = 30 AND n.dept =
/// 'eng'` at 0.020 — for two independent reasons, and this test pins both:
///
///   - an equality on a RANGE-indexed key was not an indexed candidate, so only the unindexed
///     fallback rung could seed, and that rung takes the conjunct written FIRST;
///   - inline properties lowered to a CHAIN of one-comparison filters, which
///     `seed_from_conjuncts` never sees as a conjunction at all.
///
/// The probe is a probe — it prints and flags, it does not fail CI — so the claim it checked
/// lives here as well.
#[test]
fn three_spellings_of_a_multi_predicate_filter_share_one_plan() {
    let mut b = Builder::default();

    // 100 ages against 5 depts, so the selective conjunct is unambiguous: `age = 30` selects 1%
    // and `dept = 'eng'` selects 20%. A fixture where both were equally selective could not
    // tell a selectivity ranking from a positional one.
    for i in 0..500 {
        b.node(
            &["Person"],
            &[
                ("age", Value::Num((i % 100) as f64)),
                // `i / 100`, not `i % 5`: with `age = i % 100` and 5 depts, `i % 5` makes the
                // two properties CORRELATED — every age-30 node lands in `eng` — so the
                // conjunction would select 5 rows where it should select 1, and the fixture
                // could not show the second predicate narrowing anything.
                (
                    "dept",
                    s(["eng", "ops", "sales", "hr", "legal"][(i / 100) % 5]),
                ),
            ],
        );
    }

    let mut store = b.build();

    store.create_range_index("age");

    let parsed = |q: &str| -> Plan { optimize_indexed(crate::gql::parse(q).unwrap(), &store) };
    let inline = parsed("MATCH (n:Person {dept: 'eng', age: 30}) RETURN count(*) AS c");
    let dept_first =
        parsed("MATCH (n:Person) WHERE n.dept = 'eng' AND n.age = 30 RETURN count(*) AS c");
    let age_first =
        parsed("MATCH (n:Person) WHERE n.age = 30 AND n.dept = 'eng' RETURN count(*) AS c");

    // Same PLAN, which is the property that makes the costs equal by construction rather than
    // by measurement (the repo's own argument for why two spellings cannot differ).
    assert_eq!(format!("{dept_first:?}"), format!("{age_first:?}"));
    assert_eq!(format!("{inline:?}"), format!("{age_first:?}"));

    // And the plan seeds `age`, the selective one — not `dept`, which is written first in two
    // of the three spellings.
    let rendered = format!("{age_first:?}");

    // An `IndexSeek` — the seed is a point probe, which a RANGE index answers through
    // `range_lookup`'s `Eq` arm (item 402). The residual `dept` comparison stays as a `Filter`
    // above it, which is what makes this the selective order and not just a different one.
    assert!(
        rendered.contains("IndexSeek { label: Some(\"Person\"), key: \"age\", value: Num(30.0) }"),
        "expected a point seek on age, got {rendered}"
    );
    assert!(
        rendered.contains("key: \"dept\""),
        "expected dept to remain a residual filter: {rendered}"
    );

    // All three answer the same thing, and it is the right thing: ages 0..99 over 500 nodes puts
    // 5 people at age 30, of whom `i % 5` makes exactly one an `eng`.
    let rows_of = |p: &Plan| bag(&run(p, &store));

    assert_eq!(rows_of(&inline), rows_of(&age_first));
    assert_eq!(rows_of(&dept_first), rows_of(&age_first));
    assert_eq!(rows_of(&age_first), vec!["Num(1.0);".to_string()]);
}

/// With TWO indexed equality candidates, the rung ranks them by SELECTIVITY rather than by
/// position — and refuses one whose seek loses to a scan.
///
/// The fixture is above `SEEK_FLOOR_NODES` (4096) on purpose: below it the cost gate is
/// inactive, so a smaller graph cannot tell a priced seek from an unpriced one. The mutants for
/// both properties survived against the 500-node fixture of the test above for exactly that
/// reason (item 489).
#[test]
fn two_indexed_equalities_rank_by_selectivity_and_price_the_seek() {
    let mut b = Builder::default();

    // 5000 nodes: `age` takes 100 values (1% each) and `dept` 5 (20% each), decorrelated via
    // `i / 100`. 20% is above `SEEK_MAX_FRACTION` (15.4%), so a `dept` seek is priced OUT while
    // an `age` seek is priced in.
    for i in 0..5000usize {
        b.node(
            &["Person"],
            &[
                ("age", Value::Num((i % 100) as f64)),
                (
                    "dept",
                    s(["eng", "ops", "sales", "hr", "legal"][(i / 100) % 5]),
                ),
                // 20 teams = 5% each, which PASSES the 15.4% gate. `dept` at 20% does not, so
                // without this key only one candidate ever survives the gate and a positional
                // pick is indistinguishable from a ranked one — the mutant for that said so.
                ("team", Value::Num((i % 20) as f64)),
            ],
        );
    }

    let mut store = b.build();

    store.create_range_index("age");
    store.create_index("dept");
    store.create_index("team");

    let plan_of = |q: &str| {
        format!(
            "{:?}",
            optimize_indexed(crate::gql::parse(q).unwrap(), &store)
        )
    };

    // `dept` is written FIRST and indexed, so a positional pick would seed it; the selective
    // one is `age`.
    let dept_first =
        plan_of("MATCH (n:Person) WHERE n.dept = 'eng' AND n.age = 30 RETURN count(*) AS c");

    assert!(
        dept_first.contains("key: \"age\", value: Num(30.0)"),
        "expected the selective key to seed, got {dept_first}"
    );
    assert_eq!(
        dept_first,
        plan_of("MATCH (n:Person) WHERE n.age = 30 AND n.dept = 'eng' RETURN count(*) AS c")
    );

    // TWO candidates that both pass the gate: `team` at 5% is written first, `age` at 1% is the
    // selective one. This is the pair that distinguishes a RANKED pick from a positional one.
    let team_first =
        plan_of("MATCH (n:Person) WHERE n.team = 3 AND n.age = 30 RETURN count(*) AS c");

    assert!(
        team_first.contains("key: \"age\", value: Num(30.0)"),
        "expected the more selective of two admitted seeks, got {team_first}"
    );
    assert!(
        team_first.contains("key: \"team\""),
        "expected team to remain a residual filter: {team_first}"
    );

    // And a conjunction where the only indexed key is the UNSELECTIVE one must not seek it: 20%
    // of the graph through an index loses to the scan the filter would do anyway.
    let unselective =
        plan_of("MATCH (n:Person) WHERE n.dept = 'eng' AND n.age <> 30 RETURN count(*) AS c");

    assert!(
        !unselective.contains("IndexSeek"),
        "a 20% seek should be priced out, got {unselective}"
    );

    // The rows are right either way: 50 nodes are `eng` with age 30... no — `dept` comes from
    // `i / 100`, so `eng` holds i in 0..100 ∪ 500..600 ∪ …, and of those exactly one per block
    // has age 30. Ten blocks of `eng` across 5000 nodes gives 10.
    assert_eq!(
        bag(&run(
            &optimize_indexed(
                crate::gql::parse(
                    "MATCH (n:Person) WHERE n.dept = 'eng' AND n.age = 30 RETURN count(*) AS c"
                )
                .unwrap(),
                &store
            ),
            &store
        )),
        vec!["Num(10.0);".to_string()]
    );
}

/// An inline `{k: null}` inside item 489's folded conjunction is `k = null`: UNKNOWN, so it matches
/// nothing, neither the absent `k` nor the stored null (owner ruling Q7, item 3711; it used to be an
/// IS NULL test and matched both).
#[test]
fn inline_null_property_matches_nothing_in_a_conjunction() {
    let mut b = Builder::default();

    b.node(&["P"], &[("k", Value::Num(1.0)), ("tag", Value::Num(7.0))]);
    b.node(&["P"], &[("tag", Value::Num(7.0))]); // no `k` at all
    b.node(&["P"], &[("k", Value::Null), ("tag", Value::Num(7.0))]);
    b.node(&["P"], &[("k", Value::Num(1.0))]); // no `tag`

    let store = b.build();
    let count = |q: &str| -> Vec<String> {
        bag(&run(
            &optimize_indexed(crate::gql::parse(q).unwrap(), &store),
            &store,
        ))
    };

    // Neither the absent one nor the stored-null one: the inline form is the clause form.
    assert_eq!(
        count("MATCH (n:P {k: null, tag: 7}) RETURN count(*) AS c"),
        vec!["Num(0.0);".to_string()]
    );
    // The old reading is still spelled `IS NULL`.
    assert_eq!(
        count("MATCH (n:P {tag: 7}) WHERE n.k IS NULL RETURN count(*) AS c"),
        vec!["Num(2.0);".to_string()]
    );
    // `= null` is UNKNOWN, so the three-valued filter keeps nothing.
    assert_eq!(
        count("MATCH (n:P) WHERE n.k = null AND n.tag = 7 RETURN count(*) AS c"),
        vec!["Num(0.0);".to_string()]
    );
}

/// Item 550 — the native twin of item 549. ISO's `<order by and page statement>` is a
/// `primitiveQueryStatement` (§14.10), so a sort can stand UNDER the aggregate. A keyless
/// `Aggregate` is one row and an order-free fold cannot read the order, so the sort is pure cost:
/// at 200,000 vertices / 200,000 edges, `ORDER BY n.age RETURN count(*)` went **10.10ms -> 0.01**,
/// `RETURN max(n.age)` **10.35 -> 0.44**, the one-hop count **11.68 -> 0.51**, and `OFFSET 0`
/// **0.56 -> 0.01**.
///
/// Four refusals, each asserted below, and each one a wrong answer without it.
#[test]
fn a_vacuous_sort_under_a_scalar_aggregate_is_elided() {
    let mut b = Builder::default();

    b.node(&["P"], &[("k", Value::Num(1.0))]);
    b.node(&["P"], &[("k", Value::Num(2.0))]);
    b.node(&["P"], &[("k", Value::Num(3.0))]);

    let store = b.build();
    let plan_of = |q: &str| -> Plan { optimize_indexed(crate::gql::parse(q).unwrap(), &store) };
    let answer = |q: &str| -> Vec<String> { bag(&run(&plan_of(q), &store)) };
    let sorts = |q: &str| -> bool { format!("{:?}", plan_of(q)).contains("OrderPage") };

    // ELIDED, and the answer is the one the same query without the clause gives.
    for q in [
        "MATCH (n:P) ORDER BY n.k RETURN count(*) AS c",
        "MATCH (n:P) ORDER BY n.k DESC RETURN count(*) AS c",
        "MATCH (n:P) ORDER BY n.k OFFSET 0 RETURN count(*) AS c",
        "MATCH (n:P) OFFSET 0 RETURN count(*) AS c",
        "MATCH (n:P) ORDER BY n.missing RETURN count(*) AS c",
    ] {
        assert!(!sorts(q), "the sort should be gone: {q}");
        assert_eq!(answer(q), vec!["Num(3.0);".to_string()], "{q}");
    }
    assert_eq!(
        answer("MATCH (n:P) ORDER BY n.k RETURN max(n.k) AS m"),
        vec!["Num(3.0);".to_string()]
    );
    assert!(!sorts("MATCH (n:P) ORDER BY n.k RETURN max(n.k) AS m"));

    // REFUSED 1: a LIMIT, or an OFFSET past the first row, chooses WHICH rows are folded.
    assert!(sorts(
        "MATCH (n:P) ORDER BY n.k LIMIT 2 RETURN count(*) AS c"
    ));
    assert_eq!(
        answer("MATCH (n:P) ORDER BY n.k LIMIT 2 RETURN count(*) AS c"),
        vec!["Num(2.0);".to_string()]
    );
    assert_eq!(
        answer("MATCH (n:P) OFFSET 1 RETURN count(*) AS c"),
        vec!["Num(2.0);".to_string()]
    );
    // The sort is load-bearing under a limit: the two directions fold different rows.
    assert_eq!(
        answer("MATCH (n:P) ORDER BY n.k LIMIT 1 RETURN max(n.k) AS m"),
        vec!["Num(1.0);".to_string()]
    );
    assert_eq!(
        answer("MATCH (n:P) ORDER BY n.k DESC LIMIT 1 RETURN max(n.k) AS m"),
        vec!["Num(3.0);".to_string()]
    );

    // REFUSED 2: an order-DEPENDENT fold. `collect` reads the row order outright.
    assert!(sorts("MATCH (n:P) ORDER BY n.k RETURN collect(n.k) AS m"));
    assert_eq!(
        answer("MATCH (n:P) ORDER BY n.k RETURN collect(n.k) AS m"),
        vec!["List([Num(1.0), Num(2.0), Num(3.0)]);".to_string()]
    );
    assert_eq!(
        answer("MATCH (n:P) ORDER BY n.k DESC RETURN collect(n.k) AS m"),
        vec!["List([Num(3.0), Num(2.0), Num(1.0)]);".to_string()]
    );
    // `sum` is order-free in arithmetic but not in floating point, and byte-identity with the TS
    // engine pins the summation order — so it is refused with `collect`.
    assert!(sorts("MATCH (n:P) ORDER BY n.k RETURN sum(n.k) AS s"));

    // REFUSED 3: a GROUPED aggregate. Group order is FIRST-SEEN, which the sort sets.
    assert!(sorts(
        "MATCH (n:P) ORDER BY n.k DESC RETURN n.k AS g, count(*) AS c"
    ));

    // REFUSED 4: a sort key that can RAISE. Eliding it would swallow the fault.
    assert!(sorts("MATCH (n:P) ORDER BY 1 / 0 RETURN count(*) AS c"));
    assert!(
        crate::exec::try_run(
            &plan_of("MATCH (n:P) ORDER BY 1 / 0 RETURN count(*) AS c"),
            &store
        )
        .is_err(),
        "the fault must survive"
    );
}

/// A GREMLIN page is never elided, and the reason is NOT the row-dropping `order().by('k')` —
/// that drop lives in a separate `Filter(PropertyExists)` the lowering emits, which survives any
/// rewrite of the page. It is the RUNTIME element fault: `exec::order` raises for a sort key that
/// turns out to be a graph element when `fault_on_element` is set, which is the backstop for a
/// mixed frontier the parser could not classify. Eliding would swallow that.
#[test]
fn a_gremlin_page_under_a_count_is_not_elided() {
    let mut b = Builder::default();

    b.node(&["P"], &[("k", Value::Num(1.0))]);
    b.node(&["P"], &[]);

    let store = b.build();
    let plan = format!(
        "{:?}",
        optimize_indexed(
            crate::gremlin::parse("g.V().hasLabel('P').order().by('k').count()").unwrap(),
            &store
        )
    );

    assert!(
        plan.contains("OrderPage"),
        "a Gremlin page must survive: {plan}"
    );
}

/// Item 567. `normalize_pred` — which turns GQL's `'L' IN labels(slot)` into the canonical
/// `IsLabeled`, the node the tautology short-circuit and the membership bitset both read — ran on
/// `Plan::Filter`'s predicate AND NOWHERE ELSE. So an `OPTIONAL MATCH`'s LANDING LABEL kept the raw
/// spelling, which materializes a label list per candidate. Measured at 200,000 vertices / 350,000
/// edges, alternated rounds:
///
/// ```text
///   OPTIONAL MATCH (p)-[:KNOWS]->(q)                   0.62 / 0.64 -> 0.60 / 0.75 ms
///   OPTIONAL MATCH (p)-[:KNOWS]->(q WHERE q.age > 50)  3.82 / 3.67 -> 3.67 / 4.34
///   OPTIONAL MATCH (p)-[:KNOWS]->(q:Person)           46.25 / 58.05 -> 5.65 / 6.46   8-10x
///   OPTIONAL MATCH (p)-[:KNOWS]->(q:Nope)             44.67 / 45.25 -> 2.67 / 2.71  16-17x
///   MATCH (p:Person)-[:KNOWS]->(q:Person)              0.26 -> 0.26   (non-optional control)
/// ```
///
/// Two spellings of one landing filter that differed by 12x — the label against the predicate —
/// and the non-optional control shows the label is free when a plain `Filter` carries it.
#[test]
fn an_optional_landing_label_is_canonicalized() {
    let mut b = Builder::default();

    // `a` reaches a `Q` and a `P`; `b` reaches only a `P`; `c` reaches nothing. So the three
    // landing-label answers differ from each other AND from the unfiltered one.
    let a = b.node(&["P"], &[("n", Value::Num(1.0))]);
    let q = b.node(&["Q"], &[("n", Value::Num(2.0))]);
    let p = b.node(&["P"], &[("n", Value::Num(3.0))]);
    let c = b.node(&["P"], &[("n", Value::Num(4.0))]);

    b.edge(a, q, "T");
    b.edge(a, p, "T");
    b.edge(c, p, "T");

    let store = b.build();
    let plan_of = |s: &str| -> Plan { optimize_indexed(crate::gql::parse(s).unwrap(), &store) };
    let answer = |s: &str| -> Vec<String> { bag(&run(&plan_of(s), &store)) };

    // THE CANONICAL FORM REACHED THE LANDING PREDICATE: without the normalization the plan holds
    // an `In`/`labels(...)` call there instead.
    let dump = format!(
        "{:?}",
        plan_of("MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x:Q) RETURN count(*) AS c")
    );

    assert!(
        dump.contains("IsLabeled"),
        "the landing label should be canonicalized: {dump}"
    );
    // The RAW spelling is a `Call` to `labels`; `IsLabeled`'s own field is also called `labels`,
    // so the assertion has to name the call rather than the word.
    assert!(
        !dump.contains("name: \"labels\""),
        "the raw `IN labels(…)` spelling should be gone: {dump}"
    );

    // And the ANSWERS, which the normalization must not touch. Four `:P` anchors — a, p, c and
    // the `:P` landing `p` itself is an anchor too.
    //
    //   unfiltered: a has 2, p has 0 (miss row), c has 1 → 2 + 1 + 1 = 4
    //   :Q landing: only a->q survives; p and c null-fill, and a contributes ONE row → 3
    //   :P landing: a->p and c->p survive, p null-fills → 3
    assert_eq!(
        answer("MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x) RETURN count(*) AS c"),
        vec!["Num(4.0);".to_string()]
    );
    assert_eq!(
        answer("MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x:Q) RETURN count(*) AS c"),
        vec!["Num(3.0);".to_string()]
    );
    assert_eq!(
        answer("MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x:P) RETURN count(*) AS c"),
        vec!["Num(3.0);".to_string()]
    );
    // A label NOTHING carries: every anchor null-fills, so the count is the anchor count.
    assert_eq!(
        answer("MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x:Nope) RETURN count(*) AS c"),
        vec!["Num(3.0);".to_string()]
    );
    // The LANDING VALUES, not just the count — a label test that answered wrongly would show
    // here even where the count coincides.
    assert_eq!(
        answer("MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x:Q) RETURN x.n AS v"),
        bag(&run(
            &plan_of(
                "MATCH (n:P) OPTIONAL MATCH (n)-[:T]->(x WHERE 'Q' IN labels(x)) RETURN x.n AS v"
            ),
            &store
        ))
    );

    // An EDGE-bound optional hop keeps the landing slot one later, which is what the
    // `slot_is_node` arm has to get right — a wrong slot would canonicalize nothing (slow) or,
    // worse, read the EDGE's type as a node label.
    assert_eq!(
        answer("MATCH (n:P) OPTIONAL MATCH (n)-[e:T]->(x:Q) RETURN count(*) AS c"),
        vec!["Num(3.0);".to_string()]
    );
    // …and the PLAN, because declining to canonicalize is answer-preserving: only the structure
    // says whether the bound-edge case found the right slot. A mutant that ignores `bind_edge`
    // here leaves the raw spelling and this is what catches it.
    let bound = format!(
        "{:?}",
        plan_of("MATCH (n:P) OPTIONAL MATCH (n)-[e:T]->(x:Q) RETURN count(*) AS c")
    );

    assert!(
        bound.contains("IsLabeled { slot: 2"),
        "the landing slot is one later when the edge is bound: {bound}"
    );
}

/// Item 570. A `k = 1` per-repetition `WHERE` that reads nothing but the hop TARGET is a
/// `VarLength::body_filter` spelled differently — same predicate, same landing points, same
/// prune — so the group flattens and the ALGEBRAIC count can answer it. 35.02ms -> 1.99ms on a
/// 60,000-vertex probe.
///
/// The plan assertions are the load-bearing ones. Declining to flatten is ANSWER-PRESERVING and
/// only slower, so no assertion about rows can tell a working rewrite from a disabled one — the
/// same lesson as item 567's landing label and item 550's Gremlin page.
///
/// The SIMPLE case is not conservatism. A hop back to the start is a `Close` step, which emits
/// WITHOUT passing through `varlen_enter`; the walker gates it with an explicit second
/// `rep_pred_ok` and has no body-filter twin there, because a body filter used to be reachable
/// only from Gremlin and Gremlin never sets Simple. `optimizing_preserves_rows_*` caught exactly
/// that at seed 19386 while this was being written.
#[test]
fn a_target_only_per_rep_predicate_flattens_onto_the_body_filter() {
    let mut b = Builder::default();

    // A 3-cycle plus a self-loop on `1` and a parallel edge `2->3`: the self-loop is what the
    // trail correction subtracts, and the parallel pair separates edge- from node-uniqueness.
    let n1 = b.node(&["P"], &[("n", Value::Num(1.0))]);
    let n2 = b.node(&["P"], &[("n", Value::Num(2.0))]);
    let n3 = b.node(&["P"], &[("n", Value::Num(3.0))]);

    b.edge(n1, n2, "T");
    b.edge(n2, n3, "T");
    b.edge(n3, n1, "T");
    b.edge(n1, n1, "T");
    b.edge(n2, n3, "T");

    let store = b.build();
    let plan_of = |s: &str| -> Plan { optimize_indexed(crate::gql::parse(s).unwrap(), &store) };
    let dump = |s: &str| -> String { format!("{:?}", plan_of(s)) };
    let answer = |s: &str| -> Vec<String> { bag(&run(&plan_of(s), &store)) };

    // FLATTENED: a target-only per-rep predicate under the default (trail) mode.
    let flat = dump("MATCH (a:P)((x)-[e:T]->(y) WHERE y.n > 1){1,2} RETURN count(*) AS c");

    assert!(
        flat.contains("body_filter: Some") && !flat.contains("RepeatGroup"),
        "a target-only per-rep WHERE should flatten onto body_filter: {flat}"
    );

    // REFUSED, four ways, each for its own reason. Every one must KEEP the RepeatGroup.
    for (why, q) in [
        (
            "reads the rep's EDGE (mini-scope slot 1)",
            "MATCH (a:P)((x)-[e:T]->(y) WHERE e.w > 1){1,2} RETURN count(*) AS c",
        ),
        (
            "reads the rep's SOURCE (mini-scope slot 0)",
            "MATCH (a:P)((x)-[e:T]->(y) WHERE x.n > 1){1,2} RETURN count(*) AS c",
        ),
        (
            "SIMPLE mode has a Close step with no body-filter twin",
            "MATCH SIMPLE (a:P)((x)-[e:T]->(y) WHERE y.n > 1){1,2} RETURN count(*) AS c",
        ),
        (
            "ACYCLIC is deliberately left out",
            "MATCH ACYCLIC (a:P)((x)-[e:T]->(y) WHERE y.n > 1){1,2} RETURN count(*) AS c",
        ),
    ] {
        let d = dump(q);

        assert!(
            d.contains("RepeatGroup") && !d.contains("body_filter: Some"),
            "should NOT flatten ({why}): {d}"
        );
    }

    // The ANSWERS, which the rewrite must not touch. Walks from each of the three starts:
    //
    //   trail {1,2}, y.n > 1: 1->2, 1->2->3 (x2 parallel), 2->3 (x2), 2->3->? (3->1 fails n>1),
    //   3->? (3->1 fails). So 1 + 2 + 2 = 5.
    assert_eq!(
        answer("MATCH (a:P)((x)-[e:T]->(y) WHERE y.n > 1){1,2} RETURN count(*) AS c"),
        vec!["Num(5.0);".to_string()]
    );
    // `{0,2}` adds the three zero-length paths, whose endpoint is the SOURCE and so is not a
    // landing the body filter sees.
    assert_eq!(
        answer("MATCH (a:P)((x)-[e:T]->(y) WHERE y.n > 1){0,2} RETURN count(*) AS c"),
        vec!["Num(8.0);".to_string()]
    );
    // An always-true predicate, which separates TRAIL from WALK and is the trail correction's
    // only witness in this fixture. Counting by hand, with every landing passing:
    //
    //   from 1: 1->2, 1->1 | 1->2->3 twice (parallel) | 1->1->2 (the self-loop cannot repeat) = 5
    //   from 2: 2->3 twice | 2->3->1 twice                                                    = 4
    //   from 3: 3->1       | 3->1->2, 3->1->1                                                 = 3
    //
    // 12 for a TRAIL. WALK adds exactly the one path a trail forbids, `1->1->1` over the same
    // edge twice — which is the `is_trail && a.nbr == s` subtraction in the algebra, so these
    // two numbers differing by one is what says that correction survived the rewrite.
    assert_eq!(
        answer("MATCH TRAIL (a:P)((x)-[e:T]->(y) WHERE y.n >= 1){1,2} RETURN count(*) AS c"),
        vec!["Num(12.0);".to_string()]
    );
    assert_eq!(
        answer("MATCH WALK (a:P)((x)-[e:T]->(y) WHERE y.n >= 1){1,2} RETURN count(*) AS c"),
        vec!["Num(13.0);".to_string()]
    );
    // An ENDPOINT filter beside the per-rep one: two independent masks, applied at different
    // places. Collapsing them into one would apply `z.n < 3` to the intermediate node too.
    assert_eq!(
        answer(
            "MATCH (a:P)((x)-[e:T]->(y) WHERE y.n > 1){1,2}(z WHERE z.n < 3) RETURN count(*) AS c"
        ),
        vec!["Num(1.0);".to_string()]
    );
}

/// Item 570, the ALGEBRA's own teeth. The test above pins the PLAN; this one pins the
/// arithmetic, and it needs its own fixture to do so.
///
/// `try_varlen_count` only takes the closed-form route when enumeration would be the more
/// expensive one — `src.len() * avg_deg.powi(max) > 2 * (nodes + edges)`. The three-node fixture
/// above gives `3 * (5/3)^2 = 8.3` against `2 * 8 = 16`, so the algebra NEVER RAN there: four
/// mutants of its gates (the 1-hop body gate, the 2-hop body gate, the body-aware out-degree and
/// the trail correction's body term) all SURVIVED the whole suite until this test existed. A
/// plan assertion cannot substitute for reaching the code.
///
/// 40 nodes at out-degree 4 gives `40 * 16 = 640` against `2 * 200 = 400`. The check is
/// RAW AGAINST OPTIMIZED — the raw plan walks the `RepeatGroup` and enumerates, the optimized
/// one flattens and counts algebraically, so any disagreement is this rewrite's.
#[test]
fn the_algebraic_count_agrees_with_enumeration_under_a_body_filter() {
    let mut b = Builder::default();
    let n: usize = 40;
    let ids: Vec<_> = (0..n)
        .map(|i| b.node(&["P"], &[("k", Value::Num(i as f64))]))
        .collect();

    // Out-degree 4, deterministic and deliberately irregular, with a self-loop on node 0 (the
    // trail correction's witness) and a parallel pair (node 1 -> node 2 twice).
    for i in 0..n {
        for step in [1usize, 7, 13, 29] {
            b.edge(ids[i], ids[(i * 3 + step) % n], "T");
        }
    }
    b.edge(ids[0], ids[0], "T");
    b.edge(ids[1], ids[2], "T");

    let store = b.build();

    for q in [
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k > 17){1,2} RETURN count(*) AS c",
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k >= 0){1,2} RETURN count(*) AS c",
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k < 5){1,2} RETURN count(*) AS c",
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k > 17){0,2} RETURN count(*) AS c",
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k > 17){1,1} RETURN count(*) AS c",
        "MATCH WALK (a:P)((x)-[e:T]->(y) WHERE y.k >= 0){1,2} RETURN count(*) AS c",
        "MATCH WALK (a:P)((x)-[e:T]->(y) WHERE y.k > 17){1,2} RETURN count(*) AS c",
        // the endpoint filter beside the per-rep one — two masks, two places
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k > 17){1,2}(z WHERE z.k < 30) RETURN count(*) AS c",
        // a predicate NO node passes, and one EVERY node passes
        "MATCH (a:P)((x)-[e:T]->(y) WHERE y.k > 999){1,2} RETURN count(*) AS c",
        "MATCH (a:P)((x)-[e:T]->(y) WHERE true){1,2} RETURN count(*) AS c",
    ] {
        let raw = crate::gql::parse(q).unwrap();
        let opt = optimize_indexed(raw.clone(), &store);

        // The rewrite must have fired, or this proves nothing.
        assert!(
            format!("{opt:?}").contains("body_filter: Some"),
            "expected the flatten for: {q}"
        );
        assert_eq!(
            bag(&run(&raw, &store)),
            bag(&run(&opt, &store)),
            "enumeration and the algebra disagree: {q}"
        );
    }
}

/// A CONSTANT STRING SUBSCRIPT SEEDS THE SAME TARGET AS A DOT (item 956).
///
/// `p.meta['city']` and `p.meta.city` read the same cell on every base kind — measured in
/// `bracketseek_955 EQUIV=1`, not read off `prop_path` — so they must seed the same key. Before
/// this, only the dotted form produced a path: the bracket form fell to `Filter { Scan }` and
/// measured **3.47x** the dotted spelling over 200,000 nodes for the identical 50,000 rows.
///
/// THIS TEST EXISTS BECAUSE THE DIFFERENTIAL TESTS CANNOT SEE IT (item 585). Seeding is
/// answer-equivalent — the slow route returns exactly the same rows — so a mutant that stops the
/// fold is invisible to every correctness test in the crate. The assertion is on the PLAN.
#[test]
fn bracket_subscript_seeds_the_same_target_as_a_dot() {
    let mut b = Builder::default();
    let meta = crate::value::make_record(vec![("city".into(), s("oslo"))]);
    b.node(&["P"], &[("meta", meta), ("tag", s("t"))]);
    let store = b.build();

    let field = Expr::Field {
        base: Box::new(prop(0, "meta")),
        key: "city".to_string(),
    };
    let bracket = |idx: Expr, elem: ElemKind| Expr::Index {
        base: Box::new(prop(0, "meta")),
        index: Box::new(idx),
        elem,
    };
    let plan_of = |lhs: Expr| {
        Plan::Scan {
            label: Some("P".into()),
        }
        .filter(cmp(CompareOp::Eq, lhs, Expr::Lit(s("oslo"))))
        .project(vec![("tag".into(), prop(0, "tag"))])
    };

    let seek_key = |p: &Plan| -> Option<String> {
        let Plan::Project { input, .. } = p else {
            return None;
        };
        match input.as_ref() {
            Plan::IndexSeek { key, .. } => Some(key.clone()),
            _ => None,
        }
    };

    // THE FOLD: both spellings seed `meta.city`, and both still answer.
    let dotted = assert_rows_preserved_indexed(&plan_of(field), &store);
    let brack = assert_rows_preserved_indexed(
        &plan_of(bracket(Expr::Lit(s("city")), ElemKind::Plain)),
        &store,
    );
    assert_eq!(seek_key(&dotted).as_deref(), Some("meta.city"));
    assert_eq!(
        seek_key(&dotted),
        seek_key(&brack),
        "the two spellings must seed the IDENTICAL key"
    );

    // THE DECLINES, which is where a too-eager fold returns a WRONG answer rather than a slow one.
    // A NUMERIC subscript is a list position, not a path segment, and has no dotted spelling.
    let numeric = assert_rows_preserved_indexed(
        &plan_of(bracket(Expr::Lit(n(0.0)), ElemKind::Plain)),
        &store,
    );
    assert_eq!(
        seek_key(&numeric),
        None,
        "a numeric subscript must NOT seed"
    );

    // A NON-`Plain` elem means a group-variable list, where `x[i].prop` resolves an ELEMENT
    // property — folding it would seed an index for a key the row does not carry.
    for elem in [ElemKind::Node, ElemKind::Edge] {
        let grouped =
            assert_rows_preserved_indexed(&plan_of(bracket(Expr::Lit(s("city")), elem)), &store);
        assert_eq!(
            seek_key(&grouped),
            None,
            "a non-Plain elem must NOT seed: {elem:?}"
        );
    }

    // A NON-CONSTANT subscript is not known at plan time at all.
    let dynamic =
        assert_rows_preserved_indexed(&plan_of(bracket(prop(0, "tag"), ElemKind::Plain)), &store);
    assert_eq!(
        seek_key(&dynamic),
        None,
        "a computed subscript must NOT seed"
    );
}

/// THE PARSER CANONICALIZES A CONSTANT STRING SUBSCRIPT TO A FIELD (item 958).
///
/// `p.meta['city']` and `p.meta.city` are the same read on every base kind (item 956 measured
/// record, scalar, absent, number and list), so the IR builder emits one shape for both. That is
/// what makes the two spellings cost the same: `fused_prop_field` (item 896) and `prop_path`'s
/// seeding BOTH match on `Expr::Field`, and before this the bracket form reached neither —
/// 8864.9 us against 4786.9 on the identical `Filter { Scan }` route, 1.85x.
///
/// THE ASSERTION IS ON THE PLAN, and it has to be: the two spellings always returned the same
/// rows, so no correctness test in the crate can see the difference (item 585). This is the
/// repo's own standard made checkable — two spellings that optimize to the same plan cannot
/// differ in cost.
#[test]
fn a_constant_string_subscript_parses_as_a_field() {
    let plan_of = |q: &str| format!("{:?}", crate::gql::parse(q).expect("parses"));

    let dotted = plan_of("MATCH (p:P) WHERE p.meta.city = 'NYC' RETURN count(*) AS c");
    let bracket = plan_of("MATCH (p:P) WHERE p.meta['city'] = 'NYC' RETURN count(*) AS c");
    assert_eq!(dotted, bracket, "the two spellings must build the SAME IR");
    assert!(dotted.contains("Field"), "expected a Field read: {dotted}");

    // THE DECLINES. A numeric subscript is a list position, not a field — it must stay an Index,
    // or `p.lst[0]` would read a property named "0".
    let numeric = plan_of("MATCH (p:P) WHERE p.lst[0] = 'NYC' RETURN count(*) AS c");
    assert!(
        numeric.contains("Index"),
        "numeric must stay Index: {numeric}"
    );

    // A computed subscript is not known at parse time at all.
    let dynamic = plan_of("MATCH (p:P) WHERE p.meta[p.which] = 'NYC' RETURN count(*) AS c");
    assert!(
        dynamic.contains("Index"),
        "computed must stay Index: {dynamic}"
    );
}

/// A GROUP-VARIABLE subscript is the shape the `elem: Plain` guard exists for (item 958).
///
/// In `( (x)-[e:R]->(y) ){1,2}` the variables are LISTS, and a subscript at the group's full
/// depth yields the typed ELEMENT so that a following `.prop` resolves a node property — that is
/// what `ElemKind::Node`/`Edge` mean. A constant STRING subscript there is therefore a different
/// operation from a field read, which is why the canonicalization declines it.
///
/// This test exists because the mutant that drops the guard SURVIVED the whole 1,250-test suite:
/// nothing exercised a group-variable constant-string subscript. It pins today's answer so the
/// guard is checked rather than assumed.
#[test]
fn a_group_variable_string_subscript_is_not_a_field_read() {
    let nd = concat!(
        "{\"id\":\"a\",\"labels\":[\"N\"],\"props\":{\"id\":0}}\n",
        "{\"id\":\"b\",\"labels\":[\"N\"],\"props\":{\"id\":1}}\n",
        "{\"from\":\"a\",\"to\":\"b\",\"labels\":[\"R\"],\"props\":{}}"
    );
    let store = crate::ndjson::from_ndjson(nd).unwrap();
    let one = |q: &str| -> Value {
        let plan = optimize_indexed(crate::gql::parse(q).expect("parses"), &store);
        crate::exec::run(&plan, &store).rows[0][0].clone()
    };

    let subscripted = one("MATCH (s:N {id:0}) ( (x)-[e:R]->(y) ){1,1} (t) RETURN x['id'] AS v");
    let field = one("MATCH (s:N {id:0}) ( (x)-[e:R]->(y) ){1,1} (t) RETURN x.id AS v");
    println!("group-var subscript = {subscripted:?}, field = {field:?}");
    assert_eq!(
        (format!("{subscripted:?}"), format!("{field:?}")),
        ("Null".to_string(), "Null".to_string()),
        "today's answers for both spellings on a GROUP variable"
    );
}

/// A stub oracle that answers the no-index seed question with a CHOSEN fraction (item 989).
///
/// The point of testing against a stub rather than a `Store` is that a route choice is
/// answer-equivalent: every mutant of the threshold comparison in `unindexed_eq_seek_worth_it`
/// returns the same ROWS and so survives the whole differential and fuzz suite. The arithmetic
/// therefore needs a test that reads the DECISION, which means being able to hand it a fraction
/// either side of the constant without building a fixture that happens to have one.
struct FracOracle {
    frac: Option<f64>,
    nodes: usize,
}

impl IndexOracle for FracOracle {
    fn has_hash_index(&self, _key: &str) -> bool {
        false
    }
    fn has_range_index(&self, _key: &str) -> bool {
        false
    }
    fn live_nodes(&self) -> Option<usize> {
        Some(self.nodes)
    }
    fn unindexed_eq_fraction(&self, _key: &str, _value: &Value) -> Option<f64> {
        self.frac
    }
}

fn worth_it(frac: Option<f64>, nodes: usize) -> bool {
    unindexed_eq_seek_worth_it(&FracOracle { frac, nodes }, "b", &Value::Bool(true))
}

/// The no-index seed gate decides on the MEASURED break-even, and declining is a real outcome.
///
/// Item 988 measured the crossover at ~6-7% of the graph (seek 0.95x the filter at 5%, 1.04x at
/// 8%), which is where [`UNINDEXED_SEEK_MAX_FRACTION`] sits. Before item 989 this half of
/// `eq_seek_worth_it` was the constant `true`, so the assertions that matter are the ones that
/// expect FALSE — a mutant restoring the old unconditional seed fails exactly those.
#[test]
fn the_unindexed_equality_seed_declines_past_its_measured_break_even() {
    let big = 200_000;
    let cap = UNINDEXED_SEEK_MAX_FRACTION;

    // Comfortably selective: the degraded seek wins, so seed.
    assert!(worth_it(Some(0.01), big), "1% must seed");
    assert!(worth_it(Some(cap / 2.0), big), "half the cap must seed");

    // ON the boundary. The comparison is `<=`, so the cap itself seeds; a mutant flipping it to
    // `<` fails here and nowhere else in the suite.
    assert!(worth_it(Some(cap), big), "exactly the cap must seed");

    // Past it: this is the 3.22x cliff item 985 flagged, and declining is the fix.
    assert!(
        !worth_it(Some(cap + 0.001), big),
        "just past the cap must DECLINE"
    );
    assert!(!worth_it(Some(0.20), big), "20% must DECLINE");
    assert!(!worth_it(Some(0.98), big), "98% must DECLINE");

    // ABSOLUTE points off item 988's measured curve, which the relative assertions above CANNOT
    // supply: they are written in terms of `UNINDEXED_SEEK_MAX_FRACTION`, so they move with it
    // and a mutant that widens the constant passes them all. (Verified — that mutant SURVIVED
    // the first version of this test.) These two are the measurement itself: at 5% the seek was
    // 0.95x the filter and must be taken, at 8% it was 1.04x and must not be.
    assert!(worth_it(Some(0.05), big), "5% measured 0.95x — seek");
    assert!(!worth_it(Some(0.08), big), "8% measured 1.04x — FILTER");

    // UNPRICEABLE is not the same as unselective. `None` means the oracle cannot answer — a
    // non-`Bool` column, whose un-indexed curve is unmeasured — and must keep the old behaviour.
    // A mutant collapsing the two (`is_none_or` -> `is_some_and`) fails here, and it is the
    // failure mode that would silently de-seed every Str and Num key in the engine.
    assert!(worth_it(None, big), "an unpriceable key must keep seeding");

    // The small-graph floor, shared with `seek_beats_scan`: below it neither route is
    // measurable, so the gate must not churn the plan.
    assert!(
        worth_it(Some(0.98), SEEK_FLOOR_NODES - 1),
        "below the floor even 98% must seed"
    );
    assert!(
        !worth_it(Some(0.98), SEEK_FLOOR_NODES),
        "at the floor the gate applies"
    );
}

/// The store-side statistic is bounded, and it stays accurate on distributions designed to
/// defeat a naive stride (items 989, 990).
///
/// The sample is the whole reason the gate is affordable, so its ACCURACY is the thing under
/// test, not merely that it returns something. Three shapes, all at 50,000 rows — well past
/// `BOOL_FRACTION_SAMPLE_ROWS`, so all three take the sampled path:
///
///   * SCATTERED `(i * 97) % 100`, the fixture `seekcross_948` uses.
///   * CLUSTERED, every true row in one contiguous block — the shape a prefix sample gets
///     catastrophically wrong.
///   * PERIODIC with a short period, the shape a naive `n / SAMPLE` stride aliases against.
#[test]
fn the_bool_fraction_is_bounded_and_survives_adversarial_layouts() {
    let n = 50_000usize;
    let build = |f: &dyn Fn(usize) -> bool| {
        let mut b = Builder::default();
        for i in 0..n {
            b.node(&["P"], &[("b", Value::Bool(f(i))), ("s", s("x"))]);
        }
        b.build()
    };

    // 20% true in three layouts that all have the SAME true fraction and nothing else in common.
    type Layout = (&'static str, Box<dyn Fn(usize) -> bool>);
    let cases: [Layout; 4] = [
        ("scattered", Box::new(|i: usize| (i * 97) % 100 < 20)),
        ("clustered", Box::new(move |i: usize| i < 10_000)),
        ("periodic", Box::new(|i: usize| i.is_multiple_of(5))),
        // ALIASING, the case that gives the stride choice teeth. At n = 50,000 a naive
        // `n / BOOL_FRACTION_SAMPLE_ROWS` stride is 12, and 12 mod 10 = 2 — such a walk visits
        // only EVEN residues of a period-10 column. Putting every true row on an ODD residue
        // makes that walk report 0% for a column that is 20% true, while the coprime golden
        // stride (30,901 here, which is 1 mod 10) still sees every residue. The first three
        // layouts do NOT catch this: a mutant swapping in the naive stride survived them all.
        ("aliasing", Box::new(|i: usize| i % 10 == 1 || i % 10 == 3)),
    ];
    for (name, f) in cases {
        let store = build(&*f);
        let got = store
            .bool_eq_fraction("b", &Value::Bool(true))
            .unwrap_or_else(|| panic!("{name}: must be priceable"));
        assert!(
            (got - 0.20).abs() < 0.02,
            "{name}: estimated {got} for a true fraction of 0.20"
        );
    }

    // The two decisions the gate actually makes, through the real store rather than a stub.
    let selective = build(&|i: usize| i.is_multiple_of(100)); // 1%
    let unselective = build(&|i: usize| !i.is_multiple_of(100)); // 99%
    assert!(
        unindexed_eq_seek_worth_it(&selective, "b", &Value::Bool(true)),
        "1% must seed"
    );
    assert!(
        !unindexed_eq_seek_worth_it(&unselective, "b", &Value::Bool(true)),
        "99% must DECLINE"
    );

    // Not applicable, each for its own reason: no such column, a non-bool column, and a non-bool
    // literal against a bool column. All three must keep the caller on its old behaviour.
    assert_eq!(selective.bool_eq_fraction("nope", &Value::Bool(true)), None);
    assert_eq!(selective.bool_eq_fraction("s", &Value::Bool(true)), None);
    assert_eq!(selective.bool_eq_fraction("b", &n_val(1.0)), None);

    // A SMALL column is counted exactly, so the boundary between the two paths is covered too.
    let mut sb = Builder::default();
    for i in 0..100u32 {
        sb.node(&["P"], &[("b", Value::Bool(i < 25))]);
    }
    let small = sb.build();
    assert_eq!(small.bool_eq_fraction("b", &Value::Bool(true)), Some(0.25));
}

fn n_val(x: f64) -> Value {
    Value::Num(x)
}

/// A stub oracle for the INDEXED seek cap: a chosen selectivity plus the two column-kind flags
/// that pick which ceiling applies (item 997).
struct CapOracle {
    frac: f64,
    cheap: bool,
    boolean: bool,
}

impl IndexOracle for CapOracle {
    fn has_hash_index(&self, _key: &str) -> bool {
        true
    }
    fn has_range_index(&self, _key: &str) -> bool {
        false
    }
    fn scan_is_cheap(&self, _key: &str) -> bool {
        self.cheap
    }
    fn column_is_bool(&self, _key: &str) -> bool {
        self.boolean
    }
    fn live_nodes(&self) -> Option<usize> {
        Some(200_000)
    }
    fn seed_fraction(&self, _key: &str, _op: CompareOp, _value: &Value) -> Option<f64> {
        Some(self.frac)
    }
}

/// The indexed seek gate uses a BOOL-specific ceiling, and declines at the measured break-even.
///
/// Item 949 flagged that `scan_is_cheap` does not recognise `Column::Bool` and left it open.
/// Item 997 measured the curve (`seekcross_948 INDEXED=1`): the seek wins at 3-4% (0.61x, 0.81x),
/// ties at 5% and LOSES from 6% up, reaching **2.76x at 15%** — all of it admitted by the general
/// 15.4% ceiling.
///
/// The assertions that matter are the ABSOLUTE ones. Writing the boundary as
/// `SEEK_MAX_FRACTION_BOOL` would make every expectation move with the constant, which is exactly
/// how item 989's first test let a widening mutant through.
#[test]
fn an_indexed_bool_seek_declines_at_its_own_measured_break_even() {
    let seeks = |frac: f64, cheap: bool, boolean: bool| {
        seek_beats_scan(
            &CapOracle {
                frac,
                cheap,
                boolean,
            },
            "b",
            CompareOp::Eq,
            &Value::Bool(true),
        )
    };

    // BOOL: measured 0.61x at 3% and 0.81x at 4%, so these must still seek.
    assert!(seeks(0.03, false, true), "3% measured 0.61x — seek");
    assert!(seeks(0.04, false, true), "4% measured 0.81x — seek");
    // Measured 1.18x at 6% and 2.76x at 15% — the band the old ceiling admitted.
    assert!(!seeks(0.06, false, true), "6% measured 1.18x — FILTER");
    assert!(!seeks(0.10, false, true), "10% measured 1.87x — FILTER");
    assert!(!seeks(0.15, false, true), "15% measured 2.76x — FILTER");

    // A NON-bool column keeps the general ceiling: 10% is admitted there and refused for a bool,
    // which is the whole point of the new arm and the one assertion a mutant collapsing the two
    // branches must fail.
    assert!(
        seeks(0.10, false, false),
        "10% on a general column still seeks"
    );

    // A DICT column keeps its own, tighter ceiling (item 407's ~3%), so the three are distinct:
    // 4% seeks as a bool and declines as a dict.
    assert!(!seeks(0.04, true, false), "4% on a dict column declines");

    // Dict wins over bool when a column is somehow both — the order in `seek_cap` is observable,
    // so it is pinned rather than left to reading.
    assert!(
        !seeks(0.04, true, true),
        "dict ceiling applies when both flags are set"
    );

    // THE ORACLE ITSELF, against a real store. The stub above exercises the CAP arithmetic and
    // nothing else, so a `column_is_bool` answering `true` for every key would apply the bool
    // ceiling to Str and Num columns and survive every assertion above — which it did, as a
    // mutant. Unlike items 995/996's expected survivors this one is a REAL gap: no other rule
    // guarantees the answer, where those had a routing guard that already did.
    let mut b = Builder::default();
    for i in 0..8u32 {
        b.node(
            &["P"],
            &[
                ("flag", Value::Bool(i % 2 == 0)),
                ("name", s("x")),
                ("age", n(f64::from(i))),
            ],
        );
    }
    let store = b.build();

    assert!(IndexOracle::column_is_bool(&store, "flag"), "a Bool column");
    assert!(
        !IndexOracle::column_is_bool(&store, "name"),
        "a Str column is not"
    );
    assert!(
        !IndexOracle::column_is_bool(&store, "age"),
        "a Num column is not"
    );
    assert!(
        !IndexOracle::column_is_bool(&store, "nope"),
        "an absent key is not"
    );
}

/*
 * Item 2548: item 69 found that per-conjunct pushdown could move a RAISING predicate below a hop,
 * where it sees rows the hop removes — "optimizing turned an answer into an error". It fixed that
 * with `can_raise`, consulted by one `pushable` rule.
 *
 * `can_raise` names eight `Expr` variants and sends the other twenty-seven to `_ => false`. Most of
 * that is deliberate and item 69 says why: a bare `Compare` is NOT claimed safe, because blocking
 * comparisons from pushdown would block index seeding, which is what pushdown is for.
 *
 * But `Xor` is not that case. It is the structural twin of `And` and `Or` — `Xor(Box<Expr>,
 * Box<Expr>)` — it is real ISO GQL surface syntax the parser builds, and it was the ONE boolean
 * connective of four that did not recurse into its operands. The same held for every other
 * container: `Case`, `List`, `Record`, `MapLit`, `Field`, `Index`.
 *
 * MEASURED, before the fix, on a fixture where the faulting node has no outgoing edge:
 *
 *     Xor(raising, safe)                 pushed below hop  raw 1 row   optimized PANIC
 *     Case branch value                  pushed below hop  raw 0 rows  optimized PANIC
 *     Compare over a List holding it      pushed below hop  raw 0 rows  optimized PANIC
 *     Compare over a Record holding it    pushed below hop  raw 0 rows  optimized PANIC
 *     Compare over a MapLit holding it    pushed below hop  raw 0 rows  optimized PANIC
 *     Field whose BASE is raising         pushed below hop  raw 0 rows  optimized PANIC
 *
 * (The `Field` row was measured at item 2549, not 2548: 2548 added the `Field` and `Index` arms by
 * ANALOGY with the five it had measured, which is the thing this repo's rules forbid. Reverting
 * just those two arms and re-running the table confirmed `Field` belongs — so the arm was right and
 * the evidence arrived a tick late. `Index`'s arm is still analogy: no shape has been measured for
 * it, and it is kept because a container that holds an expression should be transparent, not
 * because a divergence was shown.)
 *
 * while `And`, `Or` and `Not` wrapping the SAME predicate all declined correctly. Five shapes where
 * optimizing turns an answer into an error — item 69's bug, through the siblings its fix missed.
 *
 * `rewrite_fuzz` cannot see this and item 69 says why: it compares row MULTISETS, and the optimized
 * plan produces no rows to compare. That is what makes a table like this the instrument.
 *
 * `Case otherwise` is NOT in the table: the RAW plan faults there too, so it was never a divergence
 * — printing the raw column is what distinguished it from the five that were.
 */
#[test]
fn a_raising_predicate_inside_any_container_is_not_pushed_below_a_hop() {
    // The faulting node (`x = 0`, so `2 % x` raises) has NO outgoing edge, so the hop removes it:
    // above the hop the predicate never sees it, below the hop it does. That is the whole fixture.
    let store = {
        let mut b = Builder::default();
        let alice = b.node(&["Person"], &[("x", n(2.0))]);
        let bob = b.node(&["Person"], &[("x", n(4.0))]);
        b.node(&["Person"], &[("x", n(0.0))]);
        b.edge(alice, bob, "KNOWS");
        b.build()
    };

    let raising = cmp(
        CompareOp::Eq,
        Expr::Arith {
            op: crate::ir::ArithOp::Rem,
            left: Box::new(Expr::Lit(n(2.0))),
            right: Box::new(prop(0, "x")),
        },
        Expr::Lit(n(1.0)),
    );
    let safe = cmp(CompareOp::Ne, prop(0, "x"), Expr::Lit(n(-1.0)));

    let containers: Vec<(&str, Expr)> = vec![
        ("a bare raising predicate", raising.clone()),
        (
            "And, which already recursed",
            Expr::And(Box::new(raising.clone()), Box::new(safe.clone())),
        ),
        (
            "Or, which already recursed",
            Expr::Or(Box::new(raising.clone()), Box::new(safe.clone())),
        ),
        (
            "Not, which already recursed",
            Expr::Not(Box::new(raising.clone())),
        ),
        (
            "Xor, the sibling that did not",
            Expr::Xor(Box::new(raising.clone()), Box::new(safe.clone())),
        ),
        (
            "a Case branch value",
            Expr::Case {
                branches: vec![(safe.clone(), raising.clone())],
                otherwise: None,
            },
        ),
        (
            "a List element",
            cmp(
                CompareOp::Eq,
                Expr::List {
                    items: vec![raising.clone()],
                },
                Expr::Lit(n(1.0)),
            ),
        ),
        (
            "a Record field",
            cmp(
                CompareOp::Eq,
                Expr::Record {
                    fields: vec![("k".into(), raising.clone())],
                },
                Expr::Lit(n(1.0)),
            ),
        ),
        (
            "a MapLit entry",
            cmp(
                CompareOp::Eq,
                Expr::MapLit {
                    entries: vec![("k".into(), raising.clone())],
                    omit_absent: false,
                },
                Expr::Lit(n(1.0)),
            ),
        ),
        (
            "a Field base",
            cmp(
                CompareOp::Eq,
                Expr::Field {
                    base: Box::new(raising.clone()),
                    key: "k".into(),
                },
                Expr::Lit(n(1.0)),
            ),
        ),
        // Item 3730, MEASURED: `IS NULL` over arithmetic fell to `_ => false`, so
        // `('a' - 100) IS UNKNOWN` was pushed to the scan below a hop and faulted where the raw
        // plan answered.
        (
            "an IS NULL operand",
            Expr::IsNull {
                expr: Box::new(Expr::Arith {
                    op: crate::ir::ArithOp::Rem,
                    left: Box::new(Expr::Lit(n(2.0))),
                    right: Box::new(prop(0, "x")),
                }),
                negated: false,
            },
        ),
    ];

    for (tag, pred) in containers {
        let plan = Plan::Scan {
            label: Some("Person".into()),
        }
        .expand(0, Dir::Out, &["KNOWS".to_string()])
        .filter(pred);

        // `assert_rows_preserved` would panic on the FAULT rather than report it, so the shape is
        // asserted directly: a Filter still on top means the predicate did not move below the hop.
        let opt = optimize(plan.clone());

        assert!(
            matches!(opt, Plan::Filter { .. }),
            "{tag}: a raising predicate was pushed below the hop, where it sees rows the hop \
             removes — item 69's defect. Optimized plan: {opt:?}",
        );

        // And the answer is unchanged, which is the contract the shape protects.
        assert_eq!(
            bag(&run(&plan, &store)),
            bag(&run(&opt, &store)),
            "{tag}: optimizing changed the answer",
        );
    }
}

/// The control for the test above: pushdown still WORKS. Without this, making `can_raise` return
/// `true` for everything would pass — the fix would be indistinguishable from disabling the rule.
#[test]
fn a_safe_predicate_in_the_same_shape_still_pushes_below_the_hop() {
    let store = social();
    let plan = Plan::Scan {
        label: Some("Person".into()),
    }
    .expand(0, Dir::Out, &["KNOWS".to_string()])
    .filter(cmp(CompareOp::Eq, prop(0, "name"), Expr::Lit(s("alice"))));

    let opt = assert_rows_preserved(&plan, &store);

    assert!(
        matches!(opt, Plan::Expand { .. }),
        "a non-raising predicate must still push below the expand, or item 2548's fix has \
         disabled pushdown rather than scoped it: {opt:?}",
    );
}

#[test]
fn a_contradictory_bound_pair_prunes_only_an_unsatisfiable_disjunct() {
    /*
     * Item 2581: `bounds_contradict` decides whether two numeric bounds on one property are jointly
     * unsatisfiable, and a `true` PRUNES a disjunct of an `X AND (Y OR Z)`. ALL SIX of its decision
     * mutants survived the whole engine suite AND `rewrite_fuzz`, whose job is answer preservation
     * under rewriting — the fuzzer never generates that shape with a CLOSED-point numeric pair.
     *
     * The boundary is a live wrong answer, measured by RUNNING the mutant rather than reasoning:
     * with `l > h` widened to `l >= h`, `x >= 16 AND (x <= 16 OR x = 19)` returns 0 instead of 2,
     * because a closed point interval (satisfiable at x = 16) is called contradictory and the prune
     * takes the whole predicate.
     *
     * Rule lxxxvi: a pruning decision needs a SATISFIABLE-AT-THE-BOUNDARY row. Its false positive is
     * a wrong answer; its false negative is only slow.
     *
     * Counts below are hand-computed against the fixture, not read off another arm.
     */
    let nd: String = (0..20)
        .map(|i| format!("{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"x\":{i}}}}}"))
        .collect::<Vec<_>>()
        .join("\n");
    let store = crate::ndjson::from_ndjson(&nd).unwrap();
    let count = |q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &store);
        let out = run(&plan, &store);
        assert_eq!(out.rows.len(), 1, "a count query returns one row: {q}");
        format!("{:?}", out.rows[0][0])
    };
    let num = |x: f64| format!("{:?}", Value::Num(x));

    // THE BOUNDARY. `x >= 16 AND x <= 16` is satisfiable at 16, so the disjunct STAYS and both 16
    // and 19 match. This row is what a widened comparator breaks.
    assert_eq!(
        count("MATCH (v:N) WHERE v.x >= 16 AND (v.x <= 16 OR v.x = 19) RETURN count(*) AS c"),
        num(2.0),
        "a CLOSED point interval is satisfiable — the disjunct must not be pruned"
    );
    // One exclusive bound makes the same pair empty, so that disjunct IS pruned and only 19 matches.
    assert_eq!(
        count("MATCH (v:N) WHERE v.x >= 16 AND (v.x < 16 OR v.x = 19) RETURN count(*) AS c"),
        num(1.0),
        "`x >= 16 AND x < 16` is empty — prune it"
    );
    // A plainly disjoint pair, as a control that pruning happens at all.
    assert_eq!(
        count("MATCH (v:N) WHERE v.x >= 17 AND (v.x < 16 OR v.x = 19) RETURN count(*) AS c"),
        num(1.0)
    );
    // `Ne` is a hole, not a bound: the function is conservative and keeps the disjunct, so 16, 18
    // and 19 all match.
    assert_eq!(
        count("MATCH (v:N) WHERE v.x >= 16 AND (v.x <> 17 OR v.x = 19) RETURN count(*) AS c"),
        num(3.0),
        "an `Ne` sibling must not prune anything"
    );
    // An `Eq` sibling contributes BOTH bounds, so `x = 16` against `x <= 16` is still satisfiable.
    assert_eq!(
        count("MATCH (v:N) WHERE v.x = 16 AND (v.x <= 16 OR v.x = 19) RETURN count(*) AS c"),
        num(1.0),
        "`x = 16 AND x <= 16` is satisfiable at 16"
    );
    // COMMUTATIVITY of the conjunction — the same question with the OR written first.
    assert_eq!(
        count("MATCH (v:N) WHERE (v.x <= 16 OR v.x = 19) AND v.x >= 16 RETURN count(*) AS c"),
        count("MATCH (v:N) WHERE v.x >= 16 AND (v.x <= 16 OR v.x = 19) RETURN count(*) AS c"),
        "the conjunction's operand order must not change the answer"
    );
}

#[test]
fn the_bound_pair_and_the_flip_tables_are_pinned_directly() {
    /*
     * Item 2581: `bounds_contradict`, `flip_range` and `flip_cmp` are named ZERO times in this file's
     * 79 tests — reached only through whole-plan assertions. The query rows in
     * `a_contradictory_bound_pair_prunes_only_an_unsatisfiable_disjunct` cover the pruning ANSWER;
     * these rows cover the predicates themselves, including the arms no query shape reaches.
     *
     * `flip_cmp` and `flip_range` are the SAME six-arm table written twice in this file (a third copy
     * is the `flip` closure in `exec/reverse.rs`'s `endpoint_range`, pinned at 2579). Per-site
     * mutation showed their coverage differs, so both are asserted and then asserted to AGREE.
     */
    use super::{bounds_contradict, flip_cmp, flip_range};
    use crate::ir::CompareOp::{Eq, Ge, Gt, Le, Lt, Ne};

    // THE CLOSED BOUNDARY: inclusive on both sides is satisfiable at the point; one exclusive side
    // empties it. This pair is the whole reason the comparator is `>` and not `>=`.
    assert!(
        !bounds_contradict((Ge, 5.0), (Le, 5.0)),
        "x >= 5 AND x <= 5 holds at 5"
    );
    assert!(
        bounds_contradict((Ge, 5.0), (Lt, 5.0)),
        "x >= 5 AND x < 5 is empty"
    );
    assert!(
        bounds_contradict((Gt, 5.0), (Le, 5.0)),
        "x > 5 AND x <= 5 is empty"
    );
    assert!(
        bounds_contradict((Gt, 5.0), (Lt, 5.0)),
        "x > 5 AND x < 5 is empty"
    );
    // A genuinely disjoint pair and an ordinary satisfiable one.
    assert!(bounds_contradict((Ge, 71.0), (Lt, 26.0)));
    assert!(!bounds_contradict((Ge, 5.0), (Le, 6.0)));
    // `Eq` contributes BOTH bounds, so it can contradict either side — and agree with itself.
    assert!(!bounds_contradict((Eq, 5.0), (Le, 5.0)));
    assert!(bounds_contradict((Eq, 5.0), (Lt, 5.0)));
    assert!(bounds_contradict((Eq, 5.0), (Gt, 5.0)));
    assert!(!bounds_contradict((Eq, 5.0), (Eq, 5.0)));
    assert!(
        bounds_contradict((Eq, 5.0), (Eq, 6.0)),
        "two different equalities cannot both hold"
    );
    // `Ne` is a HOLE, not a bound: conservative `false` whatever it is paired with.
    assert!(!bounds_contradict((Ne, 5.0), (Ge, 0.0)));
    assert!(
        !bounds_contradict((Ne, 5.0), (Eq, 5.0)),
        "conservative even where it could prove it"
    );
    /*
     * This row is the one that MATTERS, and the two above do not cover it: treating `Ne` as a bound
     * only changes a verdict when the hole sits OUTSIDE the other bound. With `x <> 5 AND x >= 17`,
     * reading the 5 as an upper bound invents the contradiction 17 > 5 and prunes a satisfiable
     * disjunct. Measured: without this row the `Ne` mutant survived the whole suite.
     */
    assert!(
        !bounds_contradict((Ne, 5.0), (Ge, 17.0)),
        "a hole below the lower bound must not read as an upper bound"
    );
    assert!(
        !bounds_contradict((Ne, 90.0), (Le, 17.0)),
        "and the same above an upper bound"
    );
    // SAME-DIRECTION pairs bound only one side, so nothing is provable.
    assert!(!bounds_contradict((Ge, 5.0), (Ge, 17.0)));
    assert!(!bounds_contradict((Lt, 5.0), (Le, 17.0)));
    // COMMUTATIVITY. The function folds both bounds into one interval, so the operand order cannot
    // matter — which is why swapping the call's arguments is a legitimately surviving mutant.
    for pair in [
        ((Ge, 5.0), (Le, 5.0)),
        ((Ge, 5.0), (Lt, 5.0)),
        ((Eq, 5.0), (Gt, 5.0)),
        ((Ne, 5.0), (Ge, 0.0)),
        ((Ge, 71.0), (Lt, 26.0)),
    ] {
        assert_eq!(
            bounds_contradict(pair.0, pair.1),
            bounds_contradict(pair.1, pair.0),
            "bounds_contradict must be symmetric in its arguments: {pair:?}"
        );
    }

    // THE FLIP TABLES. All six arms of each, including the two that must be IDENTITY.
    for (op, want) in [(Lt, Gt), (Gt, Lt), (Le, Ge), (Ge, Le), (Eq, Eq), (Ne, Ne)] {
        assert_eq!(flip_cmp(op), want, "flip_cmp({op:?})");
        assert_eq!(
            flip_cmp(flip_cmp(op)),
            op,
            "flipping twice is the identity: {op:?}"
        );
    }
    // The duplicate agrees on the four range ops, which is all `range_seek_target` ever hands it.
    for op in [Lt, Gt, Le, Ge] {
        assert_eq!(
            flip_range(op),
            flip_cmp(op),
            "the two flip tables must agree on {op:?}"
        );
    }
    /*
     * `flip_range`'s `Eq | Ne` arm returns its input and its own comment says `range_seek_target`
     * never reaches it, so there is no behavioural row for it here — only the invariant that it does
     * not CHANGE the operator, which is what keeps it safe if a caller ever does reach it.
     */
    assert_eq!(flip_range(Eq), Eq);
    assert_eq!(flip_range(Ne), Ne);
}

#[test]
fn the_pushdown_guards_refuse_a_constant_and_a_disjunction() {
    /*
     * Item 2582: the pushdown-safety family decides whether a conjunct may move BELOW an operator.
     * A false "pushable" either reads a slot that does not exist yet or raises where the query would
     * not, so the risk is asymmetric exactly as in 2581's pruning.
     *
     * TEN mutants, EIGHT caught — this is the best-covered code in the sweep so far, and its own
     * docstring records why: the two conditions of `pushable` are deliberately kept in ONE place
     * because splitting them across the precheck and the split let a mutation of either survive.
     * Measured failure counts, so a reader knows these were checked rather than skipped:
     *
     *      pushable: `refs_below` dropped                             140 failed
     *      pushable: `!can_raise` dropped                               3 failed
     *      right_pushable: the `can_raise` check dropped                1 failed
     *      right_pushable: `checked_sub(..).unwrap_or(MAX)` -> `saturating_sub`   10 failed
     *      right_pushable: the final `!= Some(usize::MAX)` dropped     19 failed
     *      any_pushable: `||` narrowed to `&&`                          1 failed
     *      split_pushable: the partition predicate inverted            56 failed
     *      split_pushable: the two halves SWAPPED                      56 failed
     *
     * The two that SURVIVED are both hazards the docstrings name in prose and nothing asserted —
     * rule lxxxviii: when a docstring names a hazard it avoids, that sentence is a test case.
     */
    // This module has `prop` but not `cmp`/`lit` (those live in `exec::tests`), so the two
    // comparisons are built directly.
    let eq_lit = |slot: usize, v: f64| Expr::Compare {
        op: CompareOp::Eq,
        left: Box::new(prop(slot, "k")),
        right: Box::new(Expr::Lit(Value::Num(v))),
    };
    let low = eq_lit(0, 1.0);
    let high = eq_lit(2, 1.0);

    /*
     * `right_pushable` requires at least one slot reference. Its docstring: "a constant predicate is
     * left to the left-side arm (which takes it, `refs_below` being vacuously true) instead of being
     * PUSHED TWICE." Dropping that guard is answer-equivalent — a non-raising filter applied twice
     * keeps the same TRUE rows — but doubles the work on every right row, so these rows pin the
     * `None` rather than an answer.
     */
    assert!(
        right_pushable(&Expr::Lit(Value::Bool(true)), 2).is_none(),
        "a bare constant has no slot reference and must not be pushed right as well as left"
    );
    assert!(
        right_pushable(
            &Expr::Compare {
                op: CompareOp::Eq,
                left: Box::new(Expr::Lit(Value::Num(1.0))),
                right: Box::new(Expr::Lit(Value::Num(1.0))),
            },
            2
        )
        .is_none(),
        "a constant COMPARISON is the same case"
    );
    // CONTROL: a genuinely right-only predicate IS pushed, and its remapped form reads slot 0 — the
    // VALUE is asserted, not merely that something came back.
    let shifted = right_pushable(&high, 2).expect("slot 2 with left_width 2 is right-only");
    assert_eq!(
        format!("{shifted:?}"),
        format!("{:?}", eq_lit(0, 1.0)),
        "the remap must rebase slot 2 onto the right input's slot 0"
    );
    // And a LEFT-side slot is refused by the same pass that builds the remap.
    assert!(
        right_pushable(&low, 2).is_none(),
        "slot 0 is a left slot at left_width 2"
    );

    /*
     * `any_pushable` asks about TOP-LEVEL CONJUNCTS. A disjunction is not a conjunct: one pushable
     * disjunct does not make the `Or` pushable, because the rows the `Or` admits include rows the
     * disjunct rejects. The `And` row below is what keeps the `Or` row from passing vacuously.
     */
    let and_mixed = Expr::And(Box::new(low.clone()), Box::new(high.clone()));
    let or_mixed = Expr::Or(Box::new(low.clone()), Box::new(high.clone()));
    assert!(
        any_pushable(&and_mixed, 2),
        "an AND with one low conjunct has something to push — the function's whole point"
    );
    assert!(
        !any_pushable(&or_mixed, 2),
        "an OR is not decomposed: one low disjunct does not make the disjunction pushable"
    );
    assert!(!pushable(&or_mixed, 2), "and the shared arm agrees");

    /*
     * THE PRECHECK'S SECOND HALF. `any_pushable`'s non-`And` arm calls `pushable`, which is
     * `refs_below && !can_raise`. Weakening it to `refs_below` alone SURVIVED the suite until this
     * row — exactly the failure its own docstring predicts: "splitting the rule across the precheck
     * and the split itself let a mutation of either survive, since the other still declined."
     * `split_pushable` still refuses the raising conjunct, so nothing is pushed and no answer moves.
     *
     * `2 % x` raises on `x = 0`, and it reads ONLY slot 0 — so `refs_below` is true and `!can_raise`
     * is the only thing saying no. That is asserted below, or the row would not test what it claims.
     */
    let raising = cmp(
        CompareOp::Eq,
        Expr::Arith {
            op: crate::ir::ArithOp::Rem,
            left: Box::new(Expr::Lit(Value::Num(2.0))),
            right: Box::new(prop(0, "x")),
        },
        Expr::Lit(Value::Num(1.0)),
    );
    assert!(
        refs_below(&raising, 2),
        "the fixture reads only slot 0 — refs_below cannot be the refuser"
    );
    assert!(
        !any_pushable(&raising, 2),
        "a raising conjunct is not pushable even when it reads low slots"
    );
    assert!(
        !any_pushable(
            &Expr::And(Box::new(raising.clone()), Box::new(high.clone())),
            2
        ),
        "nor inside an AND whose other conjunct is unpushable for a different reason"
    );
    // The split itself keeps the two halves straight on that same AND.
    let (below, above) = split_pushable(and_mixed, 2);
    assert_eq!(
        format!("{:?}", below),
        format!("{:?}", Some(low)),
        "the low conjunct goes below"
    );
    assert_eq!(
        format!("{:?}", above),
        format!("{:?}", Some(high)),
        "the high one stays above"
    );
}

#[test]
fn the_in_rewrite_keeps_three_valued_logic_and_refuses_an_empty_list() {
    /*
     * Item 2583: `normalize_pred` rewrites `x IN [lits]` into an OR-chain of equalities. Its
     * docstring makes two claims, and nothing asserted either.
     *
     * (1) "Identical 3VL — a NULL in the list makes a non-matching row UNKNOWN exactly as
     *     `x = NULL` (→ NULL) does inside the OR." The `NOT` row below is the one that tells
     *     three-valued logic from two-valued: every row except x = 2 is UNKNOWN, not TRUE.
     *
     * (2) The chain is built with `it.next().expect("non-empty")` behind an `!items.is_empty()`
     *     guard. Dropping that guard SURVIVED the whole suite, and `x IN []` is reachable — so the
     *     guard is the only thing between a valid query and an `expect` panic.
     *
     * The other seven mutants' verdicts, so a reader knows they were checked: the `Eq | Ne` guard
     * widened to the ordering ops 9 failed (the NaN wrong answer its docstring records is pinned),
     * `negate_op` dropped 6, `IsNull`'s flip dropped 2, the list cap 32 -> 1024 1, the
     * `slot_is_node` guard dropped 1.
     */
    let nd: String = (0..6)
        .map(|i| format!("{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"x\":{i}}}}}"))
        .collect::<Vec<_>>()
        .join("\n");
    let store = crate::ndjson::from_ndjson(&nd).unwrap();
    let count = |q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &store);
        let out = run(&plan, &store);
        assert_eq!(out.rows.len(), 1, "a count query returns one row: {q}");
        format!("{:?}", out.rows[0][0])
    };
    let num = |x: f64| format!("{:?}", Value::Num(x));

    // AN EMPTY LIST IS A VALID QUERY that matches nothing — and must not reach the `expect`.
    assert_eq!(
        count("MATCH (v:N) WHERE v.x IN [] RETURN count(*) AS c"),
        num(0.0),
        "`x IN []` matches nothing and must not panic"
    );
    // THREE-VALUED LOGIC. The positive row still matches; the negation of an UNKNOWN is UNKNOWN,
    // so the complement is EMPTY rather than "everything else".
    assert_eq!(
        count("MATCH (v:N) WHERE v.x IN [2] RETURN count(*) AS c"),
        num(1.0)
    );
    assert_eq!(
        count("MATCH (v:N) WHERE v.x IN [2, null] RETURN count(*) AS c"),
        num(1.0),
        "a NULL in the list does not stop the real member matching"
    );
    assert_eq!(
        count("MATCH (v:N) WHERE NOT (v.x IN [2, null]) RETURN count(*) AS c"),
        num(0.0),
        "every non-matching row is UNKNOWN, so NOT leaves nothing — 3VL, not 2VL"
    );
    // A CONTROL with no NULL in the list, where the complement IS everything else: without this
    // the row above could pass for the wrong reason (a NOT that always empties).
    assert_eq!(
        count("MATCH (v:N) WHERE NOT (v.x IN [2]) RETURN count(*) AS c"),
        num(5.0),
        "without a NULL the complement is the other five rows"
    );

    /*
     * TWO CANONICALIZATIONS WHOSE ONLY OBSERVABLE IS THE PLAN, so they are asserted on
     * `normalize_pred` directly rather than through an answer.
     */
    let input = Plan::Scan {
        label: Some("N".to_string()),
    };
    let eq2 = Expr::Compare {
        op: CompareOp::Eq,
        left: Box::new(prop(0, "x")),
        right: Box::new(Expr::Lit(Value::Num(2.0))),
    };
    /*
     * `NOT NOT x` collapses to `x`, so a doubly-negated spelling still reaches the same plan —
     * the equivalent-spellings rule. The ANSWER is identical either way, which is why this row
     * looks at the canonical form.
     *
     * THE OPERATOR MATTERS, and getting it wrong is how this row first passed vacuously: with an
     * EQUALITY inside, the collapse happens through the `NOT (l = r) -> l <> r` rule instead
     * (`NOT(x=2)` normalizes to `x<>2`, and the outer `NOT` negates it back), so removing the
     * `NOT NOT` arm changed nothing. An ORDERING comparison is the shape that needs it: the
     * negate rule refuses `>=` (the NaN hazard), so the inner `NOT` survives as a `Not` and only
     * the double-negation arm can collapse it.
     */
    let ge2 = Expr::Compare {
        op: CompareOp::Ge,
        left: Box::new(prop(0, "x")),
        right: Box::new(Expr::Lit(Value::Num(2.0))),
    };
    assert_eq!(
        format!(
            "{:?}",
            normalize_pred(Expr::Not(Box::new(ge2.clone())), &input)
        ),
        format!("{:?}", Expr::Not(Box::new(ge2.clone()))),
        "the negate rule must REFUSE an ordering op, or the row below tests the wrong arm"
    );
    let double_neg = Expr::Not(Box::new(Expr::Not(Box::new(ge2.clone()))));
    assert_eq!(
        format!("{:?}", normalize_pred(double_neg, &input)),
        format!("{:?}", ge2),
        "NOT NOT must collapse, or the doubly-negated spelling costs more than the plain one"
    );
    // The equality spelling collapses too, by the other route — kept as a control.
    let double_neg_eq = Expr::Not(Box::new(Expr::Not(Box::new(eq2.clone()))));
    assert_eq!(
        format!("{:?}", normalize_pred(double_neg_eq, &input)),
        format!("{:?}", eq2)
    );

    /*
     * THE EMPTY LIST, ASSERTED ON THE FUNCTION. The query row above does not reach this guard —
     * `x IN []` is answered before `normalize_pred` sees it (measured: the query returns 0 rows
     * with the guard removed, so something upstream handles it). The guard is still the only
     * thing standing between an empty list and `it.next().expect("non-empty")`, and
     * `normalize_pred` has other callers, so the row that pins it calls the function directly.
     */
    let empty_in = Expr::In {
        needle: Box::new(prop(0, "x")),
        haystack: Box::new(Expr::List { items: vec![] }),
    };
    assert!(
        matches!(normalize_pred(empty_in, &input), Expr::In { .. }),
        "an empty list must come back as an `In`, not reach the non-empty `expect`"
    );
    // An EXPENSIVE needle is left as an `In`: expanding it would evaluate the call once per
    // element instead of once per row. The cheap-needle control shows the rewrite does fire.
    let costly = Expr::In {
        needle: Box::new(Expr::Call {
            name: "upper".to_string(),
            args: vec![prop(0, "k")],
        }),
        haystack: Box::new(Expr::List {
            items: vec![Expr::Lit(Value::Num(1.0)), Expr::Lit(Value::Num(2.0))],
        }),
    };
    assert!(
        matches!(normalize_pred(costly, &input), Expr::In { .. }),
        "an expensive needle must not be duplicated into one OR-arm per element"
    );
    let cheap = Expr::In {
        needle: Box::new(prop(0, "x")),
        haystack: Box::new(Expr::List {
            items: vec![Expr::Lit(Value::Num(1.0)), Expr::Lit(Value::Num(2.0))],
        }),
    };
    assert!(
        matches!(normalize_pred(cheap, &input), Expr::Or(..)),
        "a cheap needle DOES expand, or the row above proves nothing"
    );
}

#[test]
fn only_a_prefix_predicate_seeds_a_prefix_interval() {
    /*
     * Item 2584: `prefix_seek_target` turns `starts_with(n.k, 'p')` into a `[p, succ(p))` range seek.
     * Its name guard is the ONLY thing stopping `contains` and `ends_with` — same shape, same arity,
     * same literal type — from being seeded the same way, and that is a WRONG ANSWER: the interval
     * covers only the strings that START with the literal, and the residual filter cannot recover
     * the ones that merely contain or end with it.
     *
     * MEASURED with the guard dropped: `contains(k, 'qx')` and `ends_with(k, 'qx')` each return 5
     * instead of 10. The fixture is built for it — `qx` prefixes exactly 5 of 100 rows (0.05, right
     * on `INTERVAL_SEEK_MAX_FRACTION`, so the seed is admitted) while five MORE rows end with it.
     *
     * A first attempt used a 4-value fixture where `contains` covered 50% of rows; the FRACTION GATE
     * declined the seed and the answer never moved. A mutant that does not move an answer may mean
     * the fixture never reached the code.
     *
     * `prefix_upper`'s own hazards are already pinned elsewhere (byte-vs-character increment 1
     * failure, the `+1` bump 1, `char::from_u32` 1, the empty-prefix `None` 2), and `seek_cap`'s arm
     * order 1 and its collapse 2 — so this test adds only what was missing.
     */
    let mut lines = Vec::new();
    for i in 0..100 {
        let k = if i < 5 {
            "qx".to_string()
        } else if i < 10 {
            "aqx".to_string()
        } else if i < 20 {
            format!("mm{i}")
        } else {
            format!("zz{i}")
        };
        lines.push(format!(
            "{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"k\":\"{k}\"}}}}"
        ));
    }
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_range_index("k");
    let count = |st: &Store, q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), st);
        let out = run(&plan, st);
        assert_eq!(out.rows.len(), 1, "a count query returns one row: {q}");
        format!("{:?}", out.rows[0][0])
    };
    let num = |x: f64| format!("{:?}", Value::Num(x));

    // The prefix itself: the five rows that START with `qx`.
    assert_eq!(
        count(
            &st,
            "MATCH (v:N) WHERE starts_with(v.k, 'qx') RETURN count(*) AS c"
        ),
        num(5.0)
    );
    // The two predicates the name guard must keep OUT of the prefix seek. Ten rows each, because
    // `aqx` contains and ends with `qx` without starting with it.
    assert_eq!(
        count(
            &st,
            "MATCH (v:N) WHERE contains(v.k, 'qx') RETURN count(*) AS c"
        ),
        num(10.0),
        "`contains` must not be seeded as a prefix — the interval would miss `aqx`"
    );
    assert_eq!(
        count(
            &st,
            "MATCH (v:N) WHERE ends_with(v.k, 'qx') RETURN count(*) AS c"
        ),
        num(10.0),
        "nor `ends_with`, which has the same shape and arity"
    );

    /*
     * THE FRACTION CAP, asserted directly. Its three mutants (`.min` -> `.max`, `<=` -> `<`, and
     * dropping the cap entirely) are all answer-equivalent — the seed is an optimization over a
     * correct filter — so the only way to pin the threshold is to call the predicate (rule lxxxi).
     * `qx` covers 5 of 100 = 0.05, exactly at the cap; `zz` covers 90.
     */
    assert!(
        prefix_interval(
            &Expr::Call {
                name: "starts_with".to_string(),
                args: vec![prop(0, "k"), Expr::Lit(Value::Str("qx".into()))],
            },
            &st
        )
        .is_some(),
        "a prefix covering 5% is at the cap and must seed"
    );
    assert!(
        prefix_interval(
            &Expr::Call {
                name: "starts_with".to_string(),
                args: vec![prop(0, "k"), Expr::Lit(Value::Str("zz".into()))],
            },
            &st
        )
        .is_none(),
        "a prefix covering 80% must NOT seed — the scan wins"
    );
    /*
     * THE `.min` IS LOAD-BEARING, and this is the row that shows it. The cap is
     * `INTERVAL_SEEK_MAX_FRACTION.min(seek_cap(..))` = min(0.05, 0.154) = 0.05 for an ordinary
     * string column. A prefix covering 10% therefore DECLINES — but it sits BELOW `seek_cap`, so
     * swapping `.min` for `.max` would admit it. Without a fraction between the two constants that
     * mutant survives, which is how this row came to exist.
     */
    assert!(
        prefix_interval(
            &Expr::Call {
                name: "starts_with".to_string(),
                args: vec![prop(0, "k"), Expr::Lit(Value::Str("mm".into()))],
            },
            &st
        )
        .is_none(),
        "10% is above the INTERVAL cap (0.05) though below seek_cap (0.154) — `.min`, not `.max`"
    );
}

#[test]
fn an_edge_interval_reads_the_same_in_every_spelling() {
    /*
     * Item 2584: `interval_side` classifies one conjunct of `e.lo <= X AND e.hi >= Y` as the LO or HI
     * axis of an `IntervalExpand`, "including the mirrored spellings (`bound >= prop`,
     * `bound <= prop`)" — it flips the operator with `flip_cmp` when the property is on the right.
     *
     * Dropping that flip is a WRONG ANSWER, not a cost: `5 >= e.lo` then reads as `lo >= 5`, the HI
     * axis instead of the LO, and the mirrored query returns 0 of 5 rows. MEASURED. This is the
     * mirror class of 2579/2580, except that there the seed was an optimization over a correct
     * filter while here the recognizer's output IS the row source.
     *
     * All three forms are needed (rule xci): both conjuncts direct, both mirrored, and ONE OF EACH.
     * The mixed row passes in every arm, which is what makes it the control proving the fixture
     * reaches this code at all — a node-property query does not, because this reads an EDGE slot
     * behind an interval index.
     */
    let mut lines = Vec::new();
    for i in 0..8 {
        lines.push(format!(
            "{{\"id\":\"v{i}\",\"labels\":[\"N\"],\"props\":{{}}}}"
        ));
    }
    for i in 0..8 {
        lines.push(format!(
            "{{\"from\":\"v{}\",\"to\":\"v{}\",\"id\":\"e{i}\",\"labels\":[\"R\"],\"props\":{{\"lo\":{i},\"hi\":{}}}}}",
            i,
            (i + 1) % 8,
            i + 4
        ));
    }
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_interval_index("lo", "hi");
    assert!(
        st.has_interval_index("lo", "hi"),
        "without the interval index the rows below never reach `interval_side`"
    );

    // Edge i has lo = i and hi = i + 4, so `lo <= 5 AND hi >= 5` holds for i in 1..=5 — five edges,
    // hand-computed.
    let count = |q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &st);
        let out = run(&plan, &st);
        format!("{:?}", out.rows[0][0])
    };
    let want = format!("{:?}", Value::Num(5.0));
    assert_eq!(
        count("MATCH (a:N)-[e:R]->(b) WHERE e.lo <= 5 AND e.hi >= 5 RETURN count(*) AS c"),
        want,
        "both conjuncts direct"
    );
    assert_eq!(
        count("MATCH (a:N)-[e:R]->(b) WHERE 5 >= e.lo AND 5 <= e.hi RETURN count(*) AS c"),
        want,
        "both conjuncts MIRRORED — the flip is load-bearing, not cosmetic"
    );
    assert_eq!(
        count("MATCH (a:N)-[e:R]->(b) WHERE e.lo <= 5 AND 5 <= e.hi RETURN count(*) AS c"),
        want,
        "one of each: passes in every arm, so it is the control that the fixture reaches the code"
    );
}

/// The 10-node fixture item 2585's rows share: `k` is `'hit'` twice, `date '2024-01-05'` twice,
/// the list `[1,2]` twice, and `'other'` four times, with a hash index on `k`.
///
/// Under 4096 live nodes `multi_seek_worth_it` skips its fraction gate entirely, so a small graph
/// always seeds — which is what keeps these rows about the RECOGNIZER rather than about cost.
fn multi_seek_store() -> Store {
    let mut lines = Vec::new();
    for i in 0..10 {
        let k = match i {
            0 | 1 => "\"hit\"".to_string(),
            2 | 3 => "{\"@date\":\"2024-01-05\"}".to_string(),
            4 | 5 => "[1,2]".to_string(),
            _ => "\"other\"".to_string(),
        };
        lines.push(format!(
            "{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"k\":{k}}}}}"
        ));
    }
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_index("k");
    st
}

#[test]
fn a_multi_value_seed_costs_the_same_at_32_items_and_at_33() {
    /*
     * Item 2585. `multi_eq_target` accepts TWO spellings of one question — `x IN [literals]` and a
     * same-key `=`-OR-chain — because `normalize_pred` rewrites the first into the second at
     * `items.len() <= 32` and leaves it as an `Expr::In` above that. Handling only one would make
     * the item COUNT a plan boundary, which is this engine's founding bug class.
     *
     * MEASURED with the `Expr::In` arm declined: a 32-item list still seeds with 32 `IndexSeek`s
     * while a 33-item list falls to a `Scan` — the SAME ANSWER, so no correctness test can see it.
     * The route is the only observable, which is why these rows read the plan.
     *
     * Rule xciii: every guard on the un-rewritten path is reachable only ABOVE the normalization's
     * threshold, so a short-list fixture measures nothing here.
     */
    let st = multi_seek_store();
    let fill = |n: usize| {
        (0..n)
            .map(|j| format!("'f{j}'"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let route = |q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &st);
        let d = format!("{plan:?}");
        let out = run(&plan, &st);
        (
            d.matches("IndexSeek").count(),
            d.matches("Scan").count(),
            format!("{:?}", out.rows[0][0]),
        )
    };
    let two = format!("{:?}", Value::Num(2.0));

    // 32 items: rewritten to an OR-chain, and seeded through the `Or` arm.
    let (seeks32, scans32, rows32) = route(&format!(
        "MATCH (v:N) WHERE v.k IN ['hit', {}] RETURN count(*) AS c",
        fill(31)
    ));
    // 33 items: stays an `Expr::In`, and must seed just the same.
    let (seeks33, scans33, rows33) = route(&format!(
        "MATCH (v:N) WHERE v.k IN ['hit', {}] RETURN count(*) AS c",
        fill(32)
    ));

    assert_eq!(
        (rows32.as_str(), rows33.as_str()),
        (two.as_str(), two.as_str())
    );
    assert_eq!(
        (seeks32, scans32),
        (32, 0),
        "the 32-item spelling seeds one arm per value"
    );
    assert_eq!(
        (seeks33, scans33),
        (33, 0),
        "and so does the 33-item spelling — not a boundary"
    );
}

#[test]
fn an_unseekable_value_declines_the_whole_multi_seed_rather_than_dropping_it() {
    /*
     * Item 2585: `multi_eq_target` restricts values to the kinds an index bucket keys cleanly —
     * `Bool`, `Str`, a FINITE `Num` — and DECLINES on anything else, because dropping one arm
     * would return fewer rows. Its output IS the row source (a `UNION ALL` of seeks replacing the
     * `Scan + Filter`), so a dropped arm is a wrong answer, not a cost (rule xci).
     *
     * MEASURED with the decline turned into a drop: this query returns 2 rows instead of 4 — the
     * date is removed from the list, 32 arms are built, and the two nodes whose `k` IS that date
     * are never visited.
     *
     * The shape is narrow in two ways that cost two probe rounds (rules xciii and xciv):
     *   - at 32 items or fewer the list is already an OR-chain, and a drop there leaves ONE value,
     *     which `multi_seek_worth_it`'s `len() < 2` floor declines anyway — so the fixture must sit
     *     ABOVE 32;
     *   - `IN ['hit', {a: 1}]` and `IN ['hit', [1, 2]]` do not fold to a `Lit(List(..))` at all, so
     *     the per-value check never runs on them. A TEMPORAL literal does fold, and is the one
     *     spelling that reaches it.
     */
    let st = multi_seek_store();
    let fill = (0..31)
        .map(|j| format!("'f{j}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let q =
        format!("MATCH (v:N) WHERE v.k IN ['hit', {fill}, date '2024-01-05'] RETURN count(*) AS c");
    let plan = crate::opt::optimize_indexed(crate::gql::parse(&q).unwrap(), &st);
    let d = format!("{plan:?}");
    let out = run(&plan, &st);

    // Four rows: the two `'hit'` nodes and the two whose `k` is that date. Hand-computed.
    assert_eq!(
        format!("{:?}", out.rows[0][0]),
        format!("{:?}", Value::Num(4.0))
    );
    assert_eq!(
        (d.matches("IndexSeek").count(), d.matches("Scan").count()),
        (0, 1),
        "the unseekable arm must decline the rewrite outright, leaving the scan to answer it"
    );

    // The CONTROL that this fixture reaches the rewrite at all: the same list with the date
    // replaced by an ordinary string seeds every arm. Without it a broken recognizer that declined
    // EVERYTHING would pass the assertion above.
    let ok = format!("MATCH (v:N) WHERE v.k IN ['hit', {fill}, 'zz'] RETURN count(*) AS c");
    let plan_ok = crate::opt::optimize_indexed(crate::gql::parse(&ok).unwrap(), &st);
    assert_eq!(
        format!("{plan_ok:?}").matches("IndexSeek").count(),
        33,
        "control: an all-seekable 33-item list DOES take the union route"
    );
}

#[test]
fn the_multi_value_recognizer_pins_its_per_value_policy_directly() {
    /*
     * Item 2585: three of `multi_eq_target`'s claims cannot be reached through a query, so they get
     * direct rows (rule lxxxix).
     *
     * NaN is the clearest case: the engine has no NaN literal — `0.0/0.0` RAISES "division by
     * zero" rather than producing one — so no query can carry a NaN into an `IN` list. The guard is
     * still load-bearing for any future producer, and its reason is specific: `group_key` puts two
     * NaNs in one bucket where `=` makes NaN equal to nothing, so a NaN arm would select rows that
     * `Scan + Filter` rejects.
     *
     * MEASURED: admitting NaN survives the whole suite, as does the `len() < 2` floor being
     * widened to `< 1` (which the function's own comment already documents as defensive and
     * unreachable — that still holds). The dedup, the NULL skip and the same-key guard are each
     * caught by exactly one existing test; these rows name them so the catch is no longer
     * anonymous.
     */
    let in_list = |items: Vec<Value>| Expr::In {
        needle: Box::new(prop(0, "k")),
        haystack: Box::new(Expr::Lit(Value::List(items))),
    };
    let date = Value::Temporal(crate::temporal::Temporal::Date(
        crate::temporal::Date::parse("2024-01-05").unwrap(),
    ));
    let vals = |p: &Expr| {
        multi_eq_target(p).map(|(k, vs)| {
            (
                k,
                vs.iter()
                    .map(|v| format!("{v:?}"))
                    .collect::<Vec<_>>()
                    .join(","),
            )
        })
    };

    // The seekable kinds, and that the key comes back with them.
    assert_eq!(
        vals(&in_list(vec![
            Value::Num(1.0),
            Value::Str("a".into()),
            Value::Bool(true)
        ])),
        Some((
            "k".to_string(),
            format!(
                "{:?},{:?},{:?}",
                Value::Num(1.0),
                Value::Str("a".into()),
                Value::Bool(true)
            )
        ))
    );
    // DEDUP: a value appearing twice must not become two arms — the union concatenates without
    // deduping, so a matching vertex would be emitted twice.
    assert_eq!(
        vals(&in_list(vec![
            Value::Num(1.0),
            Value::Num(1.0),
            Value::Num(2.0)
        ])),
        Some((
            "k".to_string(),
            format!("{:?},{:?}", Value::Num(1.0), Value::Num(2.0))
        ))
    );
    // NULL is DROPPED, not declined: `k = null` is UNKNOWN and a `Filter` keeps only TRUE, so the
    // arm contributes no rows either way. Paired with the same shape minus the null (rule 2583).
    assert_eq!(
        vals(&in_list(vec![
            Value::Num(1.0),
            Value::Null,
            Value::Num(2.0)
        ])),
        vals(&in_list(vec![Value::Num(1.0), Value::Num(2.0)])),
    );
    // A NON-FINITE number is refused outright, and so is a temporal — the direct twin of the
    // wrong answer the query-level test above measures.
    assert!(
        vals(&in_list(vec![Value::Num(1.0), Value::Num(f64::NAN)])).is_none(),
        "NaN"
    );
    assert!(
        vals(&in_list(vec![Value::Num(f64::INFINITY), Value::Num(1.0)])).is_none(),
        "inf"
    );
    assert!(
        vals(&in_list(vec![Value::Str("a".into()), date])).is_none(),
        "a temporal"
    );
    // An OR-chain over TWO DIFFERENT keys is not one seek set.
    let mixed = Expr::Or(
        Box::new(cmp(CompareOp::Eq, prop(0, "k"), Expr::Lit(Value::Num(1.0)))),
        Box::new(cmp(CompareOp::Eq, prop(0, "j"), Expr::Lit(Value::Num(2.0)))),
    );
    assert!(vals(&mixed).is_none(), "two keys cannot share one seek set");
    // CONTROL: the same chain on ONE key is accepted, so the row above is not vacuous.
    let same = Expr::Or(
        Box::new(cmp(CompareOp::Eq, prop(0, "k"), Expr::Lit(Value::Num(1.0)))),
        Box::new(cmp(CompareOp::Eq, prop(0, "k"), Expr::Lit(Value::Num(2.0)))),
    );
    assert_eq!(
        vals(&same),
        Some((
            "k".to_string(),
            format!("{:?},{:?}", Value::Num(1.0), Value::Num(2.0))
        )),
        "and the OR spelling must agree with the IN spelling of the same question"
    );
    // THE SPELLING PAIR, asserted against each other (rules lxxxiv/lxxxv).
    assert_eq!(
        vals(&same),
        vals(&in_list(vec![Value::Num(1.0), Value::Num(2.0)]))
    );
}

/// A hand-built `n`-hop chain over a labelled `Scan`, with an optional predicate above each hop.
///
/// Item 2586 builds these directly because the guards under test sit on shapes the ordinary
/// pipeline does not hand to `split_chain`: `split_candidates` never proposes an out-of-range pivot. A direct plan is the only way to reach them (rule lxxxix).
fn chain_plan(seed_label: Option<&str>, hops: usize, above: &[(usize, Expr)]) -> Plan {
    let mut out = Plan::Scan {
        label: seed_label.map(str::to_string),
    };
    for h in 0..hops {
        out = Plan::Expand {
            input: Box::new(out),
            from: h,
            dir: crate::ir::Dir::Out,
            edge_label: vec!["T".to_string()],
            bind_edge: false,
            double_loops: false,
        };
        if let Some((_, p)) = above.iter().find(|(slot, _)| *slot == h + 1) {
            out = Plan::Filter {
                input: Box::new(out),
                pred: p.clone(),
            };
        }
    }
    out
}

/// `slot.k > bound` — the shape a seed can be built from, so a pivot carrying it is seedable.
fn gt(slot: usize, bound: f64) -> Expr {
    cmp(CompareOp::Gt, prop(slot, "k"), Expr::Lit(Value::Num(bound)))
}

#[test]
fn the_interior_split_seeds_the_pivot_and_walks_both_ways() {
    /*
     * Item 2586: `split_chain`'s whole purpose, asserted as a route and an answer at once.
     *
     * `MATCH (a:L)-[:T]->(b:M)-[:T]->(c:N) WHERE b.k > 55` cannot be helped by reversing the chain —
     * whichever end you start from, the predicate is in the interior. Splitting at `b` seeds it from
     * the range index, walks BACKWARDS to `a` (the left hops flipped), then FORWARDS to `c`.
     *
     * The branch mechanics are already well defended — unflipping the left hops fails 13 tests,
     * giving the right branch a raw slot number fails 7, walking the left hops forwards fails 3 —
     * so this row is here for the SHAPE as a contract, not to catch an unguarded mutant. It is the
     * only place the 40-line docstring's claim is written down as a test.
     */
    let mut lines = Vec::new();
    for i in 0..60 {
        lines.push(format!(
            "{{\"id\":\"a{i}\",\"labels\":[\"L\"],\"props\":{{}}}}"
        ));
        lines.push(format!(
            "{{\"id\":\"b{i}\",\"labels\":[\"M\"],\"props\":{{\"k\":{i}}}}}"
        ));
        lines.push(format!(
            "{{\"id\":\"c{i}\",\"labels\":[\"N\"],\"props\":{{}}}}"
        ));
    }
    for i in 0..60 {
        lines.push(format!("{{\"from\":\"a{i}\",\"to\":\"b{i}\",\"id\":\"e{i}\",\"labels\":[\"T\"],\"props\":{{}}}}"));
        lines.push(format!("{{\"from\":\"b{i}\",\"to\":\"c{i}\",\"id\":\"f{i}\",\"labels\":[\"T\"],\"props\":{{}}}}"));
    }
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_range_index("k");
    assert_eq!(
        (st.live_node_count(), st.edge_count()),
        (180, 120),
        "the fixture ingested"
    );

    let q = "MATCH (a:L)-[:T]->(b:M)-[:T]->(c:N) WHERE b.k > 55 RETURN count(*) AS n";
    let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &st);
    let d = format!("{plan:?}");
    let out = run(&plan, &st);

    // b56..b59 each carry one a and one c — four paths, hand-computed.
    assert_eq!(
        format!("{:?}", out.rows[0][0]),
        format!("{:?}", Value::Num(4.0))
    );
    // The seed is the PIVOT's own index, with the pivot's label lifted onto it.
    assert!(
        d.contains("RangeSeek { label: Some(\"M\"), key: \"k\""),
        "the middle node must become the seed: {d}"
    );
    assert_eq!(d.matches("Scan").count(), 0, "nothing is left scanning");
    // The left branch is one flipped hop out of the seed; the right branch expands the SEED slot
    // again, which is what makes an interior split two branches rather than a line.
    assert_eq!(
        d.matches("dir: In").count(),
        1,
        "exactly the left hop is flipped"
    );
    assert_eq!(
        d.matches("from: 0").count(),
        2,
        "both branches leave the seed slot"
    );
}

#[test]
fn the_split_declines_an_out_of_range_pivot_and_keeps_every_start_constraint() {
    /*
     * Item 2586: `split_chain`'s bound is unreachable through the ordinary pipeline, so it is
     * asserted against hand-built plans (rule lxxxix).
     *
     * The `at > far` bound is NOT a wrong-answer guard — `by_slot` is sized `far + 1`, so without
     * it `by_slot[at]` is an out-of-bounds index and the optimizer panics. `split_candidates` only
     * ever proposes `1..=far`, which is why the whole suite survives its removal.
     */
    // One hop, a pivot predicate on slot 1: the shape that DOES split.
    let ok = chain_plan(None, 1, &[(1, gt(1, 5.0))]);
    assert!(
        split_chain(ok.clone(), 1).is_some(),
        "control: a one-hop split is accepted"
    );

    // `at` beyond the chain's length. Without the bound this indexes past `by_slot`.
    assert!(
        split_chain(ok.clone(), 2).is_none(),
        "a pivot past the far end must decline"
    );
    assert!(
        split_chain(ok.clone(), 9).is_none(),
        "and so must one far past it"
    );
    // Slot 0 is the seed already, never a pivot.
    assert!(split_chain(ok, 0).is_none(), "slot 0 is already the seed");

    /*
     * Slot 0 is the one slot that can carry several constraints: the `Scan`'s label, a filter over the
     * `Scan`, and a top-level predicate. All three travel with it (item 3772); losing one is a wrong
     * answer.
     */
    let Plan::Expand {
        from,
        dir,
        edge_label,
        ..
    } = chain_plan(Some("L"), 1, &[])
    else {
        panic!("a one-hop chain is an Expand");
    };
    let three = Plan::Filter {
        input: Box::new(Plan::Filter {
            input: Box::new(Plan::Expand {
                input: Box::new(Plan::Filter {
                    input: Box::new(Plan::Scan {
                        label: Some("L".to_string()),
                    }),
                    pred: gt(0, 2.0),
                }),
                from,
                dir,
                edge_label,
                bind_edge: false,
                double_loops: false,
            }),
            pred: gt(1, 5.0),
        }),
        pred: gt(0, 1.0),
    };
    let (out, _) = split_chain(three, 1).expect("the start node's constraints merge");
    let Plan::Filter { pred, .. } = out else {
        panic!("the start node's constraints end up above the hop");
    };
    let label = Expr::IsLabeled {
        slot: 1,
        labels: vec!["L".to_string()],
    };
    let and = |a: Expr, b: Expr| Expr::And(Box::new(a), Box::new(b));
    assert_eq!(
        format!("{pred:?}"),
        format!("{:?}", and(and(label, gt(1, 2.0)), gt(1, 1.0)))
    );
}

/// `n` nodes `:L {v, k}`, one edge from each to a `:M {k}` node; `k` on the `M` side is `0..m`, each once.
fn filtered_start_store(n: usize, m: usize) -> crate::store::Store {
    let mut lines = Vec::new();
    for i in 0..m {
        lines.push(format!(
            "{{\"id\":\"b{i}\",\"labels\":[\"M\"],\"props\":{{\"k\":{i}}}}}"
        ));
    }
    for i in 0..n {
        lines.push(format!(
            "{{\"id\":\"a{i}\",\"labels\":[\"L\"],\"props\":{{\"v\":{}}}}}",
            i % 3
        ));
    }
    for i in 0..n {
        lines.push(format!(
            "{{\"from\":\"a{i}\",\"to\":\"b{}\",\"id\":\"e{i}\",\"labels\":[\"T\"],\"props\":{{}}}}",
            i % m
        ));
    }
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_index("k");
    st.create_range_index("k");
    assert_eq!((st.live_node_count(), st.edge_count()), (n + m, n));
    st
}

#[test]
fn a_filter_on_the_start_node_does_not_stop_the_far_end_from_seeding() {
    // Item 3772: "my open tasks". The filter cannot use an index, the far end can.
    let route = |st: &crate::store::Store, q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), st);
        let out = run(&plan, st);
        let d = format!("{plan:?}");
        (d.contains("Seek"), format!("{:?}", out.rows[0][0]))
    };
    let count = |n: f64| format!("{:?}", Value::Num(n));

    // 6,000 nodes, so the limit counts. b7 has 100 edges (a7, a1007, ...), a third of them with v = 0.
    let big = filtered_start_store(5_000, 1_000);
    let q = |far: &str| {
        format!("MATCH (a:L)-[:T]->(b:M) WHERE a.v <> 0 AND {far} RETURN count(*) AS n")
    };
    let kept = |hit: &dyn Fn(usize) -> bool| {
        (0..5_000).filter(|i| i % 3 != 0 && hit(i % 1_000)).count() as f64
    };
    assert_eq!(route(&big, &q("b.k = 7")), (true, count(kept(&|k| k == 7))));
    // 20 of 6,000 nodes: inside the limit of 0.5%. 60 of 6,000: over it, though an unfiltered start
    // still turns around there.
    assert_eq!(
        route(&big, &q("b.k < 20")),
        (true, count(kept(&|k| k < 20)))
    );
    assert_eq!(
        route(&big, &q("b.k < 60")),
        (false, count(kept(&|k| k < 60)))
    );
    assert_eq!(
        route(
            &big,
            "MATCH (a:L)-[:T]->(b:M) WHERE b.k < 60 RETURN count(*) AS n"
        ),
        (true, count(300.0))
    );
    // A bound the planner cannot measure is not worth the risk when the start has a filter.
    let unbound = |filter: &str| {
        let q = format!("MATCH (a:L)-[:T]->(b:M) WHERE {filter} b.k < $x RETURN count(*) AS n");
        let plan = crate::gql::parse_prepared(&q).unwrap();
        format!("{:?}", crate::opt::optimize_indexed(plan, &big)).contains("dir: In")
    };
    assert!(unbound(""), "control: with no filter the label decides");
    assert!(!unbound("a.v <> 0 AND"));

    // Too small for the choice to matter: the ordinary limit, 15.4%.
    let small = filtered_start_store(200, 100);
    let kept = (0..200).filter(|i| i % 3 != 0 && i % 100 < 6).count() as f64;
    assert_eq!(route(&small, &q("b.k < 6")), (true, count(kept)));
}

#[test]
fn the_pivot_candidates_come_back_far_end_first_and_never_slot_zero() {
    /*
     * Item 2586: `split_candidates` returns the slots that could be re-seeded, FAR END FIRST, and
     * its docstring argues why the order is load-bearing rather than arbitrary: re-seeding at the
     * far end leaves the chain LINEAR, which every count/degree fast path recognizes, while an
     * interior split gives the seed two branches and some of those paths decline it. So the order
     * is a route choice — answer-equivalent, and invisible to any query-level test (rule lxxxi).
     *
     * MEASURED: reversing the order survives the whole suite, and so does admitting slot 0. The
     * second is absorbed by the consumer — `best_pivot` `continue`s past any candidate
     * `split_chain` declines, and `at == 0` always declines — so it costs one failed attempt and
     * changes nothing observable. Both are pinned here instead.
     */
    let slots = |p: &Plan| {
        split_candidates(p)
            .into_iter()
            .map(|(s, _)| s)
            .collect::<Vec<_>>()
    };

    // Three hops, a predicate above each: every interior slot is a candidate, far end first.
    let three = chain_plan(
        Some("L"),
        3,
        &[(1, gt(1, 1.0)), (2, gt(2, 2.0)), (3, gt(3, 3.0))],
    );
    assert_eq!(slots(&three), vec![3, 2, 1], "far end first, then inward");

    // A TOP-LEVEL predicate is attributed to the one slot it reads — and slot 0 is excluded, so a
    // seed-slot predicate yields NO candidate at all rather than an unusable one.
    let top_mid = Plan::Filter {
        input: Box::new(chain_plan(Some("L"), 2, &[])),
        pred: gt(1, 1.0),
    };
    assert_eq!(
        slots(&top_mid),
        vec![1],
        "a top predicate lands on the slot it reads"
    );
    let top_seed = Plan::Filter {
        input: Box::new(chain_plan(Some("L"), 2, &[])),
        pred: gt(0, 1.0),
    };
    assert_eq!(
        slots(&top_seed),
        Vec::<usize>::new(),
        "slot 0 is never a candidate"
    );

    // A predicate reading TWO slots belongs to no single slot, so it is not a candidate either.
    let spans = Plan::Filter {
        input: Box::new(chain_plan(Some("L"), 2, &[])),
        pred: Expr::And(Box::new(gt(1, 1.0)), Box::new(gt(2, 2.0))),
    };
    assert_eq!(
        slots(&spans),
        Vec::<usize>::new(),
        "a two-slot predicate pins no pivot"
    );
    // CONTROL: a pattern with no predicates at all has no pivots, and one that is not a chain
    // returns an empty list rather than panicking.
    assert_eq!(slots(&chain_plan(Some("L"), 2, &[])), Vec::<usize>::new());
    assert_eq!(slots(&Plan::Scan { label: None }), Vec::<usize>::new());
}

#[test]
fn the_cost_model_prices_both_spellings_of_one_bound_alike() {
    /*
     * Item 2587: `seed_fraction_of` prices whichever conjunct would seed, and accepts the MIRRORED
     * spelling by flipping the operator. Its own comment says why — "the equivalent-spellings rule
     * applies to the COST model too, not just to which plan is chosen" — and nothing asserted it.
     *
     * MEASURED with the flip removed: `5 > v.k` prices `None` where `v.k < 5` prices Some(0.05),
     * because the mirror is read as `k > 5` and `seed_fraction`'s cap refuses it. No answer moves,
     * so neither the 1414 unit tests nor `rewrite_fuzz` at 500,000 seeds can see it — but a `None`
     * sends `orient_is_worth_it` to its blunt label-only fallback instead of the measured decision,
     * which is the founding 100-300x spelling class in its cost-model form.
     *
     * The fixture is built so the two directions have DIFFERENT fractions: with `k` = 0..99 and the
     * cap at `SEEK_MAX_FRACTION` (0.154), `k < 5` is 5% and priceable while `k > 5` is 94% and
     * refused. A fixture where both sides priced the same could not tell the flip from its absence.
     */
    let lines: Vec<String> = (0..100)
        .map(|i| format!("{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"k\":{i}}}}}"))
        .collect();
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_range_index("k");
    assert_eq!(st.live_node_count(), 100, "the fixture ingested");

    let five = || Expr::Lit(Value::Num(5.0));
    let direct = cmp(CompareOp::Lt, prop(0, "k"), five());
    let mirror = cmp(CompareOp::Gt, five(), prop(0, "k"));
    let other_way = cmp(CompareOp::Gt, prop(0, "k"), five());

    // The fixture's own property: the two DIRECTIONS price differently, so the mirror test below
    // is not comparing a value against itself.
    let frac = |e: &Expr| seed_fraction_of(e, &st).map(|f| format!("{f:.4}"));
    assert!(
        frac(&direct).is_some(),
        "`k < 5` selects 5% and must be priceable"
    );
    assert!(
        frac(&other_way).is_none(),
        "`k > 5` selects 94% and the cap must refuse it"
    );

    // THE CONTRACT: `5 > v.k` is the same question as `v.k < 5` and must cost the same.
    assert_eq!(
        frac(&mirror),
        frac(&direct),
        "the mirrored spelling must price identically"
    );

    /*
     * The conjunction arm, same function: a conjunction seeds from whichever side can, so pricing
     * only the LEFT one leaves `other = 1 AND v.k < 5` unpriced. MEASURED: that mutant also
     * survives the whole suite.
     */
    let unpriceable = cmp(
        CompareOp::Eq,
        prop(0, "nosuchkey"),
        Expr::Lit(Value::Num(1.0)),
    );
    assert!(
        frac(&unpriceable).is_none(),
        "an unindexed key cannot be priced at all"
    );
    let right_seeds = Expr::And(Box::new(unpriceable.clone()), Box::new(direct.clone()));
    let left_seeds = Expr::And(Box::new(direct.clone()), Box::new(unpriceable));
    assert_eq!(
        frac(&right_seeds),
        frac(&direct),
        "priced from the RIGHT conjunct"
    );
    assert_eq!(
        frac(&left_seeds),
        frac(&direct),
        "and from the LEFT, identically"
    );
}

#[test]
fn the_seed_eligibility_precheck_agrees_with_the_seed_rules_op_by_op() {
    /*
     * Item 2587: `seedable` decides whether `best_pivot` even ATTEMPTS a pivot, and its docstring
     * claims it "mirrors what the existing seed rules accept: a property compared against a
     * constant, on a key the oracle actually has an index for".
     *
     * It is a PRECHECK, so a wrong answer here is route-only — the real seed rules decide
     * afterwards and `best_pivot` continues past a candidate that declines. That is why MEASURED
     * mutants putting `Eq` on the range index, or admitting `Ne`, survive the whole suite. What
     * this row pins is the AGREEMENT itself, because the two drifting apart is a plan boundary
     * waiting to happen: an equality seeks through a HASH index and an ordering through a RANGE
     * one, and `Ne` seeks through neither.
     *
     * The fixture gives `h` a hash index and `r` a range index and NOTHING to `u`, so every
     * (op, key) pair below is decided by one index's presence rather than by luck.
     */
    let lines: Vec<String> = (0..20)
        .map(|i| {
            format!(
                "{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"h\":{i},\"r\":{i},\"u\":{i}}}}}"
            )
        })
        .collect();
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_index("h");
    st.create_range_index("r");
    assert!(
        st.has_hash_index("h") && !st.has_range_index("h"),
        "`h` must be hash-only for the table below to decide anything"
    );
    assert!(
        st.has_range_index("r") && !st.has_hash_index("r"),
        "and `r` range-only"
    );
    assert!(
        !st.has_hash_index("u") && !st.has_range_index("u"),
        "and `u` unindexed"
    );

    let ok = |op: CompareOp, key: &str| {
        seedable(&cmp(op, prop(0, key), Expr::Lit(Value::Num(5.0))), &st)
    };
    // An equality needs the HASH index; a range index does not serve it here.
    assert!(ok(CompareOp::Eq, "h"), "Eq + hash index seeds");
    assert!(!ok(CompareOp::Eq, "r"), "Eq + range index does NOT");
    // Every ordering op needs the RANGE index, and none is served by a hash one.
    for op in [CompareOp::Lt, CompareOp::Le, CompareOp::Gt, CompareOp::Ge] {
        assert!(ok(op, "r"), "{op:?} + range index seeds");
        assert!(!ok(op, "h"), "{op:?} + hash index does NOT");
    }
    // `Ne` has no seek at all, whatever is indexed.
    for key in ["h", "r", "u"] {
        assert!(
            !ok(CompareOp::Ne, key),
            "Ne never seeds, including on `{key}`"
        );
    }
    // No index, no seed, for any operator.
    assert!(!ok(CompareOp::Eq, "u") && !ok(CompareOp::Lt, "u"));

    // THE MIRROR: a constant on the left is the same eligibility question.
    assert!(
        seedable(
            &cmp(CompareOp::Gt, Expr::Lit(Value::Num(5.0)), prop(0, "r")),
            &st
        ),
        "`5 > v.r` is as seedable as `v.r < 5`"
    );
    // A conjunction seeds if EITHER side does — the other side stays as a residual.
    let seeds = cmp(CompareOp::Eq, prop(0, "h"), Expr::Lit(Value::Num(5.0)));
    let not = cmp(CompareOp::Eq, prop(0, "u"), Expr::Lit(Value::Num(5.0)));
    assert!(seedable(
        &Expr::And(Box::new(not.clone()), Box::new(seeds.clone())),
        &st
    ));
    assert!(seedable(
        &Expr::And(Box::new(seeds), Box::new(not.clone())),
        &st
    ));
    assert!(
        !seedable(&Expr::And(Box::new(not.clone()), Box::new(not)), &st),
        "neither side seeds"
    );
    // Anything that is not a comparison or a conjunction is NOT seedable — the default must fail
    // CLOSED. MEASURED: opening it fails 10 tests, so this row is a statement rather than a catch.
    assert!(
        !seedable(&Expr::Lit(Value::Bool(true)), &st),
        "a literal seeds nothing"
    );
    assert!(
        !seedable(
            &Expr::Or(
                Box::new(cmp(CompareOp::Eq, prop(0, "h"), Expr::Lit(Value::Num(5.0)))),
                Box::new(cmp(CompareOp::Eq, prop(0, "h"), Expr::Lit(Value::Num(6.0)))),
            ),
            &st
        ),
        "a disjunction is not this precheck's business"
    );

    /*
     * A PARAMETER counts as a constant here, and that arm is DEFENSIVE rather than live: both query
     * entry points (`parse_cache::parse_for_run` and `ffi.rs`'s prepared path) call
     * `bind::bind_params` BEFORE optimizing, and an unbound parameter returns `E_MISSING_PARAMETER`
     * instead of reaching the planner — which is what `seek_beats_scan`'s docstring states. But
     * `optimize_indexed` is `pub` and a caller can hand it an unbound plan, so the arm is asserted
     * rather than left to a mutant nothing reaches. (MEASURED: removing it survives the suite.)
     */
    assert!(
        seedable(
            &cmp(CompareOp::Eq, prop(0, "h"), Expr::Param("x".to_string())),
            &st
        ),
        "an unbound parameter is still a constant for eligibility"
    );
}

#[test]
fn an_unrenameable_expression_anywhere_in_the_namespace_declines_orientation() {
    /*
     * Item 2588: `orient_apply` performs its rename with
     * `reverse_slots(&e, far).expect("eligibility checked")`, so the walk and the rewrite are
     * coupled by an ASSERTION rather than by a decline. If `orient_scan` admits a plan whose
     * expressions cannot be renamed, the optimizer does not produce a worse plan — it PANICS.
     *
     * `map_slots` refuses "records, maps, CASE, index reads, the subquery family, every path
     * expression", and the catch-all comment promises the consequence: "a pattern carrying one
     * simply does not get oriented."
     *
     * MEASURED with the Aggregate arm's keys/aggs check dropped: the `collect({x: b.k})` row below
     * PANICS with "eligibility checked" while the others still decline quietly. The Project and
     * OrderPage halves of the same promise are already held by 4 tests each, so the aggregate row
     * is the one this test exists for; the other two travel with it because they share the fixture
     * and state the same contract.
     */
    let mut lines = Vec::new();
    for i in 0..60 {
        lines.push(format!(
            "{{\"id\":\"a{i}\",\"labels\":[\"L\"],\"props\":{{\"k\":{i}}}}}"
        ));
        lines.push(format!(
            "{{\"id\":\"b{i}\",\"labels\":[\"M\"],\"props\":{{\"k\":{i}}}}}"
        ));
    }
    for i in 0..60 {
        lines.push(format!(
            "{{\"from\":\"a{i}\",\"to\":\"b{i}\",\"id\":\"e{i}\",\"labels\":[\"T\"],\"props\":{{}}}}"
        ));
    }
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_range_index("k");
    assert_eq!(
        (st.live_node_count(), st.edge_count()),
        (120, 60),
        "the fixture ingested"
    );

    let route = |q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &st);
        let d = format!("{plan:?}");
        let out = run(&plan, &st);
        (
            d.matches("RangeSeek").count(),
            d.matches("Scan").count(),
            out.rows.len(),
        )
    };

    // THE CONTROL: the same pattern with an ordinary aggregate DOES orient, so every decline below
    // is about the expression and not about the pattern.
    assert_eq!(
        route("MATCH (a:L)-[:T]->(b:M) WHERE b.k > 55 RETURN count(*) AS n"),
        (1, 0, 1),
        "an orientable one-hop pattern seeds from the far node's range index"
    );
    // An AGGREGATE ARGUMENT carrying a map. Without the check this panics inside `orient_apply`.
    assert_eq!(
        route("MATCH (a:L)-[:T]->(b:M) WHERE b.k > 55 RETURN collect({x: b.k}) AS c"),
        (0, 1, 1),
        "a map inside an aggregate argument must decline orientation, not reach the rename"
    );
    // A PROJECTION ITEM and an ORDER BY KEY, the same contract at the other two namespace sites.
    assert_eq!(
        route("MATCH (a:L)-[:T]->(b:M) WHERE b.k > 55 RETURN {x: b.k} AS m"),
        (0, 1, 4)
    );
    assert_eq!(
        route("MATCH (a:L)-[:T]->(b:M) WHERE b.k > 55 RETURN b.k AS y ORDER BY {x: b.k}.x"),
        (0, 1, 4)
    );
}

#[test]
fn the_namespace_walk_refuses_an_unrenameable_filter_above_the_pattern() {
    /*
     * Item 2588: `orient_scan`'s `Filter` arm checks that a residual filter ABOVE the pattern can
     * be renamed, and that check cannot be reached from any query I could write — a non-renameable
     * conjunct in a `WHERE` is merged into the pattern's own filter, where `peel_hops` declines it
     * first. So the arm gets a direct row (rule lxxxix): it is one `.expect` away from the same
     * panic the aggregate arm was.
     *
     * `Expr::Record` is the hand-built stand-in for the whole refused family (maps, CASE, index
     * reads, subqueries, path expressions) — `map_slots`'s catch-all covers them together, so one
     * representative pins the arm.
     *
     * MEASURED: dropping this check survives the whole suite, which is why the row is written
     * directly rather than through a query.
     */
    let st = {
        let mut lines = Vec::new();
        for i in 0..20 {
            lines.push(format!(
                "{{\"id\":\"n{i}\",\"labels\":[\"L\"],\"props\":{{\"k\":{i}}}}}"
            ));
        }
        let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
        st.create_range_index("k");
        st
    };
    /*
     * A one-hop chain whose far slot carries a seedable predicate, SELECTIVE enough to price.
     * `orient_is_worth_it` calls `seed_fraction` DIRECTLY — it has no tiny-graph floor of its own,
     * unlike `seek_beats_scan` — so `k > 5` over 20 nodes (70%) is refused by the cap and falls to
     * the label-only fallback, which declines a labelless `Scan`. My first version of this test
     * used exactly that and its control came back `None`, making the refusal below vacuous.
     * `k > 18` selects 1 of 20 (5%), inside `SEEK_MAX_FRACTION` (0.154).
     */
    let pattern = chain_plan(None, 1, &[(1, gt(1, 18.0))]);
    let unrenameable = Expr::Record {
        fields: vec![("x".to_string(), prop(1, "k"))],
    };
    // The fixture's OTHER load-bearing property: the bare pattern really is orientable, so a
    // decline below is about the expression above it (rule: pair a refusal with its accept row).
    assert_eq!(
        orient_scan(&pattern, &st).map(|(open, _)| open),
        Some(true),
        "the bare pattern must be orientable or every row here is vacuous"
    );
    assert!(
        reverse_slots(&unrenameable, 1).is_none(),
        "the fixture's own property: a record is exactly what `map_slots` refuses"
    );

    // A renameable filter above the pattern keeps the namespace open and the plan eligible — the
    // CONTROL that makes the refusal below non-vacuous.
    let ok = Plan::Filter {
        input: Box::new(pattern.clone()),
        pred: gt(1, 1.0),
    };
    assert_eq!(
        orient_scan(&ok, &st).map(|(open, _)| open),
        Some(true),
        "renameable: still open"
    );

    // The same plan with a filter the rename cannot carry: the walk must give up entirely.
    let bad = Plan::Filter {
        input: Box::new(pattern),
        pred: unrenameable.clone(),
    };
    assert!(
        orient_scan(&bad, &st).is_none(),
        "an unrenameable filter declines the whole walk"
    );
    assert!(
        orient_eligible(&bad, &st).is_none(),
        "and so the plan is not eligible at all"
    );

    /*
     * And the guard `orient_eligible` adds on top: a plan whose pattern slots are STILL EXPOSED at
     * the root is refused even when every expression is renameable, because those slots ARE the
     * query's output columns — reversing would hand the caller `(b, a)` where it asked for
     * `(a, b)`. MEASURED: accepting an open namespace fails 2 tests, so this row states the
     * contract rather than catching an unguarded mutant.
     */
    assert_eq!(
        orient_scan(&ok, &st).map(|(open, _)| open),
        Some(true),
        "the namespace is open"
    );
    assert!(
        orient_eligible(&ok, &st).is_none(),
        "an open namespace at the root must never be oriented"
    );
}

#[test]
fn an_all_null_in_list_cannot_reach_the_multi_value_seed() {
    /*
     * Item 2589: `apply_local`'s `Seed::Multi` arm builds the union with
     * `union_of_seeks(..).expect("Seed::Multi carries at least two values")`, and its comment names
     * the guarantee it trusts — "`seed_from_conjuncts` only emits `Multi` once
     * `multi_seek_worth_it` has passed, which requires >= 2 values". So that clause is not a
     * defensive nicety: it is the only thing between an all-null `IN` list and an optimizer PANIC.
     *
     * The input is reachable from an ordinary query. `multi_eq_target` DROPS nulls — correctly,
     * since `k = null` is UNKNOWN and a `Filter` keeps only TRUE — so a list of nothing but nulls
     * leaves an EMPTY value list, and above `normalize_pred`'s 32-item threshold the list stays an
     * `Expr::In` and reaches the recognizer.
     *
     * MEASURED with the `values.len() < 2` clause dropped: the gate returns `true` for the empty
     * list and `MATCH (v:N) WHERE v.k IN [33 nulls] AND v.u > 1` panics.
     *
     * TWO FIXTURE PROPERTIES ARE LOAD-BEARING, and item 2585 got the second one wrong:
     *   - the list must exceed 32 items, or `normalize_pred` rewrites it and the `Expr::In` arm is
     *     never reached (rule xciii);
     *   - the OTHER conjunct must be UNSEEDABLE. With `v.j > 1` and `j` indexed, the range conjunct
     *     wins the seed pick and `Seed::Multi` is never built at all — the plan comes back
     *     `RangeSeek{j} <- Filter{In}` and nothing panics (rule xcvi).
     */
    let lines: Vec<String> = (0..20)
        .map(|i| {
            // `u` starts at ONE: the raising row below divides by it, and a zero divisor would
            // fault in the EXECUTOR instead of exercising the planner. (My first fixture used
            // `u = i` and died at `exec.rs`'s evaluation `expect` — the probe had not caught it
            // because there `u` was ABSENT, making `2 % v.u` a NULL rather than a division.)
            format!(
                "{{\"id\":\"n{i}\",\"labels\":[\"N\"],\"props\":{{\"k\":{i},\"j\":{i},\"u\":{}}}}}",
                i + 1
            )
        })
        .collect();
    let mut st = crate::ndjson::from_ndjson(&lines.join("\n")).unwrap();
    st.create_index("k");
    st.create_range_index("j");
    assert!(
        st.has_hash_index("k") && !st.has_hash_index("u") && !st.has_range_index("u"),
        "`k` is indexed and `u` is not — the sibling conjunct must be unable to seed"
    );

    // The recognizer's own output: an all-null list yields a key and NO values. Asserted first, so
    // the gate row below cannot pass for the wrong reason.
    let all_null = Expr::In {
        needle: Box::new(prop(0, "k")),
        haystack: Box::new(Expr::Lit(Value::List(
            (0..33).map(|_| Value::Null).collect(),
        ))),
    };
    assert_eq!(
        multi_eq_target(&all_null).map(|(k, v)| (k, v.len())),
        Some(("k".to_string(), 0)),
        "every null is dropped, leaving an empty value list"
    );
    // THE GUARD. `union_of_seeks` returns `None` for an empty list, and `apply_local` `.expect`s it
    // to be `Some`, so this must stay false.
    assert!(
        !multi_seek_worth_it("k", &[], &st),
        "an empty value list must never be worth a multi-value seed"
    );
    // The accept row that makes it non-vacuous: two values on the same indexed key DO pass.
    assert!(
        multi_seek_worth_it("k", &[Value::Num(1.0), Value::Num(2.0)], &st),
        "control: two values on an indexed key are worth it"
    );

    // And end to end, through the shape that panics without the guard. Zero rows, because every
    // arm of the `IN` was a null and nothing can equal one.
    for q in [
        "MATCH (v:N) WHERE v.k IN [NULLS] AND v.u > 1 RETURN count(*) AS c",
        "MATCH (v:N) WHERE v.k IN [NULLS] AND 2 % v.u > 1 RETURN count(*) AS c",
    ] {
        let nulls = (0..33).map(|_| "null").collect::<Vec<_>>().join(", ");
        let q = q.replace("NULLS", &nulls);
        let plan = crate::opt::optimize_indexed(crate::gql::parse(&q).unwrap(), &st);
        let out = run(&plan, &st);
        assert_eq!(
            format!("{:?}", out.rows[0][0]),
            format!("{:?}", Value::Num(0.0)),
            "an all-null IN matches nothing: {q}"
        );
    }
}

#[test]
fn the_pushdown_split_never_returns_two_nones() {
    /*
     * Item 2590: `apply_local` rebuilds the un-pushed half with
     * `above.expect("a filter predicate is non-empty")` at TWO sites (the `VarLength` and
     * `ShortestPath` arms), in the branch where `split_pushable` returned `None` for the pushable
     * half. That is sound only because `split_pushable` can never return `(None, None)`:
     *
     *     split_pushable = flatten_and -> partition(pushable) -> (and_all(below), and_all(above))
     *
     * so both halves are `None` only if `flatten_and` yielded an EMPTY vec, which it cannot — every
     * non-`And` expression is pushed as a leaf, and `partition` preserves every element.
     *
     * THIS ROW CATCHES NOTHING NEW, and that is deliberate. MEASURED: making `flatten_and` drop a
     * leaf fails **126** tests, `and_all` folding with `Or` fails 72, and swapping or inverting
     * `split_pushable`'s halves fails 58 each — these four primitives have zero mentions by name
     * and are the most heavily exercised code in the file, because every pushdown, seed and
     * normalization test runs through them. The row exists so the `.expect`'s actual contract is
     * written down somewhere an editor of either primitive will see it, rather than being held
     * only incidentally.
     */
    let both = |e: Expr, bound: usize| {
        let (below, above) = split_pushable(e, bound);
        (below.is_some(), above.is_some())
    };
    // A single conjunct goes entirely to one side or the other — never nowhere.
    assert_eq!(
        both(gt(0, 1.0), 1),
        (true, false),
        "reads only slot 0: pushable below"
    );
    assert_eq!(
        both(gt(1, 1.0), 1),
        (false, true),
        "reads slot 1: stays above"
    );
    // A mixed conjunction splits, which is the case the comment above the `VarLength` arm exists
    // for ("otherwise a mixed `a.age = 1 AND b.age = 2` refuses to push at all").
    assert_eq!(
        both(Expr::And(Box::new(gt(0, 1.0)), Box::new(gt(1, 2.0))), 1),
        (true, true),
        "a mixed conjunction splits into both halves"
    );
    // A constant reads no slot at all — still placeable, still not nowhere.
    let (below, above) = split_pushable(Expr::Lit(Value::Bool(true)), 1);
    assert!(
        below.is_some() != above.is_some(),
        "a slotless predicate lands on exactly one side"
    );
    // THE POSTCONDITION the two `.expect`s depend on, over every shape above and a bound of 0
    // (where nothing can be pushable) — the one case most likely to produce an empty half.
    for bound in [0usize, 1, 2, 9] {
        for e in [
            gt(0, 1.0),
            gt(1, 1.0),
            Expr::And(Box::new(gt(0, 1.0)), Box::new(gt(1, 2.0))),
            Expr::And(
                Box::new(Expr::And(Box::new(gt(0, 1.0)), Box::new(gt(1, 2.0)))),
                Box::new(gt(2, 3.0)),
            ),
            Expr::Lit(Value::Bool(true)),
        ] {
            let (below, above) = split_pushable(e.clone(), bound);
            assert!(
                below.is_some() || above.is_some(),
                "split_pushable must never lose the whole predicate (bound {bound}, {e:?})"
            );
        }
    }
}

/// Item 2773: a MIXED conjunction over a Join splits — a left-only conjunct goes left, a right-only one goes right
/// (remapped), and a conjunct reading both sides stays above. Rows are preserved (raw vs optimized), and the
/// residual is exactly the cross-side conjunct.
#[test]
fn a_mixed_conjunction_splits_across_both_join_sides() {
    let store = two_sided();
    let left_only = cmp(CompareOp::Gt, prop(0, "k"), Expr::Lit(n(1.0))); // Tiny.k > 1
    let right_only = cmp(CompareOp::Lt, prop(1, "k"), Expr::Lit(n(25.0))); // User.k < 25
    let both = cmp(CompareOp::Lt, prop(0, "k"), prop(1, "k")); // Tiny.k < User.k
    let plan = Plan::Filter {
        input: Box::new(cross("Tiny", "User")),
        pred: Expr::And(
            Box::new(Expr::And(Box::new(right_only), Box::new(both.clone()))),
            Box::new(left_only),
        ),
    };

    let opt = assert_rows_preserved_indexed(&plan, &store);
    assert_eq!(
        bag(&run(&opt, &store)).len(),
        2,
        "Tiny{{k:2}} x User{{10, 20}}"
    );

    fn find_join(p: &Plan) -> Option<&Plan> {
        match p {
            Plan::Join { .. } => Some(p),
            Plan::Filter { input, .. } | Plan::Project { input, .. } => find_join(input),
            _ => None,
        }
    }
    let Some(Plan::Join { left, right, .. }) = find_join(&opt) else {
        panic!("no join in {opt:?}");
    };
    assert!(
        !matches!(left.as_ref(), Plan::Scan { .. }),
        "the left-only conjunct should have moved into the left input, got {opt:?}"
    );
    assert!(
        !matches!(right.as_ref(), Plan::Scan { .. }),
        "the right-only conjunct should have moved into the right input, got {opt:?}"
    );
    match &opt {
        Plan::Filter { pred, input } if matches!(input.as_ref(), Plan::Join { .. }) => {
            assert_eq!(
                format!("{pred:?}"),
                format!("{both:?}"),
                "only the cross-side conjunct stays above"
            );
        }
        other => panic!("the cross-side conjunct must stay above the join, got {other:?}"),
    }
}

/// Item 2773: a RAISING conjunct is not split out of the mixed conjunction — it stays above the join, so an empty
/// left input still means no fault — while its safe right-only sibling does move.
#[test]
fn a_raising_conjunct_stays_above_when_a_mixed_conjunction_splits() {
    let store = two_sided();
    let raising = cmp(
        CompareOp::Gt,
        Expr::Arith {
            op: crate::ir::ArithOp::Div,
            left: Box::new(prop(1, "k")),
            right: Box::new(Expr::Lit(n(0.0))),
        },
        Expr::Lit(n(1.0)),
    );
    let safe = cmp(CompareOp::Gt, prop(1, "k"), Expr::Lit(n(15.0)));
    let plan = Plan::Filter {
        input: Box::new(cross("Ghost", "User")),
        pred: Expr::And(Box::new(safe), Box::new(raising)),
    };
    let opt = optimize_indexed(plan.clone(), &store);
    assert!(
        right_is_filtered(&opt),
        "the safe right-only conjunct should move, got {opt:?}"
    );
    assert!(
        filter_above_join(&opt),
        "the raising conjunct must stay above, got {opt:?}"
    );
    assert_eq!(bag(&run(&plan, &store)), Vec::<String>::new());
    assert_eq!(bag(&run(&opt, &store)), Vec::<String>::new());
}

/// Item 2773, the spelling claim itself: the comma pattern with a clause WHERE optimizes to the SAME plan as the
/// inline-property spelling. Before the split it kept a Filter over the |P|^2 product.
#[test]
fn comma_pattern_where_and_inline_props_optimize_to_one_plan() {
    let opt = |q: &str| format!("{:?}", crate::opt::optimize(crate::gql::parse(q).unwrap()));
    assert_eq!(
        opt("MATCH (a:P), (b:P) WHERE a.n = 7 AND b.n = 8 RETURN count(*) AS c"),
        opt("MATCH (a:P {n: 7}), (b:P {n: 8}) RETURN count(*) AS c"),
    );
    assert_eq!(
        opt("MATCH (a:P), (b:Q) WHERE b.n = 8 AND a.n = 7 RETURN a.k AS x, b.k AS y"),
        opt("MATCH (a:P {n: 7}), (b:Q {n: 8}) RETURN a.k AS x, b.k AS y"),
    );
}

/// Item 2773, the mirror of the test above: a RAISING conjunct reading only the LEFT side stays above too when the
/// RIGHT input is empty — pushed left it would run on every left row and fault where the query does not.
#[test]
fn a_raising_left_conjunct_stays_above_when_a_mixed_conjunction_splits() {
    let store = two_sided();
    let raising = cmp(
        CompareOp::Gt,
        Expr::Arith {
            op: crate::ir::ArithOp::Div,
            left: Box::new(prop(0, "k")),
            right: Box::new(Expr::Lit(n(0.0))),
        },
        Expr::Lit(n(1.0)),
    );
    let safe_right = cmp(CompareOp::Gt, prop(1, "k"), Expr::Lit(n(15.0)));
    let plan = Plan::Filter {
        input: Box::new(cross("User", "Ghost")),
        pred: Expr::And(Box::new(raising), Box::new(safe_right)),
    };
    let opt = optimize_indexed(plan.clone(), &store);
    assert!(
        filter_above_join(&opt),
        "the raising conjunct must stay above, got {opt:?}"
    );
    assert_eq!(bag(&run(&plan, &store)), Vec::<String>::new());
    assert_eq!(bag(&run(&opt, &store)), Vec::<String>::new());
}

/// Item 2774: a filter moves below a projection of ANY width, conjunct by conjunct, so `WITH … WHERE` and
/// `LET … FILTER` seed an index like the plain clause `WHERE`. Every query is checked raw against optimized (the
/// same rows); `seeks` says whether the optimized plan must reach an `IndexSeek`.
#[test]
fn a_filter_moves_below_a_projection_of_any_width() {
    let mut b = Builder::default();
    for i in 0..40 {
        b.node(
            &["P"],
            &[("n", n(f64::from(i))), ("k", n(f64::from(i % 7)))],
        );
    }
    for i in 0..39 {
        b.edge(i, i + 1, "E");
    }
    let mut store = b.build();
    store.create_index("n");
    let cases: &[(&str, bool)] = &[
        ("MATCH (a:P) WITH a, a.k AS k WHERE a.n = 7 RETURN k", true),
        (
            "MATCH (a:P) WITH a.n AS v, a.k AS k WHERE v = 7 RETURN k",
            true,
        ),
        ("MATCH (a:P) LET v = a.n FILTER v = 7 RETURN a.k AS k", true),
        (
            "MATCH (a:P)-[:E]->(b) WITH a, b WHERE a.n = 7 RETURN b.k AS k",
            true,
        ),
        // Mixed: `a.n = 7` moves and seeds; `a.k = k` reads a slot item AND a value item, and `v < k` two value
        // items — neither can move, both stay above, and the rows must still match.
        (
            "MATCH (a:P) WITH a, a.k AS k WHERE a.n = 7 AND a.k = k RETURN k",
            true,
        ),
        (
            "MATCH (a:P) WITH a.n AS v, a.k AS k WHERE v = 7 AND v < k RETURN k",
            true,
        ),
    ];
    for (q, seeks) in cases {
        let plan = crate::gql::parse(q).unwrap();
        let opt = assert_rows_preserved_indexed(&plan, &store);
        let s = format!("{opt:?}");
        assert_eq!(
            s.contains("IndexSeek"),
            *seeks,
            "{q}: seek expected={seeks}, got {opt:?}"
        );
    }
    // The residual conjuncts of the two mixed cases really are kept above the projection.
    // A FALLIBLE item (`a.n / 0`): the conjunct reading it must not move — it raises on every row either way, so
    // the rows cannot tell; the plan can.
    for q in [
        "MATCH (a:P) WITH a, a.n / 0 AS z WHERE z > 1 RETURN a.k AS k",
        "MATCH (a:P) WITH a, a.k AS k WHERE a.n = 7 AND a.k = k RETURN k",
        "MATCH (a:P) WITH a.n AS v, a.k AS k WHERE v = 7 AND v < k RETURN k",
    ] {
        let opt = optimize_indexed(crate::gql::parse(q).unwrap(), &store);
        fn filter_over_project(p: &Plan) -> bool {
            match p {
                Plan::Filter { input, .. } => {
                    matches!(input.as_ref(), Plan::Project { .. }) || filter_over_project(input)
                }
                Plan::Project { input, .. } => filter_over_project(input),
                _ => false,
            }
        }
        assert!(
            filter_over_project(&opt),
            "{q}: the residual must stay above the projection, got {opt:?}"
        );
    }
}

/// Item 2774: a `Filter` keeps its input's columns, so a plan whose TOP is `Filter <- Project [p0, p1]` renders TWO
/// columns, like the `Project` alone. It rendered slot 0 alone before — the raw reference the rewrite fuzzer compared
/// item 2774's move against — while a bare filtered frontier (`Filter <- Scan`) still renders its one implicit column.
#[test]
fn a_filter_on_top_keeps_its_projections_columns() {
    let store = two_sided();
    let wide = Plan::Project {
        input: Box::new(cross("Tiny", "User")),
        items: vec![("p0".into(), Expr::Slot(0)), ("p1".into(), Expr::Slot(1))],
    };
    let keep_k = cmp(CompareOp::Gt, prop(1, "k"), Expr::Lit(n(15.0)));
    let filtered = Plan::Filter {
        input: Box::new(wide.clone()),
        pred: keep_k.clone(),
    };
    let rows = run(&filtered, &store);
    assert_eq!(rows.names, vec!["p0".to_string(), "p1".to_string()]);
    assert!(
        rows.rows.iter().all(|r| r.len() == 2),
        "every row keeps both columns"
    );
    assert_eq!(rows.rows.iter().count(), 4, "Tiny x {{User 20, User 30}}");
    let bare = run(
        &Plan::Filter {
            input: Box::new(Plan::Scan {
                label: Some("User".to_string()),
            }),
            pred: cmp(CompareOp::Gt, prop(0, "k"), Expr::Lit(n(15.0))),
        },
        &store,
    );
    assert_eq!(
        bare.names.len(),
        1,
        "a bare filtered frontier still has one implicit column"
    );
}

/// Item 2775: a filter moves below a whole-row `Distinct` when its conjunct cannot tell apart rows the dedup calls
/// equal. Raw against optimized (same rows); `seeks` says whether the optimized plan reaches an `IndexSeek`.
/// `x` holds `0.0` on one node and `-0.0` on another, which the dedup collapses.
#[test]
fn a_dedup_blind_filter_moves_below_a_distinct() {
    let mut b = Builder::default();
    b.node(&["P"], &[("n", n(1.0)), ("x", n(0.0))]);
    b.node(&["P"], &[("n", n(2.0)), ("x", n(-0.0))]);
    for i in 3..30 {
        b.node(
            &["P"],
            &[("n", n(f64::from(i))), ("x", n(f64::from(i % 4)))],
        );
    }
    let mut store = b.build();
    store.create_index("n");
    let cases: &[(&str, bool)] = &[
        (
            "MATCH (a:P) WITH DISTINCT a WHERE a.n = 7 RETURN a.x AS x",
            true,
        ),
        (
            "MATCH (a:P) WITH DISTINCT a.n AS v, a.x AS x WHERE v = 7 RETURN x",
            true,
        ),
        (
            "MATCH (a:P) WITH DISTINCT a.x AS v WHERE v = 0 RETURN v",
            true,
        ),
        (
            "MATCH (a:P) WITH DISTINCT a.x AS v WHERE atan2(0, v) > 1 RETURN v",
            false,
        ),
        (
            "MATCH (a:P) WITH DISTINCT a.x AS v WHERE v >= 0 AND atan2(0, v) > 1 RETURN v",
            false,
        ),
    ];
    for (q, seeks) in cases {
        let plan = crate::gql::parse(q).unwrap();
        let opt = assert_rows_preserved_indexed(&plan, &store);
        assert_eq!(
            format!("{opt:?}").contains("IndexSeek"),
            *seeks,
            "{q}: got {opt:?}"
        );
    }
    // A conjunct that is not dedup-blind (a function call) stays ABOVE the dedup, while its blind sibling moves.
    // No function this engine has can currently tell two dedup-equal rows apart — they normalise -0.0, which is
    // the obvious candidate (probed: atan2, sign and to_string answer alike for 0.0 and -0.0) — so the rows cannot
    // show a wrong move here; the plan can.
    let opt = crate::opt::optimize_indexed(
        crate::gql::parse(
            "MATCH (a:P) WITH DISTINCT a.x AS v WHERE v >= 0 AND atan2(0, v) > 1 RETURN v",
        )
        .unwrap(),
        &store,
    );
    fn filter_over_distinct(p: &Plan) -> bool {
        match p {
            Plan::Filter { input, .. } => {
                matches!(input.as_ref(), Plan::Distinct { .. }) || filter_over_distinct(input)
            }
            Plan::Project { input, .. } => filter_over_distinct(input),
            _ => false,
        }
    }
    assert!(
        filter_over_distinct(&opt),
        "the function-call conjunct must stay above the dedup, got {opt:?}"
    );
    // ... and a conjunct that CANNOT raise yet is not on the blind list (a CASE) stays above too: `can_raise` alone
    // does not keep it there, so this is the case that pins `dedup_blind` itself.
    let opt = crate::opt::optimize_indexed(
        crate::gql::parse(
            "MATCH (a:P) WITH DISTINCT a.x AS v WHERE v >= 0 AND CASE WHEN v = 0 THEN true ELSE false END RETURN v",
        )
        .unwrap(),
        &store,
    );
    assert!(
        filter_over_distinct(&opt),
        "the CASE conjunct must stay above the dedup, got {opt:?}"
    );
}

/// Item 2776: a conjunct reading only an OPTIONAL hop's INPUT slots moves below the hop; one reading the optional
/// variable (`b.k > 3`, `b IS NULL`) stays above, since a miss null-pads exactly that slot. Raw against optimized
/// (same rows) over a store where every third node has NO outgoing edge, so null-padded rows exist; `seeks` says
/// whether the optimized plan must reach an `IndexSeek`.
#[test]
fn an_input_only_filter_moves_below_an_optional_hop() {
    let mut b = Builder::default();
    for i in 0..30 {
        b.node(
            &["P"],
            &[("n", n(f64::from(i))), ("k", n(f64::from(i % 5)))],
        );
    }
    for i in 0..29 {
        if i % 3 != 0 {
            b.edge(i, i + 1, "E");
        }
    }
    let mut store = b.build();
    store.create_index("n");
    let cases: &[(&str, bool)] = &[
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE a.n = 7 RETURN a.k AS k, b.k AS bk", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE a.n = 6 RETURN a.k AS k, b.k AS bk", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE a.n = 7 AND b.k > 3 RETURN a.k AS k", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE a.n < 10 AND b IS NULL RETURN a.n AS n", false),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE b.k > 3 RETURN a.n AS n", false),
    ];
    for (q, seeks) in cases {
        let plan = crate::gql::parse(q).unwrap();
        let opt = assert_rows_preserved_indexed(&plan, &store);
        assert_eq!(
            format!("{opt:?}").contains("IndexSeek"),
            *seeks,
            "{q}: got {opt:?}"
        );
    }
    // The optional-variable conjuncts are kept ABOVE the hop; the input-only ones are not.
    fn filter_over_optional(p: &Plan) -> bool {
        match p {
            Plan::Filter { input, .. } => {
                matches!(input.as_ref(), Plan::OptionalExpand { .. }) || filter_over_optional(input)
            }
            Plan::Project { input, .. } => filter_over_optional(input),
            _ => false,
        }
    }
    let opt = |q: &str| crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &store);
    assert!(
        !filter_over_optional(&opt(cases[0].0)),
        "nothing should stay above the hop"
    );
    for (q, _) in &cases[2..] {
        assert!(
            filter_over_optional(&opt(q)),
            "{q}: the optional-variable conjunct must stay above"
        );
    }
}

/// Item 2777: a conjunct on GROUP KEYS moves below a keyed `Aggregate`. Raw against optimized (same rows), with
/// `seeks` saying whether the optimized plan must reach an `IndexSeek`; then structurally, what must stay above.
/// The keyless TRAP: `WITH count(*) AS c WHERE 1 = 2` answers NO rows; moved below the keyless aggregate, the
/// constant would empty its input and the aggregate would answer `c = 0` — one row.
#[test]
fn a_group_key_filter_moves_below_a_keyed_aggregate() {
    let mut b = Builder::default();
    for i in 0..30 {
        b.node(
            &["P"],
            &[("n", n(f64::from(i))), ("k", n(f64::from(i % 4)))],
        );
    }
    for i in 0..29 {
        b.edge(i, i + 1, "E");
        b.edge(i, (i + 7) % 30, "E");
    }
    let mut store = b.build();
    store.create_index("n");
    let cases: &[(&str, bool)] = &[
        ("MATCH (a:P)-[:E]->(b) WITH a, count(b) AS c WHERE a.n = 7 RETURN c", true),
        ("MATCH (a:P)-[:E]->(b) WITH a.n AS v, count(*) AS c WHERE v = 7 RETURN c", true),
        ("MATCH (a:P)-[:E]->(b) WITH a.k AS g, sum(b.n) AS s WHERE g = 2 RETURN s", true),
        ("MATCH (a:P)-[:E]->(b) WITH a, count(b) AS c WHERE a.n = 7 AND c > 1 RETURN c", true),
        ("MATCH (a:P)-[:E]->(b) WITH a, count(b) AS c WHERE c > 1 RETURN c", false),
        ("MATCH (a:P) WITH count(*) AS c WHERE 1 = 2 RETURN c", false),
        ("MATCH (a:P) WITH a.k AS g, count(*) AS c WHERE CASE WHEN g = 1 THEN true ELSE false END RETURN c", false),
    ];
    for (q, seeks) in cases {
        let plan = crate::gql::parse(q).unwrap();
        let opt = assert_rows_preserved_indexed(&plan, &store);
        assert_eq!(
            format!("{opt:?}").contains("IndexSeek"),
            *seeks,
            "{q}: got {opt:?}"
        );
    }
    fn filter_over_aggregate(p: &Plan) -> bool {
        match p {
            Plan::Filter { input, .. } => {
                matches!(input.as_ref(), Plan::Aggregate { .. }) || filter_over_aggregate(input)
            }
            Plan::Project { input, .. } => filter_over_aggregate(input),
            _ => false,
        }
    }
    let opt = |q: &str| crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), &store);
    assert!(
        !filter_over_aggregate(&opt(cases[0].0)),
        "the key conjunct moves: nothing stays above"
    );
    // An aggregate-column conjunct, the keyless constant, and a CASE (not dedup-blind) all stay above.
    for q in [cases[3].0, cases[4].0, cases[5].0, cases[6].0] {
        assert!(
            filter_over_aggregate(&opt(q)),
            "{q}: must keep a filter above the aggregate"
        );
    }
    // Not dedup-blind but carryable: arithmetic and a function call on the key. Each stays above.
    for q in [
        "MATCH (a:P) WITH a.k AS g, count(*) AS c WHERE g + 0 = 2 RETURN c",
        "MATCH (a:P) WITH a.k AS g, count(*) AS c WHERE abs(g) = 2 RETURN c",
    ] {
        assert_rows_preserved_indexed(&crate::gql::parse(q).unwrap(), &store);
        assert!(
            filter_over_aggregate(&opt(q)),
            "{q}: a non-blind conjunct must stay above"
        );
    }
}

/// Item 2778: literal `+ - *` folds to EXACTLY the value the evaluator computes — bit for bit, over NaN, the
/// infinities, -0.0, overflow and rounding — by running the same unfolded `Arith` as a projection (which the fold does
/// not touch) and comparing bits. `/` and `%` are left unfolded. And the fold reaches the seed: `a.n = 3 + 4` seeks.
#[test]
fn literal_arithmetic_folds_to_the_runtime_value() {
    use crate::ir::ArithOp;
    let mut b = Builder::default();
    b.node(&["P"], &[("n", n(7.0))]);
    let store = b.build();
    let vals = [
        0.0,
        -0.0,
        1.5,
        0.1,
        0.2,
        3.0,
        f64::NAN,
        f64::INFINITY,
        f64::NEG_INFINITY,
        1e308,
        -1e308,
        5e-324,
    ];
    let lit = |x: f64| Expr::Lit(Value::Num(x));
    for op in [ArithOp::Add, ArithOp::Sub, ArithOp::Mul] {
        for &x in &vals {
            for &y in &vals {
                let e = Expr::Arith {
                    op,
                    left: Box::new(lit(x)),
                    right: Box::new(lit(y)),
                };
                let Expr::Lit(Value::Num(folded)) = fold_lit_arith(e.clone()) else {
                    panic!("{op:?} {x} {y} did not fold");
                };
                let plan = Plan::Project {
                    input: Box::new(Plan::Scan {
                        label: Some("P".to_string()),
                    }),
                    items: vec![("v".into(), e)],
                };
                let rows = run(&plan, &store);
                let Value::Num(runtime) = rows.rows.iter().next().unwrap()[0].clone() else {
                    panic!("not a number");
                };
                assert!(
                    folded.to_bits() == runtime.to_bits() || (folded.is_nan() && runtime.is_nan()),
                    "{op:?} {x} {y}: folded {folded:?} runtime {runtime:?}"
                );
            }
        }
    }
    for op in [ArithOp::Div, ArithOp::Rem] {
        let e = Expr::Arith {
            op,
            left: Box::new(lit(1.0)),
            right: Box::new(lit(0.0)),
        };
        assert!(
            matches!(fold_lit_arith(e), Expr::Arith { .. }),
            "{op:?} must not fold"
        );
    }
    // Nested, and through a comparison into the seed.
    let mut idx = Builder::default();
    for i in 0..20 {
        idx.node(&["P"], &[("n", n(f64::from(i)))]);
    }
    let mut store = idx.build();
    store.create_index("n");
    for q in [
        "MATCH (a:P) WHERE a.n = 3 + 4 RETURN a.n AS n",
        "MATCH (a:P) WHERE 1 + 2 * 3 = a.n RETURN a.n AS n",
    ] {
        let opt = assert_rows_preserved_indexed(&crate::gql::parse(q).unwrap(), &store);
        assert!(format!("{opt:?}").contains("IndexSeek"), "{q}: got {opt:?}");
    }
}

/// Item 2782: a keyless aggregate that ignores an OPTIONAL hop's miss rows runs over the plain hop. Raw against
/// optimized (same rows; float `sum` / `avg` too, since only NULL rows are dropped and the order is kept) over a graph
/// with misses (every fourth node has no outgoing `E`), a self-loop, and `k` stored NULL / absent on some nodes. `plain`
/// says whether the optimized plan must have lost its `OptionalExpand`.
#[test]
fn a_miss_ignoring_aggregate_over_an_optional_hop_uses_the_plain_hop() {
    let mut b = Builder::default();
    for i in 0..24 {
        let k = match i % 5 {
            0 => Value::Null,
            1 => n(0.1 * f64::from(i)),
            _ => n(f64::from(i) + 0.3),
        };
        if i % 7 == 3 {
            b.node(&["P"], &[("n", n(f64::from(i)))]); // `k` absent
        } else {
            b.node(&["P"], &[("n", n(f64::from(i))), ("k", k)]);
        }
    }
    for i in 0..24 {
        if i % 4 != 0 {
            b.edge(i, (i * 5 + 1) % 24, "E");
            b.edge(i, (i * 7 + 3) % 24, "E");
        }
    }
    b.edge(5, 5, "E"); // a self-loop
    let store = b.build();
    let cases: &[(&str, bool)] = &[
        ("MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(z:P) RETURN count(z) AS c", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(z) AS c", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(z.k) AS c, sum(z.k) AS s", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN avg(z.k) AS v, min(z.n) AS lo, max(z.n) AS hi", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(DISTINCT z) AS c", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[f:E]->(z:P) RETURN count(f) AS c", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]-(z:P) RETURN count(z) AS c", true),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P WHERE z.n > 10) RETURN count(z) AS c", true),
        ("MATCH (a:P) WHERE a.n > 100 OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(z) AS c, sum(z.k) AS s", true),
        // Must STAY optional: a miss row counts, or a group of misses would vanish, or the argument reads the source.
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(*) AS c", false),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN a.n AS g, count(z) AS c", false),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN sum(a.n) AS s", false),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(coalesce(z.k, 0)) AS c", false),
        ("MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN collect(z.n) AS l", false),
    ];
    for (q, plain) in cases {
        let plan = crate::gql::parse(q).unwrap();
        let opt = assert_rows_preserved_indexed(&plan, &store);
        let still_optional = format!("{opt:?}").contains("OptionalExpand");
        assert_eq!(!still_optional, *plain, "{q}: got {opt:?}");
    }
}
