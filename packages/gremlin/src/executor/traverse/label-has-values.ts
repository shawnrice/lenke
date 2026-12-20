import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Predicate, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { matches, specializePredicate } from '../../predicates.js';
import type { NodeValues } from '../routes/node-values.js';
import { labelOf } from '../runtime.js';

/**
 * Item 3738: `V().hasLabel(L).has(k, p).values(n)` (either filter order) walks L's BUCKET with the filter and the
 * projection fused — the labelled twin of item 2059's `unindexedHasValuesShortcut`, which is a full scan and so
 * refuses a label (item 1870), and of item 3533's `labelBucketValues`, which has no filter.
 *
 * Measured at 200,000 vertices, `T` on two thirds, `k > 50` keeping ~46%, median of 15: the general pipeline (label
 * seed, then a traverser per vertex through `has` and `values`) read 9.6 ms, SLOWER than the unlabelled full-scan
 * rung's 4.5 over every vertex; a hand-written bucket loop read 2.2.
 *
 * SAME ROWS, SAME ORDER: the pipeline seeds from this same bucket (`labelSeed`), so the sequence is the bucket's
 * either way. An INDEXED `k` declines, as in item 2059: the pipeline may then seed from the property index, a
 * different candidate set and order. ONE plain label only; a vertex lacking the projected key emits no row, the
 * `values()` contract.
 *
 * Its own module and walks (`executor-edits-perturb`): the unlabelled walks in `node-values.ts` are untouched.
 */
const EMPTY: ReadonlySet<Vertex> = new Set();

let runs = 0;

/** How many plans this rung has claimed (a test reads it: the rung is answer-equivalent, so only a count shows `run` reaches it). */
export const labelHasValuesRunsForTest = (): number => runs;

export const labelHasValuesShortcut = (plan: Plan, graph: Graph): NodeValues | undefined => {
  const { steps } = plan;

  if (steps.length !== 4) {
    return undefined;
  }

  const [source, a, b, proj] = steps;

  if (source.kind !== 'V' || (source.ids?.length ?? 0) > 0) {
    return undefined;
  }

  // The two filters commute, so either order: one `hasLabel` with ONE label and one `has`.
  const [label, filter]: [Step, Step] = a.kind === 'hasLabel' ? [a, b] : [b, a];

  const filt = filterOf(filter);

  if (label.kind !== 'hasLabel' || label.labels.length !== 1 || filt === undefined) {
    return undefined;
  }

  if (proj.kind !== 'values' || proj.keys.length !== 1) {
    return undefined;
  }

  const { key, pred, fast } = filt;

  if (graph.vertexPropertyIndex.isIndexed(key)) {
    return undefined;
  }

  runs += 1;

  const [labelName] = label.labels;
  const [projKey] = proj.keys;
  const test = testOf(fast, pred);
  const walk = (out: unknown[]): unknown[] =>
    fast === undefined
      ? walkGeneral(graph.verticesByLabel.get(labelName), key, projKey, pred as Predicate, out)
      : walkFast(graph.verticesByLabel.get(labelName), key, projKey, fast, out);

  return {
    // LAZY, as every values rung's iterator is: a caller that stops early must not pay for the whole bucket.
    [Symbol.iterator]: function* (): Generator<unknown> {
      for (const v of graph.verticesByLabel.get(labelName) ?? []) {
        const props = v.properties;

        if (test(props[key]) && projKey in props) {
          yield props[projKey];
        }
      }
    },
    drain: () => walk([]),
    // Item 3740: a CURSOR, which `fusedProjectedResidual`'s folds read FIRST (item 2900). Through `drain` alone, two
    // has-values walks at one fold site made the labelled `sum` 2.1 -> 3.6-3.8 ms in a process that had run the
    // unlabelled one; the cursor's fold loop is the consumer's own, which is item 2900's fix for item 2899.
    cursor: () =>
      bucketCursor((graph.verticesByLabel.get(labelName) ?? EMPTY).values(), key, projKey, test),
  };
};

