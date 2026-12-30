/**
 * Stacked transactions: several open at once, each a guess shown on top of a base of confirmed data until the call
 * behind it settles. See docs/design/transactions.md.
 */
import { ErrorCode, LenkeError } from '@lenke/errors';

import type { Backend } from './backend.js';
import {
  attachGraph,
  compileGql,
  composeGremlin,
  decodeRows,
  type GraphConfigOptions,
  graphFromNdjson,
  liveHandle,
  type QueryParams,
  type Row,
  type RustGraph,
} from './graph.js';

/** The external ids of some nodes and edges. */
export type ElementIds = { readonly nodes: readonly string[]; readonly edges: readonly string[] };

/** One open transaction, from {@link StackedGraph.begin}. */
export type OpenTransaction = {
  /** Whether it still counts: not rolled back, and not settled by {@link StackedGraph.base}. */
  readonly open: boolean;
  /**
   * Whether none of it is applied because a statement failed when it was last rerun, usually over an id that the base
   * now has. It keeps its place and is tried again whenever the stack is rerun.
   */
  readonly hidden: boolean;
  /** What it inserted when it was begun. */
  readonly created: ElementIds;
  /**
   * What it wrote to or deleted when it was begun, even where that changed nothing. The edges that went with a deleted
   * node are not listed.
   */
  readonly changed: ElementIds;
  /** The nodes at the ends of the edges it inserted when it was begun, whether or not it inserted them too. */
  readonly attached: readonly string[];
  /** The call failed: remove this transaction's writes and rerun the later ones. A no-op once it is no longer open. */
  rollback: () => void;
};

/** What {@link StackedGraph.begin}'s callback writes with. Usable only until the callback returns. */
export type StackedTx = {
  query: {
    <R extends Row = Row>(text: string, params?: QueryParams): R[];
    <R extends Row = Row>(strings: TemplateStringsArray, ...subs: unknown[]): R[];
  };
  gremlin: (q: string | TemplateStringsArray, ...subs: unknown[]) => unknown[];
};

/** A node as the server has it. */
export type NodeData = {
  type: 'node';
  id: string;
  labels?: readonly string[];
  properties?: Readonly<Record<string, unknown>>;
};

/** An edge as the server has it. `labels` holds its type first. */
export type EdgeData = {
  type: 'edge';
  id: string;
  from: string;
  to: string;
  labels: readonly string[];
  properties?: Readonly<Record<string, unknown>>;
};

export type ElementData = NodeData | EdgeData;

/** A change to an element: only what is given is set. A missing element is created, and an edge then needs the rest. */
export type ElementPatch = NodeData | (Pick<EdgeData, 'type' | 'id'> & Partial<EdgeData>);

type OneOrMany<T> = T | readonly T[];

/** What {@link StackedGraph.base}'s callback writes with: the graph without its guesses, and writes by id. */
export type BaseGraph = RustGraph & {
  /**
   * Make elements exactly this, whatever they were. They can also be whole NDJSON lines, as {@link read} returns them. An
   * edge whose endpoint does not exist throws, or with `skipDangling` is left out.
   *
   * Returns the edges of nodes whose labels this changed, as `merge` does. They are the same as before, but not to a
   * reader that picks them by the labels of their nodes.
   */
  put: (
    elements: OneOrMany<ElementData> | Uint8Array,
    opts?: { skipDangling?: boolean | undefined },
  ) => readonly string[];
  /** Set only the labels and properties given, creating what is missing. `labels`, when given, replaces them all. */
  merge: (elements: OneOrMany<ElementPatch>) => readonly string[];
  /** Delete elements, and a node's edges with it. One that is already gone is skipped. */
  delete: (elements: OneOrMany<{ type: 'node' | 'edge'; id: string }>) => void;
  /** These elements as they are now, as NDJSON lines, nodes first. One that does not exist is left out. */
  read: (ids: ElementIds) => Uint8Array;
};

