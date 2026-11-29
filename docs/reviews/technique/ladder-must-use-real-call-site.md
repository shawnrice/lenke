# Ladder must use real call site

_A ladder that calls a function DIRECTLY prices it in a context the engine never provides; item 241 attributed 64% of a gap to satisfies, made it 2.4x cheaper, and the A/B read 1.02x. Reach for the in-process A/B BEFORE the ladder._

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**A ladder that skips the caller's CALL SITE misattributes the gap** — the mirror image of
[harness-must-resemble-caller](harness-must-resemble-caller.md)'s floor lesson, where a floor that skips the caller's PROTOCOL
overstates what the callee can recover. Audit item 241 is the worked example.

Priced the four candidates left over on `read: keyed dedup lookup`'s 2.6x gap to its floor as a
ladder (each rung adds one mechanism, returns the SAME answer, consumes its work, and imports the
REAL engine function rather than a mimic):

| rung                                               |        µs |
| -------------------------------------------------- | --------: |
| floor: `idx.equals` + `labels.has` + property read |      5.56 |
| + a per-candidate binding write                    |      6.36 |
| + the REAL `satisfies`                             | **10.90** |
| + an indirect gate call                            |     11.37 |
| + the REAL `indexCandidates` + `build()`           |     10.95 |

So `satisfies` read as **64% of the gap** and `indexCandidates` — the suspect I would have guessed —
as **free**. The pointed-at change was real: its two `for…of` loops over `props`/`eqProps` allocate
an iterator per call even when empty, and one of the two always is (a clause `WHERE` fills
`eqProps`, an inline spelling fills `props`). Indexed loops made rung 3 10.90 → 8.26 and rung 5
10.95 → 7.64 — **`satisfies` 2.4x cheaper, controls flat.**

**And the in-process A/B of the two BUILT bundles read 1.02x, fully overlapping** (13.04–53.27 →
12.75–52.29 µs, 400 calls a timing, 14 alternating rounds, both controls overlapping). Mins that
stable resolve a 25% effect on a 13 µs row, and 3.3 µs IS 25%. **Reverted** — correct, free, and
demonstrating nothing is not a reason to ship (item 231's standard).

**Why the ladder lied:** its rungs called `satisfies` from a tight loop over a materialized
candidate set. The engine calls it through a gate closure, inside a tally closure, driven by a plan —
and there the allocation either does not happen the same way or hides behind the 200 cold vertex
reads the row is actually bound by.

**The rule: the only decomposition that survives is one measured through the real call path, and
[in-process-ab-of-two-builds](in-process-ab-of-two-builds.md) is the only instrument here that measures it. Reach for the A/B
BEFORE building the ladder, not to check it afterwards.** A ladder is still useful to NARROW a
suspect list; it is not evidence that the winner reaches the query.

What this leaves known about that row: its gap is **not** the predicate content (item 240), **not**
`indexCandidates`, and **not** `satisfies`' CPU work. What remains is memory traffic and candidate
iteration ORDER — the same story as the Gremlin surface's floored rows (`gremlin-ts-unmeasured`).
