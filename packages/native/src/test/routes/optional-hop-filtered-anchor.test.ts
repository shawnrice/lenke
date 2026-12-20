// Item 559. `detectOptionalHopCount`'s arithmetic is Σ max(1, degree) over the anchors, so a
// FILTER changes which anchors are summed and nothing else — yet the rung refused `m.where`
// outright, and `plainNode` refused the inline spellings with it. Measured at 200,000 vertices /
// 200,000 edges, one case per process:
//
//   MATCH (n:Person) OPTIONAL MATCH (n)-[:KNOWS]->(x) RETURN count(*)        7.65 -> 10.03 ms
//   ...WHERE n.age > 60                                                    191.17 -> 22.50   8.5x
//   MATCH (n:Person {tag: 'x'}) ...                                        391.04 -> 14.49  27.0x
//   MATCH (n:Person WHERE n.age > 60) ...                                  214.24 -> 22.58   9.5x
//
// THREE SPELLINGS OF ONE FILTER, and the inline property map was the worst of them — which is the
// equivalent-spelling bug class this engine is built to avoid, found by pricing the clause form
// and then asking whether its siblings were admitted too. They were not.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

// `a` has two out-edges, `c` one, `b` and `z` none — so the null-filled floor is exercised — and
// `z` has NO properties at all, so a filter over a missing key is UNKNOWN rather than false.
const NDJSON = [
  '{"type":"node","id":"a","labels":["P"],"properties":{"n":1,"t":"x"}}',
  '{"type":"node","id":"b","labels":["P"],"properties":{"n":2,"t":"y"}}',
  '{"type":"node","id":"c","labels":["P"],"properties":{"n":5,"t":"x"}}',
  '{"type":"node","id":"z","labels":["P"],"properties":{}}',
  '{"type":"node","id":"q","labels":["Q"],"properties":{"n":9,"t":"x"}}',
  '{"type":"edge","id":"e1","labels":["T"],"from":"a","to":"b","properties":{}}',
  '{"type":"edge","id":"e2","labels":["T"],"from":"a","to":"c","properties":{}}',
  '{"type":"edge","id":"e3","labels":["T"],"from":"c","to":"z","properties":{}}',
].join('\n');

const suite = nativeReady ? describe : describe.skip;

