//! A query that is not reported as affected must still give the same rows. Row order is not part of that.

use super::*;
use crate::exec::{run_query, try_run, Executed};
use crate::stack;
use crate::store::Builder;
use std::collections::BTreeMap;

fn stacked() -> Store {
    let mut st = Builder::default().build();
    stack::enable(&mut st).unwrap();
    st
}

fn base(st: &mut Store, text: &str) {
    stack::base_begin(st).unwrap();
    write(st, text).unwrap_or_else(|e| panic!("{text}: {e}"));
    stack::base_end(st, true, &[]).unwrap();
}

fn write(st: &mut Store, text: &str) -> Result<(), String> {
    match run_query(crate::gql::parse(text)?, st)? {
        Executed::Rows(_) => Ok(()),
        Executed::Read(_) => panic!("{text} does not write"),
    }
}

fn plan(text: &str) -> Plan {
    let parsed = if text.starts_with("g.") {
        crate::gremlin::parse(text)
    } else {
        crate::gql::parse(text)
    };
    parsed.unwrap_or_else(|e| panic!("{text}: {e}"))
}

/// The rows, sorted. A node is written with all a reader can see of it.
fn rows(st: &Store, text: &str) -> Vec<String> {
    let plan = crate::opt::optimize_indexed(plan(text), st);
    let mut v: Vec<String> = try_run(&plan, st)
        .unwrap()
        .rows
        .iter()
        .map(|r| format!("{r:?}"))
        .collect();
    v.sort();
    v
}

/// Whether `change` is reported for `text`. When it is not, the rows must be the same.
fn reports(st: &mut Store, text: &str, change: impl FnOnce(&mut Store)) -> bool {
    affected(st);
    let before = rows(st, text);
    let id = watch(st, plan(text)).unwrap_or_else(|| panic!("not watched: {text}"));
    change(st);
    let hit = affected(st);
    let after = rows(st, text);
    unwatch(st, id);
    if hit.is_empty() {
        assert_eq!(before, after, "{text}");
    }
    !hit.is_empty()
}

fn board() -> Store {
    let mut st = stacked();
    for q in [
        "INSERT (:P {id: 'p1'}), (:P {id: 'p2'}), (:U {id: 'u1'}), (:U {id: 'u2'})",
        "INSERT (:T {id: 't1', s: 'open'}), (:T {id: 't2', s: 'done'}), (:T {id: 't3', s: 'open'})",
        "MATCH (t:T {id: 't1'}), (p:P {id: 'p1'}) INSERT (t)-[:`IN`]->(p)",
        "MATCH (t:T {id: 't2'}), (p:P {id: 'p1'}) INSERT (t)-[:`IN`]->(p)",
        "MATCH (t:T {id: 't3'}), (p:P {id: 'p2'}) INSERT (t)-[:`IN`]->(p)",
        "MATCH (t:T {id: 't1'}), (u:U {id: 'u1'}) INSERT (t)-[:`BY`]->(u)",
    ] {
        base(&mut st, q);
    }
    st
}

#[test]
fn a_board_is_reported_for_its_own_tasks_only() {
    let mut st = board();
    let q = "MATCH (t:T)-[:`IN`]->(p:P {id: 'p1'}) RETURN t.id, t.s";
    let mut hit = |text: &str| reports(&mut st, q, |s| base(s, text));
    assert!(!hit("MATCH (t:T {id: 't3'}) SET t.s = 'done'"));
    assert!(!hit("INSERT (:T {id: 't4', s: 'open'})"));
    assert!(hit("MATCH (t:T {id: 't2'}) SET t.s = 'open'"));
    assert!(hit(
        "MATCH (t:T {id: 't4'}), (p:P {id: 'p1'}) INSERT (t)-[:`IN`]->(p)"
    ));
    assert!(hit("MATCH (t:T {id: 't4'}) DETACH DELETE t"));
    assert!(hit("MATCH (t:T {id: 't1'})-[e:`IN`]->() DELETE e"));
    let q = "MATCH (p:P {id: 'p1'})<-[e:`IN`]-(t:T) RETURN t.id, e.w";
    let mut hit = |text: &str| reports(&mut st, q, |s| base(s, text));
    assert!(hit("MATCH (t:T {id: 't2'})-[e:`IN`]->() SET e.w = 1"));
    assert!(!hit("MATCH (t:T {id: 't3'})-[e:`IN`]->() SET e.w = 1"));
    let q = "MATCH (t:T)-[:`IN`]->(p:P {id: 'p1'}) RETURN t.id, t.s";
    let mut hit = |text: &str| reports(&mut st, q, |s| base(s, text));
    assert!(hit("MATCH (t:T {id: 't2'}) REMOVE t:T"));
}

