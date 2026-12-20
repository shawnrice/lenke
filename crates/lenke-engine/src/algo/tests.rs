use super::*;
use crate::store::Builder;

/// A directed triangle a→b→c→a (ids 0,1,2) plus an isolated node d (id 3).
fn triangle_plus_isolated() -> Store {
    let mut b = Builder::default();
    let a = b.node(&["N"], &[]);
    let bb = b.node(&["N"], &[]);
    let c = b.node(&["N"], &[]);
    let _d = b.node(&["N"], &[]);
    b.edge(a, bb, "R");
    b.edge(bb, c, "R");
    b.edge(c, a, "R");
    b.build()
}

#[test]
fn degree_out_in_both() {
    let st = triangle_plus_isolated();
    // Each triangle node: 1 out, 1 in, 2 both; the isolated node: 0.
    assert_eq!(
        degree(&st, Dir::Out, None, 1),
        vec![(0, 1.0), (1, 1.0), (2, 1.0), (3, 0.0)]
    );
    assert_eq!(
        degree(&st, Dir::In, None, 1),
        vec![(0, 1.0), (1, 1.0), (2, 1.0), (3, 0.0)]
    );
    assert_eq!(
        degree(&st, Dir::Both, None, 1),
        vec![(0, 2.0), (1, 2.0), (2, 2.0), (3, 0.0)]
    );
    // An unknown edge type → all zero.
    assert_eq!(
        degree(&st, Dir::Out, Some("NOPE"), 1),
        vec![(0, 0.0), (1, 0.0), (2, 0.0), (3, 0.0)]
    );
}

#[test]
fn closeness_reciprocal_of_summed_distances() {
    let st = triangle_plus_isolated();
    // Directed OUT on a→b→c→a: each triangle node reaches the other two at hop
    // distances 1 and 2, so Σ = 3 and closeness = 1/3. The isolated node reaches
    // nothing → sum 0 → closeness 0.
    assert_eq!(
        closeness(&st, None, None, 1),
        vec![(0, 1.0 / 3.0), (1, 1.0 / 3.0), (2, 1.0 / 3.0), (3, 0.0)]
    );
    // A named-but-unknown edge type reaches only each source → every closeness 0.
    assert_eq!(
        closeness(&st, Some("NOPE"), None, 1),
        vec![(0, 0.0), (1, 0.0), (2, 0.0), (3, 0.0)]
    );
}

#[test]
fn scc_partitions_cycles_and_singletons() {
    let st = triangle_plus_isolated();
    // The directed triangle {0,1,2} is one SCC (rep = min member 0); the isolated
    // node {3} is its own singleton (rep 3).
    assert_eq!(
        strongly_connected_components(&st, None),
        vec![(0, 0), (1, 0), (2, 0), (3, 3)]
    );
    // A DAG (drop the closing c→a edge) has no non-trivial cycle → all singletons.
    let mut b = Builder::default();
    let a = b.node(&["N"], &[]);
    let bb = b.node(&["N"], &[]);
    let c = b.node(&["N"], &[]);
    b.edge(a, bb, "R");
    b.edge(bb, c, "R");
    let dag = b.build();
    assert_eq!(
        strongly_connected_components(&dag, None),
        vec![(0, 0), (1, 1), (2, 2)]
    );
    // A named-but-unknown edge type → every vertex is its own singleton.
    assert_eq!(
        strongly_connected_components(&st, Some("NOPE")),
        vec![(0, 0), (1, 1), (2, 2), (3, 3)]
    );
}

#[test]
fn on_cycle_flags_cycle_members_and_self_loops() {
    let st = triangle_plus_isolated();
    // Triangle members are on a cycle (1.0); the isolated node is not (0.0).
    assert_eq!(
        on_cycle(&st, None),
        vec![(0, 1.0), (1, 1.0), (2, 1.0), (3, 0.0)]
    );
    // A lone self-loop is a 1-cycle: node 1 loops on itself, node 0 does not.
    let mut b = Builder::default();
    let _a = b.node(&["N"], &[]);
    let bb = b.node(&["N"], &[]);
    b.edge(bb, bb, "R");
    let loops = b.build();
    assert_eq!(on_cycle(&loops, None), vec![(0, 0.0), (1, 1.0)]);
    // A named-but-unknown edge type → nothing is on a cycle.
    assert_eq!(
        on_cycle(&st, Some("NOPE")),
        vec![(0, 0.0), (1, 0.0), (2, 0.0), (3, 0.0)]
    );
}

#[test]
fn betweenness_directed_triangle_and_diamond() {
    // Directed triangle 0→1→2→0: each vertex is the sole intermediary of exactly
    // one 2-hop shortest path, so every betweenness is 1.0; the isolated node 0.
    let st = triangle_plus_isolated();
    assert_eq!(
        betweenness(&st, None, None, None, 1),
        vec![(0, 1.0), (1, 1.0), (2, 1.0), (3, 0.0)]
    );
    // Diamond 0→1, 0→2, 1→3, 2→3: from 0 there are TWO shortest paths to 3, so
    // each middle vertex carries HALF the dependency — exercises sigma division.
    let mut b = Builder::default();
    let a = b.node(&["N"], &[]);
    let l = b.node(&["N"], &[]);
    let r = b.node(&["N"], &[]);
    let d = b.node(&["N"], &[]);
    b.edge(a, l, "R");
    b.edge(a, r, "R");
    b.edge(l, d, "R");
    b.edge(r, d, "R");
    let diamond = b.build();
    assert_eq!(
        betweenness(&diamond, None, None, None, 1),
        vec![(0, 0.0), (1, 0.5), (2, 0.5), (3, 0.0)]
    );
    // A named-but-unknown edge type → no paths → every vertex 0.0.
    assert_eq!(
        betweenness(&st, Some("NOPE"), None, None, 1),
        vec![(0, 0.0), (1, 0.0), (2, 0.0), (3, 0.0)]
    );
}

#[test]
fn personalized_pagerank_restarts_at_the_seed() {
    let st = triangle_plus_isolated();
    let ppr = |seeds: &[&str]| {
        let owned: Vec<String> = seeds.iter().map(|s| (*s).to_string()).collect();
        personalized_pagerank(
            &st,
            None,
            &owned,
            DEFAULT_DAMPING,
            DEFAULT_PAGERANK_ITERATIONS,
            1,
        )
    };
    // Seeding node 0 concentrates mass at 0, tapering around the directed cycle;
    // the unreachable isolated node gets none. (Exact values pin the f64 result.)
    let seed0 = ppr(&["0"]);
    assert_eq!(
        seed0,
        vec![
            (0, 0.375_920_077_192_677_5),
            (1, 0.319_532_065_613_775_9),
            (2, 0.304_547_857_193_546_66),
            (3, 0.0),
        ]
    );
    // Deterministic.
    assert_eq!(ppr(&["0"]), seed0);
    // Mass is conserved (a proper distribution over the reachable component).
    let mass: f64 = seed0.iter().map(|&(_, x)| x).sum();
    assert!((mass - 1.0).abs() < 1e-12, "mass {mass} should be ~1");
    // The seed is the strict maximum.
    assert!(seed0[0].1 > seed0[1].1 && seed0[0].1 > seed0[2].1);
    // Seeding node 1 is the rotational image (triangle symmetry).
    let seed1 = ppr(&["1"]);
    assert_eq!(seed1[1].1, seed0[0].1);
    assert_eq!(seed1[2].1, seed0[1].1);
    // With no resolvable seed it degenerates to global PageRank — so an unknown
    // id equals the empty-seed run, and there the isolated node gets teleport mass.
    let none = ppr(&[]);
    assert_eq!(ppr(&["999"]), none);
    assert!(none[3].1 > 0.0);
}

