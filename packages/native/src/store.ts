import { ErrorCode, LenkeError } from '@lenke/errors';

import { ensureDisposeSymbol } from './dispose.js';
import type { QueryParams, QueryWatch, RustGraph, Row } from './graph.js';
import { isolate, type StackedGraph, watchStack } from './stacked.js';

/**
 * A framework-agnostic reactive store over a {@link RustGraph}, built for React's
 * `useSyncExternalStore` (and anything with the same `subscribe`/`getSnapshot`
 * contract). It is *not* React-coupled — the package has no React dependency.
 *
 * The hard requirement `useSyncExternalStore` imposes is that `getSnapshot()`
 * return a **referentially-stable** value — the same reference until the data
 * actually changes — or React re-renders forever. The wasm/native graph is
 * mutable state behind a handle, so we bridge it with the engine's O(1) mutation
 * `version`: `getSnapshot` re-runs its query only when the version moved, and
 * caches the result otherwise. With declared `deps`, it goes finer still — it
 * recomputes only when one of its dependency *epochs* (per label / edge-type /
 * property-key) changed, so an unrelated mutation doesn't recompute it.
 *
 * Identical standing queries are **pooled**: two `liveQuery` calls with the same
 * `(kind, deps, params, text)` share one recompute and one cached array, so many
 * consumers of the same query — most notably several connections on one store
 * (e.g. several tabs on a SharedWorker's graph) — don't each pay for it.
 *
 * @example
 * ```ts
 * const store = createStore(graph);
 * const people = store.liveQuery('MATCH (p:Person) RETURN p.name', { deps: ['Person', 'name'] });
 * // in a component:
 * const rows = useSyncExternalStore(people.subscribe, people.getSnapshot);
 * // mutate (this notifies subscribers iff the graph actually changed):
 * store.mutate((g) => g.query("INSERT (:Person {name: 'zoe'})"));
 * ```
 */
export type LiveQuery<T = Row> = {
  /** Register a change callback; returns an unsubscribe function. */
  subscribe: (onChange: () => void) => () => void;
  /** Current result — the same array until a mutation gives other rows, or the same ones in another order. */
  getSnapshot: () => T[];
};

export type Store = {
  /** The underlying graph (read it directly for one-off queries). */
  readonly graph: RustGraph;
  /** The graph's current mutation version. */
  readonly version: number;
  /**
   * Run a mutating operation and notify subscribers **iff** it actually changed
   * the graph (decided by the version counter, so a read-only call is silent).
   */
  mutate: <T>(fn: (graph: RustGraph) => T) => T;
  /**
   * A `useSyncExternalStore`-ready live query. `deps` is **required** — declare
   * the dependency posture explicitly (React's array semantics, no silent
   * omission):
   * - `[...]` — recompute only when one of these label/property/edge-type
   *   epochs moves (`graph.epoch(token)`).
   * - `[]` — depends on nothing → computed once, never recomputed.
   * - `null` — depends on everything → recompute on every graph change.
   *
   * `params` are `$name` bindings for the query text — part of the standing
   * query's identity, bound safely at execute time (never spliced). Use
   * {@link inferDeps} if you want to derive `deps` from the query text rather
   * than hand-declare it.
   */
  liveQuery: <R extends Row = Row>(
    text: string,
    opts: { deps: readonly string[] | null; params?: QueryParams },
  ) => LiveQuery<R>;
  /**
   * The Gremlin twin of {@link liveQuery}: a standing traversal whose result
   * values (arbitrary JSON, not rows) are recomputed under the same `deps`
   * gating. Gremlin has no engine param binding, so interpolate values with the
   * {@link gremlin} tag / {@link escapeGremlin} (safe literals). The traversal
   * must be a **read**; a mutating step in a live query would rewrite the graph
   * on every recompute.
   */
  liveGremlin: (text: string, opts: { deps: readonly string[] | null }) => LiveQuery<unknown>;
  /**
   * Deterministically release the store: sever every live subscription and
   * {@link RustGraph.free | free} the underlying graph handle. The imperative twin
   * of `[Symbol.dispose]` — call it when a runtime/tool can't use `using` (a replica
   * fleet freed in a loop, a test `afterEach`, a `finally`), so you get deterministic
   * release without leaning on the {@link FinalizationRegistry} backstop (which only
   * fires when the GC happens to run, and warns about the leak until it does).
   * Idempotent. After it, snapshots stay on their last cached value and `mutate`
   * throws a coded error.
   */
  free: () => void;
  /**
   * Dispose the store and {@link RustGraph.free | free} its underlying graph, so
   * `using store = createStore(graph)` releases the native/wasm handle at scope
   * exit. Idempotent; identical to {@link Store.free}.
   */
  [Symbol.dispose]: () => void;
};

