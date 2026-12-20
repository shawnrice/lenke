# GQL tests

There are too many tests here for colocation to help, so they live in one tree sorted by what
they exercise. A file's name is unchanged from when it sat next to the code, so a doc that cites
`foo.test.ts` by name still finds it.

The executor uses the same folder names. When a test in `test/<area>/` fails, the specialized
route that answered is most likely in `executor/<area>/`; a file whose name matches the test's
is the first place to look. The shared machinery (compile, core, rows, predicates and the like)
stays at the top of `executor/`.

| Folder        | What it covers                                                                              |
| ------------- | ------------------------------------------------------------------------------------------- |
| `conformance` | Whole-language suites: the TCK, the fuzzer, reported bugs, invariants, hardening            |
| `language`    | Lexer, parser, errors and validation, expression and function semantics, column naming      |
| `match`       | Plain pattern matching: hops, chains, edges, undirected, labels, multi-pattern, projections |
| `optional`    | `OPTIONAL MATCH`                                                                            |
| `subquery`    | `CALL`, `EXISTS`, `COUNT { }`, `VALUE { }` and correlation                                  |
| `paths`       | Variable-length, quantified, shortest, trail, acyclic, reachability, path values            |
| `aggregate`   | Grouping and aggregate folds (count, sum, collect, extrema, percentiles)                    |
| `distinct`    | `DISTINCT` and the dedup fast paths                                                         |
| `paging`      | `ORDER BY`, `OFFSET`/`LIMIT`, top-k, sort keys                                              |
| `seek`        | Index and id seeds, seeks and prefilters                                                    |
| `rewrite`     | Planner rewrites: lifts, pushdowns, splices, inlining, elision of vacuous labels            |
| `routes`      | Fast-path (rung) selection, gates and detectors, plan and parse caches, memos               |
| `write`       | `INSERT`/`SET`/`MERGE`, constraints, write validation                                       |

A test that fits two folders goes where its distinguishing feature is: an `OPTIONAL` aggregate is
in `optional`, a grouped hop count is in `aggregate`, and a seeded hop count is in `seek`.