#[test]
fn neighbor_aggregate_gcn_normalization() {
    // 0→1, 0→2 (unweighted); features 1=[2], 2=[4]. Degrees under the OUT filter:
    // deg[0]=2 (two contributors), deg[1]=deg[2]=1 (no out-neighbours, floored to
    // 1). Each contributor's GCN factor is 1/sqrt(deg_0·deg_nbr) = 1/sqrt(2), so
    // the GCN sum at 0 is 2/sqrt(2) + 4/sqrt(2) — folded in that order (the exact
    // f64 the TS engine produces, NOT a re-derived 3·sqrt(2), which rounds one ULP
    // off in the last place).
    let mut b = Builder::default();
    let f = |x: f64| Value::List(vec![Value::Num(x)]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[("h", f(2.0))]);
    b.node(&["N"], &[("h", f(4.0))]);
    let mut st = b.build();
    st.add_edge(0, 1, "R");
    st.add_edge(0, 2, "R");

    let cfg = |op: &str, gcn: bool| {
        let mut c = vec![
            ("feature".to_string(), Value::Str("h".into())),
            ("op".to_string(), Value::Str(op.into())),
            ("direction".to_string(), Value::Str("out".into())),
        ];
        if gcn {
            c.push(("norm".to_string(), Value::Str("gcn".into())));
        }
        c
    };
    let node0 =
        |op: &str, gcn: bool| format!("{:?}", neighbor_aggregate(&st, &cfg(op, gcn)).unwrap()[0].1);
    // GCN sum: 2·(1/√2) + 4·(1/√2), in fold order.
    assert_eq!(node0("sum", true), "List([Num(4.242640687119285)])");
    // Un-normalized sum is just 2 + 4 = 6.
    assert_eq!(node0("sum", false), "List([Num(6.0)])");
    // A GCN norm is meaningless for max/min → Err; a bad norm value → Err.
    assert!(neighbor_aggregate(&st, &cfg("max", true)).is_err());
    assert!(neighbor_aggregate(
        &st,
        &[
            ("feature".into(), Value::Str("h".into())),
            ("norm".into(), Value::Str("l2".into())),
        ]
    )
    .is_err());
}

#[test]
fn neighbor_aggregate_weighted_scales_by_edge_weight() {
    // 0→1 (w=1, feature [2]), 0→2 (w=3, feature [4]). Weighted sum at 0 is
    // 1·2 + 3·4 = 14; weighted mean divides by the WEIGHT sum: 14/(1+3) = 3.5 —
    // where the unweighted mean is (2+4)/2 = 3.
    let mut b = Builder::default();
    let f = |x: f64| Value::List(vec![Value::Num(x)]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[("h", f(2.0))]);
    b.node(&["N"], &[("h", f(4.0))]);
    let mut st = b.build();
    let e0 = st.add_edge(0, 1, "R");
    st.set_edge_prop(e0, "w", Value::Num(1.0));
    let e1 = st.add_edge(0, 2, "R");
    st.set_edge_prop(e1, "w", Value::Num(3.0));

    let cfg = |op: &str, weighted: bool| {
        let mut c = vec![
            ("feature".to_string(), Value::Str("h".into())),
            ("op".to_string(), Value::Str(op.into())),
            ("direction".to_string(), Value::Str("out".into())),
        ];
        if weighted {
            c.push(("weightProperty".to_string(), Value::Str("w".into())));
        }
        c
    };
    let node0 = |op: &str, weighted: bool| {
        format!(
            "{:?}",
            neighbor_aggregate(&st, &cfg(op, weighted)).unwrap()[0].1
        )
    };
    assert_eq!(node0("sum", true), "List([Num(14.0)])");
    assert_eq!(node0("mean", true), "List([Num(3.5)])");
    assert_eq!(node0("mean", false), "List([Num(3.0)])");
    // A weight is meaningless for the scale-independent max/min → Err.
    assert!(neighbor_aggregate(&st, &cfg("max", true)).is_err());
    assert!(neighbor_aggregate(&st, &cfg("min", true)).is_err());
}

#[test]
fn neighbor_aggregate_folds_feature_vectors() {
    // a(0)=[1,2], b(1)=[3,4], c(2)=[5,6]; edges a→b, a→c. OUT-aggregation at a
    // folds b and c; b and c have no out-neighbour → the zero vector.
    let mut b = Builder::default();
    let vec = |xs: &[f64]| Value::List(xs.iter().map(|&x| Value::Num(x)).collect());
    let a = b.node(&["N"], &[("h", vec(&[1.0, 2.0]))]);
    let bb = b.node(&["N"], &[("h", vec(&[3.0, 4.0]))]);
    let c = b.node(&["N"], &[("h", vec(&[5.0, 6.0]))]);
    b.edge(a, bb, "R");
    b.edge(a, c, "R");
    let st = b.build();

    let run = |op: &str, extra: &[(&str, Value)]| {
        let mut cfg: Vec<(String, Value)> = vec![
            ("feature".into(), Value::Str("h".into())),
            ("op".into(), Value::Str(op.into())),
            ("direction".into(), Value::Str("out".into())),
        ];
        cfg.extend(extra.iter().map(|(k, v)| ((*k).to_string(), v.clone())));
        neighbor_aggregate(&st, &cfg).unwrap()
    };
    let node0 = |op: &str, extra: &[(&str, Value)]| match &run(op, extra)[0].1 {
        Value::List(xs) => xs
            .iter()
            .map(|v| match v {
                Value::Num(n) => *n,
                _ => panic!("non-numeric"),
            })
            .collect::<Vec<f64>>(),
        _ => panic!("not a list"),
    };
    assert_eq!(node0("sum", &[]), vec![8.0, 10.0]); // 3+5, 4+6
    assert_eq!(node0("mean", &[]), vec![4.0, 5.0]); // /2 contributors
    assert_eq!(node0("max", &[]), vec![5.0, 6.0]);
    assert_eq!(node0("min", &[]), vec![3.0, 4.0]);
    // includeSelf folds a's own [1,2] into the sum → [9,12].
    assert_eq!(
        node0("sum", &[("includeSelf", Value::Bool(true))]),
        vec![9.0, 12.0]
    );
    // b(1) has no out-neighbour → the zero vector (mean does not divide by 0).
    assert_eq!(
        format!("{:?}", run("mean", &[])[1].1),
        "List([Num(0.0), Num(0.0)])"
    );
    // Config errors surface as Err.
    assert!(neighbor_aggregate(&st, &[]).is_err()); // missing feature
    assert!(neighbor_aggregate(
        &st,
        &[
            ("feature".into(), Value::Str("h".into())),
            ("op".into(), Value::Str("median".into())),
        ]
    )
    .is_err()); // bad op
}