suite('a FILTERED anchor on the optional-hop count (item 559)', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  const agree = (q: string, want: string): void => {
    const got = JSON.stringify(tsQuery(tsGraph, q));

    expect(`${q} ${got}`).toBe(`${q} ${JSON.stringify(nativeGraph.query(q))}`);
    expect(got).toBe(want);
  };

  const opt = (head: string): string => `${head} OPTIONAL MATCH (n)-[:T]->(x) RETURN count(*) AS t`;

  test('the UNFILTERED control: four anchors, three edges, two null-filled rows', () => {
    agree(opt('MATCH (n:P)'), '[{"t":5}]');
  });

  test('all THREE spellings of one filter agree, and agree with each other', () => {
    // `t = 'x'` keeps `a` (degree 2) and `c` (degree 1): 3.
    agree(opt("MATCH (n:P {t: 'x'})"), '[{"t":3}]');
    agree(opt("MATCH (n:P WHERE n.t = 'x')"), '[{"t":3}]');
    agree(opt("MATCH (n:P) WHERE n.t = 'x'"), '[{"t":3}]');
    // `n > 1` keeps `b` (degree 0, so the floor of 1) and `c` (degree 1): 2.
    agree(opt('MATCH (n:P) WHERE n.n > 1'), '[{"t":2}]');
    agree(opt('MATCH (n:P WHERE n.n > 1)'), '[{"t":2}]');
  });

  test('the two spellings COMPOSE, in written order', () => {
    // `{t: 'x'}` keeps a and c; `n > 1` then keeps only c, whose degree is 1.
    agree(opt("MATCH (n:P {t: 'x'}) WHERE n.n > 1"), '[{"t":1}]');
    agree(opt("MATCH (n:P WHERE n.t = 'x') WHERE n.n > 1"), '[{"t":1}]');
  });

  test("three-valued logic is the general path's", () => {
    // `z` has no `n`, so `n.missing > 1` is UNKNOWN for every anchor and nothing is kept — the
    // floor does NOT apply to an anchor the filter removed, which is the whole arithmetic.
    agree(opt('MATCH (n:P) WHERE n.missing > 1'), '[{"t":0}]');
    agree(opt('MATCH (n:P) WHERE n.n > 99'), '[{"t":0}]');
  });

  test('the hop side is unchanged by the filter', () => {
    agree(opt('MATCH (n) WHERE n.n > 1'), '[{"t":3}]');
    agree(
      'MATCH (n:P) WHERE n.n > 1 OPTIONAL MATCH (n)<-[:T]-(x) RETURN count(*) AS t',
      '[{"t":2}]',
    );
    agree(
      'MATCH (n:P) WHERE n.n > 1 OPTIONAL MATCH (n)-[:T]->(x:P) RETURN count(*) AS t',
      '[{"t":2}]',
    );
    agree(
      'MATCH (n:P) WHERE n.n > 1 OPTIONAL MATCH (n)-[:T]->(x) RETURN count(*) AS t LIMIT 1',
      '[{"t":2}]',
    );
  });

  test('WRITTEN ORDER: the inline filter short-circuits the clause WHERE', () => {
    // `{t: 'zz'}` matches nothing, so the faulting clause `WHERE` beside it is never reached and
    // the answer is 0 — in BOTH engines. Composing the two gates in the other order would fault
    // instead, which is what makes this the test for the composition order rather than a comment
    // about it.
    agree(opt("MATCH (n:P {t: 'zz'}) WHERE 1 / 0 > 0"), '[{"t":0}]');
    // The same short-circuit inside one conjunction, for comparison.
    agree(opt("MATCH (n:P) WHERE 1 / 0 > 0 AND n.t = 'zz'"), '[{"t":0}]');
  });

  test('an inline property the rung cannot gate per anchor is REFUSED', () => {
    // `{t: n.t}` reads the anchor's own variable in the VALUE position, which `inlineOf` refuses
    // because it cannot be evaluated before the anchor is bound. The rung declines, so this is the
    // general path's answer.
    //
    // The engines used to DIVERGE here (TS read an inline value that evaluated to null as IS NULL,
    // native as `= null`); owner ruling Q7 (item 3711) made both `= null`, so `z`, which has no `t`,
    // is excluded: a(2) + b(1 floor) + c(1) = 4. A rung that took this shape and dropped the gate
    // would count all four anchors and answer 5.
    agree(opt('MATCH (n:P {t: n.t})'), '[{"t":4}]');
    // `{t: n.missing}` is null for every anchor, so nothing matches and the answer is 0, where a rung
    // that dropped the gate would answer 5.
    agree(opt('MATCH (n:P {t: n.missing})'), '[{"t":0}]');
  });

  test('an inline value that EVALUATES to null: the divergence this item found is closed', () => {
    // Found while building the mutant above: TS read an inline null as IS NULL whether literal or
    // evaluated, native only a literal. Owner ruling Q7 (item 3711) made every inline null `= null`
    // in both engines, so all four spellings now agree, and `z` (no `t`) matches none of them.
    const two = (q: string): string =>
      `${JSON.stringify(tsQuery(tsGraph, q))} ${JSON.stringify(nativeGraph.query(q))}`;

    expect(two('MATCH (n:P {t: null}) RETURN count(*) AS c')).toBe('[{"c":0}] [{"c":0}]');
    expect(two('MATCH (n:P) WHERE n.t = n.t RETURN count(*) AS c')).toBe('[{"c":3}] [{"c":3}]');
    expect(two('MATCH (n:P {t: n.t}) RETURN count(*) AS c')).toBe('[{"c":3}] [{"c":3}]');
    expect(two('MATCH (n:P {t: n.missing}) RETURN count(*) AS c')).toBe('[{"c":0}] [{"c":0}]');
    // The IS NULL spelling still finds `z`.
    expect(two('MATCH (n:P) WHERE n.t IS NULL RETURN count(*) AS c')).toBe('[{"c":1}] [{"c":1}]');
  });

  test('a faulting anchor filter still raises on both engines', () => {
    const q = opt('MATCH (n:P) WHERE 1 / 0 > 0');

    expect(() => tsQuery(tsGraph, q)).toThrow();
    expect(() => nativeGraph.query(q)).toThrow();
    // The control: the same query without the filter is answered, so the throw is the FILTER.
    agree(opt('MATCH (n:P)'), '[{"t":5}]');
  });
});
