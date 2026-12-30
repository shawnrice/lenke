use super::*;

#[test]
fn version_bumps_on_every_mutation() {
    let mut s = Store::default();
    assert_eq!(s.version(), 0);
    let a = s.add_node(&["N"], &[]);
    let v1 = s.version();
    assert!(v1 > 0, "add_node bumps version");
    let b = s.add_node(&["N"], &[]);
    assert!(s.version() > v1, "second add_node bumps again");
    let v2 = s.version();
    let e = s.add_edge(a, b, "R");
    assert!(s.version() > v2, "add_edge bumps");
    let v3 = s.version();
    s.set_prop(a, "k", Value::Num(1.0));
    assert!(s.version() > v3, "set_prop bumps");
    let v4 = s.version();
    s.delete_edge(a, b, e);
    assert!(s.version() > v4, "delete_edge bumps");
    // Item 2740: EVERY data mutator, each checked on its own — an edge SET moved neither the version nor the key's
    // epoch, so a live query over an edge property served stale rows.
    let e2 = s.add_edge(a, b, "R");
    let step = |s: &mut Store, what: &str, f: &dyn Fn(&mut Store)| {
        let v = s.version();
        f(s);
        assert!(s.version() > v, "{what} bumps the version");
    };
    step(&mut s, "set_edge_prop", &|s| {
        s.set_edge_prop(e2, "w", Value::Num(1.0))
    });
    step(&mut s, "set_edge_props", &|s| {
        s.set_edge_props("w", vec![(e2, Value::Num(2.0))])
    });
    step(&mut s, "set_props", &|s| {
        s.set_props("k", vec![(a, Value::Num(2.0))])
    });
    step(&mut s, "remove_edge_prop", &|s| s.remove_edge_prop(e2, "w"));
    step(&mut s, "remove_prop", &|s| s.remove_prop(a, "k"));
    step(&mut s, "add_label", &|s| s.add_label(a, "M"));
    step(&mut s, "remove_label", &|s| s.remove_label(a, "M"));
    // (`set_edge_extra_labels` is ingest-only, called right after `add_edge_with_id`, which bumps.)
    step(&mut s, "delete_nodes", &|s| s.delete_nodes(&[b]));
    step(&mut s, "delete_node", &|s| s.delete_node(a));
}

/// Item 2740: an edge-property write moves THAT key's epoch — what a live query declaring the key gates on.
#[test]
fn edge_property_writes_bump_the_key_epoch() {
    let mut st = Store::default();
    let a = st.add_node(&["P"], &[]);
    let b = st.add_node(&["P"], &[]);
    let e = st.add_edge(a, b, "R");
    let w0 = st.epoch("w");
    st.set_edge_prop(e, "w", Value::Num(1.0));
    let w1 = st.epoch("w");
    assert!(w1 > w0, "set_edge_prop");
    st.set_edge_props("w", vec![(e, Value::Num(2.0))]);
    let w2 = st.epoch("w");
    assert!(w2 > w1, "set_edge_props");
    assert!(w2 <= st.version());
    assert_eq!(st.epoch("other"), 0, "an untouched key stays 0");
}

#[test]
fn epoch_bumps_only_the_tokens_a_change_touches() {
    let mut st = Store::default();
    let a = st.add_node(&["Person"], &[("name", s("alice"))]);
    // Both the label and the property key were touched by the add.
    let (p0, n0) = (st.epoch("Person"), st.epoch("name"));
    assert!(p0 > 0 && n0 > 0);
    assert_eq!(st.epoch("Project"), 0, "an untouched token stays 0");

    // A property change bumps only that property's epoch, not the label's.
    st.set_prop(a, "age", Value::Num(30.0));
    assert!(st.epoch("age") > n0);
    assert_eq!(st.epoch("Person"), p0, "unrelated label epoch is unchanged");
    assert_eq!(
        st.epoch("name"),
        n0,
        "unrelated property epoch is unchanged"
    );

    // Epoch never exceeds the global version.
    assert!(st.epoch("age") <= st.version());
}

#[test]
fn clone_is_deep_and_independent() {
    let mut s = Store::default();
    let a = s.add_node(&["N"], &[("k", Value::Num(1.0))]);
    let b = s.add_node(&["N"], &[]);
    s.add_edge(a, b, "R");
    let ver = s.version();
    let snap = s.clone();
    assert_eq!(snap.version(), ver, "clone copies the version");
    // Mutating the original must not touch the clone.
    s.add_node(&["N"], &[]);
    assert_eq!(snap.node_count(), 2, "clone unaffected by later mutation");
    assert_eq!(s.node_count(), 3);
    assert_eq!(snap.edge_count(), 1);
    assert_eq!(snap.version(), ver, "clone version is frozen at copy time");
}

/// The CSR read overlay must (a) match the per-node adjacency exactly after a
/// build, (b) reflect a write IMMEDIATELY (invalidation → Vec fallback), and
/// (c) match again after an explicit rebuild.
#[test]
fn csr_overlay_matches_and_invalidates_on_write() {
    let mut b = Builder::default();
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.edge(0, 1, "R");
    b.edge(0, 2, "R");
    let mut st = b.build();
    let out = |st: &Store, v: u32| -> Vec<u32> { st.out(v).iter().map(|a| a.nbr).collect() };
    let inc = |st: &Store, v: u32| -> Vec<u32> { st.inc(v).iter().map(|a| a.nbr).collect() };
    // (a) fresh CSR after build: neighbour ORDER preserved.
    assert!(st.csr_fresh);
    assert_eq!(out(&st, 0), vec![1, 2]);
    // (b) a write clears the overlay and is visible at once via the Vec fallback.
    st.add_edge(0, 1, "R");
    assert!(!st.csr_fresh);
    assert_eq!(out(&st, 0), vec![1, 2, 1]);
    assert_eq!(inc(&st, 1), vec![0, 0]);
    // (c) rebuild re-enables the CSR and it still matches.
    st.rebuild_csr();
    assert!(st.csr_fresh);
    assert_eq!(out(&st, 0), vec![1, 2, 1]);
    assert_eq!(inc(&st, 1), vec![0, 0]);
}

/// The maintained per-type edge counts must equal a recount from `out_adj` after EVERY mutation
/// kind (item 1118).
///
/// This is the oracle the change could not be made safely without. The counts are updated at nine
/// sites (item 1117) and TWO of them move a whole `Vec` rather than an entry — `Undo::RestoreNode`
/// puts a deleted node's entire OUT list back by assignment, and `delete_node_inner` empties one
/// with `mem::take` — so a hook placed only at the `push` call sites would under-count after a
/// rolled-back `delete_node` and every later typed count would be silently WRONG, on the undo path
/// only. Reading the code is how that gets missed; this is how it gets caught.
///
/// `recomputed_etype_counts` is the invariant itself rather than a second implementation of it:
/// every live edge has exactly one `out_adj` entry, so the tally IS the definition.
#[test]
fn the_maintained_etype_counts_match_a_recount_after_every_mutation_kind() {
    let agrees = |st: &Store, what: &str| {
        let want = st.recomputed_etype_counts();

        for (t, &w) in want.iter().enumerate() {
            assert_eq!(
                st.live_etype_count(u32::try_from(t).unwrap()),
                w,
                "type {t} disagrees after {what}"
            );
        }
    };
    let mut b = Builder::default();

    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.edge(0, 1, "R");
    b.edge(0, 2, "R");
    b.edge(1, 2, "S");
    b.edge(2, 2, "R"); // a SELF-LOOP, which is in both `out` and `inc`

    let mut st = b.build();

    agrees(&st, "the builder's load");
    assert_eq!(st.live_etype_count(st.etype_id("R").unwrap()), 3);
    assert_eq!(st.live_etype_count(st.etype_id("S").unwrap()), 1);

    // An ordinary add, and one that INTERNS A NEW TYPE so the table has to grow.
    st.add_edge(1, 0, "R");
    agrees(&st, "add_edge");
    st.add_edge(0, 2, "T");
    agrees(&st, "add_edge interning a new type");
    assert_eq!(st.live_etype_count(st.etype_id("T").unwrap()), 1);

    // A delete, and a PARALLEL pair so the removal cannot be confused with the whole bucket.
    st.add_edge(0, 1, "R");
    agrees(&st, "a parallel add");

    let eid = st
        .out(0)
        .iter()
        .find(|a| a.nbr == 1)
        .map(|a| a.eid)
        .unwrap();

    st.delete_edge(0, 1, eid);
    agrees(&st, "delete_edge");

    // A node delete, cascading over its OUT edges, its IN edges and its self-loop.
    st.delete_node(2);
    agrees(&st, "delete_node with a self-loop");

    // THE TWO WHOLE-`Vec` SITES, reached only through a rollback.
    st.begin();
    st.delete_node(0);
    agrees(&st, "delete_node inside a transaction");
    st.rollback();
    agrees(&st, "ROLLBACK of delete_node (the whole-Vec restore)");

    st.begin();

    let eid2 = st.out(1).iter().map(|a| a.eid).next().unwrap();
    let to = st.out(1).iter().map(|a| a.nbr).next().unwrap();

    st.delete_edge(1, to, eid2);
    agrees(&st, "delete_edge inside a transaction");
    st.rollback();
    agrees(&st, "ROLLBACK of delete_edge");

    // A rolled-back node ADD, which pops the highest id.
    st.begin();

    let fresh = st.add_node(&["N"], &[]);

    st.add_edge(fresh, 1, "R");
    agrees(&st, "an edge on a node added in a transaction");
    st.rollback();
    agrees(&st, "ROLLBACK of add_node (pop_last_node)");

    // And the counts are still the real answer, not merely self-consistent: a rebuilt CSR's
    // partition length is the same number, which is the claim the consumers rely on.
    st.rebuild_csr();

    for t in st.all_etype_ids() {
        assert_eq!(
            st.out_typed_flat(t).map(<[_]>::len),
            Some(st.live_etype_count(t)),
            "the maintained count must equal the FRESH partition's length for type {t}"
        );
    }
}

/// With many edges the rebuild is spread over the reads, and a write starts it again from its first step.
#[test]
fn a_large_overlay_is_rebuilt_one_step_a_read() {
    let mut b = Builder::default();
    for _ in 0..100 {
        b.node(&["N"], &[]);
    }
    for i in 0..100_000u32 {
        b.edge(i % 100, (i / 100) % 100, if i % 3 == 0 { "R" } else { "S" });
    }
    let mut st = b.build();
    let reads_until_fresh = |st: &mut Store| {
        let mut reads = 0;
        while !st.csr_fresh {
            st.rearm_if_warranted();
            reads += 1;
            assert!(reads < 20, "the overlay never became fresh");
        }
        reads
    };
    st.add_edge(0, 1, "R");
    assert_eq!(reads_until_fresh(&mut st), 3 + CSR_STEPS);

    // Written to after each number of steps: what was built before the write must not be used.
    for steps in 1..CSR_STEPS {
        st.add_edge(0, 1, "R");
        for _ in 0..3 + steps {
            st.rearm_if_warranted();
        }
        st.add_edge(2, 3, "T");
        // A light copy has none of the steps, and must not go on from them.
        let mut light = st.clone_as(true);
        assert_eq!(reads_until_fresh(&mut st), 3 + CSR_STEPS);
        assert_eq!(reads_until_fresh(&mut light), 3 + CSR_STEPS);
    }
    st.add_edge(5, 6, "R");
    for _ in 0..5 {
        st.rearm_if_warranted();
    }
    let mut light = st.clone_as(true);
    reads_until_fresh(&mut light);
    reads_until_fresh(&mut st);
    let eids = |all: &[Adj]| all.iter().map(|a| a.eid).collect::<Vec<_>>();
    for store in [&st, &light] {
        for n in 0..100u32 {
            let i = n as usize;
            assert_eq!(eids(store.out(n)), eids(&store.out_adj[i]));
            assert_eq!(eids(store.inc(n)), eids(&store.in_adj[i]));
        }
        let want = store.recomputed_etype_counts();
        for (t, &count) in want.iter().enumerate() {
            assert_eq!(store.out_typed_flat(t as u32).map(<[_]>::len), Some(count));
        }
    }
}

/// `rearm_if_warranted` rebuilds the overlay only after enough reads on a stale one, and a WRITE
/// restarts the count (item 1122).
///
/// The threshold is what protects a write-heavy workload: item 1121 put the rebuild at ~2x one
/// stale read of a filtered typed query, and the sweep at item 1122 found a fixed threshold of 4
/// is the smallest that costs a one-write-one-read cycle nothing measurable while still paying
/// 1.68x at ten reads and 2.74x at twenty. This pins the mechanism those numbers describe: the
/// count, the threshold, and the reset.
#[test]
fn rearm_if_warranted_rebuilds_only_after_enough_stale_reads_and_a_write_resets() {
    let mut b = Builder::default();

    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.edge(0, 1, "R");

    let mut st = b.build();

    assert!(st.csr_fresh, "a loaded store is fresh");

    // A FRESH overlay: the call is a no-op however often it is made. `csr_fresh` alone cannot see
    // this — it is true either way — so the assertion is on the COUNT, which is the gate's only
    // observable. Dropping the `csr_fresh` guard would rebuild every fourth query on a store that
    // needs no rebuild, answer-neutrally, and its mutant survived until this line existed.
    for _ in 0..10 {
        st.rearm_if_warranted();
        assert!(st.csr_fresh, "re-arming a fresh overlay changes nothing");
        assert_eq!(
            st.stale_reads(),
            0.0,
            "a FRESH overlay must count no stale reads"
        );
    }

    st.add_edge(0, 1, "R");
    assert!(!st.csr_fresh, "an adjacency write demotes it");

    // Below the threshold: still stale, so the reads that do not pay for a rebuild do not get one.
    st.rearm_if_warranted();
    assert!(!st.csr_fresh, "one stale read must not trigger a rebuild");
    st.rearm_if_warranted();
    assert!(!st.csr_fresh, "nor two");
    st.rearm_if_warranted();
    assert!(!st.csr_fresh, "nor three");

    // The fourth crosses it.
    st.rearm_if_warranted();
    assert!(st.csr_fresh, "the fourth stale read re-arms the overlay");

    // AND THE WRITE RESETS THE COUNT, which is what keeps a steady stream of small writes from
    // accumulating its way to a rebuild: three reads, a write, three more reads, still stale.
    st.add_edge(1, 0, "R");

    for _ in 0..3 {
        st.rearm_if_warranted();
    }

    st.add_edge(0, 1, "R");

    for _ in 0..3 {
        st.rearm_if_warranted();
        assert!(
            !st.csr_fresh,
            "a write restarts the count, so three reads after it must not re-arm"
        );
    }

    // The rebuild it eventually does is answer-preserving, which is the claim that makes this a
    // route choice rather than a semantic one.
    st.rearm_if_warranted();
    assert!(st.csr_fresh);

    let want = st.recomputed_etype_counts();
    let t = st.etype_id("R").unwrap();

    assert_eq!(st.live_etype_count(t), want[t as usize]);
    assert_eq!(
        st.out_typed_flat(t).map(<[_]>::len),
        Some(st.live_etype_count(t)),
        "the re-armed partition agrees with the maintained count"
    );
}

fn s(x: &str) -> Value {
    Value::Str(x.into())
}
fn n(x: f64) -> Value {
    Value::Num(x)
}

#[test]
fn temporal_props_use_a_typed_column_and_promote_on_mixed_kind() {
    use crate::temporal::{Date, Temporal, TemporalKind, Time};
    let d = |iso: &str| Value::Temporal(Temporal::Date(Date::parse(iso).unwrap()));
    let mut b = Builder::default();
    b.node(&["P"], &[("born", d("1990-01-01"))]);
    b.node(&["P"], &[("born", d("2000-01-01"))]);
    let mut st = b.build();
    // Homogeneous Date props de-box into a typed Temporal column of kind Date.
    assert!(matches!(
        st.column("born"),
        Some(Column::Temporal {
            kind: TemporalKind::Date,
            ..
        })
    ));
    match st.prop(0, "born") {
        Value::Temporal(Temporal::Date(x)) => assert_eq!(x.format(), "1990-01-01"),
        o => panic!("expected a Date, got {o:?}"),
    }
    // Writing a DIFFERENT temporal kind promotes the column to Gen; both
    // values still read back correctly.
    st.set_prop(
        1,
        "born",
        Value::Temporal(Temporal::Time(Time::parse("12:00:00").unwrap())),
    );
    assert!(matches!(st.column("born"), Some(Column::Gen { .. })));
    assert!(matches!(
        st.prop(0, "born"),
        Value::Temporal(Temporal::Date(_))
    ));
    assert!(matches!(
        st.prop(1, "born"),
        Value::Temporal(Temporal::Time(_))
    ));
}

#[test]
fn commit_records_the_change_list_rollback_records_nothing() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[]); // outside a txn → nothing observed
    assert!(st.last_commit_changes().is_empty());

    // A committed transaction publishes exactly its changes, in order.
    st.begin();
    let b = st.add_node(&["P"], &[("name", s("b"))]);
    st.set_prop(a, "age", n(1.0));
    let eid = st.add_edge(a, b, "R");
    st.commit();
    assert_eq!(
        st.last_commit_changes(),
        &[
            Change::NodeAdded(b),
            Change::NodeProp {
                node: a,
                key: "age".into(),
            },
            Change::EdgeAdded(eid),
        ]
    );

    // A rolled-back transaction publishes nothing: `last_commit` still shows
    // the previous COMMIT, unchanged (rollback is not an event).
    let previous: Vec<Change> = st.last_commit_changes().to_vec();
    st.begin();
    st.set_prop(a, "age", n(2.0));
    st.rollback();
    assert_eq!(st.last_commit_changes(), previous.as_slice());
}

#[test]
fn touched_scopes_are_the_distinct_rooms_a_commit_writes() {
    let str_scopes = |scopes: &[Value]| -> Vec<String> {
        scopes
            .iter()
            .map(|v| match v {
                Value::Str(x) => x.to_string(),
                o => format!("{o:?}"),
            })
            .collect()
    };
    let mut st = Builder::default().build();
    st.begin();
    st.add_node(&["Msg"], &[("room", s("A"))]);
    st.add_node(&["Msg"], &[("room", s("B"))]);
    st.add_node(&["Msg"], &[("room", s("A"))]); // duplicate room A
    st.commit();
    let (scopes, open) = st.touched_scopes("room");
    assert_eq!(str_scopes(&scopes), vec!["A", "B"]); // distinct, sorted
    assert!(!open); // every change was scopable

    // A node with no `room` property → fail-open (visible to all).
    st.begin();
    st.add_node(&["Sys"], &[]);
    st.commit();
    let (scopes2, open2) = st.touched_scopes("room");
    assert!(scopes2.is_empty());
    assert!(open2);
}

#[test]
fn last_write_scope_json_renders_scopes_and_open_flag() {
    let mut st = Builder::default().build();
    st.begin();
    st.add_node(&["Msg"], &[("room", s("A"))]);
    st.add_node(&["Msg"], &[("room", s("B"))]);
    st.commit();
    assert_eq!(
        st.last_write_scope_json("room"),
        r#"{"scopes":["A","B"],"open":false}"#
    );

    // An unscopable change (no `room`) flips open to true.
    st.begin();
    st.add_node(&["Sys"], &[]);
    st.commit();
    assert_eq!(
        st.last_write_scope_json("room"),
        r#"{"scopes":[],"open":true}"#
    );
}

/// Owner ruling 2026-12-09 (item 3695): a write that changes nothing is not a change, so it records no [`Change`] —
/// single and bulk, set and remove, node and edge. The pure-TS engine emits no event for the same writes.
#[test]
fn cdc_skips_no_op_writes() {
    let mut st = Builder::default().build();
    let a = st.add_node(
        &["P"],
        &[
            ("k", n(1.0)),
            ("z", n(0.0)),
            ("l", Value::List(vec![n(1.0)])),
        ],
    );
    let b = st.add_node(&["P"], &[("k", n(2.0))]);
    let e = st.add_edge(a, b, "R");
    st.set_edge_prop(e, "w", n(5.0));

    st.begin();
    st.set_prop(a, "k", n(1.0)); // same value
    st.set_prop(a, "l", Value::List(vec![n(1.0)])); // equal list
    st.set_props("k", vec![(a, n(1.0)), (b, n(2.0))]); // bulk, all same
    st.remove_prop(a, "absent");
    st.remove_props("absent", vec![a, b]);
    st.set_edge_prop(e, "w", n(5.0));
    st.set_edge_props("w", vec![(e, n(5.0))]);
    st.remove_edge_prop(e, "absent");
    st.remove_edge_props("absent", vec![e]);
    st.commit();
    assert_eq!(st.last_commit_changes(), &[] as &[Change]);

    // Real changes still record, once each; `-0` over `0` is a change (its bits differ).
    st.begin();
    st.set_prop(a, "z", n(-0.0));
    st.set_props("k", vec![(a, n(1.0)), (b, n(3.0))]);
    st.remove_prop(a, "l");
    st.set_edge_prop(e, "w", n(6.0));
    st.remove_edge_props("w", vec![e]);
    st.commit();
    assert_eq!(
        st.last_commit_changes(),
        &[
            Change::NodeProp {
                node: a,
                key: "z".into()
            },
            Change::NodeProp {
                node: b,
                key: "k".into()
            },
            Change::NodeProp {
                node: a,
                key: "l".into()
            },
            Change::EdgeProp {
                eid: e,
                key: "w".into()
            },
            Change::EdgeProp {
                eid: e,
                key: "w".into()
            },
        ]
    );
}

#[test]
fn cdc_reports_delete_as_one_node_deleted() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[]);
    let b = st.add_node(&["P"], &[]);
    st.add_edge(a, b, "R");
    st.begin();
    st.delete_node(a); // cascades the edge — reported as one NodeDeleted
    st.commit();
    assert_eq!(st.last_commit_changes(), &[Change::NodeDeleted(a)]);
}

#[test]
fn set_null_no_longer_de_opts_the_column() {
    use crate::value::Value;
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("age", n(30.0))]);
    let _b = st.add_node(&["P"], &[("age", n(40.0))]);
    assert!(
        matches!(st.column("age"), Some(Column::Num { .. })),
        "starts Num"
    );
    st.set_prop(a, "age", Value::Null); // present-null
    assert!(
        matches!(st.column("age"), Some(Column::Num { .. })),
        "SET null keeps the column TYPED (no Gen de-opt) — the footgun is gone"
    );
    assert!(
        st.has_prop(a, "age") && st.prop(a, "age").is_null(),
        "present-null"
    );
    assert!(
        matches!(st.prop(_b, "age"), Value::Num(x) if x == 40.0),
        "sibling value intact + typed"
    );
    // remove the null -> column stays Num, node absent
    st.remove_prop(a, "age");
    assert!(!st.has_prop(a, "age"));
    assert!(matches!(st.column("age"), Some(Column::Num { .. })));
}

#[test]
fn required_constraint_declared_and_checked() {
    let mut st = Builder::default().build();
    st.add_node(&["User"], &[("email", s("a@x"))]);
    // Every User has email → the constraint declares, and the check passes.
    assert!(st.create_required_constraint("User", "email").is_ok());
    assert!(st.check_required_for_label("User").is_ok());
    // A User missing email → the check fails (present-null would pass; absence
    // is the violation).
    st.add_node(&["User"], &[("name", s("b"))]);
    assert!(st.check_required_for_label("User").is_err());
    // Declaring on already-violating data errors.
    let mut st2 = Builder::default().build();
    st2.add_node(&["User"], &[("name", s("x"))]);
    assert!(st2.create_required_constraint("User", "email").is_err());
}

#[test]
fn dotted_path_index_maintained_through_mutations() {
    use crate::value::make_record;
    let city = |c: &str| make_record(vec![(crate::gstr::GStr::from("city"), s(c))]);
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("meta", city("NYC"))]);
    let b = st.add_node(&["P"], &[("meta", city("LA"))]);
    let c = st.add_node(&["P"], &[("meta", city("NYC"))]);
    // Built from existing data: index on the record sub-field `meta.city`.
    st.create_index("meta.city");
    let nyc = |st: &Store| {
        let mut v = st.index_lookup("meta.city", &s("NYC")).unwrap();
        v.sort_unstable();
        v
    };
    assert_eq!(nyc(&st), vec![a, c]);
    assert_eq!(st.index_lookup("meta.city", &s("LA")).unwrap(), vec![b]);

    // Maintained on a write: change b's city to NYC.
    st.set_prop(b, "meta", city("NYC"));
    assert_eq!(nyc(&st), vec![a, b, c]);
    // …and on delete.
    st.delete_node(a);
    assert_eq!(nyc(&st), vec![b, c]);
    // No index on this path → None (distinct from an empty match).
    assert!(st.index_lookup("meta.zip", &n(1.0)).is_none());
}

