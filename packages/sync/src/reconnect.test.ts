// createReconnectingClient over a controllable in-process transport: a real
// createSyncHost sits on one shared store (the "server"); the transport can be
// cut and will re-dial. Proves the three guarantees — standing queries
// re-subscribe after a reconnect, a write issued while offline lands once the
// wire returns, and connectivity flips are observable — without a real socket.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { createStore, graphFromNdjson } from '@lenke/native';
import { createFfiEngineBackend } from '@lenke/native/ffi-engine';

import { createSyncHost } from './host.js';
import type { HostMessage } from './protocol.js';
import { createReconnectingClient } from './reconnect.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;
const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(`[reconnect.test] skipping: ${LIB} not found — run \`bun run build:rust\` first.`);
}

const NDJSON = ['a', 'b']
  .map((id) => `{"type":"node","id":"${id}","labels":["Person"],"properties":{"name":"${id}"}}`)
  .join('\n');

// Track every store so its native graph handle is released after each test; a
// leaked handle otherwise trips the GC-backstop warning when the finalizer runs.
const created: ReturnType<typeof createStore>[] = [];

afterEach(() => {
  for (const store of created.splice(0)) {
    store.free();
  }
});

const newStore = (): ReturnType<typeof createStore> => {
  const store = createStore(
    graphFromNdjson(createFfiEngineBackend(LIB), new TextEncoder().encode(NDJSON)),
  );
  created.push(store);

  return store;
};

/** Spin until `pred()` holds, pumping micro/macro tasks; fails loudly on timeout. */
const until = async (pred: () => boolean, label: string): Promise<void> => {
  for (let i = 0; i < 500; i++) {
    if (pred()) {
      return;
    }

    await new Promise((r) => setTimeout(r, 1));
  }

  throw new Error(`until: condition never held — ${label}`);
};

const suite = hasLib ? describe : describe.skip;

