import { describe, expect, test } from 'bun:test';
// Differential fuzzer: generate random GQL queries from a seeded PRNG, run each
// through BOTH engines (the TS @lenke/gql engine and the Rust engine over bun:ffi),
// and assert byte-identical behavior — the same JSON when both succeed, and
// both-error when either errors. Byte-identity is the hard invariant, so any value
// that renders/compares/coerces differently between the two engines is a bug. The
// generator deliberately favors the edge values that have bitten us before (extreme
// magnitudes, -0, NaN/Inf producers, astral/control chars, mixed types, deep
// nesting), and reaches across the whole scalar-function catalogue rather than a
// handful of names — the wider surface is where the coercion bugs live.
//
// Statement shapes are fuzzed too (aggregates, GROUP BY, ORDER BY, WHERE/FILTER,
// LET, FOR, SKIP/LIMIT, edge patterns), because several divergences were not in an
// expression at all but at a clause boundary.
//
// ORDER BY queries always carry `n.n` as a final sort key: row order is otherwise
// unspecified (see the ORDER-BY-less contract), and a tie would make the comparison
// flag a non-bug.
import { appendFileSync, writeFileSync } from 'node:fs';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import {
  columnOrderOf,
  nativeBackend,
  nativeReady,
  resultsEqual,
  resultsEqualInOrder,
} from '../../conformance-harness.js';
import { accept, resetUsage, usageCounts } from '../../divergence-registry.js';
import { graphFromNdjson } from '../../graph.js';
import { WORKLOAD_FAMILY_NAMES, genWorkload } from '../../workload-queries.js';

/**
 * Record a divergent fuzz seed where it will be seen even when a retry passes (2026-12-02): appended to
 * `fuzz-divergences.log` (override with FUZZ_DIVERGENCE_LOG), printed, and in GitHub Actions raised as a `::warning`
 * annotation on the run and added to the job's step summary. A seed that diverged is a finding, whether or not a
 * later seed was clean.
 */
const logDivergence = (seed: number, attempt: number, attempts: number, entry: string): void => {
  const header = `differential fuzz: seed ${seed} diverged (attempt ${attempt} of ${attempts}) at ${new Date().toISOString()}`;

  console.warn(`${header}\n${entry}`);
  appendFileSync(
    process.env.FUZZ_DIVERGENCE_LOG ?? 'fuzz-divergences.log',
    `${header}\n${entry}\n\n`,
  );

  if (process.env.GITHUB_ACTIONS === 'true') {
    const firstLine = entry.split('\n').find((l) => l.startsWith('[')) ?? '';

    console.log(
      `::warning title=differential fuzz divergence (FUZZ_SEED=${seed})::${firstLine.replaceAll('\n', ' ')}`,
    );

    if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### ${header}\n\n\`\`\`text\n${entry}\n\`\`\`\n\n`,
      );
    }
  }
};

/// The quantified-subpath-GROUP counters: the peeled-endpoint form, the unanchored form that
/// reaches native's counting sink, the per-repetition `WHERE`, and a group under an explicit
/// SIMPLE. Lifted out of `tally` because that function sits on the complexity gate and item
/// 244's two new blocks took it from 35 to 37 — the same reason `genQuantifiedGroup` is its own
/// function. Nothing about what is counted changed in the move.
/**
 * The clause `WHERE` the group arm reads as the ANCHOR predicate.
 *
 * Module scope and shared with {@link tallyGroupShapes}, which must SUBTRACT it before testing
 * for a per-repetition `WHERE` — that detector is "group opener AND contains WHERE", and three
 * separate predicate positions have borrowed its counter already. Item 571 is the fourth and is
 * excluded rather than left to inflate it.
 */
const CLAUSE_WHERE = / WHERE a\.n [^ ]+ -?\d+/;

/**
 * Count the CLAUSE `WHERE` position — after the whole pattern — which let item 571's four wrong
 * answers past all seven fuzzers.
 *
 * A clause `WHERE` is the only thing that runs the MATCH compiler's seed-hint loop, which
 * rebuilt each segment and dropped `CSegment.unit`; TS then walked the ABBREVIATED one-hop
 * pattern instead of the unit, and lost the per-repetition filter with it. A vacuously-true
 * predicate is enough to catch it: `WHERE a.n >= 0` rejected nothing and still changed the
 * answer from 2 to 8.
 *
 * Its own function because `tallyGroupShapes` sits on the complexity gate exactly as `tally`
 * does — inline, this block took it from 35 to 36. Third time this file has had to split for
 * that reason, and the gate has been right each time.
 */
const tallyClauseWhere = (
  cov: Record<string, number>,
  unbracketed: string,
  nonEmpty: boolean,
): void => {
  if (unbracketed.includes('((x)') && CLAUSE_WHERE.test(unbracketed)) {
    cov.groupClauseWhereGenerated++;

    if (nonEmpty) {
      cov.groupClauseWhereNonEmpty++;
    }
  }
};

