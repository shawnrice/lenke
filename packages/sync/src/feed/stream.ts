/** Reading one connection to the server: until it ends, fails, goes silent or is no longer wanted. */
import { ErrorCode, LenkeError } from '@lenke/errors';

/** `setTimeout` and `clearTimeout`, replaceable so that a test controls time. */
export type Timers = {
  set: (fn: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
  /**
   * Called between the steps of long work. After a few milliseconds of it, a promise to wait for, so that what a tab asked
   * meanwhile is answered first. Until then, undefined.
   */
  breathe: () => Promise<void> | undefined;
};

/** Milliseconds of work before something else gets its turn. */
const SLICE = 5;
let since = 0;

export const realTimers: Timers = {
  breathe: () => {
    if (performance.now() - since < SLICE) {
      return undefined;
    }

    // A message and not a timer, which browsers delay by 4 ms or more.
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        since = performance.now();
        resolve();
      };
      port2.postMessage(undefined);
    });
  },
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** A stream of messages from the server, or a promise of one. */
export type Messages<T> = AsyncIterable<T> | Promise<AsyncIterable<T>>;

type ReadOptions = {
  /** Ends the read, by throwing the signal's reason. */
  signal: AbortSignal;
  /** The longest silence before the connection counts as dead. A dead connection can look open. */
  idleMs: number;
  timers: Timers;
};

/**
 * Open a stream and pass each message to `onMessage`, until the stream ends or `onMessage` returns `'done'`. Throws what
 * the stream or `onMessage` throws. However it finishes, the signal given to `open` is aborted.
 */
export const readStream = async <T>(
  open: (signal: AbortSignal) => Messages<T>,
  onMessage: (message: T) => 'done' | void,
  { signal, idleMs, timers }: ReadOptions,
): Promise<void> => {
  const connection = new AbortController();
  let cut: { reason: unknown } | undefined;
  let interrupt: ((reason: unknown) => void) | undefined;
  const end = (reason: unknown): void => {
    cut ??= { reason };
    interrupt?.(reason);
  };

  // One `interrupt` per step. Racing every step against one long-lived promise would keep a reaction on it for each
  // message, for as long as the connection lasts.
  const orCut = <V>(run: () => V | Promise<V>): Promise<V> =>
    new Promise<V>((resolve, reject) => {
      interrupt = reject;

      if (cut) {
        reject(cut.reason);
      } else {
        Promise.resolve().then(run).then(resolve, reject);
      }
    });

  let timer: unknown;
  const rearm = (): void => {
    timers.clear(timer);
    timer = timers.set(() => {
      end(
        new LenkeError(`lenke: the server sent nothing for ${idleMs} ms`, {
          code: ErrorCode.Timeout,
        }),
      );
    }, idleMs);
  };
  const aborted = (): void => end(signal.reason);
  signal.addEventListener('abort', aborted);

  if (signal.aborted) {
    aborted();
  }

  let iterator: AsyncIterator<T> | undefined;

  try {
    rearm();
    const stream = await orCut(() => open(connection.signal));
    iterator = stream[Symbol.asyncIterator]();

    for (;;) {
      const source = iterator;
      const step = await orCut(() => source.next());

      if (step.done) {
        return;
      }

      rearm();

      if (onMessage(step.value) === 'done') {
        return;
      }

      // Messages that are here already would otherwise be read without a break.
      await timers.breathe();
    }
  } finally {
    timers.clear(timer);
    signal.removeEventListener('abort', aborted);
    connection.abort();
    // Not awaited: a generator stuck in an `await` answers `return()` only when that settles, which may be never.
    Promise.resolve()
      .then(() => iterator?.return?.())
      .catch(() => {});
  }
};