/// Build an empty store, add two nodes and an edge, and read it all back —
/// hand-verified: ids 0 and 1, one out-edge 0→1 mirrored as an in-edge.
#[test]
fn add_nodes_and_edge_then_read_back() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("name", s("a"))]);
    let b = st.add_node(&["P"], &[("name", s("b"))]);
    assert_eq!((a, b), (0, 1));
    assert_eq!(st.node_count(), 2);
    st.add_edge(a, b, "R");
    assert_eq!(st.nodes_with_label("P"), &[0, 1]);
    assert_eq!(st.out(a).len(), 1);
    assert_eq!(st.out(a)[0].nbr, b);
    assert_eq!(st.inc(b)[0].nbr, a);
    assert_eq!(st.out(a)[0].eid, st.inc(b)[0].eid); // shared edge id
    assert!(matches!(st.prop(a, "name"), Value::Str(x) if &*x == "a"));
}

/// Adding a node AFTER a property column exists extends that column with an
/// absent slot: the old node keeps its value, the new node reads NULL.
#[test]
fn add_node_extends_existing_columns() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("age", n(30.0))]);
    let b = st.add_node(&["P"], &[]); // no age
    assert!(matches!(st.prop(a, "age"), Value::Num(x) if x == 30.0));
    assert!(st.prop(b, "age").is_null());
}

/// Writing a value of a different type promotes the column to `Gen`; both the
/// old-typed and new value read back correctly.
#[test]
fn set_prop_promotes_on_type_change() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("v", n(1.0))]);
    let b = st.add_node(&["P"], &[("v", n(2.0))]);
    st.set_prop(a, "v", s("two")); // Num column, Str value -> promote to Gen
    assert!(matches!(st.prop(a, "v"), Value::Str(x) if &*x == "two"));
    assert!(matches!(st.prop(b, "v"), Value::Num(x) if x == 2.0)); // preserved
}

/// `remove_prop` makes the property read NULL again; overwriting sets it.
#[test]
fn set_and_remove_prop() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("age", n(30.0))]);
    st.set_prop(a, "age", n(31.0));
    assert!(matches!(st.prop(a, "age"), Value::Num(x) if x == 31.0));
    st.remove_prop(a, "age");
    assert!(st.prop(a, "age").is_null());
}

/// A repeated edge type interns once (same `etype`) but each edge gets a
/// distinct `eid`. Ids continue after a `build()`-created edge.
#[test]
fn edge_type_interns_once_ids_unique() {
    let mut b = Builder::default();
    let x = b.node(&["P"], &[]);
    let y = b.node(&["P"], &[]);
    b.edge(x, y, "R"); // eid 0 at build
    let mut st = b.build();
    st.add_edge(x, y, "R"); // eid 1, same type
    st.add_edge(x, y, "S"); // eid 2, new type
    assert_eq!(st.out(x).len(), 3);
    let eids: Vec<u32> = st.out(x).iter().map(|a| a.eid).collect();
    assert_eq!(eids, vec![0, 1, 2]); // continued, unique
    assert_eq!(st.out(x)[0].etype, st.out(x)[1].etype); // R == R
    assert_ne!(st.out(x)[1].etype, st.out(x)[2].etype); // R != S
}

/// `delete_edge` removes the edge from both endpoints and is idempotent.
#[test]
fn delete_edge_detaches_both_sides() {
    let mut st = Builder::default().build();
    let a = st.add_node(&[], &[]);
    let b = st.add_node(&[], &[]);
    st.add_edge(a, b, "R");
    let eid = st.out(a)[0].eid;
    st.delete_edge(a, b, eid);
    assert!(st.out(a).is_empty());
    assert!(st.inc(b).is_empty());
    st.delete_edge(a, b, eid); // no-op the second time
    assert!(st.out(a).is_empty());
}

/// `delete_node` tombstones the node, detaches its edges from the neighbours'
/// mirror lists, clears its props, and drops it from scans. Hand-traced on
/// a→b, a→c, b→c: deleting b leaves a→c only, c with one incoming (from a).
#[test]
fn label_bucket_stays_sorted_through_delete_rollback() {
    let mut st = Builder::default().build();
    let ids: Vec<u32> = (0..6)
        .map(|i| st.add_node(&["P"], &[("age", n(f64::from(i)))]))
        .collect();
    st.create_index("age");
    // Delete a MIDDLE node in a transaction, then roll back (un-tombstone).
    st.begin();
    st.delete_node(ids[2]);
    st.rollback();
    // The label bucket must be sorted again — the restore re-inserts in place,
    // not appended — so the id-order scan seed and the binary-search label
    // intersection in `index_seek_ids` stay correct.
    let bucket = st.nodes_with_label("P");
    assert_eq!(bucket.len(), 6);
    assert!(
        bucket.windows(2).all(|w| w[0] < w[1]),
        "bucket not sorted after rollback: {bucket:?}"
    );
    // And the hash index still resolves the restored middle node.
    assert_eq!(st.index_lookup("age", &n(2.0)).unwrap(), vec![ids[2]]);
}

#[test]
fn delete_node_tombstones_and_cleans_up() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("name", s("a"))]);
    let b = st.add_node(&["P"], &[("name", s("b"))]);
    let c = st.add_node(&["P"], &[("name", s("c"))]);
    st.add_edge(a, b, "R");
    st.add_edge(a, c, "R");
    st.add_edge(b, c, "R");
    st.delete_node(b);

    assert!(!st.is_alive(b));
    assert_eq!(st.all_nodes(), vec![a, c]);
    assert_eq!(st.nodes_with_label("P"), &[a, c]); // b removed from bucket
    assert_eq!(st.out(a).len(), 1); // a→b gone, a→c stays
    assert_eq!(st.out(a)[0].nbr, c);
    assert_eq!(st.inc(c).len(), 1); // b→c gone, a→c stays
    assert_eq!(st.inc(c)[0].nbr, a);
    assert!(st.out(b).is_empty());
    assert!(st.prop(b, "name").is_null()); // props cleared
    assert!(!st.prop(a, "name").is_null()); // neighbour intact
    st.delete_node(b); // idempotent
    assert_eq!(st.all_nodes(), vec![a, c]);
}

/// A self-loop is detached without panicking when its node is deleted.
#[test]
fn delete_node_with_self_loop() {
    let mut st = Builder::default().build();
    let a = st.add_node(&[], &[]);
    st.add_edge(a, a, "R");
    st.delete_node(a);
    assert!(!st.is_alive(a));
    assert!(st.out(a).is_empty());
    assert!(st.inc(a).is_empty());
}

// --- Transactions ---

/// Commit keeps the changes; the log is discarded.
#[test]
fn commit_keeps_changes() {
    let mut st = Builder::default().build();
    st.begin();
    let a = st.add_node(&["P"], &[("name", s("a"))]);
    st.commit();
    assert_eq!(st.node_count(), 1);
    assert!(matches!(st.prop(a, "name"), Value::Str(x) if &*x == "a"));
}

/// Rolling back an `add_node` truly removes it: node_count returns to 0 and
/// the columns shrink back (not merely tombstoned).
#[test]
fn rollback_add_node_shrinks_back() {
    let mut st = Builder::default().build();
    st.begin();
    st.add_node(&["P"], &[("name", s("a"))]);
    st.add_node(&["P"], &[("name", s("b"))]);
    assert_eq!(st.node_count(), 2);
    st.rollback();
    assert_eq!(st.node_count(), 0);
    assert!(st.all_nodes().is_empty());
    assert!(st.nodes_with_label("P").is_empty());
}

/// Rolling back `set_prop` restores the exact prior cell (present value).
#[test]
fn rollback_set_prop_restores_value() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("age", n(30.0))]); // committed (autocommit)
    st.begin();
    st.set_prop(a, "age", n(99.0));
    st.set_prop(a, "age", s("oops")); // also promotes column to Gen
    assert!(matches!(st.prop(a, "age"), Value::Str(x) if &*x == "oops"));
    st.rollback();
    assert!(matches!(st.prop(a, "age"), Value::Num(x) if x == 30.0));
}

/// Rolling back a newly-set property (absent before) makes it absent again.
#[test]
fn rollback_new_prop_becomes_absent() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[]);
    st.begin();
    st.set_prop(a, "age", n(30.0));
    st.rollback();
    assert!(st.prop(a, "age").is_null());
    assert!(!st.has_prop(a, "age"));
}

/// Rolling back `add_edge` removes it from both endpoints.
#[test]
fn rollback_add_edge() {
    let mut st = Builder::default().build();
    let a = st.add_node(&[], &[]);
    let b = st.add_node(&[], &[]);
    st.begin();
    st.add_edge(a, b, "R");
    st.rollback();
    assert!(st.out(a).is_empty());
    assert!(st.inc(b).is_empty());
}

/// Rolling back `delete_node` restores it fully: tombstone, adjacency (its own
/// lists AND the neighbours' mirrors), label membership, and properties.
/// Hand-traced on a→b, b→c: delete b, then roll back → identical to before.
#[test]
fn rollback_delete_node_restores_everything() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("name", s("a"))]);
    let b = st.add_node(&["P"], &[("name", s("b"))]);
    let c = st.add_node(&["P"], &[("name", s("c"))]);
    st.add_edge(a, b, "R");
    st.add_edge(b, c, "R");
    st.begin();
    st.delete_node(b);
    assert!(!st.is_alive(b));
    st.rollback();

    assert!(st.is_alive(b));
    assert_eq!(st.nodes_with_label("P").len(), 3);
    assert!(matches!(st.prop(b, "name"), Value::Str(x) if &*x == "b"));
    // adjacency restored on all three nodes
    assert_eq!(st.out(a).len(), 1); // a→b
    assert_eq!(st.out(a)[0].nbr, b);
    assert_eq!(st.out(b).len(), 1); // b→c
    assert_eq!(st.out(b)[0].nbr, c);
    assert_eq!(st.inc(b).len(), 1); // a→b mirror
    assert_eq!(st.inc(c).len(), 1); // b→c mirror
}

/// `savepoint` + `rollback_to` give per-statement atomicity: the first
/// statement's writes survive, the second's are undone, the transaction stays
/// open, and the final commit keeps only the first.
#[test]
fn savepoint_rolls_back_one_statement() {
    let mut st = Builder::default().build();
    st.begin();
    let a = st.add_node(&["P"], &[("name", s("a"))]); // statement 1
    let mark = st.savepoint();
    let b = st.add_node(&["P"], &[("name", s("b"))]); // statement 2
    st.add_edge(a, b, "R");
    st.rollback_to(mark); // undo statement 2 only
    assert_eq!(st.node_count(), 1); // b popped
    assert!(st.out(a).is_empty()); // edge gone
    st.commit();
    assert_eq!(st.node_count(), 1);
    assert!(matches!(st.prop(a, "name"), Value::Str(x) if &*x == "a"));
}

// --- Edge properties ---

/// Set / read / remove an edge property, keyed by the edge's eid.
#[test]
fn edge_property_set_read_remove() {
    let mut st = Builder::default().build();
    let a = st.add_node(&[], &[]);
    let b = st.add_node(&[], &[]);
    st.add_edge(a, b, "R");
    let eid = st.out(a)[0].eid;
    assert!(st.edge_prop(eid, "weight").is_null()); // absent
    st.set_edge_prop(eid, "weight", n(0.5));
    assert!(st.has_edge_prop(eid, "weight"));
    assert!(matches!(st.edge_prop(eid, "weight"), Value::Num(x) if x == 0.5));
    st.remove_edge_prop(eid, "weight");
    assert!(!st.has_edge_prop(eid, "weight"));
    assert!(st.edge_prop(eid, "weight").is_null());
}

/// The numeric edge overlay tracks the boxed source of truth through every
/// mutation, and demotes a key that gains a non-numeric value.
#[test]
fn edge_num_overlay_tracks_boxed() {
    // Edges via the Builder (as the bench / from_ndjson do), so build() leaves the
    // overlay fresh and the incremental set-maintenance keeps it so.
    let mut b = Builder::default();
    let ids: Vec<u32> = (0..6).map(|_| b.node(&[], &[])).collect();
    for i in 0..5 {
        b.edge(ids[i], ids[i + 1], "R");
    }
    let mut st = b.build();
    let eids: Vec<u32> = (0..5).map(|i| st.out(i)[0].eid).collect();
    // Overlay agrees with edge_prop for every eid, for a numeric key.
    let agree = |st: &Store, key: &str| {
        let Some((data, present)) = st.edge_num_column(key) else {
            return None; // key not overlaid
        };
        for (idx, &eid) in eids.iter().enumerate() {
            let boxed = st.edge_prop(eid, key);
            let ov = if present[eid as usize] {
                Value::Num(data[eid as usize])
            } else {
                Value::Null
            };
            assert!(
                crate::value::equals(&boxed, &ov) || (boxed.is_null() && ov.is_null()),
                "overlay/boxed mismatch at eid {eid} (row {idx})"
            );
        }
        Some(())
    };
    for &eid in &eids {
        st.set_edge_prop(eid, "w", n(f64::from(eid) * 2.0));
    }
    assert!(
        agree(&st, "w").is_some(),
        "w should be overlaid after bulk set"
    );
    // Remove one, mutate another — overlay still agrees.
    st.remove_edge_prop(eids[1], "w");
    st.set_edge_prop(eids[2], "w", n(99.0));
    agree(&st, "w");
    // A non-numeric write demotes the key (readers fall back to boxed).
    st.set_edge_prop(eids[0], "w", s("hello"));
    assert!(
        st.edge_num_column("w").is_none(),
        "a Str value demotes the overlay"
    );
    assert!(matches!(st.edge_prop(eids[0], "w"), Value::Str(ref x) if &**x == "hello"));
    // A separate numeric key stays overlaid and correct.
    st.set_edge_prop(eids[3], "k", n(7.0));
    st.set_edge_prop(eids[4], "k", n(8.0));
    assert!(agree(&st, "k").is_some());
    // A fresh add_edge invalidates the overlay (eid space grew) → boxed fallback.
    st.add_edge(0, 2, "R");
    assert!(
        st.edge_num_column("k").is_none(),
        "add_edge invalidates the overlay"
    );
    assert!(matches!(st.edge_prop(eids[3], "k"), Value::Num(x) if x == 7.0));
    // boxed still right
}

/// An edge property write rolls back with the transaction.
#[test]
fn edge_property_rolls_back() {
    let mut st = Builder::default().build();
    let a = st.add_node(&[], &[]);
    let b = st.add_node(&[], &[]);
    st.add_edge(a, b, "R");
    let eid = st.out(a)[0].eid;
    st.set_edge_prop(eid, "weight", n(1.0)); // committed (autocommit)
    st.begin();
    st.set_edge_prop(eid, "weight", n(2.0));
    st.set_edge_prop(eid, "fresh", s("x"));
    st.rollback();
    assert!(matches!(st.edge_prop(eid, "weight"), Value::Num(x) if x == 1.0)); // restored
    assert!(!st.has_edge_prop(eid, "fresh")); // new key gone
}

// --- Unique constraints ---

/// A unique constraint on already-conforming data is accepted; check passes.
#[test]
fn unique_constraint_accepts_conforming_data() {
    let mut st = Builder::default().build();
    st.add_node(&["User"], &[("email", s("a@x"))]);
    st.add_node(&["User"], &[("email", s("b@x"))]);
    assert!(st.create_unique_constraint("User", &["email"]).is_ok());
    assert!(st.check_unique_for_label("User").is_ok());
}

/// A unique constraint CREATES a visible hash index on its first key when none exists (owner ruling 2026-12-13, item
/// 2767 lever 2), as the TS engine does: without it every write statement re-scanned the whole label. An existing
/// index is reused, a refused declaration leaves no index behind, and the index cannot be dropped while it backs the
/// constraint (mirroring TS).
#[test]
fn unique_constraint_creates_its_index() {
    let mut st = Builder::default().build();
    st.add_node(&["User"], &[("email", s("a@x")), ("org", s("o"))]);
    assert!(!st.has_hash_index("email"));
    st.create_unique_constraint("User", &["email"]).unwrap();
    assert!(
        st.has_hash_index("email"),
        "the constraint created its index"
    );
    assert_eq!(
        st.hash_index_keys(),
        vec!["email".to_string()],
        "visible, and only the first key's"
    );
    st.create_unique_constraint("User", &["email", "org"])
        .unwrap();
    assert_eq!(
        st.hash_index_keys(),
        vec!["email".to_string()],
        "an existing index is reused"
    );
    assert!(
        st.drop_vertex_index("email").is_err(),
        "it backs the constraint"
    );

    let mut dup = Builder::default().build();
    dup.add_node(&["User"], &[("email", s("d"))]);
    dup.add_node(&["User"], &[("email", s("d"))]);
    assert!(dup.create_unique_constraint("User", &["email"]).is_err());
    assert!(
        !dup.has_hash_index("email"),
        "a refused declaration leaves no index"
    );
}

/// The auto-created index is schema created in the transaction, so a rollback removes it with the constraint.
#[test]
fn rollback_removes_a_unique_constraints_auto_index() {
    let mut st = Builder::default().build();
    st.add_node(&["User"], &[("email", s("a@x"))]);
    st.begin();
    st.snapshot_schema_for_tx();
    st.create_unique_constraint("User", &["email"]).unwrap();
    assert!(st.has_hash_index("email"));
    st.rollback();
    assert!(st.unique_constraints().is_empty());
    assert!(
        !st.has_hash_index("email"),
        "the auto index rolled back with its constraint"
    );
}

/// Declaring a constraint the data already violates errors.
#[test]
fn unique_constraint_rejects_existing_duplicate() {
    let mut st = Builder::default().build();
    st.add_node(&["User"], &[("email", s("dup"))]);
    st.add_node(&["User"], &[("email", s("dup"))]);
    assert!(st.create_unique_constraint("User", &["email"]).is_err());
}

/// After a constraint, a duplicate added at the store level is detected by the
/// check (the store primitive itself stays infallible; enforcement is the
/// caller's, as the write statements do).
#[test]
fn unique_check_detects_new_duplicate() {
    let mut st = Builder::default().build();
    st.add_node(&["User"], &[("email", s("x"))]);
    st.create_unique_constraint("User", &["email"]).unwrap();
    st.add_node(&["User"], &[("email", s("x"))]); // primitive allows it
    assert!(st.check_unique_for_label("User").is_err()); // check catches it
}

/// Conflict-target inference: the constraint keys are returned when the
/// pattern's key set covers them.
#[test]
fn unique_keys_for_infers_target() {
    let mut st = Builder::default().build();
    st.create_unique_constraint("User", &["email"]).unwrap();
    assert_eq!(
        st.unique_keys_for("User", &["email".into(), "name".into()]),
        Some(vec!["email".into()])
    );
    assert_eq!(st.unique_keys_for("User", &["name".into()]), None);
    assert_eq!(st.unique_keys_for("Other", &["email".into()]), None);
}

/// `transaction` commits on `Ok` and rolls back on `Err`.
#[test]
fn transaction_commits_ok_rolls_back_err() {
    let mut st = Builder::default().build();
    let r: Result<u32, ()> = st.transaction(|s| Ok(s.add_node(&["P"], &[])));
    assert!(r.is_ok());
    assert_eq!(st.node_count(), 1);

    let r: Result<(), &str> = st.transaction(|s| {
        s.add_node(&["P"], &[]);
        Err("boom")
    });
    assert_eq!(r, Err("boom"));
    assert_eq!(st.node_count(), 1); // the aborted add was rolled back
}

// --- opt-in edge-type index (G5) ---

/// A small multi-type graph: node 0 knows 1 and likes 2; node 1 knows 2.
fn typed_graph() -> Store {
    let mut b = Builder::default();
    for _ in 0..3 {
        b.node(&["V"], &[]);
    }
    b.edge(0, 1, "KNOWS");
    b.edge(0, 2, "LIKES");
    b.edge(1, 2, "KNOWS");
    b.build()
}

/// The typed neighbours of `node` along `etype` (out), as a sorted id list.
fn out_ids(st: &Store, node: u32, ty: &str) -> Vec<u32> {
    let et = st.etype_id(ty).unwrap();
    let mut v: Vec<u32> = st.out_typed(node, et).iter().map(|a| a.nbr).collect();
    v.sort_unstable();
    v
}

/// The index, once built, agrees with a manual type-filter of the flat
/// adjacency for every node and type.
#[test]
fn edge_type_index_matches_flat_scan() {
    let mut st = typed_graph();
    st.create_edge_type_index();
    assert!(st.has_edge_type_index());
    for node in 0..st.node_count() as u32 {
        for ty in ["KNOWS", "LIKES"] {
            let et = st.etype_id(ty).unwrap();
            let mut scan: Vec<u32> = st
                .out(node)
                .iter()
                .filter(|a| a.etype == et)
                .map(|a| a.nbr)
                .collect();
            scan.sort_unstable();
            assert_eq!(out_ids(&st, node, ty), scan, "node {node} type {ty}");
        }
    }
    // node 0: KNOWS -> {1}, LIKES -> {2}
    assert_eq!(out_ids(&st, 0, "KNOWS"), vec![1]);
    assert_eq!(out_ids(&st, 0, "LIKES"), vec![2]);
}

/// add_edge keeps the index current (the O(1) hot path).
#[test]
fn edge_type_index_tracks_add() {
    let mut st = typed_graph();
    st.create_edge_type_index();
    st.add_edge(0, 2, "KNOWS");
    assert_eq!(out_ids(&st, 0, "KNOWS"), vec![1, 2]); // 0 now KNOWS 1 and 2
}

/// delete_edge and delete_node keep the index current, including neighbours'
/// incoming buckets.
#[test]
fn edge_type_index_tracks_delete() {
    let mut st = typed_graph();
    st.create_edge_type_index();
    let et = st.etype_id("KNOWS").unwrap();
    // delete 0-KNOWS->1: gone from 0's out bucket AND 1's in bucket.
    st.delete_edge(0, 1, 0);
    assert_eq!(out_ids(&st, 0, "KNOWS"), Vec::<u32>::new());
    let in1: Vec<u32> = st.in_typed(1, et).iter().map(|a| a.nbr).collect();
    assert_eq!(in1, Vec::<u32>::new());
    // delete node 2: removes 0-LIKES->2 and 1-KNOWS->2 mirrors.
    st.delete_node(2);
    assert_eq!(out_ids(&st, 0, "LIKES"), Vec::<u32>::new());
    assert_eq!(out_ids(&st, 1, "KNOWS"), Vec::<u32>::new());
}

