//! Every graph must come back from its blocks as it was, whole and in halves, into an empty store and into one with
//! indexes. What is compared with is the NDJSON of the graph, and indexes built from nothing.

use super::super::Iv;
use super::*;
use crate::ndjson::{from_ndjson, to_ndjson};

/// All blocks of a graph, or of half of it, each of about `max` bytes.
pub(crate) fn blocks(store: &Store, max: usize, only: Option<(&[String], bool)>) -> Vec<Vec<u8>> {
    let (mut all, mut at) = (Vec::new(), Some(0));
    while let Some(from) = at {
        let (bytes, next) = block(store, from, max, only);
        all.push(bytes);
        at = next;
    }
    all
}

/// A graph of nothing but these blocks.
pub(crate) fn read(blocks: &[Vec<u8>]) -> Result<Store, String> {
    let mut store = Store::default();
    store.add_blocks(
        &blocks.concat(),
        &mut Places::default(),
        &Without::default(),
    )?;
    Ok(store)
}

pub(crate) fn sorted(store: &Store) -> Vec<String> {
    let mut lines: Vec<String> = to_ndjson(store).lines().map(str::to_string).collect();
    lines.sort();
    lines
}

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % n
    }
    fn pick<'a>(&mut self, of: &[&'a str]) -> &'a str {
        of[self.below(of.len())]
    }
}

