# Transactions & deferred constraint checks

Status: **v1 shipped** (foundation). Both engines, byte-identical.

## Why

Neither engine had any staging or rollback: writes applied eagerly, and a
mid-sequence failure left partial writes committed — a two-leg transfer
where leg 2 throws leaves the books unbalanced (`sum=1000`). And the built-in
constraints checked one write at a time, so cross-write invariants
(`debits==credits`) and "node + mandatory edge"–style rules were inexpressible.

Transactions add an **atomic mutation boundary with rollback + deferred
constraint checks**. Because lenke is in-memory, single-writer, and synchronous, of the
classic ACID four only **Atomicity** and **Consistency** are in play — Isolation
is trivial (no concurrency) and Durability is the host's job (see the temporal
design note). So "transaction" here is deliberately smaller than a database
transaction manager: no MVCC, no isolation levels, no savepoints.

## Mechanism: eager-apply + undo-log + deferred-check-at-commit

Identical in both engines:

1. **Begin** — open a frame (a depth counter; nesting joins the outer frame, the
   outermost owns commit/rollback). Writes still apply immediately, so reads
   inside see their own writes — but each mutation records an **inverse op**.
2. **During** — the built-in required/type/unique gates do not throw per-write;
   they record the touched element and defer.
3. **Commit** — run the deferred checks against the fully-staged graph. On
   failure, roll the whole transaction back and surface
   `E_CONSTRAINT_VIOLATION`. On success, finalize and dispatch buffered events.
4. **Rollback** — replay the inverse ops newest-first; discard buffered events.

Chosen over snapshot/restore (O(graph) per transaction; the Rust `Graph` has no
`Clone`) and a staging overlay (invasive to every read path). The undo-log is
O(writes-in-transaction), and Rust's tombstone delete model makes inverses cheap
(undo of an insert = set the tombstone; undo of a delete = clear it in place, as
columns survive a delete). The frame allocates lazily, so a graph doing no
transactional writes pays nothing.

**Events** buffer during a transaction and dispatch as one batch on commit
(discarded on rollback), preserving the "an emitted event == a committed write"
contract that React reactivity relies on. A buffered
event captures its reactive tokens at buffer time, because a removal evicts the
element before the event dispatches at commit.

**Per-statement atomicity** falls out of the same mechanism and unifies the
engines: every top-level write statement runs in an auto-commit frame, so a
faulting multi-row `INSERT`/`SET` rolls its earlier rows back instead of leaving
the write half-applied. This is Gremlin's "auto-commit per traversal" and the
fix for the partial-write bug, in one.

## Surface

The transaction surface is **engine-neutral and programmatic**, because the two
query languages sit at opposite ends: ISO GQL has _language-level_
`START TRANSACTION`/`COMMIT`/`ROLLBACK`, while Gremlin/TinkerPop has _no_
transaction language at all — only a host API (`graph.tx()`). So one host API
serves both:

- `graph.transaction(fn)` — runs `fn`, auto-commits on return, auto-rolls-back
  on throw, returns `fn`'s result. The common case.
- `graph.tx()` — a TinkerPop-style handle: `commit()` / `rollback()` explicitly.
- `beginTransaction()` / `commitTransaction()` / `rollbackTransaction()` — the
  primitives the above are built on.

The same surface exists on the native `RustGraph` (over the FFI/wasm
`lnk_begin_tx` / `lnk_commit_tx` / `lnk_rollback_tx` triple), so a transaction
behaves identically whether the store is TS or Rust.

## Also shipped

- **ISO GQL `START TRANSACTION [READ ONLY | READ WRITE]` / `COMMIT [WORK]` /
  `ROLLBACK [WORK]`** — a thin veneer over the primitives, both engines. The
  graph is the ISO session: transaction state persists across `query()` calls, so
  `query(g, 'START TRANSACTION')` … `query(g, 'COMMIT')` spans the statements
  between, with the per-statement auto-frames nesting inside. Contextual parsing
  (no new global reserved words); `READ ONLY` rejects a write statement; nesting a
  `START`, or `COMMIT`/`ROLLBACK` with no active transaction, is a coded error.

## Stacked transactions

Status: **built in the native engine** (item 3755), for the ffi and wasm backends. The pure-TS engine has none.
The rules live in `crates/lenke-engine/src/stack.rs`; `packages/native/src/stacked.ts` is the surface over them.

### Why

