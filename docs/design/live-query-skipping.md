# Skipping live queries that a change cannot affect

**Status: built and used by the store** (items 3773 and 3774). `graph.watch(query)` is the surface: `crates/lenke-engine/src/watch.rs` has the test, and `packages/native/src/store.ts` asks before it reruns a query.

## The problem

A live query was rerun when anything changed in a label, edge type or property it reads. One task's new status reran every query that reads a task's status, and about 90% of those reruns gave the same rows. They are no longer sent (item 3770) and happen at most ten times a second (item 3771), but a round of 30 open queries still cost 8 ms at 100,000 nodes and 24 ms at 300,000, and more with every tab.

## The test

After a run, keep the query's **footprint**: the nodes its patterns start from, and every node reached from those by the patterns' edges, whatever labels and properties they turned out to have. A change can alter the rows only if

- it touches a node in the footprint. A changed property or label touches its node. An edge that is added, deleted or changed touches both its nodes, so the first new edge on the path of a new match touches a node that was already visited; or
- a touched node passes the condition of a start **now**. It may be a start that the footprint does not have.

A start is what the planner begins with: one project by its `id`, the runs that are running, or every node of a small label. The first design had a second test for conditions, which needed the values from before the change. It is not needed: a node that passed before is in the footprint.

Hops, `OPTIONAL` hops, several patterns, `UNION`, `EXISTS` and `COUNT { }` are understood, with any filter, grouping or order on top. Paths of variable length, algorithms, nested `CALL`s, functions that can read the clock, and footprints above 5,000 nodes are not. Those queries rerun on every change, as now. **Not understanding a query costs time and never gives a wrong answer.**

## How the store uses it

A query is watched right after it ran, for as long as someone subscribes to it. At the first read after a change the engine is asked once which queries are affected, and every other one is up to date. There is no notion of a round in this, so it does not matter how many tabs share a query, when each of them reads, or whether that is between two rounds or in the middle of a transaction.

`deps` still come first: a query whose `deps` did not move is not rerun. A query that cannot be watched is asked about again after 1, 3, 7 ... 63 reruns, because refusing one for its size takes as long as finding that out.

## What it saves

Each tab has six queries of its own (a board, counts, open tasks, one task, its runs, a path of two edges) and all share four lists and counts over a whole label. Half the changes are a task's status, 40% a run's progress, 10% a new run with two edges. Wasm in Node on a desktop; the time is for telling all tabs once, which happens at most ten times a second.

| tabs | changes | reruns    | 100,000 nodes, ms | 300,000 nodes, ms |
| ---- | ------- | --------- | ----------------- | ----------------- |
| 1    | 5       | 10 -> 3   | 2.8 -> 2.3        | 8 -> 7            |
| 1    | 50      | 10 -> 4   | 7.5 -> 2.7        | 26 -> 7           |
| 10   | 5       | 59 -> 4   | 7.7 -> 3.1        | 40 -> 9           |
| 10   | 50      | 64 -> 9   | 14 -> 5           | 41 -> 13          |
| 30   | 5       | 176 -> 4  | 19 -> 4           | 53 -> 11          |
| 30   | 50      | 184 -> 20 | 27 -> 11          | 73 -> 25          |
| 100  | 5       | 579 -> 9  | 57 -> 10          | 160 -> 20         |
| 100  | 50      | 604 -> 61 | 69 -> 30          | 186 -> 68         |

What is left is the queries that did change, and those over a whole label, which nearly every round affects.

## What was hard

- **Undoing a guess's delete.** Deleting a node records the node and not its edges. That is enough going forward, but undoing it brings the edges back, and nothing said which nodes got them. Such a query stayed out of date. The random test found it after 2,930 graphs; the nodes now come from the undo log.
- **Every write from the server undoes the open guesses and runs them again**, which drops their changes from the change list. They are collected just before that.
- **An open guess is reported at every look**, because nothing says which of its changes are new. Only queries that visit its nodes rerun.
- **A pattern's start decides how large its footprint is.** "My open tasks" started at every task, because of the filter on the task (fixed, item 3772). A pattern that names its edge, `-[e:IN_PROJECT]->`, is still not turned around, so writing it from the selective end matters.
- **A full copy replaces the graph**, and its node numbers mean other nodes. Everything is reported.
- **A write outside a transaction** leaves no list of changes. Everything is reported.
- **Node numbers are reused.** A deleted node counts as touched, so a new node with its number does too.
- **A result with a `LIMIT` and ties, or without an order,** may show other rows if it is rerun. Both are right answers, and a skipped query keeps the one it had.

- **A rollback brings back an old version number.** A query first read inside a transaction was not noted as compared at that version, so after the rollback nobody asked. The random test of the store found it.
- **Fewer reruns exposed another cost.** Any four reads after a new edge rebuilt the sorted copy of all edges. Reads now count by how many edges they pass (item 3775).

## How it is tested

Every test here runs the skipped queries as well and compares.

- **The engine:** random graphs, queries, writes, guesses, rollbacks and full copies. 30,000 graphs, 1.2 million skips of a query that had rows.
- **The store** (`live-random.test.ts`): writes of every kind, to plain and stacked graphs, with two stores over one graph and reads inside open transactions. 32,000 sessions, 1.9 million skips.
- **The feed simulation** (`random.test.ts`): up to five tabs that open and close, with lost connections, restarts and failed calls. 24,000 sessions.

- **A real browser** (`packages/sync/src/test/browser/stress.ts`): up to 30 tabs on one worker, in Chromium and Firefox.

None was wrong, after the fixes above.

## Not done

- A pattern that names its edge, `-[e:IN_PROJECT]->`, is not turned around by the planner, so its footprint can be a whole label.
- The limit of 5,000 nodes. A larger footprint is hit by nearly every round anyway: with 5 changes among 100,000 nodes, one of 20,000 nodes is hit two times out of three.

## Rejected

- **Updating the rows from the change** instead of rerunning. It needs a second way to evaluate every kind of query, and the two would have to agree.
- **Recording what each run reads.** It would be exact for every query, but it puts work in every read path of the engine, also for queries that are not live.
