/**
 * WHAT DOES THE WASM ENGINE COST IN MEMORY, and does it grow with the walk? The instrument none of
 * items 2416-2419 could provide.
 *
 * ## WHY THIS NEEDED A NEW INSTRUMENT RATHER THAN A NEW SHAPE
 *
 * Items 2416-2419 built four memory instruments — churn, retained bytes, GC share, peak live and the
 * minimum-heap bisection — and every one of them reads the JS heap. **`process.memoryUsage()` is
 * BLIND to wasm linear memory, measured:** growing an instance's memory from 1.3 MB to 66.8 MB moved
 * `arrayBuffers` by ZERO (flat at 4,688,816) and `external` by 0.1 MB. So the wasm engine has had no
 * memory coverage of any kind, while `CLAUDE.md` records that the CLI is wasm-only and that a wasm
 * OOM surfaces as a bare `RuntimeError: unreachable`. That is the worst combination available: the
 * engine most likely to run out of memory was the one nothing could measure.
 *
 * ## AND IT IS THE BEST-POSED MEMORY INSTRUMENT IN THE REPO
 *
 * wasm linear memory NEVER SHRINKS. So `memory.buffer.byteLength` after a query is an EXACT
 * high-water mark — none of the compromises the JS side carries:
 *
 *     JS peak (item 2419)                          wasm peak (here)
 *       a LOWER BOUND, sampled at GC points          EXACT, monotonic by construction
 *       accurate to one nursery (~1-16 MiB)          accurate to one PAGE (64 KiB)
 *       needs a forced GC, then discounts it         needs nothing
 *       a process-wide mark buries a small phase     scoped to the instance
 *
 * The cost is that it measures the engine's own allocator rather than a query's live set: memory
 * freed inside wasm stays owned by the instance, so this reports the HIGH WATER the instance ever
 * needed, which is exactly the number an OOM is about.
 *
 *     bun tools/wasmmem-2425.mjs                 # calibrate, then every shape
 *     NODES=200000 bun tools/wasmmem-2425.mjs
 *     SHAPE=hop1 bun tools/wasmmem-2425.mjs
 */
import { readFileSync } from 'node:fs';

import { createWasmEngineParts } from '../src/backend-wasm-engine.js';
import { graphFromNdjson } from '../src/graph.js';

const WASM =
  process.env.WASM ??
  '../../../crates/lenke-engine/target-wasm/wasm32-unknown-unknown/release/lenke_engine.wasm';
const NODES = Number(process.env.NODES ?? 50_000);
/**
 * FANOUT, and it is what makes a query's figure visible at all.
 *
 * The first run of this probe reported **0 pages for every shape** while the LOAD grew 37.19 MiB:
 * at FANOUT=1 a k-hop walk returns |V| rows whatever k is, so every query fits inside the slack the
 * load already reserved and the instrument correctly reports nothing. A query only moves the high
 * water when it needs MORE than the graph build did — which is the OOM condition, and which needs
 * the row count to outgrow the element count. Above fanout 1 a k-hop returns `|V| * F^k`.
 */
const FANOUT = Number(process.env.FANOUT ?? 1);
const LABELMIX = process.env.LABELMIX === '1';
const SHAPE = process.env.SHAPE ?? 'all';
const PAGE = 65_536;
const MIB = 1024 * 1024;

