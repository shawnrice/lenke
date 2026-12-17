// `math(expr)` — evaluate a tiny infix arithmetic expression. Supports numeric
// literals, parens, `+ - * / % ^`, unary `- +`, the constants `pi`/`e`, a set of
// math functions (`sin`, `cos`, …, `pow`, `log`, `atan2`), the identifier `_`
// (the current traverser value), and other identifiers referencing `as_`-bound
// labels. Operands are projected by the `.by(...)` modulator(s) in
// first-appearance order, cycling — so `math('a + b').by('age')` sums the `age`
// of the values tagged `a` and `b`.

import { mathSign } from '@lenke/core';
import type { Graph } from '@lenke/core';
import { ErrorCode, LenkeError } from '@lenke/errors';

import type { By, Step } from '../ast.js';
import {
  evalBy,
  extend,
  gremlinTypeName,
  isEdge,
  isVertex,
  NO_VALUE,
  recallTag,
  type RunContext,
  type Traverser,
} from './runtime.js';

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;

// The distinct *operand* identifiers in `expr`, in first-appearance order. Used
// to map `by()` modulators to operands (TinkerPop cycles them in this order).
// An identifier immediately followed by `(` (whitespace allowed) is a function
// call, not an operand, and is excluded — so it neither consumes a by()
// modulator nor is looked up as an unbound tag. Mirrors the variable handling in
// `gremlin::Parser::parse_math_inner`.
export const mathVars = (expr: string): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const m of expr.matchAll(IDENT)) {
    let j = (m.index ?? 0) + m[0].length;

    while (j < expr.length && /\s/.test(expr[j])) {
      j++;
    }

    if (expr[j] === '(') {
      continue; // function name — not an operand variable
    }

    if (!seen.has(m[0])) {
      seen.add(m[0]);
      out.push(m[0]);
    }
  }

  return out;
};

// Numeric constants recognized in `math()` (mXparser's `pi`/`e`). Only used when
// the name is not shadowed by a bound variable — the parser resolves first.
const MATH_CONSTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

// `math()` `signum`: -1 | 0 | 1 with NaN passing through. Matches the GQL `sign`
// kernel (NOT `Math.sign`, whose signed-zero result diverges) and native.

// Dispatch a `math()` function call. `b` is defined for the 2-arg forms. Every
// op is the SAME underlying primitive the GQL kernel uses (`Math.sin`/`**`/…),
// so `math()` stays bit-identical to GQL and to the native twin. Arity mismatch
// → `undefined` (fault). Note: `log(base, value)` and `ln` (natural) follow GQL
// naming; TinkerPop/mXparser spells natural log `log`.
const UNARY_FN: Record<string, (n: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  sqrt: Math.sqrt,
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  exp: Math.exp,
  ln: Math.log,
  log10: Math.log10,
  signum: mathSign,
};

const BINARY_FN: Record<string, (a: number, b: number) => number> = {
  atan2: (y, x) => Math.atan2(y, x),
  pow: (x, y) => x ** y,
  log: (base, value) => Math.log(value) / Math.log(base),
};

const mathCall = (name: string, a: number, b: number | undefined): number | undefined => {
  if (b !== undefined) {
    return BINARY_FN[name]?.(a, b);
  }

  return UNARY_FN[name]?.(a);
};

// Every malformed-`math()` fault carries ONE code — `InvalidValue` — matching
// `gremlin::Parser::parse_math`, which maps EVERY math() failure — unknown function,
// unknown variable, malformed expression — to E_INVALID_VALUE. Byte-identical error
// codes are part of cross-engine parity, so this must NOT diverge (an earlier
// `Unsupported` here broke it on the bare `sin _` form).
const mathFault = (msg: string): LenkeError =>
  new LenkeError(`math: ${msg}`, { code: ErrorCode.InvalidValue });

/**
 * A `math()` variable's value, which must be a NUMBER: TinkerPop 3.7.3 raises `The variable _ for math() step must
 * resolve to a Number` on a null, a string or a boolean (owner ruling 2026-12-17), where this engine once read
 * `Number(v)` — a stored null as 0, a string as NaN. The native twin is `_gremlin_math_num` (`exec/scalar.rs`).
 */
export const mathNumber = (name: string, v: unknown): number => {
  if (typeof v !== 'number') {
    throw mathFault(
      `The variable ${name} for math() step must resolve to a Number (got ${gremlinTypeName(v)})`,
    );
  }

  return v;
};

/** Item 3619: the identity `by` a bare `math()` operand reads, shared rather than built per operand read. */
const IDENTITY_MATH_BY: By = { kind: 'identity' };