/** The filter as one function, built ONCE per query: the specialized predicate, or the general `matches`. */
const testOf = (
  fast: ((value: unknown) => boolean) | undefined,
  pred: Predicate | undefined,
): ((value: unknown) => boolean) =>
  fast ?? ((value: unknown): boolean => matches(pred as Predicate, value));

/*
 * Item 3744: `has(k)` (a `hasKey` of one key) and `hasNot(k)` are a key's PRESENCE and ABSENCE. Since owner ruling #2
 * (item 3696) a property written as `undefined` is absent (dropped at write), so present is exactly `!== undefined`,
 * the generic step's `k in bag`. Module-level, so a query builds no closure for them.
 */
const isPresent = (value: unknown): boolean => value !== undefined;
const isAbsent = (value: unknown): boolean => value === undefined;

/**
 * The walk's filter step as a key and a test: `has(k, p)` (its specialized predicate when there is one, else `p` for the
 * general walk), `has(k)` / `hasKey(k)` (presence) and `hasNot(k)` (absence), one key each. Anything else declines.
 */
const filterOf = (
  step: Step,
):
  | { key: string; pred: Predicate | undefined; fast: ((value: unknown) => boolean) | undefined }
  | undefined => {
  if (step.kind === 'has') {
    return { key: step.key, pred: step.pred, fast: specializePredicate(step.pred) };
  }

  if ((step.kind === 'hasKey' || step.kind === 'hasNot') && step.keys.length === 1) {
    return {
      key: step.keys[0],
      pred: undefined,
      fast: step.kind === 'hasKey' ? isPresent : isAbsent,
    };
  }

  return undefined;
};

/**
 * Item 3740: a cursor STEPPING a label bucket's own iterator, filling the caller's buffer. Not a snapshot
 * (`[...bucket]`, as `labelBucketValues`' cursor takes): copying the 133,000-vertex bucket cost the labelled `sum`
 * ~0.4 ms of its ~2.5, measured.
 *
 * TWO COPIES, ONE PER COLLECTION, ON PURPOSE: one shared cursor stepping both a label bucket's `Set` iterator and
 * the id map's `Map` iterator made its `next()` site polymorphic, and the labelled `sum` read 2.3 -> 5.8-6.5 ms in a
 * process that had run the unlabelled walk. Each copy sees one iterator type.
 */
const bucketCursor = (
  vs: SetIterator<Vertex>,
  key: string,
  projKey: string,
  test: (value: unknown) => boolean,
): ((buf: unknown[]) => number) => {
  let done = false;

  return (buf: unknown[]): number => {
    let m = 0;

    while (!done && m < buf.length) {
      const r = vs.next();

      if (r.done === true) {
        done = true;
        break;
      }

      const props = r.value.properties;

      if (test(props[key]) && projKey in props) {
        buf[m] = props[projKey];
        m += 1;
      }
    }

    return m;
  };
};

/**
 * Item 3740: `bucketCursor`'s twin over the id map's `values()` iterator (see there for why there are two).
 */
const idMapCursor = (
  vs: MapIterator<Vertex>,
  key: string,
  projKey: string,
  test: (value: unknown) => boolean,
): ((buf: unknown[]) => number) => {
  let done = false;

  return (buf: unknown[]): number => {
    let m = 0;

    while (!done && m < buf.length) {
      const r = vs.next();

      if (r.done === true) {
        done = true;
        break;
      }

      const props = r.value.properties;

      if (test(props[key]) && projKey in props) {
        buf[m] = props[projKey];
        m += 1;
      }
    }

    return m;
  };
};

/*
 * TWO DRAIN WALKS, NOT ONE WITH A BRANCH, for item 2059's reason (a branch in the inner loop measured 1.6x at item
 * 159). The lazy iterator above keeps the branch: it is the early-exit path, not the measured one (`toArray` drains).
 */
