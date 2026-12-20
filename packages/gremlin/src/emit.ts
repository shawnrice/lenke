/**
 * `planToGremlin` — the Plan → Groovy-text emitter.
 *
 * This is what makes the typed fluent API portable: author once as a `Plan`, run
 * it directly on the TS engine, or emit Groovy and run the identical traversal on
 * the Rust engine via `graph.gremlin(text)`. It also absorbs the two dialects'
 * spelling differences (`in_`/`dedupe` here, `in`/`dedup` in the text dialect), so
 * callers never see them.
 *
 * It lived inside `packages/native/src/test/conformance/gremlin-conformance.test.ts`, where the
 * cross-engine suite used it to prove both engines agree — implemented, tested,
 * and unreachable by anyone outside that file. Moved here and exported so the
 * portability story is actually usable.
 *
 * Kinds that cannot cross the text boundary — JS closures, non-finite literals —
 * throw `EmitUnsupported`, tagged so a caller can distinguish "TS-only superset"
 * from "gap in the emitter".
 */
import { isTemporal, temporalLiteralParts } from '@lenke/core';

import type { AddEEndpoint, By, Plan, Predicate, Step } from './ast.js';
import { isPlan } from './steps/framework.js';

//
// The reason a case can't be dual-authored by hand: this derives the Groovy
// string mechanically from the same Plan the TS engine runs. Unsupported kinds
// throw with a tag so the runner can classify (tsOnly) vs surface (emitter gap).

type UnsupportedKind = 'closure' | 'nonfinite' | 'unsupported';

export class EmitUnsupported extends Error {
  constructor(
    readonly reason: UnsupportedKind,
    detail: string,
  ) {
    super(`planToGremlin: ${reason}: ${detail}`);
  }
}

/** True for the kinds that only exist in the TS superset (no native form). */
export const isTsOnly = (e: unknown): e is EmitUnsupported =>
  e instanceof EmitUnsupported && e.reason !== 'unsupported';

const emitLiteral = (v: unknown): string => {
  if (typeof v === 'string') {
    return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }

  if (typeof v === 'boolean') {
    return String(v);
  }

  if (typeof v === 'number') {
    // NaN / ±Infinity have no Groovy literal and can't survive JSON — this is
    // exactly why the NaN drifts are unreachable through this boundary.
    if (!Number.isFinite(v)) {
      throw new EmitUnsupported('nonfinite', `${v} has no Groovy literal`);
    }

    return String(v);
  }

  // A temporal emits as the dialect's constructor call — `date('2020-01-01')`.
  // Its `toJSON` tag is the discriminant, so the emitted spelling and the
  // parser's accepted spelling are derived from one table rather than two.
  if (isTemporal(v)) {
    const parts = temporalLiteralParts(v);

    if (parts === null) {
      throw new EmitUnsupported('unsupported', 'unrecognized temporal kind');
    }

    return `${parts.kind}(${emitLiteral(parts.iso)})`;
  }

  throw new EmitUnsupported('unsupported', `literal of type ${typeof v}`);
};

const emitPredicate = (p: Predicate): string => {
  switch (p.op) {
    case 'eq':
    case 'neq':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return `${p.op}(${emitLiteral(p.value)})`;
    case 'within':
    case 'without':
      return `${p.op}(${p.values.map(emitLiteral).join(', ')})`;
    case 'between':
    case 'inside':
    case 'outside':
      return `${p.op}(${emitLiteral(p.min)}, ${emitLiteral(p.max)})`;
    case 'regex':
      return `regex(${emitLiteral(p.value)})`;
    case 'not':
      return `not(${emitPredicate(p.predicate)})`;
    default:
      // startsWith/containing/... — extend as the corpus grows.
      throw new EmitUnsupported('unsupported', `predicate ${p.op}`);
  }
};

const emitBy = (by: By): string => {
  switch (by.kind) {
    case 'identity':
      return by.direction ? `.by(${by.direction})` : '.by()';
    case 'key':
      return by.direction
        ? `.by(${emitLiteral(by.key)}, ${by.direction})`
        : `.by(${emitLiteral(by.key)})`;
    case 'traversal': {
      const sub = emitSubPlan(by.plan);

      return by.direction ? `.by(${sub}, ${by.direction})` : `.by(${sub})`;
    }
    default:
      // token / column by()s — extend as the corpus grows.
      throw new EmitUnsupported('unsupported', `by(${by.kind})`);
  }
};