const SHAPES = {
  rows: 'MATCH (a:P)-[:E]->(x:P) RETURN x.k AS k',
  hop1sum: 'MATCH (a:P)-[:E]->(x:P) RETURN sum(x.k) AS s',
  hop1count: 'MATCH (a:P)-[:E]->(x:P) RETURN count(*) AS c',
  hop1distinct: 'MATCH (a:P)-[:E]->(x:P) RETURN DISTINCT x.k AS k',
  hop2: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P) RETURN y.k AS k',
  hop2sum: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P) RETURN sum(y.k) AS s',
  // THREE hops, which at FANOUT>1 returns `|V| * F^3` rows — the shape that can outgrow the graph
  // and so the one that can force the instance to grow.
  hop3: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k',
  hop3sum: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(z.k) AS s',
  // Item 2640's pricing: the shapes item 2639's keyless fold does NOT serve — an extremum, and a
  // GROUPED aggregate keyed by the source (97 groups) and by the far end.
  hop3min: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN min(z.k) AS m',
  hop3groupsrc: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, sum(z.k) AS s',
  hop3groupfar: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, count(*) AS c',
  // Item 2641: a HIGH-cardinality far key (one group per vertex), the case `try_frontier_group_fold`
  // names as its win.
  // Item 2641: UNLABELED, so the chain is a pure Scan/Expand and `try_frontier_aggregate` (no size
  // gate) can claim it.
  hop3sumnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN sum(z.k) AS s',
  hop2sumnl: 'MATCH (a)-[:E]->(x)-[:E]->(y) RETURN sum(y.k) AS s',
  hop3groupnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN z.k AS g, count(*) AS c',
  hop3groupsrcnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN a.k AS g, sum(z.k) AS s',
  // Item 2651: DISCOVERY — shapes returning few rows that no memory instrument had measured.
  hop3distinct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k',
  hop3countdistinct:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT z.k) AS c',
  hop3distinctnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN DISTINCT z.k AS k',
  // Item 2652: item 2651's siblings — a TWO-column DISTINCT (try_distinct_frontier_multi) and a
  // DISTINCT over an EXPRESSION of the endpoint (neither is try_distinct_frontier_prop).
  hop3distinct2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k, z.n % 5 AS m',
  hop3distinctkk:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k, z.k AS j',
  hop3distinctexpr: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k + 1 AS k',
  hop3distinctnode: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z AS z',
  // Item 2653: discovery, round 3.
  hop3collectdistinct:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN collect(DISTINCT z.k) AS c',
  hop3collect: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN collect(z.k) AS c',
  hop3withwhere:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH z.k AS k WHERE k > 50 RETURN count(*) AS c',
  vargroup: 'MATCH (a:P)-[:E]->{1,3}(z:P) RETURN z.k AS g, count(*) AS c',
  g3dedup: "g.V().out('E').out('E').out('E').values('k').dedup()",
  g3dedupcount: "g.V().out('E').out('E').out('E').values('k').dedup().count()",
  // Item 2655: Gremlin round 2.
  g3dedupv: "g.V().out('E').out('E').out('E').dedup()",
  g3groupby: "g.V().out('E').out('E').out('E').group().by('k').by(count())",
  g3top: "g.V().out('E').out('E').out('E').order().by('n', desc).limit(10).values('n')",
  g3simple: "g.V().out('E').out('E').out('E').simplePath().count()",
  g3cyclic: "g.V().out('E').out('E').out('E').cyclicPath().count()",
  g2simple: "g.V().out('E').out('E').simplePath().count()",
  g3dedupby: "g.V().out('E').out('E').out('E').dedup().by('k').values('k')",
  // Item 2659 discovery sweep, Gremlin round 3.
  g3where: "g.V().out('E').out('E').out('E').has('k', gt(50)).count()",
  g3fold: "g.V().out('E').out('E').out('E').values('k').fold().count(local)",
  g2foldv: "g.V().out('E').out('E').fold().count(local)",
  g3mean: "g.V().out('E').out('E').out('E').values('k').mean()",
  g3max: "g.V().out('E').out('E').out('E').values('n').max()",
  g3groupsum: "g.V().out('E').out('E').out('E').group().by('k').by(values('n').sum())",
  g3repeat: "g.V().repeat(out('E')).times(3).count()",
  g3asselect:
    "g.V().as('a').out('E').out('E').out('E').as('b').select('a', 'b').by('k').dedup().count()",
  g3limit: "g.V().out('E').out('E').out('E').has('k', 3).limit(5).values('n')",
  g3both: "g.V().both('E').both('E').count()",
  g3path: "g.V().out('E').out('E').out('E').path().count()",
  g2path: "g.V().out('E').out('E').path().count()",
  g3pathby: "g.V().out('E').out('E').out('E').path().by('k').count()",
  g3range: "g.V().out('E').out('E').out('E').order().by('k').range(5, 15).values('n')",
  g3groupcnt2: "g.V().out('E').out('E').out('E').groupCount().by('s')",
  g3tail: "g.V().out('E').out('E').out('E').values('n').tail(3)",
  g3tail50: "g.V().out('E').out('E').out('E').tail(50).values('k')",
  g3countloc: "g.V().out('E').out('E').out('E').values('k').dedup().fold().count(local)",

  // ISO GQL quantifier syntax `->{1,3}` (NOT Cypher's `*1..3`).
  varsum: 'MATCH (a:P)-[:E]->{1,3}(z:P) RETURN sum(z.k) AS s',
  // Item 2678 discovery sweep, round 8.
  q8coalesce:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(coalesce(z.zz, z.k)) AS s',
  q8nullif: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(nullif(z.k, 3)) AS s',
  q8abs: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(abs(z.k - 50)) AS s',
  q8size: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(size([z.k, z.n])) AS s',
  q8crosseq: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE a.k = z.k RETURN count(*) AS c',
  q8for: 'MATCH (a:P) FOR v IN [a.k, a.n] RETURN count(*) AS c',
  g8mathby: "g.V().out('E').out('E').out('E').math('_ + 1').by('k').sum()",
  g8sackby: "g.withSack(0).V().out('E').out('E').out('E').sack(sum).by('k').sack().sum()",
  g8whereby: "g.V().as('a').out('E').out('E').out('E').where(gt('a')).by('k').count()",
  g8hasnot: "g.V().out('E').out('E').out('E').hasNot('zz').count()",
  g8is: "g.V().out('E').out('E').out('E').values('k').is(gt(50)).count()",
  // Item 2675 discovery sweep, round 7.
  q7case:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(CASE WHEN z.k > 50 THEN 1 ELSE 0 END) AS s',
  q7mod: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE z.k % 7 = 0 RETURN count(*) AS c',
  q7groupexpr:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k % 10 AS g, count(*) AS c',
  q7avgd: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN avg(DISTINCT z.k) AS m',
  q7str:
    "MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE toString(z.k) STARTS WITH '1' RETURN count(*) AS c",
  q7orderexpr:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY z.k * 2 + z.n DESC LIMIT 5',
  q7cdnode: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT a) AS c',
  q7listc:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(size([v IN [z.k, z.n] WHERE v > 10])) AS s',
  q7unwind:
    'MATCH (a:P) WITH a, [a.k, a.n] AS l UNWIND l AS v MATCH (a)-[:E]->(x:P)-[:E]->(z:P) RETURN count(*) AS c',
  g7until: "g.V().repeat(out('E')).until(loops().is(3)).count()",
  g7emitsum: "g.V().repeat(out('E')).times(3).emit().values('k').sum()",
  g7choose:
    "g.V().out('E').out('E').out('E').choose(values('k').is(gt(50)), constant(1), constant(0)).sum()",
  g7coalesce: "g.V().out('E').out('E').out('E').coalesce(values('zz'), values('k')).sum()",
  g7math: "g.V().out('E').out('E').out('E').values('k').math('_ * 2').sum()",
  // Item 2671 discovery sweep, round 6.
  q6opt1: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(z) AS c',
  q6opt2: 'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(z:P) RETURN count(z) AS c',
  q6join: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P), (y)-[:E]->(z:P) RETURN count(*) AS c',
  q6shared: 'MATCH (a:P)-[:E]->(x:P)<-[:E]-(b:P) RETURN count(*) AS c',
  q6shortest: 'MATCH p = ANY SHORTEST (a:P {k: 0})-[:E]->{1,4}(b:P {k: 1}) RETURN count(*) AS c',
  q6sumwith:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH a, sum(z.k) AS s RETURN max(s) AS m',
  q6groupwhere:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH z.k AS k, count(*) AS c WHERE c > 10 RETURN count(*) AS n',
  g6aggregate: "g.V().out('E').out('E').out('E').aggregate('x').count()",
  g6sack: "g.withSack(1).V().out('E').out('E').out('E').sack().sum()",
  g6project: "g.V().out('E').out('E').out('E').project('a', 'b').by('k').by('n').count()",
  g6local: "g.V().local(out('E').out('E').out('E').count()).sum()",
  g6valmap: "g.V().out('E').out('E').out('E').valueMap('k').dedup().count()",
  // Item 2667 discovery sweep, round 5 (GQL + Gremlin).
  q5order2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k, z.n AS n ORDER BY k DESC, n LIMIT 10',
  q5group2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, z.k AS h, count(*) AS c',
  q5pct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN percentile_cont(z.k, 0.5) AS p',
  q5pctn:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, percentile_disc(z.n, 0.9) AS p',
  q5minmax:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, min(z.n) AS lo, max(z.n) AS hi',
  q5maxfar: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, max(z.n) AS m',
  q5maxfarnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN z.k AS g, max(z.n) AS m',
  q5optional:
    'MATCH (a:P) OPTIONAL { MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) } RETURN count(z) AS c',
  q5grpcollectd:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, collect(DISTINCT z.k) AS c',
  q5countdistinctg:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, count(DISTINCT z.k) AS c',
  q5grpelem: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a AS g, count(*) AS c',
  q5distinctpair:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT a.k AS a, z.k AS z',
  q5withagg:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH z.k AS k, count(*) AS c RETURN max(c) AS m',
  g5project: "g.V().out('E').out('E').out('E').project('k', 'n').by('k').by('n').dedup().count()",
  g5union: "g.V().union(out('E').out('E').out('E'), out('E').out('E')).count()",
  g5unionf: "g.V().union(out('E').has('k', gt(50)).out('E'), out('E')).count()",
  g5emit: "g.V().repeat(out('E')).times(3).emit().count()",
  g5grpelem: "g.V().out('E').out('E').out('E').groupCount().by(id())",
  g5order2: "g.V().out('E').out('E').out('E').order().by('k', desc).by('n').limit(10).values('n')",
  g5sumg: "g.V().out('E').out('E').out('E').group().by('k').by(values('n').sum())",
  g5where: "g.V().as('a').out('E').out('E').out('E').where(neq('a')).count()",
  // Item 2663 discovery sweep, GQL round 4.
  q4opt: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN count(z) AS c',
  q4union:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k UNION MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS k',
  q4unionnodes: 'MATCH (a:P)-[:E]->(z:P) RETURN z AS v UNION MATCH (a:P)-[:E]->(z:P) RETURN a AS v',
  q4unionall:
    'CALL { MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k UNION ALL MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS k } RETURN count(*) AS c',
  q4unionall3:
    'CALL { MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k UNION ALL MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS k UNION ALL MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN z.k AS k } RETURN count(*) AS c',
  q4call:
    'MATCH (a:P) CALL (a) { MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN count(*) AS c } RETURN sum(c) AS s',
  q4exists:
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z:P) WHERE z.k = 3 } RETURN count(*) AS c',
  q4exists2:
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(x)-[:E]->(z:P) WHERE z.n = 7 } RETURN a.k AS k',
  q4countsub: 'MATCH (a:P) RETURN sum(COUNT { MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) }) AS s',
  q4varorder: 'MATCH (a:P)-[:E]->{1,3}(z:P) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
  q4vardistinct: 'MATCH (a:P)-[:E]->{1,3}(z:P) RETURN DISTINCT z.k AS k',
  q4avg: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN avg(z.k) AS m',
  q4stddev: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN stddev_pop(z.k) AS m',
  q4stddevg:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, stddev_samp(z.n) AS m',
  q4where: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE z.k > 50 RETURN count(*) AS c',
  q4limit: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k LIMIT 5',
  q4skip:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n SKIP 100 LIMIT 5',
  q4with:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH a, z WHERE a.k < z.k RETURN count(*) AS c',
  q4pairdistinct:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT [a.k, z.k]) AS c',
  q4pathlen: 'MATCH p = (a:P)-[:E]->{1,3}(z:P) RETURN sum(path_length(p)) AS s',
  varcount: 'MATCH (a:P)-[:E]->{1,3}(z:P) RETURN count(*) AS c',
  hop3top:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
  hop3maxnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN max(z.k) AS m',
  hop3max: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN max(z.k) AS m',
  // Item 2650: the GREMLIN surface on the same engine — every shape above is GQL, and Gremlin
  // lowers to the same plan through a different builder. A shape starting `g.` runs via `gremlin`.
  g2sum: "g.V().out('E').out('E').values('k').sum()",
  g3sum: "g.V().out('E').out('E').out('E').values('k').sum()",
  g3count: "g.V().out('E').out('E').out('E').count()",
  g3group: "g.V().out('E').out('E').out('E').groupCount().by('k')",
  hop3groupsumfar: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, sum(z.n) AS s',
  hop3groupfarhi: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS g, count(*) AS c',
  q9cntdistinct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT z.k) AS c',
  q9distinctrows: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k',
  q9group2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, z.k AS h, count(*) AS c',
  q9orderlimit:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
  q9pct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN percentile_cont(z.k, 0.5) AS p',
  q9stddev: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN stddev_pop(z.k) AS s',
  q9ineq: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE a.k < z.k RETURN count(*) AS c',
  q9collectdistinct:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN size(collect(DISTINCT z.k)) AS c',
  q9exists:
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(x:P)-[:E]->(z:P) WHERE z.k = 3 } RETURN count(*) AS c',
  q9countsub: 'MATCH (a:P) RETURN sum(COUNT { (a)-[:E]->(x:P)-[:E]->(z:P) }) AS s',
  g9groupcount: "g.V().out('E').out('E').out('E').groupCount().by('k')",
  g9dedupcount: "g.V().out('E').out('E').out('E').dedup().count()",
  g9valdedup: "g.V().out('E').out('E').out('E').values('k').dedup().count()",
  g9order: "g.V().out('E').out('E').out('E').order().by('n', desc).limit(10).values('n')",
  g9localcount: "g.V().local(out('E').out('E').count()).sum()",
  g9wherecount: "g.V().where(out('E').out('E').count().is(gt(30))).count()",
  q10undir: 'MATCH (a:P)-[:E]-(x:P)-[:E]-(z:P) RETURN count(*) AS c',
  q10undirsum: 'MATCH (a:P)-[:E]-(x:P)-[:E]-(z:P) RETURN sum(z.k) AS s',
  q10order2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k, z.n AS n ORDER BY k DESC, n LIMIT 10',
  q10skip:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n SKIP 100000 LIMIT 10',
  q10notexists:
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->(x:P)-[:E]->(z:P) WHERE z.k = 3 } RETURN count(*) AS c',
  q10max: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN max(z.n) AS m',
  q10countnode: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT a) AS c',
  g10both: "g.V().both('E').both('E').count()",
  g10bothsum: "g.V().both('E').both('E').values('k').sum()",
  g10repeat: "g.V().repeat(out('E')).times(3).count()",
  g10repeatsum: "g.V().repeat(out('E')).times(3).values('k').sum()",
  g10union: "g.V().union(out('E'), in('E')).count()",
  g10outEinV: "g.V().outE('E').inV().outE('E').inV().outE('E').inV().count()",
  g10outEinVsum: "g.V().outE('E').inV().outE('E').inV().outE('E').inV().values('k').sum()",
  g10order2: "g.V().out('E').out('E').out('E').order().by('k', desc).by('n').limit(10).values('n')",
  g10max: "g.V().out('E').out('E').out('E').values('n').max()",
  g10groupsum: "g.V().out('E').out('E').out('E').group().by('k').by(values('n').sum())",
  q11in:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE z.k IN [1, 2, 3] RETURN count(*) AS c',
  q11range:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE z.k > 10 AND z.k < 50 RETURN sum(z.n) AS s',
  q11modgroup:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k % 10 AS g, count(*) AS c',
  q11casegroup:
    "MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN CASE WHEN z.k > 50 THEN 'hi' ELSE 'lo' END AS g, count(*) AS c",
  q11collectgrp:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, size(collect(z.n)) AS c',
  q11collectlist:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, collect(DISTINCT z.k) AS l',
  q11multiagg:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN avg(z.k) AS a, min(z.n) AS lo, max(z.n) AS hi, count(*) AS c',
  q11ordernode:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z AS z ORDER BY z.n DESC LIMIT 5',
  q11withcount:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 200 RETURN count(z) AS n',
  g11within: "g.V().out('E').out('E').out('E').has('k', within(1, 2, 3)).count()",
  g11between: "g.V().out('E').out('E').out('E').has('k', between(10, 50)).values('n').sum()",
  g11valorder: "g.V().out('E').out('E').out('E').values('n').order().by(desc).limit(5)",
  g11project: "g.V().out('E').out('E').out('E').project('a', 'b').by('k').by('n').count()",
  g11label: "g.V().out('E').out('E').out('E').label().groupCount()",
  g11props: "g.V().out('E').out('E').out('E').properties('k').count()",
  g11mean: "g.V().out('E').out('E').out('E').values('k').mean()",
  g11groupmax: "g.V().out('E').out('E').out('E').group().by('k').by(values('n').max())",
  q12collectall:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN size(collect(z.n)) AS c, collect(z.n)[0] AS f',
  q12collectgrp:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, collect(z.n) AS l',
  q12varpath: 'MATCH p = (a:P)-[:E]->{1,3}(z:P) RETURN count(p) AS c',
  q12varstar: 'MATCH p = (a:P)-[:E]->{1,3}(z:P) RETURN count(*) AS c',
  q12pathlen: 'MATCH p = (a:P)-[:E]->{1,3}(z:P) RETURN sum(path_length(p)) AS s',
  q12distinct2end:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT a.k AS g, z.k AS h',
  // q12optional is TWO-hop OPTIONAL MATCH, which native REFUSES at parse and TS answers (item 2727,
  // registered divergence) — it throws here by design until that is decided.
  q12optional: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(x:P)-[:E]->(z:P) RETURN count(z) AS c',
  q12withcollect:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) WITH a, collect(z.k) AS l RETURN sum(size(l)) AS s',
  q12exists3:
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) } RETURN count(*) AS c',
  g12fold: "g.V().out('E').out('E').out('E').values('n').fold().count(local)",
  g12foldsum: "g.V().out('E').out('E').out('E').values('n').fold().unfold().sum()",
  g12pathby: "g.V().out('E').out('E').out('E').path().by('k').limit(10)",
  g12where3: "g.V().where(out('E').out('E').out('E')).count()",
  g12local1: "g.V().local(out('E').out('E').out('E').limit(1)).count()",
  g12sample: "g.V().out('E').out('E').out('E').sample(10).count()",
  g12groupcountsrc: "g.V().as('a').out('E').out('E').out('E').select('a').groupCount().by('k')",
  g12aggregate: "g.V().out('E').out('E').out('E').aggregate('x').count()",
  // Round 13 census (2026-12-01): shapes no earlier round measured.
  q13unwindcnt:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) WITH a, collect(z.k) AS l FOR v IN l RETURN a.k AS g, count(v) AS c',
  // Round 14 census (2026-12-01): shapes no earlier round measured.
  q14twomatch: 'MATCH (a:P)-[:E]->(b:P) MATCH (b)-[:E]->(c:P) RETURN count(*) AS c',
  q14notsame: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) WHERE a <> z RETURN count(*) AS c',
  q14groupnode:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN z AS z, count(*) AS c ORDER BY c DESC LIMIT 3',
  q14havingcnt:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) WITH z, count(*) AS c WHERE c > 40 RETURN count(*) AS n',
  q14undirected: 'MATCH (a:P)-[:E]-(x:P)-[:E]-(z:P) RETURN count(*) AS c',
  q14incoming: 'MATCH (a:P)<-[:E]-(x:P)<-[:E]-(z:P) RETURN sum(z.n) AS s',
  q14twostats:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN avg(z.n) AS a, stddev_pop(z.n) AS s, min(z.k) AS m',
  q14distinctsum: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c',
  q14tostr: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN toString(z.k) AS s, count(*) AS c',
  q14orderprop: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
  q14midprop: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN x.k AS g, count(*) AS c',
  q14triangle: 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(a) RETURN count(*) AS c',
  g14bothcount: "g.V().both('E').both('E').count()",
  g14repeatdedup: "g.V().repeat(out('E')).times(2).dedup().count()",
  g14grouplabel: "g.V().out('E').out('E').group().by(label).by(count())",
  g14orderlimit: "g.V().out('E').out('E').values('n').order().by(desc).limit(10)",
  g14inout: "g.V().out('E').in('E').count()",
  g14wherenot: "g.V().where(__.not(out('E').out('E').has('k', 3))).count()",
  // Round 15 census (2026-12-01): idempotent WRITE shapes (repeated reps see the same graph).
  q15setall: 'MATCH (a:P) SET a.x = a.k + 1',
  q15sethop: 'MATCH (a:P)-[:E]->(z:P) SET z.y = a.k',
  q15setcount: 'MATCH (a:P) SET a.x = 1 RETURN count(*) AS c',
  q15removeall: 'MATCH (a:P) REMOVE a.zz',
  q15setlabel: 'MATCH (a:P) SET a:R',
  q15setwhere: 'MATCH (a:P) WHERE a.k > 50 SET a.w = a.n',
  q15edgeset: 'MATCH (a:P)-[e:E]->(z:P) SET e.w = a.k',
  q15edgeremove: 'MATCH (a:P)-[e:E]->(z:P) REMOVE e.zz',
  g15edgeprop: "g.E().property('w', 1).count()",
  g15propall: "g.V().property('x', 1).count()",
  g15prophop: "g.V().out('E').property('y', 2).count()",
  g15propwhere: "g.V().has('k', gt(50)).property('w', 3).count()",
  q13strstart:
    "MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) WHERE toString(z.k) STARTS WITH '1' RETURN count(*) AS c",
  q13case:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN sum(CASE WHEN z.k > 50 THEN 1 ELSE 0 END) AS s',
  q13optcount: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN a.k AS k, count(z) AS c',
  q13unwind: 'MATCH (a:P)-[:E]->(z:P) WITH a, collect(z.k) AS l FOR v IN l RETURN sum(v) AS s',
  q13orderlimit:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN a.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  q13avggrp: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS k, avg(z.n) AS v',
  q13twoexists:
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(x:P)-[:E]->(z:P) } AND a.k > 10 RETURN count(*) AS c',
  q13countsub: 'MATCH (a:P) RETURN sum(COUNT { (a)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) }) AS s',
  q13edgeprop: 'MATCH (a:P)-[e:E]->(x:P)-[f:E]->(z:P) RETURN count(e) AS c',
  q13distinctcnt2: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT z) AS c',
  q13notexists: 'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->(x:P)-[:E]->(z:Q) } RETURN count(*) AS c',
  g13project: "g.V().out('E').out('E').project('a','b').by('k').by('n').count()",
  g13groupcnt2: "g.V().out('E').out('E').out('E').groupCount().by('k')",
  g13valuesmean: "g.V().out('E').out('E').out('E').values('n').mean()",
  g13dedupcount: "g.V().out('E').out('E').out('E').dedup().count()",
  g13orderlimit: "g.V().out('E').out('E').out('E').order().by('n', desc).limit(5).values('n')",
  g13wherecmp: "g.V().as('a').out('E').out('E').as('b').where('a', gt('b')).by('k').count()",
  g13choose: "g.V().out('E').out('E').choose(has('k', gt(50)), values('n'), constant(0)).sum()",
  g13coalesce: "g.V().out('E').out('E').coalesce(values('zz'), values('n')).sum()",
  g13inE: "g.V().inE('E').outV().out('E').count()",
};