const walkFast = (
  bucket: ReadonlySet<Vertex> | undefined,
  key: string,
  projKey: string,
  test: (value: unknown) => boolean,
  out: unknown[],
): unknown[] => {
  if (bucket === undefined) {
    return out;
  }

  for (const v of bucket) {
    const props = v.properties;

    if (test(props[key]) && projKey in props) {
      out.push(props[projKey]);
    }
  }

  return out;
};

const walkGeneral = (
  bucket: ReadonlySet<Vertex> | undefined,
  key: string,
  projKey: string,
  pred: Predicate,
  out: unknown[],
): unknown[] => {
  if (bucket === undefined) {
    return out;
  }

  for (const v of bucket) {
    const props = v.properties;

    if (matches(pred, props[key]) && projKey in props) {
      out.push(props[projKey]);
    }
  }

  return out;
};

/**
 * Item 3739: the same walk with a trailing RESIDUAL (`…values(n).sum()`, `.dedup()`, `.order().limit(5)`, …), for
 * `scanResidualWalk` to hand to `fusedProjectedResidual`, as `scanValuesResidual` does for the unlabelled scans. The
 * prefix is exactly the four steps the rung above admits; with nothing after them, that rung owns the plan.
 */
export const labelHasValuesResidual = (
  plan: Plan,
  graph: Graph,
): { values: NodeValues; rest: readonly Step[] } | undefined => {
  const { steps } = plan;

  if (steps.length <= 4) {
    return undefined;
  }

  const values = labelHasValuesShortcut(withSteps(plan, steps.slice(0, 4)), graph);

  return values === undefined ? undefined : { values, rest: steps.slice(4) };
};

/**
 * Item 3740: the UNLABELLED twin, `V().has(k, p).values(n)` + a residual, item 2059's full-scan walk. That rung had no
 * residual hook, so `V().has(k, gt(50)).values(n).sum()` took the traverser pipeline (~7 ms at 200,000
 * vertices) while the bare walk reads ~4. Kept beside the labelled residual (item 3739) so the two has-values
 * residuals live together, out of the hot `node-values.ts` (`executor-edits-perturb`).
 *
 * SAME ORDER as the pipeline: an unindexed key seeds nothing, so both walk `graph.vertices`, and a float `sum` keeps
 * its bits. An INDEXED key declines (item 2059's defining gate).
 */
export const unindexedHasValuesResidual = (
  plan: Plan,
  graph: Graph,
): { values: NodeValues; rest: readonly Step[] } | undefined => {
  const { steps } = plan;

  if (steps.length <= 3) {
    return undefined;
  }

  const [source, filter, proj] = steps;

  // Item 2059's gates, re-stated: a bare `V()`, one `has`, a one-key `values`, an UNINDEXED key.
  const filt = filterOf(filter);

  if (source.kind !== 'V' || (source.ids?.length ?? 0) > 0 || filt === undefined) {
    return undefined;
  }

  if (proj.kind !== 'values' || proj.keys.length !== 1) {
    return undefined;
  }

  const { key, pred, fast } = filt;

  if (graph.vertexPropertyIndex.isIndexed(key)) {
    return undefined;
  }

  runs += 1;

  const [projKey] = proj.keys;
  const test = testOf(fast, pred);
  // Its OWN walk rather than item 2059's `unindexedHasValuesShortcut`, which has no cursor: see the cursor note on the
  // labelled walk. `verticesById.values()` is `graph.vertices`' order (item 3673), so the rows are the pipeline's.
  const values: NodeValues = {
    [Symbol.iterator]: function* (): Generator<unknown> {
      for (const v of graph.verticesById.values()) {
        const props = v.properties;

        if (test(props[key]) && projKey in props) {
          yield props[projKey];
        }
      }
    },
    drain: () => {
      const out: unknown[] = [];
      const next = idMapCursor(graph.verticesById.values(), key, projKey, test);
      const buf: unknown[] = Array.from({ length: 4096 }, () => undefined);

      for (let m = next(buf); m > 0; m = next(buf)) {
        for (let i = 0; i < m; i += 1) {
          out.push(buf[i]);
        }
      }

      return out;
    },
    cursor: () => idMapCursor(graph.verticesById.values(), key, projKey, test),
  };

  return { values, rest: steps.slice(3) };
};