#[test]
fn peer_pressure_adopts_max_energy_cluster() {
    // Sink: 1→0, 2→0, 3→0. Node 0 sees equal vote energy from clusters 1, 2, 3
    // (each source has out-degree 1 → vote 1.0), so the tie goes to the smallest
    // external id, "1"; the sources have no in-edge and keep their own cluster.
    let mut b = Builder::default();
    let a = b.node(&["N"], &[]);
    let x = b.node(&["N"], &[]);
    let y = b.node(&["N"], &[]);
    let z = b.node(&["N"], &[]);
    b.edge(x, a, "R");
    b.edge(y, a, "R");
    b.edge(z, a, "R");
    let sink = b.build();
    assert_eq!(
        peer_pressure(&sink, None, DEFAULT_PEER_PRESSURE_ITERATIONS, 1),
        vec![(0, 1), (1, 1), (2, 2), (3, 3)]
    );
    // A named-but-unknown edge type → every vertex its own cluster.
    assert_eq!(
        peer_pressure(&sink, Some("NOPE"), DEFAULT_PEER_PRESSURE_ITERATIONS, 1),
        vec![(0, 0), (1, 1), (2, 2), (3, 3)]
    );
}

#[test]
fn closeness_weighted_uses_dijkstra_distances() {
    // 0→1 (w=10), 0→2 (1), 2→1 (1). Weighted closeness of 0 sums the Dijkstra
    // distances (0 + 2 + 1 = 3 → 1/3), differing from the unweighted hop sum
    // (0 + 1 + 1 = 2 → 1/2). Node 2 reaches only 1 at cost 1 → 1/1; node 1 → 0.
    let mut b = Builder::default();
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    let mut st = b.build();
    let e0 = st.add_edge(0, 1, "R");
    st.set_edge_prop(e0, "w", Value::Num(10.0));
    let e1 = st.add_edge(0, 2, "R");
    st.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = st.add_edge(2, 1, "R");
    st.set_edge_prop(e2, "w", Value::Num(1.0));

    assert_eq!(
        closeness(&st, None, Some("w"), 1),
        vec![(0, 1.0 / 3.0), (1, 0.0), (2, 1.0)]
    );
    assert_eq!(
        closeness(&st, None, None, 1),
        vec![(0, 1.0 / 2.0), (1, 0.0), (2, 1.0)]
    );
}

#[test]
fn betweenness_weighted_reroutes_dependency() {
    // Diamond 0→1, 0→2, 1→3, 2→3 with the 2→3 branch heavy (w=5): the unique
    // weighted shortest 0→3 goes via 1, so node 1 carries the FULL dependency
    // (1.0) and node 2 none — where the UNWEIGHTED graph splits it 0.5/0.5.
    let mut b = Builder::default();
    for _ in 0..4 {
        b.node(&["N"], &[]);
    }
    let mut st = b.build();
    let e0 = st.add_edge(0, 1, "R");
    st.set_edge_prop(e0, "w", Value::Num(1.0));
    let e1 = st.add_edge(0, 2, "R");
    st.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = st.add_edge(1, 3, "R");
    st.set_edge_prop(e2, "w", Value::Num(1.0));
    let e3 = st.add_edge(2, 3, "R");
    st.set_edge_prop(e3, "w", Value::Num(5.0));

    assert_eq!(
        betweenness(&st, None, Some("w"), None, 1),
        vec![(0, 0.0), (1, 1.0), (2, 0.0), (3, 0.0)]
    );
    assert_eq!(
        betweenness(&st, None, None, None, 1),
        vec![(0, 0.0), (1, 0.5), (2, 0.5), (3, 0.0)]
    );
}

/// A self-loop is never on a shortest path (owner ruling 2026-12-17, item 3729). At weight 0 it tied one and doubled
/// the source's path count MID-relaxation, so the answer depended on where the loop sat among the source's edges:
/// with `0->1, 0->0, 0->2, 1->2` node 1 scored 1/3, with the loop first 1/2. A rolled-back delete moves the loop
/// differently in the two engines. Now every position, and no loop at all, give 0.5.
#[test]
fn a_zero_weight_self_loop_never_counts_as_a_shortest_path() {
    let build = |order: &[(u32, u32)]| {
        let mut b = Builder::default();
        for _ in 0..3 {
            b.node(&["N"], &[]);
        }
        let mut st = b.build();
        for &(from, to) in order {
            let e = st.add_edge(from, to, "R");
            st.set_edge_prop(e, "w", Value::Num(0.0));
        }
        st
    };
    let want = vec![(0, 0.0), (1, 0.5), (2, 0.0)];
    for order in [
        &[(0, 0), (0, 1), (0, 2), (1, 2)][..],
        &[(0, 1), (0, 0), (0, 2), (1, 2)][..],
        &[(0, 1), (0, 2), (0, 0), (1, 2)][..],
        &[(0, 1), (0, 2), (1, 2)][..],
    ] {
        assert_eq!(
            betweenness(&build(order), None, Some("w"), None, 1),
            want,
            "{order:?}"
        );
    }
}

#[test]
fn astar_matches_dijkstra_distance() {
    // 0→1 (w=10), 0→2 (1), 2→1 (1): the shortest 0→1 is the light detour (2).
    let mut b = Builder::default();
    b.node(&["N"], &[("hdist", Value::Num(1.0))]); // admissible heuristic to node 1
    b.node(&["N"], &[("hdist", Value::Num(0.0))]);
    b.node(&["N"], &[("hdist", Value::Num(0.5))]);
    let mut st = b.build();
    let e0 = st.add_edge(0, 1, "R");
    st.set_edge_prop(e0, "w", Value::Num(10.0));
    let e1 = st.add_edge(0, 2, "R");
    st.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = st.add_edge(2, 1, "R");
    st.set_edge_prop(e2, "w", Value::Num(1.0));

    // A* returns the exact shortest distance — the same as target-restricted
    // weighted Dijkstra — with or without a (admissible) heuristic.
    let dij = shortest_path(&st, Some("0"), Dir::Out, None, Some("w"), Some("1"));
    assert_eq!(dij, vec![(1, 2.0)]);
    assert_eq!(
        astar_search(&st, Some("0"), Some("1"), Dir::Out, None, Some("w"), None),
        dij
    );
    assert_eq!(
        astar_search(
            &st,
            Some("0"),
            Some("1"),
            Dir::Out,
            None,
            Some("w"),
            Some("hdist")
        ),
        dij
    );
    // Unweighted A* is the hop distance (direct edge to 1).
    assert_eq!(
        astar_search(&st, Some("0"), Some("1"), Dir::Out, None, None, None),
        vec![(1, 1.0)]
    );
    // A missing/unknown source or target → empty.
    assert!(astar_search(&st, Some("0"), Some("999"), Dir::Out, None, None, None).is_empty());
    assert!(astar_search(&st, None, Some("1"), Dir::Out, None, None, None).is_empty());
}

