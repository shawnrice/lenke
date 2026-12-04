/**
 * Item 3146: a one-hop `count(*)` under `WHERE <start-only conjuncts> AND <far-only conjuncts>`, from the CSR.
 *
 * `countShortcut`'s dispatch had a dedicated walk for a start-only `WHERE`, a far-only one and a relationship-only one,
 * but a conjunction of BOTH ends fell to `tallyHopCount`, which bound both ends and evaluated the whole `AND` per EDGE:
 * `MATCH (a:P)-[:E]->(z:P) WHERE a.k < 10 AND z.k > 90 RETURN count(*)` read 201 ms at 200,000 nodes / fanout 8.
 *
 * Each far vertex's group is tested ONCE into a mask, then each passing start sums its CSR row against it. An `AND` is
 * TRUE exactly when every group is TRUE (three-valued: a FALSE anywhere is FALSE, else an UNKNOWN is UNKNOWN), and the
 * tally keeps only TRUE, so the count is the tally's. The far group is evaluated on far vertices no passing start
 * reaches: the accepted raise asymmetry of a reordered filter (`conjunct-order-chosen-for-speed`).
 *
 * A SEPARATE MODULE, NOT A BRANCH IN `tallyHopCount`: item 1033 measured a branch inside that per-edge body regressing
 * three controls ~2x (closure size is load-bearing there). `undefined` hands the query back to the tally: an inline
 * constraint, a type count other than one (a multi-type edge would sit in two buckets), or cold tables (item 3127's
 * second-ask policy, `csrIfWarm`: building the CSR for one query cost more than it saved).
 */
import type { Graph } from '@lenke/core';

import type { Expr, LabelExpr } from '../ast.js';
import { matchesLabel } from '../graph-queries.js';
import type { CompiledExpr, EvalEnv, Params } from './core.js';
import { compileExpr } from './core.js';
import { csrIfWarm } from './csr-cache.js';
import { freePredicateVars } from './expr-analysis.js';
import { asTruth } from './scalars.js';

/**
 * Each group's compiled conjunction; a MISSING group passes every vertex its end's label admits (item 3147: a
 * single-sided `WHERE` under a live label on the OTHER end, which the start-only / far-only walks refuse because they
 * sum degrees and cannot test that label).
 */
export type StartFarSplit = { readonly start?: CompiledExpr; readonly far?: CompiledExpr };

const conjunction = (items: Expr[]): Expr =>
  items.length === 1 ? items[0] : { kind: 'and', items };

/**
 * `where`'s top-level conjuncts (a lone predicate is one conjunct) as a start-only group and a far-only group, or
 * `undefined` when any conjunct reads anything else (both ends, the relationship, a parameter-free constant is fine).
 */
export const startFarSplit = (
  where: Expr,
  startVar: string | undefined,
  farVar: string | undefined,
): StartFarSplit | undefined => {
  if (startVar !== undefined && startVar === farVar) {
    return undefined;
  }

  const starts: Expr[] = [];
  const fars: Expr[] = [];

  for (const item of where.kind === 'and' ? where.items : [where]) {
    const reads = [...freePredicateVars(item)];

    if (reads.length === 1 && reads[0] === startVar) {
      starts.push(item);
    } else if (reads.length === 1 && reads[0] === farVar) {
      fars.push(item);
    } else {
      return undefined;
    }
  }

  return {
    ...(starts.length === 0 ? {} : { start: compileExpr(conjunction(starts)) }),
    ...(fars.length === 0 ? {} : { far: compileExpr(conjunction(fars)) }),
  };
};

/** Each `WHERE`'s split, computed once per compiled query (the AST node is the key), `null` when it does not split. */
const splits = new WeakMap<Expr, StartFarSplit | null>();

export const splitHopCount = (scan: {
  readonly graph: Graph;
  readonly params: Params;
  readonly pa: LabelExpr | undefined;
  readonly pb: LabelExpr | undefined;
  readonly out: boolean;
  readonly types: string[] | undefined;
  readonly inNear?: unknown;
  readonly inFar?: unknown;
  readonly inRel?: unknown;
  readonly pred: {
    readonly where?: Expr;
    readonly startVar?: string;
    readonly farVar?: string;
    readonly relVar?: string;
  };
}): number | undefined => {
  const { graph, params, pa, pb, out, types, pred } = scan;
  const { where, startVar, farVar } = pred;

  if (
    where === undefined ||
    pred.relVar !== undefined ||
    scan.inNear !== undefined ||
    scan.inFar !== undefined ||
    scan.inRel !== undefined ||
    types?.length !== 1
  ) {
    return undefined;
  }

  let split = splits.get(where);

  if (split === undefined) {
    split = startFarSplit(where, startVar, farVar) ?? null;
    splits.set(where, split);
  }

  // A group needs its variable bound; a missing group needs the OTHER end's label live (else a degree walk answers).
  if (
    split === null ||
    (split.start !== undefined && startVar === undefined) ||
    (split.far !== undefined && farVar === undefined) ||
    (split.start === undefined && pa === undefined) ||
    (split.far === undefined && pb === undefined)
  ) {
    return undefined;
  }

  const { start, far } = split;

  // `inward` is false for an `->` hop: each start's OUT row (`walksFromStart`'s convention).
  const csr = csrIfWarm(graph, !out, types);

  if (csr === null) {
    return undefined;
  }

  const { order, off, nbr } = csr;
  const binding = new Map<string, unknown>();
  const env: EvalEnv = { binding, params, graph };
  const farPass = new Uint8Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    if (!matchesLabel(order[v], pb)) {
      continue;
    }

    if (far === undefined) {
      farPass[v] = 1;
    } else {
      binding.set(farVar!, order[v]);
      farPass[v] = asTruth(far(env)) === true ? 1 : 0;
    }
  }

  let n = 0;

  for (let v = 0; v < order.length; v += 1) {
    if (!matchesLabel(order[v], pa)) {
      continue;
    }

    if (start !== undefined) {
      binding.set(startVar!, order[v]);

      if (asTruth(start(env)) !== true) {
        continue;
      }
    }

    for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
      n += farPass[nbr[k]];
    }
  }

  return n;
};
