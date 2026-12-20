# Gremlin tests

There are too many tests here for colocation to help, so they live in one tree sorted by what
they exercise. A file's name is unchanged from when it sat next to the code, so a doc that cites
`foo.test.ts` by name still finds it.

The executor uses the same folder names. When a test in `test/<area>/` fails, the specialized
route that answered is most likely in `executor/<area>/`; a file whose name matches the test's
is the first place to look. The shared machinery (compile, core, rows, predicates and the like)
stays at the top of `executor/`.

| Folder        | What it covers                                                                                |
| ------------- | --------------------------------------------------------------------------------------------- |
| `steps`       | One file per step's semantics (`out`, `has`, `group`, `repeat`, …), from the old `steps/`     |
| `conformance` | Whole-traversal suites (the old `integration-tests/`), arity, hardening, the tinker fixture   |
| `language`    | Errors, predicates, ordering of strings and NaN, laziness and barriers, traversal API         |
| `traverse`    | Plain walks: hops, chains, edges, paths, degree, labels, values reads                         |
| `branch`      | `choose`, `coalesce`, `union`, `optional`, `where`, `not`/`and`/`or`, `match`, `select`, tags |
| `aggregate`   | `group`/`groupCount`, folds, sums, reducers, `local`, `dedup`, `math`, projections            |
| `order`       | `order`, top-k, paging, `tail`, `range`, `limit`, `skip`                                      |
| `seek`        | Index and id seeds, seeded starts                                                             |
| `rewrite`     | Plan normalization: flattening, splicing, step moves, cuts, spelling equivalence              |
| `routes`      | Fast-path selection: gates, shortcuts, fusion, cursors, caches, memos, plan flags             |

A test that fits two folders goes where its distinguishing feature is: a `choose` over a hop count
is in `branch`, a grouped hop count is in `aggregate`, and a seeded hop count is in `seek`.