// A `.with(<option>, <value>)` modulator suffix, or '' when the field is unset.
const emitWith = (option: string, value: string | number | undefined): string =>
  value === undefined ? '' : `.with(${option}, ${emitLiteral(value)})`;

// OLAP algorithm steps → Groovy, reconstructing the `.with(...)` modulators from
// the step's config fields. Split out of `emitStep` to keep its complexity low.
const emitAlgoStep = (
  step: Extract<Step, { kind: 'pageRank' | 'connectedComponent' | 'peerPressure' }>,
): string => {
  switch (step.kind) {
    case 'pageRank': {
      const base = step.alpha === undefined ? 'pageRank()' : `pageRank(${emitLiteral(step.alpha)})`;

      return `${base}${emitWith('PageRank.propertyName', step.property)}${emitWith('PageRank.times', step.times)}${emitWith('PageRank.edges', step.edgeLabel)}`;
    }
    case 'connectedComponent':
      return `connectedComponent()${emitWith('ConnectedComponent.propertyName', step.property)}${emitWith('ConnectedComponent.edges', step.edgeLabel)}`;
    case 'peerPressure':
      return `peerPressure()${emitWith('PeerPressure.propertyName', step.property)}${emitWith('PeerPressure.times', step.times)}${emitWith('PeerPressure.edges', step.edgeLabel)}`;
  }
};

/**
 * Edge steps and the vertex steps that come back off them. Split out of
 * `emitStep` purely to keep any one function's branch count reasonable.
 */
/** Steps that emit as a bare `name()` — no arguments, no modulators. NOTE: the
 *  reducing aggregations (sum/min/max/mean/count) are NOT here — they carry an optional
 *  `Scope.local`, emitted by `emitScopedAgg`; a bare `name()` would silently drop the
 *  local scope and change the query's meaning on the round-trip. */
const NILADIC: ReadonlySet<Step['kind']> = new Set([
  'id',
  'label',
  'value',
  'fold',
  'unfold',
  'identity',
  // `drop()` removes the current element(s); no arguments, emits nothing.
  'drop',
  // The path filters. Both are niladic, and both are fully implemented on BOTH sides —
  // TS in `executor/dispatch.ts`, native in `gremlin.rs` — so the only thing that could
  // not handle them was this emitter. That cost the gremlin differential fuzzer 28 of
  // every 400 plans, silently: a plan containing either step failed to render and was
  // counted as "unbuildable" rather than compared.
  'simplePath',
  'cyclicPath',
] as const);

/** A reducing aggregation that carries an optional `Scope.local` — emit the scope so a
 *  local aggregation round-trips (`count(local)` ≠ global `count()`). */
const emitScopedAgg = (step: Step): string | null => {
  switch (step.kind) {
    case 'sum':
    case 'min':
    case 'max':
    case 'mean':
    case 'count':
      return step.scope === 'local' ? `${step.kind}(local)` : `${step.kind}()`;
    default:
      return null;
  }
};

const emitEdgeStep = (step: Step): string | null => {
  switch (step.kind) {
    case 'E':
      return `E(${(step.ids ?? []).map(emitLiteral).join(', ')})`;
    case 'outE':
    case 'inE':
    case 'bothE':
      return `${step.kind}(${step.labels.map(emitLiteral).join(', ')})`;
    case 'outV':
    case 'inV':
    case 'bothV':
    case 'otherV':
      return `${step.kind}()`;
    default:
      return null;
  }
};

/** Slicing. The TS names differ from the dialect's: `take` is `limit`, and a
 *  local scope is spelled as a leading `local` argument. */
const emitSliceStep = (step: Step): string | null => {
  switch (step.kind) {
    case 'take':
    case 'tail': {
      const name = step.kind === 'take' ? 'limit' : 'tail';

      return step.scope === 'local' ? `${name}(local, ${step.n})` : `${name}(${step.n})`;
    }
    case 'skip':
      return step.scope === 'local' ? `skip(local, ${step.n})` : `skip(${step.n})`;
    case 'range':
      return step.scope === 'local'
        ? `range(local, ${step.start}, ${step.end})`
        : `range(${step.start}, ${step.end})`;
    default:
      return null;
  }
};

