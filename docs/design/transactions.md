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
contract that React reactivity and the sync `WriteLog`/CDC rely on. A buffered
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

## Proposed: stacked transactions

Status: **design, not built.** Captured 2026-12-25; revised after two reviews, then trimmed to online writes
only.

### Why

An application using lenke as its browser-side store shows a write at once and sends an API call. The
call may fail, and several are in flight at a time, finishing in any order. Each needs its own
transaction, open for as long as its call takes.

v1 has one transaction per graph. A library above the engine can imitate several by occupying that one,
but a rollback then moves `version` backwards, so a live query can serve stale rows (reproduced
2026-12-25).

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
const a = graph.begin((tx) => tx.query("MATCH (t:Task {id: 't1'}) SET t.status = 'review'"));
const b = graph.begin((tx) => tx.query("MATCH (t:Task {id: 't1'}) SET t.status = 'done'"));

a.rollback(); // the call failed: t1 is still 'done'
graph.base((g) => applyServerData(g), { settles: [b] }); // the call succeeded
```

- **`begin(fn)`** runs `fn` synchronously. Its statements form one unit, and the transaction stays open
  after `fn` returns. If `fn` throws, nothing is kept. It returns a handle with `rollback()`, `hidden`,
  and the ids of the elements it created and changed.
- **`base(fn, { settles })`** undoes every open transaction, runs `fn` against the base inside one v1
  transaction, removes the transactions in `settles`, and reruns the rest. If `fn` throws, the base is
  unchanged, `settles` is ignored, everything open is rerun, and the error is rethrown.
- **`rollback()`** undoes back to that transaction, removes it, and reruns the later ones.
- **`copyBase()`** returns an independent graph holding only the base, by copying the graph and undoing
  the open transactions in the copy. The live graph is not touched. Saving a snapshot uses it.
- **`put`, `merge` and `delete` by id**, usable inside `base`, for server data. `put` replaces an
  element's labels and properties. `merge` sets only the properties given, and creates the element if it
  is missing. Deleting a node deletes its edges. `put` on an edge whose endpoints or type changed replaces the edge. An edge whose endpoint is not in the base throws. Nothing existing does this: `mergeNdjson` keeps the old values, and `_MERGE` needs a unique
  constraint.

Open transactions exist only in memory. They do not survive a restart.

The same operations exist on `Store`, which notifies subscribers once per call, after the rerun.

On a stacked graph every write goes through `begin` or `base`. A direct write, `graph.transaction()`,
`tx()`, `beginTransaction()` and `START TRANSACTION` outside `base` are refused with
`E_INVALID_GRAPH_OP`. Inside `base`, `graph.transaction()` joins as it does today, and schema changes and
bulk loads work.

### Rerunning

For each statement the engine keeps its text, parameters, undo records and the `$__now` it first ran
with. A rerun uses the same `$__now`. Transactions always rerun in the order they were begun.

A rerun is all or nothing for each transaction. If any statement fails, the whole transaction is undone
and marked `hidden`. It keeps its place and is tried again at every later rerun. A statement that matches
nothing has not failed.

The engine does not track what depends on what. A rerun recalculates `n = n + 1`, and may match different
rows from the first run. Either way the result is still a guess.

### Rules for statements in `begin`

- An inserted node or edge must have a string `id` property. An engine-assigned id would change on every
  rerun, and a later statement naming it could then change a different element. An insert without one
  throws and the transaction is discarded.
- Only GQL and Gremlin statements. Schema changes, `truncate()`, `mergeNdjson` and algorithms that write
  a property are refused.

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
epoch of every label, type and key touched are higher than any value seen before. This needs new work:
undoing most writes does not bump either today, and v1 hides that by restoring them.

### Cost

Measured 2026-12-25 on wasm in Bun, imitating a stack with one v1 transaction, at 100k nodes / 250k edges
and 300k / 750k. Not measured in a browser. Excludes live queries that rerun.

| operation                                                       | cost             |
| --------------------------------------------------------------- | ---------------- |
| undo 100 simple statements                                      | under 0.05 ms    |
| rerun 100 simple statements, with a hash index on `id`          | about 0.3-0.8 ms |
| rerun 100 `SET`s by `id`, **without** that index, at 100k nodes | about 14 ms      |
| rerun one statement updating 1% of nodes                        | 0.14-0.35 ms     |
| rerun 100 statements that find an edge only by its `id`         | about 800 ms     |
| copy the graph                                                  | 13 ms and 47 ms  |

A stacked graph therefore always has the hash index on `id`. That index covers nodes only. A pattern such as `()-[r:R {id: $id}]->()` scans every edge, so it must either be answered from the engine's existing map of edge ids, or reach the edge through a node. `copyBase` briefly needs memory for a second
graph, and wasm memory does not shrink afterwards.

Memory for open transactions is about 104 bytes per changed value, which v1 already holds, plus each
statement's parameters. A transaction that stays open costs only its own entries, **once one leak is fixed**: undoing an edge insert
does not give back its edge slot, so every rerun of one uses about 75 bytes for good (1,000,000 reruns of a
single edge grew wasm memory from 2 MB to 80 MB). Undoing a node insert already gives its slot back.

### Scope

Native engine first, since the browser use is wasm. The pure-TS engine refuses to construct a stacked
graph until it has the same behavior.

### Tests

A model-based fuzzer: random `begin`, `rollback`, `base` and `copyBase` calls, against a model that
rebuilds the graph from the base and the open list after every step. The visible graph, `copyBase()` and
every live query must match. Mutants must include: skipping a rerun, rerunning in another order, keeping
half of a failed transaction, moving `version` without the epoch, leaving a settled guess in the base, and leaking a slot on rerun.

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
