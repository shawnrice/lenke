/**
 * Item 3073: `V()[.hasLabel(L)].<vertex hops>.order().by(k[, asc | desc]).limit(n)` — the top VERTICES of a hop chain's
 * far end, ordered by a key, from WALK WEIGHTS instead of the walks. The generic capped order (`streamTopByBys`) ingests
 * every walk: 12.8M at two hops at 200,000 vertices / fanout 8, ~5 s, each one a property read, a key array and a heap
 * compare. Each far vertex arrives exactly `ways(v)` times with the same key, so ranking the DISTINCT reached vertices
 * by key and emitting each up to its multiplicity gives the same page from 200,000 reads.
 *
 * TIES ARE THE ONE THING A PAGE OF ELEMENTS CAN SHOW, unlike item 3065's page of values. `streamTopByBys` breaks a tie
 * on ARRIVAL (walk order), so when the cap CUTS a group of distinct vertices with equal keys, which of them make the
 * page is a walk-order fact. That case DECLINES, and the generic order answers it. Within the page, the order of an
 * equal-key group is unspecified (the 2026-11-22 contract); its CONTENT is what this keeps.
 *
 * Semantics are `streamTopByBys`': `compareTotal` on the key, a missing key (`Object.hasOwn`, as `evalBy`) drops the
 * vertex, and a stored null is a value. Declined: a path-reading plan, a local order, a legacy `key` / `desc` order, more
 * a non-key `by` (item 3079 admits SEVERAL key `by`s), an uncapped order, `range` (a skip boundary can cut a tie the same way), and anything
 * after the page.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { compareTotal } from '../../predicates.js';
import { hopsOf, walkWeights } from '../aggregate/element-group-count.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { denseWeights } from '../branch/degree-where-count.js';
import { planOf } from '../branch/union-count-split.js';
import { labelOf } from '../runtime.js';

type Page = {
  // Item 3079: one or MORE key `by`s, compared lexicographically, each with its own direction (`streamTopByBys`' rule).
  readonly keys: readonly string[];
  readonly signs: readonly number[];
  readonly cap: number;
  /** Item 3086: the `a` of a `range(a, b)`; 0 for a `limit`. */
  readonly skip: number;
  readonly at: number;
  // Item 3379: a bare `id()` / `label()` after the page, a one-to-one map over each page vertex. Item 3512: or a
  // single-key `values(k)`, a one-to-zero-or-one map (a vertex without `k` yields nothing).
  readonly tail: 'id' | 'label' | { readonly values: string } | undefined;
};

/**
 * The page's projection tail. Item 3512: a single-key `values(k)` too. The page is cut FIRST, so a page vertex without
 * `k` simply yields nothing, exactly as the generic `values` step after the window. Census AZ10-style pages
 * `out().out().order().by(k).by(n).limit(10).values(n)` read 5,099 ms against the bare page's 23.
 */
const tailOf = (end: Step | undefined): Page['tail'] => {
  if ((end?.kind === 'id' || end?.kind === 'label') && bare(end)) {
    return end.kind;
  }

  return end?.kind === 'values' && end.keys.length === 1 && bare(end, ['keys'])
    ? { values: end.keys[0] }
    : undefined;
};

const pageOf = (plan: Plan): Page | undefined => {
  const { steps } = plan;
  const at = steps.findIndex((s) => s.kind === 'order');
  const order = steps[at];
  const after = steps.slice(at + 1);

  if (
    order?.kind !== 'order' ||
    order.scope === 'local' ||
    order.key !== undefined ||
    order.desc !== undefined ||
    order.cap === undefined ||
    order.bys === undefined ||
    order.bys.length === 0
  ) {
    return undefined;
  }

  const { bys } = order;
  // Item 3379: one bare `id()` / `label()` last. Each maps a page vertex to one value (`v.id`, `labelOf(v) ?? null`, as
  // `dispatch.ts`), so the page's order and size are the projection's. `out().order().by(k).limit(5).id()` read 195 ms
  // against the bare page's 22.
  const end = after.at(-1);
  const tail = tailOf(end);
  const paged = tail === undefined ? after : after.slice(0, -1);
  const [take] = paged;

  if (!bys.every((by) => by.kind === 'key') || paged.length > 1) {
    return undefined;
  }

  // Item 3086: a global `range(a, b)` too (`b` bounded): the top `b`, less the first `a`.
  const isRange =
    take?.kind === 'range' && take.scope !== 'local' && take.start >= 0 && take.end >= take.start;

  if (take !== undefined && !isRange && (take.kind !== 'take' || take.scope === 'local')) {
    return undefined;
  }

  let cap = order.cap ?? 0;
  let skip = 0;

  if (take?.kind === 'range') {
    cap = Math.min(cap, take.end);
    skip = take.start;
  } else if (take?.kind === 'take') {
    cap = Math.min(cap, take.n);
  }

  return {
    keys: bys.map((by) => (by as { key: string }).key),
    signs: bys.map((by) => (by.direction === 'desc' ? -1 : 1)),
    cap,
    skip,
    at,
    tail,
  };
};

