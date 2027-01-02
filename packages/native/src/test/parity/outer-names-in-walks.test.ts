// Conditions inside a repeated part of a pattern, `-[e:E WHERE …]->{1,5}` and `((x)-[e:E]->(y) WHERE …){1,2}`, that read
// names from outside it: its start, an earlier pattern or statement, a LET value (item 3779). The native engine refused
// most of them, and found nothing for some. The TypeScript engine ignored a repetition's WHERE where the path had a name.
import { describe, expect, test } from 'bun:test';

import { NATIVE_LIB, nativeReady } from '../../conformance-harness.js';
import { comparer, rowsIn } from './both-engines.js';

if (!nativeReady) {
  console.warn(`[outer names in walks] skipping: ${NATIVE_LIB} not found`);
}

const suite = nativeReady ? describe : describe.skip;

const QUERIES = `
  MATCH (a)((x)-[:E]->(y) WHERE EXISTS { (y)-[:E]->() }){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)((x)-[:E]->(y) WHERE COUNT { (x)-[:E|R]->() } > 1){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)((x)-[e:E WHERE EXISTS { (y)-[:E]->() }]->(y)){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)((x)-[:E]->{1,2}(y) WHERE y.n > a.n){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)((x)-[:E]->{1,2}(y) WHERE y.n > 2){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)((x)-[:E]->{1,2}(y) WHERE EXISTS { (y)-[:E]->() }){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)(((x)-[:E]->(y) WHERE y.n > a.n){1,2}){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)-[e:E WHERE e.w > a.n]->{1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (a)-[e:E WHERE EXISTS { (a)-[:R]->() }]->{1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:P), (a)-[e:E WHERE e.w > q.n]->{1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:P)-[:E]->(a)-[e:E WHERE e.w > q.n]->{1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:P)-[:E]->(a)((x)-[e:E]->(y) WHERE e.w > q.n){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:P)-[:E]->(a)((x)-[e:E {w: q.n}]->(y)){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:P)-[:E]->(a)((x)-[e:E]->(y) WHERE e.w > q.n)+(z) RETURN a.n AS a, z.n AS z
  MATCH p = (a)((x)-[e:E]->(y) WHERE e.w > a.n){1,2}(z) RETURN path_length(p) AS l
  MATCH (a)((x)-[e:E]->(y) WHERE e.w > a.n){1,2}(z) RETURN count(*) AS l
  MATCH (a)((x)-[e:E]->(y) WHERE a.n < 2){1,2}(z) RETURN count(*) AS l
  MATCH (a)((x)-[e:E]->(y) WHERE a.n < 2){0,2}(z) RETURN a.n AS a, count(*) AS l GROUP BY a.n
  MATCH (q) MATCH (a)((x)-[e:E]->(y) WHERE q.n < 2){0,2}(z) RETURN count(*) AS l
  MATCH (q), (a)((x)-[e:E]->(y) WHERE q.n < x.n){0,2}(z) RETURN count(*) AS l, max(q.n) AS m
  LET q = 2 MATCH (a)((x)-[e:E]->(y) WHERE q < x.n){0,2}(z) RETURN count(*) AS l
  MATCH (q) RETURN q.n AS n, COUNT { (a)((x)-[e:E]->(y) WHERE q.n < x.n){1,2}(z) } AS l
  MATCH (q) RETURN q.n AS n, COUNT { (q)((x)-[e:E]->(y) WHERE q.n < y.n){1,2}(z) } AS l
  MATCH (q) OPTIONAL MATCH (a)((x)-[e:E]->(y) WHERE q.n > y.n){1,2}(z) RETURN count(*) AS l, count(z) AS m
  MATCH p2 = (n1) WHERE EXISTS { (n1)-[e3:KNOWS WHERE e3.w > path_length(p2)]-(n4:A) } RETURN n1.n AS a
  MATCH p2 = (n1) WHERE EXISTS { (n1)-[e3:KNOWS]-(n4:A) WHERE e3.w > path_length(p2) } RETURN n1.n AS a
  MATCH p2 = (n1)-[:E]->() WHERE EXISTS { (n1 WHERE n1.n > path_length(p2)) } RETURN n1.n AS a
  MATCH p2 = (n1)-[:E]->() WHERE EXISTS { (n1)-[:E]->(m) WHERE m.n > path_length(p2) } RETURN n1.n AS a
  MATCH p2 = (n1)-[:E]->() RETURN COUNT { (n1)-[:E]->(m WHERE m.n > path_length(p2)) } AS a
  MATCH p2 = (n1), (n1 {n: 1})((x3)-[g4:E|R]->(y5) WHERE x3.n > path_length(p2)){1,2}(z) RETURN z.n AS z
  MATCH p2 = (n1)-[:E]->() MATCH (q)((x3)-[g4:E|R]->(y5) WHERE x3.n > path_length(p2)){1,2}(z) RETURN z.n AS z
  MATCH p2 = (n1)-[:E]->() MATCH (q)((x3)-[g4:E|R]->(y5) WHERE size(nodes(p2)) = 2){1,2}(z) RETURN z.n AS z
  MATCH p2 = ANY (n1)-[:E|R]->{1,2}(n2) WHERE EXISTS { (n2)-[:E]->(m) WHERE m.n > path_length(p2) } RETURN n1.n AS a, n2.n AS b
  MATCH ANY (a)((x)-[e:E|R]->(y) WHERE e.w > 1){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH p = ANY (a)((x)-[e:E|R]->(y) WHERE x.n > 1){1,2}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:A) MATCH ANY SHORTEST (a)-[e:E|R WHERE e.w > q.n]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH ANY SHORTEST (a)-[e:E|R WHERE e.w > a.n]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH ANY (a)-[e:E|R WHERE e.w > a.n]->{1,3}(z) RETURN a.n AS a, z.n AS z
  LET t = 2 MATCH p = ANY SHORTEST (a)-[e:E|R WHERE e.w >= t]->{1,3}(z) RETURN a.n AS a, z.n AS z
  LET t = 2 MATCH SHORTEST 2 (a)-[e:E|R WHERE e.w >= t]->{1,3}(z) RETURN a.n AS a, z.n AS z
  LET t = 2 MATCH (a)-[e:E WHERE e.w >= t]->{1,3}(z) RETURN a.n AS a, z.n AS z
  LET t = [1,2] MATCH (a)-[e:E WHERE e.w IN t]->{1,3}(z) RETURN a.n AS a, z.n AS z
  LET t = {k: 2} MATCH (a)-[e:E WHERE e.w = t.k]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:A) MATCH (a)-[e:E WHERE PROPERTY_EXISTS(q, n)]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:A) MATCH (a)-[e:E WHERE q:B]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:A) MATCH (a)-[e:E WHERE q:A]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH (q:A) MATCH (a)((x)-[e:E]->(y) WHERE x = q){1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH (q)-[:E]->(a)-[e:E WHERE e.w > q.n]->*(z) RETURN a.n AS a, z.n AS z
  MATCH p = (q)-[:E]->(a)-[e:E WHERE e.w > q.n]->{1,2}(z) RETURN path_length(p) AS l
  MATCH ANY (a)-[e:E|R]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH ANY (a)((x)-[e:E|R]->(y)){1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH ANY (a)((x)-[:E]->()-[:R]->(y)){1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH ANY (a)((x)-[:E|R]->()-[:E|R]->(y)){1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH SHORTEST 2 (a)-[e:E|R]->{1,3}(z) RETURN a.n AS a, z.n AS z
  MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2), (n1)-[:!E]->(n3) OPTIONAL CALL (n1, n2, n3) { MATCH (:Post) RETURN n2.n AS v4 } RETURN n1.n AS a, v4
  MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2), (n1)-[:!E]->(n3) OPTIONAL CALL (n1, n2, n3) { MATCH (:Post) RETURN n2.n AS v4 } RETURN 3 AS a
  MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2), (n1)-[:!E]->(n3) OPTIONAL CALL (n1, n2, n3) { MATCH (:Post) RETURN n2.n AS v4 } RETURN DISTINCT 3 AS a
  MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2), (n1)-[:!E]->(n3) RETURN DISTINCT 3 AS a
  MATCH (n1)<-[:KNOWS]-(n2), (n1)-[:E]->(n3) OPTIONAL CALL (n2) { MATCH (:D) RETURN n2.n AS v4 } RETURN DISTINCT 3 AS a
  MATCH (n1:P) OPTIONAL CALL (n1) { MATCH (:D) RETURN n1.n AS v4 } RETURN DISTINCT 3 AS a
  MATCH (n1:P) CALL (n1) { MATCH (:D) RETURN n1.n AS v4 } RETURN DISTINCT 3 AS a
  MATCH (n1:P) OPTIONAL CALL (n1) { MATCH (:Nope) RETURN n1.n AS v4 } RETURN DISTINCT 3 AS a
  MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2), (n1)-[:E]->(n3) RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS {w: n1.k}]-(n2), (n1)-[:E]->(n3) RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS WHERE e.w = n1.k]-(n2), (n1)-[:E]->(n3) RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS]-(n2), (n1)-[:E]->(n3) WHERE e.w = n1.k RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS]-(n2), (n1)-[f:E]->(n3) WHERE e.w = n1.k RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS]-(n2), (n1)-[:E]->(n3) WHERE e.w = 1 RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS]-(n2), (n1)-[:!E]->(n3) WHERE e.w = n1.k RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS]-(n2), (n1)-[:!E]->(n3) WHERE e.w = 1 RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[e:KNOWS]-(n2), (n1)-[:!E]->(n3) RETURN n1.n AS a, n3.n AS b
  MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2) RETURN n1.n AS a
  MATCH (n2)-[:KNOWS {w: n1.k}]->(n1)-[:E]->(n3) RETURN n1.n AS a, n3.n AS b
`
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '');