#[test]
fn a_start_that_comes_later_is_reported() {
    let mut st = board();
    let q = "MATCH (p:P {id: 'p9'}) RETURN p.id";
    assert!(!reports(&mut st, q, |s| base(s, "INSERT (:P {id: 'p8'})")));
    assert!(reports(&mut st, q, |s| base(s, "INSERT (:P {id: 'p9'})")));
    // By a filter with no index: a node that passes now, one that passed before, and one that never does.
    let q = "MATCH (t:T) WHERE t.s = 'open' RETURN count(*) AS n";
    let mut hit = |text: &str| reports(&mut st, q, |s| base(s, text));
    assert!(hit("MATCH (t:T {id: 't2'}) SET t.s = 'open'"));
    assert!(hit("MATCH (t:T {id: 't2'}) SET t.s = 'done'"));
    assert!(!hit("MATCH (t:T {id: 't2'}) SET t.s = 'failed'"));
    assert!(hit("MATCH (p:P {id: 'p2'}) SET p:T, p.s = 'open'"));
}

#[test]
fn guesses_are_reported_when_they_come_and_when_they_go() {
    let mut st = board();
    let q = "MATCH (t:T)-[:`IN`]->(p:P {id: 'p1'}) RETURN t.id, t.s";
    let guess = |st: &mut Store, text: &str| {
        let token = stack::begin(st).unwrap();
        stack::run(st, stack::Lang::Gql, text, Vec::new(), |_, _| Ok(())).unwrap();
        stack::end(st, true).unwrap();
        token
    };
    let mut token = 0;
    assert!(reports(&mut st, q, |s| {
        token = guess(s, "MATCH (t:T {id: 't1'}) SET t.s = 'done'");
    }));
    // Nothing says what an open guess changed since the last look, so it is reported each time.
    assert!(reports(&mut st, q, |_| ()));
    assert!(reports(&mut st, q, |s| stack::rollback(s, token).unwrap()));
    assert!(!reports(&mut st, q, |_| ()));
    assert!(!reports(&mut st, q, |s| {
        token = guess(s, "MATCH (t:T {id: 't3'}) SET t.s = 'done'");
    }));
    // A guess deletes a task, and the board is read without it. Undoing that brings back an edge of the project.
    let token = guess(&mut st, "MATCH (t:T {id: 't1'}) DETACH DELETE t");
    let all = "MATCH (p:P {id: 'p1'})<-[:`IN`]-(t) RETURN t.id";
    for q in [q, all] {
        affected(&mut st);
        assert_eq!(rows(&st, q).len(), 1);
    }
    assert!(reports(&mut st, all, |s| stack::rollback(s, token).unwrap()));
    assert!(!reports(&mut st, q, |s| base(
        s,
        "MATCH (u:U {id: 'u2'}) SET u.n = 1"
    )));
}

