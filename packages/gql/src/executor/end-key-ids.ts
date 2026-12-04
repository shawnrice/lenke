/**
 * Item 3165: the per-END key ids item 3007's two-key count interns (`startKey` / `farKey` / `keyCount`), extracted
 * from `chain-fold-levels.ts` (at its line cap). A key that is a plain property of its own end (`a.k`, `z.k`) is read
 * straight off the vertex with `propOf`, which is what the compiled `prop` closure does after the binding write it
 * skips; any other key binds the end and runs the compiled expression.
 */
import type { Vertex } from '@lenke/core';

import type { Expr } from '../ast.js';
import type { CompiledExpr, EvalEnv } from './core.js';
import { propOf } from './values.js';

export type EndKeyIds = {
  startKey: (v: Vertex) => number;
  farKey: (v: Vertex) => number;
  keyCount: () => number;
};

const propKey = (e: Expr, v: string): string | undefined =>
  e.kind === 'prop' && e.variable === v ? e.key : undefined;

/** One end's key id: the direct property read, or the compiled expression over the bound end. */
const endKey = (
  expr: Expr,
  variable: string,
  fn: CompiledExpr,
  env: EvalEnv & { binding: Map<string, unknown> },
  internOf: (value: unknown) => number,
): ((v: Vertex) => number) => {
  const prop = propKey(expr, variable);

  if (prop !== undefined) {
    return (v) => internOf(propOf(v, prop));
  }

  return (v) => {
    env.binding.set(variable, v);

    return internOf(fn(env));
  };
};

export const endKeyIds = (
  ends: {
    start: { expr: Expr; variable: string; fn: CompiledExpr };
    far: { expr: Expr; variable: string; fn: CompiledExpr };
  },
  // The env's binding must be the WRITABLE map the caller evaluates against.
  env: EvalEnv & { binding: Map<string, unknown> },
  internOf: (value: unknown) => number,
  values: readonly unknown[],
): EndKeyIds => ({
  startKey: endKey(ends.start.expr, ends.start.variable, ends.start.fn, env, internOf),
  farKey: endKey(ends.far.expr, ends.far.variable, ends.far.fn, env, internOf),
  keyCount: () => values.length,
});
