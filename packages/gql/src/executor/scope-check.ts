/**
 * Compile-time scope validation: a name that nothing has bound at that point is an ERROR, as in the native engine,
 * and not a silent null, which would hide a typo. It reads the AST, so a query is refused whatever its rows. The same
 * walk marks the subqueries that read their row (`markIfCorrelated`).
 */
import { ErrorCode, LenkeError } from '@lenke/errors';

import type {
  Clause,
  Expr,
  NodePattern,
  PathPattern,
  Projection,
  RelPattern,
  ReturnItem,
  Segment,
} from '../ast.js';
import { readsBeforeWalk } from '../pattern-conditions.js';
import { procedureSpec } from './clauses.js';
import { collectSegmentVars, correlatedSubqueries, patternVars } from './core.js';
import { freePredicateVars, patternBoundVars, subqueryOuterReads } from './expr-analysis.js';

const scopeError = (name: string): never => {
  throw new LenkeError(`variable \`${name}\` is not defined`, { code: ErrorCode.Syntax });
};

// The name a projection item publishes: its explicit alias, or — for a bare variable /
// property access — that variable / key; a complex unaliased item names nothing here.
const itemOutputName = (item: ReturnItem): string | undefined => {
  if (item.alias !== undefined) {
    return item.alias;
  }

  if (item.expr.kind === 'var') {
    return item.expr.name;
  }

  if (item.expr.kind === 'prop') {
    return item.expr.key;
  }

  return undefined;
};

// The output column names a projection publishes (the scope AFTER a `WITH`): `*` carries
// the incoming scope forward, plus each item's published name.
const projectionNames = (proj: Projection, incoming: ReadonlySet<string>): Set<string> => {
  const out = new Set<string>(proj.star ? incoming : []);

  for (const item of proj.items) {
    const name = itemOutputName(item);

    if (name !== undefined) {
      out.add(name);
    }
  }

  return out;
};

// A copy of `scope` with `extra` added.
const extendedScope = (scope: ReadonlySet<string>, extra: Iterable<string>): Set<string> => {
  const out = new Set(scope);

  for (const v of extra) {
    out.add(v);
  }

  return out;
};

// The direct sub-expressions of `expr` — the generic recursion for kinds that only
// CONTAIN expressions. The reference kinds (`var`/`prop`/…) and the scope-introducing
// kinds (subqueries, `letIn`) are handled explicitly in `checkExprScope`.
const childExprs = (expr: Expr): readonly Expr[] => {
  switch (expr.kind) {
    case 'list':
    case 'concat':
    case 'and':
    case 'or':
    case 'xor':
      return expr.items;
    case 'record':
      return expr.fields.map((f) => f.value);
    case 'func':
    case 'graphPred':
      return expr.args;
    case 'index':
      return [expr.base, expr.index];
    case 'field':
      return [expr.base];
    case 'neg':
    case 'not':
    case 'isNull':
    case 'isTruth':
    case 'isLabeled':
    case 'isTyped':
      return [expr.expr];
    case 'compare':
      return [expr.left, expr.right];
    case 'arith':
      return [expr.head, ...expr.tail.map(([, e]) => e)];
    case 'in':
      return [expr.expr, expr.list];
    case 'case':
      return [
        ...(expr.subject ? [expr.subject] : []),
        ...expr.whens.flatMap((w) => [w.when, w.then]),
        ...(expr.elseExpr ? [expr.elseExpr] : []),
      ];
    default:
      return [];
  }
};

// Throw on any variable / property reference in `expr` whose base name is not in `scope`.
// Sub-queries (`EXISTS`/`COUNT`/`VALUE {…}`) are correlated — the outer scope stays visible
// and their own pattern variables are added; `letIn` binds its locals for the body.
/**
 * Mark a subquery that reads any name bound AROUND it.
 *
 * Every name the body mentions is needed, not just its free ones: `freePredicateVars` counts a
 * body's own pattern variables as bound, so the correlated `COUNT { (u)-[:T]->(x) }` has no free
 * variables by that reckoning — `u` is a pattern variable there exactly as `x` is. Using the
 * free set alone treated correlated subqueries as constant and broke 90 tests at once.
 */