/// Deleting a node removes exactly ONE entry from each neighbour's type bucket,
/// in the right DIRECTION, leaving the survivors in bucket order.
///
/// `edge_type_index_tracks_delete` cannot show this: every bucket it asserts on ends
/// up EMPTY, so a mutant that clears the whole bucket passes it, and `out_ids` sorts,
/// so one that scrambles the order passes too. Bucket order is observable — it is the
/// slice `out_typed` hands the traversal — so this reads the buckets RAW.
///
/// The fixture gives the hub a same-etype survivor on BOTH sides, which is what makes
/// "drop one" distinguishable from "drop all" and from "drop from the other direction"
/// (item 674; the same fixture blind spot as items 663 and 664).
#[test]
fn deleting_a_node_drops_one_type_bucket_entry_per_edge_and_keeps_the_order() {
    let mut b = Builder::default();
    for _ in 0..8 {
        b.node(&["V"], &[]);
    }
    // Hub 0's OUT/KNOWS bucket, in insertion order: [1, 2, 3, 4, 5].
    //
    // FIVE entries with the victim at index 1 is deliberate, and the first version of
    // this test got it wrong: with the bucket [1, 2, 3] a `swap_remove` moves the LAST
    // element into the gap and yields [1, 3] — exactly what `retain` gives, so the
    // order assertion was decorative and that mutant SURVIVED. At this length the two
    // part company: `retain` leaves [1, 3, 4, 5], `swap_remove` leaves [1, 5, 3, 4].
    b.edge(0, 1, "KNOWS");
    b.edge(0, 2, "KNOWS");
    b.edge(0, 3, "KNOWS");
    b.edge(0, 4, "KNOWS");
    b.edge(0, 5, "KNOWS");
    // Hub 0's IN/KNOWS bucket: [6, 7] — must be untouched by deleting 2.
    b.edge(6, 0, "KNOWS");
    b.edge(7, 0, "KNOWS");
    // A second etype on the hub whose only member is the victim: its key must go.
    b.edge(0, 2, "LIKES");
    // Victim 2 also has an OUT edge, so the `&out` detach loop is exercised too.
    b.edge(2, 3, "KNOWS");
    let mut st = b.build();
    st.create_edge_type_index();

    let knows = st.etype_id("KNOWS").unwrap();
    let likes = st.etype_id("LIKES").unwrap();
    let out_raw = |st: &Store, n: u32, et: u32| -> Vec<u32> {
        st.out_typed(n, et).iter().map(|a| a.nbr).collect()
    };
    let in_raw = |st: &Store, n: u32, et: u32| -> Vec<u32> {
        st.in_typed(n, et).iter().map(|a| a.nbr).collect()
    };

    assert_eq!(out_raw(&st, 0, knows), vec![1, 2, 3, 4, 5], "precondition");
    assert_eq!(in_raw(&st, 0, knows), vec![6, 7], "precondition");

    st.delete_node(2);

    // The entry at index 1 is gone and the survivors keep their relative order.
    // `swap_remove` would leave [1, 5, 3, 4] here, which this distinguishes.
    assert_eq!(
        out_raw(&st, 0, knows),
        vec![1, 3, 4, 5],
        "one dropped, order kept"
    );
    // The OTHER direction on the same node and etype is untouched.
    assert_eq!(in_raw(&st, 0, knows), vec![6, 7], "wrong-direction drop");
    // The etype whose only member was the victim is now absent, not merely empty.
    assert_eq!(out_raw(&st, 0, likes), Vec::<u32>::new());
    // The victim's own OUT edge was detached from node 3's IN bucket.
    assert_eq!(in_raw(&st, 3, knows), vec![0], "victim's out-edge mirror");
    // The victim's own buckets are empty.
    assert_eq!(out_raw(&st, 2, knows), Vec::<u32>::new());
    assert_eq!(in_raw(&st, 2, knows), Vec::<u32>::new());

    // And the index still agrees with a filter of the flat adjacency everywhere.
    for n in 0..st.node_count() as u32 {
        for et in [knows, likes] {
            let flat: Vec<u32> = st
                .out(n)
                .iter()
                .filter(|a| a.etype == et)
                .map(|a| a.nbr)
                .collect();
            assert_eq!(out_raw(&st, n, et), flat, "node {n} etype {et} out");
            let flat_in: Vec<u32> = st
                .inc(n)
                .iter()
                .filter(|a| a.etype == et)
                .map(|a| a.nbr)
                .collect();
            assert_eq!(in_raw(&st, n, et), flat_in, "node {n} etype {et} in");
        }
    }
}

/// `delete_edge` removes exactly ONE entry from each endpoint's type bucket and leaves
/// the survivors in bucket order.
///
/// The delete_node twin of this test explains the fixture; the same two blind spots apply
/// to `edge_type_index_tracks_delete`, which asserts only on buckets that end up EMPTY and
/// reads them through a SORTING helper. `delete_edge` is the hotter path of the two and is
/// also what `Undo::AddEdge` rolls back through (item 675).
#[test]
fn deleting_an_edge_drops_one_type_bucket_entry_and_keeps_the_order() {
    let mut b = Builder::default();
    for _ in 0..7 {
        b.node(&["V"], &[]);
    }
    // Hub 0's OUT/KNOWS bucket: [1, 2, 3, 4, 5]. Five with the victim at index 1, so
    // `retain` ([1,3,4,5]) and `swap_remove` ([1,5,3,4]) are distinguishable.
    b.edge(0, 1, "KNOWS");
    b.edge(0, 2, "KNOWS");
    b.edge(0, 3, "KNOWS");
    b.edge(0, 4, "KNOWS");
    b.edge(0, 5, "KNOWS");
    // Hub 0's IN/KNOWS bucket: [6] — must survive deleting an OUT edge.
    b.edge(6, 0, "KNOWS");
    let mut st = b.build();
    st.create_edge_type_index();

    let knows = st.etype_id("KNOWS").unwrap();
    let out_raw = |st: &Store, n: u32, et: u32| -> Vec<u32> {
        st.out_typed(n, et).iter().map(|a| a.nbr).collect()
    };
    let in_raw = |st: &Store, n: u32, et: u32| -> Vec<u32> {
        st.in_typed(n, et).iter().map(|a| a.nbr).collect()
    };

    assert_eq!(out_raw(&st, 0, knows), vec![1, 2, 3, 4, 5], "precondition");

    // Delete 0 -KNOWS-> 2, reading the eid off the adjacency rather than assuming it.
    let eid = st
        .out(0)
        .iter()
        .find(|a| a.nbr == 2)
        .expect("edge 0->2")
        .eid;
    st.delete_edge(0, 2, eid);

    assert_eq!(
        out_raw(&st, 0, knows),
        vec![1, 3, 4, 5],
        "one dropped, order kept"
    );
    // The other direction on the same node and etype is untouched.
    assert_eq!(in_raw(&st, 0, knows), vec![6], "wrong-direction drop");
    // And node 2's IN bucket lost its only entry.
    assert_eq!(in_raw(&st, 2, knows), Vec::<u32>::new());

    // Endpoint order is documented as irrelevant: deleting with the arguments SWAPPED
    // must work the same. 0 -KNOWS-> 3 via (3, 0).
    let eid3 = st
        .out(0)
        .iter()
        .find(|a| a.nbr == 3)
        .expect("edge 0->3")
        .eid;
    st.delete_edge(3, 0, eid3);
    assert_eq!(out_raw(&st, 0, knows), vec![1, 4, 5], "swapped endpoints");

    // The index still agrees with a filter of the flat adjacency everywhere.
    for n in 0..st.node_count() as u32 {
        let flat: Vec<u32> = st
            .out(n)
            .iter()
            .filter(|a| a.etype == knows)
            .map(|a| a.nbr)
            .collect();
        assert_eq!(out_raw(&st, n, knows), flat, "node {n} out");
        let flat_in: Vec<u32> = st
            .inc(n)
            .iter()
            .filter(|a| a.etype == knows)
            .map(|a| a.nbr)
            .collect();
        assert_eq!(in_raw(&st, n, knows), flat_in, "node {n} in");
    }
}

/// Transaction rollback restores the index exactly (a per-node rebuild off the
/// restored flat adjacency, so no delta bookkeeping can drift).
#[test]
fn edge_type_index_survives_rollback() {
    let mut st = typed_graph();
    st.create_edge_type_index();
    st.begin();
    st.add_edge(0, 2, "KNOWS"); // 0 KNOWS {1,2} inside the txn
    st.delete_edge(1, 2, 2); // 1 KNOWS {} inside the txn
    assert_eq!(out_ids(&st, 0, "KNOWS"), vec![1, 2]);
    st.rollback();
    // Back to the committed shape: 0 KNOWS {1}, 1 KNOWS {2}.
    assert_eq!(out_ids(&st, 0, "KNOWS"), vec![1]);
    assert_eq!(out_ids(&st, 1, "KNOWS"), vec![2]);
}

/// Rolling back a delete restores each type bucket to mirror the adjacency EXACTLY,
/// including the fact that a restore APPENDS rather than restoring position.
///
/// `edge_type_index_survives_rollback` cannot show this: its buckets are one or two
/// entries long and it reads them through the SORTING `out_ids` helper, so neither the
/// append order nor an over-eager rebuild is visible to it (item 676; the same blind spot
/// as items 674 and 675).
///
/// The load-bearing detail is that rollback does NOT undo the adjacency's ORDER. The
/// forward delete removes the entry from the middle and the restore pushes it back at the
/// END, so the adjacency ends up [1, 3, 4, 5, 2] — and the bucket has to match THAT, not
/// the original [1, 2, 3, 4, 5]. Asserting the pre-delete order here would be asserting a
/// property the engine does not have.
#[test]
fn rolling_back_a_delete_leaves_each_type_bucket_mirroring_the_adjacency() {
    let mut b = Builder::default();
    for _ in 0..7 {
        b.node(&["V"], &[]);
    }
    b.edge(0, 1, "KNOWS");
    b.edge(0, 2, "KNOWS");
    b.edge(0, 3, "KNOWS");
    b.edge(0, 4, "KNOWS");
    b.edge(0, 5, "KNOWS");
    b.edge(6, 0, "KNOWS");
    // The victim needs an OUTGOING edge of its own, or the `RestoreNode` branch that
    // re-pushes a mirror into a neighbour's IN bucket never runs and a mutant deleting
    // that branch is INERT rather than caught — which is exactly what happened on the
    // first mutation run for item 676.
    b.edge(2, 3, "KNOWS");
    let mut st = b.build();
    st.create_edge_type_index();

    let knows = st.etype_id("KNOWS").unwrap();
    let out_raw = |st: &Store, nd: u32| -> Vec<u32> {
        st.out_typed(nd, knows).iter().map(|a| a.nbr).collect()
    };
    let out_flat = |st: &Store, nd: u32| -> Vec<u32> {
        st.out(nd)
            .iter()
            .filter(|a| a.etype == knows)
            .map(|a| a.nbr)
            .collect()
    };
    let in_flat = |st: &Store, nd: u32| -> Vec<u32> {
        st.inc(nd)
            .iter()
            .filter(|a| a.etype == knows)
            .map(|a| a.nbr)
            .collect()
    };
    let agrees = |st: &Store, what: &str| {
        for nd in 0..st.node_count() as u32 {
            assert_eq!(out_raw(st, nd), out_flat(st, nd), "{what}: node {nd} out");
            let in_raw: Vec<u32> = st.in_typed(nd, knows).iter().map(|a| a.nbr).collect();
            assert_eq!(in_raw, in_flat(st, nd), "{what}: node {nd} in");
        }
    };

    // --- rolling back an EDGE delete ---
    let eid = st
        .out(0)
        .iter()
        .find(|a| a.nbr == 2)
        .expect("edge 0->2")
        .eid;
    st.begin();
    st.delete_edge(0, 2, eid);
    assert_eq!(out_raw(&st, 0), vec![1, 3, 4, 5], "inside the txn");
    st.rollback();

    // The restore APPENDS, so 2 comes back last — in both the adjacency and the bucket.
    assert_eq!(
        out_flat(&st, 0),
        vec![1, 3, 4, 5, 2],
        "adjacency after rollback"
    );
    assert_eq!(out_raw(&st, 0), vec![1, 3, 4, 5, 2], "bucket mirrors it");
    agrees(&st, "after edge-delete rollback");

    // --- rolling back a NODE delete ---
    // Deleting node 2 strips its mirror from hub 0's bucket; rolling back re-appends it.
    st.begin();
    st.delete_node(2);
    assert_eq!(out_raw(&st, 0), vec![1, 3, 4, 5], "inside the node txn");
    st.rollback();

    assert_eq!(
        out_raw(&st, 0),
        out_flat(&st, 0),
        "bucket mirrors adjacency"
    );
    assert!(out_raw(&st, 0).contains(&2), "node 2's edge is back");
    // Node 3's IN bucket regained the mirror of the victim's OUTGOING edge 2 -> 3.
    let in3: Vec<u32> = st.in_typed(3, knows).iter().map(|a| a.nbr).collect();
    assert!(
        in3.contains(&2),
        "victim's out-edge mirror restored on the neighbour"
    );
    assert_eq!(in3, in_flat(&st, 3), "and in adjacency order");
    agrees(&st, "after node-delete rollback");

    // Hub 0's IN bucket survived both round trips.
    let in0: Vec<u32> = st.in_typed(0, knows).iter().map(|a| a.nbr).collect();
    assert_eq!(in0, vec![6]);
}

/// A node added AFTER the index exists grows the index and indexes its edges.
#[test]
fn edge_type_index_grows_with_new_node() {
    let mut st = typed_graph();
    st.create_edge_type_index();
    let three = st.add_node(&["V"], &[]);
    st.add_edge(three, 0, "LIKES");
    assert_eq!(out_ids(&st, three, "LIKES"), vec![0]);
}

// --- opt-in edge interval index (G4) ---

/// One Emp node (0) with `degree` HELD edges to role node 1, edge d carrying
/// interval `[d, d+width]`.
fn interval_graph(degree: u32, width: i64) -> Store {
    let mut b = Builder::default();
    b.node(&["Emp"], &[]);
    b.node(&["Role"], &[]);
    let mut st = b.build();
    for d in 0..degree {
        let eid = st.add_edge(0, 1, "HELD");
        st.set_edge_prop(eid, "vf", n(f64::from(d)));
        st.set_edge_prop(eid, "vt", n((i64::from(d) + width) as f64));
    }
    st
}

/// Overlap eids from the index (sorted), vs a brute-force scan of the flat
/// adjacency reading the boxed props.
fn overlap_eids(st: &Store, node: u32, qlo: f64, qhi: f64) -> Vec<u32> {
    let mut v = Vec::new();
    st.for_each_overlap(node, qlo, qhi, |eid, _| v.push(eid));
    v.sort_unstable();
    v
}
fn overlap_bruteforce(st: &Store, node: u32, qlo: f64, qhi: f64) -> Vec<u32> {
    let mut v: Vec<u32> = st
        .out(node)
        .iter()
        .filter(|a| {
            matches!((st.edge_prop(a.eid, "vf"), st.edge_prop(a.eid, "vt")),
                    (Value::Num(lo), Value::Num(hi)) if lo <= qhi && hi >= qlo)
        })
        .map(|a| a.eid)
        .collect();
    v.sort_unstable();
    v
}

/// The seek agrees with a brute-force overlap scan for point queries across the
/// timeline AND for wider interval queries (both seed axes exercised).
#[test]
fn interval_seek_matches_bruteforce() {
    let st = {
        let mut s = interval_graph(64, 4);
        s.create_interval_index("vf", "vt");
        s
    };
    assert!(st.has_interval_index("vf", "vt"));
    // as-of points across the whole timeline (0..=67), incl. the ends where one
    // axis is far more selective than the other.
    for t in 0..=67 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "point t={t}"
        );
    }
    // wider ranges
    for &(lo, hi) in &[(10.0, 20.0), (0.0, 100.0), (63.0, 63.0), (-5.0, 2.0)] {
        assert_eq!(
            overlap_eids(&st, 0, lo, hi),
            overlap_bruteforce(&st, 0, lo, hi),
            "range [{lo},{hi}]"
        );
    }
}

/// Writes keep the interval index current: a new edge+interval appears, a
/// changed interval moves, a deleted edge vanishes.
#[test]
fn interval_index_tracks_writes() {
    let mut st = interval_graph(4, 2); // edges: [0,2],[1,3],[2,4],[3,5]
    st.create_interval_index("vf", "vt");
    // as-of t=10 → none.
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), Vec::<u32>::new());
    // add an edge covering t=10.
    let e = st.add_edge(0, 1, "HELD");
    st.set_edge_prop(e, "vf", n(8.0));
    st.set_edge_prop(e, "vt", n(12.0));
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), vec![e]);
    // move it off t=10.
    st.set_edge_prop(e, "vt", n(9.0));
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), Vec::<u32>::new());
    // delete it.
    st.set_edge_prop(e, "vt", n(12.0));
    st.delete_edge(0, 1, e);
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), Vec::<u32>::new());
}

/// REMOVING an interval axis takes the edge out of the index, and only the edge's
/// source node is affected.
///
/// `interval_index_tracks_writes` covers `set_edge_prop` and `delete_edge` but never
/// `remove_edge_prop`, so this path had no interval coverage at all — which is how it kept
/// a whole-graph `rebuild_interval` that nothing distinguished from the local reindex its
/// twin `set_edge_prop` does (item 678).
///
/// An edge is in the index only when BOTH axes are present and numeric
/// (`reindex_node_interval` requires it, and so does the brute-force oracle), so removing
/// one axis must drop it from both.
#[test]
fn removing_an_interval_axis_drops_the_edge_from_the_index() {
    let mut st = interval_graph(4, 2); // 4 HELD edges 0 -> 1, intervals [d, d+2]
    st.create_interval_index("vf", "vt");

    // Edge 1 covers t=2 ([1,3]); so do edges 0 ([0,2]) and 2 ([2,4]).
    assert!(overlap_eids(&st, 0, 2.0, 2.0).contains(&1), "precondition");

    st.remove_edge_prop(1, "vt");

    assert!(
        !overlap_eids(&st, 0, 2.0, 2.0).contains(&1),
        "edge 1 still indexed after its hi axis was removed"
    );
    // Its SIBLINGS off the same source are untouched.
    assert!(overlap_eids(&st, 0, 2.0, 2.0).contains(&0));
    assert!(overlap_eids(&st, 0, 2.0, 2.0).contains(&2));

    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "after removing hi, t={t}"
        );
    }

    // Putting it back re-indexes it.
    st.set_edge_prop(1, "vt", n(3.0));
    assert!(
        overlap_eids(&st, 0, 2.0, 2.0).contains(&1),
        "edge 1 not re-indexed after the axis came back"
    );

    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "after restoring hi, t={t}"
        );
    }

    // The LO axis behaves the same way.
    st.remove_edge_prop(2, "vf");
    assert!(!overlap_eids(&st, 0, 3.0, 3.0).contains(&2));
    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "after removing lo, t={t}"
        );
    }
}

/// Rollback restores the interval index exactly (a full rebuild against the
/// restored graph, so prop AND adjacency undo ordering can't drift it).
#[test]
fn interval_index_survives_rollback() {
    let mut st = interval_graph(4, 2);
    st.create_interval_index("vf", "vt");
    let before: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    st.begin();
    let e = st.add_edge(0, 1, "HELD");
    st.set_edge_prop(e, "vf", n(0.0));
    st.set_edge_prop(e, "vt", n(100.0)); // covers everything, inside the txn
    st.delete_edge(0, 1, 0); // and drop the first committed edge
    assert!(overlap_eids(&st, 0, 3.0, 3.0).contains(&e));
    st.rollback();
    let after: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    assert_eq!(before, after);
}

/// Rolling back a transaction whose ONLY interval-relevant change is an edge property
/// under an interval key still leaves the index correct.
///
/// `interval_index_survives_rollback` cannot show this. It rolls back an `add_edge` and a
/// `delete_edge` as well as the prop writes, so the "did this transaction reach the
/// interval index?" test that now gates the rebuild (item 677) answers yes from the
/// ADJACENCY records alone — a version of that test which ignored edge-property keys
/// entirely would pass it. Here there is no adjacency change at all, so the edge-property
/// branch is the only thing that can trigger the rebuild.
#[test]
fn rolling_back_only_an_interval_prop_change_still_fixes_the_index() {
    let mut st = interval_graph(4, 2); // edges: [0,2],[1,3],[2,4],[3,5]
    st.create_interval_index("vf", "vt");

    let before: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();

    st.begin();
    // Move edge 0's interval far away — no adjacency change anywhere.
    st.set_edge_prop(0, "vf", n(900.0));
    st.set_edge_prop(0, "vt", n(999.0));
    assert!(
        !overlap_eids(&st, 0, 1.0, 1.0).contains(&0),
        "inside the txn the edge moved off t=1"
    );
    st.rollback();

    let after: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    assert_eq!(
        before, after,
        "index stale after rolling back a prop-only txn"
    );

    // And the seek still agrees with a brute-force scan, which is the real invariant.
    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "t={t}"
        );
    }
}

/// Rolling back an ADJACENCY-only change still leaves the interval index correct.
///
/// The exact mirror of `rolling_back_only_an_interval_prop_change_still_fixes_the_index`,
/// and it closes the other half of the same hole: `interval_index_survives_rollback`
/// writes interval properties AND changes adjacency, so the gate added in item 677
/// answers "yes, this transaction reached the index" from the PROPERTY records alone — a
/// version that ignored adjacency entirely passed it. Here the transaction writes no
/// properties at all.
///
/// `Undo::RestoreEdge` and `Undo::RestoreNode` do NOT maintain the interval index as they
/// restore (unlike `Undo::AddEdge`, which routes through `delete_edge` and does), so they
/// genuinely depend on the rebuild.
#[test]
fn rolling_back_an_adjacency_only_change_still_fixes_the_interval_index() {
    let mut st = interval_graph(4, 2); // 4 HELD edges 0 -> 1, intervals [d, d+2]
    st.create_interval_index("vf", "vt");

    let before: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();

    // --- an edge DELETE, rolled back. No property writes anywhere in the txn.
    st.begin();
    st.delete_edge(0, 1, 0);
    assert!(
        !overlap_eids(&st, 0, 1.0, 1.0).contains(&0),
        "inside the txn edge 0 is gone"
    );
    st.rollback();

    let after: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    assert_eq!(
        before, after,
        "index stale after an adjacency-only rollback"
    );

    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "after edge-delete rollback, t={t}"
        );
    }

    // --- a NODE delete, rolled back. Node 1 is the far end of every edge, so deleting
    // it strips node 0's whole interval index.
    st.begin();
    st.delete_node(1);
    st.rollback();

    let after_node: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    assert_eq!(
        before, after_node,
        "index stale after a node-delete rollback"
    );

    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "after node-delete rollback, t={t}"
        );
    }
}

/// A transaction that touches the interval index must be detected even when an
/// IRRELEVANT change is the most recent record.
///
/// This pins that the gate asks "did ANY record reach the index", not "did the last one"
/// — a cheaper-looking check that would pass every other test here (item 677).
#[test]
fn an_irrelevant_last_write_does_not_hide_an_interval_change() {
    let mut st = interval_graph(4, 2);
    st.create_interval_index("vf", "vt");

    let before: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();

    st.begin();
    st.set_edge_prop(0, "vt", n(999.0)); // reaches the index
    st.set_prop(0, "unrelated", n(1.0)); // ... and is followed by one that does not
    st.add_label(0, "Tag");
    st.rollback();

    let after: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    assert_eq!(before, after);
}

/// `rollback_to` gets the same treatment as `rollback`: undoing one failed statement
/// that touched the interval index leaves it correct.
#[test]
fn rolling_back_to_a_savepoint_fixes_the_interval_index() {
    let mut st = interval_graph(4, 2);
    st.create_interval_index("vf", "vt");

    st.begin();
    // A committed-within-the-txn change we intend to KEEP.
    let kept = st.add_edge(0, 1, "HELD");
    st.set_edge_prop(kept, "vf", n(0.0));
    st.set_edge_prop(kept, "vt", n(1.0));

    let mark = st.savepoint();
    let at_mark: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();

    // The failed statement: move an existing edge's interval, no adjacency change.
    st.set_edge_prop(0, "vf", n(900.0));
    st.set_edge_prop(0, "vt", n(999.0));
    st.rollback_to(mark);

    let after: Vec<Vec<u32>> = (0..8)
        .map(|t| overlap_eids(&st, 0, f64::from(t), f64::from(t)))
        .collect();
    assert_eq!(at_mark, after, "index stale after rollback_to");

    for t in 0..8 {
        let q = f64::from(t);
        assert_eq!(
            overlap_eids(&st, 0, q, q),
            overlap_bruteforce(&st, 0, q, q),
            "t={t}"
        );
    }

    // The kept change really was kept.
    st.commit();
    assert!(overlap_eids(&st, 0, 0.0, 0.0).contains(&kept));
}

/// Updating an edge's interval property must cost the same whether the graph has 2k
/// or 32k nodes — the index is source-partitioned, so only the edge's source node is
/// reindexed. Guards against the O(V+E) full `rebuild_interval` this path used to do
/// on every write (a bitemporal workload that hot-updates edge validity intervals
/// would otherwise repack the whole index per write). Timing/scaling guard, so MIN
/// over reps and `#[ignore]`d — run isolated in release:
///   cargo test -p lenke-engine --release --lib \
///     interval_edge_write_is_independent_of_graph_size -- --ignored
#[test]
#[ignore = "timing/scaling guard — run isolated in release (see doc comment)"]
fn interval_edge_write_is_independent_of_graph_size() {
    use std::time::Instant;

    const REPS: usize = 9;

    // A graph of `nnodes` where node 0 has a FIXED small out-degree of interval
    // edges. The source degree (what an incremental reindex touches) is constant, so
    // only a full-index rebuild would make the write scale with `nnodes`.
    let build = |nnodes: u32| -> (Store, u32) {
        let mut b = Builder::default();
        for _ in 0..nnodes {
            b.node(&["P"], &[]);
        }
        let mut st = b.build();
        st.create_interval_index("vf", "vt");
        let mut first = 0;
        for d in 0..4u32 {
            let eid = st.add_edge(0, (d + 1) % nnodes, "HELD");
            st.set_edge_prop(eid, "vf", n(f64::from(d)));
            st.set_edge_prop(eid, "vt", n(f64::from(d) + 10.0));
            if d == 0 {
                first = eid;
            }
        }
        (st, first)
    };
    let time = |st: &mut Store, eid: u32| {
        for i in 0..20 {
            st.set_edge_prop(eid, "vt", n(f64::from(i) + 10.0)); // warm up
        }
        let mut best = f64::INFINITY;
        for _ in 0..REPS {
            let t = Instant::now();
            for i in 0..100 {
                st.set_edge_prop(eid, "vt", n(f64::from(i) + 10.0));
            }
            best = best.min(t.elapsed().as_secs_f64());
        }
        best
    };

    let (mut small_st, e_small) = build(2_000);
    let small = time(&mut small_st, e_small);
    let (mut large_st, e_large) = build(32_000);
    let large = time(&mut large_st, e_large);

    let ratio = large / small.max(f64::MIN_POSITIVE);
    assert!(
        ratio < 6.0,
        "interval-key edge write scaled with graph size: 16x more nodes cost {ratio:.1}x \
             more time ({small:.5}s -> {large:.5}s, min of {REPS}). `set_edge_prop` is \
             rebuilding the whole interval index instead of reindexing the edge's source node."
    );
}

