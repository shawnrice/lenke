// `AND` short-circuits on FALSE in BOTH engines, and the one case where they still differ is
// the declared one. `packages/gql/src/test/language/and-short-circuit.test.ts` pins the contract; this file
// is what says the contract is SHARED, which is the part a single-engine test cannot establish.
//
// Worth having as its own file rather than leaving it to the differential fuzzer: the fuzzer
// generates a raising operand beside a settling one only occasionally, and the distinction that
// matters here — FALSE settles, UNKNOWN does not — needs a fixture built with both an absent
// key and a stored null, which the fuzzer's fixture has but its generator rarely pairs with a
// faulting sibling. Each case below is one the engines got different answers for at some point
// during the change.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  // `s` is a STRING, so coercing it to a truth value is a data exception — and it is
  // DYNAMICALLY typed, so neither engine's static boolean-context check can catch it.
  // `m` is a RECORD, and it is here so the dotted cases below read a real value rather than an
  // absent key. Without it `n.m.k = 99` would drop every row because `m` is MISSING — the
  // assertion would hold for a reason that has nothing to do with bucket order, which is the
  // vacuous-pass trap item 1162 was billed for. `deep` gives the two-level `pathOf` walk
  // something to walk.
  '{"type":"node","id":"1","labels":["P"],"properties":{"n":1,"s":"a","m":{"k":1,"deep":{"z":9}}}}',
  '{"type":"node","id":"2","labels":["P"],"properties":{"n":2,"s":"b","m":{"k":2,"deep":{"z":8}}}}',
  '{"type":"node","id":"3","labels":["P"],"properties":{"n":3,"s":"c","m":{"k":3,"deep":{"z":7}}}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"1","to":"2","properties":{"w":2}}',
].join('\n');

const suite = nativeReady ? describe : describe.skip;

