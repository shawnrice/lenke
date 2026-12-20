import { beforeEach, describe, expect, test } from 'bun:test';

import {
  accept as acceptReal,
  classify,
  type DivergenceCase,
  erroredWith,
  isEmptyResult,
  resetUsage,
  unused as unusedReal,
  usageCounts,
  REGISTRY,
} from '../../divergence-registry.js';

/**
 * The real registry is EMPTY since item 3713, so the machinery is exercised against a FIXTURE
 * entry of the shape the last real one had: `E_INVALID_VALUE` on one side against an EMPTY result on
 * the other, in either direction.
 */
const FIXTURE_ID = 'fixture-static-bool-residual';
const FIXTURE: Parameters<typeof acceptReal>[1] = [
  {
    id: FIXTURE_ID,
    axis: 'evaluation-order',
    direction: 'either',
    recorded: 'divergence-registry.test.ts (a fixture, not a declared divergence)',
    reason:
      'A fixture with the shape of the retired static-bool-check-misses-inline-pattern-predicates ' +
      'entry, so the registry machinery stays tested while the real registry is empty.',
    matches: (x) =>
      (erroredWith(x.ts, 'E_INVALID_VALUE') && isEmptyResult(x.native)) ||
      (erroredWith(x.native, 'E_INVALID_VALUE') && isEmptyResult(x.ts)),
  },
];
const accept = (x: DivergenceCase): ReturnType<typeof acceptReal> => acceptReal(x, FIXTURE);
const unused = (deterministicOnly?: boolean): string[] => unusedReal(deterministicOnly, FIXTURE);

// A registry whose entries are never tested is a registry that excuses whatever it happens to
// match. These prove the two properties that keep it honest: a VALUE divergence is refused
// however the list is written, and an entry only covers the shape it actually pins.

const ok = (json: string): DivergenceCase['ts'] => ({ ok: true, json });
const err = (code: string): DivergenceCase['ts'] => ({ ok: false, code });

const c = (ts: DivergenceCase['ts'], native: DivergenceCase['ts']): DivergenceCase => ({
  query: 'MATCH (n) RETURN n',
  ts,
  native,
});

describe('classify names the KIND of difference', () => {
  test('two different answers are a value difference', () => {
    expect(classify(c(ok('[{"x":1}]'), ok('[{"x":2}]')))).toBe('value');
  });

  test('the same rows in a different order is an ordering difference', () => {
    expect(classify(c(ok('[{"x":1},{"x":2}]'), ok('[{"x":2},{"x":1}]')))).toBe('order');
  });

  test('a different number of the same row is NOT an ordering difference', () => {
    // A multiset comparison has to count duplicates, or a wrong cardinality passes as a
    // reorder — which is a wrong answer.
    expect(classify(c(ok('[{"x":1},{"x":1}]'), ok('[{"x":1}]')))).toBe('value');
  });

  test('a last-places numeric difference is a float-reduction difference', () => {
    expect(classify(c(ok('[{"s":0.30000000000000004}]'), ok('[{"s":0.3}]')))).toBe(
      'float-reduction',
    );
  });

  test('a numeric difference beyond the tolerance is a value difference', () => {
    expect(classify(c(ok('[{"s":1.5}]'), ok('[{"s":1.6}]')))).toBe('value');
  });

  test('one side exhausting a limit is a resource difference', () => {
    expect(classify(c(err('E_RESOURCE_EXHAUSTED'), ok('[{"c":1}]')))).toBe('resource');
    expect(classify(c(ok('[{"c":1}]'), err('E_RESOURCE_EXHAUSTED')))).toBe('resource');
  });

  test('a one-sided non-resource error is an evaluation-order difference', () => {
    expect(classify(c(err('E_INVALID_VALUE'), ok('[]')))).toBe('evaluation-order');
  });

  test('two different error codes is a value difference, not a capability one', () => {
    expect(classify(c(err('E_INVALID_VALUE'), err('E_TYPE_MISMATCH')))).toBe('value');
  });
});

