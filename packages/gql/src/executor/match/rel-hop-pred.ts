/**
 * The one-hop tally's RELATIONSHIP predicates (items 633 / 637), moved out of `shortcuts.ts` at item 3401 (its line cap),
 * with item 3401's split of a clause `WHERE` beside an inline relationship `WHERE`.
 */
import type { Expr, RelPattern } from '../../ast.js';
import { compileExpr } from '../core.js';
import type { CPredicate } from '../core.js';
import { compilePredicate } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainRel } from '../hop-sides.js';
import { inlinePredOf } from '../routes/inline-gate.js';
import type { InlinePred } from '../routes/inline-gate.js';
import type { HopPred } from '../shortcuts.js';

/**
 * The REL mirror of {@link inlineOf}: the inline constraint a one-hop tally can apply per edge
 * through `satisfies`, or `null` to decline.
 *
 * SUPERSEDED (item 3711, owner ruling Q7): an inline null now matches NOTHING in both
 * carriers, so the reading below is history. Declining a null stays sound.
 *
 * **This is the route item 633 could not take, and the reason its objection does not apply.**
 * That item admitted an inline rel `WHERE` by compiling it into the single `HopPred`, and had
 * to leave inline PROPERTIES out: `{w: v}` is IS-NULL semantics rather than `=` — with a null
 * value it matches a stored null AND AN ABSENT KEY where `r.w = null` matches none — and a
 * `$param`'s value is unknown at compile time, so a synthesized `compare` would reintroduce
 * item 210's "route two" divergence as a MISCOUNT.
 *
 * Nothing is synthesized here. The properties are handed to `compilePredicate` and evaluated by
 * `satisfies`, which is the general path's own matcher — the same call `matchRel` makes — so
 * the semantics are not re-derived and cannot drift from it. The gap this closes is 8.76x
 * (item 637).
 *
 * A quantifier declines: a tally counts single edges, and `{1,2}` is a walk.
 */
const relInlineOf = (r: RelPattern): InlinePred | null | undefined => {
  if (plainRel(r)) {
    return undefined;
  }

  if (r.quantifier !== undefined) {
    return null;
  }

  return inlinePredOf(r);
};

/**
 * Whether `r` carries an inline `WHERE` and NOTHING else a tally cannot absorb — no inline
 * properties, no quantifier — and that `WHERE` reads only the rel's own variable.
 *
 * The two guards mirror {@link inlineOf}'s for a node: an inline `WHERE` is evaluated with the
 * element bound to its own variable, so it needs one, and it may read nothing else. A rel
 * `WHERE` that reads another variable (`-[r:E WHERE r.w > a.k]->`) is a correlation, not a
 * per-edge gate, and declines.
 */
const relInlineWhereOnly = (r: RelPattern): boolean => {
  if ((r.properties?.length ?? 0) > 0 || r.quantifier !== undefined || r.where === undefined) {
    return false;
  }

  if (r.variable === undefined) {
    return false;
  }

  for (const name of freePredicateVars(r.where)) {
    if (name !== r.variable) {
      return false;
    }
  }

  return true;
};

/**
 * The `HopPred` a one-hop tally should run, folding in the rel's inline `WHERE` when there is
 * one — or `null` to decline the shortcut entirely (item 633).
 *
 * Extracted rather than inlined at the call site because inlining it put `patternCountOf` at a
 * complexity of 38 against the limit of 35, which is the same ceiling `inlineInteriorGate` was
 * extracted for.
 *
 * BOTH predicates present DECLINES. They would have to be conjoined, and a tally that applied
 * one and dropped the other is a wrong answer — measured 3 against the correct 2 when a first
 * draft let that through. Declining is also exactly the behaviour before this item: `plainRel`
 * was false, so `buildOneHopCount` returned null and the query took the general loop.
 */