export const mathStep = function* (
  stream: Iterable<Traverser<unknown>>,
  step: Extract<Step, { kind: 'math' }>,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  const bys = step.bys ?? [];
  const vars = mathVars(step.expr);
  const byFor = (name: string): By =>
    bys.length > 0 ? bys[vars.indexOf(name) % bys.length] : IDENTITY_MATH_BY;
  // Item 3619: ONE `resolve`, reading the CURRENT traverser, not a closure built per traverser (census AT5
  // `hasLabel(Q).values(n).math(_ * 2).sum()`: a function and its scope per value). `evalMath` calls it synchronously,
  // before the `yield`, and never keeps it, so the traverser it reads is always the one being evaluated.
  let t: Traverser<unknown> = undefined as unknown as Traverser<unknown>;
  // A `by()` that produced NOTHING (an absent property) drops the traverser (TinkerPop answers `[]`), and that wins
  // over a non-number elsewhere in the same expression, so the raise waits until every variable has been read.
  let dropped = false;
  let notNumber: string | undefined;
  let notNumberValue: unknown;

  // Resolve an operand name to a number, or `undefined` when unbound (the
  // parser may then fall back to a constant, else fault). `_` is the current
  // value; any other name is an as_-bound tag.
  const resolve = (name: string): number | undefined => {
    let base: unknown;

    if (name === '_') {
      base = t.value;
    } else {
      // A named variable resolves against a path tag first; failing that — TinkerPop's
      // MathStep scoping — the current traverser's ENTRY at that key when it is a Map
      // (`group()` row) or a plain object (`project()` row). So
      // `project('a','b')…math('a + b')` reads the projected values. Elements are NOT
      // scanned (an element property is read via `_` + `by`, not a bare name).
      const r = recallTag(t.tags, name, 'last');

      if (r.ok) {
        base = r.value;
      } else if (t.value instanceof Map && t.value.has(name)) {
        base = t.value.get(name);
      } else if (
        t.value !== null &&
        typeof t.value === 'object' &&
        !Array.isArray(t.value) &&
        !isVertex(t.value) &&
        !isEdge(t.value) &&
        Object.hasOwn(t.value, name)
      ) {
        base = (t.value as Record<string, unknown>)[name];
      } else {
        return undefined;
      }
    }

    const v = evalBy(byFor(name), base, graph, ctx);

    if (v === NO_VALUE) {
      dropped = true;

      return Number.NaN;
    }

    if (typeof v !== 'number') {
      if (notNumber === undefined) {
        notNumber = name;
        notNumberValue = v;
      }

      // NaN, not 0: a 0 would trip the division-by-zero fault before the raise this variable owes.
      return Number.NaN;
    }

    return v;
  };

  for (const current of stream) {
    t = current;
    dropped = false;
    notNumber = undefined;

    const value = evalMath(step.expr, resolve);

    if (dropped) {
      continue;
    }

    if (notNumber !== undefined) {
      mathNumber(notNumber, notNumberValue);
    }

    yield extend(t, value);
  }
};

// Recursive-descent parser for the `math()` grammar. Precedence, loosest to
// tightest (mXparser / TinkerPop): `+ -` < `* / %` < `^` (right-assoc) < unary
// `- +` < primary. Primary = numeric literal, parenthesized expr, `name(args)`
// function call, bare/juxtaposition unary application (`sin _`), constant
// (`pi`/`e`), or an identifier resolved via `resolve` (variables win over
// constants and function names). Every fault throws `InvalidValue` — the SAME
// code the native `MathP` raises. A faithful twin of the native `MathP`.
type MathNode = (resolve: (name: string) => number | undefined) => number;

/** Abandons a compile: the caller keeps the interleaved parser. */
const notCompiled = (): never => {
  throw new SyntaxError('not compiled');
};

/**
 * THE PARSE, ONCE PER EXPRESSION, FOR EXPRESSIONS WHOSE ONLY NAME IS `_` (item 2904).
 *
 * `evalMath` parses and evaluates in ONE pass, per traverser. At three hops that re-parsed `_ + 1`
 * 3.2M times: 74% of `values(k).math('_ + 1').sum()`'s 953 ms was the parser (`skip` alone 32%).
 *
 * It cannot be compiled in general, because the interleaved parser resolves each identifier AS it
 * parses. A name that resolves (an `as_` tag, a projected key) is a VARIABLE; otherwise it may be a
 * function call, a juxtaposed unary function or a constant. So the tree's SHAPE can depend on the
 * traverser. With `_` as the ONLY identifier it cannot: `_` always resolves (to the current value,
 * which must be a number). The tree is fixed, and this builds it once.
 *
 * The closures keep the interleaved evaluator's ORDER: left operand, then right, then the zero check,
 * and one `resolve('_')` per occurrence, left to right. The faults are the same ones (division by
 * zero) at the same points. Anything that does not compile — another name, a syntax error, a bad
 * literal — returns `null` and keeps the interleaved path. A malformed expression therefore reports
 * exactly what it did before, in the order it did before.
 */
