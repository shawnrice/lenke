# In process ab of two builds

_When a whole-bench row's band is wider than the effect, import BOTH built bundles into one process and alternate them on one graph — the only design that removed machine drift_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

A 70ms bench row inside a two-minute `bun run bench`, three runs each side, read **before
67.7 / 82.9 / 75.8 against after 80.9 / 68.2 / 82.1** — fully overlapping, for an effect that
is real and about 20ms. The machine had also drifted 18% between two runs earlier in the same
session, which moves the controls as much as the target.

**Why:** three observations of a row whose own band is 15ms cannot resolve a 20ms effect, and
taking the row at face value would have retracted a real 1.47x win (audit item 186).

**How to apply:** for a TS change, copy the built bundle aside, rebuild the pristine one, and
import BOTH into one probe:

```ts
import { query as after } from './gqlafter.mjs'; // copies of packages/gql/dist/esm/index.mjs
import { query as before } from './gqlbefore.mjs';
```

Put the copies INSIDE the repo (e.g. `packages/native/`) or `@lenke/*` will not resolve from
the scratchpad. Then alternate round by round on ONE graph, swapping which side goes first each
round, and **assert the answers match before any timing** — an A/B of two builds is meaningless
if they disagree. Fixture, JIT warmth and machine are then shared by construction and no drift
can land on one side only. Delete the copies before committing (oxlint will flag them).

Three FLAT controls in the same run are what make the result readable: a shape the change
cannot reach, the fast path it does not touch, and the same query with the feature off.

The weaker fallback, when two builds are not available, is **a difference against a same-run
control** (grouped minus the identical scan without grouping) — that survived the drift where
absolute numbers did not, but it prices the COMPONENT (2.9x) not the query (1.47x). Report the
query ratio as the result.

Related: [bench-sampling-traps](bench-sampling-traps.md), [harness-must-resemble-caller](harness-must-resemble-caller.md),
[empty-predicate-bench-trap](empty-predicate-bench-trap.md).
