// Statements that write anywhere in them, in both engines: the rows, and the graph afterwards, also when the statement
// fails (item 3779). Before that item the native engine took a write only at the end of a statement.
import { describe, expect, test } from 'bun:test';

import { NATIVE_LIB, nativeReady } from '../../conformance-harness.js';
import { comparer, rowsIn } from './both-engines.js';

if (!nativeReady) {
  console.warn(`[write statements] skipping: ${NATIVE_LIB} not found`);
}

const suite = nativeReady ? describe : describe.skip;

const STATEMENTS = `
  CALL degree({writeProperty: 'deg'}) YIELD node RETURN node.deg AS d
  CALL degree({writeProperty: 'deg'}) RETURN degree AS d
  CALL degree({writeProperty: 'deg'}) YIELD degree AS z, node AS m RETURN m.deg AS d, z
  MATCH (n:B) CALL degree({writeProperty: 'deg'}) YIELD node RETURN n.id AS i, node.deg AS d
  MATCH (n:P) OPTIONAL CALL degree({writeProperty: 'deg'}) YIELD node AS q MATCH (q)-[:E]->(z) RETURN n.id AS i, z.deg AS d
  CALL degree({writeProperty: 'deg'}) YIELD node MATCH (n:P) WHERE n.deg > 2 RETURN count(*) AS c
  CALL degree({writeProperty: 'deg', nope: 1}) RETURN degree
  INSERT (:Zed) CALL degree({writeProperty: 'deg'}) RETURN count(*) AS c
  MATCH p = (a:P)-[:E]->(b) SET a.z = 1 RETURN *
  MATCH p = (a:P)-[e:E]->(b) SET a.z = 1 LET l = nodes(p) SET b.y = 2 RETURN l, p
  MATCH (a:P) LET l = [a, 1] SET a.z = 1 RETURN l
  MATCH (a:P) LET l = {m: a, k: 2} SET a.z = 1 RETURN l
  MATCH (a:P) WITH collect(a) AS l MATCH (b:P) SET b.z = 1 RETURN l
  MATCH (a:P) SET a.q = 1, a.q = 2 RETURN a.q AS q
  MATCH (a:P), (b:P) SET a.q = b.id RETURN a.id AS i
  MATCH (n:P) SET n.t = n.n MATCH (m:P) WHERE m.t > 1 RETURN m.t AS t
  MATCH (n:P) SET n.t = 1 SET n.u = n.t RETURN n.t AS t, n.u AS u
  MATCH (n:P) SET n.t = 1 WITH n WHERE n.id > 1 RETURN n.t AS t
  MATCH (n:P) SET n.t = 1 WITH count(*) AS c RETURN c
  MATCH (n:P) SET n.t = 1 LIMIT 2 RETURN n.t AS t
  MATCH (n:P) SET n.t = 1 INSERT (x:New {v: n.t}) RETURN x.v AS v
  MATCH (n:P) INSERT (x:New {v: n.n}) RETURN x.v AS v, n.id AS i
  MATCH (n:P) INSERT (:New) RETURN COUNT { MATCH (x:New) } AS c
  MATCH (n:P) INSERT (x:New {v: n.n}) SET x.w = 2 RETURN x.v AS v, x.w AS w
  MATCH (n:P) INSERT (x:New {v: n.n}) INSERT (x)-[e:MADE {k: n.k}]->(n) RETURN e.k AS k
  MATCH (n:P) INSERT (x:New {v: n.n})-[e:MADE {k: n.k}]->(n) RETURN e.k AS k, x.v AS v
  MATCH (n:P) INSERT (x:New) MATCH (x)-[:MADE]->(y) RETURN y
  MATCH (n:P) INSERT (x:New) WITH DISTINCT 1 AS one MATCH (y:New) RETURN count(*) AS c
  MATCH (n:P) INSERT (x:New) FINISH
  MATCH (n:P) SET n.t = 1 FINISH
  MATCH (n:P) FINISH
  FINISH
  INSERT (x:New {v: 1}) SET x.w = 2 RETURN x.w AS w
  INSERT (x:New {v: 1}) WITH x MATCH (y:P) RETURN x.v AS v, y.id AS i
  INSERT (x:New {v: 1}) MATCH (y:New) RETURN count(*) AS c
  INSERT (x:New {v: 1}) INSERT (y:New {v: x.v}) RETURN y.v AS v
  INSERT (x:New {v: 1}), (y:New {v: x.v}) RETURN y.v AS v
  INSERT (x:New {v: 1, w: 2})-[:M {k: x.v}]->(y:New {v: x.w}) RETURN y.v AS v
  INSERT (x:New {v: 1}) INSERT (y:New {v: x.v})
  INSERT (a:Sink {num: 42, id: 0}), (:Sink {num: 3}), (:Source {num: a.id})
  MATCH (n:P)-[e:E]->(m) DELETE e RETURN n.id AS i
  MATCH (n:P)-[e:E]->(m) DELETE e WITH n MATCH (n)-[f]->(x) RETURN count(*) AS c
  MATCH (n:P)-[e:E]->(m) DELETE e INSERT (n)-[:E2 {w: 1}]->(m) RETURN count(*) AS c
  MATCH (n:T) DETACH DELETE n INSERT (:T2) RETURN count(*) AS c
  MATCH (n:P) REMOVE n.age SET n.age2 = n.age RETURN n.age2 AS a
  MATCH (n:P) REMOVE n.age WITH n RETURN n.age AS a
  MATCH (n:P) CALL { INSERT (:Q) } RETURN count(*) AS t
  MATCH (n:P) CALL { INSERT (:Q) RETURN 1 AS z } RETURN z
  MATCH (n:P) CALL (n) { INSERT (w:W {m: n.n}) RETURN w.m AS c } RETURN n.id AS i, c
  MATCH (n:P) CALL (n) { SET n.t = n.n } RETURN n.t AS t
  MATCH (n:P) CALL (n) { SET n.t = n.n RETURN n.t AS u } RETURN u
  MATCH (n:P) CALL (n) { MATCH (n)-[e:E]->(m) DELETE e } RETURN count(*) AS c
  MATCH (n:P) CALL (n) { MATCH (n)-[e:E]->(m) DELETE e RETURN m.id AS j } RETURN j
  MATCH (n:P) CALL (n) { INSERT (w:W {m: 1}) RETURN w.m AS c UNION MATCH (n)-[:E]->(x) RETURN x.k AS c } RETURN count(*) AS t
  MATCH (n:P) CALL { CALL { INSERT (:Q) RETURN 1 AS z } RETURN 1 AS y } RETURN count(*) AS t
  MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[:E]->(m:B) SET m.q = 1 RETURN m.id AS j } RETURN n.id AS i, j
  CALL { INSERT (:Q) RETURN 1 AS z } RETURN z
  CALL { INSERT (:Q) } RETURN 1 AS x
  LET x = 5 INSERT (y:New {v: x}) RETURN y.v AS v
  FOR x IN [1,2] INSERT (y:New {v: x}) RETURN y.v AS v
  FOR x IN [1,2] INSERT (y:New {v: x}) SET y.w = x + 1 RETURN y.w AS v ORDER BY v
  OPTIONAL MATCH (n:Zip) SET n.x = 1 RETURN n
  OPTIONAL MATCH (n:Zip) INSERT (y:New {v: n.v}) RETURN y.v AS v
  MATCH (a:P), (b:P) WHERE a.n < b.n _MERGE (a)-[r:R]->(b) _ON_CREATE SET r.n = 1 _ON_UPDATE SET r.n = 100 RETURN r.n AS n
  MATCH (a:P {id: 1}), (b:P {id: 3}) _MERGE (a)-[r:ZZ]->(b) RETURN a.id AS i
  MATCH (a:P) _MERGE (x:Tag {k: a.k}) RETURN x.k AS k
  MATCH (a:P) _MERGE (x:Tag {k: a.k}) _ON_CREATE SET x.c = a.id _ON_UPDATE SET x.u = a.id RETURN x.c AS c, x.u AS u
  MATCH (a:P) _MERGE (x:Tag {k: a.k}) INSERT (a)-[:HAS]->(x) RETURN count(*) AS k
  _MERGE (x:Tag {k: 1}) _MERGE (y:Tag {k: 2}) RETURN x.k AS a, y.k AS b
  _MERGE (x:Tag {k: 1}) SET x.z = 1 RETURN x.z AS z
  _MERGE (x:Tag {k: 1}) WITH x MATCH (p:P) RETURN p.id AS i, x.k AS k
  MATCH (n:P) SET n.t = 1 RETURN n.t AS t UNION MATCH (n:P) RETURN n.id AS t
  MATCH (n:P) SET n.t = 1 RETURN n NEXT INSERT (x:New {v: n.t}) RETURN x.v AS v
  MATCH (n:P) SET n.t = 1, n.u = 2 RETURN DISTINCT n.t AS t ORDER BY t LIMIT 1
  MATCH (n:P) SET n.t = n.n RETURN sum(n.t) AS t
  MATCH (n:P) SET n:Zed MATCH (z:Zed) RETURN count(*) AS c
  MATCH (n:P) RETURN n.id AS i INSERT (:Q)
  MATCH (n:P) SET n = {a: 1} RETURN n.a AS a
  MATCH (n:P) SET n += {a: 1} RETURN n.a AS a
  MATCH (n:P) SET n.t = 1 FILTER n.id > 1 RETURN n.id AS i
  MATCH (n:P) SET n.t = 1 FOR x IN [1,2] RETURN n.id AS i, x
  MATCH (n:P) SET n.t = 1 CALL degree() YIELD node, degree RETURN count(*) AS c
  MATCH (n:P) SET n.t = 1 CALL (n) { MATCH (n)-[:E]->(m) RETURN m.id AS j } RETURN j
  MATCH (n:P) SET n.t = 1 LET y = n.t + 1 RETURN y
  MATCH (n:P) SET n.t = 1 OPTIONAL MATCH (n)-[:E]->(m:B) RETURN m.id AS j
  MATCH (n:P) SET n.t = 1 RETURN 1 / (n.id - 3) AS t
  MATCH (n:P) SET n.n = 9, n.u = n.n RETURN n.u AS u
  MATCH (a:P)-[:E]->(b) SET a.n = b.n, b.n = a.n RETURN count(*) AS c
  MATCH (n:P) LET y = n.n SET n.n = 0 RETURN y
  MATCH p = (a:P)-[:E]->(b) SET a.z = 1 RETURN p
  MATCH p = (a:P)-[:E]->(b) SET a.z = 1 RETURN path_length(p) AS l, nodes(p) AS n
  MATCH p = (a:P)-[:E]->(b) SET a.z = 1 WITH p RETURN path_length(p) AS l, nodes(p) AS n
  MATCH (a {id: 1})-[e:E]->{1,2}(b) SET b.z = 1 RETURN e
  MATCH (a {id: 1})-[e:E]->{1,2}(b) SET b.z = 1 WITH e RETURN size(e) AS s
  MATCH (a:P)-[e:E]->(b) SET e.z = a.n RETURN e.z AS z
  MATCH (a:P)-[e:E]->(b) REMOVE e.w RETURN e.w AS z
  OPTIONAL MATCH (n:Zip) INSERT (n)-[:E]->(:X)
  OPTIONAL MATCH (n:Zip) DELETE n
  OPTIONAL MATCH (n:Zip) REMOVE n.x, n:Foo
  OPTIONAL MATCH (n:Zip) SET n:Foo
  MATCH (n:P) OPTIONAL MATCH (n)-[:E]->(m:B) SET m.q = n.id RETURN m.q AS q
  MATCH (n:P) OPTIONAL MATCH (n)-[:E]->(m:B) SET m.q = n.id, n.hit = m.id RETURN m.q AS q, n.hit AS h
  MATCH (n:P) WITH collect(n) AS l FOR x IN l SET x.t = 5 RETURN x.t AS t
  MATCH (n:P) WITH collect(n) AS l LET m = l[0] SET m.t = 5 RETURN count(*) AS c
  MATCH (n:P) DETACH DELETE n INSERT (x:New {v: 1}) RETURN x.v AS v
  MATCH (n:P) DETACH DELETE n INSERT (x:New {v: 1}) RETURN n.v AS v
  MATCH (n:P)-[e:E]->(m) DELETE e RETURN e.w AS w
  MATCH (n:P) NODETACH DELETE n
  MATCH (n:P) DELETE n
  MATCH (n:P) WITH collect(n) AS l DETACH DELETE l[0]
  MATCH (n:P) INSERT (n:Foo)
  MATCH (n:P) INSERT (n {x: 1})
  INSERT (a:X)-[:E]->(b:Y)-[:E]->(a)
  INSERT (a:X)-[:E]->(a)
  INSERT (a:X {v: 1})-[e:M {k: b.v}]->(b:Y {v: a.v}), (c:Z {w: e.k}) RETURN c.w AS w
  INSERT (a:X {v: 1 + 1}) RETURN a.v AS v
  INSERT (a:X {v: 1}) RETURN a.v AS v UNION INSERT (b:X {v: 2}) RETURN b.v AS v
  MATCH (n:P) RETURN n.id AS v UNION ALL INSERT (b:X {v: 2}) RETURN b.v AS v
  INSERT (a:X {v: 1}) UNION INSERT (b:X {v: 2})
  INSERT (a:X IS Y)
  INSERT (a IS Y)
  INSERT (a:X&Y {v: 1}) RETURN labels(a) AS l
  INSERT (a:X {id: 'q'}) INSERT (b:X {id: 'q'})
  MATCH (n:P) INSERT (b:X {id: 'q'})
  _MERGE (x:Tag {k: 1, v: 2}) RETURN x.v AS v
  MATCH (a:P) _MERGE (x:Tag {k: a.k, v: a.id}) RETURN a.id AS i, x.v AS v ORDER BY i
  MATCH (a:P) _MERGE (x:Tag {k: a.k, v: a.id}) _ON_UPDATE_NOTHING RETURN a.id AS i, x.v AS v
  MATCH (a:P) _MERGE (x:Tag {k: a.k}) _ON_UPDATE SET x.u = a.id WHERE a.id > 1 RETURN x.u AS u
  MATCH (a:P) _MERGE (x:Tag {k: a.id}) _ON_CREATE SET x.k = a.id + 1 RETURN x.k AS u
  MATCH (a:P) _MERGE (x:Tag {k: a.id}) _ON_CREATE SET x:Extra, a.seen = 1 RETURN a.seen AS u
  MATCH (a:P) _MERGE (a)-[r:HAS {w: a.id}]->(a) RETURN r.w AS w
  INSERT (:Tag {k: 1}), (:Tag {k: 2}) _MERGE (x:Tag {k: 1})-[r:HAS {w: 1}]->(y:Tag {k: 2}) RETURN x.k AS a, r.w AS w, y.k AS b
  MATCH (a:P) _MERGE (a)-[r:HAS]->(y:Tag {k: 77}) RETURN 1 AS x
  MATCH (a:P) _MERGE (a) RETURN 1 AS x
  MATCH (a:P) _MERGE (a)<-[r:BACK]-(b) RETURN 1 AS x
  MATCH (a:P), (b:B) _MERGE (a)<-[r:BACK]-(b) RETURN count(r) AS x
  MATCH (a:P) _MERGE (x:Tag {k: a.k}) WITH DISTINCT x MATCH (y:Tag) RETURN count(*) AS c
  _MERGE (x:Tag {k: null}) RETURN x.k AS k
  _MERGE (x:Nokey {k: 1}) RETURN x.k AS k
  MATCH (n:P) SET n.age = null RETURN n.age AS a
  MATCH (n:P) SET n.t = 1 REMOVE n.t SET n.t = 2 RETURN n.t AS t
  MATCH (n:P) SET n.t = 1 DELETE n
  MATCH (n:P) FILTER n.id = 1 SET n.t = 1 RETURN n.t AS t
  MATCH (n:P) ORDER BY n.id LIMIT 1 SET n.t = 1 RETURN n.t AS t
  MATCH (n:P) SET n.t = 1 ORDER BY n.id DESC LIMIT 1 RETURN n.id AS t
  MATCH (n:P) SET n.t = 1 WITH n MATCH (n)-[:E]->(m) SET m.s = n.t RETURN m.s AS s, m.id AS i
  MATCH (n:P) SET n.t = 1 MATCH (n)-[:E]->(m), (q:B) RETURN m.id AS s, q.id AS i
  MATCH (n:P) SET n.t = 1 MATCH p = ANY SHORTEST (n)-[:E]->+(m) RETURN n.id AS i, m.id AS s, path_length(p) AS l
  MATCH (n:P) SET n.t = 1 WITH n WHERE EXISTS { (n)-[:E]->(m:B) } RETURN n.id AS i
  MATCH (n:P) SET n.t = COUNT { (n)-[:E]->() } RETURN n.t AS t
  MATCH (n:P) CALL (n) { MATCH (n)-[:E]->(m) SET m.c = n.id RETURN count(*) AS c } RETURN n.id AS i, c
  MATCH (n:P) CALL (n) { INSERT (x:New {v: n.id}) RETURN x } SET x.w = n.id RETURN x.v AS v, x.w AS w
  MATCH (n:P) CALL (n) { INSERT (x:New {v: n.id}) RETURN x } MATCH (y:New) RETURN count(*) AS c
  MATCH (n:P) CALL (n) { INSERT (x:New) RETURN COUNT { MATCH (y:New) } AS c } RETURN c
  MATCH (n:P) CALL { MATCH (q:B) SET q.h = 1 RETURN q.id AS qi } RETURN n.id AS i, qi
  MATCH (n:P) CALL (n) { INSERT (w:W {m: 1}) FINISH } RETURN n.id AS i
  MATCH (n:P) CALL (n) { INSERT (w:W {m: 1}) RETURN 1 / (n.id - 2) AS q } RETURN q
`
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '');

