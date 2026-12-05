/**
 * The plain-chain shape and its backward walk counts, shared by `chain-fold-levels.ts` and `exists-chain-count.ts`
 * (item 2985). A module of its own because `chain-fold-levels.ts` imports `shortcuts.ts`, which the EXISTS rung's
 * caller (`bareNodeCount`) sits under: importing the fold module from there was an import cycle. Moved verbatim.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr, NodePattern, PathPattern, RelPattern } from '../ast.js';
import { csrAskedBefore, csrFor, csrIsBuilt } from './csr-cache.js';
import { plainNode, plainRel } from './hop-sides.js';

export type Level = {
  readonly type: string;
  readonly forward: boolean;
  readonly label: string | undefined;
};

/** One named edge type in one direction with nothing else on it — `chain-projection`'s own rule. */
/**
 * Item 3124: a level's edge TYPE SET, carried in `Level.type` as its names joined by `TYPE_SEPARATOR` (the separator
 * `csr-cache.ts`' shape key already uses). Every reader of `Level.type` hands it to `csrFor` / `csrIsBuilt`, which split
 * it back, and a multi-type CSR lists a multi-label edge ONCE (`edgesOfManyTypes`), as `-[:E|F]->` matches it once.
 * `MATCH (a:P)-[:E|F]->(b)-[:E|F]->(z:Q) RETURN z.k, count(*)` took the general path: 3,311 ms at 200,000 nodes.
 */
export const TYPE_SEPARATOR = '\u0000';

/**
 * Item 3125: the prefix of an UNDIRECTED level's type. `csr-cache.ts` reads it and builds the symmetric adjacency, so
 * every level-walk rung admits `-[:T]-`. `MATCH (a:Q)-[:F]-(b)-[:F]-(z:Q) RETURN count(*)` took the general path: 273
 * ms at 200,000 nodes / fanout 8.
 */
export const UNDIRECTED_MARK = '\u0001';

/** The plain names of a label UNION (`E`, `E|F`, `E|F|G`), or `undefined` for anything else. */
const unionNames = (e: LabelExpr): string[] | undefined => {
  if (e.kind === 'label') {
    return [e.name];
  }

  if (e.kind !== 'or') {
    return undefined;
  }

  const left = unionNames(e.left);
  const right = unionNames(e.right);

  return left === undefined || right === undefined ? undefined : [...new Set([...left, ...right])];
};

export const levelOf = (rel: RelPattern, node: NodePattern): Level | null => {
  if (!plainRel(rel) || rel.variable !== undefined || !plainNode(node)) {
    return null;
  }

  const { label } = node;

  // A label EXPRESSION (a disjunction, a negation) is refused: this walks one name per level.
  if (label !== undefined && label.kind !== 'label') {
    return null;
  }

  const dir = rel.direction;

  if (dir !== 'out' && dir !== 'in' && dir !== 'both') {
    return null;
  }

  const names = rel.label === undefined ? undefined : unionNames(rel.label);

  if (names === undefined) {
    return null;
  }

  // Item 3125: an UNDIRECTED level is its type set behind `UNDIRECTED_MARK`; `csrFor` builds the symmetric table for
  // it (out bucket, then in bucket minus self-loops), the same for either direction, so `forward` is immaterial.
  const type = names.join(TYPE_SEPARATOR);

  return {
    type: dir === 'both' ? `${UNDIRECTED_MARK}${type}` : type,
    forward: dir !== 'in',
    label: label?.name,
  };
};

/**
 * The pattern-side admission, shared by both detectors in this module (item 2012).
 *
 * ONE READER, because `chain-projection.ts` warns twice that two copies of one shape rule is how
 * the far endpoint ended up on a per-edge tally. It is deliberately NARROWER than
 * `detectChainProjection`'s: no relationship variable, no inline properties, no union types,
 * single-name labels — so everything it refuses falls to the existing rungs unchanged.
 */
export type ChainShape = {
  readonly levels: readonly Level[];
  readonly startLabel: string | undefined;
  readonly pattern: PathPattern;
};

/**
 * THE DEPTH FLOOR IS THE CALLER'S, NOT THE SHAPE'S (item 2420), and it is a parameter because
 * making it `< 1` here broke THREE other detectors at once.
 *
 * `chainShapeOf` has four callers — `detectChainStarCount`, `detectChainDistinctLevels`,
 * `detectChainFoldLevels` and `detectChainGroupedLevels` — and admitting one hop in the shared
 * function handed one-hop shapes to all four. Measured as 14 test failures: `count(*)` moved onto
 * `chainStarCount` (breaking items 179/181/2194's seeding and selectivity locks) and a one-hop
 * `DISTINCT` moved onto `chainDistinctLevels` (breaking two route rows). Only the FOLD was priced
 * for one hop, so only the fold asks for it.
 *
 * Depth is a POLICY about which rung should serve a width, not a fact about whether the pattern is
 * a plain chain — which is what this function is for.
 */