export const relHopPred = (
  rel: RelPattern,
  pred: HopPred | undefined,
  startVar?: string,
): {
  pred: HopPred | undefined;
  carried: boolean;
  inRel?: InlinePred;
  /** Item 3401: the clause's START-only conjuncts, for the caller's per-vertex near gate. */
  nearExtra?: readonly Expr[];
} | null => {
  const relWhere = relInlineWhereOnly(rel) ? rel.where : undefined;

  if (relWhere === undefined) {
    // No inline `WHERE` to fold, so the rel's inline PROPERTIES (if any) become the per-edge
    // `inRel` gate instead (item 637). `relInlineOf` yields `undefined` for a plain rel.
    const inRel = relInlineOf(rel);

    return inRel === null ? null : { pred, carried: false, inRel };
  }

  if (pred !== undefined) {
    return splitBeside(rel, relWhere, pred, startVar);
  }

  // CARRIED, and therefore NO `inRel` — the two channels are mutually exclusive, which is
  // structural here rather than a condition at the call site. `relInlineWhereOnly` admits the
  // `WHERE` form only when the rel has no properties, so a carried rel has nothing left to
  // apply. Returning both would evaluate the SAME predicate twice per edge: answer-identical,
  // so all 2505 tests passed when a first version did exactly that, and a stable 1.12x on the
  // inline-`WHERE` spelling was the only symptom.
  // Item 3402: with item 1034's `relLifted` too, as the clause twin gets it. Without it the inline spelling stayed on the
  // generic `binding.set(relVar, edge)` + `fn(env)` per edge: `MATCH (a:Q)-[e:E WHERE e.w = 3]->(b) RETURN count(*)` read
  // ~80 ms against `… WHERE e.w = 3`'s ~62 (200,000 vertices / fanout 8).
  return {
    pred: {
      fn: compileExpr(relWhere),
      relVar: rel.variable,
      relLifted: liftedOwnPred(relWhere, freePredicateVars(relWhere), rel.variable),
      where: relWhere,
    },
    carried: true,
  };
};

/**
 * The clause `WHERE` as a LIFTED element-local predicate for ONE endpoint, or `undefined` when it
 * is not one (items 995, 996).
 *
 * Element-local is the precondition `compilePredicate`'s `ownVar` parameter documents: the
 * predicate reads exactly one variable and it is this endpoint's. `freePredicateVars` is the proof,
 * the same one item 230's two-hop middle case uses.
 *
 * A free function for the LINT gate rather than for speed — inlined, its three conditions took
 * the one-hop builder to a complexity of 38 against a limit of 35, the same wall item 993 hit.
 * It is the right thing to move for the same reason: this decides a route ONCE PER QUERY, where
 * the walk it selects runs once per candidate.
 */
export const liftedOwnPred = (
  where: Expr,
  free: ReadonlySet<string>,
  ownName: string | undefined,
): CPredicate | undefined =>
  ownName !== undefined && free.size === 1 && free.has(ownName)
    ? compilePredicate(undefined, where, ownName)
    : undefined;

const conjunctsOf = (where: Expr): readonly Expr[] =>
  where.kind === 'and' ? where.items : [where];

/**
 * Item 3401: a clause `WHERE` BESIDE an inline relationship `WHERE` (item 633 declined the pair). Its conjuncts are split
 * by the variable they read: START-only ones go back to the caller as `nearExtra` (a per-VERTEX gate, with the start's
 * inline constraint), RELATIONSHIP-only ones join the inline `WHERE` as ONE per-edge predicate (with item 1034's
 * `relLifted`). Any other conjunct (the far node, or two variables) still declines. `MATCH (a:Q WHERE a.k < 50)-[e:E
 * WHERE e.w = 3]->(b) RETURN count(*)` (item 3390 lifts the start into the clause) read 107 ms on the general matcher;
 * item 3400 conjoined everything into one per-edge closure and measured only 95, because the start test then ran per
 * EDGE.
 */
const splitBeside = (
  rel: RelPattern,
  relWhere: Expr,
  pred: HopPred,
  startVar: string | undefined,
): { pred: HopPred; carried: boolean; nearExtra?: readonly Expr[] } | null => {
  const relVar = rel.variable;

  if (pred.where === undefined || relVar === undefined) {
    return null;
  }

  const near: Expr[] = [];
  const onRel: Expr[] = [relWhere];

  for (const conjunct of conjunctsOf(pred.where)) {
    const reads = freePredicateVars(conjunct);
    const [only] = reads;

    if (reads.size !== 1) {
      return null;
    }

    if (only === relVar) {
      onRel.push(conjunct);
    } else if (only === startVar) {
      near.push(conjunct);
    } else {
      return null;
    }
  }

  const where: Expr = onRel.length === 1 ? onRel[0] : { kind: 'and', items: onRel };

  return {
    pred: {
      fn: compileExpr(where),
      relVar,
      relLifted: liftedOwnPred(where, freePredicateVars(where), relVar),
      where,
    },
    carried: true,
    ...(near.length === 0 ? {} : { nearExtra: near }),
  };
};