An application using lenke as its browser-side store shows a write at once and sends an API call. The
call may fail, and several are in flight at a time, finishing in any order. Each needs its own
transaction, open for as long as its call takes.

An ordinary graph has one transaction. A library above the engine could imitate several by occupying that one, but
the graph would then never be outside a transaction, so nothing else could use one.

### The model

A stacked graph is a **base** plus an ordered list of open transactions on top of it.

- The base holds data known to be true: what the server returned.
- An open transaction is a **guess**. It is visible to every read, and it **never becomes part of the
  base**. When the call succeeds, the server's data goes into the base and the guess is removed.

So a guess that was computed from old values, or that fetched data already includes, is wrong only until
its call settles.

This is not MVCC, which hides open transactions from each other. Here every read sees all of them.

### Surface

Stacking is chosen when the graph is constructed, so its rules do not depend on whether something
happens to be open.

```ts
const graph = createStackedGraph(backend, ndjson); // the NDJSON is the base

const a = graph.begin((tx) => tx.query("MATCH (t:Task {id: 't1'}) SET t.status = 'review'"));
const b = graph.begin((tx) => tx.query("MATCH (t:Task {id: 't1'}) SET t.status = 'done'"));

a.rollback(); // the call failed: t1 is still 'done'

// The call succeeded: write what the server returned, and drop the guess.
graph.base((g) => g.merge({ type: 'node', id: 't1', properties: { status: 'done' } }), {
  settles: [b],
});
```

- **`begin(fn)`** runs `fn` synchronously. `fn` gets `query` and `gremlin`. Its statements form one unit, and the
  transaction stays open after `fn` returns. If `fn` throws, nothing is kept. It returns a handle with `rollback()`,
  `open`, `hidden`, and the ids of the elements it created, wrote to and attached new edges to when it was begun. A write that
  left a value as it was counts.
- **`base(fn, { settles })`** undoes every open transaction, runs `fn` against the base inside one ordinary
  transaction, removes the transactions in `settles`, and reruns the rest. If `fn` throws, the base is
  unchanged, `settles` is ignored, everything open is rerun, and the error is rethrown.
- **`rollback()`** undoes back to that transaction, removes it, and reruns the later ones. It does nothing if the
  transaction is no longer open, because the base may have settled it first.
- **`copyBase()`** returns an independent, ordinary graph holding only the base. The live graph is not touched. With
  `{ light: true }` it has no indexes and takes about half as long, for a copy that is only written out. Saving a
  snapshot uses it. `copy()` returns an ordinary graph holding everything a read sees.
- **`put`, `merge` and `delete` by id**, on the graph that `base` passes, for server data. `put` replaces an
  element's labels and properties. `merge` sets only what is given, and creates the element if it
  is missing. Deleting a node deletes its edges, and deleting something already gone does nothing. An edge whose endpoints
  or type changed is replaced. An edge whose endpoint does not exist throws `E_MISSING_VERTEX`. Each call applies whole
  or not at all. A value that did not change is not written, so it reruns no live query. `put` and `merge` return the
  edges at nodes whose labels they changed.
- **`read({ nodes, edges })`**, there too, returns those elements as NDJSON lines, which `put` also takes. A saved copy
  uses the two to keep only what changed.

- **`nextBase()`** replaces the whole base without blocking for as long as that takes, for a full copy of the server's
  data. `put` elements into it a few at a time, call `sweep(n)` until it returns true to remove what was not put, then
  `swap({ settles })` shows it in one step and reruns the open transactions. Until then nothing of it shows, and
  transactions begin and end as usual. An error drops it, and so does a write to the base. It starts as a copy of the
  base, so an element that did not change is not written and reruns no live query. With `nextBase({ keep: true })`
  the base is only added to: `add(blocks)` takes elements it does not have yet, as `graph.blocks()` gives them,
  faster than `put`. There is nothing to sweep, and `sweep` then only makes the base quick to read. If those blocks
  are older than changes already made, name what changed in `without`.

A callback that returns a promise is undone and throws, because the transaction would close before the promise resolved.

Open transactions exist only in memory. They do not survive a restart.

`createStore` over a stacked graph has the same `begin` and `base`. It notifies subscribers once per operation, after the
rerun, wherever the operation was called.

Every write goes through `begin` or `base`. A direct write, `transaction()`, `tx()`, `beginTransaction()` and
`START TRANSACTION` outside `base` are refused with `E_INVALID_GRAPH_OP`. Inside `base`, `transaction()` joins, schema
changes and bulk loads work, and rolling back a joined transaction fails the whole `base`.