export const chainShapeOf = (
  m: Clause,
  minSegments = 2,
  // Item 3272: admit ONE undirected hop, for a caller that runs only where item 3096's tally has declined.
  loneUndirected = false,
): ChainShape | null => {
  if (
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    // NO CARRIED `WHERE`: the existing rungs carry one, this reader does not, so a filtered chain
    // declines to them rather than being walked without its filter.
    m.where !== undefined
  ) {
    return null;
  }

  const [pattern] = m.patterns;

  /*
   * **THE PATH MODE IS DELIBERATELY NOT CHECKED, and checking it declined EVERY query** when
   * this module was written (item 2010): the parser stamps `mode: 'trail'` and `selector: 'walk'` as
   * DEFAULTS, so `mode !== undefined` is false for nothing at all. And `mode === 'trail'` would be
   * wrong too — mode is IRRELEVANT without a quantifier, on two independent pieces of evidence.
   * `CLOSED.md`: "the restrictors apply per REPETITION of a quantifier … and a quantifier is declined
   * by `plainRel`", which `levelOf` enforces; and the engine's own `count(d.n)` over a default
   * (`mode: trail`) 3-hop chain reads **625000 = 5000 × 5³ exactly**, the WALK count.
   */
  if (
    pattern.segments.length < minSegments ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    !plainNode(pattern.start)
  ) {
    return null;
  }

  const startLabelExpr = pattern.start.label;

  if (startLabelExpr !== undefined && startLabelExpr.kind !== 'label') {
    return null;
  }

  const levels: Level[] = [];

  for (const seg of pattern.segments) {
    const level = levelOf(seg.rel, seg.node);

    if (level === null) {
      return null;
    }

    levels.push(level);
  }

  // Item 3125: an UNDIRECTED level only in a chain of two segments or more. One undirected hop belongs to item 3096's
  // tally, whose first-seen group order is a pinned contract the level walks (vertex order) do not keep.
  if (
    !loneUndirected &&
    levels.length < 2 &&
    levels.some((l) => l.type.startsWith(UNDIRECTED_MARK))
  ) {
    return null;
  }

  return { levels, startLabel: startLabelExpr?.name, pattern };
};

/**
 * Walks FROM each start, by running the recurrence BACKWARD (item 2013).
 *
 * **`levelWalk` ANSWERS "HOW MANY WALKS END HERE"; A GROUPED COUNT KEYED ON THE START NEEDS "HOW
 * MANY WALKS BEGIN HERE".** Same recurrence, traversed the other way, reusing the same per-level CSR
 * tables and the same label masks rather than a second mechanism:
 *
 * ```text
 *     f_k(v) = [v matches L_k] ? 1 : 0
 *     f_i(v) = [v matches L_i] * sum over v -> x of type t_{i+1} of f_{i+1}(x)
 * ```
 *
 * THE EDGE DIRECTION IS UNCHANGED; only the ACCUMULATION reverses. Each step still reads `v`'s
 * out-edges of the level's own type (`csrFor(graph, !forward, [type])`, the same table `levelWalk`
 * uses) and sums the NEXT level's values at their targets. Reversing the TABLES instead would answer
 * a mirror-image question on any graph that is not symmetric — the defect item 2004's
 * `direction-ignored` mutant exists to catch.
 */
export const walksFromStart = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  // Item 2928: a per-far-vertex WEIGHT in place of 1, indexed by the same `order`. Seeded with `x(z)` the
  // recurrence answers `Σ over the walks from v of x(end)`, not just their count.
  seed?: Float64Array,
): { f: Float64Array; order: readonly Vertex[] } => {
  const first = csrFor(graph, !levels[0].forward, [levels[0].type]);
  const n = first.order.length;
  const last = levels[levels.length - 1].label;
  let f = new Float64Array(n);
  let prev = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    f[v] = last === undefined || first.order[v].labelSet.has(last) ? (seed?.[v] ?? 1) : 0;
  }

  for (let i = levels.length - 1; i >= 0; i -= 1) {
    const level = levels[i];
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);
    // Position `i` is entered by level `i`'s edge, so stepping OUT of position `i - 1` reads level
    // `i`'s type and tests position `i - 1`'s own label — the start's at `i === 0`.
    const hereLabel = i === 0 ? startLabel : levels[i - 1].label;
    const swap = prev;

    prev = f;
    f = swap;
    f.fill(0);

    for (let v = 0; v < n; v += 1) {
      if (hereLabel !== undefined && !order[v].labelSet.has(hereLabel)) {
        continue;
      }

      const end = off[v + 1];
      let acc = 0;

      for (let k = off[v]; k < end; k += 1) {
        acc += prev[nbr[k]];
      }

      f[v] = acc;
    }
  }

  return { f, order: first.order };
};