const markIfCorrelated = (
  expr: Extract<Expr, { kind: 'exists' | 'countSubquery' | 'valueSubquery' }>,
  scope: ReadonlySet<string>,
): void => {
  const mentioned = freePredicateVars(expr);

  for (const p of expr.patterns) {
    patternBoundVars(p, mentioned);
  }

  // Item 3296: record exactly which outer names this subquery reads, for `freePredicateVars`.
  const outer = new Set([...mentioned].filter((name) => scope.has(name)));

  subqueryOuterReads.set(expr, outer);

  if (outer.size > 0) {
    correlatedSubqueries.add(expr);
  }
};

/**
 * The conditions written INSIDE patterns. Left to right, like the walk: an element's condition sees what is bound before
 * it and itself (plus every other pattern of the list, which the planner orders). `scope` holds all of the patterns'
 * variables already. Without this pass a subquery in an inline `WHERE` was never marked as reading its row, so
 * `MATCH (b WHERE EXISTS { (b)-[:E]->() })` was answered once and the answer reused for every `b` (item 3778).
 */
const checkPatternScope = (
  patterns: readonly PathPattern[],
  scope: ReadonlySet<string>,
  /** The names these patterns are the first to bind. */
  fresh: readonly string[],
): void => {
  for (const p of patterns) {
    const visible = new Set(scope);

    // A selector's pattern keeps every name visible: it is not read strictly left to right.
    if (p.selector === undefined || p.selector === 'walk') {
      const own = new Set<string>();
      patternBoundVars(p, own);

      for (const name of fresh) {
        if (own.has(name)) {
          visible.delete(name);
        }
      }
    }

    const check = (el: NodePattern | RelPattern): void => {
      if (el.variable !== undefined) {
        visible.add(el.variable);
      }

      for (const c of el.properties ?? []) {
        checkExprScope(c.value, visible);
      }

      if (el.where) {
        checkExprScope(el.where, visible);
      }
    };

    check(p.start);

    for (const seg of p.segments) {
      if (seg.rel.quantifier !== undefined) {
        // Its conditions are tested during the walk, which another pattern's names are bound before.
        const elsewhere = patternVars(patterns.filter((other) => other !== p));

        for (const name of readsBeforeWalk(p)) {
          if (elsewhere.includes(name)) {
            visible.add(name);
          }
        }
      }

      if (seg.hopFrom !== undefined || seg.nested !== undefined) {
        // A repeated sub-path: its own variables see each other.
        const inner: string[] = [];
        collectSegmentVars({ ...seg, node: {} }, inner);

        for (const name of inner) {
          visible.add(name);
        }
      }

      checkSegment(seg, check);

      if (seg.subpathWhere) {
        checkExprScope(seg.subpathWhere, visible);
      }
    }
  }
};

/** Every node and edge of a segment, the repeated sub-path's included. */
const checkSegment = (seg: Segment, check: (el: NodePattern | RelPattern) => void): void => {
  if (seg.hopFrom) {
    check(seg.hopFrom);
  }

  if (seg.nested) {
    checkSegment(seg.nested, check);
  }

  check(seg.rel);

  if (seg.hopTo) {
    check(seg.hopTo);
  }

  for (const inner of seg.unitRest ?? []) {
    checkSegment(inner, check);
  }

  check(seg.node);
};

/** The scope inside a subquery's pattern, whose own conditions are checked on the way. */
const subqueryScope = (
  patterns: readonly PathPattern[],
  scope: ReadonlySet<string>,
): ReadonlySet<string> => {
  const vars = patternVars(patterns);
  const inner = extendedScope(scope, vars);

  checkPatternScope(
    patterns,
    inner,
    vars.filter((v) => !scope.has(v)),
  );

  return inner;
};