/** The `by()`-modulated steps. Legacy scalar `by`/`keyBy`/`valueBy` are property
 *  names; the `bys` modulator form takes precedence wherever both exist. */
const emitModulatedStep = (step: Step): string | null => {
  const mods = (bys: readonly By[] | undefined): string => (bys ?? []).map(emitBy).join('');

  switch (step.kind) {
    case 'path':
      return `path()${mods(step.bys)}`;
    // `tree()` folds each traverser's vertex-hop path into one nested Map; the native
    // engine accepts an optional single `.by('k')` naming the per-level key.
    case 'tree':
      return `tree()${mods(step.bys)}`;
    case 'valueMap': {
      const vmArgs = (step.keys ?? []).map(emitLiteral);

      // `valueMap(true, ...)` — the leading boolean also emits id + label.
      if (step.includeTokens) {
        vmArgs.unshift('true');
      }

      return `valueMap(${vmArgs.join(', ')})`;
    }
    case 'groupCount': {
      if (step.bys?.length) {
        return `groupCount()${mods(step.bys)}`;
      }

      return step.by === undefined ? 'groupCount()' : `groupCount().by(${emitLiteral(step.by)})`;
    }
    case 'group': {
      if (step.bys?.length) {
        return `group()${mods(step.bys)}`;
      }

      const legacy = [step.keyBy, step.valueBy]
        .filter((k): k is string => k !== undefined)
        .map((k) => `.by(${emitLiteral(k)})`)
        .join('');

      return `group()${legacy}`;
    }
    case 'select': {
      const pop = step.pop && step.pop !== 'last' ? `${step.pop}, ` : '';

      return `select(${pop}${step.labels.map(emitLiteral).join(', ')})${mods(step.bys)}`;
    }
    case 'selectColumn':
      return `select(${step.column})`;
    case 'project':
      return `project(${step.keys.map(emitLiteral).join(', ')})${mods(step.bys)}`;
    case 'order': {
      // `order()` used to drop its modulators, which would have emitted a
      // differently-ordered result rather than an error.
      const scope = step.scope === 'local' ? 'local' : '';

      if (step.bys?.length) {
        return `order(${scope})${mods(step.bys)}`;
      }

      if (step.key !== undefined) {
        return `order(${scope}).by(${emitLiteral(step.key)}${step.desc ? ', desc' : ''})`;
      }

      return step.desc ? `order(${scope}).by(desc)` : `order(${scope})`;
    }
    default:
      return null;
  }
};

