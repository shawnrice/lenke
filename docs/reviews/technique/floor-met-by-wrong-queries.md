# Floor met by wrong queries

_A coverage floor met by the WRONG queries reads exactly like a floor met: hopFilter's detector counted group queries as one-hop filtered counts, ~35% of its tally, and only showed when a change removed the pollution. Check the detector before lowering a floor._

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**A coverage floor met by the wrong queries reads exactly like a floor met.** Item 244's worked
example, in `packages/native/src/test/fuzz/differential-fuzz.test.ts`.

Adding a path mode to the fuzzer's group arm made `hopFilter` fall 352-371 → 213-267, which looked
like the new arm stealing coverage. It was the opposite: the detector
`/^MATCH \([ab]?[^)]*\)[-<]/` **admitted the unanchored GROUP form**, because
`MATCH ((x)-[e1:E]->…` satisfies it with `[^)]*` swallowing `(x`. So roughly **35% of that counter
had always been group queries tallied as one-hop filtered counts**, and the "drop" was the pollution
leaving once the mode prefix broke the match. Tightened to `[^()]*`, the honest population is
117-158 / 108-141 — so the floors `> 320` / `> 210` had been **unreachable by the queries the
counter is for**. They were only ever cleared by queries another counter already covered.

## The order of operations when a floor fails

1. **Is the detector still matching the shape?** A prefix, an optional keyword or a nesting level
   added to the generator silently breaks a `startsWith` or an anchored regex. Three of item 244's
   four floor failures were this, and fixing the detectors put `sink` (283-333 vs 288-320) and
   `peel` (117-145 vs 120-151) **above** their pre-change rates — the new arm contributed instead of
   diluting.
2. **Is the detector matching MORE than the shape?** The `hopFilter` case. Over-matching is worse
   than under-matching, because it reads as healthy.
3. **Only then lower the floor**, re-measured over several seeds at the margin the rest of the block
   uses (~25% under the observed minimum), with the reason written next to it. Item 244 lowered one
   of four: `perRep`, which genuinely lost a sixth of its arm — and whose old floor was clearing the
   observed minimum **by two queries**, which is not a floor.

**Also: size a new arm's share by measuring in BOTH directions.** At 1-in-2 the nested sub-group arm
halved three neighbouring floors at once; at 1-in-6 all three clear and mutation confirms it still
catches the bug it was added for. Three failing floors is the system working — fitting the floors to
a new arm is not.

Related: [mutants-find-fixture-blindness](mutants-find-fixture-blindness.md), [native-simple-close-predicate-bug](native-simple-close-predicate-bug.md),
`engine-corpus-nested-fuzzer-gap`.
