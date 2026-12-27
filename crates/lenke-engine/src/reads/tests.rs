//! What `reads_only` promises, checked against the answers: on a graph without the other nodes, a query it accepts must
//! answer as on the whole graph.

use super::*;
use crate::ndjson::{from_ndjson, parse_json, to_ndjson_part, Json};
use crate::store::Store;
use std::collections::BTreeMap;

fn first() -> Vec<String> {
    vec!["A".into(), "B".into()]
}

fn accepts(text: &str) -> bool {
    let plan = if text.starts_with("g.") {
        crate::gremlin::parse(text)
    } else {
        crate::gql::parse_prepared(text)
    };
    reads_only(&plan.unwrap_or_else(|e| panic!("{text}: {e}")), &first())
}

#[test]
fn what_an_app_asks_of_the_first_labels_is_accepted() {
    for text in [
        "RETURN 1 AS one",
        "MATCH (a:A) RETURN a.id",
        "MATCH (a:A {id: $id}) RETURN a",
        "MATCH (a:A|B) WHERE a.n > 1 RETURN a.id ORDER BY a.id LIMIT 5",
        "MATCH (a:A&C) RETURN count(*) AS n",
        "MATCH (a:A) WHERE a:C RETURN a.id",
        "MATCH (a:A)-[r:R]->(b:B) RETURN a.id, r.w, collect_list(b.id) AS ids",
        "MATCH (a:A)<-[:R]-(b:B)-[:S]->(c:A) RETURN DISTINCT c.id",
        "MATCH (a:A)-[:R]->(b:B), (a)-[:S]->(c:A) RETURN a.id, b.id, c.id",
        "MATCH (a:A) MATCH (b:B) WHERE a.n = b.n RETURN a.id",
        "MATCH (a:A) OPTIONAL MATCH (a)-[:R]->(b:B) RETURN a.id, b.id",
        "MATCH (a:A) OPTIONAL MATCH (b:B {n: a.n}) RETURN a.id, b.id",
        "MATCH (a:A) WHERE EXISTS { (a)-[:R]->(b:B) } RETURN a.id",
        "MATCH (a:A) RETURN a.id, COUNT { (a)-[:R]->(b:B) } AS n",
        "MATCH p = (a:A)-[:R]->(b:B) RETURN p",
        "MATCH (a:A) RETURN a.id UNION ALL MATCH (b:B) RETURN b.id",
        "g.V().hasLabel('A').values('id')",
        "g.V().hasLabel('A', 'B').count()",
        "g.V().hasLabel('A').out('R').hasLabel('B').groupCount().by('n')",
    ] {
        assert!(accepts(text), "{text}");
    }
}

