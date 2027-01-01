/**
 * Port lifecycle helpers — the copy-paste boilerplate every `MessagePort`-based
 * sync app otherwise reimplements (and easily gets wrong).
 *
 * A `MessagePort` does not say when its other end is gone, and both ends can go
 * without a word:
 *
 * - A tab that crashed would keep its standing queries in the worker forever.
 * - The browser runs the worker in the process of one of the tabs. If that one
 *   crashes, the worker is gone, and every other tab would show old rows forever.
 *
 * So each end holds a Web Lock and tells the other its name. The browser releases
 * a lock when its owner dies, however it dies, and whoever waits for it then knows.
 *
 * - A tab says `bye` on `pagehide`, and its lock covers what `bye` does not.
 * - A tab that loses the worker starts it again, and replays its queries.
 */

import { createSyncClient, type SyncClient, type SyncClientOptions } from './client.js';
import type { SyncEngine } from './feed/engine.js';
import type { SyncHost } from './host.js';

/** The sentinel a tab posts so the worker tears its host down promptly. */
export type ByeMessage = { readonly type: 'bye' };
const BYE: ByeMessage = { type: 'bye' };
const isBye = (m: unknown): m is ByeMessage => (m as { type?: unknown } | null)?.type === 'bye';

/** Names the lock that the sender holds for as long as it lives. Either end posts it. */
export type AliveMessage = { readonly type: 'alive'; readonly lock: string };
const isAlive = (m: unknown): m is AliveMessage =>
  (m as { type?: unknown } | null)?.type === 'alive';