#[test]
fn shortest_path_weighted_dijkstra() {
    // 0→1 (weight 10), 0→2 (1), 2→1 (1). The weighted shortest 0→1 is the light
    // 2-hop detour (1+1=2), NOT the direct heavy edge — so it differs from the
    // unweighted hop distance (1).
    let mut b = Builder::default();
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    b.node(&["N"], &[]);
    let mut st = b.build();
    let e0 = st.add_edge(0, 1, "R");
    st.set_edge_prop(e0, "w", Value::Num(10.0));
    let e1 = st.add_edge(0, 2, "R");
    st.set_edge_prop(e1, "w", Value::Num(1.0));
    let e2 = st.add_edge(2, 1, "R");
    st.set_edge_prop(e2, "w", Value::Num(1.0));

    assert_eq!(
        shortest_path(&st, Some("0"), Dir::Out, None, Some("w"), None),
        vec![(0, 0.0), (1, 2.0), (2, 1.0)]
    );
    // Without the weight it is the plain hop distance (direct edge to 1).
    assert_eq!(
        shortest_path(&st, Some("0"), Dir::Out, None, None, None),
        vec![(0, 0.0), (1, 1.0), (2, 1.0)]
    );
    // A negative weight makes Dijkstra unsound → the empty result (the TS engine errs).
    let mut b2 = Builder::default();
    b2.node(&["N"], &[]);
    b2.node(&["N"], &[]);
    let mut st2 = b2.build();
    let en = st2.add_edge(0, 1, "R");
    st2.set_edge_prop(en, "w", Value::Num(-1.0));
    assert!(shortest_path(&st2, Some("0"), Dir::Out, None, Some("w"), None).is_empty());
}

#[test]
fn shortest_path_bfs_layers_from_source() {
    let st = triangle_plus_isolated();
    // OUT from a(ext "0") on 0→1→2→0: 0@0, 1@1, 2@2; the isolated node is
    // unreachable, so it is absent from the result.
    assert_eq!(
        shortest_path(&st, Some("0"), Dir::Out, None, None, None),
        vec![(0, 0.0), (1, 1.0), (2, 2.0)]
    );
    // IN from a walks the cycle backwards: 0@0, then c(2)@1, then b(1)@2.
    assert_eq!(
        shortest_path(&st, Some("0"), Dir::In, None, None, None),
        vec![(0, 0.0), (1, 2.0), (2, 1.0)]
    );
    // Unknown source → nothing.
    assert!(shortest_path(&st, Some("999"), Dir::Out, None, None, None).is_empty());
    assert!(shortest_path(&st, None, Dir::Out, None, None, None).is_empty());
    // A named-but-unknown edge type reaches only the source.
    assert_eq!(
        shortest_path(&st, Some("0"), Dir::Out, Some("NOPE"), None, None),
        vec![(0, 0.0)]
    );
    // A `target` restricts the result to just that vertex's distance.
    assert_eq!(
        shortest_path(&st, Some("0"), Dir::Out, None, None, Some("2")),
        vec![(2, 2.0)]
    );
    // An unreachable target (isolated node 3) or an unknown id → nothing.
    assert!(shortest_path(&st, Some("0"), Dir::Out, None, None, Some("3")).is_empty());
    assert!(shortest_path(&st, Some("0"), Dir::Out, None, None, Some("999")).is_empty());
}

#[test]
fn wcc_labels_by_smallest_member() {
    let st = triangle_plus_isolated();
    // Triangle {0,1,2} → component 0 (min); isolated 3 → component 3.
    assert_eq!(
        weakly_connected_components(&st, None),
        vec![(0, 0), (1, 0), (2, 0), (3, 3)]
    );
    // No edges considered (unknown type) → every node its own component.
    assert_eq!(
        weakly_connected_components(&st, Some("NOPE")),
        vec![(0, 0), (1, 1), (2, 2), (3, 3)]
    );
}

#[test]
fn bfs_distances_from_a_source() {
    let st = triangle_plus_isolated();
    // Out from 0: 0→b(1)→c(2); d unreachable.
    assert_eq!(
        bfs_distances(&st, 0, Dir::Out, None),
        vec![(0, 0), (1, 1), (2, 2)]
    );
    // Both from 0: c is one hop away via the incoming c→a edge.
    assert_eq!(
        bfs_distances(&st, 0, Dir::Both, None),
        vec![(0, 0), (1, 1), (2, 1)]
    );
    // A deleted / out-of-range source reaches nothing.
    assert!(bfs_distances(&st, 9, Dir::Out, None).is_empty());
}

/// The label tiebreak compares the EXTERNAL ID STRING, not the dense id — and the two disagree.
///
/// Found by mutation at item 719: replacing `node_ext_id_ref(lbl) < node_ext_id_ref(bl)` with
/// `lbl < bl` left every test green, although `lp_winner`'s own comment says the external id is
/// deliberate "so multi-digit ids agree too" and the TS engine compares `vid.text`. The two
/// orders are identical for single-digit ids, which is every fixture the suite had — the fixture
/// rule again.
///
/// The divergence starts at ELEVEN nodes, because a Builder mints the dense id AS A STRING: as
/// strings `"10" < "2"`, as numbers `2 < 10`. Node 11's two neighbours carry labels 2 and 10,
/// each with count 1, so the winner is decided purely by the tiebreak: `10` under the external-id
/// rule and `2` under a dense-id one. WHICH label wins is a cross-engine invariant, not a
/// preference.
#[test]
fn the_label_tiebreak_uses_the_external_id_string_not_the_dense_id() {
    let mut b = Builder::default();
    let ids: Vec<u32> = (0..12).map(|_| b.node(&["N"], &[])).collect();

    // Node 11 touches only 2 and 10, so its vote is a clean two-way tie.
    b.edge(ids[11], ids[2], "E");
    b.edge(ids[11], ids[10], "E");

    let st = b.build();

    assert_eq!(st.node_ext_id_ref(2), Some("2"));
    assert_eq!(st.node_ext_id_ref(10), Some("10"));
    assert!("10" < "2", "the premise: as STRINGS, 10 sorts before 2");

    // ONE iteration, so every vote is read from the initial labels (label == dense id).
    let out = label_propagation(&st, Some("E"), 1, None, 1);
    let got = out
        .iter()
        .find(|(v, _)| *v == 11)
        .map(|(_, l)| *l)
        .expect("node 11 is in the result");

    assert_eq!(
        got, 10,
        "node 11 must adopt label 10 (ext id \"10\", the string-smallest), not 2"
    );
}

#[test]
fn label_propagation_converges_a_triangle() {
    let st = triangle_plus_isolated();
    // The undirected triangle collapses to one label (its smallest member id,
    // 0); the isolated node keeps its own label (3).
    assert_eq!(
        label_propagation(&st, None, DEFAULT_LABEL_ITERATIONS, None, 1),
        vec![(0, 0), (1, 0), (2, 0), (3, 3)]
    );
    // No edges (unknown type) → every node keeps its own label.
    assert_eq!(
        label_propagation(&st, Some("NOPE"), DEFAULT_LABEL_ITERATIONS, None, 1),
        vec![(0, 0), (1, 1), (2, 2), (3, 3)]
    );
}