describe('accept refuses what no entry may excuse', () => {
  beforeEach(resetUsage);

  test('a value divergence is refused even though an entry would match its shape', () => {
    // Same shape as the declared boolean residual on one side, but the permissive side
    // returned ROWS rather than nothing — so the engines disagree about an answer.
    const v = accept(c(err('E_INVALID_VALUE'), ok('[{"x":5}]')));

    expect(v.accepted).toBe(false);
    expect(!v.accepted && v.observed).toBe('evaluation-order');
  });

  test('the CALL-body laziness bug is NOT covered by the boolean residual entry', () => {
    // The real shape, from FUZZ_SEED=3583567550: TS raises, native answers four rows. This is
    // the regression test for the registry itself — if a future entry starts matching this,
    // a laziness bug has been declared as a capability difference.
    const v = accept({
      query:
        "MATCH (n:T) CALL (n) { MATCH (n WHERE ((n.n % n.x) <> [9007199254740992, '\\n0']))-[:E]->(m) RETURN m.n AS mn } RETURN mn AS x ORDER BY x",
      ts: err('E_INVALID_VALUE'),
      native: ok('[{"x":5},{"x":5},{"x":7},{"x":11}]'),
    });

    expect(v.accepted).toBe(false);
  });

  test('a plain wrong answer is refused', () => {
    const v = accept(c(ok('[{"x":1}]'), ok('[{"x":2}]')));

    expect(v.accepted).toBe(false);
    expect(!v.accepted && v.observed).toBe('value');
    expect(!v.accepted && v.why).toContain('no registry entry may excuse');
  });
});

describe('a fixture entry of the retired static-boolean-context residual', () => {
  beforeEach(resetUsage);

  test('is accepted in both directions, against an EMPTY result', () => {
    const tsRaised = accept(c(err('E_INVALID_VALUE'), ok('[]')));
    expect(tsRaised.accepted).toBe(true);
    expect(tsRaised.accepted && tsRaised.by).toBe(FIXTURE_ID);

    const nativeRaised = accept(c(ok('[]'), err('E_INVALID_VALUE')));
    expect(nativeRaised.accepted).toBe(true);
  });

  test('does not cover a different error code', () => {
    expect(accept(c(err('E_TYPE_MISMATCH'), ok('[]'))).accepted).toBe(false);
  });

  test('does not cover a resource difference', () => {
    expect(accept(c(err('E_RESOURCE_EXHAUSTED'), ok('[]'))).accepted).toBe(false);
  });

  test('records its usage, so an entry that stops matching can be found', () => {
    expect(usageCounts().get(FIXTURE_ID) ?? 0).toBe(0);
    accept(c(err('E_INVALID_VALUE'), ok('[]')));
    accept(c(ok('[]'), err('E_INVALID_VALUE')));
    expect(usageCounts().get(FIXTURE_ID)).toBe(2);
  });
});

describe('the registry cannot rot unnoticed', () => {
  beforeEach(resetUsage);

  test('unused reports an entry nothing exercised', () => {
    expect(unused(false)).toContain(FIXTURE_ID);
    accept(c(err('E_INVALID_VALUE'), ok('[]')));
    expect(unused(false)).not.toContain(FIXTURE_ID);
  });

  test('every entry carries the reasoning a human needs to audit it', () => {
    for (const e of REGISTRY) {
      expect(e.id, 'an id').toMatch(/^[a-z0-9-]+$/);
      expect(e.reason.length, `${e.id} states why this is not a bug`).toBeGreaterThan(80);
      expect(e.recorded.length, `${e.id} points at where it was decided`).toBeGreaterThan(10);
    }
  });

  test('no entry claims the value axis', () => {
    // `Axis` excludes it at the type level; this is the runtime twin, so a cast or a JSON
    // round-trip cannot sneak one in.
    for (const e of REGISTRY) {
      expect(['resource', 'evaluation-order', 'order', 'float-reduction']).toContain(e.axis);
    }
  });
});