suite('createReconnectingClient', () => {
  if (!hasLib) {
    return;
  }

  // A controllable transport: each connection gets a fresh host over the shared
  // store (exactly the per-socket-host topology a server runs). `cut()` drops
  // the live connection, which triggers the manager's re-dial.
  const makeTransport = (store: ReturnType<typeof createStore>, opts?: { syncOpen?: boolean }) => {
    let liveClosed: (() => void) | null = null;
    let liveHost: ReturnType<typeof createSyncHost> | null = null;
    let allow = true; // when false, every dial fails to open (a held outage)
    let connects = 0;

    const connect: Parameters<typeof createReconnectingClient>[0]['connect'] = ({
      opened,
      received,
      closed,
    }) => {
      if (!allow) {
        queueMicrotask(closed); // dial fails; the manager backs off and retries

        return { send: () => {}, close: () => {} };
      }

      connects++;
      const host = createSyncHost(store, {
        send: (m: HostMessage) => queueMicrotask(() => received(m)),
      });
      liveHost = host;
      liveClosed = closed;

      // A real socket opens asynchronously; a MessagePort/test double may fire
      // opened() synchronously during connect() — exercise both.
      if (opts?.syncOpen) {
        opened();
      } else {
        queueMicrotask(opened);
      }

      return {
        send: (m) => {
          if (liveHost === host) {
            queueMicrotask(() => host.receive(m));
          }
        },
        close: () => {
          if (liveHost === host) {
            liveHost = null;
            liveClosed = null;
            host.close();
          }
        },
      };
    };

    const cut = (): void => {
      const closed = liveClosed;
      liveHost?.close();
      liveHost = null;
      liveClosed = null;
      closed?.(); // the manager schedules a re-dial
    };

    // Hold the wire down (drop the live socket, refuse new dials) / let it back.
    const goOffline = (): void => {
      allow = false;
      cut();
    };
    const goOnline = (): void => {
      allow = true;
    };

    return { connect, cut, goOffline, goOnline, connects: () => connects };
  };

  test('a connection that closes synchronously during connect() is released, not leaked', () => {
    let dials = 0;
    let closes = 0;

    const client = createReconnectingClient({
      // First dial's transport fails immediately: it calls closed() SYNCHRONOUSLY
      // during connect(). Before the fix, `held.c` was still null inside that
      // callback, so the just-returned conn was orphaned and its close() never ran.
      connect: ({ closed }) => {
        dials += 1;

        const close = (): void => {
          closes += 1;
        };

        if (dials === 1) {
          closed();
        }

        return { send: () => {}, close };
      },
      // Long backoff so the scheduled re-dial can't fire during this synchronous test.
      retry: { baseMs: 100_000, maxMs: 100_000 },
    });

    expect(dials).toBe(1);
    expect(closes).toBe(1); // the orphaned conn was closed, not leaked

    client.close();
  });

  test('re-subscribes a standing query after a reconnect', async () => {
    const store = newStore();
    const t = makeTransport(store);
    const client = createReconnectingClient({ connect: t.connect, retry: { baseMs: 1, maxMs: 5 } });

    const live = client.liveQuery('MATCH (p:Person) RETURN p.name', { deps: null });
    live.subscribe(() => {}); // one persistent subscriber keeps the wire sub alive
    await until(() => live.getSnapshot().rows.length === 2, 'initial rows');

    // Drop the socket, then write to the shared store while offline.
    t.cut();
    await until(() => !client.connected(), 'goes offline on cut');
    store.mutate((g) => g.query("INSERT (:Person {name: 'carol'})"));

    // The manager re-dials; the re-subscribed query re-answers current rows.
    await until(() => client.connected(), 'reconnects');
    await until(() => live.getSnapshot().rows.length === 3, 'rows reflect the offline write');
    expect(t.connects()).toBeGreaterThanOrEqual(2);

    client.close();
  });

  test('a mutate issued while offline lands after reconnect', async () => {
    const store = newStore();
    const t = makeTransport(store);
    const client = createReconnectingClient({ connect: t.connect, retry: { baseMs: 1, maxMs: 5 } });

    const live = client.liveQuery('MATCH (p:Person) RETURN p.name', { deps: null });
    live.subscribe(() => {});
    await until(() => live.getSnapshot().rows.length === 2, 'initial rows');

    // Hold the wire down so the write genuinely parks (not a timing race).
    t.goOffline();
    await until(() => !client.connected(), 'offline');
    let acked = false;
    const done = client.mutate("INSERT (:Person {name: 'dave'})").then(() => {
      acked = true;
    });
    // While the outage is held open, the parked write must not settle.
    await new Promise((r) => setTimeout(r, 10));
    expect(acked).toBe(false);

    t.goOnline(); // the next re-dial succeeds; replay re-sends the parked write
    await done; // resolves only once the wire returns and the ack arrives
    expect(acked).toBe(true);
    await until(() => live.getSnapshot().rows.length === 3, 'the parked write is visible');

    client.close();
  });

  test('the clientId and the cleanup writes survive a reconnect', async () => {
    const store = newStore();
    const t = makeTransport(store);
    const client = createReconnectingClient({
      connect: t.connect,
      retry: { baseMs: 1, maxMs: 5 },
      clientId: 'me',
    });
    const present = (): number => store.graph.query('MATCH (p:Presence) RETURN p.sid').length;

    expect(client.clientId).toBe('me');
    await until(() => client.connected(), 'first open');
    client.onDisconnect([{ text: 'MATCH (p:Presence) DETACH DELETE p' }]);
    await client.mutate("INSERT (:Presence {sid: 'me'})");
    expect(present()).toBe(1);

    t.cut(); // the first host runs the cleanup
    await until(() => present() === 0, 'gone after the first drop');
    await until(() => client.connected(), 'reconnect');

    await client.mutate("INSERT (:Presence {sid: 'me'})");
    expect(present()).toBe(1);

    t.cut(); // the second host knows it only because replay sent it again
    await until(() => present() === 0, 'gone after the second drop');

    client.close();
  });

  test('reports connectivity flips and stops re-dialing on close', async () => {
    const store = newStore();
    const t = makeTransport(store);
    const flips: boolean[] = [];
    const client = createReconnectingClient({ connect: t.connect, retry: { baseMs: 1, maxMs: 5 } });
    client.onConnectivity((u) => flips.push(u));

    await until(() => client.connected(), 'first open');
    t.cut();
    await until(() => !client.connected(), 'drop observed');
    await until(() => client.connected(), 'auto-reconnect');

    expect(flips).toEqual([true, false, true]);

    client.close();
    expect(client.connected()).toBe(false);

    // After close, a cut must not resurrect the connection.
    const before = t.connects();
    t.cut();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.connects()).toBe(before);
  });

  test('a synchronously-opening transport still re-subscribes on reconnect', async () => {
    // opened() fires DURING connect() (a MessagePort / test double). The manager
    // must still replay over the live connection, not a null one.
    const store = newStore();
    const t = makeTransport(store, { syncOpen: true });
    const client = createReconnectingClient({ connect: t.connect, retry: { baseMs: 1, maxMs: 5 } });

    const live = client.liveQuery('MATCH (p:Person) RETURN p.name', { deps: null });
    live.subscribe(() => {});
    await until(
      () => live.getSnapshot().rows.length === 2,
      'initial rows over a sync-open transport',
    );

    // Reconnect: the re-subscribe must reach the fresh host (a null-conn replay
    // would drop it and the new row would never appear).
    t.cut();
    store.mutate((g) => g.query("INSERT (:Person {name: 'carol'})"));
    await until(
      () => live.getSnapshot().rows.length === 3,
      're-subscribed after a sync-open reconnect',
    );

    client.close();
  });
});