// --- type / cardinality / edge / drop-index constraints ---------------

#[test]
fn type_constraint_enforced_on_write() {
    let mut st = Store::default();
    assert!(st
        .create_type_constraint("P", "age", "number", false)
        .is_ok());
    st.begin();
    st.add_node(&["P"], &[("age", Value::Str("old".into()))]);
    assert!(
        st.run_deferred_checks().is_err(),
        "string age violates number"
    );
    st.rollback();
    st.begin();
    st.add_node(&["P"], &[("age", n(42.0))]);
    assert!(st.run_deferred_checks().is_ok());
    st.commit();
}

#[test]
fn type_constraint_unknown_name_is_invalid_value() {
    let mut st = Store::default();
    let e = st
        .create_type_constraint("P", "age", "bogus", false)
        .unwrap_err();
    assert!(e.starts_with("E_INVALID_VALUE"), "{e}");
}

#[test]
fn not_null_type_constraint_rejects_absent_and_null() {
    let mut st = Store::default();
    st.create_type_constraint("P", "name", "string NOT NULL", false)
        .unwrap();
    for missing in [vec![], vec![("name", Value::Null)]] {
        st.begin();
        st.add_node(&["P"], &missing);
        assert!(st.run_deferred_checks().is_err(), "NOT NULL must reject");
        st.rollback();
    }
    st.begin();
    st.add_node(&["P"], &[("name", Value::Str("ann".into()))]);
    assert!(st.run_deferred_checks().is_ok());
    st.commit();
}

#[test]
fn cardinality_min_and_max_enforced() {
    let mut st = Store::default();
    // out-degree of KNOWS must be exactly 1.
    st.create_cardinality_constraint("P", "KNOWS", 0, 1, Some(1))
        .unwrap();
    st.begin();
    st.add_node(&["P"], &[]); // 0 edges → below min
    assert!(st.run_deferred_checks().is_err());
    st.rollback();
    st.begin();
    let a = st.add_node(&["P"], &[]);
    let b = st.add_node(&["T"], &[]);
    let c = st.add_node(&["T"], &[]);
    st.add_edge(a, b, "KNOWS");
    st.add_edge(a, c, "KNOWS"); // out-degree 2 → above max
    assert!(st.run_deferred_checks().is_err());
    st.rollback();
    st.begin();
    let a = st.add_node(&["P"], &[]);
    let b = st.add_node(&["T"], &[]);
    st.add_edge(a, b, "KNOWS"); // exactly 1
    assert!(st.run_deferred_checks().is_ok());
    st.commit();
}

#[test]
fn edge_unique_enforced_and_null_exempt() {
    let mut st = Store::default();
    st.create_edge_unique_constraint("PAID", &["ref"]).unwrap();
    st.begin();
    let a = st.add_node(&["A"], &[]);
    let b = st.add_node(&["A"], &[]);
    let e1 = st.add_edge(a, b, "PAID");
    st.set_edge_prop(e1, "ref", Value::Str("x".into()));
    let e2 = st.add_edge(a, b, "PAID");
    st.set_edge_prop(e2, "ref", Value::Str("x".into())); // duplicate
    assert!(st.run_deferred_checks().is_err());
    st.rollback();
    // Two edges with an absent `ref` are exempt (nulls don't collide).
    st.begin();
    let a = st.add_node(&["A"], &[]);
    let b = st.add_node(&["A"], &[]);
    st.add_edge(a, b, "PAID");
    st.add_edge(a, b, "PAID");
    assert!(st.run_deferred_checks().is_ok());
    st.commit();
}

#[test]
fn edge_required_enforced_on_write() {
    let mut st = Store::default();
    st.create_edge_required_constraint("PAID", "amt").unwrap();
    st.begin();
    let a = st.add_node(&["A"], &[]);
    let b = st.add_node(&["A"], &[]);
    st.add_edge(a, b, "PAID"); // missing amt
    assert!(st.run_deferred_checks().is_err());
    st.rollback();
}

#[test]
fn drop_index_removes_and_guards_a_backing_unique() {
    let mut st = Store::default();
    st.add_node(&["P"], &[("age", n(1.0))]);
    st.create_index("age");
    assert!(st.has_hash_index("age"));
    assert!(st.drop_vertex_index("age").is_ok());
    assert!(!st.has_hash_index("age"));
    assert!(st.drop_vertex_index("age").is_ok(), "drop is idempotent");
    // Dropping the index behind a unique constraint is rejected.
    st.create_index("email");
    st.create_unique_constraint("P", &["email"]).unwrap();
    let e = st.drop_vertex_index("email").unwrap_err();
    assert!(e.starts_with("E_INVALID_GRAPH_OP"), "{e}");
}

#[test]
fn declaring_a_constraint_the_data_breaks_is_rejected() {
    let mut st = Store::default();
    st.add_node(&["P"], &[("age", Value::Str("nope".into()))]);
    let e = st
        .create_type_constraint("P", "age", "number", false)
        .unwrap_err();
    assert!(e.starts_with("E_TYPE"), "{e}");
}

