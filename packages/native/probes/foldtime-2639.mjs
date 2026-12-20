/**
 * WHAT DOES ITEM 2639's STREAMED FOLD COST IN TIME? Its prize is PEAK memory (measured with
 * `alloc:wasm`); this is the other side of the trade, on the same engine and fixture.
 *
 * One SHAPE per PROCESS (CLAUDE.md: a shared process lets earlier shapes warm or pollute later
 * ones), against ONE wasm artifact named by `WASM`, so two builds are compared by alternating
 * processes rather than by loading both into one. 14 reps, the first three dropped as warm-up,
 * MEDIAN of the rest — the estimator CLAUDE.md prescribes, since min-of-N can hide a bimodal arm.
 * The answer is printed so two arms can be checked for the SAME answer, not merely similar time.
 *
 *     WASM=path/to/a.wasm SHAPE=hop3sum FANOUT=4 bun probes/foldtime-2639.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { createWasmEngineParts } from '../src/backend-wasm-engine.js';
import { graphFromNdjson } from '../src/graph.js';

const WASM =
  process.env.WASM ??
  '../../crates/lenke-engine/target-wasm/wasm32-unknown-unknown/release/lenke_engine.wasm';
const NODES = Number(process.env.NODES ?? 20_000);
const FANOUT = Number(process.env.FANOUT ?? 4);
const LABELMIX = process.env.LABELMIX === '1';
const SHAPE = process.env.SHAPE ?? 'hop3sum';
const REPS = Number(process.env.REPS ?? 14);
const WARM = 3;

const SHAPES = {
  hop1sum: 'MATCH (a:P)-[:E]->(x:P) RETURN sum(x.k) AS s',
  hop2sum: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P) RETURN sum(y.k) AS s',
  hop3sum: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(z.k) AS s',
  hop3avgcount:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN avg(z.k) AS v, count(z.n) AS c',
  // Item 2640: GROUPED, keyed by the source (97 groups) and by the far end.
  hop3groupsrc: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, sum(z.k) AS s',
  hop3groupfar: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, count(*) AS c',
  // Item 2641: a HIGH-cardinality far key (one group per vertex), the case `try_frontier_group_fold`
  // names as its win.
  hop3sumnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN sum(z.k) AS s',
  hop2sumnl: 'MATCH (a)-[:E]->(x)-[:E]->(y) RETURN sum(y.k) AS s',
  hop3groupnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN z.k AS g, count(*) AS c',
  hop3groupsrcnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN a.k AS g, sum(z.k) AS s',
  hop3groupfarhi: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS g, count(*) AS c',
  // Item 2645: the census pairs whose ROUTES differ between spellings (equivalent on the vacuous
  // fixture, so a time gap is a spelling gap).
  hop1count: 'MATCH (a:P)-[:E]->(x:P) RETURN count(*) AS c',
  hop1countnl: 'MATCH (a)-[:E]->(x) RETURN count(*) AS c',
  hop1sumnl: 'MATCH (a)-[:E]->(x) RETURN sum(x.k) AS s',
  hop1min: 'MATCH (a:P)-[:E]->(x:P) RETURN min(x.k) AS m',
  hop1minnl: 'MATCH (a)-[:E]->(x) RETURN min(x.k) AS m',
  hop2count: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P) RETURN count(*) AS c',
  hop2countnl: 'MATCH (a)-[:E]->(x)-[:E]->(y) RETURN count(*) AS c',
  hop3countnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN count(*) AS c',
  // Item 2646: a far-keyed grouped SUM (frontier mode), beside the source-keyed one (pull mode).
  hop3groupsumfar: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, sum(z.n) AS s',
  // Item 2650: the Gremlin spellings of hop2sumnl / hop3sumnl (same engine, same question).
  g2sum: "g.V().out('E').out('E').values('k').sum()",
  g3sum: "g.V().out('E').out('E').out('E').values('k').sum()",
  // Item 2651: a multi-hop DISTINCT (97 rows) and its count(DISTINCT) twin.
  hop3distinct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k',
  hop3distinctnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN DISTINCT z.k AS k',
  hop3countdistinct:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(DISTINCT z.k) AS c',
  // Item 2652: the GENERAL DISTINCT shapes (two columns, an expression, the node itself).
  hop3distinct2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k, z.n % 5 AS m',
  hop3distinctexpr: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z.k + 1 AS k',
  hop3distinctnode: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT z AS z',
  // Item 2653: DISTINCT aggregates and collect.
  hop3collectdistinct:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN collect(DISTINCT z.k) AS c',
  hop3sumdistinct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(DISTINCT z.k) AS s',
  hop3collect: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN collect(z.k) AS c',
  // Item 2654: Gremlin dedup, streamed through FrontierStream.
  g3dedup: "g.V().out('E').out('E').out('E').values('k').dedup()",
  g3dedupcount: "g.V().out('E').out('E').out('E').values('k').dedup().count()",
  g1dedup: "g.V().out('E').values('k').dedup()",
  g0dedup: "g.V().values('k').dedup()",
  // Item 2655: simplePath / cyclicPath without lineage.
  g3simple: "g.V().out('E').out('E').out('E').simplePath().count()",
  g3cyclic: "g.V().out('E').out('E').out('E').cyclicPath().count()",
  g2simple: "g.V().out('E').out('E').simplePath().count()",
  g3simplerows: "g.V().out('E').out('E').out('E').simplePath().values('k')",
  // Item 2656: Gremlin top-K, streamed. by('k') has 97 values over millions of rows: TIE-heavy, so
  // the raw-order hash checks the merge resolves ties as the general stable sort does.
  g3top: "g.V().out('E').out('E').out('E').order().by('n', desc).limit(10).values('n')",
  g3topk: "g.V().out('E').out('E').out('E').order().by('k', desc).limit(10).values('n')",
  g3range: "g.V().out('E').out('E').out('E').order().by('k').range(5, 15).values('n')",
  // Item 2657: dedup().by('k') keys a MapSlot column; streaming_chain now accepts MapSlot.
  g3dedupby: "g.V().out('E').out('E').out('E').dedup().by('k').values('n')",
  // Item 2659: a row count over path() needs no path; path() rows still do (and pay the re-run).
  g3path: "g.V().out('E').out('E').out('E').path().count()",
  g2pathrows: "g.V().out('E').out('E').path().limit(50)",
  g1pathby: "g.V().out('E').path().by('k').count()",
  // Item 2660: tail(n) read from the end of the source list.
  g3tail: "g.V().out('E').out('E').out('E').values('n').tail(3)",
  g3tail50: "g.V().out('E').out('E').out('E').tail(50).values('k')",
  // Item 2661: fold().count(local) is a row count; fold() itself still builds the list.
  g3fold: "g.V().out('E').out('E').out('E').values('k').fold().count(local)",
  g2foldv: "g.V().out('E').out('E').fold().count(local)",
  g1foldlist: "g.V().out('E').values('k').fold()",
  // Item 2662: the streamed DistinctBy sizes its blocks in rows.
  g3asselect:
    "g.V().as('a').out('E').out('E').out('E').as('b').select('a', 'b').by('k').dedup().count()",
  // Item 2663: stddev folds in the stream.
  q4stddev: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN stddev_pop(z.k) AS m',
  q4stddevg:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, stddev_samp(z.n) AS m',
  // Item 2664: a count over UNION ALL is the sum of per-arm counts.
  q4unionall:
    'CALL { MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k UNION ALL MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS k } RETURN count(*) AS c',
  q4unionall3:
    'CALL { MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k UNION ALL MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS k UNION ALL MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN z.k AS k } RETURN count(*) AS c',
  // Item 2665: a correlated EXISTS runs its body in row-sized blocks of outer rows.
  q4exists:
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z:P) WHERE z.k = 3 } RETURN count(*) AS c',
  q4exists2:
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(x)-[:E]->(z:P) WHERE z.n = 7 } RETURN a.k AS k',
  q4exists1:
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(z:P) WHERE z.k = 3 } RETURN count(*) AS c',
  // Item 2666: a set UNION pre-dedups each arm through the streamed DISTINCT.
  q4union:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k UNION MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS k',
  q4union1: 'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k UNION MATCH (a:P)-[:E]->(z:P) RETURN a.k AS k',
  q4unionnodes: 'MATCH (a:P)-[:E]->(z:P) RETURN z AS v UNION MATCH (a:P)-[:E]->(z:P) RETURN a AS v',
  // Item 2667: min/max join the streamed fold. Keyless min/max were bounded already (frontier).
  q5minmax:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, min(z.n) AS lo, max(z.n) AS hi',
  q5max: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN max(z.k) AS m',
  q5minnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN min(z.n) AS m',
  q5sumg: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, sum(z.n) AS s',
  q5ming: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, min(z.n) AS lo',
  q5maxfar: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS g, max(z.n) AS m',
  q5maxfarnl: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN z.k AS g, max(z.n) AS m',
  // Item 2668: the GQL projection top-K streams (try_late_materialize -> streamed top-K).
  q5order2:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k, z.n AS n ORDER BY k DESC, n LIMIT 10',
  q5order2skip:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS a, z.k AS k ORDER BY k, a DESC SKIP 20 LIMIT 5',
  q5order1:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
  // Item 2669: a count over a Gremlin union() sums per-body counts.
  g5union: "g.V().union(out('E').out('E').out('E'), out('E').out('E')).count()",
  g5unionf: "g.V().union(out('E').has('k', gt(50)).out('E'), out('E')).count()",
  g5union1: "g.V().union(out('E'), in('E')).count()",
  // Item 2670: percentiles fold as a count per value.
  q5pct: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN percentile_cont(z.k, 0.5) AS p',
  q5pctn:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN a.k AS g, percentile_disc(z.n, 0.9) AS p',
  // Item 2674: a count is blind to a project() map.
  g6project: "g.V().out('E').out('E').out('E').project('a', 'b').by('k').by('n').count()",
  // Item 2675: a per-traverser branch streams.
  g7choose:
    "g.V().out('E').out('E').out('E').choose(values('k').is(gt(50)), constant(1), constant(0)).sum()",
  g7coalesce: "g.V().out('E').out('E').out('E').coalesce(values('zz'), values('k')).sum()",
  g7chooserows:
    "g.V().out('E').out('E').choose(values('k').is(gt(50)), values('n'), constant(-1)).limit(40)",
  // Item 2677 pricing: where does coalesce(values('zz'), values('k')).sum() spend 18x a plain sum?
  g8or: "g.V().out('E').out('E').out('E').or(has('zz'), has('k')).values('k').sum()",
  g8has: "g.V().out('E').out('E').out('E').has('k').values('k').sum()",
  g8coal1: "g.V().out('E').out('E').out('E').coalesce(values('k')).sum()",
  g8coalkk: "g.V().out('E').out('E').out('E').coalesce(values('k'), values('n')).sum()",
  // Item 2678 round-8 speed pricing (all memory-bounded).
  q8coalesce:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(coalesce(z.zz, z.k)) AS s',
  q8coalkz: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(coalesce(z.k, z.zz)) AS s',
  q8nullif: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(nullif(z.k, 3)) AS s',
  q8nullifavg: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN avg(nullif(z.k, 3)) AS s',
  q8abs: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(abs(z.k - 50)) AS s',
  q8size: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(size([z.k, z.n])) AS s',
  q8two: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(2) AS s',
  q8crosseq: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE a.k = z.k RETURN count(*) AS c',
  q8zk: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN sum(z.k) AS s',
  g8mathby: "g.V().out('E').out('E').out('E').math('_ + 1').by('k').sum()",
  g8sackby: "g.withSack(0).V().out('E').out('E').out('E').sack(sum).by('k').sack().sum()",
  g8is: "g.V().out('E').out('E').out('E').values('k').is(gt(50)).count()",
  q8gt: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE z.k > 50 RETURN count(*) AS c',
  g8hasgt: "g.V().out('E').out('E').out('E').has('k', gt(50)).count()",
  q8withwhere:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH z.k AS k WHERE k > 50 RETURN count(*) AS c',
  g8issum: "g.V().out('E').out('E').out('E').values('k').is(gt(50)).sum()",
  // Item 2679 pricing.
  q9gtsum: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WHERE z.k > 50 RETURN sum(z.k) AS s',
  q9withsum:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) WITH z.k AS k WHERE k > 50 RETURN sum(k) AS s',
  g9hasgtsum: "g.V().out('E').out('E').out('E').has('k', gt(50)).values('k').sum()",
  // CONTROLS the change cannot reach: a row projection (no aggregate) and a bare count(*), which
  // a count fast path above the new arm answers.
  hop3: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN z.k AS k',
  hop3count: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN count(*) AS c',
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
  q12groupmax: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN z.k AS g, max(z.n) AS m',
  q12srcgroup:
    'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) WHERE a.k IS NOT NULL RETURN a.k AS k, count(*) AS c',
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
  g12nsum: "g.V().out('E').out('E').out('E').values('n').sum()",
  g12pathby: "g.V().out('E').out('E').out('E').path().by('k').limit(10)",
  g12where3: "g.V().where(out('E').out('E').out('E')).count()",
  g12local1: "g.V().local(out('E').out('E').out('E').limit(1)).count()",
  g12sample: "g.V().out('E').out('E').out('E').sample(10).count()",
  g12hasgt: "g.V().out('E').out('E').out('E').has('k', gt(10)).values('n').sum()",
  g12groupcountsrc: "g.V().as('a').out('E').out('E').out('E').select('a').groupCount().by('k')",
  g12aggregate: "g.V().out('E').out('E').out('E').aggregate('x').count()",
  // Round 13 census (2026-12-01): shapes no earlier round measured.
  q13zkcount: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN z.k AS k, count(*) AS c',
  g13trivial: 'g.V().limit(1).count()',
  q13trivial: 'MATCH (a) RETURN count(*) AS c LIMIT 1',
  g13hop3count: "g.V().out('E').out('E').out('E').count()",
  q13hop3count: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) RETURN count(*) AS c',
  q13zknotnull:
    'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) WHERE z.k IS NOT NULL RETURN z.k AS k, count(*) AS c',
  q13zkgt: 'MATCH (a)-[:E]->(x)-[:E]->(y)-[:E]->(z) WHERE z.k > 50 RETURN z.k AS k, count(*) AS c',
  q13unwindcnt:
    'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) WITH a, collect(z.k) AS l FOR v IN l RETURN a.k AS g, count(v) AS c',
  q13edgestar: 'MATCH (a:P)-[e:E]->(x:P)-[f:E]->(z:P) RETURN count(*) AS c',
  q13noedge: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN count(*) AS c',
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
  q15insertnode: 'MATCH (a:P) INSERT (:T {k: a.k})',
  q15insertedge: 'MATCH (a:P) INSERT (a)-[:F]->(a)',
  q15deletenode: 'MATCH (t:T) DELETE t',
  q15deleteedge: 'MATCH ()-[f:F]->() DELETE f',
  q15deletewide: 'MATCH (t:T) DELETE t',
  // Round 16 (2026-12-01): Gremlin write steps and GQL's compound writes.
  g16addv: "g.V().hasLabel('P').addV('T').count()",
  g16adde: "g.V().hasLabel('P').as('a').addE('F').to('a').count()",
  g16dropv: "g.V().hasLabel('T').drop()",
  g16drope: "g.E().hasLabel('F').drop()",
  g16ecount: "g.E().hasLabel('E').count()",
  // Round 22 (item 2767): writes under declared constraints, each beside its unconstrained twin.
  q22setu: 'MATCH (a:P) SET a.u = a.n',
  q22setuniq: 'MATCH (a:P) SET a.u = a.n',
  q22oneu: 'MATCH (a:P) WHERE a.n = 7 SET a.u = a.n',
  q22oneuniq: 'MATCH (a:P) WHERE a.n = 7 SET a.u = a.n',
  q22oneix: 'MATCH (a:P) WHERE a.n = 7 SET a.u = a.n',
  q22onereq: 'MATCH (a:P) WHERE a.n = 7 SET a.k = a.k',
  q22onetype: 'MATCH (a:P) WHERE a.n = 7 SET a.k = a.k',
  q22onebare: 'MATCH (a:P) WHERE a.n = 7 SET a.k = a.k',
  q22eonebare: 'MATCH (a:P)-[e:E]->() WHERE a.n = 7 SET e.w = 2',
  q22eonereq: 'MATCH (a:P)-[e:E]->() WHERE a.n = 7 SET e.w = 2',
  q22eonetype: 'MATCH (a:P)-[e:E]->() WHERE a.n = 7 SET e.w = 2',
  q22eoneuniq: 'MATCH (a:P)-[e:E]->() WHERE a.n = 7 SET e.w = 2',
  q22eoneuniqv: 'MATCH (a:P)-[e:E]->() WHERE a.n = 7 SET e.u = e.u',
  q22eonebarev: 'MATCH (a:P)-[e:E]->() WHERE a.n = 7 SET e.u = e.u',
  q22ecardbare: 'MATCH (a:P {n: 7}), (b:P {n: 8}) INSERT (a)-[:F]->(b)',
  q22ecard: 'MATCH (a:P {n: 7}), (b:P {n: 8}) INSERT (a)-[:F]->(b)',
  q23commaw: 'MATCH (a:P), (b:P) WHERE a.n = 7 AND b.n = 8 RETURN count(*) AS c',
  q23commai: 'MATCH (a:P {n: 7}), (b:P {n: 8}) RETURN count(*) AS c',
  q24where: 'MATCH (a:P) WHERE a.n = 7 RETURN a.k AS k',
  q24with: 'MATCH (a:P) WITH a, a.k AS k WHERE a.n = 7 RETURN k',
  q24withv: 'MATCH (a:P) WITH a.n AS v, a.k AS k WHERE v = 7 RETURN k',
  q24let: 'MATCH (a:P) LET v = a.n FILTER v = 7 RETURN a.k AS k',
  q24hop: 'MATCH (a:P)-[:E]->(b) WITH a, b WHERE a.n = 7 RETURN b.k AS k',
  q25dist: 'MATCH (a:P) WITH DISTINCT a WHERE a.n = 7 RETURN a.k AS k',
  q25distv: 'MATCH (a:P) WITH DISTINCT a.n AS v, a.k AS k WHERE v = 7 RETURN k',
  q26opt:
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE a.n = 7 RETURN a.k AS k, b.k AS bk',
  q26optw: 'MATCH (a:P) WHERE a.n = 7 OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, b.k AS bk',
  q27agg: 'MATCH (a:P)-[:E]->(b) WITH a, count(b) AS c WHERE a.n = 7 RETURN c',
  q27aggv: 'MATCH (a:P)-[:E]->(b) WITH a.n AS v, count(*) AS c WHERE v = 7 RETURN c',
  q27aggw: 'MATCH (a:P)-[:E]->(b) WHERE a.n = 7 WITH a, count(b) AS c RETURN c',
  q28arith: 'MATCH (a:P) WHERE a.n = 3 + 4 RETURN a.k AS k',
  q29opt1: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(z) AS c',
  q29opt2: 'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(z:P) RETURN count(z) AS c',
  q29hop2c: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN count(z) AS c',
  q30optg: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN a.k AS g, count(z) AS c',
  q31optmax: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN a.k AS g, max(z.n) AS c',
  q31optcntk: 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN a.k AS g, count(z.k) AS c',
  q31plainmax: 'MATCH (a:P)-[:E]->(z:P) RETURN a.k AS g, max(z.n) AS c',
  q30plaing: 'MATCH (a:P)-[:E]->(z:P) RETURN a.k AS g, count(z) AS c',
  q30optg2: 'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(z:P) RETURN x.k AS g, count(z) AS c',
  q30plaing2: 'MATCH (a:P)-[:E]->(x:P)-[:E]->(z:P) RETURN x.k AS g, count(z) AS c',
  q23commaws: 'MATCH (a:P), (b:P) WHERE a.n = 7 AND b.n = 8 RETURN a.k AS x, b.k AS y',
  q22setix: 'MATCH (a:P) SET a.u = a.n',
  q22insu: 'MATCH (a:P) INSERT (:T {id2: a.n})',
  q22insuniq: 'MATCH (a:P) INSERT (:T {id2: a.n})',
  q16ecount: 'MATCH ()-[e:E]->() RETURN count(*) AS c',
  g16dropnone: "g.E().hasLabel('F').drop()",
  q17labels: 'MATCH (a:P) RETURN labels(a) AS l',
  q17hoplabel: 'MATCH (a:P)-[:E]->(z:P) RETURN count(z) AS c',
  g17label: "g.V().hasLabel('P').out('E').hasLabel('P').label().count()",
  g16fvalues: "g.E().hasLabel('F').values('k').count()",
  g16fid: "g.E().hasLabel('F').id().count()",
  q16dropnone: 'MATCH ()-[f:F]->() DELETE f',
  g16evalues: "g.E().hasLabel('E').values('k').count()",
  q16evalues: 'MATCH ()-[e:E]->() RETURN count(e.k) AS c',
  q16insertpath: 'MATCH (a:P) INSERT (a)-[:F]->(:T {k: a.k})',
  q16detach: 'MATCH (t:T) DETACH DELETE t',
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

const q = SHAPES[SHAPE];

if (q === undefined) {
  throw new Error(`unknown SHAPE ${SHAPE}; have ${Object.keys(SHAPES).join('|')}`);
}

// The same generator as `tools/wasmmem-2425.mjs`, so a time here and a peak there are one fixture.
const lines = [];

for (let i = 0; i < NODES; i += 1) {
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

for (let e = 0; e < NODES * FANOUT; e += 1) {
  const i = e % NODES;
  const hop = Math.floor(e / NODES);

  lines.push(
    JSON.stringify({
      type: 'edge',
      id: `e${e}`,
      from: `v${i}`,
      to: `v${(i * 7 + 3 + hop * 2_654_435_761) % NODES}`,
      labels: ['E'],
      properties: {},
    }),
  );
}

// Non-idempotent write rows (item 2742): an UNTIMED setup before each rep and an untimed undo after it, so every rep
// sees the same graph. (Deletes leave tombstones, so ids still grow across reps — the live graph does not.)
const SETUP = {
  g16fvalues: 'MATCH (a:P) INSERT (a)-[:F {k: a.k}]->(a)',
  g16fid: 'MATCH (a:P) INSERT (a)-[:F]->(a)',
  g16dropv: 'MATCH (a:P) INSERT (:T {k: a.k})',
  g16drope: 'MATCH (a:P) INSERT (a)-[:F]->(a)',
  q16detach: 'MATCH (a:P) INSERT (a)-[:F]->(:T {k: a.k})',
  q15deletewide: 'MATCH (a:P) INSERT (:T {k: a.k})',
  q15deletenode: 'MATCH (a:P) INSERT (:T {k: a.k})',
  q15deleteedge: 'MATCH (a:P) INSERT (a)-[:F]->(a)',
};
// Once, before any rep (item 2744): give ONE node 50 more properties, so the store carries ~52 columns while each
// deleted node carries one.
const PRE = {
  q22eoneuniqv: 'MATCH ()-[e:E]->() SET e.u = element_id(e)',
  q22eonebarev: 'MATCH ()-[e:E]->() SET e.u = element_id(e)',
  q22eonebare: 'MATCH ()-[e:E]->() SET e.w = 1',
  q22eonereq: 'MATCH ()-[e:E]->() SET e.w = 1',
  q22eonetype: 'MATCH ()-[e:E]->() SET e.w = 1',
  q15deletewide: `MATCH (a:P) WHERE a.n = 0 SET ${Array.from({ length: 50 }, (_, i) => `a.p${String(i)} = 1`).join(', ')}`,
};
const UNDO = {
  q22ecardbare: 'MATCH ()-[f:F]->() DELETE f',
  q22ecard: 'MATCH ()-[f:F]->() DELETE f',
  q22insu: 'MATCH (t:T) DELETE t',
  q22insuniq: 'MATCH (t:T) DELETE t',
  g16fvalues: 'MATCH ()-[f:F]->() DELETE f',
  g16fid: 'MATCH ()-[f:F]->() DELETE f',
  g16addv: 'MATCH (t:T) DELETE t',
  g16adde: 'MATCH ()-[f:F]->() DELETE f',
  q16insertpath: 'MATCH (t:T) DETACH DELETE t',
  q15insertnode: 'MATCH (t:T) DELETE t',
  q15insertedge: 'MATCH ()-[f:F]->() DELETE f',
};

const parts = await createWasmEngineParts(readFileSync(WASM));
const g = graphFromNdjson(parts.backend, `${lines.join('\n')}\n`);
const times = [];
let answer = '';

if (PRE[SHAPE]) {
  g.query(PRE[SHAPE]);
}

// Declared constraints for a row (item 2767), created once before any rep.
const CONSTRAINTS = {
  q22setuniq: [['unique', 'P', 'u']],
  q22oneuniq: [['unique', 'P', 'u']],
  q22oneix: [
    ['unique', 'P', 'u'],
    ['index', 'P', 'u'],
  ],
  q22setix: [
    ['unique', 'P', 'u'],
    ['index', 'P', 'u'],
  ],
  q22insuniq: [['unique', 'T', 'id2']],
  q22onereq: [['required', 'P', 'k']],
  q22onetype: [['type', 'P', 'k']],
  q22eonereq: [['ereq', 'E', 'w']],
  q22eonetype: [['etype', 'E', 'w']],
  q22eoneuniq: [['euniq', 'E', 'u']],
  q22eoneuniqv: [['euniq', 'E', 'u']],
  q22ecard: [['card', 'P', 'F']],
  q24where: [['index', 'P', 'n']],
  q24with: [['index', 'P', 'n']],
  q24withv: [['index', 'P', 'n']],
  q24let: [['index', 'P', 'n']],
  q24hop: [['index', 'P', 'n']],
  q25dist: [['index', 'P', 'n']],
  q25distv: [['index', 'P', 'n']],
  q26opt: [['index', 'P', 'n']],
  q26optw: [['index', 'P', 'n']],
  q27agg: [['index', 'P', 'n']],
  q27aggv: [['index', 'P', 'n']],
  q27aggw: [['index', 'P', 'n']],
  q28arith: [['index', 'P', 'n']],
};

for (const [kind, label, key] of CONSTRAINTS[SHAPE] ?? []) {
  if (kind === 'unique') {
    g.createUniqueConstraint(label, key);
  }

  if (kind === 'required') {
    g.createRequiredConstraint(label, key);
  }

  if (kind === 'type') {
    g.createTypeConstraint(label, key, 'number');
  }

  if (kind === 'ereq') {
    g.createEdgeRequiredConstraint(label, key);
  }

  if (kind === 'etype') {
    g.createEdgeTypeConstraint(label, key, 'number');
  }

  if (kind === 'euniq') {
    g.createEdgeUniqueConstraint(label, key);
  }

  if (kind === 'card') {
    g.createCardinalityConstraint(label, key, 'out', 0, 5);
  }

  if (kind === 'index') {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: [key] });
  }
}

for (let r = 0; r < REPS; r += 1) {
  if (SETUP[SHAPE]) {
    g.query(SETUP[SHAPE]);
  }

  const t0 = performance.now();
  const out = q.startsWith('g.') ? g.gremlin(q) : g.query(q);

  times.push(performance.now() - t0);

  if (UNDO[SHAPE]) {
    g.query(UNDO[SHAPE]);
  }

  // A large answer is HASHED over its SORTED rows: two routes may return rows in different orders
  // (row order is unspecified), and a count alone cannot tell two answers apart.
  answer =
    Array.isArray(out) && out.length <= 100
      ? JSON.stringify(out)
      : `${String(out.length)} rows sha1 ${createHash('sha1')
          .update(
            out
              .map((row) => JSON.stringify(row))
              .sort()
              .join('\n'),
          )
          .digest('hex')
          .slice(0, 12)}`;
}

const kept = times.slice(WARM).sort((a, b) => a - b);
const median = kept[Math.floor(kept.length / 2)];

console.log(
  `${SHAPE.padEnd(13)} F=${String(FANOUT)} median ${median.toFixed(2).padStart(9)} ms  ` +
    `series ${times.map((t) => t.toFixed(1)).join(' ')}  answer ${answer}`,
);
g.free();