### Rerunning

All open transactions share one engine transaction, whose undo log holds their writes in order. For each statement that
wrote, the engine keeps the text and parameters. The host's `$__now` is one of the parameters, so a rerun reads the same
time. Transactions always rerun in the order they were begun.

A rerun is all or nothing for each transaction. If any statement fails, the whole transaction is undone
and marked `hidden`. It keeps its place and is tried again at every later rerun. A statement that matches
nothing has not failed.

The engine does not track what depends on what. A rerun recalculates `n = n + 1`, and may match different
rows from the first run. Either way the result is still a guess.

### Rules for statements in `begin`

- An inserted node or edge must have a string `id` property. An engine-assigned id would change on every
  rerun, and a later statement naming it could then change a different element. An insert without one throws
  `E_INVALID_GRAPH_OP`.
- Only GQL and Gremlin statements. Schema changes, `mergeNdjson` and algorithms that write a property are refused.

A statement that fails changes nothing. If `fn` catches the error and returns, its other statements are kept.

### Constraints

On a stacked graph only id uniqueness is enforced. Other declared constraints, validators and invariants
are recorded without checking the data and are not enforced, because:

- the base is the server's data, and refusing it cannot make it valid;
- validators and invariants read the whole graph, so one bad guess would block unrelated work;
- restoring a snapshot whose data breaks a constraint would fail at every startup.

A unique constraint still provides the key for `_MERGE`. The server enforces the rules; a form that wants
an early answer can query for it.

### `version`

On a stacked graph `version` and the epochs only move forward. After an undo and rerun, `version` and the
epoch of every label, type and key touched are higher than any value seen before. An ordinary rollback restores them
instead, because nothing outside the transaction saw its writes.

### Cost

Measured 2026-12-26 in Bun, 2 edges per node, medians of 9. Not measured in a browser. Excludes live queries
that rerun.

| operation, at 100k nodes                                     | wasm    | native  |
| ------------------------------------------------------------ | ------- | ------- |
| begin a one-`SET` transaction and roll it back, nothing open | 0.11 ms | 0.02 ms |
| write one node to the base, nothing open                     | 0.02 ms | 0.01 ms |
| write 1,000 nodes to the base, nothing open                  | 0.70 ms | 0.66 ms |
| write one node to the base, 100 one-`SET` transactions open  | 0.21 ms | 0.09 ms |
| the same, plus one that finds an edge through a node         | 0.17 ms | 0.09 ms |
| the same, plus one that finds an edge by its `id` alone      | 6.7 ms  | 4.3 ms  |
| `copyBase()`                                                 | 14 ms   | 17 ms   |

A stacked graph always has the hash index on `id`, and refuses to drop it. That index covers nodes only: **a pattern such
as `()-[r:R {id: $id}]->()` still scans every edge, at every rerun.** Name one of its nodes instead:
`(:Task {id: $from})-[r:R {id: $id}]->()`. `put`, `merge` and `delete` find an edge by id directly.

`copyBase` and `nextBase` need memory for a second graph for a while, and wasm memory does not shrink afterwards.

A transaction that stays open costs its own undo entries and statements, however often it is rerun: undoing an insert
gives its slot back, for nodes and for edges (item 3751).

### Tests

`random_stacks_match_a_graph_built_from_scratch` in `crates/lenke-engine/src/stack/tests.rs` runs random operations
against a model that rebuilds the graph from the base and the open list after every step. The visible graph, the base, the
hidden set and every live query must match. `LENKE_STACK_FUZZ_SEEDS=60000` takes about a minute.

## Not in scope (follow-ups)

- ~~The constraint items that build on transactions~~ — **SHIPPED**: edge-side
  constraints, min/`exactly one` cardinality, declarative (GQL-predicate)
  validators, and graph-level (cross-write) invariants all now use these deferred
  checks.
- Concurrency/MVCC, savepoints, and true nested (savepoint) transactions —
  nesting is flat in v1 (an inner rollback rolls the whole transaction back).
  Several transactions open at once are designed above, without MVCC.

## Known v1 limitations

- `truncate()` is rejected inside a transaction (it can't be captured as a
  bounded undo-log — it would clone the whole graph).
- A restored edge is re-appended to its endpoints' adjacency, so _neighbor
  iteration order_ for a delete-then-rollback edge may differ from a
  never-touched graph. Serialization is edge-index-ordered and stays
  byte-identical.
