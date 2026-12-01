//! Graph-algorithm cost — what each in-engine algorithm costs at scale, what the
//! opt-in multicore path buys, the message-passing `neighborAggregate` primitive,
//! and the `CALL` overhead over a direct call. Consolidates the retired
//! `algo_bench`, `neighbor_aggregate_bench` and `call_bench`.
//!
//! Cases (filter with `-- <name>`):
//!   run          — each algorithm timed once (linear ones on a big graph,
//!                  the O(V·E) ones — closeness, betweenness — on a small one).
//!   parallel     — pagerank and betweenness at 1/2/4/8 threads: the multicore
//!                  speedup (byte-identical across thread counts by construction).
//!   neighboragg  — neighborAggregate over a D-dim feature block, D = 4/16/64:
//!                  one native pass vs the D separate GQL statements it replaces.
//!   call         — a named-procedure CALL vs the direct algorithm call.

use crate::harness::{best_ms, best_us, section, social_store, time_query, Cfg, Lcg};
use lenke_engine::algo;
use lenke_engine::ir::Dir;
use lenke_engine::store::{Builder, Store};
use lenke_engine::value::Value;

/// A feature-vector fixture: `nodes` nodes each carrying an `h` property that is
/// a `Value::List` of `dim` floats, plus `deg` `R` out-edges — what a GCN-style
/// neighbourhood aggregation reads.
fn feature_store(nodes: u32, deg: u32, dim: usize) -> Store {
    let mut b = Builder::default();
    for i in 0..nodes {
        let h: Vec<Value> = (0..dim)
            .map(|k| Value::Num(f64::from((i % 7) + k as u32 + 1)))
            .collect();
        b.node(&["N"], &[("h", Value::List(h))]);
    }
    let mut rng = Lcg::seeded();
    for i in 0..nodes {
        for _ in 0..deg {
            b.edge(i, rng.next(nodes), "R");
        }
    }
    b.build()
}

