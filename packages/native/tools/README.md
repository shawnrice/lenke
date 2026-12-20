# Tools

The instruments `package.json` runs (`bun run bench`, `bun run fuzz`, `bun run spelling`, the
`alloc:*` and `probe:*` scripts) and the modules they import. Run them through those scripts, or
directly from `packages/native` (`bun tools/bench.ts`): paths they read from the working
directory assume it.

The one-off measurement scripts, and the index of the cross-cutting ones, are in
[`../probes/`](../probes/PROBES.md).