/** Steps carrying whole sub-plans. */
const emitNestedStep = (step: Step): string | null => {
  switch (step.kind) {
    case 'union':
      return `union(${step.plans.map(emitSubPlan).join(', ')})`;
    /**
     * `__.`-PREFIXED, UNLIKE EVERY OTHER NESTED STEP HERE, and that is not a style choice: a
     * match pattern begins with `as(…)`, and a BARE `as('a')` at the head of an argument reads as
     * the enclosing traversal's own step rather than an anonymous sub-traversal. The forms were
     * checked against the Rust parser rather than assumed (item 1794).
     *
     * This arm did not exist until item 1794, which is the THIRD reason the differential fuzzer had
     * no `match()` coverage — the other two being that the step pool never generates one and that
     * the shared corpus has no parallel edges. A step the emitter cannot write cannot be fed to the
     * engine at all, so no amount of generating would have helped.
     */
    case 'match':
      return `match(${step.patterns.map((pattern) => `__.${emitSubPlan(pattern)}`).join(', ')})`;
    case 'coalesce':
      return `coalesce(${step.plans.map(emitSubPlan).join(', ')})`;
    case 'optional':
      return `optional(${emitSubPlan(step.plan)})`;
    // `choose(test, then)` and `choose(test, then, else)` — the arity IS the
    // meaning, so an absent else must not become an empty sub-plan.
    case 'choose':
      return step.elsePlan === undefined
        ? `choose(${emitSubPlan(step.test)}, ${emitSubPlan(step.thenPlan)})`
        : `choose(${emitSubPlan(step.test)}, ${emitSubPlan(step.thenPlan)}, ${emitSubPlan(step.elsePlan)})`;
    case 'not':
      return `not(${emitSubPlan(step.plan)})`;
    /**
     * ITEM 1796 ADDED THIS BLOCK, and the reason is item 1795's census rather than a feature
     * request: a step `planToGremlin` cannot write has NO differential coverage at all, because
     * the gremlin fuzzer feeds the Rust engine by emitting TEXT. Nineteen steps both engines
     * implement were in that state. The emitter is where the invariant is actually bounded.
     *
     * Every spelling below was round-tripped through the NATIVE parser rather than assumed (see
     * the `EMITTER ARMS` suite in `gremlin-fuzz.test.ts`), which is the discipline item 1794 set
     * after `match()` needed a `__.` prefix the other nested steps do not.
     */
    case 'and':
      return `and(${step.plans.map((pl) => `__.${emitSubPlan(pl)}`).join(', ')})`;
    case 'or':
      return `or(${step.plans.map((pl) => `__.${emitSubPlan(pl)}`).join(', ')})`;
    case 'sideEffect':
      return `sideEffect(__.${emitSubPlan(step.plan)})`;
    // `where` has THREE shapes in the AST and only the sub-plan one is written here. The two
    // PREDICATE forms (`where('a', eq('b')).by(…)` and the bare `where(eq('a'))`) compare TAGS,
    // and their Groovy spelling was not verified against the native parser, so they stay an
    // honest gap the fuzzer reports rather than a guess that silently emits the wrong query.
    //
    // ITEM 2960 VERIFIED ONE OF THEM: the bare `where(eq('a'))` / `where(neq('a'))` with a TAG operand, probed
    // against the native parser on 2-cycles, a self-loop, parallel edges, `both` and `out.in`, at one and two hops,
    // every answer equal (`packages/native/probes/where-pred-2960.ts`). The `startKey` form and every other op stay a gap.
    case 'where':
      if ('plan' in step) {
        return `where(__.${emitSubPlan(step.plan)})`;
      }

      return !('startKey' in step) &&
        (step.pred.op === 'eq' || step.pred.op === 'neq') &&
        typeof step.pred.value === 'string'
        ? `where(${step.pred.op}(${JSON.stringify(step.pred.value).replaceAll('"', "'")}))`
        : raise('where(<predicate>) spelling not yet verified against the native parser');
    case 'map':
      // map(<sub-plan>): the native parser handles a navigating/value/write body
      // uniformly, so a straight sub-plan emit round-trips.
      return `map(${emitSubPlan(step.plan)})`;
    case 'repeat': {
      // Placement is semantic, not cosmetic: `until(c).repeat(b)` is while-do,
      // `repeat(b).until(c)` is do-while, and the same distinction applies to
      // `emit`. Emitting the wrong side would silently change the result, so a
      // pre-form modulator is emitted BEFORE the repeat.
      const until = step.until ? `until(${emitSubPlan(step.until)})` : '';
      const emit = step.emit ? `emit(${emitSubPlan(step.emit)})` : '';
      const pre =
        (step.untilBefore && until ? `${until}.` : '') +
        (step.emitBefore && emit ? `${emit}.` : '');
      const post =
        (!step.untilBefore && until ? `.${until}` : '') +
        (!step.emitBefore && emit ? `.${emit}` : '') +
        (step.times === undefined ? '' : `.times(${step.times})`);

      return `${pre}repeat(${emitSubPlan(step.body)})${post}`;
    }
    default:
      return null;
  }
};

// Write / value-producing steps (addV/addE/property/constant). Split out of `emitStep`
// to keep its cyclomatic complexity within budget.
const emitWriteStep = (step: Step): string | null => {
  switch (step.kind) {
    case 'constant':
      return `constant(${emitLiteral(step.value)})`;
    // Write source: `addV('Label')` inserts one vertex (native requires the label);
    // a label-less `addV()` is the TS superset (native rejects it on re-parse).
    case 'addV':
      return step.label !== undefined ? `addV(${emitLiteral(step.label)})` : 'addV()';
    // `addE('L').from(X).to(Y)`. Native accepts a `V(id)` anchor endpoint (`.from(V('a'))`)
    // and the current-traverser FROM (a preceding `V(a).addE(...)`, emitted as an absent
    // `.from(...)`). A tag endpoint (`from('start')`, an as()-recall) has no native form —
    // it emits the bare tag and native rejects it on re-parse, so it stays a TS superset.
    case 'addE': {
      const endpoint = (e: AddEEndpoint): string =>
        e.kind === 'plan' ? emitSubPlan(e.plan) : emitLiteral(e.label);
      const from = step.from ? `.from(${endpoint(step.from)})` : '';
      const to = step.to ? `.to(${endpoint(step.to)})` : '';

      return `addE(${emitLiteral(step.label)})${from}${to}`;
    }
    case 'property': {
      // A traversal-induced value emits as an anonymous sub-traversal; a literal
      // as a Groovy literal. (cardinality is TS-superset — not emitted.)
      const val = isPlan(step.value) ? emitSubPlan(step.value) : emitLiteral(step.value);

      return `property(${emitLiteral(step.key)}, ${val})`;
    }
    default:
      return null;
  }
};