pub fn run(cfg: &Cfg) {
    if cfg.want("algo/run") {
        section("algo/run (one measured pass each)");
        let big_n = cfg.nodes(50_000);
        let big = social_store(big_n, 5);
        let small_n = 2_000u32;
        let small = social_store(small_n, 8);
        println!("{:22} {:>10} {:>10}", "algorithm", "nodes", "ms");
        let reps = cfg.heavy_reps();
        let row = |name: &str, n: u32, ms: f64| println!("{name:22} {n:>10} {ms:>10.2}");
        row(
            "degree",
            big_n,
            best_ms(reps, || algo::degree(&big, Dir::Out, None, 1)),
        );
        row(
            "wcc",
            big_n,
            best_ms(reps, || algo::weakly_connected_components(&big, None)),
        );
        row(
            "pagerank(20)",
            big_n,
            best_ms(reps, || algo::pagerank(&big, None, None, 0.85, 20, 1)),
        );
        row(
            "label_prop(10)",
            big_n,
            best_ms(reps, || algo::label_propagation(&big, None, 10, None, 1)),
        );
        row(
            "peer_pressure(10)",
            big_n,
            best_ms(reps, || algo::peer_pressure(&big, None, 10, 1)),
        );
        row(
            "closeness",
            small_n,
            best_ms(reps, || algo::closeness(&small, None, None, 1)),
        );
        row(
            "betweenness",
            small_n,
            best_ms(reps, || algo::betweenness(&small, None, None, None, 1)),
        );
        // Item 2763: the procedures this case had no row for, and the WEIGHTED paths (a numeric `w` on every edge;
        // the fixture has none of its own).
        row(
            "scc",
            big_n,
            best_ms(reps, || algo::strongly_connected_components(&big, None)),
        );
        row(
            "on_cycle",
            big_n,
            best_ms(reps, || algo::on_cycle(&big, None)),
        );
        let seeds: Vec<String> = (0..10u32)
            .filter_map(|i| big.node_ext_id_ref(i * (big_n / 10)).map(str::to_string))
            .collect();
        row(
            "ppr(20, 10 seeds)",
            big_n,
            best_ms(reps, || {
                algo::personalized_pagerank(&big, None, &seeds, 0.85, 20, 1)
            }),
        );
        let src = big.node_ext_id_ref(0).map(str::to_string);
        row(
            "shortest_path (1 src)",
            big_n,
            best_ms(reps, || {
                algo::shortest_path(&big, src.as_deref(), Dir::Out, None, None, None)
            }),
        );
        let weighted = |n: u32, deg: u32| {
            let mut st = social_store(n, deg);
            for (k, eid) in st.all_edges().into_iter().enumerate() {
                st.set_edge_prop(
                    eid,
                    "w",
                    lenke_engine::value::Value::Num(1.0 + (k % 7) as f64),
                );
            }
            st
        };
        let big_w = weighted(big_n, 5);
        let small_w = weighted(small_n, 8);
        let src_w = big_w.node_ext_id_ref(0).map(str::to_string);
        row(
            "shortest_path w (1 src)",
            big_n,
            best_ms(reps, || {
                algo::shortest_path(&big_w, src_w.as_deref(), Dir::Out, None, Some("w"), None)
            }),
        );
        row(
            "closeness w",
            small_n,
            best_ms(reps, || algo::closeness(&small_w, None, Some("w"), 1)),
        );
        row(
            "betweenness w",
            small_n,
            best_ms(reps, || {
                algo::betweenness(&small_w, None, Some("w"), None, 1)
            }),
        );
    }

    if cfg.want("algo/parallel") {
        section("algo/parallel (multicore speedup)");
        let pr = social_store(cfg.nodes(100_000), 5);
        let bw = social_store(3_000, 8);
        let reps = cfg.heavy_reps();
        println!(
            "{:22} {:>8} {:>10} {:>9}",
            "algorithm", "threads", "ms", "speedup"
        );
        for (name, one_ref) in [("pagerank(30)", true), ("betweenness", false)] {
            let mut serial = f64::NAN;
            for t in [1u32, 2, 4, 8] {
                let ms = if one_ref {
                    best_ms(reps, || algo::pagerank(&pr, None, None, 0.85, 30, t))
                } else {
                    best_ms(reps, || algo::betweenness(&bw, None, None, None, t))
                };
                if t == 1 {
                    serial = ms;
                }
                println!("{name:22} {t:>8} {ms:>10.2} {:>9.2}", serial / ms);
            }
        }
    }

    if cfg.want("algo/neighboragg") {
        section("algo/neighboragg (D-dim feature aggregation)");
        let n = cfg.nodes(50_000);
        println!(
            "{:>8} {:>10} {:>10} {:>12}",
            "dim", "nodes", "ms", "ns/node"
        );
        for dim in [4usize, 16, 64] {
            let store = feature_store(n, 5, dim);
            let config = vec![
                ("feature".to_string(), Value::Str("h".into())),
                ("op".to_string(), Value::Str("mean".into())),
                ("direction".to_string(), Value::Str("out".into())),
            ];
            let ms = best_ms(cfg.heavy_reps(), || {
                algo::run_procedure(&store, "neighbor_aggregate", &config)
            });
            println!(
                "{dim:>8} {n:>10} {ms:>10.2} {:>12.1}",
                ms * 1e6 / f64::from(n)
            );
        }
    }

    if cfg.want("algo/call") {
        section("algo/call (CALL vs direct)");
        let store = social_store(cfg.nodes(50_000), 5);
        let direct_us = best_us(cfg.heavy_reps(), || algo::degree(&store, Dir::Out, None, 1));
        // The named-procedure CALL path (goes through the whole query engine), if it
        // parses; otherwise report why. Same units as `direct` so the ratio is honest.
        // THREE numbers, because two were misleading (audit item 339). `direct` returns a
        // `Vec` of degrees and constructs no row at all, while the projecting CALL emits 50,000
        // rows each carrying a NODE ELEMENT — so their ratio priced dispatch plus a per-row
        // materialization the direct call never performs, and the corpus read 69x "CALL
        // overhead". `counted` runs the same procedure through the same query engine and
        // aggregates instead of projecting, so `counted / direct` is the dispatch-and-plumbing
        // cost and `projected / counted` is what returning the elements costs.
        let projected = "CALL degree() YIELD node, degree RETURN node, degree";
        let counted = "CALL degree() YIELD node, degree RETURN count(*) AS c";
        match (
            time_query(projected, false, &store, cfg.heavy_reps()),
            time_query(counted, false, &store, cfg.heavy_reps()),
        ) {
            (Ok((proj_us, _)), Ok((cnt_us, _))) => {
                println!(
                    "{:14} {:>10} {:>10} {:>10} {:>9} {:>9}",
                    "degree", "direct_us", "counted_us", "projct_us", "dispatch", "project"
                );
                println!(
                    "{:14} {direct_us:>10.2} {cnt_us:>10.2} {proj_us:>10.2} {:>9.2} {:>9.2}",
                    "",
                    cnt_us / direct_us,
                    proj_us / cnt_us
                );
            }
            (r1, r2) => println!(
                "(CALL path n/a: {:?} / {:?})  direct={direct_us:.2} us",
                r1.err(),
                r2.err()
            ),
        }
    }
}