#[test]
fn pagerank_two_cycle_is_uniform_and_sums_to_one() {
    // a ↔ b (a→b, b→a): symmetric, no dangling → each rank is exactly 0.5.
    let mut b = Builder::default();
    let a = b.node(&["N"], &[]);
    let bb = b.node(&["N"], &[]);
    b.edge(a, bb, "R");
    b.edge(bb, a, "R");
    let st = b.build();
    let pr = pagerank(
        &st,
        None,
        None,
        DEFAULT_DAMPING,
        DEFAULT_PAGERANK_ITERATIONS,
        1,
    );
    assert!((pr[0].1 - 0.5).abs() < 1e-12);
    assert!((pr[1].1 - 0.5).abs() < 1e-12);
    let total: f64 = pr.iter().map(|(_, r)| r).sum();
    assert!((total - 1.0).abs() < 1e-9);
}

#[test]
fn pagerank_ranks_higher_in_degree_and_is_reproducible() {
    // 0→2, 1→2, 0→1: node 2 (in-degree 2) outranks node 1 (in-degree 1), which
    // outranks the source-only node 0.
    let mut b = Builder::default();
    let n0 = b.node(&["N"], &[]);
    let n1 = b.node(&["N"], &[]);
    let n2 = b.node(&["N"], &[]);
    b.edge(n0, n2, "R");
    b.edge(n1, n2, "R");
    b.edge(n0, n1, "R");
    let st = b.build();
    let pr = pagerank(
        &st,
        None,
        None,
        DEFAULT_DAMPING,
        DEFAULT_PAGERANK_ITERATIONS,
        1,
    );
    assert!(pr[2].1 > pr[1].1, "hub should outrank {pr:?}");
    assert!(
        pr[1].1 > pr[0].1,
        "middle should outrank the source-only {pr:?}"
    );
    let total: f64 = pr.iter().map(|(_, r)| r).sum();
    assert!((total - 1.0).abs() < 1e-9);
    // Deterministic: the same input gives a bit-identical result.
    assert_eq!(
        pr,
        pagerank(
            &st,
            None,
            None,
            DEFAULT_DAMPING,
            DEFAULT_PAGERANK_ITERATIONS,
            1
        )
    );
}

/// Two `(u32, f64)` result vectors are BIT-for-bit identical (not just `==`, which
/// would treat `-0.0`/`0.0` alike and mishandle NaN) — the byte-identity bar.
fn feq(a: &[(u32, f64)], b: &[(u32, f64)]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| x.0 == y.0 && x.1.to_bits() == y.1.to_bits())
}

/// A deterministic, RNG-free, moderately-dense directed graph (ring + fixed chords)
/// with enough structure that every algorithm produces varied per-node values —
/// the fixture for the parallel-vs-serial byte-identity check.
fn parallel_fixture() -> Store {
    let mut b = Builder::default();
    let n = 60usize;
    let ids: Vec<u32> = (0..n).map(|_| b.node(&["N"], &[])).collect();
    for i in 0..n {
        b.edge(ids[i], ids[(i + 1) % n], "R"); // ring
        b.edge(ids[i], ids[(i * 7 + 3) % n], "R"); // chords
        if i % 3 == 0 {
            b.edge(ids[i], ids[(i * 13 + 5) % n], "R");
        }
    }
    b.build()
}

/// The load-bearing invariant for this feature: every parallelized algorithm returns
/// a BIT-identical result at 8 threads and at 1 (serial). If a parallel reduction ever
/// reassociates a sum, this fails. (On a build without the `parallel` feature both
/// sides run serial, so it still holds trivially.)
#[test]
fn algorithms_are_byte_identical_across_thread_counts() {
    let g = parallel_fixture();

    assert!(
        feq(
            &degree(&g, Dir::Both, None, 1),
            &degree(&g, Dir::Both, None, 8)
        ),
        "degree diverged across thread counts"
    );
    assert!(
        feq(&closeness(&g, None, None, 1), &closeness(&g, None, None, 8)),
        "closeness diverged across thread counts"
    );
    assert!(
        feq(
            &pagerank(
                &g,
                None,
                None,
                DEFAULT_DAMPING,
                DEFAULT_PAGERANK_ITERATIONS,
                1
            ),
            &pagerank(
                &g,
                None,
                None,
                DEFAULT_DAMPING,
                DEFAULT_PAGERANK_ITERATIONS,
                8
            )
        ),
        "pagerank diverged across thread counts"
    );
    let seeds = vec!["0".to_string(), "5".to_string(), "17".to_string()];
    assert!(
        feq(
            &personalized_pagerank(
                &g,
                None,
                &seeds,
                DEFAULT_DAMPING,
                DEFAULT_PAGERANK_ITERATIONS,
                1
            ),
            &personalized_pagerank(
                &g,
                None,
                &seeds,
                DEFAULT_DAMPING,
                DEFAULT_PAGERANK_ITERATIONS,
                8
            )
        ),
        "personalized_pagerank diverged across thread counts"
    );
    assert!(
        feq(
            &betweenness(&g, None, None, None, 1),
            &betweenness(&g, None, None, None, 8)
        ),
        "betweenness (exact) diverged across thread counts"
    );
    assert!(
        feq(
            &betweenness(&g, None, None, Some(10), 1),
            &betweenness(&g, None, None, Some(10), 8)
        ),
        "betweenness (pivots) diverged across thread counts"
    );
    // Integer-labelled algorithms: exact equality across thread counts.
    assert_eq!(
        label_propagation(&g, None, DEFAULT_LABEL_ITERATIONS, None, 1),
        label_propagation(&g, None, DEFAULT_LABEL_ITERATIONS, None, 8),
        "label_propagation diverged across thread counts"
    );
    assert_eq!(
        peer_pressure(&g, None, DEFAULT_PEER_PRESSURE_ITERATIONS, 1),
        peer_pressure(&g, None, DEFAULT_PEER_PRESSURE_ITERATIONS, 8),
        "peer_pressure diverged across thread counts"
    );
}

/// The `parallelism` graph config flows through the keyed setter into
/// `effective_parallelism` (default serial).
#[test]
fn parallelism_config_sets_effective_thread_count() {
    let mut g = triangle_plus_isolated();
    assert_eq!(g.effective_parallelism(), 1); // unset ⇒ serial
    g.set_limit(crate::store::ConfigId::Parallelism, 4);
    assert_eq!(g.effective_parallelism(), 4);
}