#[test]
fn a_write_without_a_change_list_reports_everything() {
    let mut st = Builder::default().build();
    write(&mut st, "INSERT (:P {id: 'p1'}), (:T {id: 't1'})").unwrap();
    let q = "MATCH (p:P) RETURN p.id";
    assert!(!reports(&mut st, q, |s| write(s, "INSERT (:T {id: 't2'})").unwrap()));
    assert!(reports(&mut st, q, |s| {
        let t = s.node_by_ext("t1").unwrap();
        s.set_prop(t, "x", Value::Num(1.0));
    }));
    // A copy is another graph: it has no watches of its own, and does not take its original's.
    let id = watch(&mut st, plan(q)).unwrap();
    let mut copy = st.clone();
    write(&mut copy, "MATCH (p:P) SET p.x = 1").unwrap();
    assert_eq!(affected(&mut copy), Vec::<u64>::new());
    assert_eq!(affected(&mut st), Vec::<u64>::new());
    write(&mut st, "MATCH (p:P) SET p.x = 1").unwrap();
    assert_eq!(affected(&mut st), vec![id]);
}

#[test]
fn what_is_not_understood_is_not_watched() {
    let mut st = board();
    for q in [
        "MATCH (t:T)-[:`IN`]->{1,3}(p) RETURN t.id",
        "MATCH ANY SHORTEST (t:T {id: 't1'})-[:`IN`]->*(p:P) RETURN p.id",
        "MATCH (t:T) RETURN t.id, date() AS d",
        "MATCH (t:T) SET t.s = 'x'",
        "g.V().hasLabel('T').sample(1)",
    ] {
        let watched = crate::gql::parse(q)
            .or_else(|_| crate::gremlin::parse(q))
            .ok()
            .and_then(|p| watch(&mut st, p));
        assert_eq!(watched, None, "{q}");
    }
    let many: Vec<String> = (0..=MAX_NODES)
        .map(|i| format!("(:M {{id: 'm{i}'}})"))
        .collect();
    base(&mut st, &format!("INSERT {}", many.join(", ")));
    assert_eq!(watch(&mut st, plan("MATCH (m:M) RETURN m.id")), None);
    assert_eq!(
        watch(&mut st, plan("MATCH (m:M) WHERE m.id <> 'm1' RETURN m.id")),
        watch(&mut st, plan("MATCH (m:M) WHERE m.id = 'm1' RETURN m.id")).map(|id| id - 1)
    );
    assert_eq!(
        watch(
            &mut st,
            plan("MATCH (m:M) WHERE m.id <> 'nobody' RETURN m.id")
        ),
        None
    );
}

/// A small deterministic generator, so a failing seed replays.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % n
    }
    fn pick<'a>(&mut self, of: &[&'a str]) -> &'a str {
        of[self.below(of.len() as u64) as usize]
    }
}

const IDS: u64 = 12;

fn random_node(r: &mut Rng, var: &str) -> String {
    let label = r.pick(&["", ":A", ":B", ":C", ":A|B", ":!C"]);
    let id = r.below(IDS);
    let props = match r.below(5) {
        0 | 1 => format!(" {{id: 'n{id}'}}"),
        2 => format!(" {{k: {}}}", r.below(3)),
        _ => String::new(),
    };
    format!("({var}{label}{props})")
}

fn random_hop(r: &mut Rng, var: &str) -> String {
    let t = r.pick(&["", ":R", ":S", ":R|S"]);
    match r.below(5) {
        0 | 1 => format!("-[{var}{t}]->"),
        2 | 3 => format!("<-[{var}{t}]-"),
        _ => format!("-[{var}{t}]-"),
    }
}

fn random_test(r: &mut Rng, vars: &[&str]) -> String {
    let v = r.pick(vars);
    let w = r.pick(vars);
    let n = r.below(3);
    match r.below(9) {
        0 => format!("{v}.k <> {n}"),
        1 => format!("{v}.k > {n}"),
        2 => format!("{v}.k = {w}.k"),
        3 => format!("{v}:C OR {v}.k = {n}"),
        4 => format!("{v}.k IS NULL"),
        5 => format!(
            "EXISTS {{ ({v}){}{} }}",
            random_hop(r, ""),
            random_node(r, "z")
        ),
        6 => format!(
            "COUNT {{ ({v}){}{} }} > {n}",
            random_hop(r, ""),
            random_node(r, "z")
        ),
        7 => format!("NOT {v}.id = 'n{}'", r.below(IDS)),
        _ => format!("{v}.k IN [{n}, 1]"),
    }
}