describe('the real registry', () => {
  // Item 3731: ONE entry, whitelisted by the owner as an individual case. Each refusal below is a
  // way the entry could have been written too wide; the owner's condition was that it must not be.
  const SEED =
    "MATCH (n:T) WHERE ((EXISTS { MATCH (n)-[:E]->(n) }) AND ((2 >= 1e21) = left(9007199254740992, 'Infinity'))) RETURN n.n AS x ORDER BY x";
  const at = (
    query: string,
    ts: DivergenceCase['ts'],
    native: DivergenceCase['ts'],
  ): DivergenceCase => ({
    query,
    ts,
    native,
  });

  test('holds exactly one entry, the TS-deferred subquery conjunct (items 3731, 3733)', () => {
    expect(REGISTRY.map((e) => e.id)).toEqual(['subquery-conjunct-deferred-in-ts']);
  });

  test('accepts the fuzzer seed it was written for, and the EXISTS written second', () => {
    expect(acceptReal(at(SEED, err('E_INVALID_VALUE'), ok('[]')))).toMatchObject({
      accepted: true,
      by: 'subquery-conjunct-deferred-in-ts',
    });
    expect(
      acceptReal(
        at(
          'MATCH (n:T) WHERE ((n.s / 2 = 1) AND (EXISTS { MATCH (n)-[:E]->(n) })) RETURN n.n AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ).accepted,
    ).toBe(true);
  });

  test('accepts the two other spellings of the one mechanism (item 3733)', () => {
    // Fuzz seed 1071452113: an UNparenthesized EXISTS, a FILTER keyword, and a WHERE inside the body.
    expect(
      acceptReal(
        at(
          'MATCH (n:T) FILTER ((n.n >= 4 AND EXISTS { MATCH (n)-[:E|F]->(x) WHERE x.n < 0 }) AND (0 = size(0))) RETURN n.n AS x ORDER BY x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ).accepted,
    ).toBe(true);
    // Fuzz seed 561320834: a VALUE subquery conjunct.
    expect(
      acceptReal(
        at(
          "MATCH (n:T) FILTER ((n.n > 4 AND VALUE { MATCH (n)-[:E|F]->(x:T) WHERE x.n <= 2 RETURN x.n }) AND (substring('a', 'Z', 9) >= 1)) RETURN n.n AS x ORDER BY x",
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ).accepted,
    ).toBe(true);
  });

  test('reads the TOP-LEVEL filter, not a subquery body', () => {
    // The subquery is only in RETURN; the WHERE inside its body must not stand in for a filter.
    expect(
      acceptReal(
        at(
          'MATCH (n:T) RETURN (EXISTS { MATCH (n)-[:E]->(x) WHERE x.n < 0 AND x.n > 1 }) AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ).accepted,
    ).toBe(false);
    // A subquery ALONE in the filter: no sibling conjunct, so nothing to defer it behind.
    expect(
      acceptReal(
        at(
          'MATCH (n:T) WHERE EXISTS { MATCH (n)-[:E]->(x) WHERE x.s / 2 = 1 } RETURN n.n AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ).accepted,
    ).toBe(false);
    // A subquery and an AND, but the filter has an OR at the top.
    expect(
      acceptReal(
        at(
          'MATCH (n:T) FILTER (n.n > 4 AND VALUE { MATCH (n)-[:E]->(x) RETURN x.n }) OR (n.s / 2 = 1) RETURN n.n AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ).accepted,
    ).toBe(false);
  });

  test('refuses every widening of it', () => {
    const refused = (x: DivergenceCase): boolean => !acceptReal(x).accepted;

    // Native returned ROWS: that is not a skipped raise, it may be a wrong answer.
    expect(refused(at(SEED, err('E_INVALID_VALUE'), ok('[{"x":1}]')))).toBe(true);
    // The other direction: native raised where TS answered.
    expect(refused(at(SEED, ok('[]'), err('E_INVALID_VALUE')))).toBe(true);
    // Any other error code.
    expect(refused(at(SEED, err('E_TYPE_MISMATCH'), ok('[]')))).toBe(true);
    // No EXISTS: the mechanism this entry names is absent.
    expect(
      refused(
        at(
          'MATCH (n:T) WHERE ((n.n = 99) AND (n.s / 2 = 1)) RETURN n.n AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ),
    ).toBe(true);
    // The EXISTS is in a VALUE position, which keeps written order in both engines.
    expect(
      refused(
        at(
          'MATCH (n:T) RETURN ((EXISTS { MATCH (n)-[:E]->(n) }) AND (n.s / 2 = 1)) AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ),
    ).toBe(true);
    // An OR in the WHERE: the EXISTS is no longer a plain conjunct of the filter.
    expect(
      refused(
        at(
          'MATCH (n:T) WHERE ((EXISTS { MATCH (n)-[:E]->(n) }) AND (n.s / 2 = 1)) OR (n.n = 1) RETURN n.n AS x',
          err('E_INVALID_VALUE'),
          ok('[]'),
        ),
      ),
    ).toBe(true);
  });
});
