# Passing suite is not equivalence

_Relaxing a guard and passing all 1098 tests proved NOTHING — the relaxed guard returned a wrong answer. This retracts the technique item 184 used to call closedList 'behaviourally dead'_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**Item 184's technique for settling whether a guard is dead — relax it, run the whole suite,
and if it is green call the guard equivalent — gave a false all-clear in item 187.**

The guard was `mid.items.length !== 1` on a `LET` clause. Relaxed, **all 1098 gql tests pass**.
It is also wrong:

```text
MATCH (n:P) LET a = n.k, a = 1 RETURN DISTINCT a
  correct  [{"a":1}]                  -- a LET may bind one name TWICE, the LAST wins
  relaxed  [{"a":"ka"},{"a":"kb"}]     -- resolved against items[0], since overwritten
```

**Why:** a green suite is evidence about the SUITE, not about the code. "No test distinguishes
these" and "nothing distinguishes these" are different claims, and only the second justifies
deleting a guard.

**How to apply:** to call a guard dead, construct the input that would distinguish it and show
the answers agree — do not infer it from coverage. Reach for the odd spellings the suite would
never contain: a name bound twice in one clause, a `LET` that SHADOWS a pattern variable
(`MATCH (a:P)-[:T]->(f) LET a = f.k` is legal and reachable), an empty collection, a value that
spells another type's tag.

**Item 184's conclusion that `closedList` is "behaviourally dead" rests on this same inference
and should be re-read with that in mind** — it may still be true, but the evidence given does
not establish it.

A second trap nearly hid this one: the probe that first showed the duplicate-`LET` behaviour
**read the built dist**, so it reported the CORRECT build's answer while the relaxed guard sat
unbuilt in `src`. That reading looked like confirmation of equivalence. Rebuild before believing
a probe about src. See `fuzzers-read-built-dists`.

Related: [mutants-find-fixture-blindness](mutants-find-fixture-blindness.md), `fuzzers-read-built-dists`,
[in-process-ab-of-two-builds](in-process-ab-of-two-builds.md).