/** What each gives, so that the two engines cannot be wrong together. */
const ROWS: Record<string, readonly unknown[]> = {
  // A SET assigns everything at once; the next SET sees it.
  'MATCH (a:A)-[:E]->(b) SET a.n = b.n, b.n = a.n RETURN [a.n, b.n] AS x': [[2, 1]],
  'MATCH (n:A) SET n.t = 1 SET n.u = n.t + 1 RETURN n.u AS x': [2],
  'MATCH (n:A) SET n.n = 9, n.u = n.n RETURN n.u AS x': [1],
  // What is read after a write sees it.
  'MATCH (n:P) SET n.t = n.n MATCH (m:P) WHERE m.t > 1 RETURN m.t AS x': [2, 2, 2, 3, 3, 3],
  'MATCH (n:P) INSERT (:New) WITH DISTINCT 1 AS one MATCH (y:New) RETURN count(*) AS x': [3],
  'MATCH p = (a:A)-[:E]->(b) SET a.z = 7 RETURN nodes(p)[0].z AS x': [7],
  'MATCH (a:A) WITH collect(a) AS l MATCH (b:A) SET b.z = 7 RETURN l[0].z AS x': [7],
  // A CALL body that writes runs for every row before what follows, and a subquery in it is not remembered.
  'MATCH (n:P) CALL (n) { INSERT (x:New) RETURN x } MATCH (y:New) RETURN count(*) AS x': [9],
  'MATCH (n:P) CALL (n) { INSERT (:New) RETURN COUNT { MATCH (y:New) } AS c } RETURN c AS x': [
    1, 2, 3,
  ],
  // A procedure that stores its result.
  "CALL degree({writeProperty: 'deg'}) YIELD node RETURN node.deg AS x": [0, 3, 3, 3],
  // The new nodes are not matched in their turn.
  'MATCH (n) INSERT (:New) RETURN n.n AS x': [1, 2, 3, 4],
  // What is read of an element that is gone is null.
  "MATCH (n) DETACH DELETE n OPTIONAL CALL degree({writeProperty: 'd'}) YIELD node, degree RETURN degree AS x":
    [null, null, null, null],
  "MATCH (n) DETACH DELETE n WITH DISTINCT 1 AS one OPTIONAL CALL degree({writeProperty: 'd'}) YIELD node, degree RETURN one AS x":
    [1],
  'MATCH (a:A)-[e:E]->(b) DELETE e RETURN e.w AS x': [null],
  'MATCH (a:A)-[e:E]->(b) DELETE e WITH e RETURN e.w AS x': [null],
  'MATCH (a:A)-[e:E]->(b) DELETE e SET b.z = e.w RETURN b.z AS x': [null],
  'MATCH (a:A)-[e:E]->(b) DELETE e INSERT (x:New {w: e.w}) RETURN x.w AS x': [null],
  'MATCH (a:A)-[e:E]->(b) DETACH DELETE b WITH a, e MATCH (a) RETURN e.w AS x': [null],
};