/// Item 2532: `validate_config` and its "did you mean" hint had NO Rust test. Measured: three
/// mutants survived the whole 2088-test Rust suite — dropping `edit_distance`'s case folding on one
/// side, narrowing the hint threshold from `<= 2` to `<= 0`, and picking the FARTHEST key instead of
/// the nearest. All three are wrong BEHAVIOUR, not equivalent shapes, and the path is reachable
/// (native emits the hint through `queryJson`), so none of the three usual explanations for a
/// survivor applied.
///
/// The TS twin is pinned by `packages/gql/src/test/subquery/call-edgetype-alias.test.ts` (item 2526), but a TS test
/// cannot catch a Rust regression — the two implementations share only the CONTRACT.
///
/// The hint's contract, as the messages on both engines show it:
///   `edgeLable`     -> suggests `edgeLabel`  (a transposition: Levenshtein 2)
///   `edgelabel`     -> suggests `edgeLabel`  (CASE-INSENSITIVE, per `edit_distance`'s own doc line)
///   `dampingfactor` -> suggests `dampingFactor`
///   `iteration`     -> suggests `iterations` (one deletion)
///   `wgtProperty`   -> NO hint (past the distance-2 threshold)
#[test]
fn unknown_config_key_suggests_the_nearest_known_key() {
    let cfg = |k: &str| vec![(k.to_string(), Value::Str("E".into()))];

    // A transposition is distance 2 — inside the threshold.
    assert_eq!(
        validate_config(&cfg("edgeLable")),
        Err("unknown config key 'edgeLable' (did you mean 'edgeLabel'?)".to_string()),
    );

    // CASE-INSENSITIVE: `edit_distance` lowercases BOTH sides, so an all-lowercase spelling is
    // distance 0 from the camelCase key. Dropping the fold on either side breaks this row.
    assert_eq!(
        validate_config(&cfg("edgelabel")),
        Err("unknown config key 'edgelabel' (did you mean 'edgeLabel'?)".to_string()),
    );
    assert_eq!(
        validate_config(&cfg("dampingfactor")),
        Err("unknown config key 'dampingfactor' (did you mean 'dampingFactor'?)".to_string()),
    );

    // One deletion.
    assert_eq!(
        validate_config(&cfg("iteration")),
        Err("unknown config key 'iteration' (did you mean 'iterations'?)".to_string()),
    );
}

#[test]
fn a_far_key_gets_no_hint_rather_than_a_misleading_one() {
    let cfg = |k: &str| vec![(k.to_string(), Value::Str("E".into()))];

    // Past the `<= 2` threshold: rejected, but with no guess attached. Raising the threshold would
    // start inventing hints; lowering it to 0 would silence the rows above.
    assert_eq!(
        validate_config(&cfg("wgtProperty")),
        Err("unknown config key 'wgtProperty'".to_string()),
    );
    assert_eq!(
        validate_config(&cfg("zzzz")),
        Err("unknown config key 'zzzz'".to_string()),
    );
}

#[test]
fn the_hint_is_the_nearest_key_not_merely_a_reachable_one() {
    /*
     * This needs a typo with TWO candidates inside the threshold at DIFFERENT distances, or `min`
     * and `max` pick the same key and the row proves nothing. My first version used `iteration`,
     * whose only candidate within 2 is `iterations` — it passed under `max_by_key` too, so it was
     * not an assertion at all (the item-2524 trap: a check that holds whether the code is right or
     * wrong).
     *
     * Over the 19 `CONFIG_KEYS`, `orm` is the discriminator: `norm` at distance 1, `op` at 2.
     */
    let cfg = vec![("orm".to_string(), Value::Str("x".into()))];
    let msg = validate_config(&cfg).unwrap_err();

    assert_eq!(
        msg, "unknown config key 'orm' (did you mean 'norm'?)",
        "expected the NEAREST key"
    );
    assert!(!msg.contains("'op'"), "picked a farther candidate: {msg}");
}

#[test]
fn edit_distance_is_a_metric_and_folds_case() {
    // Identity, symmetry and the empty-string length — properties, not typed expectations, so they
    // hold whatever the implementation. (`edit_distance` is private; this module is a child of
    // `algo`, so it sees it.)
    for (a, b) in [
        ("edgeLabel", "edgeLabel"),
        ("", ""),
        ("iterations", "iterations"),
    ] {
        assert_eq!(edit_distance(a, b), 0, "identity failed for {a:?}");
    }

    for (a, b) in [
        ("edgeLabel", "edgelable"),
        ("iteration", "iterations"),
        ("", "abc"),
    ] {
        assert_eq!(
            edit_distance(a, b),
            edit_distance(b, a),
            "asymmetric on {a:?}/{b:?}"
        );
    }

    assert_eq!(edit_distance("abc", ""), 3);
    assert_eq!(edit_distance("", "abcd"), 4);

    // The documented case-insensitivity, stated directly.
    assert_eq!(edit_distance("EDGELABEL", "edgeLabel"), 0);
    assert_eq!(edit_distance("edgeLabel", "EDGELABEL"), 0);

    // Triangle inequality on a triple that would expose a broken recurrence.
    let (x, y, z) = ("edgeLabel", "edgelable", "edgeType");
    assert!(edit_distance(x, z) <= edit_distance(x, y) + edit_distance(y, z));
}

#[test]
fn a_valid_config_passes_and_a_wrong_type_does_not() {
    // CONTROL: widening the key set must not have weakened the type check.
    assert_eq!(
        validate_config(&[("edgeLabel".to_string(), Value::Str("E".into()))]),
        Ok(())
    );
    assert_eq!(
        validate_config(&[("iterations".to_string(), Value::Num(5.0))]),
        Ok(())
    );
    assert!(validate_config(&[("iterations".to_string(), Value::Str("5".into()))]).is_err());
}

/// Item 2760: `peer_pressure` tallies energy in a dense array, not a `HashMap`. The ORACLE is the previous
/// implementation, kept here verbatim in its map form: on random graphs — with tie-prone uniform votes, isolated and
/// source-only vertices, two edge types filtered by label, deletions — both must assign every vertex the same cluster,
/// serially and on eight threads.
#[test]
fn peer_pressure_matches_the_map_reference() {
    fn reference(store: &Store, edge_label: Option<&str>, iterations: u32) -> Vec<(u32, u32)> {
        let n = store.node_count();
        let live = store.all_nodes();
        let mut cluster: Vec<u32> = (0..n as u32).collect();
        let Some(want) = want_etype(store, edge_label) else {
            return live.into_iter().map(|v| (v, v)).collect();
        };
        let mut outdeg = vec![0u32; n];
        for &u in &live {
            let mut c = 0u32;
            for_each_nbr(store, u, Dir::Out, want, |_| c += 1);
            outdeg[u as usize] = c;
        }
        let vote: Vec<f64> = outdeg
            .iter()
            .map(|&d| if d > 0 { 1.0 / f64::from(d) } else { 0.0 })
            .collect();
        let mut energy: std::collections::HashMap<u32, f64> = std::collections::HashMap::new();
        for _ in 0..iterations {
            let mut next = cluster.clone();
            for &u in &live {
                energy.clear();
                let mut any = false;
                for a in store.inc(u) {
                    if adj_wanted(store, a, want) {
                        *energy.entry(cluster[a.nbr as usize]).or_insert(0.0) +=
                            vote[a.nbr as usize];
                        any = true;
                    }
                }
                if !any {
                    continue;
                }
                let mut best: Option<(u32, f64)> = None;
                for (&c, &e) in &energy {
                    let better = match best {
                        None => true,
                        Some((bc, be)) => {
                            e > be
                                || (e == be && store.node_ext_id_ref(c) < store.node_ext_id_ref(bc))
                        }
                    };
                    if better {
                        best = Some((c, e));
                    }
                }
                if let Some((c, _)) = best {
                    next[u as usize] = c;
                }
            }
            if next == cluster {
                break;
            }
            cluster = next;
        }
        live.into_iter().map(|v| (v, cluster[v as usize])).collect()
    }

    for seed in 1..=12u64 {
        let mut b = Builder::default();
        let n = 40 + (seed as usize % 5) * 17;
        let ids: Vec<u32> = (0..n).map(|_| b.node(&["N"], &[])).collect();
        let mut s = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut next = || {
            s = s
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (s >> 33) as usize
        };
        // Vertices 0..5 stay isolated; 5..10 only send. Two edge types so a label filter changes the votes.
        for i in 5..n {
            for _ in 0..(1 + next() % 4) {
                let to = 10 + next() % (n - 10);
                b.edge(ids[i], ids[to], if next() % 3 == 0 { "B" } else { "A" });
            }
        }
        let mut st = b.build();
        if seed % 3 == 0 {
            let victim = ids[n - 1];
            st.delete_node(victim);
        }
        for label in [None, Some("A"), Some("B"), Some("NOPE")] {
            let want = reference(&st, label, DEFAULT_PEER_PRESSURE_ITERATIONS);
            assert_eq!(
                peer_pressure(&st, label, DEFAULT_PEER_PRESSURE_ITERATIONS, 1),
                want,
                "seed {seed}, label {label:?}, serial"
            );
            assert_eq!(
                peer_pressure(&st, label, DEFAULT_PEER_PRESSURE_ITERATIONS, 8),
                want,
                "seed {seed}, label {label:?}, 8 threads"
            );
        }
    }
}

