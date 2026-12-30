# Skipping live queries that a change cannot affect

**Status: designed and prototyped, not built.** The prototype ran outside the engine, over fixed queries.

## The problem

A live query reruns when anything changes in a label, edge type or property it reads. One task's new status reruns every query that reads a task's status, and about 90% of those reruns give the same rows. They are no longer sent (item 3770) and happen at most ten times a second (item 3771), but each round still costs 8 ms at 100,000 nodes and 24 ms at 300,000, for 30 open queries.

## Two tests

**1. By the nodes it visits**, for a query that starts from one node: a project's board, one task, a person's list.

After a run, keep its **footprint**: the starting node and every node reached by following the pattern's edges, whatever their properties and labels, including paths that stop halfway. A change can alter the rows only if it touches a node in the footprint:

- A property matters only on a node the query visits.
- A new match needs a new edge, and the first new edge on its path starts at a node that was already visited.
- A deleted node or edge that was part of a match was visited.
- A starting node that did not exist is the exception, so a new or changed node is also compared with the starting condition.

An added or deleted edge touches both of its nodes. A changed label touches its node.

**2. By the filter**, for a query over one label with a condition, such as the runs that are running: skip it if no changed node passes the condition before the change or after it. The value before is in the transaction's undo log.

Everything else reruns as it does now. That includes counts over a whole label, sorted lists without a filter, paths of variable length, `OPTIONAL`, subqueries, algorithms, and anything the analysis does not recognise. **Not recognising a query costs time and never gives a wrong answer.**

## What it saves

30 queries, half the changes a task's status, 40% a run's progress, 10% a new run. Every skipped query was also run, and its rows had never changed. The machine was busy, so compare the columns with each other and not with other documents.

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

## Building it

1. **In the engine**, from the optimized plan, as `reads_only` does. It says which test a query gets, if any, and computes the footprint as a set of node slots. Slots are reused after a delete, so a deleted node counts as touched.
2. **The engine collects what was touched** since live queries were last told: from each committed base transaction, with the values before.
3. **The store asks once per round** which of its live queries may be affected, after the present check by label and property.
4. **Everything is affected** after a full copy, and whenever a guess was open or ended in the round. The second can be refined later.
5. **A footprint above some size is not kept**, and that query always reruns. The size is to be measured.

The test that matters: random graphs, random queries and random changes, including deletes, moved edges and labels, where every skipped query is run anyway and must give the same rows. The feed simulation should do the same.

## Rejected

- **Updating the rows from the change** instead of rerunning. It needs a second way to evaluate every kind of query, and the two would have to agree.
- **Recording what each run reads.** It would be exact for every query, but it puts work in every read path of the engine, also for queries that are not live.
