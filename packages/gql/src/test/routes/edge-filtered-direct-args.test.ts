import { describe, expect, test } from 'bun:test';

/**
 * Item 3409: the edge-filtered grouped aggregate (item 3286) reads a bare-property aggregate argument straight off its
 * end (`directArgs` / `stepDirect`). That is answer-equivalent to the compiled path, so the DECISION is pinned here;
 * the answers are pinned by `edge-filtered-grouped-aggregate.test.ts` (which catches a wrong end, a dropped null skip
 * and a flipped direction).
 */
import { directArgs } from '../../executor/aggregate/edge-filtered-grouped-count.js';

const prop = (variable: string, key: string) => ({ kind: 'prop', variable, key });
const fold = (argExpr: unknown) => ({ kind: 'fold', out: 'x', argExpr }) as never;
const rows = { kind: 'rows', out: '' } as never;

describe('directArgs (item 3409)', () => {
  test('a bare property of either end is direct, with its end', () => {
    expect(directArgs([rows, fold(prop('b', 'n')), fold(prop('a', 'k'))], 'a', 'b')).toEqual([
      undefined,
      { far: true, key: 'n' },
      { far: false, key: 'k' },
    ]);
  });

  test('any other argument turns the whole walk back to the compiled path', () => {
    expect(
      directArgs([fold(prop('b', 'n')), fold({ kind: 'var', name: 'b' })], 'a', 'b'),
    ).toBeNull();
    expect(directArgs([fold(prop('e', 'w'))], 'a', 'b')).toBeNull();
  });
});