/// `k` and `w` are mostly numbers, `s` and `t` text, and `x` is anything.
fn properties(r: &mut Rng) -> String {
    let mut out = Vec::new();
    for key in ["k", "w", "s", "t", "b", "d", "x", "rare"] {
        let kind = match key {
            _ if r.below(12) == 0 => 9,
            "k" | "w" => 0,
            "s" | "t" => 1,
            "b" => 2,
            "d" => 3,
            "x" => r.below(9),
            _ => 8,
        };
        let value = match kind {
            0 => r.pick(&["0", "-0.5", "1e300", "12345678901"]).to_string(),
            1 => format!(
                "\"{}\"",
                r.pick(&[
                    "",
                    "é🙂",
                    "short",
                    "a longer text than fits in a cell",
                    "\\u0000\\n"
                ])
            ),
            2 => r.pick(&["true", "false"]).to_string(),
            3 => r
                .pick(&[r#"{"@date":"2026-01-02"}"#, r#"{"@date":"1950-12-31"}"#])
                .to_string(),
            4 => r
                .pick(&[
                    r#"{"@datetime":"2026-01-02T03:04:05"}"#,
                    r#"{"@duration":"P1DT2H"}"#,
                ])
                .to_string(),
            5 => r.pick(&["[]", "[1,\"a\",null,[true]]"]).to_string(),
            6 => r#"{"a":1,"@@date":"no date","deep":{"b":[{}]}}"#.to_string(),
            7 | 9 => "null".to_string(),
            _ => continue,
        };
        if r.below(3) > 0 {
            out.push(format!("\"{key}\":{value}"));
        }
    }
    out.join(",")
}

fn graph(r: &mut Rng) -> Store {
    let n = r.below(40);
    let mut text = String::new();
    for i in 0..n {
        let labels = r.pick(&[r#""A""#, r#""A""#, r#""B""#, r#""C","A""#, r#""A","C""#, ""]);
        let props = properties(r);
        text += &format!("{{\"type\":\"node\",\"id\":\"node {i}\",\"labels\":[{labels}],\"properties\":{{{props}}}}}\n");
    }
    for i in 0..if n == 0 { 0 } else { r.below(90) } {
        let (a, b) = (r.below(n), r.below(n));
        let labels = r.pick(&[r#""R""#, r#""R""#, r#""S""#, r#""R","Q""#, r#""Q","R""#]);
        let props = if r.below(2) == 0 {
            properties(r)
        } else {
            String::new()
        };
        text += &format!("{{\"type\":\"edge\",\"id\":\"edge number {i}\",\"from\":\"node {a}\",\"to\":\"node {b}\",\"labels\":[{labels}],\"properties\":{{{props}}}}}\n");
    }
    let mut store = from_ndjson(&text).unwrap();
    // Slots that are empty, and some that are used again.
    for i in 0..r.below(6) {
        if let Some(node) = store.node_by_ext(&format!("node {}", r.below(40))) {
            store.delete_node(node);
            if r.below(2) == 0 {
                store.add_node(&["A"], &[("s", Value::Str("new".into()))]);
            }
        }
        let edge = store.edge_by_ext(&format!("edge number {}", i * 3));
        if let Some((e, (u, v))) = edge.and_then(|e| Some((e, store.edge_endpoints(e)?))) {
            store.delete_edge(u, v, e);
        }
    }
    store
}

/// What the store keeps beside the elements must agree with them.
fn check(store: &Store) {
    let n = store.node_count;
    assert!(store.props.values().all(|c| c.len() == n));
    let lengths = [
        store.node_ext.len(),
        store.deleted.len(),
        store.out_adj.len(),
        store.in_adj.len(),
    ];
    assert_eq!(lengths, [n; 4]);
    for (t, count) in store.recomputed_etype_counts().iter().enumerate() {
        assert_eq!(store.etype_counts.get(t).unwrap_or(&0), count);
    }
    let into: usize = store.in_adj.iter().map(Vec::len).sum();
    assert_eq!(into, store.live_edge_count());
    for (name, nodes) in &store.by_label {
        let having: Vec<u32> = (0..n as u32)
            .filter(|i| store.is_alive(*i) && store.labels_of_refs(*i).contains(&name.as_str()))
            .collect();
        assert_eq!(*nodes, having, "{name}");
    }
    for i in (0..n as u32).filter(|i| store.is_alive(*i)) {
        assert_eq!(
            store.node_by_ext(store.node_ext_id_ref(i).unwrap()),
            Some(i)
        );
        for a in store.out(i) {
            assert_eq!(store.edge_endpoints(a.eid), Some((i, a.nbr)));
            assert!(store
                .inc(a.nbr)
                .iter()
                .any(|b| b.eid == a.eid && b.nbr == i));
            assert_eq!(
                store.edge_by_ext(store.edge_ext_id_ref(a.eid).unwrap()),
                Some(a.eid)
            );
        }
    }
}

/// The indexes are what they would be if they were built now.
fn check_indexes(store: &Store) {
    let mut fresh = store.clone();
    fresh.indexes.clear();
    fresh.ranges.clear();
    fresh.create_index("k");
    fresh.create_index("x.a");
    fresh.create_range_index("s");
    fresh.create_edge_type_index();
    fresh.create_interval_index("k", "w");
    for (own, new) in store.indexes.iter().zip(&fresh.indexes) {
        assert_eq!(own.map, new.map, "{:?}", own.path);
    }
    let range = |s: &Store| {
        let map = s.ranges[0].map.iter();
        map.map(|(k, v)| (format!("{:?}", k.0), v.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(range(store), range(&fresh));
    let ids = |adj: &[Adj]| {
        let mut v: Vec<u32> = adj.iter().map(|a| a.eid).collect();
        v.sort_unstable();
        v
    };
    for i in 0..store.node_count as u32 {
        for t in 0..store.etype_ids.len() as u32 {
            assert_eq!(ids(store.out_typed(i, t)), ids(fresh.out_typed(i, t)));
        }
    }
    let (own, new) = (
        store.interval.as_ref().unwrap(),
        fresh.interval.as_ref().unwrap(),
    );
    let eids = |by: &[Vec<Iv>]| -> Vec<Vec<u32>> {
        let list = |l: &Vec<Iv>| l.iter().map(|iv| iv.eid).collect();
        by.iter().map(list).collect()
    };
    assert_eq!(eids(&own.by_lo), eids(&new.by_lo));
    assert_eq!(eids(&own.by_hi), eids(&new.by_hi));
}

#[test]
fn a_graph_comes_back_from_its_blocks() {
    let first = ["B".to_string(), "C".to_string(), "none".to_string()];
    let (mut kinds, mut most) = ([0; 6], 0);
    for seed in 0..600 {
        let mut r = Rng(seed);
        let store = graph(&mut r);
        let want = sorted(&store);
        for max in [1, 300, 1 << 20] {
            let all = blocks(&store, max, None);
            most = most.max(all.len());
            let mut back = read(&all).unwrap();
            check(&back);
            assert_eq!(sorted(&back), want, "seed {seed}");
            let mut step = 0;
            while !back.tidy(step) {
                step += 1;
                // Half of it must not be read. The second time around it was there already.
                assert_eq!(back.csr_fresh, step >= CSR_STEPS);
            }
            back.tidy(0);
            assert!(!back.csr_fresh);
            back.rebuild_csr();
            assert!(back.csr_fresh && back.edge_num_fresh);
            check(&back);
            assert_eq!(sorted(&back), want, "seed {seed}, tidied");
            for c in back.props.values() {
                kinds[match c {
                    Column::Num { .. } => 0,
                    Column::Str { .. } => 1,
                    Column::Dict { .. } => 2,
                    Column::Bool { .. } => 3,
                    Column::Temporal { .. } => 4,
                    Column::Gen { .. } => 5,
                }] += 1;
            }

            // Written from the columns it has now, and in two halves, the second into a store with indexes.
            let half = |rest| blocks(&back, max, Some((&first, rest)));
            let mut two = read(&half(false)).unwrap();
            let is_first = |l: &&String| l.contains("\"labels\":[\"B\"") || l.contains("\"C\"");
            let nodes = want.iter().filter(|l| l.contains("\"type\":\"node\""));
            assert_eq!(two.live_node_count(), nodes.filter(is_first).count());
            let indexed = r.below(2) == 0;
            if indexed {
                two.create_index("k");
                two.create_index("x.a");
                two.create_range_index("s");
                two.create_edge_type_index();
                two.create_interval_index("k", "w");
            }
            two.rebuild_csr(); // which has to be undone
            two.rebuild_edge_num();
            let mut places = Places::default();
            for b in half(true) {
                two.add_blocks(&b, &mut places, &Without::default())
                    .unwrap();
            }
            assert!(!two.csr_fresh && !two.edge_num_fresh);
            check(&two);
            assert_eq!(sorted(&two), want, "seed {seed}, two halves");
            if indexed {
                check_indexes(&two);
            }
        }
    }
    assert!(
        kinds.iter().all(|k| *k > 100) && most > 50,
        "{kinds:?} {most}"
    );
}

/// What changed since the blocks were written must stay as it is now, and deleted nodes must not get their edges back.
#[test]
fn what_is_newer_stays() {
    for seed in 0..600 {
        let mut r = Rng(seed);
        let store = graph(&mut r);
        let id = |line: &String| {
            let rest = line.split("\"id\":\"").nth(1).unwrap();
            rest.split('"').next().unwrap().to_string()
        };
        let lines = sorted(&store);
        let (nodes, edges): (Vec<_>, Vec<_>) =
            lines.iter().partition(|l| l.contains("\"type\":\"node\""));
        let mut some = |of: &[&String]| -> Vec<String> {
            let some = of.iter().filter(|_| r.below(4) == 0);
            some.map(|l| id(l)).collect()
        };
        let (newer, dead, moved) = (some(&nodes), some(&nodes), some(&edges));
        // The newer ones are there, without any property. Some of the dead are among them, so they were made again.
        let text = |id: &String| {
            format!("{{\"type\":\"node\",\"id\":\"{id}\",\"labels\":[],\"properties\":{{}}}}\n")
        };
        let mut back = from_ndjson(&newer.iter().map(text).collect::<String>()).unwrap();
        // Looking for an edge makes the store remember them by id.
        let by_id = r.below(2) == 0;
        if by_id {
            assert_eq!(back.edge_by_ext("edge number 1"), None);
        }
        let without = Without {
            nodes: newer.iter().cloned().collect(),
            edges: moved.iter().cloned().collect(),
            gone: dead.iter().cloned().collect(),
        };
        let mut places = Places::default();
        for b in blocks(&store, 300, None) {
            back.add_blocks(&b, &mut places, &without).unwrap();
        }
        check(&back);
        let mut want: Vec<String> = newer.iter().map(|id| text(id).trim().to_string()).collect();
        want.extend(
            nodes
                .iter()
                .filter(|l| !newer.contains(&id(l)))
                .map(|l| (*l).clone()),
        );
        let end = |l: &str, key: &str| {
            let rest = l.split(&format!("\"{key}\":\"")).nth(1).unwrap();
            rest.split('"').next().unwrap().to_string()
        };
        want.extend(
            edges
                .iter()
                .filter(|l| {
                    !moved.contains(&id(l))
                        && !dead.contains(&end(l, "from"))
                        && !dead.contains(&end(l, "to"))
                })
                .map(|l| (*l).clone()),
        );
        want.sort();
        let plain = |l: &String| {
            let mut l = l
                .replace(",\"properties\":{}", "")
                .replace(",\"labels\":[]", "");
            l.retain(|c| c != ' ');
            l
        };
        let got: Vec<String> = sorted(&back).iter().map(plain).collect();
        let mut want: Vec<String> = want.iter().map(plain).collect();
        want.sort();
        let mut got = got;
        got.sort();
        assert_eq!(got, want, "seed {seed}");
    }
}

/// Blocks can be damaged only by a mistake, because the saved file is authenticated. It must still be an error and not
/// a crash, or a graph that is much too big.
#[test]
fn a_damaged_block_is_an_error() {
    let (mut errors, mut fine) = (0, 0);
    for seed in 0..20_000 {
        let mut r = Rng(seed);
        let good = blocks(&graph(&mut Rng(seed % 40)), 600, None).concat();
        let mut bad = good.clone();
        let at = r.below(bad.len());
        match r.below(3) {
            0 => bad[at] ^= 1 << r.below(8),
            1 => bad.truncate(at),
            _ => bad[at] = [0, 1, 2, 3, 0xff][r.below(5)],
        }
        match read(&[bad]) {
            Ok(store) => {
                drop(sorted(&store));
                fine += 1;
            }
            Err(e) => {
                assert!(!e.is_empty());
                errors += 1;
            }
        }
    }
    assert!(errors > 7_000 && fine > 1_500, "{errors} {fine}");
}

#[test]
fn what_no_writer_makes_is_refused() {
    let store =
        from_ndjson(r#"{"type":"node","id":"a","labels":["T"],"properties":{"kk":1}}"#).unwrap();
    let good = blocks(&store, 100, None).concat();
    assert!(read(std::slice::from_ref(&good)).is_ok());
    let mut longer = good.clone();
    longer.push(0);
    longer[0] += 1; // the length of the first block, which has this node
    assert!(read(&[longer]).err().unwrap().contains("left over"));
    let at = good.windows(2).position(|w| w == b"kk").unwrap();
    let mut key = good;
    // An empty one.
    key[at - 4] = 0;
    key.drain(at..at + 2);
    key[0] -= 2;
    assert!(read(&[key]).err().unwrap().contains("must be non-empty"));
}

#[test]
fn edges_are_kept_by_id_from_the_first() {
    let edge = r#"{"type":"edge","id":"e","from":"a","to":"a","labels":["R"]}"#;
    let node = r#"{"type":"node","id":"a","labels":["T"]}"#;
    let add = |store: &mut Store, text: &str| {
        let all = blocks(&from_ndjson(text).unwrap(), 100, None).concat();
        store.add_blocks(&all, &mut Places::default(), &Without::default())
    };
    let mut store = Store::default();
    store.keep_edge_ids();
    add(&mut store, &[node, edge].join("\n")).unwrap();
    assert_eq!(store.edge_ids().unwrap().map.len(), 1);
    assert_eq!(store.edge_by_ext("e"), Some(0));

    // A new base over an empty one does it.
    let mut stacked = Store::default();
    crate::stack::enable(&mut stacked).unwrap();
    crate::stack::next_begin(&mut stacked, Some(Without::default())).unwrap();
    let all = blocks(&store, 100, None).concat();
    crate::stack::next_add(&mut stacked, &all).unwrap();
    crate::stack::next_end(&mut stacked, &[]).unwrap();
    assert!(stacked.edge_ids().is_some());

    // It would be only half of them.
    let mut later = from_ndjson(&[node, edge].join("\n")).unwrap();
    later.keep_edge_ids();
    assert!(later.edge_ids().is_none());

    let mut store = Store::default();
    store.keep_edge_ids();
    let error = add(&mut store, &[node, edge, edge].join("\n")).unwrap_err();
    assert!(error.contains("there twice"), "{error}");
    // One that was so before does not make every later edge an error.
    let other = [node, edge]
        .join("\n")
        .replace("\"a\"", "\"b\"")
        .replace("\"e\"", "\"f\"");
    add(&mut store, &other).unwrap();
    assert!(store.edge_by_ext("f").is_some());
}

#[test]
fn a_light_copy_answers_the_same() {
    let mut store = graph(&mut Rng(3));
    store.create_index("k");
    store.create_range_index("s");
    store.create_edge_type_index();
    store.create_interval_index("k", "w");
    store.rebuild_csr();
    assert!(store.live_edge_count() > 0 && store.edge_by_ext("none").is_none());
    let mut light = store.clone_as(true);
    assert!(light.interval_index_keys().is_none() && light.edge_ids().is_none());
    check(&light);
    assert_eq!(sorted(&light), sorted(&store));
    assert!(!light.index_on_base("k") && !light.is_range_indexed("s"));
}

#[test]
fn a_block_has_about_the_size_that_is_asked_for() {
    let line = |i: usize, props: &str| {
        format!(
            "{{\"type\":\"node\",\"id\":\"n{i}\",\"labels\":[\"T\"],\"properties\":{{{props}}}}}\n"
        )
    };
    let long = format!(
        "\"s\":\"{}\",\"x\":[\"{}\"]",
        "a".repeat(500),
        "b".repeat(500)
    );
    let mut text: String = (0..2000).map(|i| line(i, &long)).collect();
    for i in 0..5000 {
        let (a, b) = (i % 1999, i % 2000);
        text += &format!("{{\"type\":\"edge\",\"id\":\"e{i}\",\"from\":\"n{a}\",\"to\":\"n{b}\",\"labels\":[\"R\"],\"properties\":{{{long}}}}}\n");
    }
    let store = from_ndjson(&text).unwrap();
    let all = blocks(&store, 100_000, None);
    let sizes: Vec<usize> = all.iter().map(Vec::len).collect();
    assert!(sizes.iter().all(|s| *s < 110_000), "{sizes:?}");
    assert!(
        sizes.iter().filter(|s| **s < 90_000).count() <= 2,
        "{sizes:?}"
    );
    // Looking for the wanted nodes ends as well.
    let text: String = (0..SLOTS as usize * 2 + 1).map(|i| line(i, "")).collect();
    let store = from_ndjson(&text).unwrap();
    let none = blocks(&store, usize::MAX, Some((&["no".to_string()], false)));
    assert_eq!(none.len(), 6);
    assert_eq!(read(&none).unwrap().node_count(), 0);
}
