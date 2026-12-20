import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 2628: WHICH aggregate a one-hop aggregate query is admitted by, pinned as a route.
 *
 * `ORDER_SENSITIVE_AGGREGATES` (hop-projection.ts) is the set of names `detectHopAggregate` will
 * take at all — item 2401 split it from `ORDER_SENSITIVE_WALK`, which is the narrower question of
 * whose ORDER is observable. Dropping one name from the admission set makes that aggregate fall off
 * the rung, and the suite barely notices:
 *
 * ```text
 *   dropped       suite rows failed
 *   sum                  2
 *   collect              2
 *   avg                  0
 *   collect_list         0
 *   stddev_pop           0
 *   stddev_samp          0
 * ```
 *
 * **FOUR OF THE SIX MEMBERS ARE UNGUARDED, and no ANSWER test could guard them.** A dropped name
 * does not change a single value — measured across eight shapes x nine aggregates, every answer
 * identical, including `collect_list`'s element order and `stddev_pop`'s digits. The rung simply
 * stops being offered and a general path answers instead. So the coverage that bites is a ROUTE
 * assertion, which is what this file is.
 *
 * **AND THE LIVE SHAPE IS NOT THE PLAIN ONE FOR EVERY NAME.** `sum`, `avg`, `min`, `max` and
 * `count` are answered by `chainFoldLevels`, a rung ABOVE this one, so on
 * `MATCH (a:L)-[:R]->(b:L) RETURN sum(b.n)` the admission set is never consulted. A `WHERE`, an
 * inline far constraint or a constant argument makes that rung decline and the query reaches
 * `detectHopAggregate` — which is where the membership is live. `collect`, `collect_list`,
 * `stddev_pop` and `stddev_samp` reach it on the plain shape already.
 *
 * **This also answers a question that sat open as "unexplained": why a one-item hop aggregate
 * routes to `chainFoldLevels` rather than `hopAggregate`. The split is by aggregate NAME**, and the
 * first describe below is the measured table.
 */

const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const fixture = (): Graph => {
  const g = new Graph();
  const v: Record<string, ReturnType<Graph['addVertex']>> = {};

  for (const [i, id] of ['a', 'b', 'c', 'd', 'e', 'f'].entries()) {
    v[id] = g.addVertex({ id, labels: ['L'], properties: { k: id, n: i * 3 + 1 } });
  }

  let n = 0;
  const link = (from: string, to: string): void => {
    n += 1;
    g.addEdge({ id: `e${n}`, from: v[from], to: v[to], labels: ['R'], properties: {} });
  };

  link('a', 'b');
  link('b', 'c');
  link('c', 'd');
  link('d', 'e');
  link('e', 'f');
  link('b', 'd');
  link('f', 'c');

  return g;
};

/**
 * The shape that makes `chainFoldLevels` decline, so the admission set is actually consulted.
 *
 * THE `WHERE` READS THE START VARIABLE TOO, SINCE ITEM 2918. A far-only `WHERE` (`b.n > 3`) used to
 * make the upper rung decline; item 2918 taught that rung to apply one as a per-far-vertex gate, so it
 * no longer reaches this rung. Item 2936 then taught it a START-only conjunct too (`a.n > 0` alone is
 * now a per-start gate), so the extra conjunct reads BOTH ends: `a.n + b.n > b.n`, which is `a.n > 0`
 * wherever `b.n > 3` holds. `a.n` is at least 1 on this fixture, so it keeps exactly the rows `b.n > 3`
 * alone kept.
 */
const WITH_WHERE = (name: string): string =>
  `MATCH (a:L)-[:R]->(b:L) WHERE b.n > 3 AND a.n + b.n > b.n RETURN ${name}(b.n) AS r`;

const PLAIN = (name: string): string => `MATCH (a:L)-[:R]->(b:L) RETURN ${name}(b.n) AS r`;

describe('item 2628: which rung answers a one-hop aggregate', () => {
  test('on the PLAIN shape the split is by aggregate NAME', () => {
    // The foldable names are taken by the rung ABOVE (item 3451 made `stddev_pop` / `stddev_samp` foldable too, through
    // item 3012's multi-aggregate fold); the list-building ones are not.
    for (const name of ['sum', 'avg', 'min', 'max', 'count', 'stddev_pop', 'stddev_samp']) {
      expect(routes(PLAIN(name))).toEqual(['chainFoldLevels']);
    }

    for (const name of ['collect', 'collect_list']) {
      expect(routes(PLAIN(name))).toEqual(['hopAggregate']);
    }
  });

  test('a WHERE makes the upper rung decline and every name reaches hopAggregate', () => {
    for (const name of [
      'sum',
      'avg',
      'min',
      'max',
      'count',
      'collect',
      'collect_list',
      'stddev_pop',
      'stddev_samp',
    ]) {
      expect(routes(WITH_WHERE(name))).toEqual(['hopAggregate']);
    }
  });
});

