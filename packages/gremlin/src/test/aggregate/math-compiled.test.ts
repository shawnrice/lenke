/**
 * Item 2904 — `math()` expressions whose only name is `_` are parsed ONCE and evaluated as a closure tree.
 *
 * DIFFERENTIAL against the interleaved parser-evaluator they replace, which is still in the file and
 * still serves every other expression. For each generated expression and each `_` value, both must give
 * the same number (`Object.is`, so NaN and -0 count), or throw the same message, AND call `resolve` the
 * same number of times in the same order. A malformed expression must not compile at all, so its error
 * stays the interleaved parser's.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { evalMath, evalMathInterleaved, mathCompilesForTest } from '../../executor/misc.js';
import { V, as_, math, out, sum, toArray, traversal, values } from '../../index.js';

let seed = 0x2904;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

const ws = (): string => [' ', '', '  ', '\t'][rnd(4)];
const lit = (): string => ['0', '1', '2', '3.5', '0.25', '10', '7'][rnd(7)];

const gen = (depth: number): string => {
  if (depth <= 0) {
    return rnd(2) === 0 ? '_' : lit();
  }

  switch (rnd(6)) {
    case 0:
      return `${gen(depth - 1)}${ws()}${['+', '-', '*', '/', '%', '^'][rnd(6)]}${ws()}${gen(depth - 1)}`;
    case 1:
      return `(${ws()}${gen(depth - 1)}${ws()})`;
    case 2:
      return `-${gen(depth - 1)}`;
    case 3:
      return `+${ws()}${gen(depth - 1)}`;
    default:
      return rnd(2) === 0 ? '_' : lit();
  }
};

type Outcome = { value?: number; error?: string; calls: string[] };

const run = (
  f: (expr: string, resolve: (name: string) => number | undefined) => number,
  expr: string,
  x: number,
): Outcome => {
  const calls: string[] = [];
  const resolve = (name: string): number | undefined => {
    calls.push(name);

    return name === '_' ? x : undefined;
  };

  try {
    return { value: f(expr, resolve), calls };
  } catch (error) {
    return { error: (error as Error).message, calls };
  }
};

const same = (a: Outcome, b: Outcome): boolean =>
  a.error === b.error &&
  a.calls.join(',') === b.calls.join(',') &&
  (a.error !== undefined || Object.is(a.value, b.value));

describe('compiled _-only math (item 2904)', () => {
  const XS = [0, 1, -2.5, 3, Number.NaN, 1e300, -0, 0.1];

  test('2,000 generated expressions × 8 values: compiled == interleaved, incl. faults and resolve order', () => {
    let compiled = 0;
    let faulted = 0;

    for (let i = 0; i < 2000; i += 1) {
      const expr = gen(1 + rnd(4));

      if (mathCompilesForTest(expr)) {
        compiled += 1;
      }

      for (const x of XS) {
        const want = run(evalMathInterleaved, expr, x);
        const got = run(evalMath, expr, x);

        if (want.error !== undefined) {
          faulted += 1;
        }

        if (!same(got, want)) {
          throw new Error(`${expr} @ ${x}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
        }
      }
    }

    // Not vacuous: most well-formed expressions compile, and division by zero is exercised.
    expect(compiled).toBeGreaterThan(1500);
    expect(faulted).toBeGreaterThan(100);
  });

  test('malformed or non-`_` expressions do NOT compile, and keep the interleaved errors', () => {
    for (const expr of [
      '_ +',
      '(_ + 1',
      '_ + 1)',
      '_(1)',
      '1..2',
      'a + _',
      'sin _',
      'pi * _',
      '_ _',
      '',
    ]) {
      expect(mathCompilesForTest(expr)).toBe(false);

      for (const x of [0, 2]) {
        expect(same(run(evalMath, expr, x), run(evalMathInterleaved, expr, x))).toBe(true);
      }
    }
  });

  test('end to end: a tagged name still resolves (the interleaved path), and `_` compiles', () => {
    const g = new Graph();

    for (let i = 0; i < 6; i += 1) {
      g.addVertex({ id: `v${i}`, labels: ['T'], properties: { k: i } });
    }

    for (let i = 0; i < 6; i += 1) {
      g.addEdge({
        id: `e${i}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i + 1) % 6}`)!,
        labels: ['E'],
        properties: {},
      });
    }

    expect(
      toArray(traversal(V(), out('E'), values('k'), math('_ * 2 + 1'), sum()), g),
    ).toStrictEqual([36]);
    expect(toArray(traversal(V(), values('k'), as_('a'), math('a + _'), sum()), g)).toStrictEqual([
      30,
    ]);
  });
});