/// A CLOSED record type: field types + NOT NULL fields + closed-on-extras, with
/// a nested record. A node whose `m` is a matching record accepts the constraint;
/// each way of breaking the shape rejects it.
#[test]
fn closed_record_type_constraint() {
    let spec = "record{a::number,b::string NOT NULL,c::record{d::boolean}}";
    // `m` built from a nested JSON object → a canonical Value::Record.
    let node = |m: &str| {
        crate::ndjson::from_ndjson(&format!(
            "{{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{{\"m\":{m}}}}}\n"
        ))
        .unwrap()
    };
    let declare = |mut st: Store| st.create_type_constraint("P", "m", spec, false);

    // Conforming (optional `a`/`c` omitted; required `b` present; nested ok).
    assert!(declare(node(r#"{"b":"x"}"#)).is_ok());
    assert!(declare(node(r#"{"a":1,"b":"x","c":{"d":true}}"#)).is_ok());
    // Wrong scalar field type.
    assert!(declare(node(r#"{"a":"nope","b":"x"}"#)).is_err());
    // Missing a NOT NULL field.
    assert!(declare(node(r#"{"a":1}"#)).is_err());
    // Extra field (closed on extras).
    assert!(declare(node(r#"{"b":"x","z":2}"#)).is_err());
    // Nested field wrong type.
    assert!(declare(node(r#"{"b":"x","c":{"d":5}}"#)).is_err());
    // A null property is exempt (the property is nullable without NOT NULL).
    assert!(declare(node("null")).is_ok());
    // A non-record value violates a record type.
    assert!(declare(node("42")).is_err());
}

#[test]
fn any_record_type_constraint() {
    let node = |m: &str| {
        crate::ndjson::from_ndjson(&format!(
            "{{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{{\"m\":{m}}}}}\n"
        ))
        .unwrap()
    };
    // `any record` accepts any record shape but rejects a scalar.
    assert!(node(r#"{"anything":1,"here":true}"#)
        .create_type_constraint("P", "m", "any record", false)
        .is_ok());
    assert!(node("42")
        .create_type_constraint("P", "m", "any record", false)
        .is_err());
}

#[test]
fn record_type_name_round_trips() {
    // A declared record type dumps a spec that parses back to the same rule.
    let mut st = crate::ndjson::from_ndjson(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"m\":{\"a\":1,\"b\":\"x\"}}}\n",
    )
    .unwrap();
    let spec = "record{a::number,b::string NOT NULL}";
    st.create_type_constraint("P", "m", spec, false).unwrap();
    let (_, _, dumped, _) = st.type_constraints().into_iter().next().unwrap();
    // Re-declaring from the dumped name succeeds on the same data (round-trips).
    let mut st2 = crate::ndjson::from_ndjson(
        "{\"id\":\"a\",\"labels\":[\"P\"],\"props\":{\"m\":{\"a\":1,\"b\":\"x\"}}}\n",
    )
    .unwrap();
    assert!(
        st2.create_type_constraint("P", "m", &dumped, false).is_ok(),
        "dumped: {dumped}"
    );
}

#[test]
fn dict_max_distinct_knob_gates_high_cardinality_encoding() {
    let mk = || {
        // 5000 distinct city values, each appearing 3× (15000 rows): repeats heavily,
        // but distinct > the default 4096 dict cap.
        let mut s = Store::default();
        for i in 0..15_000u32 {
            let v = Value::Str(format!("city-{:05}", i % 5000).as_str().into());
            s.add_node(&["P"], &[("city", v)]);
        }
        s
    };
    // Default cap (4096): too many distinct → stays a plain Str column.
    let mut a = mk();
    a.dict_encode_columns();
    assert!(
        matches!(a.column("city"), Some(Column::Str { .. })),
        "default cap leaves it Str"
    );

    // Raised cap: the genuinely-repeating column now dictionary-encodes.
    let mut b = mk();
    b.set_limit(ConfigId::LimitsDictMaxDistinct, 8192);
    b.dict_encode_columns();
    assert!(
        matches!(b.column("city"), Some(Column::Dict { .. })),
        "raised cap admits the repeated column"
    );

    // A truly-unique column is NEVER encoded, even with a huge cap — the ≥2× repetition
    // guard protects against the user forcing the pathological case.
    let mut c = Store::default();
    for i in 0..10_000u32 {
        c.add_node(
            &["P"],
            &[("uid", Value::Str(format!("uid-{i}").as_str().into()))],
        );
    }
    c.set_limit(ConfigId::LimitsDictMaxDistinct, 1_000_000);
    c.dict_encode_columns();
    assert!(
        matches!(c.column("uid"), Some(Column::Str { .. })),
        "unique column stays Str despite the cap"
    );
}

#[test]
fn validate_label_rejects_empty_and_double_colon() {
    assert!(validate_label("Person").is_ok());
    assert!(validate_label("").unwrap_err().contains("non-empty"));
    let err = validate_label("a::b").unwrap_err();
    assert!(
        err.contains("::") && err.contains("E_INVALID_VALUE"),
        "{err}"
    );
}

#[test]
fn validate_prop_key_rejects_empty() {
    assert!(validate_prop_key("name").is_ok());
    assert!(validate_prop_key("").unwrap_err().contains("non-empty"));
}

#[test]
fn ndjson_ingest_rejects_malformed_names() {
    // The engine must refuse the names the TS Graph refuses at deserialize, so the two
    // engines accept/reject the same document (and a `::` label cannot silently corrupt
    // a later graphson encode).
    for nd in [
        r#"{"type":"node","id":"x","labels":["a::b"],"properties":{}}"#,
        r#"{"type":"node","id":"x","labels":[""],"properties":{}}"#,
        r#"{"type":"node","id":"x","labels":["N"],"properties":{"":1}}"#,
    ] {
        let err = match crate::ndjson::from_ndjson(nd) {
            Ok(_) => panic!("expected rejection for `{nd}`"),
            Err(e) => e,
        };
        assert!(
            err.contains("E_INVALID_VALUE"),
            "expected rejection, got: {err}"
        );
    }
    // A well-formed document still loads.
    assert!(crate::ndjson::from_ndjson(
        r#"{"type":"node","id":"x","labels":["N"],"properties":{"k":1}}"#
    )
    .is_ok());
}

#[test]
fn rollback_restores_version_and_epoch_but_commit_advances_them() {
    // A rolled-back transaction is observed to have changed nothing, so the reactive
    // counters (`version`, per-token `epoch`) must return to their pre-tx values — the
    // undo replay re-touches every reverted cell and would otherwise leave them advanced,
    // spuriously invalidating every subscriber. A COMMITTED tx still advances them.
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("k", n(1.0))]);

    let v0 = st.version();
    let e0 = st.epoch("k");

    // Rolled back → counters unchanged.
    st.begin();
    st.set_prop(a, "k", n(2.0));
    assert!(st.version() > v0, "forward write advances version mid-tx");
    st.rollback();
    assert_eq!(st.version(), v0, "version restored after rollback");
    assert_eq!(st.epoch("k"), e0, "epoch restored after rollback");
    assert!(
        crate::value::equals(&st.prop(a, "k"), &n(1.0)),
        "value restored"
    );

    // Committed → counters advance.
    st.begin();
    st.set_prop(a, "k", n(3.0));
    st.commit();
    assert!(st.version() > v0, "version advances after commit");
    assert!(st.epoch("k") > e0, "epoch advances after commit");
}

#[test]
fn rollback_reverts_schema_created_in_a_transaction() {
    // A schema op (index / constraint) declared inside a transaction must revert with the
    // rest of the transaction — `apply_schema_op` captures the declarative schema on the
    // first op (simulated here by calling `snapshot_schema_for_tx` directly).
    let mut st = Builder::default().build();
    st.add_node(&["N"], &[("k", n(1.0))]);

    // Created-then-rolled-back → gone.
    st.begin();
    st.snapshot_schema_for_tx();
    st.create_index("k");
    st.create_unique_constraint("N", &["k"]).unwrap();
    assert!(
        st.hash_index_keys().contains(&"k".to_string()),
        "index exists mid-tx"
    );
    assert_eq!(st.unique_constraints().len(), 1, "constraint exists mid-tx");
    st.rollback();
    assert!(
        st.hash_index_keys().is_empty(),
        "created index reverted on rollback"
    );
    assert!(
        st.unique_constraints().is_empty(),
        "created constraint reverted on rollback"
    );

    // Created-then-committed → stays.
    st.begin();
    st.snapshot_schema_for_tx();
    st.create_index("k");
    st.commit();
    assert!(
        st.hash_index_keys().contains(&"k".to_string()),
        "committed index stays"
    );

    // A PRE-EXISTING index is untouched by a rolled-back tx that also declares new schema.
    st.begin();
    st.snapshot_schema_for_tx();
    st.create_unique_constraint("N", &["k"]).unwrap();
    st.rollback();
    assert!(
        st.hash_index_keys().contains(&"k".to_string()),
        "pre-existing index survives"
    );
    assert!(
        st.unique_constraints().is_empty(),
        "tx-created constraint reverted"
    );
}

/// `live_node_count` is now an O(1) read of a maintained counter rather than a sweep of
/// the tombstone bitmap, because the row evaluator's `hasLabel` asks per ROW (spotting a
/// label that covers the whole graph) and a 100k-bool scan there cost 3us a call.
///
/// A cached counter is wrong the moment a write path forgets to maintain it, so this
/// walks the reachable write paths and compares the cache against a fresh recount after
/// each step. What it actually pins, verified by mutation: the UNSET on rollback of a
/// delete (dropping that decrement turns this test red). Two other sites cannot be
/// reached — `delete_node` early-returns on an already-deleted node, so the increment
/// there is unconditional, and undo replay clears a tombstone before the matching pop, so
/// the pop never sees one. Both are noted at their sites rather than guarded blindly.
#[test]
fn the_cached_live_node_count_tracks_every_tombstone_write() {
    let mut s = Store::default();
    let check = |s: &Store, expect: usize, at: &str| {
        assert_eq!(s.live_node_count(), expect, "live count at {at}");
        assert_eq!(
            s.live_node_count(),
            s.recount_live_nodes(),
            "cache disagreed with the bitmap at {at}"
        );
    };
    check(&s, 0, "empty");

    let a = s.add_node(&["N"], &[]);
    let b = s.add_node(&["N"], &[]);
    let c = s.add_node(&["N"], &[]);
    check(&s, 3, "three added");

    s.delete_node(b);
    check(&s, 2, "one deleted");
    // Deleting twice is a no-op (an early return), so the count must not move.
    s.delete_node(b);
    check(&s, 2, "deleted again");

    // A ROLLED-BACK delete restores the node, which unsets a tombstone.
    s.begin();
    s.delete_node(a);
    check(&s, 1, "inside the tx");
    s.rollback();
    check(&s, 2, "after rollback of a delete");

    // A ROLLED-BACK insert pops a slot off the bitmap.
    s.begin();
    let d = s.add_node(&["N"], &[]);
    check(&s, 3, "inside the tx, one added");
    s.rollback();
    check(&s, 2, "after rollback of an insert");

    // And a rolled-back insert of a node that was then deleted in the same tx: the pop
    // removes a slot whose tombstone was SET, so the counter has to come back down.
    s.begin();
    let e = s.add_node(&["N"], &[]);
    s.delete_node(e);
    check(&s, 2, "added then deleted inside the tx");
    s.rollback();
    check(&s, 2, "after rollback of add-then-delete");

    // Committed work keeps the count.
    s.begin();
    s.delete_node(c);
    s.commit();
    check(&s, 1, "after a committed delete");
    let _ = (d, e);
}

/// `index_distinct_count` is `count(DISTINCT key)` in O(1), and it is EXACT — which is what audit
/// item 367 had to fix. `index_drop_node` already pruned the deleted id from its bucket, but the
/// emptied bucket kept its KEY, so the map's key count over-reported: a value no live node carries
/// any more still occupied an entry. An over-estimate is a WRONG count, not a slow one, and that is
/// why the distinct count this map obviously holds could not be used as an answer.
///
/// Every assertion below is on a value whose holders are ALL deleted — the only case where the
/// pruning is observable. Without it the counts read 3, 3, 3 instead of 2, 1, 1.
#[test]
fn an_index_distinct_count_is_exact_after_deletes() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("city", s("NYC"))]);
    let b = st.add_node(&["P"], &[("city", s("LA"))]);
    let c = st.add_node(&["P"], &[("city", s("NYC"))]);
    let d = st.add_node(&["P"], &[("city", s("SF"))]);

    st.create_index("city");

    assert_eq!(st.index_distinct_count("city"), Some(3), "NYC, LA, SF");
    assert_eq!(st.index_distinct_count("nosuch"), None, "no index on it");

    // One of TWO holders of NYC: the value survives, so the count must not move.
    st.delete_node(a);
    assert_eq!(
        st.index_distinct_count("city"),
        Some(3),
        "NYC still has a holder"
    );

    // The LAST holder of NYC: now the value is gone and the count must drop.
    st.delete_node(c);
    assert_eq!(
        st.index_distinct_count("city"),
        Some(2),
        "NYC has no live holder left"
    );

    st.delete_node(b);
    assert_eq!(st.index_distinct_count("city"), Some(1), "only SF remains");

    st.delete_node(d);
    assert_eq!(
        st.index_distinct_count("city"),
        Some(0),
        "an index over no live nodes holds no values"
    );

    // And the pruning must not break the LOOKUP: a seek for a value whose holders are gone
    // answers empty, not stale ids, and a surviving value still resolves.
    let mut st2 = Builder::default().build();
    let x = st2.add_node(&["P"], &[("city", s("NYC"))]);
    let y = st2.add_node(&["P"], &[("city", s("LA"))]);

    st2.create_index("city");
    st2.delete_node(x);

    assert_eq!(
        st2.index_lookup("city", &s("NYC")),
        Some(vec![]),
        "the index still EXISTS for a pruned value — Some(empty), never None"
    );
    assert_eq!(st2.index_lookup("city", &s("LA")), Some(vec![y]));
    assert_eq!(st2.index_distinct_count("city"), Some(1));
}

/// The dotted-path twin, because a dotted index keys on a descended value and the pruning runs
/// through the same `removals` loop — and because every node/edge-shaped asymmetry in this repo was
/// found by testing the twin (items 333, 335, 349).
#[test]
fn a_dotted_index_distinct_count_is_exact_after_deletes() {
    use crate::value::make_record;
    let city = |c: &str| make_record(vec![(crate::gstr::GStr::from("city"), s(c))]);
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("meta", city("NYC"))]);
    let b = st.add_node(&["P"], &[("meta", city("LA"))]);

    st.create_index("meta.city");

    assert_eq!(st.index_distinct_count("meta.city"), Some(2));

    st.delete_node(a);

    assert_eq!(
        st.index_distinct_count("meta.city"),
        Some(1),
        "the dotted path prunes its emptied bucket too"
    );
    assert_eq!(st.index_lookup("meta.city", &s("LA")), Some(vec![b]));
}

/// A NULL is NOT in a hash index, so `index_distinct_count` excludes it — which is exactly what
/// `count(DISTINCT x)` wants, since ISO/SQL `count` ignores nulls.
///
/// Item 367's doc comment asserted the OPPOSITE ("a stored NULL has its own group key and so counts
/// as a distinct value") and recorded it as a precondition the caller would have to handle. That was
/// wrong: `apply_set_prop` says so in its own comment — *"A NULL is never seek-indexed
/// (`WHERE k = null` matches nothing), so it is excluded from both indexes"*. This test is why the
/// claim is now checked rather than reasoned, and it is what would catch a change to that policy.
#[test]
fn a_null_is_not_a_distinct_indexed_value() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("city", s("NYC"))]);
    let _b = st.add_node(&["P"], &[("city", Value::Null)]);
    let _c = st.add_node(&["P"], &[]); // absent, not null

    st.create_index("city");

    assert_eq!(
        st.index_distinct_count("city"),
        Some(1),
        "only NYC: a present-null and an absent property are both out of the index"
    );
    assert_eq!(
        st.index_lookup("city", &Value::Null),
        Some(vec![]),
        "`WHERE city = null` matches nothing, so the null holder is in no bucket"
    );

    // And a SET to null REMOVES the old indexed value rather than re-keying it.
    st.set_prop(a, "city", Value::Null);

    assert_eq!(
        st.index_distinct_count("city"),
        Some(0),
        "setting the last non-null value to null empties the index"
    );
}

/// The SET twin of `an_index_distinct_count_is_exact_after_deletes`: a node whose indexed value
/// CHANGES leaves its old value behind with an empty bucket, exactly as a deleted one did.
///
/// Item 367 pruned the DELETE path and missed this one. Written because the null test above only
/// exercises set-to-NULL, which takes `reindex_node`'s `new: None` arm — a value-to-value update
/// takes the other arm, and that is the common case.
#[test]
fn an_index_distinct_count_is_exact_after_updates() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("city", s("NYC"))]);
    let b = st.add_node(&["P"], &[("city", s("NYC"))]);
    let _c = st.add_node(&["P"], &[("city", s("LA"))]);

    st.create_index("city");

    assert_eq!(st.index_distinct_count("city"), Some(2), "NYC, LA");

    // One of two NYC holders moves to LA: NYC survives, so the count must not move.
    st.set_prop(a, "city", s("LA"));
    assert_eq!(
        st.index_distinct_count("city"),
        Some(2),
        "NYC still has a holder"
    );

    // The LAST NYC holder moves: the value is gone and the count must drop.
    st.set_prop(b, "city", s("LA"));
    assert_eq!(
        st.index_distinct_count("city"),
        Some(1),
        "only LA remains after the last NYC holder moved"
    );

    // ...and the seek must agree: NYC resolves to nothing, LA to all three.
    assert_eq!(st.index_lookup("city", &s("NYC")), Some(vec![]));

    let mut la = st.index_lookup("city", &s("LA")).expect("indexed");

    la.sort_unstable();

    assert_eq!(la.len(), 3, "every node moved to LA");

    // A brand-new value re-creates its key.
    st.set_prop(a, "city", s("SF"));
    assert_eq!(st.index_distinct_count("city"), Some(2), "LA and SF");
}

/// `range_min_max` is the live minimum and maximum in O(log n) — and it is EXACT only because
/// `range_remove` drops an emptied bucket's KEY (audit item 370, the RANGE twin of 367/368).
///
/// This matters more than the hash case did. A stale hash key inflated a distinct COUNT; a stale
/// range key is an ORDERED POSITION, so the map's first and last keys stop being the live extremes.
/// Every assertion below removes the current extreme, which is the only observable case.
#[test]
fn a_range_min_max_is_exact_after_deletes_and_updates() {
    let n = |x: f64| Value::Num(x);
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("age", n(10.0))]);
    let b = st.add_node(&["P"], &[("age", n(50.0))]);
    let c = st.add_node(&["P"], &[("age", n(99.0))]);
    let d = st.add_node(&["P"], &[("age", n(50.0))]);

    st.create_range_index("age");

    let got = |s: &crate::store::Store| format!("{:?}", s.range_min_max("age"));

    assert_eq!(got(&st), "Some((Num(10.0), Num(99.0)))");
    assert_eq!(
        st.range_min_max("nosuch").map(|_| ()),
        None,
        "no range index on it"
    );

    // Delete the MINIMUM holder: the min must advance.
    st.delete_node(a);
    assert_eq!(
        got(&st),
        "Some((Num(50.0), Num(99.0)))",
        "10 has no live holder"
    );

    // Delete the MAXIMUM holder: the max must retreat.
    st.delete_node(c);
    assert_eq!(
        got(&st),
        "Some((Num(50.0), Num(50.0)))",
        "99 has no live holder"
    );

    // One of TWO holders of 50: the value survives, so nothing moves.
    st.delete_node(b);
    assert_eq!(got(&st), "Some((Num(50.0), Num(50.0)))", "d still holds 50");

    // UPDATE the last holder away: the SET path routes through the same `range_remove`, so this
    // is the twin assertion rather than a separate mechanism.
    st.set_prop(d, "age", n(7.0));
    assert_eq!(
        got(&st),
        "Some((Num(7.0), Num(7.0)))",
        "the only live value is 7"
    );

    // ...and a SET to NULL leaves the index empty, since a null never enters a range index.
    st.set_prop(d, "age", Value::Null);
    assert_eq!(got(&st), "None", "no values left");
}

/// Item 443: `delete_nodes` sweeps each label bucket ONCE for a batch, where `delete_node` used
/// to sweep every bucket per node — which made `MATCH (a:P) DETACH DELETE a` O(deleted x total
/// nodes) (item 442 measured the per-node cost rising 1.29 -> 8.43 us as the node count doubled).
///
/// Batching moves WHEN the buckets are swept, so the things that could break are membership
/// (does every bucket end up exact?), ORDER (the buckets are kept sorted ascending and
/// `has_label` binary-searches them), and ROLLBACK (the undo restores a deleted node, and it has
/// to land back in its buckets in order).
#[test]
fn batch_delete_keeps_every_label_bucket_exact_sorted_and_restorable() {
    use crate::value::Value;

    let build = || {
        let mut b = crate::store::Builder::default();
        // THREE overlapping labels, so a deleted node is in several buckets and a survivor is in
        // the same ones — a fixture where every node carried every label could not tell an exact
        // sweep from one that emptied the bucket.
        for i in 0..12u32 {
            let mut labels: Vec<&str> = vec!["Univ"];

            if i % 2 == 0 {
                labels.push("Even");
            }

            if i % 3 == 0 {
                labels.push("Third");
            }

            b.node(&labels, &[("k", Value::Num(f64::from(i)))]);
        }
        for i in 0..12u32 {
            b.edge(i, (i + 1) % 12, "E");
        }
        b.build()
    };
    let ids = |st: &crate::store::Store, l: &str| st.nodes_with_label(l).to_vec();

    // DELETE the `:Third` nodes (0, 3, 6, 9) and check all three buckets afterwards.
    let mut st = build();

    st.delete_nodes(&[0, 3, 6, 9]);

    assert_eq!(ids(&st, "Third"), Vec::<u32>::new(), "its own bucket");
    assert_eq!(ids(&st, "Even"), vec![2, 4, 8, 10], "an overlapping bucket");
    assert_eq!(
        ids(&st, "Univ"),
        vec![1, 2, 4, 5, 7, 8, 10, 11],
        "the bucket holding every node"
    );
    // SORTED ascending is load-bearing: `has_label` binary-searches the bucket.
    for l in ["Univ", "Even", "Third"] {
        let b = ids(&st, l);

        assert!(
            b.windows(2).all(|w| w[0] < w[1]),
            "{l} bucket lost its order"
        );
    }
    // And `has_label` agrees with the buckets, which is what the order is FOR.
    assert!(st.is_labeled(2, "Even"));
    assert!(
        !st.is_labeled(0, "Even"),
        "a deleted node still reads as labelled"
    );
    assert!(!st.is_labeled(9, "Univ"));

    // A NODE LISTED TWICE is deleted once and leaves the buckets exact — the `Applied` list can
    // name the same node from several matched rows.
    let mut st = build();

    st.delete_nodes(&[4, 4, 6, 4]);

    assert_eq!(ids(&st, "Even"), vec![0, 2, 8, 10]);
    assert_eq!(st.live_node_count(), 10);

    // ROLLBACK restores membership AND order. The undo captures the labels before the delete;
    // batching changed when the bucket removal happens, so this is the case that could regress.
    let mut st = build();

    st.begin();
    st.delete_nodes(&[0, 3, 6, 9]);

    assert_eq!(ids(&st, "Third"), Vec::<u32>::new());

    st.rollback();

    assert_eq!(
        ids(&st, "Third"),
        vec![0, 3, 6, 9],
        "rollback lost membership"
    );
    assert_eq!(ids(&st, "Even"), vec![0, 2, 4, 6, 8, 10]);
    assert_eq!(ids(&st, "Univ"), (0..12u32).collect::<Vec<_>>());

    for l in ["Univ", "Even", "Third"] {
        let b = ids(&st, l);

        assert!(
            b.windows(2).all(|w| w[0] < w[1]),
            "{l} bucket came back out of order"
        );
    }

    assert!(st.is_labeled(0, "Third"));
    assert_eq!(st.live_node_count(), 12);

    // The ONE-NODE path still works: `delete_node` is `delete_nodes(&[id])`, so there is one
    // implementation rather than two that can drift.
    let mut st = build();

    st.delete_node(5);

    assert_eq!(ids(&st, "Univ"), vec![0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11]);
    assert_eq!(st.live_node_count(), 11);
}

/// Item 663: the TARGETED bucket path must clean a bucket that only a LATER victim is in.
///
/// `delete_nodes` now skips buckets none of its victims belong to, which is what makes a
/// single-node delete O(1) in the node count instead of O(total) — deleting one `Tmp` node used
/// to rewrite the whole `User` bucket too (0.130 us against 65.180 at 200,000 nodes).
///
/// MUTATION FOUND THIS CASE MISSING, and the reason is a fixture subtlety worth stating.
/// `batch_delete_keeps_every_label_bucket_exact_sorted_and_restorable` deletes `[0, 3, 6, 9]`,
/// and victim `0` happens to carry EVERY label in that fixture — so a mutant that checked only
/// `ids[0]` still touched every bucket and the test passed. The membership test is only
/// observable when a bucket holds a LATER victim and NOT the first one.
///
/// So the labels here are DISJOINT: `A` holds only node 0, `B` only node 1. Deleting both in one
/// call means bucket `B` is reachable solely through the second id.
#[test]
fn a_batch_delete_cleans_a_bucket_only_a_later_victim_is_in() {
    use crate::value::Value;

    let mut b = crate::store::Builder::default();
    let a0 = b.node(&["A"], &[("k", Value::Num(0.0))]);
    let b1 = b.node(&["B"], &[("k", Value::Num(1.0))]);
    // A survivor in each bucket, so an over-eager sweep that emptied the bucket would also fail
    // — the assertions below distinguish "exact" from "cleared".
    let a2 = b.node(&["A"], &[("k", Value::Num(2.0))]);
    let b3 = b.node(&["B"], &[("k", Value::Num(3.0))]);
    let mut st = b.build();

    // ONE call, two victims, in DISJOINT buckets. `A` is reachable through the first id and `B`
    // only through the second.
    st.delete_nodes(&[a0, b1]);

    assert_eq!(
        st.nodes_with_label("A"),
        vec![a2],
        "bucket A keeps only its survivor"
    );
    assert_eq!(
        st.nodes_with_label("B"),
        vec![b3],
        "bucket B is reachable ONLY through the second victim"
    );
    // Also checked from the NODE's side, not just the bucket's: a stale tombstone is observable
    // as a deleted node still reporting its label.
    assert!(
        !st.labels_of(b1).contains(&"B".to_string()),
        "the second victim must not still report its label"
    );
    assert!(
        !st.labels_of(a0).contains(&"A".to_string()),
        "nor the first"
    );
    assert_eq!(st.live_node_count(), 2);
}

/// Item 664: rolling back an insert must not disturb a bucket the inserted node is NOT in.
///
/// `pop_last_node` (the undo of `add_node`) used to drop the id with a full `retain` over every
/// label bucket, which made a rollback O(inserted x total nodes) — 200 inserts against 200,000
/// nodes cost 7.37 ms. It now pops only when the bucket's LAST element is that id, which is exact
/// because the popped node holds the highest id and the buckets are sorted ascending.
///
/// MUTATION FOUND THIS CASE MISSING, and it is the CORRUPTION one. Replacing the guarded pop
/// with an unconditional `b.pop()` SURVIVED the whole suite: every existing rollback test inserts
/// a node carrying the same label as the nodes already there, so every bucket contains the new id
/// and popping unconditionally happens to be right.
///
/// The failure needs a bucket that does NOT contain the inserted node. Here the graph holds `A`
/// nodes, the transaction inserts a `B`, and the rollback must leave `A` untouched — an
/// unconditional pop would evict `a2` from `A` instead, and `a2` would silently stop matching
/// `MATCH (n:A)`. That is data loss in an unrelated label, not a stale tombstone.
#[test]
fn rolling_back_an_insert_leaves_an_unrelated_label_bucket_intact() {
    use crate::value::Value;

    let mut b = crate::store::Builder::default();
    let a1 = b.node(&["A"], &[("k", Value::Num(1.0))]);
    // TWO `A` nodes, because an unconditional pop removes the bucket's LAST entry — with only one
    // member the bucket would empty either way and the assertion could not tell them apart.
    let a2 = b.node(&["A"], &[("k", Value::Num(2.0))]);
    let mut st = b.build();

    st.begin();

    let newcomer = st.add_node(&["B"], &[("k", Value::Num(3.0))]);

    assert_eq!(
        st.nodes_with_label("B"),
        vec![newcomer],
        "inserted while open"
    );

    st.rollback();

    // The inserted node is gone from its own bucket.
    assert_eq!(
        st.nodes_with_label("B"),
        Vec::<u32>::new(),
        "its own bucket"
    );
    // And the UNRELATED bucket is untouched — both members, in order.
    assert_eq!(
        st.nodes_with_label("A"),
        vec![a1, a2],
        "a bucket the inserted node was never in must not lose its last entry"
    );
    assert!(
        st.labels_of(a2).contains(&"A".to_string()),
        "the evicted-by-mistake node must still report its label"
    );
    assert_eq!(st.live_node_count(), 2);
}

/// The derived index-key sets must agree with the vectors they summarise, after EVERY path that
/// mutates those vectors (item 922).
///
/// `index_bases` and `range_keys` replace two linear scans in `apply_set_prop`, which cost a `SET`
/// 1.88x at 64 indexes. They are derived state, and the failure mode of stale derived state here is
/// not a slow write but an index that stops being maintained — a WRONG query result. The readers
/// carry a `debug_assert` for the same invariant, but the project's own test command is
/// `cargo test --release`, where `debug_assertions` is OFF and that assert never runs. So the
/// invariant needs a real test, and this is it.
///
/// Mutation-verified: removing the `refresh_index_key_sets()` call from `create_index` fails this
/// test, and so does removing the one in `restore_schema`. The second is the one that matters —
/// the first grep for mutation sites found four and missed that fifth, multi-line, `retain`.
#[test]
fn derived_index_key_sets_agree_with_the_vectors_at_every_mutation_site() {
    let derived = |st: &Store| {
        let bases: std::collections::BTreeSet<String> =
            st.indexes.iter().map(|i| i.base().to_string()).collect();
        let keys: std::collections::BTreeSet<String> =
            st.ranges.iter().map(|i| i.key.clone()).collect();

        (bases, keys)
    };
    let cached = |st: &Store| {
        let bases: std::collections::BTreeSet<String> = st.index_bases.iter().cloned().collect();
        let keys: std::collections::BTreeSet<String> = st.range_keys.iter().cloned().collect();

        (bases, keys)
    };

    let mut b = Builder::default();

    for i in 0..8u32 {
        b.node(
            &["P"],
            &[
                ("a", Value::Num(f64::from(i))),
                ("b", Value::Num(f64::from(i % 3))),
                ("c", Value::Num(f64::from(i % 2))),
            ],
        );
    }

    let mut st = b.build();

    assert_eq!(cached(&st), derived(&st), "a fresh store");

    // create_index
    st.create_index("a");
    assert_eq!(cached(&st), derived(&st), "after create_index");

    // create_range_index
    st.create_range_index("b");
    assert_eq!(cached(&st), derived(&st), "after create_range_index");

    // a DOTTED index, whose base is only its first segment — the distinction `index_on_base`
    // rests on, so a set built from `path.join(".")` instead of `base()` would fail here.
    st.create_index("c.inner");
    assert_eq!(cached(&st), derived(&st), "after a dotted create_index");
    assert!(
        st.index_bases.contains("c"),
        "a dotted index registers its BASE"
    );
    assert!(!st.index_bases.contains("c.inner"), "not its whole path");

    // drop_vertex_index (mutates BOTH vectors in one call)
    st.drop_vertex_index("a").expect("drop a");
    assert_eq!(cached(&st), derived(&st), "after drop_vertex_index");
    st.drop_vertex_index("b").expect("drop b");
    assert_eq!(cached(&st), derived(&st), "after dropping the range index");

    // clone
    let copy = st.clone();
    assert_eq!(cached(&copy), derived(&copy), "after clone");

    // restore_snapshot, reached by a rollback: an index created INSIDE the transaction is dropped
    // by the restoring `retain`, which is the mutation site the first grep missed.
    st.create_index("a");
    assert_eq!(cached(&st), derived(&st), "pre-transaction baseline");
    st.begin();
    // The executor's DDL path captures the schema on its first op (`exec/ddl.rs`), and
    // `create_index` on the store does NOT do it for you — so a raw `create_index` inside a
    // transaction is deliberately not reverted. Mirrored here, as `tx_schema_rollback` already
    // does, or the rollback below would have nothing to restore and this test would be asserting
    // the wrong engine.
    st.snapshot_schema_for_tx();
    st.create_index("b");
    st.create_range_index("a");
    assert_eq!(cached(&st), derived(&st), "inside the transaction");
    st.rollback();
    assert_eq!(
        cached(&st),
        derived(&st),
        "after rollback restored the snapshot"
    );

    // And the point of all of it: the cheap check still answers correctly.
    assert!(st.index_on_base("a"), "the surviving index is still seen");
    assert!(!st.index_on_base("b"), "the tx-created hash index is gone");

    // FLIPPED AT ITEM 1005, which is what this line was left here for. Item 922 found by accident
    // that `SchemaSnapshot` carried `index_paths`, `interval_keys` and `edge_type_index` but
    // NOTHING for range indexes, so `restore_schema` reverted a tx-created HASH index and left a
    // tx-created RANGE index standing. It pinned the asymmetry as the behaviour that actually
    // held and named this assertion as the one to flip once the semantics were decided. They
    // were: a rollback that leaves an index behind is a bug.
    assert!(
        !st.is_range_indexed("a"),
        "a tx-created RANGE index is REVERTED by rollback, like its hash sibling (item 1005)"
    );

    // Whatever rollback does or does not revert, the derived sets must still agree with it — which
    // is the invariant this test exists for.
    assert_eq!(
        cached(&st),
        derived(&st),
        "the sets track whatever survived"
    );

    // ACROSS THE THRESHOLD, which is the only place the SETS ARE ACTUALLY READ. `INDEX_SET_MIN`
    // gates the readers, so everything above this point exercised the SCAN path only — a stale set
    // would have been invisible to it while still being read in production. Crossing the threshold
    // is what makes the rest of this test mean anything.
    let mut wide = Builder::default();

    for i in 0..8u32 {
        let props: Vec<(String, Value)> = (0..24u32)
            .map(|k| (format!("w{k}"), Value::Num(f64::from(i % (3 + k)))))
            .collect();
        let as_refs: Vec<(&str, Value)> =
            props.iter().map(|(n, v)| (n.as_str(), v.clone())).collect();

        wide.node(&["P"], &as_refs);
    }

    let mut wst = wide.build();

    for k in 0..24u32 {
        wst.create_index(&format!("w{k}"));
    }

    assert!(
        wst.indexes.len() > INDEX_SET_MIN,
        "the fixture must cross INDEX_SET_MIN or the set path is never read: {} indexes",
        wst.indexes.len()
    );
    assert_eq!(cached(&wst), derived(&wst), "above the threshold");

    // The answers must be the ones the scan would have given.
    for k in 0..24u32 {
        let key = format!("w{k}");

        assert!(
            wst.index_on_base(&key),
            "{key} is indexed, via the SET path"
        );
    }

    assert!(
        !wst.index_on_base("nope"),
        "an unindexed key via the SET path"
    );

    // A drop above the threshold must be reflected too, since that is the stale-cache hazard.
    wst.drop_vertex_index("w0").expect("drop w0");
    assert_eq!(
        cached(&wst),
        derived(&wst),
        "after a drop above the threshold"
    );
    assert!(
        !wst.index_on_base("w0"),
        "the dropped key is gone from the SET"
    );
    assert!(wst.index_on_base("w1"), "its neighbour survives");
}

/// The same exactness claim as `batch_delete_keeps_every_label_bucket_exact_sorted_and_restorable`,
/// but ABOVE `LABEL_CAPTURE_MIN` and one delete at a time — the only shape that reaches item 923's
/// bucket-capture path.
///
/// THIS TEST EXISTS BECAUSE THE THRESHOLD HID THE CODE IT GUARDS. Item 923 stopped the targeted
/// delete arm from sweeping every label bucket, looking up the victim's own labels instead; the
/// lookup only pays past a few labels, so it is gated on `LABEL_CAPTURE_MIN`. Every pre-existing
/// delete test uses three labels or fewer, so after the gate went in **both mutants that had been
/// catching the capture logic SURVIVED the whole suite** — the capture path was unreachable from
/// any test while still running in production. Measured, not guessed: `take(1)` on the captured
/// labels and forcing the captured count to zero both passed 1,247 tests.
///
/// So the fixture needs SIX distinct labels and nodes carrying SEVERAL of them. A node that leaves
/// only its first bucket is the `take(1)` bug; a node that leaves none is the zero-count bug; both
/// are invisible unless a victim really is in more than one bucket.
#[test]
fn single_deletes_above_the_label_threshold_keep_every_bucket_exact() {
    use crate::value::Value;

    const N: u32 = 24;
    let label_set = |i: u32| {
        let mut ls: Vec<&'static str> = vec!["Univ"];

        if i.is_multiple_of(2) {
            ls.push("M2");
        }

        if i.is_multiple_of(3) {
            ls.push("M3");
        }

        if i.is_multiple_of(5) {
            ls.push("M5");
        }

        if i.is_multiple_of(7) {
            ls.push("M7");
        }

        if i.is_multiple_of(4) {
            ls.push("Tag");
        }

        ls
    };

    let mut b = Builder::default();

    for i in 0..N {
        b.node(&label_set(i), &[("k", Value::Num(f64::from(i)))]);
    }

    let mut st = b.build();

    assert!(
        st.by_label.len() > LABEL_CAPTURE_MIN,
        "the fixture must cross LABEL_CAPTURE_MIN or the capture path is never reached: {} labels",
        st.by_label.len()
    );

    // ONE AT A TIME, so every call is a batch of one and takes the targeted arm.
    let victims = [0u32, 7, 12, 15, 20];

    for &v in &victims {
        st.delete_node(v);
    }

    // Every bucket must hold exactly the SURVIVING nodes that carry that label, ascending.
    for l in ["Univ", "M2", "M3", "M5", "M7", "Tag"] {
        let want: Vec<u32> = (0..N)
            .filter(|i| !victims.contains(i) && label_set(*i).contains(&l))
            .collect();

        assert_eq!(
            st.nodes_with_label(l).to_vec(),
            want,
            "bucket {l} after deletes"
        );
    }

    // A victim carrying FIVE labels must be gone from all of them, which is what a capture that
    // kept only the first label would get wrong.
    assert_eq!(label_set(0).len(), 6, "node 0 is the multi-label victim");

    for l in label_set(0) {
        assert!(
            !st.nodes_with_label(l).contains(&0),
            "deleted node 0 still in bucket {l}"
        );
    }

    // And the live count agrees, so a bucket cannot be right by being empty.
    assert_eq!(st.live_node_count(), (N as usize) - victims.len());
}

/// Rollback reverts a tx-created RANGE index, rebuilds one the tx dropped, and leaves a
/// pre-existing one alone — the three cases its hash sibling has always had (item 1005).
///
/// Item 922 found the asymmetry by accident and pinned it rather than fixing it, because
/// reverting range indexes is a semantics change and that was a decision, not a rider on a perf
/// commit. The decision was taken: a rollback that leaves an index behind is a bug.
///
/// The DROPPED case is the one with real content. `create_range_index` rebuilds the `BTreeMap`
/// from the restored column data, so the rebuilt index is correct by construction rather than by
/// replaying undos into it — which is why the restored index must be asserted to actually ANSWER,
/// not merely to exist.
#[test]
fn rollback_reverts_a_tx_created_range_index_and_rebuilds_a_dropped_one() {
    let mut b = Builder::default();
    for i in 0..8u32 {
        b.node(&["P"], &[("score", Value::Num(f64::from(i)))]);
    }
    let mut st = b.build();

    // `keep` predates the transaction; `made` is created inside it; `gone` is dropped inside it.
    st.create_range_index("score");
    st.create_range_index("doomed");
    assert!(st.is_range_indexed("score") && st.is_range_indexed("doomed"));

    st.begin();
    st.snapshot_schema_for_tx();
    st.create_range_index("fresh");
    st.drop_vertex_index("doomed").expect("drop doomed");
    assert!(st.is_range_indexed("fresh"), "created inside the tx");
    assert!(!st.is_range_indexed("doomed"), "dropped inside the tx");

    st.rollback();

    assert!(
        st.is_range_indexed("score"),
        "a pre-existing index survives"
    );
    assert!(
        !st.is_range_indexed("fresh"),
        "a tx-created index is REVERTED"
    );
    assert!(
        st.is_range_indexed("doomed"),
        "a tx-dropped index is REBUILT"
    );

    // The rebuilt index must ANSWER, not just exist: a range seek over it has to find the rows
    // the restored column holds. Eight nodes with score 0..8, so `> 5` keeps 6 and 7.
    let hits = st
        .range_lookup("score", crate::ir::CompareOp::Gt, &Value::Num(5.0), None)
        .expect("the surviving index answers");
    assert_eq!(hits.len(), 2, "score > 5 keeps two of eight");
}

/*
 * Item 2568: the declared-type NAME vocabulary — `PropType::from_name` / `to_name` and
 * `TypeSpec::parse_with_not_null` / `to_name`.
 *
 * A panic probe measured BOTH directions of this pair as reached by ZERO tests — for every type,
 * the ordinary `date` and `string` included, not just the exotic ones. The nine
 * `create_type_constraint` calls in this file touch the pair only incidentally, and this module
 * mentioned `TypeSpec`, `PropType`, `to_name` and `from_name` exactly zero times. Four mutants on
 * the three name lists in `store.rs` survived the whole 1,382-test suite.
 *
 * The names are a WIRE vocabulary: they are what `{"op":"type",…}` sends over `lnk_schema_apply`
 * and what the canonical schema rendering emits, so a renamed arm is a host-visible break.
 *
 * NOTE, and it is an OPEN OWNER DECISION, not a defect these rows assert away: the Rust table
 * accepts TEN names and the TS engine's `ScalarTypeName` accepts SEVEN — `localtime`,
 * `zoned_time` and `zoned_datetime` are accepted here and rejected there with `E_INVALID_VALUE`.
 * Measured in both directions by `packages/native/src/type-vocab-2568.ts`. These rows pin the
 * Rust side AS IT IS so that decision is made against a measured contract; if it is resolved by
 * narrowing Rust to seven, the three rows named below are the ones to delete.
 */

/// Every name the scalar table accepts, paired with the spelling it must render back to.
/// The last three are the ones the TS engine does NOT accept (the open decision above).
const DECLARED_TYPE_NAMES: &[&str] = &[
    "string",
    "number",
    "boolean",
    "date",
    "datetime",
    "duration",
    "list",
    "localtime",
    "zoned_time",
    "zoned_datetime",
];

#[test]
fn every_declared_type_name_round_trips_to_its_exact_spelling() {
    for name in DECLARED_TYPE_NAMES {
        let ty = PropType::from_name(name)
            .unwrap_or_else(|| panic!("`{name}` is not accepted by the scalar type table"));
        assert_eq!(
            ty.to_name(),
            *name,
            "`{name}` must render back to itself, not to `{}`",
            ty.to_name()
        );
    }
}

#[test]
fn the_ten_type_names_are_pairwise_distinct() {
    // Anti-vacuity: a table that mapped every variant to one string would satisfy the row above
    // only if `from_name` collapsed too, and a swap of two arms in BOTH directions would not.
    let mut rendered: Vec<&'static str> = DECLARED_TYPE_NAMES
        .iter()
        .map(|n| PropType::from_name(n).expect("accepted above").to_name())
        .collect();
    let before = rendered.len();
    rendered.sort_unstable();
    rendered.dedup();
    assert_eq!(
        rendered.len(),
        before,
        "two type names render identically: {rendered:?}"
    );
}

#[test]
fn an_unknown_scalar_type_name_is_refused() {
    // The control: the table rejects rather than defaulting. `int` is the spelling the
    // cross-engine test uses, and `zoned_tyme` is one character from a real name.
    for bogus in ["int", "zoned_tyme", "Date", "", "datetime "] {
        assert!(
            PropType::from_name(bogus).is_none(),
            "`{bogus}` must not be accepted as a scalar type name"
        );
    }
}

#[test]
fn the_record_and_not_null_spellings_round_trip_stably() {
    // `TypeSpec`'s own name rendering is documented to round-trip through `parse`. Assert that
    // property rather than a guessed literal: parse → render → parse must reach the same spec,
    // and ` NOT NULL` must survive as the flag it is.
    for spec in [
        "string",
        "zoned_datetime",
        "any record",
        "string NOT NULL",
        "record { a :: string, b :: number }",
    ] {
        let (parsed, not_null) = TypeSpec::parse_with_not_null(spec)
            .unwrap_or_else(|| panic!("`{spec}` is not accepted by TypeSpec::parse_with_not_null"));
        let rendered = parsed.to_name();
        let (again, not_null_again) =
            TypeSpec::parse_with_not_null(&rendered).unwrap_or_else(|| {
                panic!("`{spec}` rendered to `{rendered}`, which does not parse back")
            });
        assert!(
            again == parsed,
            "`{spec}` rendered to `{rendered}` and parsed back differently"
        );
        assert_eq!(
            not_null,
            spec.ends_with(" NOT NULL"),
            "`{spec}`: the NOT NULL suffix was not read as the flag"
        );
        // `to_name` renders the TYPE only, so the flag must not leak into the rendering.
        assert!(
            !rendered.ends_with(" NOT NULL"),
            "`{spec}` rendered its NOT NULL flag into the name"
        );
        assert!(
            !not_null_again,
            "re-parsing `{rendered}` invented a NOT NULL flag"
        );
    }
}

#[test]
fn every_temporal_kind_classifies_as_its_own_declared_type() {
    /*
     * The other half of the pair above, and the one that matters for ENFORCEMENT.
     * `value_prop_type` classifies a stored value for the type-constraint check, and it reads the
     * tag `Temporal::tag()` produces. Its last arm is `_ => PropType::Date`, so ANY tag it fails
     * to recognise is silently classified as `date` — which would let a `date` constraint accept a
     * zoned value. Two mutants proved that path open: renaming the produce-side `zoned_time` tag
     * in core's `Temporal::tag()`, and renaming the `zoned_time` arm here, each survived the whole
     * suite because both simply fell through to the `Date` default.
     *
     * So this asserts the produce side and the classifier AGREE, kind by kind, rather than either
     * one alone.
     */
    for (tag, iso) in [
        ("date", "2024-01-15"),
        ("localtime", "10:30:00"),
        ("datetime", "2024-01-15T10:30:00"),
        ("zoned_time", "10:30:00+02:00"),
        ("zoned_datetime", "2024-01-15T10:30:00+02:00"),
        ("duration", "PT1H"),
    ] {
        let t = crate::temporal::Temporal::parse(tag, iso)
            .unwrap_or_else(|e| panic!("fixture `{tag}` / `{iso}` does not parse: {e}"));
        assert_eq!(
            t.tag(),
            tag,
            "`{iso}` parsed as `{tag}` but tags itself `{}`",
            t.tag()
        );
        let got = value_prop_type(&Value::Temporal(t))
            .unwrap_or_else(|| panic!("a `{tag}` value classifies as no declared type at all"));
        assert_eq!(
            got.to_name(),
            tag,
            "a `{tag}` value is classified as `{}` — a `{}` constraint would accept it",
            got.to_name(),
            got.to_name()
        );
    }
}

/// Item 2737: the undo log's `RestoreCell` key is a shared `Arc` reused while the key repeats. Writes that
/// ALTERNATE keys (so the cached key is swapped out and back), removes, a savepoint rolled back to, and a full
/// rollback must still restore every cell to its pre-transaction state — present values, absent cells and a
/// stored-present key that was removed.
#[test]
fn rollback_restores_every_cell_when_undo_keys_alternate() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("x", n(1.0)), ("y", n(2.0))]);
    let b = st.add_node(&["P"], &[("x", n(3.0))]);
    st.begin();
    for i in 0..4 {
        let v = f64::from(i) * 10.0;
        st.set_prop(a, "x", n(v));
        st.set_prop(b, "y", n(v + 1.0));
        st.set_prop(b, "x", n(v + 2.0));
        st.set_prop(a, "y", n(v + 3.0));
        st.set_prop(a, "z", s("new"));
    }
    let mark = st.savepoint();
    st.remove_prop(a, "x");
    st.set_prop(b, "z", n(7.0));
    st.set_prop(a, "y", s("late"));
    st.rollback_to(mark);
    // The state at the savepoint: the loop's last iteration (i = 3).
    assert!(matches!(st.prop(a, "x"), Value::Num(x) if x == 30.0));
    assert!(matches!(st.prop(a, "y"), Value::Num(x) if x == 33.0));
    assert!(matches!(st.prop(b, "x"), Value::Num(x) if x == 32.0));
    assert!(matches!(st.prop(b, "y"), Value::Num(x) if x == 31.0));
    assert!(!st.has_prop(b, "z"));
    st.remove_prop(a, "y");
    st.rollback();
    assert!(matches!(st.prop(a, "x"), Value::Num(x) if x == 1.0));
    assert!(matches!(st.prop(a, "y"), Value::Num(x) if x == 2.0));
    assert!(matches!(st.prop(b, "x"), Value::Num(x) if x == 3.0));
    assert!(!st.has_prop(b, "y"));
    assert!(!st.has_prop(a, "z"));
    assert!(!st.has_prop(b, "z"));
}

/// Item 2738: `set_props` is `set_prop` per write with the per-key work done once. Two stores take the same writes,
/// one through `set_props` and one through a `set_prop` loop, and must agree on EVERYTHING observable: every cell
/// (presence and value), the version, the key's epoch, the committed change list, and — in a second transaction that
/// rolls back — every cell restored. The runs cover a key that does not exist yet (the column is created from the
/// first value), a type change mid-run (Num column promoted to Gen), a node written twice (last write wins and the
/// rollback still restores the ORIGINAL), a stored null, and an indexed key (the per-write fallback).
#[test]
fn set_props_matches_set_prop_per_write() {
    let build = || {
        let mut st = Builder::default().build();
        for i in 0..8 {
            let props: Vec<(&str, Value)> = if i % 3 == 0 {
                vec![("x", n(f64::from(i))), ("ix", n(f64::from(i)))]
            } else {
                vec![("ix", n(1.0))]
            };
            st.add_node(&["P"], &props);
        }
        st.create_index("ix");
        st
    };
    let runs: Vec<(&str, Vec<(u32, Value)>)> = vec![
        (
            "x",
            vec![
                (1, n(10.0)),
                (3, n(30.0)),
                (1, n(11.0)),
                (5, s("five")),
                (6, Value::Null),
            ],
        ),
        ("fresh", vec![(2, s("a")), (0, n(2.0)), (7, s("b"))]),
        ("ix", vec![(0, n(5.0)), (4, n(5.0)), (0, n(6.0))]),
    ];
    let cells = |st: &Store| -> Vec<(bool, String)> {
        let mut out = Vec::new();
        for key in ["x", "fresh", "ix"] {
            for node in 0..8 {
                out.push((st.has_prop(node, key), format!("{:?}", st.prop(node, key))));
            }
        }
        out
    };
    let (mut a, mut b) = (build(), build());
    let before = cells(&a);
    for st in [&mut a, &mut b] {
        st.begin();
    }
    for (key, writes) in &runs {
        a.set_props(key, writes.clone());
        for (node, value) in writes.clone() {
            b.set_prop(node, key, value);
        }
    }
    for st in [&mut a, &mut b] {
        st.commit();
    }
    assert_eq!(cells(&a), cells(&b));
    assert_ne!(cells(&a), before);
    assert_eq!(a.version(), b.version());
    for key in ["x", "fresh", "ix"] {
        assert_eq!(a.epoch(key), b.epoch(key), "epoch {key}");
    }
    assert_eq!(a.last_commit_changes(), b.last_commit_changes());
    assert_eq!(a.last_commit_changes().len(), 11);
    // The index is maintained through the fallback: a seek on each value finds exactly the nodes holding it.
    for st in [&a, &b] {
        let mut five = st.index_lookup("ix", &n(5.0)).expect("indexed");
        five.sort_unstable();
        assert_eq!(five, vec![4]);
        // Node 6 held `ix = 6` from the start; node 0 was written to it.
        let mut six = st.index_lookup("ix", &n(6.0)).expect("indexed");
        six.sort_unstable();
        assert_eq!(six, vec![0, 6]);
        // Node 0's FIRST write (5) was replaced: its entry under 5 must be gone.
    }

    // Rolled back, the batched writes restore every cell, including the twice-written node's original value.
    let committed = cells(&a);
    a.begin();
    for (key, writes) in &runs {
        a.set_props(key, writes.clone());
    }
    a.set_props("x", vec![(0, s("z")), (0, n(9.0))]);
    a.rollback();
    assert_eq!(cells(&a), committed);
}

/// Item 2739: `set_edge_props` is `set_edge_prop` per write with the key's map and shared key looked up once. Two
/// stores (Builder-built, so the numeric overlay is FRESH) take the same writes, one batched and one per write, and
/// must agree on every edge cell, the overlay (present or not, and its arrays), the version and the committed change
/// list; then a rolled-back transaction restores every cell. The runs cover an existing numeric key, a non-numeric
/// write that demotes the overlay mid-run and a later numeric write to the same edge (re-promotion), a key that does
/// not exist yet (the overlay built on its first write), an edge written twice, and a stored null.
#[test]
fn set_edge_props_matches_set_edge_prop_per_write() {
    let build = || {
        let mut b = Builder::default();
        let ids: Vec<u32> = (0..7).map(|_| b.node(&[], &[])).collect();
        for i in 0..6 {
            b.edge(ids[i], ids[i + 1], "R");
        }
        let mut st = b.build();
        let eids: Vec<u32> = (0..6).map(|i| st.out(i)[0].eid).collect();
        for &e in &eids {
            st.set_edge_prop(e, "w", n(f64::from(e)));
        }
        (st, eids)
    };
    let ((mut a, e), (mut b, _)) = (build(), build());
    assert!(
        a.edge_num_column("w").is_some(),
        "the fixture's overlay is armed"
    );
    let runs: Vec<(&str, Vec<(u32, Value)>)> = vec![
        ("w", vec![(e[1], n(10.0)), (e[3], n(30.0)), (e[1], n(11.0))]),
        (
            "w",
            vec![(e[2], s("two")), (e[4], n(40.0)), (e[2], n(20.0))],
        ),
        (
            "fresh",
            vec![(e[0], n(1.5)), (e[5], n(2.5)), (e[0], n(3.5))],
        ),
        ("other", vec![(e[2], Value::Null), (e[3], s("x"))]),
    ];
    let snapshot = |st: &Store| -> Vec<String> {
        let mut out = Vec::new();
        for key in ["w", "fresh", "other"] {
            for &eid in &e {
                out.push(format!("{key} {eid} {:?}", st.edge_prop(eid, key)));
            }
            out.push(format!("{key} overlay {:?}", st.edge_num_column(key)));
        }
        out
    };
    let before = snapshot(&a);
    for st in [&mut a, &mut b] {
        st.begin();
    }
    for (key, writes) in &runs {
        a.set_edge_props(key, writes.clone());
        for (eid, value) in writes.clone() {
            b.set_edge_prop(eid, key, value);
        }
    }
    for st in [&mut a, &mut b] {
        st.commit();
    }
    assert_eq!(snapshot(&a), snapshot(&b));
    assert_ne!(snapshot(&a), before);
    assert!(
        a.edge_num_column("w").is_some(),
        "re-promoted after the demoting value was overwritten"
    );
    assert!(
        a.edge_num_column("fresh").is_some(),
        "built on the new key's first write"
    );
    assert!(
        a.edge_num_column("other").is_none(),
        "a Str value keeps it off the overlay"
    );
    assert_eq!(a.version(), b.version());
    assert_eq!(a.last_commit_changes(), b.last_commit_changes());
    assert_eq!(a.last_commit_changes().len(), 11);

    let committed: Vec<String> = snapshot(&a)
        .into_iter()
        .filter(|l| !l.contains("overlay"))
        .collect();
    a.begin();
    for (key, writes) in &runs {
        a.set_edge_props(key, writes.clone());
    }
    a.set_edge_props("w", vec![(e[0], s("z")), (e[0], n(9.0))]);
    a.rollback();
    let after: Vec<String> = snapshot(&a)
        .into_iter()
        .filter(|l| !l.contains("overlay"))
        .collect();
    assert_eq!(after, committed);
}

/// Item 2739: a batched edge write to an INTERVAL AXIS keeps the interval index in step — `set_edge_props` takes
/// `set_edge_prop` per write for those keys, because each write re-indexes the edge's source node.
#[test]
fn set_edge_props_on_an_interval_axis_keeps_the_index() {
    let mut st = interval_graph(4, 2); // edges: [0,2],[1,3],[2,4],[3,5]
    st.create_interval_index("vf", "vt");
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), Vec::<u32>::new());
    let e = st.add_edge(0, 1, "HELD");
    st.set_edge_props("vf", vec![(e, n(8.0))]);
    st.set_edge_props("vt", vec![(e, n(9.0)), (e, n(12.0))]);
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), vec![e]);
    st.set_edge_props("vt", vec![(e, n(9.5))]);
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), Vec::<u32>::new());
    // Item 2741: a batched REMOVE of an axis takes the edge out of the index (an edge needs both axes).
    st.set_edge_props("vt", vec![(e, n(12.0))]);
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), vec![e]);
    st.remove_edge_props("vf", vec![e]);
    assert_eq!(overlap_eids(&st, 0, 10.0, 10.0), Vec::<u32>::new());
}