/**
 * Item 3139: `walksFromStart` for SEVERAL seed vectors in ONE pass (`undefined` = 1 per far vertex, as there). The
 * grouped fold asked for three over the same levels for one `avg` (walks, Σ x, non-null count), each re-testing every
 * vertex's label and re-walking the CSR rows: the label test alone was the largest frame. Per seed the arithmetic is
 * the single version's, in the same order, so every vector is BIT-identical to its own `walksFromStart`.
 */
export const walksFromStartMany = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  seeds: readonly (Float64Array | undefined)[],
): Float64Array[] => {
  const k = seeds.length;
  const first = csrFor(graph, !levels[0].forward, [levels[0].type]);
  const n = first.order.length;
  const last = levels[levels.length - 1].label;
  let f = seeds.map(() => new Float64Array(n));
  let prev = seeds.map(() => new Float64Array(n));

  for (let v = 0; v < n; v += 1) {
    if (last === undefined || first.order[v].labelSet.has(last)) {
      for (let j = 0; j < k; j += 1) {
        f[j][v] = seeds[j]?.[v] ?? 1;
      }
    }
  }

  for (let i = levels.length - 1; i >= 0; i -= 1) {
    const level = levels[i];
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);
    const hereLabel = i === 0 ? startLabel : levels[i - 1].label;
    const swap = prev;

    prev = f;
    f = swap;

    for (const vec of f) {
      vec.fill(0);
    }

    for (let v = 0; v < n; v += 1) {
      if (hereLabel !== undefined && !order[v].labelSet.has(hereLabel)) {
        continue;
      }

      const end = off[v + 1];

      for (let j = 0; j < k; j += 1) {
        const from = prev[j];
        let acc = 0;

        for (let e = off[v]; e < end; e += 1) {
          acc += from[nbr[e]];
        }

        f[j][v] = acc;
      }
    }
  }

  return f;
};

/**
 * Item 3139: the grouped fold's backward recurrences as ONE `walksFromStartMany` pass: the walk count (`first`), and per
 * item an optional Σ x seed and a non-null-count seed. `sums[i]` / `haves[i]` are `undefined` where not requested.
 */
export const batchedPasses = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  first: Float64Array | undefined,
  items: readonly ({ sum: Float64Array | undefined; have: Float64Array } | undefined)[],
): {
  first: Float64Array;
  sums: (Float64Array | undefined)[];
  haves: (Float64Array | undefined)[];
} => {
  const requests: (Float64Array | undefined)[] = [first];
  const slots = items.map((it) =>
    it === undefined
      ? undefined
      : {
          sumAt: it.sum === undefined ? -1 : requests.push(it.sum) - 1,
          haveAt: requests.push(it.have) - 1,
        },
  );
  const out = walksFromStartMany(graph, levels, startLabel, requests);

  return {
    first: out[0],
    sums: slots.map((sl) => (sl === undefined || sl.sumAt === -1 ? undefined : out[sl.sumAt])),
    haves: slots.map((sl) => (sl === undefined ? undefined : out[sl.haveAt])),
  };
};

/**
 * Item 3126: is a ONE-level recurrence (`levelWalk`) worth taking over `countShortcut`'s per-edge tally for a lone
 * labelled `count(*)`? Item 2088 refuted it at 100,000 vertices; re-measured on today's engine at 200,000, MIXED
 * (warm median / cold first run, ms):
 *
 *     FANOUT   tally        recurrence
 *       1      11.2 / 50    13.8 / 112      <- tally
 *       3      26.5 / 67    14.4 / 144
 *       8      82.5 / 106   14.9 / 236
 *
 * Warm, the recurrence wins from fanout ~2; cold, the CSR build loses it everywhere. So: at least two edges per
 * vertex, AND the CSR already built or this shape asked a SECOND time (item 1889's policy), so a one-shot query keeps
 * the tally's cold speed.
 */
export const oneLevelWalkWorth = (graph: Graph, level: Level): boolean =>
  graph.edgeCount >= 2 * graph.vertexCount &&
  (csrIsBuilt(graph, !level.forward, [level.type]) ||
    csrAskedBefore(graph, `one-level-count:${level.forward ? '>' : '<'}${level.type}`));