const compileMath = (expr: string): MathNode | null => {
  // Every identifier must be `_`; any other name can change the parse per traverser.
  for (const m of expr.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    if (m[0] !== '_') {
      return null;
    }
  }

  let pos = 0;
  const peek = (): string => expr[pos] ?? '';
  const skip = (): void => {
    while (pos < expr.length && /\s/.test(expr[pos])) {
      pos++;
    }
  };
  const primary = (): MathNode => {
    skip();
    const ch = peek();

    if (ch === '(') {
      pos++;
      const inner = add();
      skip();

      if (peek() !== ')') {
        notCompiled();
      }

      pos++;

      return inner;
    }

    if (ch === '_') {
      pos++;

      // `_(…)` would make the parser read a call after a resolved variable: leave it to it.
      skip();

      if (peek() === '(') {
        notCompiled();
      }

      return (resolve) => {
        const v = resolve('_');

        if (v === undefined) {
          throw mathFault(`unbound variable '_' in '${expr}'`);
        }

        return v;
      };
    }

    const start = pos;

    while (pos < expr.length && /[0-9.]/.test(expr[pos])) {
      pos++;
    }

    if (start === pos) {
      notCompiled();
    }

    const n = Number(expr.slice(start, pos));

    if (Number.isNaN(n)) {
      notCompiled();
    }

    return () => n;
  };
  const unary = (): MathNode => {
    skip();
    const ch = peek();

    if (ch === '-') {
      pos++;
      const inner = unary();

      return (resolve) => -inner(resolve);
    }

    if (ch === '+') {
      pos++;

      return unary();
    }

    return primary();
  };
  const power = (): MathNode => {
    const base = unary();
    skip();

    if (peek() === '^') {
      pos++;
      const exponent = power();

      return (resolve) => {
        const b = base(resolve);

        return b ** exponent(resolve);
      };
    }

    return base;
  };
  const mul = (): MathNode => {
    let left = power();
    skip();

    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = peek();
      pos++;
      const l = left;
      const r = power();

      if (op === '*') {
        left = (resolve) => {
          const a = l(resolve);

          return a * r(resolve);
        };
      } else {
        const divide = op === '/';

        left = (resolve) => {
          const a = l(resolve);
          const b = r(resolve);

          if (b === 0) {
            throw mathFault('division by zero');
          }

          return divide ? a / b : a % b;
        };
      }

      skip();
    }

    return left;
  };
  const add = (): MathNode => {
    let left = mul();
    skip();

    while (peek() === '+' || peek() === '-') {
      const minus = peek() === '-';
      pos++;
      const l = left;
      const r = mul();

      left = (resolve) => {
        const a = l(resolve);
        const b = r(resolve);

        return minus ? a - b : a + b;
      };
      skip();
    }

    return left;
  };

  try {
    const root = add();
    skip();

    return pos < expr.length ? null : root;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }

    throw error;
  }
};

/** Compiled `_`-only expressions, by text; `null` records "keep the interleaved parser". Bounded. */
const compiledMath = new Map<string, MathNode | null>();
const MAX_COMPILED_MATH = 256;

const compiledFor = (expr: string): MathNode | null => {
  const hit = compiledMath.get(expr);

  if (hit !== undefined) {
    return hit;
  }

  if (compiledMath.size >= MAX_COMPILED_MATH) {
    compiledMath.clear();
  }

  const built = compileMath(expr);
  compiledMath.set(expr, built);

  return built;
};

/**
 * The INTERLEAVED parser-evaluator: parses `expr` and evaluates it in one pass, resolving each name as
 * it is read. Exported for the differential test against `compileMath`, and used directly for every
 * expression that does not compile.
 */