/// Item 2761: unweighted `closeness` sums distances from a reused scratch BFS instead of building `bfs_distances`'
/// result per source. The ORACLE is the old formula on `bfs_distances` itself (unchanged): `1 / sum` of every reached
/// distance, 0 when nothing is reached. Exact equality — the sums are of integers — on random graphs with isolated and
/// send-only vertices, two edge types under four label filters, deletions, serial and on eight threads. Several
/// sources per graph run through ONE scratch, so a missed reset of the distance array would surface.
#[test]
fn closeness_matches_the_bfs_distances_formula() {
    for seed in 1..=10u64 {
        let mut b = Builder::default();
        let n = 30 + (seed as usize % 4) * 13;
        let ids: Vec<u32> = (0..n).map(|_| b.node(&["N"], &[])).collect();
        let mut s = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut next = || {
            s = s
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (s >> 33) as usize
        };
        for i in 4..n {
            for _ in 0..(1 + next() % 3) {
                let to = next() % n;
                b.edge(ids[i], ids[to], if next() % 3 == 0 { "B" } else { "A" });
            }
        }
        let mut st = b.build();
        if seed % 2 == 0 {
            st.delete_node(ids[n / 2]);
        }
        for label in [None, Some("A"), Some("B"), Some("NOPE")] {
            let want: Vec<(u32, f64)> = st
                .all_nodes()
                .into_iter()
                .map(|v| {
                    let sum: f64 = bfs_distances(&st, v, Dir::Out, label)
                        .into_iter()
                        .map(|(_, d)| f64::from(d))
                        .sum();
                    (v, if sum == 0.0 { 0.0 } else { 1.0 / sum })
                })
                .collect();
            assert!(
                want.iter().any(|&(_, c)| c > 0.0) || label == Some("NOPE"),
                "seed {seed}: some reach"
            );
            assert_eq!(
                closeness(&st, label, None, 1),
                want,
                "seed {seed}, label {label:?}, serial"
            );
            assert_eq!(
                closeness(&st, label, None, 8),
                want,
                "seed {seed}, label {label:?}, 8 threads"
            );
        }
    }
}

/// Item 2762: unweighted `betweenness` walks a once-built `Csr` instead of `for_each_nbr` per source. The ORACLE is the
/// previous Brandes code, kept here verbatim over `for_each_nbr`, compared EXACTLY (the CSR preserves neighbour order,
/// so every `sigma` sum and predecessor list is the same). Random DIRECTED graphs, where reversing the edges changes the
/// answer — the existing betweenness tests could not tell a reversed walk apart (a mutant that built the CSR on `In`
/// survived them all) — under four label filters, with and without pivots, serial and on eight threads.
#[test]
fn betweenness_matches_the_for_each_nbr_reference() {
    fn reference(
        store: &Store,
        edge_label: Option<&str>,
        pivots: Option<usize>,
    ) -> Vec<(u32, f64)> {
        let n = store.node_count();
        let live = store.all_nodes();
        let nlive = live.len();
        let sources: Vec<u32> = match pivots {
            Some(k) if k > 0 && k < nlive => (0..k).map(|i| live[i * nlive / k]).collect(),
            _ => live.clone(),
        };
        let want = want_etype(store, edge_label);
        let mut cb = vec![0f64; n];
        for &s in &sources {
            let mut sigma = vec![0f64; n];
            let mut pred = PredLists::new(n);
            let mut dist = vec![f64::INFINITY; n];
            let mut stack: Vec<u32> = Vec::new();
            sigma[s as usize] = 1.0;
            dist[s as usize] = 0.0;
            let mut queue = std::collections::VecDeque::new();
            queue.push_back(s);
            while let Some(v) = queue.pop_front() {
                stack.push(v);
                let dv = dist[v as usize];
                if let Some(w) = want {
                    for_each_nbr(store, v, Dir::Out, w, |to| {
                        if dist[to as usize].is_infinite() {
                            dist[to as usize] = dv + 1.0;
                            queue.push_back(to);
                        }
                        if dist[to as usize] == dv + 1.0 {
                            sigma[to as usize] += sigma[v as usize];
                            pred.push(to as usize, v);
                        }
                    });
                }
            }
            let mut delta = vec![0f64; n];
            for &w in stack.iter().rev() {
                let coeff = 1.0 + delta[w as usize];
                for v in pred.iter(w as usize) {
                    delta[v as usize] += (sigma[v as usize] / sigma[w as usize]) * coeff;
                }
                if w != s {
                    cb[w as usize] += delta[w as usize];
                }
            }
        }
        // The engine's pivot scaling, copied as-is: a sampled run is scaled up to a full-graph estimate.
        if sources.len() < nlive {
            let scale = nlive as f64 / sources.len() as f64;
            for c in &mut cb {
                *c *= scale;
            }
        }
        live.into_iter().map(|v| (v, cb[v as usize])).collect()
    }

    for seed in 1..=8u64 {
        let mut b = Builder::default();
        let n = 25 + (seed as usize % 3) * 11;
        let ids: Vec<u32> = (0..n).map(|_| b.node(&["N"], &[])).collect();
        let mut s = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut next = || {
            s = s
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (s >> 33) as usize
        };
        for i in 3..n {
            for _ in 0..(1 + next() % 3) {
                b.edge(
                    ids[i],
                    ids[next() % n],
                    if next() % 3 == 0 { "B" } else { "A" },
                );
            }
        }
        let st = b.build();
        for label in [None, Some("A"), Some("B"), Some("NOPE")] {
            for pivots in [None, Some(7)] {
                let want = reference(&st, label, pivots);
                assert_eq!(
                    betweenness(&st, label, None, pivots, 1),
                    want,
                    "seed {seed} {label:?} {pivots:?} serial"
                );
                assert_eq!(
                    betweenness(&st, label, None, pivots, 8),
                    want,
                    "seed {seed} {label:?} {pivots:?} 8 threads"
                );
            }
        }
        assert!(
            reference(&st, None, None).iter().any(|&(_, c)| c > 0.0),
            "seed {seed}: some betweenness"
        );
    }
}