/// Item 2741: `remove_props` / `remove_edge_props` are `remove_prop` / `remove_edge_prop` per element with the per-key
/// work done once. Two Builder-built stores (edge overlay FRESH) take the same removes, batched and per element, and
/// must agree on every node and edge cell, the edge overlay, the version, each key's epoch and the committed change
/// list; then a rolled-back transaction restores every cell. Covers present values, a stored null, a key no element
/// carries (no column / no map), an element removed twice, an INDEXED node key (the per-node fallback; seeks checked)
/// and an overlaid edge key.
#[test]
fn batched_removes_match_the_per_element_removes() {
    let build = || {
        let mut b = Builder::default();
        let ids: Vec<u32> = (0..6)
            .map(|i| {
                b.node(
                    &["P"],
                    &[
                        ("x", n(f64::from(i))),
                        ("ix", n(f64::from(i % 2))),
                        ("z", Value::Null),
                    ],
                )
            })
            .collect();
        for i in 0..5 {
            b.edge(ids[i], ids[i + 1], "R");
        }
        let mut st = b.build();
        st.create_index("ix");
        let eids: Vec<u32> = (0..5).map(|i| st.out(i)[0].eid).collect();
        for &e in &eids {
            st.set_edge_prop(e, "w", n(f64::from(e) + 0.5));
        }
        (st, eids)
    };
    let ((mut a, e), (mut b, _)) = (build(), build());
    assert!(
        a.edge_num_column("w").is_some(),
        "the fixture's overlay is armed"
    );
    let node_runs: Vec<(&str, Vec<u32>)> = vec![
        ("x", vec![1, 3, 1]),
        ("z", vec![0, 2]),
        ("absent", vec![4, 5]),
        ("ix", vec![0, 1]),
    ];
    let edge_runs: Vec<(&str, Vec<u32>)> =
        vec![("w", vec![e[1], e[3], e[1]]), ("absent", vec![e[0]])];
    let snapshot = |st: &Store| -> Vec<String> {
        let mut out = Vec::new();
        for key in ["x", "z", "absent", "ix"] {
            for node in 0..6 {
                out.push(format!(
                    "{key} {node} {} {:?}",
                    st.has_prop(node, key),
                    st.prop(node, key)
                ));
            }
        }
        for key in ["w", "absent"] {
            for &eid in &e {
                out.push(format!("{key} {eid} {:?}", st.edge_prop(eid, key)));
            }
        }
        out
    };
    let before = snapshot(&a);
    for st in [&mut a, &mut b] {
        st.begin();
    }
    for (key, nodes) in &node_runs {
        a.remove_props(key, nodes.clone());
        for &node in nodes {
            b.remove_prop(node, key);
        }
    }
    for (key, eids) in &edge_runs {
        a.remove_edge_props(key, eids.clone());
        for &eid in eids {
            b.remove_edge_prop(eid, key);
        }
    }
    for st in [&mut a, &mut b] {
        st.commit();
    }
    assert_eq!(snapshot(&a), snapshot(&b));
    assert_ne!(snapshot(&a), before);
    assert_eq!(
        format!("{:?}", a.edge_num_column("w")),
        format!("{:?}", b.edge_num_column("w"))
    );
    assert!(
        a.edge_num_column("w").is_some(),
        "a remove keeps the key overlaid"
    );
    assert_eq!(a.version(), b.version());
    for key in ["x", "z", "absent", "ix", "w"] {
        assert_eq!(a.epoch(key), b.epoch(key), "epoch {key}");
    }
    assert_eq!(a.last_commit_changes(), b.last_commit_changes());
    // 13 removes were asked; the 5 of an ABSENT key record no change (owner ruling 2026-12-09, item 3695), in both
    // the batched and the per-element form.
    assert_eq!(a.last_commit_changes().len(), 8);
    for st in [&a, &b] {
        let mut zero = st.index_lookup("ix", &n(0.0)).expect("indexed");
        zero.sort_unstable();
        assert_eq!(zero, vec![2, 4], "node 0's entry left with its value");
    }

    let committed = snapshot(&a);
    a.begin();
    a.remove_props("x", vec![0, 2, 4]);
    a.remove_edge_props("w", vec![e[0], e[2]]);
    a.rollback();
    assert_eq!(snapshot(&a), committed);
}

/// Item 2744: a deleted node's undo record captures only its PRESENT cells. Rolled back, the node must come back exactly
/// — present values, a STORED null (present, reads NULL: `has_prop` true), columns it never carried still absent — in
/// a store with many columns, and with property writes to the same node earlier in the transaction (a value SET over
/// an existing one, a key it did not have, a REMOVE), which replay after the restore.
#[test]
fn a_rolled_back_delete_restores_exactly_the_present_cells() {
    let mut st = Store::default();
    let other = st.add_node(&["P"], &[]);
    for k in 0..40 {
        st.set_prop(other, &format!("c{k}"), n(f64::from(k)));
    }
    let v = st.add_node(
        &["P", "Q"],
        &[
            ("x", n(1.0)),
            ("z", Value::Null),
            ("c3", s("three")),
            ("gone", n(9.0)),
        ],
    );
    let keys: Vec<String> = ["x", "z", "c3", "gone", "y", "c7", "never"]
        .iter()
        .map(|k| (*k).to_string())
        .chain((0..40).map(|k| format!("c{k}")))
        .collect();
    let cells = |st: &Store| -> Vec<(bool, String)> {
        keys.iter()
            .map(|k| (st.has_prop(v, k), format!("{:?}", st.prop(v, k))))
            .collect()
    };
    let before = cells(&st);
    assert!(st.has_prop(v, "z"), "the fixture's stored null is present");
    assert!(
        !st.has_prop(v, "c7"),
        "and a column it never carried is absent"
    );

    st.begin();
    st.set_prop(v, "x", n(2.0));
    st.set_prop(v, "y", n(5.0));
    st.remove_prop(v, "gone");
    st.delete_node(v);
    assert!(!st.is_alive(v));
    st.rollback();
    assert!(st.is_alive(v));
    assert_eq!(cells(&st), before);
    assert_eq!(st.labels_of(v), vec!["P".to_string(), "Q".to_string()]);
}

/// Item 2747: the synthesized external ids are formatted on the stack. They must be byte-identical to the
/// `to_string()` / `format!("e{}")` they replace — every digit count, the boundaries, and the extremes — and an
/// inserted node and edge must be findable by exactly that id.
#[test]
fn synthesized_ids_match_the_formatted_ones() {
    let mut cases: Vec<u64> = vec![
        0,
        1,
        9,
        10,
        99,
        100,
        101,
        1_000,
        65_535,
        u64::from(u32::MAX),
        u64::MAX,
    ];
    let mut p: u64 = 1;
    while p < u64::MAX / 10 {
        cases.extend([p - 1, p, p + 1]);
        p *= 10;
    }
    for n in cases {
        let mut buf = [0u8; 24];
        assert_eq!(synth_id(&mut buf, "", n), n.to_string(), "node id {n}");
        let mut buf = [0u8; 24];
        assert_eq!(synth_id(&mut buf, "e", n), format!("e{n}"), "edge id {n}");
    }

    let mut st = Store::default();
    let ids: Vec<u32> = (0..12).map(|_| st.add_node(&["P"], &[])).collect();
    for &id in &ids {
        assert_eq!(st.node_by_ext(&id.to_string()), Some(id));
    }
    let e = st.add_edge(ids[0], ids[11], "R");
    for _ in 0..10 {
        st.add_edge(ids[1], ids[2], "R");
    }
    let e11 = st.add_edge(ids[3], ids[4], "R");
    assert_eq!(st.edge_by_ext(&format!("e{e}")), Some(e));
    assert_eq!(st.edge_by_ext(&format!("e{e11}")), Some(e11));
    assert_eq!(
        st.edge_ext_id(e11).map(|g| g.to_string()),
        Some(format!("e{e11}"))
    );
}