#[test]
fn what_may_read_more_is_not() {
    for text in [
        "MATCH (n) RETURN n.id",
        "MATCH (a:A), (n) RETURN n.id",
        "MATCH (a:C) RETURN a.id",
        "MATCH (a:A|C) RETURN a.id",
        "MATCH (a:!C) RETURN a.id",
        "MATCH (n {id: 'x'}) RETURN n.id",
        "MATCH (a:A)-[:R]->(b) RETURN a.id",
        "MATCH (a:A)-[:R]->() RETURN count(*) AS n",
        "MATCH (a:A)-[:R]->(b)-[:R]->(c:A) RETURN a.id",
        "MATCH (a:A)-[:R]->{1,3}(b:B) RETURN a.id",
        "MATCH ()-[r:R]->() RETURN r.w",
        "MATCH (a:A) OPTIONAL MATCH (a)-[:R]->(b) RETURN b.id",
        "MATCH (a:A) OPTIONAL MATCH (b:C {n: a.n}) RETURN a.id, b.id",
        "MATCH (a:A) WHERE EXISTS { (a)-[:R]->(b) } RETURN a.id",
        "MATCH (a:A) RETURN a.id, COUNT { (a)-[:R]->() } AS n",
        "MATCH (a:A) WHERE a.n = 1 OR EXISTS { (a)-[:R]->(b:C) } RETURN a.id",
        "MATCH (a:A) RETURN a.id UNION ALL MATCH (b) RETURN b.id",
        "MATCH (a:A) RETURN a.id UNION ALL MATCH (b:C) RETURN b.id",
        "CALL pagerank() YIELD node, score RETURN score",
        "INSERT (:A {id: 'x'})",
        "MATCH (a:A) SET a.n = 1",
        "g.V().count()",
        "g.V('x').values('id')",
        "g.E().count()",
        "g.V().hasLabel('A').out('R').count()",
        "g.V().hasLabel('A', 'C').count()",
        "g.V().hasLabel('A').limit(2).out('R').limit(1).hasLabel('B')",
    ] {
        assert!(!accepts(text), "{text}");
    }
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

fn graph(r: &mut Rng) -> Store {
    let mut text = String::new();
    for i in 0..12 {
        let labels = r.pick(&[r#""A""#, r#""B""#, r#""C""#, r#""A","C""#, r#""A","B""#, ""]);
        let n = r.below(3);
        text += &format!(
            "{{\"type\":\"node\",\"id\":\"n{i}\",\"labels\":[{labels}],\"properties\":{{\"id\":\"n{i}\",\"n\":{n}}}}}\n"
        );
    }
    for i in 0..24 {
        let (a, b, t) = (r.below(12), r.below(12), r.pick(&["R", "S"]));
        text += &format!("{{\"type\":\"edge\",\"id\":\"e{i}\",\"from\":\"n{a}\",\"to\":\"n{b}\",\"labels\":[\"{t}\"],\"properties\":{{\"w\":{i}}}}}\n");
    }
    from_ndjson(&text).unwrap()
}

fn half(store: &Store, rest: bool) -> String {
    let (mut all, mut at) = (String::new(), Some(0));
    while let Some(from) = at {
        let (part, next) = to_ndjson_part(store, from, 200, Some((&first(), rest)));
        all += &part;
        at = next;
    }
    all
}

fn node(r: &mut Rng, name: &str) -> String {
    // Mostly the first labels, or nearly every query would be refused.
    let label = r.pick(&[
        ":A", ":A", ":A", ":B", ":B", ":A|B", ":A&C", ":A&!C", ":C", ":B|C", ":!C", "",
    ]);
    let props = r.pick(&["", "", "", " {n: 1}"]);
    format!("({name}{label}{props})")
}

fn chain(r: &mut Rng, names: &[&str]) -> String {
    let mut text = node(r, names[0]);
    for name in &names[1..] {
        text += r.pick(&["-[:R]->", "<-[:R]-", "-[]-", "-[:R|S]->", "-[:R]->{1,2}"]);
        text += &node(r, name);
    }
    text
}

fn gql(r: &mut Rng) -> String {
    let hops = 1 + r.below(2);
    let mut text = format!("MATCH {}", chain(r, &["a", "b"][..hops]));
    if r.below(3) == 0 {
        let from = r.below(2);
        text += &format!(", {}", chain(r, &["a", "c"][from..]));
    }
    if r.below(4) == 0 {
        text += &format!(
            " OPTIONAL MATCH (a){}{}",
            r.pick(&["-[:R]->", "<-[:S]-"]),
            node(r, "d")
        );
    }
    let inner = |r: &mut Rng| format!("(a){}{}", r.pick(&["-[:R]->", "-[:S]-"]), node(r, "x"));
    match r.below(6) {
        0 => text += &format!(" WHERE EXISTS {{ {} }}", inner(r)),
        1 => text += &format!(" WHERE NOT EXISTS {{ {} }} OR a.n = 1", inner(r)),
        2 => text += " WHERE a:A",
        3 => text += " WHERE a:A OR a.n = 0",
        4 => text += " WHERE NOT a:B",
        _ => {}
    }
    text += &match r.below(5) {
        0 => " RETURN count(*) AS n".to_string(),
        1 => " RETURN a.n AS k, count(*) AS n, max(a.id) AS m".to_string(),
        2 => format!(" RETURN a.id AS i, COUNT {{ {} }} AS n", inner(r)),
        3 => " RETURN DISTINCT a.n AS n ORDER BY n LIMIT 1".to_string(),
        _ => " RETURN a".to_string(),
    };
    text
}

fn gremlin(r: &mut Rng) -> String {
    let mut text = "g.V()".to_string();
    for _ in 0..1 + r.below(5) {
        text += r.pick(&[
            ".hasLabel('A')",
            ".hasLabel('A')",
            ".hasLabel('A','B')",
            ".hasLabel('B')",
            ".hasLabel('C')",
            ".hasLabel('B','C')",
            ".out('R')",
            ".in()",
            ".both('S')",
            ".has('n', 1)",
            ".dedup()",
            ".not(out('R'))",
            ".where(out('R').hasLabel('A'))",
            ".outE('R').inV()",
            ".optional(out('R'))",
            ".union(out('R'), in('S'))",
            ".repeat(out('R')).times(2)",
        ]);
    }
    text += r.pick(&[
        ".count()",
        ".values('id')",
        ".groupCount().by('n')",
        ".id()",
    ]);
    text
}

/// The answer as sorted rows, or the error.
fn answer(text: &str, store: &Store) -> Result<Vec<String>, String> {
    let json = if text.starts_with("g.") {
        let plan = crate::opt::optimize_indexed(crate::gremlin::parse(text)?, store);
        crate::exec::try_run_gremlin_json(&plan, store)?
    } else {
        let plan = crate::opt::optimize_indexed(crate::gql::parse(text)?, store);
        crate::exec::try_run_gql_json(&plan, store)?
    };
    let rows = match parse_json(&json)? {
        Json::Arr(rows) => rows,
        Json::Obj(mut f) => match f.pop() {
            Some((_, Json::Arr(rows))) => rows,
            _ => panic!("{json}"),
        },
        _ => panic!("{json}"),
    };
    let mut rows: Vec<String> = rows
        .iter()
        .map(|row| match row {
            // A map's entries have no order either.
            Json::Obj(f) => format!(
                "{:?}",
                f.iter()
                    .map(|(k, v)| (k, format!("{v:?}")))
                    .collect::<BTreeMap<_, _>>()
            ),
            other => format!("{other:?}"),
        })
        .collect();
    rows.sort();
    Ok(rows)
}

#[test]
fn an_accepted_query_answers_the_same_without_the_rest() {
    let (mut accepted, mut would_differ) = ([0; 2], 0);
    for seed in 0..6000 {
        let r = &mut Rng(seed * 7919 + 1);
        let whole = graph(r);
        let part = from_ndjson(&half(&whole, false)).unwrap();
        let is_gremlin = seed % 3 == 0;
        let text = if is_gremlin { gremlin(r) } else { gql(r) };
        let Ok(full) = answer(&text, &whole) else {
            continue; // not a query
        };
        let same = answer(&text, &part) == Ok(full);
        if accepts(&text) {
            accepted[usize::from(is_gremlin)] += 1;
            assert!(same, "seed {seed}: {text}");
        } else {
            would_differ += usize::from(!same);
        }
    }
    // Accepting nothing would pass, and so would a graph on which nothing differs.
    assert!(
        accepted[0] > 600 && accepted[1] > 100 && would_differ > 600,
        "{accepted:?} {would_differ}"
    );
}

#[test]
fn the_two_halves_are_the_whole() {
    for seed in 0..200 {
        let store = graph(&mut Rng(seed));
        let (one, rest) = (half(&store, false), half(&store, true));
        // The first stands alone: an edge in it has both its nodes there.
        let part = from_ndjson(&one).unwrap();
        assert_eq!(
            crate::ndjson::to_ndjson(&part).lines().count(),
            one.lines().count()
        );
        for l in one.lines().filter(|l| l.contains("\"node\"")) {
            assert!(l.contains("\"A\"") || l.contains("\"B\""), "{l}");
        }
        for l in rest.lines().filter(|l| l.contains("\"node\"")) {
            assert!(!l.contains("\"A\"") && !l.contains("\"B\""), "{l}");
        }
        let mut both: Vec<&str> = one.lines().chain(rest.lines()).collect();
        let text = crate::ndjson::to_ndjson(&store);
        let mut all: Vec<&str> = text.lines().collect();
        both.sort_unstable();
        all.sort_unstable();
        assert_eq!(both, all);
    }
}