// Family sub-emitters tried in order; each returns null for a kind it does not own, so
// the `emitStep` switch below stays the simple-step case. A loop (rather than a `??`
// chain) keeps `emitStep`'s cyclomatic complexity off the dispatch switch.
/**
 * Item 1796's batch: the PROJECTION, VALUE-FILTER and SIDE-EFFECT-COLLECTOR steps, each implemented
 * on BOTH sides and uncomparable purely because nothing could write it as text (item 1795's census
 * found nineteen such). Its own family emitter rather than more arms in `emitStep`, because
 * eighteen of them put that switch at complexity 50 against a limit of 35 — and the limit is right:
 * the families are what keep this file readable.
 */
const emitCollectorStep = (step: Step): string | null => {
  switch (step.kind) {
    case 'properties':
      return `properties(${step.keys.map(emitLiteral).join(', ')})`;
    case 'propertyMap':
      return `propertyMap(${(step.keys ?? []).map(emitLiteral).join(', ')})`;
    case 'elementMap':
      return `elementMap(${(step.keys ?? []).map(emitLiteral).join(', ')})`;
    case 'hasId':
      return `hasId(${step.ids.map(emitLiteral).join(', ')})`;
    case 'hasNot':
      return `hasNot(${step.keys.map(emitLiteral).join(', ')})`;
    case 'hasValue':
      return `hasValue(${step.values.map(emitLiteral).join(', ')})`;
    case 'store':
      return `store(${emitLiteral(step.key)})`;
    case 'cap':
      return `cap(${emitLiteral(step.key)})`;
    case 'aggregate':
      return `aggregate(${emitLiteral(step.key)})`;
    case 'subgraph':
      return `subgraph(${emitLiteral(step.key)})`;
    case 'sample':
      return `sample(${emitLiteral(step.n)})`;
    case 'index':
      return 'index()';
    case 'barrier':
      return 'barrier()';
    // `none()` is the legacy drain; `none(<predicate>)` is TinkerPop 3.8's "no element satisfies",
    // and the console this repo pins is 3.7.3, so only the niladic form has a verified ground
    // truth. The predicate form stays a reported gap rather than an unverified spelling.
    case 'none':
      return step.pred === undefined
        ? 'none()'
        : raise('none(<predicate>) is TinkerPop 3.8 and has no verified spelling here');
    default:
      return null;
  }
};

const FAMILY_EMITTERS: readonly ((step: Step) => string | null)[] = [
  emitEdgeStep,
  emitSliceStep,
  emitScopedAgg,
  emitModulatedStep,
  emitNestedStep,
  emitCollectorStep,
  emitWriteStep,
];

/**
 * Throw an `unsupported` gap from inside an expression position. `'unsupported'` rather than a
 * `tsOnly` reason ON PURPOSE: the fuzzer classifies the two differently — a tsOnly throw is a skip,
 * an unsupported one is a FINDING — and these forms are not TS-superset, they are forms whose
 * spelling nobody has checked. Reporting them is the point.
 */
const raise = (why: string): never => {
  throw new EmitUnsupported('unsupported', why);
};

