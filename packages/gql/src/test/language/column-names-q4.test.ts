import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';
import { tokenize } from '../../lexer.js';

/**
 * Owner ruling Q4 (item 3712), the TS-only halves. The cross-engine contract is in
 * `native/src/test/rulings/column-names-source-text-q4.test.ts`.
 *
 * AUTO-PARAMETERIZATION REWRITES THE TEXT, so a name built from the parsed text would read
 * `$__ap0`, and because the lifted text is shared by every literal value it would also be the SAME
 * name for `> 1` and `> 2`. `query` therefore parses the original text whenever a generated name
 * quotes a lifted literal.
 */
const g = new Graph();

g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
g.addVertex({ id: 'b', labels: ['P'], properties: { k: 3 } });

describe('a name never quotes an auto-parameterized literal', () => {
  test('two literal values give two names and two answers, repeatedly', () => {
    for (let rep = 0; rep < 3; rep += 1) {
      const one = query(g, 'MATCH (z:P) RETURN count(CASE WHEN z.k > 1 THEN 1 END)');
      const two = query(g, 'MATCH (z:P) RETURN count(CASE WHEN z.k > 2 THEN 1 END)');
      const zero = query(g, 'MATCH (z:P) RETURN count(CASE WHEN z.k > 5 THEN 1 END)');

      expect(one).toStrictEqual([{ 'count(CASE WHEN z.k > 1 THEN 1 END)': 1 }]);
      expect(two).toStrictEqual([{ 'count(CASE WHEN z.k > 2 THEN 1 END)': 1 }]);
      expect(zero).toStrictEqual([{ 'count(CASE WHEN z.k > 5 THEN 1 END)': 0 }]);
    }
  });

  test('a literal OUTSIDE any generated name still lifts (only the naming case falls back)', () => {
    // An aliased item: nothing is named after the literal, so the lifted text is used and shared.
    expect(query(g, 'MATCH (z:P) WHERE z.k > 2 RETURN count(*) AS c')).toStrictEqual([{ c: 1 }]);
    expect(query(g, 'MATCH (z:P) WHERE z.k > 0 RETURN count(*)')).toStrictEqual([
      { 'count(*)': 2 },
    ]);
  });

  test('a user parameter is named as written', () => {
    expect(query(g, 'MATCH (z:P) RETURN z.k + $d', { d: 1 })).toStrictEqual([
      { 'z.k + $d': 2 },
      { 'z.k + $d': 4 },
    ]);
  });
});

describe('the lexer reports each token end', () => {
  test('ends exclude trailing whitespace and comments', () => {
    const src = "RETURN  upper( 'x' ) -- c\n, 1/* c */";
    const ends: number[] = [];
    const tokens = tokenize(src, ends);

    expect(ends).toHaveLength(tokens.length);

    for (const [i, t] of tokens.entries()) {
      if (t.type !== 'eof') {
        expect(/^\s/u.test(src.slice(t.pos, ends[i]))).toBe(false);
        expect(/\s$/u.test(src.slice(t.pos, ends[i]))).toBe(false);
      }
    }

    expect(tokens.map((t, i) => src.slice(t.pos, ends[i]))).toEqual([
      'RETURN',
      'upper',
      '(',
      "'x'",
      ')',
      ',',
      '1',
      '',
    ]);
  });
});

describe('the name is the written text, without what follows it', () => {
  const keys = (q: string): string[] => Object.keys(query(g, q)[0] ?? {});

  test('whitespace before the next token is not part of the name', () => {
    expect(keys('RETURN 1 + 2 , 3 + 4  ')).toEqual(['1 + 2', '3 + 4']);
    expect(keys('MATCH (z:P) RETURN count(*)\n\t ORDER BY count(*)')).toEqual(['count(*)']);
  });

  test('a comment after the item is not part of the name', () => {
    expect(keys('RETURN 1 + 2 -- trailing\n, 3 + 4 /* block */')).toEqual(['1 + 2', '3 + 4']);
    expect(keys('RETURN 1 + 2 // line')).toEqual(['1 + 2']);
  });

  test('a comment marker inside a string literal stays in the name', () => {
    expect(keys("RETURN 'a--b' || 'c'")).toEqual(["'a--b' || 'c'"]);
  });
});

describe('a set operation takes the first arm names, positionally', () => {
  test('every row carries the first arm names', () => {
    expect(query(g, 'RETURN 1 AS a UNION RETURN 2 AS b')).toStrictEqual([{ a: 1 }, { a: 2 }]);
    expect(query(g, 'RETURN 1 + 1 UNION ALL RETURN 3')).toStrictEqual([
      { '1 + 1': 2 },
      { '1 + 1': 3 },
    ]);
  });
});