/** An NDJSON graph, which is how the wasm engine is loaded (there is no host object graph). */
const ndjson = (nodes) => {
  const lines = [];

  for (let i = 0; i < nodes; i += 1) {
    lines.push(
      JSON.stringify({
        type: 'node',
        id: `v${i}`,
        // LABELMIX=1 (item 2643): every third vertex is `Q`, so a `:P` pattern genuinely FILTERS —
        // the realistic regime. The default (all `P`) is vacuous and measures an unreachable arm.
        labels: [LABELMIX && i % 3 === 0 ? 'Q' : 'P'],
        properties: { k: i % 97, n: i },
      }),
    );
  }

  for (let e = 0; e < nodes * FANOUT; e += 1) {
    const i = e % nodes;
    const hop = Math.floor(e / nodes);

    lines.push(
      JSON.stringify({
        type: 'edge',
        id: `e${e}`,
        from: `v${i}`,
        // Splits on the REPEAT INDEX — CLAUDE.md's fix for the `(a*k+b) % N` degeneracy.
        to: `v${(i * 7 + 3 + hop * 2_654_435_761) % nodes}`,
        labels: ['E'],
        properties: {},
      }),
    );
  }

  return `${lines.join('\n')}\n`;
};

const fresh = async () => {
  // A FRESH INSTANCE PER MEASUREMENT, and that is load-bearing: linear memory never shrinks, so a
  // reused instance reports the high water of every shape that ran before it. One shape per
  // instance is this repo's "one shape per process" rule, at the granularity wasm needs.
  const bytes = readFileSync(new URL(WASM, import.meta.url));

  return createWasmEngineParts(bytes);
};