/// Item 2763: the weighted paths read a dense per-eid `weight_table` resolved once, not `edge_weight` per relaxed
/// edge. (1) The table IS `edge_weight` for every eid — a number, a non-number, an absent weight, a deleted edge, NaN and
/// a negative. (2) Weighted `shortest_path` equals a reference Dijkstra kept here over `edge_weight` per edge, from every
/// source, on random weighted graphs, exactly. (3) Weighted `closeness` / `betweenness` agree serial and on eight threads
/// (their per-source code reads the same table on both paths). (4) A NaN or negative weight still empties
/// `shortest_path`, as the validation pass over the table must.
#[test]
fn weighted_paths_read_the_same_weights_from_the_table() {
    fn reference_dist(store: &Store, src: u32, key: &str) -> Vec<(u32, f64)> {
        let n = store.node_count();
        let mut dist = vec![f64::INFINITY; n];
        dist[src as usize] = 0.0;
        let mut heap = std::collections::BinaryHeap::new();
        heap.push(DijkstraState {
            dist: 0.0,
            idx: src,
            key: src,
        });
        while let Some(DijkstraState {
            dist: du, idx: u, ..
        }) = heap.pop()
        {
            if du > dist[u as usize] {
                continue;
            }
            for a in store.out(u) {
                let nd = du + edge_weight(store, a.eid, key);
                if nd < dist[a.nbr as usize] {
                    dist[a.nbr as usize] = nd;
                    heap.push(DijkstraState {
                        dist: nd,
                        idx: a.nbr,
                        key: a.nbr,
                    });
                }
            }
        }
        (0..n as u32)
            .filter(|&v| dist[v as usize].is_finite())
            .map(|v| (v, dist[v as usize]))
            .collect()
    }

    // The previous weighted Brandes, over `edge_weight` per edge, as the betweenness ORACLE.
    fn reference_betweenness(store: &Store, key: &str) -> Vec<(u32, f64)> {
        let n = store.node_count();
        let live = store.all_nodes();
        let mut cb = vec![0f64; n];
        for &s in &live {
            let mut sigma = vec![0f64; n];
            let mut pred = PredLists::new(n);
            let mut dist = vec![f64::INFINITY; n];
            let mut stack: Vec<u32> = Vec::new();
            sigma[s as usize] = 1.0;
            dist[s as usize] = 0.0;
            let mut settled = vec![false; n];
            let mut heap = std::collections::BinaryHeap::new();
            heap.push(DijkstraState {
                dist: 0.0,
                idx: s,
                key: s,
            });
            while let Some(DijkstraState { idx: v, .. }) = heap.pop() {
                if settled[v as usize] {
                    continue;
                }
                settled[v as usize] = true;
                stack.push(v);
                let dv = dist[v as usize];
                for a in store.out(v) {
                    // A self-loop is never on a shortest path (item 3729), in the oracle as in `betweenness_source`.
                    if a.nbr == v {
                        continue;
                    }
                    let to = a.nbr;
                    let nd = dv + edge_weight(store, a.eid, key);
                    if nd < dist[to as usize] {
                        dist[to as usize] = nd;
                        sigma[to as usize] = sigma[v as usize];
                        pred.set_one(to as usize, v);
                        heap.push(DijkstraState {
                            dist: nd,
                            idx: to,
                            key: to,
                        });
                    } else if nd == dist[to as usize] {
                        sigma[to as usize] += sigma[v as usize];
                        pred.push(to as usize, v);
                    }
                }
            }
            let mut delta = vec![0f64; n];
            for &w in stack.iter().rev() {
                let coeff = 1.0 + delta[w as usize];
                for v in pred.iter(w as usize) {
                    delta[v as usize] += (sigma[v as usize] / sigma[w as usize]) * coeff;
                }
                if w != s {
                    cb[w as usize] += delta[w as usize];
                }
            }
        }
        live.into_iter().map(|v| (v, cb[v as usize])).collect()
    }

    for seed in 1..=6u64 {
        let mut b = Builder::default();
        let n = 30 + (seed as usize % 3) * 9;
        let ids: Vec<u32> = (0..n).map(|_| b.node(&["N"], &[])).collect();
        let mut s = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut next = || {
            s = s
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (s >> 33) as usize
        };
        for i in 0..n {
            for _ in 0..(1 + next() % 3) {
                b.edge(ids[i], ids[next() % n], "R");
            }
        }
        let mut st = b.build();
        let eids = st.all_edges();
        for (k, &e) in eids.iter().enumerate() {
            match k % 6 {
                0 => {}                                                    // absent -> 0.0
                1 => st.set_edge_prop(e, "w", Value::Str("heavy".into())), // a non-number -> 0.0
                _ => st.set_edge_prop(e, "w", Value::Num(0.5 + (k % 5) as f64)),
            }
        }
        let gone = eids[eids.len() / 2];
        let (u, v) = st.edge_endpoints(gone).unwrap();
        st.delete_edge(u, v, gone);

        // (1) the table is edge_weight, eid by eid.
        let table = weight_table(&st, "w");
        assert_eq!(table.len(), st.edge_count());
        for eid in 0..st.edge_count() as u32 {
            assert_eq!(
                table[eid as usize].to_bits(),
                edge_weight(&st, eid, "w").to_bits(),
                "seed {seed} eid {eid}"
            );
        }
        // (2) shortest_path from every source against the reference Dijkstra.
        for src in st.all_nodes() {
            let ext = st.node_ext_id_ref(src).map(str::to_string);
            assert_eq!(
                shortest_path(&st, ext.as_deref(), Dir::Out, None, Some("w"), None),
                reference_dist(&st, src, "w"),
                "seed {seed} src {src}"
            );
        }
        // (3) closeness / betweenness weighted: serial == 8 threads, and something nonzero.
        let c1 = closeness(&st, None, Some("w"), 1);
        assert_eq!(
            c1,
            closeness(&st, None, Some("w"), 8),
            "seed {seed} closeness"
        );
        assert!(c1.iter().any(|&(_, c)| c > 0.0));
        let bw = reference_betweenness(&st, "w");
        assert!(
            bw.iter().any(|&(_, c)| c > 0.0),
            "seed {seed}: some weighted betweenness"
        );
        assert_eq!(
            betweenness(&st, None, Some("w"), None, 1),
            bw,
            "seed {seed} betweenness serial"
        );
        assert_eq!(
            betweenness(&st, None, Some("w"), None, 8),
            bw,
            "seed {seed} betweenness 8 threads"
        );
        // (4) one NaN / negative weight empties shortest_path.
        let src = st.node_ext_id_ref(st.all_nodes()[0]).map(str::to_string);
        for bad in [f64::NAN, -1.0] {
            let mut bad_st = st.clone();
            bad_st.set_edge_prop(eids[2], "w", Value::Num(bad));
            assert!(
                shortest_path(&bad_st, src.as_deref(), Dir::Out, None, Some("w"), None).is_empty(),
                "{bad}"
            );
        }
    }
}