/**
 * A {@link Store} over a {@link StackedGraph}. Subscribers are told once after each `begin`, `base` and `rollback()`,
 * wherever it was called: on the store, on the graph, or on a transaction's handle.
 */
export type StackedStore = Store & {
  readonly graph: StackedGraph;
  begin: StackedGraph['begin'];
  base: StackedGraph['base'];
};

/** Reruns, at the most, before a query that could not be watched is tried again: the graph may have changed enough. */
const MAX_PAUSE = 63;

/** Canonical, key-sorted JSON string of a value — a collision-free identity. */
const canonical = (v: unknown): string => {
  if (v === null || typeof v !== 'object') {
    return JSON.stringify(v) ?? 'null';
  }

  if (Array.isArray(v)) {
    return `[${v.map(canonical).join(',')}]`;
  }

  return `{${Object.keys(v as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
};

/** Whether two query results, which are JSON values, are the same. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return Object.is(a, b);
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => same(item, b[i]))
    );
  }

  const keys = Object.keys(a);
  const others = Object.keys(b);

  return (
    keys.length === others.length &&
    keys.every(
      (key, i) =>
        key === others[i] &&
        same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
};

export function createStore(graph: StackedGraph): StackedStore;
export function createStore(graph: RustGraph): Store;
export function createStore(graph: RustGraph): Store {
  ensureDisposeSymbol(); // so the [Symbol.dispose] key below resolves on any runtime

  // A Set of per-subscription ENTRIES, not of the callbacks themselves: two
  // subscriptions that happen to pass the same `onChange` reference (e.g. one
  // callback wired to two live queries) must be independent registrations, so
  // unsubscribing one can't delete the other. Keying by callback identity would
  // collapse them into one and silently kill the survivor's notifications.
  const listeners = new Set<{ notify: () => void }>();
  // Disposal must sever the subscription graph, not just free the handle: a
  // still-mounted live query would otherwise call query/gremlin on the freed
  // graph on its next getSnapshot. After dispose, snapshots stay on their last
  // cached value (stable reference — safe for useSyncExternalStore), new
  // subscriptions are no-ops, and mutate throws a coded error.
  let disposed = false;
  const notify = (): void => {
    for (const l of listeners) {
      l.notify();
    }
  };

  // A stacked graph reports its own changes. `mutate` notifies once for everything inside it, so it mutes them.
  let mutating = false;
  const unwatch = watchStack(graph, () => {
    if (!mutating) {
      for (const l of listeners) {
        isolate(l.notify);
      }
    }
  });

  // Deterministic release: sever subscriptions (so a still-mounted live query never
  // calls into the freed graph on its next getSnapshot) then free the handle.
  // Idempotent — the graph's own freed-once guard makes a double free a no-op too.
  const free = (): void => {
    if (disposed) {
      return;
    }

    disposed = true;
    unwatch?.();
    listeners.clear();
    graph.free();
  };

  // A pooled, epoch-gated computation shared by every handle with the same
  // signature. `run` is the only difference between liveQuery (rows) and
  // liveGremlin (values); the gating keys off the graph version and the declared
  // `deps` epochs, not the query text.
  type Cell<T> = {
    readonly deps: readonly string[] | null;
    readonly run: () => T[];
    /** Watch what `run` has just read. */
    readonly watch: () => QueryWatch | undefined;
    watched: QueryWatch | undefined;
    /** Reruns until `watch` is tried again, and how many that was after it last refused. Refusing can take as long as the run. */
    pause: number;
    refused: number;
    seenVersion: number; // -1 is unreachable for a u64 version/epoch → the first call primes
    seenFingerprint: number;
    cached: T[];
    refs: number; // active subscribers across all handles sharing this cell
  };
  const pool = new Map<string, Cell<unknown>>();

  const snapshotOf = <T>(cell: Cell<T>): T[] => {
    if (disposed) {
      return cell.cached; // the graph is freed — hold the last snapshot, don't touch it
    }

    const v = graph.version;

    if (v === cell.seenVersion) {
      return cell.cached; // nothing mutated since last read → stable reference
    }

    // `null` deps → gate on the global version (recompute every change). `[]` →
    // a constant fingerprint, so it never recomputes after the first prime.
    // Otherwise take the HIGHEST declared epoch: the version of the last write that
    // touched any of them. No version is given out twice, so it names one state of the
    // dependencies. Their sum does not: a rollback lowers one epoch and the next write
    // can raise another by as much.
    let fingerprint: number;

    if (cell.deps === null) {
      fingerprint = v;
    } else if (cell.deps.length === 0) {
      fingerprint = 0;
    } else {
      fingerprint = cell.deps.reduce((acc, d) => Math.max(acc, graph.epoch(d)), 0);
    }

    // Recompute only when our dependencies moved. Crucially, advance the bookkeeping
    // (seenVersion / seenFingerprint) ONLY after run() returns: a run() that throws —
    // a query made invalid by the mutation (a CAST error, an incompatible ORDER BY on
    // newly-inserted data) — must re-throw on every subsequent read, not leave the cell
    // marked "seen" so the next same-version read silently returns stale rows.
    if (fingerprint !== cell.seenFingerprint && !cell.watched?.current) {
      cell.watched?.stop();
      cell.watched = undefined;
      const result = cell.run();

      // Most reruns find nothing new, because a dependency is as coarse as a label. Keeping the array tells everyone.
      if (cell.seenFingerprint === -1 || !same(result, cell.cached)) {
        cell.cached = result;
      }

      // One that nobody subscribes to may never be read again, and nothing would end its watch.
      if (cell.refs > 0) {
        if (cell.pause > 0) {
          cell.pause -= 1;
        } else {
          cell.watched = cell.watch();
          cell.refused = cell.watched ? 0 : Math.min(MAX_PAUSE, cell.refused * 2 + 1);
          cell.pause = cell.refused;
        }
      }
    }

    cell.seenFingerprint = fingerprint;
    cell.seenVersion = v;

    return cell.cached;
  };

  const makeLive = <T>(
    signature: string,
    deps: readonly string[] | null,
    run: () => T[],
    watch: () => QueryWatch | undefined,
  ): LiveQuery<T> => {
    let cell = pool.get(signature) as Cell<T> | undefined;

    if (!cell) {
      cell = {
        deps,
        run,
        watch,
        watched: undefined,
        pause: 0,
        refused: 0,
        seenVersion: -1,
        seenFingerprint: -1,
        cached: [],
        refs: 0,
      };
      pool.set(signature, cell);
    }

    // The handle closes over the cell, so it stays usable even after the cell is
    // evicted from the pool (a still-held handle just stops sharing with future
    // callers).
    const held = cell;

    return {
      subscribe: (onChange) => {
        if (disposed) {
          return () => {};
        }

        held.refs += 1;
        const entry = { notify: onChange }; // fresh identity per subscribe
        listeners.add(entry);

        return () => {
          if (!listeners.delete(entry)) {
            return; // called before, or the store was freed
          }

          held.refs -= 1;

          // Last subscriber gone → stop sharing this cell with future callers.
          // A fresh identical liveQuery after this mints a new cell (correct,
          // just briefly un-shared); the pool never accumulates dead cells.
          if (held.refs === 0) {
            held.watched?.stop();

            if (pool.get(signature) === held) {
              pool.delete(signature);
            }
          }
        };
      },
      getSnapshot: () => snapshotOf(held),
    };
  };

  // Pool key: a collision-free JSON identity of the standing query. `deps` are a
  // set (the fingerprint is their maximum) so they sort; `null` stays
  // distinct from `[]`; params key-sort; text is exact. No false collision could
  // ever share two different queries' results.
  const signatureOf = (
    kind: 'q' | 'g',
    text: string,
    deps: readonly string[] | null,
    params?: QueryParams,
  ): string => canonical([kind, deps === null ? null : [...deps].sort(), params ?? null, text]);

  const store: Store = {
    graph,
    get version() {
      return graph.version;
    },
    mutate: (fn) => {
      if (disposed) {
        throw new LenkeError('lenke: store used after dispose', {
          code: ErrorCode.InvalidGraphOp,
        });
      }

      const before = graph.version;
      const outer = mutating;
      mutating = true;

      let result: ReturnType<typeof fn>;

      try {
        result = fn(graph);
      } finally {
        mutating = outer;
      }

      if (graph.version !== before) {
        notify();
      }

      return result;
    },
    liveQuery: <R extends Row = Row>(
      text: string,
      opts: { deps: readonly string[] | null; params?: QueryParams },
    ) =>
      makeLive<R>(
        signatureOf('q', text, opts.deps, opts.params),
        opts.deps,
        () => graph.query<R>(text, opts.params),
        () => graph.watch(text, { params: opts.params }),
      ),
    liveGremlin: (text, opts) =>
      makeLive(
        signatureOf('g', text, opts.deps),
        opts.deps,
        () => graph.gremlin(text),
        () => graph.watch(text, { lang: 'gremlin' }),
      ),
    free,
    [Symbol.dispose]: free,
  };

  if (unwatch === null) {
    return store;
  }

  const { begin, base } = graph as StackedGraph;

  return Object.defineProperties(store, Object.getOwnPropertyDescriptors({ begin, base }));
}

// What the scan below takes out of a query's text first: comments, and everything in quotes. ISO quotes a name in backticks
// or double quotes, and text in single or double quotes; `@` in front turns backslash escapes off.
const COMMENT_OR_QUOTED =
  /--[^\n]*|\/\/[^\n]*|\/\*[^]*?\*\/|@(?<raw>["'`])(?<rawBody>(?:(?!\k<raw>)[^]|\k<raw>\k<raw>)*)\k<raw>|(?<quote>["'`])(?<body>(?:\\[^]|(?!\k<quote>)[^\\]|\k<quote>\k<quote>)*)\k<quote>/gu;
const ESCAPE = /\\(?:u([0-9a-f]{4})|U([0-9a-f]{6})|([^]))/giu;
const CONTROL: Readonly<Record<string, string>> = { t: '\t', n: '\n', r: '\r', b: '\b', f: '\f' };

const NAME = String.raw`[\p{Alphabetic}_][\p{Alphabetic}\p{N}_]*`;
const NAMES = new RegExp(NAME, 'gu');
// `:A`, `:A|B`, `:!(A&B)`, `IS A`, `IS NOT LABELED A`
const LABEL_EXPR = new RegExp(
  String.raw`(?::|\bIS\s(?:\s*NOT\s)?(?:\s*LABELED\s)?)[!(\s]*${NAME}(?:[)\s]*[|&][!(\s]*${NAME})*`,
  'giu',
);
const LABEL_WORDS = /^(?:IS\s+)(?:NOT\s+)?(?:LABELED\s+)?/iu;
// `.key`, `{key: …`, `, key: …`, `PROPERTY_EXISTS(n, key)`
const PROPERTY = new RegExp(
  String.raw`\.\s*(${NAME})|[{,]\s*(${NAME})\s*:|\bPROPERTY_EXISTS\s*\([^,()]*,\s*(${NAME})`,
  'giu',
);

/** Stands in for a quoted name while the rest of the text is scanned. */
const QUOTED_NAME = '_';

const unescape = (body: string): string =>
  body.replace(ESCAPE, (_, u4?: string, u6?: string, ch?: string) => {
    const cp = Number.parseInt(u4 ?? u6 ?? '', 16);

    if (ch !== undefined) {
      return CONTROL[ch] ?? ch;
    }

    return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });

/**
 * Best-effort extraction of a query's dependency tokens — the `:Label` / `:TYPE`
 * names and `.key` property keys it references. **Over-grabbing is safe**
 * (causes an unnecessary recompute); under-grabbing risks a stale snapshot, so
 * prefer passing `deps` explicitly for correctness-critical live queries, and
 * use `null` deps (recompute-always) for whole-element returns like `RETURN n`.
 */
export const inferDeps = (text: string): string[] => {
  const tokens = new Set<string>();

  // Every quoted name counts wherever it stands, so text in double quotes comes along too: over-grabbing, which is safe.
  const bare = text.replace(COMMENT_OR_QUOTED, (...args) => {
    const { raw, rawBody, quote, body } = args.at(-1) as Record<string, string | undefined>;
    const mark = raw ?? quote;

    if (mark === undefined) {
      return ' ';
    }

    if (mark === "'") {
      return "''";
    }

    const undoubled = (rawBody ?? body ?? '').replaceAll(mark + mark, mark);

    tokens.add(raw === undefined ? unescape(undoubled) : undoubled);

    return QUOTED_NAME;
  });

  for (const [expr] of bare.matchAll(LABEL_EXPR)) {
    for (const [name] of expr.replace(LABEL_WORDS, '').matchAll(NAMES)) {
      tokens.add(name);
    }
  }

  // An inline-map key (`(o:Purchase {status:'paid'})`) reads a property without a `.`. Over-grabbing is safe, so the
  // occasional false positive (a map key that is not a property) is accepted.
  for (const m of bare.matchAll(PROPERTY)) {
    tokens.add(m[1] ?? m[2] ?? m[3]);
  }

  tokens.delete(QUOTED_NAME);

  return [...tokens];
};