// Absent outside a browser, and on a page that is not served over HTTPS.
const locks = (): LockManager | undefined =>
  (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;

/** Hold a new lock until `signal` aborts or this page or worker is gone. `onHeld` gets its name. */
const holdLock = (
  owner: 'tab' | 'worker',
  onHeld: (lock: string) => void,
  signal?: AbortSignal,
): void => {
  const lock = `lenke-${owner}-${globalThis.crypto.randomUUID()}`;
  void locks()?.request(lock, () => {
    if (signal?.aborted) {
      return undefined;
    }

    onHeld(lock);

    return new Promise<void>((release) => {
      signal?.addEventListener('abort', () => release());
    });
  });
};

/** Call `onGone` when nobody holds `lock` any more, unless `signal` aborts first. */
const whenReleased = (lock: string, onGone: () => void, signal?: AbortSignal): void => {
  // Shared, so that all who wait get it at the same moment.
  locks()
    ?.request(lock, { mode: 'shared', signal }, () => {
      if (!signal?.aborted) {
        onGone();
      }
    })
    .catch(() => {}); // the signal
};

/**
 * The subset of `MessagePort` these helpers drive (a real `MessagePort` — and so
 * `SharedWorker.port` — satisfies it). `onmessage` takes a `MessageEvent` so the
 * DOM port assigns cleanly; the helpers only read `event.data`.
 */
export type PortLike = {
  postMessage: (message: unknown) => void;
  start?: () => void;
  onmessage?: ((event: MessageEvent) => void) | null;
  // MessagePort has no typed 'close' event (only Chromium fires one at runtime),
  // so this stays optional and a real port satisfies it via its general overload.
  addEventListener?: (type: 'close', listener: () => void) => void;
};

/** Just the engine capability {@link servePort} needs — one host per connection. */
type HostFactory = Pick<SyncEngine, 'createHost'>;

/** A served connection: `sendStatus` pushes to its current host; `close` tears it down. */
export type ServedPort = { sendStatus: () => void; close: () => void };

/**
 * Serve ONE connection (a `MessagePort`) with the full host lifecycle: open a
 * host, pump inbound messages to it, tear it down on `bye` or when the tab's lock
 * is released (both revivable) or a `close` event (terminal, fires `onClose`),
 * and revive a fresh host if the port speaks again (bfcache). The returned `sendStatus` always targets the live
 * host (a no-op while shut).
 */
export const servePort = (
  engine: HostFactory,
  port: PortLike,
  opts: { onClose?: () => void } = {},
): ServedPort => {
  let host: SyncHost | null = null;

  const open = (): void => {
    host = engine.createHost({ send: (m) => port.postMessage(m) });
  };
  const shut = (): void => {
    if (host) {
      host.close();
      host = null;
    }
  };

  port.onmessage = (event) => {
    if (isBye(event.data)) {
      shut();

      return;
    }

    if (isAlive(event.data)) {
      whenReleased(event.data.lock, shut);

      return;
    }

    if (host === null) {
      open(); // bfcache revival: the tab came back after its bye
    }

    host?.receive(event.data);
  };

  const close = (): void => {
    shut();
    opts.onClose?.();
  };
  // Only recent Chromium fires 'close'; where present it's the terminal signal.
  port.addEventListener?.('close', close);
  open();
  port.start?.();

  return { sendStatus: () => host?.sendStatus(), close };
};

/** A running SharedWorker service — one host per tab, with a status broadcast. */
export type SharedWorkerService = {
  /** Push a fresh `status` to every live connection (call on connectivity flips). */
  broadcastStatus: () => void;
  /** Live connection count (for tests/diagnostics). */
  connectionCount: () => number;
};

/**
 * Wire `self.onconnect` (the SharedWorker global) to {@link servePort} for every
 * connecting tab — one host per connection, torn down correctly — collapsing the
 * whole worker-side `onconnect` block. `self.onconnect` is set synchronously (so
 * no early connection is missed), while the `engine` may still be booting: pass
 * a promise and each connection is served the moment it resolves. Use the
 * returned `broadcastStatus` to push status to every tab on an upstream
 * connectivity flip (`server.onConnectivity(() => svc.broadcastStatus())`).
 */
export const serveSharedWorker = (
  engine: HostFactory | Promise<HostFactory>,
): SharedWorkerService => {
  const hosts = new Set<SyncHost>();
  const ready = Promise.resolve(engine).then((e): HostFactory => ({
    createHost: (opts) => {
      const host = e.createHost(opts);
      hosts.add(host);

      return {
        ...host,
        close: () => {
          hosts.delete(host);
          host.close();
        },
      };
    },
  }));
  const held = new Promise<string>((resolve) => holdLock('worker', resolve));

  const onconnect = (event: { ports: readonly PortLike[] }): void => {
    const [port] = event.ports;

    if (!port) {
      return;
    }

    // Before the engine is ready: a tab must also notice a worker that dies while it starts.
    void held.then((lock) => port.postMessage({ type: 'alive', lock } satisfies AliveMessage));

    // Defer until the engine is ready; the port queues inbound messages until
    // `servePort` attaches its `onmessage`, so nothing is dropped.
    void ready.then((e) => servePort(e, port));
  };

  (globalThis as unknown as { onconnect: (e: { ports: readonly PortLike[] }) => void }).onconnect =
    onconnect;

  return {
    broadcastStatus: () => {
      for (const host of hosts) {
        host.sendStatus();
      }
    },
    connectionCount: () => hosts.size,
  };
};

type WorkerLike = { port: PortLike } | PortLike;

/** How long a tab waits for a sign of life before it connects again, in ms. It doubles each time. */
const FIRST_WAIT = 3000;
const LONGEST_WAIT = 30_000;

/**
 * Connect a tab to its SharedWorker: create a {@link SyncClient} over the port,
 * pump messages both ways, and look after the connection.
 *
 * Pass a function that makes the worker. If the worker dies, the function is
 * called again, live queries continue with the new one, and calls without an
 * outcome end as `unconfirmed`. The worker must use {@link serveSharedWorker}. A `SharedWorker` or a bare `MessagePort` works
 * too, but the tab cannot recover then: it keeps showing its last rows.
 */
export const connectSharedWorker = (
  worker: (() => WorkerLike) | WorkerLike,
  clientOpts: Omit<SyncClientOptions, 'send'> = {},
): SyncClient => {
  const make = typeof worker === 'function' ? worker : null;
  // Null while the page is hidden for good or in the back/forward cache: a message would open a new host for it.
  let port: PortLike | null = null;
  let connection = new AbortController();
  const client = createSyncClient({ ...clientOpts, send: (m) => port?.postMessage(m) });

  // What the lost worker said about its server no longer holds, and the next one answers only after a while.
  const lost = (): void => {
    const status = client.getStatus();

    if (status?.connected) {
      client.receive({ ...status, type: 'status', protocol: 1, connected: false });
    }
  };

  const connect = (patience = FIRST_WAIT): void => {
    connection = new AbortController();
    const { signal } = connection;
    const made = make ? make() : (worker as WorkerLike);
    const mine = 'port' in made ? made.port : made;
    let heard = false;
    port = mine;

    // Releasing this tab's lock also makes the worker close what it has for the old port, if it is alive after all.
    const again = (nextPatience?: number): void => {
      connection.abort();
      mine.onmessage = null;
      lost();
      connect(nextPatience);
      client.replay();
    };
    // A tab can connect to a worker whose process is just dying, or to one whose script did not load.
    // The first is over when a worker's lock is released, and the second when it answers.

    if (make) {
      void locks()
        ?.query()
        .then(({ held = [] }) =>
          held
            // Not those that other tabs were just given after waiting: that would send all tabs around in circles.
            .filter(({ name, mode }) => mode === 'exclusive' && name?.startsWith('lenke-worker-'))
            .forEach(({ name }) => whenReleased(name!, () => !heard && again(), signal)),
        );
    }

    const silence =
      make && locks()
        ? setTimeout(() => again(Math.min(patience * 2, LONGEST_WAIT)), patience)
        : undefined;
    signal.addEventListener('abort', () => clearTimeout(silence));

    mine.onmessage = ({ data }) => {
      if (!isAlive(data)) {
        client.receive(data);
      } else if (make) {
        heard = true;
        clearTimeout(silence);
        whenReleased(data.lock, again, signal);
      }
    };
    mine.start?.();
    holdLock(
      'tab',
      (lock) => mine.postMessage({ type: 'alive', lock } satisfies AliveMessage),
      signal,
    );
  };

  connect();

  // `pagehide` fires on close, navigation, AND bfcache entry; `pageshow`
  // persisted marks a bfcache revival. Guard `addEventListener` so a non-DOM
  // host (tests, Node) is a harmless no-op.
  const target = globalThis as unknown as {
    addEventListener?: (type: string, listener: (e: { persisted?: boolean }) => void) => void;
  };
  target.addEventListener?.('pagehide', () => {
    port?.postMessage(BYE);
    port = null;
    connection.abort(); // a page that holds a lock is not kept in the back/forward cache
  });
  target.addEventListener?.('pageshow', (e) => {
    if (e.persisted) {
      lost();
      connect();
      client.replay();
    }
  });

  return client;
};