/** What an older document must not bring back: see {@link StackedGraph.nextBase}. */
export type Without = ElementIds & {
  /** Nodes that were deleted since, whether or not they exist again. Their edges went with them. */
  readonly gone: readonly string[];
};

/**
 * A base being prepared out of sight, to replace the whole one. {@link StackedGraph.base} blocks until all is written, and
 * this does not have to: do each step when there is time for it.
 *
 * It starts as a copy of the base, so what does not differ is not written and no live query over it runs again. An error
 * drops it, and so does a write to the base.
 */
export type NextBase = {
  /** Put some of the elements it is to hold, as {@link BaseGraph.put} does. An edge comes after its nodes. */
  put: (
    elements: readonly ElementData[] | Uint8Array,
    opts?: { skipDangling?: boolean | undefined },
  ) => void;
  /**
   * Add one or more whole blocks from {@link RustGraph.blocks}, for a base begun with `keep`. It must not have any of these
   * elements yet.
   */
  add: (blocks: Uint8Array) => void;
  /**
   * After the last `put`: remove what was not put, looking at up to `slots` elements. True once there is no more. With `keep`
   * there is nothing to remove. It is optional then, and makes the base as quick to read as one that was loaded at once.
   */
  sweep: (slots: number) => boolean;
  /**
   * Show it in place of the base, in one step. `settles` is as in {@link StackedGraph.base}. `beforeNotify` runs before anyone is
   * told of the change.
   */
  swap: (opts?: {
    settles?: Iterable<OpenTransaction> | undefined;
    beforeNotify?: () => void;
  }) => void;
  /** Free it, or the base that it replaced, which takes a moment too. */
  free: () => void;
};

/**
 * A graph with a base and open transactions on top. Reads see all of it. Writes go through {@link begin} or
 * {@link base}; a direct write, `transaction()` and the rest are refused outside `base`.
 *
 * Declared constraints are recorded but not enforced, because the base is the server's data.
 */
export type StackedGraph = RustGraph & {
  /**
   * Show a change before the server has confirmed it. Runs `fn` at once and leaves the transaction open; if `fn` throws,
   * nothing is kept. Its statements are rerun whenever something below them changes, so an inserted element needs a
   * string `id` property.
   */
  begin: (fn: (tx: StackedTx) => void) => OpenTransaction;
  /**
   * Write what the server said. `fn` sees and writes the base alone, in one transaction. On success the transactions in
   * `settles` are dropped, their real data being in the base now, and the rest are rerun on top. If `fn` throws, the
   * base and the transactions are as they were and the error is rethrown.
   *
   * With `notify: false` subscribers are not told of it, so that many small writes do not each rerun every live query. Call
   * {@link notify} soon after. Until then a live query gives its old rows or the new ones, and other reads the new ones.
   */
  base: <T>(
    fn: (graph: BaseGraph) => T,
    opts?: { settles?: Iterable<OpenTransaction> | undefined; notify?: boolean | undefined },
  ) => T;
  /** Tell subscribers to look again, after `base` with `notify: false`. */
  notify: () => void;
  /**
   * An independent, ordinary graph holding only the base: what a snapshot saves. A `light` one is made in about half the
   * time, because it has no indexes. Queries over it answer the same, but slower.
   */
  copyBase: (opts?: { light?: boolean | undefined }) => RustGraph;
  /**
   * Prepare another base. There is one at a time: beginning one drops the one before. With `keep` it is this base plus what
   * is added. `add` then passes over the elements in `without`, and over the edges of its
   * `gone` nodes, for adding data that is older than changes already made.
   */
  nextBase: (opts?: { keep?: boolean; without?: Without | undefined }) => NextBase;
};

type Touched = { created: ElementIds; changed: ElementIds; attached: readonly string[] };

const fail = (message: string): never => {
  throw new LenkeError(message, { code: ErrorCode.InvalidGraphOp });
};

const decoder = new TextDecoder();

