# Skipping live queries that a change cannot affect

**Status: the engine's part is built (`crates/lenke-engine/src/watch.rs`, item 3773). The store does not use it yet, so live queries still rerun as before.**

## The problem

A live query reruns when anything changes in a label, edge type or property it reads. One task's new status reruns every query that reads a task's status, and about 90% of those reruns give the same rows. They are no longer sent (item 3770) and happen at most ten times a second (item 3771), but each round still costs 8 ms at 100,000 nodes and 24 ms at 300,000, for 30 open queries.

## The test

After a run, keep the query's **footprint**: the nodes its patterns start from, and every node reached from those by the patterns' edges, whatever labels and properties they turned out to have. A change can alter the rows only if

- it touches a node in the footprint. A changed property or label touches its node. An edge that is added, deleted or changed touches both its nodes, so the first new edge on the path of a new match touches a node that was already visited; or
- a touched node passes the condition of a start **now**. It may be a start that the footprint does not have.

A start is what the planner begins with: one project by its `id`, the runs that are running, or every node of a small label. The first design had a second test for conditions, which needed the values from before the change. It is not needed: a node that passed before is in the footprint.

Hops, `OPTIONAL` hops, several patterns, `UNION`, `EXISTS` and `COUNT { }` are understood, with any filter, grouping or order on top. Paths of variable length, algorithms, nested `CALL`s, functions that can read the clock, and footprints above 5,000 nodes are not. Those queries rerun on every change, as now. **Not understanding a query costs time and never gives a wrong answer.**

## What it saves

Measured with the prototype, before the engine's part was built. 30 queries, half the changes a task's status, 40% a run's progress, 10% a new run. Every skipped query was also run, and its rows had never changed. The machine was busy, so compare the columns with each other and not with other documents.

| nodes   | changes in a round | reruns       | rows really changed in | rerunning, ms | footprints, ms |
| ------- | ------------------ | ------------ | ---------------------- | ------------- | -------------- |
| 100,000 | 5                  | 30.0 -> 4.5  | 2.6                    | 11.6 -> 3.6   | 0.1            |
| 100,000 | 20                 | 30.0 -> 6.6  | 5.5                    | 14.0 -> 4.6   | 0.3            |
| 100,000 | 100                | 30.0 -> 10.1 | 7.4                    | 13.4 -> 6.8   | 1.2            |
| 300,000 | 5                  | 30.0 -> 4.6  | 2.7                    | 36.7 -> 10.3  | 0.2            |
| 300,000 | 20                 | 30.0 -> 6.7  | 5.4                    | 44.7 -> 13.4  | 0.9            |
| 300,000 | 100                | 30.0 -> 10.1 | 7.4                    | 42.9 -> 20.4  | 4.8            |

What is left is mostly two dashboard counts and one sorted list over a whole label. More tabs on different pages add queries of the kinds that are skipped.

These changes never deleted, relabelled or moved anything, so the table does not show that the tests are right for those.

## What was hard

- **Undoing a guess's delete.** Deleting a node records the node and not its edges. That is enough going forward, but undoing it brings the edges back, and nothing said which nodes got them. Such a query stayed out of date. The random test found it after 2,930 graphs; the nodes now come from the undo log.
- **Every write from the server undoes the open guesses and runs them again**, which drops their changes from the change list. They are collected just before that.
- **An open guess is reported at every look**, because nothing says which of its changes are new. Only queries that visit its nodes rerun.
- **A pattern's start decides how large its footprint is.** "My open tasks" started at every task, because of the filter on the task (fixed, item 3772). A pattern that names its edge, `-[e:IN]->`, is still not turned around, so writing it from the selective end matters.
- **A full copy replaces the graph**, and its node numbers mean other nodes. Everything is reported.
- **A write outside a transaction** leaves no list of changes. Everything is reported.
- **Node numbers are reused.** A deleted node counts as touched, so a new node with its number does too.
- **A result with a `LIMIT` and ties, or without an order,** may show other rows if it is rerun. Both are right answers, and a skipped query keeps the one it had.

## Still to do

1. **The store**: watch a query after it ran, ask once a round which ones are affected, and mark the others as up to date. A query is one cell shared by several tabs, and may be read between two rounds.
2. **Measure** what keeping footprints costs with 30 queries and 300,000 nodes, and set the limit of 5,000 from that. Counts over a whole large label and long lists without a filter will not be skipped.
3. **The feed simulation** runs every skipped query too, and compares.

The random test makes graphs, queries, writes, guesses, rollbacks and full copies, and runs every skipped query anyway. 30,000 graphs gave 1.2 million skips of a query that had rows, none of them wrong.

## Rejected

- **Updating the rows from the change** instead of rerunning. It needs a second way to evaluate every kind of query, and the two would have to agree.
- **Recording what each run reads.** It would be exact for every query, but it puts work in every read path of the engine, also for queries that are not live.