/** What each gives, so that the two engines cannot be wrong together. `E` is 1 to 2 to 3 to 4, its `w` the start's `n`. */
const VALUES: Record<string, readonly unknown[]> = {
  'LET t = 2 MATCH (a)-[e:E WHERE e.w >= t]->{1,5}(b) RETURN a.n * 10 + b.n AS x': [23, 24, 34],
  'MATCH (a)((x)-[:E]->(y) WHERE a.n < 3){1,2}(z) RETURN a.n * 10 + z.n AS x': [12, 13, 23, 24],
  'MATCH (a)(((x)-[:E]->(y) WHERE y.n > a.n){1,1}){1,2}(z) RETURN a.n * 10 + z.n AS x': [
    12, 13, 23, 24, 34,
  ],
  'MATCH (q:B), (a)-[e:E WHERE e.w >= q.n]->{1,2}(z) RETURN a.n * 10 + z.n AS x': [23, 24, 34],
  'MATCH ANY SHORTEST (a)-[e:E WHERE e.w >= a.n]->{1,3}(z) RETURN a.n * 10 + z.n AS x': [
    12, 13, 14, 23, 24, 34,
  ],
  // `b` is the first pattern's, though the walk ends at it.
  'MATCH (b) MATCH (a)-[e:E WHERE e.w < b.n]->{1,2}(b) RETURN a.n * 10 + b.n AS x': [
    12, 13, 23, 24, 34,
  ],
  // A repetition's own WHERE, and its variables, where the path has a name or a selector.
  'MATCH p = (a)((x)-[e:E]->(y) WHERE x.n > 1){1,2}(z) RETURN path_length(p) AS x': [1, 1, 2],
  'MATCH ANY (a)((x)-[e:E|KNOWS]->(y) WHERE x.n > 1){1,2}(z) RETURN a.n * 10 + z.n AS x': [
    23, 24, 34,
  ],
  'MATCH ANY (a:A)((x)-[e:E|KNOWS]->(y)){1,2}(z) RETURN size(e) * 10 + z.n AS x': [12, 23],
  'MATCH (a)((x)-[:R]->(y)){3}(a) RETURN a.n AS x': [1, 2, 3],
  // The mode of a pattern is its own: 1 to 2 to 3 to 1 is a trail, and not acyclic.
  'MATCH ACYCLIC (a:A)-[:R]->{1}(b), (a)-[:R]->{3}(c) RETURN c.n AS x': [1],
  // Patterns that read each other's variables, in whatever order.
  'MATCH (n1)<-[:KNOWS {w: n1.k}]-(n2), (n1)-[:E]->(n3) RETURN n1.n * 10 + n3.n AS x': [23, 34],
  'MATCH (a), (b {n: a.n}) RETURN b.n AS x': [1, 2, 3, 4],
  'MATCH (a {n: b.n}), (b {k: a.k}) RETURN a.n AS x': [1, 2, 3, 4],
  // Nothing found: null, and null is no node and equals nothing.
  'MATCH (n:P) OPTIONAL CALL (n) { MATCH (:Nope) RETURN 5 AS c } RETURN c AS x': [null, null, null],
  'OPTIONAL MATCH (z:Nope) MATCH (z) RETURN count(*) AS x': [0],
  'MATCH (n:P) OPTIONAL MATCH (m:Post {zz: n.zz}) RETURN m.n AS x': [null, null, null],
  // Paths and LET values read further on.
  'MATCH p = (n:B) WHERE EXISTS { (n)-[e:E WHERE e.w > path_length(p)]->() } RETURN n.n AS x': [2],
  'MATCH p = (a:A)-[:E]->(b) WITH p, count(*) AS c RETURN path_length(p) + c AS x': [2],
  'MATCH p = (a:A)-[:E]->(b), (b)-[:E]->(c) RETURN path_length(p) AS x': [1],
  'MATCH (a:P) LET l = a.n MATCH (a)((x)-[:E]->(y)){1}(z) RETURN size(x) + l AS x': [2, 3, 4],
  'MATCH (a:P) LET t = a.n RETURN COUNT { MATCH (m:P) WHERE m.n > t } AS x': [0, 1, 2],
  'MATCH (a:A), (c:C) OPTIONAL MATCH (a)-[:E]->(c) RETURN c.n AS x': [3],
  'MATCH (n:P) RETURN DISTINCT count(*) AS x GROUP BY n.k': [1, 2],
  'MATCH (b:P WHERE EXISTS { (b)-[:LIKES]->() }) RETURN b.n AS x': [3],
  // The same inside a subquery, with the outer row on either side, and where some rows find nothing.
  'LET t = 2 MATCH (a)-[e:E WHERE e.w >= t]->{1,5}(b) RETURN b.n * t AS x': [6, 8, 8],
  'MATCH (a:B) LET t = a.n MATCH (b)-[e:E WHERE e.w >= t]->{1,2}(c) RETURN c.n * t AS x': [6, 8, 8],
  'MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[:LIKES]->(m) RETURN m } RETURN m.n AS x': [
    null,
    null,
    4,
  ],
  'MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[:Nope]->(m) RETURN m } RETURN m.n AS x': [
    null,
    null,
    null,
  ],
  'MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[e:LIKES]->(m) RETURN e, m } OPTIONAL MATCH (m)-[:E]->(z) RETURN z.n AS x':
    [null, null, null],
  'MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[:Nope]->(m) RETURN m } MATCH (m) RETURN count(*) AS x':
    [0],
  'MATCH (q:P) MATCH (a)-[e:E WHERE e.w > q.n]->{1}(z) RETURN z.n AS x': [3, 4, 4],
  'MATCH (q:P) CALL (q) { MATCH (a)-[e:E WHERE e.w > q.n]->{1}(z) RETURN z } RETURN z.n AS x': [
    3, 4, 4,
  ],
  'MATCH (q:P) CALL (q) { MATCH (a)-[e:E WHERE e.w > q.n]->{1}(z) MATCH (z)-[:E]->(y) RETURN y } RETURN y.n AS x':
    [4],
  'OPTIONAL MATCH (z:Nope) MATCH (z)((x)-[:E]->(y)){0,1}(b) RETURN count(*) AS x': [0],
  'OPTIONAL MATCH (z:Nope) MATCH (z)-[:E]->(b)((x)-[:E]->(y)){0,1}(c) RETURN count(*) AS x': [0],
  'MATCH (a)((x)-[:E]->(y)){1}(b) MATCH (a)((x)-[:E]->(y)){1}(c) RETURN c.n AS x': [2, 3, 4],
  'MATCH (a:C) RETURN VALUE { MATCH (q)-[e:E]->{2}(a) RETURN e[0].w } AS x': [1],
  'MATCH (a:C) RETURN COUNT { MATCH (q)-[e:E WHERE e.w >= q.n]->{1,2}(a) } AS x': [2],
  'MATCH (a:P) RETURN COUNT { MATCH (q)-[e:E WHERE q.n = 1]->{1,2}(a) } AS x': [0, 1, 1],
  'MATCH (a:B) RETURN COUNT { MATCH (q)-[:E]->(a)-[e:E WHERE e.w > q.n]->{1,2}(z) } AS x': [2],
  'MATCH (a:B) RETURN COUNT { MATCH (q)-[:E]->(a)-[e:E WHERE e.w < q.n]->{1,2}(z) } AS x': [0],
  'MATCH (a:A) CALL (a) { MATCH (a)((x)-[:E]->(y)){1}(z) RETURN x[0].n AS v UNION ALL MATCH (b:B), (c:C) RETURN c.n AS v } RETURN v AS x':
    [1, 3],
  'MATCH (a:A) CALL (a) { MATCH (a)((x)-[:E]->(y)){1}(z) RETURN size(x) AS v UNION ALL MATCH (a)-[:E]->(x)-[:E]->(z) RETURN z.n * 10 + x.n AS v } RETURN v AS x':
    [1, 32],
  'MATCH (a:A) CALL (a) { MATCH (a)((x)-[g:E]->(y)){1}(z) RETURN z AS v UNION ALL MATCH (a)-[:E]->(x), (q:C), (w:B) RETURN w AS v } RETURN v.n AS x':
    [2, 2],
  'MATCH (a:A) CALL (a) { MATCH p = (a)-[:E]->(z) RETURN path_length(p) AS v UNION ALL MATCH (x:C), (y:B) RETURN x.n + y.n AS v } RETURN v AS x':
    [1, 5],
  'MATCH (a:P) RETURN LET t = a.n IN COUNT { MATCH (x)-[e:E WHERE e.w >= t]->{1,2}(y) } END AS x': [
    1, 3, 5,
  ],
  'MATCH ANY SHORTEST (a)-[:E {w: a.n}]->{1,2}(z:Post) RETURN z.n AS x': [4],
  'MATCH ANY (a:A)((x)-[e:E|KNOWS]->(y)){2}(z) RETURN size(e) * 10 + z.n AS x': [23],
  'MATCH ANY (a:A)-[e:E|R]->{1,5}(z WHERE size(e) = 4) RETURN z.n AS x': [2],
  'MATCH (a)-[:E]->(b), (x)-[:KNOWS {w: x.n}]->(b) RETURN x.n AS x': [1, 2],
  // A later pattern binds what a repeated part reads.
  'MATCH (b)-[e:E WHERE e.w < a.n]->{1,2}(a), (a:C) RETURN b.n AS x': [1, 2],
  'MATCH (b)-[e:E WHERE e.w < a.n]->{1,2}(a), (a:C)-[:E]->(z) RETURN b.n AS x': [1, 2],
  'MATCH (b)-[e:E WHERE e.w < q.n]->{1,2}(a), (q:C) RETURN b.n * 10 + a.n AS x': [12, 13, 23],
  'MATCH p = (b)-[e:E WHERE e.w < q.n]->{1,2}(a), (q:C) RETURN path_length(p) AS x': [1, 1, 2],
  'MATCH (z:A), (b)((x)-[:E]->(y) WHERE y.n < q.n){1,2}(a), (q:C), (r:B) RETURN b.n * 10 + a.n + r.n AS x':
    [14],
  'MATCH (b)-[e:E WHERE e.w < q.n]->{1,2}(a), (c)-[f:E WHERE f.w > q.n - 1]->{1}(d), (q:B) RETURN b.n * 10 + d.n AS x':
    [13, 14],
  'MATCH ANY SHORTEST (b)-[e:E WHERE e.w < q.n]->{1,2}(a), (q:C) RETURN b.n * 10 + a.n AS x': [
    12, 13, 23,
  ],
  'MATCH ACYCLIC (b)-[e:R WHERE e.w <= q.n]->{1,3}(a), (q:C) RETURN b.n * 10 + a.n AS x': [
    12, 13, 21, 23, 31, 32,
  ],
  'MATCH (n:B) RETURN COUNT { MATCH (n)-[e:E WHERE e.w < q.n]->{1,2}(a), (q:D) } AS x': [2],
  'MATCH (n:P) OPTIONAL MATCH (n)-[e:E WHERE e.w < q.n]->{1,2}(a), (q:C) RETURN a.n AS x': [
    null,
    2,
    3,
    3,
  ],
  // One name for two lists: they are the same list, in either order.
  'MATCH (a)((x)-[:E]->(y)){1}(b) MATCH (a)((x)-[:E]->(y)){1,2}(c) RETURN c.n AS x': [2, 3, 4],
  'MATCH (a)((x)-[:E]->(y)){1,2}(b) MATCH (a)((x)-[:E]->(w)){1}(c) RETURN b.n * 10 + c.n AS x': [
    22, 33, 44,
  ],
  'OPTIONAL MATCH (a:Nope) RETURN EXISTS { (a)-[:E]->() } AS x': [false],
  'OPTIONAL MATCH (a:Nope) RETURN COUNT { (a)-[:E]->() } AS x': [0],
  'MATCH (a:B), (b)-[e:E WHERE e.w < a.n]->{1,2}(a) RETURN b.n AS x': [1],
  'MATCH (a:C), (b)-[e:E WHERE e.w < a.n]->{1,2}(a) RETURN b.n AS x': [1, 2],
  'MATCH (q:A), (a)((x)-[:E]->(y)-[g:E WHERE g.w > q.n + 1]->(z)){1}(w) RETURN w.n AS x': [4],
  'MATCH (a)((x)-[:E]->(y)-[g:E WHERE g.w > a.n + 1]->(z)){1}(w) RETURN w.n AS x': [],
  'MATCH (q:B), (a)(((x)-[g:E WHERE g.w > q.n]->(y)){1,2}){1}(w) RETURN w.n AS x': [4],
  'MATCH (q:B), (a)(((x)-[g:E]->(y) WHERE y.n > x.n + q.n - 2){1,2}){1}(w) RETURN w.n AS x': [
    2, 3, 3, 4, 4,
  ],
  'MATCH (a)(((x)-[g:E]->(y) WHERE y.n > x.n){1,2}){1}(w), (x:C) RETURN w.n AS x': [],
  'MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[:LIKES]->(m) RETURN n, m } RETURN n.n AS x': [
    1, 2, 3,
  ],
  'MATCH (a {n: b.n - 1})-[:E]->(b), (b)-[:KNOWS]->(c) RETURN c.n AS x': [3],
  'MATCH (a)-[:E]->(b), (b {n: c.n - 1})-[:KNOWS]->(c) RETURN c.n AS x': [3],
  'MATCH (a)-[:E]->(b), (c)<-[:KNOWS]-(b {n: c.n - 1}) RETURN c.n AS x': [3],
  'MATCH (a)-[:E]->(b), (c {n: b.n + 1})<-[:KNOWS]-(b) RETURN c.n AS x': [3],
  'MATCH (a)-[:E]->(b), (a)-[:KNOWS {w: b.n - 1}]->(b) RETURN b.n AS x': [2, 3],
  'MATCH (a)-[:E]->(b), (b)<-[:KNOWS {w: a.n}]-(a) RETURN b.n AS x': [2, 3],
  'MATCH (a)-[:E]->(b)-[:E]->(c), (b {n: c.n - 1})-[:KNOWS]->(c) RETURN c.n AS x': [3],
  'MATCH (a)((x)-[e:R {w: x.n} WHERE e.w < 3]->(y)){1}(z) RETURN z.n AS x': [2],
  'MATCH (a)((x)-[:E]->(y)-[e:E {w: x.n + 1} WHERE e.w < 3]->(v)){1}(z) RETURN z.n AS x': [3],
  'MATCH ANY SHORTEST (a:A)-[:E|R]->{1,3}(z WHERE z.n > a.n + 1) RETURN z.n AS x': [3, 4],
  'MATCH (a {n: b.n})((x)-[:R]->(y)){3}(b) RETURN b.n AS x': [1, 2, 3],
};