describe('item 2628: every member of the admission set, pinned', () => {
  /*
   * One row per name, on the shape where that name's membership is LIVE. Dropping the name from
   * `ORDER_SENSITIVE_AGGREGATES` empties the route here, which is the only observable consequence
   * it has — four of these six were failing nothing at all before this file.
   */
  test('the two FOLDABLE members are live only once the upper rung declines', () => {
    // sum and avg: the plain shape is answered above, so these assert the WHERE shape.
    expect(routes(WITH_WHERE('sum'))).toEqual(['hopAggregate']);
    expect(routes(WITH_WHERE('avg'))).toEqual(['hopAggregate']);

    // A constant argument and an inline far constraint are the other two ways down to this rung. Item 3239: a FLOAT
    // constant, because an integer `sum(1)` is now rewritten to `1 * count(*)` and answered by the count rungs.
    expect(routes('MATCH (a:L)-[:R]->(b:L) RETURN sum(0.5) AS r')).toEqual(['hopAggregate']);
    // Item 3366: an inline FAR constraint is no longer a way down to this rung: `liftFarFilters` lifts it into the
    // clause WHERE, and it routes exactly as its clause twin does.
    expect(routes("MATCH (a:L)-[:R]->(b:L {k: 'c'}) RETURN avg(b.n) AS r")).toEqual(
      routes("MATCH (a:L)-[:R]->(b:L) WHERE b.k = 'c' RETURN avg(b.n) AS r"),
    );
  });

  test('the four ORDER-SENSITIVE members are live: the lists on the plain shape, the deviations under a WHERE', () => {
    expect(routes(PLAIN('collect'))).toEqual(['hopAggregate']);
    expect(routes(PLAIN('collect_list'))).toEqual(['hopAggregate']);
    // Item 3451: on the plain shape the deviations now fold (`chainFoldLevels`); a WHERE declines that fold, which is
    // where their admission-set membership is live.
    expect(routes(WITH_WHERE('stddev_pop'))).toEqual(['hopAggregate']);
    expect(routes(WITH_WHERE('stddev_samp'))).toEqual(['hopAggregate']);
  });

  test('a name in NEITHER set reaches the rung by its own branch, not this one', () => {
    // THE SEPARATOR. `min`, `max` and `count` are not in the admission set at all — they arrive
    // through the extremum/count branch. So dropping a member must leave these three untouched,
    // and a mutant that emptied the whole set would still pass this row. Without it, the rows
    // above could be read as "every aggregate reaches hopAggregate on a WHERE", which is true but
    // not what they are asserting.
    for (const name of ['min', 'max', 'count']) {
      expect(routes(WITH_WHERE(name))).toEqual(['hopAggregate']);
      expect(routes(PLAIN(name))).toEqual(['chainFoldLevels']);
    }
  });

  test('a DISTINCT argument is refused by both rungs', () => {
    // `hopPercentile` and the admission path both reject `e.distinct`, so there is no fast route. (`sum(DISTINCT)`
    // left this list at item 2934: the level fold `chainFoldLevels` now takes it, at one hop as at three.)
    for (const name of ['collect', 'stddev_pop']) {
      expect(routes(`MATCH (a:L)-[:R]->(b:L) RETURN ${name}(DISTINCT b.n) AS r`)).toEqual([]);
    }
  });
});

describe('item 2628: the admission set changes no ANSWER', () => {
  test('each name answers the same whichever rung took it', () => {
    const g = fixture();
    const answer = (src: string): unknown => {
      const raw = query(g, src) as unknown;
      const rows = Array.isArray(raw) ? raw : Array.from(raw as Iterable<unknown>);

      return rows;
    };

    // The seven R edges reach n = 4, 7, 10, 10, 13, 16, 7 — so the WHERE (n > 3) keeps all seven,
    // which makes the plain and WHERE shapes answer IDENTICALLY while taking DIFFERENT rungs.
    // That equality is the point: the route split is a cost decision, not a semantic one.
    for (const name of ['sum', 'avg', 'min', 'max', 'count', 'collect_list', 'stddev_pop']) {
      expect(answer(WITH_WHERE(name))).toEqual(answer(PLAIN(name)));
    }

    // And the values themselves, so the row above cannot pass by both sides being empty.
    expect(answer(PLAIN('sum'))).toEqual([{ r: 67 }]);
    expect(answer(PLAIN('count'))).toEqual([{ r: 7 }]);
  });
});
