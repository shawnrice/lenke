/**
 * Keeps a stacked store in step with a server. The server's feed is the only thing that writes the base; a call shows a
 * guess on top of it until its outcome is known.
 */
import { ErrorCode, isLenkeError, LenkeError } from '@lenke/errors';
import type { ElementData, NextBase, StackedStore } from '@lenke/native';

import { createSyncHost, type SyncHost } from '../host.js';
import {
  toWireError,
  type CallOutcome,
  type ConnectionStatus,
  type HostMessage,
} from '../protocol.js';
import { createCalls, type CallDefinitions } from './calls.js';
import {
  addChanged,
  applyChanges,
  type Changed,
  type Changes,
  type FeedChange,
  type FeedMessage,
  type FullCopyMessage,
  isFeedMessage,
  isFullCopyMessage,
  noChanges,
  unknownMessage,
} from './messages.js';
import type { SavedCopy, SavedRest } from './saved.js';
import { type Messages, readStream, realTimers, type Timers } from './stream.js';

export type SyncEngineOptions = {
  /** Built on `createStackedGraph`. The engine is its only writer. */
  store: StackedStore;
  /**
   * Open the feed: every change after position `after`, then new ones as they happen. The server sends a heartbeat as
   * soon as it is connected, and again whenever it has had nothing else to send for a while.
   */
  feed: (after: number, opts: { signal: AbortSignal }) => Messages<FeedMessage>;
  /** Everything the user can see now, and the feed position of that same moment, which comes last. */
  fullCopy: (opts: { signal: AbortSignal }) => Messages<FullCopyMessage>;
  /** The calls a tab can make, by name. */
  calls?: CallDefinitions;
  /** The feed position of the data already in `store`. Leave it out when there is none, to start with a full copy. */
  position?: number | undefined;
  /**
   * The `rest` that a saved copy's `load()` returned. It is added a little at a time, and connecting comes after it. Until
   * then a query that reads only the first labels is complete, and others are not.
   */
  rest?: SavedRest | undefined;
  /**
   * Where to keep the confirmed data for the next start, from `createSavedCopy`. Pass the `position` that its `load()`
   * returned too. Without this nothing is saved.
   */
  saved?: Pick<SavedCopy, 'save'>;
  /**
   * Milliseconds from a change to the save that includes it, and so also between saves. An old copy only means more to catch
   * up on. Default 60,000.
   */
  saveInterval?: number;
  /**
   * Milliseconds between telling live queries of the server's changes, at the least. The first change after a quiet time is
   * told at once, and so are the user's own calls. The data itself is always up to date. Default 100.
   */
  updateInterval?: number;
  /** Milliseconds a call waits for its answer, unless it sets its own `timeout`. Default 10,000. */
  callTimeout?: number;
  /** Milliseconds without a message before a connection counts as dead. Longer than two heartbeats. Default 30,000. */
  idleTimeout?: number;
  /** Delay before connecting again: `baseMs`, doubled for each failure in a row, up to `maxMs`. Default 250 and 30,000. */
  retry?: { baseMs?: number; maxMs?: number };
  /** Told about every lost connection, every unusable message and every failed save. The engine has already dealt with it. */
  onError?: (error: unknown) => void;
  /** For tests. */
  timers?: Timers;
};

export type SyncStatus = ConnectionStatus & {
  /** Whether all of the server's data has loaded. Until then an empty result can mean "not loaded yet". */
  complete: boolean;
  /** Calls without an outcome. */
  pendingCalls: number;
};