const checkExprScope = (expr: Expr, scope: ReadonlySet<string>): void => {
  switch (expr.kind) {
    case 'var':
      if (!scope.has(expr.name)) {
        scopeError(expr.name);
      }

      return;
    case 'prop':
    case 'property_exists':
      if (!scope.has(expr.variable)) {
        scopeError(expr.variable);
      }

      return;
    case 'exists':
    case 'countSubquery': {
      markIfCorrelated(expr, scope);

      const inner = subqueryScope(expr.patterns, scope);

      if (expr.where) {
        checkExprScope(expr.where, inner);
      }

      return;
    }
    case 'valueSubquery': {
      markIfCorrelated(expr, scope);

      const inner = subqueryScope(expr.patterns, scope);

      if (expr.where) {
        checkExprScope(expr.where, inner);
      }

      checkExprScope(expr.ret, inner);

      return;
    }
    case 'letIn': {
      const inner = new Set(scope);

      for (const b of expr.bindings) {
        checkExprScope(b.expr, inner);
        inner.add(b.var);
      }

      checkExprScope(expr.body, inner);

      return;
    }
    default:
      for (const child of childExprs(expr)) {
        checkExprScope(child, scope);
      }
  }
};

// Validate a projection's expressions; its HAVING / ORDER BY may also reference the
// projection's OUTPUT aliases (`RETURN a + b AS c ORDER BY c`), so those see `scope` plus
// the published names.
const checkProjection = (proj: Projection, scope: ReadonlySet<string>): void => {
  for (const item of proj.items) {
    checkExprScope(item.expr, scope);
  }

  if (proj.groupBy) {
    for (const g of proj.groupBy) {
      checkExprScope(g, scope);
    }
  }

  const withOut = new Set(scope);

  for (const n of projectionNames(proj, scope)) {
    withOut.add(n);
  }

  if (proj.having) {
    checkExprScope(proj.having, withOut);
  }

  if (proj.orderBy) {
    for (const s of proj.orderBy) {
      checkExprScope(s.expr, withOut);
    }
  }
};

/** One name for a path and for an element of the same `MATCH`. It used to end in a TypeError. */
const checkPathNames = (patterns: readonly PathPattern[]): void => {
  if (patterns.every((p) => p.pathVar === undefined)) {
    return;
  }

  const elements: string[] = [];

  for (const { start, segments } of patterns) {
    if (start.variable !== undefined) {
      elements.push(start.variable);
    }

    segments.forEach((seg) => collectSegmentVars(seg, elements));
  }

  for (const { pathVar } of patterns) {
    if (pathVar !== undefined && elements.includes(pathVar)) {
      throw new LenkeError(`variable \`${pathVar}\` is already defined, as a path`, {
        code: ErrorCode.Syntax,
      });
    }
  }
};

/**
 * In an `INSERT`, a variable that is bound already is a reference to that element, so it can have no label or property
 * there. It used to be accepted, and what it asked for was not done (item 3779).
 */
const checkInsertedOnce = (pats: readonly PathPattern[], scope: ReadonlySet<string>): void => {
  const bound = new Set(scope);

  for (const { start, segments } of pats) {
    for (const { variable, label, properties } of [start, ...segments.map((s) => s.node)]) {
      if (variable === undefined) {
        continue;
      }

      if (bound.has(variable) && (label !== undefined || properties !== undefined)) {
        throw new LenkeError(`variable \`${variable}\` is already defined`, {
          code: ErrorCode.Syntax,
        });
      }

      bound.add(variable);
    }
  }
};

