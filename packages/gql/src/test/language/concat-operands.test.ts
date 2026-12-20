import { describe, expect, test } from 'bun:test';

/**
 * Item 3655: `||` compiled with plain loops and an array-free two-operand arm (`compileConcat`, `concat-expr.ts`).
 * ORACLE: the pre-3655 algorithm, restated here — every operand evaluated, then the non-null operands must be all
 * strings or all lists (else a data exception, even beside a NULL), then a NULL operand makes the result NULL. Every
 * combination of operand kinds is checked through `query()` with parameters, for two and three operands.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const g = new Graph();

const OPERANDS: Record<string, unknown> = {
  s1: 'ab',
  s2: '',
  l1: [1, 2],
  l2: [],
  nul: null,
  num: 3,
  bool: true,
};

const isNullish = (v: unknown): boolean => v === null || v === undefined;

/** The pre-3655 `||`: `'raise'` for a data exception, else the value. */
const oracle = (vals: readonly unknown[]): unknown => {
  const nonNull = vals.filter((v) => !isNullish(v));

  if (
    nonNull.length > 0 &&
    !nonNull.every((v) => typeof v === 'string') &&
    !nonNull.every((v) => Array.isArray(v))
  ) {
    return 'raise';
  }

  if (vals.some(isNullish)) {
    return null;
  }

  return typeof vals[0] === 'string' ? vals.join('') : (vals as unknown[][]).flat();
};

const run = (names: readonly string[]): unknown => {
  const params: Record<string, unknown> = {};
  names.forEach((n, i) => {
    params[`p${i}`] = OPERANDS[n];
  });

  try {
    return query(g, `RETURN ${names.map((_, i) => `$p${i}`).join(' || ')} AS x`, params)[0].x;
  } catch {
    return 'raise';
  }
};

describe('|| over every operand-kind combination (item 3655)', () => {
  const keys = Object.keys(OPERANDS);

  for (const a of keys) {
    for (const b of keys) {
      test(`${a} || ${b}`, () => {
        expect(run([a, b])).toEqual(oracle([OPERANDS[a], OPERANDS[b]]));
      });

      for (const c of ['s1', 'l1', 'nul', 'num']) {
        test(`${a} || ${b} || ${c}`, () => {
          expect(run([a, b, c])).toEqual(oracle([OPERANDS[a], OPERANDS[b], OPERANDS[c]]));
        });
      }
    }
  }

  test('not vacuous: each outcome kind occurs', () => {
    expect(run(['s1', 's1'])).toBe('abab');
    expect(run(['l1', 'l1'])).toEqual([1, 2, 1, 2]);
    expect(run(['s1', 'nul'])).toBeNull();
    expect(run(['num', 'nul'])).toBe('raise');
    expect(run(['s1', 'l1'])).toBe('raise');
  });
});
