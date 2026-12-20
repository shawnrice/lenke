/**
 * Item 3188: `V()[.hasLabel(L…)].out|in|both(T…).tail(n)…` read backwards. ORACLE: an `identity()` between the hop and
 * `tail` (the generic walk and ring). Compared POSITIONALLY: a `tail` keeps the walk's order, and within-engine
 * determinism is a contract. The fixture has self loops, two-label and unlabelled-hop edges, starts with no edges at the
 * END of the vertex order, labelled starts, and tails of 0, 1, more than one start's degree, and more than the total.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { hopTail } from '../../executor/order/hop-tail.js';
import { newContext } from '../../executor/runtime.js';
import {
  V,
  both,
  count,
  hasLabel,
  id,
  identity,
  in_,
  out,
  path,
  tail,
  toArray,
  traversal,
  values,
} from '../../index.js';

const LABELS: readonly string[][] = [['E'], ['E', 'F'], ['F'], ['E']];
const VERTEX_LABELS: readonly string[][] = [['P', 'Q'], ['R'], ['P'], ['P']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: VERTEX_LABELS[i % 4],
      properties: { n: i },
    });
  }

  // The last three vertices have no out-edges, so the backward walk must skip them.
  for (let i = 0; i < 27; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 9 === 0 && j === 0 ? `v${i}` : `v${(i * 7 + j * 5 + 2) % 30}`)!,
        labels: LABELS[(i + j) % 4],
        properties: {},
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const shape = (head: unknown[], hop: unknown, n: number, rest: unknown[], o: boolean): Plan =>
  traversal(
    V(),
    ...(head as never[]),
    hop as never,
    ...((o ? [identity()] : []) as never[]),
    tail(n),
    ...(rest as never[]),
  );

const CASES: [string, unknown[], () => unknown, number, unknown[]][] = [
  ['out(E).tail(5).values(n)', [], () => out('E'), 5, [values('n')]],
  ['out().tail(7).id() (two-label edges, untyped hop)', [], () => out(), 7, [id()]],
  ['in(F).tail(3).id()', [], () => in_('F'), 3, [id()]],
  ['both(E).tail(9).id() (self loops)', [], () => both('E'), 9, [id()]],
  ['hasLabel(Q, R).out(E).tail(4).id()', [hasLabel('Q', 'R')], () => out('E'), 4, [id()]],
  ['out(E).tail(1).values(n)', [], () => out('E'), 1, [values('n')]],
  ['out(E).tail(0).id()', [], () => out('E'), 0, [id()]],
  ['out(E).tail(500).id() (more than the walk)', [], () => out('E'), 500, [id()]],
  ['out(E).tail(6).count()', [], () => out('E'), 6, [count()]],
];

describe('a one-hop walk tail, read backwards (item 3188)', () => {
  const g = build();
  const ctxFor = (): ReturnType<typeof newContext> => newContext(false);

  for (const [name, head, hop, n, rest] of CASES) {
    test(name, () => {
      const fast = shape(head, hop(), n, rest, false);
      const oracle = shape(head, hop(), n, rest, true);

      expect(hopTail(fast, g, ctxFor)).toBeDefined();
      expect(hopTail(oracle, g, ctxFor)).toBeUndefined();
      expect(JSON.stringify(toArray(fast, g))).toBe(JSON.stringify(toArray(oracle, g)));
    });
  }

  test('a path-reading plan declines and keeps its answer', () => {
    const fast = shape([], out('E'), 3, [path()], false);
    const oracle = shape([], out('E'), 3, [path()], true);

    expect(hopTail(fast, g, () => newContext(true))).toBeUndefined();
    expect(JSON.stringify(toArray(fast, g))).toBe(JSON.stringify(toArray(oracle, g)));
  });
});

describe('a hop CHAIN tail, read backwards depth-first (item 3496)', () => {
  const g = build();
  const ctxFor = (): ReturnType<typeof newContext> => newContext(false);
  const chain = (head: unknown[], hops: unknown[], n: number, rest: unknown[], o: boolean): Plan =>
    traversal(
      V(),
      ...(head as never[]),
      ...(hops as never[]),
      ...((o ? [identity()] : []) as never[]),
      tail(n),
      ...(rest as never[]),
    );
  const CHAINS: [string, unknown[], () => unknown[], number, unknown[]][] = [
    ['out(E).out(E).tail(5).values(n)', [], () => [out('E'), out('E')], 5, [values('n')]],
    ['out().out().tail(11).id() (dead-end middles)', [], () => [out(), out()], 11, [id()]],
    ['out().in(F).both(E).tail(8).id()', [], () => [out(), in_('F'), both('E')], 8, [id()]],
    ['hasLabel(Q).out().out().tail(4).id()', [hasLabel('Q')], () => [out(), out()], 4, [id()]],
    ['out().out().tail(0).id()', [], () => [out(), out()], 0, [id()]],
    ['out().out().tail(900).id() (more than the walk)', [], () => [out(), out()], 900, [id()]],
    ['out().out().out().tail(6).count()', [], () => [out(), out(), out()], 6, [count()]],
  ];

  for (const [name, head, hops, n, rest] of CHAINS) {
    test(name, () => {
      const fast = chain(head, hops(), n, rest, false);
      const oracle = chain(head, hops(), n, rest, true);

      expect(hopTail(fast, g, ctxFor)).toBeDefined();
      expect(hopTail(oracle, g, ctxFor)).toBeUndefined();
      expect(JSON.stringify(toArray(fast, g))).toBe(JSON.stringify(toArray(oracle, g)));
    });
  }

  test("the chain tail is the FULL walk's last five, and they are not all one vertex", () => {
    const fast = toArray(chain([], [out(), out()], 5, [id()], false), g);
    const whole = toArray(traversal(V(), out(), out(), id()), g);

    expect(whole.length).toBeGreaterThan(50);
    expect(JSON.stringify(fast)).toBe(JSON.stringify(whole.slice(-5)));
    expect(new Set(fast).size).toBeGreaterThan(1);
  });
});