/** Of `RETURN *`: every name that the query writes, and no other. */
const COLUMNS: Record<string, readonly string[]> = {
  'MATCH (a:A)((x)-[g:E]->(y)){1}(b) RETURN *': ['a', 'b', 'g', 'x', 'y'],
  'MATCH (a)((x)-[{w: x.n}]->(y)){1}(z) RETURN *': ['a', 'x', 'y', 'z'],
  'MATCH ({n: z.n - 1})-[:E]->(z) RETURN *': ['z'],
  'MATCH (a:P) CALL (a) { MATCH ({n: z.n - 1})-[:E]->(z) RETURN * } RETURN *': ['a', 'z'],
  'OPTIONAL MATCH ({n: m.n})-[:Nope]->(m) RETURN *': ['m'],
};

/** Not in the native engine yet: it says so, and does not answer something else. What the TypeScript engine gives. */
const NOT_YET: readonly [message: string, queries: Record<string, readonly unknown[]>][] = [
  [
    'shortest path over a repeated',
    {
      'MATCH ALL SHORTEST (a:A)((x)-[e:E|KNOWS]->(y)){1,2}(z) RETURN size(e) * 10 + z.n AS x': [
        12, 12, 23, 23, 23, 23,
      ],
      'MATCH ALL SHORTEST (a:A)((x)-[e:E|KNOWS]->(y) WHERE x.n > 0){1,2}(z) RETURN size(e) * 10 + z.n AS x':
        [12, 12, 23, 23, 23, 23],
      'MATCH ANY SHORTEST (a:A)((x)-[e:E|KNOWS]->(y) WHERE x.n > 0){1,2}(z) RETURN size(e) * 10 + z.n AS x':
        [12, 23],
      'MATCH SHORTEST 2 (a:A)((x)-[e:E|KNOWS]->(y)){1,2}(z) RETURN size(e) * 10 + z.n AS x': [
        12, 12, 23, 23,
      ],
      'MATCH SHORTEST 1 GROUP (a:A)((x)-[e:E|KNOWS]->(y)){1,2}(z) RETURN size(e) * 10 + z.n AS x': [
        12, 12, 23, 23, 23, 23,
      ],
      'MATCH ANY SHORTEST (a:A)((x)-[:E]->(y)){1,3}(z WHERE size(x) = 2) RETURN z.n AS x': [3],
    },
  ],
  [
    'edge variable of a shortest path',
    {
      'MATCH ANY SHORTEST (a:A)-[e:E]->{1,2}(z) RETURN size(e) AS x': [1, 2],
      'MATCH ANY SHORTEST (a:A)-[e:E|R]->{1,3}(z WHERE size(e) = 2) RETURN z.n AS x': [3],
      'MATCH ALL SHORTEST (a:A)-[e:E|R]->{1,3}(z WHERE size(e) = 3) RETURN z.n AS x': [
        1, 1, 1, 1, 4, 4, 4, 4,
      ],
      'MATCH SHORTEST 1 (a:A)-[e:E|R]->{1,3}(z WHERE size(e) >= 2) RETURN z.n AS x': [1, 3, 4],
    },
  ],
  [
    'cannot match from `q`',
    {
      'MATCH (q:A) MATCH (a)((x)-[:E]->(y) WHERE EXISTS { (q)-[:E]->(y) }){1}(z) RETURN z.n AS x': [
        2,
      ],
    },
  ],
  [
    'unknown variable `e`',
    {
      'MATCH ANY SHORTEST (a:A WHERE size(e) = 2)-[e:E|R]->{1,3}(z) RETURN z.n AS x': [3],
      'MATCH ANY SHORTEST (a:A {n: size(e)})-[e:E|R]->{1,3}(z) RETURN z.n AS x': [2],
      'MATCH ANY SHORTEST (a:A WHERE size(e) = 4)-[e:E|R]->{1,5}(z) RETURN z.n AS x': [2],
    },
  ],
  [
    'unknown variable `a`',
    {
      // Each of the two reads the other.
      'MATCH (b)-[e:E WHERE e.w < q.n]->{1,2}(a {k: q.k}), (q:C {n: a.n}) RETURN b.n AS x': [],
    },
  ],
];