/** Refused, or failing in a later row: nothing of it stays. */
const NOTHING_STAYS = [
  'MATCH (n:P) SET n.t = 1 RETURN 1 / 0 AS x',
  'INSERT (:New) RETURN 1 / 0 AS x',
  'MATCH (n:P) INSERT (:New) RETURN 1 / 0 AS x',
  'MATCH (n:P) CALL (n) { INSERT (:New) RETURN 1 / (n.id - 2) AS q } RETURN q AS x',
  'INSERT (:New) RETURN 1 AS x UNION ALL INSERT (:New) RETURN 1 / 0 AS x',
  'OPTIONAL MATCH (n:Zip) INSERT (n)-[:E]->(:New)',
  'MATCH (n:P) INSERT (n:New)',
  'MATCH (n:P) INSERT (n {x: 1})',
  'MATCH (n:A) DETACH DELETE n INSERT (n)-[:E]->(:New)',
  'MATCH (n:A) DETACH DELETE n INSERT (m:New) INSERT (n)-[:E]->(m)',
  'MATCH (n:A), (m:B) DETACH DELETE n INSERT (m)-[:E]->(n)',
  'INSERT (:``)',
  'INSERT (:New {`` : 1})',
];

suite('statements that write, in both engines', () => {
  test('the same rows and the same graph afterwards', () => {
    const { compare, free } = comparer();
    const differ = STATEMENTS.flatMap((q) => {
      const found = compare(q);

      return found === undefined ? [] : [`${q}\n  ${found.what}`];
    });

    free();
    expect(differ).toEqual([]);
  });

  for (const [q, values] of Object.entries(ROWS)) {
    test(q, () => {
      const sorted = (rows: unknown): unknown[] =>
        (rows as { x: unknown }[]).map((r) => r.x).sort((a, b) => (a! < b! ? -1 : 1));
      const { ts, native } = rowsIn([q]);
      expect({ ts: sorted(ts), native: sorted(native) }).toEqual({
        ts: [...values],
        native: [...values],
      });
    });
  }

  for (const q of NOTHING_STAYS) {
    test(`leaves nothing: ${q}`, () => {
      const after =
        'MATCH (n) RETURN [count(*), count(n.t), COUNT { MATCH ()-[e]->() }, COUNT { MATCH (:New) }] AS x';
      const same = [{ x: [4, 0, 9, 0] }];
      expect(rowsIn([q, after])).toEqual({ ts: same, native: same });
    });
  }
});