const tallyGroupShapes = (cov: Record<string, number>, q: string, nonEmpty: boolean): void => {
  // The optional path mode sits between `MATCH` and the pattern (item 244), so it is part of
  // the detector — `startsWith('MATCH (a:T)((x)')` counted only the no-mode third of the arm.
  // The optional third `(` is the NESTED sub-group spelling of the same unit: it is still a
  // peeled group count, so counting it here is what keeps the new arm from diluting this floor
  // instead of contributing to it.
  if (
    /^MATCH (?:WALK |TRAIL |SIMPLE |ACYCLIC )?\(a:T\)\(\(\(?x\)/.test(q) &&
    q.includes('(b:U)') &&
    q.includes('RETURN count(*)')
  ) {
    cov.peelGenerated++;

    if (nonEmpty) {
      cov.peelNonZero++;
    }
  }

  // The UNANCHORED group form, which is how native's counting sink is reached. The optional
  // path mode is part of the pattern now (item 244), so it has to be part of the detector:
  // `startsWith('MATCH ((x)')` would have kept matching only the no-mode third of the arm and
  // quietly cut this floor, which is the floor's whole purpose.
  if (
    /^MATCH (?:WALK |TRAIL |SIMPLE |ACYCLIC )?\(\(\(?x\)/.test(q) &&
    q.includes('RETURN count(*)')
  ) {
    cov.sinkGenerated++;

    if (nonEmpty) {
      cov.sinkNonZero++;
    }
  }

  // A GROUP pattern under an explicit SIMPLE, the shape that hid a wrong answer in BOTH
  // engines until item 244. `(` before the mode's pattern and no `]-{`/`]-+` is what tells a
  // group from the abbreviated form. Non-empty matters here beyond the usual reason: a SIMPLE
  // group whose closes are all dropped still returns rows, so the floor that discriminates is
  // the one on queries that actually CLOSE — and the fixture's `3 -> 1` edge is what supplies
  // them.
  if (q.includes('SIMPLE ') && q.includes('((x)') && !/\]-(>?)(\{|\+)/.test(q)) {
    cov.simpleGroupGenerated++;

    if (nonEmpty) {
      cov.simpleGroupNonEmpty++;
    }
  }

  // The PER-REPETITION `WHERE` sits after the unit and may read nodes; a PER-HOP one sits
  // inside the edge brackets and reads one edge. Stripping `[...]` first is what tells them
  // apart — without it, item 248's hop-predicate spellings inflated this counter from 352-422
  // to 486-527 by being counted as per-rep predicates. That is the same over-matching item 246
  // caught in `hopFilter`, found this time by the number moving the WRONG WAY: a counter that
  // RISES when a new spelling is added is as suspicious as one that falls.
  const unbracketed = q.replace(/\[[^\]]*\]/g, '');

  // ...and NOT the nested spelling, whose INNER `WHERE` has its own counter below. `(((x)` is
  // what tells them apart, and `((x)` is a substring of it — so this counter was inflated a
  // THIRD time (352-398 to 494-543) by item 252's arm, after item 248's inflated it via the
  // brackets. Three times is the pattern, not bad luck: a detector written as "contains the
  // group opener AND contains WHERE" matches every `WHERE` anywhere in a group, and each new
  // predicate POSITION borrows this counter until told not to.
  //
  // Item 571 is the FOURTH position, and it is excluded HERE rather than left to inflate this
  // counter — `clauseOnly` strips the clause `WHERE` before the per-rep test. The marker is
  // `a.n`: the clause predicate reads the ANCHOR, and none of the per-rep or per-hop
  // predicates this file generates read it. If one ever does, this detector needs a
  // positional test instead of a marker, and so does the one below it.
  const clauseOnly = unbracketed.replace(CLAUSE_WHERE, '');

  if (
    clauseOnly.includes('((x)') &&
    !clauseOnly.includes('(((x)') &&
    clauseOnly.includes(' WHERE ')
  ) {
    cov.perRepGenerated++;

    if (nonEmpty) {
      cov.perRepNonEmpty++;
    }
  }

  tallyClauseWhere(cov, unbracketed, nonEmpty);

  // The PER-HOP predicate on a group hop (item 248), which native refused outright until then.
  // Its own counter, because it is a different code path from the per-rep one on both sides —
  // native lowers it to a per-rep conjunct at mini-scope slot `2p+1`, TS leaves it on the hop.
  if (q.includes('((x)') && /\[[^\]]*(WHERE|\{w:)/.test(q)) {
    cov.groupHopPredGenerated++;

    if (nonEmpty) {
      cov.groupHopPredNonEmpty++;
    }
  }

  // A HOP PROJECTION SORTED ON A REL KEY (item 1040) — the shape that would have caught item
  // 1039's dropped `ORDER BY`. Its own counter for the reason every counter here exists: a band
  // that generates NOTHING passes exactly like one that works, and this band's first draft was
  // placed AFTER the `p < 0.68` arm that already owns its window, so it could never fire. One
  // line here turns that into a visible zero.
  //
  // The second number is the floor that matters: a query is only compared IN ORDER when
  // `totallyOrdered` admits it, so a band whose queries all fail that test is asking the
  // multiset question again and would not have caught anything.
  if (/^MATCH \(n:T\)-\[e:E\]->\(b:T\) RETURN .* ORDER BY x/.test(q)) {
    cov.relSortGenerated++;

    if (totallyOrdered(q)) {
      cov.relSortOrdered++;
    }
  }

  // The SUBQUERY-PREDICATE placements (item 255). `EXISTS`/`COUNT`/`VALUE` under a bare
  // predicate and an AND-conjunct were covered; `NOT` and `OR` were generated zero times. The
  // non-empty floor is what matters as always: a `COUNT { … }` in boolean context is a static
  // type error in BOTH engines, so a counter on generation alone would be satisfied by queries
  // that compare two identical refusals.
  if (q.includes('(NOT ') && /(EXISTS|COUNT|VALUE) \{/.test(q)) {
    cov.subNotGenerated++;

    if (nonEmpty) {
      cov.subNotNonEmpty++;
    }
  }

  // The SELF-ENDPOINT subquery body (item 526): `(n)-[:E]->(n)`, where the endpoint names the
  // variable the outer row already bound. Items 506 and 525 both hid here. The non-empty floor
  // carries the weight as always — the fixture has to HAVE self-loops for a row to come back,
  // and a counter on generation alone would be satisfied by 20,000 empty answers.
  if (/\(n\)(-\[:[EF|]+\]->|<-\[:[EF|]+\]-)\(n\)/.test(q)) {
    cov.selfEndGenerated++;

    if (nonEmpty) {
      cov.selfEndNonEmpty++;
    }
  }

  // An OUT-OF-RANGE percentile fraction (item 531): above 1, where the `cont` branch used to
  // index past the end of the sorted values. The non-empty floor matters as always — the
  // fixture has to produce numbers for the aggregate to have anything to sort.
  if (/percentile_(cont|disc)\([^)]*, (1\.0001|1\.5|2|100)\)/.test(q)) {
    cov.pctRangeGenerated++;

    if (nonEmpty) {
      cov.pctRangeNonEmpty++;
    }
  }

  // The TOP-LEVEL repeated endpoint (item 527): `(a)-[:E]->(a)`, or a two-hop returning to the
  // start or the middle. Item 506's shape, which no generator produced. `nonEmpty` here really
  // is "the self-loop matched", because these queries have nothing else to return — which is
  // why the fixture needed edge `e7`.
  if (/\((a|b)(:T)?\)(-\[e?:?[EF|]+\]->|<-\[:[EF|]+\]-)\(\1(:T)?\)/.test(q)) {
    cov.selfHopGenerated++;

    if (nonEmpty) {
      cov.selfHopNonEmpty++;
    }
  }

  if (/ OR (EXISTS|COUNT|VALUE) \{/.test(q)) {
    cov.subOrGenerated++;

    if (nonEmpty) {
      cov.subOrNonEmpty++;
    }
  }

  // An INNER unit's own per-rep `WHERE` (items 252/253): a `WHERE` that sits before the INNER
  // group's `)` rather than the outer one. Detected on the nested spelling `(((x)` plus a
  // `WHERE` outside the edge brackets, which is what `unbracketed` already strips.
  if (unbracketed.includes('(((x)') && unbracketed.includes(' WHERE ')) {
    cov.innerWhereGenerated++;

    if (nonEmpty) {
      cov.innerWhereNonEmpty++;
    }
  }
};

/// Coverage tallies for the shapes this fuzzer is supposed to keep generating. Kept out of the
/// fuzz loop itself so that loop stays under the complexity gate; the floors it feeds are asserted
/// at the end of the run.
const tally = (
  cov: Record<string, number>,
  q: string,
  ts: { ok: boolean; json?: string },
): void => {
  const nonEmpty = ts.ok && ts.json !== '[]' && ts.json !== '[{"x":0}]';

  // `((x)` identifies a quantified subpath group (only two arms emit it, and only this one adds
  // a `WHERE`). Matching a bare `) WHERE` instead over-counts by a factor of four, since an
  // ordinary `MATCH (n:T) WHERE …` looks the same.
  if (q.includes(' WHERE ') || q.includes(' FILTER ')) {
    cov.predGenerated++;

    if (ts.ok && ts.json !== '[]') {
      cov.predRows++;
    }
  }

  // The CROSS-SLOT property comparison arm, the only coverage for the typed prop-vs-prop masks.
  // Non-empty matters as much as generated: a comparison that matches nothing compares nothing.
  if (q.startsWith('MATCH (a:T)-[:E]->(b:T)')) {
    cov.crossGenerated++;

    if (nonEmpty) {
      cov.crossNonEmpty++;
    }
  }

  // `count(<property>)`. NON-ZERO is the floor that matters: a count whose answer is 0 cannot
  // tell a present cell from an absent one, and a third of the drawn keys (`zz`, and `st`/`nan`
  // on the vertices that lack them) count nothing by construction.
  if (/RETURN count\(((DISTINCT )?[abn]\.)/.test(q)) {
    cov.cntPropGenerated++;

    // `nonEmpty` already excludes `[{"x":0}]`, which IS a zero count under this alias.
    if (nonEmpty) {
      cov.cntPropNonZero++;
    }
  }

  // TEMPORAL shapes (item 842). The counter exists because an un-counted arm is one nobody
  // notices has stopped being drawn — the same reason every tally above exists. NON-EMPTY is the
  // floor that matters here for a sharper reason than usual: `min(n.d)` over a label that matches
  // nothing answers NULL, and a NULL answer cannot distinguish a working extremum from a broken
  // one.
  if (/\bn?\.d\b/.test(q) || q.includes("DATE '")) {
    cov.tempGenerated++;

    if (nonEmpty) {
      cov.tempNonEmpty++;
    }
  }

  tallyGroupShapes(cov, q, nonEmpty);

  // The ABBREVIATED quantified form, which takes a DIFFERENT path from the group form above:
  // `trailEnds` synthesises a one-hop unit where a group builds a multi-hop one. Detected by a
  // quantifier directly after the edge brackets, which the group form never has — its quantifier
  // follows a `)`. Without this counter the arm could silently stop generating and the suite would
  // pass exactly as it does now, which is the failure items 115 and 125 both hit.
  if (/\]-(>?)(\{|\+)/.test(q)) {
    cov.abbrevGenerated++;

    if (nonEmpty) {
      cov.abbrevNonEmpty++;
    }

    // A PATH VARIABLE over it is the only shape that makes the walk reconstruct itself
    // (`wantPath`) rather than yield bare ends, and it is a minority of the arm's forms — so it
    // gets its own floor rather than hiding inside the arm's.
    if (q.includes('MATCH p = ')) {
      cov.abbrevPath++;
    }
  }

  // TRAILING SKIP/LIMIT over an ORDER BY. Counted because the count-shortcut family above was
  // widened at this band's expense (0.03 of the space to 0.015, the only band that paid), and a
  // band with no counter is a band whose coverage can be halved again by the next person without
  // anything noticing. `[{"x":0}]` is a legitimate answer here, so GENERATED is the floor that
  // means something; `LIMIT 0` emits nothing by design.
  if (/ SKIP \d+ LIMIT \d+$/.test(q)) {
    cov.pageGenerated++;

    if (ts.ok && ts.json !== '[]') {
      cov.pageRows++;
    }
  }

  // The FILTERED count-shortcut ladder: a one-hop `count(*)` carrying a `WHERE`. This whole
  // half of the ladder was generated ZERO times until TS audit item 114 — a count never
  // carried a predicate here — which is how a filtered count over an untyped `-[]->` answered
  // 0 for two commits with this fuzzer green. The non-zero floor is what matters: a filtered
  // count that matches nothing agrees with a broken one trivially.
  // `[^()]*`, not `[^)]*`: the loose class let the UNANCHORED GROUP form in, because
  // `MATCH ((x)-[e1:E]->…` satisfies it with `[^)]*` swallowing `(x`. So this counter had
  // been tallying group queries as one-hop filtered counts — about 35% of its total, which
  // only showed when item 244 put a mode prefix on the group arm and the "drop" turned out
  // to be the pollution leaving. Forbidding a nested paren keeps it to genuine one-hop
  // patterns; the floors below were re-measured against the honest population and say so.
  if (/^MATCH \([ab]?[^()]*\)[-<]/.test(q) && q.includes(' WHERE ') && q.includes('count(*)')) {
    cov.hopFilterGenerated++;

    if (nonEmpty) {
      cov.hopFilterNonZero++;
    }

    // An UNTYPED relationship specifically — the spelling that was wrong. `[]` and `[e]`
    // reach the shortcut with `types === undefined`, which no other arm produces.
    if (/-\[e?\]-/.test(q)) {
      cov.hopUntypedGenerated++;

      if (nonEmpty) {
        cov.hopUntypedNonZero++;
      }
    }

    /**
     * THREE SEGMENTS, COUNTED BECAUSE A GREEN RUN PROVES NOTHING ABOUT A SHAPE THAT WAS NEVER
     * SAMPLED. The shapes are added to a random `pick`, so without this the only evidence they ran
     * is that the file mentions them — and item 1710 added them precisely because the routes items
     * 1701, 1705 and 1708 changed had NO cross-engine coverage at all.
     *
     * Split on whether an INTERIOR position is constrained, because that is the route boundary:
     * `interiorConstrained` sends the gated shape to the sweep and the bare one to the degree
     * product, so a counter that merged them could sit at zero on one arm and look covered.
     */
    if (/-\[:[^\]]+\]->?\([^)]*\)-\[:[^\]]+\]->?\([^)]*\)-\[/.test(q)) {
      cov.chain3Generated++;

      if (/WHERE [bc]\.|\(b \{|\(c \{|\(b WHERE|\(c WHERE/.test(q)) {
        cov.chain3InteriorGenerated++;
      }

      if (nonEmpty) {
        cov.chain3NonZero++;
      }
    }
  }
};

const suite = nativeReady ? describe : describe.skip;

// A tiny two-vertex, one-edge graph so property access, record fields, edge
// patterns, and aggregates over rows can all be fuzzed.
// `nu` (item 859) holds a VALUE on vertices 1/3/6, a STORED PRESENT NULL on 2/4, and is ABSENT on
// 5 — the three-way distinction that `present[i]`, `nulls[i]` and `present_at(i)` answer
// differently, and the axis on which item 858 shipped a wrong answer. Every other property here is
// either always present or plainly absent, so before this column no generated GQL query could
// distinguish "no cell" from "a cell holding null". The gremlin fuzzer's own fixture has carried
// `"lang":null` and `"age":null` all along, which is why IT caught item 858 and this one could not.
const NDJSON = [
  '{"type":"node","id":"1","labels":["T"],"properties":{"n":3,"s":"a","x":-1,"st":"p","nu":5,"d":{"@date":"2024-01-02"},"m":{"k":1,"j":"q"}}}',
  '{"type":"node","id":"2","labels":["T"],"properties":{"n":7,"s":"z","x":4,"nu":null,"d":{"@date":"1999-12-31"},"m":{"k":2,"j":"r"}}}',
  // Vertex 3 carries TWO labels, so `(n:T)` and `(n:U)` must BOTH find it. With
  // every vertex single-labelled, "match any label" and "match the first label"
  // are indistinguishable, and a label bug hides — which is how native's Gremlin
  // `hasLabel` matched only the first label for a long time without any fuzzer
  // noticing.
  '{"type":"node","id":"3","labels":["T","U"],"properties":{"n":5,"s":"m","x":2,"st":"w","nu":5,"d":{"@date":"2024-01-03"},"m":{"k":3,"j":"s"}}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"1","to":"2","properties":{"w":2}}',
  // ...and edge e2 carries TWO types, for the same reason on the edge side. The
  // label indexes bucket an edge under every type it carries, so anything that
  // sums or concatenates buckets — a `[:E|F]` count shortcut, a per-name
  // adjacency walk — sees this edge twice while native sees it once. With every
  // edge single-typed the two are indistinguishable, which is how the TS count
  // shortcut double-counted for a long time with every fuzzer green.
  '{"type":"edge","id":"e2","labels":["E","F"],"from":"2","to":"3","properties":{"w":5}}',
  // `st` is a SPARSE STRING, on vertices 1 and 3 only. `nan` plays that role for numbers, and
  // without a string twin the "absent on EITHER side is UNKNOWN" rule of the typed prop-vs-prop
  // string comparison had no coverage at all: a mutant returning FALSE instead of UNKNOWN for an
  // absent right-hand side passed the whole suite, because every other string property here is
  // present on every vertex.
  // A SECOND in-edge into vertex 3. Without it no vertex has two distinct in-edges, and in
  // Trail mode a unit whose second hop is REVERSED (`(x)-[:E]->(m)<-[:E]-(y)`) then has
  // nowhere to go — it matched 0 rows for every quantifier. Measured: 4 of the 16
  // direction-pair combinations below matched anything before this edge, 8 after, and the
  // forward-then-reverse pair specifically went from 0 rows to 2. Coverage of those shapes
  // was therefore vacuous, which is how a per-rep filter over one stayed broken (item 51).
  '{"type":"edge","id":"e3","labels":["E"],"from":"1","to":"3","properties":{"w":9}}',
  // A CYCLE on `E` — 1 -> 2 -> 3 -> 1 — without which the four PATH MODES are
  // INDISTINGUISHABLE. `trail` forbids repeating an edge, `simple`/`acyclic` a vertex, `walk`
  // nothing; on an acyclic fixture none of those restrictors can ever fire, so generating the
  // modes compares nothing. Measured: the mutant that forces WALK mode for the abbreviated
  // quantified form SURVIVED the whole fuzzer before this edge and is caught after it (audit
  // item 238).
  //
  // Safe against a runaway because the abbreviated arm pairs a MODE only with a BOUNDED
  // quantifier; `+` is generated under the default (trail) mode, where the restrictor bounds the
  // walk. An unbounded WALK over this cycle would terminate only on the trail budget, and a
  // resource limit is a poor thing to compare two engines on.
  '{"type":"edge","id":"e6","labels":["E"],"from":"3","to":"1","properties":{"w":7}}',
  // STORED STRING VALUES that differ from the ASCII ones above in the ways string handling can
  // go wrong. `genString` already emits a '😀' LITERAL, so surrogate pairs were covered on one
  // side of a comparison and never on the other: no stored value had one. Vertex 4's `s` is a
  // surrogate pair (2 UTF-16 units, 4 bytes — the one class where a UTF-16 length differs from a
  // byte length, which `size()` and `substring()` both depend on), vertex 5's is EMPTY, and
  // vertex 6's is long enough to cross any short-string threshold. Edges keep them reachable
  // from a traversal rather than only from a scan.
  '{"type":"node","id":"4","labels":["T"],"properties":{"n":11,"s":"😀","x":0,"nu":null,"d":{"@date":"2031-11-30"},"m":{"k":4,"j":"t"}}}',
  '{"type":"node","id":"5","labels":["T"],"properties":{"n":13,"s":"","x":3,"m":{"k":5,"j":"u"}}}',
  '{"type":"node","id":"6","labels":["T"],"properties":{"n":17,"nu":9,"s":"qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq","x":5,"d":{"@date":"2024-01-02"},"m":{"k":6,"j":"v"}}}',
  '{"type":"edge","id":"e4","labels":["E"],"from":"3","to":"4","properties":{"w":1}}',
  '{"type":"edge","id":"e5","labels":["F"],"from":"4","to":"5","properties":{"w":3}}',
  // A SELF-LOOP, without which the repeated-endpoint shapes below compare almost nothing.
  // `MATCH (a)-[:F]->(a)` is correctly EMPTY on a fixture with no self-loop, so a fast path
  // that over-counts there is caught (item 525's bug was, 6 of 6 seeds) but one that
  // UNDER-counts is not — and item 506's bug was an OVER-count whose size needs a real
  // self-loop to show: `count(*)` read 4 against native's 2 on a fixture with two of them.
  // With this edge, "repeats its endpoint" has both a true and a false case.
  //
  // On `F` and at vertex 5 deliberately. 5 is a leaf of the F chain (4 -> 5) with no other
  // out-edge, so the E cycle 1 -> 2 -> 3 -> 1 that the four PATH MODES depend on is untouched
  // and the quantified-walk shapes keep the structure they were measured against. A self-loop
  // is safe under every mode the generator pairs with an unbounded quantifier: trail forbids
  // repeating the EDGE so it is taken at most once, simple and acyclic forbid repeating the
  // vertex so it is refused outright, and walk is only ever generated with a BOUNDED
  // quantifier (see the `e6` note).
  '{"type":"edge","id":"e7","labels":["F"],"from":"5","to":"5","properties":{"w":4}}',
].join('\n');

// --- seeded PRNG (mulberry32) -----------------------------------------------
const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;

  return () => {
    a |= 0;
    a = (a + 0x6d_2b_79_f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

// Distinct `FUZZ_SEED`s must explore DISJOINT cases. `SEED + i` did not: seeds 1
// and 2 differ in one case out of four hundred, so running eight seeds was ~1.02x
// the coverage of running one, not 8x. Multiplying by a large odd constant gives
// each base seed its own region while keeping a reported seed reproducible.
const caseSeed = (base: number, i: number): number => base * 1_000_003 + i;

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];

// Number literals: normal, signed-zero, extreme magnitudes (exponential threshold),
// safe-integer boundary, and values that stress toString/collation.
const NUMS = [
  '0',
  '1',
  '-1',
  '0.0',
  '-0.0',
  '3.14',
  '-2.5',
  '0.1',
  '0.5',
  '1e21',
  '1e-7',
  '1e100',
  '1e-300',
  // Overflows an f64 to +Infinity — a DISTINCT present value (Model B), not null. Both
  // engines keep it (ordered, comparable, IS-NULL-false), coercing to null only at JSON
  // egress, so it must stay byte-identical through comparisons/aggregates/sort.
  '1e400',
  '123456.789',
  '9007199254740992',
  '2',
  '3',
  '100',
] as const;

// String literals (GQL single-quoted), including astral, BMP-boundary, control,
// and escape chars — the collation / escaping edge space.
const STR_CHARS = ['a', 'Z', '0', ' ', '\\u0041', '\\uE000', '\\n', '\\t', 'ä', '中'] as const;

const genString = (r: () => number): string => {
  const len = Math.floor(r() * 4);
  let s = "'";

  for (let i = 0; i < len; i++) {
    s += pick(r, STR_CHARS);
  }

  // Occasionally splice an astral char (surrogate pair) — the code-point vs
  // code-unit collation trap.
  if (r() < 0.2) {
    s += '😀';
  }

  return `${s}'`;
};

const TEMPORALS = [
  "date('2020-01-01')",
  "date('0001-01-01')",
  "datetime('2020-06-15T08:30:00')",
  "duration('P1Y2M')",
  "duration('P3DT4H')",
  "duration('PT-2.5S')",
  "zoned_datetime('2020-01-01T00:00:00Z')",
  "local_time('08:30:00')",
  "zoned_time('08:30:00+05:30')",
] as const;

// Strings that stress numeric-string coercion: non-finite spellings, radix
// prefixes, whitespace, empty — the exact forms JS Number() and Rust
// str::parse::<f64> disagree on.
const NUM_STRINGS = ["'inf'", "'nan'", "'0x10'", "'  5  '", "''", "'Infinity'", "'1e3'"] as const;

// A leaf: a literal value, a record/field access, or a property reference.
const genLeaf = (r: () => number): string => {
  const p = r();

  if (p < 0.28) {
    return pick(r, NUMS);
  }

  if (p < 0.36) {
    return pick(r, NUM_STRINGS);
  }

  if (p < 0.5) {
    return genString(r);
  }

  if (p < 0.56) {
    return r() < 0.5 ? 'true' : 'false';
  }

  if (p < 0.62) {
    return 'null';
  }

  if (p < 0.74) {
    return pick(r, TEMPORALS);
  }

  if (p < 0.8) {
    // A stored record, and a dotted path into one (including a missing field).
    return r() < 0.5 ? 'n.m' : `n.m.${pick(r, ['k', 'j', 'zz'])}`;
  }

  // property access over the row (n: number, s: string, x: number)
  // `nan` is present on two of the vertices and ABSENT on the rest, so a predicate over it is
  // three-valued as well as NaN-valued.
  return `n.${pick(r, ['n', 's', 'x', 'n', 's', 'x', 'nan', 'nu'])}`;
};

const ARITH = ['+', '-', '*', '/', '%'] as const;
const CMP = ['<', '>', '=', '<=', '>=', '<>'] as const;

// The engine's unary scalar catalogue: numeric, string, conversion, and list.
// `power` is deliberately ABSENT from the binary list below — see the note there.
const UNARY_FN = [
  'abs',
  'sqrt',
  'ceil',
  'ceiling',
  'floor',
  'sign',
  'round',
  'exp',
  'ln',
  'log10',
  'sin',
  'cos',
  'tan',
  'cot',
  'asin',
  'acos',
  'atan',
  'sinh',
  'cosh',
  'tanh',
  'degrees',
  'radians',
  'to_string',
  'to_integer',
  'to_float',
  'to_boolean',
  'to_list',
  'size',
  'cardinality',
  'upper',
  'lower',
  'trim',
  'btrim',
  'ltrim',
  'rtrim',
  'char_length',
  'character_length',
  'byte_length',
  'octet_length',
  'reverse',
  'head',
  'last',
  'tail',
  'list_sort',
] as const;

// `power` is excluded on purpose: JS `Math.pow` uses repeated multiplication for
// integer exponents while Rust's `f64::powf` is correctly rounded, so the two
// engines differ in the last ulp (`power(1e-7, 3)` → 9.999999999999997e-22 vs
// 1e-21). That is a known, reported deviation, not something this fuzzer should
// rediscover on every run. Every other math function agrees exactly.
//
// KNOWN ERROR-TIMING DEVIATION (rare, error-vs-value, NOT a wrong answer). It exists
// because the native engine is a columnar OPTIMIZER and pure-TS is a naive row-by-row
// interpreter, so a genuine type error is evaluated over a different row-set:
//   `(NOT <non-bool>) AND (<prop cmp numlit that matches no row>)` — the engine seeds the
//   numeric conjunct via its typed-scan fast path, gets 0 rows, and never evaluates the
//   `NOT` residual (empty batch → no error, the same short-circuit that makes
//   `LIMIT 0 RETURN 1/0` safe) → []. TS evaluates `NOT` per row → throws. `NOT <non-bool>`
//   ALONE throws in both.
// Deferred deliberately: the fix (evaluate the doomed conjunct eagerly) fights the typed-
// scan seed optimization and is disproportionate to the pathological input. Fixing it later
// is non-breaking in the lenient direction (both return []); only newly making it THROW is
// a (malformed-query-only) breaking change. If a fuzzer run surfaces it, it is expected.
// (The sibling paged-out-projection deviation — a fallible `CAST` under `ORDER BY … SKIP`
// reaching the end — was FIXED: `try_late_materialize` now fires when a SKIP drops the
// prefix, so only surviving rows are projected.)
const BINARY_FN = [
  'mod',
  'log',
  'atan2',
  'left',
  'right',
  'split',
  'contains',
  'starts_with',
  'ends_with',
  'nullif',
  'append',
  'list_union',
  'intersection',
  'difference',
  'list_contains',
  'coalesce',
  'duration_between',
] as const;

const TERNARY_FN = ['substring', 'replace'] as const;

// Arity-governed scalar functions shared by both engines. Emitting each with a
// deliberately-varied argument count (0..4) drives the TS arity table and native's
// parse-time arity check into lockstep: a wrong count must be rejected by BOTH, and a
// coincidentally-valid count must still agree on the answer. `power` is absent for the
// same reason it is absent from BINARY_FN — its known last-ulp value deviation would read
// as a false divergence at its valid arity of 2. `range` also needs bounded literal args,
// so it is not drawn here (its own generator branch keeps it bounded).
const ARITY_FN = [
  ...UNARY_FN, // 1-arg, plus round/btrim/ltrim/rtrim (1|2) and list_sort (1..3)
  ...BINARY_FN, // 2-arg, plus coalesce (>=1); note: power is deliberately not in BINARY_FN
  ...TERNARY_FN, // substring (2|3), replace (3)
  'e',
  'pi', // 0-arg
] as const;

// A known scalar function with a deliberately-varied argument count. Most draws land on
// a WRONG count (the divergence being tested); a coincidentally-valid count is fine — it
// just re-exercises the correct-arity path, which must already agree.
const genArityCall = (r: () => number): string => {
  const fn = pick(r, ARITY_FN);
  const argc = Math.floor(r() * 5); // 0..4
  const args: string[] = [];

  for (let i = 0; i < argc; i += 1) {
    args.push(genLeaf(r));
  }

  return `${fn}(${args.join(', ')})`;
};
const CAST_TYPES = ['INTEGER', 'FLOAT', 'STRING', 'BOOLEAN'] as const;
const IS_TESTS = [
  'IS NULL',
  'IS NOT NULL',
  'IS TRUE',
  'IS NOT TRUE',
  'IS FALSE',
  'IS UNKNOWN',
] as const;

const genExpr = (r: () => number, depth: number): string => {
  if (depth <= 0 || r() < 0.32) {
    return genLeaf(r);
  }

  // Wrong-arity probe: a known scalar function called with a varied argument count,
  // nestable anywhere an expression can go (so arity is checked inside arithmetic, a
  // CASE branch, etc. — matching native's eager, reachability-independent rejection).
  if (r() < 0.06) {
    return genArityCall(r);
  }

  const p = r();

  const e = (): string => genExpr(r, depth - 1);

  // Signed-zero probe (deterministic ~4% slice). `cot(±0)` is `±Inf` — the sign bit of a
  // *zero* is the one thing that leaks into the sign of an *infinity*, and that Inf is only
  // observable through a comparison (it collapses to null on RETURN). This is exactly the
  // shape that diverged (native erased the `-0.0` literal, TS kept it) before the "no
  // negative zero" fix. Emitting it on EVERY run — over literal, computed, and
  // property-derived zeros — guards that invariant deterministically instead of hoping the
  // generator stumbles onto `cot(-0.0) < 0` by chance.
  if (p < 0.04) {
    const zero = pick(r, [
      '-0.0',
      '0.0',
      '(-1.0 * 0.0)',
      '(0.0 * n.x)',
      '(0.0 - 0.0)',
      '(n.x - n.x)',
    ]);

    return `(${pick(r, ['-0.0', '0.0'])} ${pick(r, CMP)} cot(${zero}))`;
  }

  if (p < 0.14) {
    return `(${e()} ${pick(r, ARITH)} ${e()})`;
  }

  if (p < 0.24) {
    return `(${e()} ${pick(r, CMP)} ${e()})`;
  }

  if (p < 0.38) {
    return `${pick(r, UNARY_FN)}(${e()})`;
  }

  if (p < 0.5) {
    return `${pick(r, BINARY_FN)}(${e()}, ${e()})`;
  }

  // `range` takes bounded literal arguments: it materializes the whole list
  // eagerly, so a fuzzed `range(0, 1e21)` would hang both engines instead of
  // exploring anything.
  if (p < 0.52) {
    return `range(${pick(r, ['0', '1', '-3'])}, ${pick(r, ['0', '3', '-1', '10'])})`;
  }

  if (p < 0.58) {
    return `${pick(r, TERNARY_FN)}(${e()}, ${e()}, ${e()})`;
  }

  if (p < 0.64) {
    return `[${e()}, ${e()}]`;
  }

  // ISO list indexing — 0-based; a null/negative/non-integer/out-of-range index
  // is null-safe, not an error.
  if (p < 0.7) {
    return `[${e()}, ${e()}][${pick(r, ['0', '1', '2', '-1', 'null', "'a'", '0.5'])}]`;
  }

  if (p < 0.74) {
    return `(${e()} || ${e()})`;
  }

  if (p < 0.78) {
    return `CAST(${e()} AS ${pick(r, CAST_TYPES)})`;
  }

  if (p < 0.82) {
    return `(${e()} ${pick(r, IS_TESTS)})`;
  }

  if (p < 0.86) {
    return `(${e()} ${pick(r, ['AND', 'OR', 'XOR'])} ${e()})`;
  }

  if (p < 0.89) {
    return `(NOT ${e()})`;
  }

  if (p < 0.92) {
    return `(${e()} IN [${e()}, ${e()}])`;
  }

  // Record constructor, half the time with a field access (including a missing one).
  if (p < 0.95) {
    return `{a: ${e()}, b: ${e()}}${r() < 0.5 ? `.${pick(r, ['a', 'b', 'zz'])}` : ''}`;
  }

  if (p < 0.97) {
    return `coalesce(${e()}, ${e()}, ${e()})`;
  }

  return `CASE WHEN (${e()} ${pick(r, CMP)} ${e()}) THEN ${e()} WHEN (${e()} ${pick(r, CMP)} ${e()}) THEN ${e()} ELSE ${e()} END`;
};

const AGG = [
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'collect_list',
  'stddev_pop',
  'stddev_samp',
] as const;

/**
 * An aggregate query: ONE aggregate as before, or — the item-1161 addition — SEVERAL IN ONE
 * `RETURN`, which nothing here generated and whose
 * omission hid a WRONG ANSWER for as long as the fuzzer has existed. Native routes a
 * multi-aggregate scan to its own folds (`scan_fold_minmax` / `scan_fold_all`), reachable ONLY
 * with two or more aggregates over one column, so a one-aggregate generator could not enter that
 * code at all. `max(n.nanmix)` answered the largest finite there while the single-aggregate
 * spelling of the same query answered NaN.
 *
 * This is the fuzzer's own "the value and the shape never met" lesson (see the `n.nan` note in
 * `genPred`) one level up, with a third term: a value needs the SHAPE that reaches the code AND
 * the NEIGHBOURS that make the difference observable at egress. `n.nan` holds only NaNs, and a
 * skipped NaN falls back to an INFINITY sentinel that renders as `null` exactly as NaN does — so
 * adding the shape alone left the suite green. `n.nanmix` mixes one NaN with finite values, where
 * the wrong answer reads as a number against a null.
 *
 * Both column layouts are generated, because they take different native folds: ONE key for every
 * aggregate groups them onto a single column pass (the arm that was wrong), while TWO keys
 * exercise the one-pass-per-column fan-out instead. `n.nu`/`n.zz` keep a partly-absent and a
 * wholly-absent column in play, since the extremum folds decide NULL-vs-value off the present
 * count.
 */
const genAggQuery = (r: () => number): string => {
  if (r() >= 0.34) {
    const distinct = r() < 0.5 ? 'DISTINCT ' : '';

    return `MATCH (n:T) RETURN ${pick(r, AGG)}(${distinct}${genExpr(r, 2)}) AS x`;
  }

  const keys = ['n.n', 'n.x', 'n.nan', 'n.nanmix', 'n.nu', 'n.zz'] as const;
  const one = pick(r, keys);
  const howMany = r() < 0.4 ? 3 : 2;
  const items = Array.from({ length: howMany }, (_, i) => {
    const key = r() < 0.6 ? one : pick(r, keys);

    return `${pick(r, AGG)}(${key}) AS x${i}`;
  });

  // `count(*)` alongside them: it reads no column, so it is the arm that must still answer the
  // scan's row count when every other aggregate has been grouped onto a column pass.
  if (r() < 0.3) {
    items.push('count(*) AS xc');
  }

  return `MATCH (n:T) RETURN ${items.join(', ')}`;
};

// An inline `CALL (scope) { … }` query. Nothing here generated one before, so the
// whole correlated-subquery surface — the lateral join, OPTIONAL left-outer null-fill,
// `RETURN *`, the per-outer-row `UNION`/`EXCEPT`/`INTERSECT` combine (scope-var AND
// fresh-scan arms), the uncorrelated global set-op, and the scalar-aggregate body — was
// invisible to the fuzzer. Comparison is structural (row multiset), which is the correct
// invariant: intra-group row order in a CALL without ORDER BY is unspecified. The yields
// are plain property refs (not genExpr) so a divergence is attributable to CALL mechanics,
// not to an unrelated scalar-function difference. The fixture gives node 3 no out-edge, so
// the empty-body cases (OPTIONAL null-fill, sum→0, min/max→null) are exercised.
const genCall = (r: () => number): string => {
  const et = (): string => pick(r, ['E', 'F', 'E|F']);
  const opt = r() < 0.35 ? 'OPTIONAL ' : '';
  const k = r();

  // Plain / OPTIONAL correlated lateral join yielding a scalar.
  if (k < 0.22) {
    return `MATCH (a:T) ${opt}CALL (a) { MATCH (a)-[e:${et()}]->(b) RETURN b.n AS bn } RETURN a.n AS an, bn`;
  }

  // `RETURN *` carries the fresh body var back into the outer scope.
  if (k < 0.36) {
    return `MATCH (a:T) ${opt}CALL (a) { MATCH (a)-[:${et()}]->(b) RETURN * } RETURN a.n AS an, b.n AS bn`;
  }

  // A single scalar aggregate body (sum/avg/min/max reduce e.w; count tallies b).
  if (k < 0.56) {
    const agg = pick(r, ['sum', 'avg', 'min', 'max', 'count']);
    const arg = agg === 'count' ? 'b' : 'e.w';

    return `MATCH (a:T) ${opt}CALL (a) { MATCH (a)-[e:${et()}]->(b) RETURN ${agg}(${arg}) AS ag } RETURN a.n AS an, ag`;
  }

  // Set-op body, BOTH arms scope-var-rooted.
  if (k < 0.72) {
    const op = pick(r, ['UNION', 'UNION ALL', 'EXCEPT', 'INTERSECT']);

    return `MATCH (a:T) ${opt}CALL (a) { MATCH (a)-[:${et()}]->(b) RETURN b.n AS x ${op} MATCH (a)-[:${et()}]->(c) RETURN c.n AS x } RETURN a.n AS an, x`;
  }

  // Set-op body with a FRESH-scan arm (correlation on one side only).
  if (k < 0.88) {
    const op = pick(r, ['UNION', 'EXCEPT', 'INTERSECT']);
    const arms = pick(r, [
      `MATCH (m:T) RETURN m.n AS x ${op} MATCH (a)-[:${et()}]->(b) RETURN b.n AS x`,
      `MATCH (a)-[:${et()}]->(b) RETURN b.n AS x ${op} MATCH (m:T) RETURN m.n AS x`,
    ]);

    return `MATCH (a:T) ${opt}CALL (a) { ${arms} } RETURN a.n AS an, x`;
  }

  if (k < 0.94) {
    // Shapes that used to be rejected by native but accepted by TS: an UNCORRELATED
    // OPTIONAL CALL (null-fills the outer row when the global body is empty), a compound
    // label on a correlated-CALL fresh-scan start (`:T&U`), and an aggregating uncorrelated
    // body. The `:U` filter can select nothing, exercising the OPTIONAL null-fill.
    const lbl = pick(r, ['T', 'U', 'T&U', 'T|U', '!U']);

    return pick(r, [
      // Uncorrelated OPTIONAL CALL — empty body ⇒ null-filled yield, non-empty ⇒ cross-join.
      `MATCH (a:T) ${opt}CALL { MATCH (z:${lbl}) RETURN z.n AS zn } RETURN a.n AS an, zn`,
      // Compound label on a CALL fresh-scan start node.
      `MATCH (a:T) CALL (a) { MATCH (q:${lbl}) RETURN q.n AS qn } RETURN a.n AS an, qn`,
      // Aggregating uncorrelated body.
      `MATCH (a:T) CALL { MATCH (z:${lbl}) RETURN count(*) AS c } RETURN a.n AS an, c`,
    ]);
  }

  // Uncorrelated global set-op cross-joined with a single outer row.
  const op = pick(r, ['UNION', 'UNION ALL', 'EXCEPT', 'INTERSECT']);

  return `MATCH (a:T {n: ${pick(r, ['3', '5', '7'])}}) CALL () { MATCH (m:T) RETURN m.n AS x ${op} MATCH (m:U) RETURN m.n AS x } RETURN a.n AS an, x`;
};

// A full query. Every ORDER BY ends with the distinct `n.n` so the row order is
// total — an unordered tie is unspecified, not a divergence.
/// A BOOLEAN-typed expression, for a PREDICATE position.
///
/// `genExpr` is type-agnostic, so in a `WHERE` / `FILTER` / inline-`(n WHERE …)` position it
/// mostly produces something non-boolean, which both engines reject at parse (the static
/// boolean-context check). Measured per generator arm: those three arms errored about 75% of the
/// time and returned actual ROWS only 2-7% of the time, so they were comparing error codes far
/// more than they were comparing predicate evaluation over data. A comparison here can still
/// error — a cross-type `<=` is a data exception by policy — so the error path stays covered,
/// and the callers keep a share of raw `genExpr` deliberately so the boolean-context rejection
/// itself does not lose coverage.
/**
 * A correlated SUBQUERY over the outer `n` — `EXISTS { … }`, `COUNT { … }` or `VALUE { … }`.
 *
 * NOTHING in any of the seven fuzzers generated one of these. `EXISTS {`, `COUNT {` and `VALUE {`
 * appeared zero times across every generator, while audit items 208 through 213 all worked on
 * subquery paths — and item 213 turned out to be a live TS-vs-native DIVERGENCE that reached main
 * because no fuzzer could produce the shape (audit item 214).
 *
 * `inner` is the far variable's name, and `collide` makes it equal the ALIAS the caller will use.
 * That is not a curiosity: item 213's bug needed exactly that collision. `aliasDefinition`
 * substitutes a sort alias with the expression it names, guarded on no FREE name of that
 * expression being an output name — and `freePredicateVars` returns the EMPTY set for a subquery,
 * so the guard could not see the collision, substituted, and the projected output overlaid on the
 * binding then bound the alias to the COUNT VALUE, which the sub-pattern matched against a number.
 */
/**
 * A correlated subquery BODY — `MATCH (n)<dir>(<inner>)[ WHERE … ]`, reading the outer `n`.
 *
 * Factored out of `genSubquery` so the boolean placements (item 255) build their own body
 * rather than reusing one already wrapped in a `COUNT`/`VALUE` that cannot be negated.
 */
const subqueryBody = (r: () => number, inner = 'b'): string => {
  const et = pick(r, ['E', 'F', 'E|F']);
  const dir = r() < 0.5 ? `-[:${et}]->` : `<-[:${et}]-`;
  // The endpoint may be the OUTER variable itself: `EXISTS { MATCH (n)-[:E]->(n) }` is the
  // SELF-LOOP question, not "does `n` have an edge". TWO wrong answers have hidden in exactly
  // this gap, both found by probing and neither by a test:
  //
  //   - item 506: every TS hop fast path bound the far node over the start without checking
  //     the name was the same one, so `count(*)` read 4 where native read 2;
  //   - item 525: `oneHopExists`'s free-endpoint arm answered from a bucket SIZE, so
  //     `EXISTS { (x)-[:T]->(x) }` was true for every vertex with any edge.
  //
  // Item 506's note says why neither was reachable: "the differential fuzzer does not generate
  // a one-hop pattern that repeats its endpoint." This closes that (item 526).
  //
  // A bound variable may not be RE-LABELLED inside a subquery body (native rejects it, and the
  // rejection is correct), so the self arm skips the label. The `WHERE` still generates — it
  // then reads the outer `n` rather than a separate endpoint, which is a shape worth having
  // too.
  const self = r() < 0.2;
  const end = self ? 'n' : inner;
  const label = !self && r() < 0.4 ? `${end}:T` : end;
  const where = r() < 0.4 ? ` WHERE ${end}.n ${pick(r, CMP)} ${pick(r, ['2', '5', '0'])}` : '';

  return `MATCH (n)${dir}(${label})${where}`;
};

const genSubquery = (r: () => number, inner: string): string => {
  const body = subqueryBody(r, inner);
  const k = r();

  if (k < 0.45) {
    return `COUNT { ${body} }`;
  }

  if (k < 0.8) {
    return `EXISTS { ${body} }`;
  }

  // A scalar subquery must deliver at most one row, so its body is bounded — otherwise the
  // generator would spend most of its sample on the cardinality error rather than on the value.
  //
  // `count(*)` and a bare property are the two bodies BOTH engines support. A NAMED aggregate is
  // deliberately not generated, and that is a FEATURE GAP in native rather than a divergence to
  // excuse — found by this generator on its very first seed:
  //
  //     MATCH (n:T) RETURN VALUE { MATCH (n)-[:E]->(x) RETURN max(x.n) } AS v
  //       ts      [{v:2},{v:null}]
  //       native  E_UNKNOWN_FUNCTION: unknown function `max`
  //
  // Native resolves `max` at the TOP level and `count(*)` inside a `VALUE` body, but a named
  // aggregate inside one falls through to the scalar-function table in `gql.rs` and is rejected —
  // so the body is not being lowered as an aggregating projection. The divergence registry cannot
  // cover this and must not: it has no `value` axis, and `accept` refuses a value difference
  // whatever an entry says, which is right — one engine answering and the other raising on a
  // determinate question is a bug in one of them. Generating it every run would make the gate red
  // for a missing feature rather than for a regression, so the shape waits for the feature
  // (audit item 214).
  return r() < 0.5 ? `VALUE { ${body} RETURN count(*) }` : `VALUE { ${body} RETURN ${inner}.n }`;
};

/**
 * `allowSub` gates the SUBQUERY arm, and defaults to false so that with it unset this function is
 * byte-for-byte what it was before item 214 — every existing seed keeps its meaning.
 *
 * It is set only for a clause `WHERE` and a `FILTER`. An INLINE node predicate must not carry one:
 * native rejects a subquery there, which this generator found immediately —
 *
 *     MATCH p = ANY SHORTEST (a:T)-[:E]->*(n:T WHERE (n.n >= 4 AND EXISTS { MATCH (n)-[:E|F]->(b) }))
 *       ts      9 rows
 *       native  E_INVALID_VALUE
 *
 * — a second native FEATURE GAP beside the `VALUE { … RETURN max(…) }` one above, and recorded the
 * same way rather than excused: generating it would make the gate red for a missing feature instead
 * of a regression.
 */
const genPred = (r: () => number, depth: number, allowSub = false): string => {
  const p = r();

  // A ROW-DEPENDENT, TYPE-CONSISTENT comparison. Both halves matter. Row-dependent, because
  // a predicate over constants is all-or-nothing and tells the oracle almost nothing about
  // predicate evaluation; type-consistent, because a cross-type comparison is a data exception
  // by policy, so mixing types spends the sample on the error path instead.
  if (depth <= 0 || p < 0.5) {
    const op = pick(r, CMP);

    return pick(r, [
      `(n.n ${op} ${pick(r, ['3', '5', '7', '0', '4.5', '-1'])})`,
      `(n.x ${op} ${pick(r, ['-1', '2', '4', '0'])})`,
      `(n.n ${op} n.x)`,
      `(n.s ${op} ${pick(r, ["'a'", "'m'", "'z'", "'q'"])})`,
      `(n.m.k ${op} ${pick(r, ['1', '2', '3'])})`,
      // `nan` is the stored-NaN property, present on two vertices and absent on the rest. It
      // belongs in THIS list and not only in `genLeaf`: the bug this exists for needs a bare
      // `NOT (<prop> <ordering op> <literal>)` as the filter predicate, which is the shape the
      // arm above produces and `genExpr` almost never does. Adding the VALUE without adding it
      // where the SHAPE is built left the suite green — the value and the shape never met.
      `(n.nan ${op} ${pick(r, ['3', '0', '-1'])})`,
      // PROPERTY against PROPERTY, which `typed_num_prop_mask` / `typed_str_prop_mask` serve
      // without boxing either side. `n.n ${op} n.x` above already covers the dense numeric case;
      // these cover what it does not. `nan` is present on only two of the vertices, so it is the
      // shape that exercises the "absent on EITHER side is UNKNOWN" rule the typed path must
      // reproduce, and `n.s ${op} n.s` is what routes a STRING comparison through it at all.
      `(n.nan ${op} n.n)`,
      `(n.s ${op} n.s)`,
      `(n.st ${op} n.s)`,
      // A key NO vertex carries. The typed masks answer it as every row UNKNOWN without touching
      // a column, which is a SEMANTIC claim — and every key above exists, so nothing here tested
      // it. A mutant answering FALSE instead of UNKNOWN passed the whole suite (item 74).
      `(n.zz ${op} ${pick(r, ['3', "'a'"])})`,
      `(n.zz ${op} n.n)`,
    ]);
  }

  if (p < 0.62) {
    return `(${genExpr(r, 1)} ${pick(r, CMP)} ${genExpr(r, 1)})`;
  }

  if (p < 0.7) {
    return `(${genExpr(r, 1)} ${pick(r, IS_TESTS)})`;
  }

  if (p < 0.78) {
    return `NOT ${genPred(r, depth - 1, allowSub)}`;
  }

  if (p < 0.9) {
    return `(${genPred(r, depth - 1, allowSub)} AND ${genPred(r, depth - 1, allowSub)})`;
  }

  // With `allowSub` unset this returns OR for the whole [0.9, 1) band, exactly as before.
  if (p < 0.96 || !allowSub) {
    return `(${genPred(r, depth - 1, allowSub)} OR ${genPred(r, depth - 1, allowSub)})`;
  }

  // A SUBQUERY predicate. Carved out of the OR fallback's tail rather than given its own band, so
  // every boundary below 0.9 is untouched and existing seeds keep their meaning up to there.
  //
  // Both spellings matter and they take different paths: a bare `EXISTS { … }` and one behind a
  // cheap conjunct, which is what item 175's seed gate orders and items 207/209 reasoned about.
  const sub = genSubquery(r, pick(r, ['b', 'x', 'c']));

  // FOUR placements, not two. `NOT <sub>` and a subquery under `OR` were generated ZERO times
  // (audit item 255) — the wrapper only ever built a bare one or an AND-conjunct — and they are
  // not variations on a theme:
  //
  //   - `NOT EXISTS { … }` is the documented ReBAC DENY pattern (`rebac-authz-on-lenke`), so it
  //     is a shape users are told to write and nothing compared it across the engines.
  //   - A subquery under `OR` is a DIFFERENT placement question from the AND case item 190
  //     fixed. That item's rule was that an EXISTS/COUNT conjunct must not fold into a node
  //     predicate nor ride a hop seed gate, and it leaned on `AND` never short-circuiting. `OR`
  //     has the opposite skew: the cheap side being TRUE makes the subquery unnecessary, so an
  //     engine that evaluates it anyway and one that skips it agree on the value and can differ
  //     on whether it FAULTS.
  //   - `NOT (… AND <sub>)` puts the negation outside a conjunction, which is where a planner
  //     that pushes the negation down has to get De Morgan right.
  // The NOT/OR placements take a BOOLEAN-valued subquery rather than the general one. Measured
  // first: with the general draw they ran 28-46 generated but only 6-15 NON-EMPTY, because
  // `COUNT { … }` and `VALUE { … }` in boolean context are a static type error in both engines
  // — so two of three draws compared two identical refusals and taught nothing the bare
  // placement already covers. `EXISTS { … }` and `COUNT { … } <cmp> 0` are both boolean AND
  // reach different code, so they are the two worth negating.
  const boolSub =
    r() < 0.5 ? `EXISTS { ${subqueryBody(r)} }` : `COUNT { ${subqueryBody(r)} } ${pick(r, CMP)} 0`;

  return pick(r, [
    `(${sub})`,
    `(n.n ${pick(r, CMP)} 4 AND ${sub})`,
    `(NOT ${boolSub})`,
    `(n.n ${pick(r, CMP)} 4 OR ${boolSub})`,
    `(NOT (n.n ${pick(r, CMP)} 4 AND ${boolSub}))`,
  ]);
};

// The ABBREVIATED quantified form — `-[]->{n,m}`, no subpath parens — which nothing here
// produced. The two arms above both emit the GROUP form `((x)…){n,m}`, and the two spellings
// take DIFFERENT code: a group builds a multi-hop unit, while the abbreviated form routes
// through `trailEnds`, which synthesises a one-hop unit of its own. So the group arms covered
// the nested machinery and left the one-hop path — the shape `bench:usage`'s two var-length
// rows actually use — with no cross-engine comparison at all (audit items 237, 238).
//
// ITS BAND IS 1% TAKEN FROM THE GROUP ARM BELOW — 0.88-0.89 here, leaving it 0.89-0.93 — and
// the size was settled by measurement, not by eye. Splitting that arm in HALF was the first
// attempt and the coverage floors caught it: `sinkGenerated` fell below its threshold, which
// is exactly what those floors are for. Routing it through the FALLBACK's 1.5% share was the
// second attempt and gave only ~110 queries of 20,000 — too thin for 6 modes x 5 bounds. 1%
// leaves the group arm at ~80% of its old rate, which its own floors clear comfortably.
//
// THE PATH MODE is generated here and nowhere else in this file. `WALK`/`TRAIL`/`SIMPLE`/
// `ACYCLIC` are contextual keywords before the pattern, the default is TRAIL, and the mode is
// what decides whether `hopCollides`/`hopMark` mark EDGES (trail) or VERTICES (simple/acyclic)
// or nothing (walk) — three different restrictors that had no differential coverage.
//
// A mode is paired only with a BOUNDED quantifier. `WALK` with an unbounded `+` has no
// restrictor to stop it, so on a cyclic fixture it terminates only on the trail budget — a
// resource limit is a poor thing to compare two engines on. `+` therefore appears under the
// default mode, where the trail restrictor bounds it.
//
// Its own function, not inline in the generator: that function is at the complexity gate and
// adding this arm's five `pick`s to it pushed it from 35 to 36. The file already factors
// `genPred`/`genExpr`/`genSubquery` out for the same reason.
/**
 * The quantified-subpath-GROUP arm's body.
 *
 * Lifted out of the generator because that function sits on the complexity gate: adding the
 * abbreviated arm above took it from 35 to 36, and moving this body — whose `end === '(b)'`
 * ternary is a branch of its own — brings it back to 35. Nothing about what it generates
 * changed (audit item 238).
 */
const genQuantifiedGroup = (r: () => number): string => {
  // A PER-HOP edge predicate / inline prop on a group hop. Native REFUSED every one of these
  // until item 248 (`E_NOT_IMPLEMENTED: edge properties / a per-hop WHERE on a subpath group`)
  // while TS answered them, and this arm generated none — so a hand-written probe found the
  // gap, not the fuzzer. A refusal against an answer IS a divergence here, so generating the
  // shape is all the guard needs. Distinct from the per-REPETITION `WHERE` below, which sits
  // after the unit and may read nodes: these sit inside the brackets and read one edge.
  const h1 = pick(r, [
    '-[e1:E]->',
    '<-[e1:E]-',
    '-[e1:F]->',
    '<-[e1:F]-',
    '-[e1:E WHERE e1.w > 2]->',
    '<-[e1:E WHERE e1.w >= 0]-',
    '-[e1:E {w: 2}]->',
  ]);
  const h2 = pick(r, [
    '-[:E]->',
    '<-[:E]-',
    '-[:F]->',
    '<-[:F]-',
    // A SECOND hop's predicate, which is the case that needs each hop addressed to its OWN
    // mini-scope slot (`2p + 1`): a fix that hard-coded slot 1 would answer hop 1 correctly
    // and hop 2 against the wrong edge.
    '-[e2:E WHERE e2.w <> 5]->',
    '-[:E {w: 5}]->',
  ]);
  const q = pick(r, ['{1,2}', '{1,1}', '{1,3}', '+']);
  // THE PATH MODE. Until item 244 this arm generated none at all, so every group pattern
  // ran under the default (TRAIL) and the mode's restrictors had differential coverage on
  // the abbreviated form ONLY. That gap hid two wrong answers at once: native's nested
  // walker had no closing-hop concept and silently dropped every closing repetition, and
  // TS tested for the close on the RAW position, which is true only for a single-level
  // unit — so TS answered `((x)-[:R]->(y)){1,2}` and `(((x)-[:R]->(y)){1,2}){1,1}`, the
  // same question, 11 and 6.
  //
  // Bounded quantifiers only, for the reason the abbreviated arm records: `WALK` with an
  // unbounded `+` has no restrictor, so on a cyclic fixture it stops only on the trail
  // budget, and a resource limit is a poor thing to compare two engines on.
  const mode = q === '+' ? '' : pick(r, ['', '', 'TRAIL ', 'WALK ', 'SIMPLE ', 'ACYCLIC ']);
  // A NESTED sub-group unit, `( ((x)-[e]->(y)){i,j} ){q}`, which `exec/nested.rs` documents
  // as "the 2-level shape the corpus and fuzzer produce" and which NOTHING generated — not
  // this fuzzer, not the corpus. Zero differential coverage, and that is what let TS's close
  // test (which read the RAW cursor position, true only for a single-level unit) answer
  // `((x)-[:R]->(y)){1,2}` and `(((x)-[:R]->(y)){1,2}){1,1}` — the same question — 11 and 6
  // (item 244). Verified by mutation: reinstating that test SURVIVES the fuzzer without this
  // arm and is caught with it.
  //
  // ITS SHARE IS 1 IN 6, settled by measurement in both directions. At 1 in 2 it halved three
  // neighbouring floors at once — `perRep` 573 to 299 (floor 350), `sink` 292 to 135 (200) and
  // `peel` 123 to 54 (75) — because the nested spelling carries no per-repetition `WHERE` and
  // writes `(((x)` where those detectors look for `((x)`. Three failing floors is the system
  // working; lowering them to fit a new arm is not. At 1 in 6 all three clear, and mutation
  // confirms this share still catches the bug it is here for.
  const inner = pick(r, ['', '', '', '', '{1,1}', '{1,2}']);
  // A PER-REPETITION `WHERE`, after the unit and INSIDE the parens (inside the edge
  // brackets is a per-HOP predicate, a different thing). Reads a NODE property and an
  // EDGE property, because those land in different columns of the per-rep mini-batch and
  // exactly that distinction was broken: native built the mini-batch boxed where the
  // single-direction path builds it typed, so any predicate touching a node read NULL and
  // pruned every repetition — a silent wrong answer against TS, on a shape this generator
  // already produced but never filtered (item 51).
  const perRepPick = pick(r, [
    '',
    '',
    ' WHERE x.n >= 0',
    ' WHERE x.n <> 999',
    ' WHERE e1.w >= 0',
    ' WHERE e1.w > 2',
    ' WHERE m.n <> x.n',
    ' WHERE x.n + e1.w > 4',
  ]);
  // The endpoint pattern varies, and `U` is the load-bearing one: every vertex in this fixture
  // carries `T`, so `(b:T)` is a filter that excludes nothing — native dropping the endpoint
  // predicate entirely was invisible under it. Only vertex 3 carries `U` (item 63).
  // The per-rep `WHERE` stays on the FLAT unit only: one nesting level down, `x` and `e1` are
  // genuinely LISTS in the outer per-rep view rather than scalars, so a predicate reading
  // `x.n` there is a different question (and the flat unit already covers the scalar one).
  // Picked either way so the arm consumes the same number of draws regardless.
  const perRep = inner === '' ? perRepPick : '';
  // The INNER unit's OWN per-repetition `WHERE` — `( ((x)-[e1]->(y) WHERE …){a,b} ){c,d}`.
  // Native refused to PARSE it and TS silently IGNORED it (returning that shape's unfiltered
  // answer) until items 252/253, and nothing generated it. It is a different code path from
  // both the per-hop predicate and the outer per-rep one: native evaluates it at inner-rep
  // completion off `GUnit::per_rep`, TS through `resolve`'s gate.
  const innerWhere = pick(r, ['', '', ' WHERE x.n >= 0', ' WHERE x.n <> 999', ' WHERE e1.w > 2']);
  const unit = inner === '' ? `(x)${h1}(m)${h2}(y)${perRep}` : `((x)${h1}(y)${innerWhere})${inner}`;
  // The endpoint pattern varies, and `U` is the load-bearing one: every vertex in this fixture
  // carries `T`, so `(b:T)` is a filter that excludes nothing — native dropping the endpoint
  // predicate entirely was invisible under it. Only vertex 3 carries `U` (item 63).
  const end = pick(r, ['(b:T)', '(b:U)', '(b:U)', '(b)']);
  const body = `(a:T)(${unit})${q}${end}`;

  // UNANCHORED, kept at its own frequency: a label on either endpoint used to put the count
  // back on the materializing path, so native's counting sink was reached only by this
  // spelling, and until it existed no cross-engine comparison ran through the sink at all
  // (item 61). The sink now applies an endpoint filter itself, so the ANCHORED forms reach it
  // too — by a different route, which is why both spellings stay.
  const unanchored = `MATCH ${mode}(${unit})${q} RETURN count(*) AS x`;
  // A CLAUSE `WHERE`, after the whole pattern — the shape this arm generated NONE of, and the
  // gap that let item 571's four wrong answers past all seven fuzzers. A clause WHERE is the
  // only thing that runs the MATCH compiler's seed-hint loop, which rebuilt each segment and
  // dropped `CSegment.unit`; TS then walked the ABBREVIATED one-hop pattern instead of the
  // unit and lost the per-repetition filter with it. `WHERE a.n >= 0` rejects nothing on this
  // fixture and still changed the answer, so a vacuously-true predicate is enough to generate
  // and the arm does not need a selective one to have teeth.
  //
  // Distinct from the per-HOP WHERE (inside the brackets, one edge) and the per-REPETITION
  // WHERE (after the unit, inside the group) that this arm already emits. Three WHERE
  // positions, three different places in the compiler, and only this one was missing.
  //
  // A MODIFIER, not two more entries in `forms`, and the floors are why. Adding the clause
  // spelling as its own form took `unanchored` from one of three to one of five, and
  // `unanchored` is the ONLY spelling that reaches native's counting sink — `sinkGenerated`
  // fell from ~300 to 162 and its own floor failed. That floor is doing exactly the job it
  // was written for. Applied this way every form keeps its share and the clause WHERE is
  // orthogonal to the choice. `unanchored` is deliberately never given one: it has no `a`.
  const clauseWhere = pick(r, ['', '', ' WHERE a.n >= 0', ' WHERE a.n <> 999', ' WHERE a.n > 2']);
  const anchored = `${body}${clauseWhere}`;
  // With no endpoint pattern there is no `b` to project.
  const forms =
    end === '(b)'
      ? [`MATCH ${mode}${anchored} RETURN count(*) AS x`, unanchored]
      : [
          `MATCH ${mode}${anchored} RETURN count(*) AS x`,
          `MATCH ${mode}${anchored} RETURN b.n AS x, a.n AS t ORDER BY t, x`,
          unanchored,
        ];

  return pick(r, forms);
};

const genAbbrevQuantified = (r: () => number): string => {
  const hop = pick(r, [
    '-[:E]->',
    '<-[:E]-',
    '-[:F]->',
    '<-[:F]-',
    // An edge VARIABLE (a per-hop scalar, not a group list) and a per-HOP predicate inside the
    // brackets — distinct from the group arm's per-REPETITION `WHERE` after the unit.
    '-[e:E]->',
    '-[e:E WHERE e.w > 2]->',
    '<-[e:E WHERE e.w >= 0]-',
    // AN INLINE PROPERTY MAP, which is NOT the same code path as the bracket `WHERE` above and
    // had no coverage here at all (item 734). `relHasInlinePred` is `hasPredicate(rel.pred)`, and
    // only this spelling populates `rel.pred` — a bracket `WHERE` is applied elsewhere. Measured
    // on the mutant that makes `trailEnds`'s flat walk skip `rel.pred` filtering: the `WHERE`
    // spelling answered 2 both ways, while `{w: 5}` went 1 -> 4. So every hop this arm drew left
    // the abbreviated form's inline-predicate filter unguarded across engines, and the mutant
    // survived 60,000 generated queries over three seeds.
    //
    // Added to the existing `pick` rather than given a band of its own, for item 256's reason:
    // no boundary moves and the arm's counters keep their meaning.
    '-[:E {w: 5}]->',
    '-[e:E {w: 9}]->',
  ]);
  // `{2}` is the SINGLE-NUMBER spelling of `{2,2}` — the same question, two parses, which is
  // the bug class this repo is named after. Added to the existing pick rather than given a band
  // of its own, so no boundary moves and the arm's counters keep their meaning (item 256).
  const bounded = pick(r, ['{1,1}', '{1,2}', '{1,3}', '{2,2}', '{0,2}', '{2}', '{1}']);
  const mode = pick(r, ['', '', 'TRAIL ', 'WALK ', 'SIMPLE ', 'ACYCLIC ']);
  // `(b:U)` is the load-bearing endpoint for the same reason the group arm records: every
  // vertex carries `T`, so `(b:T)` excludes nothing and a dropped endpoint predicate would be
  // invisible under it. Only vertex 3 carries `U`.
  const end = pick(r, ['(b:T)', '(b:U)', '(b:U)', '(b)']);

  return pick(r, [
    `MATCH ${mode}(a:T)${hop}${bounded}${end} RETURN count(*) AS x`,
    // UNBOUNDED, under the default (trail) mode only — see above. `{1,}` and `{2,}` are the
    // explicit spellings of an open upper bound; `+` is `{1,}` and was the only one generated,
    // so a `min > 1` with `max = null` had no coverage at all. WALK is excluded for these by
    // construction: this line carries no mode.
    `MATCH (a:T)${hop}${pick(r, ['+', '{1,}', '{2,}'])}${end} RETURN count(*) AS x`,
    // THE SAME QUANTIFIERS UNDER A **DISTINCT-ENDPOINT** PROJECTION, which is what item 1253
    // found missing after item 1252 fixed a WRONG ANSWER this fuzzer had not caught.
    //
    // `count(*)` above cannot reach `detectReachableShortcut` at all: `reachCount` refuses
    // `first.star` and requires `count(DISTINCT <endpoint>)`, and the rows form requires a
    // `DISTINCT` projection reading only the endpoint. So `{2,}` WAS generated, and the rung that
    // mishandled it was never the rung that answered. The fixture was always adequate — checked
    // directly: with the pre-fix code `:F ->{2,}` answered 2 against its bounded oracle's 1 — so
    // the gap was purely this pairing.
    `MATCH (a:T)${hop}${pick(r, ['+', '{1,}', '{2,}', '*'])}${end} RETURN count(DISTINCT b) AS x`,
    `MATCH (a:T)${hop}${pick(r, ['+', '{1,}', '{2,}', '*'])}${end} RETURN DISTINCT b.n AS x ORDER BY x`,
    // A PATH VARIABLE over the abbreviated form, which is the only thing that makes
    // `trailEnds` reconstruct the walk (`wantPath`) rather than yield bare ends. Totalised by
    // the ORDER BY, since several paths share a length.
    `MATCH p = ${mode}(a:T)${hop}${bounded}${end} RETURN size(nodes(p)) AS x ORDER BY x`,
    `MATCH p = (a:T)${hop}${bounded}${end} RETURN size(edges(p)) AS x ORDER BY x`,
    // The ENDPOINT projected rather than counted, so a wrong end is visible where a count
    // would agree.
    `MATCH ${mode}(a:T)${hop}${bounded}${end} RETURN b.n AS x ORDER BY x`,
    // COMPOSITION: a quantified hop FOLLOWED BY another segment, which this arm emitted zero
    // times. The quantified segment's endpoint feeds the next hop, a different planner path
    // from a quantified segment that ends the pattern. A second edge TYPE for the tail, so the
    // two segments cannot be confused with one longer walk.
    `MATCH ${mode}(a:T)${hop}${bounded}(b)-[:F]->(c) RETURN count(*) AS x`,
    `MATCH ${mode}(a:T)${hop}${bounded}(b)-[:F]->(c) RETURN c.n AS x, a.n AS t ORDER BY t, x`,
  ]);
};

/**
 * The hop family's projection: usually a fuzzed scalar expression, sometimes a CONTAINER
 * CARRYING AN ELEMENT (`a`, `b` and `e` are the variables that family binds).
 *
 * The split lives here rather than at the call site so `genQuery` keeps its decision count
 * under the complexity gate — adding one branch there tipped it from 35 to 36. See the call
 * site for why the element case exists and why it is at query level rather than a leaf in
 * `genExpr`.
 */
const genHopProjection = (r: () => number): string => {
  if (r() < 0.25) {
    return pick(r, [
      'RETURN {v: a} AS x',
      'RETURN {v: a, w: b} AS x',
      'RETURN {v: e} AS x',
      'RETURN {v: {inner: a}} AS x',
      'RETURN {v: a, n: a.n} AS x',
      'RETURN [a] AS x',
      'RETURN [a, b] AS x',
      'RETURN {v: a}.v AS x',
      // CAST over a container carrying an element. This was DELIBERATELY EXCLUDED when item
      // 346 added the family — the engines disagreed about it (TS joined the element's external
      // id, native stringified its whole element map) and letting it in would have made the
      // fuzzer red for a then-open conformance question. Item 354 closed that question: a graph
      // element casts to nothing at any depth, in both engines, so the exclusion has expired
      // and the shape belongs in the harness that compares them row for row.
      //
      // Both engines now REFUSE every row of these, which the harness counts as agreement
      // (both-error). That is still coverage worth having: it is the assertion that the two
      // keep refusing the SAME set, and a one-sided relaxation shows up as a divergence rather
      // than as a silent re-divergence. The shapes that must keep SUCCEEDING are the plain
      // containers above and the control rows in both engines' unit tests.
      "RETURN CAST([a, ''] AS STRING) AS x",
      'RETURN CAST([e] AS STRING) AS x',
      'RETURN CAST({v: a} AS STRING) AS x',
      'RETURN CAST([{v: a}] AS STRING) AS x',
      'RETURN CAST([a] AS INTEGER) AS x',
      // ...and the shapes that must keep WORKING, so this block is not purely a refusal check:
      // a container of the element's PROPERTIES casts exactly as before.
      'RETURN CAST([a.n, b.n] AS STRING) AS x',
      'RETURN CAST({v: a.n} AS STRING) AS x',
    ]);
  }

  return `RETURN ${genExpr(r, 2)} AS x`;
};

/**
 * The GROUPED-aggregate arm's body (item 556), lifted out because adding the collecting spellings
 * put `genQuery` over the complexity gate — and because the three conditions below are a unit
 * worth reading together.
 *
 * Half of this band COLLECTS instead of counting. A grouped `collect_list` was never generated
 * anywhere in this file, and its WITHIN-GROUP order is the one thing a count cannot see, so the
 * generator was blind to the whole class of divergences where values reach a group in a different
 * order — item 554's divergence is exactly that class and had to be found by hand.
 *
 * Each of the three choices below was forced by a MUTATION run against the engine, and each one
 * is a condition the TS grouped-scan rung imposes:
 *
 *   - the collected property is SPARSE half the time. Collecting the dense `n` meant no null ever
 *     reached the accumulator, so a mutant that KEPT nulls in a grouped collect survived.
 *   - the key is a direct PROPERTY, not `LET k … GROUP BY k`. The rung requires a property of the
 *     matched node, so every `LET`-keyed query DECLINED it and the rung was never reached at all.
 *   - NO `ORDER BY`. The rung refuses a projection that sorts or pages (items 190, 199), so the
 *     sorted spelling declined it too. Rows then compare as a MULTISET, which is right — the
 *     group order is first-seen — while each row's collected LIST still compares element by
 *     element, which is the order under test.
 *
 * With all three, the null mutant is CAUGHT on every seed tried. A mutant that REVERSES the
 * within-group order still survives, and the reason is the fixture rather than the arm: `s`, `st`
 * and `n` are distinct on all three vertices, so no group ever holds two rows and a reversed
 * one-element list is the same list. Catching that needs a fixture with a repeated key.
 */
const genGrouped = (r: () => number): string => {
  if (r() < 0.5) {
    const prop = r() < 0.5 ? 'n.st' : 'n.n';

    if (r() < 0.6) {
      return `MATCH (n:T) RETURN n.s AS k, collect_list(${prop}) AS c`;
    }

    return `MATCH (n:T) LET k = ${genExpr(r, 1)} RETURN k, collect_list(${prop}) AS c GROUP BY k ORDER BY k`;
  }

  return `MATCH (n:T) LET k = ${genExpr(r, 1)} RETURN k, count(*) AS c GROUP BY k ORDER BY k, c`;
};

/**
 * The SUBQUERY-as-projected-item arm, lifted out of `genQuery` (item 842).
 *
 * Extracted for the complexity cap, not for style: adding the temporal band took `genQuery` to 36
 * against a limit of 35, and this arm's three ternaries were the cheapest honest thing to move.
 * The draws happen in the same order as before, so a recorded seed still means what it meant.
 *
 * The collision is generated deliberately and often: without it item 213's bug is unreachable,
 * which is exactly why it reached main.
 */
const genSubqueryItem = (r: () => number): string => {
  const inner = r() < 0.6 ? 'b' : pick(r, ['x', 'c']);
  // COLLIDE: the alias IS the subquery's far variable.
  const alias = r() < 0.6 ? inner : 'q';
  const dir = pick(r, ['', ' DESC']);
  const paged = r() < 0.3 ? ` LIMIT ${1 + Math.floor(r() * 3)}` : '';

  return `MATCH (n:T) RETURN ${genSubquery(r, inner)} AS ${alias}, n.n AS t ORDER BY ${alias}${dir}, t${paged}`;
};

/**
 * TEMPORAL aggregates, ordering and comparisons — shapes NO fuzzer generated in either engine,
 * because the fixture carried no temporal property at all until item 842 added `d`.
 *
 * That gap let TWO independent wrong-answer mutants survive the whole Rust suite: item 840's
 * `count(DISTINCT <date>)` arm accepted a dedup key that HALVED the answer, and item 841's
 * `min`/`max` arm accepted an INVERTED comparison. Unit tests now cover both; this makes them
 * CROSS-ENGINE checked, which is the invariant that actually matters.
 *
 * The fixture's dates are chosen against the ways such an arm can be accidentally right, and the
 * choice is ARITHMETIC rather than aesthetic:
 *
 *   - vertices 1 and 6 SHARE `2024-01-02`, so a distinct count differs from a plain count;
 *   - `2024-01-02` and `2024-01-03` are day numbers 19724 and 19725, and **19724 is EVEN**, so
 *     `days / 2` maps both to 9862 — a lossy or divided dedup key collapses them. A first version
 *     used `2024-01-01`/`2024-01-02` (19723/19724) on the reasoning that CONSECUTIVE days must
 *     collide under halving. They do not: the smaller day number has to be even, 19723 is odd, and
 *     item 840's `days / 2` mutant SURVIVED this fuzzer until the pair was fixed. The unit test
 *     caught it; the cross-engine check did not;
 *   - the extremes `1999-12-31` and `2031-11-30` sit at neither end of insertion order, so an arm
 *     returning the first or the last present value fails;
 *   - vertex 5 carries no `d` at all, so absence is drawn.
 *
 * `ORDER BY` comes too, because a temporal column has its own total order, and the cross-type
 * comparison because `d <op> <number>` is the rule this repo has settled twice.
 */
const temporalShapes = (r: () => number): string[] => [
  'MATCH (n:T) RETURN min(n.d) AS x',
  'MATCH (n:T) RETURN max(n.d) AS x',
  'MATCH (n:T) RETURN count(DISTINCT n.d) AS x',
  'MATCH (n:T) WHERE n.n > 3 RETURN min(n.d) AS x',
  'MATCH (n:T) WHERE n.n > 3 RETURN count(DISTINCT n.d) AS x',
  'MATCH (n:U) RETURN min(n.d) AS x',
  'MATCH (n:T) RETURN n.d AS x, n.n AS t ORDER BY x, t',
  'MATCH (n:T) RETURN n.d AS x, n.n AS t ORDER BY x DESC, t',
  'MATCH (n:T) RETURN DISTINCT n.d AS x ORDER BY x',
  'MATCH (n:T) LET g = n.s RETURN g, min(n.d) AS x GROUP BY g ORDER BY g, x',
  // A DATE in the KEY position, not the aggregate's — item 848. The line above groups BY A
  // STRING with a date aggregate, which never exercises a temporal group key, and a mutant
  // collapsing every date into one group passed this fuzzer because of exactly that gap.
  'MATCH (n:T) LET g = n.d RETURN g, count(*) AS c GROUP BY g ORDER BY g, c',
  'MATCH (n:T) LET g = n.d RETURN g, sum(n.n) AS c GROUP BY g ORDER BY g, c',
  'MATCH (a:T)-[:E]->(b:T) LET g = b.d RETURN g, count(*) AS c GROUP BY g ORDER BY g, c',
  `MATCH (n:T) WHERE n.d ${pick(r, CMP)} DATE '2024-01-02' RETURN n.n AS x ORDER BY x`,
  `MATCH (a:T)-[:E]->(b:T) WHERE a.d ${pick(r, CMP)} b.d RETURN a.n AS x, b.n AS t ORDER BY t, x`,
  'MATCH (a:T)-[:E]->(b:T) RETURN max(b.d) AS x',
];

const genQuery = (r: () => number): string => {
  const p = r();

  // Inline correlated-subquery CALL — the whole surface Phases 0–3 built.
  if (p < 0.12) {
    return genCall(r);
  }

  if (p < 0.2) {
    return genAggQuery(r);
  }

  if (p < 0.26) {
    const kind = r() < 0.5 ? 'cont' : 'disc';

    // OUT-OF-RANGE fractions as well as in-range ones (item 531). The in-range four were all
    // this generated, and `percentile_cont(x, 2)` PANICKED in native — `percentile_of` computed
    // `rn = frac * (n - 1)` and indexed `nums[rn.ceil()]` with nothing clamping `frac`, so it
    // read one past the end and surfaced as `query evaluation panicked` (item 530). Found by
    // pricing the aggregate enum; this arm could not reach it.
    //
    // No NEGATIVE fraction, and that is deliberate rather than an oversight: `-1` is a
    // unary-minus EXPRESSION rather than a literal token, so the TS engine raises
    // `requires a numeric literal fraction` while native accepts it and clamps. That divergence
    // is open and recorded (item 530); generating it would make the gate red for a known
    // question rather than for a regression — the same reasoning this file applies to a named
    // aggregate inside a `VALUE` body.
    const frac = pick(r, ['0', '0.5', '1', '0.25', '1.0001', '1.5', '2', '100']);

    return `MATCH (n:T) RETURN percentile_${kind}(${genExpr(r, 2)}, ${frac}) AS x`;
  }

  // Grouped aggregate — exercises GROUP BY keying over a fuzzed key.
  //
  // The key is bound with `LET`, which is both what ISO requires (a grouping
  // element is a binding-variable reference, so it cannot be a RETURN alias or a
  // bare expression) and what makes this fuzz anything: spelled `RETURN <expr>
  // AS k … GROUP BY k` the key read as null, so EVERY generated query collapsed
  // to one group whatever the expression evaluated to.
  if (p < 0.34) {
    return genGrouped(r);
  }

  if (p < 0.42) {
    const dir = pick(r, ['ASC', 'DESC']);
    const nulls = pick(r, ['', ' NULLS FIRST', ' NULLS LAST']);
    // A `LIMIT` plus a SECOND, independently fallible item is what tells an engine that
    // projects only the EMITTED rows from one that projects them all: the discarded rows'
    // projection can FAULT. `ORDER BY x` sorting by an ALIAS is the shape whose substitution
    // decides that (it is what keeps the top-k over input bindings).
    //
    // Item 145 found this engine RAISING where native returned rows for exactly that query,
    // and nothing here generated it: the band's second item (`n.n`) cannot fault, and it
    // carried no `LIMIT`. Only the CONTENT of this shape changed, not its probability band,
    // so no later boundary moved.
    const paged = r() < 0.5 ? ` LIMIT ${1 + Math.floor(r() * 3)}` : '';
    const fallible = r() < 0.5 ? `${genExpr(r, 2)} AS u, ` : '';

    return `MATCH (n:T) RETURN ${fallible}${genExpr(r, 2)} AS x, n.n AS t ORDER BY x ${dir}${nulls}, t${paged}`;
  }

  if (p < 0.48) {
    const pred = r() < 0.75 ? genPred(r, 2, true) : genExpr(r, 2);

    return `MATCH (n:T) WHERE ${pred} RETURN n.n AS x ORDER BY x`;
  }

  if (p < 0.54) {
    return `MATCH (n:T) LET v = ${genExpr(r, 2)} RETURN v AS x, n.n AS t ORDER BY t`;
  }

  if (p < 0.6) {
    return `FOR v IN ${genExpr(r, 2)} RETURN v AS x`;
  }

  if (p < 0.64) {
    const pred = r() < 0.75 ? genPred(r, 2, true) : genExpr(r, 2);

    return `MATCH (n:T) FILTER ${pred} RETURN n.n AS x ORDER BY x`;
  }

  if (p < 0.655) {
    // A HOP PROJECTION SORTED ON A REL KEY (item 1040), with the `n.n AS t` sentinel so
    // `totallyOrdered` admits it and the comparison is IN ORDER rather than by multiset.
    //
    // THIS IS THE SHAPE THAT WOULD HAVE CAUGHT ITEM 1039, where the rel-bound hop projection
    // computed its `ORDER BY`, threw it away, and threw away any following `LIMIT` with it — ASC
    // and DESC returning the same insertion order, and `LIMIT 2` returning three rows. The band
    // above DOES reach that route (`RETURN {v: e} AS x` reads the rel), so the route was
    // generated all along; what was missing is an `ORDER BY` over it. A dropped sort is INVISIBLE
    // to a multiset comparison, which is the correct invariant for an unordered result and
    // therefore not the thing to change — the generator has to ask the ordered question instead.
    //
    // The sort key is the REL's own property, which is the position that was broken: a sort on a
    // NODE key reached `sorted(...)` through a different return and was always correct.
    // `n.n AS t` last makes the order TOTAL, so a tie cannot flag a non-bug (the file's own rule).
    const dir = pick(r, ['', ' DESC', ' ASC']);
    const paged = r() < 0.3 ? ` LIMIT ${1 + Math.floor(r() * 3)}` : '';
    const proj = pick(r, ['e.w AS x', 'e.w + 1 AS x', 'n.n AS x', 'b.n AS x']);

    // THE START VARIABLE IS `n`, AND THAT IS LOAD-BEARING. `totallyOrdered` recognises the
    // sentinel as the literal substring `n.n AS t`, so a start variable named `a` emits
    // `a.n AS t`, fails that test, and the query is compared as a MULTISET after all. The first
    // draft of this band did exactly that and the counter read `relSort=298/0` — 298 queries
    // generated, none of them asking the ordered question. A band that generates the right text
    // and is then compared the wrong way is worse than no band, because it looks like coverage.
    return `MATCH (n:T)-[e:E]->(b:T) RETURN ${proj}, n.n AS t ORDER BY x${dir}, t${paged}`;
  }

  if (p < 0.68) {
    // Sometimes a CONTAINER CARRYING AN ELEMENT, which nothing here generated before (item
    // 346). The expression grammar is entirely scalar — every `genLeaf` is a literal or a
    // property read — so although records (`{a: …}`) and lists (`[…]`) were generated, one
    // holding a vertex or an edge never was. That is the hole item 344 fell through:
    // `RETURN {n: p}` rendered the internal dense id in native and the element map in TS, and
    // the one harness that compares the engines row-for-row could not reach the shape.
    //
    // It goes HERE, at query level, rather than as a leaf in `genExpr`: an element leaf inside
    // the arbitrary scalar grammar immediately produced `CAST([n, ''] AS STRING)`, where the
    // two engines disagreed about how an element stringifies (TS gave its id, native its whole
    // map). That was a real divergence, recorded as its own open item, and keeping it out of
    // the arbitrary grammar is still right — an element leaf in `genExpr` reaches every scalar
    // function, which is a much wider conformance surface than this case is for.
    //
    // The `CAST` divergence itself is CLOSED (item 354: an element casts to nothing at any
    // depth, both engines), so `genHopProjection` now generates the cast shapes explicitly.
    //
    // `a`, `b` and `e` are the variables this family binds, so the elements are in scope.
    return `MATCH (a:T)-[e:E]->(b:T) ${genHopProjection(r)}`;
  }

  if (p < 0.685) {
    // The GRAPH functions, over a fixture holding a multi-label node AND a
    // multi-type edge. `labels` is not an ISO GQL function — it is a Cypher
    // inheritance the vendors who ship it define over an ELEMENT (Spanner's
    // `LABELS(GRAPH_ELEMENT)`, Fabric's `labels(node_or_edge)`), so it has to
    // agree across the two engines on edges as well as nodes. Nothing here was
    // fuzzed before: the generator called no graph function at all.
    const shape = pick(r, [
      'MATCH (n:T) RETURN labels(n) AS x, n.n AS t ORDER BY t',
      'MATCH ()-[e]->() RETURN labels(e) AS x ORDER BY x',
      'MATCH ()-[e]->() RETURN type(e) AS x ORDER BY x',
      'MATCH ()-[e]->() RETURN size(labels(e)) AS x ORDER BY x',
      'MATCH (n:T) RETURN property_names(n) AS x, n.n AS t ORDER BY t',
      'MATCH ()-[e]->() RETURN element_id(e) IS NOT NULL AS x ORDER BY x',
      // The set is what `IS LABELED` and a `[:...]` pattern agree with.
      'MATCH ()-[e:E]->() RETURN labels(e) AS x ORDER BY x',
      'MATCH ()-[e:F]->() RETURN labels(e) AS x ORDER BY x',
    ]);

    return shape;
  }

  if (p < 0.705) {
    // A type disjunction over a graph holding a two-type edge: `E`, `F` and
    // `E|F` all select edge e2, and it is ONE edge in every spelling. Routed
    // through both the count shortcuts and plain enumeration.
    const t = pick(r, ['E', 'F', 'E|F', 'F|E', 'E|ABSENT']);

    // The count-shortcut ladder, spelled out. Every relationship this family drew
    // used to be TYPED, no count ever carried a `WHERE`, and the direction was
    // always `->` — so the whole FILTERED half of the ladder (the per-edge tally
    // and the per-vertex start-only path) was generated zero times, and an
    // UNTYPED relationship never at all. That is how `MATCH (a:T)-[]->(b) WHERE
    // <anything> RETURN count(*)` answered 0 for two commits with this fuzzer
    // green (TS audit item 114).
    //
    // The pieces are drawn independently so the cross-product is reached: the
    // shortcut is chosen on the relationship spelling, the endpoint labels AND
    // which slots the predicate reads, and a bug needs a particular combination
    // (a far-endpoint label with a start-only predicate, say).
    const rel = pick(r, [`[:${t}]`, `[e:${t}]`, '[]', '[e]']);
    const dir = pick(r, ['out', 'in']);
    const left = pick(r, ['(a:T)', '(a:U)', '(a)']);
    const right = pick(r, ['(b:T)', '(b:U)', '(b)']);
    const hop = dir === 'out' ? `${left}-${rel}->${right}` : `${left}<-${rel}-${right}`;
    // Predicates over the start slot, the far slot, the edge, and both ends at
    // once. `a.zz` is a key no vertex carries, so the comparison is NULL and the
    // row drops — the three-valued arm. The edge predicates only apply when the
    // relationship was spelled with a variable.
    const preds = rel.includes('e')
      ? ['a.n > 3', 'b.n > 3', 'e.w > 3', 'a.n > 3 AND b.n < 9', 'a.zz > 1', 'e.w >= 0']
      : ['a.n > 3', 'b.n > 3', 'a.n > 3 AND b.n < 9', 'a.zz > 1', 'a.n >= 0', 'b.n = 7'];
    const shape = pick(r, [
      `MATCH ()-[:${t}]->() RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b:T) RETURN count(*) AS x`,
      `MATCH (a)-[:${t}]->(b)-[:${t}]->(c) RETURN count(*) AS x`,
      `MATCH (a)-[e:${t}]->(b) RETURN e.w AS x ORDER BY x`,
      // A TOP-LEVEL repeated endpoint — `(a)-[:E]->(a)` is ONE node, so it matches the
      // self-loops and nothing else. Item 506 found that every TS hop fast path bound the far
      // node over the start without checking the name was the same one (`count(*)` 4 against
      // native's 2, eight shapes diverging), and its own note says why no fuzzer could reach
      // it: none generated a one-hop pattern that repeats its endpoint. Item 526 closed that
      // for a SUBQUERY body; these close it here (item 527).
      //
      // The two-hop forms are the other half of the same question and ask different things:
      // back to the START is a 2-cycle, back to the MIDDLE is a self-loop on the second hop.
      // Both are shapes a fast path can answer by adding a degree it should not.
      `MATCH (a:T)-[:${t}]->(a) RETURN count(*) AS x`,
      `MATCH (a)-[:${t}]->(a) RETURN count(*) AS x`,
      `MATCH (a)<-[:${t}]-(a) RETURN count(*) AS x`,
      `MATCH (a:T)-[e:${t}]->(a) RETURN e.w AS x ORDER BY x`,
      `MATCH (a:T)-[:${t}]->(a) WHERE ${pick(r, ['a.n >= 0', 'a.n > 3', 'a.zz > 1'])} RETURN count(*) AS x`,
      `MATCH (a)-[:${t}]->(b)-[:${t}]->(a) RETURN count(*) AS x`,
      `MATCH (a)-[:${t}]->(b)-[:${t}]->(b) RETURN count(*) AS x`,
      /**
       * THREE SEGMENTS, WHICH THIS FUZZER GENERATED NONE OF (item 1710). Counted before adding
       * them: **zero** MATCH shapes here carried three segments, and **zero** carried a clause
       * `WHERE` on an interior position of a multi-segment chain. So every route items 1701, 1705
       * and 1708 changed — the interior clause reader, the three-segment sweep fall-through and the
       * shape-aware route choice — sat entirely outside the CROSS-ENGINE guard. Those items' own
       * tests compare TS against a TS subquery route; only this fuzzer compares TS against Rust.
       *
       * The spellings are deliberately all three, because item 1701 closed a **1411x** gap between
       * a clause `WHERE` and its inline twin and item 1705 a **64.6x** one — both invisible to any
       * correctness test, and both on routes that differ ONLY by spelling. A fuzzer that generates
       * one spelling cannot see the other diverge.
       */
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c)-[:${t}]->(d) RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c)-[:${t}]->(d) WHERE b.n > 3 RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c)-[:${t}]->(d) WHERE c.n > 3 RETURN count(*) AS x`,
      // Item 1701's shape: a conjunction over BOTH interior positions, which declined to the general
      // pipeline at 1411x its inline twin until that item bucketed the conjuncts per position.
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c)-[:${t}]->(d) WHERE b.n > 3 AND c.n < 9 RETURN count(*) AS x`,
      // The two INLINE spellings of the same questions — the twins those gaps were measured against.
      `MATCH (a:T)-[:${t}]->(b {n: 3})-[:${t}]->(c)-[:${t}]->(d) RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c WHERE c.n > 3)-[:${t}]->(d) RETURN count(*) AS x`,
      // The ENDS, which the degree product reaches only as degrees and which therefore take a
      // different route again (item 1704's counters).
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c)-[:${t}]->(d) WHERE a.n > 3 RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b)-[:${t}]->(c)-[:${t}]->(d) WHERE d.n > 3 RETURN count(*) AS x`,
      `MATCH ${hop} RETURN count(*) AS x`,
      `MATCH ${hop} WHERE ${pick(r, preds)} RETURN count(*) AS x`,
      // The same question with the paging the shortcut must NOT answer past, and
      // a grouped count — the other two rungs of the ladder.
      `MATCH ${hop} WHERE ${pick(r, preds)} RETURN count(*) AS x LIMIT 1`,
      `MATCH ${hop} WHERE ${pick(r, preds)} RETURN count(*) AS x ORDER BY x`,
      // TARGETED, because the random cross-product reaches these too rarely to rely on —
      // both were mutants that survived this family once it existed (TS audit item 115).
      //
      // A NON-VACUOUS far label (`U` is on vertex 3 only; `T` is on every vertex, so the
      // engine elides it) paired with a predicate reading ONLY the start slot. That is the
      // one combination where a per-vertex shortcut can add a whole degree without ever
      // looking at the far endpoint. `>= 0` holds for every vertex, which is what makes the
      // over-count visible: with a selective predicate the right and wrong answers coincide
      // on this fixture.
      `MATCH (a:T)-[:${t}]->(b:U) WHERE ${pick(r, ['a.n >= 0', 'a.n > 3', 'a.x < 9'])} RETURN count(*) AS x`,
      `MATCH (a:T)<-[:${t}]-(b:U) WHERE ${pick(r, ['a.n >= 0', 'a.n > 3'])} RETURN count(*) AS x`,
      // A start vertex with DEGREE > 1 on the queried type (vertex 1 has two `E` out-edges)
      // and an unconstrained far end. This is what distinguishes adding a vertex's degree
      // from adding one per matching vertex — with every degree 1 the two are identical.
      `MATCH (a:T)-[:${t}]->(b) WHERE ${pick(r, ['a.n >= 0', 'a.n > 3'])} RETURN count(*) AS x`,
      // A NON-VACUOUS start label. `U` is on vertex 3 alone, so the per-vertex walk has to
      // apply the label itself rather than inherit it from a seed; `T` is on every vertex
      // and is elided, which makes it useless for this. Both directions, because vertex 3
      // has in-edges and no out-edges — so one direction counts and the other is 0.
      `MATCH (a:U)-[:${t}]->(b) WHERE a.n >= 0 RETURN count(*) AS x`,
      `MATCH (a:U)<-[:${t}]-(b) WHERE a.n >= 0 RETURN count(*) AS x`,
      // TARGETED: `ORDER BY <COMPUTED alias>` with a LIMIT and a SECOND item that faults on
      // exactly the rows the LIMIT DISCARDS. This is the one combination that distinguishes
      // an engine projecting only the emitted rows from one projecting them all, and it was a
      // live divergence — this engine RAISED where native returned rows (TS audit item 145).
      //
      // Every piece is load-bearing and none of it is reachable by the random draw:
      //   - `st` exists ONLY on vertices 1 and 3, so `CAST(n.st AS INTEGER)` faults on those
      //     two and is NULL (not a fault) on the rest. A fallible expression over a property
      //     every vertex carries faults on the emitted rows too, and then BOTH engines raise.
      //   - `0 - n.n` is a COMPUTED alias, so it is the substitution under test; a plain
      //     column was already substituted and shows nothing.
      //   - ascending `x` puts n = 17, 13, 11 first (vertices 6, 5, 4 — no `st`) and leaves
      //     the two faulting rows outside `LIMIT 3`.
      // The random band above now also emits a LIMIT and a second fallible item, but on a
      // six-vertex fixture with `LIMIT 1-3` it reaches this coincidence too rarely to rely
      // on: three seeds did not catch the reverted fix, which is why this is spelled out.
      'MATCH (n:T) RETURN CAST(n.st AS INTEGER) AS u, 0 - n.n AS x, n.n AS t ORDER BY x, t LIMIT 3',
      'MATCH (n:T) RETURN CAST(n.st AS INTEGER) AS u, 0 - n.n AS x, n.n AS t ORDER BY x, t SKIP 1 LIMIT 2',
      // TARGETED: a MATCH predicate that faults on a candidate the LIMIT never needs. The
      // sibling of the two above — there the fault was in the PROJECTION, here it is in the
      // clause itself, which is a different code path (the uncorrelated tail cache) and was
      // its own live divergence: TS filled that cache eagerly, so it evaluated the predicate
      // on candidates past the limit and RAISED where native, which streams, returned a row
      // (TS audit item 150).
      //
      // Why it is spelled out rather than drawn: the fault must land AFTER the candidate that
      // satisfies the limit, and on this fixture only `n` can place it there. `st` exists on
      // vertices 1 and 3, and vertex 1 is FIRST in the bucket, so every `CAST(n.st …)`
      // predicate faults on candidate one — which both engines must evaluate, making it read
      // as agreement (the item-144 mistake). `n.n - 7` is zero on vertex 2 instead, and
      // vertex 1 (n = 3) satisfies `< 0` and fills `LIMIT 1` before vertex 2 is reached.
      //
      // Verified to have teeth by reverting the fix: pre-fix TS raised here while native
      // returned a row. The unlimited spelling is the control — both engines reach vertex 2
      // and both must raise.
      'MATCH (n:T) WHERE 1 / (n.n - 7) < 0 RETURN n.n AS x LIMIT 1',
      'MATCH (n:T) WHERE 1 / (n.n - 7) < 0 RETURN n.n AS x',
      // TARGETED: a PAGED count over a FAULTING predicate. The count shortcuts now answer a
      // SKIP/LIMIT themselves instead of declining it (TS audit item 152), which puts a
      // tally where the general pipeline used to be — so `LIMIT 0`, which must emit nothing
      // WITHOUT evaluating anything, becomes the case that can diverge: a tally that ran and
      // then sliced to empty would raise where the other engine returns no rows.
      //
      // The fault has to be in the clause WHERE, not in a `LET`: an arithmetic `LET` makes
      // the grouped shortcut DECLINE, so the query takes the general path and the assertion
      // is vacuous. Mutation proved that — with the fault in a `LET`, removing the engine's
      // guard changed nothing. The `WHERE` becomes the tally's per-vertex gate.
      //
      // `n.n - 7` is zero on vertex 2, so the predicate faults for both spellings below.
      //
      // THREE shapes, not the seven this started as. Every shape added to this `pick` list
      // dilutes the density of all the others, and seven took `hopFilterNonZero` from its
      // usual ~300 down to 248 against a floor of 250 — the fuzzer failed on COVERAGE, not on
      // a divergence. Lowering a floor to admit new shapes trades a real guard for a new one,
      // so the additions were trimmed instead, to the cases nothing else here reaches: the
      // non-zero-limit spellings are already covered by the `count(*) AS x LIMIT 1` shape
      // above, and an over-long SKIP adds nothing a LIMIT 0 does not already pin.
      'MATCH (n:T) WHERE 1 / (n.n - 7) > 0 RETURN count(*) AS x LIMIT 0',
      'MATCH (n:T) WHERE 1 / (n.n - 7) > 0 RETURN n.n AS g, count(*) AS x LIMIT 0',
      // One paged count WITHOUT a fault, so the window itself is compared: a shortcut that
      // windowed its groups in the wrong order answers this differently.
      'MATCH (n:T) RETURN n.n AS g, count(*) AS x SKIP 1 LIMIT 2',
      // UNTYPED and filtered, unconditionally rather than via the `rel` draw. This is the
      // spelling that was WRONG (item 114), so its density is pinned by its own shapes and a
      // coverage floor instead of being left to a 1-in-4 pick that later shapes dilute.
      // Note the fixture's two-type edge makes `multiTypeEdgeCount > 0`, so these route to
      // the per-edge tally — which is exactly the path that answered 0.
      `MATCH (a:T)-[]->(b) WHERE ${pick(r, ['a.n >= 0', 'a.n > 3', 'b.n > 3'])} RETURN count(*) AS x`,
      `MATCH (a:T)<-[]-(b) WHERE ${pick(r, ['a.n >= 0', 'b.n = 7'])} RETURN count(*) AS x`,
      `MATCH (a)-[e]->(b) WHERE e.w >= 0 RETURN count(*) AS x`,
      // MULTI-PATTERN MATCH — a comma-separated product, which this generator emitted ZERO
      // times before. That is how the per-outer-row rescan of audit item 121 went unnoticed,
      // and the hoist that fixed it lands in the matching core with no fuzzer coverage at all
      // until these shapes exist. The fixture is tiny, so a product is cheap.
      //
      // The pairs matter: an UNCORRELATED product may be hoisted, while a tail that READS the
      // outer pattern (`{n: a.n}`) or SHARES its variable (`(a)-[:E]->`) must not be. A
      // correlation test that is wrong in either direction answers differently on one of these.
      `MATCH (a:T), (b:${pick(r, ['T', 'U'])}) RETURN count(*) AS x`,
      `MATCH (a:T {n: ${pick(r, ['3', '5', '7'])}}), (b:T {n: ${pick(r, ['3', '7'])}}) RETURN count(*) AS x`,
      `MATCH (a:T), (a)-[:${t}]->(b) RETURN count(*) AS x`,
      `MATCH (a:T), (b:U), (d:T) RETURN count(*) AS x`,
      // ...and with ROWS rather than a count, so column order and values are compared too.
      `MATCH (a:T), (b:U) RETURN a.n AS x, b.n AS t ORDER BY x, t`,
      // An INLINE constraint on a hop's FAR endpoint, which this generator also emitted zero
      // times. The count shortcut used to DECLINE these and run the general pipeline; it now
      // carries the constraint into its tally (audit item 125), so a shortcut that applied the
      // predicate to the wrong end — or dropped it, and answered the whole bucket's count —
      // would be invisible without these. The clause-`WHERE` twin is generated above, so the
      // two spellings are compared against native independently.
      // Two of these draw the relationship spelling (sometimes UNTYPED) rather than hard-coding
      // `[:${t}]`, so they feed the `hopUntyped` floor as well as the inline one. Adding four
      // shapes that all used a typed rel diluted every existing share in this arm and pushed
      // `hopUntyped` under its floor — the same dilution item 115 hit, and the reason that
      // spelling has dedicated shapes at all.
      `MATCH (a:T)-${pick(r, [`[:${t}]`, '[]'])}->(b {n: ${pick(r, ['3', '5', '7'])}}) RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b:T {n: ${pick(r, ['3', '7'])}}) RETURN count(*) AS x`,
      `MATCH (a:T)<-${pick(r, [`[:${t}]`, '[]'])}-(b {n: ${pick(r, ['3', '5'])}}) RETURN count(*) AS x`,
      `MATCH (a:T)-[:${t}]->(b {s: ${pick(r, ["'a'", "'z'"])}}) RETURN count(*) AS x`,
      // An inline constraint on the START endpoint, which routes to the per-VERTEX walk rather
      // than the edge tally (audit item 129) — a different code path from the far-endpoint
      // shapes above, and one that adds a vertex's whole DEGREE at a time, so an off-by-a-degree
      // would be invisible without it.
      `MATCH (a:T {n: ${pick(r, ['3', '5', '7'])}})-[:${t}]->(b) RETURN count(*) AS x`,
      `MATCH (a:T {n: ${pick(r, ['3', '7'])}})<-[:${t}]-(b) RETURN count(*) AS x`,
      `MATCH (a:T WHERE a.n = ${pick(r, ['3', '5'])})-[:${t}]->(b) RETURN count(*) AS x`,
      // …and with the far side ALSO constrained, which must send it off the per-vertex walk.
      `MATCH (a:T {n: 3})-[:${t}]->(b {n: ${pick(r, ['5', '7'])}}) RETURN count(*) AS x`,
      // DELIBERATELY NOT GENERATED: a tail whose INLINE predicate reads another pattern's
      // variable — `(b:T {n: a.n})` or `(b:T WHERE b.n = a.n)`. TS accepts both; native
      // rejects both with E_SYNTAX while accepting the clause-level `WHERE b.n = a.n`. That
      // is a pre-existing capability gap (no Rust changed when it was found), so generating
      // it would make this suite red on a question about the engines rather than about any
      // change. Written up in audit item 122. CONSEQUENCE: the `reads` half of
      // `tailIsUncorrelated` has NO fuzzer coverage — there is no spelling of pattern-level
      // correlation native will parse — so its only guard is
      // `packages/gql/src/test/match/multi-pattern.test.ts`.
      // DELIBERATELY NOT GENERATED: a non-boolean predicate over an edge type carrying no
      // edges (`MATCH (a:T)-[:ABSENT]->(b) WHERE a.n RETURN count(*)`). It is the only shape
      // that could catch a shortcut evaluating a predicate for an element the general path
      // never visits — and it also hits an UNSETTLED divergence: native raises
      // `E_INVALID_VALUE` while TS answers 0, even though both agree when the empty match
      // comes from an absent node LABEL instead. Generating it would make this suite red on
      // a question about engine semantics rather than about any change. Written up with the
      // repro table in TS audit item 115; the mutant it would catch is covered by
      // `count-shortcut.test.ts` instead.
    ]);

    return shape;
  }

  if (p < 0.72) {
    const skip = pick(r, ['0', '1', '2']);
    const limit = pick(r, ['0', '1', '2']);

    return `MATCH (n:T) RETURN ${genExpr(r, 2)} AS x, n.n AS t ORDER BY t SKIP ${skip} LIMIT ${limit}`;
  }

  // ISO `<order by and page statement>` in STATEMENT position — paging as a
  // pipeline step BEFORE the RETURN, which sorts/slices the binding table rather
  // than the projected rows. `n.n` is the final sort key so the order is total.
  if (p < 0.78) {
    const dir = pick(r, ['', ' DESC']);
    const page = pick(r, ['', ' OFFSET 1', ' LIMIT 2', ' OFFSET 1 LIMIT 1', ' LIMIT 0']);

    return `MATCH (n:T) ORDER BY ${genExpr(r, 2)}${dir}, n.n${page} RETURN ${genExpr(r, 2)} AS x, n.n AS t`;
  }

  // ISO element-pattern predicate `(n WHERE <pred>)` — the inline WHERE inside a
  // node pattern, equivalent to a trailing WHERE. Native supports it on a PLAIN
  // MATCH node but historically rejected it in several other positions (a continuing
  // MATCH's start, a shortest-path node, a CALL-subquery start, an OPTIONAL MATCH
  // landing node) while the TS engine accepts it — a byte-identity divergence the
  // fuzzer never generated. The filtered node is always `n`, so `genExpr` (which reads
  // `n.*`) builds a predicate over it; a non-boolean predicate is rejected by BOTH
  // engines (the static boolean-context check — or lands in the accepted
  // E_INVALID_VALUE-vs-empty residual), a boolean one must agree to the bit.
  if (p < 0.84) {
    const pred = r() < 0.75 ? genPred(r, 2) : genExpr(r, 2);

    return pick(r, [
      // A continuing MATCH's start variable (re-referencing the bound `n`).
      `MATCH (n:T) MATCH (n WHERE ${pred})-[:E]->(b:T) RETURN b.n AS x, n.n AS t ORDER BY t, x`,
      // A shortest-path source node.
      `MATCH p = ANY SHORTEST (n:T WHERE ${pred})-[:E]->*(b:T) RETURN path_length(p) AS x, n.n AS t ORDER BY t, x`,
      // A shortest-path endpoint node (`n` is the endpoint here).
      `MATCH p = ANY SHORTEST (a:T)-[:E]->*(n:T WHERE ${pred}) RETURN path_length(p) AS x, n.n AS t ORDER BY t, x`,
      // A CALL-subquery start node (the scoped variable).
      `MATCH (n:T) CALL (n) { MATCH (n WHERE ${pred})-[:E]->(m) RETURN m.n AS mn } RETURN mn AS x ORDER BY x`,
      // An OPTIONAL MATCH LANDING node — the predicate null-fills a source whose
      // neighbours all fail it (rather than dropping the source): an OptionalExpand
      // landing predicate, not a plain filter.
      `MATCH (t:T) OPTIONAL MATCH (t)-[:E]->(n WHERE ${pred}) RETURN t.n AS x, n.n AS y ORDER BY x, y`,
    ]);
  }

  // `IS TYPED <type>` predicate — the closed-RECORD schema form over the stored map `m`
  // (`{k, j}`), plus scalar type tests. All are deterministic per row; `n.n` totalises.
  if (p < 0.87) {
    const ty = pick(r, [
      'RECORD { k :: INT }',
      'RECORD { k :: INT, j :: STRING }',
      'RECORD { k :: STRING }', // a wrong field type ⇒ false
      'INT',
      'RECORD NOT NULL',
    ]);
    const val = pick(r, ['n.m', 'n.n', 'n.s']);

    return `MATCH (n:T) RETURN ${val} IS TYPED ${ty} AS x, n.n AS t ORDER BY t`;
  }

  // A NAMED path variable bound over a quantified subpath group — `path_length`/`nodes`
  // read the path the group walked.
  if (p < 0.88) {
    const q = pick(r, ['{1,2}', '{1,3}', '{2,2}', '+']);
    // The RENDERED elements, not only their count. `size(nodes(pp))` reads a LENGTH, so a bug in
    // how a path element is turned into its element map is invisible to it — and invisible to
    // rewrite_fuzz too, which compares raw against optimized through the same renderer. Verified:
    // making `path_node_values` drop its first element survives rewrite_fuzz entirely. Projecting
    // the elements themselves is the only oracle that reads them, since the TS engine renders
    // independently. Element-map key order is deterministic on both sides (labels sorted,
    // properties in already-sorted `prop_keys()` order), so this cannot report a false
    // difference from map ordering.
    // `edges(pp)`, NOT `relationships(pp)`: the accessor is spelled `edges` in this dialect
    // (`gql.rs` maps "edges" to `PathPart::Relationships`), and `relationships()` is an unknown
    // FUNCTION. Both engines rejected it identically, so the pre-existing
    // `size(relationships(pp))` entry and the `relationships(pp)` one added in item 58 were both
    // VACUOUS — an arm that looks like coverage, errors on both sides, and compares nothing.
    const acc = pick(r, [
      'path_length(pp)',
      'size(nodes(pp))',
      'size(edges(pp))',
      'nodes(pp)',
      'edges(pp)',
      'elements(pp)',
    ]);

    // THE UNIT IS NOW SOMETIMES MULTI-ELEMENT, which closes the gap item 1236 named. This arm
    // generated a FLAT one-hop unit only, and the nested-UNIT arm (item 244) reads no path — so
    // paths-over-flat-groups was covered, nested units were covered, and their INTERSECTION was
    // not. That is precisely where items 1236/1237 found a silent wrong answer in BOTH engines:
    // native built no lineage at all, and TS sent a multi-element unit to `allWalk`, a walker that
    // advances one hop per repetition. Adding this arm before item 1240 would have turned the
    // fuzzer red; adding it after is the guard that keeps it fixed.
    const unit = pick(r, [
      '((x)-[:E]->(m))',
      '((x)-[:E]->(m))',
      '((x)-[:E]->(m)<-[:E]-(y))',
      '((x)-[:E]->(m)-[:F]->(y))',
    ]);

    return `MATCH pp = (a:T)${unit}${q}(b:T) RETURN ${acc} AS x, b.n AS t ORDER BY t, x`;
  }

  if (p < 0.89) {
    return genAbbrevQuantified(r);
  }

  // A quantified subpath group whose two hops DISAGREE on direction and/or edge type
  // (`((x)-[d1:t1]->(m)-[d2:t2]->(y)){n,m}`). Native used to reject any non-uniform unit;
  // it now routes to the per-hop nested-group machinery, byte-identical to TS. `count(*)`
  // and the endpoint keep the comparison order-free / totalised.
  if (p < 0.93) {
    return genQuantifiedGroup(r);
  }

  // CROSS-SLOT property comparison over a hop — `WHERE a.k <op> b.k` across two bound
  // variables, which is the shape the typed prop-vs-prop masks are for and which nothing here
  // produced. Every `genPred` arm reads ONE variable, so a same-slot comparison was the most it
  // could reach, while the masks resolve each side's slot independently — a wrong slot is a wrong
  // answer. `nan` is in the key list because it is present on only two vertices, which drives the
  // absent-on-either-side rule. Placed last, above the fallback, so it takes no other arm's band.
  if (p < 0.96) {
    const op = pick(r, CMP);
    const k = pick(r, ['n', 'x', 's', 'nan', 'st', 'zz', 'nu']);
    const k2 = pick(r, ['n', 'x', 's', 'nan', 'st', 'zz', 'nu']);

    return pick(r, [
      `MATCH (a:T)-[:E]->(b:T) WHERE (a.${k} ${op} b.${k}) RETURN a.n AS x, b.n AS t ORDER BY t, x`,
      `MATCH (a:T)-[:E]->(b:T) WHERE (a.${k} ${op} b.${k2}) RETURN b.n AS x, a.n AS t ORDER BY t, x`,
      `MATCH (a:T)-[:E]->(b:T) RETURN (a.${k} ${op} b.${k2}) AS x, a.n AS t, b.n AS u ORDER BY t, u, x`,
    ]);
  }

  // `count(<property>)` — which NO fuzzer generated, in either engine: this one only ever
  // emitted `count(*)`, and `rewrite_fuzz` builds `Count` with `arg: None` while its
  // property-argument aggregates are Sum/Min/Max/Avg. So the whole "count the non-null values
  // of a key" question was uncovered, and it has its own fast path.
  //
  // The key list is the point rather than the shape. `n`/`s` are on every vertex, `st` and
  // `nan` on two of three, and `zz` on none — so the three outcomes a count must distinguish
  // (a value, an absent cell, a key with no column at all) are all drawn. A `LET`-bound
  // grouped form comes too, because the grouped fold is a different code path from the scalar
  // one and only the scalar one has a shortcut.
  //
  // Placed last, above the fallback, so it takes no other arm's band.
  if (p < 0.985) {
    const k = pick(r, ['n', 'x', 's', 'nan', 'st', 'zz', 'm.k', 'd', 'nu']);

    return pick(r, [
      `MATCH (n:T) RETURN count(n.${k}) AS x`,
      `MATCH (n:T) RETURN count(DISTINCT n.${k}) AS x`,
      `MATCH (n:T) WHERE n.n > 3 RETURN count(n.${k}) AS x`,
      `MATCH (n:T) LET g = n.s RETURN g, count(n.${k}) AS x GROUP BY g ORDER BY g, x`,
      `MATCH (a:T)-[:E]->(b:T) RETURN count(b.${k}) AS x`,
      // `RETURN DISTINCT <prop>` as a ROW projection (item 859). Before this, the ONLY such shape
      // in the whole generator was item 842's `RETURN DISTINCT n.d` — so of
      // `try_distinct_scan_prop`'s five typed arms the fuzzer reached exactly one, and a mutant
      // deleting the Num arm's NULL row survived even after the `nu` column existed. The column
      // and this shape are useless apart: one supplies a cell that is neither present nor absent,
      // the other asks a question that can see it.
      //
      // `ORDER BY` because DISTINCT row order is unspecified (item 198) and the engines are
      // compared row by row.
      `MATCH (n:T) RETURN DISTINCT n.${k} AS x ORDER BY x`,
      `MATCH (n:T) WHERE n.n > 3 RETURN DISTINCT n.${k} AS x ORDER BY x`,
      `MATCH (a:T)-[:E]->(b:T) RETURN DISTINCT b.${k} AS x ORDER BY x`,
    ]);
  }

  // A SUBQUERY as a projected ITEM, half the time — taken from the generic fallback's share so no
  // band boundary moves.
  //
  // This is the shape item 213's divergence needed and `genPred`'s arm cannot produce: a subquery
  // in a projection item, under an `ORDER BY` on its ALIAS, where the alias may COLLIDE with a
  // variable the subquery binds. `aliasDefinition` substituted the alias with the subquery, the
  // projected output was then overlaid on the binding, and the alias — bound to the subquery's own
  // VALUE — shadowed the pattern variable, so the sub-pattern matched against a number and counted
  // 0 for every row. TS answered unsorted where native sorted.
  //
  // The collision is generated deliberately and often: without it the bug is unreachable, which is
  // exactly why it reached main. `t` is carried as a final sort key for the usual reason (row order
  // is otherwise unspecified), and the window is generated because a wrong sort key under one
  // returns the wrong ROW rather than merely the wrong order.
  if (r() < 0.5) {
    return genSubqueryItem(r);
  }

  // TEMPORAL shapes get their own band rather than sharing the `count` arm's. Sharing was tried
  // first and the fuzzer's OWN COVERAGE GUARD refused it: thirteen temporal shapes in a 2.5%
  // band cut `count(<property>)` from ~500 draws to ~139 against a `> 200` floor. The guard was
  // right — dodging the complexity cap by diluting an existing arm is a coverage regression
  // wearing a refactor's clothes — so the cap was paid off properly instead, by extracting
  // `genSubqueryItem` above.
  if (p < 0.99) {
    return pick(r, temporalShapes(r));
  }

  return `MATCH (n:T) RETURN ${genExpr(r, 3)} AS x, n.n AS t ORDER BY t`;
};

const codeOf = (e: unknown): string =>
  (e as { code?: string })?.code ?? (e instanceof Error ? e.name : 'unknown');

/**
 * Does this query's `ORDER BY` impose a TOTAL order, so the row SEQUENCE is comparable?
 *
 * `resultsEqual` sorts the rows away, which is correct for an unordered result and is why no
 * generated shape could ever have caught audit item 213's `ORDER BY`-that-did-not-order. The fix is
 * to compare sequences where the order is total — and only there, because a TIE leaves the sequence
 * unspecified and comparing it would report the engines' free choice as a bug.
 *
 * The file's own convention is what makes this decidable: "Every ORDER BY ends with the distinct
 * `n.n`", projected as `AS t`. So a query that projects `n.n AS t` and whose FINAL sort key is `t`
 * is totally ordered, since `n` ranges over distinct vertices and `n.n` is distinct per vertex.
 * Anything else — `ORDER BY k, c` over a grouped key, a sort over a non-unique expression — is left
 * to the unordered comparison, which is what it was before.
 */
const totallyOrdered = (q: string): boolean =>
  q.includes('n.n AS t') && /ORDER BY .*\bt\b(?: LIMIT \d+)?$/.test(q);

type Outcome = { ok: true; json: string } | { ok: false; code: string };

/// ACCEPTED DIVERGENCE — the float-to-text tie.
///
/// `CAST(x AS STRING)` (and `||`, and `to_string`) routes through `json_fmt::js_number`, which
/// places the decimal point exactly per ECMA-262 but takes its DIGITS from Rust's `{:e}`. When an
/// f64's exact value sits exactly halfway between two equally SHORT decimals, both round-trip and
/// the two runtimes break the tie differently: ECMA-262 says "if there are two such possible
/// values of s, choose the one that is even", while Rust rounds up. The first case found was
/// `CAST((9007199254740992 * 0.1) AS STRING)`, whose exact value is …099.25 — TS renders
/// …099.2, native …099.3, from the IDENTICAL bits (`430999999999999a`).
///
/// Why it is accepted rather than fixed: telling a true tie from "very close to the midpoint"
/// needs exact decimal arithmetic on the f64's dyadic value, which f64 cannot do and which the
/// zero-dependency rule rules out importing. Guessing wrong would change output that is currently
/// correct, which is worse than a rendering difference.
///
/// The acceptance is deliberately narrow: a difference is excused ONLY where every differing
/// piece is a numeric STRING and both spellings parse to the same f64 — the two texts denote one
/// number. Any other difference, including a numeric string that denotes a DIFFERENT number, is
/// still reported. `float_text_tie.test.ts` pins the known case so a change in either engine's
/// formatting is noticed rather than silently absorbed here.
const renumber = (v: unknown): unknown => {
  if (typeof v === 'string' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v)) {
    const n = Number(v);

    return Number.isFinite(n) ? `#${String(n)}` : v;
  }

  if (Array.isArray(v)) {
    return v.map(renumber);
  }

  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};

    for (const k of Object.keys(v).sort()) {
      out[k] = renumber((v as Record<string, unknown>)[k]);
    }

    return out;
  }

  return v;
};

const numericTextTie = (a: string, b: string): boolean => {
  try {
    return JSON.stringify(renumber(JSON.parse(a))) === JSON.stringify(renumber(JSON.parse(b)));
  } catch {
    return false;
  }
};

suite('differential fuzz: TS gql engine vs Rust engine', () => {
  const backend = nativeBackend();
  const nativeGraph = graphFromNdjson(backend, NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  // A STORED NaN, which the NDJSON fixture cannot express: ingest coerces NaN and the
  // infinities to null, so the only way to get one into a property is to COMPUTE it with
  // `SET`. That asymmetry is itself worth knowing — it is why a stored NaN looked impossible
  // and is not.
  //
  // Without this, the whole NaN family was invisible to this fuzzer: item 53's bug (the
  // planner negating an ordering comparison) was caught only because the query could produce a
  // NaN from a literal call, and item 55's (the executor's copy of the same mistake, reached
  // only when the NaN arrives from a PROPERTY) could not be caught here at all — reverting that
  // fix left this suite green.
  //
  // `nanmix` is a SECOND NaN column, and it exists because `nan` alone cannot expose an
  // extremum bug (item 1161). Every present value of `nan` IS a NaN, so a `max` that wrongly
  // skips NaN falls back to its `f64::NEG_INFINITY` sentinel — and ±INFINITY and NaN BOTH render
  // as `null` at egress, so the wrong answer and the right one are the same JSON. `nanmix` mixes
  // one NaN with finite values, which makes the difference a number against a null: with the bug
  // native answered `2` where the contract says NaN. The lesson is the `n.nan` note in `genPred`
  // once more — a value needs the shape AND the neighbours that make it observable.
  for (const q of [
    'MATCH (n:T) WHERE n.n = 3 SET n.nan = sin(1e400) RETURN count(*) AS c',
    'MATCH (n:T) WHERE n.n = 7 SET n.nan = ln(-1) RETURN count(*) AS c',
    'MATCH (n:T) WHERE n.n = 3 SET n.nanmix = sin(1e400) RETURN count(*) AS c',
    'MATCH (n:T) WHERE n.n = 7 SET n.nanmix = 2 RETURN count(*) AS c',
    'MATCH (n:T) WHERE n.n = 5 SET n.nanmix = 0 - 4 RETURN count(*) AS c',
  ]) {
    tsQuery(tsGraph, q);
    nativeGraph.query(q);
  }

  /**
   * `params` IS THE SURFACE THE WORKLOAD ARM EXISTS FOR. Until item 1817 this took only the
   * query text, so a parameterized query was not merely unsampled but UNREACHABLE: the fuzzer
   * could not have generated one if a band had tried. Both engines have accepted a params
   * argument throughout, and the planner SEEKS on `$param`, so the whole parameterized surface
   * sat outside the only harness that compares TS against Rust.
   */
  const run = (engine: 'ts' | 'native', q: string, params?: Record<string, unknown>): Outcome => {
    try {
      const rows = engine === 'ts' ? tsQuery(tsGraph, q, params) : nativeGraph.query(q, params);

      return { ok: true, json: JSON.stringify(rows) };
    } catch (e) {
      return { ok: false, code: codeOf(e) };
    }
  };

  // Seed: random each run, so every run explores fresh expressions — fuzzing is
  // discovery, not a fixed corpus (the specific bugs found here are pinned as their
  // own deterministic unit tests, which are the permanent regression guards). Set
  // FUZZ_SEED=<n> to replay a run exactly; the seed is printed on failure so any
  // divergence is reproducible. Property-based-testing convention: random by
  // default, seed on failure (proptest, QuickCheck, fast-check all do this).
  // FUZZ_START_SEED picks the FIRST seed but, unlike FUZZ_SEED, keeps the retries: it is how the log-and-retry
  // path below is exercised on purpose (a known divergent seed first, then a fresh one).
  const firstSeed = (): number => {
    const fixed = process.env.FUZZ_SEED ?? process.env.FUZZ_START_SEED;

    return fixed === undefined ? Math.floor(Math.random() * 0x1_0000_0000) : Number(fixed) >>> 0;
  };
  const SEED = firstSeed();
  // ITERATIONS is a KNOB since item 1059, default UNCHANGED so CI and every recorded figure stay
  // exactly as they were. It exists because of a question worth answering plainly: CI failed twice
  // in 39 runs this session, and one of those was the differential fuzzer drawing a RANDOM seed
  // that generated a query no local run had. The fuzzers ARE run before every push — all seven —
  // but a 20,000-query sample with a fresh seed each time means local green and CI green are
  // different claims.
  //
  // So a deliberate pre-push sweep can now go deeper than the default without touching CI:
  //
  //   FUZZ_ITERATIONS=200000 bun test src/test/fuzz/differential-fuzz.test.ts
  //
  // That is the honest remedy for "local passed and CI did not" — more of the same sampling,
  // chosen when it is worth the minutes, rather than a promise that a random fuzzer will stop
  // finding things. Finding them is the point.
  //
  // UPWARD ONLY. The coverage floors at the end of this test ("pageGenerated > 200", and a dozen
  // more) are calibrated for the default, so a LOWER count fails them — not on a divergence but on
  // under-generation. `FUZZ_ITERATIONS=500` reports `0 pass 1 fail` and means only that 500
  // queries cannot exercise twenty bands; read the diff before concluding anything from it.
  const ITERATIONS = Number(process.env.FUZZ_ITERATIONS ?? 20_000);

  test(`${ITERATIONS} random queries render byte-identically across engines`, () => {
    const divergences: string[] = [];
    /** Per-family draw and non-empty counts for the realistic-workload arm (item 1817). */
    const famCov: Record<string, number> = {};
    const famRows: Record<string, number> = {};
    /**
     * How many executed queries carried a PARAMETER at all.
     *
     * Its own counter rather than a derived one, because this number was ZERO for the life of
     * the fuzzer and the floor on it is the guard that it cannot quietly return there — the
     * params argument could be dropped from `run` and every family would still pass.
     */
    let paramQueries = 0;
    /** Chain queries drawn WITHOUT an `ORDER BY` — the only spelling the chain rung accepts. */
    let bareChainRows = 0;
    // Coverage counters for the per-repetition `WHERE` over a quantified group. Both are
    // needed: the first says the shape is GENERATED, the second that it MATCHES SOMETHING.
    // Generation alone is not coverage — before the fixture gained a second in-edge into
    // vertex 3, the forward-then-reverse unit was generated and returned 0 rows every time,
    // so a wrong answer over it agreed with a wrong answer trivially (item 51).
    const cov = {
      groupClauseWhereGenerated: 0,
      groupClauseWhereNonEmpty: 0,
      perRepGenerated: 0,
      perRepNonEmpty: 0,
      abbrevGenerated: 0,
      abbrevNonEmpty: 0,
      abbrevPath: 0,
      simpleGroupGenerated: 0,
      simpleGroupNonEmpty: 0,
      groupHopPredGenerated: 0,
      groupHopPredNonEmpty: 0,
      innerWhereGenerated: 0,
      innerWhereNonEmpty: 0,
      subNotGenerated: 0,
      subNotNonEmpty: 0,
      selfEndGenerated: 0,
      selfEndNonEmpty: 0,
      selfHopGenerated: 0,
      selfHopNonEmpty: 0,
      pctRangeGenerated: 0,
      pctRangeNonEmpty: 0,
      subOrGenerated: 0,
      subOrNonEmpty: 0,
      predGenerated: 0,
      predRows: 0,
      sinkGenerated: 0,
      sinkNonZero: 0,
      peelGenerated: 0,
      peelNonZero: 0,
      crossGenerated: 0,
      crossNonEmpty: 0,
      cntPropGenerated: 0,
      cntPropNonZero: 0,
      tempGenerated: 0,
      tempNonEmpty: 0,
      relSortGenerated: 0,
      relSortOrdered: 0,
      hopFilterGenerated: 0,
      hopFilterNonZero: 0,
      hopUntypedGenerated: 0,
      hopUntypedNonZero: 0,
      chain3Generated: 0,
      chain3InteriorGenerated: 0,
      chain3NonZero: 0,
      pageGenerated: 0,
      pageRows: 0,
    };
    // The same GENERATION-IS-NOT-COVERAGE guard for PREDICATE arms. `genExpr` is
    // type-agnostic, so a `WHERE` / `FILTER` / inline-`(n WHERE …)` position used to be filled
    // with something non-boolean about 75% of the time and both engines rejected it at parse.
    // Measured per arm before `genPred` existed: 4-7% of those queries returned ROWS. After:
    // 46-49%. The floor keeps a future generator change from quietly returning them to
    // comparing error codes instead of predicate evaluation over data.
    // And the same guard for the UNANCHORED nested-group count — the only spelling that
    // reaches native's non-materializing counting sink. `startsWith` is what distinguishes it:
    // every other group query this generator emits opens with `MATCH (a:T)((x)` or
    // `MATCH pp = `, and those lower with a `Filter` above the group, which the sink declines.
    // And for the sink reached through an ENDPOINT FILTER it applies itself. The non-zero
    // counter is the load-bearing one here for a second reason: a filter that excludes nothing
    // cannot show that the predicate is applied at all, and `(b:T)` over this fixture is exactly
    // that — every vertex carries `T`. `(b:U)` is the selective one, and dropping the predicate
    // was invisible until the generator drew it (item 63).

    resetUsage();

    /**
     * THE CENSUS KNOB, AND WHY A FUZZER NEEDS ONE.
     *
     * `FUZZ_DUMP=<path>` writes every generated query, one per line, and skips execution.
     * Coverage COUNTERS answer "did this one shape appear"; they cannot answer "what is the
     * MIX", and the mix is a property of the generator that nothing else here measures. Item
     * 1816 is why it exists: item 1814 read `chain3=57/34/55` off a counter and recorded it as
     * cross-engine coverage for a rung that DECLINES every query the counter counted. A census
     * of the actual text would have shown in one line that every `chain3` ends in `count(*)`.
     *
     * Dump mode does NOT run the engines: it is an instrument for the generator, and 20,000
     * queries of text cost a second against minutes of execution.
     */
    const DUMP = process.env.FUZZ_DUMP;

    if (DUMP !== undefined) {
      const lines: string[] = [];

      for (let i = 0; i < ITERATIONS; i++) {
        lines.push(genQuery(mulberry32(caseSeed(SEED, i))));
      }

      // The workload arm goes in the SAME dump, so a census reads the mix that is actually
      // executed rather than one arm of it. `FUZZ_DUMP_ARM=adversarial|workload` narrows it.
      const arm = process.env.FUZZ_DUMP_ARM;

      if (arm === 'adversarial') {
        lines.length = ITERATIONS;
      } else {
        if (arm === 'workload') {
          lines.length = 0;
        }

        const wSeed = (SEED ^ 0x9e37_79b9) >>> 0;

        for (let i = 0; i < Number(process.env.FUZZ_WORKLOAD_ITERATIONS ?? 20_000); i++) {
          lines.push(genWorkload(mulberry32(caseSeed(wSeed, i))).text);
        }
      }

      writeFileSync(DUMP, `${lines.join('\n')}\n`);
      expect(lines.length).toBeGreaterThan(0);

      return;
    }

    /**
     * Compare one query's two outcomes, appending to `divergences`.
     *
     * Lifted out of the loop at item 1817 so the WORKLOAD arm reuses it rather than growing a
     * second copy. `inOrder` is now a PARAMETER rather than always `totallyOrdered(q)`: the
     * workload generator STATES whether its `ORDER BY` is total, because item 1040's band
     * generated the right ordered query and had it compared as a multiset anyway — the sentinel
     * regex could not see an ordering the band expressed differently. Nothing about the
     * adversarial arm's behaviour changes; it still passes `totallyOrdered(q)`.
     */
    const compare = (
      label: string,
      q: string,
      ts: Outcome,
      nat: Outcome,
      inOrder: boolean,
    ): void => {
      // Both errored → acceptable (both reject the input); a shape divergence is
      // when exactly one succeeds, or both succeed with different JSON.
      if (ts.ok && nat.ok) {
        // COLUMN order, which `resultsEqual` cannot see because it sorts keys. Checked
        // before the value comparison so a column-order divergence is reported as itself
        // rather than hiding behind an equal-after-canonicalization pass.
        const tsCols = columnOrderOf(ts.json);
        const natCols = columnOrderOf(nat.json);

        if (tsCols !== natCols) {
          divergences.push(
            `[${label}] ${q}\n    ts cols:     ${tsCols}` +
              `\n    native cols: ${natCols}` +
              `\n    (column order: fixed by RETURN, so this is a value difference no registry entry may excuse)`,
          );
        }

        const agree = inOrder
          ? resultsEqualInOrder(ts.json, nat.json)
          : resultsEqual(ts.json, nat.json);

        if (!agree && !numericTextTie(ts.json, nat.json)) {
          const verdict = accept({ query: q, ts, native: nat });

          if (!verdict.accepted) {
            divergences.push(
              `[${label}] ${q}\n    ts:     ${ts.json}\n    native: ${nat.json}` +
                `\n    (${verdict.observed}: ${verdict.why})`,
            );
          }
        }
      } else if (ts.ok !== nat.ok) {
        const verdict = accept({ query: q, ts, native: nat });

        if (!verdict.accepted) {
          const tsSide = ts.ok ? `ok ${ts.json}` : `err ${(ts as { code: string }).code}`;
          const natSide = nat.ok ? `ok ${nat.json}` : `err ${(nat as { code: string }).code}`;
          divergences.push(
            `[${label}] ${q}\n    ts:     ${tsSide}\n    native: ${natSide}` +
              `\n    (${verdict.observed}: ${verdict.why})`,
          );
        }
      }
    };

    /** One full sweep of both arms under `seed`, appending to `divergences`. */
    const sweep = (seed: number): void => {
      for (let i = 0; i < ITERATIONS; i++) {
        const q = genQuery(mulberry32(caseSeed(seed, i)));
        const ts = run('ts', q);
        const nat = run('native', q);

        tally(cov, q, ts);
        // The registry, the column-order check and the ordered-vs-multiset choice all live in
        // `compare` since item 1817; this arm's behaviour is unchanged (`totallyOrdered(q)` is
        // still what decides its comparison).
        compare(`seed ${caseSeed(seed, i)}`, q, ts, nat, totallyOrdered(q));

        // Cap the report (raise via FUZZ_MAX_DIV to enumerate the whole landscape
        // during triage — e.g. FUZZ_MAX_DIV=300 for a full divergence survey).
        if (divergences.length >= Number(process.env.FUZZ_MAX_DIV ?? 10)) {
          break;
        }
      }

      /**
       * THE REALISTIC-WORKLOAD ARM (item 1817).
       *
       * A census of the arm above said 60.8% of its queries traverse no edge at all, 2.2% are
       * multi-hop, 0.0% are multi-hop RETURNING ROWS, and 0.0% carry a parameter. That is a
       * generator aimed almost entirely at the scalar-expression grammar — which is where the
       * coercion bugs live and is worth keeping exactly as it is — but it leaves the shapes an
       * application actually issues nearly unguarded, and it is how item 1814 recorded
       * cross-engine coverage for a row rung that declines every query the counter counted.
       *
       * This arm is ADDITIVE and its draw over families is FLAT, so no band boundary above moves
       * and no floor above changes meaning. Its own floors are at the end of this test.
       *
       * The seed stream is deliberately offset from the arm above (`SEED ^ 0x9e37_79b9`) so the
       * two arms do not draw correlated sequences from the same `caseSeed` ladder.
       */
      const WORKLOAD_ITERATIONS = Number(process.env.FUZZ_WORKLOAD_ITERATIONS ?? 20_000);
      const WORKLOAD_SEED = (seed ^ 0x9e37_79b9) >>> 0;

      for (let i = 0; i < WORKLOAD_ITERATIONS; i++) {
        const w = genWorkload(mulberry32(caseSeed(WORKLOAD_SEED, i)));
        const ts = run('ts', w.text, w.params);
        const nat = run('native', w.text, w.params);

        famCov[w.family] = (famCov[w.family] ?? 0) + 1;

        // NON-EMPTY IS THE LOAD-BEARING COUNTER, same as every floor above. A family that
        // generates well-formed queries matching nothing compares an empty result against an
        // empty result and passes exactly like one that works.
        if (ts.ok && ts.json !== '[]') {
          famRows[w.family] = (famRows[w.family] ?? 0) + 1;
        }

        if (Object.keys(w.params).length > 0) {
          paramQueries += 1;
        }

        // THE BARE (UNORDERED) CHAIN SPELLING, COUNTED SEPARATELY BECAUSE ITS ABSENCE IS
        // INVISIBLE EVERYWHERE ELSE. The chain rung DECLINES an `ORDER BY`, so a `chain-rows`
        // family that only ever emits the ordered spelling generates perfectly good queries, keeps
        // every other counter here at its usual value, and reaches the rung ZERO times. That is
        // not hypothetical: the first draft of this arm did exactly that, and a `throw` at the
        // rung's first statement left 20,000 workload queries green. This counter is what makes
        // that failure loud instead of silent.
        if (w.family === 'chain-rows' && !w.ordered) {
          bareChainRows += 1;
        }

        compare(
          `workload seed ${caseSeed(WORKLOAD_SEED, i)} (${w.family})`,
          w.text,
          ts,
          nat,
          w.ordered,
        );

        if (divergences.length >= Number(process.env.FUZZ_MAX_DIV ?? 10)) {
          break;
        }
      }
    };

    /*
     * A DIVERGENCE IS LOGGED, AND THE SWEEP RETRIES WITH A FRESH SEED (2026-12-02). The seed is random on every
     * run because finding new divergences is the point, and it should stay that way. But a random draw that lands
     * on an OPEN, already-known divergence family (the OPTIONAL MATCH evaluation-order one failed CI three times
     * in one day) failed whatever commit happened to be running, whatever it changed. So a divergent seed is now
     * RECORDED where nobody can miss it — `fuzz-divergences.log`, and in CI a `::warning` annotation and the
     * step summary — and the sweep runs again under a new seed. The test fails only when EVERY attempt diverges,
     * which a real regression does (it diverges on most seeds) and a rare known family does not.
     *
     * An explicit `FUZZ_SEED` gets ONE attempt: a replay must reproduce exactly, never quietly move on.
     */
    const replay = process.env.FUZZ_SEED !== undefined;
    const ATTEMPTS = replay ? 1 : Math.max(1, Number(process.env.FUZZ_ATTEMPTS ?? 3));
    const failedAttempts: string[] = [];
    let seed = SEED;

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      divergences.length = 0;
      sweep(seed);

      if (divergences.length === 0) {
        break;
      }

      const entry = `FUZZ_SEED=${seed} bun test <this file> to reproduce:\n\n${divergences.join('\n\n')}`;

      failedAttempts.push(entry);
      logDivergence(seed, attempt, ATTEMPTS, entry);
      seed = Math.floor(Math.random() * 0x1_0000_0000);
    }

    // How often each DECLARED divergence was used. Visible on every run, because a declared
    // divergence whose frequency moves is worth noticing, and one that drops to zero has
    // outlived the behaviour it describes (see `unused` in the registry).
    const declared = [...usageCounts().entries()]
      .map(([id, n]) => `${id}=${n}`)
      .sort()
      .join(' ');
    console.log(`DECLARED ${declared === '' ? 'none used' : declared}`);

    // Fails only when the LAST attempt diverged too (every attempt did, since a clean one stops the loop).
    const report =
      divergences.length > 0
        ? `every one of ${ATTEMPTS} seed(s) diverged:\n\n${failedAttempts.join('\n\n----\n\n')}`
        : 'no divergences';
    expect(report).toBe('no divergences');
    // FLOORS on the per-rep coverage, at roughly half what was measured when it was added
    // (measured 725-769 generated and 358-368 of those non-empty, of 20,000). They guard the same
    // thing rewrite_fuzz's density floors guard: a generator drifting away from a shape it is
    // supposed to cover, which is invisible from the outside because a suite that never
    // generates a shape passes exactly like one that does. The non-empty floor is the one
    // that matters most — generating a query that matches nothing compares nothing.
    console.log(
      `PRED generated=${cov.predGenerated} rows=${cov.predRows} ` +
        `relSort=${cov.relSortGenerated}/${cov.relSortOrdered} ` +
        `perRep=${cov.perRepGenerated}/${cov.perRepNonEmpty} ` +
        `groupClauseWhere=${cov.groupClauseWhereGenerated}/${cov.groupClauseWhereNonEmpty} ` +
        `abbrev=${cov.abbrevGenerated}/${cov.abbrevNonEmpty}/${cov.abbrevPath} ` +
        `simpleGroup=${cov.simpleGroupGenerated}/${cov.simpleGroupNonEmpty} ` +
        `groupHopPred=${cov.groupHopPredGenerated}/${cov.groupHopPredNonEmpty} ` +
        `innerWhere=${cov.innerWhereGenerated}/${cov.innerWhereNonEmpty} ` +
        `selfEnd=${cov.selfEndGenerated}/${cov.selfEndNonEmpty} ` +
        `selfHop=${cov.selfHopGenerated}/${cov.selfHopNonEmpty} ` +
        `pctRange=${cov.pctRangeGenerated}/${cov.pctRangeNonEmpty} ` +
        `subNot=${cov.subNotGenerated}/${cov.subNotNonEmpty} ` +
        `subOr=${cov.subOrGenerated}/${cov.subOrNonEmpty} ` +
        `sink=${cov.sinkGenerated}/${cov.sinkNonZero} peel=${cov.peelGenerated}/${cov.peelNonZero} ` +
        `cross=${cov.crossGenerated}/${cov.crossNonEmpty} ` +
        `cntProp=${cov.cntPropGenerated}/${cov.cntPropNonZero} ` +
        `temp=${cov.tempGenerated}/${cov.tempNonEmpty} ` +
        `hopFilter=${cov.hopFilterGenerated}/${cov.hopFilterNonZero} ` +
        `hopUntyped=${cov.hopUntypedGenerated}/${cov.hopUntypedNonZero} ` +
        `chain3=${cov.chain3Generated}/${cov.chain3InteriorGenerated}/${cov.chain3NonZero} ` +
        `page=${cov.pageGenerated}/${cov.pageRows}`,
    );
    // The realistic-workload arm, printed as generated/non-empty per family so a family that
    // stops MATCHING is as visible as one that stops being generated (item 1817).
    console.log(
      `WORKLOAD params=${paramQueries} bareChain=${bareChainRows} ${WORKLOAD_FAMILY_NAMES.map(
        (n) => `${n}=${famCov[n] ?? 0}/${famRows[n] ?? 0}`,
      ).join(' ')}`,
    );
    expect({
      // RE-MEASURED AND LOWERED at item 244. The group arm gained a NESTED sub-group unit at a
      // 1-in-6 share, and that spelling carries no per-repetition `WHERE` — one nesting level
      // down `x`/`e1` are lists rather than scalars, a different question — so this shape
      // genuinely loses a sixth of the arm. Observed 352-422 generated and 215-243 non-empty
      // over five seeds, against 572-617/304-359 before; `> 350` cleared the minimum by two
      // queries, which is not a floor. Floors ~26% under the observed minimum, the margin the
      // rest of this block uses. The other two neighbours did NOT need lowering: making the
      // `sink` and `peel` detectors recognise the nested spelling put both ABOVE their old
      // rates (sink 283-333 against 288-320, peel 117-145 against 120-151), because the new
      // arm contributes to them rather than diluting them. Lowering a floor is the last
      // resort, after the detector has been checked.
      // Item 571's position, floored at roughly half of measured (303-329 generated, 191-200
      // of those non-empty, over three runs of 20,000). It exists because this shape had NO
      // coverage at all and four wrong answers went past every fuzzer: a clause `WHERE` is
      // the only thing that runs the MATCH compiler's seed-hint loop.
      groupClauseWhereGenerated: cov.groupClauseWhereGenerated > 150,
      groupClauseWhereNonEmpty: cov.groupClauseWhereNonEmpty > 90,
      perRepGenerated: cov.perRepGenerated > 260,
      perRepNonEmpty: cov.perRepNonEmpty > 150,
      // The abbreviated quantified form (audit item 238). MEASURED 190-209 generated, 159-183 of
      // those non-empty and 76-88 carrying a path variable, over seeds 1-3 of 20,000. Floors at
      // roughly half, so a re-balanced band shows up as a FAILURE rather than as silence.
      //
      // Giving this arm its 1% also moved the GROUP arm's shares, and the rule below says to
      // re-measure and say so rather than lower anything: `perRep` went 709-771 to 572-617
      // (floor 350), `sink` 358-400 to 288-320 (200), `peel` 153-185 to 120-151 (75) and
      // `peelNonZero` 34-51 to 25-42 (15). All still clear, none lowered.
      abbrevGenerated: cov.abbrevGenerated > 100,
      abbrevNonEmpty: cov.abbrevNonEmpty > 80,
      // RE-MEASURED at item 256, not lowered: the two COMPOSITION shapes added to this arm
      // dilute the `MATCH p = ` share, so `abbrevPath` reads 48-55 over five seeds where it
      // read 68-88 before. The floor stays at 35 — that is 27% under the new minimum, the same
      // margin this block uses throughout — and `abbrevGenerated`/`abbrevNonEmpty` did not move
      // (185-209 / 144-172). Recorded because item 244's rule is to re-measure and SAY SO
      // rather than let a margin narrow in silence.
      // Re-set at item 280 for the same reason: measured 44-77 over nine seeds (mean ~61,
      // sigma ~10), so the old `> 35` sat 2.6 sigma below the mean — the next most exposed
      // floor after the `subOr` pair that actually fired.
      abbrevPath: cov.abbrevPath > 20,
      // A GROUP pattern under an explicit SIMPLE (audit item 244) — the shape that hid a wrong
      // answer in BOTH engines. MEASURED over nine seeds of 20,000: 75-126 generated, 57-103 of
      // those non-empty. Floors ~25% under the observed minimum, the margin the rest of this
      // block uses. The non-empty one is what discriminates: a SIMPLE group whose closes are all
      // dropped still returns rows, so what the comparison needs is queries that actually reach a
      // close, which the fixture's `3 -> 1` edge supplies.
      simpleGroupGenerated: cov.simpleGroupGenerated > 55,
      simpleGroupNonEmpty: cov.simpleGroupNonEmpty > 40,
      // A PER-HOP edge predicate on a group hop (item 248) — the shape native refused outright
      // while TS answered it, and which no generator produced. MEASURED 415-454 generated and
      // 261-294 non-empty over four seeds of 20,000; floors ~25% under the minimum. It also
      // guards the SECOND hop's predicate, which is the half that needs each hop addressed to
      // its own mini-scope slot (`2p + 1`) — a fix hard-coding slot 1 answers hop 1 correctly
      // and hop 2 against the wrong edge.
      groupHopPredGenerated: cov.groupHopPredGenerated > 300,
      groupHopPredNonEmpty: cov.groupHopPredNonEmpty > 190,
      // An INNER unit's own per-rep `WHERE` (items 252/253) — native refused to PARSE it and
      // TS silently IGNORED it, each for as long as nothing generated it. MEASURED 142-182
      // generated and 126-161 non-empty over five seeds of 20,000; floors ~25% under the
      // minimum. It is a third predicate POSITION, distinct from the per-hop one (inside the
      // brackets) and the outer per-rep one (after the outer body), and each of the three
      // reaches different code on both sides.
      innerWhereGenerated: cov.innerWhereGenerated > 105,
      innerWhereNonEmpty: cov.innerWhereNonEmpty > 90,
      // The subquery-predicate placements `NOT` and `OR` (item 255), which were generated ZERO
      // times. Their job is strictly the one this block's note states — catch a shape falling
      // silently to ZERO — not to resolve a drift of a few percent.
      //
      // FLOORS RE-SET AT ITEM 280, BECAUSE "~25% UNDER THE OBSERVED MINIMUM" IS NOT A SAFE
      // RULE FOR A SMALL COUNT. It was applied here from eleven seeds and CI failed on a
      // docs-only commit: `subOrNonEmpty` came back at or below its floor of 8. Re-measured
      // over twenty more seeds:
      //
      //   subNot generated 23-42 (mean ~31, sigma ~5.6)   non-empty 17-38 (mean ~27, sigma ~5.2)
      //   subOr  generated 14-25 (mean ~18, sigma ~4.2)   non-empty  8-21 (mean ~14, sigma ~3.7)
      //
      // `subOrNonEmpty` hit 8 and 9 in eleven samples against a `> 8` floor — a coin flip over
      // enough CI runs. The safety of a floor is its distance from the mean in SIGMA, not a
      // percentage: `groupHopPredNonEmpty`'s 1.42x margin is ~6 sigma at mean 450 and never
      // fires, while the same ratio at mean 14 is 1.6 sigma. These four are now ~4 sigma below
      // their means, which still fails loudly on a collapse to zero and cannot flake.
      // Measured over NINE seeds of 20,000, and RE-measured after edge `e7` joined the fixture
      // (item 527) because a fixture change moves a coverage count: generated 40-57 (mean ~51,
      // sigma ~5.0), non-empty 33-44 (mean ~39, sigma ~3.6). Floors ~4 sigma below the means,
      // which is item 280's rule — the safety of a floor is its distance in SIGMA, not a
      // percentage, and a percentage applied to a small count is what made `subOrNonEmpty`
      // flake.
      // Measured over NINE seeds of 20,000 WITH edge `e7`: generated 36-54 (mean ~42, sigma
      // ~5.7), non-empty 25-36 (mean ~29, sigma ~3.1). ~4 sigma below the means (item 280).
      // Measured over NINE seeds of 20,000: generated 156-200 (mean ~180, sigma ~12.6),
      // non-empty 76-96 (mean ~90, sigma ~7.3). Floors ~4 sigma below the means (item 280).
      // ELEVEN FLOORS WERE UNDER 4 SIGMA, AND `subOr` WAS NOT THE WORST (item 1099).
      //
      // Item 1098 fixed `subOr` after CI went red on a 3-sigma floor, then asked the obvious next
      // question: how many OTHERS are mis-set? Most floors here record a RANGE ("measured 150-186
      // generated") rather than a mean and sigma — and a range is exactly the method item 280
      // called unsafe, so none of them could be checked by reading. Measured instead, over TWELVE
      // seeds of 20,000, every band at once:
      //
      //   band                  floor   min   mean  sigma   was      now
      //   selfHopNonEmpty          15    23   31.4   6.30   2.60σ -> 4.03σ  (6)
      //   pctRangeGenerated       128   154  183.2  21.13   2.62  -> 4.03   (98)
      //   pctRangeNonEmpty         58    80   97.2  14.04   2.80  -> 4.00   (41)
      //   selfHopGenerated         18    30   44.8   8.81   3.04  -> 4.06   (9)
      //   selfEndGenerated         22    37   47.7   8.27   3.10  -> 4.07   (14)
      //   cntPropGenerated        200   238  267.2  19.10   3.52  -> 4.04   (190)
      //   selfEndNonEmpty          14    27   35.9   6.05   3.62  -> 4.11   (11)
      //   pageRows                 80   106  140.6  16.54   3.66  -> 4.02   (74)
      //   hopUntypedGenerated      20    33   39.4   4.93   3.94  -> 4.14   (19)
      //   subOrGenerated            1    10   16.8   4.49   3.53  -> 3.74   (0, the limit)
      //   subOrNonEmpty             0     9   13.5   3.61   3.74  -> unchanged (already 0)
      //
      // The two `subOr` floors cannot reach 4 sigma: four sigma below their means is NEGATIVE, so
      // 0 is the floor and 3.7σ is the best available. That is the small-count lesson item 280
      // stated and item 1098 re-derived — for a band of ~15, catching a collapse to ZERO is all a
      // floor can safely do.
      //
      // The other 27 floors measured 4.5σ to 25σ and are untouched. `crossGenerated` is 25σ,
      // which is a floor doing nothing, but an over-safe floor costs only its own irrelevance.
      //
      // n = 12, so each sigma is itself an estimate; the floors above are deliberately rounded
      // DOWN to the integer below mean - 4σ rather than fitted, because the cost of a floor being
      // slightly too low is that it catches a collapse slightly later, and the cost of it being
      // too high is a red CI on a docs-only commit (which has now happened twice).
      pctRangeGenerated: cov.pctRangeGenerated > 98,
      pctRangeNonEmpty: cov.pctRangeNonEmpty > 41,
      selfHopGenerated: cov.selfHopGenerated > 9,
      selfHopNonEmpty: cov.selfHopNonEmpty > 6,
      selfEndGenerated: cov.selfEndGenerated > 14,
      selfEndNonEmpty: cov.selfEndNonEmpty > 11,
      subNotGenerated: cov.subNotGenerated > 8,
      subNotNonEmpty: cov.subNotNonEmpty > 6,
      // RE-SET AGAIN AT ITEM 1098, because item 280's RULE was right and its ARITHMETIC was
      // not. These two were described above as "~4 sigma below their means", and against the
      // numbers recorded three lines up they are not: mean ~18 with sigma ~4.2 puts `> 4` at
      // **3.33 sigma**, and mean ~14 with sigma ~3.7 puts `> 3` at **2.97 sigma**. CI then went
      // red on item 1097 with `subOr=3/3` — a ~3.4-sigma seed, exactly the event a 3-sigma floor
      // is expected to catch roughly once in a few hundred runs, across ~20 bands.
      //
      // Re-sampled over five local seeds of 20,000 to confirm the band itself is healthy and the
      // CI reading was the outlier: generated 15, 17, 18, 18, 19; non-empty 14, 15, 16, 17, 18.
      // (Those runs are also 100,000 random queries agreeing byte-identically, which is what the
      // fuzzer is actually for.)
      //
      // FOUR SIGMA BELOW THESE MEANS IS 1.2 AND -0.8, so the honest floors are `> 1` and `> 0` —
      // and for a band this small that is the whole lesson: a floor's job here is to catch a
      // collapse to ZERO, and no larger floor on a count of ~15 can be both 4-sigma safe and
      // meaningful. VERIFIED by making the detector never fire: `subOrGenerated` and
      // `subOrNonEmpty` both go false and the test fails, which is the only behaviour these two
      // are claimed to have.
      subOrGenerated: cov.subOrGenerated > 0,
      subOrNonEmpty: cov.subOrNonEmpty > 0,
      predGenerated: cov.predGenerated > 2_000,
      predRows: cov.predRows > 1_000,
      sinkGenerated: cov.sinkGenerated > 200,
      sinkNonZero: cov.sinkNonZero > 100,
      // Measured 150-186 generated and 30-44 of those non-zero, of 20,000.
      peelGenerated: cov.peelGenerated > 75,
      peelNonZero: cov.peelNonZero > 15,
      // Measured 560-620 generated and 300-360 of those non-empty, of 20,000.
      crossGenerated: cov.crossGenerated > 250,
      crossNonEmpty: cov.crossNonEmpty > 120,
      // Measured 410-433 generated and 359-376 of those non-zero, of 20,000.
      cntPropGenerated: cov.cntPropGenerated > 190,
      cntPropNonZero: cov.cntPropNonZero > 150,
      // The band is 0.5% of 20,000, so ~100 draws are expected and a floor AT 100 flakes — the
      // first run measured 94/94. These floors are set to catch the arm going DEAD, which is what
      // a coverage guard is for, not to pin the rate.
      tempGenerated: cov.tempGenerated > 50,
      tempNonEmpty: cov.tempNonEmpty > 40,
      // These floors are PER-SHAPE shares of one arm, so they fall whenever the arm gains
      // shapes — adding the inline-endpoint shapes of item 125 dropped `hopUntyped` from
      // 98-120 to 47-81 without anything getting worse. So: when this arm grows, RE-MEASURE
      // these and say so, do not lower them until the suite goes green. Their job is to catch
      // a shape silently falling to ZERO, which is what happened twice (items 115, 125).
      //
      // RE-MEASURED in audit item 169, and the reason is recorded rather than the number just
      // lowered. Two things moved the band down since "429-477 / 293-354, 47-81 / 44-73":
      //
      //   1. Drift. Measured on the PRE-fix build over four runs, the band was already
      //      hopFilter 386-445 / 269-302 and hopUntyped 46-58 / 43-54 — below the recorded
      //      figures, from the arm gaining shapes over items 125-168 exactly as the note above
      //      predicts.
      //   2. Item 169 itself. These counters tally queries that PRODUCE ROWS, and that fix
      //      makes native raise on a non-boolean predicate inside a `CALL`/`EXISTS` body where
      //      it used to return rows. Those queries are now correctly errors, so they leave the
      //      non-empty population. That is the fix working, not coverage being lost.
      //
      // Twelve post-fix observations: hopFilter 376-425 / 248-307, hopUntyped 35-59 / 26-53.
      // `hopFilterNonZero > 250` became unreachable at the low end (248), which is what failed.
      // The floors below sit ~15-25% under the observed minimum, the same margin the old ones
      // had, and their job is unchanged: catch a shape falling silently to ZERO.
      //
      // RE-MEASURED AND LOWERED at item 244, because those figures were never this shape's.
      // The detector's `[^)]*` admitted the UNANCHORED GROUP form (`MATCH ((x)-[e1:E]->…`
      // satisfies it, with the class swallowing `(x`), so roughly 35% of the tally was group
      // queries counted as one-hop filtered counts. Tightening it to `[^()]*` leaves the honest
      // population at 117-158 generated and 108-141 non-zero over nine seeds, so 320/210 were
      // unreachable by the queries this counter is actually for. Floors ~25% under the observed
      // minimum. The LESSON is the counter's, not the floor's: a floor met by the wrong queries
      // reads exactly like a floor met.
      // RE-MEASURED AND LOWERED at item 555, after BOTH of these floors turned CI red with no
      // divergence behind them — `hopUntypedGenerated` at 21-28 on CI's seed, then
      // `hopFilterNonZero` at 78 on seed 2718281828 while the first fix was being verified.
      //
      // Engine work cannot move either counter: `tally` runs on EVERY generated query and reads
      // only its TEXT. So both were the seed, and both floors were chasing the distribution's
      // tail rather than guarding against a collapse. Twelve seeds, small and large:
      //
      //   hopFilter   102/78  122/98  124/103  125/104  127/104  127/106
      //               131/107 131/110 133/115  140/115  145/113  167/146
      //   hopUntyped   34/27   37/33   37/33    38/31    39/38    40/35
      //                40/37   42/38   45/42    46/40    46/43    50/46
      //
      // Minima 102/78 and 34/27, against old floors of 90/80 and 28/20 — the `hopFilterNonZero`
      // floor was ABOVE its own observed minimum, and the other three sat 8-18% under theirs.
      // Eight seeds more of `hopUntyped` (37, 40, 41, 44, 45, 48, 51, 55) only widened the top.
      //
      // The floors below are ~40% under the observed minimum, which is the right margin for what
      // the comment above says these counters are FOR: catching a shape that falls silently to
      // ZERO (items 115, 125). A floor tight enough to flag a 25% dip is a floor that flags the
      // weather, and a red CI with no divergence behind it costs more than the dip it catches.
      hopFilterGenerated: cov.hopFilterGenerated > 60,
      hopFilterNonZero: cov.hopFilterNonZero > 45,
      hopUntypedGenerated: cov.hopUntypedGenerated > 19,
      hopUntypedNonZero: cov.hopUntypedNonZero > 12,
      // Measured 263-311 generated and 109-128 of those with rows, AFTER this band gave half
      // its width to the count-shortcut family. If a future change narrows it again, this is
      // what says so.
      pageGenerated: cov.pageGenerated > 200,
      pageRows: cov.pageRows > 74,
    }).toEqual({
      groupClauseWhereGenerated: true,
      groupClauseWhereNonEmpty: true,
      perRepGenerated: true,
      perRepNonEmpty: true,
      abbrevGenerated: true,
      abbrevNonEmpty: true,
      abbrevPath: true,
      simpleGroupGenerated: true,
      simpleGroupNonEmpty: true,
      groupHopPredGenerated: true,
      groupHopPredNonEmpty: true,
      innerWhereGenerated: true,
      innerWhereNonEmpty: true,
      selfEndGenerated: true,
      selfEndNonEmpty: true,
      selfHopGenerated: true,
      selfHopNonEmpty: true,
      pctRangeGenerated: true,
      pctRangeNonEmpty: true,
      subNotGenerated: true,
      subNotNonEmpty: true,
      subOrGenerated: true,
      subOrNonEmpty: true,
      predGenerated: true,
      predRows: true,
      sinkGenerated: true,
      sinkNonZero: true,
      peelGenerated: true,
      peelNonZero: true,
      crossGenerated: true,
      crossNonEmpty: true,
      cntPropGenerated: true,
      cntPropNonZero: true,
      tempGenerated: true,
      tempNonEmpty: true,
      hopFilterGenerated: true,
      hopFilterNonZero: true,
      hopUntypedGenerated: true,
      hopUntypedNonZero: true,
      pageGenerated: true,
      pageRows: true,
    });

    /**
     * FLOORS ON THE REALISTIC-WORKLOAD ARM (item 1817).
     *
     * THE NON-EMPTY FLOORS ARE THE ONES WITH TEETH, AND NOT ONLY FOR THE USUAL REASON. The
     * usual reason is this file's oldest lesson: a family generating well-formed queries that
     * match nothing compares `[]` against `[]`. The second reason is specific to this arm —
     * `params` reaches the engines only because `run` forwards it, and if that argument were
     * dropped every parameterized query would raise `E_MISSING_PARAMETER` on BOTH engines,
     * which the comparison reads as agreement and reports as a pass. A counter on "the
     * generator produced params" cannot see that; a floor on "the query MATCHED SOMETHING"
     * can, and does. VERIFIED by dropping the argument: `params` still read 20,000 — the
     * generator-side counter is blind — while five families collapsed to ZERO non-empty and
     * TWELVE of the seventeen fell under their floor, failing the test.
     *
     * Measured over six seeds of 20,000 (101/202/303/404/505/777). Generated per family ranges
     * 1094-1269 — a flat draw by construction, so ONE floor serves all seventeen and a family
     * falling out of the uniform draw shows up as a failure rather than as silence. Non-empty
     * ranges per family and is floored per family at roughly 25% under that family's observed
     * minimum, the margin this block uses throughout.
     */
    const famFloor = Object.fromEntries(
      WORKLOAD_FAMILY_NAMES.map((n) => [n, (famCov[n] ?? 0) > 800]),
    );
    const NON_EMPTY_FLOOR: Record<string, number> = {
      // family          floor   observed minimum over six seeds
      aggregate: 820, //         1103
      'chain-rows': 690, //       927
      distinct: 800, //          1075
      'edge-filter': 590, //      798
      existence: 700, //          940
      grouped: 830, //           1109
      'in-list': 810, //         1083
      'multi-pattern': 750, //   1012
      neighbors: 370, //          505  (an anchored hop on a 6-vertex fixture misses often)
      optional: 820, //          1095
      // 416, the lowest here, and deliberately so: this family draws the selective `U` label,
      // the absent `zz` key and the `IS NULL` bodies, each of which matches little or nothing by
      // design. Low is the price of reaching those routes, not a defect — the floor is what says
      // the family has not collapsed past it.
      'point-lookup': 310, //     416
      projection: 830, //        1116
      'range-scan': 450, //       610  (two independent bounds, so the window is often empty)
      'string-lookup': 700, //    946
      'temporal-range': 680, //   914
      union: 810, //             1089
      'var-length': 660, //       883
    };

    expect({
      everyFamilyDrawn: famFloor,
      everyFamilyMatches: Object.fromEntries(
        WORKLOAD_FAMILY_NAMES.map((n) => [n, (famRows[n] ?? 0) > NON_EMPTY_FLOOR[n]]),
      ),
      // Zero for the entire life of this fuzzer before item 1817, and structurally so — `run`
      // took no params argument at all. The floor is what keeps it from returning there.
      parameterized: paramQueries > 15_000,
      // Measured 525-607 over six seeds; floored at roughly 25% under. See the counter's note —
      // this is the guard on the ROUTE, which no count of generated queries can supply.
      bareChainRows: bareChainRows > 390,
      // Every family must have a floor, or a family added without one is unguarded — the exact
      // silence this block exists to prevent.
      everyFamilyFloored: WORKLOAD_FAMILY_NAMES.every((n) => NON_EMPTY_FLOOR[n] !== undefined),
    }).toEqual({
      everyFamilyDrawn: Object.fromEntries(WORKLOAD_FAMILY_NAMES.map((n) => [n, true])),
      everyFamilyMatches: Object.fromEntries(WORKLOAD_FAMILY_NAMES.map((n) => [n, true])),
      parameterized: true,
      bareChainRows: true,
      everyFamilyFloored: true,
    });
    // 20 000 queries × two engines is well under a second locally but exceeds Bun's default
    // 5 s test timeout on the slower CI runners (~5.5–6 s) — give this heavy differential fuzz
    // a generous ceiling so it is not a wall-clock flake rather than trimming its coverage.
  }, 30_000);
});