export type SyncEngine = {
  readonly store: StackedStore;
  /** The feed position the base is at. Undefined until all of the data is in it. Save it with `copyBase()`, in one step. */
  readonly position: number | undefined;
  status: () => SyncStatus;
  /** Told when {@link status} changes; returns an unsubscribe function. */
  onStatus: (listener: () => void) => () => void;
  /** Make a call from the worker itself. A tab uses `client.run`. `id` must be unique; `after` names calls by it. */
  run: (
    name: string,
    args: unknown,
    opts: { id: string; after?: readonly string[] | undefined },
  ) => Promise<CallOutcome>;
  /** Serve one tab. */
  createHost: (opts: { send: (message: HostMessage) => void }) => SyncHost;
  /**
   * Save now, for example before signing out. Resolves when it is on disk, or at once if there is nothing new or the data
   * is known to be wrong. Rejects if it could not be written.
   */
  save: () => Promise<void>;
  /** Disconnect, and give every call an outcome. A save that has started is finished, but no other is made. Close the engine before freeing its store. */
  close: () => void;
};

/** Changes applied in one step at most. Open guesses are rerun once per step, so a catch-up is not one step per change. */
const BATCH = 1000;
/** Elements of a full copy written at a time, and looked at when removing what is not in it. About a millisecond each. */
const PUT = 250;
const SWEEP = 2000;

/** Thrown out of a connection to end it because the local copy has to be replaced. */
class NeedsFullCopy extends Error {}