/**
 * Item 3741: `V().hasLabel(L).id()` / `.label()` from L's bucket, without a traverser per vertex. Item 2089 fused these
 * accessors onto the label-SEEDED stream, but that stream still wraps each vertex in a traverser: at 200,000 vertices
 * (`T` on two thirds, every vertex single-labelled) `hasLabel(T).label()` read 6.7 ms and `.id()` 4.8 against a hand
 * bucket loop's 1.5. Item 3533 did this for `values(k)`; `matchShape` admits no labelled accessor, and it feeds other
 * rungs, so the accessors get their own rung here rather than a wider gate there.
 *
 * SAME ROWS, SAME ORDER: the seed walks this bucket. `labelOf` needs no `?? null`: a vertex in L's bucket carries L
 * (item 2089's argument, which three of its mutants proved).
 */
const accessorOf = (steps: readonly Step[]): { label: string; wantId: boolean } | undefined => {
  if (steps.length !== 3) {
    return undefined;
  }

  const [source, label, acc] = steps;

  if (source.kind !== 'V' || (source.ids?.length ?? 0) > 0) {
    return undefined;
  }

  if (label.kind !== 'hasLabel' || label.labels.length !== 1) {
    return undefined;
  }

  if (acc.kind !== 'id' && acc.kind !== 'label') {
    return undefined;
  }

  return { label: label.labels[0], wantId: acc.kind === 'id' };
};

const accessorWalk = (graph: Graph, label: string, wantId: boolean): NodeValues => {
  runs += 1;

  const bucketOf = (): ReadonlySet<Vertex> => graph.verticesByLabel.get(label) ?? EMPTY;

  return {
    [Symbol.iterator]: function* (): Generator<unknown> {
      for (const v of bucketOf()) {
        yield wantId ? v.id : labelOf(v);
      }
    },
    drain: () => {
      const out: unknown[] = [];

      if (wantId) {
        for (const v of bucketOf()) {
          out.push(v.id);
        }
      } else {
        for (const v of bucketOf()) {
          out.push(labelOf(v));
        }
      }

      return out;
    },
    cursor: () => accessorCursor(bucketOf().values(), wantId),
  };
};

/** `bucketCursor`'s accessor twin: its OWN function, so its iterator `next()` site stays monomorphic (item 3740). */
const accessorCursor = (vs: SetIterator<Vertex>, wantId: boolean): ((buf: unknown[]) => number) => {
  let done = false;

  return (buf: unknown[]): number => {
    let m = 0;

    while (!done && m < buf.length) {
      const r = vs.next();

      if (r.done === true) {
        done = true;
        break;
      }

      buf[m] = wantId ? r.value.id : labelOf(r.value);
      m += 1;
    }

    return m;
  };
};

/*
 * NO RESIDUAL FORM, measured (item 3741): routed through `fusedProjectedResidual`, `hasLabel(T).id().order().limit(5)`
 * read 6.8-8.3 ms against 6.7-7.8 without it, and `label().dedup().fold()` 10.6-10.9 against 9.4-11.0, one shape per
 * process, three rounds. Their time is in the tail, not the walk, so the hook was surface with no gain.
 */
export const labelAccessorShortcut = (plan: Plan, graph: Graph): NodeValues | undefined => {
  const shape = accessorOf(plan.steps);

  return shape === undefined ? undefined : accessorWalk(graph, shape.label, shape.wantId);
};