/** The values of `x`, or why there are none. */
const sorted = (rows: unknown): unknown =>
  Array.isArray(rows)
    ? (rows as { x: unknown }[]).map((r) => r.x).sort((a, b) => Number(a) - Number(b))
    : rows;

suite('conditions inside a repeated part that read outside it', () => {
  test('the same rows', () => {
    const { compare, free } = comparer();
    const differ = QUERIES.flatMap((q) => {
      const found = compare(q);

      return found === undefined ? [] : [`${q}\n  ${found.what}`];
    });

    free();
    expect(QUERIES.length).toBeGreaterThan(50);
    expect(differ).toEqual([]);
  });

  for (const [q, values] of Object.entries(VALUES)) {
    test(q, () => {
      const { ts, native } = rowsIn([q]);
      expect({ ts: sorted(ts), native: sorted(native) }).toEqual({
        ts: [...values],
        native: [...values],
      });
    });
  }

  for (const [q, names] of Object.entries(COLUMNS)) {
    test(q, () => {
      const columns = (rows: unknown): string[] =>
        Object.keys((rows as Record<string, unknown>[])[0] ?? {}).sort();
      const { ts, native } = rowsIn([q]);
      expect({ ts: columns(ts), native: columns(native) }).toEqual({
        ts: [...names],
        native: [...names],
      });
    });
  }

  for (const [message, queries] of NOT_YET) {
    for (const [q, values] of Object.entries(queries)) {
      test(`not yet: ${q}`, () => {
        const { ts, native } = rowsIn([q]);
        expect(sorted(ts)).toEqual([...values]);
        expect(native).toContain(message);
      });
    }
  }
});