const emitStep = (step: Step): string => {
  for (const emit of FAMILY_EMITTERS) {
    const family = emit(step);

    if (family !== null) {
      return family;
    }
  }

  switch (step.kind) {
    case 'V':
      return `V(${(step.ids ?? []).map(emitLiteral).join(', ')})`;
    case 'inject':
      return `inject(${step.values.map(emitLiteral).join(', ')})`;
    case 'out':
    case 'in':
    case 'both':
      return `${step.kind}(${step.labels.map(emitLiteral).join(', ')})`;
    case 'hasLabel':
      return `hasLabel(${step.labels.map(emitLiteral).join(', ')})`;
    // Item 1138. This arm did not exist, so `planToGremlin` THREW on any plan containing a
    // presence filter — and `has('k')` with one argument builds a `hasKey` step, not a `has`
    // one (`steps/filters.ts`). Both engines EXECUTE it correctly; only the emitter could not
    // render it, which meant a composed plan using `has(k)` could not reach the native engine
    // at all, since that path is `natG.gremlin(planToGremlin(plan))`.
    //
    // `hasKey(...)` rather than a chain of `has(k)`, because the multi-key form is ANY-of in
    // BOTH engines and the chain would be ALL-of: the TS executor tests `step.keys.some(...)`
    // and the Rust parser folds the keys into an `Or` of `PropertyExists`. Checked in both
    // rather than assumed from the step's name.
    case 'hasKey':
      return `hasKey(${step.keys.map(emitLiteral).join(', ')})`;
    case 'has':
      return `has(${emitLiteral(step.key)}, ${emitPredicate(step.pred)})`;
    case 'is':
      return `is(${emitPredicate(step.pred)})`;
    case 'fail':
      return step.message === undefined ? 'fail()' : `fail(${emitLiteral(step.message)})`;
    case 'values':
      return `values(${step.keys.map(emitLiteral).join(', ')})`;
    case 'dedupe': {
      const bys = (step.bys ?? []).map(emitBy).join('');

      return `dedup(${(step.labels ?? []).map(emitLiteral).join(', ')})${bys}`;
    }
    case 'withSack':
      return `withSack(${emitLiteral(step.init)})`;
    case 'sack': {
      // The operator emits static-import style (`sack(sum)`), which the native
      // `"sack"` step arm of `gremlin::Parser` accepts — it reads the op with
      // `ident()` and then requires `.by('k')`. (`bare_token` xref:gone.)
      const bys = (step.bys ?? []).map(emitBy).join('');

      return `sack(${step.op ?? ''})${bys}`;
    }
    // The TS-superset kinds: no native form. Classified tsOnly.
    case 'mapFn':
    case 'flatMapFn':
    case 'filterFn':
    case 'sideEffectFn':
    case 'foldFn':
      throw new EmitUnsupported('closure', step.kind);
    case 'math': {
      const bys = (step.bys ?? []).map(emitBy).join('');

      return `math(${emitLiteral(step.expr)})${bys}`;
    }
    case 'branch': {
      const opts = step.options
        .map((o) => `.option(${emitLiteral(o.match)}, ${emitSubPlan(o.plan)})`)
        .join('');
      const def = step.default ? `.option(none, ${emitSubPlan(step.default)})` : '';

      return `branch(${emitSubPlan(step.test)})${opts}${def}`;
    }
    default:
      // Arity-0 steps emit as a bare `name()`; kept in a set rather than a case
      // arm each so this switch's branch count stays reviewable.
      if (NILADIC.has(step.kind)) {
        return `${step.kind}()`;
      }

      throw new EmitUnsupported('unsupported', `step ${step.kind}`);
  }
};

// OLAP kinds route to `emitAlgoStep`; everything else to the core `emitStep`
// switch — kept separate so neither function's cyclomatic complexity grows.
const ALGO_KINDS = new Set<Step['kind']>(['pageRank', 'connectedComponent', 'peerPressure']);

const emitAnyStep = (step: Step): string => {
  // `as('label')` — kept out of `emitStep`'s switch to hold its complexity budget.
  if (step.kind === 'as') {
    return `as(${emitLiteral(step.label)})`;
  }

  return ALGO_KINDS.has(step.kind)
    ? emitAlgoStep(
        step as Extract<Step, { kind: 'pageRank' | 'connectedComponent' | 'peerPressure' }>,
      )
    : emitStep(step);
};

// An anonymous sub-traversal (no `g.` prefix): `out('KNOWS').values('name')`.
const emitSubPlan = (p: Plan): string => p.steps.map(emitAnyStep).join('.');

export const planToGremlin = (plan: Plan): string => `g.${plan.steps.map(emitAnyStep).join('.')}`;
