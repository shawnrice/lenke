# @lenke/sync

> Keeps a graph in the browser in step with an authoritative server, and serves live queries over it to every tab.

Two parts, usable apart: the [live-query protocol](#protocol-v1) between a graph and its UI, and the [sync engine](#the-sync-engine) between that graph and your server.

The frontend asks **declaratively** — the primitive is a standing query, not a fetch. All messages are tagged plain data, so the same protocol rides any port-shaped channel: a Worker `postMessage` port in the browser, a WebSocket to a server. That symmetry is the design's core claim: **a WebSocket is structurally a port**, so the server-embedded host and the browser worker host are one implementation.

## Protocol v1

```
client → host:  subscribe   { sub, query, deps, params?, key?, lang?, window? }
host → client:  rows        { sub, rows | (patch, remove, order) | values, version, complete }
client → host:  unsubscribe { sub }
client → host:  query       { req, query, params?, lang?, format? }   // one-shot (gql | gremlin)
host → client:  result      { req, rows | values | arrow | error }
client → host:  mutate      { req, text, lang?, params? }             // gql | gremlin
host → client:  ack         { req, ok, error? }                // UI effect arrives via rows pushes
client → host:  call        { req, name, args, after? }        // one the worker registered
host → client:  called      { req, outcome }
host → client:  status      { pendingWrites, protocol, connected?, stopped? }
```

`params` is a flat object of `$name` bindings, on every GQL-carrying message. Values bind engine-side to already-parsed param slots and **never touch the GQL parser** — send values as params; never build query text from user input. `lang: 'gremlin'` runs the text through the Gremlin engine instead (results ride `values`); Gremlin has no param binding, so interpolate values with the `gremlin` tag / `escapeGremlin`.

Conformance is **structural**: consumers may write these shapes down independently, with no dependency in either direction. Two backward-compatible extensions ride the same protocol: **keyed row diffs** (declare `key` on subscribe → `patch`/`remove`/`order` pushes instead of full rows) and **Arrow one-shots** (`format: 'arrow'` over a binary transport). Resumable subscriptions and Arrow on the push path are out of v1's scope.

## The host

`createSyncHost(store, { send })` attaches one client connection to a `Store` (from `@lenke/native`). You hand it a `send` function and feed inbound messages to `receive` — which is the shape of every transport:

> **Bare host vs. engine host.** `createSyncHost(store, …)` alone serves a **complete, local-only** store: every subscription is trivially `complete: true`. To follow a server, use `engine.createHost(…)` (see [The sync engine](#the-sync-engine) below), which makes the same host and also reports whether the data has loaded and takes calls.

```ts
// Server — WebSocket (Bun.serve shown; `ws` on Node is the same three lines):
Bun.serve({
  fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 400 })),
  websocket: {
    open(ws) {
      hosts.set(ws, createSyncHost(store, { send: (m) => ws.send(JSON.stringify(m)) }));
    },
    message(ws, raw) {
      hosts.get(ws)?.receive(JSON.parse(String(raw)));
    },
    close(ws) {
      hosts.get(ws)?.close();
      hosts.delete(ws);
    },
  },
});

// Browser — Worker (the identical host, different port):
const host = createSyncHost(store, { send: (m) => self.postMessage(m) });
self.onmessage = (e) => host.receive(e.data);
```

Change routing is epoch-driven: any write through `store.mutate` — this connection's, another connection's on the same store, or the sync engine's — bumps the graph version; each subscription's epoch-gated snapshot recomputes only if its dependency tokens moved; a push goes out only when the snapshot reference actually changed. The write path never knows subscriptions exist.

## The client

`createSyncClient({ send })` is `liveQuery`'s port-crossing shadow — the registry the UI consumes. Same transport seam as the host:

```ts
const client = createSyncClient({ send: (m) => ws.send(JSON.stringify(m)) });
ws.onmessage = (e) => client.receive(JSON.parse(String(e.data)));

// A standing query. N consumers of the same (query, params, deps) share ONE
// wire subscription; the wire teardown is refcounted. The dedupe signature
// normalizes formatting (whitespace/comments; values untouched) and treats
// deps as a set — but never folds case (labels/properties are case-sensitive).
// `deps` is REQUIRED (the client does no inference): the label / edge-type /
// property-key tokens whose epochs re-run this query. Pass `null` to recompute
// on every change, or derive it with `inferDeps(query)` (re-exported here).
const live = client.liveQuery('MATCH (p:Person) WHERE p.age >= $min RETURN p.name', {
  deps: ['Person', 'name'],
  params: { min: 18 },
});

// useSyncExternalStore-ready (no React dependency here):
const { rows, complete, error } = useSyncExternalStore(live.subscribe, live.getSnapshot);
// `complete` is false until the host answers — render skeletons, not lies.

await client.mutate('INSERT (:Person {name: $n})', { n: 'zoe' }); // resolves on ack
await client.mutateGremlin`g.addV('Person').property('name', ${name})`; // Gremlin write, values escaped
const rows = await client.query('MATCH (p:Person) RETURN p.name'); // one-shot
const vals = await client.gremlin`g.V().has('name', ${name}).values('age')`; // one-shot Gremlin
```

Snapshots are referentially stable between pushes. A handle whose refcount hits zero tears down its wire subscription and retires into a bounded LRU (`maxInactiveQueries`, default 64) — a quick re-subscribe revives it warm with a fresh wire sub (React StrictMode's mount dance is safe), while an entry evicted past the cap simply re-subscribes cold on next use (a re-query against the host's store, not a refetch). Mutation effects arrive through subscription pushes, exactly as if another client had written.

`createReconnectingClient` is the same client over a connection that can drop, such as a WebSocket: it dials again with back-off, subscribes again, and holds requests until it is back. A write whose answer was lost is sent again, so give the hosts one shared `createDedupRegistry()` if a write must not apply twice. A client that shows who is present can register `client.onDisconnect([{ text }])`: writes the host runs when that connection ends.

## The sync engine

`createSyncEngine` keeps a store in the browser in step with a server that is the authority for its data. Three rules explain it:

1. The browser's copy is a cache. It can always be thrown away and rebuilt.
2. Only the server's feed of changes writes confirmed data.
3. An unconfirmed change is a guess, shown on top of the confirmed data and removed once its outcome is known.

It needs a store over a [stacked graph](../../docs/design/transactions.md#stacked-transactions):

```ts
// in the worker
const engine = createSyncEngine({
  store: createStore(createStackedGraph(backend)),
  feed: (after, { signal }) => api.changes({ after, signal }),
  fullCopy: ({ signal }) => api.fullCopy({ signal }),
  calls: {
    setStatus: {
      apply: (tx, { id, status }) =>
        tx.query('MATCH (t:Task {id: $id}) SET t.status = $status', { id, status }),
      send: (args, { signal }) => api.setStatus(args, { signal }), // resolves to { position }
    },
  },
});
const host = engine.createHost({ send: (m) => port.postMessage(m) }); // one per tab

// in a tab
const call = client.run('setStatus', { id, status: 'done' });
const outcome = await call.outcome; // { ok: true }, or { ok: false, reason, error }
```

The change shows in every tab at once. How the call ends decides what happens to it:

| `send`                 | the change                                               | `outcome.reason` |
| ---------------------- | -------------------------------------------------------- | ---------------- |
| returns `{ position }` | stays until the feed reaches that position, then is real |                  |
| throws                 | is removed                                               | `failed`         |
| no answer in time      | is removed; the server may still have done it            | `unconfirmed`    |
| never sent             | is removed, or never shown                               | `not-sent`       |

Nothing is retried. A timeout says nothing about the connection, which may be fine.

**Order.** Calls are sent at once, except that a call waits for an earlier one without an outcome if both wrote to one element, or if it attaches an edge to a node the earlier one created. Name any other dependency yourself: `client.run('notify', args, { after: [call.id] })`. If the earlier call fails, the later one is still sent and the server decides.

**Connection.** While the feed is down, queries answer over the last data received and calls are refused with `E_OFFLINE`. `client.getStatus()` has `connected`, and `stopped` once the engine has given up. That happens when the server sends something this build does not know, usually because an old tab is open after a deploy, or when a full copy did not repair the data. Ask the user to reload.

**Live queries.** The server's changes are in the graph as soon as they arrive, but live queries are told at most every `updateInterval` (100 ms), so a busy server does not rerun them for each change. The first change after a quiet time is told at once, and so is everything about the user's own calls. A query is not rerun if nothing it visited has changed, and one that reruns and gives the same rows sends nothing. Queries that read more than about 5,000 nodes, use paths of variable length or algorithms, or read the time are rerun whenever their `deps` change.

### What the server must provide

The feed, one ordered log of changes to what this user can see:

- **`{ position, changes }` for each server transaction.** A change is `{ op: 'put', … }` with a whole element, `{ op: 'merge', … }` with only what changed, or `{ op: 'delete', type, id }`. Nodes and edges both have a stable string id. A node comes before any edge attached to it.
- **Every change**, including the user's own calls and changes made outside the API. Gaining access to an element sends it, and losing access sends a deletion. The browser cannot detect a missing change.
- **Positions are integers that only go up, in the order changes become visible.** Numbers from a Postgres sequence are not enough on their own: transactions can commit in another order, and a browser that has passed a number never sees the late one. One fix is a lock held from taking the number until commit.
- **A heartbeat, `{ position, changes: [] }`**, as soon as the feed opens and then whenever there has been nothing to send for a while. It says that nothing at or before `position` is still to come. Without the position, a call that changed nothing this user can see would never settle.
- **Positions are never used twice**, not even after the server is restored from a backup: go on from above the highest one ever sent. A browser may still hold a position from before, and could not tell the new changes from the old.
- **`{ tooFarBehind: true }`** if it no longer has the changes after the position asked for.

The full copy, everything the user can see now: any number of `{ elements: […] }`, then `{ position }`. **The data and the position must come from the same moment**, for example from one `REPEATABLE READ` transaction. The position comes last, so a copy that was cut off is not mistaken for a whole one.

Calls: one that succeeds returns a position that includes its effect, and one that fails changes nothing. New elements use the ids the browser sends, and creating the same id twice is refused. A call changes only the fields it names, because the last write to a field wins.

### Keeping the data in the browser

`createSavedCopy` keeps the confirmed data and its feed position, encrypted, in OPFS, so a start shows data at once and fetches only what it missed. Load from it, then give it to the engine, which saves to it:

```ts
const key = await importSnapshotKey(rawKey); // the user's own, delivered at sign-in
const saved = createSavedCopy({ userId, key, version: '1', first: ['Epic', 'Task'] });
const { graph, position, rest, error } = await saved.load(backend);
const engine = createSyncEngine({
  store: createStore(graph),
  position,
  rest,
  saved,
  feed,
  fullCopy,
  calls,
});
```

- **It is a cache.** If the main file is missing, damaged, or from another version, user or key, the graph is empty and the engine takes a full copy. `error` says why, for your logs. It never holds a guess.
- **`first`** is optional: the labels to load before anything else, such as those of the first page. `load` returns once their nodes and the edges among them are there, and the engine adds the rest a few milliseconds at a time. Until it is all in:
  - A live query that reads only those labels is `complete`. Every node in its pattern needs one of them: `(t:Task)-[:PART_OF]->(e:Epic)` is complete, while `(t:Task)-[:PART_OF]->(e)` and a path of several hops are not. `graph.readsOnly(query, labels)` tells.
  - A one-shot query that reads more is answered when the rest is in, because its answer has no `complete` to say otherwise.
  - The engine is not connected yet, so calls are refused.
- **When it saves:** right after a full copy, then at most once per `saveInterval` (a minute), and only if data changed. A save writes only the elements that changed, to a small second file. After more than 10,000 different ones it writes everything again. Nothing is compressed: the files would be half as large, and a start would take about half as long again. Closing the last tab does not save, because the browser ends the worker first. That costs a little catching up at the next start. A save that fails goes to `onError` and is tried again.
- **`version`** is yours. Change it when a new build cannot use what an old one saved, for example because the server now sends another field on every element.
- **`indexes`** is optional: the indexes your queries need, as for `createIndex`, such as `[{ on: 'vertex', kind: 'hash', keys: ['status'] }]`. The one on `id` is always there. They are not in the file. `load` fills them a block at a time as the data comes in, and a graph that starts empty has them too. One that you create after `load`, with `graph.base((base) => base.createIndex(…))`, is filled in one go, about 0.1 s for a title on 300,000 nodes.
- **When a tab crashes** it can take the worker with it, because the browser runs the worker in the process of one of the tabs. The others then start a new one, from the saved copy, if they gave `connectSharedWorker` a function: `connectSharedWorker(() => new SharedWorker(url, options))`. Each side holds a [Web Lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) to know whether the other is alive, so this needs HTTPS or localhost.
- **Users.** Each user has a directory, `lenke/<hash of the user id>/`. Two tabs signed in as different users also need two workers, so put the hash in the worker's name: `new SharedWorker(url, { name: await userDirectory(userId) })`.
- **Signing out:** `await engine.save()` if you want the newest data kept, then `engine.close()` and forget the key. The files stay, unreadable without the key, so the next sign-in is quick. `saved.delete()` removes it.

Browsers may delete stored files when space runs out, and Safari does after seven days without a visit. `navigator.storage.persist()`, called from a page, makes that less likely. Tested in Chromium, Firefox 155 and WebKit 26.6, all on Linux and not in Safari itself. Where a browser cannot write files from a SharedWorker, every save fails and every start takes a full copy.

### Cost

Starting from the saved copy, in a worker in Chromium on a Linux desktop. Each node has five properties, among them a title of six words, and the first labels are a tenth of the nodes. The larger file is 87 MB:

|                                            | 100,000 nodes, 250,000 edges | 300,000 nodes, 750,000 edges |
| ------------------------------------------ | ---------------------------- | ---------------------------- |
| without `first`: everything is there after | 0.15 s                       | 0.44 s                       |
| with `first`: the first labels after       | 0.03 s                       | 0.06 s                       |
| with `first`: everything after             | 0.16 s                       | 0.47 s                       |

The changes in the second file add up to 0.05 s to the first labels, and 0.15 s to everything. A page that has to start the worker as well adds about 0.1 s. A full copy of the smaller graph from a server on the same machine took 1.2 s.

In Firefox and WebKit the larger graph takes 0.05 s to the first labels, and about 0.5 s to everything. No start or save there made a tab wait longer than in Chromium.

Long work is done a few milliseconds at a time, so that tabs are answered in between. A full copy is written out of sight and shown at once when it is whole. What a tab can still notice are the few steps that copy or free the whole graph. The longest wait measured in Chromium:

|                                                         | 100,000 nodes, 250,000 edges | 300,000 nodes, 750,000 edges |
| ------------------------------------------------------- | ---------------------------- | ---------------------------- |
| a save, 2 ms in all, or 28 ms with 9,900 changed        | 22 ms                        | 22 ms                        |
| a save that writes everything, 0.16 s and 0.33 s in all | 18 ms                        | 50 ms                        |
| a full copy, 0.8 s and 1.8 s in all without the network | 23 ms                        | 62 ms                        |
| 50,000 missed changes, 0.1 s in all                     | 14 ms                        | 7 ms                         |
| a start with `first`                                    | 18 ms                        | 39 ms                        |
| a start without it                                      | 15 ms                        | 28 ms                        |

Telling live queries of 50 changes at once, which happens at most ten times a second, in Node on the same desktop: with 10 tabs and 64 different queries 5 ms at 100,000 nodes and 13 ms at 300,000, and with 100 tabs and 604 queries 30 and 68 ms. Most of it is the queries whose rows did change. [More numbers](../../docs/design/live-query-skipping.md#what-it-saves).

A full copy needs memory for a second graph while it is written, and so does a save that writes everything.

Applying one server transaction costs what [`base`](../../docs/design/transactions.md#cost) does. A full copy writes only what differs. Messages that arrive together are applied together.

## v1 boundaries (deliberate)

- **Rows are JSON** — Arrow-buffer negotiation is an extension.
- **No auth/scoping** — a host serves its store. What a user may see is decided by the server that fills it.
- **No resume for live queries** — a reconnect subscribes again from scratch: the host answers with current rows, and rows that did not change keep their identity.
- **No offline writes** — without a connection the sync engine's data is read-only. See the [design note on conflicts](../../docs/design/conflict-resolution.md) for what they would need.