/** NDJSON lines as the items of a JSON array. A newline inside a string is escaped, so the others all end a line. */
const linesAsItems = (ndjson: Uint8Array): string =>
  decoder.decode(ndjson).trimEnd().replaceAll('\n', ',');

const watchers = new WeakMap<RustGraph, Set<() => void>>();

/** Call `onChange` after each `begin`, `base` and `rollback` that changed what reads see. Null if not stacked. */
export const watchStack = (graph: RustGraph, onChange: () => void): (() => void) | null => {
  const set = watchers.get(graph);

  if (!set) {
    return null;
  }

  set.add(onChange);

  return () => set.delete(onChange);
};

/**
 * Tell one subscriber. What it throws is reported as an uncaught error, as an event listener's is. Thrown from here it
 * would replace the result of a `begin` that worked, and nobody could then roll that transaction back.
 */
export const isolate = (notify: () => void): void => {
  try {
    notify();
  } catch (error) {
    if (typeof reportError === 'function') {
      reportError(error);
    } else {
      queueMicrotask(() => {
        throw error;
      });
    }
  }
};

const isThenable = (value: unknown): boolean =>
  value !== null &&
  typeof value === 'object' &&
  typeof (value as { then?: unknown }).then === 'function';

/** A promise would resolve after the transaction closed, and its writes would land nowhere. */
const refuseAsync = (value: unknown, what: string): void => {
  if (isThenable(value)) {
    fail(`lenke: ${what}'s callback must be synchronous, and it returned a promise`);
  }
};