type Entry = { readonly v: Vertex; readonly k: readonly unknown[]; readonly ways: number };

/** Lexicographic `compareTotal` over the key tuple, each position signed by its direction. */
const compareKeys = (
  a: readonly unknown[],
  b: readonly unknown[],
  signs: readonly number[],
): number => {
  for (let i = 0; i < signs.length; i += 1) {
    const c = compareTotal(a[i], b[i]) * signs[i];

    if (c !== 0) {
      return c;
    }
  }

  return 0;
};

/** The vertex's key tuple, or `undefined` when a key is missing (`evalBy`'s NO_VALUE, which drops it from the order). */
const keysOf = (v: Vertex, keys: readonly string[]): unknown[] | undefined => {
  const props = v.properties;
  const out: unknown[] = [];

  for (const key of keys) {
    if (!Object.hasOwn(props, key)) {
      return undefined;
    }

    out.push(props[key]);
  }

  return out;
};

/**
 * Item 3633: `keysOf` into a SCRATCH tuple (`false` when a key is missing), so a vertex that never enters the page
 * allocates nothing.
 */
const fillKeys = (v: Vertex, keys: readonly string[], into: unknown[]): boolean => {
  const props = v.properties;

  for (let i = 0; i < keys.length; i += 1) {
    if (!Object.hasOwn(props, keys[i])) {
      return false;
    }

    into[i] = props[keys[i]];
  }

  return true;
};

/**
 * Item 3590: the reached vertices with their walk counts, WITHOUT a `[vertex, ways]` pair each: the dense arrays when
 * they exist (fed by index), else the sparse walk's own pairs. Census BE18 `hasLabel(Q).out().order().by(n).limit(3)`
 * built ~170k pairs here.
 */
type Reached = { vtx: readonly Vertex[]; ways: Float64Array } | Map<Vertex, number>;

/** Item 3633: the reached set ONCE (dense arrays, else the walk map), so the tie pass re-reads it without a re-walk. */
const reachedOf = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
): Reached => denseWeights(graph, label, hops) ?? walkWeights(graph, label, hops);

const eachReached = (reached: Reached, visit: (v: Vertex, ways: number) => void): void => {
  if (reached instanceof Map) {
    for (const [v, ways] of reached) {
      visit(v, ways);
    }

    return;
  }

  const { vtx, ways } = reached;

  for (let slot = 0; slot < vtx.length; slot += 1) {
    if (ways[slot] !== 0) {
      visit(vtx[slot], ways[slot]);
    }
  }
};

export const weightedElementTopK = (
  plan: Plan,
  graph: Graph,
  tracksPath: boolean,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
): unknown[] | undefined => {
  const page = pageVertices(plan, graph, tracksPath, run);
  const tail = page === undefined ? undefined : pageOf(plan)?.tail;

  if (page === undefined || tail === undefined) {
    return page;
  }

  if (typeof tail === 'object') {
    // `projectValues`' single-key rule: `k in properties` (a stored null included), else no value.
    const key = tail.values;

    return page.flatMap((v) => (key in v.properties ? [v.properties[key]] : []));
  }

  return tail === 'id' ? page.map((v) => v.id) : page.map((v) => labelOf(v) ?? null);
};