export const evalMathInterleaved = (
  expr: string,
  resolve: (name: string) => number | undefined,
): number => {
  let pos = 0;
  const peek = (): string => expr[pos] ?? '';
  const skip = () => {
    while (pos < expr.length && /\s/.test(expr[pos])) {
      pos++;
    }
  };
  const parsePrimary = (): number => {
    skip();
    const ch = peek();

    if (ch === '(') {
      pos++;
      const v = parseAdd();
      skip();

      if (peek() !== ')') {
        throw mathFault(`expected ')' in ${expr}`);
      }

      pos++;

      return v;
    }

    // Identifier: variable (`_`/as_-bound), function call, or constant.
    if (/[A-Za-z_]/.test(ch)) {
      const idStart = pos;

      while (pos < expr.length && /[A-Za-z0-9_]/.test(expr[pos])) {
        pos++;
      }

      const name = expr.slice(idStart, pos);

      // Variables win over constants and function names.
      const v = resolve(name);

      if (v !== undefined) {
        return v;
      }

      // Function call: identifier immediately followed by `(`.
      skip();

      if (peek() === '(') {
        pos++; // consume '('
        const a = parseAdd();
        skip();
        let b: number | undefined;

        if (peek() === ',') {
          pos++;
          b = parseAdd();
          skip();
        }

        if (peek() !== ')') {
          throw mathFault(`expected ')' in ${expr}`);
        }

        pos++;
        const r = mathCall(name, a, b);

        if (r === undefined) {
          throw mathFault(`unknown function '${name}' in ${expr}`);
        }

        return r;
      }

      // Bare/juxtaposition form (TinkerPop): a unary function name NOT followed
      // by `(` applies to the next unary expression. Binds tighter than binary
      // ops (`sin _ + 1` == `(sin _) + 1`) and chains right-associatively
      // (`sin cos _` == `sin(cos(_))`); the unary arg also allows a leading sign
      // (`abs -3` == `abs(-3)`). Multi-arg functions still require parens
      // (handled above), so they fall through here to a fault.
      const fn = UNARY_FN[name];

      if (fn) {
        return fn(parseUnary());
      }

      // Unshadowed constant (`pi`/`e`), else an unbound identifier (fault).
      const c = MATH_CONSTS[name];

      if (c !== undefined) {
        return c;
      }

      throw mathFault(`unbound variable '${name}' in '${expr}'`);
    }

    // Number literal (a leading sign is handled by `parseUnary`).
    const start = pos;

    while (pos < expr.length && /[0-9.]/.test(expr[pos])) {
      pos++;
    }

    if (start === pos) {
      throw mathFault(`unexpected '${ch}' in ${expr}`);
    }

    const lit = expr.slice(start, pos);
    const n = Number(lit);

    if (Number.isNaN(n)) {
      throw mathFault(`bad number '${lit}' in ${expr}`);
    }

    return n;
  };
  const parseUnary = (): number => {
    skip();
    const ch = peek();

    if (ch === '-') {
      pos++;

      return -parseUnary();
    }

    if (ch === '+') {
      pos++;

      return parseUnary();
    }

    return parsePrimary();
  };
  const parsePower = (): number => {
    // Unary binds tighter than `^` (mXparser): `-2 ^ 2` == `(-2) ^ 2` == 4.
    const base = parseUnary();
    skip();

    if (peek() === '^') {
      pos++;

      // Right-associative: `2 ^ 3 ^ 2` == `2 ^ (3 ^ 2)` == 512.
      return base ** parsePower();
    }

    return base;
  };
  const parseMul = (): number => {
    let left = parsePower();
    skip();

    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = peek();
      pos++;
      const right = parsePower();

      if (op === '*') {
        left *= right;
      } else if (op === '/') {
        // Division by zero is a loud error, matching the native engine and GQL's own
        // arithmetic (both throw E_INVALID_VALUE) — not a silent Infinity that egress
        // then renders as null. Keeps `math()` byte-identical across engines.
        if (right === 0) {
          throw mathFault('division by zero');
        }

        left /= right;
      } else {
        if (right === 0) {
          throw mathFault('division by zero');
        }

        left %= right;
      }

      skip();
    }

    return left;
  };
  const parseAdd = (): number => {
    let left = parseMul();
    skip();

    while (peek() === '+' || peek() === '-') {
      const op = peek();
      pos++;
      const right = parseMul();
      left = op === '+' ? left + right : left - right;
      skip();
    }

    return left;
  };
  const result = parseAdd();
  skip();

  if (pos < expr.length) {
    throw mathFault(`trailing input '${expr.slice(pos)}' in ${expr}`);
  }

  return result;
};

/** For the differential test: does `expr` take the compiled path? */
export const mathCompilesForTest = (expr: string): boolean => compiledFor(expr) !== null;

export const evalMath = (expr: string, resolve: (name: string) => number | undefined): number => {
  const compiled = compiledFor(expr);

  return compiled === null ? evalMathInterleaved(expr, resolve) : compiled(resolve);
};
