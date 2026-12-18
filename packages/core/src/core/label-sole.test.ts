/**
 * Item 3743: `soleLabelSet` answers a one-label lookup from its own cache. It used to call `internLabelSet([label])`,
 * building a throwaway array per call, so every `labelSet` read of a single-label vertex or edge allocated one (census
 * W16 built 1.6M arrays a run). The change is answer-equivalent, so beside the identity checks this test COUNTS
 * allocations: a reverted `soleLabelSet` returns the very same sets and passes every other assertion here.
 */
import { heapStats } from 'bun:jsc';
import { describe, expect, test } from 'bun:test';

import { internLabelSet, NO_LABELS, soleLabelSet } from './label-sole.js';

describe('soleLabelSet (item 3743)', () => {
  test('is the interned one-label set, the same object every time', () => {
    const a = soleLabelSet('Person');

    expect(a).toBe(soleLabelSet('Person'));
    expect(a).toBe(internLabelSet(['Person']));
    expect([...a]).toEqual(['Person']);
    expect(a).not.toBe(NO_LABELS);
  });

  test('a label containing the separator is not confused with a two-label sequence', () => {
    const two = internLabelSet(['a', 'b']);
    const odd = soleLabelSet('a\u0000b');

    expect(odd).not.toBe(two);
    expect([...odd]).toEqual(['a\u0000b']);
    expect(soleLabelSet('a\u0000b')).toBe(odd);
  });

  test('allocates nothing per call once warm', () => {
    soleLabelSet('Warm');
    Bun.gc(true);

    const before = heapStats().objectTypeCounts.Array ?? 0;
    let hits = 0;

    for (let i = 0; i < 100_000; i += 1) {
      hits += soleLabelSet('Warm').size;
    }

    const after = heapStats().objectTypeCounts.Array ?? 0;

    expect(hits).toBe(100_000);
    // A per-call array would be ~100,000 here (measured: the reverted form allocates one each call). The bound
    // leaves room for incidental arrays the runtime creates while the loop runs.
    expect(after - before).toBeLessThan(5_000);
  });
});