/// A query whose rows have a definite set: a `LIMIT` over a tie does not.
fn random_query(r: &mut Rng) -> String {
    let mut vars = vec!["a"];
    let mut q = format!("MATCH {}", random_node(r, "a"));
    let hops = r.below(3);
    for (n, e) in [("b", "e"), ("c", "f")].into_iter().take(hops as usize) {
        let bound = r.below(2) == 0;
        let hop = random_hop(r, if bound { e } else { "" });
        q += &hop;
        q += &random_node(r, n);
        vars.push(n);
        if bound {
            vars.push(e);
        }
    }
    let mut nodes: Vec<&str> = vars.iter().copied().filter(|v| "abc".contains(v)).collect();
    if r.below(6) == 0 {
        q += &format!(", {}", random_node(r, "d"));
        nodes.push("d");
        vars.push("d");
    }
    if r.below(2) == 0 {
        q += &format!(" WHERE {}", random_test(r, &nodes));
        if r.below(3) == 0 {
            q += &format!(" AND {}", random_test(r, &nodes));
        }
    }
    if r.below(5) == 0 {
        let from = r.pick(&nodes);
        q += &format!(
            " OPTIONAL MATCH ({from}){}{}",
            random_hop(r, ""),
            random_node(r, "o")
        );
        vars.push("o");
    }
    let v = r.pick(&vars);
    let w = r.pick(&nodes);
    q += &match r.below(8) {
        0 => " RETURN count(*) AS n".to_string(),
        1 => format!(" RETURN {v}.k AS k, count(*) AS n GROUP BY {v}.k"),
        2 => format!(" RETURN DISTINCT {v}.k AS k"),
        3 => {
            let e = vars.iter().find(|v| ["e", "f"].contains(v)).unwrap_or(&v);
            format!(" RETURN {w}.id AS i, {e}.w AS w, {e}.k AS k")
        }
        4 => format!(" RETURN {w}.id AS i, labels({w}) AS l"),
        5 => format!(" RETURN DISTINCT {w}.id AS i ORDER BY i LIMIT 2"),
        6 => format!(" RETURN sum({v}.k) AS s, max({w}.k) AS m"),
        _ => format!(
            " RETURN {w}.id AS i, COUNT {{ ({w}){}{} }} AS n",
            random_hop(r, ""),
            random_node(r, "y")
        ),
    };
    if r.below(12) == 0 {
        q = format!(
            "MATCH (a:A) RETURN a.id AS i UNION ALL MATCH {} RETURN u.id AS i",
            random_node(r, "u")
        );
    }
    q
}

fn random_write(r: &mut Rng) -> String {
    let (i, j, k) = (r.below(IDS), r.below(IDS), r.below(3));
    let l = r.pick(&["A", "B", "C"]);
    let t = r.pick(&["R", "S"]);
    match r.below(11) {
        0 | 1 => format!("INSERT (:{l} {{id: 'n{i}', k: {k}}})"),
        2 => format!("MATCH (a {{id: 'n{i}'}}) DETACH DELETE a"),
        3 | 4 => format!("MATCH (a {{id: 'n{i}'}}) SET a.k = {k}"),
        5 => format!("MATCH (a {{id: 'n{i}'}}) REMOVE a.k"),
        6 | 7 => format!("MATCH (a {{id: 'n{i}'}}), (b {{id: 'n{j}'}}) INSERT (a)-[:{t} {{id: 'e{}', w: {k}}}]->(b)", r.below(40)),
        8 => format!("MATCH (a {{id: 'n{i}'}})-[e]->() {}", r.pick(&["DELETE e", "SET e.w = 7", "SET e.w = 8", "SET e.k = 1"])),
        9 => format!("MATCH (a {{id: 'n{i}'}}) SET a:{l}"),
        _ => format!("MATCH (a {{id: 'n{i}'}}) REMOVE a:{l}"),
    }
}