const show = (label, before, after, extra = '') => {
  const grew = after - before;

  console.log(
    `  ${label.padEnd(14)} ${(before / MIB).toFixed(2).padStart(7)} -> ` +
      `${(after / MIB).toFixed(2).padStart(7)} MiB   grew ${(grew / MIB).toFixed(2).padStart(7)} MiB ` +
      `(${String(grew / PAGE)} pages)${extra}`,
  );
};

// ── CALIBRATION ─────────────────────────────────────────────────────────────────────────────────

const { linearMemoryBytes } = await fresh();
const base = linearMemoryBytes();

console.log(`# CALIBRATION  a fresh instance starts at ${(base / MIB).toFixed(2)} MiB`);
console.log(
  '#   the reader must track a DELIBERATE grow exactly, or nothing below is a measurement',
);

// Not reachable through the backend, so the calibration instantiates one directly: the claim being
// checked is that the reader reports what the instance actually holds.
{
  const bytes = readFileSync(new URL(WASM, import.meta.url));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const mem = instance.exports.memory;
  const b0 = mem.buffer.byteLength;

  mem.grow(160);

  const b1 = mem.buffer.byteLength;
  const want = 160 * PAGE;
  const got = b1 - b0;

  console.log(
    `  grow(160 pages)  reported ${(got / MIB).toFixed(2)} MiB against ${(want / MIB).toFixed(2)} ` +
      `expected  ${got === want ? 'EXACT' : 'WRONG — do not read the rows below'}`,
  );
}