/** Create a {@link StackedGraph} from NDJSON, which becomes its base. */
export const createStackedGraph = (
  backend: Backend,
  input: string | Uint8Array = '',
  opts: GraphConfigOptions = {},
): StackedGraph => {
  // `stacked` below is a separate object. Every closure here holds `graph`, so the GC backstop registered on `graph`
  // cannot free the handle under it.
  const graph = graphFromNdjson(backend, input, opts);
  const send = <T>(op: object): T =>
    JSON.parse(decoder.decode(backend.stack(liveHandle(graph), JSON.stringify(op)))) as T;

  send({ op: 'enable' });

  let clock: Parameters<RustGraph['setClock']>[0] = null;
  let phase: 'idle' | 'begin' | 'base' = 'idle';
  let hidden = new Set<number>();
  const open = new Set<number>();
  const tokens = new WeakMap<OpenTransaction, number>();
  const onChange = new Set<() => void>();

  const expectIdle = (what: string): void => {
    if (phase !== 'idle') {
      fail(`lenke: ${what} is not possible while ${phase}() is running`);
    }
  };

  const notify = (): void => {
    for (const listener of onChange) {
      isolate(listener);
    }
  };

  /** Run one stack operation, then tell the watchers once, whether it succeeded or not, if anything a read sees moved. */
  const changing = <T>(what: string, run: () => T, tell = true): T => {
    expectIdle(what);
    const before = graph.version;
    let worked = false;

    try {
      const result = run();
      worked = true;

      return result;
    } finally {
      phase = 'idle';

      if (graph.version !== before && (tell || !worked)) {
        notify();
      }
    }
  };

  const settled = (reply: { hidden: number[] }): void => {
    hidden = new Set(reply.hidden);
  };

  const handleFor = (token: number, touched: Touched): OpenTransaction => {
    const handle: OpenTransaction = {
      get open() {
        return open.has(token);
      },
      get hidden() {
        return hidden.has(token);
      },
      created: touched.created,
      changed: touched.changed,
      attached: touched.attached,
      rollback: () => {
        if (!open.has(token)) {
          return;
        }

        changing('rollback()', () => {
          settled(send({ op: 'rollback', token }));
          open.delete(token);
        });
      },
    };

    tokens.set(handle, token);

    return handle;
  };

  const begin: StackedGraph['begin'] = (fn) =>
    changing('begin()', () => {
      const { token } = send<{ token: number }>({ op: 'begin' });
      phase = 'begin';
      let accepting = true;

      // `params` is already JSON, so the payload is assembled around it.
      const run = (lang: string, text: string, params?: string): Uint8Array => {
        if (!accepting) {
          fail('lenke: this transaction is no longer taking statements: begin() has returned');
        }

        const tail = params === undefined ? '' : `,"params":${params}`;

        return backend.stack(
          liveHandle(graph),
          `{"op":"run","lang":"${lang}","text":${JSON.stringify(text)}${tail}}`,
        );
      };
      const tx: StackedTx = {
        query: <R extends Row = Row>(q: string | TemplateStringsArray, ...subs: unknown[]): R[] => {
          const { text, params } = compileGql(q, subs, clock ?? undefined);

          return decodeRows(run('gql', text, params)) as R[];
        },
        gremlin: (q, ...subs) =>
          JSON.parse(decoder.decode(run('gremlin', composeGremlin(q, ...subs)))) as unknown[],
      };

      try {
        refuseAsync(fn(tx), 'begin()');
      } catch (error) {
        accepting = false;
        send({ op: 'end', keep: false });

        throw error;
      }

      accepting = false;
      const touched = send<Touched>({ op: 'end', keep: true });
      open.add(token);

      return handleFor(token, touched);
    });

  // `graph.transaction()` and its lower-level forms join the base's one transaction, so rolling one back fails the base.
  let depth = 0;
  let rolledBack = false;

  const tokensOf = (settles: Iterable<OpenTransaction> | undefined): number[] =>
    [...(settles ?? [])].map(
      (handle) =>
        tokens.get(handle) ??
        fail('lenke: `settles` holds a transaction that is not from this graph'),
    );

  let preparing: NextBase | undefined;

  const nextBase: StackedGraph['nextBase'] = ({ keep = false, without } = {}) => {
    expectIdle('nextBase()');
    send({
      op: 'nextBegin',
      keep,
      // Nothing else that the object may have, which could be large.
      without: without && { nodes: without.nodes, edges: without.edges, gone: without.gone },
    });
    const mine = (what: string): void => {
      if (preparing !== next) {
        fail(`lenke: ${what} is not possible: this base was freed, or another was begun since`);
      }
    };
    const next: NextBase = {
      put: (elements, { skipDangling } = {}) => {
        mine('put()');
        writeElements('nextPut', 'put', elements, skipDangling);
      },
      add: (blocks) => {
        mine('add()');
        backend.nextBlocks(liveHandle(graph), blocks);
      },
      sweep: (slots) => {
        mine('sweep()');

        return send<{ done: boolean }>({ op: 'nextSweep', slots }).done;
      },
      swap: ({ settles, beforeNotify } = {}) => {
        mine('swap()');
        const settling = tokensOf(settles);

        changing('swap()', () => {
          settled(send({ op: 'nextEnd', settles: settling }));

          for (const token of settling) {
            open.delete(token);
          }

          beforeNotify?.();
        });
      },
      free: () => {
        if (preparing === next) {
          preparing = undefined;
          send({ op: 'nextFree' });
        }
      },
    };
    preparing = next;

    return next;
  };

  const base: StackedGraph['base'] = (fn, { settles, notify: tell } = {}) => {
    const run = (): ReturnType<typeof fn> => {
      const settling = tokensOf(settles);

      send({ op: 'baseBegin' });
      phase = 'base';
      depth = 0;
      rolledBack = false;

      const end = (commit: boolean): void =>
        settled(send({ op: 'baseEnd', commit, settles: settling }));

      try {
        const result = fn(baseGraph);
        refuseAsync(result, 'base()');

        if (rolledBack) {
          fail('lenke: a transaction inside base() was rolled back, so none of base() is kept');
        }

        end(true);

        for (const token of settling) {
          open.delete(token);
        }

        return result;
      } catch (error) {
        end(false);

        throw error;
      }
    };

    return changing('base()', run, tell);
  };

  const copyAs = (baseOnly: boolean, light = false): RustGraph => {
    const copy = backend.graphClone(liveHandle(graph), light);

    try {
      backend.stack(copy, JSON.stringify({ op: 'flatten', base: baseOnly }));
    } catch (error) {
      backend.graphFree(copy);

      throw error;
    }

    return attachGraph(backend, copy);
  };

  const beginTransaction = (): void => {
    if (phase === 'base') {
      depth += 1;
    } else {
      graph.beginTransaction(); // refused, with the engine's reason
    }
  };
  const commitTransaction = (): void => {
    if (phase !== 'base' || depth === 0) {
      graph.commitTransaction(); // refused: none is open
    }

    depth -= 1;
  };
  const rollbackTransaction = (): void => {
    if (phase === 'base' && depth > 0) {
      depth = 0;
      rolledBack = true;
    }
  };

  const stacked = Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(graph),
      ...Object.getOwnPropertyDescriptors({
        begin,
        base,
        notify,
        nextBase,
        copyBase: ({ light }: { light?: boolean | undefined } = {}) => {
          expectIdle('copyBase()');

          return copyAs(true, light);
        },
        copy: () => copyAs(false),
        setClock: (next: typeof clock) => {
          clock = next;
          graph.setClock(next);

          return stacked;
        },
        beginTransaction,
        commitTransaction,
        rollbackTransaction,
        tx: () => {
          beginTransaction();

          return { commit: commitTransaction, rollback: rollbackTransaction };
        },
        transaction: <T>(fn: (g: RustGraph) => T): T => {
          beginTransaction();

          try {
            const result = fn(baseGraph);
            commitTransaction();

            return result;
          } catch (error) {
            rollbackTransaction();

            throw error;
          }
        },
      }),
    },
  ) as StackedGraph;

  const writeElements = (
    command: 'write' | 'nextPut',
    op: 'put' | 'merge' | 'delete',
    list: readonly object[] | Uint8Array,
    skipDangling = false,
  ): Uint8Array => {
    let payload: string;

    if (list instanceof Uint8Array) {
      payload = `{"op":"${command}","skipDangling":${skipDangling},"elements":[${linesAsItems(list)}]}`;

      return backend.stack(liveHandle(graph), payload);
    }

    try {
      payload = JSON.stringify({
        op: command,
        skipDangling,
        elements: list.map((element) => ({ ...element, op })),
      });
    } catch (error) {
      // A bigint, or a value that contains itself.
      throw new LenkeError(`lenke: ${op}(): ${(error as Error).message}`, {
        code: ErrorCode.InvalidValue,
      });
    }

    return backend.stack(liveHandle(graph), payload);
  };
  const write = (
    op: 'put' | 'merge' | 'delete',
    elements: OneOrMany<object> | Uint8Array,
    skipDangling?: boolean,
  ): readonly string[] => {
    const reply = writeElements(
      'write',
      op,
      Array.isArray(elements) || elements instanceof Uint8Array
        ? (elements as readonly object[] | Uint8Array)
        : [elements],
      skipDangling,
    );

    return (JSON.parse(decoder.decode(reply)) as { relabeled: string[] }).relabeled;
  };
  const baseGraph = Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(stacked),
      ...Object.getOwnPropertyDescriptors({
        put: ((elements, { skipDangling } = {}) =>
          write('put', elements, skipDangling)) satisfies BaseGraph['put'],
        merge: (elements: OneOrMany<ElementPatch>) => write('merge', elements),
        delete: (elements: OneOrMany<{ type: string; id: string }>) => {
          write('delete', elements);
        },
        read: ({ nodes, edges }: ElementIds) =>
          backend.stack(liveHandle(graph), JSON.stringify({ op: 'read', nodes, edges })),
      }),
    },
  ) as BaseGraph;

  watchers.set(stacked, onChange);

  return stacked;
};