export const createSyncEngine = (options: SyncEngineOptions): SyncEngine => {
  const { store, timers = realTimers, onError = () => {} } = options;
  const { baseMs = 250, maxMs = 30_000 } = options.retry ?? {};
  const { saveInterval = 60_000, updateInterval = 100 } = options;
  const read = { idleMs: options.idleTimeout ?? 30_000, timers };

  let { position } = options;
  let needsCopy = position === undefined;
  /** What is still to be added to the first part of the saved copy. */
  let { rest } = options;
  const first = rest?.labels;
  const restOver = Promise.withResolvers<void>();
  /** A full copy was taken because of unusable data, and nothing has been applied since. */
  let repairing = false;
  let connected = false;
  let stopped: LenkeError | undefined;
  const closing = new AbortController();
  const hosts = new Set<SyncHost>();
  const statusListeners = new Set<() => void>();

  const statusChanged = (): void => {
    for (const host of hosts) {
      host.sendStatus();
    }

    for (const listener of statusListeners) {
      listener();
    }
  };

  const refusal = (): LenkeError | undefined => {
    if (stopped) {
      return stopped;
    }

    return connected
      ? undefined
      : new LenkeError('lenke: not connected to the server, so nothing can be changed', {
          code: ErrorCode.Offline,
        });
  };

  const calls = createCalls({
    store,
    definitions: options.calls ?? {},
    timeout: options.callTimeout ?? 10_000,
    timers,
    position: () => position,
    refusal,
    onChange: statusChanged,
  });

  const setConnected = (now: boolean): void => {
    if (connected === now) {
      return;
    }

    connected = now;

    if (!now) {
      calls.refuseWaiting(refusal() as LenkeError);
    }

    statusChanged();
  };

  /** Give up for good. An old build that skipped what it does not know would lose data without a sign. */
  const stop = (error: LenkeError): void => {
    stopped = error;
    closing.abort(error);
  };

  // ------------------------------------------------------------- telling live queries ---

  /** Runs for a while after they were told. A change meanwhile is told when it ends. */
  let toldTimer: unknown;
  let untold = false;

  const told = (): void => {
    timers.clear(toldTimer);
    toldTimer = undefined;
    untold = false;

    if (closing.signal.aborted) {
      return;
    }

    toldTimer = timers.set(() => {
      toldTimer = undefined;

      if (untold) {
        tell();
      }
    }, updateInterval);
  };

  const tell = (): void => {
    told();
    store.graph.notify();
  };

  /** Write the base and move the position in one step, dropping the guesses whose effect is now in it. */
  const advance = (
    to: number,
    write: Parameters<StackedStore['base']>[0],
    settles = calls.settledBy(to),
  ): void => {
    // The end of a call's guess and the news of its outcome belong together.
    const now = toldTimer === undefined || settles.length > 0;

    store.base(
      (base) => {
        write(base);
        moves += 1;
        position = to; // last, so only if all of it was written, and before any subscriber looks
      },
      { settles, notify: false },
    );

    calls.forgetClosed();

    // Only now: if the write failed, what was not told before it still is not.
    if (now) {
      tell();
    } else {
      untold = true;
    }
  };

  // ------------------------------------------------------------------- saving ---

  /**
   * How often the position or the data has moved, and what that was at the last save. Not the position: a full copy that
   * repairs the data can have the position of the wrong data it replaces.
   */
  let moves = 0;
  let savedMoves = 0;
  /** What changed since the last save. Undefined: anything may have, after a full copy. */
  let unsaved: Changes | undefined = noChanges();
  let saving: Promise<void> | undefined;
  let saveTimer: unknown;

  const save = async (): Promise<void> => {
    // One at a time: of two running at once, the older could be written last.
    while (saving) {
      await saving.catch(() => undefined);
    }

    // `needsCopy` and `stopped`: the local data may be wrong, and what is on disk may still be right.
    if (!options.saved || needsCopy || moves === savedMoves || closing.signal.aborted) {
      return;
    }

    timers.clear(saveTimer);
    saveTimer = undefined;
    const now = moves;
    const changed: Changed | undefined = unsaved;
    unsaved = noChanges(); // the saved copy has been told, and remembers it if this save fails
    saving = options.saved.save(store, position as number, changed);

    try {
      await saving;
      savedMoves = now;
    } catch (error) {
      saveLater(saveInterval);

      throw error;
    } finally {
      saving = undefined;
    }
  };

  const saveLater = (ms: number): void => {
    if (!options.saved || closing.signal.aborted) {
      return;
    }

    // Closing the last tab is no occasion to save: Chromium ends the worker at once, before a save can finish.
    saveTimer ??= timers.set(() => {
      saveTimer = undefined;
      save().catch(onError);
    }, ms);
  };

  // ------------------------------------------------------------------ the feed ---

  let waiting: { to: number; changes: FeedChange[] } | undefined;
  let flushTimer: unknown;

  /** The local copy is wrong, or the server broke its promises. Replacing the copy is tried once. */
  const unusable = (why: unknown): Error => {
    const error = isLenkeError(why)
      ? why
      : new LenkeError(why instanceof Error ? why.message : String(why), {
          code: ErrorCode.InvalidShape,
          cause: why,
        });

    if (repairing) {
      stop(error);

      return error;
    }

    repairing = true;
    needsCopy = true;

    return new NeedsFullCopy(error.message, { cause: error });
  };

  const flush = (): void => {
    timers.clear(flushTimer);
    flushTimer = undefined;
    const batch = waiting;
    waiting = undefined;

    if (!batch) {
      return;
    }

    if (batch.changes.length === 0 && calls.settledBy(batch.to).length === 0) {
      moves += 1;
      position = batch.to; // a heartbeat, which is not worth a save of its own

      return;
    }

    let changed = noChanges() as Changed;

    try {
      advance(batch.to, (base) => {
        changed = applyChanges(base, batch.changes);
      });
    } catch (error) {
      throw unusable(error);
    }

    if (unsaved) {
      addChanged(unsaved, changed);
    }

    if (batch.changes.length > 0) {
      repairing = false;
      saveLater(saveInterval);
    }
  };

  /** Lets a failure in a flush that a timer started end the connection it came from. */
  let endFeed: ((reason: unknown) => void) | undefined;

  const receive = (message: FeedMessage): void => {
    if (!isFeedMessage(message)) {
      flush(); // what came before it is good
      const error = unknownMessage(message);
      stop(error);

      throw error;
    }

    if ('tooFarBehind' in message) {
      needsCopy = true;

      throw new NeedsFullCopy('lenke: the server no longer has the changes after our position');
    }

    const last = waiting?.to ?? position ?? -Infinity;

    if (message.position < last || (message.position === last && message.changes.length > 0)) {
      throw unusable(
        new LenkeError(`lenke: the feed went back, from position ${last} to ${message.position}`, {
          code: ErrorCode.InvalidShape,
        }),
      );
    }

    setConnected(true);

    if (message.position === last) {
      return;
    }

    waiting ??= { to: last, changes: [] };
    waiting.to = message.position;

    for (const change of message.changes) {
      waiting.changes.push(change);
    }

    if (waiting.changes.length >= BATCH) {
      flush();
    } else {
      // Messages that arrive together are applied together.
      flushTimer ??= timers.set(() => {
        try {
          flush();
        } catch (error) {
          endFeed?.(error);
        }
      }, 0);
    }
  };

  const followFeed = async (onMessage: () => void): Promise<void> => {
    closing.signal.throwIfAborted(); // `end` below would never hear of it
    const connection = new AbortController();
    const end = (): void => connection.abort(closing.signal.reason);
    closing.signal.addEventListener('abort', end);
    endFeed = (reason) => connection.abort(reason);

    try {
      await readStream(
        (signal) => options.feed(position as number, { signal }),
        (message) => {
          receive(message);
          onMessage();
        },
        { ...read, signal: connection.signal },
      );
    } finally {
      closing.signal.removeEventListener('abort', end);
    }
  };

  // -------------------------------------------------------------- the full copy ---

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        timers.clear(timer);
        closing.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = timers.set(done, ms);
      closing.signal.addEventListener('abort', done);
    });

  let next: NextBase | undefined;

  /**
   * Make the base exactly these elements. It is prepared a little at a time, and shown at once by `swap`. Closing the
   * engine meanwhile frees it, and then the next step throws.
   */
  const prepare = async (nodes: ElementData[], edges: ElementData[]): Promise<NextBase> => {
    const mine = store.graph.nextBase();
    next = mine;

    for (const list of [nodes, edges]) {
      for (let i = 0; i < list.length; i += PUT) {
        mine.put(list.slice(i, i + PUT));
        await timers.breathe();
      }
    }

    while (!mine.sweep(SWEEP)) {
      await timers.breathe();
    }

    return mine;
  };

  /** The data has just become whole. Rows need not have changed, but what an empty result means has. */
  const nowComplete = (): void => {
    for (const host of hosts) {
      host.refresh();
    }

    statusChanged();
  };

  /** Freeing the base that was replaced takes a moment as well, so it is not done in the same step. */
  const freeOld = async (): Promise<void> => {
    await pause(0);
    next?.free();
    next = undefined;
  };

  /** Add the rest of the saved copy, shown in one step at the end. If it cannot be used, a full copy is next. */
  const addRest = async (from: SavedRest): Promise<void> => {
    try {
      const mine = store.graph.nextBase({ keep: true, without: from.newer?.without });
      next = mine;

      for await (const block of from.read()) {
        mine.add(block);
        await timers.breathe();
      }

      // Most are there already, but not those to what has just been added.
      for (const lines of from.newer?.edges() ?? []) {
        mine.put(lines);
        await timers.breathe();
      }

      while (!mine.sweep(SWEEP)) {
        await timers.breathe();
      }

      mine.swap({
        beforeNotify: () => {
          ({ position } = from);
          needsCopy = false;
        },
      });
    } catch (error) {
      next?.free();
      next = undefined;

      // As in `takeFullCopy`: closed, or the app wrote to the base, and then it is read again.
      if (isLenkeError(error) && error.code === ErrorCode.InvalidGraphOp) {
        throw error;
      }

      onError(error);
    }

    rest = undefined;
    restOver.resolve();

    if (!needsCopy) {
      nowComplete();
      await freeOld();
    }
  };

  const takeFullCopy = async (): Promise<void> => {
    const nodes: ElementData[] = [];
    const edges: ElementData[] = [];
    let at: number | undefined;
    await readStream(
      (signal) => options.fullCopy({ signal }),
      (message) => {
        if (!isFullCopyMessage(message)) {
          const error = unknownMessage(message);
          stop(error);

          throw error;
        }

        if ('position' in message) {
          at = message.position;

          return 'done';
        }

        for (const element of message.elements) {
          (element.type === 'node' ? nodes : edges).push(element);
        }

        return undefined;
      },
      { ...read, signal: closing.signal },
    );

    if (at === undefined) {
      throw new LenkeError('lenke: the full copy was cut off before its end', {
        code: ErrorCode.InvalidShape,
      });
    }

    const isFirst = position === undefined;

    // The server went back, for example to a backup. Calls it has forgotten will never come through the feed.
    const wentBack = !isFirst && at < (position as number);

    const to = at;

    try {
      const ready = await prepare(nodes, edges);
      ready.swap({
        settles: calls.settledBy(wentBack ? Infinity : to),
        beforeNotify: () => {
          moves += 1;
          unsaved = undefined;
          position = to; // before any subscriber looks
        },
      });
      calls.forgetClosed();
    } catch (error) {
      next?.free();
      next = undefined;

      // Closed meanwhile. Or the app wrote to the base, for example to create an index, and the next try will do.
      if (isLenkeError(error) && error.code === ErrorCode.InvalidGraphOp) {
        throw error;
      }

      repairing = true; // there is nothing better to fetch

      throw unusable(error);
    }

    needsCopy = false;
    timers.clear(saveTimer);
    saveTimer = undefined;
    saveLater(0); // it was the slowest thing to get

    if (isFirst) {
      nowComplete();
    }

    await freeOld();
  };

  // --------------------------------------------------------------- the connection ---

  const connect = async (): Promise<void> => {
    let failures = 0;

    while (!closing.signal.aborted) {
      try {
        if (rest) {
          await addRest(rest);
        }

        if (needsCopy) {
          await takeFullCopy();
        }

        await followFeed(() => {
          failures = 0;
        });
      } catch (error) {
        if (!closing.signal.aborted || stopped) {
          onError(error instanceof NeedsFullCopy ? (error.cause ?? error) : error);
        }
      }

      if (closing.signal.aborted && !stopped) {
        return; // closed, so the store may be gone
      }

      try {
        flush(); // the next connection starts from the position this moves
      } catch (error) {
        onError(error instanceof NeedsFullCopy ? error.cause : error);
      }

      setConnected(false);

      if (!stopped) {
        await pause(Math.min(maxMs, baseMs * 2 ** failures));
        failures += 1;
      }
    }

    if (stopped) {
      statusChanged();
    }
  };

  void connect();

  const isComplete = (query: string, lang: 'gql' | 'gremlin'): boolean =>
    position !== undefined || (first !== undefined && store.graph.readsOnly(query, first, lang));

  const status = (): SyncStatus => ({
    connected,
    complete: position !== undefined,
    pendingCalls: calls.pending(),
    ...(stopped ? { stopped: toWireError(stopped) } : {}),
  });

  return {
    store,
    get position() {
      return position;
    },
    status,
    onStatus: (listener) => {
      statusListeners.add(listener);

      return () => statusListeners.delete(listener);
    },
    save,
    run: (name, args, { id, after = [] }) => calls.run(name, args, id, after),
    createHost: ({ send }) => {
      const host = createSyncHost(store, {
        send,
        isComplete,
        ready: (query, lang) => (rest && !isComplete(query, lang) ? restOver.promise : undefined),
        pendingWrites: calls.pending,
        connection: () => {
          const now = status();

          return {
            connected: now.connected,
            ...(now.stopped ? { stopped: now.stopped } : {}),
          };
        },
        call: ({ name, args, req, after }) => calls.run(name, args, req, after ?? []),
      });
      hosts.add(host);

      return {
        ...host,
        close: () => {
          hosts.delete(host);
          host.close();
        },
      };
    },
    close: () => {
      closing.abort(
        new LenkeError('lenke: the sync engine was closed', { code: ErrorCode.Offline }),
      );
      timers.clear(flushTimer);
      timers.clear(saveTimer);

      if (untold) {
        tell();
      }

      timers.clear(toldTimer);
      connected = false;
      next?.free();
      next = undefined;
      calls.close();
      hosts.clear();
      statusListeners.clear();
    },
  };
};