// ── THE SHAPES ──────────────────────────────────────────────────────────────────────────────────

const text = ndjson(NODES);
const names = SHAPE === 'all' ? Object.keys(SHAPES) : [SHAPE];

console.log(
  `\n# wasm linear memory per shape, NODES=${String(NODES)} FANOUT=${String(FANOUT)} (a FRESH instance each)`,
);

// The LOAD is measured on its own, because it dwarfs every query and a shape's figure is only
// meaningful as the growth ON TOP of a loaded graph.
{
  const parts = await fresh();
  const before = parts.linearMemoryBytes();

  const loaded = graphFromNdjson(parts.backend, text);

  show(
    'LOAD the graph',
    before,
    parts.linearMemoryBytes(),
    `  ${String(NODES)} nodes, F=${String(FANOUT)}`,
  );
  loaded.free();
}

// SPLIT=1 (item 2749): what of the load high-water is the RESIDENT store, and what is the text copy plus the decode's
// transients? In ONE fresh instance: load A; load an identical B WITHOUT freeing A (B's transients can reuse what A's
// decode freed, so B's growth approaches one resident store); free both and load C (growth ~0 if freed memory is
// reused). Then exit.
// MERGE=1 (item 2751): the same document MERGED into a fresh empty graph — `mergeNdjson`, which has its own loop
// rather than `from_ndjson`'s. Memory growth and wall time (min of 3 fresh instances), then exit.
if (process.env.MERGE === '1') {
  const bytes = new TextEncoder().encode(text);
  let best = Infinity;
  let grew = 0;

  for (let r = 0; r < 3; r += 1) {
    const parts = await fresh();
    const g = graphFromNdjson(parts.backend, new Uint8Array(0));
    const m0 = parts.linearMemoryBytes();
    const t0 = performance.now();
    g.mergeNdjson(bytes);
    best = Math.min(best, performance.now() - t0);
    grew = parts.linearMemoryBytes() - m0;
    g.free();
  }

  console.log(`# MERGE  grew ${(grew / MIB).toFixed(2)} MiB  best ${best.toFixed(1)} ms`);
  process.exit(0);
}

