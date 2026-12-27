// The SharedWorker: one lenke store per origin, shared by every tab.
//
// Boot order: the copy saved in OPFS (or an empty graph) → a sync engine that
// follows the server's feed → one protocol host per connecting tab.
//
// The server is authoritative, and its feed is the only thing that writes the
// confirmed data. A call made here shows its change at once, as a guess on top;
// the guess goes away when the real change arrives, or when the call fails.
// While there is no connection the map still answers every query, but is
// read-only.

import { createStackedGraph, createStore } from '@lenke/native';
import { createWasmEngineBackend } from '@lenke/native/wasm-engine';
import {
  createSavedCopy,
  createSyncEngine,
  type FeedMessage,
  type FullCopyMessage,
  importSnapshotKey,
  serveSharedWorker,
} from '@lenke/sync';

// oxlint-disable-next-line boundaries/no-cross-package-relative-import -- Vite `?url` asset import of the compiled wasm build output; a build artifact has no package entry point.
import wasmUrl from '../../crates/lenke-engine/target-wasm/wasm32-unknown-unknown/release/lenke_engine.wasm?url';

const USER_ID = 'demo'; // a real app: the authenticated user

// A test hook, not a pattern: the tab may put a hex AES key and a server URL in
// the worker's name (see main.tsx), so the e2e suite can run the durable,
// encrypted path and an offline session. A real app delivers the key at login,
// over the port, and never puts it in a URL.
const demoOptions = ((): { key?: string; server?: string } => {
  const name = (globalThis as { name?: string }).name ?? '';
  const at = name.indexOf('#');

  try {
    return at < 0 ? {} : (JSON.parse(name.slice(at + 1)) as { key?: string; server?: string });
  } catch {
    return {};
  }
})();
const SERVER_URL = demoOptions.server ?? 'http://localhost:8787';

const hexBytes = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

/** Read a response of one JSON value per line, as it arrives. */
// oxlint-disable-next-line func-style -- a generator cannot be an arrow function
async function* lines<T>(path: string, signal: AbortSignal): AsyncGenerator<T> {
  const response = await fetch(SERVER_URL + path, { signal });

  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let rest = '';

  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      return;
    }

    const parts = (rest + decoder.decode(value, { stream: true })).split('\n');
    rest = parts.pop() ?? '';

    for (const part of parts) {
      yield JSON.parse(part) as T;
    }
  }
}

const boot = async () => {
  const backend = await createWasmEngineBackend(fetch(wasmUrl));

  // The confirmed data is kept in OPFS only if there is a key to seal it with. The
  // demo has no login, so normally it has none, and every start takes a full copy.
  const saved = demoOptions.key
    ? createSavedCopy({
        userId: USER_ID,
        key: await importSnapshotKey(hexBytes(demoOptions.key)),
        version: 'service-map-v2', // change it when a new build cannot use the old data
      })
    : undefined;
  const { graph, position } = saved
    ? await saved.load(backend)
    : { graph: createStackedGraph(backend), position: undefined };

  // The write (`WHERE s.sid = $sid`) and the blast radius (`WHERE x.sid = $sid`)
  // look a service up by its id. The planner uses the index by itself.
  graph.base((base) => base.createIndex({ on: 'vertex', kind: 'hash', keys: ['sid'] }));

  return createSyncEngine({
    store: createStore(graph),
    position,
    ...(saved ? { saved } : {}),
    feed: (after, { signal }) => lines<FeedMessage>(`/feed?after=${after}`, signal),
    fullCopy: ({ signal }) => lines<FullCopyMessage>('/copy', signal),
    calls: {
      setStatus: {
        apply: (tx, args: { sid: string; status: string }) => {
          tx.query('MATCH (s:Service) WHERE s.sid = $sid SET s.status = $status', args);
        },
        send: async (args, { signal }) => {
          const response = await fetch(`${SERVER_URL}/set-status`, {
            method: 'POST',
            body: JSON.stringify(args),
            signal,
          });

          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }

          return (await response.json()) as { position: number };
        },
      },
    },
    idleTimeout: 12_000, // the server sends a heartbeat every 5 seconds
    retry: { baseMs: 500, maxMs: 5000 },
    onError: (error) => console.warn(error),
  });
};

// One host per connecting tab, with the full bye/bfcache/`close` teardown so a
// dead tab's standing queries don't re-run forever. It sets `self.onconnect`
// synchronously (no early connection missed) and serves each tab once the
// still-booting engine resolves.
serveSharedWorker(boot());