// A write / call clause: validates its expressions and updates `scope` in place. Returns
// 'stop' when the rest of the linear part must NOT be scope-enforced — a subquery / bare
// CALL introduces output columns this pass cannot enumerate, so a later reference to one
// must not be a false positive.
const checkWriteClauseScope = (clause: Clause, scope: Set<string>): 'stop' | 'continue' => {
  switch (clause.kind) {
    case 'callInline':
      // The first arm names the columns. Everything after the call is checked too: a subquery there that was never
      // marked as reading its row was answered once for all of them (item 3778).
      clause.body.parts.forEach((part, i) => {
        const published = checkLinearScope(part.clauses, new Set(clause.scope));

        if (i === 0) {
          for (const name of published) {
            scope.add(name);
          }
        }
      });

      return 'continue';
    case 'callNamed':
      for (const c of clause.config) {
        checkExprScope(c.value, scope);
      }

      if (!clause.yields) {
        const spec = procedureSpec(clause.name);

        // An unknown procedure: the call itself reports it when it runs.
        if (spec === null) {
          return 'stop';
        }

        scope.add('node');
        scope.add(spec.resultColumn);

        return 'continue';
      }

      for (const y of clause.yields) {
        scope.add(y.alias ?? y.name);
      }

      return 'continue';
    case 'insert':
    case 'merge': {
      const pats = clause.kind === 'insert' ? clause.patterns : [clause.pattern];

      if (clause.kind === 'insert') {
        checkInsertedOnce(pats, scope);
      }

      for (const v of patternVars(pats)) {
        scope.add(v);
      }

      checkPatternScope(pats, scope, []);

      return 'continue';
    }
    case 'set':
      for (const item of clause.items) {
        if (!scope.has(item.variable)) {
          scopeError(item.variable);
        }

        if ('value' in item) {
          checkExprScope(item.value, scope);
        }
      }

      return 'continue';
    case 'remove':
      for (const item of clause.items) {
        if (!scope.has(item.variable)) {
          scopeError(item.variable);
        }
      }

      return 'continue';
    case 'delete':
      for (const t of clause.targets) {
        checkExprScope(t, scope);
      }

      return 'continue';
    default:
      return 'continue';
  }
};

// Walk one linear query, evolving the bound-variable scope clause by clause, validating
// each clause's expressions against the scope visible to it. Returns the names its RETURN publishes.
export const checkLinearScope = (
  clauses: readonly Clause[],
  initial: ReadonlySet<string>,
): ReadonlySet<string> => {
  const scope = new Set(initial);
  let published: ReadonlySet<string> = new Set();

  for (const clause of clauses) {
    switch (clause.kind) {
      case 'match': {
        // NO SCOPE COPY (item 909). This used to build `withPat = new Set(scope)`, add the
        // pattern's variables to the COPY, check the clause `WHERE` against it, and then iterate
        // the WHOLE copy back into `scope` — so a MATCH clause cost one `Set` allocation plus a
        // full iteration of the entire visible scope, every compile.
        //
        // The copy bought nothing. `scope` ends up as `scope ∪ patternVars` either way (that is
        // what the copy-back did), and the `WHERE` has to see exactly that set — so adding the
        // pattern's variables to `scope` directly and checking against `scope` is the same two
        // facts with neither the allocation nor the second pass.
        //
        // The one behavioural difference is unobservable: if `checkExprScope` THROWS, the old
        // code left `scope` without the pattern's variables and this leaves them in. A throw here
        // aborts the whole compile, so nothing reads `scope` afterwards.
        checkPathNames(clause.patterns);
        const fresh = patternVars(clause.patterns).filter((v) => !scope.has(v));

        for (const v of fresh) {
          scope.add(v);
        }

        checkPatternScope(clause.patterns, scope, fresh);

        if (clause.where) {
          checkExprScope(clause.where, scope);
        }

        break;
      }
      case 'for':
        checkExprScope(clause.list, scope);
        scope.add(clause.alias);

        if (clause.ordinality) {
          scope.add(clause.ordinality.var);
        }

        break;
      case 'let':
        for (const item of clause.items) {
          checkExprScope(item.expr, scope);
          scope.add(item.var);
        }

        break;
      case 'filter':
        checkExprScope(clause.where, scope);
        break;
      case 'with': {
        checkProjection(clause.projection, scope);
        const next = projectionNames(clause.projection, scope);

        if (clause.where) {
          checkExprScope(clause.where, next);
        }

        scope.clear();

        for (const v of next) {
          scope.add(v);
        }

        break;
      }
      case 'return':
        checkProjection(clause.projection, scope);
        published = projectionNames(clause.projection, scope);
        break;
      case 'page':
        if (clause.orderBy) {
          for (const s of clause.orderBy) {
            checkExprScope(s.expr, scope);
          }
        }

        break;
      default:
        // Write / call clauses (and a subquery whose columns this pass can't enumerate).
        if (checkWriteClauseScope(clause, scope) === 'stop') {
          return published;
        }
    }
  }

  return published;
};