suite('AND short-circuit: the TS and native engines agree', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  const codeOf = (e: unknown): string => (e as { code?: string } | undefined)?.code ?? 'NO_CODE';

  // Row order without `ORDER BY` is unspecified, so the comparison is a multiset — sorting the
  // rendered rows rather than asserting a sequence (see `order-is-unspecified`).
  const outcome = (engine: 'ts' | 'native', q: string): string => {
    try {
      const r = (engine === 'ts' ? tsQuery(tsGraph, q) : nativeGraph.query(q)) as unknown[];

      // Joined, not `JSON.stringify`d as an array — wrapping the already-rendered rows escapes
      // every quote again and makes a `toContain('"x":1')` assertion silently unsatisfiable.
      return `ok [${[...r]
        .map((x) => JSON.stringify(x))
        .sort()
        .join('|')}]`;
    } catch (e) {
      return `ERR ${codeOf(e)}`;
    }
  };

  const agree = (q: string): string => {
    const ts = outcome('ts', q);
    const nat = outcome('native', q);

    expect(`${q}\n  ${ts}`).toBe(`${q}\n  ${nat}`);

    return ts;
  };

  test('a FALSE conjunct settles the row and the throwing sibling is skipped', () => {
    expect(agree('MATCH (n:P) WHERE n.n = 99 AND n.s RETURN n.n AS x')).toStartWith('ok');
    expect(agree('MATCH (n:P) WHERE n.n = 99 AND n.s + 1 > 0 RETURN n.n AS x')).toStartWith('ok');
    expect(agree('RETURN (false AND (1.0 / 0.0)) AS r')).toContain('false');
    expect(agree('RETURN (true AND false AND (1.0 / 0.0)) AS r')).toContain('false');
    expect(agree("RETURN (false AND trim(3) = 'x') AS r")).toContain('false');
  });

  test('CONTROL an ESSENTIAL raising conjunct still raises in both', () => {
    // Without these the suite would pass for two engines that had both stopped evaluating
    // the tail of every chain.
    expect(agree('MATCH (n:P) WHERE n.n > 0 AND n.s RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
    expect(agree('MATCH (n:P) WHERE n.n = 1 AND n.s RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
  });

  test('WRITTEN ORDER: a raising conjunct placed first is reached in both', () => {
    // Neither engine reorders here, and that symmetry is the reason the TS side does not
    // partition its conjuncts by cost: native reorders only where its optimizer can seed a
    // conjunct out of the chain, and in a projection it does not reorder at all.
    expect(agree('RETURN ((1.0 / 0.0) AND false) AS r')).toBe('ERR E_INVALID_VALUE');
    expect(agree('RETURN (0 AND (1 IS NULL)) AS r')).toBe('ERR E_INVALID_VALUE');
    expect(agree('RETURN (null AND (1.0 / 0.0)) AS r')).toBe('ERR E_INVALID_VALUE');
  });

  test('OR and XOR are eager in both', () => {
    expect(agree('RETURN (true OR (1.0 / 0.0)) AS r')).toBe('ERR E_INVALID_VALUE');
    expect(agree('RETURN (false XOR (1.0 / 0.0)) AS r')).toBe('ERR E_INVALID_VALUE');
    expect(agree('MATCH (n:P) WHERE n.n > 0 OR n.s RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
    // The shape the engine's own `narrowing_is_transparent` doc comment cites, caught by the
    // differential fuzzer: the left operand is TRUE on every row, so narrowing the right to a
    // zero-row batch would skip the coercion and answer where TS raises.
    expect(agree("RETURN ((NOT (3 IS UNKNOWN)) OR 'nan') AS r")).toBe('ERR E_INVALID_VALUE');
  });

  test('three-valued answers are unchanged by the short-circuit', () => {
    expect(agree('RETURN (null AND false) AS r')).toContain('false');
    expect(agree('RETURN (null AND true) AS r')).toContain('null');
    expect(agree('RETURN (true OR null) AS r')).toContain('true');
    expect(agree('RETURN (false OR null) AS r')).toContain('null');
  });

  test('NOT around a short-circuited AND negates FALSE in both', () => {
    // This is the shape that FORCED the engines to be reconciled rather than the difference
    // declared: TS returned three rows while native raised, and an error against a NON-EMPTY
    // result is something `divergence-registry.ts` explicitly may not excuse.
    // All three rows, not merely "no error": `NOT false` is TRUE, so nothing is filtered out.
    expect(agree('MATCH (n:P) WHERE NOT (n.n = 99 AND n.s) RETURN n.n AS x')).toBe(
      'ok [{"x":1}|{"x":2}|{"x":3}]',
    );
  });

  test('an aggregate VALUE subquery is rejected statically by both', () => {
    // The gap the short-circuit exposed. Native rejected this at PLAN time while TS reached
    // the operand per row — the same code by two routes, which read as agreement until a FALSE
    // conjunct stopped the row being evaluated. A static reject is order-independent, so it is
    // the route that survives short-circuiting; TS's `definitelyNonBool` gained the arm.
    expect(
      agree(
        'MATCH (n:P) WHERE n.n = 99 AND VALUE { MATCH (n)-[:E]->(b) RETURN count(*) } RETURN n.n AS x',
      ),
    ).toBe('ERR E_INVALID_VALUE');
    // On an EMPTY match too, which is what makes it static: no `Q` exists, so no row could
    // have reached the operand.
    expect(
      agree('MATCH (n:Q) WHERE VALUE { MATCH (n)-[:E]->(b) RETURN count(*) } RETURN n.n AS x'),
    ).toBe('ERR E_INVALID_VALUE');
  });

  test('a non-aggregate VALUE subquery stays dynamic and is skipped by both', () => {
    expect(
      agree(
        'MATCH (n:P) WHERE n.n = 99 AND VALUE { MATCH (n)-[:E]->(b) RETURN b.n } RETURN n.n AS x',
      ),
    ).toStartWith('ok');
    // CONTROL: reached when the sibling admits rows, and a number in a truth position faults.
    expect(
      agree('MATCH (n:P) WHERE n.n > 0 AND VALUE { MATCH (n)-[:E]->(b) RETURN 7 } RETURN n.n AS x'),
    ).toBe('ERR E_INVALID_VALUE');
    // And a boolean-returning one must not be rejected: it gates, and vertex 1's only
    // out-edge lands on `n = 2`.
    expect(
      agree('MATCH (n:P) WHERE VALUE { MATCH (n)-[:E]->(b) RETURN b.n > 1 } RETURN n.n AS x'),
    ).toContain('"x":1');
  });

  test('WAS THE DECLARED RESIDUAL: an UNKNOWN settling conjunct now agrees', () => {
    // This test asserted a DIFFERENCE until 2026-10-09 — `ERR E_INVALID_VALUE` against
    // `ok []` — and its comment said that if it ever started agreeing it should move up into
    // the agreeing set rather than be deleted, because it was the last of the
    // `boolean-context-dynamic-operand-under-seek` entry's traffic and the entry goes when it
    // does. Both halves of that happened: the entry is gone from `divergence-registry.ts`.
    //
    // `n.zz = 'a'` is UNKNOWN on every row (the key is absent). Native always answered []
    // because a FILTER keeps only TRUE rows and its conjunct split drops the UNKNOWN row
    // before the sibling is reached; TS now reads a filter the same way (`filterPredicate`,
    // testing `!== true`) instead of applying Kleene `AND`'s weaker FALSE-only settling.
    expect(agree("MATCH (n:P) WHERE n.zz = 'a' AND n.s RETURN n.n AS x")).toBe('ok []');
  });

  test('A DOTTED conjunct is non-raising in BOTH engines (item 1168)', () => {
    // CI's differential fuzzer found this at `FUZZ_SEED=1433311152`:
    //
    //     WHERE ((CAST(n.nan AS BOOLEAN) IS UNKNOWN) AND (n.m.k = 3))
    //       ts:     err E_INVALID_VALUE        native: ok [{"x":5}]
    //
    // The CAST conjunct is correctly RAISING in both (`CAST(<NaN> AS BOOLEAN)` raises in both —
    // 28 value/target pairs checked, zero divergences). The divergence was the SIBLING: the
    // engine's `can_raise` lists `Arith | Call | Cast` and recurses through
    // `And`/`Or`/`Not`/`Compare`/`In`, so `Expr::Field` falls into its `_ => false` and the
    // engine may hoist `n.m.k = 3` ahead of the cast, filtering the NaN-bearing rows out before
    // it ever runs. This engine's `valueCannotRaise` had no `field` arm, so it could not, and it
    // reached the fault.
    //
    // The ordering key has to be the SAME key on both sides — the lesson the `compare` and
    // `isTruth` arms were each billed for — so the arm matches the engine exactly:
    // unconditionally non-raising, WITHOUT recursing into the base.
    expect(
      agree(
        'MATCH (n:P) WHERE ((CAST(n.zz AS BOOLEAN) IS UNKNOWN) AND (n.m.k = 3)) RETURN n.n AS x',
      ),
    ).toStartWith('ok');
    // A field access cannot raise ON ITS OWN TERMS either, which is what makes the arm sound here
    // and not merely shared: a record, a NUMBER, a STRING, an absent key and three levels deep
    // all answer null in both engines.
    expect(agree('MATCH (n:P) RETURN n.n.k AS c ORDER BY c')).toStartWith('ok');
    expect(agree('MATCH (n:P) RETURN n.s.k AS c ORDER BY c')).toStartWith('ok');
    expect(agree('MATCH (n:P) RETURN n.zz.k.j AS c ORDER BY c')).toStartWith('ok');
  });

  test('a DOTTED conjunct settles the row BEFORE a coercing sibling raises (item 1169)', () => {
    // A predicate attached to a MATCH never reaches `filterPredicate`: `compilePredicate` lifts
    // each conjunct into a typed bucket and `residual` is always undefined, so the lifted lists
    // are the only carriers and the order ACROSS buckets decides which conjunct runs first. The
    // buckets are ordered NON-RAISING FIRST — `eqProps`/`cmpProps` read and compare, while
    // `truthProps`/`notTruthProps` COERCE and raise on a non-boolean — and item 900 appended
    // `pathProps` after the raising pair, so `n.s` coerced a string before the dotted conjunct
    // could drop the row. The engine hoists it (its `can_raise` calls a `Compare` over a `Field`
    // non-raising) and never faulted.
    //
    // Both orders, the FILTER spelling, two levels deep, the NEGATED truth bucket, and an
    // ordering operator — `pathProps` carries any comparison, not just `=`.
    for (const q of [
      'MATCH (n:P) WHERE n.m.k = 99 AND n.s RETURN n.n AS x',
      'MATCH (n:P) WHERE n.s AND n.m.k = 99 RETURN n.n AS x',
      'MATCH (n:P) FILTER n.m.k = 99 AND n.s RETURN n.n AS x',
      'MATCH (n:P) WHERE n.m.deep.z = 99 AND n.s RETURN n.n AS x',
      'MATCH (n:P) WHERE n.m.k = 99 AND NOT n.s RETURN n.n AS x',
      'MATCH (n:P) WHERE n.m.k > 1000 AND n.s RETURN n.n AS x',
    ]) {
      expect(agree(q)).toBe('ok []');
    }

    // CONTROLS the reorder must NOT reach: when the dotted conjunct MATCHES, the coercing sibling
    // is essential and BOTH engines must still raise. Without these, moving a bucket that
    // SUPPRESSED every raise would pass.
    expect(agree('MATCH (n:P) WHERE n.m.k = 1 AND n.s RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
  });

  test('WAS THE OTHER RESIDUAL: the REVERSED spelling now agrees', () => {
    // `WHERE <raising> AND <seekable>`, the error-against-a-NON-EMPTY-result shape the
    // registry was not permitted to declare and the differential fuzzer does not generate.
    // Native never raised — its seek hoists the seekable conjunct and never visits the
    // faulting row. TS now puts the conjunct that cannot raise first, for the same reason it
    // may: in a filter, conjunct order is unobservable.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n = 99 RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) FILTER n.s AND n.n = 99 RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WITH n WHERE n.s AND n.n = 99 RETURN n.n AS x')).toBe('ok []');
    // A bare literal conjunct takes a different route in the engine (`try_filter_keep`
    // declines it, so it reaches the general path), which is why it is listed separately.
    expect(agree('MATCH (n:P) WHERE n.s AND false RETURN n.n AS x')).toBe('ok []');
    // CONTROL: the seekable conjunct MATCHES, so the raising one is essential either way.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n = 1 RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
  });

  test('THE LIFTED FAMILIES SHARE IT TOO, and two of them did NOT (item 1286)', () => {
    // The cases above exercise the GENERIC route's ordering key. These exercise the LIFTED one:
    // `satisfies` applies `eqProps`, `cmpProps`, `memberProps`, `nullProps` and friends by reading
    // the property straight off the element, in a fixed block order, and that order is an ordering
    // key of its own. It has to agree with the engine's for the same reason.
    //
    // It did not. Items 1269 (`memberProps`) and 1270 (`nullProps`) each placed their family LAST
    // among the lifted blocks, on an explicit argument: "running the non-raising family first would
    // let a FALSE membership return before a sibling conjunct that the generic path would have
    // raised on, changing WHICH queries error. Running it last cannot: every family that can raise
    // has already run." The last sentence is false — the generic route does not raise when a
    // sibling SETTLES the row — so running them last exposed a raise the engine does not produce.
    // Both were a live TS-vs-native divergence from the day they shipped until item 1286 moved
    // them into the hoisted group.
    //
    // THE SAFE CONJUNCT IS WRITTEN SECOND, for the reason the test above gives: written first, the
    // FALSE short-circuit settles the row in written order and the ordering key is never consulted.
    expect(agree('MATCH (n:P) WHERE n.s AND n.z IS NOT NULL RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IN [99] RETURN n.n AS x')).toBe('ok []');
    // `NOT IN` joined the lifted families at item 1288, and it belongs in the SAME hoisted group:
    // `not3` of a membership cannot raise, and the engine hoists it. The tail is FALSE for every
    // row here, which is what makes the line informative rather than vacuous.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n NOT IN [1, 2, 3] RETURN n.n AS x')).toBe('ok []');
    // `IS LABELED` joined the lifted families at item 1289 and is in the same hoisted group: it is
    // total (`isElement(el) ? labelsMatch(...) : false`) and the engine hoists it. `Q` is not one of
    // this fixture's labels, so the tail is FALSE for every row — which is what makes it
    // informative; the `P` spelling below is TRUE and settles nothing, so it must still raise.
    expect(agree('MATCH (n:P) WHERE n.s AND n IS LABELED Q RETURN n.n AS x')).toBe('ok []');
    // The DOTTED negated compare joined `pathProps` at item 1290, which is already in this group
    // (item 1169 moved it here). `NOT (n.m.k <> 99)` folds to `= 99`, FALSE for every row, so it
    // settles — and the engine agrees, which is what this line pins.
    expect(agree('MATCH (n:P) WHERE n.s AND NOT (n.m.k <> 99) RETURN n.n AS x')).toBe('ok []');
    // CONTROL: the un-negated spelling of the same question, already lifted since item 900.
    expect(agree('MATCH (n:P) WHERE n.s AND n.m.k = 99 RETURN n.n AS x')).toBe('ok []');
    // CONTROL: TRUE for every row, so it settles nothing and the raising sibling stays essential.
    expect(agree('MATCH (n:P) WHERE n.s AND NOT (n.m.k = 99) RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n IS LABELED P RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    // CONTROL: a tail that is TRUE settles nothing, so the raising sibling stays essential.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n NOT IN [99] RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );

    // `IS TRUE`/`IS FALSE` are the OPPOSITE case and the reason the lifted family is split. They
    // cannot raise either, so the argument above would hoist them — but the engine does NOT, and
    // byte-identity is the contract, so the TS block for them runs after `truthProps`. Both tails
    // are FALSE for every row, which is what makes these informative rather than vacuous.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS TRUE RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS FALSE RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );

    // While `IS UNKNOWN` IS hoisted — which is why item 1286 folds it into `nullProps` instead of
    // keeping it with its own kind. One AST node, two destinations, decided by this measurement.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS UNKNOWN RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND n.z IS NOT UNKNOWN RETURN n.n AS x')).toBe('ok []');

    // CONTROLS: tails that are TRUE settle nothing in a filter, so the raising sibling stays
    // essential and BOTH engines raise. These are not failures of the arm, they bound it.
    expect(agree('MATCH (n:P) WHERE n.s AND n.z IS NULL RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS NOT UNKNOWN RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
  });

  test('THE ORDERING KEY IS SHARED: each of these was a divergence until it was', () => {
    // A filter reorders its conjuncts in BOTH engines, so the two must agree on WHICH conjuncts
    // cannot raise. They did not, three times, and each mismatch was found by the differential
    // fuzzer on random seeds — so each is pinned here deterministically. A narrower key in one
    // engine is not caution, it is disagreement.
    //
    // THE SAFE CONJUNCT IS WRITTEN SECOND IN EVERY LINE, and that is the whole point. Written
    // FIRST, these pass whatever the ordering key says — item 258's FALSE short-circuit already
    // settles the row in written order and the raising sibling is never reached. Mutation caught
    // exactly that: narrowing the key back to `=`/`<>` (T4) and dropping the negated-literal arm
    // (T5) both SURVIVED the first version of this test, which had them the other way round.
    // Only the reversed spelling makes the REORDER observable.
    //
    // 1. ORDERED comparisons. TS admitted only `=` and `<>` at first, on the sound-looking
    //    ground that a cross-type `<=` throws where `=` is a no-match. The engine admits any
    //    operator. 41 divergences in one 20,000-query run.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n < 0 RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND n.n > 99 RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND n.n >= 99 RETURN n.n AS x')).toBe('ok []');
    // 2. A NEGATED NUMERIC LITERAL. `-1` is `neg(lit)` in the TS AST and a folded
    //    `Lit(Num(-1.0))` in the engine, where a `Lit` is operand-safe and a `Neg` is not.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n = -1 RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND n.n < -1 RETURN n.n AS x')).toBe('ok []');
    // 3. NESTED parenthesized groups. A same-operator run folds into one n-ary `and` in the TS
    //    AST but a parenthesized group does not, so `(A AND B) AND (C AND D)` is two conjuncts
    //    there and four in the engine — which could hoist a safe conjunct out of the second
    //    group where TS could not. Each group here holds one raising and one safe conjunct, so
    //    only a RECURSIVE flatten finds a safe conjunct to put first.
    expect(
      agree('MATCH (n:P) WHERE (n.s AND n.n > 99) AND (n.n < 0 AND n.s) RETURN n.n AS x'),
    ).toBe('ok []');
    // 4. `IS TRUE` / `IS FALSE` / `IS UNKNOWN` — item 322. The key left `isTruth` out with a
    //    comment claiming "a conservative omission costs only a missed reorder"; the engine's
    //    `can_raise` admits the node, so it cost a divergence instead, on roughly one random
    //    differential seed in three. The tell was that `IS NULL`, which the key DOES admit,
    //    already agreed on the identical shape.
    //    THE SETTLING ONE IS THE TEST: `n.n IS UNKNOWN` is FALSE for a present property, so it
    //    settles the row and the raising sibling is skipped. Its siblings below are TRUE, which
    //    settles nothing in a filter, so the sibling stays essential and BOTH raise — those are
    //    controls for this arm, not failures of it. Every expectation here was MEASURED; a first
    //    version reasoned them out and got two of six wrong.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS UNKNOWN RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND n.zz IS UNKNOWN RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS NOT UNKNOWN RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    // ONLY the UNKNOWN form is admitted, because only it is admitted by the engine. Widening
    // this arm to all three truth values introduced two NEW divergences the other way round —
    // these answered `ok []` here while the engine raised. Being WIDER in one engine is the same
    // mistake as being narrower.
    // `IS TYPED` joined the lifted families at item 1298 and is in the LATE group for the same
    // measured reason: the engine hoists NO form of it, including one whose tail is FALSE for
    // every row (`n.n` is a number, so `IS TYPED STRING` is false and STILL raises). A mutant that
    // moved the block into the hoisted group answers `ok []` here, and only this file can see it.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS TYPED STRING RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.s IS TYPED INTEGER RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS TRUE RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS FALSE RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS NOT TRUE RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    // Why the arm recurses with `valueCannotRaise` and not `truthCannotRaise`: a non-boolean
    // operand of a boolean test is NOT a fault in either engine — it is simply not that truth
    // value — while the OPERAND itself still raises, which is what that recursion tests.
    expect(agree('MATCH (n:P) RETURN (n.s IS UNKNOWN) AS x')).toStartWith('ok');
    expect(agree("RETURN (split('a,b', -1) IS UNKNOWN) AS x")).toBe('ERR E_INVALID_VALUE');
    // THE OPERAND MATTERS, and this is the only shape that proves it. A mutant claiming
    // `IS UNKNOWN` is safe REGARDLESS of its operand survived every line above: with the test
    // written FIRST and a settling sibling second, calling it safe makes every conjunct safe, so
    // the reorder never fires at all and written order reaches the raising operand. Calling it
    // correctly leaves the pair MIXED, the sibling goes first, and the row is dropped.
    expect(
      agree("MATCH (n:P) WHERE (split('a,b', -1) IS UNKNOWN) AND n.n = 99 RETURN n.n AS x"),
    ).toBe('ok []');
    // CONTROLS for that line: a sibling that MATCHES leaves the raising operand essential, and a
    // sibling that is itself a non-settling `IS UNKNOWN` does too.
    expect(
      agree("MATCH (n:P) WHERE (split('a,b', -1) IS UNKNOWN) AND n.n = 1 RETURN n.n AS x"),
    ).toBe('ERR E_INVALID_VALUE');
    expect(
      agree("MATCH (n:P) WHERE (split('a,b', -1) IS UNKNOWN) AND n.zz IS UNKNOWN RETURN n.n AS x"),
    ).toBe('ERR E_INVALID_VALUE');
    // 5. STAYS OUT, measured rather than assumed: `IS TYPED` lowers to a cast, which the
    //    engine's `can_raise` calls raising, so neither engine hoists it; and `IS LABELED` is
    //    TRUE here, so it settles nothing and the raising sibling is essential either way.
    //    Admitting either would be the mirror-image mistake.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS TYPED INTEGER RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    expect(agree('MATCH (n:P) WHERE n.s AND n IS LABELED P RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    // CONTROL for all of them: a safe conjunct that MATCHES leaves the raising one essential,
    // whichever side it is written.
    expect(agree('MATCH (n:P) WHERE n.s AND n.n < 99 RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
    expect(agree('MATCH (n:P) WHERE n.n > -1 AND n.s RETURN n.n AS x')).toBe('ERR E_INVALID_VALUE');
    expect(agree('MATCH (n:P) WHERE n.s AND n.n IS NOT NULL RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
    // And the arm that was already there, on the shape that exposed the missing one: `IS NULL`
    // agreeing here while `IS UNKNOWN` diverged is what identified the gap.
    expect(agree('MATCH (n:P) WHERE n.s AND n.zz IS NULL RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
  });

  test('a VALUE position keeps written order in both, which is what bounds the above', () => {
    // The filter rule must not leak into a value context: there the conjunction's VALUE is the
    // answer, UNKNOWN is one of its three values, and `and(null, false)` is `false` — so a
    // later conjunct can still change the result and is essential. Same two conjuncts as the
    // filter case above, opposite outcome, both engines.
    expect(agree("MATCH (n:P) RETURN (n.zz = 'a' AND n.s) AS x")).toBe('ERR E_INVALID_VALUE');
    expect(agree('MATCH (n:P) RETURN (n.s AND n.n = 99) AS x')).toBe('ERR E_INVALID_VALUE');
  });

  // Item 3734 (fuzz seed 1887398452): both engines run a SUBQUERY conjunct after the cheap ones in a
  // filter, so a cheap conjunct that settles every row spares the subquery and its raise.
  test('a subquery conjunct runs after the cheap ones in both (item 3734)', () => {
    expect(
      agree(
        'MATCH (n:P) WHERE (VALUE { MATCH (n)-[:E]->(m) RETURN m.s }) AND (n.zz + 0 = 1) RETURN n.n AS x',
      ),
    ).toBe('ok []');
    // CONTROL: the cheap conjunct is TRUE, so the subquery is reached; m.s is a string, a fault in both.
    expect(
      agree(
        'MATCH (n:P) WHERE (VALUE { MATCH (n)-[:E]->(m) RETURN m.s }) AND (size(n.s) >= 0) RETURN n.n AS x',
      ),
    ).toBe('ERR E_INVALID_VALUE');
  });

  // Item 3733 (fuzz seed 1899704611): a boolean/NULL literal settles a filter under NOT and the
  // connectives in both engines. Native admitted it only as a whole conjunct and faulted here.
  test('a literal settles a filter under NOT and the connectives in both (item 3733)', () => {
    expect(agree('MATCH (n:P) WHERE n.s AND (NOT null) RETURN n.n AS x')).toBe('ok []');
    expect(agree('MATCH (n:P) WHERE n.s AND (false OR null) RETURN n.n AS x')).toBe('ok []');
    expect(
      agree(
        'MATCH (t:P) OPTIONAL MATCH (t)-[:E]->(n WHERE (n.s AND (NOT null))) RETURN t.n AS a, n.n AS b ORDER BY a, b',
      ),
    ).toBe('ok [{"a":1,"b":null}|{"a":2,"b":null}|{"a":3,"b":null}]');
    // CONTROL: NOT false is TRUE, so the raising conjunct is essential in both.
    expect(agree('MATCH (n:P) WHERE n.s AND (NOT false) RETURN n.n AS x')).toBe(
      'ERR E_INVALID_VALUE',
    );
  });

  // WERE OPEN DIVERGENCES (items 1226, 3699), CLOSED BY ITEM 3730. The UNKNOWN conjunct
  // `x.m.absent > 'Infinity'` settles the row in a filter, so the raising sibling is an inessential
  // part and is not evaluated. TS always moved it first; native did not, because its "cannot
  // raise" list had no arm for a dotted read and so kept the written order. One shared rule now —
  // a dotted read cannot raise when its base cannot — and every form below agrees: the element
  // WHERE on an OPTIONAL hop (once a fuzzer seed at ~1 per 120,000 queries), its NOSUCH bound, the
  // plain-match twin, and the clause WHERE on an OPTIONAL MATCH.
  test('an UNKNOWN dotted conjunct settles the row in every filter form, OPTIONAL included (items 1226, 3699, 3730)', () => {
    const pred = "((x.m.absent > 'Infinity') AND (('a' - 100) IS UNKNOWN))";

    expect(
      agree(
        `MATCH (t:P) OPTIONAL MATCH (t)-[:E]->(x WHERE ${pred}) RETURN t.n AS a, x.n AS b ORDER BY a, b`,
      ),
    ).toBe('ok [{"a":1,"b":null}|{"a":2,"b":null}|{"a":3,"b":null}]');
    expect(
      agree(
        `MATCH (t:P) OPTIONAL MATCH (t)-[:NOSUCH]->(x WHERE ${pred}) RETURN t.n AS a, x.n AS b ORDER BY a, b`,
      ),
    ).toBe('ok [{"a":1,"b":null}|{"a":2,"b":null}|{"a":3,"b":null}]');
    expect(agree(`MATCH (t:P)-[:E]->(x WHERE ${pred}) RETURN t.n AS a ORDER BY a`)).toBe('ok []');
    expect(
      agree(
        `MATCH (t:P) OPTIONAL MATCH (t)-[:E]->(x) WHERE ${pred} RETURN t.n AS a, x.n AS b ORDER BY a, b`,
      ),
    ).toBe('ok [{"a":1,"b":null}|{"a":2,"b":null}|{"a":3,"b":null}]');
  });

  // Item 3730: the fuzzer's `WHERE (('ä' / 'Z') > 'Infinity') AND NOT (n.m.k >= 1)` raised in
  // native and answered no rows in TS. `NOT` of a comparison on a dotted read is safe in both now,
  // and a dotted read over a RAISING base stays unsafe in both — the controls, without which this
  // would pass for two engines that had stopped evaluating every dotted read's base.
  test('a dotted read is safe exactly when its base is, in both engines (item 3730)', () => {
    expect(
      agree("MATCH (n:P) WHERE (('a' / 'Z') > 'x') AND NOT (n.m.k >= 1) RETURN n.n AS x"),
    ).toBe('ok []');
    expect(agree("MATCH (n:P) WHERE (n.s / 'Z' > 'x') AND NOT (n.m.k >= 1) RETURN n.n AS x")).toBe(
      'ok []',
    );
    expect(
      agree("MATCH (n:P) WHERE (n.s / 'Z' > 'x') AND NOT (n.m.deep.z >= 1) RETURN n.n AS x"),
    ).toBe('ok []');
    expect(
      agree("MATCH (n:P) WHERE (('a' / 'Z') > 'x') AND NOT ((n.s / 'Z').k >= 1) RETURN n.n AS x"),
    ).toBe('ERR E_INVALID_VALUE');
    expect(
      agree("MATCH (n:P) WHERE (n.s / 'Z' > 'x') AND NOT ({k: n.n}.k >= 1) RETURN n.n AS x"),
    ).toBe('ERR E_INVALID_VALUE');
    // The control that separates "safe when its base is" from "always safe": the first conjunct is
    // unsafe and FALSE everywhere, so written order stands and nothing faults — unless the dotted
    // read over a raising base is wrongly moved ahead of it.
    expect(
      agree(
        'MATCH (n:P) WHERE NOT ((n.zz + 0) IS NULL) AND NOT ((n.s / 2).k >= 1) RETURN n.n AS x',
      ),
    ).toBe('ok []');
  });
});