if (process.env.SPLIT === '1') {
  const parts = await fresh();
  const m0 = parts.linearMemoryBytes();
  const a = graphFromNdjson(parts.backend, text);
  const m1 = parts.linearMemoryBytes();
  const b = graphFromNdjson(parts.backend, text);
  const m2 = parts.linearMemoryBytes();
  a.free();
  b.free();
  const c = graphFromNdjson(parts.backend, text);
  const m3 = parts.linearMemoryBytes();
  c.free();
  const mib = (x) => (x / MIB).toFixed(2).padStart(8);
  console.log(`# SPLIT  text ${mib(text.length)} MiB (JS string length, ~bytes for ASCII)`);
  console.log(
    `# SPLIT  load A grew ${mib(m1 - m0)}  load B (A alive) grew ${mib(m2 - m1)}  reload C (both freed) grew ${mib(m3 - m2)}`,
  );
  process.exit(0);
}

for (const name of names) {
  const q = SHAPES[name];

  if (q === undefined) {
    throw new Error(`unknown SHAPE ${name}; have ${Object.keys(SHAPES).join('|')}`);
  }

  const parts = await fresh();
  const g = graphFromNdjson(parts.backend, text);
  const before = parts.linearMemoryBytes();
  let rows = 0;

  try {
    const out = q.startsWith('g.') ? g.gremlin(q) : g.query(q);

    rows = Array.isArray(out) ? out.length : 0;
  } catch (err) {
    // A TRAP IS THE MEASUREMENT, not a failure: `CLAUDE.md` records that a wasm OOM surfaces as
    // `RuntimeError: unreachable`, and the growth up to that point is how much it got through.
    show(name, before, parts.linearMemoryBytes(), `  THREW: ${String(err.message).slice(0, 44)}`);
    g.free();
    continue;
  }

  show(name, before, parts.linearMemoryBytes(), `  rows ${String(rows)}`);
  g.free();
}

console.log(
  '#   growth is the EXACT high water the instance needed for that query — linear memory never\n' +
    '#   shrinks, so this is a mark and not a sample. A shape that grows nothing fits in what the\n' +
    '#   load already reserved.',
);
