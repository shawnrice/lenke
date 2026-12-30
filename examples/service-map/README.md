# service map — a vertical slice

A small but complete lenke application: a live **service-dependency map**. ~240
services across 4 clusters, `CALLS` edges between them, and one editable
`status` column. It is deliberately small — a bare HTML `<table>`, no UI library
— because the app itself isn't the point. The point is the **plumbing**: this one
feature is threaded through every layer lenke offers, so you can read one repo
and see how the pieces compose into a real app.

Concretely, the same status edit travels:

```
React tab  ──►  sync client  ──►  SharedWorker (wasm store + sync engine)  ──►  HTTP  ──►  Node server (native store)
    ▲                                      │      ▲                                              │
    └──────────── live push ◄──────────────┘      └─────────── feed of changes ◄─────────────────┘
```

## What it demonstrates

- **One in-memory graph store, queried with GQL and Gremlin** — no database.
- **Live queries**: the UI _subscribes_ to a standing query and is pushed a new
  result only when that result actually changes, instead of re-fetching.
- **An authoritative server**: the worker takes a full copy once, then follows the
  server's feed of changes. Nothing else writes confirmed data.
- **Optimistic edits**: an edit shows in every tab at once, as a guess on top of the
  confirmed data, and is taken back if the server refuses it.
- **A saved copy**: with a user's key, the confirmed data is kept in OPFS, encrypted, so
  the next visit starts from it even without a server, read-only. The demo has no
  login and so no key; the e2e suite passes one.
- **Both Rust reach-paths**: the browser runs the engine as **WebAssembly**; the
  server runs it as the **native N-API addon** — same core, same queries.

## Run it

```sh
bun install

# once: build the two engine artifacts the demo loads
bun run --cwd ../../packages/native build:wasm     # → lenke_engine.wasm  (browser)
bunx nx build @lenke/node                          # → native addon     (server)

bun run dev       # runs BOTH the server and vite; open the printed URL
```

`dev` starts the server _and_ the Vite dev server together: the
app is inert without the server, because all of its data comes from it. (Need them
apart? `bun run server` and `bun run frontend` run each half on its own.)

Open it in Chrome first — it leans on `SharedWorker` and OPFS.

Two ways to check it without clicking around:

- `bun run smoke` — spawns the real Node server and reads the full copy and the
  feed, and makes calls, the way the worker does (no browser).
- `bun run e2e` — `bunx playwright install chromium` once, then this boots the
  server + vite and drives the slice in a real Chromium. It's the only harness
  that exercises the browser-only paths: the SharedWorker, the wasm engine,
  OPFS, and the cross-tab `MessagePort` push.

## Things to try

1. **Live everywhere + blast radius.** Open two tabs, pick a cluster, flip a
   service to `down` in one tab — the other updates instantly, and every service
   that transitively depends on it lights up amber in **both the table and the
   force-directed graph**, tracing the failure along the call edges. That
   cascade is one live variable-length GQL query (`-[:CALLS]->{1,}`); the
   per-row **blast radius** button lists the affected callers explicitly. Sort
   the table by `← callers` to find the services whose failure hurts most, and
   drag nodes in the graph to untangle it.
2. **Pull the cable.** Kill the server (Ctrl-C). The map still answers every query,
   and the statuses cannot be changed. Start the server again: the worker connects by
   itself. The demo's server keeps its changes in memory, so after a restart it tells
   the worker that it is too far behind, and the worker takes a new full copy.

## How it's built

Four files, one per layer. Read them in this order.

### `src/main.tsx` — the tab

A React view over a **sync client**. It creates one `SharedWorker` for the origin
and a sync client that talks to it (`connectSharedWorker`). Views subscribe to live
queries through `useSyncExternalStore`, so a component re-renders exactly when its
query's snapshot changes — nothing polls.

A subscription declares its **dependency tokens** (`['Service', 'status', …]`) —
the labels and property keys whose mutation must re-run it. A `status` flip
touches `status`, so the service grid re-runs; it doesn't touch anything the
blast-radius query reads, so that one stays put.

Because a `MessagePort` can't reliably tell the worker its tab has closed, the
tab sends an explicit `bye` on `pagehide` (and `replay()`s its subscriptions on
bfcache restore). Without it the worker would keep re-running a dead tab's
queries forever — the kind of lifecycle detail a real port-based app has to get
right, so it's here rather than hidden.

### `worker.ts` — the SharedWorker (the heart of it)

One lenke store per origin, shared by every tab. It owns:

- **The graph** — a `createStore` over a stacked graph on the **wasm** backend:
  confirmed data, with unconfirmed changes on top.
- **The saved copy** (`createSavedCopy`) — OPFS, if there is a key.
- **The sync engine** (`createSyncEngine`) — follows the feed, connects again after a
  drop, and makes the one call there is, `setStatus`: `apply` shows the change,
  `send` asks the server for it.
- **One host per tab** — `serveSharedWorker` gives each tab its own, and closes it when
  the tab goes away. If the worker itself dies, the tabs start it again.

### `server.ts` — the authoritative server

The whole fleet in an embedded lenke store, on the **native N-API addon**, and the three
endpoints a sync engine needs: `GET /feed`, `GET /copy` and `POST /set-status`. A server
over Postgres would have the same three.

### `datagen.ts` — the fixture

Generates the synthetic fleet (services, clusters, `CALLS` edges) as NDJSON, used
to seed both the server store and the tests. No lenke concepts — just data.

## Why it's built this way

- **Store in a SharedWorker, not per tab.** One store for the origin means every
  tab shares state and cross-tab live updates come for free — a write in any tab
  bumps the graph version and the engine pushes to every subscriber whose result
  moved. The write path never knows subscriptions exist.
- **Subscribe, don't fetch.** The client asks _"keep me current on this query"_;
  the host recomputes a subscription only when its dependency tokens move and
  pushes only when the snapshot reference actually changes. The grid subscribes
  with a row `key`, so a single status flip ships one changed cell (`patch`), not
  the whole cluster.
- **The server decides.** The browser's copy is a cache, so there is nothing to merge
  and nothing to lose: a call that fails is taken back, and anything missed arrives
  through the feed.
- **Injection-safe by construction.** GQL values are sent as `params` and bind to
  already-parsed slots — they never touch the query parser. Gremlin has no engine
  param binding, so its values are escaped through the `` gremlin`…` `` tag /
  `escapeGremlin` into safe literals. User input never becomes query structure.

The [`../../docs/guides`](../../docs/guides) explain each layer on its own; this
example is where they meet.
