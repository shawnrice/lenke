# Native tests

The tests for `@lenke/native`, grouped by what they check. File names are unique across the
folders, so a test cited by bare name elsewhere in the repo is still findable. Run them from
`packages/native` (`bun test`, or `bun test src/test/fuzz/` for one folder). The fuzzers are
normally run through `bun run fuzz`, which rebuilds what they read first.

| Folder         | What lives there                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `fuzz/`        | The seven fuzzers `tools/fuzz.ts` runs, the workload generator they share, and the divergence registry                   |
| `conformance/` | A language feature or contract checked on both engines (`*-conformance`)                                                 |
| `parity/`      | One cross-engine question pinned: a route that must answer like native, a minimized divergence, a sort or pattern matrix |
| `routes/`      | A TS fast path (rung) added or widened, checked against native (items 551-574)                                           |
| `rulings/`     | An owner ruling implemented in both engines (`-qN`, or the ruling's item number)                                         |
| `backend/`     | The FFI and wasm plumbing: backends, marshalling, Arrow, the reactive store, schema dump, wasm traps                     |
| `guards/`      | Repo hygiene: the bench corpus, fixture generators, Rust-artifact wiring, the query-cost guide                           |

When a test fits two folders it goes under its distinguishing feature: a fuzzer is `fuzz/` even
though it compares engines, and a ruling is `rulings/` even though it is also conformance.
