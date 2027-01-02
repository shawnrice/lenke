// Which pattern of a `MATCH (…), (…)` is matched first. The order changes no answer, only the time, so nothing else fails
// when it is wrong: for a while every pattern waited for its own names, and the written order was always taken (item 3779).
import { describe, expect, test } from 'bun:test';

import type { MatchClause, Query } from '../../ast.js';
import { pickPattern } from '../../executor/clauses.js';
import { compilePath } from '../../executor/core.js';
import { parse } from '../../parser.js';

const first = (patterns: string, bound: readonly string[] = []): number => {
  const clause = (parse(`MATCH ${patterns} RETURN 1 AS x`) as Query).parts[0]
    .clauses[0] as MatchClause;
  const compiled = clause.patterns.map(compilePath);

  return pickPattern(compiled, [...compiled.keys()], new Map(bound.map((name) => [name, null])));
};

describe('the pattern to match first', () => {
  for (const [patterns, bound, at] of [
    ['(a), (b:B)', [], 1],
    ['(a), (b {k: 1})', [], 1],
    ['(a:A), (b)-[:E]->(c)', ['c'], 1],
    ['(a), (b)', [], 0],
    // One that reads what another binds waits for it, however cheap it is to start.
    ['(b {n: a.n}), (a)', [], 1],
    ['(b:B)-[e:E WHERE e.w < a.n]->{1,2}(a), (a)', [], 1],
    ['(b {n: a.n}), (c), (a:A)', [], 2],
    // But not for a name of its own.
    ['(c), (a:A)-[:E {w: a.n}]->(b), (a)', [], 1],
    // Nothing else binds these, so there is nothing to wait for.
    ['(b {n: a.n}), (c)', ['a'], 0],
    ['(b:B WHERE EXISTS { (b)-[:E]->(m) }), (c)', [], 0],
    ['(c), (b:B WHERE EXISTS { (b)-[:E]->(m) })', [], 1],
  ] as const) {
    test(`${patterns}${bound.length > 0 ? `, with ${bound.join()} bound` : ''}`, () => {
      expect(first(patterns, bound)).toBe(at);
    });
  }
});