/// Item 2769: required and node type constraints are checked on the TOUCHED nodes only. Each scenario is checked two
/// ways: its outcome (accepted, or rejected with the expected code), and — the ORACLE — after every accepted run the
/// FULL-label checks this replaced (`check_required_for_label`, `check_type_for_target`) must still pass on the whole
/// store, so a violation the touched-node check let through fails here.
#[test]
fn required_and_type_checks_on_touched_nodes_match_the_label_scan() {
    let build = || {
        let mut b = Builder::default();
        for i in 0..30 {
            b.node(
                &["P"],
                &[("k", n(f64::from(i))), ("name", s(&format!("p{i}")))],
            );
        }
        b.node(&["Q"], &[("name", s("no-k"))]); // lacks `k` entirely
        b.node(&["Q"], &[("k", s("text")), ("name", s("str-k"))]); // `k` of the wrong type
        let mut st = b.build();
        st.create_required_constraint("P", "k").unwrap();
        st.create_type_constraint("P", "k", "number", false)
            .unwrap();
        st
    };
    let go = |q: &str, st: &mut Store| -> Result<(), String> {
        // `run_query`, not `execute`: only it dispatches START TRANSACTION / COMMIT, so a scenario that opens a
        // transaction really runs inside one (through `execute` each statement was checked standalone).
        crate::exec::run_query(crate::gql::parse(q).unwrap(), st).map(|_| ())
    };
    let scenarios: Vec<(&str, Vec<&str>, Option<&str>)> = vec![
        (
            "remove key",
            vec!["MATCH (a:P) WHERE a.name = 'p1' REMOVE a.k"],
            Some("E_REQUIRED"),
        ),
        (
            "set null",
            vec!["MATCH (a:P) WHERE a.name = 'p2' SET a.k = null"],
            Some("E_REQUIRED"),
        ),
        (
            "set fine",
            vec!["MATCH (a:P) WHERE a.name = 'p3' SET a.k = 99"],
            None,
        ),
        (
            "insert without key",
            vec!["INSERT (:P {name: 'new'})"],
            Some("E_REQUIRED"),
        ),
        ("insert fine", vec!["INSERT (:P {name: 'new', k: 1})"], None),
        (
            "join without key",
            vec!["MATCH (q:Q) WHERE q.name = 'no-k' SET q:P"],
            Some("E_REQUIRED"),
        ),
        (
            "leave then drop",
            vec![
                "MATCH (a:P) WHERE a.name = 'p4' REMOVE a:P",
                "MATCH (a) WHERE a.name = 'p4' REMOVE a.k",
            ],
            None,
        ),
        (
            // The node that LEFT `P` is still in the touched set when another `P` member is touched in the same
            // commit — so `P`'s checks run, and must skip the non-member.
            "left label, checked beside a member",
            vec![
                "START TRANSACTION",
                "MATCH (a:P) WHERE a.name = 'p9' REMOVE a:P",
                "MATCH (a) WHERE a.name = 'p9' REMOVE a.k",
                "MATCH (a:P) WHERE a.name = 'p8' SET a.k = 8",
                "COMMIT",
            ],
            None,
        ),
        (
            "set string",
            vec!["MATCH (a:P) WHERE a.name = 'p5' SET a.k = 'oops'"],
            Some("E_TYPE"),
        ),
        (
            "insert string",
            vec!["INSERT (:P {name: 'bad', k: 'x'})"],
            Some("E_TYPE"),
        ),
        (
            "join with string",
            vec!["MATCH (q:Q) WHERE q.name = 'str-k' SET q:P"],
            Some("E_TYPE"),
        ),
        (
            "fixed before commit",
            vec![
                "START TRANSACTION",
                "MATCH (a:P) WHERE a.name = 'p6' SET a.k = null",
                "MATCH (a:P) WHERE a.name = 'p6' SET a.k = 6",
                "COMMIT",
            ],
            None,
        ),
        (
            "left until commit",
            vec![
                "START TRANSACTION",
                "MATCH (a:P) WHERE a.name = 'p7' SET a.k = 'late'",
                "COMMIT",
            ],
            Some("E_TYPE"),
        ),
    ];
    for (name, stmts, want) in scenarios {
        let mut st = build();
        let mut result = Ok(());
        for q in &stmts {
            result = go(q, &mut st);
            if result.is_err() {
                break;
            }
        }
        match (want, &result) {
            (None, Ok(())) => {
                // The oracle: nothing the touched-node checks accepted may violate the full-label checks.
                assert!(
                    st.check_required_for_label("P").is_ok(),
                    "{name}: a required violation slipped through"
                );
                assert!(
                    st.check_type_for_target("P", false).is_ok(),
                    "{name}: a type violation slipped through"
                );
            }
            (Some(code), Err(e)) => assert!(e.contains(code), "{name}: want {code}, got {e}"),
            _ => panic!("{name}: want {want:?}, got {result:?}"),
        }
    }
}

/// Item 2770: edge required and edge type constraints are checked on the TOUCHED edges only. Each scenario checks its
/// outcome and, after every accepted run, the ORACLE: the full edge-type scans this replaced must still pass on the
/// whole store. Edges of a second type `S` carry no `w`, so a check that forgot to filter by type would trip on them.
#[test]
fn edge_required_and_type_checks_on_touched_edges_match_the_scan() {
    let go = |q: &str, st: &mut Store| -> Result<(), String> {
        crate::exec::run_query(crate::gql::parse(q).unwrap(), st).map(|_| ())
    };
    let build = || {
        let mut b = Builder::default();
        for i in 0..10 {
            b.node(&["N"], &[("name", s(&format!("a{i}")))]);
        }
        for i in 0..9 {
            b.edge(i, i + 1, "R");
            b.edge(i + 1, i, "S");
        }
        let mut st = b.build();
        go("MATCH ()-[e:R]->() SET e.w = 1", &mut st).unwrap();
        st.create_edge_required_constraint("R", "w").unwrap();
        st.create_type_constraint("R", "w", "number", true).unwrap();
        st
    };
    let r1 = "MATCH ({name: 'a1'})-[e:R]->() ";
    let s1 = "MATCH ({name: 'a2'})-[e:S]->() ";
    let scenarios: Vec<(&str, Vec<String>, Option<&str>)> = vec![
        (
            "set null",
            vec![format!("{r1}SET e.w = null")],
            Some("E_REQUIRED"),
        ),
        (
            "remove",
            vec![format!("{r1}REMOVE e.w")],
            Some("E_REQUIRED"),
        ),
        (
            "set string",
            vec![format!("{r1}SET e.w = 'x'")],
            Some("E_TYPE"),
        ),
        ("set fine", vec![format!("{r1}SET e.w = 7")], None),
        (
            "insert without w",
            vec!["MATCH (a {name: 'a0'}), (b {name: 'a5'}) INSERT (a)-[:R]->(b)".to_string()],
            Some("E_REQUIRED"),
        ),
        (
            "insert with w",
            vec![
                "MATCH (a {name: 'a0'}), (b {name: 'a5'}) INSERT (a)-[:R {w: 5}]->(b)".to_string(),
            ],
            None,
        ),
        (
            "insert string w",
            vec![
                "MATCH (a {name: 'a0'}), (b {name: 'a5'}) INSERT (a)-[:R {w: 'no'}]->(b)"
                    .to_string(),
            ],
            Some("E_TYPE"),
        ),
        (
            "other type, string w",
            vec![format!("{s1}SET e.w = 'x'")],
            None,
        ),
        ("delete an R edge", vec![format!("{r1}DELETE e")], None),
        (
            "fixed before commit",
            vec![
                "START TRANSACTION".to_string(),
                format!("{r1}SET e.w = null"),
                format!("{r1}SET e.w = 3"),
                "COMMIT".to_string(),
            ],
            None,
        ),
        (
            "left until commit",
            vec![
                "START TRANSACTION".to_string(),
                format!("{r1}SET e.w = 'late'"),
                "COMMIT".to_string(),
            ],
            Some("E_TYPE"),
        ),
        (
            // An `S` edge with NO `w` at all touched beside an `R` edge: the required check must skip it too.
            "keyless other type beside R",
            vec![
                "START TRANSACTION".to_string(),
                format!("{s1}SET e.v = 1"),
                format!("{r1}SET e.w = 9"),
                "COMMIT".to_string(),
            ],
            None,
        ),
        (
            // An `S` edge without a valid `w` is touched in the same commit as an `R` edge, so `R`'s checks run
            // with it in the touched set — and must skip it.
            "other type touched beside R",
            vec![
                "START TRANSACTION".to_string(),
                format!("{s1}SET e.w = 'x'"),
                format!("{s1}SET e.v = 1"),
                format!("{r1}SET e.w = 9"),
                "COMMIT".to_string(),
            ],
            None,
        ),
    ];
    for (name, stmts, want) in scenarios {
        let mut st = build();
        let mut result = Ok(());
        for q in &stmts {
            result = go(q, &mut st);
            if result.is_err() {
                break;
            }
        }
        match (want, &result) {
            (None, Ok(())) => {
                assert!(
                    st.check_edge_required_for_type("R").is_ok(),
                    "{name}: a required violation slipped through"
                );
                assert!(
                    st.check_type_for_target("R", true).is_ok(),
                    "{name}: a type violation slipped through"
                );
            }
            (Some(code), Err(e)) => assert!(e.contains(code), "{name}: want {code}, got {e}"),
            _ => panic!("{name}: want {want:?}, got {result:?}"),
        }
    }
}

/// Item 2771: the edge unique check judges a write by its TOUCHED edges, counting how many live edges of the type
/// carry each touched edge's key tuple. Each scenario checks its outcome and, after every accepted run, the ORACLE:
/// the full scan it replaced must still pass on the whole store. `R` edges carry distinct `w` (and a repeating `x`, for
/// the two-key constraint); `S` edges reuse `R`'s values and are unconstrained.
#[test]
fn edge_unique_check_on_touched_edges_matches_the_scan() {
    let go = |q: &str, st: &mut Store| -> Result<(), String> {
        crate::exec::run_query(crate::gql::parse(q).unwrap(), st).map(|_| ())
    };
    let build = || {
        let mut b = Builder::default();
        for i in 0..12 {
            b.node(
                &["N"],
                &[("name", s(&format!("a{i}"))), ("i", n(f64::from(i)))],
            );
        }
        for i in 0..11 {
            b.edge(i, i + 1, "R");
            b.edge(i + 1, i, "S");
        }
        let mut st = b.build();
        go("MATCH (a)-[e:R]->() SET e.w = a.i, e.x = a.i % 2", &mut st).unwrap();
        go("MATCH (a)-[e:S]->() SET e.w = 1", &mut st).unwrap();
        st.create_edge_unique_constraint("R", &["w"]).unwrap();
        st.create_edge_unique_constraint("R", &["x", "w"]).unwrap();
        st
    };
    let r = |i: u32| format!("MATCH ({{name: 'a{i}'}})-[e:R]->() ");
    let ins = |w: &str| {
        format!("MATCH (a {{name: 'a0'}}), (b {{name: 'a5'}}) INSERT (a)-[:R {{w: {w}}}]->(b)")
    };
    let tx = |stmts: Vec<String>| {
        let mut v = vec!["START TRANSACTION".to_string()];
        v.extend(stmts);
        v.push("COMMIT".to_string());
        v
    };
    let scenarios: Vec<(&str, Vec<String>, bool)> = vec![
        ("collide", vec![format!("{}SET e.w = 2", r(1))], false),
        ("self", vec![format!("{}SET e.w = 1", r(1))], true),
        ("fresh", vec![format!("{}SET e.w = 99", r(1))], true),
        (
            "two-key, first key collides only",
            vec![format!("{}SET e.x = 0", r(1))],
            true,
        ),
        ("to null", vec![format!("{}SET e.w = null", r(1))], true),
        (
            "value an S edge holds",
            vec![
                format!("{}SET e.w = 100", r(3)),
                "MATCH ()-[e:S]->() SET e.w = 100".to_string(),
            ],
            true,
        ),
        ("insert dup", vec![ins("4")], false),
        ("insert fresh", vec![ins("50")], true),
        (
            "insert without w",
            vec!["MATCH (a {name: 'a0'}), (b {name: 'a5'}) INSERT (a)-[:R]->(b)".to_string()],
            true,
        ),
        (
            "dup across a transaction",
            tx(vec![
                format!("{}SET e.w = 77", r(1)),
                format!("{}SET e.w = 77", r(2)),
            ]),
            false,
        ),
        (
            "free a value, then take it",
            tx(vec![
                format!("{}DELETE e", r(4)),
                format!("{}SET e.w = 4", r(5)),
            ]),
            true,
        ),
        (
            "swap two values",
            tx(vec![
                format!("{}SET e.w = -1", r(6)),
                format!("{}SET e.w = 6", r(7)),
                format!("{}SET e.w = 7", r(6)),
            ]),
            true,
        ),
        (
            "bulk collide (full scan)",
            vec!["MATCH ()-[e:R]->() SET e.w = 5".to_string()],
            false,
        ),
        (
            "bulk fine (full scan)",
            vec!["MATCH ()-[e:R]->() SET e.w = e.w + 1000".to_string()],
            true,
        ),
    ];
    for (name, stmts, ok) in scenarios {
        let mut st = build();
        let mut result = Ok(());
        for q in &stmts {
            result = go(q, &mut st);
            if result.is_err() {
                break;
            }
        }
        match (ok, &result) {
            (true, Ok(())) => {
                assert!(
                    st.check_edge_unique_for_type("R").is_ok(),
                    "{name}: a duplicate slipped through"
                );
            }
            (false, Err(e)) => assert!(e.contains("E_UNIQUE"), "{name}: {e}"),
            _ => panic!("{name}: want ok={ok}, got {result:?}"),
        }
    }
}

/// Item 2772: the cardinality re-check reads only the nodes a write can have moved — the endpoints of added and
/// deleted edges, and nodes new to a label — and a node DELETE forces the full pass. Before 2772 a DETACH DELETE was not
/// re-checked at all, so deleting a person's only employer was ACCEPTED here while the TS engine rejected it.
/// Each scenario checks its outcome and, after every accepted run, the ORACLE: the full pass must still hold.
#[test]
fn cardinality_check_on_moved_nodes_matches_the_full_pass() {
    let go = |q: &str, st: &mut Store| -> Result<(), String> {
        crate::exec::run_query(crate::gql::parse(q).unwrap(), st).map(|_| ())
    };
    // Persons p0..p11 (ids 0..11) each WORKS_AT their own company c0..c11 (ids 12..23); p1 also works at c2. Rules:
    // a Person has 1..=2 outgoing WORKS_AT; a Co has at most 2 incoming.
    let build = || {
        let mut b = Builder::default();
        for i in 0..12 {
            b.node(&["Person"], &[("name", s(&format!("p{i}")))]);
        }
        for i in 0..12 {
            b.node(&["Co"], &[("name", s(&format!("c{i}")))]);
        }
        b.node(&["Loose"], &[("name", s("loose"))]);
        for i in 0..12 {
            b.edge(i, 12 + i, "WORKS_AT");
        }
        b.edge(1, 14, "WORKS_AT");
        let mut st = b.build();
        st.create_cardinality_constraint("Person", "WORKS_AT", 0, 1, Some(2))
            .unwrap();
        st.create_cardinality_constraint("Co", "WORKS_AT", 1, 0, Some(2))
            .unwrap();
        st
    };
    let del = |p: &str, c: &str| {
        format!("MATCH ({{name: '{p}'}})-[e:WORKS_AT]->({{name: '{c}'}}) DELETE e")
    };
    let add = |p: &str, c: &str, t: &str| {
        format!("MATCH (a {{name: '{p}'}}), (b {{name: '{c}'}}) INSERT (a)-[:{t}]->(b)")
    };
    let tx = |stmts: Vec<String>| {
        let mut v = vec!["START TRANSACTION".to_string()];
        v.extend(stmts);
        v.push("COMMIT".to_string());
        v
    };
    let scenarios: Vec<(&str, Vec<String>, bool)> = vec![
        ("drop a sole employer edge", vec![del("p0", "c0")], false),
        ("drop one of two", vec![del("p1", "c1")], true),
        ("a third employer", vec![add("p1", "c5", "WORKS_AT")], false),
        ("a second employer", vec![add("p3", "c5", "WORKS_AT")], true),
        (
            "a third employee (inbound max)",
            vec![add("p4", "c2", "WORKS_AT")],
            false,
        ),
        (
            "an edge of another type",
            vec![add("p0", "c3", "KNOWS"), add("p0", "c3", "KNOWS")],
            true,
        ),
        (
            "a new person with no employer",
            vec!["INSERT (:Person {name: 'new'})".to_string()],
            false,
        ),
        (
            "a new person with one",
            vec![
                "MATCH (c {name: 'c6'}) INSERT (:Person {name: 'new'})-[:WORKS_AT]->(c)"
                    .to_string(),
            ],
            true,
        ),
        (
            "a loose node joins Person",
            vec!["MATCH (n {name: 'loose'}) SET n:Person".to_string()],
            false,
        ),
        (
            "leave Person, then drop the edge",
            vec![
                "MATCH (n {name: 'p7'}) REMOVE n:Person".to_string(),
                del("p7", "c7"),
            ],
            true,
        ),
        (
            "DETACH DELETE a sole employer",
            vec!["MATCH (c {name: 'c8'}) DETACH DELETE c".to_string()],
            false,
        ),
        (
            "DETACH DELETE an employee",
            vec!["MATCH (p {name: 'p9'}) DETACH DELETE p".to_string()],
            true,
        ),
        (
            "re-homed inside a transaction",
            tx(vec![del("p10", "c10"), add("p10", "c11", "WORKS_AT")]),
            true,
        ),
        (
            "dropped inside a transaction",
            tx(vec![
                del("p10", "c10"),
                "MATCH (n {name: 'p0'}) SET n.x = 1".to_string(),
            ]),
            false,
        ),
    ];
    for (name, stmts, ok) in scenarios {
        let mut st = build();
        let mut result = Ok(());
        for q in &stmts {
            result = go(q, &mut st);
            if result.is_err() {
                break;
            }
        }
        match (ok, &result) {
            (true, Ok(())) => assert!(
                st.check_all_cardinality().is_ok(),
                "{name}: a violation slipped through"
            ),
            (false, Err(e)) => assert!(e.contains("E_CARDINALITY"), "{name}: {e}"),
            _ => panic!("{name}: want ok={ok}, got {result:?}"),
        }
    }
}

/// Item 3723: a rolled-back delete leaves the node resolvable by its id — including after the
/// transaction inserted a new node under the same id, which used to leave the restored node
/// unresolvable (and its id free to be taken twice).
#[test]
fn a_rolled_back_delete_keeps_the_node_resolvable_by_id() {
    let mut s = Store::default();
    let x = s.add_node_with_id("x", &["N"], &[]);
    s.add_node_with_id("y", &["N"], &[]);

    s.begin();
    s.delete_node(x);
    assert_eq!(s.node_by_ext("x"), None);
    s.add_node_with_id("x", &["N"], &[]);
    s.rollback();
    assert_eq!(s.node_by_ext("x"), Some(x), "the restored node lost its id");

    s.begin();
    s.delete_node(x);
    s.rollback();
    assert_eq!(s.node_by_ext("x"), Some(x));

    s.delete_node(x);
    assert_eq!(s.node_by_ext("x"), None);
}

/// A document that repeats a node id loads both nodes and the lookup answers the later one.
/// Deleting the EARLIER must leave that answer alone, committed or rolled back: the restore
/// must not take the entry back.
#[test]
fn deleting_the_shadowed_copy_of_a_repeated_id_keeps_the_lookup() {
    let doc = "{\"type\":\"node\",\"id\":\"x\",\"labels\":[\"N\"],\"properties\":{}}\n\
               {\"type\":\"node\",\"id\":\"x\",\"labels\":[\"N\"],\"properties\":{}}\n";
    let mut s = crate::ndjson::from_ndjson(doc).unwrap();
    let ids = s.nodes_with_label("N");
    let (old, new) = (ids[0], ids[1]);
    assert_eq!(s.node_by_ext("x"), Some(new));
    s.begin();
    s.delete_node(old);
    assert_eq!(s.node_by_ext("x"), Some(new));
    s.rollback();
    assert_eq!(s.node_by_ext("x"), Some(new));
    s.delete_node(old);
    assert_eq!(s.node_by_ext("x"), Some(new));
}

fn edge_cells(s: &Store) -> usize {
    s.edge_props.values().map(EdgeMap::len).sum()
}

/// `n` edges `i -> i+1` on a chain, each with `w = i` and `t = "x"`.
fn chain_with_edge_props(n: u32) -> (Store, Vec<u32>) {
    let mut s = Store::default();
    let ids: Vec<u32> = (0..=n).map(|_| s.add_node(&["N"], &[])).collect();
    let eids: Vec<u32> = (0..n)
        .map(|i| {
            let e = s.add_edge(ids[i as usize], ids[i as usize + 1], "R");
            s.set_edge_prop(e, "w", Value::Num(f64::from(i)));
            s.set_edge_prop(e, "t", Value::Str("x".into()));
            e
        })
        .collect();
    (s, eids)
}

fn edge_w(s: &Store, e: u32) -> Option<f64> {
    match s.edge_prop(e, "w") {
        Value::Num(w) => Some(w),
        _ => None,
    }
}

/// Item 3724: a deleted edge's cells stay until enough edges are dead, then one sweep drops them
/// all; a live edge's cells are never touched.
#[test]
fn deleted_edge_cells_are_swept_in_bulk_past_the_threshold() {
    let (mut s, eids) = chain_with_edge_props(5000);
    assert_eq!(edge_cells(&s), 10_000);
    for &e in &eids[..4095] {
        let (u, v) = s.edge_endpoints(e).unwrap();
        s.delete_edge(u, v, e);
    }
    assert_eq!(
        edge_cells(&s),
        10_000,
        "below the threshold nothing is swept"
    );
    let (u, v) = s.edge_endpoints(eids[4095]).unwrap();
    s.delete_edge(u, v, eids[4095]); // the 4096th: max(4096, live 904 / 2) reached
    assert_eq!(
        edge_cells(&s),
        2 * 904,
        "one sweep took every dead edge's cells"
    );
    for &e in &eids[4096..] {
        assert_eq!(edge_w(&s, e), Some(f64::from(e)), "live edge {e}");
    }
    // A node delete counts its incident edges toward the next sweep.
    let mut s2 = chain_with_edge_props(8200).0;
    let doomed: Vec<u32> = (0..4100).map(|i| i * 2).collect(); // each takes 1-2 edges
    s2.delete_nodes(&doomed);
    assert_eq!(edge_cells(&s2), 2 * s2.live_edge_count(), "swept");
}

/// Item 3724: no sweep inside a transaction, so a rollback finds every cell; a commit sweeps.
#[test]
fn a_rolled_back_delete_finds_its_edge_cells_and_a_commit_sweeps_them() {
    let (mut s, eids) = chain_with_edge_props(5000);
    s.begin();
    for &e in &eids[..4500] {
        let (u, v) = s.edge_endpoints(e).unwrap();
        s.delete_edge(u, v, e);
    }
    assert_eq!(edge_cells(&s), 10_000, "never swept inside a transaction");
    s.rollback();
    for &e in &eids {
        assert_eq!(edge_w(&s, e), Some(f64::from(e)));
    }
    s.begin();
    for &e in &eids[..4500] {
        let (u, v) = s.edge_endpoints(e).unwrap();
        s.delete_edge(u, v, e);
    }
    s.commit();
    assert_eq!(edge_cells(&s), 1000, "the commit swept");
}

/// Item 3724: rolling back an `add_edge` deletes the edge; that must not sweep, or the cells of
/// edges the same transaction deleted EARLIER are gone before their restore runs.
#[test]
fn a_rollback_never_sweeps_mid_replay() {
    let (mut s, eids) = chain_with_edge_props(5000);
    s.begin();
    for &e in &eids[..4500] {
        let (u, v) = s.edge_endpoints(e).unwrap();
        s.delete_edge(u, v, e);
    }
    s.add_edge(0, 1, "R"); // its undo replays FIRST, through the delete
    s.rollback();
    for &e in &eids {
        assert_eq!(edge_w(&s, e), Some(f64::from(e)), "edge {e} lost its cells");
    }
    // Nor may that replayed delete list its eid: the records below it would take back the wrong
    // one, leaving a live edge listed for the next sweep.
    s.sweep_dead_edge_cells();
    for &e in &eids {
        assert_eq!(
            edge_w(&s, e),
            Some(f64::from(e)),
            "edge {e} swept while live"
        );
    }
}

/// Item 3724: a rollback revives the edge, so its mark must go — otherwise the next sweep, long
/// after, takes a LIVE edge's cells. Both ways an edge dies: deleted itself, or with a node.
#[test]
fn a_revived_edge_keeps_its_cells_through_a_later_sweep() {
    let (mut s, eids) = chain_with_edge_props(9000);
    s.begin();
    let (u, v) = s.edge_endpoints(eids[8999]).unwrap();
    s.delete_edge(u, v, eids[8999]);
    s.delete_node(v - 2); // takes eids[8997] and eids[8998]
    s.rollback();
    for &e in &eids[..100] {
        let (u, v) = s.edge_endpoints(e).unwrap();
        s.delete_edge(u, v, e);
    }
    s.sweep_dead_edge_cells();
    assert_eq!(edge_cells(&s), 2 * s.live_edge_count(), "the sweep ran");
    for e in [eids[8997], eids[8998], eids[8999]] {
        assert_eq!(edge_w(&s, e), Some(f64::from(e)), "revived edge {e}");
    }
}