const pageVertices = (
  plan: Plan,
  graph: Graph,
  tracksPath: boolean,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
): Vertex[] | undefined => {
  const head = tracksPath ? undefined : headOf(plan.steps);
  const page = head === undefined ? undefined : pageOf(plan);
  const hops =
    page === undefined || head === undefined ? undefined : hopsOf(plan, head.next, page.at);

  if (head === undefined || page === undefined || hops === undefined || hops.length === 0) {
    return undefined;
  }

  const { keys, signs, cap } = page;
  const cmp = (a: readonly unknown[], b: readonly unknown[]): number => compareKeys(a, b, signs);
  // The `cap` best DISTINCT vertices, WORST at the root: each carries at least one walk, so the page lies among them.
  const heap: Entry[] = [];
  // Item 3633: one scratch tuple; an entry (and its own key copy) only for a vertex that ENTERS the heap. Every reached
  // vertex built both and was retained in `all` for the tie pass (census BE18: 341k objects at ~170k reached).
  const scratch: unknown[] = new Array(keys.length);
  const down = (): void => {
    for (let i = 0; ;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let top = i;

      if (l < heap.length && cmp(heap[l].k, heap[top].k) > 0) {
        top = l;
      }

      if (r < heap.length && cmp(heap[r].k, heap[top].k) > 0) {
        top = r;
      }

      if (top === i) {
        return;
      }

      // Item 3557: a swap through a temporary; the destructuring swap built an array per swap (`weighted-top-k.ts`).
      const t = heap[i];

      heap[i] = heap[top];
      heap[top] = t;
      i = top;
    }
  };

  const reached = reachedOf(graph, head.label, hops);

  eachReached(reached, (v, ways) => {
    if (!fillKeys(v, keys, scratch)) {
      return;
    }

    if (heap.length < cap) {
      heap.push({ v, k: scratch.slice(), ways });

      for (let i = heap.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;

        if (cmp(heap[i].k, heap[parent].k) <= 0) {
          break;
        }

        const t = heap[i];

        heap[i] = heap[parent];
        heap[parent] = t;
        i = parent;
      }
    } else if (cap > 0 && cmp(heap[0].k, scratch) > 0) {
      heap[0] = { v, k: scratch.slice(), ways };
      down();
    }
  });

  heap.sort((a, b) => cmp(a.k, b.k));

  const out: Vertex[] = [];
  let last: Entry | undefined;

  for (const entry of heap) {
    for (let i = 0; i < entry.ways && out.length < cap; i += 1) {
      out.push(entry.v);
      last = entry;
    }
  }

  const members =
    out.length === cap && last !== undefined
      ? tieMembers(reached, keys, last, out, signs)
      : undefined;

  if (members === undefined) {
    return skipped(out, page, plan, graph, run, undefined);
  }

  /*
   * Item 3074: THE CUT TIE, ANSWERED IN THE ENGINE'S OWN ARRIVAL ORDER. The generic order keeps the EARLIEST-arriving
   * walks of the tied group, so the page is every strictly better entry, then the first `room` walks of the plan's own
   * PREFIX (the steps before the `order`, run as the engine runs them) that end in the tied group. The prefix stream is
   * consumed lazily and abandoned as soon as the page is full: with ~2,000 tied vertices in 200,000, ten picks read
   * ~1,000 walks of 12.8M.
   */
  const lastKey = last?.k ?? [];
  const better = out.filter((v) => compareKeys(keysOf(v, keys) ?? [], lastKey, signs) !== 0);
  const room = cap - better.length;

  for (const v of room > 0 ? run(planOf(plan.steps.slice(0, page.at)), graph) : []) {
    if (members.has(v as Vertex)) {
      better.push(v as Vertex);

      if (better.length >= cap) {
        break;
      }
    }
  }

  return skipped(better, page, plan, graph, run, lastKey);
};

/**
 * Item 3086: the `range(a, b)` slice of a page already ordered by key. The generic order lays out an equal-key group in
 * ARRIVAL order, so when position `a` falls INSIDE a group of two or more distinct vertices, which of them are skipped
 * is an arrival fact. If that group is the one item 3074 resolved at the cap (`resolved`), it is already in arrival
 * order. Otherwise the whole group lies inside the page, and its walks are re-laid in the order the plan's own prefix
 * emits them, read lazily until all of them are seen.
 */
const skipped = (
  page: readonly Vertex[],
  { keys, signs, skip, at }: Page,
  plan: Plan,
  graph: Graph,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  resolved: readonly unknown[] | undefined,
): Vertex[] => {
  if (skip === 0 || skip >= page.length) {
    return skip === 0 ? [...page] : [];
  }

  const keyAt = keysOf(page[skip], keys) ?? [];
  const same = (v: Vertex): boolean => compareKeys(keysOf(v, keys) ?? [], keyAt, signs) === 0;
  let lo = skip;
  let hi = skip;

  while (lo > 0 && same(page[lo - 1])) {
    lo -= 1;
  }

  while (hi < page.length && same(page[hi])) {
    hi += 1;
  }

  const group = new Set(page.slice(lo, hi));
  const alreadyArrival = resolved !== undefined && compareKeys(resolved, keyAt, signs) === 0;

  if (lo === skip || group.size < 2 || alreadyArrival) {
    return page.slice(skip);
  }

  const arrivals: Vertex[] = [];

  for (const v of run(planOf(plan.steps.slice(0, at)), graph)) {
    if (group.has(v as Vertex)) {
      arrivals.push(v as Vertex);

      if (arrivals.length >= hi - lo) {
        break;
      }
    }
  }

  return [...page.slice(0, lo), ...arrivals, ...page.slice(hi)].slice(skip);
};

/**
 * The page's LAST key group, when it extends past the cap over two or more distinct vertices (then which of them make
 * the page is the generic order's arrival tie-break); else `undefined`.
 */
const tieMembers = (
  reached: Reached,
  keys: readonly string[],
  last: Entry,
  out: readonly Vertex[],
  signs: readonly number[],
): Set<Vertex> | undefined => {
  let inPage = 0;
  let total = 0;
  const members = new Set<Vertex>();
  const scratch: unknown[] = new Array(keys.length);

  // Item 3633: a second pass over the SAME reached set (no entry per vertex retained from the first).
  eachReached(reached, (v, ways) => {
    if (fillKeys(v, keys, scratch) && compareKeys(scratch, last.k, signs) === 0) {
      total += ways;
      members.add(v);
    }
  });

  for (const v of out) {
    if (members.has(v)) {
      inPage += 1;
    }
  }

  return members.size > 1 && total > inPage ? members : undefined;
};
