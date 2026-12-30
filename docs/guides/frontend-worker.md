# A local-first UI with the graph in a worker

**Package:** `@lenke/sync` (over a native/wasm `@lenke/native` store) · **Runtime:** browser (web worker) + your UI thread.

Use this when the graph is big enough — or the interaction local-first enough — that you want it resident in a **web worker**: decoding, querying and writing all happen off the main thread, and the UI renders from pushed query results. `@lenke/sync` is the machinery for that. It is **not** a database server and does **not** know your API: you give it a function that opens your server's feed of changes, one that fetches a full copy, and one per call. The server is authoritative, and the graph in the worker is a cache of what the user can see.

There's no lenke server to stand up. The design's symmetry — the same host code serves a worker `postMessage` channel or a WebSocket — means you _could_ put a host behind a socket, but the intended shape for a frontend is: the worker talks to your own API and keeps its copy in step.

## Why a worker (and not a "prebuilt worker")

`@lenke/sync` ships no worker bootstrap, by design. A generic prebuilt worker would force you to fetch on the main thread and transfer data in — the opposite of the point. Instead you write a small worker that fetches and runs the engine; wiring the host/client across the boundary is about two lines each side.

## The wiring

The host and client are transport-agnostic: you hand each a `send` and feed it inbound messages via `receive`. Over a worker, `send` is `postMessage`.

**Worker side** — the graph, the sync engine, and a host per tab:

```ts
import { createStackedGraph, createStore } from '@lenke/native';
import wasmUrl from '@lenke/native/lenke_engine.wasm?url'; // Vite; other bundlers have their own way to get a file's URL
import { createWasmEngineBackend } from '@lenke/native/wasm-engine';
import { createSyncEngine, serveSharedWorker } from '@lenke/sync';

const boot = async () => {
  const backend = await createWasmEngineBackend(fetch(wasmUrl));

  return createSyncEngine({
    store: createStore(createStackedGraph(backend)),
    // Your server's changes after a position, and everything there is now.
    feed: (after, { signal }) => api.changes({ after, signal }),
    fullCopy: ({ signal }) => api.fullCopy({ signal }),
    // What a tab can ask for, by name.
    calls: {
      rename: {
        // Shown at once, and removed if the call fails.
        apply: (tx, { id, name }) =>
          tx.query('MATCH (p:Person {id: $id}) SET p.name = $name', { id, name }),
        send: (args, { signal }) => api.rename(args, { signal }), // resolves to { position }
      },
    },
  });
};

serveSharedWorker(boot()); // one host per tab, closed when the tab is closed or crashes
```

**UI side** — a client next to React:

```ts
import { connectSharedWorker } from '@lenke/sync';

// A function, so that the tab can start the worker again if it dies.
const client = connectSharedWorker(
  () => new SharedWorker(new URL('./worker.ts', import.meta.url), { type: 'module' }),
);

// Standing query — pushed now and on every relevant change. `deps` must list
// every label AND property key the query reads: `p.name` reads the `name` key,
// so an in-place `SET p.name` only invalidates the query if `name` is declared.
const live = client.liveQuery('MATCH (p:Person) RETURN p.name', { deps: ['Person', 'name'] });
// live.subscribe / live.getSnapshot plug straight into useSyncExternalStore.

// A call: its change shows in every tab at once, through the live queries.
const outcome = await client.run('rename', { id: '7', name: 'zoe' }).outcome;
// { ok: true }, or { ok: false, reason, error } and the change is gone again
```

That's the whole boundary. The browser runs the worker in the process of one of the tabs, so when that tab crashes, the worker is gone for all of them. The others notice at once, start a new one from the saved copy and continue; a call without an outcome ends as `unconfirmed`.

In React, use `useSyncExternalStore(live.subscribe, live.getSnapshot)`, or `useClientLiveQuery` from `@lenke/react`. The [`examples/service-map`](../../examples/service-map) app is all of it in a small working program, with its server.

## What the server must provide

A feed of every change to what the user can see, a full copy for the first start, and calls that answer with a feed position. The [README](../../packages/sync/README.md#what-the-server-must-provide) has the exact contract.

## Both query languages

Reads: `client.liveQuery(text, { deps, lang: 'gremlin' })` or the standing GQL form; one-shots via `client.query` / `client.gremlin`. A call's `apply` can use either: `tx.query` or `tx.gremlin`. Pick the [one language](./choosing-your-build.md#axis-2--the-query-frontend) your shop uses.

## What crosses the boundary

Not the graph — **query results**. A subscription pushes either the full row set (keyless) or, if you declare a `key`, keyed diffs (`patch` / `remove` / `order`) so only what changed crosses. One-shot `query` can answer with a zero-copy Arrow blob (`{ format: 'arrow' }`) over a binary-capable port. The graph itself never does.

## Warm-start persistence

`createSavedCopy` keeps the confirmed data and its feed position in OPFS, encrypted with the user's own key, so the next start shows data at once and fetches only what it missed:

```ts
import { createSavedCopy, importSnapshotKey } from '@lenke/sync';

const key = await importSnapshotKey(rawKey); // delivered at sign-in, never stored
const saved = createSavedCopy({ userId, key, version: '1' });
const { graph, position, rest } = await saved.load(backend);
const engine = createSyncEngine({
  store: createStore(graph),
  position,
  rest,
  saved,
  feed,
  fullCopy,
});
```

With many nodes, name the labels that the first page needs: `createSavedCopy({ …, first: ['Epic', 'Task'] })`. They are there first, and the rest is added in the background.

There is no unencrypted mode. The saved copy is a cache: if it cannot be used, the engine takes a full copy. The [README](../../packages/sync/README.md#keeping-the-data-in-the-browser) has the details, including several users on one computer.

## Good to know

- **`complete`** on a result is `false` until the data has loaded, so an empty result can be told from one that is not there yet.
- **Without a connection** queries go on answering and calls are refused. `client.getStatus()` has `connected`, to disable what cannot work.
- **Windowed reads for grids**: a keyless subscription may carry `{ offset, limit }`, and the host sends that page. Scroll by subscribing again with a new window. `complete` is about the data, not the page.
- **Over a WebSocket** instead of a worker port, `createReconnectingClient` dials again after a drop and subscribes again.