/// Item 3724: a statement that reads its own deletes (`UpdateReturn`) drops the cells at the
/// delete, so the deleted edge reads as having no properties; a rollback (whole, or to a
/// savepoint) puts them back in the right order relative to the transaction's other writes.
#[test]
fn an_eager_delete_drops_cells_at_once_and_a_rollback_restores_them_in_order() {
    let (mut s, eids) = chain_with_edge_props(4);
    let (e1, e2) = (eids[1], eids[2]);
    // Whole rollback: a SET before the delete must replay AFTER the cells come back, so the
    // value ends at the original 1.0, not the 9.0 the delete captured.
    s.begin();
    s.set_eager_edge_cells(true);
    s.set_edge_prop(e1, "w", Value::Num(9.0));
    let (u, v) = s.edge_endpoints(e1).unwrap();
    s.delete_edge(u, v, e1);
    s.delete_node(3); // takes e2 and e3 with it
    s.set_eager_edge_cells(false);
    assert_eq!(edge_w(&s, e1), None, "the deleted edge reads no properties");
    assert_eq!(edge_w(&s, e2), None, "nor does one a node delete took");
    assert_eq!(edge_cells(&s), 2, "only e0's cells are left");
    s.rollback();
    assert_eq!(edge_w(&s, e1), Some(1.0));
    for &e in &eids {
        assert!(
            matches!(s.edge_prop(e, "t"), Value::Str(t) if &*t == "x"),
            "edge {e}"
        );
    }
    assert_eq!(edge_cells(&s), 8);
    // To a savepoint: the statement after the mark is undone, the one before it stands.
    s.begin();
    s.set_edge_prop(e2, "w", Value::Num(7.0));
    let mark = s.savepoint();
    s.set_eager_edge_cells(true);
    s.delete_node(3);
    s.set_eager_edge_cells(false);
    assert_eq!(edge_w(&s, e2), None);
    s.rollback_to(mark);
    s.commit();
    assert_eq!(edge_w(&s, e2), Some(7.0));
    assert_eq!(edge_cells(&s), 8);
    // A committed eager delete's captured cells end with its transaction: a later rollback whose
    // records sit at the same log positions must not bring them back onto the dead edge.
    s.begin();
    s.set_eager_edge_cells(true);
    s.set_edge_prop(e1, "w", Value::Num(3.0));
    let (u, v) = s.edge_endpoints(e1).unwrap();
    s.delete_edge(u, v, e1);
    s.set_eager_edge_cells(false);
    s.commit();
    assert_eq!(edge_cells(&s), 6);
    s.begin();
    s.set_edge_prop(eids[0], "w", Value::Num(5.0));
    s.set_edge_prop(eids[0], "w", Value::Num(6.0));
    s.rollback();
    assert_eq!(edge_cells(&s), 6, "a stale capture was replayed");
    assert_eq!(edge_w(&s, eids[0]), Some(0.0));
}

/// Item 3724, through the query path: `DELETE ... RETURN` drops its edge's cells at the delete,
/// and a plain write afterwards is back to leaving them for the sweep.
#[test]
fn only_a_statement_that_reads_its_deletes_drops_cells_eagerly() {
    let (mut s, eids) = chain_with_edge_props(4);
    let run = |s: &mut Store, q: &str| {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(q).unwrap(), s);
        crate::exec::execute(&plan, s).unwrap();
    };
    run(&mut s, "MATCH ()-[e:R {w: 1}]->() DELETE e RETURN e.w");
    assert_eq!(edge_cells(&s), 6, "the RETURN statement dropped e1's cells");
    assert_eq!(edge_w(&s, eids[1]), None);
    run(&mut s, "MATCH ()-[e:R {w: 2}]->() DELETE e");
    assert_eq!(
        edge_cells(&s),
        6,
        "a plain DELETE leaves them for the sweep"
    );
}

/// Item 3725: a rolled-back delete of a node with a SELF-LOOP restores the loop in both of the
/// node's lists. The mirror removal used to strip the loop's in-entry before the in-list was
/// captured, so the restored node came back with in-degree one short.
#[test]
fn a_rolled_back_delete_restores_a_self_loop_in_both_lists() {
    let mut s = Store::default();
    let a = s.add_node(&["N"], &[]);
    let b = s.add_node(&["N"], &[]);
    let lp = s.add_edge(a, a, "R");
    let ab = s.add_edge(a, b, "R");
    let ba = s.add_edge(b, a, "R");
    s.begin();
    s.delete_node(a);
    s.rollback();
    let ins: Vec<u32> = s.inc(a).iter().map(|x| x.eid).collect();
    let outs: Vec<u32> = s.out(a).iter().map(|x| x.eid).collect();
    assert!(ins.contains(&lp) && ins.contains(&ba), "in-list {ins:?}");
    assert!(
        outs.contains(&lp) && outs.contains(&ab),
        "out-list {outs:?}"
    );
    assert_eq!((ins.len(), outs.len()), (2, 2));
    assert_eq!(s.live_edge_count(), 3);
}

/// Item 3725 (owner ruling Q11): an insert takes the LOWEST freed slot, so a churning store stays
/// at its live size, and nothing of the slot's previous occupant survives — properties, labels,
/// the external-id lookup, a property-index entry.
#[test]
fn an_insert_reuses_the_lowest_freed_slot_and_keeps_nothing_of_its_occupant() {
    let mut s = Store::default();
    s.create_index("k");
    let ids: Vec<u32> = (0..4)
        .map(|i| s.add_node_with_id(&format!("n{i}"), &["A"], &[("k", Value::Num(f64::from(i)))]))
        .collect();
    s.delete_node(ids[2]);
    s.delete_node(ids[1]);
    let x = s.add_node_with_id("x", &["B"], &[("j", Value::Num(9.0))]);
    let y = s.add_node_with_id("y", &["A"], &[]);
    assert_eq!((x, y), (ids[1], ids[2]), "lowest freed slot first");
    assert_eq!(s.node_count(), 4, "no new slot");
    let z = s.add_node_with_id("z", &[], &[]);
    assert_eq!(z, 4, "free list empty: append");
    // Nothing of the old occupant.
    assert!(s.prop(x, "k").is_null());
    assert_eq!(s.labels_of(x), vec!["B".to_string()]);
    assert_eq!(s.node_by_ext("n1"), None);
    assert_eq!(s.node_by_ext("x"), Some(x));
    assert!(
        !s.ext_to_node.contains_key("n1"),
        "the stale lookup entry is dropped at reuse"
    );
    assert_eq!(
        s.index_lookup("k", &Value::Num(1.0)).map_or(0, |v| v.len()),
        0
    );
    // Label buckets stay sorted, so membership by binary search holds.
    let a = s.nodes_with_label("A").to_vec();
    assert!(a.windows(2).all(|w| w[0] < w[1]), "{a:?}");
    assert!(s.is_labeled(y, "A") && !s.is_labeled(x, "A"));
}

/// Item 3725: a slot deleted inside a transaction is not reused until COMMIT — a rollback restores
/// the node IN PLACE — and rolling back an insert that reused a slot hands the slot back clean.
#[test]
fn freed_slots_are_released_at_commit_and_a_rolled_back_reuse_returns_its_slot() {
    let mut s = Store::default();
    let a = s.add_node_with_id("a", &["N"], &[("k", Value::Num(1.0))]);
    let b = s.add_node_with_id("b", &["N"], &[]);
    s.begin();
    s.delete_node(a);
    let c = s.add_node_with_id("c", &["N"], &[]);
    assert_eq!(c, 2, "a's slot is not reusable before the commit");
    s.rollback();
    assert_eq!(s.node_by_ext("a"), Some(a), "restored in place");
    assert!(matches!(s.prop(a, "k"), Value::Num(k) if k == 1.0));
    assert_eq!(s.node_count(), 2);
    // The rollback took the slot back off the pending list: a later commit must not free it.
    s.begin();
    s.set_prop(b, "t", Value::Num(1.0));
    s.commit();
    let f = s.add_node_with_id("f", &[], &[]);
    assert_eq!(f, 2, "a's restored slot was handed out while a is live");
    s.delete_node(f);

    s.begin();
    s.delete_node(a);
    s.commit();
    s.begin();
    let d = s.add_node_with_id("d", &["M"], &[("q", Value::Num(2.0))]);
    assert_eq!(d, a, "released at commit, reused now");
    s.rollback();
    assert_eq!(s.node_by_ext("d"), None);
    assert!(s.prop(a, "q").is_null() && s.labels_of(a).is_empty());
    assert!(s.nodes_with_label("M").is_empty());
    assert_eq!(s.live_node_count(), 1);
    let e = s.add_node_with_id("e", &[], &[]);
    assert_eq!(e, a, "the rolled-back reuse handed the slot back");
    assert_eq!(s.all_nodes(), vec![a, b]);
}

/// Item 3725: a reused slot is LOW but its node is NEW, and a node a rollback restores counts as
/// re-inserted (the TS engine re-adds it at the end). Insertion order is what the algorithms
/// rank by — here, a connected component's representative is its first-INSERTED member.
#[test]
fn insertion_order_ranks_a_reused_slot_last_and_drives_component_ids() {
    let mut s = Store::default();
    let v: Vec<u32> = (0..3)
        .map(|i| s.add_node_with_id(&format!("v{i}"), &[], &[]))
        .collect();
    assert_eq!(s.live_in_insertion_order(), v, "no reuse: slot order");
    s.delete_node(v[0]);
    let w = s.add_node_with_id("w", &[], &[]);
    assert_eq!(w, v[0]);
    assert_eq!(s.live_in_insertion_order(), vec![v[1], v[2], w]);
    s.add_edge(w, v[2], "R");
    let comps = crate::algo::weakly_connected_components(&s, None);
    let rep = |n: u32| comps.iter().find(|&&(x, _)| x == n).unwrap().1;
    assert_eq!(
        rep(w),
        v[2],
        "v2 was inserted before w, though w's slot is lower"
    );
    assert_eq!(
        comps.iter().map(|&(n, _)| n).collect::<Vec<_>>(),
        vec![v[1], v[2], w]
    );
    // A rolled-back delete re-inserts at the end.
    s.begin();
    s.delete_node(v[1]);
    s.rollback();
    assert_eq!(s.live_in_insertion_order(), vec![v[2], w, v[1]]);
    // A rolled-back APPEND pops its sequence with its slot, so the next append lines up.
    s.begin();
    s.add_node_with_id("gone", &[], &[]);
    s.rollback();
    let late = s.add_node_with_id("late", &[], &[]);
    assert_eq!(s.live_in_insertion_order(), vec![v[2], w, v[1], late]);
    // A strongly connected component's representative is its first-INSERTED member too.
    s.add_edge(v[2], w, "R");
    let scc = crate::algo::strongly_connected_components(&s, None);
    let rep = |n: u32| scc.iter().find(|&&(x, _)| x == n).unwrap().1;
    assert_eq!((rep(w), rep(v[2])), (v[2], v[2]));
}

/// Item 3725: an id written into a REUSED slot is still seen by the mint, which scans only
/// appended ids.
#[test]
fn an_id_written_into_a_reused_slot_moves_the_mint_past_it() {
    let mut s = Store::default();
    let a = s.add_node(&[], &[]);
    s.add_node(&[], &[]);
    s.delete_node(a);
    let r = s.add_node_with_id("41", &[], &[]);
    assert_eq!(r, a);
    let m = s.add_node(&[], &[]);
    assert_eq!(s.node_ext_id(m).as_deref(), Some("42"));
}

/// Item 3725: weighted closeness sums a source's distances in INSERTION order (the TS engine's), which a reused slot
/// makes differ from slot order — and with these weights the order changes the f64 sum: `1e16 + 1 + 1` rounds each
/// `1` away (`1e16`), `1 + 1 + 1e16` keeps them (`1e16 + 2`).
#[test]
fn weighted_closeness_sums_in_insertion_order_after_reuse() {
    let mut s = Store::default();
    let src = s.add_node_with_id("s", &[], &[]);
    let x1 = s.add_node_with_id("x1", &[], &[]);
    let x2 = s.add_node_with_id("x2", &[], &[]);
    let a = s.add_node_with_id("a", &[], &[]);
    s.delete_node(x1);
    s.delete_node(x2);
    let b = s.add_node_with_id("b", &[], &[]);
    let c = s.add_node_with_id("c", &[], &[]);
    assert_eq!(
        (b, c),
        (x1, x2),
        "slot order s, b, c, a; insertion order s, a, b, c"
    );
    for (to, w) in [(a, 1e16), (b, 1.0), (c, 1.0)] {
        let e = s.add_edge(src, to, "R");
        s.set_edge_prop(e, "w", Value::Num(w));
    }
    let got = crate::algo::closeness(&s, None, Some("w"), 1);
    let cs = got.iter().find(|&&(v, _)| v == src).unwrap().1;
    assert_eq!(cs, 1.0 / 1e16, "summed in slot order: {cs:e}");
}

/// Item 3749: a rollback puts `version` back, and the next write must not hand out a number the rolled-back
/// transaction already used — a host that cached a result at that number would serve it for different data.
#[test]
fn a_write_after_a_rollback_never_reuses_a_version() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("k", n(1.0))]);
    let e = st.add_edge(a, a, "E");
    let v0 = st.version();

    // One arm per site that advances the counter.
    type Write = fn(&mut Store, u32, u32);
    let writes: [(&str, Write); 6] = [
        ("set_prop", |s, a, _| s.set_prop(a, "k", n(2.0))),
        ("set_props", |s, a, _| s.set_props("k", vec![(a, n(3.0))])),
        ("remove_props", |s, a, _| s.remove_props("k", vec![a])),
        ("set_edge_props", |s, _, e| {
            s.set_edge_props("w", vec![(e, n(1.0))]);
        }),
        ("remove_edge_props", |s, _, e| {
            s.remove_edge_props("w", vec![e]);
        }),
        ("a bulk load", |s, _, _| {
            s.begin_bulk();
            s.end_bulk();
        }),
    ];
    for (name, write) in writes {
        let before = st.version();
        st.begin();
        st.set_prop(a, "k", n(9.0));
        let inside = st.version();
        st.rollback();
        assert_eq!(st.version(), before, "a rollback restores version");
        write(&mut st, a, e);
        assert!(
            st.version() > inside,
            "{name}: version {} was already used inside the rolled-back transaction ({inside})",
            st.version()
        );
    }
    assert!(st.version() > v0);
}

/// Item 3751: undoing an edge insert gives its slot back, so a rolled-back insert costs no memory for good.
#[test]
fn undoing_an_edge_insert_returns_its_slot() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[]);
    let b = st.add_node(&["P"], &[]);
    let keep = st.add_edge_with_id("keep", a, b, "E");
    st.set_edge_prop(keep, "w", n(1.0));
    assert_eq!(st.edge_by_ext("keep"), Some(keep)); // builds the reverse id map, which must follow
    let slots = st.next_eid;

    for round in 0..3 {
        st.begin();
        let x = st.add_edge_with_id("x", a, b, "E");
        st.set_edge_extra_labels(x, &["SECOND"]);
        st.set_edge_prop(x, "w", n(2.0));
        let mark = st.savepoint();
        let y = st.add_edge_with_id("y", b, a, "F");
        st.delete_edge(b, a, y);
        st.rollback_to(mark);
        assert_eq!(st.next_eid, slots + 1, "a savepoint returns only its own");
        assert_eq!(st.edge_by_ext("x"), Some(x));
        st.rollback();
        assert_eq!(st.next_eid, slots, "round {round}");
    }
    assert_eq!(st.edge_by_ext("x"), None);
    assert_eq!(st.edge_by_ext("keep"), Some(keep));

    // Undoing an edge that repeated an earlier edge's id leaves the id with the earlier one.
    st.begin();
    st.add_edge_with_id("keep", b, a, "E");
    st.rollback();
    assert_eq!(st.edge_by_ext("keep"), Some(keep));

    // The slot's next owner starts clean: no label, property or id of the edge that was undone.
    let z = st.add_edge_with_id("z", b, a, "G");
    assert_eq!(z, slots);
    assert_eq!(st.edge_by_ext("z"), Some(z));
    assert_eq!(st.edge_by_ext("x"), None);
    assert_eq!(st.edge_endpoints(z), Some((b, a)));
    assert!(st.edge_prop(z, "w").is_null(), "a stale property cell");
    for gone in ["E", "SECOND"] {
        let id = st.etype_ids[gone];
        assert!(!st.edge_has_label(z, id), "a stale label {gone}");
    }
}

/// Item 3751's oracle: a store that ran transactions and rolled them back must equal one that never saw them, now and
/// after more writes land in the reused slots.
#[test]
fn random_rolled_back_edge_work_leaves_no_trace() {
    fn dump(st: &Store) -> Vec<String> {
        let mut v: Vec<String> = crate::ndjson::to_ndjson(st)
            .lines()
            .map(String::from)
            .collect();
        v.sort_unstable();
        v
    }
    let (mut rolled_back_edges, mut reused) = (0usize, 0usize);
    for seed in 0..300u64 {
        let mut rng = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut next = move |m: u64| {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            (rng >> 11) % m
        };
        let mut real = Builder::default().build();
        for i in 0..5 {
            real.add_node_with_id(&format!("n{i}"), &["P"], &[]);
        }
        if seed % 3 == 0 {
            real.create_edge_type_index();
        }
        if seed % 4 == 0 {
            real.create_interval_index("lo", "hi");
        }
        let mut plain = real.clone();
        let mut serial = 0u32;
        // Ops are recorded as data so that the committed ones replay on both stores.
        type Op = (u64, u32, u32, u64, u32);
        let apply = |st: &mut Store, &(kind, a, b, x, serial): &Op| {
            let live = st.all_edges();
            let pick = |st: &Store| {
                let mut ids: Vec<String> = live
                    .iter()
                    .map(|&e| st.edge_ext_id_ref(e).unwrap_or_default().to_string())
                    .collect();
                ids.sort_unstable();
                (!ids.is_empty()).then(|| ids[x as usize % ids.len()].clone())
            };
            match kind {
                0..=3 => {
                    let t = ["E", "F"][x as usize % 2];
                    let e = st.add_edge_with_id(&format!("x{serial}"), a, b, t);
                    if x % 3 == 0 {
                        st.set_edge_prop(e, "lo", n(x as f64));
                        st.set_edge_prop(e, "hi", n(x as f64 + 2.0));
                    }
                    if x % 5 == 0 {
                        st.set_edge_extra_labels(e, &["SECOND"]);
                    }
                }
                4 | 5 => {
                    if let Some(e) = pick(st).and_then(|id| st.edge_by_ext(&id)) {
                        let (u, v) = st.edge_endpoints(e).expect("live");
                        st.delete_edge(u, v, e);
                    }
                }
                _ => {
                    if let Some(e) = pick(st).and_then(|id| st.edge_by_ext(&id)) {
                        st.set_edge_prop(e, "w", n(x as f64));
                    }
                }
            }
        };
        for _ in 0..12 {
            let mut ops = |k: u64| -> Vec<Op> {
                (0..=next(k))
                    .map(|_| {
                        serial += 1;
                        (next(8), next(5) as u32, next(5) as u32, next(30), serial)
                    })
                    .collect()
            };
            let (undone, kept) = (ops(8), ops(3));
            let slots = real.next_eid;
            real.begin();
            undone.iter().for_each(|op| apply(&mut real, op));
            let peak = real.next_eid;
            real.rollback();
            assert_eq!(real.next_eid, slots, "seed {seed}: slots returned");
            assert_eq!(dump(&real), dump(&plain), "seed {seed}: after the rollback");
            for op in &kept {
                apply(&mut real, op);
                apply(&mut plain, op);
            }
            rolled_back_edges += (peak - slots) as usize;
            reused += (real.next_eid.min(peak) - slots) as usize;
            assert_eq!(dump(&real), dump(&plain), "seed {seed}: after more writes");
        }
    }
    assert!(
        rolled_back_edges > 5_000 && reused > 1_000,
        "the fixture must exercise reuse: {rolled_back_edges} rolled back, {reused} reused"
    );
}

/// Item 3751: the mint must look again at a slot a rollback gave back. Its next owner can carry a supplied `e<n>` id,
/// and minting past it unread would give two edges one id.
#[test]
fn a_minted_edge_id_avoids_one_supplied_into_a_returned_slot() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[]);
    st.add_edge(a, a, "E");
    st.begin();
    for _ in 0..3 {
        st.add_edge(a, a, "E");
    }
    st.rollback();
    for i in 0..8 {
        st.add_edge_with_id(&format!("e{}", i + 3), a, a, "E");
        st.add_edge(a, a, "E");
    }
    let ids: Vec<String> = st
        .all_edges()
        .iter()
        .map(|&e| st.edge_ext_id_ref(e).unwrap_or_default().to_string())
        .collect();
    for i in 1..ids.len() {
        let minted = i % 2 == 0;
        assert!(
            !minted || !ids[..i].contains(&ids[i]),
            "edge {i} was minted the id of an earlier edge: {ids:?}"
        );
    }
}

/// Item 3752: the change list is cut at its own length, not the undo log's. A write that changes nothing is undone but
/// not reported, so the two lengths differ; the undone statement's changes stayed behind, and one naming a popped
/// node slot aborted the commit's constraint checks.
#[test]
fn undoing_a_statement_after_an_unchanged_write_drops_its_changes() {
    let mut st = Builder::default().build();
    let a = st.add_node(&["P"], &[("k", n(1.0))]);
    st.begin();
    for _ in 0..3 {
        st.set_prop(a, "k", n(1.0));
    }
    let mark = st.savepoint();
    st.add_node(&["P"], &[]);
    st.set_prop(a, "k", n(2.0));
    st.rollback_to(mark);
    st.run_deferred_checks().expect("nothing is constrained");
    st.commit();
    assert!(
        st.last_commit_changes().is_empty(),
        "{:?}",
        st.last_commit_changes()
    );
}

/// Item 3754: every token a write takes data away from, or gives it to, moves its epoch. A label change moved none and a
/// delete only the element's own label or type, so a live query declaring the others kept its old rows.
#[test]
fn labels_and_deletes_move_the_epoch_of_every_token_they_touch() {
    let tokens = ["P", "V", "k", "R", "S", "w", "other"];
    let build = || {
        let mut st = Builder::default().build();
        let a = st.add_node(&["P"], &[("k", n(1.0))]);
        let b = st.add_node(&["P"], &[]);
        st.add_node(&["P"], &[("other", n(1.0))]);
        let e = st.add_edge(a, b, "R");
        st.set_edge_extra_labels(e, &["S"]);
        st.set_edge_prop(e, "w", n(1.0));
        (st, a, b, e)
    };
    type Write = fn(&mut Store, u32, u32, u32);
    let cases: [(Write, &[&str]); 6] = [
        (|st, a, _, _| st.add_label(a, "V"), &["V"]),
        (|st, a, _, _| st.remove_label(a, "P"), &["P"]),
        (|st, a, _, _| st.delete_node(a), &["P", "k", "R", "S", "w"]),
        (|st, _, b, _| st.delete_node(b), &["P", "R", "S", "w"]),
        (|st, a, b, e| st.delete_edge(a, b, e), &["R", "S", "w"]),
        (
            |st, a, b, _| {
                let e = st.add_edge(a, b, "R");
                st.set_edge_extra_labels(e, &["S"]);
            },
            &["R", "S"],
        ),
    ];
    for (i, (write, want)) in cases.iter().enumerate() {
        let (mut st, a, b, e) = build();
        let before = tokens.map(|t| st.epoch(t));
        let moved = |st: &Store| -> Vec<&str> {
            (0..tokens.len())
                .filter(|&t| st.epoch(tokens[t]) > before[t])
                .map(|t| tokens[t])
                .collect()
        };
        st.begin();
        write(&mut st, a, b, e);
        assert_eq!(moved(&st), *want, "case {i}");
        st.rollback();
        assert!(moved(&st).is_empty(), "case {i}: a rollback restores them");
        write(&mut st, a, b, e);
        assert_eq!(moved(&st), *want, "case {i}, outside a transaction");
    }
}

/// Reads that pass few edges do not rebuild the overlay after a write, and ones that pass many do, together (item 3775).
#[test]
fn only_reads_that_pass_many_edges_bring_the_overlay_back() {
    let mut b = Builder::default();
    for i in 0..200 {
        b.node(&["N"], &[("k", Value::Num(f64::from(i)))]);
    }
    for i in 0..200u32 {
        b.edge(i, (i + 1) % 200, "R");
        b.edge(i, 0, "S");
    }
    let mut st = b.build();
    st.create_index("k");
    let read = |st: &mut Store, text: &str| {
        let plan = crate::gql::parse(text).unwrap();
        let crate::exec::Executed::Read(plan) = crate::exec::run_query(plan, st).unwrap() else {
            panic!("{text} writes");
        };
        crate::exec::try_run(&plan, st).unwrap().rows.len()
    };
    let reads_until_fresh = |st: &mut Store, text: &str| {
        (1..=100).find(|_| {
            read(st, text);
            st.csr_fresh
        })
    };
    st.add_edge(0, 1, "R");
    assert_eq!(
        reads_until_fresh(&mut st, "MATCH (a:N) WHERE a.k = 5 RETURN a.k AS k"),
        None
    );
    // Two of the 401 edges each time.
    assert_eq!(
        reads_until_fresh(
            &mut st,
            "MATCH (a:N)-[:R]->(b) WHERE a.k = 5 RETURN b.k AS k"
        ),
        None
    );
    // The hub, with half of them.
    st.add_edge(0, 1, "R");
    assert_eq!(
        reads_until_fresh(
            &mut st,
            "MATCH (a:N)<-[:R]-(b) WHERE a.k = 0 RETURN b.k AS k"
        ),
        Some(8)
    );
    st.add_edge(0, 1, "R");
    assert_eq!(
        reads_until_fresh(&mut st, "MATCH (a:N)-[:R]->(b) RETURN b.k AS k"),
        Some(4)
    );
}