#[test]
fn a_query_that_is_not_reported_gives_the_same_rows() {
    let seeds: u64 = std::env::var("LENKE_WATCH_FUZZ_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(400);
    // How often each thing happened, so that the test is known to have tested it.
    let mut seen: BTreeMap<&str, u64> = BTreeMap::new();
    for seed in 0..seeds {
        let r = &mut Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0x5EED);
        let mut st = stacked();
        stack::base_begin(&mut st).unwrap();
        for _ in 0..40 {
            let _ = write(&mut st, &random_write(r));
        }
        stack::base_end(&mut st, true, &[]).unwrap();
        if r.below(2) == 0 {
            stack::base_begin(&mut st).unwrap();
            st.create_index("k");
            st.create_range_index("k");
            stack::base_end(&mut st, true, &[]).unwrap();
        }
        let mut live: Vec<(String, Option<u64>, Vec<String>)> = (0..12)
            .map(|_| {
                let q = random_query(r);
                let was = rows(&st, &q);
                (q, None, was)
            })
            .collect();
        for l in &mut live {
            l.1 = watch(&mut st, plan(&l.0));
        }
        let mut open: Vec<u64> = Vec::new();
        for round in 0..12 {
            let mut log = Vec::new();
            for _ in 0..=r.below(3) {
                let text = random_write(r);
                let done = match r.below(10) {
                    0 | 1 => {
                        let token = stack::begin(&mut st).unwrap();
                        let ok =
                            stack::run(&mut st, stack::Lang::Gql, &text, Vec::new(), |_, _| Ok(()));
                        let keep = ok.is_ok() && r.below(4) > 0;
                        stack::end(&mut st, keep).unwrap();
                        if keep {
                            open.push(token);
                        }
                        "guess"
                    }
                    2 if !open.is_empty() => {
                        let at = r.below(open.len() as u64) as usize;
                        stack::rollback(&mut st, open.remove(at)).unwrap();
                        "rollback"
                    }
                    3 if !open.is_empty() => {
                        stack::base_begin(&mut st).unwrap();
                        let ok = write(&mut st, &text).is_ok();
                        let at = r.below(open.len() as u64) as usize;
                        stack::base_end(&mut st, ok, &[open[at]]).unwrap();
                        if ok {
                            open.remove(at);
                        }
                        "settle"
                    }
                    4 if r.below(4) == 0 => {
                        stack::next_begin(&mut st, None).unwrap();
                        // Half the nodes go, and the others get another value.
                        let half = r.below(2);
                        let items: Vec<_> = (0..IDS)
                            .filter(|i| i % 2 == half)
                            .map(|i| {
                                let k = i % 3;
                                let put = format!(r#"{{"op":"put","type":"node","id":"n{i}","labels":["A"],"properties":{{"k":{k}}}}}"#);
                                crate::ndjson::parse_json(&put).unwrap()
                            })
                            .collect();
                        stack::next_put(&mut st, &items, false).unwrap();
                        while !stack::next_sweep(&mut st, 1_000).unwrap() {}
                        stack::next_end(&mut st, &[]).unwrap();
                        "replaced"
                    }
                    n => {
                        stack::base_begin(&mut st).unwrap();
                        let ok = write(&mut st, &text).is_ok();
                        stack::base_end(&mut st, ok && n != 5, &[]).unwrap();
                        "base"
                    }
                };
                *seen.entry(done).or_default() += 1;
                log.push(format!("{done}: {text}"));
            }
            let hit = affected(&mut st);
            for l in &mut live {
                let now = rows(&st, &l.0);
                match l.1 {
                    Some(id) if !hit.contains(&id) => {
                        assert_eq!(l.2, now, "seed {seed} round {round}: {}\n{log:#?}", l.0);
                        let empty = now.is_empty();
                        let what = if empty { "skipped, no rows" } else { "skipped" };
                        *seen.entry(what).or_default() += 1;
                    }
                    Some(_) => {
                        let same = l.2 == now;
                        *seen
                            .entry(if same { "in vain" } else { "changed" })
                            .or_default() += 1;
                        l.1 = watch(&mut st, plan(&l.0));
                    }
                    None => *seen.entry("not watched").or_default() += 1,
                }
                l.2 = now;
            }
        }
    }
    println!("{seen:?}");
    if seeds >= 400 {
        for what in [
            "guess", "rollback", "settle", "replaced", "base", "skipped", "changed",
        ] {
            assert!(
                seen.get(what).copied().unwrap_or(0) > 100,
                "{what}: {seen:?}"
            );
        }
    }
}

#[test]
fn a_query_watched_inside_a_transaction_is_reported_when_that_is_rolled_back() {
    for text in [
        "MATCH (t:T {id: 't1'}) SET t.s = 'done'",
        "MATCH (t:T {id: 't1'}) DETACH DELETE t",
        "INSERT (:T {id: 't9', s: 'open'})",
        "MATCH (t:T {id: 't3'}), (p:P {id: 'p1'}) INSERT (t)-[:`IN`]->(p)",
        "MATCH (t:T {id: 't1'})-[e:`IN`]->() DELETE e",
    ] {
        let board_of = "MATCH (p:P {id: 'p1'})<-[:`IN`]-(t:T) RETURN t.id AS id, t.s AS s";
        let open = "MATCH (t:T) WHERE t.s = 'open' RETURN t.id AS id";
        for query in [board_of, open] {
            let mut st = crate::ndjson::from_ndjson(&crate::ndjson::to_ndjson(&board())).unwrap();
            let before = rows(&st, query);
            st.begin();
            write(&mut st, text).unwrap();
            let inside = rows(&st, query);
            let id = watch(&mut st, plan(query)).unwrap();
            st.rollback();
            let hit = affected(&mut st);
            assert_eq!(rows(&st, query), before);
            if inside != before {
                assert!(hit.contains(&id), "{text}: {query}");
            }
        }
    }
}

#[test]
fn nothing_is_collected_once_nothing_is_watched() {
    let mut st = board();
    let text = "MATCH (t:T {id: 't1'}) RETURN t.s AS s";
    let id = watch(&mut st, plan(text)).unwrap();
    assert!(st.is_watched());
    unwatch(&mut st, id);
    assert!(!st.is_watched());
    let id = watch(&mut st, plan(text)).unwrap();
    base(&mut st, "MATCH (t:T {id: 't1'}) SET t.s = 'x'");
    assert_eq!(affected(&mut st), [id]);
    assert!(!st.is_watched());
}

#[test]
fn a_change_to_very_many_nodes_reports_everything() {
    let mut st = board();
    let far = "MATCH (u:U {id: 'u2'}) RETURN u.id AS id";
    let insert = |from: usize, n: usize| {
        let nodes: Vec<String> = (from..from + n)
            .map(|i| format!("(:X {{id: 'x{i}'}})"))
            .collect();
        format!("INSERT {}", nodes.join(", "))
    };
    assert!(!reports(&mut st, far, |st| base(
        st,
        &insert(0, MAX_TOUCHED)
    )));
    let one_more = insert(MAX_TOUCHED, MAX_TOUCHED + 1);
    assert!(reports(&mut st, far, |st| base(st, &one_more)));
}

#[test]
fn the_command() {
    let mut st = board();
    let mut ask = |op: &str| command(&mut st, op);
    let add = |lang: &str, text: &str, rest: &str| {
        format!(r#"{{"op":"add","lang":"{lang}","text":"{text}"{rest}}}"#)
    };
    let one = "MATCH (t:T {id: $id}) RETURN t.s AS s";
    let params = r#","params":{"id":"t1"}"#;
    assert_eq!(ask(&add("gql", one, params)).unwrap(), r#"{"id":1}"#);
    assert_eq!(
        ask(&add("gremlin", "g.V('t2').values('s')", "")).unwrap(),
        r#"{"id":2}"#
    );
    for clock in [
        "MATCH (t:T {id: 't1'}) RETURN CURRENT_DATE AS d",
        "MATCH (t:T {id: 't1'}) WHERE t.due < $__now RETURN t.id AS id",
    ] {
        let now = r#","params":{"__now":1}"#;
        assert_eq!(ask(&add("gql", clock, now)).unwrap(), r#"{"id":null}"#);
    }
    assert!(ask(&add("gql", "MATCH (", "")).is_err());
    assert!(ask(r#"{"op":"what"}"#).is_err());
    assert_eq!(ask(r#"{"op":"affected"}"#).unwrap(), r#"{"ids":[]}"#);
    assert_eq!(ask(r#"{"op":"remove","id":2}"#).unwrap(), "{}");
    base(&mut st, "MATCH (t:T) SET t.s = 'x'");
    assert_eq!(
        command(&mut st, r#"{"op":"affected"}"#).unwrap(),
        r#"{"ids":[1]}"#
    );
}

#[test]
fn how_much_of_the_edges_a_query_passes() {
    // 100 nodes in a ring of :R, a hub `n0` with an :S edge from each of the others, and an index on `id`.
    let mut st = stacked();
    let nodes: Vec<String> = (0..100).map(|i| format!("(:N {{id: 'n{i}'}})")).collect();
    base(&mut st, &format!("INSERT {}", nodes.join(", ")));
    for i in 0..100 {
        let j = (i + 1) % 100;
        base(
            &mut st,
            &format!("MATCH (a:N {{id: 'n{i}'}}), (b:N {{id: 'n{j}'}}) INSERT (a)-[:R]->(b)"),
        );
        base(
            &mut st,
            &format!("MATCH (a:N {{id: 'n{i}'}}), (b:N {{id: 'n0'}}) INSERT (a)-[:S]->(b)"),
        );
    }
    let share = |text: &str| share_of_edges(&st, &crate::opt::optimize_indexed(plan(text), &st));
    let near = |text: &str, edges: f64| {
        let got = share(text) * 200.0;
        assert!((got - edges).abs() < 1e-6, "{text}: {got} edges");
    };
    near("MATCH (a:N {id: 'n5'}) RETURN a.id AS id", 0.0);
    near("MATCH (a:N) RETURN count(*) AS n", 0.0);
    near("MATCH (a:N {id: 'n5'})-[:R]->(b) RETURN b.id AS id", 2.0);
    near("MATCH (a:N {id: 'n5'})<-[:R]-(b) RETURN b.id AS id", 1.0);
    near("MATCH (a:N {id: 'n5'})-[:R]-(b) RETURN b.id AS id", 3.0);
    // The hub passes the edges of the other type as well.
    near("MATCH (a:N {id: 'n0'})<-[:R]-(b) RETURN b.id AS id", 101.0);
    // Half of the two are :R, so one node is landed on, with two edges as the average has.
    near(
        "MATCH (a:N {id: 'n5'})-[:R]->(b)-[:R]->(c) RETURN c.id AS id",
        4.0,
    );
    near(
        "MATCH (a:N {id: 'n5'}) WHERE EXISTS { (a)-[:R]->() } RETURN a.id AS id",
        2.0,
    );
    for whole in [
        "MATCH (a:N)-[:R]->(b) RETURN count(*) AS n",
        // Not all nodes pass, but only a scan can tell.
        "MATCH (a:N)-[:R]->(b) WHERE a.id <> 'n0' RETURN b.id AS id",
        "MATCH (a:N {id: 'n5'})-[:R]->{1,3}(b) RETURN count(*) AS n",
        "g.E().count()",
    ] {
        assert_eq!(share(whole), 1.0, "{whole}");
    }
}
